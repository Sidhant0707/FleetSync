import { describe, expect, it } from "vitest";

import { OperationalEventOrchestrator, type UnreachablePolicy } from "../domain/eventOrchestrator.js";
import { checkFleetInvariants } from "../domain/fleetInvariants.js";
import type { OperationalEvent } from "../domain/operationalEvents.js";
import { SimulationEngine, type VehicleSimulationState } from "../domain/simulation.js";
import { createRandom, generateInstance } from "./instance.js";

/**
 * Seeded random event streams (M9): every operational event type, several
 * breakdowns included, against the orchestrator. Nothing here has an expected
 * plan; what must always hold is checked after every event and every time step:
 *   - every fleet invariant;
 *   - history is append-only and a broken-down vehicle never changes again;
 *   - every order is accounted for once the run ends.
 */

interface Outcome {
  readonly applied: Readonly<Record<string, number>>;
  readonly inserted: number;
  readonly log: string;
}

function run(seed: number, policy: UnreachablePolicy): Outcome {
  const random = createRandom(seed * 6151 + 17);
  const pick = <T>(items: readonly T[]): T | undefined => items[Math.floor(random() * items.length)];
  const instance = generateInstance("A", 1 + (seed % 20));
  const graph = instance.buildGraph();
  const engine = new SimulationEngine({
    graph,
    depot: instance.depot,
    routes: instance.staticRoutes,
    orders: instance.orders,
    vehicles: instance.vehicles,
    closedEdgePolicy: "block",
    serviceTimePerStop: seed % 3 === 0 ? 1.5 : 0,
  });
  engine.start();
  const orchestrator = new OperationalEventOrchestrator({
    engine,
    graph,
    orders: instance.orders,
    vehicles: instance.vehicles,
    unreachablePolicy: policy,
  });

  const edgeIds = [...new Set(instance.orders.flatMap((o) => graph.getOutgoingEdges(o.nodeId).map((e) => e.id)))].sort();
  const applied: Record<string, number> = {};
  const log: string[] = [];
  const stopped = new Map<string, VehicleSimulationState>();
  let previous = engine.getState().vehicles;
  let inserted = 0;

  const verify = (label: string): void => {
    const state = engine.getState();
    const report = checkFleetInvariants({
      snapshot: engine.getRouteProgressSnapshot(),
      graph,
      orders: orchestrator.getOrders(),
      vehicles: instance.vehicles,
      heldOrders: new Map(orchestrator.getUnreachableOrders().map((u) => [u.orderId, u.vehicleId])),
      unassignedOrders: new Set(orchestrator.getUnassignedOrders()),
      deliveries: state.deliveries,
      assignments: engine.getOrderAssignments(),
      brokenDownVehicleIds: new Set(
        orchestrator.getVehicles().filter((v) => v.status === "broken_down").map((v) => v.id),
      ),
    });
    expect(report.violations, `seed ${String(seed)} ${policy} ${label}`).toEqual([]);

    state.vehicles.forEach((now, index) => {
      const before = previous[index];
      expect(now.completedEdgeIds.slice(0, before?.completedEdgeIds.length)).toEqual(before?.completedEdgeIds);
      expect(now.servedOrderIds.slice(0, before?.servedOrderIds.length)).toEqual(before?.servedOrderIds);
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
            : roll < 0.75
              ? { ...base, type: "order_cancelled", orderId: pick(instance.orders)?.id ?? "" }
              : roll < 0.8
                ? { ...base, type: "order_created", orderId: `new-${String(k)}`, nodeId: pick(instance.orders)?.nodeId ?? "", demand: 1 }
                : { ...base, type: "vehicle_broken_down", vehicleId: pick(instance.vehicles)?.id ?? "" };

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
      expect(repair.invariants.violations, `seed ${String(seed)} ${policy} ${event.type} report`).toEqual([]);
      inserted += repair.assignments.filter((a) => a.kind === "inserted").length;
      expect(repair.assignments.filter((a) => a.kind === "insert_failed" || a.kind === "release_refused")).toEqual([]);
    }
    expect(repair?.status).not.toBe("failed");
    if (repair?.status === "breakdown") {
      expect(repair.breakdown.kind).not.toBe("failed");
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
    if (order.id.startsWith("new-")) continue; // registered only: insertion is M10
    const places = [
      delivered.has(order.id),
      order.status === "cancelled",
      pool.has(order.id),
      held.has(order.id),
      routed.has(order.id) && order.status !== "cancelled",
    ].filter(Boolean).length;
    expect(places, `seed ${String(seed)} ${policy} order ${order.id}`).toBe(1);
  }

  return { applied, inserted, log: [...log, JSON.stringify(state)].join("\n") };
}

describe("orchestrator under random event streams (M9)", () => {
  const SEEDS = Array.from({ length: 60 }, (_, i) => i + 1);

  it.each(["keep_with_vehicle", "reassign"] as const)("holds every invariant (policy %s)", (policy) => {
    const total: Record<string, number> = {};
    let inserted = 0;
    for (const seed of SEEDS) {
      const outcome = run(seed, policy);
      inserted += outcome.inserted;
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
  }, 60_000);

  it("is deterministic", () => {
    for (const seed of [3, 11, 24]) {
      expect(run(seed, "reassign").log).toBe(run(seed, "reassign").log);
    }
  });
});
