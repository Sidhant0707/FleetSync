import { checkFleetInvariants } from "./fleetInvariants.js";
import type { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute, RouteLeg, RouteLegKind } from "./routeExpansion.js";
import { resolveRepairBoundary } from "./routeRepair.js";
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
 * Candidates: every vehicle that has not completed its route (ascending
 * vehicle ID) and every leg L of its modifiable part (ascending), i.e. from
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
 * engine map, served included; design v2.2). The lowest delta wins; ties by
 * vehicle ID, then position. Only leg L changes (into two legs); every other
 * leg keeps its edges and arrival order; later legs are renumbered and their
 * sequence numbers move up by one. Deterministic, no wall clock.
 */

export interface InsertionInput {
  readonly snapshot: Pick<RouteProgressSnapshot, "simTime" | "routes" | "vehicleStates">;
  /** Current graph. Read only. */
  readonly graph: RoadGraph;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
  /** The engine's assignment map (getOrderAssignments). */
  readonly assignments: readonly OrderAssignment[];
  /** The unassigned order to insert. */
  readonly orderId: string;
}

export interface InsertionCandidate {
  readonly vehicleId: string;
  /** Index of the leg L that is split, in the current route. */
  readonly legIndex: number;
  /** Position among the vehicle's modifiable legs: 0 = the boundary leg. */
  readonly position: number;
  readonly delta: number;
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

  const demandOf = (id: string): number => input.orders.find((o) => o.id === id)?.demand ?? 0;
  const assignedDemand = new Map<string, number>();
  for (const a of input.assignments) {
    if (a.state === "assigned" && a.vehicleId !== null) {
      assignedDemand.set(a.vehicleId, (assignedDemand.get(a.vehicleId) ?? 0) + demandOf(a.orderId));
    }
  }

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
    if (state.phase === "completed") {
      continue; // never re-dispatched (design Q3)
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
      feasible.push({
        vehicleId,
        legIndex: leg.legIndex,
        position: leg.legIndex - b,
        delta: toOrder.distance + fromOrder.distance - existing,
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
    fromVersion: best.route.version,
    toVersion: built.version,
    route: built,
    expectedSimTime: snapshot.simTime,
    expectedRoute: best.route,
    expectedVehicleState: best.state,
    candidates: Object.freeze(
      feasible.map((c) =>
        Object.freeze({ vehicleId: c.vehicleId, legIndex: c.legIndex, position: c.position, delta: c.delta }),
      ),
    ),
  });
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
