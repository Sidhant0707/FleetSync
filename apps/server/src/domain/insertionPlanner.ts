import { planFallback } from "./fallbackPlanner.js";
import { checkFleetInvariants } from "./fleetInvariants.js";
import type { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute, RouteLeg, RouteLegKind } from "./routeExpansion.js";
import { resolveRepairBoundary } from "./routeRepair.js";
import {
  projectRoute,
  runSchedule,
  TIME_TOLERANCE,
  tripDeadline,
  windowsOf,
  type PlannedStep,
  type TimeRules,
} from "./schedule.js";
import type { SequenceLimits, SequenceScore } from "./sequenceOptimizer.js";
import { shortestPath } from "./shortestPath.js";
import type {
  OrderAssignment,
  RouteProgressSnapshot,
  VehicleSimulationState,
} from "./simulation.js";
import type { Order, RoadEdge, Vehicle } from "./types.js";

/**
 * Mode C insertion of ONE unassigned order (Phase 3, M8.2, design v2.3).
 * Pure: it reads the snapshot, the graph and the engine's assignment map and
 * returns a plan for `SimulationEngine.replaceCommittedPlan`; it never
 * touches the engine.
 *
 * Candidates: every vehicle still in service, i.e. that has neither completed
 * its route nor broken down (ascending vehicle ID) and every leg L of its modifiable part (ascending), i.e. from
 * the M2 boundary leg to the depot return. Inserting the order o into L
 * replaces L's not-yet-committed part by two shortest paths, s -> o and
 * o -> L's end, where s is L's start node, or, for the boundary leg with a
 * committed prefix, the decision node after that prefix (the prefix and the
 * in-flight edge are kept and cancel out).
 *
 * Cost (design v2.1, correction 3):
 *   delta = c(s, o) + c(o, end(L)) - C_existing(L)
 * where c is the directed shortest-path cost on the current graph and
 * C_existing(L) is the cost of L's ACTUAL remaining edges at their CURRENT
 * weights (from the boundary position on for the boundary leg). It is not
 * the stored leg duration (a planning-time snapshot) and not a fresh
 * c(s, end(L)): a kept path may be costlier than the current shortest path.
 *
 * A position is feasible when both paths exist (shortest paths use open
 * edges only), every other modifiable edge of the route is open (the engine
 * accepts only open edges after the boundary), and the vehicle's capacity
 * holds with the order added (demand of every order assigned to it in the
 * engine map, served included; design v2.2). Capacity holds per trip: what
 * the vehicle delivered on an earlier trip no longer counts (M11). The lowest delta wins; ties by
 * vehicle ID, then position. Only leg L changes (into two legs); every other
 * leg keeps its edges and arrival order; later legs are renumbered and their
 * sequence numbers move up by one. Deterministic, no wall clock.
 *
 * Time (M12, only with `time`): delta also counts the late minutes the order
 * adds, its own and those of the stops after it, times the lateness weight. A
 * position is infeasible if the vehicle would then miss its maximum route
 * duration. Lateness alone never makes a position infeasible.
 */

export interface InsertionInput {
  readonly snapshot: Pick<RouteProgressSnapshot, "simTime" | "routes" | "vehicleStates"> &
    Partial<Pick<RouteProgressSnapshot, "finishedTrips">>;
  /** Current graph. Read only. */
  readonly graph: RoadGraph;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
  /** The engine's assignment map (getOrderAssignments). */
  readonly assignments: readonly OrderAssignment[];
  /** The unassigned order to insert. */
  readonly orderId: string;
  /** Windows, lateness and the route limit (M12). Left out: ignored. */
  readonly time?: TimeRules | undefined;
  /**
   * With `time`, for an order whose window opens later: skip a position (mode
   * C) if it keeps the vehicle out more than this many minutes longer, waiting
   * and weighted lateness included.
   */
  readonly maxExtraTime?: number | undefined;
}

export interface InsertionCandidate {
  readonly vehicleId: string;
  /** Index of the leg L that is split, in the current route. */
  readonly legIndex: number;
  /** Position among the vehicle's modifiable legs: 0 = the boundary leg. */
  readonly position: number;
  readonly delta: number;
  /** Only with `time`: the late minutes counted in `delta` (M12). */
  readonly latenessAdded?: number;
}

export type InsertionPlan =
  | {
      readonly kind: "inserted";
      readonly orderId: string;
      readonly vehicleId: string;
      readonly routeId: string;
      readonly legIndex: number;
      readonly position: number;
      readonly delta: number;
      readonly latenessAdded?: number;
      readonly fromVersion: number;
      readonly toVersion: number;
      readonly route: ExpandedRoute;
      readonly expectedSimTime: number;
      readonly expectedRoute: ExpandedRoute;
      readonly expectedVehicleState: VehicleSimulationState;
      /** Feasible candidates considered, best first (for tests and reports). */
      readonly candidates: readonly InsertionCandidate[];
    }
  | {
      /** No vehicle can take the order at any position (mode B is next). */
      readonly kind: "no_feasible_position";
      readonly orderId: string;
    };

export type InsertionResult =
  | { readonly ok: true; readonly plan: InsertionPlan }
  | {
      readonly ok: false;
      readonly reason: "INCONSISTENT_INPUT" | "ORDER_NOT_UNASSIGNED";
      readonly detail: string;
    };

export function planInsertion(input: InsertionInput): InsertionResult {
  const { snapshot, graph, orderId } = input;

  const entry = input.assignments.find((a) => a.orderId === orderId);
  if (entry === undefined || entry.state !== "unassigned") {
    return failure(
      "ORDER_NOT_UNASSIGNED",
      `Order ${orderId} is ${entry === undefined ? "not registered" : entry.state}`,
    );
  }
  const order = input.orders.find((o) => o.id === orderId);
  if (order === undefined || !graph.hasNode(order.nodeId)) {
    return failure("INCONSISTENT_INPUT", `Order ${orderId} is unknown or not on the graph`);
  }

  const assignedDemand = demandByVehicle(input);
  const { time } = input;
  const windows = windowsOf(time === undefined ? [] : input.orders);

  interface Best extends InsertionCandidate {
    readonly route: ExpandedRoute;
    readonly state: VehicleSimulationState;
    readonly s: string;
    readonly kept: number;
    readonly toOrder: readonly string[];
    readonly fromOrder: readonly string[];
  }
  const feasible: Best[] = [];

  const vehicleIds = [...input.vehicles.map((v) => v.id)].sort(compareIds);
  for (const vehicleId of vehicleIds) {
    const vehicle = input.vehicles.find((v) => v.id === vehicleId);
    const route = snapshot.routes.find((r) => r.vehicleId === vehicleId);
    const state = snapshot.vehicleStates.find((s) => s.vehicleId === vehicleId);
    if (vehicle === undefined || route === undefined || state === undefined) {
      continue; // a vehicle without a committed route cannot take an order
    }
    if (state.phase === "completed" || state.phase === "broken_down") {
      continue; // home: a next trip is a dispatch (M11); broken down (M9)
    }
    if ((assignedDemand.get(vehicleId) ?? 0) + order.demand > vehicle.capacity) {
      continue;
    }

    const boundaryResult = resolveRepairBoundary(route, state, graph);
    if (!boundaryResult.ok) {
      return failure("INCONSISTENT_INPUT", boundaryResult.detail);
    }
    const boundary = boundaryResult.boundary;
    if (boundary === null) {
      continue;
    }
    const b = boundary.modifiableFrom.legIndex;
    const keptOnBoundary = boundary.modifiableFrom.edgeIndexInLeg;

    // Closed edges in each modifiable leg's replaceable part.
    const closedIn = (leg: RouteLeg): boolean => {
      const from = leg.legIndex === b ? keptOnBoundary : 0;
      return leg.edgeIds.slice(from).some((id) => graph.getEdge(id).status === "closed");
    };
    const modifiable = route.legs.slice(b);
    const timed = time === undefined ? null : timedRoute({ route, state, boundary: boundary.modifiableFrom, snapshot, graph, windows, time });

    for (const leg of modifiable) {
      // Every OTHER modifiable leg must be fully open.
      if (modifiable.some((other) => other.legIndex !== leg.legIndex && closedIn(other))) {
        continue;
      }
      const kept = leg.legIndex === b ? keptOnBoundary : 0;
      const s = leg.legIndex === b ? boundary.decisionNodeId : leg.fromNodeId;
      const toOrder = shortestPath(graph, s, order.nodeId);
      const fromOrder = shortestPath(graph, order.nodeId, leg.toNodeId);
      if (!toOrder.reachable || !fromOrder.reachable) {
        continue;
      }
      const existing = leg.edgeIds.slice(kept).reduce((sum, id) => sum + estimate(graph.getEdge(id)), 0);
      let delta = toOrder.distance + fromOrder.distance - existing;
      let latenessAdded: number | null = null;
      if (time !== undefined && timed !== null) {
        const after = scheduleWith(timed, leg.legIndex - b, order, toOrder.distance, fromOrder.distance, time);
        latenessAdded = after.lateness - timed.lateness;
        delta += time.latenessWeight * latenessAdded;
        const extraTime =
          after.returnTime - timed.returnTime - time.serviceTimePerStop + time.latenessWeight * latenessAdded;
        if (
          after.returnTime > timed.deadline + TIME_TOLERANCE ||
          (input.maxExtraTime !== undefined && extraTime > input.maxExtraTime + TIME_TOLERANCE)
        ) {
          continue;
        }
      }
      feasible.push({
        vehicleId,
        legIndex: leg.legIndex,
        position: leg.legIndex - b,
        delta,
        ...(latenessAdded === null ? {} : { latenessAdded }),
        route,
        state,
        s,
        kept,
        toOrder: toOrder.edgePath,
        fromOrder: fromOrder.edgePath,
      });
    }
  }

  feasible.sort(
    (x, y) => x.delta - y.delta || compareIds(x.vehicleId, y.vehicleId) || x.position - y.position,
  );
  const best = feasible[0];
  if (best === undefined) {
    return ok({ kind: "no_feasible_position", orderId });
  }

  const built = splitLeg(best.route, best.legIndex, best.kept, orderId, order.nodeId, best.toOrder, best.fromOrder, graph);

  // Structural pre-check with the same invariants the planners use (the new
  // order is not in the map yet, so no assignment map is passed).
  const report = checkFleetInvariants({
    snapshot: {
      routes: snapshot.routes.map((r) => (r === best.route ? built : r)),
      vehicleStates: snapshot.vehicleStates.map((st) =>
        st === best.state ? { ...st, routeVersion: built.version } : st,
      ),
    },
    graph,
    orders: input.orders,
    vehicles: input.vehicles,
  });
  const own = report.violations.filter(
    (v) => v.vehicleId === best.vehicleId && v.invariant !== "CAPACITY",
  );
  if (own.length > 0) {
    return failure("INCONSISTENT_INPUT", own.map((v) => `${v.invariant}: ${v.detail}`).join("; "));
  }

  return ok({
    kind: "inserted",
    orderId,
    vehicleId: best.vehicleId,
    routeId: best.route.routeId,
    legIndex: best.legIndex,
    position: best.position,
    delta: best.delta,
    ...(best.latenessAdded === undefined ? {} : { latenessAdded: best.latenessAdded }),
    fromVersion: best.route.version,
    toVersion: built.version,
    route: built,
    expectedSimTime: snapshot.simTime,
    expectedRoute: best.route,
    expectedVehicleState: best.state,
    candidates: Object.freeze(
      feasible.map((c) =>
        Object.freeze({
          vehicleId: c.vehicleId,
          legIndex: c.legIndex,
          position: c.position,
          delta: c.delta,
          ...(c.latenessAdded === undefined ? {} : { latenessAdded: c.latenessAdded }),
        }),
      ),
    ),
  });
}

/** The changeable rest of a route with its times (M12). */
interface TimedRoute {
  readonly startTime: number;
  readonly steps: readonly PlannedStep[];
  readonly returnTime: number;
  readonly lateness: number;
  readonly deadline: number;
}

function timedRoute(input: {
  readonly route: ExpandedRoute;
  readonly state: VehicleSimulationState;
  readonly boundary: NonNullable<Parameters<typeof projectRoute>[0]["boundary"]>;
  readonly snapshot: Pick<RouteProgressSnapshot, "simTime">;
  readonly graph: RoadGraph;
  readonly windows: ReturnType<typeof windowsOf>;
  readonly time: TimeRules;
}): TimedRoute | null {
  const { time, snapshot, state } = input;
  const projection = projectRoute({
    ...input,
    simTime: snapshot.simTime,
    serviceTimePerStop: time.serviceTimePerStop,
  });
  if (projection === null || projection.decisionTime === null) {
    return null; // cannot happen for a vehicle with a boundary
  }
  return {
    startTime: projection.decisionTime,
    steps: projection.stepsAfterDecision,
    returnTime: projection.returnTime,
    lateness: projection.latenessAfterDecision,
    deadline: tripDeadline(state, snapshot.simTime, time),
  };
}

/** The schedule of a route whose step `position` makes a detour to `order`. */
function scheduleWith(
  timed: TimedRoute,
  position: number,
  order: Order,
  toOrder: number,
  fromOrder: number,
  time: TimeRules,
): ReturnType<typeof runSchedule> {
  const split = timed.steps[position] as PlannedStep;
  return runSchedule(
    timed.startTime,
    [
      ...timed.steps.slice(0, position),
      { travel: toOrder, orderId: order.id, window: order.window },
      { ...split, travel: fromOrder },
      ...timed.steps.slice(position + 1),
    ],
    time.serviceTimePerStop,
  );
}

/**
 * Demand of every order assigned to each vehicle in the engine map, served
 * ones included, except those delivered on a trip that is over (M11).
 */
function demandByVehicle(
  input: Pick<InsertionInput, "snapshot" | "orders" | "assignments">,
): ReadonlyMap<string, number> {
  const earlier = new Set(
    (input.snapshot.finishedTrips ?? []).flatMap((trip) => trip.vehicleState.servedOrderIds),
  );
  const demandOf = (id: string): number => input.orders.find((o) => o.id === id)?.demand ?? 0;
  const demand = new Map<string, number>();
  for (const a of input.assignments) {
    if (a.state === "assigned" && a.vehicleId !== null && !earlier.has(a.orderId)) {
      demand.set(a.vehicleId, (demand.get(a.vehicleId) ?? 0) + demandOf(a.orderId));
    }
  }
  return demand;
}

/**
 * The route with leg `legIndex` split at the new order: [kept prefix] + s->o
 * arriving at the order, then o -> the leg's end with the leg's original
 * arrival. Sequence numbers are recounted 1..n over the whole route, which
 * leaves every leg before the split unchanged.
 */
function splitLeg(
  route: ExpandedRoute,
  legIndex: number,
  kept: number,
  orderId: string,
  orderNodeId: string,
  toOrder: readonly string[],
  fromOrder: readonly string[],
  graph: RoadGraph,
): ExpandedRoute {
  const leg = route.legs[legIndex] as RouteLeg;
  const prefix = leg.edgeIds.slice(0, kept);
  const shape: Omit<RouteLeg, "legIndex" | "kind" | "arrivalSequenceNo">[] = [
    ...route.legs.slice(0, legIndex),
    {
      fromNodeId: leg.fromNodeId,
      toNodeId: orderNodeId,
      arrivalOrderId: orderId,
      edgeIds: [...prefix, ...toOrder],
      duration: [...prefix, ...toOrder].reduce((sum, id) => sum + estimate(graph.getEdge(id)), 0),
    },
    {
      fromNodeId: orderNodeId,
      toNodeId: leg.toNodeId,
      arrivalOrderId: leg.arrivalOrderId,
      edgeIds: [...fromOrder],
      duration: fromOrder.reduce((sum, id) => sum + estimate(graph.getEdge(id)), 0),
    },
    ...route.legs.slice(legIndex + 1),
  ];

  const count = shape.length;
  let sequenceNo = 0;
  const legs: RouteLeg[] = shape.map((l, index) => {
    const arrivalSequenceNo = l.arrivalOrderId === null ? null : ++sequenceNo;
    return Object.freeze({
      legIndex: index,
      kind: legKind(index, count),
      fromNodeId: l.fromNodeId,
      toNodeId: l.toNodeId,
      arrivalOrderId: l.arrivalOrderId,
      arrivalSequenceNo,
      edgeIds: Object.freeze([...l.edgeIds]),
      duration: l.duration,
    });
  });

  return Object.freeze({
    routeId: route.routeId,
    vehicleId: route.vehicleId,
    version: route.version + 1,
    depotNodeId: route.depotNodeId,
    legs: Object.freeze(legs),
    totalTravelTime: legs.reduce((sum, l) => sum + l.duration, 0),
  });
}

function legKind(legIndex: number, count: number): RouteLegKind {
  if (legIndex === count - 1) {
    return "stop_to_depot";
  }
  return legIndex === 0 ? "depot_to_stop" : "stop_to_stop";
}

/** Planning estimate only: closed edges count at base weight. */
function estimate(edge: RoadEdge): number {
  return edge.status === "closed" ? edge.baseWeight : edge.currentWeight;
}

function ok(plan: InsertionPlan): InsertionResult {
  return Object.freeze({ ok: true, plan: Object.freeze(plan) });
}

function failure(reason: "INCONSISTENT_INPUT" | "ORDER_NOT_UNASSIGNED", detail: string): InsertionResult {
  return Object.freeze({ ok: false, reason, detail });
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Mode B (M8.3): per-vehicle re-plan with the order added
// ---------------------------------------------------------------------------

/**
 * Mode B for ONE unassigned order (design v2.3): when mode C finds no
 * position, every eligible vehicle (not completed, capacity for the order,
 * something modifiable left) is re-planned with `planFallback` (warm start,
 * bounded) with the order added as its only extra stop. Per-vehicle
 * re-sequencing only (Q4): no other order moves between vehicles.
 *
 * A vehicle's result counts only if it is a re-plan that serves the order
 * and drops and removes nothing (the insertion must not turn into a repair
 * that strands another order). The vehicle's own UNREACHABLE orders are not
 * offered, and cancelled orders are not excluded, so a pending skip stays
 * where it is.
 *
 * Vehicles are compared by the extra cost the order adds:
 *   delta = cost of the new remaining tour (from the decision node)
 *         - cost of the current remaining route's actual edges at current
 *           weights (from the boundary position; closed edges at base weight)
 * which is the same quantity mode C prices, lateness included with `time`
 * (M12). A plan that takes an order off to keep the route limit does not
 * count either. Ties by vehicle ID.
 */
export interface ModeBInput extends InsertionInput, SequenceLimits {}

export type ModeBPlan =
  | {
      readonly kind: "replanned";
      readonly orderId: string;
      readonly vehicleId: string;
      readonly routeId: string;
      readonly delta: number;
      /** Only with `time`: the late minutes counted in `delta` (M12). */
      readonly latenessAdded?: number;
      readonly fromVersion: number;
      readonly toVersion: number;
      readonly route: ExpandedRoute;
      /** Remaining orders of the vehicle in their new order, the new one included. */
      readonly sequence: readonly string[];
      readonly score: SequenceScore;
      readonly evaluations: number;
      readonly limitReached: boolean;
      readonly expectedSimTime: number;
      readonly expectedRoute: ExpandedRoute;
      readonly expectedVehicleState: VehicleSimulationState;
      readonly candidates: readonly ModeBCandidate[];
    }
  | { readonly kind: "no_feasible_plan"; readonly orderId: string };

export interface ModeBCandidate {
  readonly vehicleId: string;
  readonly delta: number;
}

export type ModeBResult =
  | { readonly ok: true; readonly plan: ModeBPlan }
  | {
      readonly ok: false;
      readonly reason: "INCONSISTENT_INPUT" | "ORDER_NOT_UNASSIGNED";
      readonly detail: string;
    };

export function planInsertionModeB(input: ModeBInput): ModeBResult {
  const { snapshot, graph, orderId } = input;
  const entry = input.assignments.find((a) => a.orderId === orderId);
  if (entry === undefined || entry.state !== "unassigned") {
    return Object.freeze({
      ok: false,
      reason: "ORDER_NOT_UNASSIGNED",
      detail: `Order ${orderId} is ${entry === undefined ? "not registered" : entry.state}`,
    });
  }
  const order = input.orders.find((o) => o.id === orderId);
  if (order === undefined || !graph.hasNode(order.nodeId)) {
    return Object.freeze({ ok: false, reason: "INCONSISTENT_INPUT", detail: `Order ${orderId} is unknown or not on the graph` });
  }

  const assignedDemand = demandByVehicle(input);

  interface Option {
    readonly vehicleId: string;
    readonly delta: number;
    readonly latenessAdded: number | null;
    readonly plan: Extract<ReturnType<typeof planFallback>, { ok: true }>["plan"] & { kind: "replanned" };
  }
  const options: Option[] = [];

  for (const vehicleId of input.vehicles.map((v) => v.id).sort(compareIds)) {
    const vehicle = input.vehicles.find((v) => v.id === vehicleId);
    const route = snapshot.routes.find((r) => r.vehicleId === vehicleId);
    const state = snapshot.vehicleStates.find((s) => s.vehicleId === vehicleId);
    if (
      vehicle === undefined ||
      route === undefined ||
      state === undefined ||
      state.phase === "completed" ||
      state.phase === "broken_down"
    ) {
      continue;
    }
    if ((assignedDemand.get(vehicleId) ?? 0) + order.demand > vehicle.capacity) {
      continue;
    }
    const result = planFallback({
      snapshot,
      graph,
      orders: input.orders,
      vehicles: input.vehicles,
      vehicleId,
      heldOrderIds: [orderId],
      time: input.time,
      ...(input.moves === undefined ? {} : { moves: input.moves }),
      ...(input.maxPasses === undefined ? {} : { maxPasses: input.maxPasses }),
      ...(input.maxEvaluations === undefined ? {} : { maxEvaluations: input.maxEvaluations }),
    });
    if (!result.ok) {
      return Object.freeze({ ok: false, reason: "INCONSISTENT_INPUT", detail: result.detail });
    }
    const plan = result.plan;
    if (
      plan.kind !== "replanned" ||
      !plan.reinserted.includes(orderId) ||
      plan.dropped.length > 0 ||
      (plan.outOfTime ?? []).length > 0 ||
      plan.removed.length > 0
    ) {
      continue;
    }
    const boundary = resolveRepairBoundary(route, state, graph);
    if (!boundary.ok || boundary.boundary === null) {
      continue; // cannot happen after a re-plan; kept as a guard
    }
    const b = boundary.boundary.modifiableFrom.legIndex;
    const kept = boundary.boundary.modifiableFrom.edgeIndexInLeg;
    const current = route.legs
      .slice(b)
      .flatMap((leg) => (leg.legIndex === b ? leg.edgeIds.slice(kept) : leg.edgeIds))
      .reduce((sum, id) => sum + estimate(graph.getEdge(id)), 0);
    const { time } = input;
    if (time === undefined) {
      options.push({ vehicleId, delta: plan.score.cost - current, latenessAdded: null, plan });
      continue;
    }
    const latenessBefore =
      projectRoute({
        route,
        state,
        boundary: boundary.boundary.modifiableFrom,
        simTime: snapshot.simTime,
        graph,
        windows: windowsOf(input.orders),
        serviceTimePerStop: time.serviceTimePerStop,
      })?.latenessAfterDecision ?? 0;
    options.push({
      vehicleId,
      delta: plan.score.cost - (current + time.latenessWeight * latenessBefore),
      latenessAdded: (plan.score.lateness ?? 0) - latenessBefore,
      plan,
    });
  }

  options.sort((x, y) => x.delta - y.delta || compareIds(x.vehicleId, y.vehicleId));
  const best = options[0];
  if (best === undefined) {
    return Object.freeze({ ok: true, plan: Object.freeze({ kind: "no_feasible_plan", orderId }) });
  }
  const p = best.plan;
  return Object.freeze({
    ok: true,
    plan: Object.freeze({
      kind: "replanned",
      orderId,
      vehicleId: best.vehicleId,
      routeId: p.routeId,
      delta: best.delta,
      ...(best.latenessAdded === null ? {} : { latenessAdded: best.latenessAdded }),
      fromVersion: p.fromVersion,
      toVersion: p.toVersion,
      route: p.route,
      sequence: p.sequence,
      score: p.score,
      evaluations: p.evaluations,
      limitReached: p.limitReached,
      expectedSimTime: p.expectedSimTime,
      expectedRoute: p.expectedRoute,
      expectedVehicleState: p.expectedVehicleState,
      candidates: Object.freeze(options.map((o) => Object.freeze({ vehicleId: o.vehicleId, delta: o.delta }))),
    }),
  });
}
