import { describe, expect, it } from "vitest";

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

describe("churnBetween", () => {
  const m = (entries: Record<string, string[]>): Map<string, string[]> => new Map(Object.entries(entries));

  it("counts drops, additions and the minimum moves, not shifted positions", () => {
    expect(churnBetween(m({ v: ["a", "b", "c"] }), m({ v: ["a", "b", "c"] }))).toBe(0);
    expect(churnBetween(m({ v: ["a", "b", "c", "d"] }), m({ v: ["b", "c", "d"] }))).toBe(1); // drop a
    expect(churnBetween(m({ v: ["a", "b", "c"] }), m({ v: ["a", "c", "b"] }))).toBe(1); // move one
    expect(churnBetween(m({ v: ["b"] }), m({ v: ["b", "x"] }))).toBe(1); // re-insert x
    expect(churnBetween(m({ v: ["a", "b", "c"] }), m({ v: ["c", "b", "a"] }))).toBe(2);
  });
});

describe("benchmark report", () => {
  it("runs a small grid and renders CSV and markdown", () => {
    const config = { tiers: ["A"] as const, scenarios: ["S1_none", "S3_breakdown"] as const, seeds: [1, 2], strategies: STRATEGIES };
    const rows = runBenchmark(config);
    expect(rows).toHaveLength(2 * 2 * STRATEGIES.length);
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
          if (strategy === "fleetsync_reassign" || (scenario === "S3_breakdown" && reacts)) {
            // An order changes vehicle only by a release then a pool insertion.
            expect(m.reassignedOrders).toBeLessThanOrEqual(m.poolInsertions);
            expect(m.poolInsertions).toBeLessThanOrEqual(m.releasedOrders);
          } else if (scenario === "S3_breakdown") {
            // No reaction: every order the broken vehicle left is lost.
            expect(m).toMatchObject({ reassignedOrders: 0, poolInsertions: 0, unassignedOrders: m.releasedOrders });
          } else {
            expect(m.reassignedOrders).toBe(0);
            expect(m.unassignedOrders + m.releasedOrders + m.poolInsertions).toBe(0);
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
