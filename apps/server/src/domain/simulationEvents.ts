/**
 * Event taxonomy for the Phase 2 simulator.
 *
 * The seven Phase 2 events, plus `vehicle.blocked` / `vehicle.unblocked`
 * (Phase 3, M4), emitted only with closedEdgePolicy "block",
 * `order.skipped` (Phase 3, M7.1), emitted when a vehicle reaches a stop whose
 * service was cancelled, `vehicle.broken_down` (Phase 3, M9),
 * `vehicle.dispatched` (Phase 3, M10), `vehicle.available` (Phase 3, M11), and
 * `vehicle.waiting` (Phase 3, M12).
 *
 * Every event carries a monotonic `seq` assigned by the log, so the log is a
 * total order and never needs re-sorting.
 */
export type SimulationEventType =
  | "simulation.started"
  | "vehicle.departed"
  | "vehicle.edge_entered"
  | "vehicle.edge_completed"
  | "order.served"
  | "order.skipped"
  | "vehicle.route_completed"
  | "vehicle.blocked"
  | "vehicle.unblocked"
  | "vehicle.broken_down"
  | "vehicle.dispatched"
  | "vehicle.available"
  | "vehicle.waiting"
  | "simulation.completed";

interface SimulationEventBase<TType extends SimulationEventType> {
  readonly seq: number;
  readonly simTime: number;
  readonly type: TType;
}

export interface SimulationStartedEvent
  extends SimulationEventBase<"simulation.started"> {
  readonly vehicleIds: readonly string[];
}

export interface VehicleDepartedEvent
  extends SimulationEventBase<"vehicle.departed"> {
  readonly vehicleId: string;
  readonly routeId: string;
  readonly legIndex: number;
  readonly fromNodeId: string;
  readonly toNodeId: string;
}

export interface VehicleEdgeEnteredEvent
  extends SimulationEventBase<"vehicle.edge_entered"> {
  readonly vehicleId: string;
  readonly edgeId: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly edgeDuration: number;
}

export interface VehicleEdgeCompletedEvent
  extends SimulationEventBase<"vehicle.edge_completed"> {
  readonly vehicleId: string;
  readonly edgeId: string;
  readonly toNodeId: string;
}

export interface OrderServedEvent extends SimulationEventBase<"order.served"> {
  readonly vehicleId: string;
  readonly routeId: string;
  readonly orderId: string;
  readonly nodeId: string;
  readonly sequenceNo: number;
}

/** The vehicle reached the stop but did not serve it (cancelled, M7.1). */
export interface OrderSkippedEvent extends SimulationEventBase<"order.skipped"> {
  readonly vehicleId: string;
  readonly routeId: string;
  readonly orderId: string;
  readonly nodeId: string;
  readonly sequenceNo: number;
}

export interface VehicleRouteCompletedEvent
  extends SimulationEventBase<"vehicle.route_completed"> {
  readonly vehicleId: string;
  readonly routeId: string;
  readonly depotNodeId: string;
  readonly totalTravelTime: number;
}

/**
 * The engine refused to enter a closed edge (closedEdgePolicy "block"). The
 * vehicle waits at `nodeId`; (legIndex, edgeIndexInLeg) is the refused edge.
 */
export interface VehicleBlockedEvent
  extends SimulationEventBase<"vehicle.blocked"> {
  readonly vehicleId: string;
  readonly routeId: string;
  readonly legIndex: number;
  readonly edgeIndexInLeg: number;
  readonly edgeId: string;
  readonly nodeId: string;
}

/**
 * A blocked vehicle may proceed, after a reopening or a route replacement.
 * The edge it now enters follows immediately as `vehicle.edge_entered`.
 * `edgeId` is null only when a replaced leg has no edge left from `nodeId`,
 * in which case the vehicle arrives at the leg end at once.
 */
export interface VehicleUnblockedEvent
  extends SimulationEventBase<"vehicle.unblocked"> {
  readonly vehicleId: string;
  readonly routeId: string;
  readonly legIndex: number;
  readonly edgeIndexInLeg: number;
  readonly edgeId: string | null;
  readonly nodeId: string;
}

/**
 * The vehicle broke down and stays where it is (M9): on `edgeId`, or at
 * `nodeId`; exactly one of the two is set. `legIndex` is the leg it was on.
 */
export interface VehicleStoppedEvent
  extends SimulationEventBase<"vehicle.broken_down"> {
  readonly vehicleId: string;
  readonly routeId: string;
  readonly legIndex: number;
  readonly edgeId: string | null;
  readonly nodeId: string | null;
  /** Orders that became unassigned in the same operation, sorted. */
  readonly releasedOrderIds: readonly string[];
}

/**
 * A broken-down vehicle is back in service where it stands (M11): on `edgeId`,
 * or at `nodeId`; exactly one of the two is set.
 */
export interface VehicleAvailableAgainEvent
  extends SimulationEventBase<"vehicle.available"> {
  readonly vehicleId: string;
  readonly routeId: string;
  readonly legIndex: number;
  readonly edgeId: string | null;
  readonly nodeId: string | null;
  /** Orders it was given in the same operation, in visiting order. */
  readonly orderIds: readonly string[];
}

/**
 * A vehicle at the depot is sent out during the run: one that was parked
 * (M10), or one that is home and leaves for another trip (M11).
 * `vehicle.departed` follows immediately, as for every other vehicle.
 */
export interface VehicleDispatchedEvent
  extends SimulationEventBase<"vehicle.dispatched"> {
  readonly vehicleId: string;
  readonly routeId: string;
  readonly depotNodeId: string;
  /** 1 for the vehicle's first trip of the run, 2 for its second, ... (M11). */
  readonly tripNumber: number;
  /** Its orders, in visiting order. */
  readonly orderIds: readonly string[];
}

/** The vehicle is at a stop before its time window opens (M12). */
export interface VehicleWaitingEvent
  extends SimulationEventBase<"vehicle.waiting"> {
  readonly vehicleId: string;
  readonly routeId: string;
  readonly orderId: string;
  readonly nodeId: string;
  readonly untilSimTime: number;
}

export interface SimulationCompletedEvent
  extends SimulationEventBase<"simulation.completed"> {
  readonly servedOrderCount: number;
  readonly vehicleCount: number;
}

export type SimulationEvent =
  | SimulationStartedEvent
  | VehicleDepartedEvent
  | VehicleEdgeEnteredEvent
  | VehicleEdgeCompletedEvent
  | OrderServedEvent
  | OrderSkippedEvent
  | VehicleRouteCompletedEvent
  | VehicleBlockedEvent
  | VehicleUnblockedEvent
  | VehicleStoppedEvent
  | VehicleDispatchedEvent
  | VehicleAvailableAgainEvent
  | VehicleWaitingEvent
  | SimulationCompletedEvent;

type WithoutSeq<TEvent> = TEvent extends SimulationEvent
  ? Omit<TEvent, "seq">
  : never;

/** An event as emitted by the engine; the log assigns `seq`. */
export type SimulationEventInput = WithoutSeq<SimulationEvent>;

/**
 * Append-only event log.
 *
 * There is no update, delete or reorder operation, by design: recorded history
 * is immutable, which is what makes `completedEdgeIds` and the rest of the
 * simulation record safe to replay and to stream later.
 */
export class SimulationEventLog {
  readonly #events: SimulationEvent[] = [];

  get size(): number {
    return this.#events.length;
  }

  append(input: SimulationEventInput): SimulationEvent {
    // The spread of a discriminated union plus `seq` is structurally exactly
    // one member of SimulationEvent, which the compiler cannot verify on a
    // spread. This single assertion is the only one in the module.
    const event = Object.freeze({
      ...input,
      seq: this.#events.length,
    }) as SimulationEvent;

    this.#events.push(event);
    return event;
  }

  all(): readonly SimulationEvent[] {
    return Object.freeze([...this.#events]);
  }

  /** Events appended at or after `seq`. */
  since(seq: number): readonly SimulationEvent[] {
    if (!Number.isInteger(seq) || seq < 0) {
      throw new Error(
        `Invalid event sequence number: ${String(seq)}; expected a non-negative integer`,
      );
    }

    return Object.freeze(this.#events.slice(seq));
  }
}