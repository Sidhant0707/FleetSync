import { planCancellationRepair } from "./cancellationRepair.js";
import { planDispatch } from "./dispatchPlanner.js";
import { planFallback } from "./fallbackPlanner.js";
import {
  checkFleetInvariants,
  type FleetInvariantReport,
} from "./fleetInvariants.js";
import { planInsertion, planInsertionModeB } from "./insertionPlanner.js";
import type { OperationalEvent } from "./operationalEvents.js";
import { withDerivedStatuses } from "./orderStatus.js";
import {
  OperationalEventProcessor,
  type OperationalEventProcessingResult,
} from "./operationalEventProcessor.js";
import { planReturn } from "./returnPlanner.js";
import type { RoadGraph } from "./RoadGraph.js";
import {
  planRouteRepairs,
  type UnchangedReason,
} from "./routeRepair.js";
import type {
  OrderAssignmentFailureReason,
  RouteReplacementFailureReason,
  SimulationEngine,
  StopServiceCancellationFailureReason,
  VehicleBreakdownFailureReason,
  VehicleDispatchFailureReason,
  VehicleReturnFailureReason,
} from "./simulation.js";
import type { SimulationEvent } from "./simulationEvents.js";
import type { Order, Vehicle } from "./types.js";

/**
 * Operational events with localized route repair (Phase 3, M4.2).
 *
 *   processor.process(event)            M3, unchanged
 *     -> AppliedResult { snapshot (pre-mutation), identification (M2) }
 *   planRouteRepairs(...)               M4.1, pure
 *   engine.replaceCommittedRoute(...)   M4.0c, guarded, per vehicle
 *   engine.retryBlockedVehicles()       M4.0b, after a reopening
 *
 * This wrapper is the only code that calls both the processor and the
 * engine. The M3 processor keeps its own documented behaviour; since M7 it
 * also derives order statuses and applies cancellations to its registry.
 *
 * The engine must use closedEdgePolicy "block". A vehicle whose route cannot
 * be repaired then keeps doing every feasible leg and is held in front of
 * the closed edge instead of entering it and stalling; time still advances,
 * so a later reopening is processed and the vehicle resumes.
 *
 * Planning uses the processor's pre-mutation snapshot. Nothing advances the
 * engine between that snapshot and the commits, so the engine's stale-state
 * guards accept the plans; a rejected commit is reported per vehicle and does
 * not affect the others. Repair is atomic per vehicle, not across vehicles:
 * the event has already changed the shared graph, so holding back one
 * vehicle's valid repair because another failed would only expose it to a
 * block.
 *
 * Fallback (M5, mode B): every vehicle whose localized repair failed
 * (unrepairable, or its commit was rejected) is re-planned on a fresh
 * snapshot by planFallback: its remaining stops are re-sequenced (warm
 * start, bounded 2-opt/Or-opt) and stops no tour can reach are dropped into
 * the UNREACHABLE pool, which stays with the vehicle carrying them. After a
 * road_reopened, every vehicle holding pool orders is re-planned too, so they
 * are re-inserted as soon as they can be served. Healthy vehicles are never
 * re-planned (no churn). If even the depot cannot be reached, the fallback
 * fails (DEPOT_UNREACHABLE) and the engine keeps the vehicle blocked.
 *
 * Cancellation (M7.4): an applied order_cancelled is handled by
 * planCancellationRepair. The order leaves the UNREACHABLE pool if it was
 * there; a modifiable stop is spliced out (mode C) or, if that is not
 * possible, the vehicle is re-planned with every cancelled order excluded
 * (mode B); a committed stop, or one no plan can remove, is skipped on
 * arrival by the engine. Only the vehicle carrying the order is touched.
 * Every fallback run for any other event also excludes cancelled orders, so
 * a cancelled order is never planned again.
 *
 * Reassignment (M8.4, design v2.3): the orchestrator keeps an unassigned
 * pool (orders assigned to no vehicle in the engine). Every change of where
 * an order lives is one transaction of at most one engine operation plus
 * bookkeeping that cannot fail; a refused operation changes neither side.
 *   T1 drop     a re-plan takes the order off vehicle A's route; A holds it.
 *   T2 release  with unreachablePolicy "reassign", A releases a dropped
 *               order (engine releaseOrder): held -> unassigned pool.
 *   T3 insert   pool order -> vehicle B: mode C (cheapest single-leg
 *               insertion), else mode B (per-vehicle re-plan with the order).
 * The insertion pass runs at the end of every applied event while the pool
 * is non-empty, one order at a time (ascending ID) on a fresh snapshot. With
 * the default policy "keep_with_vehicle" dropped orders stay with their
 * vehicle as before, and with an empty pool nothing changes.
 *
 * Vehicle breakdown (M9): an applied vehicle_broken_down stops the vehicle in
 * the engine (breakDownVehicle), which releases every order it had not served
 * in the same operation, whatever the unreachablePolicy: a broken vehicle can
 * keep nothing. Those orders enter the unassigned pool, and the insertion pass
 * offers them to the vehicles still in service like any other pool order
 * (T3: mode C, else mode B), within capacity. What cannot be placed stays in
 * the pool and is retried after every later event. A vehicle that already
 * completed its route has nothing left to stop; if it still holds UNREACHABLE
 * orders, they are released (T2). A vehicle without a route changes nothing.
 *
 * New orders (M10): an applied order_created registers the order with the
 * engine (registerOrder) as unassigned. It enters the pool, and the insertion
 * pass places it like any other pool order. An order nobody can take now waits
 * in the pool; it is never rejected.
 *
 * Parked vehicles (M10): with reserveVehicles "dispatch", orders that the
 * insertion pass could not place on any vehicle on the road are given to
 * vehicles that never left the depot (planDispatch, engine dispatchVehicle),
 * one vehicle at a time, all its orders planned together, until no parked
 * vehicle can take any. Vehicles already on the road always come first. With
 * the default "hold" parked vehicles stay parked, as before.
 *
 * Next trips (M11): with homeVehicles "next_trip", a vehicle that is back at
 * the depot may leave again with waiting orders, under the same rules, on a
 * route of its own and with its whole capacity. Three things follow:
 *   - A vehicle that gets home between two events goes at once: advanceTo (and
 *     handle, on its way to an event) stops at every return while orders wait.
 *   - The simulation no longer ends when everybody is home, because work may
 *     still come: it runs until close() is called.
 *   - UNREACHABLE orders that a home vehicle still holds go back to the pool.
 * With the default "stay" a vehicle makes one trip, as before.
 *
 * Returning to service (M11): an applied vehicle_available repairs a vehicle
 * where it broke down. After the insertion pass has offered the waiting orders
 * to the vehicles on the road, it takes what fits of the rest and drives on
 * (planReturn, engine returnToService), all in one plan, before it moves. If
 * no open road leads home it stays out of service and is retried after every
 * later applied event. A vehicle that broke down at the depot is simply
 * available there again. This does not depend on any policy.
 *
 * PRODUCT_POLICIES is the configuration meant for real use; the defaults are
 * the earlier behaviour, which the older benchmark rows were measured with.
 *
 * After every applied event the whole committed plan is checked with
 * checkFleetInvariants, including ORDER_STATUS against the engine's delivery
 * records, ASSIGNMENT_CONSISTENCY against the engine map and both pools, and
 * VEHICLE_STATUS against the registry's breakdowns, and the report is returned
 * with the outcomes.
 */

export interface OperationalEventOrchestratorOptions {
  readonly engine: SimulationEngine;
  /** The same RoadGraph instance the engine was built with. */
  readonly graph: RoadGraph;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
  /**
   * What happens to an order a re-plan drops (M8.4). "keep_with_vehicle"
   * (default): it stays in the vehicle's UNREACHABLE pool, as before.
   * "reassign": the vehicle releases it to the unassigned pool, from which
   * any vehicle may take it.
   */
  readonly unreachablePolicy?: UnreachablePolicy;
  /**
   * What happens to orders no vehicle on the road can take (M10). "hold"
   * (default): they wait in the unassigned pool. "dispatch": vehicles that
   * never left the depot are sent out for them.
   */
  readonly reserveVehicles?: ReserveVehiclePolicy;
  /**
   * What a vehicle does when it is back at the depot (M11). "stay" (default):
   * its run is over. "next_trip": it can be sent out again; the simulation
   * then runs until `close` is called.
   */
  readonly homeVehicles?: HomeVehiclePolicy;
}

export type UnreachablePolicy = "keep_with_vehicle" | "reassign";
export type ReserveVehiclePolicy = "hold" | "dispatch";
export type HomeVehiclePolicy = "stay" | "next_trip";

/** The policies FleetSync is meant to run with (M10, next trips M11). */
export const PRODUCT_POLICIES = Object.freeze({
  unreachablePolicy: "reassign",
  reserveVehicles: "dispatch",
  homeVehicles: "next_trip",
} as const);

/**
 * Per-order outcome of a T2 release or a T3 insertion (M8.4). The orders a
 * breakdown releases (M9) are listed as `released` too; the engine released
 * them together, in one operation.
 */
export type AssignmentOutcome =
  | {
      readonly orderId: string;
      readonly kind: "released";
      readonly fromVehicleId: string;
    }
  | {
      readonly orderId: string;
      readonly kind: "release_refused";
      readonly vehicleId: string;
      readonly reason: OrderAssignmentFailureReason;
      readonly detail: string;
    }
  | {
      readonly orderId: string;
      readonly kind: "inserted";
      readonly mode: "C" | "B";
      readonly vehicleId: string;
      readonly routeId: string;
      readonly fromVersion: number;
      readonly toVersion: number;
      /** Extra cost of the order on the chosen vehicle. */
      readonly delta: number;
    }
  | {
      /** A repaired vehicle took it along when it continued (M11). */
      readonly orderId: string;
      readonly kind: "taken_on_return";
      readonly vehicleId: string;
      readonly routeId: string;
    }
  | {
      /**
       * A vehicle was sent out of the depot for it, with every order listed
       * so: a parked one (M10) or one on its next trip (M11).
       */
      readonly orderId: string;
      readonly kind: "dispatched";
      readonly vehicleId: string;
      readonly routeId: string;
    }
  | {
      /** No vehicle can take it now; it stays in the unassigned pool. */
      readonly orderId: string;
      readonly kind: "still_unassigned";
    }
  | {
      readonly orderId: string;
      readonly kind: "insert_failed";
      readonly reason:
        | "INCONSISTENT_INPUT"
        | "ORDER_NOT_UNASSIGNED"
        | RouteReplacementFailureReason
        | VehicleDispatchFailureReason
        | VehicleReturnFailureReason;
      readonly detail: string;
    };

interface OutcomeBase {
  readonly vehicleId: string;
  readonly routeId: string;
}

export type VehicleRepairOutcome =
  | (OutcomeBase & {
      readonly kind: "unchanged";
      readonly reason: UnchangedReason;
    })
  | (OutcomeBase & {
      readonly kind: "repaired";
      readonly fromVersion: number;
      readonly toVersion: number;
      readonly legIndexes: readonly number[];
    })
  | (OutcomeBase & {
      readonly kind: "unrepairable";
      readonly reason: "NO_PATH" | "VALIDATION_FAILED";
      readonly legIndexes: readonly number[];
      readonly detail: string;
    })
  | (OutcomeBase & {
      readonly kind: "commit_rejected";
      readonly reason: RouteReplacementFailureReason;
      readonly detail: string;
    })
  | (OutcomeBase & {
      /** Was blocked; its edge reopened and it continued on its route. */
      readonly kind: "resumed";
    });

export type FallbackOutcome =
  | {
      readonly vehicleId: string;
      readonly routeId: string;
      readonly kind: "replanned";
      readonly fromVersion: number;
      readonly toVersion: number;
      /** Remaining orders in their new order. */
      readonly sequence: readonly string[];
      /** Orders moved to the UNREACHABLE pool by this re-plan. */
      readonly dropped: readonly string[];
      /** Pool orders put back on the route by this re-plan. */
      readonly reinserted: readonly string[];
      readonly evaluations: number;
      readonly limitReached: boolean;
    }
  | {
      readonly vehicleId: string;
      readonly routeId: string;
      readonly kind: "failed";
      readonly reason:
        | "DEPOT_UNREACHABLE"
        | "VALIDATION_FAILED"
        | "INCONSISTENT_INPUT"
        | RouteReplacementFailureReason;
      readonly detail: string;
    };

export type CancellationOutcome =
  | {
      readonly orderId: string;
      /** The order was on no route (pending, or held in the pool). */
      readonly kind: "off_route";
      readonly removedFromPool: boolean;
    }
  | {
      readonly orderId: string;
      readonly vehicleId: string;
      readonly routeId: string;
      readonly kind: "spliced";
      readonly legIndex: number;
      readonly fromVersion: number;
      readonly toVersion: number;
    }
  | {
      readonly orderId: string;
      readonly vehicleId: string;
      readonly routeId: string;
      readonly kind: "replanned";
      readonly legIndex: number;
      readonly reason: "SPLICE_NO_PATH" | "SPLICE_INVALID";
      readonly fromVersion: number;
      readonly toVersion: number;
      readonly sequence: readonly string[];
      readonly dropped: readonly string[];
      readonly reinserted: readonly string[];
      readonly removed: readonly string[];
    }
  | {
      readonly orderId: string;
      readonly vehicleId: string;
      readonly routeId: string;
      /** Left on the route; the engine skips its service on arrival. */
      readonly kind: "skipped";
      readonly legIndex: number;
      readonly reason: "COMMITTED_STOP" | "NO_FEASIBLE_REPLAN" | "COMMIT_REJECTED";
      readonly detail: string;
    }
  | {
      readonly orderId: string;
      readonly kind: "failed";
      readonly reason:
        | "INCONSISTENT_INPUT"
        | "NOT_CANCELLABLE"
        | StopServiceCancellationFailureReason
        | OrderAssignmentFailureReason;
      readonly detail: string;
    };

export type BreakdownOutcome =
  | {
      readonly vehicleId: string;
      /** The vehicle was stopped where it was. */
      readonly kind: "stopped";
      readonly routeId: string;
      /** The leg it was on, and the edge or the node it stands at. */
      readonly legIndex: number;
      readonly edgeId: string | null;
      readonly nodeId: string | null;
      /** Orders it had not served, now in the unassigned pool; sorted. */
      readonly releasedOrders: readonly string[];
    }
  | {
      readonly vehicleId: string;
      /** Nothing to stop. Held orders of a completed vehicle are released. */
      readonly kind: "not_active";
      readonly reason:
        | "NO_ROUTE"
        | "ROUTE_COMPLETED"
        /** Repaired (M11), but it could not get home yet: still out of service. */
        | "NOT_BACK_YET";
      readonly releasedOrders: readonly string[];
    }
  | {
      readonly vehicleId: string;
      /** The engine refused (a bug guard); nothing was released. */
      readonly kind: "failed";
      readonly reason: VehicleBreakdownFailureReason;
      readonly detail: string;
    };

/** What became of a repaired vehicle (M11). */
export type VehicleReturnOutcome =
  | {
      readonly vehicleId: string;
      /** It continues from where it stood: on `edgeId`, or at `nodeId`. */
      readonly kind: "resumed";
      readonly routeId: string;
      readonly fromVersion: number;
      readonly toVersion: number;
      readonly edgeId: string | null;
      readonly nodeId: string | null;
      /** Waiting orders it took, in visiting order. */
      readonly takenOrders: readonly string[];
    }
  | {
      readonly vehicleId: string;
      /** It is at the depot; whether it goes out is up to the policies. */
      readonly kind: "at_depot";
      readonly reason: "NO_ROUTE" | "ROUTE_COMPLETED";
    }
  | {
      readonly vehicleId: string;
      /** No open road leads from `nodeId` to the depot; retried later. */
      readonly kind: "waiting_for_road";
      readonly nodeId: string;
    }
  | {
      readonly vehicleId: string;
      /** The simulation ended at this very instant; see `keepOpen`. */
      readonly kind: "too_late";
    }
  | {
      readonly vehicleId: string;
      /** The engine refused (a bug guard). */
      readonly kind: "failed";
      readonly reason: "INCONSISTENT_INPUT" | VehicleReturnFailureReason;
      readonly detail: string;
    };

export type NewOrderOutcome =
  | {
      readonly orderId: string;
      readonly kind: "assigned";
      readonly vehicleId: string;
      /** True when that vehicle was sent out of the depot by this event. */
      readonly dispatched: boolean;
    }
  | {
      /** No vehicle can take it now; it waits in the unassigned pool. */
      readonly orderId: string;
      readonly kind: "waiting";
    }
  | {
      readonly orderId: string;
      /** The engine refused to register it (a bug guard). */
      readonly kind: "failed";
      readonly reason: OrderAssignmentFailureReason;
      readonly detail: string;
    };

export interface UnreachableOrder {
  readonly orderId: string;
  /** The vehicle still carrying it. */
  readonly vehicleId: string;
}

export type RepairReport =
  | {
      readonly status: "completed";
      /** Localized repair (M4): one outcome per vehicle, sorted by vehicleId. */
      readonly outcomes: readonly VehicleRepairOutcome[];
      /** Fallback (M5) for the vehicles that needed it, sorted by vehicleId. */
      readonly fallbacks: readonly FallbackOutcome[];
      /** UNREACHABLE pool after this event, sorted by orderId. */
      readonly unreachableOrders: readonly UnreachableOrder[];
      /** Releases and insertions (M8.4), in the order they were attempted. */
      readonly assignments: readonly AssignmentOutcome[];
      /** Unassigned pool after this event, sorted. */
      readonly unassignedOrders: readonly string[];
      /** Fleet-wide hard-constraint check after this event. */
      readonly invariants: FleetInvariantReport;
      /** Engine events emitted by commits and retries, in order. */
      readonly simulationEvents: readonly SimulationEvent[];
    }
  | {
      /** order_cancelled (M7.4): what was done for the cancelled order. */
      readonly status: "cancellation";
      readonly cancellation: CancellationOutcome;
      /** UNREACHABLE pool after this event, sorted by orderId. */
      readonly unreachableOrders: readonly UnreachableOrder[];
      /** Releases and insertions (M8.4), in the order they were attempted. */
      readonly assignments: readonly AssignmentOutcome[];
      /** Unassigned pool after this event, sorted. */
      readonly unassignedOrders: readonly string[];
      readonly invariants: FleetInvariantReport;
      /** Engine events emitted by the commit (e.g. a blocked vehicle resuming). */
      readonly simulationEvents: readonly SimulationEvent[];
    }
  | {
      /** vehicle_broken_down (M9): the vehicle and the orders it left. */
      readonly status: "breakdown";
      readonly breakdown: BreakdownOutcome;
      /** UNREACHABLE pool after this event, sorted by orderId. */
      readonly unreachableOrders: readonly UnreachableOrder[];
      /** Releases, then insertions, in the order they were attempted. */
      readonly assignments: readonly AssignmentOutcome[];
      /** Unassigned pool after this event, sorted. */
      readonly unassignedOrders: readonly string[];
      readonly invariants: FleetInvariantReport;
      /** `vehicle.broken_down` and whatever the insertions emitted. */
      readonly simulationEvents: readonly SimulationEvent[];
    }
  | {
      /** vehicle_available (M11): how the vehicle continues. */
      readonly status: "vehicle_return";
      readonly vehicleReturn: VehicleReturnOutcome;
      /** UNREACHABLE pool after this event, sorted by orderId. */
      readonly unreachableOrders: readonly UnreachableOrder[];
      readonly assignments: readonly AssignmentOutcome[];
      /** Unassigned pool after this event, sorted. */
      readonly unassignedOrders: readonly string[];
      readonly invariants: FleetInvariantReport;
      readonly simulationEvents: readonly SimulationEvent[];
    }
  | {
      /** order_created (M10): where the new order went. */
      readonly status: "new_order";
      readonly newOrder: NewOrderOutcome;
      /** UNREACHABLE pool after this event, sorted by orderId. */
      readonly unreachableOrders: readonly UnreachableOrder[];
      /** Insertions and dispatches, older pool orders included. */
      readonly assignments: readonly AssignmentOutcome[];
      /** Unassigned pool after this event, sorted. */
      readonly unassignedOrders: readonly string[];
      readonly invariants: FleetInvariantReport;
      readonly simulationEvents: readonly SimulationEvent[];
    }
  | {
      readonly status: "failed";
      readonly reason: "IDENTIFICATION_FAILED" | "PLANNING_FAILED";
      readonly detail: string;
    };

export interface OrchestratedEventResult {
  /** The unchanged M3 result. */
  readonly processing: OperationalEventProcessingResult;
  /** Null unless the event was applied. */
  readonly repair: RepairReport | null;
  /**
   * What happened on the way to this event, before it was applied (M11):
   * orders that left with a vehicle on its next trip (`dispatched`), and
   * UNREACHABLE ones a vehicle gave back at the depot (`released`). Always
   * empty with homeVehicles "stay".
   */
  readonly departures: readonly AssignmentOutcome[];
  /**
   * Vehicles repaired by an EARLIER event that this event let back into
   * service, or that still cannot get home (M11).
   */
  readonly delayedReturns: readonly VehicleReturnOutcome[];
}

export interface OrchestratedAdvanceResult {
  readonly simulationEvents: readonly SimulationEvent[];
  /** As in OrchestratedEventResult. */
  readonly departures: readonly AssignmentOutcome[];
  /** Unassigned pool at the end, sorted. */
  readonly unassignedOrders: readonly string[];
}

export class OperationalEventOrchestrator {
  readonly #engine: SimulationEngine;
  readonly #graph: RoadGraph;
  readonly #vehicles: readonly Vehicle[];
  readonly #processor: OperationalEventProcessor;
  /** UNREACHABLE pool: orderId -> vehicle still carrying it. */
  readonly #held = new Map<string, string>();
  /** Unassigned pool (M8.4): orders assigned to no vehicle in the engine. */
  readonly #unassigned = new Set<string>();
  readonly #policy: UnreachablePolicy;
  readonly #reserve: ReserveVehiclePolicy;
  readonly #home: HomeVehiclePolicy;
  /** Repaired (M11), but still where they broke down: no open way home. */
  readonly #awaitingReturn = new Set<string>();
  /** Collected during the current call, see OrchestratedEventResult. */
  #departures: AssignmentOutcome[] = [];
  #returns: VehicleReturnOutcome[] = [];

  constructor(options: OperationalEventOrchestratorOptions) {
    if (options.engine.closedEdgePolicy !== "block") {
      throw new Error(
        `Route repair requires an engine with closedEdgePolicy "block", got "${options.engine.closedEdgePolicy}"`,
      );
    }

    this.#engine = options.engine;
    this.#graph = options.graph;
    this.#vehicles = Object.freeze([...options.vehicles]);
    this.#processor = new OperationalEventProcessor({
      engine: options.engine,
      graph: options.graph,
      orders: options.orders,
      vehicles: options.vehicles,
      advance: (targetTime) => this.#advance(targetTime),
    });
    this.#policy = options.unreachablePolicy ?? "keep_with_vehicle";
    this.#reserve = options.reserveVehicles ?? "hold";
    this.#home = options.homeVehicles ?? "stay";
    if (this.#home === "next_trip") {
      this.#engine.keepOpen();
    }
    // Every registered order on no initial route starts in the pool.
    for (const entry of this.#engine.getOrderAssignments()) {
      if (entry.state === "unassigned") {
        this.#unassigned.add(entry.orderId);
      }
    }
  }

  /** The unassigned pool, sorted. */
  getUnassignedOrders(): readonly string[] {
    return Object.freeze([...this.#unassigned].sort(compareIds));
  }

  /** The UNREACHABLE pool, sorted by orderId. */
  getUnreachableOrders(): readonly UnreachableOrder[] {
    return Object.freeze(
      [...this.#held.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([orderId, vehicleId]) => Object.freeze({ orderId, vehicleId })),
    );
  }

  /**
   * Orders known to the underlying M3 processor, with statuses derived from
   * the engine and the UNREACHABLE pool (held orders read `unreachable`).
   */
  getOrders(): readonly Order[] {
    return withDerivedStatuses({
      orders: this.#processor.getOrders(),
      snapshot: this.#engine.getRouteProgressSnapshot(),
      heldOrders: this.#held,
    });
  }

  /**
   * Vehicles known to the processor; a broken-down one reads `broken_down`,
   * also when it is repaired but cannot get home yet (M11).
   */
  getVehicles(): readonly Vehicle[] {
    const vehicles = this.#processor.getVehicles();
    return this.#awaitingReturn.size === 0
      ? vehicles
      : Object.freeze(
          vehicles.map((v) =>
            this.#awaitingReturn.has(v.id) ? Object.freeze({ ...v, status: "broken_down" as const }) : v,
          ),
        );
  }

  /**
   * Advances the simulation (M11). Use this instead of the engine's advanceTo
   * with homeVehicles "next_trip": while orders wait, every vehicle that gets
   * home on the way is offered them and leaves again at that instant. With
   * "stay" it is exactly the engine's advanceTo.
   */
  advanceTo(targetTime: number): OrchestratedAdvanceResult {
    const simulationEvents = this.#advance(targetTime);
    return Object.freeze({
      simulationEvents,
      departures: this.#takeDepartures(),
      unassignedOrders: this.getUnassignedOrders(),
    });
  }

  /**
   * No further events will come (M11): the simulation ends as soon as nobody
   * is on the road. Vehicles that get home until then may still leave again.
   */
  close(): readonly SimulationEvent[] {
    return this.#engine.close();
  }

  handle(event: OperationalEvent): OrchestratedEventResult {
    this.#returns = [];
    const processing = this.#processor.process(event);
    if (processing.status !== "applied") {
      return this.#result(processing, null);
    }

    if (event.type === "order_created") {
      return this.#result(processing, this.#handleNewOrder(event.orderId));
    }

    if (event.type === "order_cancelled") {
      return this.#result(processing, this.#handleCancellation(event.orderId));
    }

    if (event.type === "vehicle_broken_down") {
      return this.#result(processing, this.#handleBreakdown(event.vehicleId));
    }

    if (event.type === "vehicle_available") {
      return this.#result(processing, this.#handleAvailable(event.vehicleId));
    }

    const identification = processing.identification;
    if (!identification.ok) {
      return this.#result(processing, {
        status: "failed",
        reason: "IDENTIFICATION_FAILED",
        detail: identification.detail,
      });
    }

    const plan = planRouteRepairs({
      snapshot: processing.snapshot,
      graph: this.#graph,
      affectedRoutes:
        identification.kind === "order_created"
          ? []
          : identification.affectedRoutes,
      orders: this.#processor.getOrders(),
      vehicles: this.#vehicles,
      ...(event.type === "road_reopened"
        ? { reopenedEdgeId: event.edgeId }
        : {}),
    });

    if (!plan.ok) {
      return this.#result(processing, {
        status: "failed",
        reason: "PLANNING_FAILED",
        detail: plan.detail,
      });
    }

    const simulationEvents: SimulationEvent[] = [];
    const outcomes: VehicleRepairOutcome[] = [];

    // Plans are sorted by vehicleId, so commits run in that order.
    for (const vehiclePlan of plan.plans) {
      const base = {
        vehicleId: vehiclePlan.vehicleId,
        routeId: vehiclePlan.routeId,
      };

      switch (vehiclePlan.kind) {
        case "unchanged":
          outcomes.push({ ...base, kind: "unchanged", reason: vehiclePlan.reason });
          break;

        case "unrepairable":
          outcomes.push({
            ...base,
            kind: "unrepairable",
            reason: vehiclePlan.reason,
            legIndexes: vehiclePlan.legIndexes,
            detail: vehiclePlan.detail,
          });
          break;

        case "repaired": {
          const committed = this.#engine.replaceCommittedRoute({
            vehicleId: vehiclePlan.vehicleId,
            expectedSimTime: vehiclePlan.expectedSimTime,
            expectedRoute: vehiclePlan.expectedRoute,
            expectedVehicleState: vehiclePlan.expectedVehicleState,
            newRoute: vehiclePlan.route,
          });

          if (!committed.ok) {
            outcomes.push({
              ...base,
              kind: "commit_rejected",
              reason: committed.reason,
              detail: committed.detail,
            });
            break;
          }

          simulationEvents.push(...committed.events);
          outcomes.push({
            ...base,
            kind: "repaired",
            fromVersion: vehiclePlan.fromVersion,
            toVersion: vehiclePlan.toVersion,
            legIndexes: vehiclePlan.legIndexes,
          });
          break;
        }
      }
    }

    // A reopening can let a waiting vehicle continue on its unchanged route.
    if (event.type === "road_reopened") {
      const retried = this.#engine.retryBlockedVehicles();
      simulationEvents.push(...retried);

      const resumed = new Set(
        retried.flatMap((simEvent) =>
          simEvent.type === "vehicle.unblocked" ? [simEvent.vehicleId] : [],
        ),
      );
      for (const [index, outcome] of outcomes.entries()) {
        if (outcome.kind === "unchanged" && resumed.has(outcome.vehicleId)) {
          outcomes[index] = {
            vehicleId: outcome.vehicleId,
            routeId: outcome.routeId,
            kind: "resumed",
          };
        }
      }
    }

    const assignments: AssignmentOutcome[] = [];
    const fallbacks = this.#runFallbacks(
      outcomes,
      event.type === "road_reopened",
      simulationEvents,
      assignments,
    );
    this.#insertionPass(simulationEvents, assignments);

    const invariants = this.#checkInvariants();

    return this.#result(processing, {
      status: "completed",
      outcomes: Object.freeze(outcomes.map((outcome) => Object.freeze(outcome))),
      fallbacks,
      unreachableOrders: this.getUnreachableOrders(),
      assignments: Object.freeze(assignments.map((a) => Object.freeze(a))),
      unassignedOrders: this.getUnassignedOrders(),
      invariants,
      simulationEvents: Object.freeze(simulationEvents),
    });
  }

  /**
   * Mode B for the vehicles that need it: localized repair failed, or (after
   * a reopening) the vehicle holds UNREACHABLE orders. Runs on a fresh
   * snapshot, after the M4 commits, in vehicleId order.
   */
  #runFallbacks(
    outcomes: readonly VehicleRepairOutcome[],
    reopened: boolean,
    simulationEvents: SimulationEvent[],
    assignments: AssignmentOutcome[],
  ): readonly FallbackOutcome[] {
    const candidates = new Set<string>();
    for (const outcome of outcomes) {
      if (outcome.kind === "unrepairable" || outcome.kind === "commit_rejected") {
        candidates.add(outcome.vehicleId);
      }
    }
    if (reopened) {
      for (const vehicleId of this.#held.values()) {
        candidates.add(vehicleId);
      }
    }

    const results: FallbackOutcome[] = [];
    for (const vehicleId of [...candidates].sort()) {
      const snapshot = this.#engine.getRouteProgressSnapshot();
      const routeId =
        snapshot.routes.find((r) => r.vehicleId === vehicleId)?.routeId ?? "";
      const heldOrderIds = [...this.#held.entries()]
        .filter(([, holder]) => holder === vehicleId)
        .map(([orderId]) => orderId);

      const planned = planFallback({
        snapshot,
        graph: this.#graph,
        orders: this.#processor.getOrders(),
        vehicles: this.#vehicles,
        vehicleId,
        heldOrderIds,
        excludedOrderIds: this.#cancelledOrderIds(),
      });

      if (!planned.ok) {
        results.push({
          vehicleId,
          routeId,
          kind: "failed",
          reason: "INCONSISTENT_INPUT",
          detail: planned.detail,
        });
        continue;
      }

      const plan = planned.plan;
      if (plan.kind === "unchanged") {
        continue;
      }
      if (plan.kind === "failed") {
        results.push({
          vehicleId,
          routeId,
          kind: "failed",
          reason: plan.reason,
          detail: plan.detail,
        });
        continue;
      }

      const committed = this.#engine.replaceCommittedPlan({
        vehicleId,
        expectedSimTime: plan.expectedSimTime,
        expectedRoute: plan.expectedRoute,
        expectedVehicleState: plan.expectedVehicleState,
        newRoute: plan.route,
        cancelledOrderIds: plan.removed,
      });
      if (!committed.ok) {
        results.push({
          vehicleId,
          routeId,
          kind: "failed",
          reason: committed.reason,
          detail: committed.detail,
        });
        continue;
      }

      for (const orderId of plan.reinserted) {
        this.#held.delete(orderId);
      }
      for (const orderId of plan.dropped) {
        this.#held.set(orderId, vehicleId); // T1 drop
      }
      simulationEvents.push(...committed.events);
      this.#releaseDropped(plan.dropped, vehicleId, assignments);
      results.push({
        vehicleId,
        routeId,
        kind: "replanned",
        fromVersion: plan.fromVersion,
        toVersion: plan.toVersion,
        sequence: plan.sequence,
        dropped: plan.dropped,
        reinserted: plan.reinserted,
        evaluations: plan.evaluations,
        limitReached: plan.limitReached,
      });
    }

    return Object.freeze(results.map((result) => Object.freeze(result)));
  }

  /**
   * M7.4: removes a cancelled order from the pool, then removes its stop
   * (splice or re-plan) or makes the engine skip it on arrival.
   */
  #handleCancellation(orderId: string): RepairReport {
    const simulationEvents: SimulationEvent[] = [];
    const assignments: AssignmentOutcome[] = [];
    // M8.1: the held set changes only after the engine accepted the
    // cancellation, so a refusal leaves both sides unchanged.
    const wasHeld = this.#held.has(orderId);
    const snapshot = this.#engine.getRouteProgressSnapshot();

    const planned = planCancellationRepair({
      snapshot,
      graph: this.#graph,
      orders: this.#processor.getOrders(),
      vehicles: this.#vehicles,
      orderId,
      cancelledOrderIds: this.#cancelledOrderIds(),
      heldOrders: this.#held,
    });

    let cancellation: CancellationOutcome;
    if (!planned.ok) {
      cancellation = { orderId, kind: "failed", reason: planned.reason, detail: planned.detail };
    } else {
      const plan = planned.plan;
      switch (plan.kind) {
        case "off_route": {
          // One engine operation: unassigned or held -> cancelled. An order
          // whose registration the engine refused (a bug guard) has no entry.
          const registered = this.#engine
            .getOrderAssignments()
            .some((entry) => entry.orderId === orderId);
          const result = registered ? this.#engine.cancelOrder(orderId) : null;
          if (result === null || result.ok) {
            this.#held.delete(orderId);
            this.#unassigned.delete(orderId);
            cancellation = { orderId, kind: "off_route", removedFromPool: wasHeld };
          } else {
            cancellation = { orderId, kind: "failed", reason: result.reason, detail: result.detail };
          }
          break;
        }

        case "spliced": {
          const committed = this.#engine.replaceCommittedPlan({
            vehicleId: plan.vehicleId,
            expectedSimTime: plan.expectedSimTime,
            expectedRoute: plan.expectedRoute,
            expectedVehicleState: plan.expectedVehicleState,
            newRoute: plan.route,
            cancelledOrderIds: [orderId],
          });
          if (committed.ok) {
            simulationEvents.push(...committed.events);
            cancellation = {
              orderId,
              vehicleId: plan.vehicleId,
              routeId: plan.routeId,
              kind: "spliced",
              legIndex: plan.legIndex,
              fromVersion: plan.fromVersion,
              toVersion: plan.toVersion,
            };
          } else {
            cancellation = this.#skipAfterRejectedCommit(orderId, plan, committed.detail);
          }
          break;
        }

        case "replanned": {
          const f = plan.fallback;
          const committed = this.#engine.replaceCommittedPlan({
            vehicleId: f.vehicleId,
            expectedSimTime: f.expectedSimTime,
            expectedRoute: f.expectedRoute,
            expectedVehicleState: f.expectedVehicleState,
            newRoute: f.route,
            cancelledOrderIds: f.removed,
          });
          if (committed.ok) {
            simulationEvents.push(...committed.events);
            for (const id of f.reinserted) {
              this.#held.delete(id);
            }
            for (const id of f.dropped) {
              this.#held.set(id, f.vehicleId); // T1 drop
            }
            this.#releaseDropped(f.dropped, f.vehicleId, assignments);
            cancellation = {
              orderId,
              vehicleId: plan.vehicleId,
              routeId: plan.routeId,
              kind: "replanned",
              legIndex: plan.legIndex,
              reason: plan.reason,
              fromVersion: f.fromVersion,
              toVersion: f.toVersion,
              sequence: f.sequence,
              dropped: f.dropped,
              reinserted: f.reinserted,
              removed: f.removed,
            };
          } else {
            cancellation = this.#skipAfterRejectedCommit(orderId, plan, committed.detail);
          }
          break;
        }

        case "skip": {
          const skipped = this.#engine.cancelStopService(plan.request);
          cancellation = skipped.ok
            ? {
                orderId,
                vehicleId: plan.vehicleId,
                routeId: plan.routeId,
                kind: "skipped",
                legIndex: plan.legIndex,
                reason: plan.reason,
                detail: plan.detail,
              }
            : { orderId, kind: "failed", reason: skipped.reason, detail: skipped.detail };
          break;
        }
      }
    }

    // A cancellation can free capacity: retry the pool.
    this.#insertionPass(simulationEvents, assignments);

    return {
      status: "cancellation",
      cancellation: Object.freeze(cancellation),
      unreachableOrders: this.getUnreachableOrders(),
      assignments: Object.freeze(assignments.map((a) => Object.freeze(a))),
      unassignedOrders: this.getUnassignedOrders(),
      invariants: this.#checkInvariants(),
      simulationEvents: Object.freeze(simulationEvents),
    };
  }

  /**
   * M10: registers the order with the engine, adds it to the unassigned pool
   * and runs the insertion pass.
   */
  #handleNewOrder(orderId: string): RepairReport {
    const simulationEvents: SimulationEvent[] = [];
    const assignments: AssignmentOutcome[] = [];

    const registered = this.#engine.registerOrder(orderId);
    if (registered.ok) {
      this.#unassigned.add(orderId);
      this.#insertionPass(simulationEvents, assignments);
    }

    return {
      status: "new_order",
      newOrder: Object.freeze(
        registered.ok
          ? newOrderOutcome(orderId, assignments)
          : { orderId, kind: "failed", reason: registered.reason, detail: registered.detail },
      ),
      unreachableOrders: this.getUnreachableOrders(),
      assignments: Object.freeze(assignments.map((a) => Object.freeze(a))),
      unassignedOrders: this.getUnassignedOrders(),
      invariants: this.#checkInvariants(),
      simulationEvents: Object.freeze(simulationEvents),
    };
  }

  /**
   * M9: stops the vehicle in the engine and moves every order it had not
   * served to the unassigned pool, then runs the insertion pass.
   */
  #handleBreakdown(vehicleId: string): RepairReport {
    const simulationEvents: SimulationEvent[] = [];
    const assignments: AssignmentOutcome[] = [];
    const breakdown = this.#stopVehicle(vehicleId, simulationEvents, assignments);
    this.#insertionPass(simulationEvents, assignments);

    return {
      status: "breakdown",
      breakdown: Object.freeze(breakdown),
      unreachableOrders: this.getUnreachableOrders(),
      assignments: Object.freeze(assignments.map((a) => Object.freeze(a))),
      unassignedOrders: this.getUnassignedOrders(),
      invariants: this.#checkInvariants(),
      simulationEvents: Object.freeze(simulationEvents),
    };
  }

  /**
   * M11: a repaired vehicle. On the road it joins the vehicles awaiting their
   * return, and the pass at the end of every event lets it continue.
   */
  #handleAvailable(vehicleId: string): RepairReport {
    const simulationEvents: SimulationEvent[] = [];
    const assignments: AssignmentOutcome[] = [];
    const state = this.#engine
      .getRouteProgressSnapshot()
      .vehicleStates.find((s) => s.vehicleId === vehicleId);

    let vehicleReturn: VehicleReturnOutcome | undefined;
    if (state === undefined || state.phase === "completed") {
      const reason = state === undefined ? "NO_ROUTE" : "ROUTE_COMPLETED";
      vehicleReturn = { vehicleId, kind: "at_depot", reason };
    } else {
      this.#awaitingReturn.add(vehicleId);
    }
    this.#insertionPass(simulationEvents, assignments);

    // Its own outcome belongs to this report, not to the delayed ones.
    vehicleReturn ??= this.#returns.find((r) => r.vehicleId === vehicleId);
    this.#returns = this.#returns.filter((r) => r.vehicleId !== vehicleId);
    vehicleReturn ??= {
      vehicleId,
      kind: "failed",
      reason: "INCONSISTENT_INPUT",
      detail: `Vehicle ${vehicleId} was not considered`,
    };

    return {
      status: "vehicle_return",
      vehicleReturn: Object.freeze(vehicleReturn),
      unreachableOrders: this.getUnreachableOrders(),
      assignments: Object.freeze(assignments.map((a) => Object.freeze(a))),
      unassignedOrders: this.getUnassignedOrders(),
      invariants: this.#checkInvariants(),
      simulationEvents: Object.freeze(simulationEvents),
    };
  }

  /**
   * M11: advances the engine. While orders wait and home vehicles may leave
   * again, it stops at every return to the depot and sends vehicles out before
   * time goes on. Nothing else can change on the way: the pool only grows when
   * an event is applied, and a vehicle on the road that could not take an order
   * then cannot take it later without an event either.
   */
  #advance(targetTime: number): readonly SimulationEvent[] {
    const events: SimulationEvent[] = [];
    while (this.#home === "next_trip" && this.#unassigned.size > 0) {
      const before = this.#engine.getState();
      if (before.status !== "running" || before.simTime >= targetTime) {
        break;
      }
      const passed = this.#engine.advanceTo(targetTime, { stopWhenVehicleReturns: true });
      events.push(...passed);
      if (!passed.some((event) => event.type === "vehicle.route_completed")) {
        break; // the target was reached, or nothing moves any more
      }
      this.#releaseHeldAtDepot(this.#departures);
      this.#dispatchPass([...this.#unassigned].sort(compareIds), events, this.#departures);
      events.push(...this.#engine.completeIfIdle());
    }
    events.push(...this.#engine.advanceTo(Math.max(targetTime, this.#engine.getState().simTime)));
    return Object.freeze(events);
  }

  /** What left between events; orders that still wait are not news. */
  #takeDepartures(): readonly AssignmentOutcome[] {
    const departures = this.#departures.filter((a) => a.kind !== "still_unassigned");
    this.#departures = [];
    return Object.freeze(departures.map((a) => Object.freeze(a)));
  }

  #result(
    processing: OperationalEventProcessingResult,
    repair: RepairReport | null,
  ): OrchestratedEventResult {
    return Object.freeze({
      processing,
      repair: repair === null ? null : Object.freeze(repair),
      departures: this.#takeDepartures(),
      delayedReturns: Object.freeze(this.#returns.map((r) => Object.freeze(r))),
    });
  }

  #stopVehicle(
    vehicleId: string,
    simulationEvents: SimulationEvent[],
    assignments: AssignmentOutcome[],
  ): BreakdownOutcome {
    const snapshot = this.#engine.getRouteProgressSnapshot();
    const route = snapshot.routes.find((r) => r.vehicleId === vehicleId);
    const state = snapshot.vehicleStates.find((s) => s.vehicleId === vehicleId);
    if (route === undefined || state === undefined) {
      return { vehicleId, kind: "not_active", reason: "NO_ROUTE", releasedOrders: NO_ORDERS };
    }
    if (this.#awaitingReturn.delete(vehicleId)) {
      // Repaired, but it never got away: it is simply out of service again.
      return { vehicleId, kind: "not_active", reason: "NOT_BACK_YET", releasedOrders: NO_ORDERS };
    }

    if (state.phase === "completed") {
      const held = this.getUnreachableOrders()
        .filter((entry) => entry.vehicleId === vehicleId)
        .map((entry) => entry.orderId);
      const released = this.#releaseHeld(held, vehicleId, assignments);
      return { vehicleId, kind: "not_active", reason: "ROUTE_COMPLETED", releasedOrders: released };
    }

    // One engine operation; the pools follow only after it succeeded.
    const stopped = this.#engine.breakDownVehicle({
      vehicleId,
      expectedSimTime: snapshot.simTime,
      expectedRoute: route,
      expectedVehicleState: state,
      deferCompletion: true,
    });
    if (!stopped.ok) {
      return { vehicleId, kind: "failed", reason: stopped.reason, detail: stopped.detail };
    }
    simulationEvents.push(...stopped.events);
    for (const orderId of stopped.releasedOrderIds) {
      this.#held.delete(orderId);
      this.#unassigned.add(orderId);
      assignments.push({ orderId, kind: "released", fromVehicleId: vehicleId });
    }
    return {
      vehicleId,
      kind: "stopped",
      routeId: route.routeId,
      legIndex: state.legIndex,
      edgeId: state.currentEdgeId,
      nodeId: state.currentNodeId,
      releasedOrders: stopped.releasedOrderIds,
    };
  }

  /**
   * A planned replacement was refused by the engine (a bug guard: nothing
   * advances between planning and committing). The cancellation is still
   * honoured by skipping the stop on arrival.
   */
  #skipAfterRejectedCommit(
    orderId: string,
    plan: { readonly vehicleId: string; readonly routeId: string; readonly legIndex: number },
    detail: string,
  ): CancellationOutcome {
    const snapshot = this.#engine.getRouteProgressSnapshot();
    const index = snapshot.vehicleStates.findIndex((s) => s.vehicleId === plan.vehicleId);
    const route = snapshot.routes[index];
    const state = snapshot.vehicleStates[index];
    if (route === undefined || state === undefined) {
      return { orderId, kind: "failed", reason: "UNKNOWN_VEHICLE", detail };
    }
    const skipped = this.#engine.cancelStopService({
      vehicleId: plan.vehicleId,
      orderId,
      expectedSimTime: snapshot.simTime,
      expectedRoute: route,
      expectedVehicleState: state,
    });
    return skipped.ok
      ? {
          orderId,
          vehicleId: plan.vehicleId,
          routeId: plan.routeId,
          kind: "skipped",
          legIndex: plan.legIndex,
          reason: "COMMIT_REJECTED",
          detail,
        }
      : { orderId, kind: "failed", reason: skipped.reason, detail: `${detail}; ${skipped.detail}` };
  }

  /** T2 release for orders just dropped by `vehicleId` (policy "reassign" only). */
  #releaseDropped(
    dropped: readonly string[],
    vehicleId: string,
    assignments: AssignmentOutcome[],
  ): void {
    if (this.#policy === "reassign") {
      this.#releaseHeld(dropped, vehicleId, assignments);
    }
  }

  /**
   * T2: one engine releaseOrder per held order, on a fresh snapshot; the order
   * moves from the held set to the pool only when the engine accepted it.
   * Returns the orders that were released.
   */
  #releaseHeld(
    orderIds: readonly string[],
    vehicleId: string,
    assignments: AssignmentOutcome[],
  ): readonly string[] {
    const accepted: string[] = [];
    for (const orderId of orderIds) {
      const snapshot = this.#engine.getRouteProgressSnapshot();
      const route = snapshot.routes.find((r) => r.vehicleId === vehicleId);
      const state = snapshot.vehicleStates.find((st) => st.vehicleId === vehicleId);
      if (route === undefined || state === undefined) {
        assignments.push({ orderId, kind: "release_refused", vehicleId, reason: "UNKNOWN_VEHICLE", detail: `No route for ${vehicleId}` });
        continue;
      }
      const released = this.#engine.releaseOrder({
        vehicleId,
        orderId,
        expectedSimTime: snapshot.simTime,
        expectedRoute: route,
        expectedVehicleState: state,
      });
      if (!released.ok) {
        assignments.push({ orderId, kind: "release_refused", vehicleId, reason: released.reason, detail: released.detail });
        continue;
      }
      this.#held.delete(orderId);
      this.#unassigned.add(orderId);
      assignments.push({ orderId, kind: "released", fromVehicleId: vehicleId });
      accepted.push(orderId);
    }
    return Object.freeze(accepted);
  }

  /**
   * T3 for every pool order (ascending ID), each planned on a fresh snapshot
   * after the previous one was committed: mode C, else mode B. A refused
   * commit leaves the order in the pool. What no vehicle on the road can take
   * is offered to repaired vehicles (M11), then to the vehicles at the depot,
   * if the policies allow it (M10, M11).
   */
  #insertionPass(simulationEvents: SimulationEvent[], assignments: AssignmentOutcome[]): void {
    if (this.#home === "next_trip") {
      this.#releaseHeldAtDepot(assignments);
    }
    const mayLeave = this.#reserve === "dispatch" || this.#home === "next_trip";
    const later = mayLeave || this.#awaitingReturn.size > 0;
    let waiting: readonly string[] = [];
    for (const orderId of [...this.#unassigned].sort(compareIds)) {
      const input = {
        snapshot: this.#engine.getRouteProgressSnapshot(),
        graph: this.#graph,
        orders: this.#processor.getOrders(),
        vehicles: this.#vehicles,
        assignments: this.#engine.getOrderAssignments(),
        orderId,
      };
      const c = planInsertion(input);
      if (!c.ok) {
        assignments.push({ orderId, kind: "insert_failed", reason: c.reason, detail: c.detail });
        continue;
      }
      let plan:
        | { mode: "C" | "B"; vehicleId: string; routeId: string; fromVersion: number; toVersion: number; delta: number;
            expectedSimTime: number; expectedRoute: Parameters<SimulationEngine["replaceCommittedPlan"]>[0]["expectedRoute"];
            expectedVehicleState: Parameters<SimulationEngine["replaceCommittedPlan"]>[0]["expectedVehicleState"];
            route: Parameters<SimulationEngine["replaceCommittedPlan"]>[0]["newRoute"] }
        | null = null;
      if (c.plan.kind === "inserted") {
        plan = { ...c.plan, mode: "C" };
      } else {
        const b = planInsertionModeB(input);
        if (!b.ok) {
          assignments.push({ orderId, kind: "insert_failed", reason: b.reason, detail: b.detail });
          continue;
        }
        if (b.plan.kind === "replanned") {
          plan = { ...b.plan, mode: "B" };
        }
      }
      if (plan === null) {
        if (later) {
          waiting = [...waiting, orderId];
        } else {
          assignments.push({ orderId, kind: "still_unassigned" });
        }
        continue;
      }
      const committed = this.#engine.replaceCommittedPlan({
        vehicleId: plan.vehicleId,
        expectedSimTime: plan.expectedSimTime,
        expectedRoute: plan.expectedRoute,
        expectedVehicleState: plan.expectedVehicleState,
        newRoute: plan.route,
      });
      if (!committed.ok) {
        assignments.push({ orderId, kind: "insert_failed", reason: committed.reason, detail: committed.detail });
        continue;
      }
      this.#unassigned.delete(orderId);
      simulationEvents.push(...committed.events);
      assignments.push({
        orderId,
        kind: "inserted",
        mode: plan.mode,
        vehicleId: plan.vehicleId,
        routeId: plan.routeId,
        fromVersion: plan.fromVersion,
        toVersion: plan.toVersion,
        delta: plan.delta,
      });
    }
    for (const vehicleId of [...this.#awaitingReturn].sort(compareIds)) {
      waiting = this.#returnVehicle(vehicleId, waiting, simulationEvents, assignments);
    }
    if (mayLeave) {
      this.#dispatchPass(waiting, simulationEvents, assignments);
    } else if (later) {
      for (const orderId of waiting) {
        assignments.push({ orderId, kind: "still_unassigned" });
      }
    }
    // Breakdowns and dispatches leave this to the end of the pass: only now is
    // it known whether any vehicle is still on the road (M10).
    simulationEvents.push(...this.#engine.completeIfIdle());
  }

  /**
   * M11: lets one repaired vehicle continue with what fits of the waiting
   * orders, in one engine operation. Returns the orders that still wait. A
   * vehicle that cannot get home, or was refused, keeps awaiting its return.
   */
  #returnVehicle(
    vehicleId: string,
    waiting: readonly string[],
    simulationEvents: SimulationEvent[],
    assignments: AssignmentOutcome[],
  ): readonly string[] {
    if (this.#engine.getState().status !== "running") {
      this.#returns.push({ vehicleId, kind: "too_late" });
      return waiting;
    }
    const planned = planReturn({
      snapshot: this.#engine.getRouteProgressSnapshot(),
      graph: this.#graph,
      depotNodeId: this.#engine.getState().depotNodeId,
      orders: this.#processor.getOrders(),
      vehicles: this.#vehicles,
      vehicleId,
      waitingOrderIds: waiting,
    });
    if (!planned.ok) {
      this.#returns.push({ vehicleId, kind: "failed", reason: planned.reason, detail: planned.detail });
      return waiting;
    }
    const plan = planned.plan;
    if (plan.kind === "no_way_home") {
      this.#returns.push({ vehicleId, kind: "waiting_for_road", nodeId: plan.nodeId });
      return waiting;
    }

    const returned = this.#engine.returnToService({
      vehicleId,
      expectedSimTime: plan.expectedSimTime,
      expectedRoute: plan.expectedRoute,
      expectedVehicleState: plan.expectedVehicleState,
      newRoute: plan.route,
    });
    if (!returned.ok) {
      this.#returns.push({ vehicleId, kind: "failed", reason: returned.reason, detail: returned.detail });
      return waiting;
    }
    this.#awaitingReturn.delete(vehicleId);
    simulationEvents.push(...returned.events);
    for (const orderId of plan.sequence) {
      this.#unassigned.delete(orderId);
      assignments.push({ orderId, kind: "taken_on_return", vehicleId, routeId: plan.route.routeId });
    }
    this.#returns.push({
      vehicleId,
      kind: "resumed",
      routeId: plan.route.routeId,
      fromVersion: plan.expectedRoute.version,
      toVersion: plan.route.version,
      edgeId: plan.expectedVehicleState.currentEdgeId,
      nodeId: plan.expectedVehicleState.currentNodeId,
      takenOrders: plan.sequence,
    });
    const taken = new Set(plan.sequence);
    return waiting.filter((orderId) => !taken.has(orderId));
  }

  /**
   * M11: a vehicle that is home gives back the orders it could not reach. This
   * has to happen before any vehicle leaves again: a held order still counts
   * toward the load of the vehicle that holds it.
   */
  #releaseHeldAtDepot(assignments: AssignmentOutcome[]): void {
    const home = new Set(
      this.#engine
        .getRouteProgressSnapshot()
        .vehicleStates.filter((s) => s.phase === "completed")
        .map((s) => s.vehicleId),
    );
    for (const { orderId, vehicleId } of this.getUnreachableOrders()) {
      if (home.has(vehicleId)) {
        this.#releaseHeld([orderId], vehicleId, assignments);
      }
    }
  }

  /**
   * Sends vehicles at the depot out for the given pool orders: parked ones
   * (M10) and home ones (M11), as the policies allow. One vehicle at a time on
   * a fresh snapshot, until none can take any of the rest. One engine
   * operation per vehicle; its orders leave the pool only if it succeeded.
   */
  #dispatchPass(
    orderIds: readonly string[],
    simulationEvents: SimulationEvent[],
    assignments: AssignmentOutcome[],
  ): void {
    let waiting = orderIds;
    while (waiting.length > 0) {
      const { status, depotNodeId } = this.#engine.getState();
      if (status !== "running") {
        break;
      }
      const planned = planDispatch({
        snapshot: this.#engine.getRouteProgressSnapshot(),
        graph: this.#graph,
        depotNodeId,
        orders: this.#processor.getOrders(),
        vehicles: this.getVehicles(),
        waitingOrderIds: waiting,
        candidates: { parked: this.#reserve === "dispatch", home: this.#home === "next_trip" },
      });
      if (!planned.ok) {
        for (const orderId of waiting) {
          assignments.push({ orderId, kind: "insert_failed", reason: planned.reason, detail: planned.detail });
        }
        waiting = [];
        break;
      }
      const plan = planned.plan;
      if (plan.kind === "none") {
        break;
      }

      const sent = this.#engine.dispatchVehicle({
        expectedSimTime: plan.expectedSimTime,
        route: plan.route,
        deferCompletion: true,
      });
      const taken = new Set(plan.sequence);
      waiting = waiting.filter((orderId) => !taken.has(orderId));
      if (!sent.ok) {
        for (const orderId of plan.sequence) {
          assignments.push({ orderId, kind: "insert_failed", reason: sent.reason, detail: sent.detail });
        }
        break;
      }
      simulationEvents.push(...sent.events);
      for (const orderId of plan.sequence) {
        this.#unassigned.delete(orderId);
        assignments.push({
          orderId,
          kind: "dispatched",
          vehicleId: plan.vehicleId,
          routeId: plan.route.routeId,
        });
      }
    }
    for (const orderId of waiting) {
      assignments.push({ orderId, kind: "still_unassigned" });
    }
  }

  #cancelledOrderIds(): readonly string[] {
    return this.#processor
      .getOrders()
      .filter((order) => order.status === "cancelled")
      .map((order) => order.id);
  }

  #checkInvariants(): FleetInvariantReport {
    return checkFleetInvariants({
      snapshot: this.#engine.getRouteProgressSnapshot(),
      graph: this.#graph,
      orders: this.#processor.getOrders(),
      vehicles: this.#vehicles,
      heldOrders: this.#held,
      unassignedOrders: this.#unassigned,
      deliveries: this.#engine.getState().deliveries,
      assignments: this.#engine.getOrderAssignments(),
      brokenDownVehicleIds: new Set(
        this.getVehicles()
          .filter((vehicle) => vehicle.status === "broken_down")
          .map((vehicle) => vehicle.id),
      ),
    });
  }
}

const NO_ORDERS: readonly string[] = Object.freeze([]);

/** Where the insertion pass put the new order. */
function newOrderOutcome(orderId: string, assignments: readonly AssignmentOutcome[]): NewOrderOutcome {
  for (const outcome of assignments) {
    if (
      outcome.orderId === orderId &&
      (outcome.kind === "inserted" ||
        outcome.kind === "dispatched" ||
        outcome.kind === "taken_on_return")
    ) {
      return {
        orderId,
        kind: "assigned",
        vehicleId: outcome.vehicleId,
        dispatched: outcome.kind === "dispatched",
      };
    }
  }
  return { orderId, kind: "waiting" };
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
