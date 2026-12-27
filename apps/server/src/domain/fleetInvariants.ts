import {
  resolveRouteCommitment,
  type RouteEdgePosition,
} from "./affectedEntities.js";
import type { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute, RouteLeg, RouteLegKind } from "./routeExpansion.js";
import { projectRoute, TIME_TOLERANCE, tripDeadline, windowsOf, type TimeRules } from "./schedule.js";
import { shortestPath } from "./shortestPath.js";
import type {
  FinishedTrip,
  OrderAssignment,
  OrderDeliveryRecord,
  RouteProgressSnapshot,
  VehicleSimulationState,
} from "./simulation.js";
import type { Order, Vehicle } from "./types.js";

/**
 * Fleet-wide hard-constraint check of the committed plan at one instant
 * (Phase 3, M5.0). Pure and read-only; intended to run after every processed
 * operational event, whatever repaired (or did not repair) the plan.
 *
 * Invariants (a violation is a bug, never an expected outcome):
 *   COMMITMENT        each vehicle state resolves against its committed route
 *                     (M2): completed edges, served orders and the in-flight
 *                     edge are consistent with the route, so completed work
 *                     was never rewritten.
 *   ROUTE_STRUCTURE   legs are numbered, chained (each leg starts where the
 *                     previous one ended, the first at the depot), every
 *                     leg's edges exist and form a contiguous path from its
 *                     start to its end, every leg but the last arrives at an
 *                     order, the last returns to the depot, kinds match and
 *                     arrival sequence numbers are 1..n. Every leg that
 *                     arrives at an order ends at that order's node (M10).
 *   UNIQUE_ASSIGNMENT no order is on two routes, twice on one route, or both
 *                     on a route and held in the UNREACHABLE pool.
 *   CAPACITY          route orders plus orders held for that vehicle do not
 *                     exceed its capacity (held orders are still on board).
 *                     Cancelled orders no longer count (M7.4).
 *   ORDER_STATUS      (M7.4, checked only when `deliveries` is given) order
 *                     history agrees with independent evidence, the engine's
 *                     delivery records:
 *                       - no order is delivered more than once;
 *                       - each vehicle's servedOrderIds equals, in order, the
 *                         delivery records of that vehicle;
 *                       - no order is both served and skipped;
 *                       - a pending skip is an order on that vehicle's route
 *                         that it has not passed;
 *                       - a cancelled order has no delivery, is not held, and
 *                         is on a route only as a skipped or pending-skip stop.
 *                     A contradiction is reported even when the derived
 *                     display status hides it (e.g. cancelled and served).
 *                     With `assignments` (M8.1) also: an unassigned-pool
 *                     order is not delivered, and the registry's
 *                     cancellations agree with the engine map.
 *   ASSIGNMENT_CONSISTENCY (M8.1, checked only when `assignments` is given)
 *                     the engine's assignment map agrees with where every
 *                     order is, in both directions. Locations: on a route
 *                     ahead (legs not passed), pending a skip there, held
 *                     (UNREACHABLE), served, skipped, unassigned pool.
 *                       assigned to V  exactly one of: ahead on V's route
 *                                      (not pending a skip), held by V,
 *                                      served by V;
 *                       unassigned     nowhere, or only in the unassigned
 *                                      pool (exactly there when a pool is
 *                                      given);
 *                       cancelled      nowhere, or exactly one of: pending a
 *                                      skip, skipped;
 *                     an order located somewhere but absent from the map is
 *                     a violation too.
 *   VEHICLE_STATUS    (M9) a broken-down vehicle is out of service: no order
 *                     is held for it and it has no pending skip. With
 *                     `brokenDownVehicleIds` (the registry's breakdowns) also:
 *                     every vehicle the engine stopped is in that set, and
 *                     every routed vehicle in it is broken down in the engine
 *                     or had already completed its route.
 *
 *   ROUTE_DURATION    (M12, checked only when `time` is given) no vehicle on the
 *                     road will be out longer than the maximum route duration,
 *                     unless driving straight to the depot from where it can
 *                     first decide would take too long as well. The return is
 *                     predicted at current weights. Not checked for a vehicle
 *                     whose road is closed ahead (a hazard): when it can go on
 *                     is unknown.
 *
 * Trips (M11): `snapshot.finishedTrips` are checked like routes (COMMITMENT,
 * ROUTE_STRUCTURE, UNIQUE_ASSIGNMENT, CAPACITY) and must be completed; what
 * they served and skipped stays a location of those orders. A vehicle's
 * delivery records must equal the served orders of all its trips in order.
 * CAPACITY holds per trip: an order delivered on an earlier trip does not
 * count toward the current one.
 *
 * Broken-down vehicles (M9): the legs such a vehicle never finished are the
 * record of an abandoned plan. Their orders were released, so they are not a
 * location of anything: UNIQUE_ASSIGNMENT, CAPACITY, ORDER_STATUS and
 * ASSIGNMENT_CONSISTENCY ignore them. COMMITMENT and ROUTE_STRUCTURE still
 * apply to the whole route. An order still assigned to a broken-down vehicle
 * that it did not serve is therefore an ASSIGNMENT_CONSISTENCY violation.
 *
 * UNIQUE_ASSIGNMENT also covers the unassigned pool (M8.1): an order on a
 * route, or held, and in the pool is a violation. An order in two
 * UNREACHABLE pools cannot be represented (`heldOrders` maps each order to
 * one vehicle).
 * CAPACITY with `assignments` (M8.1) uses the engine map: the demand of every
 * order assigned to the vehicle (served included; unassigned and cancelled
 * never count).
 *
 * Hazards are reported separately and are not violations: a closed edge in a
 * vehicle's modifiable suffix is a known, explicit state after a failed
 * repair (the engine will hold the vehicle in front of it). Edge status is
 * never checked for completed or in-flight edges.
 */

export type FleetInvariant =
  | "COMMITMENT"
  | "ROUTE_STRUCTURE"
  | "UNIQUE_ASSIGNMENT"
  | "CAPACITY"
  | "ORDER_STATUS"
  | "ASSIGNMENT_CONSISTENCY"
  | "VEHICLE_STATUS"
  | "ROUTE_DURATION";

export interface FleetInvariantViolation {
  readonly invariant: FleetInvariant;
  readonly vehicleId: string | null;
  readonly detail: string;
}

export interface FleetHazard {
  readonly vehicleId: string;
  readonly position: RouteEdgePosition;
  readonly edgeId: string;
}

export interface FleetInvariantInput {
  readonly snapshot: Pick<RouteProgressSnapshot, "routes" | "vehicleStates"> &
    Partial<Pick<RouteProgressSnapshot, "finishedTrips">>;
  readonly graph: RoadGraph;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
  /** UNREACHABLE pool: orderId -> vehicleId still carrying it. */
  readonly heldOrders?: ReadonlyMap<string, string>;
  /**
   * The engine's delivery records (SimulationState.deliveries). When given,
   * ORDER_STATUS is checked; when omitted it is skipped.
   */
  readonly deliveries?: readonly OrderDeliveryRecord[];
  /** The engine's assignment map (getOrderAssignments). Enables M8.1 checks. */
  readonly assignments?: readonly OrderAssignment[];
  /** The orchestrator's unassigned pool (M8). */
  readonly unassignedOrders?: ReadonlySet<string>;
  /** Vehicles with an applied breakdown, from the event registry (M9). */
  readonly brokenDownVehicleIds?: ReadonlySet<string>;
  /** Enables ROUTE_DURATION (M12). */
  readonly time?: { readonly simTime: number; readonly rules: TimeRules };
}

export interface FleetInvariantReport {
  readonly ok: boolean;
  /** Sorted by vehicleId (fleet-level ones first), then invariant. */
  readonly violations: readonly FleetInvariantViolation[];
  /** Sorted by vehicleId, then position. */
  readonly hazards: readonly FleetHazard[];
}

export function checkFleetInvariants(
  input: FleetInvariantInput,
): FleetInvariantReport {
  const { snapshot, graph } = input;
  const violations: FleetInvariantViolation[] = [];
  const hazards: FleetHazard[] = [];
  const held = input.heldOrders ?? new Map<string, string>();
  const cancelled = new Set(
    input.orders.filter((o) => o.status === "cancelled").map((o) => o.id),
  );

  const states = new Map<string, VehicleSimulationState>();
  for (const state of snapshot.vehicleStates) {
    states.set(state.vehicleId, state);
  }

  const routes = [...snapshot.routes].sort((a, b) =>
    compareIds(a.vehicleId, b.vehicleId),
  );

  const owner = new Map<string, string>();
  for (const [orderId, vehicleId] of [...held.entries()].sort((a, b) =>
    compareIds(a[0], b[0]),
  )) {
    owner.set(orderId, `UNREACHABLE pool of ${vehicleId}`);
  }
  for (const orderId of [...(input.unassignedOrders ?? [])].sort(compareIds)) {
    const previous = owner.get(orderId);
    if (previous !== undefined) {
      violations.push({
        invariant: "UNIQUE_ASSIGNMENT",
        vehicleId: null,
        detail: `Order ${orderId} is in the unassigned pool and on ${previous}`,
      });
    }
    owner.set(orderId, "the unassigned pool");
  }
  const finishedTrips = snapshot.finishedTrips ?? [];
  const deliveredEarlier = new Set(
    finishedTrips.flatMap((trip) => trip.vehicleState.servedOrderIds),
  );
  const assignedDemand = new Map<string, number>();
  if (input.assignments !== undefined) {
    for (const entry of input.assignments) {
      if (
        entry.state === "assigned" &&
        entry.vehicleId !== null &&
        !deliveredEarlier.has(entry.orderId)
      ) {
        const order = input.orders.find((o) => o.id === entry.orderId);
        assignedDemand.set(
          entry.vehicleId,
          (assignedDemand.get(entry.vehicleId) ?? 0) + (order?.demand ?? 0),
        );
      }
    }
  }

  const trips: readonly {
    readonly route: ExpandedRoute;
    readonly state: VehicleSimulationState | undefined;
    readonly finished: boolean;
  }[] = [
    ...finishedTrips.map((t) => ({ route: t.route, state: t.vehicleState, finished: true })),
    ...routes.map((route) => ({ route, state: states.get(route.vehicleId), finished: false })),
  ];
  for (const { route, state, finished } of trips) {
    const vehicleId = route.vehicleId;
    const fail = (invariant: FleetInvariant, detail: string): void => {
      violations.push({ invariant, vehicleId, detail });
    };

    // COMMITMENT
    if (finished && state?.phase !== "completed") {
      fail("COMMITMENT", `Earlier trip ${route.routeId} is ${String(state?.phase)}, not completed`);
    }
    let modifiableFrom: RouteEdgePosition | null = null;
    if (state === undefined) {
      fail("COMMITMENT", `No vehicle state for route ${route.routeId}`);
    } else {
      const commitment = resolveRouteCommitment(route, state);
      if (commitment.ok) {
        modifiableFrom = commitment.commitment.modifiableFrom;
      } else {
        fail("COMMITMENT", commitment.detail);
      }
    }

    // ROUTE_STRUCTURE
    const structure = structureProblem(route, graph);
    if (structure !== null) {
      fail("ROUTE_STRUCTURE", structure);
    }

    // UNIQUE_ASSIGNMENT and CAPACITY
    let demand = 0;
    for (const leg of plannedLegs(route, state)) {
      if (leg.arrivalOrderId === null) {
        continue;
      }
      const nodeId = input.orders.find((o) => o.id === leg.arrivalOrderId)?.nodeId;
      if (nodeId !== undefined && nodeId !== leg.toNodeId) {
        fail(
          "ROUTE_STRUCTURE",
          `Route ${route.routeId} serves order ${leg.arrivalOrderId} at ${leg.toNodeId}, but it is at ${nodeId}`,
        );
      }
      const previous = owner.get(leg.arrivalOrderId);
      if (previous !== undefined) {
        fail(
          "UNIQUE_ASSIGNMENT",
          `Order ${leg.arrivalOrderId} is on route ${route.routeId} and on ${previous}`,
        );
      }
      owner.set(leg.arrivalOrderId, `route ${route.routeId}`);
      if (!cancelled.has(leg.arrivalOrderId)) {
        demand += demandOf(input.orders, leg.arrivalOrderId, fail);
      }
    }
    for (const [orderId, holder] of held) {
      if (!finished && holder === vehicleId && !cancelled.has(orderId)) {
        demand += demandOf(input.orders, orderId, fail);
      }
    }

    if (!finished && input.assignments !== undefined) {
      demand = assignedDemand.get(vehicleId) ?? 0;
    }
    const vehicle = input.vehicles.find((v) => v.id === vehicleId);
    if (vehicle === undefined) {
      fail("CAPACITY", `Unknown vehicle ${vehicleId}`);
    } else if (demand > vehicle.capacity) {
      fail(
        "CAPACITY",
        `Vehicle ${vehicleId} carries ${String(demand)} over capacity ${String(vehicle.capacity)}`,
      );
    }

    // Hazards: closed edges in the modifiable suffix only.
    if (modifiableFrom !== null) {
      for (const leg of route.legs) {
        if (leg.legIndex < modifiableFrom.legIndex) {
          continue;
        }
        const start =
          leg.legIndex === modifiableFrom.legIndex
            ? modifiableFrom.edgeIndexInLeg
            : 0;
        for (let index = start; index < leg.edgeIds.length; index++) {
          const edgeId = leg.edgeIds[index] ?? "";
          if (graph.hasEdge(edgeId) && graph.getEdge(edgeId).status === "closed") {
            hazards.push({
              vehicleId,
              position: { legIndex: leg.legIndex, edgeIndexInLeg: index },
              edgeId,
            });
          }
        }
      }
    }

    // ROUTE_DURATION
    if (
      input.time !== undefined &&
      Number.isFinite(input.time.rules.maxRouteDuration) &&
      state !== undefined &&
      modifiableFrom !== null &&
      !hazards.some((hazard) => hazard.vehicleId === vehicleId)
    ) {
      const problem = durationProblem(route, state, modifiableFrom, input, input.time);
      if (problem !== null) {
        fail("ROUTE_DURATION", problem);
      }
    }
  }

  violations.push(...vehicleStatusViolations(routes, states, held, input.brokenDownVehicleIds));
  if (input.deliveries !== undefined) {
    violations.push(
      ...orderStatusViolations(routes, states, finishedTrips, input.deliveries, cancelled, held),
    );
  }
  if (input.assignments !== undefined) {
    violations.push(
      ...assignmentViolations(
        routes,
        states,
        finishedTrips,
        held,
        input.unassignedOrders,
        input.assignments,
        input.orders,
        input.deliveries,
      ),
    );
  }

  for (const state of snapshot.vehicleStates) {
    if (!routes.some((route) => route.vehicleId === state.vehicleId)) {
      violations.push({
        invariant: "COMMITMENT",
        vehicleId: state.vehicleId,
        detail: `Vehicle ${state.vehicleId} has a state but no committed route`,
      });
    }
  }

  violations.sort(
    (a, b) =>
      compareIds(a.vehicleId ?? "", b.vehicleId ?? "") ||
      compareIds(a.invariant, b.invariant),
  );

  return Object.freeze({
    ok: violations.length === 0,
    violations: Object.freeze(violations.map((v) => Object.freeze(v))),
    hazards: Object.freeze(hazards.map((h) => Object.freeze(h))),
  });
}

/**
 * The legs of a route that are somebody's plan or history: all of them, or
 * for a broken-down vehicle (M9) only the ones whose stop it passed.
 */
function plannedLegs(
  route: ExpandedRoute,
  state: VehicleSimulationState | undefined,
): readonly RouteLeg[] {
  return state?.phase === "broken_down" ? route.legs.slice(0, state.legIndex) : route.legs;
}

/** True when the vehicle will not reach any further stop. */
function isOutOfService(state: VehicleSimulationState): boolean {
  return state.phase === "completed" || state.phase === "broken_down";
}

function vehicleStatusViolations(
  routes: readonly ExpandedRoute[],
  states: ReadonlyMap<string, VehicleSimulationState>,
  held: ReadonlyMap<string, string>,
  registry: ReadonlySet<string> | undefined,
): FleetInvariantViolation[] {
  const found: FleetInvariantViolation[] = [];
  for (const { vehicleId } of routes) {
    const state = states.get(vehicleId);
    if (state === undefined) {
      continue; // reported as COMMITMENT
    }
    const fail = (detail: string): void => {
      found.push({ invariant: "VEHICLE_STATUS", vehicleId, detail });
    };

    if (state.phase === "broken_down") {
      const kept = [...held].filter(([, holder]) => holder === vehicleId).map(([id]) => id);
      if (kept.length > 0) {
        fail(`Broken-down vehicle ${vehicleId} still holds [${kept.sort(compareIds).join(", ")}]`);
      }
      if (state.pendingSkipOrderIds.length > 0) {
        fail(
          `Broken-down vehicle ${vehicleId} still has pending skips [${state.pendingSkipOrderIds.join(", ")}]`,
        );
      }
      if (registry !== undefined && !registry.has(vehicleId)) {
        fail(`Vehicle ${vehicleId} is broken down in the engine but not in the registry`);
      }
    } else if (registry?.has(vehicleId) === true && state.phase !== "completed") {
      fail(`Vehicle ${vehicleId} is broken down in the registry but ${state.phase} in the engine`);
    }
  }
  return found;
}

/** Expected kind of leg `legIndex` in a route of `legCount` legs. */
export function expectedLegKind(
  legIndex: number,
  legCount: number,
): RouteLegKind {
  if (legIndex === legCount - 1) {
    return "stop_to_depot";
  }
  return legIndex === 0 ? "depot_to_stop" : "stop_to_stop";
}

function structureProblem(route: ExpandedRoute, graph: RoadGraph): string | null {
  const count = route.legs.length;
  let previousEnd = route.depotNodeId;
  let sequenceNo = 0;

  for (const [index, leg] of route.legs.entries()) {
    const label = `Route ${route.routeId} leg ${String(index)}`;
    if (leg.legIndex !== index) {
      return `${label} is numbered ${String(leg.legIndex)}`;
    }
    if (leg.fromNodeId !== previousEnd) {
      return `${label} starts at ${leg.fromNodeId}, expected ${previousEnd}`;
    }
    if (leg.kind !== expectedLegKind(index, count)) {
      return `${label} has kind ${leg.kind}, expected ${expectedLegKind(index, count)}`;
    }

    const isLast = index === count - 1;
    if (isLast) {
      if (leg.arrivalOrderId !== null || leg.arrivalSequenceNo !== null) {
        return `${label} is the depot return but arrives at an order`;
      }
      if (leg.toNodeId !== route.depotNodeId) {
        return `${label} ends at ${leg.toNodeId}, not at depot ${route.depotNodeId}`;
      }
    } else {
      sequenceNo += 1;
      if (leg.arrivalOrderId === null) {
        return `${label} arrives at no order before the end of the route`;
      }
      if (leg.arrivalSequenceNo !== sequenceNo) {
        return `${label} has sequence number ${String(leg.arrivalSequenceNo)}, expected ${String(sequenceNo)}`;
      }
    }

    let node = leg.fromNodeId;
    for (const edgeId of leg.edgeIds) {
      if (!graph.hasEdge(edgeId)) {
        return `${label} uses unknown edge ${edgeId}`;
      }
      const edge = graph.getEdge(edgeId);
      if (edge.fromNodeId !== node) {
        return `${label} is not contiguous at edge ${edgeId}`;
      }
      node = edge.toNodeId;
    }
    if (node !== leg.toNodeId) {
      return `${label} ends at ${node}, expected ${leg.toNodeId}`;
    }

    previousEnd = leg.toNodeId;
  }

  return null;
}

function orderStatusViolations(
  routes: readonly ExpandedRoute[],
  states: ReadonlyMap<string, VehicleSimulationState>,
  finishedTrips: readonly FinishedTrip[],
  deliveries: readonly OrderDeliveryRecord[],
  cancelled: ReadonlySet<string>,
  held: ReadonlyMap<string, string>,
): FleetInvariantViolation[] {
  const found: FleetInvariantViolation[] = [];
  const fail = (vehicleId: string | null, detail: string): void => {
    found.push({ invariant: "ORDER_STATUS", vehicleId, detail });
  };

  const deliveryCount = new Map<string, number>();
  for (const record of deliveries) {
    deliveryCount.set(record.orderId, (deliveryCount.get(record.orderId) ?? 0) + 1);
  }
  for (const [orderId, count] of [...deliveryCount].sort((a, b) => compareIds(a[0], b[0]))) {
    if (count > 1) {
      fail(null, `Order ${orderId} has ${String(count)} delivery records`);
    }
    if (cancelled.has(orderId)) {
      fail(null, `Cancelled order ${orderId} has a delivery record`);
    }
  }
  for (const orderId of [...held.keys()].sort(compareIds)) {
    if (cancelled.has(orderId)) {
      fail(null, `Cancelled order ${orderId} is held in the UNREACHABLE pool`);
    }
  }

  for (const route of routes) {
    const vehicleId = route.vehicleId;
    const state = states.get(vehicleId);
    if (state === undefined) {
      continue; // reported as COMMITMENT
    }

    const recorded = deliveries
      .filter((record) => record.vehicleId === vehicleId)
      .map((record) => record.orderId);
    const served = [
      ...finishedTrips
        .filter((trip) => trip.route.vehicleId === vehicleId)
        .flatMap((trip) => trip.vehicleState.servedOrderIds),
      ...state.servedOrderIds,
    ];
    if (
      recorded.length !== served.length ||
      recorded.some((orderId, index) => orderId !== served[index])
    ) {
      fail(
        vehicleId,
        `Vehicle ${vehicleId} servedOrderIds [${served.join(", ")}] differ from its delivery records [${recorded.join(", ")}]`,
      );
    }

    const skipped = new Set(state.skippedOrderIds);
    for (const orderId of state.servedOrderIds) {
      if (skipped.has(orderId)) {
        fail(vehicleId, `Order ${orderId} is both served and skipped by ${vehicleId}`);
      }
    }

    const ahead = new Set(
      isOutOfService(state)
        ? []
        : route.legs
            .slice(state.phase === "servicing" ? state.legIndex + 1 : state.legIndex)
            .flatMap((leg) => (leg.arrivalOrderId === null ? [] : [leg.arrivalOrderId])),
    );
    const pending = new Set(state.pendingSkipOrderIds);
    for (const orderId of state.pendingSkipOrderIds) {
      if (!ahead.has(orderId)) {
        fail(vehicleId, `Pending skip ${orderId} is not a stop ahead on the route of ${vehicleId}`);
      }
    }

    for (const leg of plannedLegs(route, state)) {
      const orderId = leg.arrivalOrderId;
      if (orderId === null || !cancelled.has(orderId)) {
        continue;
      }
      if (!skipped.has(orderId) && !pending.has(orderId)) {
        fail(
          vehicleId,
          `Cancelled order ${orderId} is on route ${route.routeId} without being skipped or pending a skip`,
        );
      }
    }
  }

  return found;
}

/** See ROUTE_DURATION; null when the limit holds or cannot be held. */
function durationProblem(
  route: ExpandedRoute,
  state: VehicleSimulationState,
  boundary: RouteEdgePosition,
  input: FleetInvariantInput,
  { simTime, rules }: NonNullable<FleetInvariantInput["time"]>,
): string | null {
  const { graph } = input;
  const projection = projectRoute({
    route,
    state,
    boundary,
    simTime,
    graph,
    windows: windowsOf(input.orders),
    serviceTimePerStop: rules.serviceTimePerStop,
  });
  if (projection === null || projection.decisionTime === null) {
    return null;
  }
  const leg = route.legs[boundary.legIndex];
  const lastEdgeId = leg?.edgeIds.slice(0, boundary.edgeIndexInLeg).at(-1);
  const from = lastEdgeId === undefined ? (leg?.fromNodeId ?? "") : graph.getEdge(lastEdgeId).toNodeId;
  const home = shortestPath(graph, from, route.depotNodeId);
  const deadline = tripDeadline(state, simTime, rules);
  const earliest = home.reachable ? projection.decisionTime + home.distance : Number.POSITIVE_INFINITY;
  return projection.returnTime > Math.max(deadline, earliest) + TIME_TOLERANCE
    ? `Vehicle ${route.vehicleId} would be back at ${String(projection.returnTime)}, after its limit ${String(deadline)}`
    : null;
}

function assignmentViolations(
  routes: readonly ExpandedRoute[],
  states: ReadonlyMap<string, VehicleSimulationState>,
  finishedTrips: readonly FinishedTrip[],
  held: ReadonlyMap<string, string>,
  pool: ReadonlySet<string> | undefined,
  assignments: readonly OrderAssignment[],
  orders: readonly Order[],
  deliveries: readonly OrderDeliveryRecord[] | undefined,
): FleetInvariantViolation[] {
  const found: FleetInvariantViolation[] = [];
  const fail = (invariant: FleetInvariant, vehicleId: string | null, detail: string): void => {
    found.push({ invariant, vehicleId, detail });
  };

  // Every location of every order, as "kind:vehicleId" (or "pool").
  const locations = new Map<string, string[]>();
  const at = (orderId: string, where: string): void => {
    const list = locations.get(orderId) ?? [];
    list.push(where);
    locations.set(orderId, list);
  };
  for (const route of routes) {
    const state = states.get(route.vehicleId);
    if (state === undefined) {
      continue; // reported as COMMITMENT
    }
    const pending = new Set(state.pendingSkipOrderIds);
    if (!isOutOfService(state)) {
      for (const leg of route.legs.slice(state.legIndex)) {
        if (leg.arrivalOrderId !== null) {
          const kind = pending.has(leg.arrivalOrderId) ? "pending" : "route";
          at(leg.arrivalOrderId, `${kind}:${route.vehicleId}`);
        }
      }
    }
    for (const orderId of state.servedOrderIds) at(orderId, `served:${route.vehicleId}`);
    for (const orderId of state.skippedOrderIds) at(orderId, `skipped:${route.vehicleId}`);
  }
  for (const { route, vehicleState } of finishedTrips) {
    for (const orderId of vehicleState.servedOrderIds) at(orderId, `served:${route.vehicleId}`);
    for (const orderId of vehicleState.skippedOrderIds) at(orderId, `skipped:${route.vehicleId}`);
  }
  for (const [orderId, vehicleId] of held) at(orderId, `held:${vehicleId}`);
  for (const orderId of pool ?? []) at(orderId, "pool");

  const byId = new Map(assignments.map((a) => [a.orderId, a]));
  const ids = [...new Set([...byId.keys(), ...locations.keys()])].sort(compareIds);
  for (const orderId of ids) {
    const entry = byId.get(orderId);
    const where = locations.get(orderId) ?? [];
    const list = where.length === 0 ? "nowhere" : where.join(", ");
    if (entry === undefined) {
      fail("ASSIGNMENT_CONSISTENCY", null, `Order ${orderId} is at ${list} but not in the assignment map`);
      continue;
    }
    if (entry.state === "assigned") {
      const v = entry.vehicleId ?? "";
      const valid = [`route:${v}`, `held:${v}`, `served:${v}`];
      if (where.length !== 1 || !valid.includes(where[0] ?? "")) {
        fail("ASSIGNMENT_CONSISTENCY", v, `Order ${orderId} is assigned to ${v} but is at ${list}`);
      }
    } else if (entry.state === "unassigned") {
      const onlyPool = where.length === 1 && where[0] === "pool";
      const ok = pool === undefined ? where.length === 0 || onlyPool : onlyPool;
      if (!ok) {
        fail("ASSIGNMENT_CONSISTENCY", null, `Order ${orderId} is unassigned but is at ${list}`);
      }
    } else {
      const ok =
        where.length === 0 ||
        (where.length === 1 && /^(pending|skipped):/.test(where[0] ?? ""));
      if (!ok) {
        fail("ASSIGNMENT_CONSISTENCY", null, `Order ${orderId} is cancelled but is at ${list}`);
      }
    }
  }

  // ORDER_STATUS with the engine map: the pool holds only undelivered
  // orders, and the registry's cancellations agree with the engine.
  const deliveredIds = new Set((deliveries ?? []).map((d) => d.orderId));
  for (const orderId of [...(pool ?? [])].sort(compareIds)) {
    if (deliveredIds.has(orderId)) {
      fail("ORDER_STATUS", null, `Unassigned order ${orderId} has a delivery record`);
    }
  }
  for (const order of [...orders].sort((a, b) => compareIds(a.id, b.id))) {
    const entry = byId.get(order.id);
    if (entry === undefined) {
      continue; // not registered with the engine (e.g. created, not yet inserted)
    }
    if ((order.status === "cancelled") !== (entry.state === "cancelled")) {
      fail(
        "ORDER_STATUS",
        null,
        `Order ${order.id} is ${order.status} in the registry but ${entry.state} in the engine`,
      );
    }
  }

  return found;
}

function demandOf(
  orders: readonly Order[],
  orderId: string,
  fail: (invariant: FleetInvariant, detail: string) => void,
): number {
  const order = orders.find((o) => o.id === orderId);
  if (order === undefined) {
    fail("CAPACITY", `Unknown order ${orderId}`);
    return 0;
  }
  return order.demand;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
