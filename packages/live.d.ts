/** Revisions order publications within one server-owned run, independently of event cursors. */
export interface Playback {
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
}

export interface LiveMetrics {
  readonly delivered: number;
  readonly activeVehicles: number;
  readonly lateMinutes: number;
  readonly onTimePercent: number | null;
  readonly unassigned: number;
}
