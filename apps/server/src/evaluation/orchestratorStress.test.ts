import { describe, expect, it } from "vitest";

import {
  OperationalEventOrchestrator,
  type HomeVehiclePolicy,
  type ReserveVehiclePolicy,
  type UnreachablePolicy,
} from "../domain/eventOrchestrator.js";
import { checkFleetInvariants } from "../domain/fleetInvariants.js";
import type { OperationalEvent } from "../domain/operationalEvents.js";
import { shortestPath } from "../domain/shortestPath.js";
import { SimulationEngine, type VehicleSimulationState } from "../domain/simulation.js";
import { createRandom, generateInstance } from "./instance.js";

/**
 * Seeded random event streams (M9, extended in M10 and M11): every operational
 * event type, several breakdowns, repairs and new orders included, against the
 * orchestrator, with two more vehicles parked at the depot. Nothing here has an expected
 * plan; what must always hold is checked after every event and every time step:
 *   - every fleet invariant;
 *   - history is append-only and a broken-down vehicle does not change until it
 *     is back in service;
 *   - a finished trip never changes;
 *   - vehicles are only ever added, and only by a dispatch;
 *   - no order waits while a vehicle at the depot is allowed to take it, could
 *     carry it and has a way there and back;
 *   - every order, new ones included, is accounted for once the run ends.
 */

interface Outcome {
  readonly applied: Readonly<Record<string, number>>;
  readonly inserted: number;
  /** Orders that left the depot with a dispatched vehicle. */
  readonly dispatched: number;
  readonly returned: number;
  readonly nextTrips: number;
  /** Events after which some vehicle held an UNREACHABLE order. */
  readonly held: number;
  /** New orders delivered. */
  readonly served: number;
  readonly log: string;
}

function run(seed: number, policy: UnreachablePolicy, reserve: ReserveVehiclePolicy, home: HomeVehiclePolicy): Outcome {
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
    homeVehicles: home,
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
  let returned = 0;
  let trips: readonly string[] = [];
  const label = (what: string): string => `seed ${String(seed)} ${policy} ${reserve} ${home} ${what}`;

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
    // Earlier trips are append-only, and each is exactly what it was.
    const finished = engine.getRouteProgressSnapshot().finishedTrips.map((t) => JSON.stringify(t));
    expect(finished.slice(0, trips.length), label(what)).toEqual(trips);
    trips = finished;
    if (home === "stay") expect(finished).toEqual([]);
    const sentOut = new Set(engine.getEvents().flatMap((e) => (e.type === "vehicle.dispatched" ? [e.vehicleId] : [])));
    state.vehicles.forEach((now) => {
      const before = previous.find((v) => v.vehicleId === now.vehicleId);
      if (before === undefined) {
        expect(sentOut.has(now.vehicleId), label(what)).toBe(true);
      } else if (before.routeId !== now.routeId) {
        // On its next trip: the last one was over.
        expect(finished.some((t) => t.includes(`"routeId":"${before.routeId}"`)), label(what)).toBe(true);
      } else {
        expect(now.completedEdgeIds.slice(0, before.completedEdgeIds.length)).toEqual(before.completedEdgeIds);
        expect(now.servedOrderIds.slice(0, before.servedOrderIds.length)).toEqual(before.servedOrderIds);
      }
      if (now.phase === "broken_down") {
        expect(now).toEqual(stopped.get(now.vehicleId) ?? now);
        stopped.set(now.vehicleId, now);
      } else {
        stopped.delete(now.vehicleId);
      }
    });
    previous = state.vehicles;

    if (state.status !== "running") return;
    const registry = orchestrator.getVehicles();
    const free = vehicles.filter((v) => {
      const s = state.vehicles.find((x) => x.vehicleId === v.id);
      const allowed = s === undefined ? reserve === "dispatch" : home === "next_trip" && s.phase === "completed";
      return allowed && registry.find((r) => r.id === v.id)?.status !== "broken_down";
    });
    const largest = Math.max(0, ...free.map((v) => v.capacity));
    for (const orderId of orchestrator.getUnassignedOrders()) {
      const waiting = orchestrator.getOrders().find((o) => o.id === orderId);
      if (waiting === undefined || waiting.demand > largest) continue;
      const reachable =
        shortestPath(graph, instance.depot.nodeId, waiting.nodeId).reachable &&
        shortestPath(graph, waiting.nodeId, instance.depot.nodeId).reachable;
      expect(reachable, label(`${what}: ${orderId} waits although a vehicle is free`)).toBe(false);
    }
  };

  let time = 0;
  // Every road into a node, to cut an order off at one instant.
  const roadsInto = new Map<string, string[]>();
  for (const from of [...new Set(instance.orders.map((o) => o.nodeId)), ...nodeIds]) {
    for (const edge of graph.getOutgoingEdges(from)) {
      const list = roadsInto.get(edge.toNodeId) ?? [];
      if (!list.includes(edge.id)) list.push(edge.id);
      roadsInto.set(edge.toNodeId, list);
    }
  }
  const queue: OperationalEvent[] = [];
  let held = 0;
  for (let k = 0; k < 20 && engine.getState().status === "running"; k++) {
    // Often 0: several events at one instant. Sometimes long enough for
    // vehicles to get home before the next event (M11).
    if (queue.length === 0) {
      time += Math.floor(random() * 10) / 2 + (random() < 0.15 ? 25 : 0);
      if (random() < 0.12) {
        const target = pick(instance.orders)?.nodeId ?? "";
        for (const [n, id] of (roadsInto.get(target) ?? []).entries()) {
          queue.push({ id: `cut${String(k)}-${String(n)}`, type: "road_closed", effectiveTime: time, edgeId: id });
        }
      }
    }
    const base = { id: `s${String(k)}`, effectiveTime: time };
    const roll = random();
    const broken = orchestrator.getVehicles().filter((v) => v.status === "broken_down").map((v) => v.id);
    const closed = edgeIds.filter((edgeId) => graph.getEdge(edgeId).status === "closed");
    const edgeId = pick(edgeIds) ?? "";
    const event: OperationalEvent = queue.shift() ?? (
      roll < 0.24
        ? { ...base, type: "road_closed", edgeId }
        : roll < 0.42
          ? { ...base, type: "road_reopened", edgeId: pick(closed) ?? edgeId }
          : roll < 0.48
            ? { ...base, type: "travel_time_changed", edgeId, multiplier: 1 + Math.floor(random() * 4) }
            : roll < 0.55
              ? { ...base, type: "order_cancelled", orderId: pick(orchestrator.getOrders())?.id ?? "" }
              : roll < 0.71
                ? { ...base, type: "order_created", orderId: `new-${String(k)}`, nodeId: pick(nodeIds) ?? "", demand: 1 + Math.floor(random() * 3) }
                : roll < 0.84
                  ? { ...base, type: "vehicle_broken_down", vehicleId: pick(vehicles)?.id ?? "" }
                  : { ...base, type: "vehicle_available", vehicleId: pick(broken) ?? pick(vehicles)?.id ?? "" });

    // Step there in half units, so the invariants are seen between events too.
    for (let t = engine.getState().simTime + 0.5; t < time; t += 0.5) {
      dispatched += orchestrator.advanceTo(t).departures.length;
      verify(`t=${String(t)}`);
    }
    const result = orchestrator.handle(event);
    if (result.processing.status === "applied") {
      applied[event.type] = (applied[event.type] ?? 0) + 1;
    }
    dispatched += result.departures.filter((a) => a.kind === "dispatched").length;
    const repair = result.repair;
    if (repair !== null && "invariants" in repair) {
      expect(repair.invariants.violations, label(`${event.type} report`)).toEqual([]);
      inserted += repair.assignments.filter((a) => a.kind === "inserted").length;
      dispatched += repair.assignments.filter((a) => a.kind === "dispatched").length;
      // Each pool order is reported once per event, in one way.
      const reported = repair.assignments.filter((a) => a.kind !== "released").map((a) => a.orderId);
      expect(new Set(reported).size, label(event.type)).toBe(reported.length);
      // The engine refuses nothing, except to change a run that ended just now.
      const over = engine.getState().status === "completed";
      expect(
        repair.assignments.filter(
          (a) => (a.kind === "insert_failed" || a.kind === "release_refused") && !(over && a.reason === "NOT_RUNNING"),
        ),
        label(event.type),
      ).toEqual([]);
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
    if (repair?.status === "vehicle_return") {
      expect(repair.vehicleReturn.kind, label("vehicle return")).not.toBe("failed");
      if (repair.vehicleReturn.kind === "resumed") returned += 1;
    }
    for (const late of result.delayedReturns) {
      expect(late.kind, label("delayed return")).not.toBe("failed");
      if (late.kind === "resumed") returned += 1;
    }
    held += orchestrator.getUnreachableOrders().length > 0 ? 1 : 0;
    log.push(JSON.stringify([event, result.processing.status, repair, result.departures, result.delayedReturns]));
    verify(`${event.type} at ${String(time)}`);
  }

  orchestrator.close();
  for (let t = engine.getState().simTime; t < 400 && engine.getState().status === "running"; t += 1) {
    dispatched += orchestrator.advanceTo(t).departures.length;
    verify(`end t=${String(t)}`);
  }

  // Every order the engine knows ended in exactly one place.
  const state = engine.getState();
  // It ends unless somebody is still in front of a closed road.
  expect(state.status === "completed", label("the end")).toBe(!state.vehicles.some((v) => v.phase === "blocked"));
  const delivered = new Set(state.deliveries.map((d) => d.orderId));
  const pool = new Set(orchestrator.getUnassignedOrders());
  const kept = new Set(orchestrator.getUnreachableOrders().map((u) => u.orderId));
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
      kept.has(order.id),
      routed.has(order.id) && order.status !== "cancelled",
    ].filter(Boolean).length;
    expect(places, label(`order ${order.id}`)).toBe(1);
  }

  const served = [...delivered].filter((orderId) => orderId.startsWith("new-")).length;
  const nextTrips = engine.getEvents().filter((ev) => ev.type === "vehicle.dispatched" && ev.tripNumber > 1).length;
  return { applied, inserted, dispatched, returned, nextTrips, served, held, log: [...log, JSON.stringify(state)].join("\n") };
}

describe("orchestrator under random event streams (M9, M10, M11)", () => {
  // The last ones stood out in much longer runs than this one (M11).
  const SEEDS = [...Array.from({ length: 40 }, (_, i) => i + 1), 5170, 5216, 5276, 5981];

  it.each([
    ["keep_with_vehicle", "hold", "stay"],
    ["reassign", "hold", "stay"],
    ["keep_with_vehicle", "dispatch", "stay"],
    ["reassign", "dispatch", "stay"],
    ["keep_with_vehicle", "hold", "next_trip"],
    ["reassign", "hold", "next_trip"],
    ["keep_with_vehicle", "dispatch", "next_trip"],
    ["reassign", "dispatch", "next_trip"],
  ] as const)("holds every invariant (policies %s, %s, %s)", (policy, reserve, home) => {
    const total: Record<string, number> = {};
    const sum = { inserted: 0, dispatched: 0, returned: 0, nextTrips: 0, served: 0, held: 0 };
    for (const seed of SEEDS) {
      const outcome = run(seed, policy, reserve, home);
      for (const key of Object.keys(sum) as (keyof typeof sum)[]) sum[key] += outcome[key];
      for (const [type, count] of Object.entries(outcome.applied)) {
        total[type] = (total[type] ?? 0) + count;
      }
    }
    // The streams really exercise the feature.
    expect(Object.keys(total).sort()).toEqual([
      "order_cancelled", "order_created", "road_closed", "road_reopened", "travel_time_changed", "vehicle_available", "vehicle_broken_down",
    ]);
    expect(total["vehicle_broken_down"]).toBeGreaterThan(30);
    expect(sum.inserted).toBeGreaterThan(30);
    expect(sum.returned).toBeGreaterThan(10);
    expect(sum.served).toBeGreaterThan(20);
    if (policy === "reassign") expect(sum.held).toBe(0);
    else expect(sum.held).toBeGreaterThan(10);
    if (reserve === "hold" && home === "stay") expect(sum.dispatched).toBe(0);
    else expect(sum.dispatched).toBeGreaterThan(10);
    if (home === "stay") expect(sum.nextTrips).toBe(0);
    else expect(sum.nextTrips).toBeGreaterThan(20);
  }, 60_000);

  it("is deterministic", () => {
    for (const seed of [3, 11, 24]) {
      expect(run(seed, "reassign", "dispatch", "next_trip").log).toBe(run(seed, "reassign", "dispatch", "next_trip").log);
    }
  });
});
