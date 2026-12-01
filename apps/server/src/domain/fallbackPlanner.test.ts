import { describe, expect, it } from "vitest";

import { planFallback, type FallbackInput, type FallbackPlan } from "./fallbackPlanner.js";
import { checkFleetInvariants } from "./fleetInvariants.js";
import { RoadGraph } from "./RoadGraph.js";
import { planRouteRepairs } from "./routeRepair.js";
import { SimulationEngine } from "./simulation.js";
import type { Order, Route, RouteStop, Vehicle } from "./types.js";

function addNode(graph: RoadGraph, id: string): void {
  graph.addNode({ id, lat: 0, lng: 0 });
}

function addEdge(graph: RoadGraph, from: string, to: string, weight: number): void {
  graph.addEdge({ id: `${from}-${to}`, fromNodeId: from, toNodeId: to, baseWeight: weight });
}

/**
 * Directed ring: D-A 5, A-B 2, B-C 2, C-D 5, plus A-C 3, C-B 2, B-D 5.
 * The initial route for A, B, C is D-A | A-B | B-C | C-D.
 */
function ring(): RoadGraph {
  const graph = new RoadGraph();
  ["D", "A", "B", "C"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "A", 5);
  addEdge(graph, "A", "B", 2);
  addEdge(graph, "B", "C", 2);
  addEdge(graph, "C", "D", 5);
  addEdge(graph, "A", "C", 3);
  addEdge(graph, "C", "B", 2);
  addEdge(graph, "B", "D", 5);
  return graph;
}

const vehicle = (id: string): Vehicle => ({ id, label: id, capacity: 10, depotId: "d1", status: "idle" });
const order = (id: string, nodeId: string): Order => ({ id, nodeId, demand: 1, status: "pending" });

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  const stops: RouteStop[] = orderIds.map((orderId, index) => ({ orderId, sequenceNo: index + 1 }));
  return { id: `route-${vehicleId}`, vehicleId, version: 1, stops };
}

interface Fixture {
  readonly engine: SimulationEngine;
  readonly graph: RoadGraph;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
}

function fixture(): Fixture {
  const graph = ring();
  const orders = [order("A", "A"), order("B", "B"), order("C", "C")];
  const vehicles = [vehicle("v1")];
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [route("v1", "A", "B", "C")],
    orders,
    vehicles,
    closedEdgePolicy: "block",
  });
  engine.start();
  return { engine, graph, orders, vehicles };
}

function inputOf(fx: Fixture, extra: Partial<FallbackInput> = {}): FallbackInput {
  return {
    snapshot: fx.engine.getRouteProgressSnapshot(),
    graph: fx.graph,
    orders: fx.orders,
    vehicles: fx.vehicles,
    vehicleId: "v1",
    heldOrderIds: [],
    ...extra,
  };
}

function planOf(input: FallbackInput): FallbackPlan {
  const result = planFallback(input);
  if (!result.ok) {
    throw new Error(result.detail);
  }
  return result.plan;
}

function replanned(plan: FallbackPlan): Extract<FallbackPlan, { kind: "replanned" }> {
  expect(plan.kind).toBe("replanned");
  if (plan.kind !== "replanned") {
    throw new Error(plan.kind);
  }
  return plan;
}

function commit(fx: Fixture, plan: Extract<FallbackPlan, { kind: "replanned" }>): void {
  const result = fx.engine.replaceCommittedPlan({
    vehicleId: plan.vehicleId,
    expectedSimTime: plan.expectedSimTime,
    expectedRoute: plan.expectedRoute,
    expectedVehicleState: plan.expectedVehicleState,
    newRoute: plan.route,
  });
  if (!result.ok) {
    throw new Error(result.detail);
  }
}

function runChecked(fx: Fixture, held: ReadonlyMap<string, string>): void {
  for (let t = fx.engine.getState().simTime + 1; t <= 100; t++) {
    fx.engine.advanceTo(t);
    const report = checkFleetInvariants({
      snapshot: fx.engine.getRouteProgressSnapshot(),
      graph: fx.graph,
      orders: fx.orders,
      vehicles: fx.vehicles,
      heldOrders: held,
    });
    expect(report.violations).toEqual([]);
    if (fx.engine.getState().status === "completed") {
      return;
    }
  }
}

const delivered = (fx: Fixture): readonly string[] =>
  fx.engine.getState().deliveries.map((d) => d.orderId);

/** At t=2 (on D-A) close the completed-soon D-A and B-C: B can no longer reach C. */
function reorderScenario(): Fixture {
  const fx = fixture();
  fx.engine.advanceTo(2);
  fx.graph.closeEdge("D-A"); // in flight: unaffected, but B-D-A-C is gone
  fx.graph.closeEdge("B-C");
  return fx;
}

describe("planFallback: re-sequencing", () => {
  it("fixes what localized repair cannot: B -> C has no path, C -> B has", () => {
    const fx = reorderScenario();

    // M4 (fixed stop order) fails on leg 2, B -> C.
    const m4 = planRouteRepairs({
      snapshot: fx.engine.getRouteProgressSnapshot(),
      graph: fx.graph,
      affectedRoutes: [],
      orders: fx.orders,
      vehicles: fx.vehicles,
    });
    expect(m4.ok && m4.plans[0]).toMatchObject({ kind: "unrepairable", reason: "NO_PATH" });

    const plan = replanned(planOf(inputOf(fx)));
    expect(plan).toMatchObject({
      fromVersion: 1,
      toVersion: 2,
      sequence: ["C", "B"],
      dropped: [],
      reinserted: [],
      stillHeld: [],
      score: { infiniteLegs: 0, cost: 10 },
      limitReached: false,
    });
    expect(plan.initialScore.infiniteLegs).toBeGreaterThan(0);
    expect(plan.route.legs.map((leg) => leg.edgeIds)).toEqual([["D-A"], ["A-C"], ["C-B"], ["B-D"]]);
    expect(plan.route.legs[0] === plan.expectedRoute.legs[0]).toBe(true);

    commit(fx, plan);
    runChecked(fx, new Map());
    expect(delivered(fx)).toEqual(["A", "C", "B"]);
    expect(fx.engine.getState().simTime).toBe(15);
  });

  it("drops a stop no tour can reach and keeps serving the rest", () => {
    const fx = fixture();
    fx.engine.advanceTo(2);
    fx.graph.closeEdge("A-B");
    fx.graph.closeEdge("C-B"); // nothing leads to B any more

    const plan = replanned(planOf(inputOf(fx)));
    expect(plan).toMatchObject({ sequence: ["C"], dropped: ["B"], stillHeld: [] });

    commit(fx, plan);
    runChecked(fx, new Map([["B", "v1"]]));
    expect(delivered(fx)).toEqual(["A", "C"]);
  });

  it("reports DEPOT_UNREACHABLE when no tour can end at the depot", () => {
    const fx = fixture();
    fx.engine.advanceTo(2);
    fx.graph.closeEdge("C-D");
    fx.graph.closeEdge("B-D");

    expect(planOf(inputOf(fx))).toMatchObject({
      kind: "failed",
      reason: "DEPOT_UNREACHABLE",
    });
  });

  it("leaves a feasible plan alone (churn guard)", () => {
    const fx = fixture();
    fx.engine.advanceTo(2);
    expect(planOf(inputOf(fx))).toEqual({
      vehicleId: "v1",
      routeId: "route-v1",
      routeVersion: 1,
      kind: "unchanged",
      reason: "PLAN_ALREADY_FEASIBLE",
      stillHeld: [],
    });
  });

  it("has nothing to plan for a completed vehicle", () => {
    const fx = fixture();
    fx.engine.advanceTo(100);
    expect(planOf(inputOf(fx))).toMatchObject({ kind: "unchanged", reason: "NOTHING_MODIFIABLE" });
  });
});

describe("planFallback: cold start and churn guard (evaluation reference)", () => {
  /** v1 serves A, C, B: feasible but not the cheapest order (15 vs 14). */
  function acb(): Fixture {
    const graph = ring();
    const orders = [order("A", "A"), order("B", "B"), order("C", "C")];
    const vehicles = [vehicle("v1")];
    const engine = new SimulationEngine({
      graph,
      depot: { id: "d1", name: "Depot", nodeId: "D" },
      routes: [route("v1", "A", "C", "B")],
      orders,
      vehicles,
      closedEdgePolicy: "block",
    });
    engine.start();
    engine.advanceTo(2);
    return { engine, graph, orders, vehicles };
  }

  it("by default never re-plans a feasible route for a cheaper order", () => {
    expect(planOf(inputOf(acb()))).toMatchObject({ kind: "unchanged", reason: "PLAN_ALREADY_FEASIBLE" });
  });

  it("without the churn guard improves a feasible route", () => {
    const plan = replanned(planOf(inputOf(acb(), { churnGuard: false })));
    expect(plan.sequence).toEqual(["B", "C"]);
    expect(plan.score.cost).toBeLessThan(plan.initialScore.cost);
  });

  it("cold start ignores the current order", () => {
    const fx = acb();
    const plan = replanned(planOf(inputOf(fx, { churnGuard: false, start: "cold" })));
    expect(plan.sequence).toEqual(["B", "C"]);
    // The initial score is that of the nearest-neighbour start (B, C: 2+2+5),
    // not of the committed order A, C, B (10).
    expect(plan.initialScore).toEqual({ infiniteLegs: 0, cost: 9 });
  });

  it("reports an identical re-plan as unchanged", () => {
    const fx = fixture();
    fx.engine.advanceTo(2); // A, B, C is already the cheapest order
    expect(planOf(inputOf(fx, { churnGuard: false, start: "cold" }))).toMatchObject({
      kind: "unchanged",
      reason: "PLAN_ALREADY_FEASIBLE",
    });
  });
});

describe("planFallback: UNREACHABLE pool", () => {
  /** B dropped at t=2 and committed; returns the fixture at t=3. */
  function withHeldB(): Fixture {
    const fx = fixture();
    fx.engine.advanceTo(2);
    fx.graph.closeEdge("A-B");
    fx.graph.closeEdge("C-B");
    commit(fx, replanned(planOf(inputOf(fx))));
    fx.engine.advanceTo(3);
    return fx;
  }

  it("re-inserts a held order once it can be served again", () => {
    const fx = withHeldB();
    fx.graph.reopenEdge("C-B");

    const plan = replanned(planOf(inputOf(fx, { heldOrderIds: ["B"] })));
    expect(plan).toMatchObject({ sequence: ["C", "B"], reinserted: ["B"], stillHeld: [], dropped: [] });
    expect(plan.toVersion).toBe(3);

    commit(fx, plan);
    runChecked(fx, new Map());
    expect(delivered(fx)).toEqual(["A", "C", "B"]);
  });

  it("keeps holding an order that still cannot be served, without churn", () => {
    const fx = withHeldB();
    expect(planOf(inputOf(fx, { heldOrderIds: ["B"] }))).toMatchObject({
      kind: "unchanged",
      reason: "PLAN_ALREADY_FEASIBLE",
      stillHeld: ["B"],
    });
  });
});

describe("planFallback: input checks, limits, determinism", () => {
  it("rejects inconsistent input", () => {
    const fx = fixture();
    fx.engine.advanceTo(2);
    for (const extra of [
      { vehicleId: "v9" },
      { heldOrderIds: ["B"] }, // still on the route
      { heldOrderIds: ["Q"] }, // unknown order
    ]) {
      expect(planFallback(inputOf(fx, extra))).toMatchObject({
        ok: false,
        reason: "INCONSISTENT_INPUT",
      });
    }
  });

  it("passes the search limits through", () => {
    const fx = reorderScenario();
    // Cut off before any re-ordering move, the planner still returns a safe
    // plan, but a worse one: it drops a stop instead of re-ordering.
    const bounded = replanned(planOf(inputOf(fx, { maxEvaluations: 1 })));
    expect(bounded.limitReached).toBe(true);
    expect(bounded.score.infiniteLegs).toBe(0);
    expect(bounded.dropped.length).toBe(1);

    const unbounded = replanned(planOf(inputOf(fx)));
    expect(unbounded.dropped).toEqual([]);
  });

  it("is deterministic and pure", () => {
    const fx = reorderScenario();
    const snapshot = fx.engine.getRouteProgressSnapshot();
    const a = planFallback(inputOf(fx));
    const b = planFallback(inputOf(fx));
    expect(a).toEqual(b);
    expect(fx.engine.getRouteProgressSnapshot()).toEqual(snapshot);
  });
});
