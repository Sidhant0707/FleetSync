import { describe, expect, it } from "vitest";

import {
  OperationalEventOrchestrator,
  type ReserveVehiclePolicy,
  type UnreachablePolicy,
} from "../domain/eventOrchestrator.js";
import { checkFleetInvariants } from "../domain/fleetInvariants.js";
import type { OperationalEvent } from "../domain/operationalEvents.js";
import { SimulationEngine, type VehicleSimulationState } from "../domain/simulation.js";
import { createRandom, generateInstance } from "./instance.js";

/**
 * Seeded random event streams (M9, extended in M10): every operational event
 * type, several breakdowns and new orders included, against the orchestrator,
 * with two more vehicles parked at the depot. Nothing here has an expected
 * plan; what must always hold is checked after every event and every time step:
 *   - every fleet invariant;
 *   - history is append-only and a broken-down vehicle never changes again;
 *   - vehicles are only ever added, and only by a dispatch;
 *   - every order, new ones included, is accounted for once the run ends.
 */

interface Outcome {
  readonly applied: Readonly<Record<string, number>>;
  readonly inserted: number;
  readonly dispatched: number;
  /** New orders delivered. */
  readonly served: number;
  readonly log: string;
}

function run(seed: number, policy: UnreachablePolicy, reserve: ReserveVehiclePolicy): Outcome {
  const random = createRandom(seed * 6151 + 17);
  const pick = <T>(items: readonly T[]): T | undefined => items[Math.floor(random() * items.length)];
  const instance = generateInstance("A", 1 + (seed % 20));
  const graph = instance.buildGraph();
  const parked = ["v98", "v99"].map((id, k) => ({
    id, label: id, capacity: 2 + 4 * k, depotId: instance.depot.id, status: "idle" as const,
  }));
  const vehicles = [...instance.vehicles, ...parked];
  const engine = new SimulationEngine({
    graph,
    depot: instance.depot,
    routes: instance.staticRoutes,
    orders: instance.orders,
    vehicles,
    closedEdgePolicy: "block",
    serviceTimePerStop: seed % 3 === 0 ? 1.5 : 0,
  });
  engine.start();
  const orchestrator = new OperationalEventOrchestrator({
    engine,
    graph,
    orders: instance.orders,
    vehicles,
    unreachablePolicy: policy,
    reserveVehicles: reserve,
  });

  // The depot and nodes that already have an order are allowed on purpose.
  const nodeIds = [instance.depot.nodeId, ...new Set(instance.orders.flatMap((o) => graph.getOutgoingEdges(o.nodeId).map((e) => e.toNodeId)))].sort();
  const edgeIds = [...new Set(instance.orders.flatMap((o) => graph.getOutgoingEdges(o.nodeId).map((e) => e.id)))].sort();
  const applied: Record<string, number> = {};
  const log: string[] = [];
  const stopped = new Map<string, VehicleSimulationState>();
  let previous = engine.getState().vehicles;
  let inserted = 0;
  let dispatched = 0;
  const label = (what: string): string => `seed ${String(seed)} ${policy} ${reserve} ${what}`;

  const verify = (what: string): void => {
    const state = engine.getState();
    const report = checkFleetInvariants({
      snapshot: engine.getRouteProgressSnapshot(),
      graph,
      orders: orchestrator.getOrders(),
      vehicles,
      heldOrders: new Map(orchestrator.getUnreachableOrders().map((u) => [u.orderId, u.vehicleId])),
      unassignedOrders: new Set(orchestrator.getUnassignedOrders()),
      deliveries: state.deliveries,
      assignments: engine.getOrderAssignments(),
      brokenDownVehicleIds: new Set(
        orchestrator.getVehicles().filter((v) => v.status === "broken_down").map((v) => v.id),
      ),
    });
    expect(report.violations, label(what)).toEqual([]);

    for (const before of previous) {
      expect(state.vehicles.some((v) => v.vehicleId === before.vehicleId), label(what)).toBe(true);
    }
    const sentOut = new Set(engine.getEvents().flatMap((e) => (e.type === "vehicle.dispatched" ? [e.vehicleId] : [])));
    state.vehicles.forEach((now) => {
      const before = previous.find((v) => v.vehicleId === now.vehicleId);
      if (before === undefined) {
        expect(sentOut.has(now.vehicleId), label(what)).toBe(true);
      } else {
        expect(now.completedEdgeIds.slice(0, before.completedEdgeIds.length)).toEqual(before.completedEdgeIds);
        expect(now.servedOrderIds.slice(0, before.servedOrderIds.length)).toEqual(before.servedOrderIds);
      }
      if (now.phase === "broken_down") {
        expect(now).toEqual(stopped.get(now.vehicleId) ?? now);
        stopped.set(now.vehicleId, now);
      }
    });
    previous = state.vehicles;
  };

  let time = 0;
  for (let k = 0; k < 14 && engine.getState().status === "running"; k++) {
    time += Math.floor(random() * 10) / 2; // often 0: several events at one instant
    const base = { id: `s${String(k)}`, effectiveTime: time };
    const roll = random();
    const closed = edgeIds.filter((edgeId) => graph.getEdge(edgeId).status === "closed");
    const edgeId = pick(edgeIds) ?? "";
    const event: OperationalEvent =
      roll < 0.34
        ? { ...base, type: "road_closed", edgeId }
        : roll < 0.5
          ? { ...base, type: "road_reopened", edgeId: pick(closed) ?? edgeId }
          : roll < 0.6
            ? { ...base, type: "travel_time_changed", edgeId, multiplier: 1 + Math.floor(random() * 4) }
            : roll < 0.7
              ? { ...base, type: "order_cancelled", orderId: pick(orchestrator.getOrders())?.id ?? "" }
              : roll < 0.86
                ? { ...base, type: "order_created", orderId: `new-${String(k)}`, nodeId: pick(nodeIds) ?? "", demand: 1 + Math.floor(random() * 3) }
                : { ...base, type: "vehicle_broken_down", vehicleId: pick(vehicles)?.id ?? "" };

    // Step there in half units, so the invariants are seen between events too.
    for (let t = engine.getState().simTime + 0.5; t < time; t += 0.5) {
      engine.advanceTo(t);
      verify(`t=${String(t)}`);
    }
    const result = orchestrator.handle(event);
    if (result.processing.status === "applied") {
      applied[event.type] = (applied[event.type] ?? 0) + 1;
    }
    const repair = result.repair;
    if (repair !== null && "invariants" in repair) {
      expect(repair.invariants.violations, label(`${event.type} report`)).toEqual([]);
      inserted += repair.assignments.filter((a) => a.kind === "inserted").length;
      dispatched += repair.assignments.filter((a) => a.kind === "dispatched").length;
      // Each pool order is reported once per event, in one way.
      const reported = repair.assignments.filter((a) => a.kind !== "released").map((a) => a.orderId);
      expect(new Set(reported).size, label(event.type)).toBe(reported.length);
      expect(repair.assignments.filter((a) => a.kind === "insert_failed" || a.kind === "release_refused")).toEqual([]);
    }
    expect(repair?.status).not.toBe("failed");
    if (repair?.status === "breakdown") {
      expect(repair.breakdown.kind).not.toBe("failed");
    }
    if (repair?.status === "new_order") {
      expect(repair.newOrder.kind).not.toBe("failed");
      expect(repair.newOrder.kind === "waiting", label("new order")).toBe(
        repair.unassignedOrders.includes(repair.newOrder.orderId),
      );
    }
    log.push(JSON.stringify([event, result.processing.status, repair]));
    verify(`${event.type} at ${String(time)}`);
  }

  for (let t = engine.getState().simTime; t < 400 && engine.getState().status === "running"; t += 1) {
    engine.advanceTo(t);
    verify(`end t=${String(t)}`);
  }

  // Every order the engine knows ended in exactly one place.
  const state = engine.getState();
  const delivered = new Set(state.deliveries.map((d) => d.orderId));
  const pool = new Set(orchestrator.getUnassignedOrders());
  const held = new Set(orchestrator.getUnreachableOrders().map((u) => u.orderId));
  const routed = new Set(
    engine.getRouteProgressSnapshot().routes.flatMap((r, index) => {
      const v = state.vehicles[index];
      return v?.phase === "blocked" ? r.legs.slice(v.legIndex).map((l) => l.arrivalOrderId) : [];
    }),
  );
  for (const order of orchestrator.getOrders()) {
    const places = [
      delivered.has(order.id),
      order.status === "cancelled",
      pool.has(order.id),
      held.has(order.id),
      routed.has(order.id) && order.status !== "cancelled",
    ].filter(Boolean).length;
    expect(places, label(`order ${order.id}`)).toBe(1);
  }

  const served = [...delivered].filter((orderId) => orderId.startsWith("new-")).length;
  return { applied, inserted, dispatched, served, log: [...log, JSON.stringify(state)].join("\n") };
}

describe("orchestrator under random event streams (M9, M10)", () => {
  const SEEDS = Array.from({ length: 60 }, (_, i) => i + 1);

  it.each([
    ["keep_with_vehicle", "hold"],
    ["reassign", "hold"],
    ["keep_with_vehicle", "dispatch"],
    ["reassign", "dispatch"],
  ] as const)("holds every invariant (policies %s, %s)", (policy, reserve) => {
    const total: Record<string, number> = {};
    let inserted = 0;
    let dispatched = 0;
    let served = 0;
    for (const seed of SEEDS) {
      const outcome = run(seed, policy, reserve);
      inserted += outcome.inserted;
      dispatched += outcome.dispatched;
      served += outcome.served;
      for (const [type, count] of Object.entries(outcome.applied)) {
        total[type] = (total[type] ?? 0) + count;
      }
    }
    // The streams really exercise the feature.
    expect(Object.keys(total).sort()).toEqual([
      "order_cancelled", "order_created", "road_closed", "road_reopened", "travel_time_changed", "vehicle_broken_down",
    ]);
    expect(total["vehicle_broken_down"]).toBeGreaterThan(60);
    expect(inserted).toBeGreaterThan(60);
    expect(served).toBeGreaterThan(30);
    if (reserve === "hold") expect(dispatched).toBe(0);
    else expect(dispatched).toBeGreaterThan(30);
  }, 60_000);

  it("is deterministic", () => {
    for (const seed of [3, 11, 24]) {
      expect(run(seed, "reassign", "dispatch").log).toBe(run(seed, "reassign", "dispatch").log);
    }
  });
});
