import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackController, metrics, type Change } from "./playback.js";
import { SimulationService } from "./simulationService.js";

function harness() {
  const service = SimulationService.live();
  const changes: Change[] = [];
  const clock = new PlaybackController(service, (change) => changes.push(change));
  const path = (action: string) => ["resume", "pause"].includes(action)
    ? "/api/simulations/" + clock.current.run_id + "/" + action : "/api/simulation/" + action;
  const post = (action: string, body: unknown = {}) => clock.handle({ path: path(action), method: "POST", body });
  const tick = (n = 1) => vi.advanceTimersByTime(600 * n);
  return { service, clock, changes, post, path, tick };
}

describe("one clock per active run", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("starts the original demo paused, resumes once and never advances manually during play", () => {
    const { clock, post, tick, changes } = harness();
    expect(post("resume").status).toBe(409);
    post("start");
    tick(5);
    expect(clock.current.state.simTime).toBe(0);
    post("resume");
    vi.advanceTimersByTime(599);
    expect(post("resume").status).toBe(200);
    expect(post("advance", { delta: 1 }).status).toBe(409);
    expect(clock.current.state.simTime).toBe(0);
    vi.advanceTimersByTime(1);
    tick(2);
    expect(clock.current.state.simTime).toBe(3);
    expect(changes.map((c) => c.action)).toEqual(["start", "resume", "advance", "advance", "advance"]);
    post("pause");
    post("pause");
    tick(10);
    expect(clock.current.state.simTime).toBe(3);
    post("advance", { delta: 0.5 });
    expect(clock.current.state.simTime).toBe(3.5);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains the timer across events, including rejections, and cancels it on reset", () => {
    const { clock, post, path, tick } = harness();
    post("start");
    post("resume");
    const old = clock.current.run_id;
    const oldPause = path("pause");
    vi.advanceTimersByTime(500);
    expect(post("events", { type: "road_closed", edgeId: "A-B" }).status).toBe(200);
    expect(post("events", null).status).toBe(400);
    vi.advanceTimersByTime(100);
    expect(clock.current.state.simTime).toBe(1);
    post("reset");
    expect(clock.current.run_id).not.toBe(old);
    expect(clock.current).toMatchObject({ revision: 0, playing: false, events: { nextSeq: 0 } });
    post("start");
    expect(clock.handle({ path: oldPause, method: "POST" }).status).toBe(409);
    expect(clock.handle({ path: path("reset"), method: "POST" }, old).status).toBe(409);
    tick(3);
    expect(clock.current.state).toMatchObject({ status: "running", simTime: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("auto-pauses only after all work settles and allows a scheduled second trip", () => {
    const { clock, post, tick } = harness();
    post("start");
    post("resume");
    tick(40);
    expect(clock.current).toMatchObject({ playing: false, state: { simTime: 21, status: "running" } });
    expect(post("resume").status).toBe(409);
    post("events", { type: "order_created", orderId: "later", nodeId: "A", demand: 1,
      window: { earliest: 40, latest: 41 } });
    expect(clock.current.state.dispatch?.nextWakeUp).toBe(36);
    post("resume");
    tick(20);
    expect(clock.current.state.dispatch?.routes[0]?.trip).toBe(2);
    expect(metrics(clock.current.state)).toMatchObject({ delivered: 10, onTimePercent: 100, lateMinutes: 0 });
    tick(10);
    expect(clock.current.state.simTime).toBe(45);
    expect(post("close").status).toBe(200);
    expect(clock.current.state.status).toBe("completed");
    expect(post("resume").status).toBe(409);
  });

  it("stops at a stranded fleet, permits a step and resumes after reopening", () => {
    const { clock, post, tick } = harness();
    post("start");
    post("resume");
    for (const edgeId of ["A-B", "A-D", "A-C", "A-J"]) post("events", { type: "road_closed", edgeId });
    tick(40);
    expect(clock.current.playing).toBe(false);
    expect(clock.current.state.vehicles[0]?.phase).toBe("blocked");
    expect(post("advance", { delta: 1 }).status).toBe(200);
    expect(post("close").status).toBe(409);
    expect(post("resume").status).toBe(409);
    post("events", { type: "road_reopened", edgeId: "A-D" });
    post("resume");
    tick(50);
    expect(metrics(clock.current.state).delivered).toBe(9);
    expect(clock.current.playing).toBe(false);
  });

  it("honours pending delivery-window checks even when the entire fleet breaks down", () => {
    const { post, clock, tick } = harness();
    post("start");
    post("resume");
    for (const vehicleId of ["v4", "v3", "v2", "v1"]) post("events", { type: "vehicle_broken_down", vehicleId });
    expect(clock.current.state.dispatch?.nextWakeUp).toBe(1);
    expect(clock.current.playing).toBe(true);
    tick(10);
    expect(clock.current.state.simTime).toBe(4);
    expect(clock.current.playing).toBe(false);
    post("events", { type: "vehicle_available", vehicleId: "v4" });
    expect(post("resume").status).toBe(200);
    tick();
    expect(clock.current.state.simTime).toBe(5);
    clock.dispose();
  });

  it("supports scoped REST controls, enforces methods and releases timers on disposal", () => {
    const { clock, tick } = harness();
    const path = "/api/simulations/" + clock.current.run_id;
    const call = (suffix: string, method = "GET") => clock.handle({ method, path: path + suffix });
    expect(call("/start", "POST").status).toBe(200);
    expect(clock.current.playing).toBe(true);
    expect(call("/pause").status).toBe(405);
    expect(call("/state", "POST").status).toBe(405);
    expect(call("/routes").body).toEqual(clock.current.state.dispatch?.routes);
    expect(call("/metrics").body).toMatchObject({ activeVehicles: 3, delivered: 0, onTimePercent: null });
    expect(call("/state").body).toEqual(clock.snapshot());
    expect(call("/unknown").status).toBe(404);
    clock.dispose();
    tick(4);
    expect(clock.current.state.simTime).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(call("/resume", "POST").status).toBe(503);
  });

  it("publishes a stopped clock on a failed step and permits recovery", () => {
    const { service, clock, post, tick } = harness();
    post("start");
    post("resume");
    vi.spyOn(service, "advance").mockImplementationOnce(() => { throw new Error("Step failed"); });
    tick(2);
    expect(clock.current).toMatchObject({ playing: false, error: "Step failed", state: { simTime: 0 } });
    post("resume");
    tick();
    expect(clock.current.state.simTime).toBe(1);
    expect(clock.current.error).toBeUndefined();
    clock.dispose();
  });
});
