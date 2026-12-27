import { it } from "vitest";
import { SimulationService } from "./simulationService.js";
import type { SimulationStateDto } from "./dto.js";

function verify(state: SimulationStateDto): void {
  const live = state.dispatch!;
  const assigned = new Set<string>();
  for (const route of live.routes) {
    if (live.brokenVehicleIds.includes(route.vehicleId)) continue;
    for (const stop of route.stops) {
      const order = state.orders.find((o) => o.orderId === stop.orderId);
      if (!order) throw new Error("Missing order");
      if (order.status === "cancelled" || order.delivered) continue;
      if (assigned.has(order.orderId) || order.assignedRouteId !== route.routeId) {
        throw new Error("Duplicate or stale assignment for " + order.orderId);
      }
      assigned.add(order.orderId);
    }
  }
  for (const o of state.orders) {
    const count = Number(assigned.has(o.orderId)) + Number(o.delivered) + Number(o.status === "cancelled")
      + Number(live.unassignedOrders.includes(o.orderId)) + Number(live.unreachableOrders.some((u) => u.orderId === o.orderId));
    if (count !== 1) throw new Error("Order accounting failed: " + o.orderId);
    if (o.delivered !== (o.status === "delivered")) throw new Error("Lost delivery: " + o.orderId);
    if (o.status === "cancelled" && o.assignedRouteId !== null) throw new Error("Cancelled order still assigned");
  }
  if (state.vehicles.some((v) => !Number.isFinite(v.edgeProgress) || v.edgeProgress < 0 || v.edgeProgress > 1)) {
    throw new Error("Invalid vehicle position");
  }
}

it("keeps the dispatch projection consistent through 1,024 repeatable mixed streams", () => {
  for (let seed = 1; seed <= 1024; seed++) {
    let x = seed;
    const draw = (n: number) => {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      return Math.floor((x / 4294967296) * n);
    };
    const service = SimulationService.live();
    let state = service.start().state;
    for (let step = 0; step < 12; step++) {
      const road = state.dispatch!.roads[draw(state.dispatch!.roads.length)]!;
      const vehicleId = "v" + (1 + draw(4));
      const pending = state.orders.filter((o) => !o.delivered && !o.inService && o.status !== "cancelled");
      const action = draw(6);
      const event = action === 0 && pending.length
        ? { type: "order_cancelled", orderId: pending[draw(pending.length)]!.orderId }
        : action === 1 || action === 2
          ? { type: "order_created", nodeId: "ABCEFGHIJ"[draw(9)], orderId: "extra-" + step, demand: 1 + draw(11),
              ...(action === 1 ? { window: { earliest: draw(60), latest: 65 } } : {}) }
          : action === 3
            ? state.dispatch!.brokenVehicleIds.includes(vehicleId)
              ? { type: "vehicle_available", vehicleId }
              : { type: "vehicle_broken_down", vehicleId, ...(draw(2) ? { expectedRepairDuration: 1 + draw(10) } : {}) }
            : { type: road.status === "closed" ? "road_reopened" : action === 4 ? "road_closed" : "travel_time_changed",
                edgeId: road.id, multiplier: (1 + draw(8)) / 2 };
      try {
        const result = service.sendEvent(event);
        const r = result.repair;
        if (r?.status === "failed" || (r && !r.invariants.ok)) {
          throw new Error(JSON.stringify(r.status === "failed" ? r : r.invariants.violations));
        }
        verify(result.state);
        state = service.advance(draw(5)).state;
        verify(state);
      } catch (cause) {
        throw new Error("Seed " + seed + ", step " + step + ": " + JSON.stringify(event), { cause });
      }
    }
    verify(service.advance(200).state);
  }
}, 120_000);
