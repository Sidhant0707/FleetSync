import type {
  OrderCancelledEvent,
  OrderCreatedEvent,
  RoadClosedEvent,
  RoadReopenedEvent,
  TravelTimeChangedEvent,
  VehicleAvailableEvent,
  VehicleBrokenDownEvent,
} from "./operationalEvents.js";
import type { ExpandedRoute, RouteLeg } from "./routeExpansion.js";
import type { VehiclePhase, VehicleSimulationState } from "./simulation.js";

/**
 * Affected-entity identification: which COMMITTED routes does an operational
 * event touch?
 *
 *   Operational Event -> Affected-Entity Identification -> Localized Repair
 *   -> Feasibility Validation -> Warm-Started Fallback -> Versioned Update
 *
 * This module only answers "which routes, and at which edge positions". It
 * does not repair, reassign orders, apply events, read the RoadGraph, or touch
 * the simulation engine. It is pure and deterministic: no clock, randomness
 * or I/O, no input is mutated, and every result is deeply frozen.
 *
 * Input: the engine's frozen committed legs
 * -----------------------------------------
 * SimulationEngine keeps its expanded routes private and freezes their legs at
 * construction. Re-running `expandRoute` after a graph change could pick a
 * different path, so this module never re-expands: the caller supplies the
 * actual committed `ExpandedRoute[]` together with the engine's
 * `VehicleSimulationState[]` (from `getState().vehicles`). Providing the
 * engine's committed legs is a Milestone 3 concern.
 *
 * Commitment boundary
 * -------------------
 * Positions are (legIndex, edgeIndexInLeg) into `ExpandedRoute.legs`.
 *
 *   phase           in-flight edge        modifiable suffix
 *   idle_at_depot   none                  every edge of the route
 *   traveling       the current edge      edges after the current edge
 *   servicing       none                  edges of legs after the current leg
 *   blocked         none                  the refused edge and every later edge
 *   completed       none                  none
 *   broken_down     none                  none
 *
 * A broken-down vehicle (M9) stopped mid-route: its history is still checked
 * exactly, against the position it stopped at, but nothing is in flight and
 * nothing ahead will be driven, so nothing is modifiable or committed. Its
 * legs ahead are no longer anybody's plan.
 *
 * While `servicing`, `legIndex` still names the leg just completed, so all of
 * its edges are complete. A zero-edge leg has no positions; the first
 * modifiable position is the first position that exists at or after the raw
 * boundary, or null when no edge remains. An in-flight edge is committed: its
 * duration is locked at entry, so closing or retiming it does not affect the
 * traversal in progress. Occurrences in completed edges are ignored.
 *
 * Committed stops: the stop at the end of the in-flight leg and the stop
 * currently being serviced are committed. Only edge positions are reported
 * here; what happens to those stops or their orders is a repair concern.
 *
 * Progress validation
 * -------------------
 * `resolveRouteCommitment` does not trust a state. Besides route identity and
 * index ranges, it rebuilds what the engine's append-only history MUST be for
 * the reported position and requires an exact match (order and duplicates
 * included, not just length):
 *   - completedEdgeIds: the concatenated edges of every fully completed leg,
 *     plus, while traveling, the edges of the current leg before the
 *     in-flight one;
 *   - completedLegIndexes: 0..n-1 for the n completed legs;
 *   - servedOrderIds: the arrival orders of legs whose service has finished;
 *   - skippedOrderIds (M7.1): the arrival orders of passed legs whose service
 *     was cancelled. Each passed leg's arrival order is in exactly one of the
 *     two lists, and both keep leg order.
 * `[A, C]` is rejected where `[A, B]` is expected even though both have two
 * elements.
 *
 * Route uniqueness
 * ----------------
 * The engine builds exactly one runtime per route and rejects a second route
 * for the same vehicle, so states and routes are 1:1 by vehicleId. This
 * module enforces that: duplicate vehicle states, duplicate route IDs (the
 * engine does not check this, but results identify routes by routeId),
 * several routes for one vehicle, a route without a state and a state without
 * a route are all structured failures. Input is checked in a fixed phase
 * order and routes are visited sorted by (vehicleId, routeId), so the result,
 * including which failure is reported, does not depend on input order.
 *
 * Event semantics
 * ---------------
 *   - road_closed:         routes with the edge in their modifiable suffix are
 *                          INVALIDATED.
 *   - travel_time_changed: same membership, classified RETIMED.
 *   - road_reopened:       cannot invalidate a committed route. Returns no
 *                          affected routes and `mayEnableUnreachableOrders`.
 *                          Route improvement is not detected.
 *   - order_created:       always processable. Never inspects the route input,
 *                          so even inconsistent input cannot block it.
 *   - order_cancelled (M7.2): validates the route input, then reports where
 *                          the order sits: on no route (`assignment` null), or
 *                          on one vehicle's route with its stop classified as
 *                          `passed` (leg completed), `in_service` (being
 *                          serviced now), `committed` (its leg lies before the
 *                          first modifiable position, e.g. the vehicle is on
 *                          that leg's final edge) or `modifiable`. It never
 *                          reports affected routes; the repair decides.
 *   - vehicle_broken_down (M9): validates the route input, then reports the
 *                          vehicle's undelivered stops ahead, classified as
 *                          for order_cancelled (`in_service`, `committed`,
 *                          `modifiable`); null when it has no route. Stops
 *                          pending a skip are cancelled and not listed. It
 *                          reports no affected routes: no other route is
 *                          invalidated, and the redistribution decides which
 *                          routes change.
 *   - vehicle_available (M11): validates the route input, then reports the
 *                          vehicle's route and phase, or null when it has
 *                          none. No route is invalidated by it.
 * The commitment-resolving events (closure, retime and reopening) all validate
 * the route input, so a corrupt snapshot is reported rather than ignored.
 *
 * Caller contracts
 * ----------------
 *   - This module is graph-free. The caller must skip events whose
 *     `validateOperationalEvent` result has `noOp: true`; a no-op
 *     travel_time_changed must never be reported as RETIMED.
 *   - Same-instant ordering (Milestone 3 must follow this):
 *       1. advance the simulation to the event's effective time;
 *       2. settle every transition due at that instant;
 *       3. capture vehicle progress;
 *       4. apply the event;
 *       5. identify affected entities.
 *     A vehicle that reaches a node at exactly the event time and enters its
 *     next edge during settlement already has that edge in flight, so it is
 *     committed.
 */

export type AffectednessEvent =
  | RoadClosedEvent
  | RoadReopenedEvent
  | TravelTimeChangedEvent
  | OrderCreatedEvent
  | OrderCancelledEvent
  | VehicleBrokenDownEvent
  | VehicleAvailableEvent;

/** Position of one edge in a route: leg, then edge within that leg. */
export interface RouteEdgePosition {
  readonly legIndex: number;
  readonly edgeIndexInLeg: number;
}

export interface RouteCommitment {
  readonly routeId: string;
  readonly vehicleId: string;
  readonly routeVersion: number;
  readonly phase: VehiclePhase;
  /** The edge being traversed right now; null when the vehicle is at a node. */
  readonly inFlight: {
    readonly position: RouteEdgePosition;
    readonly edgeId: string;
  } | null;
  /**
   * First edge position that a repair may still change, or null when no edge
   * remains. Always a position that exists.
   */
  readonly modifiableFrom: RouteEdgePosition | null;
}

export type CommitmentFailureReason =
  | "ROUTE_STATE_MISMATCH"
  | "INCONSISTENT_PROGRESS";

export type RouteCommitmentResult =
  | {
      readonly ok: true;
      readonly commitment: RouteCommitment;
    }
  | {
      readonly ok: false;
      readonly reason: CommitmentFailureReason;
      readonly detail: string;
    };

export interface RouteProgressInput {
  readonly routes: readonly ExpandedRoute[];
  readonly vehicleStates: readonly VehicleSimulationState[];
}

export interface AffectedRoute {
  readonly routeId: string;
  readonly vehicleId: string;
  readonly routeVersion: number;
  readonly impact: "INVALIDATED" | "RETIMED";
  /** Every modifiable occurrence of the edge, in route order. Never empty. */
  readonly occurrences: readonly RouteEdgePosition[];
  /** True when the edge is also the one being traversed right now. */
  readonly inFlightOnEdge: boolean;
}

export type AffectedEntityFailureReason =
  | CommitmentFailureReason
  | "VEHICLE_STATE_MISSING"
  | "DUPLICATE_VEHICLE"
  | "DUPLICATE_ROUTE_ID"
  | "AMBIGUOUS_VEHICLE_ROUTE"
  | "UNEXPECTED_VEHICLE_STATE"
  | "UNSUPPORTED_EVENT_TYPE";

export interface AffectedEntityFailure {
  readonly ok: false;
  readonly reason: AffectedEntityFailureReason;
  readonly detail: string;
}

export interface RoadClosedAffectedResult {
  readonly ok: true;
  readonly kind: "road_closed";
  readonly edgeId: string;
  readonly affectedRoutes: readonly AffectedRoute[];
}

export interface TravelTimeChangedAffectedResult {
  readonly ok: true;
  readonly kind: "travel_time_changed";
  readonly edgeId: string;
  readonly affectedRoutes: readonly AffectedRoute[];
}

export interface RoadReopenedAffectedResult {
  readonly ok: true;
  readonly kind: "road_reopened";
  readonly edgeId: string;
  readonly affectedRoutes: readonly [];
  readonly mayEnableUnreachableOrders: true;
}

export interface OrderCreatedAffectedResult {
  readonly ok: true;
  readonly kind: "order_created";
  readonly orderId: string;
  readonly affectedRoutes: readonly [];
  readonly processing: "ALWAYS";
}

/**
 * Where a cancelled order's stop sits relative to its vehicle's commitment.
 * The leg is the one whose arrival order is the cancelled order.
 */
export type CancelledStopPosition =
  | "passed"
  | "in_service"
  | "committed"
  | "modifiable";

export interface CancelledOrderAssignment {
  readonly routeId: string;
  readonly vehicleId: string;
  readonly routeVersion: number;
  readonly legIndex: number;
  readonly stop: CancelledStopPosition;
}

export interface OrderCancelledAffectedResult {
  readonly ok: true;
  readonly kind: "order_cancelled";
  readonly orderId: string;
  /** Null when no committed route arrives at the order. */
  readonly assignment: CancelledOrderAssignment | null;
  readonly affectedRoutes: readonly [];
}

/** One undelivered stop of a vehicle that breaks down (M9). */
export interface BrokenVehicleStop {
  readonly orderId: string;
  readonly legIndex: number;
  readonly stop: Exclude<CancelledStopPosition, "passed">;
}

export interface VehicleBrokenDownAffectedResult {
  readonly ok: true;
  readonly kind: "vehicle_broken_down";
  readonly vehicleId: string;
  /** Null when the vehicle has no committed route. */
  readonly route: {
    readonly routeId: string;
    readonly routeVersion: number;
    /** The phase at the instant of the breakdown. */
    readonly phase: VehiclePhase;
    /** Undelivered stops ahead, in route order. Empty when completed. */
    readonly remainingStops: readonly BrokenVehicleStop[];
  } | null;
  readonly affectedRoutes: readonly [];
}

export interface VehicleAvailableAffectedResult {
  readonly ok: true;
  readonly kind: "vehicle_available";
  readonly vehicleId: string;
  /** Null when the vehicle has no committed route. */
  readonly route: {
    readonly routeId: string;
    readonly routeVersion: number;
    /** `broken_down` when it stopped on the road, `completed` at the depot. */
    readonly phase: VehiclePhase;
  } | null;
  readonly affectedRoutes: readonly [];
}

export type AffectedEntityResult =
  | RoadClosedAffectedResult
  | TravelTimeChangedAffectedResult
  | RoadReopenedAffectedResult
  | OrderCreatedAffectedResult
  | OrderCancelledAffectedResult
  | VehicleBrokenDownAffectedResult
  | VehicleAvailableAffectedResult
  | AffectedEntityFailure;

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

/**
 * Resolves what is committed and what may still change for one vehicle, after
 * checking that `state` really describes progress along `route`.
 *
 * Failures are structured, never thrown:
 *   - ROUTE_STATE_MISMATCH: the state is not for this vehicle/route/version.
 *   - INCONSISTENT_PROGRESS: indices, current edge, or the completed-edge,
 *     completed-leg or served-order history do not match the route.
 */
export function resolveRouteCommitment(
  route: ExpandedRoute,
  state: VehicleSimulationState,
): RouteCommitmentResult {
  if (state.vehicleId !== route.vehicleId) {
    return commitmentFailure(
      "ROUTE_STATE_MISMATCH",
      `State is for vehicle ${state.vehicleId} but route ${route.routeId} belongs to vehicle ${route.vehicleId}`,
    );
  }

  if (state.routeId !== route.routeId) {
    return commitmentFailure(
      "ROUTE_STATE_MISMATCH",
      `State of vehicle ${state.vehicleId} is for route ${state.routeId}, not route ${route.routeId}`,
    );
  }

  if (state.routeVersion !== route.version) {
    return commitmentFailure(
      "ROUTE_STATE_MISMATCH",
      `State of vehicle ${state.vehicleId} is for route version ${String(state.routeVersion)}, not version ${String(route.version)}`,
    );
  }

  switch (state.phase) {
    case "idle_at_depot":
      return resolveIdle(route, state);
    case "traveling":
      return resolveTraveling(route, state);
    case "waiting": // at the stop, like a vehicle in service (M12)
    case "servicing":
      return resolveServicing(route, state);
    case "blocked":
      return resolveBlocked(route, state);
    case "completed":
      return resolveCompleted(route, state);
    case "broken_down":
      return resolveBrokenDown(route, state);
    default:
      return inconsistent(
        `Vehicle ${state.vehicleId} has unknown phase: ${String(state.phase)}`,
      );
  }
}

/**
 * Identifies the committed routes an event affects. See the module doc for
 * the rules and for the caller contracts (skip no-op events; same-instant
 * ordering).
 */
export function identifyAffectedEntities(
  event: AffectednessEvent,
  input: RouteProgressInput,
): AffectedEntityResult {
  switch (event.type) {
    case "order_created":
      // Deliberately does not read `input`: inconsistent route input must
      // never prevent a new order from being processed.
      return Object.freeze({
        ok: true,
        kind: "order_created",
        orderId: event.orderId,
        affectedRoutes: NO_ROUTES,
        processing: "ALWAYS",
      });

    case "road_closed": {
      const resolved = resolveInput(input);
      if (!resolved.ok) {
        return resolved;
      }

      return Object.freeze({
        ok: true,
        kind: "road_closed",
        edgeId: event.edgeId,
        affectedRoutes: collectAffected(
          resolved.entries,
          event.edgeId,
          "INVALIDATED",
        ),
      });
    }

    case "travel_time_changed": {
      const resolved = resolveInput(input);
      if (!resolved.ok) {
        return resolved;
      }

      return Object.freeze({
        ok: true,
        kind: "travel_time_changed",
        edgeId: event.edgeId,
        affectedRoutes: collectAffected(
          resolved.entries,
          event.edgeId,
          "RETIMED",
        ),
      });
    }

    case "road_reopened": {
      // A reopening cannot invalidate a committed route, but the input is
      // still validated so a corrupt snapshot is reported, not ignored.
      const resolved = resolveInput(input);
      if (!resolved.ok) {
        return resolved;
      }

      return Object.freeze({
        ok: true,
        kind: "road_reopened",
        edgeId: event.edgeId,
        affectedRoutes: NO_ROUTES,
        mayEnableUnreachableOrders: true,
      });
    }

    case "order_cancelled": {
      const resolved = resolveInput(input);
      if (!resolved.ok) {
        return resolved;
      }

      return Object.freeze({
        ok: true,
        kind: "order_cancelled",
        orderId: event.orderId,
        assignment: findCancelledStop(resolved.entries, event.orderId),
        affectedRoutes: NO_ROUTES,
      });
    }

    case "vehicle_broken_down": {
      const resolved = resolveInput(input);
      if (!resolved.ok) {
        return resolved;
      }

      return Object.freeze({
        ok: true,
        kind: "vehicle_broken_down",
        vehicleId: event.vehicleId,
        route: findBrokenVehicleRoute(resolved.entries, event.vehicleId),
        affectedRoutes: NO_ROUTES,
      });
    }

    case "vehicle_available": {
      const resolved = resolveInput(input);
      if (!resolved.ok) {
        return resolved;
      }

      const entry = resolved.entries.find(({ route }) => route.vehicleId === event.vehicleId);
      return Object.freeze({
        ok: true,
        kind: "vehicle_available",
        vehicleId: event.vehicleId,
        route:
          entry === undefined
            ? null
            : Object.freeze({
                routeId: entry.route.routeId,
                routeVersion: entry.route.version,
                phase: entry.state.phase,
              }),
        affectedRoutes: NO_ROUTES,
      });
    }

    default:
      return unsupportedEvent(event);
  }
}

// ---------------------------------------------------------------------------
// commitment resolution
// ---------------------------------------------------------------------------

function resolveIdle(
  route: ExpandedRoute,
  state: VehicleSimulationState,
): RouteCommitmentResult {
  if (
    state.legIndex !== 0 ||
    state.edgeIndexInLeg !== 0 ||
    state.currentEdgeId !== null
  ) {
    return inconsistent(
      `Vehicle ${state.vehicleId} is idle_at_depot but reports legIndex ${String(state.legIndex)}, edgeIndexInLeg ${String(state.edgeIndexInLeg)}, currentEdgeId ${String(state.currentEdgeId)}`,
    );
  }

  const historyProblem = checkHistory(route, state, {
    completedEdgeIds: [],
    completedLegCount: 0,
    servedLegCount: 0,
  });
  if (historyProblem !== null) {
    return inconsistent(historyProblem);
  }

  return buildCommitment(route, state, null, firstEdgeFromLeg(route.legs, 0));
}

function resolveTraveling(
  route: ExpandedRoute,
  state: VehicleSimulationState,
): RouteCommitmentResult {
  const { legIndex, edgeIndexInLeg } = state;
  const leg = legAt(route, legIndex);
  if (leg === undefined) {
    return inconsistent(
      `Vehicle ${state.vehicleId} is traveling at legIndex ${String(legIndex)}, outside route ${route.routeId} (${String(route.legs.length)} legs)`,
    );
  }

  if (
    !Number.isInteger(edgeIndexInLeg) ||
    edgeIndexInLeg < 0 ||
    edgeIndexInLeg >= leg.edgeIds.length
  ) {
    return inconsistent(
      `Vehicle ${state.vehicleId} is traveling at edgeIndexInLeg ${String(edgeIndexInLeg)}, outside leg ${String(legIndex)} (${String(leg.edgeIds.length)} edges)`,
    );
  }

  const edgeId = leg.edgeIds[edgeIndexInLeg];
  if (edgeId === undefined || state.currentEdgeId !== edgeId) {
    return inconsistent(
      `Vehicle ${state.vehicleId} reports currentEdgeId ${String(state.currentEdgeId)} but leg ${String(legIndex)} edge ${String(edgeIndexInLeg)} is ${String(edgeId)}`,
    );
  }

  const historyProblem = checkHistory(route, state, {
    completedEdgeIds: [
      ...edgesOfLegs(route.legs, legIndex),
      ...leg.edgeIds.slice(0, edgeIndexInLeg),
    ],
    completedLegCount: legIndex,
    servedLegCount: legIndex,
  });
  if (historyProblem !== null) {
    return inconsistent(historyProblem);
  }

  const next: RouteEdgePosition | null =
    edgeIndexInLeg + 1 < leg.edgeIds.length
      ? { legIndex, edgeIndexInLeg: edgeIndexInLeg + 1 }
      : firstEdgeFromLeg(route.legs, legIndex + 1);

  return buildCommitment(
    route,
    state,
    { position: { legIndex, edgeIndexInLeg }, edgeId },
    next,
  );
}

function resolveServicing(
  route: ExpandedRoute,
  state: VehicleSimulationState,
): RouteCommitmentResult {
  const { legIndex } = state;
  const leg = legAt(route, legIndex);
  if (leg === undefined) {
    return inconsistent(
      `Vehicle ${state.vehicleId} is ${state.phase} at legIndex ${String(legIndex)}, outside route ${route.routeId} (${String(route.legs.length)} legs)`,
    );
  }

  if (leg.arrivalOrderId === null) {
    return inconsistent(
      `Vehicle ${state.vehicleId} is ${state.phase} after leg ${String(legIndex)}, which has no arrival order`,
    );
  }

  // The engine resets edgeIndexInLeg to 0 on arrival at a leg end.
  if (state.edgeIndexInLeg !== 0 || state.currentEdgeId !== null) {
    return inconsistent(
      `Vehicle ${state.vehicleId} is ${state.phase} but reports edgeIndexInLeg ${String(state.edgeIndexInLeg)}, currentEdgeId ${String(state.currentEdgeId)}`,
    );
  }

  const historyProblem = checkHistory(route, state, {
    completedEdgeIds: edgesOfLegs(route.legs, legIndex + 1),
    completedLegCount: legIndex + 1,
    servedLegCount: legIndex,
  });
  if (historyProblem !== null) {
    return inconsistent(historyProblem);
  }

  return buildCommitment(
    route,
    state,
    null,
    firstEdgeFromLeg(route.legs, legIndex + 1),
  );
}

/**
 * A blocked vehicle waits at a node in front of the edge at (legIndex,
 * edgeIndexInLeg), which the engine refused to enter. Its history is exactly
 * that of a vehicle traveling on that edge, but nothing is in flight and the
 * refused edge itself is still modifiable.
 */
function resolveBlocked(
  route: ExpandedRoute,
  state: VehicleSimulationState,
): RouteCommitmentResult {
  const { legIndex, edgeIndexInLeg } = state;
  const leg = legAt(route, legIndex);
  if (leg === undefined) {
    return inconsistent(
      `Vehicle ${state.vehicleId} is blocked at legIndex ${String(legIndex)}, outside route ${route.routeId} (${String(route.legs.length)} legs)`,
    );
  }

  if (
    !Number.isInteger(edgeIndexInLeg) ||
    edgeIndexInLeg < 0 ||
    edgeIndexInLeg >= leg.edgeIds.length
  ) {
    return inconsistent(
      `Vehicle ${state.vehicleId} is blocked at edgeIndexInLeg ${String(edgeIndexInLeg)}, outside leg ${String(legIndex)} (${String(leg.edgeIds.length)} edges)`,
    );
  }

  if (state.currentEdgeId !== null) {
    return inconsistent(
      `Vehicle ${state.vehicleId} is blocked but reports currentEdgeId ${state.currentEdgeId}`,
    );
  }

  const historyProblem = checkHistory(route, state, {
    completedEdgeIds: [
      ...edgesOfLegs(route.legs, legIndex),
      ...leg.edgeIds.slice(0, edgeIndexInLeg),
    ],
    completedLegCount: legIndex,
    servedLegCount: legIndex,
  });
  if (historyProblem !== null) {
    return inconsistent(historyProblem);
  }

  return buildCommitment(route, state, null, { legIndex, edgeIndexInLeg });
}

function resolveCompleted(
  route: ExpandedRoute,
  state: VehicleSimulationState,
): RouteCommitmentResult {
  if (
    state.legIndex !== route.legs.length ||
    state.edgeIndexInLeg !== 0 ||
    state.currentEdgeId !== null
  ) {
    return inconsistent(
      `Vehicle ${state.vehicleId} is completed but reports legIndex ${String(state.legIndex)} (expected ${String(route.legs.length)}), edgeIndexInLeg ${String(state.edgeIndexInLeg)}, currentEdgeId ${String(state.currentEdgeId)}`,
    );
  }

  const historyProblem = checkHistory(route, state, {
    completedEdgeIds: edgesOfLegs(route.legs, route.legs.length),
    completedLegCount: route.legs.length,
    servedLegCount: route.legs.length,
  });
  if (historyProblem !== null) {
    return inconsistent(historyProblem);
  }

  return buildCommitment(route, state, null, null);
}

/**
 * A broken-down vehicle keeps the exact position and history it had when it
 * stopped (M9), so it is checked with the rules of the phase it was in. That
 * phase follows from the state: on an edge it was traveling; at a node with
 * the current leg already completed it was servicing; otherwise it was
 * blocked in front of the next edge. Nothing remains in flight or modifiable.
 */
function resolveBrokenDown(
  route: ExpandedRoute,
  state: VehicleSimulationState,
): RouteCommitmentResult {
  const stopped =
    state.currentEdgeId !== null
      ? resolveTraveling(route, state)
      : state.completedLegIndexes.length > state.legIndex
        ? resolveServicing(route, state)
        : resolveBlocked(route, state);

  return stopped.ok ? buildCommitment(route, state, null, null) : stopped;
}

/**
 * Where a broken-down vehicle would continue if it returned to service (M11):
 * `edgeIndexInLeg` edges of its current leg stay as they are, namely the ones
 * it completed and the one it stopped on. If it broke down while servicing,
 * the whole leg is driven. The vehicle continues from the end of that part.
 */
export function standingPosition(
  route: ExpandedRoute,
  state: VehicleSimulationState,
): RouteEdgePosition {
  const { legIndex } = state;
  if (state.currentEdgeId !== null) {
    return { legIndex, edgeIndexInLeg: state.edgeIndexInLeg + 1 };
  }
  const interruptedService = state.completedLegIndexes.length > legIndex;
  return {
    legIndex,
    edgeIndexInLeg: interruptedService
      ? (route.legs[legIndex]?.edgeIds.length ?? 0)
      : state.edgeIndexInLeg,
  };
}

interface ExpectedHistory {
  readonly completedEdgeIds: readonly string[];
  /** Legs fully traversed: expected completedLegIndexes is 0..n-1. */
  readonly completedLegCount: number;
  /** Legs whose arrival order has been served. */
  readonly servedLegCount: number;
}

/**
 * Compares the state's append-only history with the exact history the engine
 * must have produced for the reported position. Returns a description of the
 * first discrepancy, or null when the history matches.
 */
function checkHistory(
  route: ExpandedRoute,
  state: VehicleSimulationState,
  expected: ExpectedHistory,
): string | null {
  const expectedLegIndexes = Array.from(
    { length: expected.completedLegCount },
    (_, index) => index,
  );

  // A passed leg's arrival order was either served or skipped (M7.1). The
  // state's skipped IDs decide which; both sequences must then match exactly,
  // so a skipped ID that no passed leg arrives at, or one listed twice, still
  // fails.
  const skipped = new Set(state.skippedOrderIds);
  const expectedServed: string[] = [];
  const expectedSkipped: string[] = [];
  for (const leg of route.legs.slice(0, expected.servedLegCount)) {
    if (leg.arrivalOrderId !== null) {
      (skipped.has(leg.arrivalOrderId) ? expectedSkipped : expectedServed).push(
        leg.arrivalOrderId,
      );
    }
  }

  return (
    sequenceMismatch(
      "completedEdgeIds",
      state.vehicleId,
      state.completedEdgeIds,
      expected.completedEdgeIds,
    ) ??
    sequenceMismatch(
      "completedLegIndexes",
      state.vehicleId,
      state.completedLegIndexes,
      expectedLegIndexes,
    ) ??
    sequenceMismatch(
      "servedOrderIds",
      state.vehicleId,
      state.servedOrderIds,
      expectedServed,
    ) ??
    sequenceMismatch(
      "skippedOrderIds",
      state.vehicleId,
      state.skippedOrderIds,
      expectedSkipped,
    )
  );
}

function sequenceMismatch<T extends string | number>(
  field: string,
  vehicleId: string,
  actual: readonly T[],
  expected: readonly T[],
): string | null {
  if (actual.length !== expected.length) {
    return `Vehicle ${vehicleId} ${field} has ${String(actual.length)} entries, expected ${String(expected.length)}`;
  }

  for (let index = 0; index < expected.length; index++) {
    if (actual[index] !== expected[index]) {
      return `Vehicle ${vehicleId} ${field}[${String(index)}] is ${String(actual[index])}, expected ${String(expected[index])}`;
    }
  }

  return null;
}

function legAt(route: ExpandedRoute, legIndex: number): RouteLeg | undefined {
  if (!Number.isInteger(legIndex) || legIndex < 0) {
    return undefined;
  }

  return route.legs[legIndex];
}

/** Edges of legs [0, count), concatenated in traversal order. */
function edgesOfLegs(legs: readonly RouteLeg[], count: number): string[] {
  return legs.slice(0, count).flatMap((leg) => [...leg.edgeIds]);
}

/**
 * First edge position at or after `startLeg`, skipping zero-edge legs, or
 * null when no edge remains.
 */
function firstEdgeFromLeg(
  legs: readonly RouteLeg[],
  startLeg: number,
): RouteEdgePosition | null {
  for (let legIndex = startLeg; legIndex < legs.length; legIndex++) {
    const leg = legs[legIndex];
    if (leg !== undefined && leg.edgeIds.length > 0) {
      return { legIndex, edgeIndexInLeg: 0 };
    }
  }

  return null;
}

function buildCommitment(
  route: ExpandedRoute,
  state: VehicleSimulationState,
  inFlight: {
    readonly position: RouteEdgePosition;
    readonly edgeId: string;
  } | null,
  modifiableFrom: RouteEdgePosition | null,
): RouteCommitmentResult {
  return Object.freeze({
    ok: true,
    commitment: Object.freeze({
      routeId: route.routeId,
      vehicleId: route.vehicleId,
      routeVersion: route.version,
      phase: state.phase,
      inFlight:
        inFlight === null
          ? null
          : Object.freeze({
              position: Object.freeze({ ...inFlight.position }),
              edgeId: inFlight.edgeId,
            }),
      modifiableFrom:
        modifiableFrom === null ? null : Object.freeze({ ...modifiableFrom }),
    }),
  });
}

function inconsistent(detail: string): RouteCommitmentResult {
  return commitmentFailure("INCONSISTENT_PROGRESS", detail);
}

function commitmentFailure(
  reason: CommitmentFailureReason,
  detail: string,
): RouteCommitmentResult {
  return Object.freeze({ ok: false, reason, detail });
}

// ---------------------------------------------------------------------------
// input validation and affectedness
// ---------------------------------------------------------------------------

interface ResolvedRoute {
  readonly route: ExpandedRoute;
  readonly state: VehicleSimulationState;
  readonly commitment: RouteCommitment;
}

type ResolvedInput =
  | { readonly ok: true; readonly entries: readonly ResolvedRoute[] }
  | AffectedEntityFailure;

const NO_ROUTES: readonly [] = Object.freeze([] as const);

/**
 * Validates the whole input in a fixed phase order, then resolves every
 * commitment with routes sorted by (vehicleId, routeId). Within a phase the
 * smallest offending ID is reported, so the outcome never depends on the
 * order the caller listed routes or states.
 */
function resolveInput(input: RouteProgressInput): ResolvedInput {
  const stateByVehicleId = new Map<string, VehicleSimulationState>();
  const duplicateStateVehicleIds = new Set<string>();
  for (const state of input.vehicleStates) {
    if (stateByVehicleId.has(state.vehicleId)) {
      duplicateStateVehicleIds.add(state.vehicleId);
    } else {
      stateByVehicleId.set(state.vehicleId, state);
    }
  }

  const duplicateStateVehicleId = smallest(duplicateStateVehicleIds);
  if (duplicateStateVehicleId !== undefined) {
    return failure(
      "DUPLICATE_VEHICLE",
      `More than one vehicle state for vehicle ${duplicateStateVehicleId}`,
    );
  }

  const seenRouteIds = new Set<string>();
  const duplicateRouteIds = new Set<string>();
  const routeCountByVehicleId = new Map<string, number>();
  for (const route of input.routes) {
    if (seenRouteIds.has(route.routeId)) {
      duplicateRouteIds.add(route.routeId);
    }
    seenRouteIds.add(route.routeId);
    routeCountByVehicleId.set(
      route.vehicleId,
      (routeCountByVehicleId.get(route.vehicleId) ?? 0) + 1,
    );
  }

  const duplicateRouteId = smallest(duplicateRouteIds);
  if (duplicateRouteId !== undefined) {
    return failure(
      "DUPLICATE_ROUTE_ID",
      `More than one route with ID ${duplicateRouteId}`,
    );
  }

  const ambiguousVehicleId = smallest(
    [...routeCountByVehicleId]
      .filter(([, count]) => count > 1)
      .map(([vehicleId]) => vehicleId),
  );
  if (ambiguousVehicleId !== undefined) {
    return failure(
      "AMBIGUOUS_VEHICLE_ROUTE",
      `Vehicle ${ambiguousVehicleId} has more than one committed route`,
    );
  }

  const missingStateVehicleId = smallest(
    [...routeCountByVehicleId.keys()].filter(
      (vehicleId) => !stateByVehicleId.has(vehicleId),
    ),
  );
  if (missingStateVehicleId !== undefined) {
    return failure(
      "VEHICLE_STATE_MISSING",
      `No vehicle state for vehicle ${missingStateVehicleId}, which has a committed route`,
    );
  }

  const unexpectedStateVehicleId = smallest(
    [...stateByVehicleId.keys()].filter(
      (vehicleId) => !routeCountByVehicleId.has(vehicleId),
    ),
  );
  if (unexpectedStateVehicleId !== undefined) {
    return failure(
      "UNEXPECTED_VEHICLE_STATE",
      `Vehicle ${unexpectedStateVehicleId} has a state but no committed route`,
    );
  }

  const sortedRoutes = [...input.routes].sort((a, b) => {
    const byVehicle = compareIds(a.vehicleId, b.vehicleId);
    return byVehicle !== 0 ? byVehicle : compareIds(a.routeId, b.routeId);
  });

  const entries: ResolvedRoute[] = [];
  for (const route of sortedRoutes) {
    const state = stateByVehicleId.get(route.vehicleId);
    if (state === undefined) {
      // Unreachable: the missing-state phase above rejects this.
      return failure(
        "VEHICLE_STATE_MISSING",
        `No vehicle state for vehicle ${route.vehicleId}`,
      );
    }

    const resolved = resolveRouteCommitment(route, state);
    if (!resolved.ok) {
      return failure(resolved.reason, resolved.detail);
    }

    entries.push({ route, state, commitment: resolved.commitment });
  }

  return { ok: true, entries };
}

/** The broken vehicle's route and its undelivered stops ahead (M9). */
function findBrokenVehicleRoute(
  entries: readonly ResolvedRoute[],
  vehicleId: string,
): VehicleBrokenDownAffectedResult["route"] {
  const entry = entries.find(({ route }) => route.vehicleId === vehicleId);
  if (entry === undefined) {
    return null;
  }

  const { route, state, commitment } = entry;
  const pendingSkips = new Set(state.pendingSkipOrderIds);
  const remainingStops: BrokenVehicleStop[] = [];
  if (state.phase !== "broken_down") {
    for (const [legIndex, leg] of route.legs.entries()) {
      if (leg.arrivalOrderId === null || pendingSkips.has(leg.arrivalOrderId)) {
        continue;
      }
      const stop = cancelledStopPosition(legIndex, state, commitment);
      if (stop !== "passed") {
        remainingStops.push(Object.freeze({ orderId: leg.arrivalOrderId, legIndex, stop }));
      }
    }
  }

  return Object.freeze({
    routeId: route.routeId,
    routeVersion: route.version,
    phase: state.phase,
    remainingStops: Object.freeze(remainingStops),
  });
}

/**
 * The first route (in (vehicleId, routeId) order) with a leg arriving at the
 * order, and that stop's position. A consistent fleet has at most one. Legs a
 * broken-down vehicle never finished do not count (M9): their orders were
 * released and may be on another route, or on none.
 */
function findCancelledStop(
  entries: readonly ResolvedRoute[],
  orderId: string,
): CancelledOrderAssignment | null {
  for (const { route, state, commitment } of entries) {
    const legIndex = route.legs.findIndex((leg) => leg.arrivalOrderId === orderId);
    if (legIndex < 0 || (state.phase === "broken_down" && !isPassedLeg(legIndex, state))) {
      continue;
    }

    return Object.freeze({
      routeId: route.routeId,
      vehicleId: route.vehicleId,
      routeVersion: route.version,
      legIndex,
      stop: cancelledStopPosition(legIndex, state, commitment),
    });
  }

  return null;
}

/** True when the leg's arrival order was served or skipped by the vehicle. */
function isPassedLeg(legIndex: number, state: VehicleSimulationState): boolean {
  return state.phase === "completed" || legIndex < state.legIndex;
}

function cancelledStopPosition(
  legIndex: number,
  state: VehicleSimulationState,
  commitment: RouteCommitment,
): CancelledStopPosition {
  if (isPassedLeg(legIndex, state)) {
    return "passed";
  }
  if (legIndex === state.legIndex && state.phase === "servicing") {
    return "in_service";
  }
  // Same rule the engine uses for plan replacement: every leg before the
  // first modifiable position is copied verbatim, so its stop is fixed.
  const boundary = commitment.modifiableFrom;
  if (boundary === null || legIndex < boundary.legIndex) {
    return "committed";
  }
  return "modifiable";
}

function collectAffected(
  entries: readonly ResolvedRoute[],
  edgeId: string,
  impact: AffectedRoute["impact"],
): readonly AffectedRoute[] {
  const affected: AffectedRoute[] = [];

  for (const entry of entries) {
    const result = findAffectedRoute(entry, edgeId, impact);
    if (result !== null) {
      affected.push(result);
    }
  }

  // `entries` is already sorted by (vehicleId, routeId).
  return Object.freeze(affected);
}

/**
 * Scans the route in order. An occurrence counts only inside the modifiable
 * suffix. The in-flight occurrence is recorded in `inFlightOnEdge` but never
 * makes the route affected on its own; completed occurrences are ignored.
 */
function findAffectedRoute(
  entry: ResolvedRoute,
  edgeId: string,
  impact: AffectedRoute["impact"],
): AffectedRoute | null {
  const { route, commitment } = entry;
  const occurrences: RouteEdgePosition[] = [];
  let inFlightOnEdge = false;

  for (const [legIndex, leg] of route.legs.entries()) {
    for (const [edgeIndexInLeg, candidate] of leg.edgeIds.entries()) {
      if (candidate !== edgeId) {
        continue;
      }

      const position = { legIndex, edgeIndexInLeg };

      if (
        commitment.inFlight !== null &&
        comparePositions(position, commitment.inFlight.position) === 0
      ) {
        inFlightOnEdge = true;
        continue;
      }

      if (
        commitment.modifiableFrom !== null &&
        comparePositions(position, commitment.modifiableFrom) >= 0
      ) {
        occurrences.push(Object.freeze(position));
      }
    }
  }

  if (occurrences.length === 0) {
    return null;
  }

  return Object.freeze({
    routeId: route.routeId,
    vehicleId: route.vehicleId,
    routeVersion: route.version,
    impact,
    occurrences: Object.freeze(occurrences),
    inFlightOnEdge,
  });
}

function comparePositions(a: RouteEdgePosition, b: RouteEdgePosition): number {
  return a.legIndex !== b.legIndex
    ? a.legIndex - b.legIndex
    : a.edgeIndexInLeg - b.edgeIndexInLeg;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function smallest(ids: Iterable<string>): string | undefined {
  let best: string | undefined;
  for (const id of ids) {
    if (best === undefined || compareIds(id, best) < 0) {
      best = id;
    }
  }

  return best;
}

function failure(
  reason: AffectedEntityFailureReason,
  detail: string,
): AffectedEntityFailure {
  return Object.freeze({ ok: false, reason, detail });
}

/**
 * Compile-time exhaustiveness guard for the switch in identifyAffectedEntities.
 * At runtime it returns a structured failure for a malformed event.
 */
function unsupportedEvent(event: never): AffectedEntityFailure {
  const type = (event as { readonly type?: unknown }).type;
  return failure(
    "UNSUPPORTED_EVENT_TYPE",
    `Affected-entity identification does not support event type: ${String(type)}`,
  );
}