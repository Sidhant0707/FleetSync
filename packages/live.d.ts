export interface SavedRun {
  readonly id: string;
  readonly name: string;
  readonly network: string;
  readonly status: string;
  readonly simTime: number;
  readonly savedAt: string;
}

/** Revisions order publications within one server-owned run, independently of event cursors. */
export interface Playback {
  /** Stable archive ID, distinct from the current activation's run_id. */
  readonly savedRun?: { readonly id: string; readonly name: string };
  readonly run_id: string;
  readonly revision: number;
  readonly playing: boolean;
  readonly error?: string;
}

export interface LiveFrame<State, History, Scenario> extends Playback {
  readonly state: State;
  readonly events: History;
  /** A join, reset or resync replaces the whole timeline and scenario. */
  readonly scenario?: Scenario;
  readonly impact?: DispatchImpact;
}

export interface LiveMetrics {
  readonly delivered: number;
  readonly activeVehicles: number;
  readonly lateMinutes: number;
  readonly onTimePercent: number | null;
  readonly unassigned: number;
}

/** Bounded, run-local comparison for the latest command. Durations are minutes. */
export interface DispatchImpact {
  readonly seq: number;
  readonly changes: readonly RouteChange[];
}
export interface RouteChange {
  readonly vehicleId: string;
  readonly trip: number;
  readonly from: number;
  readonly to: number;
  readonly mode: "Local repair" | "Replan" | "Route update";
  readonly sameStops: boolean;
  readonly stopCount: number;
  readonly leg?: {
    readonly orderId: string | null;
    readonly previous: number;
    readonly current: number;
    readonly oldEdges: readonly string[];
    readonly newEdges: readonly string[];
  };
}
