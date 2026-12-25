import { nearestNeighbourOrder } from "./fallbackPlanner.js";
import type { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute, RouteLeg } from "./routeExpansion.js";
import { planFeasibleSequence, type SequenceLimits, type SequenceStop } from "./sequenceOptimizer.js";
import { shortestPath } from "./shortestPath.js";
import type { RouteProgressSnapshot } from "./simulation.js";
import { buildCostMatrix, getCost } from "./travelCost.js";
import type { Order, Vehicle } from "./types.js";

/**
 * First route for ONE parked vehicle (Phase 3, M10). Pure: it reads the
 * snapshot and the graph and returns a route for
 * `SimulationEngine.dispatchVehicle`; it never touches the engine.
 *
 * Used for orders that no vehicle on the road can take (insertion modes C and
 * B both failed). A vehicle is parked when it never had a route and is not
 * broken down. A vehicle that completed its route is not parked: it is never
 * sent out again (M8, Q3).
 *
 *   1. Orders that have no path from the depot, or no path back, are left out.
 *   2. For every parked vehicle: the waiting orders that fit its capacity,
 *      taken greedily in ascending ID (one that does not fit is passed over,
 *      a later one may still fit).
 *   3. The vehicle that can take the most orders goes; ties by vehicle ID.
 *      One call plans one vehicle; the caller repeats for what is left.
 *   4. Its orders are planned together, before it leaves: nearest neighbour
 *      from the depot, then the bounded 2-opt/Or-opt search of the fallback.
 *      Sending it out for the first order and inserting the rest would let it
 *      commit to its first road too early.
 *
 * Deterministic: no clock, randomness or I/O.
 */

export interface DispatchInput extends SequenceLimits {
  readonly snapshot: Pick<RouteProgressSnapshot, "simTime" | "routes">;
  /** Current graph. Read only. */
  readonly graph: RoadGraph;
  readonly depotNodeId: string;
  readonly orders: readonly Order[];
  /** With registry statuses: a `broken_down` vehicle is never sent out. */
  readonly vehicles: readonly Vehicle[];
  /** Unassigned orders waiting for a vehicle. */
  readonly waitingOrderIds: readonly string[];
}

export type DispatchPlan =
  | {
      readonly kind: "dispatch";
      readonly vehicleId: string;
      readonly route: ExpandedRoute;
      /** The orders it serves, in visiting order. */
      readonly sequence: readonly string[];
      /** Travel time of the whole route at current weights. */
      readonly cost: number;
      readonly expectedSimTime: number;
    }
  | { readonly kind: "none"; readonly reason: "NO_PARKED_VEHICLE" | "NO_SERVABLE_ORDER" };

export type DispatchResult =
  | { readonly ok: true; readonly plan: DispatchPlan }
  | { readonly ok: false; readonly reason: "INCONSISTENT_INPUT"; readonly detail: string };

export function planDispatch(input: DispatchInput): DispatchResult {
  const { snapshot, graph, depotNodeId } = input;

  const waiting: Order[] = [];
  for (const orderId of [...new Set(input.waitingOrderIds)].sort(compareIds)) {
    const order = input.orders.find((o) => o.id === orderId);
    if (order === undefined || !graph.hasNode(order.nodeId)) {
      return Object.freeze({
        ok: false,
        reason: "INCONSISTENT_INPUT",
        detail: `Order ${orderId} is unknown or not on the graph`,
      });
    }
    waiting.push(order);
  }

  const routed = new Set(snapshot.routes.map((r) => r.vehicleId));
  const parked = input.vehicles
    .filter((v) => !routed.has(v.id) && v.status !== "broken_down")
    .sort((a, b) => compareIds(a.id, b.id));
  if (parked.length === 0) {
    return none("NO_PARKED_VEHICLE");
  }

  const matrix = buildCostMatrix({ graph, nodeIds: [depotNodeId, ...waiting.map((o) => o.nodeId)] });
  const cost = (from: string, to: string): number =>
    getCost(matrix, from, to)?.distance ?? Number.POSITIVE_INFINITY;
  const servable = waiting.filter(
    (o) => Number.isFinite(cost(depotNodeId, o.nodeId)) && Number.isFinite(cost(o.nodeId, depotNodeId)),
  );

  let best: { readonly vehicleId: string; readonly load: readonly Order[] } | null = null;
  for (const vehicle of parked) {
    const load: Order[] = [];
    let demand = 0;
    for (const order of servable) {
      if (demand + order.demand <= vehicle.capacity) {
        load.push(order);
        demand += order.demand;
      }
    }
    if (load.length > (best?.load.length ?? 0)) {
      best = { vehicleId: vehicle.id, load };
    }
  }
  if (best === null) {
    return none("NO_SERVABLE_ORDER");
  }

  const stops: SequenceStop[] = best.load.map((o) => ({ id: o.id, nodeId: o.nodeId }));
  const sequence = planFeasibleSequence({
    startNodeId: depotNodeId,
    endNodeId: depotNodeId,
    stops: nearestNeighbourOrder(depotNodeId, stops, cost),
    cost,
    ...(input.moves === undefined ? {} : { moves: input.moves }),
    ...(input.maxPasses === undefined ? {} : { maxPasses: input.maxPasses }),
    ...(input.maxEvaluations === undefined ? {} : { maxEvaluations: input.maxEvaluations }),
  });
  if (sequence.order.length === 0) {
    return none("NO_SERVABLE_ORDER"); // unreachable: every stop is servable alone
  }

  const usedRouteIds = new Set(snapshot.routes.map((r) => r.routeId));
  const route = buildFirstRoute(best.vehicleId, usedRouteIds, depotNodeId, sequence.order, stops, graph);
  return Object.freeze({
    ok: true,
    plan: Object.freeze({
      kind: "dispatch",
      vehicleId: best.vehicleId,
      route,
      sequence: Object.freeze([...sequence.order]),
      cost: route.totalTravelTime,
      expectedSimTime: snapshot.simTime,
    }),
  });
}

function buildFirstRoute(
  vehicleId: string,
  usedRouteIds: ReadonlySet<string>,
  depotNodeId: string,
  order: readonly string[],
  stops: readonly SequenceStop[],
  graph: RoadGraph,
): ExpandedRoute {
  let routeId = `route-${vehicleId}`;
  while (usedRouteIds.has(routeId)) {
    routeId = `${routeId}-dispatched`;
  }

  const nodeOf = new Map(stops.map((s) => [s.id, s.nodeId]));
  const targets: (string | null)[] = [...order, null];
  const legs: RouteLeg[] = [];
  let from = depotNodeId;
  for (const [legIndex, orderId] of targets.entries()) {
    const to = orderId === null ? depotNodeId : (nodeOf.get(orderId) ?? "");
    const path = shortestPath(graph, from, to);
    if (!path.reachable) {
      // The matrix said otherwise a moment ago, on the same graph.
      throw new Error(`No path from ${from} to ${to} for a feasible sequence`);
    }
    legs.push(
      Object.freeze({
        legIndex,
        kind: orderId === null ? "stop_to_depot" : legIndex === 0 ? "depot_to_stop" : "stop_to_stop",
        fromNodeId: from,
        toNodeId: to,
        arrivalOrderId: orderId,
        arrivalSequenceNo: orderId === null ? null : legIndex + 1,
        edgeIds: Object.freeze([...path.edgePath]),
        duration: path.distance,
      }),
    );
    from = to;
  }

  return Object.freeze({
    routeId,
    vehicleId,
    version: 1,
    depotNodeId,
    legs: Object.freeze(legs),
    totalTravelTime: legs.reduce((sum, leg) => sum + leg.duration, 0),
  });
}

function none(reason: "NO_PARKED_VEHICLE" | "NO_SERVABLE_ORDER"): DispatchResult {
  return Object.freeze({ ok: true, plan: Object.freeze({ kind: "none", reason }) });
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
