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

export type RepairReport =
  | {
      readonly status: "completed";
      /** One outcome per vehicle, sorted by vehicleId. */
      readonly outcomes: readonly VehicleRepairOutcome[];
      /** Engine events emitted by commits and retries, in order. */
      readonly simulationEvents: readonly SimulationEvent[];
    }
  | {
      /** order_created: registered by M3, insertion deferred. */
      readonly status: "skipped";
      readonly reason: "ORDER_INSERTION_DEFERRED";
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

    return freezeResult(processing, {
      status: "completed",
      outcomes: Object.freeze(outcomes.map((outcome) => Object.freeze(outcome))),
      simulationEvents: Object.freeze(simulationEvents),
    });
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
