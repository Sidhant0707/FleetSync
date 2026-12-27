import type { RouteEdgePosition } from "./affectedEntities.js";
import type { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute } from "./routeExpansion.js";
import type { VehicleSimulationState } from "./simulation.js";
import type { Order, RoadEdge, SoftTimeWindow } from "./types.js";

/**
 * When will a vehicle be where? (Phase 3, M12). Pure and read-only.
 *
 * The engine decides what really happens; this module predicts it from a
 * snapshot, with the same rules: drive, wait at a stop until its window opens,
 * serve, drive on. Travel times are the current weights (a closed edge counts
 * at its base weight, as in every planner), except on the edge the vehicle is
 * on, whose duration was locked when it entered. Weights only change by
 * events, so between two events the prediction is exact, except for a vehicle
 * that is blocked: nobody knows when its road reopens, and it is predicted as
 * if it could leave now.
 *
 * Time windows are soft. Lateness is measured at the arrival, in minutes after
 * the window's end; waiting never makes a stop late.
 */

/** What the planners need to know about time. Left out: time plays no role. */
export interface TimeRules {
  /** Minutes a vehicle spends at every stop it serves. */
  readonly serviceTimePerStop: number;
  /** From departure to return, per trip. Infinity: no limit. */
  readonly maxRouteDuration: number;
  /** Minutes of travel that one late minute is worth. */
  readonly latenessWeight: number;
}

/** The policy weight `w_late` of the frozen design. */
export const DEFAULT_LATENESS_WEIGHT = 2;
/** `T_max` of the frozen design: 8 simulated hours, in minutes. */
export const DEFAULT_MAX_ROUTE_DURATION = 480;
/** What a vehicle that was not used before costs, in minutes of travel. */
export const UNUSED_VEHICLE_COST = 30;
/** Two instants closer than this are the same (sums of travel times). */
export const TIME_TOLERANCE = 1e-6;

/** Why a window is not valid, or null. */
export function windowProblem(window: SoftTimeWindow): string | null {
  const { earliest, latest } = window;
  if (!Number.isFinite(earliest) || !Number.isFinite(latest)) {
    return `window ${String(earliest)}..${String(latest)} is not finite`;
  }
  if (earliest < 0) {
    return `window ${String(earliest)}..${String(latest)} starts before 0`;
  }
  if (latest < earliest) {
    return `window ${String(earliest)}..${String(latest)} ends before it starts`;
  }
  return null;
}

/** The windows of the orders that have one. */
export function windowsOf(orders: readonly Order[]): ReadonlyMap<string, SoftTimeWindow> {
  return new Map(orders.flatMap((o) => (o.window === undefined ? [] : [[o.id, o.window] as const])));
}

/** A drive to a stop, or (orderId null) to the depot. */
export interface PlannedStep {
  readonly travel: number;
  /** Null for the depot and for a stop that will be skipped. */
  readonly orderId: string | null;
  readonly window?: SoftTimeWindow | undefined;
}

export interface PlannedStop {
  readonly orderId: string;
  readonly arrival: number;
  /** When the order is delivered: after waiting and service. */
  readonly delivered: number;
  readonly late: number;
}

export interface Schedule {
  readonly returnTime: number;
  readonly travel: number;
  readonly lateness: number;
  readonly stops: readonly PlannedStop[];
}

/** Drives the steps one after the other, starting at `startTime`. */
export function runSchedule(
  startTime: number,
  steps: readonly PlannedStep[],
  serviceTimePerStop: number,
): Schedule {
  let time = startTime;
  let travel = 0;
  let lateness = 0;
  const stops: PlannedStop[] = [];
  for (const step of steps) {
    time += step.travel;
    travel += step.travel;
    if (step.orderId === null) {
      continue;
    }
    const arrival = time;
    const late = step.window === undefined ? 0 : Math.max(0, arrival - step.window.latest);
    time = Math.max(arrival, step.window?.earliest ?? arrival) + serviceTimePerStop;
    lateness += late;
    stops.push({ orderId: step.orderId, arrival, delivered: time, late });
  }
  return { returnTime: time, travel, lateness, stops };
}

export interface RouteProjection {
  /** When the vehicle is where its plan can first change; null: nowhere. */
  readonly decisionTime: number | null;
  /** From there to the depot. Empty when nothing can change any more. */
  readonly stepsAfterDecision: readonly PlannedStep[];
  readonly travelAfterDecision: number;
  readonly latenessAfterDecision: number;
  /** The whole rest of the route, committed stops included. */
  readonly stops: readonly PlannedStop[];
  readonly returnTime: number;
  readonly lateness: number;
}

/**
 * Predicts the rest of a route from the vehicle's current state. `boundary` is
 * the first position that can still change (M2), or null. Returns null for a
 * vehicle that is home or broken down.
 */
export function projectRoute(input: {
  readonly route: ExpandedRoute;
  readonly state: VehicleSimulationState;
  readonly boundary: RouteEdgePosition | null;
  readonly simTime: number;
  readonly graph: RoadGraph;
  readonly windows: ReadonlyMap<string, SoftTimeWindow>;
  readonly serviceTimePerStop: number;
}): RouteProjection | null {
  const { route, state, boundary, graph, windows, serviceTimePerStop } = input;
  if (state.phase === "completed" || state.phase === "broken_down") {
    return null;
  }

  const committed: PlannedStop[] = [];
  let time = input.simTime;
  let legIndex = state.legIndex;
  let edgeIndex = state.edgeIndexInLeg;
  const orderAt = (index: number): string | null => {
    const orderId = route.legs[index]?.arrivalOrderId ?? null;
    return orderId !== null && !state.pendingSkipOrderIds.includes(orderId) ? orderId : null;
  };

  if (state.phase === "servicing" || state.phase === "waiting") {
    // It has arrived: what is left of the visit, then the next leg.
    const orderId = orderAt(legIndex);
    const opens = orderId === null ? undefined : windows.get(orderId)?.earliest;
    time =
      state.phase === "servicing"
        ? time + (serviceTimePerStop - state.serviceElapsed)
        : Math.max(time, opens ?? time) + serviceTimePerStop;
    if (orderId !== null) {
      committed.push({ orderId, arrival: input.simTime, delivered: time, late: 0 });
    }
    legIndex += 1;
    edgeIndex = 0;
  } else if (state.currentEdgeId !== null) {
    time += (state.edgeDuration ?? 0) - state.edgeElapsed;
    edgeIndex += 1;
  }

  // Up to the boundary the plan is fixed, so its times are too.
  const fixedUntil = boundary ?? { legIndex: route.legs.length, edgeIndexInLeg: 0 };
  while (legIndex < fixedUntil.legIndex) {
    const leg = route.legs[legIndex];
    if (leg === undefined) {
      break;
    }
    const orderId = orderAt(legIndex);
    const arrived = runSchedule(
      time,
      [{ travel: pathTime(leg.edgeIds.slice(edgeIndex), graph), orderId, window: windowIn(windows, orderId) }],
      serviceTimePerStop,
    );
    time = arrived.returnTime;
    committed.push(...arrived.stops);
    legIndex += 1;
    edgeIndex = 0;
  }

  if (boundary === null) {
    return {
      decisionTime: null,
      stepsAfterDecision: [],
      travelAfterDecision: 0,
      latenessAfterDecision: 0,
      stops: committed,
      returnTime: time,
      lateness: committed.reduce((sum, s) => sum + s.late, 0),
    };
  }

  const steps = route.legs.slice(boundary.legIndex).map((leg): PlannedStep => {
    const from = leg.legIndex === boundary.legIndex ? boundary.edgeIndexInLeg : 0;
    const orderId = orderAt(leg.legIndex);
    return {
      travel: pathTime(leg.edgeIds.slice(from), graph),
      orderId,
      window: windowIn(windows, orderId),
    };
  });
  const rest = runSchedule(time, steps, serviceTimePerStop);
  return {
    decisionTime: time,
    stepsAfterDecision: steps,
    travelAfterDecision: rest.travel,
    latenessAfterDecision: rest.lateness,
    stops: [...committed, ...rest.stops],
    returnTime: rest.returnTime,
    lateness: rest.lateness + committed.reduce((sum, s) => sum + s.late, 0),
  };
}

/** The latest instant at which the vehicle's current trip may end. */
export function tripDeadline(
  state: Pick<VehicleSimulationState, "departedAtSimTime">,
  simTime: number,
  rules: TimeRules,
): number {
  return (state.departedAtSimTime ?? simTime) + rules.maxRouteDuration;
}

function windowIn(
  windows: ReadonlyMap<string, SoftTimeWindow>,
  orderId: string | null,
): SoftTimeWindow | undefined {
  return orderId === null ? undefined : windows.get(orderId);
}

function pathTime(edgeIds: readonly string[], graph: RoadGraph): number {
  return edgeIds.reduce((sum, id) => sum + estimate(graph.getEdge(id)), 0);
}

/** Planning estimate only: a closed edge counts at base weight. */
function estimate(edge: RoadEdge): number {
  return edge.status === "closed" ? edge.baseWeight : edge.currentWeight;
}
