import type { Server as HttpServer } from "node:http";
import { Server } from "socket.io";
import { PlaybackController, metrics, type Change, type Frame } from "./playback.js";
import type { Workspace } from "../persistence/workspace.js";
import type { DispatcherAccess } from "../auth/dispatcher.js";
import type { SimulationService } from "./simulationService.js";

const room = (id: string) => "simulation:" + id;
const POSITION_BATCH_MS = 250;

export interface LiveController {
  readonly current: Frame;
  snapshot(): Frame;
  dispose(): void;
  handle: PlaybackController["handle"] | Workspace["handle"];
}

/** Single-process adapter. A socket can subscribe to the current run only. */
export function attachLiveUpdates(
  server: HttpServer,
  service: SimulationService,
  saved?: { workspace: Workspace; access: DispatcherAccess },
): LiveController {
  const io = new Server(server);
  let positions: ReturnType<typeof setTimeout> | undefined;

  function batchPositions(): void {
    if (positions) return;
    positions = setTimeout(() => {
      positions = undefined;
      const { scenario: _scenario, ...frame } = playback.current;
      io.to(room(frame.run_id)).emit("vehicle.position.updated", {
        ...frame,
        events: { events: [], nextSeq: frame.state.eventCount },
      });
    }, POSITION_BATCH_MS);
    positions.unref();
  }

  function publish({ action, frame, previous, repair }: Change): void {
    const { run_id, revision, state } = frame;
    const meta = { run_id, revision, simTime: state.simTime };
    const target = room(run_id);
    if (action === "reset") {
      clearTimeout(positions);
      positions = undefined;
      const old = room(previous.run_id);
      io.in(old).socketsJoin(target);
      io.in(old).socketsLeave(old);
      io.to(target).emit("simulation.status_changed", playback.snapshot());
    } else {
      if (state.status !== previous.state.status || frame.playing !== previous.playing || frame.error) {
        io.to(target).emit("simulation.status_changed", frame);
      }
      if (frame.events.events.length) io.to(target).emit("event.logged", frame);
      if (action === "advance") batchPositions();
    }
    const changed = (state.dispatch?.routes ?? []).filter((route) => {
      const before = previous.state.dispatch?.routes.find((r) => r.vehicleId === route.vehicleId);
      return (
        action === "reset" ||
        action === "start" ||
        before?.routeId !== route.routeId ||
        before?.version !== route.version ||
        before?.trip !== route.trip
      );
    });
    if (changed.length) io.to(target).emit("route.updated", { ...meta, routes: changed });
    if (repair) io.to(target).emit("optimization.completed", { ...meta, repair });
    io.to(target).emit("metrics.updated", { ...meta, metrics: metrics(state) });
  }

  const playback = saved?.workspace ?? new PlaybackController(service, publish);
  if (saved) {
    saved.workspace.publish = publish;
    io.use((socket, next) => {
      void saved.access.connect(socket).then(
        () => next(),
        () => next(Error("Sign in required")),
      );
    });
  }
  io.on("connection", (socket) => {
    socket.on("join_simulation", (request: unknown, reply: unknown) => {
      const id = playback.current.run_id;
      const valid =
        typeof request === "object" && request !== null && "run_id" in request && request.run_id === id;
      if (!valid) {
        if (typeof reply === "function") reply({ ok: false, run_id: id });
        return;
      }
      socket.join(room(id));
      // Join and snapshot are synchronous, so the next delta always follows this cursor.
      const snapshot: Frame = playback.snapshot();
      socket.emit("simulation.status_changed", snapshot);
      if (typeof reply === "function") reply({ ok: true, run_id: id });
    });
  });
  // Node waits for upgraded connections before emitting "close". Release the
  // room and clock first so callers can still shut down with server.close().
  const closeHttp = server.close.bind(server);
  server.close = (callback) => {
    clearTimeout(positions);
    playback.dispose();
    saved?.access.dispose();
    io.disconnectSockets(true);
    io.engine.close();
    return closeHttp(callback);
  };
  return playback;
}
