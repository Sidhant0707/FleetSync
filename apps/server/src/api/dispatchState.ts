import { shortestPath } from "../domain/shortestPath.js";
import type { DemoScenario } from "../demo/scenario.js";
import type { OperationalEventOrchestrator } from "../domain/eventOrchestrator.js";
import type { SimulationEngine } from "../domain/simulation.js";
import type { Route } from "../domain/types.js";
import { toRouteDto, toStateDto, type SimulationStateDto } from "./dto.js";

/** Project the committed legs. Running shortest path again would rewrite history. */
export function dispatchState(
  scenario: DemoScenario,
  engine: SimulationEngine,
  orchestrator: OperationalEventOrchestrator,
  eventCount: number,
): SimulationStateDto {
  const state = engine.getState();
  const snapshot = engine.getRouteProgressSnapshot();
  const orders = orchestrator.getOrders();
  const registry = new Map(orders.map((o) => [o.id, o]));
  const deliveries = new Map(state.deliveries.map((d) => [d.orderId, d]));
  const servicing = new Set<string>();
  const activeRoutes: Route[] = [];
  const routes = snapshot.routes.map((expanded, index) => {
    const vehicle = snapshot.vehicleStates[index]!;
    const trip = 1 + snapshot.finishedTrips.filter((t) => t.route.vehicleId === vehicle.vehicleId).length;
    const route: Route = {
      id: expanded.routeId, version: expanded.version, vehicleId: expanded.vehicleId,
      stops: expanded.legs.flatMap((leg) => leg.arrivalOrderId === null ? [] : [{
        orderId: leg.arrivalOrderId, sequenceNo: leg.arrivalSequenceNo!,
      }]),
    };
    if (vehicle.phase === "servicing") {
      const id = expanded.legs[vehicle.legIndex]?.arrivalOrderId;
      if (id != null) servicing.add(id);
    }
    // A broken van retains a frozen itinerary for recovery, but owns no pending stops.
    if (vehicle.phase !== "broken_down") activeRoutes.push(route);
    return { ...toRouteDto(route, expanded, orders), trip };
  });

  const dto = toStateDto(state, orders, activeRoutes, eventCount);
  // Reassignment releases unreachable stops to the free pool. Show the
  // current road constraint separately from the orchestrator's ownership.
  const unassignedOrders = orchestrator.getUnassignedOrders();
  const noDepotPathOrderIds = unassignedOrders.filter((id) => {
    const node = registry.get(id)!.nodeId;
    return !shortestPath(scenario.graph, state.depotNodeId, node).reachable ||
      !shortestPath(scenario.graph, node, state.depotNodeId).reachable;
  });
  const nextWakeUp = orchestrator.getNextWakeUp();
  const moving = state.vehicles.some((v) =>
    v.phase === "traveling" || v.phase === "servicing" || v.phase === "waiting");
  const running = state.status === "running";
  const canPlay = running && (moving || nextWakeUp !== null);
  return {
    ...dto,
    orders: dto.orders.map((item) => {
      const order = registry.get(item.orderId)!;
      const delivery = deliveries.get(item.orderId);
      const assigned = order.status === "assigned";
      return {
        ...item, status: order.status, inService: servicing.has(order.id),
        assignedRouteId: delivery?.routeId ?? (assigned ? item.assignedRouteId : null),
        sequenceNo: delivery?.sequenceNo ?? (assigned ? item.sequenceNo : null),
        ...(order.window ? { window: { ...order.window } } : {}),
        ...(delivery?.timing ? { late: delivery.timing.late, waited: delivery.timing.waited } : {}),
      };
    }),
    dispatch: {
      routes, nextWakeUp, canPlay,
      canClose: running && !canPlay && !state.vehicles.some((v) => v.phase === "blocked"),
      roads: scenario.edges.map(({ id }) => {
        const edge = scenario.graph.getEdge(id);
        return { id, status: edge.status, currentWeight: edge.status === "closed" ? null : edge.currentWeight };
      }),
      brokenVehicleIds: orchestrator.getVehicles().filter((v) => v.status === "broken_down").map((v) => v.id),
      unassignedOrders, noDepotPathOrderIds,
      unreachableOrders: orchestrator.getUnreachableOrders(),
    },
  };
}
