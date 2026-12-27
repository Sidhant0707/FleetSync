import type { RoadGraph } from "./RoadGraph.js";
import type { Depot, Order, Route, SoftTimeWindow, Vehicle } from "./types.js";
import {
  resolveRouteCommitment,
  standingPosition,
  type RouteEdgePosition,
} from "./affectedEntities.js";
import { checkPlanFeasibility } from "./planFeasibility.js";
import { windowProblem } from "./schedule.js";
import { SimulationClock } from "./simulationClock.js";
import {
  expandRoute,
  type ExpandedRoute,
  type RouteLeg,
} from "./routeExpansion.js";
import {
  SimulationEventLog,
  type SimulationEvent,
  type SimulationEventInput,
} from "./simulationEvents.js";

export type SimulationStatus = "not_started" | "running" | "completed";

/**
 * What the engine does when a vehicle reaches an edge that is closed in the
 * graph at the moment it would enter it.
 *
 *   stall  enter it anyway with its infinite weight locked as the duration.
 *          The vehicle never arrives. This is the original Phase 2/M3
 *          behaviour and stays the default.
 *   block  refuse to enter it: the vehicle stays at its current node in the
 *          "blocked" phase until the edge is reopened (retryBlockedVehicles)
 *          or its route is repaired. Time keeps advancing while it waits.
 *
 * Only entry is gated. An edge that has already been entered is a commitment
 * and is never re-checked or interrupted, whatever happens to it later.
 */
export type ClosedEdgePolicy = "stall" | "block";

export type VehiclePhase =
  | "idle_at_depot"
  | "traveling"
  /**
   * Arrived at a stop before its time window opens (M12). It stays there until
   * then and starts the service at once. The leg is completed, as while
   * servicing, but the visit has not begun: the stop can still be cancelled.
   */
  | "waiting"
  | "servicing"
  /**
   * Waiting at `currentNodeId` in front of the edge at (legIndex,
   * edgeIndexInLeg), which the engine refused to enter because it is closed.
   * Only reachable with closedEdgePolicy "block". The refused edge has not
   * been entered, so it is not committed.
   */
  | "blocked"
  | "completed"
  /**
   * Broken down (M9): the vehicle stays where it stopped, on an edge
   * (`currentEdgeId`, with the elapsed time and locked duration it had) or at
   * a node. It does not move, serve or take an order until `returnToService`
   * (M11).
   */
  | "broken_down";

export interface VehicleSimulationState {
  readonly vehicleId: string;
  readonly routeId: string;
  readonly routeVersion: number;
  readonly phase: VehiclePhase;

  /** Set when the vehicle sits on a node; null while it is on an edge. */
  readonly currentNodeId: string | null;
  readonly currentEdgeId: string | null;
  readonly edgeElapsed: number;

  /** Locked when the edge is entered; null while the vehicle is at a node. */
  readonly edgeDuration: number | null;

  /** Convenience for rendering only; never read by transition logic. */
  readonly edgeProgress: number;

  readonly legIndex: number;
  readonly edgeIndexInLeg: number;
  readonly nextStopSequenceNo: number | null;

  /** Append-only history. Earlier snapshots are always a prefix of later ones. */
  readonly completedEdgeIds: readonly string[];
  readonly completedLegIndexes: readonly number[];
  readonly servedOrderIds: readonly string[];
  /**
   * Orders whose stop this vehicle reached without serving, because their
   * service was cancelled (M7.1). Append-only, in arrival order. A passed leg's
   * arrival order is in exactly one of servedOrderIds and skippedOrderIds.
   */
  readonly skippedOrderIds: readonly string[];
  /**
   * Orders on this vehicle's route, not yet reached, whose service has been
   * cancelled with cancelStopService: on arrival they are skipped. In the
   * order the cancellations were made.
   */
  readonly pendingSkipOrderIds: readonly string[];

  readonly serviceElapsed: number;
  /** Present only while `waiting` (M12): when the stop's window opens. */
  readonly waitingUntil?: number;
  readonly totalTravelTime: number;
  readonly departedAtSimTime: number | null;
  readonly completedAtSimTime: number | null;
}

/** How a delivery relates to its order's time window (M12). */
export interface DeliveryTiming {
  readonly window: SoftTimeWindow;
  readonly arrivedAtSimTime: number;
  /** Time spent at the stop before the window opened. */
  readonly waited: number;
  /** Arrival minus the end of the window, or 0. */
  readonly late: number;
}

export interface OrderDeliveryRecord {
  readonly orderId: string;
  readonly nodeId: string;
  readonly vehicleId: string;
  readonly routeId: string;
  readonly sequenceNo: number;
  readonly deliveredAtSimTime: number;
  /** Present only for an order with a time window (M12). */
  readonly timing?: DeliveryTiming;
}

export interface SimulationState {
  readonly status: SimulationStatus;
  readonly simTime: number;
  readonly depotNodeId: string;
  /** Sorted by vehicleId ascending. */
  readonly vehicles: readonly VehicleSimulationState[];
  /** In delivery order. */
  readonly deliveries: readonly OrderDeliveryRecord[];
  readonly completedAtSimTime: number | null;
}

/**
 * One consistent view of everything a progress-dependent consumer needs: the
 * committed expanded routes together with the vehicle states and the
 * simulation time they were read at.
 *
 * `routes[i]` and `vehicleStates[i]` describe the same vehicle (both sorted by
 * vehicleId ascending). `routes` holds the engine's own deeply frozen
 * `ExpandedRoute` objects, never copies or re-expansions. The shape of
 * `{ routes, vehicleStates }` is exactly what `identifyAffectedEntities`
 * expects as its route-progress input.
 */
export interface RouteProgressSnapshot {
  readonly status: SimulationStatus;
  readonly simTime: number;
  readonly routes: readonly ExpandedRoute[];
  readonly vehicleStates: readonly VehicleSimulationState[];
  /**
   * Earlier trips of vehicles that have left the depot again (M11), in the
   * order they were archived. `routes` and `vehicleStates` always describe a
   * vehicle's latest trip; its earlier ones are history and never change.
   */
  readonly finishedTrips: readonly FinishedTrip[];
}

/** One completed depot-to-depot trip (M11). */
export interface FinishedTrip {
  readonly route: ExpandedRoute;
  /** The vehicle's state when it was back at the depot (phase `completed`). */
  readonly vehicleState: VehicleSimulationState;
}

export interface SimulationEngineOptions {
  readonly graph: RoadGraph;
  readonly depot: Depot;
  readonly routes: readonly Route[];
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];

  /** Real-time playback factor only; never affects state transitions. */
  readonly clockMultiplier?: number;

  /** Simulation-time units spent at each stop before the order is served. */
  readonly serviceTimePerStop?: number;

  /** See ClosedEdgePolicy. Defaults to "stall". */
  readonly closedEdgePolicy?: ClosedEdgePolicy;
}

/**
 * A request to swap one vehicle's committed route for a repaired one. The
 * `expected*` fields are what the caller planned against; the engine refuses
 * the swap unless they still describe the engine exactly.
 */
export interface RouteReplacementRequest {
  readonly vehicleId: string;
  readonly expectedSimTime: number;
  /** The engine's own route object from the snapshot (compared by identity). */
  readonly expectedRoute: ExpandedRoute;
  readonly expectedVehicleState: VehicleSimulationState;
  readonly newRoute: ExpandedRoute;
  /**
   * replaceCommittedPlan only (M8): orders this plan drops that become
   * `cancelled` in the same commit. Each must be assigned to this vehicle (or
   * already cancelled) and absent from the new route.
   */
  readonly cancelledOrderIds?: readonly string[];
}

export type RouteReplacementFailureReason =
  | "NOT_RUNNING"
  | "UNKNOWN_VEHICLE"
  | "STALE_SIM_TIME"
  | "STALE_ROUTE"
  | "PROGRESS_MISMATCH"
  | "VEHICLE_COMPLETED"
  /** M9: the vehicle has broken down; its route can no longer change. */
  | "VEHICLE_BROKEN_DOWN"
  | "INVALID_ROUTE"
  /** M8: the plan names an order the engine does not know. */
  | "UNKNOWN_ORDER"
  /** M8: the plan serves a cancelled order (other than a pending skip it keeps). */
  | "ORDER_CANCELLED"
  /** M8: the plan serves, or cancels, an order assigned to another vehicle. */
  | "ORDER_ASSIGNED_ELSEWHERE";

export type RouteReplacementResult =
  | {
      readonly ok: true;
      /** The engine's own frozen copy, now committed. */
      readonly route: ExpandedRoute;
      /** Events emitted while resuming a blocked vehicle; otherwise empty. */
      readonly events: readonly SimulationEvent[];
    }
  | {
      readonly ok: false;
      readonly reason: RouteReplacementFailureReason;
      readonly detail: string;
    };

/**
 * A request to cancel the service of one order on a vehicle's route (M7.1).
 * The staleness guards are the same as for a route replacement.
 */
export interface StopServiceCancellationRequest {
  readonly vehicleId: string;
  readonly orderId: string;
  readonly expectedSimTime: number;
  /** The engine's own route object from the snapshot (compared by identity). */
  readonly expectedRoute: ExpandedRoute;
  readonly expectedVehicleState: VehicleSimulationState;
}

export type StopServiceCancellationFailureReason =
  | "NOT_RUNNING"
  | "UNKNOWN_VEHICLE"
  | "STALE_SIM_TIME"
  | "STALE_ROUTE"
  | "PROGRESS_MISMATCH"
  | "VEHICLE_COMPLETED"
  | "VEHICLE_BROKEN_DOWN"
  | "ORDER_NOT_ON_ROUTE"
  | "ORDER_ALREADY_PASSED"
  | "ORDER_IN_SERVICE";

export type StopServiceCancellationResult =
  | {
      readonly ok: true;
      /** Present only if the vehicle was waiting there and left at once (M12). */
      readonly events?: readonly SimulationEvent[];
    }
  | {
      readonly ok: false;
      readonly reason: StopServiceCancellationFailureReason;
      readonly detail: string;
    };

/**
 * Fleet-wide current assignment of one order (Phase 3, M8.0):
 *   assigned    the vehicle authorized to serve it: on its route ahead, held
 *               by it (UNREACHABLE), or already served by it;
 *   unassigned  available; any vehicle may claim it with a plan;
 *   cancelled   terminal: never served, never claimed, never released.
 */
export type OrderAssignmentState = "assigned" | "unassigned" | "cancelled";

export interface OrderAssignment {
  readonly orderId: string;
  readonly state: OrderAssignmentState;
  /** Set only when `state` is "assigned". */
  readonly vehicleId: string | null;
}

/** A request to release one held order from a vehicle (M8.0). */
export interface OrderReleaseRequest {
  readonly vehicleId: string;
  readonly orderId: string;
  readonly expectedSimTime: number;
  readonly expectedRoute: ExpandedRoute;
  readonly expectedVehicleState: VehicleSimulationState;
}

export type OrderAssignmentFailureReason =
  | "NOT_RUNNING"
  | "UNKNOWN_VEHICLE"
  | "STALE_SIM_TIME"
  | "STALE_ROUTE"
  | "PROGRESS_MISMATCH"
  | "VEHICLE_BROKEN_DOWN"
  | "INVALID_ORDER_ID"
  | "UNKNOWN_ORDER"
  | "ORDER_ALREADY_REGISTERED"
  /** M12: the window given with a new order is not valid. */
  | "INVALID_TIME_WINDOW"
  | "ORDER_CANCELLED"
  | "ORDER_NOT_ASSIGNED_TO_VEHICLE"
  | "ORDER_ALREADY_SERVED"
  | "ORDER_STILL_ON_ROUTE";

export type OrderAssignmentResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: OrderAssignmentFailureReason;
      readonly detail: string;
    };

/** A request to take one vehicle out of service where it is (M9). */
export interface VehicleBreakdownRequest {
  readonly vehicleId: string;
  readonly expectedSimTime: number;
  /** The engine's own route object from the snapshot (compared by identity). */
  readonly expectedRoute: ExpandedRoute;
  readonly expectedVehicleState: VehicleSimulationState;
  /**
   * True: if this was the last active vehicle, do not complete the simulation
   * yet, so that a parked vehicle can still be dispatched at this instant
   * (M10). The caller must then call `completeIfIdle`. Default false.
   */
  readonly deferCompletion?: boolean;
}

export type VehicleBreakdownFailureReason =
  | "NOT_RUNNING"
  | "UNKNOWN_VEHICLE"
  | "STALE_SIM_TIME"
  | "STALE_ROUTE"
  | "PROGRESS_MISMATCH"
  | "VEHICLE_COMPLETED"
  | "VEHICLE_BROKEN_DOWN";

export type VehicleBreakdownResult =
  | {
      readonly ok: true;
      /** Every order that became unassigned, sorted by orderId. */
      readonly releasedOrderIds: readonly string[];
      /** `vehicle.broken_down`, then `simulation.completed` if it was the last. */
      readonly events: readonly SimulationEvent[];
    }
  | {
      readonly ok: false;
      readonly reason: VehicleBreakdownFailureReason;
      readonly detail: string;
    };

/** A request to send a vehicle out of the depot (M10; next trips M11). */
export interface VehicleDispatchRequest {
  readonly expectedSimTime: number;
  /**
   * The route of the new trip: version 1, from the depot to at least one stop
   * and back, over open edges. Every stop's order must be unassigned.
   */
  readonly route: ExpandedRoute;
  /**
   * When true, a trip that ends at this very instant (an order at the depot
   * itself) does not complete the simulation yet, so that further vehicles can
   * be sent out. The caller must then call `completeIfIdle`. Default false.
   */
  readonly deferCompletion?: boolean;
}

export type VehicleDispatchFailureReason =
  | "NOT_RUNNING"
  | "UNKNOWN_VEHICLE"
  | "STALE_SIM_TIME"
  | "VEHICLE_ALREADY_ROUTED"
  | "INVALID_ROUTE"
  | "UNKNOWN_ORDER"
  | "ORDER_CANCELLED"
  | "ORDER_ASSIGNED_ELSEWHERE";

export type VehicleDispatchResult =
  | {
      readonly ok: true;
      /** The engine's own frozen copy, now committed. */
      readonly route: ExpandedRoute;
      /** `vehicle.dispatched`, then the departure and edge entry. */
      readonly events: readonly SimulationEvent[];
    }
  | {
      readonly ok: false;
      readonly reason: VehicleDispatchFailureReason;
      readonly detail: string;
    };

/** A request to put a broken-down vehicle back into service (M11). */
export interface VehicleReturnRequest {
  readonly vehicleId: string;
  readonly expectedSimTime: number;
  /** The engine's own route object from the snapshot (compared by identity). */
  readonly expectedRoute: ExpandedRoute;
  readonly expectedVehicleState: VehicleSimulationState;
  /**
   * How the vehicle continues, from where it stands to the depot: the next
   * version of its route. Every edge it has driven, and the edge it stopped
   * on, stay; everything after them is new. It may equal the old plan.
   */
  readonly newRoute: ExpandedRoute;
}

export type VehicleReturnFailureReason =
  | "NOT_RUNNING"
  | "UNKNOWN_VEHICLE"
  | "STALE_SIM_TIME"
  | "STALE_ROUTE"
  | "PROGRESS_MISMATCH"
  | "VEHICLE_NOT_BROKEN_DOWN"
  | "INVALID_ROUTE"
  | "UNKNOWN_ORDER"
  | "ORDER_CANCELLED"
  | "ORDER_ASSIGNED_ELSEWHERE";

export type VehicleReturnResult =
  | {
      readonly ok: true;
      /** The engine's own frozen copy, now committed. */
      readonly route: ExpandedRoute;
      /** Orders the vehicle was given with the new route, in visiting order. */
      readonly orderIds: readonly string[];
      /** `vehicle.available`, then what happens at once. */
      readonly events: readonly SimulationEvent[];
    }
  | {
      readonly ok: false;
      readonly reason: VehicleReturnFailureReason;
      readonly detail: string;
    };

export interface AdvanceOptions {
  /**
   * Stop at the first instant at which a vehicle gets back to the depot, even
   * before the target, so that it can be sent out again (M11). The simulation
   * is not completed there: the caller must then call `completeIfIdle`.
   * Default false.
   */
  readonly stopWhenVehicleReturns?: boolean;
}

interface AssignmentEntry {
  state: OrderAssignmentState;
  vehicleId: string | null;
}

interface VehicleRuntime {
  readonly vehicleId: string;
  expanded: ExpandedRoute;
  phase: VehiclePhase;
  currentNodeId: string | null;
  currentEdgeId: string | null;
  edgeElapsed: number;
  edgeDuration: number | null;
  legIndex: number;
  edgeIndexInLeg: number;
  serviceElapsed: number;
  /** The last arrival at a stop, and when its window opens if that is later (M12). */
  arrivedAtSimTime: number;
  waitingUntil: number;
  totalTravelTime: number;
  departedAtSimTime: number | null;
  completedAtSimTime: number | null;
  readonly completedEdgeIds: string[];
  readonly completedLegIndexes: number[];
  readonly servedOrderIds: string[];
  readonly skippedOrderIds: string[];
  pendingSkipOrderIds: string[];
}

/**
 * Deterministic discrete-event execution of a static FleetSync plan.
 *
 * Time only ever moves through explicit `advanceBy` deltas or `advanceTo`
 * absolute targets: the engine never reads a wall clock, sleeps, or schedules
 * timers. A real-time playback driver is expected to live outside the domain
 * and simply call `advanceBy` with `clock.toSimDuration(realElapsed)`. Callers
 * that need to land on a specific instant (operational events) use `advanceTo`.
 *
 * Nothing supplied by the caller is mutated. In particular `Order.status` is
 * left untouched: delivery is recorded in this engine's own state, so vehicle
 * capacity and order records remain exactly as the caller owns them.
 */
export class SimulationEngine {
  readonly #graph: RoadGraph;
  readonly #depotNodeId: string;
  readonly #serviceTimePerStop: number;
  /** Time windows of the registered orders that have one (M12). */
  readonly #windows = new Map<string, SoftTimeWindow>();
  readonly #closedEdgePolicy: ClosedEdgePolicy;
  readonly #clock: SimulationClock;
  readonly #log = new SimulationEventLog();
  /** Sorted by vehicleId. Replaced, never mutated, when a vehicle is dispatched. */
  #runtimes: readonly VehicleRuntime[];
  /** Every vehicle the engine was given, routed or parked at the depot (M10). */
  readonly #knownVehicleIds: ReadonlySet<string>;
  /** Earlier trips of vehicles that left again (M11). Append-only. */
  readonly #finishedTrips: FinishedTrip[] = [];
  #maxSteps: number;
  readonly #deliveries: OrderDeliveryRecord[] = [];
  /** Every delivered order and its vehicle, over all trips (M11). */
  readonly #deliveredBy = new Map<string, string>();
  /** M8.0: every registered order's current assignment. */
  readonly #assignments = new Map<string, AssignmentEntry>();
  #status: SimulationStatus = "not_started";
  /** See keepOpen (M11). */
  #open = false;
  #completedAtSimTime: number | null = null;

  constructor(options: SimulationEngineOptions) {
    const serviceTimePerStop = options.serviceTimePerStop ?? 0;
    if (!Number.isFinite(serviceTimePerStop) || serviceTimePerStop < 0) {
      throw new Error(
        `Invalid service time per stop: ${String(serviceTimePerStop)}; expected a non-negative finite number`,
      );
    }

    const closedEdgePolicy = options.closedEdgePolicy ?? "stall";
    if (closedEdgePolicy !== "stall" && closedEdgePolicy !== "block") {
      throw new Error(
        `Invalid closed-edge policy: ${String(closedEdgePolicy)}; expected "stall" or "block"`,
      );
    }

    this.#closedEdgePolicy = closedEdgePolicy;

    // SimulationClock validates the multiplier and owns its error message.
    this.#clock = new SimulationClock({
      multiplier: options.clockMultiplier ?? 1,
    });

    this.#graph = options.graph;
    this.#serviceTimePerStop = serviceTimePerStop;
    this.#depotNodeId = options.depot.nodeId;

    if (!options.graph.hasNode(options.depot.nodeId)) {
      throw new Error(
        `Depot node ${options.depot.nodeId} for depot ${options.depot.id} does not exist in graph`,
      );
    }

    const vehiclesMap = new Map<string, Vehicle>();
    for (const vehicle of options.vehicles) {
      vehiclesMap.set(vehicle.id, vehicle);
    }

    const ordersMap = new Map<string, Order>();
    for (const order of options.orders) {
      ordersMap.set(order.id, order);
      if (order.window !== undefined) {
        const problem = windowProblem(order.window);
        if (problem !== null) {
          throw new Error(`Invalid time window for order ${order.id}: ${problem}`);
        }
        this.#windows.set(order.id, Object.freeze({ ...order.window }));
      }
    }

    const depotsMap = new Map<string, Depot>([
      [options.depot.id, options.depot],
    ]);

    // Caller arrays are copied before sorting.
    const sortedRoutes = [...options.routes].sort((a, b) => {
      const byVehicle = compareIds(a.vehicleId, b.vehicleId);
      return byVehicle !== 0 ? byVehicle : compareIds(a.id, b.id);
    });

    const routeIdByVehicleId = new Map<string, string>();
    for (const route of sortedRoutes) {
      if (!vehiclesMap.has(route.vehicleId)) {
        throw new Error(
          `Route ${route.id} references unknown vehicle ${route.vehicleId}`,
        );
      }

      const existingRouteId = routeIdByVehicleId.get(route.vehicleId);
      if (existingRouteId !== undefined) {
        throw new Error(
          `Vehicle ${route.vehicleId} has more than one route: ${existingRouteId}, ${route.id}`,
        );
      }

      routeIdByVehicleId.set(route.vehicleId, route.id);
    }

    // Single authoritative pre-flight gate. Feasibility logic is not
    // duplicated here: constraint 11 of checkRouteFeasibility already proves
    // an open-edge path exists for every leg this engine will traverse.
    const feasibility = checkPlanFeasibility(
      sortedRoutes,
      vehiclesMap,
      ordersMap,
      depotsMap,
      options.graph,
    );

    if (!feasibility.feasible) {
      throw new Error(
        `Simulation requires a feasible plan; violations: ${feasibility.violations.join("; ")}`,
      );
    }

    const runtimes: VehicleRuntime[] = [];
    let transitionBudget = 0;

    for (const route of sortedRoutes) {
      const expansion = expandRoute(
        route,
        ordersMap,
        options.depot.nodeId,
        options.graph,
      );

      if (!expansion.ok) {
        throw new Error(
          `Cannot expand route ${route.id}: ${expansion.reason}; ${expansion.detail}`,
        );
      }

      const expanded = expansion.expanded;

      runtimes.push(newRuntime(expanded));

      for (const leg of expanded.legs) {
        transitionBudget += leg.edgeIds.length + 3;
      }
    }

    this.#runtimes = Object.freeze(runtimes);
    this.#knownVehicleIds = new Set(vehiclesMap.keys());

    // M8.0: every known order is registered. Arrival orders of an initial
    // route are assigned to that vehicle; every other known order is
    // unassigned. An absent entry never means "unassigned".
    for (const order of options.orders) {
      this.#assignments.set(order.id, { state: "unassigned", vehicleId: null });
    }
    for (const runtime of runtimes) {
      for (const leg of runtime.expanded.legs) {
        if (leg.arrivalOrderId !== null) {
          this.#assignments.set(leg.arrivalOrderId, {
            state: "assigned",
            vehicleId: runtime.vehicleId,
          });
        }
      }
    }
    this.#maxSteps = transitionBudget * 4 + 64;
  }

  /**
   * Replaces one vehicle's committed route with a repaired one, atomically.
   * Nothing changes unless every check passes, and a failure is returned as a
   * structured result, never thrown.
   *
   * Staleness: the engine must be running at exactly `expectedSimTime`, still
   * hold `expectedRoute` (same object), and the vehicle's current state must
   * equal `expectedVehicleState` field by field, histories included.
   *
   * Structure (checked here independently of any planner):
   *   - same route, vehicle and depot; version is exactly the old one + 1;
   *   - same legs with the same kind, endpoints and arrival orders, so the
   *     stop sequence is unchanged;
   *   - the preserved prefix (every edge before the vehicle's first modifiable
   *     position, which includes completed edges and the in-flight edge) is
   *     identical. It is NOT checked against the current graph: an edge the
   *     vehicle already traversed or is traversing may be closed now;
   *   - every edge after the prefix exists, is open, and each leg forms a
   *     contiguous path from its start (the prefix's last node) to its end;
   *   - the path actually changes.
   *
   * On success the engine stores a deep-frozen copy. The vehicle is not moved
   * and its in-flight edge, locked duration and elapsed time are untouched. A
   * blocked vehicle resumes at once along the new route.
   */
  replaceCommittedRoute(
    request: RouteReplacementRequest,
  ): RouteReplacementResult {
    return this.#replace(request, "path");
  }

  /**
   * Replaces one vehicle's remaining stop plan (Phase 3, M5 fallback):
   * the remaining stops may be re-ordered and stops may be dropped, unlike
   * replaceCommittedRoute, which keeps the stop sequence fixed.
   *
   * Every staleness guard of replaceCommittedRoute applies unchanged, and so
   * does the preserved prefix: legs before the vehicle's first modifiable
   * position are kept verbatim (so served orders and the order of a leg in
   * progress up to its in-flight edge cannot change), and in the boundary
   * leg the edges before the boundary are kept. From the boundary on:
   *   - legs are numbered and chained, the last leg returns to the depot,
   *     every other leg arrives at an order, kinds match their position and
   *     arrival sequence numbers continue 1..n across the whole route;
   *   - every new edge exists, is open and is contiguous;
   *   - each remaining order is served at most once, is not one already
   *     served, and was loaded on this vehicle at departure (orders never
   *     move between vehicles);
   *   - something actually changes.
   * Dropped orders are the caller's to track (the UNREACHABLE pool).
   */
  replaceCommittedPlan(
    request: RouteReplacementRequest,
  ): RouteReplacementResult {
    return this.#replace(request, "plan");
  }

  /**
   * The current assignment of every registered order, sorted by orderId
   * (M8.0). Read only; for invariants and tests.
   */
  getOrderAssignments(): readonly OrderAssignment[] {
    return Object.freeze(
      [...this.#assignments.entries()]
        .sort((a, b) => compareIds(a[0], b[0]))
        .map(([orderId, entry]) =>
          Object.freeze({ orderId, state: entry.state, vehicleId: entry.vehicleId }),
        ),
    );
  }

  /**
   * Registers a new order as unassigned (M8.0; used for created orders since
   * M10). Rejects an empty ID and an ID already registered in any state,
   * cancelled included, so a cancelled ID is never reused. `window` is the
   * order's soft time window, if it has one (M12); it must be valid.
   */
  registerOrder(orderId: string, window?: SoftTimeWindow): OrderAssignmentResult {
    if (typeof orderId !== "string" || orderId.length === 0) {
      return assignmentFailure("INVALID_ORDER_ID", `Invalid order ID: ${String(orderId)}`);
    }
    if (this.#assignments.has(orderId)) {
      return assignmentFailure(
        "ORDER_ALREADY_REGISTERED",
        `Order ${orderId} is already registered`,
      );
    }
    if (window !== undefined) {
      const problem = windowProblem(window);
      if (problem !== null) {
        return assignmentFailure("INVALID_TIME_WINDOW", `Order ${orderId}: ${problem}`);
      }
      this.#windows.set(orderId, Object.freeze({ ...window }));
    }
    this.#assignments.set(orderId, { state: "unassigned", vehicleId: null });
    return Object.freeze({ ok: true });
  }

  /**
   * Gives up a held order (M8.0): the order must be assigned to this vehicle,
   * not served by it, and not on its route ahead (it was dropped by a plan
   * replacement, i.e. held as UNREACHABLE). It becomes unassigned. A stop
   * still on the route, committed or not, can never be released; it must be
   * removed by a plan first. The staleness guards of plan replacement apply,
   * except that a completed vehicle may release what it still holds. A
   * broken-down vehicle holds nothing: breakDownVehicle released it all.
   */
  releaseOrder(request: OrderReleaseRequest): OrderAssignmentResult {
    if (this.#status !== "running") {
      return assignmentFailure(
        "NOT_RUNNING",
        `Orders can only be released while the simulation is running (status: ${this.#status})`,
      );
    }

    const guarded = this.#guard(request, "completed");
    if (!guarded.ok) {
      return assignmentFailure(
        guarded.reason === "VEHICLE_COMPLETED" ? "UNKNOWN_VEHICLE" : guarded.reason,
        guarded.detail,
      );
    }
    const { runtime } = guarded;

    const entry = this.#assignments.get(request.orderId);
    if (entry === undefined) {
      return assignmentFailure("UNKNOWN_ORDER", `Order ${request.orderId} is not registered`);
    }
    if (entry.state === "cancelled") {
      return assignmentFailure("ORDER_CANCELLED", `Order ${request.orderId} is cancelled`);
    }
    if (entry.state !== "assigned" || entry.vehicleId !== runtime.vehicleId) {
      return assignmentFailure(
        "ORDER_NOT_ASSIGNED_TO_VEHICLE",
        `Order ${request.orderId} is not assigned to vehicle ${runtime.vehicleId}`,
      );
    }
    if (this.#deliveredBy.has(request.orderId)) {
      return assignmentFailure(
        "ORDER_ALREADY_SERVED",
        `Order ${request.orderId} was served by vehicle ${runtime.vehicleId}`,
      );
    }
    if (aheadOrderIds(runtime).has(request.orderId)) {
      return assignmentFailure(
        "ORDER_STILL_ON_ROUTE",
        `Order ${request.orderId} is still on the route of vehicle ${runtime.vehicleId}`,
      );
    }

    this.#assignments.set(request.orderId, { state: "unassigned", vehicleId: null });
    return Object.freeze({ ok: true });
  }

  /**
   * Cancels an order that is on no route ahead (M8.0): unassigned, or held
   * by its vehicle. It becomes `cancelled` (terminal). An order still on a
   * route must be cancelled with cancelStopService or with a plan
   * replacement's cancelledOrderIds instead (ORDER_STILL_ON_ROUTE); a served
   * order cannot be cancelled. Cancelling a cancelled order is an idempotent
   * no-op. Touches no route, so no staleness guard is needed.
   */
  cancelOrder(orderId: string): OrderAssignmentResult {
    const entry = this.#assignments.get(orderId);
    if (entry === undefined) {
      return assignmentFailure("UNKNOWN_ORDER", `Order ${orderId} is not registered`);
    }
    if (entry.state === "cancelled") {
      return Object.freeze({ ok: true });
    }
    const servedBy = this.#deliveredBy.get(orderId);
    if (servedBy !== undefined) {
      return assignmentFailure(
        "ORDER_ALREADY_SERVED",
        `Order ${orderId} was served by vehicle ${servedBy}`,
      );
    }
    for (const runtime of this.#runtimes) {
      if (aheadOrderIds(runtime).has(orderId)) {
        return assignmentFailure(
          "ORDER_STILL_ON_ROUTE",
          `Order ${orderId} is still on the route of vehicle ${runtime.vehicleId}`,
        );
      }
    }
    this.#assignments.set(orderId, { state: "cancelled", vehicleId: null });
    return Object.freeze({ ok: true });
  }

  /**
   * Plan-mode assignment check (M8.0). Every order the new route serves from
   * the boundary on must be assigned to this vehicle or unassigned (claimed
   * on commit); a cancelled one is allowed only if it stays a pending skip of
   * this vehicle. Every order in `cancelling` must be absent from the new
   * route and assigned to this vehicle, or already cancelled (no-op).
   */
  #checkPlanAssignments(
    runtime: VehicleRuntime,
    next: ExpandedRoute,
    boundaryLegIndex: number,
    cancelling: readonly string[],
  ):
    | { readonly ok: true; readonly claimed: readonly string[] }
    | {
        readonly ok: false;
        readonly reason: RouteReplacementFailureReason & VehicleReturnFailureReason;
        readonly detail: string;
      } {
    const claimed: string[] = [];
    for (const leg of next.legs.slice(boundaryLegIndex)) {
      const orderId = leg.arrivalOrderId;
      if (orderId === null) {
        continue;
      }
      const entry = this.#assignments.get(orderId);
      if (entry === undefined) {
        return { ok: false, reason: "UNKNOWN_ORDER", detail: `Order ${orderId} is not registered` };
      }
      if (entry.state === "cancelled") {
        if (runtime.pendingSkipOrderIds.includes(orderId)) {
          continue;
        }
        return { ok: false, reason: "ORDER_CANCELLED", detail: `Order ${orderId} is cancelled` };
      }
      if (entry.state === "assigned" && entry.vehicleId !== runtime.vehicleId) {
        return {
          ok: false,
          reason: "ORDER_ASSIGNED_ELSEWHERE",
          detail: `Order ${orderId} is assigned to vehicle ${String(entry.vehicleId)}`,
        };
      }
      if (entry.state === "unassigned") {
        claimed.push(orderId);
      }
    }

    const onNewRoute = new Set(
      next.legs.flatMap((leg) => (leg.arrivalOrderId === null ? [] : [leg.arrivalOrderId])),
    );
    for (const orderId of cancelling) {
      const entry = this.#assignments.get(orderId);
      if (entry === undefined) {
        return { ok: false, reason: "UNKNOWN_ORDER", detail: `Order ${orderId} is not registered` };
      }
      if (onNewRoute.has(orderId)) {
        return {
          ok: false,
          reason: "INVALID_ROUTE",
          detail: `Order ${orderId} is listed for cancellation but stays on the route`,
        };
      }
      if (entry.state === "cancelled") {
        continue;
      }
      if (entry.state !== "assigned" || entry.vehicleId !== runtime.vehicleId) {
        return {
          ok: false,
          reason: "ORDER_ASSIGNED_ELSEWHERE",
          detail: `Order ${orderId} to cancel is not assigned to vehicle ${runtime.vehicleId}`,
        };
      }
    }

    return { ok: true, claimed };
  }

  /**
   * Takes one vehicle out of service where it is (Phase 3, M9), until
   * `returnToService` puts it back (M11).
   *
   * The vehicle stops at this instant: on the edge it is traversing (elapsed
   * time and locked duration stay as they are, the rest is never driven) or
   * at the node it is servicing or waiting at. Its phase becomes
   * `broken_down`. Completed edges, legs, served and skipped orders are
   * untouched, and so is its route object, which stays as the record of what
   * was planned; its legs ahead no longer count as anybody's plan.
   *
   * In the same operation every order still assigned to the vehicle and not
   * served by it becomes unassigned: stops ahead, the stop at the end of the
   * edge in progress, the stop being serviced (a service in progress is lost:
   * an order is delivered only when its service completes), and orders held
   * as UNREACHABLE. A commitment protects a stop from re-planning while its
   * vehicle can still honour it; a broken vehicle cannot. Only the assignment
   * moves: how goods get from one vehicle to another is not simulated.
   * Pending skips are dropped (those orders are already cancelled).
   *
   * The staleness guards of plan replacement apply. A vehicle that completed
   * its route, or already broke down, is refused. Nothing changes on failure.
   * If no other vehicle is still active, the simulation completes here,
   * unless `deferCompletion` is set.
   */
  breakDownVehicle(request: VehicleBreakdownRequest): VehicleBreakdownResult {
    if (this.#status !== "running") {
      return breakdownFailure(
        "NOT_RUNNING",
        `Vehicles can only break down while the simulation is running (status: ${this.#status})`,
      );
    }

    const guarded = this.#guard(request);
    if (!guarded.ok) {
      return breakdownFailure(guarded.reason, guarded.detail);
    }
    const { runtime } = guarded;

    const released = [...this.#assignments.entries()]
      .filter(
        ([orderId, entry]) =>
          entry.state === "assigned" &&
          entry.vehicleId === runtime.vehicleId &&
          !this.#deliveredBy.has(orderId),
      )
      .map(([orderId]) => orderId)
      .sort(compareIds);

    // Everything is validated: commit the vehicle and its orders together.
    for (const orderId of released) {
      this.#assignments.set(orderId, { state: "unassigned", vehicleId: null });
    }
    runtime.phase = "broken_down";
    runtime.pendingSkipOrderIds = [];

    const from = this.#log.size;
    this.#emit({
      simTime: this.#clock.simTime,
      type: "vehicle.broken_down",
      vehicleId: runtime.vehicleId,
      routeId: runtime.expanded.routeId,
      legIndex: runtime.legIndex,
      edgeId: runtime.currentEdgeId,
      nodeId: runtime.currentNodeId,
      releasedOrderIds: Object.freeze([...released]),
    });
    this.#settle(request.deferCompletion !== true);

    return Object.freeze({
      ok: true,
      releasedOrderIds: Object.freeze(released),
      events: this.#log.since(from),
    });
  }

  /**
   * Sends a vehicle out of the depot with a new route (Phase 3, M10). The
   * vehicle must be one the engine was given at construction and must be at
   * the depot: it never had a route, or it completed its last one (M11). In
   * the second case the finished trip is archived unchanged and the new route
   * is a trip of its own, with its own history. Whether a vehicle SHOULD go
   * again is the caller's policy.
   *
   * The route is checked with the same structural rules as a plan replacement
   * (numbered and chained legs from the depot and back, kinds, sequence
   * numbers, open and contiguous edges, no order twice), and every order on it
   * must be unassigned. On success, in one operation, the orders become
   * assigned to the vehicle and it departs at the current instant. Nothing
   * changes on failure. Capacity is the planner's concern, as everywhere.
   */
  dispatchVehicle(request: VehicleDispatchRequest): VehicleDispatchResult {
    const { route } = request;
    if (this.#status !== "running") {
      return dispatchFailure(
        "NOT_RUNNING",
        `Vehicles can only be dispatched while the simulation is running (status: ${this.#status})`,
      );
    }
    if (this.#clock.simTime !== request.expectedSimTime) {
      return dispatchFailure(
        "STALE_SIM_TIME",
        `Planned at simTime ${String(request.expectedSimTime)} but the engine is at ${String(this.#clock.simTime)}`,
      );
    }
    if (!this.#knownVehicleIds.has(route.vehicleId)) {
      return dispatchFailure("UNKNOWN_VEHICLE", `No vehicle ${route.vehicleId} in this simulation`);
    }
    const last = this.#runtimes.find((runtime) => runtime.vehicleId === route.vehicleId);
    if (last !== undefined && last.phase !== "completed") {
      return dispatchFailure(
        "VEHICLE_ALREADY_ROUTED",
        `Vehicle ${route.vehicleId} is not at the depot (${last.phase})`,
      );
    }
    if (
      route.routeId.length === 0 ||
      this.#runtimes.some((r) => r.expanded.routeId === route.routeId) ||
      this.#finishedTrips.some((trip) => trip.route.routeId === route.routeId)
    ) {
      return dispatchFailure("INVALID_ROUTE", `Route ID ${route.routeId} is empty or already in use`);
    }
    if (route.legs.length < 2) {
      return dispatchFailure("INVALID_ROUTE", `Route ${route.routeId} serves no order`);
    }

    // A first route is a replacement of "version 0", an empty plan at the
    // depot with nothing committed, so exactly one set of rules applies.
    const problem = checkPlanReplacement(
      emptyRouteAtDepot(route, this.#depotNodeId),
      route,
      { legIndex: 0, edgeIndexInLeg: 0 },
      this.#graph,
    );
    if (problem !== null) {
      return dispatchFailure("INVALID_ROUTE", problem);
    }

    const orderIds = route.legs.flatMap((leg) => (leg.arrivalOrderId === null ? [] : [leg.arrivalOrderId]));
    for (const orderId of orderIds) {
      const entry = this.#assignments.get(orderId);
      if (entry === undefined) {
        return dispatchFailure("UNKNOWN_ORDER", `Order ${orderId} is not registered`);
      }
      if (entry.state === "cancelled") {
        return dispatchFailure("ORDER_CANCELLED", `Order ${orderId} is cancelled`);
      }
      if (entry.state === "assigned") {
        return dispatchFailure(
          "ORDER_ASSIGNED_ELSEWHERE",
          `Order ${orderId} is assigned to vehicle ${String(entry.vehicleId)}`,
        );
      }
    }

    // Everything is validated: commit the orders and the vehicle together.
    for (const orderId of orderIds) {
      this.#assignments.set(orderId, { state: "assigned", vehicleId: route.vehicleId });
    }
    const runtime = newRuntime(freezeExpandedRoute(route));
    if (last !== undefined) {
      this.#finishedTrips.push(
        Object.freeze({ route: last.expanded, vehicleState: this.#snapshotVehicle(last) }),
      );
    }
    this.#runtimes = Object.freeze(
      [...this.#runtimes.filter((r) => r !== last), runtime].sort((a, b) => compareIds(a.vehicleId, b.vehicleId)),
    );
    this.#maxSteps = this.#transitionBudget();

    const from = this.#log.size;
    this.#emit({
      simTime: this.#clock.simTime,
      type: "vehicle.dispatched",
      vehicleId: runtime.vehicleId,
      routeId: runtime.expanded.routeId,
      depotNodeId: this.#depotNodeId,
      tripNumber:
        this.#finishedTrips.filter((trip) => trip.route.vehicleId === runtime.vehicleId).length + 1,
      orderIds: Object.freeze(orderIds),
    });
    this.#beginLeg(runtime);
    this.#settle(request.deferCompletion !== true);

    return Object.freeze({ ok: true, route: runtime.expanded, events: this.#log.since(from) });
  }

  /**
   * Puts a broken-down vehicle back into service where it stands (M11).
   *
   * `newRoute` is the next version of its route. What the vehicle has driven
   * cannot change: every leg before its current one, and on the current leg
   * the edges it completed and the edge it stopped on. Everything after that
   * is new, the end of the current leg included, because its order was
   * released by the breakdown. The rest follows the rules of a plan
   * replacement: the route is checked in the same way, must end at the depot
   * over open edges, and every order on it must be unassigned (claimed here).
   *
   * The vehicle then continues at this instant: it finishes the edge it was
   * on, with the duration locked when it entered it, or leaves the node. If
   * it broke down during a service, that visit no longer counts as a completed
   * leg; if the new route serves the same order first, the service starts
   * again from the beginning. Nothing changes on failure.
   */
  returnToService(request: VehicleReturnRequest): VehicleReturnResult {
    if (this.#status !== "running") {
      return returnFailure(
        "NOT_RUNNING",
        `Vehicles can only return to service while the simulation is running (status: ${this.#status})`,
      );
    }

    const guarded = this.#guard(request, "broken_down");
    if (!guarded.ok) {
      return returnFailure(
        guarded.reason === "VEHICLE_COMPLETED" || guarded.reason === "VEHICLE_BROKEN_DOWN"
          ? "VEHICLE_NOT_BROKEN_DOWN"
          : guarded.reason,
        guarded.detail,
      );
    }
    const { runtime, current } = guarded;
    if (runtime.phase !== "broken_down") {
      return returnFailure(
        "VEHICLE_NOT_BROKEN_DOWN",
        `Vehicle ${runtime.vehicleId} is ${runtime.phase}`,
      );
    }

    const position = standingPosition(runtime.expanded, current);
    const problem = checkPlanReplacement(
      runtime.expanded,
      request.newRoute,
      position,
      this.#graph,
      true,
    );
    if (problem !== null) {
      return returnFailure("INVALID_ROUTE", problem);
    }
    const assignment = this.#checkPlanAssignments(runtime, request.newRoute, position.legIndex, []);
    if (!assignment.ok) {
      return returnFailure(assignment.reason, assignment.detail);
    }

    // Everything is validated: commit the orders, the route and the vehicle.
    for (const orderId of assignment.claimed) {
      this.#assignments.set(orderId, { state: "assigned", vehicleId: runtime.vehicleId });
    }
    const committed = freezeExpandedRoute(request.newRoute);
    runtime.expanded = committed;
    this.#maxSteps = this.#transitionBudget();
    if (runtime.completedLegIndexes.at(-1) === runtime.legIndex) {
      runtime.completedLegIndexes.pop(); // the interrupted service
    }
    runtime.serviceElapsed = 0;
    runtime.phase = "traveling";

    const from = this.#log.size;
    this.#emit({
      simTime: this.#clock.simTime,
      type: "vehicle.available",
      vehicleId: runtime.vehicleId,
      routeId: committed.routeId,
      legIndex: runtime.legIndex,
      edgeId: runtime.currentEdgeId,
      nodeId: runtime.currentNodeId,
      orderIds: Object.freeze([...assignment.claimed]),
    });
    if (runtime.currentEdgeId === null) {
      runtime.edgeIndexInLeg = position.edgeIndexInLeg;
      const leg = this.#requireLeg(runtime);
      if (runtime.edgeIndexInLeg < leg.edgeIds.length) {
        this.#enterEdge(runtime, leg);
      } else {
        this.#arriveAtLegEnd(runtime, leg);
      }
    }
    this.#settle();

    return Object.freeze({
      ok: true,
      route: committed,
      orderIds: Object.freeze([...assignment.claimed]),
      events: this.#log.since(from),
    });
  }

  /**
   * Keeps the simulation running while no vehicle is on the road (M11), so
   * that later events (a new order, a repaired vehicle) still find it open.
   * Time then passes without anything happening. Without this the simulation
   * completes as soon as every vehicle is home or broken down.
   */
  keepOpen(): void {
    this.#open = true;
  }

  /**
   * Ends `keepOpen`: no further work is coming. The simulation completes now
   * if no vehicle is on the road, otherwise as soon as the last one is home.
   */
  close(): readonly SimulationEvent[] {
    this.#open = false;
    return this.completeIfIdle();
  }

  /**
   * Completes the simulation if it is running and no vehicle is active any
   * more (M10). Needed only after a request with `deferCompletion`; at any
   * other time the engine has already settled and this is a no-op.
   */
  completeIfIdle(): readonly SimulationEvent[] {
    const from = this.#log.size;
    if (this.#status === "running") {
      this.#settle();
    }
    return this.#log.since(from);
  }

  /**
   * Staleness guards shared by every plan-changing request: the vehicle
   * exists, the engine is at the planned simTime, still holds the planned
   * route object, and the vehicle state equals the planned one field by field.
   * A completed or broken-down vehicle can no longer be changed.
   */
  /**
   * Cancels the service of one order on a vehicle's route (Phase 3, M7.1,
   * "skip on arrival"). The route is NOT changed: the vehicle still drives to
   * the stop, but on arrival it emits `order.skipped`, records no delivery and
   * no service time, and starts its next leg at once.
   *
   * This is how a cancellation is honoured when the stop cannot be removed
   * from the plan, for example when the vehicle is on the final edge into it
   * (that leg is fully committed). Strategies that never re-plan use it for
   * every cancelled stop.
   *
   * Every staleness guard of replaceCommittedRoute applies. The order must be
   * the arrival order of a leg of this vehicle's route that has not been
   * reached yet:
   *   - ORDER_NOT_ON_ROUTE    no leg of the route arrives at it;
   *   - ORDER_ALREADY_PASSED  its leg was already completed (served or skipped);
   *   - ORDER_IN_SERVICE      the vehicle is servicing it right now.
   * A vehicle that waits there for the stop's window to open (M12) has not
   * started the service: it skips the stop and leaves at this instant.
   * A stop already pending a skip is an idempotent no-op. On success the
   * order also becomes `cancelled` in the assignment map, in the same
   * operation (M8.0): a skip is always a cancellation. Nothing changes on any
   * failure. A later plan replacement that removes the
   * order from the route also drops its pending skip.
   */
  cancelStopService(
    request: StopServiceCancellationRequest,
  ): StopServiceCancellationResult {
    if (this.#status !== "running") {
      return cancellationFailure(
        "NOT_RUNNING",
        `Stop service can only be cancelled while the simulation is running (status: ${this.#status})`,
      );
    }

    const guarded = this.#guard(request);
    if (!guarded.ok) {
      return cancellationFailure(guarded.reason, guarded.detail);
    }
    const { runtime } = guarded;

    const legIndex = runtime.expanded.legs.findIndex(
      (leg) => leg.arrivalOrderId === request.orderId,
    );
    if (legIndex < 0) {
      return cancellationFailure(
        "ORDER_NOT_ON_ROUTE",
        `Order ${request.orderId} is not on the route of vehicle ${runtime.vehicleId}`,
      );
    }

    if (runtime.phase === "servicing" && legIndex === runtime.legIndex) {
      return cancellationFailure(
        "ORDER_IN_SERVICE",
        `Vehicle ${runtime.vehicleId} is servicing order ${request.orderId}`,
      );
    }

    // While traveling or blocked, legIndex names the leg not yet reached;
    // while servicing, the leg just completed (handled above); while waiting,
    // too, but that stop can still be skipped.
    if (legIndex < runtime.legIndex) {
      return cancellationFailure(
        "ORDER_ALREADY_PASSED",
        `Vehicle ${runtime.vehicleId} has already passed the stop of order ${request.orderId}`,
      );
    }

    // Already pending a skip: idempotent no-op (M8.0), no state change.
    if (runtime.pendingSkipOrderIds.includes(request.orderId)) {
      return Object.freeze({ ok: true });
    }

    // One engine operation (M8.0): the pending skip and the terminal
    // cancelled state are committed together.
    runtime.pendingSkipOrderIds = [
      ...runtime.pendingSkipOrderIds,
      request.orderId,
    ];
    this.#assignments.set(request.orderId, { state: "cancelled", vehicleId: null });
    if (runtime.phase === "waiting" && legIndex === runtime.legIndex) {
      const from = this.#log.size;
      this.#skipStop(runtime, this.#requireLeg(runtime), request.orderId);
      this.#settle();
      return Object.freeze({ ok: true, events: this.#log.since(from) });
    }
    return Object.freeze({ ok: true });
  }

  #guard(
    request: {
      readonly vehicleId: string;
      readonly expectedSimTime: number;
      readonly expectedRoute: ExpandedRoute;
      readonly expectedVehicleState: VehicleSimulationState;
    },
    /** A phase that is normally refused but fine for this request. */
    allowed: "completed" | "broken_down" | null = null,
  ):
    | {
        readonly ok: true;
        readonly runtime: VehicleRuntime;
        readonly current: VehicleSimulationState;
      }
    | {
        readonly ok: false;
        readonly reason: RouteReplacementFailureReason &
          StopServiceCancellationFailureReason;
        readonly detail: string;
      } {
    const runtime = this.#runtimes.find(
      (candidate) => candidate.vehicleId === request.vehicleId,
    );
    if (runtime === undefined) {
      return {
        ok: false,
        reason: "UNKNOWN_VEHICLE",
        detail: `No vehicle ${request.vehicleId} in this simulation`,
      };
    }

    if (this.#clock.simTime !== request.expectedSimTime) {
      return {
        ok: false,
        reason: "STALE_SIM_TIME",
        detail: `Planned at simTime ${String(request.expectedSimTime)} but the engine is at ${String(this.#clock.simTime)}`,
      };
    }

    if (runtime.expanded !== request.expectedRoute) {
      return {
        ok: false,
        reason: "STALE_ROUTE",
        detail: `Vehicle ${runtime.vehicleId} no longer holds the expected route object (committed version ${String(runtime.expanded.version)}, expected version ${String(request.expectedRoute.version)})`,
      };
    }

    const current = this.#snapshotVehicle(runtime);
    const mismatch = firstStateMismatch(current, request.expectedVehicleState);
    if (mismatch !== null) {
      return {
        ok: false,
        reason: "PROGRESS_MISMATCH",
        detail: `Vehicle ${runtime.vehicleId} progress differs from the expected state in field ${mismatch}`,
      };
    }

    if (runtime.phase === "completed" && allowed !== "completed") {
      return {
        ok: false,
        reason: "VEHICLE_COMPLETED",
        detail: `Vehicle ${runtime.vehicleId} has completed its route`,
      };
    }

    if (runtime.phase === "broken_down" && allowed !== "broken_down") {
      return {
        ok: false,
        reason: "VEHICLE_BROKEN_DOWN",
        detail: `Vehicle ${runtime.vehicleId} has broken down`,
      };
    }

    return { ok: true, runtime, current };
  }

  #replace(
    request: RouteReplacementRequest,
    mode: "path" | "plan",
  ): RouteReplacementResult {
    if (this.#status !== "running") {
      return replacementFailure(
        "NOT_RUNNING",
        `Routes can only be replaced while the simulation is running (status: ${this.#status})`,
      );
    }

    const guarded = this.#guard(request);
    if (!guarded.ok) {
      return replacementFailure(guarded.reason, guarded.detail);
    }
    const { runtime, current } = guarded;

    const commitment = resolveRouteCommitment(runtime.expanded, current);
    if (!commitment.ok) {
      // The engine's own state always resolves; this guards an internal bug.
      throw new Error(
        `Engine state of vehicle ${runtime.vehicleId} does not resolve: ${commitment.detail}`,
      );
    }

    const boundary = commitment.commitment.modifiableFrom;
    if (boundary === null) {
      return replacementFailure(
        "INVALID_ROUTE",
        `Vehicle ${runtime.vehicleId} has no modifiable edge left`,
      );
    }

    const problem =
      mode === "path"
        ? checkReplacementRoute(
            runtime.expanded,
            request.newRoute,
            boundary,
            this.#graph,
          )
        : checkPlanReplacement(
            runtime.expanded,
            request.newRoute,
            boundary,
            this.#graph,
          );
    if (problem !== null) {
      return replacementFailure("INVALID_ROUTE", problem);
    }

    const cancelling = [...new Set(request.cancelledOrderIds ?? [])];
    if (mode === "path" && cancelling.length > 0) {
      return replacementFailure(
        "INVALID_ROUTE",
        "cancelledOrderIds is only accepted by replaceCommittedPlan",
      );
    }
    let claimed: readonly string[] = [];
    if (mode === "plan") {
      const assignment = this.#checkPlanAssignments(
        runtime,
        request.newRoute,
        boundary.legIndex,
        cancelling,
      );
      if (!assignment.ok) {
        return replacementFailure(assignment.reason, assignment.detail);
      }
      claimed = assignment.claimed;
    }

    // Everything is validated: commit the route and the assignment changes
    // together (M8.0, one engine operation).
    for (const orderId of claimed) {
      this.#assignments.set(orderId, { state: "assigned", vehicleId: runtime.vehicleId });
    }
    for (const orderId of cancelling) {
      this.#assignments.set(orderId, { state: "cancelled", vehicleId: null });
    }

    const committed = freezeExpandedRoute(request.newRoute);
    runtime.expanded = committed;
    this.#maxSteps = this.#transitionBudget();

    // A pending skip only makes sense for an order still ahead on the route.
    const ahead = new Set(
      committed.legs
        .slice(runtime.legIndex)
        .flatMap((leg) => (leg.arrivalOrderId === null ? [] : [leg.arrivalOrderId])),
    );
    runtime.pendingSkipOrderIds = runtime.pendingSkipOrderIds.filter((orderId) =>
      ahead.has(orderId),
    );

    const from = this.#log.size;
    if (runtime.phase === "blocked") {
      this.#resumeBlocked(runtime);
      this.#settle();
    }

    return Object.freeze({
      ok: true,
      route: committed,
      events: this.#log.since(from),
    });
  }

  /**
   * Emits `simulation.started`, then departs every routed vehicle in ascending
   * vehicleId order. A vehicle whose route has no stops completes immediately.
   */
  start(): readonly SimulationEvent[] {
    if (this.#status !== "not_started") {
      throw new Error("Simulation has already been started");
    }

    const from = this.#log.size;
    this.#status = "running";

    this.#emit({
      simTime: this.#clock.simTime,
      type: "simulation.started",
      vehicleIds: Object.freeze(
        this.#runtimes.map((runtime) => runtime.vehicleId),
      ),
    });

    for (const runtime of this.#runtimes) {
      if (runtime.expanded.legs.length === 0) {
        this.#completeRoute(runtime);
      } else {
        this.#beginLeg(runtime);
      }
    }

    this.#settle();

    return this.#log.since(from);
  }

  /**
   * Advances simulation time by `delta` units and returns the events emitted
   * during this call.
   *
   * The loop always stops at the exact instant of the next transition, so the
   * result is independent of how a total delta is partitioned across calls.
   * Once the simulation completes, the clock stops: remaining budget is
   * discarded and `simTime` stays at the makespan.
   */
  advanceBy(delta: number): readonly SimulationEvent[] {
    if (this.#status === "not_started") {
      throw new Error("Cannot advance a simulation that has not been started");
    }

    if (!Number.isFinite(delta) || delta < 0) {
      throw new Error(
        `Invalid simulation time delta: ${String(delta)}; expected a non-negative finite number`,
      );
    }

    const from = this.#log.size;

    if (this.#isCompleted()) {
      return this.#log.since(from);
    }

    let remaining = delta;
    let steps = 0;

    while (remaining > 0) {
      if (++steps > this.#maxSteps) {
        throw new Error(
          "Simulation exceeded its maximum transition budget while advancing",
        );
      }

      const nextTransition = this.#timeToNextTransition();
      if (!Number.isFinite(nextTransition)) {
        // Nothing will ever happen on its own. A blocked vehicle waits for an
        // outside change (a reopening), and an open simulation for new work
        // (M11), so time must still reach the caller's target. Otherwise the
        // engine has stalled and the clock stops.
        if (this.#isWaiting()) {
          this.#clock.advance(remaining);
        }
        break;
      }

      const step = Math.min(nextTransition, remaining);
      this.#applyProgress(step);
      this.#clock.advance(step);
      remaining -= step;

      this.#settle();

      if (this.#isCompleted()) {
        break;
      }
    }

    return this.#log.since(from);
  }

  /**
   * Advances simulation time to the absolute instant `targetTime` and returns
   * the events emitted during this call.
   *
   * Transitions are processed exactly as in `advanceBy`: the loop stops at the
   * instant of each transition on the way and settles it. The difference is
   * the final step. Once the target is reached the clock is ASSIGNED
   * `targetTime` rather than incremented by a computed delta, so a reachable
   * target is hit exactly. No tolerance is used anywhere.
   *
   * The clock only moves forward and never past the target. It stops short of
   * the target when the simulation completes (`simTime` stays at the
   * makespan) or stalls (the next transition never arrives, for example a
   * vehicle that entered an edge with an infinite duration); callers detect
   * both by comparing `simTime` with the target. With closedEdgePolicy
   * "block" a blocked vehicle is not a stall: the clock still reaches the
   * target. A target equal to the current time emits nothing. A target
   * before the current time is invalid, even after completion, because the
   * request is absolute. With `stopWhenVehicleReturns` (M11) the clock also
   * stops short when a vehicle gets back to the depot.
   */
  advanceTo(targetTime: number, options: AdvanceOptions = {}): readonly SimulationEvent[] {
    if (this.#status === "not_started") {
      throw new Error("Cannot advance a simulation that has not been started");
    }

    if (!Number.isFinite(targetTime) || targetTime < this.#clock.simTime) {
      throw new Error(
        `Invalid simulation target time: ${String(targetTime)}; expected a finite number not before the current simulation time ${String(this.#clock.simTime)}`,
      );
    }

    const from = this.#log.size;

    if (this.#isCompleted()) {
      return this.#log.since(from);
    }

    let steps = 0;

    while (this.#clock.simTime < targetTime) {
      if (++steps > this.#maxSteps) {
        throw new Error(
          "Simulation exceeded its maximum transition budget while advancing",
        );
      }

      const nextTransition = this.#timeToNextTransition();
      if (!Number.isFinite(nextTransition)) {
        // See advanceBy: while something is awaited, time reaches the target.
        if (this.#isWaiting()) {
          this.#clock.advanceTo(targetTime);
        }
        break;
      }

      const remaining = targetTime - this.#clock.simTime;
      const step = Math.min(nextTransition, remaining);
      // Treat a step that would reach or pass the target through rounding as
      // the final one, so the clock can never overshoot it.
      const reachesTarget =
        remaining <= nextTransition ||
        this.#clock.simTime + nextTransition >= targetTime;

      this.#applyProgress(step);
      if (reachesTarget) {
        this.#clock.advanceTo(targetTime);
      } else {
        this.#clock.advance(step);
      }

      if (options.stopWhenVehicleReturns === true) {
        const settledFrom = this.#log.size;
        this.#settle(false);
        if (this.#log.since(settledFrom).some((e) => e.type === "vehicle.route_completed")) {
          break;
        }
        continue;
      }

      this.#settle();

      if (this.#isCompleted()) {
        break;
      }
    }

    return this.#log.since(from);
  }

  /** Simulation-time units spent at each stop before the order is served. */
  get serviceTimePerStop(): number {
    return this.#serviceTimePerStop;
  }

  get closedEdgePolicy(): ClosedEdgePolicy {
    return this.#closedEdgePolicy;
  }

  /**
   * Re-attempts edge entry for every blocked vehicle at the current instant,
   * in ascending vehicleId order, and returns the events emitted.
   *
   * A vehicle whose refused edge is open again emits `vehicle.unblocked` and
   * enters it (`vehicle.edge_entered`), locking its current weight. A vehicle
   * whose edge is still closed stays blocked and emits nothing. Simulation
   * time does not move. Calling this with no blocked vehicle is a no-op.
   */
  retryBlockedVehicles(): readonly SimulationEvent[] {
    if (this.#status === "not_started") {
      throw new Error(
        "Cannot retry blocked vehicles before the simulation has started",
      );
    }

    const from = this.#log.size;

    for (const runtime of this.#runtimes) {
      if (runtime.phase !== "blocked") {
        continue;
      }

      const leg = this.#requireLeg(runtime);
      const edgeId = this.#requireEdgeId(runtime, leg);
      if (this.#graph.getEdge(edgeId).status === "closed") {
        continue;
      }

      this.#resumeBlocked(runtime);
    }

    this.#settle();

    return this.#log.since(from);
  }

  getState(): SimulationState {
    return Object.freeze({
      status: this.#status,
      simTime: this.#clock.simTime,
      depotNodeId: this.#depotNodeId,
      vehicles: Object.freeze(
        this.#runtimes.map((runtime) => this.#snapshotVehicle(runtime)),
      ),
      deliveries: Object.freeze(
        this.#deliveries.map((delivery) => Object.freeze({ ...delivery })),
      ),
      completedAtSimTime: this.#completedAtSimTime,
    });
  }

  /**
   * Read-only snapshot of the actual committed expanded routes and the vehicle
   * states at the current simulation instant, taken in one call so they cannot
   * disagree with each other or with `simTime`.
   *
   * The engine settles every due transition before returning from `start()`
   * and from each step of `advanceBy()`, so a snapshot is always taken at a
   * settled instant: a vehicle that reached a node exactly now has already
   * entered its next edge.
   *
   * Immutability: the returned arrays and the per-vehicle states are fresh and
   * frozen on every call. The route objects are the very ones the engine
   * executes, deeply frozen (route, legs array, every leg and every edge-ID
   * array), so handing them out cannot let a caller alter the engine. A route
   * is never mutated: only `replaceCommittedRoute` swaps in a new object with
   * a higher version. Later graph changes do not alter them, which is the
   * point: they are the committed traversal, not a fresh path search.
   */
  getRouteProgressSnapshot(): RouteProgressSnapshot {
    return Object.freeze({
      status: this.#status,
      simTime: this.#clock.simTime,
      routes: Object.freeze(this.#runtimes.map((runtime) => runtime.expanded)),
      vehicleStates: Object.freeze(
        this.#runtimes.map((runtime) => this.#snapshotVehicle(runtime)),
      ),
      finishedTrips: Object.freeze([...this.#finishedTrips]),
    });
  }

  getEvents(): readonly SimulationEvent[] {
    return this.#log.all();
  }

  // ---------------------------------------------------------------------
  // time
  // ---------------------------------------------------------------------

  /**
   * Simulation time until this vehicle's next state transition. Infinite when
   * the vehicle is not currently consuming time.
   */
  #remainingOf(runtime: VehicleRuntime): number {
    if (runtime.phase === "traveling") {
      return (runtime.edgeDuration ?? 0) - runtime.edgeElapsed;
    }

    if (runtime.phase === "servicing") {
      return this.#serviceTimePerStop - runtime.serviceElapsed;
    }

    if (runtime.phase === "waiting") {
      // An instant, not a duration: the window opens at the same time however
      // the way there is split into steps.
      return runtime.waitingUntil - this.#clock.simTime;
    }

    return Number.POSITIVE_INFINITY;
  }

  #timeToNextTransition(): number {
    let soonest = Number.POSITIVE_INFINITY;

    for (const runtime of this.#runtimes) {
      const remaining = this.#remainingOf(runtime);
      if (remaining < soonest) {
        soonest = remaining;
      }
    }

    return soonest;
  }

  /**
   * Moves every time-consuming vehicle forward by `step`.
   *
   * A vehicle whose remaining time is exactly consumed is snapped to its
   * duration rather than accumulated into it, so completion is exact and never
   * left short by floating-point drift.
   */
  #applyProgress(step: number): void {
    for (const runtime of this.#runtimes) {
      const remaining = this.#remainingOf(runtime);
      if (!Number.isFinite(remaining)) {
        continue;
      }

      const completesNow = step >= remaining;

      if (runtime.phase === "traveling") {
        const duration = runtime.edgeDuration ?? 0;
        const applied = completesNow ? remaining : step;
        runtime.edgeElapsed = completesNow ? duration : runtime.edgeElapsed + step;
        runtime.totalTravelTime += applied;
        continue;
      }

      if (runtime.phase === "waiting") {
        continue; // only the clock moves
      }

      runtime.serviceElapsed = completesNow
        ? this.#serviceTimePerStop
        : runtime.serviceElapsed + step;
    }
  }

  /**
   * Processes every transition that is due at the current simulation instant.
   *
   * Vehicles are taken in ascending vehicleId, and the first due vehicle is
   * re-selected each iteration — so a vehicle cascades through zero-duration
   * legs and zero service time completely before the next vehicle is touched,
   * without ever needing another advanceBy call.
   *
   * With `complete` false, or while the simulation is kept open (M11), it
   * stays running even if no vehicle is active any more (M10,
   * `deferCompletion`).
   */
  #settle(complete = true): void {
    let steps = 0;

    while (true) {
      if (++steps > this.#maxSteps) {
        throw new Error(
          "Simulation did not progress; aborting to avoid an endless transition loop",
        );
      }

      const due = this.#runtimes.find(
        (runtime) => this.#remainingOf(runtime) <= 0,
      );

      if (due === undefined) {
        break;
      }

      this.#stepVehicle(due);
    }

    if (
      complete &&
      !this.#open &&
      this.#status === "running" &&
      this.#runtimes.every(
        (runtime) => runtime.phase === "completed" || runtime.phase === "broken_down",
      )
    ) {
      this.#status = "completed";
      this.#completedAtSimTime = this.#clock.simTime;
      this.#emit({
        simTime: this.#clock.simTime,
        type: "simulation.completed",
        servedOrderCount: this.#deliveries.length,
        vehicleCount: this.#runtimes.length,
      });
    }
  }

  // ---------------------------------------------------------------------
  // transitions
  // ---------------------------------------------------------------------

  #stepVehicle(runtime: VehicleRuntime): void {
    if (runtime.phase === "traveling") {
      this.#completeEdge(runtime);
      return;
    }

    if (runtime.phase === "waiting") {
      runtime.phase = "servicing"; // the window is open
      return;
    }

    if (runtime.phase === "servicing") {
      this.#completeService(runtime);
      return;
    }

    throw new Error(
      `Vehicle ${runtime.vehicleId} has no pending transition in phase ${runtime.phase}`,
    );
  }

  #completeEdge(runtime: VehicleRuntime): void {
    const edgeId = runtime.currentEdgeId;
    if (edgeId === null) {
      throw new Error(
        `Vehicle ${runtime.vehicleId} is traveling without a current edge`,
      );
    }

    const leg = this.#requireLeg(runtime);
    const edge = this.#graph.getEdge(edgeId);

    this.#emit({
      simTime: this.#clock.simTime,
      type: "vehicle.edge_completed",
      vehicleId: runtime.vehicleId,
      edgeId,
      toNodeId: edge.toNodeId,
    });

    // Append-only: completed segments are never rewritten.
    runtime.completedEdgeIds.push(edgeId);
    runtime.currentEdgeId = null;
    runtime.edgeDuration = null;
    runtime.edgeElapsed = 0;
    runtime.currentNodeId = edge.toNodeId;
    runtime.edgeIndexInLeg += 1;

    if (runtime.edgeIndexInLeg < leg.edgeIds.length) {
      this.#enterEdge(runtime, leg);
      return;
    }

    this.#arriveAtLegEnd(runtime, leg);
  }

  #completeService(runtime: VehicleRuntime): void {
    const leg = this.#requireLeg(runtime);
    const orderId = leg.arrivalOrderId;
    const sequenceNo = leg.arrivalSequenceNo;

    if (orderId === null || sequenceNo === null) {
      throw new Error(
        `Vehicle ${runtime.vehicleId} is servicing a leg without an order`,
      );
    }

    this.#emit({
      simTime: this.#clock.simTime,
      type: "order.served",
      vehicleId: runtime.vehicleId,
      routeId: runtime.expanded.routeId,
      orderId,
      nodeId: leg.toNodeId,
      sequenceNo,
    });

    runtime.servedOrderIds.push(orderId);
    this.#deliveredBy.set(orderId, runtime.vehicleId);
    const window = this.#windows.get(orderId);
    this.#deliveries.push({
      orderId,
      nodeId: leg.toNodeId,
      vehicleId: runtime.vehicleId,
      routeId: runtime.expanded.routeId,
      sequenceNo,
      deliveredAtSimTime: this.#clock.simTime,
      ...(window === undefined
        ? {}
        : {
            timing: Object.freeze({
              window,
              arrivedAtSimTime: runtime.arrivedAtSimTime,
              waited: Math.max(0, window.earliest - runtime.arrivedAtSimTime),
              late: Math.max(0, runtime.arrivedAtSimTime - window.latest),
            }),
          }),
    });

    runtime.serviceElapsed = 0;
    runtime.legIndex += 1;
    runtime.edgeIndexInLeg = 0;

    this.#beginLeg(runtime);
  }

  #beginLeg(runtime: VehicleRuntime): void {
    const leg = this.#requireLeg(runtime);

    runtime.phase = "traveling";
    runtime.edgeIndexInLeg = 0;
    runtime.currentNodeId = leg.fromNodeId;
    runtime.currentEdgeId = null;
    runtime.edgeDuration = null;
    runtime.edgeElapsed = 0;

    if (runtime.departedAtSimTime === null) {
      runtime.departedAtSimTime = this.#clock.simTime;
    }

    this.#emit({
      simTime: this.#clock.simTime,
      type: "vehicle.departed",
      vehicleId: runtime.vehicleId,
      routeId: runtime.expanded.routeId,
      legIndex: leg.legIndex,
      fromNodeId: leg.fromNodeId,
      toNodeId: leg.toNodeId,
    });

    if (leg.edgeIds.length === 0) {
      runtime.currentNodeId = leg.toNodeId;
      this.#arriveAtLegEnd(runtime, leg);
      return;
    }

    this.#enterEdge(runtime, leg);
  }

  /**
   * The only place a vehicle starts traversing an edge, so the closed-edge
   * gate lives here and nowhere else: an edge already entered is never
   * re-checked.
   */
  #enterEdge(runtime: VehicleRuntime, leg: RouteLeg): void {
    const edgeId = this.#requireEdgeId(runtime, leg);
    const edge = this.#graph.getEdge(edgeId);

    if (this.#closedEdgePolicy === "block" && edge.status === "closed") {
      this.#blockAt(runtime, leg, edgeId);
      return;
    }

    runtime.phase = "traveling";
    runtime.currentEdgeId = edgeId;
    // Duration is locked at entry: an in-flight traversal is a commitment.
    runtime.edgeDuration = edge.currentWeight;
    runtime.edgeElapsed = 0;
    runtime.currentNodeId = null;

    this.#emit({
      simTime: this.#clock.simTime,
      type: "vehicle.edge_entered",
      vehicleId: runtime.vehicleId,
      edgeId,
      fromNodeId: edge.fromNodeId,
      toNodeId: edge.toNodeId,
      edgeDuration: edge.currentWeight,
    });
  }

  /**
   * Holds the vehicle at its current node in front of a closed edge. The
   * refused edge is not entered, so nothing about it is committed: legIndex
   * and edgeIndexInLeg point at it and it stays modifiable.
   */
  #blockAt(runtime: VehicleRuntime, leg: RouteLeg, edgeId: string): void {
    const nodeId =
      runtime.currentNodeId ?? this.#graph.getEdge(edgeId).fromNodeId;

    runtime.phase = "blocked";
    runtime.currentNodeId = nodeId;
    runtime.currentEdgeId = null;
    runtime.edgeDuration = null;
    runtime.edgeElapsed = 0;

    this.#emit({
      simTime: this.#clock.simTime,
      type: "vehicle.blocked",
      vehicleId: runtime.vehicleId,
      routeId: runtime.expanded.routeId,
      legIndex: leg.legIndex,
      edgeIndexInLeg: runtime.edgeIndexInLeg,
      edgeId,
      nodeId,
    });
  }

  /**
   * Lets a blocked vehicle continue from its node along its (possibly just
   * replaced) route: it enters the edge at its position, or, when a repaired
   * leg has no edge left from here, arrives at the leg end.
   */
  #resumeBlocked(runtime: VehicleRuntime): void {
    const leg = this.#requireLeg(runtime);
    const edgeId = leg.edgeIds[runtime.edgeIndexInLeg] ?? null;
    const nodeId = runtime.currentNodeId ?? leg.fromNodeId;

    this.#emit({
      simTime: this.#clock.simTime,
      type: "vehicle.unblocked",
      vehicleId: runtime.vehicleId,
      routeId: runtime.expanded.routeId,
      legIndex: runtime.legIndex,
      edgeIndexInLeg: runtime.edgeIndexInLeg,
      edgeId,
      nodeId,
    });

    runtime.phase = "traveling";
    if (edgeId === null) {
      this.#arriveAtLegEnd(runtime, leg);
      return;
    }

    this.#enterEdge(runtime, leg);
  }

  #arriveAtLegEnd(runtime: VehicleRuntime, leg: RouteLeg): void {
    runtime.completedLegIndexes.push(leg.legIndex);
    runtime.currentNodeId = leg.toNodeId;
    runtime.currentEdgeId = null;
    runtime.edgeDuration = null;
    runtime.edgeElapsed = 0;
    runtime.edgeIndexInLeg = 0;

    if (leg.arrivalOrderId === null) {
      this.#completeRoute(runtime);
      return;
    }

    if (runtime.pendingSkipOrderIds.includes(leg.arrivalOrderId)) {
      this.#skipStop(runtime, leg, leg.arrivalOrderId);
      return;
    }

    runtime.serviceElapsed = 0;
    runtime.arrivedAtSimTime = this.#clock.simTime;

    const opens = this.#windows.get(leg.arrivalOrderId)?.earliest;
    if (opens !== undefined && opens > this.#clock.simTime) {
      runtime.phase = "waiting";
      runtime.waitingUntil = opens;
      this.#emit({
        simTime: this.#clock.simTime,
        type: "vehicle.waiting",
        vehicleId: runtime.vehicleId,
        routeId: runtime.expanded.routeId,
        orderId: leg.arrivalOrderId,
        nodeId: leg.toNodeId,
        untilSimTime: opens,
      });
      return;
    }

    runtime.phase = "servicing";
  }

  /**
   * Arrival at a stop whose service was cancelled (M7.1): no service time, no
   * delivery record. The vehicle starts its next leg at once, exactly as it
   * would after a completed service.
   */
  #skipStop(runtime: VehicleRuntime, leg: RouteLeg, orderId: string): void {
    runtime.pendingSkipOrderIds = runtime.pendingSkipOrderIds.filter(
      (pending) => pending !== orderId,
    );

    this.#emit({
      simTime: this.#clock.simTime,
      type: "order.skipped",
      vehicleId: runtime.vehicleId,
      routeId: runtime.expanded.routeId,
      orderId,
      nodeId: leg.toNodeId,
      sequenceNo: requireSequenceNo(runtime, leg),
    });

    runtime.skippedOrderIds.push(orderId);
    runtime.serviceElapsed = 0;
    runtime.legIndex += 1;
    runtime.edgeIndexInLeg = 0;

    this.#beginLeg(runtime);
  }

  #completeRoute(runtime: VehicleRuntime): void {
    runtime.phase = "completed";
    runtime.legIndex = runtime.expanded.legs.length;
    runtime.edgeIndexInLeg = 0;
    runtime.currentNodeId = this.#depotNodeId;
    runtime.currentEdgeId = null;
    runtime.edgeDuration = null;
    runtime.edgeElapsed = 0;
    runtime.serviceElapsed = 0;
    runtime.completedAtSimTime = this.#clock.simTime;

    this.#emit({
      simTime: this.#clock.simTime,
      type: "vehicle.route_completed",
      vehicleId: runtime.vehicleId,
      routeId: runtime.expanded.routeId,
      depotNodeId: this.#depotNodeId,
      totalTravelTime: runtime.totalTravelTime,
    });
  }

  // ---------------------------------------------------------------------
  // helpers
  // ---------------------------------------------------------------------

  /**
   * Read through a predicate rather than comparing `#status` inline: the
   * status is mutated inside `#settle()`, which TypeScript's control-flow
   * narrowing cannot see from the caller.
   */
  #isCompleted(): boolean {
    return this.#status === "completed";
  }

  #requireLeg(runtime: VehicleRuntime): RouteLeg {
    const leg = runtime.expanded.legs[runtime.legIndex];
    if (leg === undefined) {
      throw new Error(
        `Vehicle ${runtime.vehicleId} has no leg at index ${runtime.legIndex}`,
      );
    }

    return leg;
  }

  #requireEdgeId(runtime: VehicleRuntime, leg: RouteLeg): string {
    const edgeId = leg.edgeIds[runtime.edgeIndexInLeg];
    if (edgeId === undefined) {
      throw new Error(
        `Vehicle ${runtime.vehicleId} has no edge at index ${runtime.edgeIndexInLeg} of leg ${leg.legIndex}`,
      );
    }

    return edgeId;
  }

  #transitionBudget(): number {
    let budget = 0;
    for (const runtime of this.#runtimes) {
      for (const leg of runtime.expanded.legs) {
        budget += leg.edgeIds.length + 3;
      }
    }

    return budget * 4 + 64;
  }

  /**
   * True when time may pass although no transition is due: a blocked vehicle
   * waits for a reopening, or the simulation is kept open and nobody is on an
   * edge (M11).
   */
  #isWaiting(): boolean {
    return (
      this.#runtimes.some((runtime) => runtime.phase === "blocked") ||
      (this.#open && !this.#runtimes.some((runtime) => runtime.phase === "traveling"))
    );
  }

  #emit(event: SimulationEventInput): void {
    this.#log.append(event);
  }

  #snapshotVehicle(runtime: VehicleRuntime): VehicleSimulationState {
    const currentLeg = runtime.expanded.legs[runtime.legIndex];
    const duration = runtime.edgeDuration;

    return Object.freeze({
      vehicleId: runtime.vehicleId,
      routeId: runtime.expanded.routeId,
      routeVersion: runtime.expanded.version,
      phase: runtime.phase,
      currentNodeId: runtime.currentNodeId,
      currentEdgeId: runtime.currentEdgeId,
      edgeElapsed: runtime.edgeElapsed,
      edgeDuration: duration,
      edgeProgress:
        duration === null || duration === 0 ? 0 : runtime.edgeElapsed / duration,
      legIndex: runtime.legIndex,
      edgeIndexInLeg: runtime.edgeIndexInLeg,
      nextStopSequenceNo:
        runtime.phase === "broken_down" ? null : (currentLeg?.arrivalSequenceNo ?? null),
      completedEdgeIds: Object.freeze([...runtime.completedEdgeIds]),
      completedLegIndexes: Object.freeze([...runtime.completedLegIndexes]),
      servedOrderIds: Object.freeze([...runtime.servedOrderIds]),
      skippedOrderIds: Object.freeze([...runtime.skippedOrderIds]),
      pendingSkipOrderIds: Object.freeze([...runtime.pendingSkipOrderIds]),
      serviceElapsed: runtime.serviceElapsed,
      ...(runtime.phase === "waiting" ? { waitingUntil: runtime.waitingUntil } : {}),
      totalTravelTime: runtime.totalTravelTime,
      departedAtSimTime: runtime.departedAtSimTime,
      completedAtSimTime: runtime.completedAtSimTime,
    });
  }
}

/** A vehicle at the depot, about to start its route. */
function newRuntime(expanded: ExpandedRoute): VehicleRuntime {
  return {
    vehicleId: expanded.vehicleId,
    expanded,
    phase: "idle_at_depot",
    currentNodeId: expanded.depotNodeId,
    currentEdgeId: null,
    edgeElapsed: 0,
    edgeDuration: null,
    legIndex: 0,
    edgeIndexInLeg: 0,
    serviceElapsed: 0,
    arrivedAtSimTime: 0,
    waitingUntil: 0,
    totalTravelTime: 0,
    departedAtSimTime: null,
    completedAtSimTime: null,
    completedEdgeIds: [],
    completedLegIndexes: [],
    servedOrderIds: [],
    skippedOrderIds: [],
    pendingSkipOrderIds: [],
  };
}

/** "Version 0" of a first route: nothing planned, nothing committed (M10). */
function emptyRouteAtDepot(route: ExpandedRoute, depotNodeId: string): ExpandedRoute {
  return {
    routeId: route.routeId,
    vehicleId: route.vehicleId,
    version: 0,
    depotNodeId,
    legs: [
      {
        legIndex: 0,
        kind: "stop_to_depot",
        fromNodeId: depotNodeId,
        toNodeId: depotNodeId,
        arrivalOrderId: null,
        arrivalSequenceNo: null,
        edgeIds: [],
        duration: 0,
      },
    ],
    totalTravelTime: 0,
  };
}

function dispatchFailure(
  reason: VehicleDispatchFailureReason,
  detail: string,
): VehicleDispatchResult {
  return Object.freeze({ ok: false, reason, detail });
}

function breakdownFailure(
  reason: VehicleBreakdownFailureReason,
  detail: string,
): VehicleBreakdownResult {
  return Object.freeze({ ok: false, reason, detail });
}

function returnFailure(reason: VehicleReturnFailureReason, detail: string): VehicleReturnResult {
  return Object.freeze({ ok: false, reason, detail });
}

function assignmentFailure(
  reason: OrderAssignmentFailureReason,
  detail: string,
): OrderAssignmentResult {
  return Object.freeze({ ok: false, reason, detail });
}

/**
 * Arrival orders of the legs a vehicle has not passed: from its current leg
 * on (while servicing, the order being serviced is included). None once the
 * vehicle has completed its route or broken down.
 */
function aheadOrderIds(runtime: VehicleRuntime): ReadonlySet<string> {
  if (runtime.phase === "completed" || runtime.phase === "broken_down") {
    return new Set();
  }
  return new Set(
    runtime.expanded.legs
      .slice(runtime.legIndex)
      .flatMap((leg) => (leg.arrivalOrderId === null ? [] : [leg.arrivalOrderId])),
  );
}

function cancellationFailure(
  reason: StopServiceCancellationFailureReason,
  detail: string,
): StopServiceCancellationResult {
  return Object.freeze({ ok: false, reason, detail });
}

function requireSequenceNo(runtime: VehicleRuntime, leg: RouteLeg): number {
  if (leg.arrivalSequenceNo === null) {
    throw new Error(
      `Vehicle ${runtime.vehicleId} arrived at order ${String(leg.arrivalOrderId)} on leg ${String(leg.legIndex)} without a sequence number`,
    );
  }
  return leg.arrivalSequenceNo;
}

function replacementFailure(
  reason: RouteReplacementFailureReason,
  detail: string,
): RouteReplacementResult {
  return Object.freeze({ ok: false, reason, detail });
}

/** Name of the first field where two vehicle states differ, or null. */
function firstStateMismatch(
  actual: VehicleSimulationState,
  expected: VehicleSimulationState,
): string | null {
  const keys = Object.keys(actual) as (keyof VehicleSimulationState)[];
  for (const key of keys) {
    const left: unknown = actual[key];
    const right: unknown = expected[key];
    if (Array.isArray(left) && Array.isArray(right)) {
      if (
        left.length !== right.length ||
        left.some((value, index) => !Object.is(value, right[index]))
      ) {
        return key;
      }
      continue;
    }

    if (!Object.is(left, right)) {
      return key;
    }
  }

  return null;
}

/**
 * Structural check of a replacement route against the committed one; see
 * replaceCommittedRoute. Returns a description of the first problem, or null.
 */
function checkReplacementRoute(
  current: ExpandedRoute,
  next: ExpandedRoute,
  boundary: RouteEdgePosition,
  graph: RoadGraph,
): string | null {
  if (
    next.routeId !== current.routeId ||
    next.vehicleId !== current.vehicleId ||
    next.depotNodeId !== current.depotNodeId
  ) {
    return `Replacement must keep route ${current.routeId}, vehicle ${current.vehicleId} and depot node ${current.depotNodeId}`;
  }

  if (next.version !== current.version + 1) {
    return `Replacement version must be ${String(current.version + 1)}, got ${String(next.version)}`;
  }

  if (next.legs.length !== current.legs.length) {
    return `Replacement has ${String(next.legs.length)} legs, expected ${String(current.legs.length)}`;
  }

  let changed = false;

  for (const [legIndex, oldLeg] of current.legs.entries()) {
    const newLeg = next.legs[legIndex];
    if (newLeg === undefined) {
      return `Replacement is missing leg ${String(legIndex)}`;
    }

    if (
      newLeg.legIndex !== legIndex ||
      newLeg.kind !== oldLeg.kind ||
      newLeg.fromNodeId !== oldLeg.fromNodeId ||
      newLeg.toNodeId !== oldLeg.toNodeId ||
      newLeg.arrivalOrderId !== oldLeg.arrivalOrderId ||
      newLeg.arrivalSequenceNo !== oldLeg.arrivalSequenceNo
    ) {
      return `Leg ${String(legIndex)} changes the stop sequence (index, kind, endpoints or arrival order)`;
    }

    if (!Number.isFinite(newLeg.duration) || newLeg.duration < 0) {
      return `Leg ${String(legIndex)} has an invalid duration ${String(newLeg.duration)}`;
    }

    // Number of leading edges that are committed and must be kept verbatim.
    const preserved =
      legIndex < boundary.legIndex
        ? oldLeg.edgeIds.length
        : legIndex === boundary.legIndex
          ? boundary.edgeIndexInLeg
          : 0;

    for (let index = 0; index < preserved; index++) {
      if (newLeg.edgeIds[index] !== oldLeg.edgeIds[index]) {
        return `Leg ${String(legIndex)} alters preserved edge ${String(index)} (${String(oldLeg.edgeIds[index])} -> ${String(newLeg.edgeIds[index])})`;
      }
    }

    if (legIndex < boundary.legIndex) {
      if (newLeg.edgeIds.length !== oldLeg.edgeIds.length) {
        return `Leg ${String(legIndex)} is fully committed and cannot change`;
      }
      continue;
    }

    // The modifiable part starts where the preserved prefix ends.
    let node = oldLeg.fromNodeId;
    const lastPreserved = preserved > 0 ? oldLeg.edgeIds[preserved - 1] : undefined;
    if (lastPreserved !== undefined) {
      node = graph.getEdge(lastPreserved).toNodeId;
    }

    for (let index = preserved; index < newLeg.edgeIds.length; index++) {
      const edgeId = newLeg.edgeIds[index] ?? "";
      let edge;
      try {
        edge = graph.getEdge(edgeId);
      } catch {
        return `Leg ${String(legIndex)} uses unknown edge ${edgeId}`;
      }

      if (edge.status !== "open") {
        return `Leg ${String(legIndex)} uses closed edge ${edgeId}`;
      }

      if (edge.fromNodeId !== node) {
        return `Leg ${String(legIndex)} is not contiguous: edge ${edgeId} starts at ${edge.fromNodeId}, expected ${node}`;
      }

      node = edge.toNodeId;
    }

    if (node !== newLeg.toNodeId) {
      return `Leg ${String(legIndex)} ends at ${node}, expected ${newLeg.toNodeId}`;
    }

    if (
      newLeg.edgeIds.length !== oldLeg.edgeIds.length ||
      newLeg.edgeIds.some((edgeId, index) => edgeId !== oldLeg.edgeIds[index])
    ) {
      changed = true;
    }
  }

  if (!changed) {
    return "Replacement does not change the committed path";
  }

  return null;
}

/**
 * Structural check of a replacement stop plan; see replaceCommittedPlan.
 * Returns a description of the first problem, or null.
 */
function checkPlanReplacement(
  current: ExpandedRoute,
  next: ExpandedRoute,
  boundary: RouteEdgePosition,
  graph: RoadGraph,
  /** True for a vehicle returning to service: it may resume its old plan (M11). */
  allowUnchanged = false,
): string | null {
  if (
    next.routeId !== current.routeId ||
    next.vehicleId !== current.vehicleId ||
    next.depotNodeId !== current.depotNodeId
  ) {
    return `Replacement must keep route ${current.routeId}, vehicle ${current.vehicleId} and depot node ${current.depotNodeId}`;
  }

  if (next.version !== current.version + 1) {
    return `Replacement version must be ${String(current.version + 1)}, got ${String(next.version)}`;
  }

  const b = boundary.legIndex;
  if (next.legs.length <= b) {
    return `Replacement has ${String(next.legs.length)} legs; the committed part needs more than ${String(b)}`;
  }

  // Legs before the boundary leg: verbatim.
  const served = new Set<string>();
  for (let index = 0; index < b; index++) {
    const oldLeg = current.legs[index];
    const newLeg = next.legs[index];
    if (
      oldLeg === undefined ||
      newLeg === undefined ||
      !sameLegStop(newLeg, oldLeg) ||
      !sameEdgeIds(newLeg.edgeIds, oldLeg.edgeIds)
    ) {
      return `Leg ${String(index)} is committed and cannot change`;
    }
    if (oldLeg.arrivalOrderId !== null) {
      served.add(oldLeg.arrivalOrderId);
    }
  }

  const oldBoundaryLeg = current.legs[b];
  const newBoundaryLeg = next.legs[b];
  if (oldBoundaryLeg === undefined || newBoundaryLeg === undefined) {
    return `Replacement is missing boundary leg ${String(b)}`;
  }
  const kept = boundary.edgeIndexInLeg;
  if (
    newBoundaryLeg.fromNodeId !== oldBoundaryLeg.fromNodeId ||
    !sameEdgeIds(
      newBoundaryLeg.edgeIds.slice(0, kept),
      oldBoundaryLeg.edgeIds.slice(0, kept),
    ) ||
    newBoundaryLeg.edgeIds.length < kept
  ) {
    return `Leg ${String(b)} alters its ${String(kept)} committed edge(s)`;
  }

  const count = next.legs.length;
  let sequenceNo = served.size;
  let previousEnd = oldBoundaryLeg.fromNodeId;
  const remaining = new Set<string>();

  for (let index = b; index < count; index++) {
    const leg = next.legs[index];
    if (leg === undefined) {
      return `Replacement is missing leg ${String(index)}`;
    }
    const label = `Leg ${String(index)}`;
    if (leg.legIndex !== index) {
      return `${label} is numbered ${String(leg.legIndex)}`;
    }
    if (leg.fromNodeId !== previousEnd) {
      return `${label} starts at ${leg.fromNodeId}, expected ${previousEnd}`;
    }
    const isLast = index === count - 1;
    const kind = isLast ? "stop_to_depot" : index === 0 ? "depot_to_stop" : "stop_to_stop";
    if (leg.kind !== kind) {
      return `${label} has kind ${leg.kind}, expected ${kind}`;
    }
    if (!Number.isFinite(leg.duration) || leg.duration < 0) {
      return `${label} has an invalid duration ${String(leg.duration)}`;
    }

    if (isLast) {
      if (
        leg.arrivalOrderId !== null ||
        leg.arrivalSequenceNo !== null ||
        leg.toNodeId !== current.depotNodeId
      ) {
        return `${label} must return to depot ${current.depotNodeId} without an order`;
      }
    } else {
      const orderId = leg.arrivalOrderId;
      sequenceNo += 1;
      if (orderId === null) {
        return `${label} arrives at no order before the end of the route`;
      }
      if (leg.arrivalSequenceNo !== sequenceNo) {
        return `${label} has sequence number ${String(leg.arrivalSequenceNo)}, expected ${String(sequenceNo)}`;
      }
      if (served.has(orderId) || remaining.has(orderId)) {
        return `${label} serves order ${orderId} a second time`;
      }
      remaining.add(orderId);
    }

    let node = leg.fromNodeId;
    const start = index === b ? kept : 0;
    if (start > 0) {
      const last = leg.edgeIds[start - 1];
      node = last === undefined ? node : graph.getEdge(last).toNodeId;
    }
    for (let edgeIndex = start; edgeIndex < leg.edgeIds.length; edgeIndex++) {
      const edgeId = leg.edgeIds[edgeIndex] ?? "";
      if (!graph.hasEdge(edgeId)) {
        return `${label} uses unknown edge ${edgeId}`;
      }
      const edge = graph.getEdge(edgeId);
      if (edge.status !== "open") {
        return `${label} uses closed edge ${edgeId}`;
      }
      if (edge.fromNodeId !== node) {
        return `${label} is not contiguous: edge ${edgeId} starts at ${edge.fromNodeId}, expected ${node}`;
      }
      node = edge.toNodeId;
    }
    if (node !== leg.toNodeId) {
      return `${label} ends at ${node}, expected ${leg.toNodeId}`;
    }
    previousEnd = leg.toNodeId;
  }

  const unchanged =
    count === current.legs.length &&
    next.legs.every((leg, index) => {
      const old = current.legs[index];
      return (
        old !== undefined &&
        sameLegStop(leg, old) &&
        sameEdgeIds(leg.edgeIds, old.edgeIds)
      );
    });
  if (unchanged && !allowUnchanged) {
    return "Replacement does not change the committed plan";
  }

  return null;
}

function sameLegStop(a: RouteLeg, b: RouteLeg): boolean {
  return (
    a.legIndex === b.legIndex &&
    a.kind === b.kind &&
    a.fromNodeId === b.fromNodeId &&
    a.toNodeId === b.toNodeId &&
    a.arrivalOrderId === b.arrivalOrderId &&
    a.arrivalSequenceNo === b.arrivalSequenceNo
  );
}

function sameEdgeIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** A deep-frozen copy, so later changes to the caller's object cannot leak in. */
function freezeExpandedRoute(route: ExpandedRoute): ExpandedRoute {
  return Object.freeze({
    routeId: route.routeId,
    vehicleId: route.vehicleId,
    version: route.version,
    depotNodeId: route.depotNodeId,
    legs: Object.freeze(
      route.legs.map((leg) =>
        Object.freeze({
          legIndex: leg.legIndex,
          kind: leg.kind,
          fromNodeId: leg.fromNodeId,
          toNodeId: leg.toNodeId,
          arrivalOrderId: leg.arrivalOrderId,
          arrivalSequenceNo: leg.arrivalSequenceNo,
          edgeIds: Object.freeze([...leg.edgeIds]),
          duration: leg.duration,
        }),
      ),
    ),
    totalTravelTime: route.totalTravelTime,
  });
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}