import { standingPosition } from "./affectedEntities.js";
import {
  fillTrip,
  freezeRoute,
  legsThrough,
  resolveWaitingOrders,
  travelCosts,
} from "./dispatchPlanner.js";
import type { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute } from "./routeExpansion.js";
import { tripDeadline, type TimeRules } from "./schedule.js";
import type { SequenceLimits } from "./sequenceOptimizer.js";
import type { RouteProgressSnapshot, VehicleSimulationState } from "./simulation.js";
import type { Order, Vehicle } from "./types.js";

/**
 * How a repaired vehicle continues (Phase 3, M11). Pure: it returns a route
 * for `SimulationEngine.returnToService` and never touches the engine.
 *
 * The vehicle is repaired where it broke down. It first finishes the edge it
 * stopped on, if any; from there it takes waiting orders and drives to the
 * depot. The orders it lost when it broke down get no priority: some may be
 * on other vehicles by now, and the rest are waiting like any other order.
 *
 *   1. Orders it cannot reach, or from which there is no way to the depot, are
 *      left out.
 *   2. It takes waiting orders greedily in ascending ID as long as they fit
 *      its free capacity: its capacity minus what it already delivered on
 *      this trip (the M8 rule for a vehicle on the road).
 *   3. They are planned together before it moves, as for a dispatch. A vehicle
 *      that broke down during a service is still at that customer; planning
 *      first lets it serve the order there instead of driving off.
 *
 * Without any order it simply drives home. If there is no open way to the
 * depot it cannot return yet: `no_way_home`.
 *
 * Orders that waited for this vehicle (`reservedOrderIds`, M12) are offered
 * first, in the sequence they had on its route. With `time` the trip has to end
 * within the maximum route duration counted from its departure, the time of the
 * repair included, and lateness is part of the cost (see fillTrip).
 *
 * Deterministic: no clock, randomness or I/O.
 */

export interface ReturnInput extends SequenceLimits {
  readonly snapshot: Pick<RouteProgressSnapshot, "simTime" | "routes" | "vehicleStates">;
  /** Current graph. Read only. */
  readonly graph: RoadGraph;
  readonly depotNodeId: string;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
  /** The broken-down vehicle that is repaired. */
  readonly vehicleId: string;
  /** Unassigned orders waiting for a vehicle. */
  readonly waitingOrderIds: readonly string[];
  /** Those of them that waited for this vehicle, in route order (M12). */
  readonly reservedOrderIds?: readonly string[];
  /** Windows, lateness and the route limit (M12). Left out: ignored. */
  readonly time?: TimeRules | undefined;
  /** What another vehicle would charge for an order; see fillTrip (M12). */
  readonly separately?: ((order: Order) => number) | undefined;
}

export type ReturnPlan =
  | {
      readonly kind: "resume";
      readonly vehicleId: string;
      readonly route: ExpandedRoute;
      /** The orders it takes, in visiting order. */
      readonly sequence: readonly string[];
      /** Travel time still ahead after the edge it stands on, at current weights. */
      readonly cost: number;
      readonly expectedSimTime: number;
      readonly expectedRoute: ExpandedRoute;
      readonly expectedVehicleState: VehicleSimulationState;
    }
  | { readonly kind: "no_way_home"; readonly vehicleId: string; readonly nodeId: string };

export type ReturnResult =
  | { readonly ok: true; readonly plan: ReturnPlan }
  | {
      readonly ok: false;
      readonly reason: "INCONSISTENT_INPUT" | "VEHICLE_NOT_BROKEN_DOWN";
      readonly detail: string;
    };

export function planReturn(input: ReturnInput): ReturnResult {
  const { snapshot, graph, depotNodeId, vehicleId } = input;
  const vehicle = input.vehicles.find((v) => v.id === vehicleId);
  const route = snapshot.routes.find((r) => r.vehicleId === vehicleId);
  const state = snapshot.vehicleStates.find((s) => s.vehicleId === vehicleId);
  if (vehicle === undefined || route === undefined || state === undefined) {
    return failure("INCONSISTENT_INPUT", `Vehicle ${vehicleId} is unknown or has no route`);
  }
  if (state.phase !== "broken_down") {
    return failure("VEHICLE_NOT_BROKEN_DOWN", `Vehicle ${vehicleId} is ${state.phase}`);
  }
  const resolved = resolveWaitingOrders(input);
  if (!resolved.ok) {
    return failure(resolved.reason, resolved.detail);
  }

  const position = standingPosition(route, state);
  const leg = route.legs[position.legIndex];
  if (leg === undefined) {
    return failure("INCONSISTENT_INPUT", `Vehicle ${vehicleId} is on no leg of ${route.routeId}`);
  }
  const drivenEdgeIds = leg.edgeIds.slice(0, position.edgeIndexInLeg);
  const startNodeId = resumeNode(route, state, graph);

  const cost = travelCosts(graph, [startNodeId, depotNodeId, ...resolved.orders.map((o) => o.nodeId)]);
  if (!Number.isFinite(cost(startNodeId, depotNodeId))) {
    return Object.freeze({
      ok: true,
      plan: Object.freeze({ kind: "no_way_home", vehicleId, nodeId: startNodeId }),
    });
  }

  const served = new Set(state.servedOrderIds);
  const delivered = input.orders
    .filter((o) => served.has(o.id))
    .reduce((sum, o) => sum + o.demand, 0);
  const reserved = input.reservedOrderIds ?? [];
  const rank = (o: Order): number => (reserved.includes(o.id) ? reserved.indexOf(o.id) : reserved.length);
  const { time } = input;
  const stops = fillTrip({
    ...input,
    orders: resolved.orders
      .filter(
        (o) => Number.isFinite(cost(startNodeId, o.nodeId)) && Number.isFinite(cost(o.nodeId, depotNodeId)),
      )
      .sort((a, b) => rank(a) - rank(b)),
    freeCapacity: vehicle.capacity - delivered,
    startNodeId,
    endNodeId: depotNodeId,
    cost,
    previousOrder: reserved,
    timing:
      time === undefined
        ? undefined
        : {
            startTime: snapshot.simTime + edgeTimeLeft(state),
            deadline: tripDeadline(state, snapshot.simTime, time),
            serviceTimePerStop: time.serviceTimePerStop,
            latenessWeight: time.latenessWeight,
          },
  });
  const nodes = [startNodeId, ...stops.map((s) => s.nodeId), depotNodeId];

  return Object.freeze({
    ok: true,
    plan: Object.freeze({
      kind: "resume",
      vehicleId,
      route: freezeRoute({
        routeId: route.routeId,
        vehicleId,
        version: route.version + 1,
        depotNodeId: route.depotNodeId,
        legs: legsThrough({
          graph,
          depotNodeId,
          drivenLegs: route.legs.slice(0, position.legIndex),
          legStartNodeId: leg.fromNodeId,
          drivenEdgeIds,
          startNodeId,
          stops,
        }),
      }),
      sequence: Object.freeze(stops.map((stop) => stop.id)),
      cost: nodes.slice(1).reduce((sum, node, i) => sum + cost(nodes[i] as string, node), 0),
      expectedSimTime: snapshot.simTime,
      expectedRoute: route,
      expectedVehicleState: state,
    }),
  });
}

/**
 * The node from which a broken-down vehicle can go on: the end of the edge it
 * stopped on, or the node it stands at.
 */
export function resumeNode(
  route: ExpandedRoute,
  state: VehicleSimulationState,
  graph: RoadGraph,
): string {
  const position = standingPosition(route, state);
  const leg = route.legs[position.legIndex];
  const lastEdgeId = leg?.edgeIds.slice(0, position.edgeIndexInLeg).at(-1);
  return lastEdgeId === undefined
    ? (leg?.fromNodeId ?? route.depotNodeId)
    : graph.getEdge(lastEdgeId).toNodeId;
}

/** Time it needs to finish the edge it stands on; 0 at a node. */
export function edgeTimeLeft(state: VehicleSimulationState): number {
  return state.currentEdgeId === null ? 0 : (state.edgeDuration ?? 0) - state.edgeElapsed;
}

function failure(
  reason: "INCONSISTENT_INPUT" | "VEHICLE_NOT_BROKEN_DOWN",
  detail: string,
): ReturnResult {
  return Object.freeze({ ok: false, reason, detail });
}
