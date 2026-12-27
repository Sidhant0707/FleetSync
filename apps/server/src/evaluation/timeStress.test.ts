import { describe, expect, it } from "vitest";

import { latestUsefulDeparture } from "../domain/dispatchPlanner.js";
import { OperationalEventOrchestrator, type OperationalEventOrchestratorOptions } from "../domain/eventOrchestrator.js";
import { checkFleetInvariants } from "../domain/fleetInvariants.js";
import type { OperationalEvent } from "../domain/operationalEvents.js";
import { resolveRepairBoundary } from "../domain/routeRepair.js";
import { projectRoute, windowsOf } from "../domain/schedule.js";
import { shortestPath } from "../domain/shortestPath.js";
import { SimulationEngine } from "../domain/simulation.js";
import type { Order } from "../domain/types.js";
import { createRandom, generateInstance } from "./instance.js";

/**
 * Seeded random event streams with time windows, a maximum route duration and
 * expected repair times (M12). As in orchestratorStress.test.ts nothing has an
 * expected plan. What must hold, after every event and every half minute:
 *   - every fleet invariant, ROUTE_DURATION included;
 *   - every delivery respects its window: never served before it opens, and
 *     waiting and lateness are what the arrival says;
 *   - between two events every prediction of projectRoute stays exactly true;
 *   - an order that waits for a repair is touched by nobody until the vehicle
 *     is back or its time is up;
 *   - no other order waits once its time has come while a vehicle at the depot
 *     may take it, could carry it and would be back within the limit;
 *   - it does not matter in which steps time is advanced;
 *   - every order is accounted for at the end.
 */

type Policies = Pick<
  OperationalEventOrchestratorOptions,
  "unreachablePolicy" | "reserveVehicles" | "homeVehicles" | "timeWindows" | "maxRouteDuration"
>;

interface Setup {
  readonly policies: Policies;
  readonly windows: boolean;
  readonly estimates: boolean;
  /** Time between two calls of advanceTo; Infinity: only the events. */
  readonly step: number;
}

interface Outcome {
  readonly waits: number;
  readonly late: number;
  readonly reserved: number;
  /** Reservations that ended because the vehicle did not come back in time. */
  readonly expired: number;
  readonly outOfTime: number;
  readonly betweenEvents: number;
  readonly resequenced: number;
  readonly final: string;
  readonly log: string;
}

const half = (x: number): number => Math.round(x * 2) / 2;

function run(seed: number, setup: Setup): Outcome {
  const { policies, step } = setup;
  const random = createRandom(seed * 7919 + 101);
  const pick = <T>(items: readonly T[]): T | undefined => items[Math.floor(random() * items.length)];
  const instance = generateInstance("A", 1 + (seed % 20));
  const graph = instance.buildGraph();
  const windowAt = (from: number): Order["window"] => {
    const earliest = Math.max(0, half(from + random() * 60 - 10));
    return { earliest, latest: earliest + half(random() * 25) };
  };
  const orders = instance.orders.map((o): Order => {
    const window = windowAt(0);
    return setup.windows && random() < 0.5 && window !== undefined ? { ...o, window } : o;
  });
  const vehicles = [
    ...instance.vehicles,
    ...["v98", "v99"].map((id, k) => ({ id, label: id, capacity: 2 + 4 * k, depotId: instance.depot.id, status: "idle" as const })),
  ];
  const service = seed % 3 === 0 ? 1.5 : 0;
  const engine = new SimulationEngine({
    graph, depot: instance.depot, routes: instance.staticRoutes, orders, vehicles,
    closedEdgePolicy: "block", serviceTimePerStop: service,
  });
  engine.start();
  const orchestrator = new OperationalEventOrchestrator({ engine, graph, orders, vehicles, ...policies });
  const limit = policies.maxRouteDuration ?? Number.POSITIVE_INFINITY;
  const rules = { serviceTimePerStop: service, maxRouteDuration: limit, latenessWeight: 2 };
  const { depotNodeId } = engine.getState();
  const label = (what: string): string => `seed ${String(seed)} ${JSON.stringify(setup)} ${what}`;

  /** orderId -> vehicle under repair and when it is expected. */
  const reserved = new Map<string, { readonly vehicleId: string; readonly until: number }>();
  let predictions = new Map<string, string>();
  let events = 0;
  let expired = 0;

  const predict = (): Map<string, string> => {
    const snapshot = engine.getRouteProgressSnapshot();
    const windows = windowsOf(orchestrator.getOrders());
    return new Map(
      snapshot.routes.flatMap((route, index) => {
        const state = snapshot.vehicleStates[index];
        if (state === undefined || state.phase === "blocked") return [];
        const boundary = resolveRepairBoundary(route, state, graph);
        if (!boundary.ok) throw new Error(boundary.detail);
        const p = projectRoute({
          route, state, boundary: boundary.boundary?.modifiableFrom ?? null, simTime: snapshot.simTime,
          graph, windows, serviceTimePerStop: service,
        });
        if (p === null) return [];
        // The key changes with the plan, so only like is compared with like.
        return [[`${String(events)} ${route.routeId} v${String(route.version)} ${String(state.pendingSkipOrderIds.length)}`, String(p.returnTime)] as const];
      }),
    );
  };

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
      brokenDownVehicleIds: new Set(orchestrator.getVehicles().filter((v) => v.status === "broken_down").map((v) => v.id)),
      ...(events === 0 ? {} : { time: { simTime: state.simTime, rules } }),
    });
    expect(report.violations, label(what)).toEqual([]);

    for (const d of state.deliveries) {
      const window = orchestrator.getOrders().find((o) => o.id === d.orderId)?.window;
      if (window === undefined) {
        expect(d.timing, label(what)).toBeUndefined();
        continue;
      }
      const arrived = d.timing?.arrivedAtSimTime ?? Number.NaN;
      expect(d.deliveredAtSimTime, label(`${what} ${d.orderId}`)).toBeCloseTo(Math.max(arrived, window.earliest) + service, 9);
      expect(d.timing).toMatchObject({
        window, waited: Math.max(0, window.earliest - arrived), late: Math.max(0, arrived - window.latest),
      });
    }

    const now = predict();
    // Everything predicted before and still planned comes true to the minute.
    for (const [key, returnTime] of now) {
      expect(predictions.get(key) ?? returnTime, label(`${what} ${key}`)).toBe(returnTime);
    }
    predictions = now;

    const pool = new Set(orchestrator.getUnassignedOrders());
    for (const [orderId, { vehicleId, until }] of [...reserved]) {
      if (state.simTime > until) {
        reserved.delete(orderId);
        expired += 1;
      } else {
        expect(pool.has(orderId), label(`${what}: ${orderId} waits for ${vehicleId}`)).toBe(true);
      }
    }

    if (state.status !== "running") return;
    const free = vehicles.filter((v) => {
      const s = state.vehicles.find((x) => x.vehicleId === v.id);
      const allowed =
        s === undefined ? policies.reserveVehicles === "dispatch" : policies.homeVehicles === "next_trip" && s.phase === "completed";
      return allowed && orchestrator.getVehicles().find((r) => r.id === v.id)?.status !== "broken_down";
    });
    for (const orderId of pool) {
      const waiting = orchestrator.getOrders().find((o) => o.id === orderId);
      if (waiting === undefined || reserved.has(orderId) || !free.some((v) => v.capacity >= waiting.demand)) continue;
      const out = shortestPath(graph, depotNodeId, waiting.nodeId);
      const back = shortestPath(graph, waiting.nodeId, depotNodeId);
      if (!out.reachable || !back.reachable) continue;
      const notYet = policies.timeWindows !== "ignore" && latestUsefulDeparture(waiting, out.distance) >= state.simTime;
      const tooLong = out.distance + back.distance + service > limit;
      expect(notYet || tooLong, label(`${what}: ${orderId} waits although a vehicle is free`)).toBe(true);
    }
  };

  let betweenEvents = 0;
  const advance = (target: number, what: string): void => {
    for (let t = engine.getState().simTime + step; t < target && engine.getState().status === "running"; t += step) {
      betweenEvents += orchestrator.advanceTo(t).departures.filter((a) => a.kind !== "released").length;
      verify(`${what} t=${String(t)}`);
    }
  };

  const nodeIds = [depotNodeId, ...new Set(orders.flatMap((o) => graph.getOutgoingEdges(o.nodeId).map((e) => e.toNodeId)))].sort();
  const edgeIds = [...new Set(orders.flatMap((o) => graph.getOutgoingEdges(o.nodeId).map((e) => e.id)))].sort();
  const log: string[] = [];
  const repairs: { readonly at: number; readonly vehicleId: string }[] = [];
  let time = 0;
  let outOfTime = 0;
  let resequenced = 0;
  let reservedTotal = 0;
  for (let k = 0; k < 20 && engine.getState().status === "running"; k++) {
    time += Math.floor(random() * 12) / 2 + (random() < 0.15 ? 25 : 0);
    const base = { id: `t${String(k)}`, effectiveTime: time };
    const roll = random();
    const closed = edgeIds.filter((edgeId) => graph.getEdge(edgeId).status === "closed");
    const broken = orchestrator.getVehicles().filter((v) => v.status === "broken_down").map((v) => v.id);
    const window = setup.windows && random() < 0.6 ? windowAt(time) : undefined;
    const duration = 1 + half(random() * 30);
    const estimate = setup.estimates && random() < 0.75;
    const due = repairs[0];
    let event: OperationalEvent;
    if (due !== undefined && due.at <= time) {
      // The announced repair, on time or late: due.at may lie before `time`.
      repairs.shift();
      event = { ...base, effectiveTime: Math.max(due.at, engine.getState().simTime), type: "vehicle_available", vehicleId: due.vehicleId };
      time = event.effectiveTime;
    } else if (roll < 0.16) event = { ...base, type: "road_closed", edgeId: pick(edgeIds) ?? "" };
    else if (roll < 0.28) event = { ...base, type: "road_reopened", edgeId: pick(closed) ?? pick(edgeIds) ?? "" };
    else if (roll < 0.46) event = { ...base, type: "travel_time_changed", edgeId: pick(edgeIds) ?? "", multiplier: pick([0.5, 1, 2, 3, 5]) ?? 1 };
    else if (roll < 0.54) event = { ...base, type: "order_cancelled", orderId: pick(orchestrator.getOrders())?.id ?? "" };
    else if (roll < 0.76) {
      event = {
        ...base, type: "order_created", orderId: `new-${String(k)}`, nodeId: pick(nodeIds) ?? "", demand: 1 + Math.floor(random() * 3),
        ...(window === undefined ? {} : { window }),
      };
    } else if (roll < 0.92) {
      const vehicleId = pick(vehicles)?.id ?? "";
      event = { ...base, type: "vehicle_broken_down", vehicleId, ...(estimate ? { expectedRepairDuration: duration } : {}) };
      // Back exactly on time, too late, or never.
      const really = pick([duration, duration, half(duration * 1.5), null]) ?? null;
      if (estimate && really !== null) {
        repairs.push({ at: time + really, vehicleId });
        repairs.sort((a, b) => a.at - b.at);
      }
    } else event = { ...base, type: "vehicle_available", vehicleId: pick(broken) ?? "v98" };

    advance(event.effectiveTime, `before ${event.type}`);
    const result = orchestrator.handle(event);
    const { repair } = result;
    betweenEvents += result.departures.filter((a) => a.kind !== "released").length;
    if (result.processing.status === "applied") events += 1;
    expect(repair?.status, label(JSON.stringify(event))).not.toBe("failed");
    if (repair !== null && "invariants" in repair) {
      expect(repair.invariants.violations, label(`${event.type} report`)).toEqual([]);
      const over = engine.getState().status === "completed";
      expect(
        repair.assignments.filter((a) => (a.kind === "insert_failed" || a.kind === "release_refused") && !(over && a.reason === "NOT_RUNNING")),
        label(JSON.stringify(event)),
      ).toEqual([]);
      const reported = repair.assignments.filter((a) => a.kind !== "released").map((a) => a.orderId);
      expect(new Set(reported).size, label(JSON.stringify(repair.assignments))).toBe(reported.length);
    }
    if (repair?.status === "completed") {
      for (const f of repair.fallbacks) {
        expect(f.kind === "failed" ? f.reason : "", label(JSON.stringify(f))).not.toMatch(/INCONSISTENT|INVALID|STALE|PROGRESS/);
        if (f.kind !== "replanned") continue;
        outOfTime += f.outOfTime?.length ?? 0;
        if (f.dropped.length + f.reinserted.length + (f.outOfTime?.length ?? 0) === 0) resequenced += 1;
      }
    }
    if (event.type === "order_cancelled" && result.processing.status === "applied") reserved.delete(event.orderId);
    if (event.type === "vehicle_available" && result.processing.status === "applied") {
      for (const [orderId, r] of [...reserved]) if (r.vehicleId === event.vehicleId) reserved.delete(orderId);
    }
    if (repair?.status === "vehicle_return") expect(repair.vehicleReturn.kind, label("return")).not.toBe("failed");
    if (repair?.status === "breakdown" && repair.breakdown.kind === "stopped") {
      const { repairWait, vehicleId } = repair.breakdown;
      expect(repairWait === undefined || setup.estimates).toBe(true);
      for (const orderId of repairWait?.waitingOrders ?? []) {
        reserved.set(orderId, { vehicleId, until: repairWait?.expectedAtSimTime ?? 0 });
        reservedTotal += 1;
      }
    }
    log.push(JSON.stringify([event, result.processing.status, repair, result.delayedReturns]));
    verify(`${event.type} at ${String(event.effectiveTime)}`);
  }

  // A rejected event does not move the clock: close at the same time in any case.
  if (engine.getState().status === "running" && engine.getState().simTime < time) {
    betweenEvents += orchestrator.advanceTo(time).departures.filter((a) => a.kind !== "released").length;
    verify("before the close");
  }
  orchestrator.close();
  advance(600, "end");
  orchestrator.advanceTo(Math.max(600, engine.getState().simTime));
  verify("the end");

  const state = engine.getState();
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
    const cancelled = order.status === "cancelled";
    const places = [delivered.has(order.id), cancelled, pool.has(order.id), kept.has(order.id), routed.has(order.id) && !cancelled];
    expect(places.filter(Boolean).length, label(`order ${order.id}`)).toBe(1);
  }

  return {
    waits: engine.getEvents().filter((e) => e.type === "vehicle.waiting").length,
    late: state.deliveries.filter((d) => (d.timing?.late ?? 0) > 0).length,
    reserved: reservedTotal,
    expired,
    outOfTime,
    betweenEvents,
    resequenced,
    final: JSON.stringify([state.deliveries, state.vehicles, state.completedAtSimTime]),
    log: log.join("\n"),
  };
}

const PRODUCT: Policies = { unreachablePolicy: "reassign", reserveVehicles: "dispatch", homeVehicles: "next_trip" };
const POLICIES: readonly Policies[] = [
  {},
  { unreachablePolicy: "reassign" },
  { reserveVehicles: "dispatch" },
  { unreachablePolicy: "reassign", homeVehicles: "next_trip" },
  { reserveVehicles: "dispatch", homeVehicles: "next_trip" },
  PRODUCT,
];
// The last ones stood out in much longer runs: their run never ended.
const SEEDS = [...Array.from({ length: 30 }, (_, i) => i + 1), 1197, 1249, 1433, 1762, 1791];
const FEWER = SEEDS.slice(0, 12);

describe("time under random event streams (M12)", () => {
  it.each(POLICIES.map((p) => [JSON.stringify(p), p] as const))("holds every invariant (policies %s)", (_label, policies) => {
    const sum = { waits: 0, late: 0, reserved: 0, expired: 0, outOfTime: 0, betweenEvents: 0, resequenced: 0 };
    for (const seed of SEEDS) {
      const maxRouteDuration = [Number.POSITIVE_INFINITY, 90, 60][seed % 3] as number;
      const outcome = run(seed, { policies: { ...policies, maxRouteDuration }, windows: true, estimates: true, step: 0.5 });
      for (const key of Object.keys(sum) as (keyof typeof sum)[]) sum[key] += outcome[key];
    }
    // The streams really exercise the feature.
    expect(sum.waits, "waits").toBeGreaterThan(30);
    expect(sum.late, "late").toBeGreaterThan(30);
    expect(sum.reserved, "reserved").toBeGreaterThan(10);
    expect(sum.expired, "expired").toBeGreaterThan(3);
    expect(sum.outOfTime, "out of time").toBeGreaterThan(5);
    expect(sum.resequenced, "re-sequenced").toBeGreaterThan(2);
    // Without a vehicle that may leave the depot, only a reservation can end.
    const mayLeave = policies.reserveVehicles === "dispatch" || policies.homeVehicles === "next_trip";
    expect(sum.betweenEvents, "between events").toBeGreaterThan(mayLeave ? 3 : 0);
  }, 120_000);

  it("gives the same result however time is split into steps", () => {
    for (const seed of SEEDS) {
      const setup = { policies: { ...PRODUCT, maxRouteDuration: 90 }, windows: true, estimates: true };
      const fine = run(seed, { ...setup, step: 0.5 });
      const coarse = run(seed, { ...setup, step: Number.POSITIVE_INFINITY });
      expect(coarse.final, `seed ${String(seed)}`).toBe(fine.final);
      expect(coarse.log, `seed ${String(seed)}`).toBe(fine.log);
    }
  }, 120_000);

  it("without windows, limit and estimates every plan is the one of M11", () => {
    for (const policies of POLICIES) {
      for (const seed of FEWER) {
        const setup = { windows: false, estimates: false, step: Number.POSITIVE_INFINITY };
        const plan = run(seed, { ...setup, policies: { ...policies, timeWindows: "plan" } });
        const ignore = run(seed, { ...setup, policies: { ...policies, timeWindows: "ignore" } });
        expect(plan.final, `seed ${String(seed)}`).toBe(ignore.final);
        expect(plan.log, `seed ${String(seed)}`).toBe(ignore.log);
      }
    }
  }, 120_000);
});
