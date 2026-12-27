import { nearestNeighbourOrder } from "./fallbackPlanner.js";
import { expectedLegKind } from "./fleetInvariants.js";
import type { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute, RouteLeg } from "./routeExpansion.js";
import {
  TIME_TOLERANCE,
  UNUSED_VEHICLE_COST,
  type TimeRules,
} from "./schedule.js";
import {
  cheapestPosition,
  isBetter,
  planFeasibleSequence,
  scoreSequence,
  unavoidableOvertime,
  type CostFunction,
  type SequenceLimits,
  type SequenceScore,
  type SequenceStop,
  type SequenceTiming,
} from "./sequenceOptimizer.js";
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
 * Time (M12, only with `time`): the trip has to end within the maximum route
 * duration, counted from now. If everything that fits the vehicle is on time in
 * one trip, that is the trip, exactly as without time. Otherwise it is built
 * order by order (`fillTrip`), and an order that would be late is left to
 * another vehicle at the depot if a trip of its own is cheaper.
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
  readonly candidates?: DepotCandidates;
  /** Windows, lateness and the route limit (M12). Left out: ignored. */
  readonly time?: TimeRules | undefined;
}

export interface DepotCandidates {
  /** Vehicles that never left. */
  readonly parked: boolean;
  /** Vehicles that are back from their last trip. */
  readonly home: boolean;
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

  const atDepot = vehiclesAtDepot(input);
  if (atDepot.length === 0) {
    return none("NO_VEHICLE_AT_DEPOT");
  }

  const cost = travelCosts(graph, [depotNodeId, ...waiting.map((o) => o.nodeId)]);
  const servable = waiting.filter(
    (o) => Number.isFinite(cost(depotNodeId, o.nodeId)) && Number.isFinite(cost(o.nodeId, depotNodeId)),
  );

  let best: { readonly vehicle: Vehicle; readonly load: readonly Order[] } | null = null;
  for (const vehicle of atDepot) {
    const load = takeWhatFits(servable, vehicle.capacity);
    if (load.length > (best?.load.length ?? 0)) {
      best = { vehicle, load };
    }
  }
  if (best === null) {
    return none("NO_SERVABLE_ORDER");
  }

  const { time } = input;
  const { vehicle } = best;
  const others = atDepot.filter((v) => v !== vehicle);
  const stops = fillTrip({
    ...input,
    orders: servable,
    freeCapacity: vehicle.capacity,
    startNodeId: depotNodeId,
    endNodeId: depotNodeId,
    cost,
    ...(time === undefined
      ? {}
      : {
          timing: {
            startTime: snapshot.simTime,
            deadline: snapshot.simTime + time.maxRouteDuration,
            serviceTimePerStop: time.serviceTimePerStop,
            latenessWeight: time.latenessWeight,
          },
          separately: (order: Order) =>
            separateTripCost({ order, depotNodeId, cost, simTime: snapshot.simTime, time, vehicles: others, snapshot }),
        }),
  });
  if (stops.length === 0) {
    return none("NO_SERVABLE_ORDER"); // with a route limit: every trip is too long
  }

  const route = freezeRoute({
    routeId: newRouteId(vehicle.id, snapshot),
    vehicleId: vehicle.id,
    version: 1,
    depotNodeId,
    legs: legsThrough({
      graph,
      depotNodeId,
      drivenLegs: [],
      legStartNodeId: depotNodeId,
      drivenEdgeIds: [],
      startNodeId: depotNodeId,
      stops,
    }),
  });
  return Object.freeze({
    ok: true,
    plan: Object.freeze({
      kind: "dispatch",
      vehicleId: vehicle.id,
      route,
      sequence: Object.freeze(stops.map((stop) => stop.id)),
      cost: route.totalTravelTime,
      expectedSimTime: snapshot.simTime,
    }),
  });
}

/**
 * The vehicles at the depot that may go: not broken down, and parked or home as
 * the candidates say. Home ones first, then by ID.
 */
export function vehiclesAtDepot(
  input: Pick<DispatchInput, "vehicles" | "candidates"> & {
    readonly snapshot: DispatchInput["snapshot"];
  },
): readonly Vehicle[] {
  const { snapshot } = input;
  const { parked: useParked, home: useHome } = input.candidates ?? { parked: true, home: false };
  const routed = new Set(snapshot.routes.map((r) => r.vehicleId));
  const home = new Set(
    (snapshot.vehicleStates ?? []).filter((s) => s.phase === "completed").map((s) => s.vehicleId),
  );
  return input.vehicles
    .filter(
      (v) =>
        v.status !== "broken_down" &&
        ((useParked && !routed.has(v.id)) || (useHome && home.has(v.id))),
    )
    .sort(
      (a, b) => Number(home.has(b.id)) - Number(home.has(a.id)) || compareIds(a.id, b.id),
    );
}

/** When a vehicle has to leave the depot to be at the order as its window opens (M12). */
export function latestUsefulDeparture(order: Order, travelTime: number): number {
  return order.window === undefined ? Number.NEGATIVE_INFINITY : order.window.earliest - travelTime;
}

/**
 * What a trip for this order alone costs (M12): its travel, its weighted
 * lateness if a vehicle leaves now (leaving later to avoid a wait would not
 * make it later than that), and UNUSED_VEHICLE_COST if every available vehicle has not been used before.
 * Infinite if no vehicle is available, or the trip is longer than allowed.
 */
export function separateTripCost(input: {
  readonly order: Order;
  readonly depotNodeId: string;
  readonly cost: CostFunction;
  readonly simTime: number;
  readonly time: TimeRules;
  /** The vehicles that could make the trip. */
  readonly vehicles: readonly Vehicle[];
  readonly snapshot: Pick<RouteProgressSnapshot, "routes">;
}): number {
  const { order, time } = input;
  const able = input.vehicles.filter((v) => order.demand <= v.capacity);
  const out = input.cost(input.depotNodeId, order.nodeId);
  const travel = out + input.cost(order.nodeId, input.depotNodeId);
  if (
    able.length === 0 ||
    !Number.isFinite(travel) ||
    travel + time.serviceTimePerStop > time.maxRouteDuration + TIME_TOLERANCE
  ) {
    return Number.POSITIVE_INFINITY;
  }
  const late = order.window === undefined ? 0 : Math.max(0, input.simTime + out - order.window.latest);
  const used = able.some((v) => input.snapshot.routes.some((r) => r.vehicleId === v.id));
  return travel + time.latenessWeight * late + (used ? 0 : UNUSED_VEHICLE_COST);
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
 * Chooses and orders the stops of one trip that starts now. Orders are offered
 * in the given order and must all be reachable on their own.
 *
 * Without `timing`: everything that fits, from a nearest-neighbour start, with
 * the bounded search (M10). With it (M12) that is still the answer if nobody is
 * late and the deadline holds. Otherwise the trip is built again one order at a
 * time, each at its cheapest place. An order that would miss the deadline is
 * left out; so is one that adds lateness if `separately` serves it for less.
 *
 * `previousOrder` is another starting point for the search: orders that were
 * planned before, in that sequence (a repaired vehicle's own ones).
 */
export function fillTrip(
  input: SequenceLimits & {
    readonly orders: readonly Order[];
    readonly freeCapacity: number;
    readonly startNodeId: string;
    readonly endNodeId: string;
    readonly cost: CostFunction;
    readonly timing?: SequenceTiming | undefined;
    readonly separately?: ((order: Order) => number) | undefined;
    readonly previousOrder?: readonly string[] | undefined;
  },
): readonly SequenceStop[] {
  const { orders, freeCapacity, startNodeId, endNodeId, cost, timing } = input;
  const stopOf = (o: Order): SequenceStop =>
    timing === undefined ? { id: o.id, nodeId: o.nodeId } : { id: o.id, nodeId: o.nodeId, window: o.window };
  const search = (stops: readonly SequenceStop[]): Trip => {
    const found = planFeasibleSequence({
      startNodeId,
      endNodeId,
      stops,
      cost,
      timing,
      ...(input.moves === undefined ? {} : { moves: input.moves }),
      ...(input.maxPasses === undefined ? {} : { maxPasses: input.maxPasses }),
      ...(input.maxEvaluations === undefined ? {} : { maxEvaluations: input.maxEvaluations }),
    });
    return {
      stops: found.order.map((id) => stops.find((s) => s.id === id) as SequenceStop),
      score: found.score,
    };
  };

  const stops = takeWhatFits(orders, freeCapacity).map(stopOf);
  let all = search(nearestNeighbourOrder(startNodeId, stops, cost));
  const previous = input.previousOrder ?? [];
  if (previous.length > 0) {
    const place = (stop: SequenceStop): number => {
      const index = previous.indexOf(stop.id);
      return index < 0 ? previous.length : index;
    };
    all = betterTrip(all, search([...stops].sort((a, b) => place(a) - place(b))));
  }
  if (
    timing === undefined ||
    (all.stops.length === stops.length && (all.score.lateness ?? 0) <= TIME_TOLERANCE)
  ) {
    return all.stops;
  }

  const limit = unavoidableOvertime(input) + TIME_TOLERANCE;
  let trip: Trip = { stops: [], score: scoreSequence(startNodeId, endNodeId, [], cost, timing) };
  let demand = 0;
  let leftToOthers = false;
  for (const order of orders) {
    if (demand + order.demand > freeCapacity) {
      continue;
    }
    const place = cheapestPosition(input, trip.stops, stopOf(order));
    if (place.score.infiniteLegs > 0 || (place.score.overtime ?? 0) > limit) {
      continue;
    }
    const lateness = (place.score.lateness ?? 0) - (trip.score.lateness ?? 0);
    const extra = place.score.cost - trip.score.cost;
    if (lateness > TIME_TOLERANCE && (input.separately?.(order) ?? Number.POSITIVE_INFINITY) < extra - TIME_TOLERANCE) {
      leftToOthers = true;
      continue;
    }
    trip = place;
    demand += order.demand;
  }
  trip = search(trip.stops);
  // On a tie the second trip, which respects the order in which orders are offered.
  return leftToOthers ? trip.stops : betterTrip(trip, all).stops;
}

interface Trip {
  readonly stops: readonly SequenceStop[];
  readonly score: SequenceScore;
}

/** More stops first, then the better score; ties: `a`. */
function betterTrip(a: Trip, b: Trip): Trip {
  if (a.stops.length !== b.stops.length) {
    return a.stops.length > b.stops.length ? a : b;
  }
  return isBetter(b.score, a.score) ? b : a;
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
