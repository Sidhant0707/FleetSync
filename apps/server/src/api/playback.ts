import { compareRoutes } from "./routeComparison.js";
import type { RepairReport } from "../domain/eventOrchestrator.js";
import { randomUUID } from "node:crypto";
import type { LiveFrame, LiveMetrics, Playback } from "../../../../packages/live.js";
import type { EventsDto, ScenarioDto, SimulationStateDto } from "./dto.js";
import { handleApiRequest, type ApiRequest, type ApiResponse } from "./router.js";
import type { SimulationService } from "./simulationService.js";

export type Frame = LiveFrame<SimulationStateDto, EventsDto, ScenarioDto>;
export interface Change {
  readonly action: string;
  readonly frame: Frame;
  readonly previous: Frame;
  readonly repair?: RepairReport | null;
}

export const STEP_MS = 600;
const prefix = "/api/simulation/";
function fail(status: number, error: string): ApiResponse {
  return { status, body: { error } };
}

export function metrics(state: SimulationStateDto): LiveMetrics {
  const timed = state.orders.filter((o) => o.delivered && o.late !== undefined);
  return {
    delivered: state.orders.filter((o) => o.delivered).length,
    activeVehicles: state.vehicles.filter((v) =>
      ["traveling", "waiting", "servicing", "blocked"].includes(v.phase)).length,
    lateMinutes: timed.reduce((sum, o) => sum + (o.late ?? 0), 0),
    onTimePercent: timed.length ? timed.filter((o) => o.late === 0).length * 100 / timed.length : null,
    unassigned: state.dispatch?.unassignedOrders.length ?? 0,
  };
}

/**
 * One wall-clock timer per server. All writes (including ticks) finish
 * synchronously through the same service before publishing an immutable view.
 * Losing a viewer never changes simulation time or pauses another viewer.
 */
export class PlaybackController {
  #playing = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #frame: Frame;
  #disposed = false;

  constructor(
    private readonly service: SimulationService,
    private readonly publish: (change: Change) => void,
    private readonly external?: {runId?: string; revision?: number},
  ) {
    this.#frame = { run_id: external?.runId ?? randomUUID(), revision: external?.revision ?? 0, playing: false,
      state: service.getState(), events: service.getEvents() };
  }

  get current(): Frame { return this.#frame; }

  snapshot(): Frame {
    return { ...this.#frame, scenario: this.service.getScenario(), events: this.service.getEvents() };
  }

  dispose(): void {
    this.#disposed = true;
    this.#stop();
  }

  handle(req: ApiRequest, expectedRun?: string): ApiResponse {
    if (this.#disposed) return fail(503, "Server shutting down");
    const { run_id, revision, playing, state } = this.#frame;
    const scoped = /^\/api\/simulations\/([^/]+)\/(state|routes|metrics|start|pause|resume|events)$/.exec(req.path);
    if ((scoped && scoped[1] !== run_id) || (expectedRun !== undefined && expectedRun !== run_id)) {
      return fail(409, "Run changed. Refresh before retrying.");
    }
    const action = scoped?.[2] ?? (req.path.startsWith(prefix) ? req.path.slice(prefix.length) : "");
    if (scoped && ["state", "routes", "metrics"].includes(action)) {
      if (req.method !== "GET") return fail(405, "Use GET");
      const body = action === "state" ? this.snapshot() : action === "metrics"
        ? metrics(state) : state.dispatch?.routes ?? this.service.getScenario().routes;
      return { status: 200, body };
    }
    if (scoped && (action === "pause" || action === "resume")) {
      if (req.method !== "POST") return fail(405, "Use POST");
      if (state.status !== "running") return fail(409, "Start a run first");
      if (action === "resume" && !this.#canPlay(state)) return fail(409, "No automatic work is pending");
      if ((action === "resume") !== playing) {
        if (playing) this.#stop();
        else this.#schedule();
        this.#commit(action, state, { events: [], nextSeq: state.eventCount });
      }
      return { status: 200, body: this.#frame };
    }
    if (req.method === "POST" && action === "advance" && playing) {
      return fail(409, "Pause before advancing manually");
    }
    const result = handleApiRequest(this.service, scoped ? { ...req, path: prefix + action } : req);
    if (result.status !== 200) return result;
    if (req.method === "GET") {
      if (req.path !== prefix + "state") return result;
      const playback: Playback = { run_id, revision, playing };
      return { status: 200, body: { ...state, playback } };
    }
    const response = result.body as { state: SimulationStateDto; events: EventsDto; repair?: RepairReport | null };
    if (action === "reset") this.#stop();
    if (scoped && action === "start" && this.#canPlay(response.state)) this.#schedule();
    this.#commit(action, response.state, response.events, response.repair);
    return { status: 200, body: { ...response, ...this.#frame } };
  }

  #canPlay(state: SimulationStateDto): boolean {
    return state.dispatch?.canPlay ?? (state.status === "running");
  }

  #commit(action: string, state: SimulationStateDto, events: EventsDto, repair?: RepairReport | null, error?: string): void {
    if (!this.#canPlay(state)) this.#stop();
    const previous = this.#frame;
    const impact = action === "reset" ? undefined : action === "events"
      ? compareRoutes(previous.state, state, events, repair) : previous.impact;
    this.#frame = {
      ...(impact ? { impact } : {}),
      run_id: action === "reset" ? randomUUID() : previous.run_id,
      revision: action === "reset" ? 0 : previous.revision + 1,
      playing: this.#playing, state, events,
      ...(error ? { error } : {}),
    };
    this.publish({ action, previous, frame: this.#frame, ...(repair ? { repair } : {}) });
  }

  #stop(): void {
    this.#playing = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #schedule(): void {
    if (this.#timer || this.#disposed) return;
    this.#playing = true;
    if (this.external) return;
    this.#timer = setTimeout(() => this.tick(), STEP_MS);
    this.#timer.unref();
  }

  /** A durable controller schedules ticks in its write queue instead. */
  tick(): void {
    if (!this.#playing || this.#disposed) return;
    this.#timer = undefined;
    this.#playing = false;
    let result: ReturnType<SimulationService["advance"]>;
    try {
      result = this.service.advance(1);
    } catch (error) {
      this.#commit("pause", this.service.getState(), this.service.getEvents(this.#frame.state.eventCount),
        undefined, error instanceof Error ? error.message : "Playback failed");
      return;
    }
    if (this.#canPlay(result.state)) this.#schedule();
    this.#commit("advance", result.state, result.events);
  }
}
