import {
  resolveRouteCommitment,
  type RouteEdgePosition,
} from "./affectedEntities.js";
import type { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute, RouteLegKind } from "./routeExpansion.js";
import type {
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
 *                     arrival sequence numbers are 1..n.
 *   UNIQUE_ASSIGNMENT no order is on two routes, twice on one route, or both
 *                     on a route and held in the UNREACHABLE pool.
 *   CAPACITY          route orders plus orders held for that vehicle do not
 *                     exceed its capacity (held orders are still on board).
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
  | "CAPACITY";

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
  readonly snapshot: Pick<RouteProgressSnapshot, "routes" | "vehicleStates">;
  readonly graph: RoadGraph;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
  /** UNREACHABLE pool: orderId -> vehicleId still carrying it. */
  readonly heldOrders?: ReadonlyMap<string, string>;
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

  for (const route of routes) {
    const vehicleId = route.vehicleId;
    const fail = (invariant: FleetInvariant, detail: string): void => {
      violations.push({ invariant, vehicleId, detail });
    };

    // COMMITMENT
    const state = states.get(vehicleId);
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
    for (const leg of route.legs) {
      if (leg.arrivalOrderId === null) {
        continue;
      }
      const previous = owner.get(leg.arrivalOrderId);
      if (previous !== undefined) {
        fail(
          "UNIQUE_ASSIGNMENT",
          `Order ${leg.arrivalOrderId} is on route ${route.routeId} and on ${previous}`,
        );
      }
      owner.set(leg.arrivalOrderId, `route ${route.routeId}`);
      demand += demandOf(input.orders, leg.arrivalOrderId, fail);
    }
    for (const [orderId, holder] of held) {
      if (holder === vehicleId) {
        demand += demandOf(input.orders, orderId, fail);
      }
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
