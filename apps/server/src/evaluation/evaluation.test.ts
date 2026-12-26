import { describe, expect, it } from "vitest";

import { shortestPath } from "../domain/shortestPath.js";
import { percentile, runBenchmark, stat, toCsv, toMarkdown, CSV_COLUMNS } from "./benchmark.js";
import { generateInstance } from "./instance.js";
import { buildScenario, runBaseline, SCENARIOS } from "./scenarios.js";
import { churnBetween, nearestNeighbourRoutes, runStrategy, STRATEGIES } from "./strategies.js";

describe("generateInstance", () => {
  it("is a pure function of tier and seed", () => {
    const a = generateInstance("A", 3);
    const b = generateInstance("A", 3);
    expect({ orders: a.orders, vehicles: a.vehicles, routes: a.staticRoutes }).toEqual({
      orders: b.orders,
      vehicles: b.vehicles,
      routes: b.staticRoutes,
    });
    expect(a.buildGraph().getOutgoingEdges("n0_0")).toEqual(b.buildGraph().getOutgoingEdges("n0_0"));
    expect(generateInstance("A", 4).orders).not.toEqual(a.orders);
  });

  it("builds a fresh graph each time and a complete static plan", () => {
    const instance = generateInstance("A", 1);
    const g1 = instance.buildGraph();
    g1.closeEdge(g1.getOutgoingEdges("n0_0")[0]?.id as string);
    expect(instance.buildGraph().getOutgoingEdges("n0_0")[0]?.status).toBe("open");

    expect(instance.orders).toHaveLength(15);
    expect(instance.vehicles).toHaveLength(3);
    const assigned = instance.staticRoutes.flatMap((r) => r.stops.map((s) => s.orderId)).sort();
    expect(assigned).toEqual(instance.orders.map((o) => o.id).sort());
    expect(new Set(instance.orders.map((o) => o.nodeId)).size).toBe(15);
  });

  it("has one-way streets but stays strongly connected", () => {
    const instance = generateInstance("B", 2);
    const graph = instance.buildGraph();
    const nodes = Array.from({ length: 81 }, (_, i) => `n${String(Math.floor(i / 9))}_${String(i % 9)}`);
    const edges = nodes.flatMap((n) => graph.getOutgoingEdges(n));
    // A full bidirectional 9x9 grid has 2 * 2 * 9 * 8 = 288 edges.
    expect(edges.length).toBeLessThan(288);
    const reach = (forward: boolean): number => {
      const seen = new Set(["n0_0"]);
      const stack = ["n0_0"];
      while (stack.length > 0) {
        const at = stack.pop() as string;
        for (const e of edges) {
          const [from, to] = forward ? [e.fromNodeId, e.toNodeId] : [e.toNodeId, e.fromNodeId];
          if (from === at && !seen.has(to)) {
            seen.add(to);
            stack.push(to);
          }
        }
      }
      return seen.size;
    };
    expect(reach(true)).toBe(81);
    expect(reach(false)).toBe(81);
  });
});

describe("buildScenario", () => {
  const instance = generateInstance("A", 5);
  const baseline = runBaseline(instance);

  it("derives events inside the run, on edges the plan uses later", () => {
    expect(baseline.makespan).toBeGreaterThan(0);
    expect(buildScenario("S1_none", instance, baseline)).toEqual([]);

    const closure = buildScenario("S2_closure", instance, baseline);
    expect(closure).toHaveLength(1);
    const event = closure[0];
    if (event?.type !== "road_closed") throw new Error("expected a closure");
    expect(
      baseline.entries.some((e) => e.edgeId === event.edgeId && e.simTime > event.effectiveTime),
    ).toBe(true);

    const reopen = buildScenario("S2_closure_reopen", instance, baseline);
    expect(reopen.map((e) => e.type)).toEqual(["road_closed", "road_reopened"]);
    expect(buildScenario("S2_multi_closure", instance, baseline)).toHaveLength(3);
    expect(buildScenario("S2_retime", instance, baseline).every((e) => e.type === "travel_time_changed")).toBe(true);
  });

  it("isolation closes every edge into one future stop", () => {
    const events = buildScenario("S2_isolation", instance, baseline);
    const graph = instance.buildGraph();
    const targets = new Set(events.map((e) => (e.type === "road_closed" ? graph.getEdge(e.edgeId).toNodeId : "")));
    expect(targets.size).toBe(1);
    expect(events.length).toBeGreaterThan(0);
  });

  it("is deterministic and has unique event IDs", () => {
    for (const scenario of SCENARIOS) {
      const events = buildScenario(scenario, instance, baseline);
      expect(buildScenario(scenario, instance, baseline)).toEqual(events);
      expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
    }
  });
});

describe("S6_cancellation (M7.5)", () => {
  it("cancels ceil(10%) distinct orders at 25% of the makespan, each served later in the undisturbed run", () => {
    for (const [tier, seed] of [["A", 5], ["B", 2], ["C", 7]] as const) {
      const instance = generateInstance(tier, seed);
      const baseline = runBaseline(instance);
      const events = buildScenario("S6_cancellation", instance, baseline);
      const time = Math.max(1, Math.round(baseline.makespan * 0.25));

      expect(events).toHaveLength(Math.ceil(instance.orders.length * 0.1));
      const orderIds = events.map((e) => (e.type === "order_cancelled" ? e.orderId : ""));
      expect(new Set(orderIds).size).toBe(events.length);
      for (const event of events) {
        expect(event).toMatchObject({ type: "order_cancelled", effectiveTime: time });
        if (event.type === "order_cancelled") {
          expect(baseline.servedAt.get(event.orderId)).toBeGreaterThan(time);
        }
      }
    }
  });

  it("refuses to shrink the disruption when too few orders are eligible", () => {
    const instance = generateInstance("A", 5);
    const baseline = runBaseline(instance);
    expect(() => buildScenario("S6_cancellation", instance, { ...baseline, servedAt: new Map() })).toThrow(
      /S6_cancellation needs 2 orders/,
    );
  });

  it("no-repair strategies still drive the whole route; repair strategies save travel; nobody delivers a cancelled order", () => {
    const instance = generateInstance("B", 3);
    const baseline = runBaseline(instance);
    const events = buildScenario("S6_cancellation", instance, baseline);
    const cancelled = new Set(events.map((e) => (e.type === "order_cancelled" ? e.orderId : "")));
    const s1 = runStrategy("static_only", instance, [], { horizon: baseline.makespan * 6 });
    const run = (strategy: (typeof STRATEGIES)[number]) =>
      runStrategy(strategy, instance, events, { horizon: baseline.makespan * 6 });

    const so = run("static_only");
    expect(so).toMatchObject({ cancelledOrders: cancelled.size, completed: true, invariantViolations: 0 });
    expect(so.delivered).toBe(instance.orders.length - cancelled.size);
    expect(so.totalTravelTime).toBe(s1.totalTravelTime);
    expect(so.stopChurn).toBe(0);
    expect(so.skippedStops).toBe(cancelled.size); // drove to every cancelled stop

    const skippedByRepair: number[] = [];
    for (const strategy of ["cold", "fleetsync"] as const) {
      const m = run(strategy);
      expect(m).toMatchObject({ cancelledOrders: cancelled.size, completed: true, invariantViolations: 0 });
      expect(m.delivered).toBe(instance.orders.length - cancelled.size);
      expect(m.totalTravelTime).toBeLessThan(so.totalTravelTime);
      expect(m.affectingEvents).toBe(cancelled.size);
      skippedByRepair.push(m.skippedStops);
    }
    // Both remove every modifiable cancelled stop, so both skip exactly the
    // committed ones (the vehicle was on the final edge into them).
    expect(skippedByRepair[0]).toBe(skippedByRepair[1]);
    expect(skippedByRepair[0]).toBeLessThan(cancelled.size);
    expect(run("fleetsync").invertedPairs).toBe(0);
  });
});

describe("S3_breakdown (M9)", () => {
  it("breaks one vehicle at 25% of the makespan that still had an order to serve", () => {
    for (const [tier, seed] of [["A", 5], ["B", 2], ["C", 7]] as const) {
      const instance = generateInstance(tier, seed);
      const baseline = runBaseline(instance);
      const events = buildScenario("S3_breakdown", instance, baseline);
      const time = Math.max(1, Math.round(baseline.makespan * 0.25));
      expect(events).toHaveLength(1);
      const event = events[0];
      if (event?.type !== "vehicle_broken_down") throw new Error("expected a breakdown");
      expect(event.effectiveTime).toBe(time);
      const later = [...baseline.servedAt].filter(
        ([orderId, at]) => at > time && baseline.servedBy.get(orderId) === event.vehicleId,
      );
      expect(later.length).toBeGreaterThan(0);
    }
  });

  it("refuses to run without a vehicle that still has work", () => {
    const instance = generateInstance("A", 5);
    const baseline = runBaseline(instance);
    expect(() => buildScenario("S3_breakdown", instance, { ...baseline, servedAt: new Map() })).toThrow(
      /S3_breakdown needs a vehicle/,
    );
  });

  it("static-only loses exactly the orders the vehicle left; cold and FleetSync reassign them within capacity", () => {
    const reassigned = { cold: 0, fleetsync: 0, fleetsync_reassign: 0 };
    for (const [tier, seed] of [["A", 1], ["A", 2], ["B", 1]] as const) {
      const instance = generateInstance(tier, seed);
      const baseline = runBaseline(instance);
      const events = buildScenario("S3_breakdown", instance, baseline);
      const event = events[0];
      if (event?.type !== "vehicle_broken_down") throw new Error("expected a breakdown");
      const left = [...baseline.servedAt].filter(
        ([orderId, at]) => at > event.effectiveTime && baseline.servedBy.get(orderId) === event.vehicleId,
      ).length;
      const run = (strategy: (typeof STRATEGIES)[number]) =>
        runStrategy(strategy, instance, events, { horizon: baseline.makespan * 6 });

      expect(run("static_only")).toMatchObject({
        brokenVehicles: 1,
        releasedOrders: left,
        unassignedOrders: left,
        poolInsertions: 0,
        delivered: instance.orders.length - left,
        completed: true,
        affectingEvents: 1,
        invariantViolations: 0,
      });
      for (const strategy of ["cold", "fleetsync", "fleetsync_reassign"] as const) {
        const m = run(strategy);
        expect(m).toMatchObject({ brokenVehicles: 1, releasedOrders: left, blockedVehicles: 0, invariantViolations: 0 });
        expect(m.poolInsertions + m.unassignedOrders).toBe(left);
        expect(m.delivered).toBe(instance.orders.length - m.unassignedOrders);
        // The other vehicles' own stops never change vehicle.
        expect(m.reassignedOrders).toBe(m.poolInsertions);
        reassigned[strategy] += m.poolInsertions;
      }
    }
    // Same insertion planner, same capacity: here all three place as many.
    expect(reassigned.cold).toBeGreaterThan(0);
    expect(reassigned.fleetsync).toBe(reassigned.cold);
    expect(reassigned.fleetsync_reassign).toBe(reassigned.cold);
  });

  it("cold keeps nothing for a vehicle that breaks down while holding an unreachable order", () => {
    const instance = generateInstance("A", 5);
    const baseline = runBaseline(instance);
    const isolation = buildScenario("S2_isolation", instance, baseline);
    const first = isolation[0];
    if (first === undefined || first.type !== "road_closed") throw new Error("expected closures");
    const target = instance.buildGraph().getEdge(first.edgeId).toNodeId;
    const orderId = instance.orders.find((o) => o.nodeId === target)?.id ?? "";
    const vehicleId = baseline.servedBy.get(orderId) ?? "";
    for (const effectiveTime of [first.effectiveTime + 1, baseline.makespan - 1]) {
      const events = [...isolation, { id: "bd", type: "vehicle_broken_down" as const, effectiveTime, vehicleId }];
      for (const strategy of STRATEGIES) {
        const m = runStrategy(strategy, instance, events, { horizon: baseline.makespan * 6 });
        expect(`${strategy}: ${String(m.invariantViolations)}`).toBe(`${strategy}: 0`);
        if (strategy === "cold" || strategy === "fleetsync") {
          expect(m).toMatchObject({ unreachable: 0 });
          expect(m.unassignedOrders).toBeGreaterThan(0);
        }
      }
    }
  });
});

describe("cancelling a held order (M8.1)", () => {
  it("every strategy keeps the engine map consistent when an isolated (held) order is cancelled later", () => {
    const instance = generateInstance("A", 5);
    const baseline = runBaseline(instance);
    const isolation = buildScenario("S2_isolation", instance, baseline);
    const first = isolation[0];
    if (first === undefined || first.type !== "road_closed") throw new Error("expected closures");
    const target = instance.buildGraph().getEdge(first.edgeId).toNodeId;
    const isolatedOrder = instance.orders.find((o) => o.nodeId === target);
    if (isolatedOrder === undefined) throw new Error("no order at the isolated node");
    const events = [
      ...isolation,
      { id: "cancel-isolated", type: "order_cancelled" as const, effectiveTime: first.effectiveTime + 1, orderId: isolatedOrder.id },
    ];

    const run = (strategy: (typeof STRATEGIES)[number], withCancel: boolean) =>
      runStrategy(strategy, instance, withCancel ? events : isolation, { horizon: baseline.makespan * 6 });

    for (const strategy of STRATEGIES) {
      const m = run(strategy, true);
      expect(`${strategy}: ${String(m.invariantViolations)}`).toBe(`${strategy}: 0`);
      expect(m.unreachable).toBe(0); // no cancelled order is left in any held set
    }
    // Control: without the cancellation, cold and FleetSync hold the order.
    expect(run("cold", false).unreachable).toBe(1);
    expect(run("fleetsync", false).unreachable).toBe(1);
    // With it, the held order is cancelled (static-only still has it on its
    // blocked route). Naive's different routes had already delivered it, so
    // its cancellation is rejected as ORDER_ALREADY_DELIVERED.
    for (const strategy of ["static_only", "cold", "fleetsync"] as const) {
      expect(run(strategy, true).cancelledOrders).toBe(1);
    }
    expect(run("naive", true).cancelledOrders).toBe(0);
  });
});

describe("runStrategy", () => {
  const deterministic = (m: ReturnType<typeof runStrategy>): unknown => ({
    ...m,
    latencyMeanMs: 0,
    latencyMaxMs: 0,
    latenciesMs: [],
  });

  it("never violates a fleet invariant, in any scenario or strategy", () => {
    for (const seed of [1, 2, 3]) {
      const instance = generateInstance("A", seed);
      const baseline = runBaseline(instance);
      for (const scenario of SCENARIOS) {
        const events = buildScenario(scenario, instance, baseline);
        for (const strategy of STRATEGIES) {
          const metrics = runStrategy(strategy, instance, events, { horizon: baseline.makespan * 6 });
          expect(`${scenario}/${strategy}: ${String(metrics.invariantViolations)}`).toBe(`${scenario}/${strategy}: 0`);
          expect(metrics.delivered + metrics.unreachable).toBeLessThanOrEqual(metrics.totalOrders);
        }
      }
    }
  });

  it("without disruptions every strategy delivers everything; repair strategies equal the static plan", () => {
    const instance = generateInstance("A", 2);
    const baseline = runBaseline(instance);
    const results = STRATEGIES.map((s) => runStrategy(s, instance, [], { horizon: baseline.makespan * 6 }));
    for (const r of results) {
      expect(r).toMatchObject({ delivered: 15, completed: true, routeChanges: 0, stopChurn: 0 });
    }
    const [, staticOnly, cold, fleetsync] = results;
    expect(staticOnly?.makespan).toBe(baseline.makespan);
    expect(cold?.totalTravelTime).toBe(staticOnly?.totalTravelTime);
    expect(fleetsync?.totalTravelTime).toBe(staticOnly?.totalTravelTime);
  });

  it("is deterministic apart from wall-clock latency", () => {
    const instance = generateInstance("A", 4);
    const baseline = runBaseline(instance);
    const events = buildScenario("S2_multi_closure", instance, baseline);
    for (const strategy of STRATEGIES) {
      expect(deterministic(runStrategy(strategy, instance, events, { horizon: baseline.makespan * 6 }))).toEqual(
        deterministic(runStrategy(strategy, instance, events, { horizon: baseline.makespan * 6 })),
      );
    }
  });

  it("only the repair strategies re-plan; FleetSync uses the fallback on isolation", () => {
    let fallbacks = 0;
    for (const seed of [1, 2, 3, 4]) {
      const instance = generateInstance("A", seed);
      const baseline = runBaseline(instance);
      const events = buildScenario("S2_isolation", instance, baseline);
      const run = (s: (typeof STRATEGIES)[number]): ReturnType<typeof runStrategy> =>
        runStrategy(s, instance, events, { horizon: baseline.makespan * 6 });
      expect(run("static_only").routeChanges).toBe(0);
      expect(run("naive").routeChanges).toBe(0);
      fallbacks += run("fleetsync").fallbackEvents;
    }
    expect(fallbacks).toBeGreaterThan(0);
  });

  it("naive routes cover every order within capacity", () => {
    const instance = generateInstance("B", 1);
    const routes = nearestNeighbourRoutes(instance, instance.buildGraph());
    const ids = routes.flatMap((r) => r.stops.map((s) => s.orderId)).sort();
    expect(ids).toEqual(instance.orders.map((o) => o.id).sort());
    for (const r of routes) {
      const load = r.stops.reduce((sum, s) => sum + (instance.orders.find((o) => o.id === s.orderId)?.demand ?? 0), 0);
      expect(load).toBeLessThanOrEqual(instance.vehicles[0]?.capacity ?? 0);
    }
  });
});

describe("S4_new_orders (M10)", () => {
  it("creates ceil(10%) orders on free nodes, spread over 10% to 50% of the makespan", () => {
    for (const [tier, count, seed] of [["A", 2, 5], ["B", 4, 5], ["C", 9, 1], ["C", 9, 2], ["C", 9, 3], ["C", 9, 4]] as const) {
      const instance = generateInstance(tier, seed);
      const baseline = runBaseline(instance);
      const events = buildScenario("S4_new_orders", instance, baseline);
      expect(events).toHaveLength(count);
      expect(buildScenario("S4_new_orders", instance, baseline)).toEqual(events);
      expect(events[0]?.effectiveTime).toBe(Math.max(1, Math.round(baseline.makespan * 0.1)));
      expect(events.at(-1)?.effectiveTime).toBe(Math.round(baseline.makespan * 0.5));
      const times = events.map((e) => e.effectiveTime);
      expect([...times].sort((a, b) => a - b)).toEqual(times);

      const taken = new Set([instance.depot.nodeId, ...instance.orders.map((o) => o.nodeId)]);
      const graph = instance.buildGraph();
      for (const e of events) {
        if (e.type !== "order_created") throw new Error("expected order_created");
        expect(graph.hasNode(e.nodeId)).toBe(true);
        expect(taken.has(e.nodeId)).toBe(false);
        taken.add(e.nodeId); // no two new orders share a node either
        expect([1, 2, 3]).toContain(e.demand);
      }
    }
  });

  it("no reaction loses them; cold and FleetSync take the same ones; the product arm never takes fewer", () => {
    let served = 0;
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const instance = generateInstance("A", seed);
      const baseline = runBaseline(instance);
      const events = buildScenario("S4_new_orders", instance, baseline);
      const run = (s: (typeof STRATEGIES)[number]): ReturnType<typeof runStrategy> =>
        runStrategy(s, instance, events, { horizon: baseline.makespan * 6 });
      const quiet = runStrategy("static_only", instance, [], { horizon: baseline.makespan * 6 });

      const lost = run("static_only"); // both orders are never served
      expect(lost).toMatchObject({
        totalOrders: 17, createdOrders: 2, createdDelivered: 0, createdWaitTotal: 0, unassignedOrders: 2,
        delivered: 15, totalTravelTime: quiet.totalTravelTime, affectingEvents: 2, invariantViolations: 0,
      });
      const cold = run("cold");
      const fs = run("fleetsync");
      const full = run("fleetsync_full");
      for (const m of [cold, fs, full]) {
        expect(m).toMatchObject({ totalOrders: 17, invariantViolations: 0, completed: true });
        expect(m.delivered).toBe(15 + m.createdDelivered);
        expect(m.createdDelivered + m.unassignedOrders).toBe(2);
        expect(m.createdWaitTotal > 0).toBe(m.createdDelivered > 0);
      }
      expect(run("fleetsync_reassign")).toMatchObject({ delivered: fs.delivered, totalTravelTime: fs.totalTravelTime });
      expect(full.delivered).toBeGreaterThanOrEqual(fs.delivered);
      expect(fs.dispatchedVehicles + cold.dispatchedVehicles).toBe(0);
      expect(cold.createdDelivered).toBe(fs.createdDelivered);
      served += fs.createdDelivered;
    }
    expect(served).toBeGreaterThan(0);
  });

  it("the product arm sends a parked vehicle out when the others are full", () => {
    // Same instance, plus one vehicle the static plan does not know about, and
    // capacities cut to what each route already carries: nobody has room.
    const base = generateInstance("A", 1);
    const load = (vehicleId: string): number =>
      base.staticRoutes
        .filter((r) => r.vehicleId === vehicleId)
        .flatMap((r) => r.stops)
        .reduce((sum, s) => sum + (base.orders.find((o) => o.id === s.orderId)?.demand ?? 0), 0);
    const spare = { id: "v99", label: "Spare", capacity: 20, depotId: base.depot.id, status: "idle" as const };
    const instance = { ...base, vehicles: [...base.vehicles.map((v) => ({ ...v, capacity: load(v.id) })), spare] };
    const baseline = runBaseline(instance);
    const events = buildScenario("S4_new_orders", instance, baseline);
    const options = { horizon: baseline.makespan * 6 };
    expect(runStrategy("fleetsync", instance, events, options)).toMatchObject({ createdDelivered: 0, unassignedOrders: 2 });
    const full = runStrategy("fleetsync_full", instance, events, options);
    // The first order comes at t=9 and the spare is back at t=38; the second
    // comes at t=47, and a vehicle that is home is never sent out again (M8, Q3).
    expect(events.map((e) => e.effectiveTime)).toEqual([9, 47]);
    expect(full).toMatchObject({
      createdDelivered: 1, unassignedOrders: 1, dispatchedVehicles: 1, dispatchedOrders: 1, poolInsertions: 0,
      vehiclesUsed: 4, invariantViolations: 0, completed: true,
    });
    // Sent out the moment it arrived: the wait is the drive from the depot.
    const first = events[0];
    if (first?.type !== "order_created") throw new Error("expected order_created");
    expect(full.createdWaitTotal).toBe(shortestPath(instance.buildGraph(), instance.depot.nodeId, first.nodeId).distance);
  });
});

describe("S3_breakdown_return and next trips (M11)", () => {
  it("repairs the same vehicle at 50% of the makespan", () => {
    for (const seed of [1, 2, 3]) {
      const instance = generateInstance("B", seed);
      const baseline = runBaseline(instance);
      const [broken, repaired, ...rest] = buildScenario("S3_breakdown_return", instance, baseline);
      expect(rest).toEqual([]);
      if (broken?.type !== "vehicle_broken_down" || repaired?.type !== "vehicle_available") throw new Error("wrong events");
      expect(repaired.vehicleId).toBe(broken.vehicleId);
      expect([broken.effectiveTime, repaired.effectiveTime]).toEqual([
        Math.max(1, Math.round(baseline.makespan * 0.25)), Math.round(baseline.makespan * 0.5),
      ]);
      expect([...baseline.servedAt].some(([o, t]) => baseline.servedBy.get(o) === broken.vehicleId && t > broken.effectiveTime)).toBe(true);
    }
  });

  it("a repaired vehicle saves every order in every strategy; without re-planning it takes the whole delay", () => {
    for (const [tier, seed] of [["A", 1], ["A", 2], ["A", 3], ["A", 4], ["B", 1], ["B", 2], ["B", 3]] as const) {
      const instance = generateInstance(tier, seed);
      const all = instance.orders.length;
      const baseline = runBaseline(instance);
      const events = buildScenario("S3_breakdown_return", instance, baseline);
      const options = { horizon: baseline.makespan * 6 };
      const quiet = runStrategy("static_only", instance, [], options);
      const run = (s: (typeof STRATEGIES)[number]): ReturnType<typeof runStrategy> => runStrategy(s, instance, events, options);
      const resumed = run("static_only");
      // Same roads, same stops in the same order, only later: every order it
      // had left comes exactly the length of the breakdown later.
      const delay = (events[1]?.effectiveTime ?? 0) - (events[0]?.effectiveTime ?? 0);
      expect(resumed.deliveryTimeTotal).toBeCloseTo(quiet.deliveryTimeTotal + delay * resumed.releasedOrders, 6);
      expect(resumed).toMatchObject({
        delivered: all, returnedVehicles: 1, brokenVehicles: 0, totalTravelTime: quiet.totalTravelTime, invariantViolations: 0, completed: true, affectingEvents: 2,
      });
      for (const s of ["cold", "fleetsync", "fleetsync_reassign", "fleetsync_full", "fleetsync_multitrip"] as const) {
        expect(run(s)).toMatchObject({ delivered: all, returnedVehicles: 1, unassignedOrders: 0, invariantViolations: 0, completed: true });
      }
    }
  });

  it("the multi-trip arm serves later what the full arm leaves behind, and never less", () => {
    let more = 0;
    for (const scenario of ["S3_breakdown", "S4_new_orders"] as const) {
      for (const seed of [1, 2, 3, 4, 5, 6]) {
        const instance = generateInstance("A", seed);
        const baseline = runBaseline(instance);
        const events = buildScenario(scenario, instance, baseline);
        const options = { horizon: baseline.makespan * 6 };
        const full = runStrategy("fleetsync_full", instance, events, options);
        const trips = runStrategy("fleetsync_multitrip", instance, events, options);
        expect(trips).toMatchObject({ delivered: trips.totalOrders, unassignedOrders: 0, invariantViolations: 0, completed: true });
        expect(trips.vehiclesUsed).toBeLessThanOrEqual(full.vehiclesUsed);
        if (full.unassignedOrders > 0) {
          more += 1;
          expect(trips.nextTrips).toBeGreaterThan(0);
          // A later order may also join a vehicle that is already on its next trip.
          expect(trips.poolInsertions + trips.nextTripOrders).toBeGreaterThanOrEqual(full.poolInsertions + full.unassignedOrders);
          expect(trips.totalTravelTime).toBeGreaterThan(full.totalTravelTime);
          // Every order of a new trip is an added stop, also between events.
          expect(trips.stopChurn).toBeGreaterThan(full.stopChurn);
        } else {
          const { latencyMeanMs: _a, latencyMaxMs: _b, latenciesMs: _c, strategy: _d, makespan: _e, ...a } = full;
          const { latencyMeanMs: _f, latencyMaxMs: _g, latenciesMs: _h, strategy: _i, makespan: _j, ...b } = trips;
          expect(b).toEqual(a);
        }
      }
    }
    expect(more).toBeGreaterThan(0);
  });

  it("stop churn counts every order that was given to a vehicle, also between events", () => {
    // Vehicles with exactly the room their route needs: every new order has to
    // wait for one to get home, and more orders come while others are waiting.
    let trips = 0;
    for (const seed of [1, 2, 3, 4, 5]) {
      const base = generateInstance("B", seed);
      const load = (vehicleId: string): number =>
        base.staticRoutes
          .filter((r) => r.vehicleId === vehicleId)
          .flatMap((r) => r.stops)
          .reduce((sum, s) => sum + (base.orders.find((o) => o.id === s.orderId)?.demand ?? 0), 0);
      const instance = { ...base, vehicles: base.vehicles.map((v) => ({ ...v, capacity: load(v.id) })) };
      const baseline = runBaseline(instance);
      const m = runStrategy("fleetsync_multitrip", instance, buildScenario("S4_new_orders", instance, baseline), { horizon: baseline.makespan * 6 });
      expect(m).toMatchObject({ createdDelivered: 4, unassignedOrders: 0, invariantViolations: 0 });
      expect(m.stopChurn).toBe(m.poolInsertions + m.dispatchedOrders + m.nextTripOrders);
      trips += m.nextTrips;
    }
    expect(trips).toBeGreaterThan(5);
  });
});

describe("churnBetween", () => {
  const m = (entries: Record<string, string[]>): Map<string, string[]> => new Map(Object.entries(entries));

  it("counts drops, additions and the minimum moves, not shifted positions", () => {
    expect(churnBetween(m({ v: ["a", "b", "c"] }), m({ v: ["a", "b", "c"] }))).toBe(0);
    expect(churnBetween(m({ v: ["a", "b", "c", "d"] }), m({ v: ["b", "c", "d"] }))).toBe(1); // drop a
    expect(churnBetween(m({ v: ["a", "b", "c"] }), m({ v: ["a", "c", "b"] }))).toBe(1); // move one
    expect(churnBetween(m({ v: ["b"] }), m({ v: ["b", "x"] }))).toBe(1); // re-insert x
    expect(churnBetween(m({ v: ["a", "b", "c"] }), m({ v: ["c", "b", "a"] }))).toBe(2);
    expect(churnBetween(m({ v: ["a"] }), m({ v: ["a"], w: ["x", "y"] }))).toBe(2); // w was sent out (M10)
  });
});

describe("benchmark report", () => {
  it("runs a small grid and renders CSV and markdown", () => {
    const config = { tiers: ["A"] as const, scenarios: ["S1_none", "S3_breakdown", "S4_new_orders", "S3_breakdown_return"] as const, seeds: [1, 2], strategies: STRATEGIES };
    const rows = runBenchmark(config);
    expect(rows).toHaveLength(4 * 2 * STRATEGIES.length);
    const csv = toCsv(rows).trim().split("\n");
    expect(csv[0]).toBe(CSV_COLUMNS.join(","));
    expect(csv).toHaveLength(rows.length + 1);
    const md = toMarkdown(rows, config, "test");
    expect(md).toContain("## Tier A");
    expect(md).toContain("### S3_breakdown");
    expect(md).toContain("broken-down vehicles = 2; orders released/reassigned/left unassigned: static_only ");
    expect(md).toContain("| fleetsync |");
    expect(md).toContain("| fleetsync_reassign |");
    expect(md).toContain("| Reassignment (M8.5) |");
    expect(md).toContain("Paired by seed (reassign - keep)");
    expect(md).toContain("### S4_new_orders");
    expect(md).toContain("new orders = 4; delivered/left unassigned/vehicles sent out/mean time to delivery: static_only 0/4/0/N/A, cold ");
    expect(md).toContain("| Product policies (M10) |");
    expect(md).toContain("Paired by seed (full - keep)");
    expect(md).toContain("### S3_breakdown_return");
    expect(md).toContain("broken-down vehicles = 2 (repaired later: 2); orders released/reassigned/left unassigned: static_only ");
    expect(md).toContain("| Next trips (M11) |");
    expect(md).toContain("Paired by seed (multitrip - keep)");
  });

  it("fleetsync_reassign sends an isolated stop to the pool instead of keeping it (M8.5)", () => {
    const instance = generateInstance("A", 2);
    const baseline = runBaseline(instance);
    const events = buildScenario("S2_isolation", instance, baseline);
    const options = { horizon: baseline.makespan * 6 };
    const keep = runStrategy("fleetsync", instance, events, options);
    const reassign = runStrategy("fleetsync_reassign", instance, events, options);
    expect(keep.unreachable).toBe(1);
    expect(keep.releasedOrders + keep.unassignedOrders).toBe(0);
    // No vehicle can reach an isolated stop: released, never inserted, unserved.
    expect(reassign).toMatchObject({ unreachable: 0, unassignedOrders: 1, releasedOrders: 1, poolInsertions: 0, invariantViolations: 0 });
    expect(reassign.delivered).toBe(keep.delivered);
  });

  it("computes nearest-rank percentiles", () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(percentile([7], 95)).toBe(7);
  });

  it("disruption metrics: committed progress always kept, reassignment only through the pool, bounded rates", () => {
    for (const seed of [1, 2, 3]) {
      const instance = generateInstance("A", seed);
      const baseline = runBaseline(instance);
      for (const scenario of SCENARIOS) {
        const events = buildScenario(scenario, instance, baseline);
        for (const strategy of STRATEGIES) {
          const m = runStrategy(strategy, instance, events, { horizon: baseline.makespan * 6 });
          expect(m.committedPreserved).toBe(m.committedChecked);
          const reacts = strategy !== "naive" && strategy !== "static_only";
          const breakdown = scenario === "S3_breakdown" || scenario === "S3_breakdown_return";
          const placed = m.poolInsertions + m.dispatchedOrders + m.returnedOrders + m.nextTripOrders;
          if (scenario === "S4_new_orders") {
            // A new order had no vehicle before, so nothing is "reassigned".
            expect(m).toMatchObject({ reassignedOrders: 0, releasedOrders: 0, unassignedOrders: m.createdOrders - placed });
            if (!reacts) expect(placed).toBe(0);
          } else if (["fleetsync_reassign", "fleetsync_full", "fleetsync_multitrip"].includes(strategy) || (breakdown && reacts)) {
            // An order changes vehicle only by a release, then an insertion or a dispatch.
            expect(m.reassignedOrders).toBeLessThanOrEqual(placed);
            expect(placed).toBeLessThanOrEqual(m.releasedOrders);
          } else if (scenario === "S3_breakdown_return") {
            // No re-planning: a repaired vehicle resumes with exactly what it left.
            expect(m).toMatchObject({ poolInsertions: 0, returnedOrders: m.releasedOrders, unassignedOrders: 0, delivered: m.totalOrders });
          } else if (scenario === "S3_breakdown") {
            // No reaction: every order the broken vehicle left is lost.
            expect(m).toMatchObject({ reassignedOrders: 0, poolInsertions: 0, unassignedOrders: m.releasedOrders });
          } else {
            expect(m.reassignedOrders).toBe(0);
            expect(m.unassignedOrders + m.releasedOrders + m.poolInsertions).toBe(0);
          }
          if (strategy !== "fleetsync_full" && strategy !== "fleetsync_multitrip") {
            expect(m.dispatchedVehicles + m.dispatchedOrders).toBe(0);
          }
          if (strategy !== "fleetsync_multitrip") {
            expect(m.nextTrips + m.nextTripOrders).toBe(0);
          }
          if (scenario !== "S3_breakdown_return") {
            expect(m.returnedVehicles + m.returnedOrders).toBe(0);
          }
          if (scenario !== "S4_new_orders") {
            expect(m.createdOrders + m.createdDelivered + m.createdWaitTotal).toBe(0);
          }
          expect(m.brokenVehicles).toBeLessThanOrEqual(scenario === "S3_breakdown" ? 1 : 0);
          expect(m.modifiedRoutes).toBeLessThanOrEqual(m.activeRoutes);
          expect(m.invertedPairs).toBeLessThanOrEqual(m.comparablePairs);
          expect(m.latenciesMs).toHaveLength(events.length);
          if (strategy === "naive" || strategy === "static_only") {
            expect(m.modifiedRoutes + m.invertedPairs).toBe(0);
          }
        }
      }
    }
  });

  it("computes mean and sample SD", () => {
    expect(stat([2, 4, 4, 4, 5, 5, 7, 9])).toMatchObject({ mean: 5, n: 8 });
    expect(stat([2, 4, 4, 4, 5, 5, 7, 9]).sd).toBeCloseTo(2.138, 3);
    expect(stat([3])).toEqual({ mean: 3, sd: 0, n: 1 });
  });
});
