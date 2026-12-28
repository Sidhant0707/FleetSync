import type { LiveFrame, Playback } from "../../../packages/live.js";
import type { EventsDto, ScenarioDto, SimulationStateDto } from "./apiTypes.js";

export type Frame = LiveFrame<SimulationStateDto, EventsDto, ScenarioDto>;
export type Connection = "Connecting" | "Live" | "Polling" | "Offline";
type Incoming = (frame: Frame) => void;

interface Socket {
  connected: boolean;
  active: boolean;
  connect(): void;
  disconnect(): void;
  on(name: "connect" | "connect_error" | "disconnect", handler: () => void): void;
  on(name: "event.logged" | "simulation.status_changed" | "vehicle.position.updated", handler: Incoming): void;
  emit(name: "join_simulation", body: { run_id: string }, reply: (data: { ok: boolean; run_id: string }) => void): void;
}

/** Socket and HTTP responses can race. Never advance over a missing event. */
export function mergeFrame(current: Frame | null, incoming: Frame): Frame | "resync" | null {
  if (current?.run_id === incoming.run_id && incoming.revision <= current.revision) return null;
  const full = incoming.scenario !== undefined;
  if (!full && current?.run_id !== incoming.run_id) return "resync";
  const history = full ? [] : current!.events.events;
  const { events, nextSeq } = incoming.events;
  if (nextSeq !== incoming.state.eventCount || history.length + events.length !== nextSeq ||
      events.some((e, i) => e.seq !== history.length + i)) return "resync";
  return { ...incoming, events: { events: history.concat(events), nextSeq } };
}

export class LiveFeed {
  #frame: Frame | null = null;
  #socket?: Socket;
  #generation = 0;
  #disposed = false;
  #retry: number | undefined;
  #timer: number | undefined;
  #connection: Connection = "Connecting";

  constructor(
    private id: string,
    private readonly update: (frame: Frame | null, connection: Connection) => void,
    private readonly factory?: () => Socket,
  ) {}

  dispose(): void {
    this.#disposed = true;
    this.#generation++;
    window.clearTimeout(this.#timer);
    window.clearTimeout(this.#retry);
    this.#socket?.disconnect();
  }

  refresh(): void { this.#sync(); }

  get runId(): string { return this.#frame?.run_id ?? this.id; }

  // A delayed REST response is never allowed to switch the visible run.
  acceptResponse(frame: Frame): void {
    if (frame.run_id !== this.id) {
      this.#sync();
      return;
    }
    this.#receive(frame);
  }

  async connect(): Promise<void> {
    this.#sync();
    try {
      // Served locally by the attached Socket.IO server. No bundler or CDN.
      const path = "/socket.io/socket.io.esm.min.js";
      const io = this.factory ?? (await import(/* webpackIgnore: true */ path) as { io: () => Socket }).io;
      if (this.#disposed) return;
      const socket = this.#socket = io();
      socket.on("connect", () => this.#join());
      socket.on("disconnect", () => {
        if (this.#disposed) return;
        this.#sync();
        // A graceful server shutdown disables Socket.IO's automatic reconnect.
        if (!socket.active) this.#retry = window.setTimeout(() => socket.connect(), 1500);
      });
      socket.on("connect_error", () => {
        if (this.#connection === "Live") this.#sync();
      });
      for (const name of ["simulation.status_changed", "event.logged", "vehicle.position.updated"] as const) {
        socket.on(name, (frame) => this.#receive(frame, true));
      }
    } catch {
      // The snapshot loop also supports browsers without a working socket transport.
    }
  }

  #join(): void {
    const socket = this.#socket;
    if (!socket?.connected) return;
    const requested = this.id;
    socket.emit("join_simulation", { run_id: requested }, (reply) => {
      if (!reply.ok && requested === this.id && reply.run_id !== requested) {
        this.id = reply.run_id;
        this.#join();
      }
    });
  }

  #receive(frame: Frame, pushed = false): void {
    if (this.#disposed) return;
    const next = mergeFrame(this.#frame, frame);
    if (next === "resync") {
      this.#sync();
      return;
    }
    if (pushed && frame.scenario) {
      this.#generation++;
      window.clearTimeout(this.#timer);
      this.#connection = "Live";
    }
    if (next) {
      this.#frame = next;
      this.id = next.run_id;
    }
    if (next || frame.scenario) this.update(this.#frame, this.#connection);
  }

  #sync(): void {
    if (this.#disposed) return;
    const generation = ++this.#generation;
    window.clearTimeout(this.#timer);
    this.#connection = "Connecting";
    this.update(this.#frame, this.#connection);
    void this.#poll(generation);
    this.#join();
  }

  async #poll(generation: number): Promise<void> {
    try {
      const response = await fetch("/api/simulations/" + this.id + "/state", { signal: AbortSignal.timeout(4000) });
      if (generation !== this.#generation) return;
      if (response.status === 401) { window.location.replace("/login"); return; }
      if (response.status === 409) {
        const current = await fetch("/api/simulation/state", { signal: AbortSignal.timeout(4000) });
        if (!current.ok) throw new Error("Unable to discover run");
        const { playback } = await current.json() as { playback: Playback };
        if (generation !== this.#generation) return;
        this.id = playback.run_id;
        this.#sync();
        return;
      }
      if (!response.ok) throw new Error("Unable to read run");
      const snapshot = await response.json() as Frame;
      if (generation !== this.#generation) return;
      this.#connection = "Polling";
      this.#receive(snapshot);
    } catch {
      if (generation !== this.#generation) return;
      this.#connection = "Offline";
      this.update(this.#frame, this.#connection);
    }
    if (generation === this.#generation) {
      this.#timer = window.setTimeout(() => void this.#poll(generation), 1500);
    }
  }
}
