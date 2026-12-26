import { nearestNeighbourOrder } from "./fallbackPlanner.js";
import { expectedLegKind } from "./fleetInvariants.js";
import type { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute, RouteLeg } from "./routeExpansion.js";
import { planFeasibleSequence, type SequenceLimits, type SequenceStop } from "./sequenceOptimizer.js";
import { shortestPath } from "./shortestPath.js";
import type { RouteProgressSnapshot } from "./simulation.js";
import { buildCostMatrix, getCost } from "./travelCost.js";
import type { Order, Vehicle } from "./types.js";

/**
 * A new trip for ONE vehicle at the depot (Phase 3, M10; next trips M11).
 * Pure: it reads the snapshot and the graph and returns a route for
 * `SimulationEngine.dispatchVehicle`; it never touches the engine.
 *
 * Used for orders that no vehicle on the road can take (insertion modes C and
 * B both failed). Two kinds of vehicle are at the depot, and the caller says
 * which of them may go: a PARKED one never had a route; a HOME one completed
 * its last trip (M11). A broken-down vehicle never goes.
 *
 *   1. Orders that have no path from the depot, or no path back, are left out.
 *   2. For every candidate: the waiting orders that fit its capacity, taken
 *      greedily in ascending ID (one that does not fit is passed over, a later
 *      one may still fit). A new trip starts with an empty vehicle, so its
 *      whole capacity is free.
 *   3. The vehicle that can take the most orders goes. On a tie a home vehicle
 *      goes before a parked one, which keeps the number of vehicles used low;
 *      then by vehicle ID. One call plans one vehicle; the caller repeats for
 *      what is left.
 *   4. Its orders are planned together, before it leaves: nearest neighbour
 *      from the depot, then the bounded 2-opt/Or-opt search of the fallback.
 *      Sending it out for the first order and inserting the rest would let it
 *      commit to its first road too early.
 *
 * Deterministic: no clock, randomness or I/O.
 */

export interface DispatchInput extends SequenceLimits {
  readonly snapshot: Pick<RouteProgressSnapshot, "simTime" | "routes"> &
    Partial<Pick<RouteProgressSnapshot, "vehicleStates" | "finishedTrips">>;
  /** Current graph. Read only. */
  readonly graph: RoadGraph;
  readonly depotNodeId: string;
  readonly orders: readonly Order[];
  /** With registry statuses: a `broken_down` vehicle is never sent out. */
  readonly vehicles: readonly Vehicle[];
  /** Unassigned orders waiting for a vehicle. */
  readonly waitingOrderIds: readonly string[];
  /** Which vehicles at the depot may go. Default: only parked ones. */
  readonly candidates?: { readonly parked: boolean; readonly home: boolean };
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
  | { readonly kind: "none"; readonly reason: "NO_VEHICLE_AT_DEPOT" | "NO_SERVABLE_ORDER" };

export type DispatchResult =
  | { readonly ok: true; readonly plan: DispatchPlan }
  | { readonly ok: false; readonly reason: "INCONSISTENT_INPUT"; readonly detail: string };

export function planDispatch(input: DispatchInput): DispatchResult {
  const { snapshot, graph, depotNodeId } = input;

  const resolved = resolveWaitingOrders(input);
  if (!resolved.ok) {
    return resolved;
  }
  const waiting = resolved.orders;

  const { parked: useParked, home: useHome } = input.candidates ?? { parked: true, home: false };
  const routed = new Set(snapshot.routes.map((r) => r.vehicleId));
  const home = new Set(
    (snapshot.vehicleStates ?? []).filter((s) => s.phase === "completed").map((s) => s.vehicleId),
  );
  const atDepot = input.vehicles
    .filter(
      (v) =>
        v.status !== "broken_down" &&
        ((useParked && !routed.has(v.id)) || (useHome && home.has(v.id))),
    )
    .sort(
      (a, b) => Number(home.has(b.id)) - Number(home.has(a.id)) || compareIds(a.id, b.id),
    );
  if (atDepot.length === 0) {
    return none("NO_VEHICLE_AT_DEPOT");
  }

  const cost = travelCosts(graph, [depotNodeId, ...waiting.map((o) => o.nodeId)]);
  const servable = waiting.filter(
    (o) => Number.isFinite(cost(depotNodeId, o.nodeId)) && Number.isFinite(cost(o.nodeId, depotNodeId)),
  );

  let best: { readonly vehicleId: string; readonly load: readonly Order[] } | null = null;
  for (const vehicle of atDepot) {
    const load = takeWhatFits(servable, vehicle.capacity);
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

  const route = freezeRoute({
    routeId: newRouteId(best.vehicleId, snapshot),
    vehicleId: best.vehicleId,
    version: 1,
    depotNodeId,
    legs: legsThrough({
      graph,
      depotNodeId,
      drivenLegs: [],
      legStartNodeId: depotNodeId,
      drivenEdgeIds: [],
      startNodeId: depotNodeId,
      stops: sequence.order.map((id) => stops.find((s) => s.id === id) as SequenceStop),
    }),
  });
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

/** `route-<vehicle>`, then `route-<vehicle>-trip2`, ...; never one in use. */
function newRouteId(vehicleId: string, snapshot: DispatchInput["snapshot"]): string {
  const earlier = [...(snapshot.finishedTrips ?? []).map((t) => t.route), ...snapshot.routes];
  const used = new Set(earlier.map((r) => r.routeId));
  const trip = earlier.filter((r) => r.vehicleId === vehicleId).length + 1;
  let routeId = trip === 1 ? `route-${vehicleId}` : `route-${vehicleId}-trip${String(trip)}`;
  while (used.has(routeId)) {
    routeId = `${routeId}-dispatched`;
  }
  return routeId;
}

// ---------------------------------------------------------------------------
// shared with the return of a broken-down vehicle (returnPlanner.ts)
// ---------------------------------------------------------------------------

/** The waiting orders in ascending ID, or a failure if one is not on the map. */
export function resolveWaitingOrders(
  input: Pick<DispatchInput, "waitingOrderIds" | "orders" | "graph">,
):
  | { readonly ok: true; readonly orders: readonly Order[] }
  | { readonly ok: false; readonly reason: "INCONSISTENT_INPUT"; readonly detail: string } {
  const orders: Order[] = [];
  for (const orderId of [...new Set(input.waitingOrderIds)].sort(compareIds)) {
    const order = input.orders.find((o) => o.id === orderId);
    if (order === undefined || !input.graph.hasNode(order.nodeId)) {
      return Object.freeze({
        ok: false,
        reason: "INCONSISTENT_INPUT",
        detail: `Order ${orderId} is unknown or not on the graph`,
      });
    }
    orders.push(order);
  }
  return { ok: true, orders };
}

/** Shortest travel times between the nodes; infinite where there is no way. */
export function travelCosts(
  graph: RoadGraph,
  nodeIds: readonly string[],
): (from: string, to: string) => number {
  const matrix = buildCostMatrix({ graph, nodeIds: [...nodeIds] });
  return (from, to) => getCost(matrix, from, to)?.distance ?? Number.POSITIVE_INFINITY;
}

/** Orders taken in the given order as long as they fit, passing over the rest. */
export function takeWhatFits(orders: readonly Order[], freeCapacity: number): readonly Order[] {
  const load: Order[] = [];
  let demand = 0;
  for (const order of orders) {
    if (demand + order.demand <= freeCapacity) {
      load.push(order);
      demand += order.demand;
    }
  }
  return load;
}

/**
 * All legs of a route that visits `stops` in order and ends at the depot.
 * `drivenLegs` are kept as they are. The next leg starts at `legStartNodeId`
 * with the already driven `drivenEdgeIds`, which end at `startNodeId`; from
 * there on every leg is a shortest path at current weights.
 */
export function legsThrough(input: {
  readonly graph: RoadGraph;
  readonly depotNodeId: string;
  readonly drivenLegs: readonly RouteLeg[];
  readonly legStartNodeId: string;
  readonly drivenEdgeIds: readonly string[];
  readonly startNodeId: string;
  readonly stops: readonly SequenceStop[];
}): readonly RouteLeg[] {
  const { graph, drivenLegs } = input;
  const count = drivenLegs.length + input.stops.length + 1;
  const legs: RouteLeg[] = [...drivenLegs];
  let from = input.startNodeId;
  for (const stop of [...input.stops, null]) {
    const to = stop === null ? input.depotNodeId : stop.nodeId;
    const path = shortestPath(graph, from, to);
    if (!path.reachable) {
      // The cost matrix said otherwise a moment ago, on the same graph.
      throw new Error(`No path from ${from} to ${to} for a feasible sequence`);
    }
    const legIndex = legs.length;
    const isFirst = legIndex === drivenLegs.length;
    const driven = isFirst ? input.drivenEdgeIds : [];
    legs.push(
      Object.freeze({
        legIndex,
        kind: expectedLegKind(legIndex, count),
        fromNodeId: isFirst ? input.legStartNodeId : from,
        toNodeId: to,
        arrivalOrderId: stop === null ? null : stop.id,
        arrivalSequenceNo: stop === null ? null : legIndex + 1,
        edgeIds: Object.freeze([...driven, ...path.edgePath]),
        duration: driven.reduce((sum, id) => sum + drivenTime(graph, id), 0) + path.distance,
      }),
    );
    from = to;
  }
  return Object.freeze(legs);
}

export function freezeRoute(route: Omit<ExpandedRoute, "totalTravelTime">): ExpandedRoute {
  return Object.freeze({
    ...route,
    totalTravelTime: route.legs.reduce((sum, leg) => sum + leg.duration, 0),
  });
}

/** Estimate for an edge already driven: a closed one counts at base weight. */
function drivenTime(graph: RoadGraph, edgeId: string): number {
  const edge = graph.getEdge(edgeId);
  return edge.status === "closed" ? edge.baseWeight : edge.currentWeight;
}

function none(reason: "NO_VEHICLE_AT_DEPOT" | "NO_SERVABLE_ORDER"): DispatchResult {
  return Object.freeze({ ok: true, plan: Object.freeze({ kind: "none", reason }) });
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
