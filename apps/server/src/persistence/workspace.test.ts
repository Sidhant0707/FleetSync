import { describe, expect, it, vi } from "vitest";
import { Workspace } from "./workspace.js";
import { ENGINE_VERSION, fingerprint, type Stored, type Repository, type Checkpoint } from "./runs.js";

class Memory implements Repository {
  rows = new Map<string, Stored>();
  id = "";
  rev = 0;
  fail = false;
  async startup() {
    const run = this.rows.get(this.id);
    return run ? { revision: this.rev, run: structuredClone(run) } : null;
  }
  async load(id: string) {
    return structuredClone(this.rows.get(id) ?? null);
  }
  async list() {
    return [];
  }
  async disconnect() {}
  async commit(rev: number, id: string, saves: Checkpoint[]) {
    if (this.fail || rev !== this.rev) throw Error("failed transaction");
    for (const s of saves)
      this.rows.set(s.id, {
        name: s.name,
        id: s.id,
        network: s.network,
        commands: structuredClone(s.commands),
        digest: fingerprint(s.snapshot),
        engineVersion: ENGINE_VERSION,
      });
    this.id = id;
    return ++this.rev;
  }
}
const action = (path: string, body: unknown = {}) => ({ method: "POST", path: "/api/" + path, body });
const post = (w: Workspace, path: string, body: unknown = {}, id = w.current.run_id) =>
  w.handle(action(path, body), id);
const start = "simulation/start",
  step = "simulation/advance",
  event = "simulation/events";
const create = "simulations";
const open = (id: string) => "simulations/" + id + "/open";

describe("saved dispatcher workspace", () => {
  it("replays all seven commands and their full inputs, including generated IDs, after an A-B-A switch", async () => {
    const repo = new Memory(),
      w = await Workspace.start(repo);
    const original = w.current.run_id;
    await post(w, start);
    await post(w, step, { delta: 0.25 });
    for (const payload of [
      { type: "road_closed", edgeId: "A-B", id: "closure" },
      { type: "road_reopened", edgeId: "A-B" },
      { type: "travel_time_changed", edgeId: "A-B", multiplier: 1.7 },
      { type: "vehicle_broken_down", vehicleId: "v1", expectedRepairDuration: 4 },
      { type: "vehicle_available", vehicleId: "v1" },
      {
        type: "order_created",
        orderId: "extra",
        nodeId: "A",
        demand: 1,
        window: { earliest: 8, latest: 15 },
      },
      { type: "order_cancelled", orderId: "extra" },
    ])
      expect((await post(w, event, payload)).status).toBe(200);
    const before = w.snapshot(),
      id = repo.id;
    expect((await post(w, create, { name: "Second", network: "greater-noida" })).status).toBe(200);
    expect(w.current.state.simTime).toBe(0);
    expect((await post(w, open(id))).status).toBe(200);
    expect(w.current.run_id).not.toBe(original);
    expect(w.current.state).toEqual(before.state);
    expect(w.current.events).toEqual(before.events);
    expect(w.current.impact).toEqual(before.impact);
    expect((await post(w, step, { delta: 10 }, original)).status).toBe(409);
    expect((await post(w, event, { type: "road_closed", edgeId: "A-B", id: "closure" })).status).toBe(409);
    expect(w.current.state.simTime).toBe(0.25);
    const previous = w.current.run_id;
    await w.shutdown();
    const next = await Workspace.start(repo);
    expect(next.current.run_id).not.toBe(previous);
    expect(next.current.playing).toBe(false);
    expect(next.current.state).toEqual(before.state);
    await next.shutdown();
  });
  it("never exposes uncommitted work to joins or broadcasts, and queues the next write", async () => {
    const repo = new Memory(),
      w = await Workspace.start(repo);
    await post(w, start);
    const publish = vi.fn();
    w.publish = publish;
    const gate = Promise.withResolvers<void>();
    const commit = repo.commit.bind(repo);
    repo.commit = async (...args) => {
      await gate.promise;
      return commit(...args);
    };
    const first = post(w, step, { delta: 1 }),
      second = post(w, step, { delta: 2 });
    await Promise.resolve();
    expect(w.snapshot().state.simTime).toBe(0);
    expect(publish).not.toHaveBeenCalled();
    gate.resolve();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(w.current.state.simTime).toBe(3);
    expect(publish).toHaveBeenCalledTimes(2);
    await w.shutdown();
  });
  it("rolls back a failed save, rejects corrupt inputs and never switches on failure", async () => {
    const repo = new Memory(),
      w = await Workspace.start(repo);
    const id = repo.id;
    await post(w, create, { name: "Current" });
    await post(w, start);
    const before = w.snapshot();
    repo.fail = true;
    expect((await post(w, open(id))).status).toBe(503);
    expect(w.current).toBe(before);
    const body = { type: "road_closed", edgeId: "A-B", id: "retry" };
    expect((await post(w, event, body)).status).toBe(503);
    expect(w.current.state).toEqual(before.state);
    expect(w.current.run_id).toBe(before.run_id);
    expect(w.current.events).toEqual(before.events);
    expect(w.current.playing).toBe(false);
    repo.fail = false;
    expect((await post(w, event, body)).status).toBe(200);
    repo.rows.get(id)!.digest = "bad";
    const original = w.snapshot();
    expect((await post(w, open(id))).status).toBe(503);
    expect(w.current).toBe(original);
    await w.shutdown();
  });
  it("fences stale and headerless writes and validates creation before saving", async () => {
    const repo = new Memory(),
      w = await Workspace.start(repo);
    const id = repo.id;
    expect((await w.handle(action(start))).status).toBe(409);
    expect((await post(w, open(id))).status).toBe(409);
    expect((await post(w, open("00000000-0000-0000-0000-000000000000"))).status).toBe(404);
    for (const body of [{ name: " " }, { name: "a".repeat(81) }, { network: "invalid" }, []])
      expect((await post(w, create, body)).status).toBe(400);
    expect(repo.rev).toBe(1);
    const [a, b] = await Promise.all([post(w, create), post(w, create)]);
    expect([a.status, b.status]).toEqual([200, 409]);
    expect(repo.rows.size).toBe(2);
    await w.shutdown();
  });
  it("recovers the last committed minute after a hard stop and flushes remaining steps on shutdown", async () => {
    vi.useFakeTimers();
    try {
      const repo = new Memory();
      const w = await Workspace.start(repo, 100);
      await post(w, start);
      await post(w, "simulations/" + w.current.run_id + "/resume");
      await vi.advanceTimersByTimeAsync(900);
      expect(w.current.state.simTime).toBe(9);

      // A separate reader can only see the durably committed prefix.
      const recovered = await Workspace.start(repo);
      expect(recovered.current.state.simTime).toBe(5);
      expect(recovered.current.playing).toBe(false);
      await recovered.shutdown();

      await w.shutdown();
      const flushed = await Workspace.start(repo);
      expect(flushed.current.state).toEqual(w.current.state);
      expect(flushed.current.playing).toBe(false);
      await flushed.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });
  it("batches automatic steps, flushes on switch, and reopens paused at the saved time", async () => {
    vi.useFakeTimers();
    try {
      const repo = new Memory(),
        w = await Workspace.start(repo, 100);
      const id = repo.id;
      await post(w, start);
      await post(w, "simulations/" + w.current.run_id + "/resume");
      const baseline = repo.rev;
      await vi.advanceTimersByTimeAsync(400);
      expect(w.current.state.simTime).toBe(4);
      expect(repo.rev).toBe(baseline);
      await vi.advanceTimersByTimeAsync(100);
      expect(repo.rev).toBe(baseline + 1);
      await vi.advanceTimersByTimeAsync(100);
      await post(w, create);
      await vi.advanceTimersByTimeAsync(300);
      expect(w.current.state.simTime).toBe(0);
      await post(w, open(id));
      await vi.advanceTimersByTimeAsync(400);
      expect(w.current.state.simTime).toBe(6);
      expect(w.current.playing).toBe(false);
      await w.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });
});
