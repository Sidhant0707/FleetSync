import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { io, type Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFleetSyncServer } from "./httpServer.js";
import type { Frame } from "./playback.js";
import { SimulationService } from "./simulationService.js";

describe("live REST and Socket.IO integration", () => {
  let server: ReturnType<typeof createFleetSyncServer>;
  let base: string;
  let id: string;
  const sockets: Socket[] = [];
  const status = "simulation.status_changed";

  beforeEach(async () => {
    server = createFleetSyncServer({ service: SimulationService.live(), liveUpdates: true });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const dto = await (await fetch(base + "/api/simulation/state")).json() as { playback: { run_id: string } };
    id = dto.playback.run_id;
  });

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    if (server.listening) {
      server.close();
      await once(server, "close");
    }
  });

  const post = (action: string, body: unknown = {}, run = id) => fetch(base +
    (["resume", "pause"].includes(action) ? "/api/simulations/" + run : "/api/simulation") + "/" + action, {
    method: "POST", headers: { "x-fleetsync-run": run, "content-type": "application/json" }, body: JSON.stringify(body),
  });

  async function connect() {
    const socket = io(base, { forceNew: true, transports: ["websocket"], reconnection: false });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("connect_error", reject));
    return socket;
  }
  const receive = (socket: Socket, event: string) => new Promise<Frame>((resolve) => socket.once(event, resolve));
  async function join(socket: Socket, run_id = id) {
    const snapshot = receive(socket, status);
    socket.emit("join_simulation", { run_id });
    return snapshot;
  }

  it("serves the browser client and keeps unjoined clients out of broadcasts", async () => {
    expect((await fetch(base + "/socket.io/socket.io.esm.min.js")).status).toBe(200);
    const socket = await connect();
    const outsider = await connect();
    const unsolicited: string[] = [];
    outsider.onAny((event) => unsolicited.push(event));
    expect(await outsider.emitWithAck("join_simulation", { run_id: "old" })).toEqual({ ok: false, run_id: id });
    expect((await join(socket)).state.status).toBe("not_started");
    const started = receive(socket, status);
    await post("start");
    expect((await started).state.status).toBe("running");
    const report = receive(socket, "optimization.completed");
    const change = receive(socket, "route.updated");
    const event = receive(socket, "event.logged");
    const metrics = receive(socket, "metrics.updated");
    await post("events", { type: "road_closed", edgeId: "A-B" });
    expect(await report).toMatchObject({ run_id: id, repair: { invariants: { ok: true } } });
    expect(await change).toMatchObject({ routes: [{ vehicleId: "v1", version: 3 }] });
    expect((await event).events.events[0]?.type).toBe("road_closed");
    expect(await metrics).toMatchObject({ metrics: { activeVehicles: 3 } });
    expect(unsolicited).toEqual([]);
  });

  it("coalesces rapid manual advances and gives a late subscriber complete history", async () => {
    const first = await connect();
    await join(first);
    await post("start");
    const received: Frame[] = [];
    first.on("vehicle.position.updated", (frame) => received.push(frame));
    const position = receive(first, "vehicle.position.updated");
    await Promise.all([1, 2, 3].map(() => post("advance", { delta: 1 })));
    expect((await position).state.simTime).toBe(3);
    const other = await connect();
    const fresh = await join(other);
    expect(fresh.events.events.length).toBe(fresh.state.eventCount);
    expect(fresh.scenario?.vehicles).toHaveLength(4);
    expect(fresh.state.simTime).toBe(3);
    expect(received).toHaveLength(1);
  });

  it("keeps one shared timer across two subscribers and a disconnect, then pauses from the other", async () => {
    const a = await connect();
    const b = await connect();
    await Promise.all([join(a), join(b)]);
    await post("start");
    const playing = receive(b, status);
    await Promise.all([post("resume"), post("resume")]);
    expect((await playing).playing).toBe(true);
    a.disconnect();
    const tick = await receive(b, "vehicle.position.updated");
    expect(tick.state.simTime).toBe(1);
    const paused = receive(b, status);
    await post("pause");
    const frame = await paused;
    expect(frame.playing).toBe(false);
    const again = await connect();
    const rejoined = await join(again);
    expect(rejoined.revision).toBe(frame.revision);
    expect(rejoined.state).toEqual(frame.state);
  });

  it("shuts down a playing server even with a subscribed WebSocket", async () => {
    const client = await connect();
    await join(client);
    await post("start");
    await post("resume");
    const closed = once(server, "close");
    const left = new Promise<void>((resolve) => client.once("disconnect", () => resolve()));
    server.close();
    await Promise.all([closed, left]);
    expect(client.connected).toBe(false);
  });

  it("switches room on reset, discards an old position batch and rejects stale HTTP commands", async () => {
    const socket = await connect();
    await join(socket);
    const started = receive(socket, status);
    await post("start");
    await started;
    const oldPositions: string[] = [];
    socket.on("vehicle.position.updated", (f) => oldPositions.push(f.run_id));
    await post("advance", { delta: 1 });
    const resetting = receive(socket, status);
    await post("reset");
    const reset = await resetting;
    expect(reset.run_id).not.toBe(id);
    expect(reset).toMatchObject({ playing: false, revision: 0, events: { nextSeq: 0 } });
    expect((await post("start")).status).toBe(409);
    const next = receive(socket, status);
    await post("start", {}, reset.run_id);
    expect((await next).run_id).toBe(reset.run_id);
    await wait(300);
    expect(oldPositions).toEqual([]);
  });
});
