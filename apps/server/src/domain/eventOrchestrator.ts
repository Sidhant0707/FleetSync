import { planFallback } from "./fallbackPlanner.js";
import {
  checkFleetInvariants,
  type FleetInvariantReport,
} from "./fleetInvariants.js";
import type { OperationalEvent } from "./operationalEvents.js";
import {
  OperationalEventProcessor,
  type OperationalEventProcessingResult,
} from "./operationalEventProcessor.js";
import type { RoadGraph } from "./RoadGraph.js";
import {
  planRouteRepairs,
  type UnchangedReason,
} from "./routeRepair.js";
import type {
  RouteReplacementFailureReason,
  SimulationEngine,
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
 * engine. The M3 processor is not modified: used on its own it keeps its
 * documented behaviour.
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
 * order_created is processed (the order is registered) but not inserted into
 * any route: insertion is deferred to a later decision.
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
 * After every applied event the whole committed plan is checked with
 * checkFleetInvariants and the report is returned with the outcomes.
 */

export interface OperationalEventOrchestratorOptions {
  readonly engine: SimulationEngine;
  /** The same RoadGraph instance the engine was built with. */
  readonly graph: RoadGraph;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
}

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
      /** Fleet-wide hard-constraint check after this event. */
      readonly invariants: FleetInvariantReport;
      /** Engine events emitted by commits and retries, in order. */
      readonly simulationEvents: readonly SimulationEvent[];
    }
  | {
      /**
       * order_created: registered by M3, insertion deferred.
       * order_cancelled: marked cancelled by the processor; removing or
       * skipping the stop is not wired into the orchestrator yet (M7.4).
       */
      readonly status: "skipped";
      readonly reason: "ORDER_INSERTION_DEFERRED" | "CANCELLATION_REPAIR_DEFERRED";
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
}

export class OperationalEventOrchestrator {
  readonly #engine: SimulationEngine;
  readonly #graph: RoadGraph;
  readonly #vehicles: readonly Vehicle[];
  readonly #processor: OperationalEventProcessor;
  /** UNREACHABLE pool: orderId -> vehicle still carrying it. */
  readonly #held = new Map<string, string>();

  constructor(options: OperationalEventOrchestratorOptions) {
    if (options.engine.closedEdgePolicy !== "block") {
      throw new Error(
        `Route repair requires an engine with closedEdgePolicy "block", got "${options.engine.closedEdgePolicy}"`,
      );
    }

    this.#engine = options.engine;
    this.#graph = options.graph;
    this.#vehicles = Object.freeze([...options.vehicles]);
    this.#processor = new OperationalEventProcessor(options);
  }

  /** The UNREACHABLE pool, sorted by orderId. */
  getUnreachableOrders(): readonly UnreachableOrder[] {
    return Object.freeze(
      [...this.#held.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([orderId, vehicleId]) => Object.freeze({ orderId, vehicleId })),
    );
  }

  /** Orders known to the underlying M3 processor (see its getOrders). */
  getOrders(): readonly Order[] {
    return this.#processor.getOrders();
  }

  handle(event: OperationalEvent): OrchestratedEventResult {
    const processing = this.#processor.process(event);
    if (processing.status !== "applied") {
      return freezeResult(processing, null);
    }

    if (event.type === "order_created") {
      return freezeResult(processing, {
        status: "skipped",
        reason: "ORDER_INSERTION_DEFERRED",
      });
    }

    if (event.type === "order_cancelled") {
      return freezeResult(processing, {
        status: "skipped",
        reason: "CANCELLATION_REPAIR_DEFERRED",
      });
    }

    const identification = processing.identification;
    if (!identification.ok) {
      return freezeResult(processing, {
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
      return freezeResult(processing, {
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

    const fallbacks = this.#runFallbacks(
      outcomes,
      event.type === "road_reopened",
      simulationEvents,
    );

    const invariants = checkFleetInvariants({
      snapshot: this.#engine.getRouteProgressSnapshot(),
      graph: this.#graph,
      orders: this.#processor.getOrders(),
      vehicles: this.#vehicles,
      heldOrders: this.#held,
    });

    return freezeResult(processing, {
      status: "completed",
      outcomes: Object.freeze(outcomes.map((outcome) => Object.freeze(outcome))),
      fallbacks,
      unreachableOrders: this.getUnreachableOrders(),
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
        this.#held.set(orderId, vehicleId);
      }
      simulationEvents.push(...committed.events);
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
}

function freezeResult(
  processing: OperationalEventProcessingResult,
  repair: RepairReport | null,
): OrchestratedEventResult {
  return Object.freeze({
    processing,
    repair: repair === null ? null : Object.freeze(repair),
  });
}
