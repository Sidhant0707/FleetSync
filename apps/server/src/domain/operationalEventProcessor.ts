import {
  identifyAffectedEntities,
  type AffectedEntityResult,
} from "./affectedEntities.js";
import {
  validateOperationalEvent,
  type OperationalEvent,
  type OperationalEventContext,
  type OperationalEventRejectionReason,
  type OperationalEventValidationResult,
} from "./operationalEvents.js";
import { withDerivedStatuses } from "./orderStatus.js";
import type { RoadGraph } from "./RoadGraph.js";
import type {
  RouteProgressSnapshot,
  SimulationEngine,
  SimulationStatus,
} from "./simulation.js";
import type { SimulationEvent } from "./simulationEvents.js";
import type { Order, Vehicle } from "./types.js";

/**
 * Operational event processing: the integration of
 *
 *   Operational Event Validation (M1) -> Simulation Engine
 *     -> Affected-Entity Identification (M2)
 *
 * This module coordinates existing pieces. It adds no routing, repair,
 * reassignment, re-expansion or optimisation: it only decides WHEN each
 * existing step runs relative to simulation time.
 *
 * Sequence for one event
 * ----------------------
 *   0. Gate: run the Milestone 1 validation against the current state. A
 *      rejection returns immediately; the engine is not advanced and nothing
 *      is mutated. Order statuses are derived from the engine's current
 *      snapshot (M7.0, see "Order status" below). Advancing the engine can
 *      only move an order towards `delivered`, so the gate can pass an event
 *      that step 4 then rejects (for example cancelling an order the vehicle
 *      serves before the event time); that rejection is reported like any
 *      other and changes nothing but simulation time.
 *   1. Advance the engine to the event's effective time (`advanceTo`).
 *   2. Every transition due at that instant is settled. The engine settles
 *      after each step it takes, so this needs no extra call; the state is at
 *      rest when `advanceTo` returns. A vehicle that reached a node exactly at
 *      the event time has therefore already entered its next edge.
 *   3. Capture ONE `RouteProgressSnapshot`: committed routes, vehicle states
 *      and simulation time read together.
 *   4. Validate again, now at the settled instant, and apply. A no-op event is
 *      skipped (the graph is untouched). Otherwise the existing RoadGraph
 *      mutation runs, or the registry is updated: `order_created` adds the
 *      order, `order_cancelled` and `vehicle_broken_down` mark the order or
 *      vehicle.
 *   5. `identifyAffectedEntities` runs on the snapshot from step 3. Routes are
 *      never re-expanded, so a path changed by the graph mutation of step 4
 *      cannot leak into the answer.
 *
 * Events with the same effective time are processed in call order. The second
 * call advances by zero and captures the same settled instant, but sees the
 * graph as the first event left it. Choosing that order is the caller's job.
 *
 * Event time
 * ----------
 * The engine is only ever advanced forward, by `advanceBy`. If it cannot reach
 * the effective time the result is `time_not_reached` and the event is NOT
 * applied. Two causes exist today:
 *   - the simulation completed first. The engine's clock stops at the
 *     makespan, so an event after it cannot be placed in simulation time;
 *   - the engine stalled. A vehicle that enters a closed edge gets an infinite
 *     duration and the engine stops advancing (see "Known limitation").
 * Time is compared exactly, with no tolerance. `advanceTo` assigns the clock
 * the requested instant when the engine reaches it, so a reachable effective
 * time, including a fractional one such as 0.9, always matches. A mismatch
 * therefore means completion or a stall, never rounding, and an event is never
 * processed at a slightly wrong instant. Transition instants inside the engine
 * are still floating-point sums, so an event meant to coincide with an arrival
 * whose edge durations are not exact binary fractions may fall an ulp on either
 * side of it.
 *
 * Known limitation (resolved by a later milestone)
 * ------------------------------------------------
 * Applying `road_closed` mutates the shared RoadGraph. If a route's modifiable
 * suffix contains that edge, the route is reported INVALIDATED but is NOT
 * repaired here. The engine still holds it, and when the vehicle reaches the
 * closed edge it enters it with an infinite duration and the engine stops
 * advancing. Until localized repair exists, do not advance past that point.
 * An edge already in flight is unaffected: its duration was locked at entry.
 *
 * Ownership
 * ---------
 * The processor owns the operational registry the validator needs: orders,
 * vehicles and the IDs of processed events. `order_created` adds a `pending`
 * order to that registry only; giving it to the engine and to a vehicle is the
 * orchestrator's job (M10). `order_cancelled` (M7.2) marks the order `cancelled` in the
 * registry only: the processor does not touch any route, so an assigned order
 * is still on its vehicle's route afterwards. Removing it, or skipping its
 * service, is the orchestrator's job (M7.4). Cancelling an order whose stop
 * the vehicle is servicing at the instant is rejected as ORDER_IN_SERVICE
 * (checked at the gate and again at step 4 against the snapshot).
 * `vehicle_broken_down` (M9) marks the vehicle `broken_down` in the registry
 * only, in the same way: stopping it in the engine and redistributing its
 * orders is the orchestrator's job. A second breakdown of the same vehicle is
 * therefore a no-op, until `vehicle_available` (M11) sets it back to `idle`;
 * letting it continue in the engine is again the orchestrator's job. Rejected and time-not-reached events do not consume their
 * event ID.
 *
 * Order status (M7.0)
 * -------------------
 * The registry keeps the orders and the facts that do not come from the
 * engine (a cancellation; a status of `delivered` supplied at construction).
 * Every status the validator sees, and every status `getOrders` returns, is
 * DERIVED from the engine snapshot by `deriveOrderStatuses` (orderStatus.ts):
 * an order the engine has served is `delivered`, one on a committed route is
 * `assigned`. Nothing stores a second mutable copy of the status.
 *
 * Preconditions: `graph` is the same RoadGraph instance the engine was built
 * with, and `engine` has been started before `process` is called.
 */

export interface OperationalEventProcessorOptions {
  readonly engine: SimulationEngine;
  /** Must be the graph instance the engine executes against. */
  readonly graph: RoadGraph;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
  /**
   * How to bring the engine to an event's effective time (M11). Default: the
   * engine's `advanceTo`. The orchestrator passes its own, which may send
   * vehicles out again on the way.
   */
  readonly advance?: (targetTime: number) => readonly SimulationEvent[];
}

export type TimeNotReachedReason =
  | "SIMULATION_COMPLETED_BEFORE_EVENT"
  | "ENGINE_DID_NOT_REACH_EVENT_TIME";

interface ProcessingResultBase {
  readonly eventId: string;
  /**
   * Simulation events the engine emitted while this call advanced it. Empty
   * when the engine was not advanced.
   */
  readonly simulationEvents: readonly SimulationEvent[];
}

/** Validation failed. The graph and registry are unchanged. */
export interface RejectedResult extends ProcessingResultBase {
  readonly status: "rejected";
  readonly reason: OperationalEventRejectionReason;
  readonly detail: string;
}

/** The engine could not be placed at the effective time. Nothing was applied. */
export interface TimeNotReachedResult extends ProcessingResultBase {
  readonly status: "time_not_reached";
  readonly reason: TimeNotReachedReason;
  readonly effectiveTime: number;
  readonly simTime: number;
  readonly simulationStatus: SimulationStatus;
}

/** Valid but a no-op. Skipped: nothing was applied and nothing is affected. */
export interface NoOpResult extends ProcessingResultBase {
  readonly status: "no_op";
  readonly snapshot: RouteProgressSnapshot;
}

/**
 * The event was applied. `identification` is the Milestone 2 answer computed
 * from `snapshot`, which was captured before the event was applied. It can be a
 * structured failure; the event is applied regardless.
 */
export interface AppliedResult extends ProcessingResultBase {
  readonly status: "applied";
  readonly snapshot: RouteProgressSnapshot;
  readonly identification: AffectedEntityResult;
}

export type OperationalEventProcessingResult =
  | RejectedResult
  | TimeNotReachedResult
  | NoOpResult
  | AppliedResult;

export class OperationalEventProcessor {
  readonly #engine: SimulationEngine;
  readonly #graph: RoadGraph;
  readonly #orders = new Map<string, Order>();
  readonly #vehicles = new Map<string, Vehicle>();
  readonly #seenEventIds = new Set<string>();
  readonly #advance: (targetTime: number) => readonly SimulationEvent[];

  constructor(options: OperationalEventProcessorOptions) {
    this.#engine = options.engine;
    this.#advance = options.advance ?? ((targetTime) => options.engine.advanceTo(targetTime));
    this.#graph = options.graph;

    for (const order of options.orders) {
      if (this.#orders.has(order.id)) {
        throw new Error(`Duplicate order ID: ${order.id}`);
      }

      this.#orders.set(order.id, order);
    }

    for (const vehicle of options.vehicles) {
      if (this.#vehicles.has(vehicle.id)) {
        throw new Error(`Duplicate vehicle ID: ${vehicle.id}`);
      }

      this.#vehicles.set(vehicle.id, vehicle);
    }
  }

  /**
   * Orders known to the processor, in registration order: the orders supplied
   * at construction followed by any created through `order_created` events.
   *
   * Statuses are derived from the engine's current snapshot (M7.0): an order
   * the engine has served reads `delivered`, one on a committed route reads
   * `assigned`, a created order the engine was never given reads `pending`.
   * The UNREACHABLE pool is not known here; the orchestrator adds it.
   */
  getOrders(): readonly Order[] {
    return this.#ordersAt(this.#engine.getRouteProgressSnapshot());
  }

  /**
   * Vehicles known to the processor, in registration order. A vehicle with an
   * applied breakdown reads `broken_down` (M9), one repaired since then `idle`
   * (M11); every other status is the one supplied at construction.
   */
  getVehicles(): readonly Vehicle[] {
    return Object.freeze([...this.#vehicles.values()]);
  }

  process(event: OperationalEvent): OperationalEventProcessingResult {
    const before = this.#engine.getRouteProgressSnapshot();

    if (before.status === "not_started") {
      throw new Error(
        "Cannot process an operational event before the simulation has been started",
      );
    }

    // Step 0: gate. Nothing has been advanced or mutated yet.
    const gate = this.#validate(event, before);
    if (!gate.ok) {
      return rejected(event.id, gate, []);
    }

    // Steps 1 and 2: advance; the engine settles every due transition.
    const simulationEvents = this.#advance(event.effectiveTime);

    // Step 3: one consistent capture, strictly before the event is applied.
    const snapshot = this.#engine.getRouteProgressSnapshot();

    if (snapshot.simTime !== event.effectiveTime) {
      return Object.freeze({
        status: "time_not_reached",
        eventId: event.id,
        reason:
          snapshot.status === "completed"
            ? "SIMULATION_COMPLETED_BEFORE_EVENT"
            : "ENGINE_DID_NOT_REACH_EVENT_TIME",
        effectiveTime: event.effectiveTime,
        simTime: snapshot.simTime,
        simulationStatus: snapshot.status,
        simulationEvents,
      });
    }

    // Step 4: validate at the settled instant, then skip or apply.
    const decision = this.#validate(event, snapshot);
    if (!decision.ok) {
      return rejected(event.id, decision, simulationEvents);
    }

    this.#seenEventIds.add(event.id);

    if (decision.noOp) {
      return Object.freeze({
        status: "no_op",
        eventId: event.id,
        snapshot,
        simulationEvents,
      });
    }

    switch (event.type) {
      case "road_closed":
        this.#graph.closeEdge(event.edgeId);
        break;
      case "road_reopened":
        this.#graph.reopenEdge(event.edgeId);
        break;
      case "travel_time_changed":
        this.#graph.setTravelTimeMultiplier(event.edgeId, event.multiplier);
        break;
      case "order_created":
        this.#orders.set(
          event.orderId,
          Object.freeze({
            id: event.orderId,
            nodeId: event.nodeId,
            demand: event.demand,
            ...(event.window === undefined ? {} : { window: Object.freeze({ ...event.window }) }),
            status: "pending",
          }),
        );
        break;
      case "order_cancelled": {
        const order = this.#orders.get(event.orderId);
        if (order !== undefined) {
          this.#orders.set(
            event.orderId,
            Object.freeze({ ...order, status: "cancelled" }),
          );
        }
        break;
      }
      case "vehicle_broken_down": {
        const vehicle = this.#vehicles.get(event.vehicleId);
        if (vehicle !== undefined) {
          this.#vehicles.set(
            event.vehicleId,
            Object.freeze({ ...vehicle, status: "broken_down" }),
          );
        }
        break;
      }
      case "vehicle_available": {
        const vehicle = this.#vehicles.get(event.vehicleId);
        if (vehicle !== undefined) {
          this.#vehicles.set(event.vehicleId, Object.freeze({ ...vehicle, status: "idle" }));
        }
        break;
      }
    }

    // Step 5: identify on the captured committed routes, never re-expanded.
    const identification = identifyAffectedEntities(event, {
      routes: snapshot.routes,
      vehicleStates: snapshot.vehicleStates,
    });

    return Object.freeze({
      status: "applied",
      eventId: event.id,
      snapshot,
      identification,
      simulationEvents,
    });
  }

  #validate(
    event: OperationalEvent,
    snapshot: RouteProgressSnapshot,
  ): OperationalEventValidationResult {
    const orders = new Map<string, Order>();
    for (const order of this.#ordersAt(snapshot)) {
      orders.set(order.id, order);
    }

    const context: OperationalEventContext = {
      graph: this.#graph,
      orders,
      vehicles: this.#vehicles,
      currentSimTime: snapshot.simTime,
      seenEventIds: this.#seenEventIds,
    };

    const result = validateOperationalEvent(event, context);
    if (
      result.ok &&
      !result.noOp &&
      event.type === "order_cancelled" &&
      isInService(event.orderId, snapshot)
    ) {
      return Object.freeze({
        ok: false,
        reason: "ORDER_IN_SERVICE",
        detail: `Event ${event.id} cannot cancel order ${event.orderId}: its stop is being serviced`,
      });
    }

    return result;
  }

  /** The registry with statuses derived from `snapshot`, in registration order. */
  #ordersAt(snapshot: RouteProgressSnapshot): readonly Order[] {
    return withDerivedStatuses({
      orders: [...this.#orders.values()],
      snapshot,
    });
  }
}

/**
 * True when a vehicle is servicing the order right now. While servicing, the
 * vehicle's legIndex names the leg it just completed, whose arrival order is
 * the one being serviced (the same rule the engine and M2 use).
 */
function isInService(orderId: string, snapshot: RouteProgressSnapshot): boolean {
  return snapshot.vehicleStates.some((state, index) => {
    if (state.phase !== "servicing") {
      return false;
    }
    const route = snapshot.routes[index];
    return route?.legs[state.legIndex]?.arrivalOrderId === orderId;
  });
}

function rejected(
  eventId: string,
  failure: Extract<OperationalEventValidationResult, { readonly ok: false }>,
  simulationEvents: readonly SimulationEvent[],
): RejectedResult {
  return Object.freeze({
    status: "rejected",
    eventId,
    reason: failure.reason,
    detail: failure.detail,
    simulationEvents,
  });
}
