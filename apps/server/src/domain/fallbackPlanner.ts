import { checkFleetInvariants } from "./fleetInvariants.js";
import type { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute, RouteLeg, RouteLegKind } from "./routeExpansion.js";
import { resolveRepairBoundary } from "./routeRepair.js";
import {
  planFeasibleSequence,
  type SequenceLimits,
  type SequenceScore,
  type SequenceStop,
} from "./sequenceOptimizer.js";
import {
  projectRoute,
  TIME_TOLERANCE,
  tripDeadline,
  windowsOf,
  type RouteProjection,
  type TimeRules,
} from "./schedule.js";
import { shortestPath } from "./shortestPath.js";
import type {
  RouteProgressSnapshot,
  VehicleSimulationState,
} from "./simulation.js";
import { buildCostMatrix, getCost } from "./travelCost.js";
import type { Order, RoadEdge, Vehicle } from "./types.js";

/**
 * Warm-started bounded fallback for ONE vehicle (Phase 3, M5.3, mode B).
 * Pure: it reads the snapshot and the graph and returns a plan for
 * `SimulationEngine.replaceCommittedPlan`; it never touches the engine.
 *
 * Used when localized repair (M4, fixed stop sequence) could not make the
 * vehicle's remaining route feasible, and to re-insert orders the vehicle
 * still carries but had to drop earlier (its UNREACHABLE pool).
 *
 *   1. The committed part is fixed: legs before the M2 boundary and the
 *      boundary leg's edges up to it. The vehicle decides at the boundary's
 *      decision node.
 *   2. Stops to plan: the remaining arrival orders in their current order
 *      (the warm start), then this vehicle's held orders (sorted by ID).
 *   3. Directed shortest-path costs on the current graph between the
 *      decision node, the stops and the depot (existing buildCostMatrix).
 *   4. planFeasibleSequence: 2-opt/Or-opt re-sequencing, dropping only stops
 *      that cannot be part of any feasible tour. No tour at all when the
 *      depot cannot be reached from the decision node: DEPOT_UNREACHABLE.
 *   5. Legs are rebuilt with shortestPath and the plan is checked with the
 *      fleet invariants before it is offered.
 *
 * Churn guard: a vehicle whose committed plan is already feasible (no closed
 * edge in its modifiable suffix) and for which no held order can be
 * re-inserted is left alone (PLAN_ALREADY_FEASIBLE), even if a cheaper order
 * exists. Orders never move to another vehicle.
 *
 * Time (M12, only with `time`): lateness is part of the cost, and the route has
 * to end within the maximum route duration. Orders that do not fit into it are
 * taken off and reported as `outOfTime`, not as dropped: they can be reached,
 * just not by this vehicle in time. A route that misses the limit although it
 * need not is not "already feasible". With `reduceLateness` a feasible route
 * that is late somewhere is also changed if this lowers its cost.
 */

export interface FallbackInput extends SequenceLimits {
  readonly snapshot: Pick<RouteProgressSnapshot, "simTime" | "routes" | "vehicleStates">;
  /** Current graph, after the event. Read only. */
  readonly graph: RoadGraph;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
  readonly vehicleId: string;
  /** Orders this vehicle carries but that are not on its route (UNREACHABLE). */
  readonly heldOrderIds: readonly string[];
  /**
   * Initial order for the search. "warm" (default, mode B): the current
   * order. "cold": a fresh nearest-neighbour order from the decision node,
   * ignoring the current plan (the evaluation's cold reference strategy).
   */
  readonly start?: "warm" | "cold";
  /**
   * Default true: leave a feasible plan alone unless an order can be
   * re-inserted. False re-plans anyway (cold reference); an identical result
   * is still reported as unchanged.
   */
  readonly churnGuard?: boolean;
  /**
   * Orders to take off the plan for good (cancelled orders, M7.3). They are
   * never planned or held and never reported as dropped; the ones that were
   * on the route are reported as `removed`. Removing an order is a change,
   * so the churn guard never keeps a plan that still contains one. Default:
   * none, which leaves every other behaviour unchanged.
   */
  readonly excludedOrderIds?: readonly string[];
  /** Windows, lateness and the route limit (M12). Left out: ignored. */
  readonly time?: TimeRules | undefined;
  /** See the module doc (M12). Default false. */
  readonly reduceLateness?: boolean;
}

interface FallbackBase {
  readonly vehicleId: string;
  readonly routeId: string;
  readonly routeVersion: number;
}

export type FallbackPlan =
  | (FallbackBase & {
      readonly kind: "replanned";
      readonly fromVersion: number;
      readonly toVersion: number;
      readonly route: ExpandedRoute;
      /** Remaining orders in their new order. */
      readonly sequence: readonly string[];
      /** Remaining orders taken off the route (now UNREACHABLE). */
      readonly dropped: readonly string[];
      /** Held orders put back on the route. */
      readonly reinserted: readonly string[];
      /** Held orders that still cannot be served. */
      readonly stillHeld: readonly string[];
      /** With `time`: remaining or held orders it cannot serve in time (M12). */
      readonly outOfTime?: readonly string[];
      /** Excluded (cancelled) orders taken off the route; see excludedOrderIds. */
      readonly removed: readonly string[];
      readonly initialScore: SequenceScore;
      readonly score: SequenceScore;
      readonly evaluations: number;
      readonly limitReached: boolean;
      readonly expectedSimTime: number;
      readonly expectedRoute: ExpandedRoute;
      readonly expectedVehicleState: VehicleSimulationState;
    })
  | (FallbackBase & {
      readonly kind: "unchanged";
      readonly reason: "NOTHING_MODIFIABLE" | "PLAN_ALREADY_FEASIBLE";
      readonly stillHeld: readonly string[];
      /** With `time`: held orders it can reach again, but not in time (M12). */
      readonly outOfTime?: readonly string[];
    })
  | (FallbackBase & {
      readonly kind: "failed";
      readonly reason: "DEPOT_UNREACHABLE" | "VALIDATION_FAILED";
      readonly detail: string;
    });

export type FallbackResult =
  | { readonly ok: true; readonly plan: FallbackPlan }
  | { readonly ok: false; readonly reason: "INCONSISTENT_INPUT"; readonly detail: string };

export function planFallback(input: FallbackInput): FallbackResult {
  const { snapshot, graph } = input;
  const route = snapshot.routes.find((r) => r.vehicleId === input.vehicleId);
  const state = snapshot.vehicleStates.find((s) => s.vehicleId === input.vehicleId);
  if (route === undefined || state === undefined) {
    return inconsistent(`No committed route and state for vehicle ${input.vehicleId}`);
  }

  const base = {
    vehicleId: route.vehicleId,
    routeId: route.routeId,
    routeVersion: route.version,
  };
  const excluded = new Set(input.excludedOrderIds ?? []);
  const held = [...new Set(input.heldOrderIds)]
    .filter((id) => !excluded.has(id))
    .sort(compareIds);

  const onRoute = new Set(
    route.legs.flatMap((leg) => (leg.arrivalOrderId === null ? [] : [leg.arrivalOrderId])),
  );
  for (const orderId of held) {
    if (onRoute.has(orderId)) {
      return inconsistent(`Held order ${orderId} is also on route ${route.routeId}`);
    }
  }

  const boundaryResult = resolveRepairBoundary(route, state, graph);
  if (!boundaryResult.ok) {
    return inconsistent(boundaryResult.detail);
  }
  const boundary = boundaryResult.boundary;
  if (boundary === null) {
    return ok({
      ...base,
      kind: "unchanged",
      reason: "NOTHING_MODIFIABLE",
      stillHeld: held,
      ...(input.time === undefined ? {} : { outOfTime: [] }),
    });
  }

  const b = boundary.modifiableFrom.legIndex;
  const kept = boundary.modifiableFrom.edgeIndexInLeg;
  const decision = boundary.decisionNodeId;

  const remainingOnRoute = route.legs
    .slice(b)
    .flatMap((leg) => (leg.arrivalOrderId === null ? [] : [leg.arrivalOrderId]));
  const remaining = remainingOnRoute.filter((id) => !excluded.has(id));
  const removed = remainingOnRoute.filter((id) => excluded.has(id));

  const stops: SequenceStop[] = [];
  for (const orderId of [...remaining, ...held]) {
    const order = input.orders.find((o) => o.id === orderId);
    if (order === undefined || !graph.hasNode(order.nodeId)) {
      return inconsistent(`Order ${orderId} is unknown or not on the graph`);
    }
    stops.push(
      input.time === undefined
        ? { id: orderId, nodeId: order.nodeId }
        : { id: orderId, nodeId: order.nodeId, window: order.window },
    );
  }

  const { time } = input;
  const projection =
    time === undefined
      ? null
      : projectRoute({
          route,
          state,
          boundary: boundary.modifiableFrom,
          simTime: snapshot.simTime,
          graph,
          windows: windowsOf(input.orders),
          serviceTimePerStop: time.serviceTimePerStop,
        });
  const timing =
    time === undefined || projection === null || projection.decisionTime === null
      ? undefined
      : {
          startTime: projection.decisionTime,
          deadline: tripDeadline(state, snapshot.simTime, time),
          serviceTimePerStop: time.serviceTimePerStop,
          latenessWeight: time.latenessWeight,
        };

  const matrix = buildCostMatrix({
    graph,
    nodeIds: [decision, route.depotNodeId, ...stops.map((s) => s.nodeId)],
  });
  const cost = (from: string, to: string): number =>
    getCost(matrix, from, to)?.distance ?? Number.POSITIVE_INFINITY;
  const sequence = planFeasibleSequence({
    startNodeId: decision,
    endNodeId: route.depotNodeId,
    stops: input.start === "cold" ? nearestNeighbourOrder(decision, stops, cost) : stops,
    cost,
    timing,
    ...(input.moves === undefined ? {} : { moves: input.moves }),
    ...(input.maxPasses === undefined ? {} : { maxPasses: input.maxPasses }),
    ...(input.maxEvaluations === undefined ? {} : { maxEvaluations: input.maxEvaluations }),
  });

  if (!sequence.depotReachable) {
    return ok({
      ...base,
      kind: "failed",
      reason: "DEPOT_UNREACHABLE",
      detail: `Depot ${route.depotNodeId} cannot be reached from ${decision}`,
    });
  }

  const chosen = new Set(sequence.order);
  const outOfTime = Object.freeze([...sequence.outOfTime].sort(compareIds));
  const late = time === undefined ? {} : { outOfTime };
  const reinserted = held.filter((id) => chosen.has(id));
  const stillHeld = held.filter((id) => !chosen.has(id) && !outOfTime.includes(id));
  const dropped = remaining.filter((id) => !chosen.has(id) && !outOfTime.includes(id));

  // Churn guard: a feasible committed plan is only changed to re-insert, or
  // for the two time reasons of M12.
  if (
    (input.churnGuard ?? true) &&
    reinserted.length === 0 &&
    removed.length === 0 &&
    !suffixHasClosedEdge(route, b, kept, graph) &&
    !(timing !== undefined && projection !== null &&
      (missesLimit(projection, timing.startTime + cost(decision, route.depotNodeId), timing.deadline) ||
        (input.reduceLateness === true &&
          projection.latenessAfterDecision > TIME_TOLERANCE &&
          sequence.score.cost <
            projection.travelAfterDecision +
              timing.latenessWeight * projection.latenessAfterDecision -
              TIME_TOLERANCE)))
  ) {
    return ok({ ...base, kind: "unchanged", reason: "PLAN_ALREADY_FEASIBLE", stillHeld, ...late });
  }

  const nodeOf = new Map(stops.map((s) => [s.id, s.nodeId]));
  const built = buildPlanRoute(route, b, kept, decision, sequence.order, nodeOf, graph);
  if (typeof built === "string") {
    return ok({ ...base, kind: "failed", reason: "VALIDATION_FAILED", detail: built });
  }

  if (sameLegs(built, route)) {
    return ok({ ...base, kind: "unchanged", reason: "PLAN_ALREADY_FEASIBLE", stillHeld, ...late });
  }

  const heldAfter = new Map<string, string>();
  for (const id of [...stillHeld, ...dropped, ...outOfTime]) {
    heldAfter.set(id, route.vehicleId);
  }
  const report = checkFleetInvariants({
    snapshot: {
      routes: snapshot.routes.map((r) => (r === route ? built : r)),
      vehicleStates: snapshot.vehicleStates.map((s) =>
        s === state ? { ...s, routeVersion: built.version } : s,
      ),
    },
    graph,
    orders: input.orders,
    vehicles: input.vehicles,
    heldOrders: heldAfter,
  });
  const own = report.violations.filter((v) => v.vehicleId === route.vehicleId);
  if (own.length > 0 || report.hazards.some((h) => h.vehicleId === route.vehicleId)) {
    return ok({
      ...base,
      kind: "failed",
      reason: "VALIDATION_FAILED",
      detail:
        own.map((v) => `${v.invariant}: ${v.detail}`).join("; ") ||
        "the new plan still contains a closed edge",
    });
  }

  return ok({
    ...base,
    kind: "replanned",
    fromVersion: route.version,
    toVersion: built.version,
    route: built,
    sequence: Object.freeze([...sequence.order]),
    dropped: Object.freeze(dropped),
    reinserted: Object.freeze(reinserted),
    stillHeld: Object.freeze(stillHeld),
    ...late,
    removed: Object.freeze(removed),
    initialScore: sequence.initialScore,
    score: sequence.score,
    evaluations: sequence.evaluations,
    limitReached: sequence.limitReached,
    expectedSimTime: snapshot.simTime,
    expectedRoute: route,
    expectedVehicleState: state,
  });
}

/**
 * True if the route ends after its deadline although driving straight home
 * would end in time, or at least earlier.
 */
export function missesLimit(
  projection: Pick<RouteProjection, "returnTime">,
  earliestReturn: number,
  deadline: number,
): boolean {
  return projection.returnTime > Math.max(deadline, earliestReturn) + TIME_TOLERANCE;
}

/** The route with legs from `b` rebuilt for `orderIds`, or a problem. */
function buildPlanRoute(
  route: ExpandedRoute,
  b: number,
  kept: number,
  decision: string,
  orderIds: readonly string[],
  nodeOf: ReadonlyMap<string, string>,
  graph: RoadGraph,
): ExpandedRoute | string {
  const boundaryLeg = route.legs[b];
  if (boundaryLeg === undefined) {
    return `Route ${route.routeId} has no leg ${String(b)}`;
  }
  const prefix = boundaryLeg.edgeIds.slice(0, kept);
  const targets: { node: string; orderId: string | null }[] = [
    ...orderIds.map((id) => ({ node: nodeOf.get(id) ?? "", orderId: id })),
    { node: route.depotNodeId, orderId: null },
  ];
  const count = b + targets.length;

  const legs: RouteLeg[] = [...route.legs.slice(0, b)];
  let from = boundaryLeg.fromNodeId;
  let at = decision;

  for (const [offset, target] of targets.entries()) {
    const legIndex = b + offset;
    const path = shortestPath(graph, at, target.node);
    if (!path.reachable) {
      return `No path from ${at} to ${target.node} for leg ${String(legIndex)}`;
    }
    const edgeIds = offset === 0 ? [...prefix, ...path.edgePath] : [...path.edgePath];
    const isLast = legIndex === count - 1;
    legs.push(
      Object.freeze({
        legIndex,
        kind: legKind(legIndex, count),
        fromNodeId: from,
        toNodeId: target.node,
        arrivalOrderId: isLast ? null : target.orderId,
        arrivalSequenceNo: isLast ? null : legIndex + 1,
        edgeIds: Object.freeze(edgeIds),
        duration: edgeIds.reduce((sum, id) => sum + estimate(graph.getEdge(id)), 0),
      }),
    );
    from = target.node;
    at = target.node;
  }

  return Object.freeze({
    routeId: route.routeId,
    vehicleId: route.vehicleId,
    version: route.version + 1,
    depotNodeId: route.depotNodeId,
    legs: Object.freeze(legs),
    totalTravelTime: legs.reduce((sum, leg) => sum + leg.duration, 0),
  });
}

function suffixHasClosedEdge(
  route: ExpandedRoute,
  b: number,
  kept: number,
  graph: RoadGraph,
): boolean {
  return route.legs.slice(b).some((leg) =>
    leg.edgeIds
      .slice(leg.legIndex === b ? kept : 0)
      .some((id) => graph.getEdge(id).status === "closed"),
  );
}

/** Greedy nearest neighbour from `start`; ties by stop ID. */
export function nearestNeighbourOrder(
  start: string,
  stops: readonly SequenceStop[],
  cost: (from: string, to: string) => number,
): SequenceStop[] {
  const left = [...stops].sort((a, b) => compareIds(a.id, b.id));
  const order: SequenceStop[] = [];
  let at = start;
  while (left.length > 0) {
    let best = 0;
    for (let index = 1; index < left.length; index++) {
      const candidate = left[index];
      const current = left[best];
      if (
        candidate !== undefined &&
        current !== undefined &&
        cost(at, candidate.nodeId) < cost(at, current.nodeId)
      ) {
        best = index;
      }
    }
    const [next] = left.splice(best, 1);
    if (next === undefined) {
      break;
    }
    order.push(next);
    at = next.nodeId;
  }
  return order;
}

function sameLegs(a: ExpandedRoute, b: ExpandedRoute): boolean {
  return (
    a.legs.length === b.legs.length &&
    a.legs.every((leg, index) => {
      const other = b.legs[index];
      return (
        other !== undefined &&
        leg.arrivalOrderId === other.arrivalOrderId &&
        leg.toNodeId === other.toNodeId &&
        leg.edgeIds.length === other.edgeIds.length &&
        leg.edgeIds.every((id, i) => id === other.edgeIds[i])
      );
    })
  );
}

function legKind(legIndex: number, count: number): RouteLegKind {
  if (legIndex === count - 1) {
    return "stop_to_depot";
  }
  return legIndex === 0 ? "depot_to_stop" : "stop_to_stop";
}

/** Planning estimate only: closed (committed) edges count at base weight. */
function estimate(edge: RoadEdge): number {
  return edge.status === "closed" ? edge.baseWeight : edge.currentWeight;
}

function ok(plan: FallbackPlan): FallbackResult {
  return Object.freeze({ ok: true, plan: Object.freeze(plan) });
}

function inconsistent(detail: string): FallbackResult {
  return Object.freeze({ ok: false, reason: "INCONSISTENT_INPUT", detail });
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
