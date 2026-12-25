import { describe, expect, it } from "vitest";

import { checkFleetInvariants } from "./fleetInvariants.js";
import { planInsertion, planInsertionModeB, type InsertionInput, type InsertionPlan, type ModeBPlan } from "./insertionPlanner.js";
import { RoadGraph } from "./RoadGraph.js";
import { SimulationEngine } from "./simulation.js";
import type { Order, Route, RouteStop, Vehicle } from "./types.js";

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function addNode(graph: RoadGraph, id: string): void {
  graph.addNode({ id, lat: 0, lng: 0 });
}

function addEdge(graph: RoadGraph, from: string, to: string, weight: number): void {
  graph.addEdge({ id: `${from}-${to}`, fromNodeId: from, toNodeId: to, baseWeight: weight });
}

/**
 * Graph G: D -> A (5), A -> D (5), A -> B (2), B -> C (2), A -> C (3),
 * C -> D (5), B -> D (5), C -> X (1), X -> D (5), D -> X (9); W is isolated.
 */
function graphG(): RoadGraph {
  const graph = new RoadGraph();
  ["D", "A", "B", "C", "X", "W"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "A", 5);
  addEdge(graph, "A", "D", 5);
  addEdge(graph, "A", "B", 2);
  addEdge(graph, "B", "C", 2);
  addEdge(graph, "A", "C", 3);
  addEdge(graph, "C", "D", 5);
  addEdge(graph, "B", "D", 5);
  addEdge(graph, "C", "X", 1);
  addEdge(graph, "X", "D", 5);
  addEdge(graph, "D", "X", 9);
  return graph;
}

const vehicle = (id: string, capacity = 10): Vehicle => ({ id, label: id, capacity, depotId: "d1", status: "idle" });
const order = (id: string, nodeId: string): Order => ({ id, nodeId, demand: 1, status: "pending" });

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  const stops: RouteStop[] = orderIds.map((orderId, index) => ({ orderId, sequenceNo: index + 1 }));
  return { id: `route-${vehicleId}`, vehicleId, version: 1, stops };
}

interface World {
  readonly graph: RoadGraph;
  readonly engine: SimulationEngine;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
}

/**
 * v1 serves A, B: legs D-A, A-B, B-D. v2 serves C: legs D-A-C (8), C-D.
 * E (at X) and Q (at the isolated node W) are unassigned.
 */
function worldG(vehicles = [vehicle("v1"), vehicle("v2")], extra?: (graph: RoadGraph) => void): World {
  const graph = graphG();
  extra?.(graph);
  const orders = [order("A", "A"), order("B", "B"), order("C", "C"), order("E", "X"), order("Q", "W")];
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [route("v1", "A", "B"), route("v2", "C")],
    orders,
    vehicles,
    closedEdgePolicy: "block",
  });
  engine.start();
  return { graph, engine, orders, vehicles };
}

function inputFor(w: World, orderId: string): InsertionInput {
  return {
    snapshot: w.engine.getRouteProgressSnapshot(),
    graph: w.graph,
    orders: w.orders,
    vehicles: w.vehicles,
    assignments: w.engine.getOrderAssignments(),
    orderId,
  };
}

function inserted(w: World, orderId: string): Extract<InsertionPlan, { kind: "inserted" }> {
  const result = planInsertion(inputFor(w, orderId));
  if (!result.ok || result.plan.kind !== "inserted") {
    throw new Error(`expected an insertion: ${JSON.stringify(result)}`);
  }
  return result.plan;
}

function commit(w: World, p: Extract<InsertionPlan, { kind: "inserted" }>): void {
  const result = w.engine.replaceCommittedPlan({
    vehicleId: p.vehicleId,
    expectedSimTime: p.expectedSimTime,
    expectedRoute: p.expectedRoute,
    expectedVehicleState: p.expectedVehicleState,
    newRoute: p.route,
  });
  expect(result.ok, result.ok ? "" : result.detail).toBe(true);
}

function runChecked(w: World, until: number): void {
  for (let t = w.engine.getState().simTime; t <= until; t += 0.5) {
    w.engine.advanceTo(t);
    const report = checkFleetInvariants({
      snapshot: w.engine.getRouteProgressSnapshot(),
      graph: w.graph,
      orders: w.orders,
      vehicles: w.vehicles,
      deliveries: w.engine.getState().deliveries,
      assignments: w.engine.getOrderAssignments(),
    });
    expect(report.violations, `t=${String(t)}`).toEqual([]);
  }
}

const candidates = (p: Extract<InsertionPlan, { kind: "inserted" }>): [string, number, number][] =>
  p.candidates.map((c) => [c.vehicleId, c.legIndex, c.delta]);

// ---------------------------------------------------------------------------
// choice and cost
// ---------------------------------------------------------------------------

describe("planInsertion: cheapest feasible insertion (M8.2)", () => {
  it("evaluates every modifiable position of every vehicle and picks the lowest delta", () => {
    // t=0: v1 on D-A (final edge of leg 0): positions legs 1 and 2.
    //      v2 on D-A (first of two edges of leg 0): positions leg 0 (from A) and leg 1.
    //   v1 leg 1 (A->B): c(A,X)=4 + c(X,B)=12 - 2 = 14
    //   v1 leg 2 (B->D): c(B,X)=3 + c(X,D)=5 - 5 = 3
    //   v2 leg 0 (A->C, after the kept D-A): c(A,X)=4 + c(X,C)=13 - 3 = 14
    //   v2 leg 1 (C->D): c(C,X)=1 + c(X,D)=5 - 5 = 1
    const w = worldG();
    const p = inserted(w, "E");

    expect(candidates(p)).toEqual([
      ["v2", 1, 1],
      ["v1", 2, 3],
      ["v1", 1, 14], // tie at 14: vehicle ID, then position
      ["v2", 0, 14],
    ]);
    expect(p).toMatchObject({ vehicleId: "v2", legIndex: 1, position: 1, delta: 1, fromVersion: 1, toVersion: 2 });
    expect(p.route.legs.map((l) => [l.legIndex, l.kind, l.fromNodeId, l.toNodeId, l.arrivalOrderId, l.arrivalSequenceNo, l.edgeIds])).toEqual([
      [0, "depot_to_stop", "D", "C", "C", 1, ["D-A", "A-C"]],
      [1, "stop_to_stop", "C", "X", "E", 2, ["C-X"]],
      [2, "stop_to_depot", "X", "D", null, null, ["X-D"]],
    ]);

    commit(w, p);
    expect(w.engine.getOrderAssignments().find((a) => a.orderId === "E")).toMatchObject({ state: "assigned", vehicleId: "v2" });
    runChecked(w, 30);
    expect(w.engine.getState().deliveries.map((d) => [d.orderId, d.vehicleId])).toContainEqual(["E", "v2"]);
  });

  it("breaks a tie within one vehicle by the earlier position", () => {
    // F sits at B, v1's own stop: inserting before B (leg 1) or after B
    // (leg 2) both cost 0; the earlier position wins.
    const graph = graphG();
    const orders = [order("A", "A"), order("B", "B"), order("C", "C"), order("F", "B")];
    const vehicles = [vehicle("v1"), vehicle("v2")];
    const engine = new SimulationEngine({
      graph,
      depot: { id: "d1", name: "Depot", nodeId: "D" },
      routes: [route("v1", "A", "B"), route("v2", "C")],
      orders,
      vehicles,
      closedEdgePolicy: "block",
    });
    engine.start();
    const w = { graph, engine, orders, vehicles };
    const p = inserted(w, "F");
    expect(candidates(p).slice(0, 2)).toEqual([
      ["v1", 1, 0],
      ["v1", 2, 0],
    ]);
    expect(p).toMatchObject({ vehicleId: "v1", legIndex: 1, position: 0 });
    commit(w, p);
    runChecked(w, 30);
    expect(engine.getState().deliveries.filter((d) => d.vehicleId === "v1").map((d) => d.orderId)).toEqual(["A", "F", "B"]);
  });

  it("respects capacity from the engine map", () => {
    const w = worldG([vehicle("v1"), vehicle("v2", 1)]); // v2 is full with C
    const p = inserted(w, "E");
    expect(p).toMatchObject({ vehicleId: "v1", legIndex: 2, delta: 3 });
    expect(p.candidates.every((c) => c.vehicleId === "v1")).toBe(true);
  });

  it("prices the replaced leg at its actual edges and current weights, not its stored duration", () => {
    const w = worldG();
    // B-D becomes 3x slower without any repair: the kept leg B->D now costs
    // 15 at current weights, while its stored duration is still 5, and the
    // current shortest B->D (B-C-D) costs 7.
    w.graph.setTravelTimeMultiplier("B-D", 3);
    const v1 = w.engine.getRouteProgressSnapshot().routes.find((r) => r.vehicleId === "v1");
    expect(v1?.legs[2]?.duration).toBe(5);

    const p = inserted(w, "E");
    // v1 leg 2: c(B,X)=3 + c(X,D)=5 - C_existing(B-D at 15) = -7.
    // (Using the stored 5 would give 3; using c(B,D)=7 would give 1.)
    expect(p).toMatchObject({ vehicleId: "v1", legIndex: 2, delta: -7 });
  });

  it("uses the kept path's cost even when a cheaper path between its ends now exists", () => {
    const w = worldG();
    // C-D becomes cheap (1): the current shortest B->D is B-C-D = 3, but v1
    // keeps B-D (5); its stored duration (5) is accurate.
    w.graph.setTravelTimeMultiplier("C-D", 0.2);
    const p = inserted(w, "E");
    // v1 leg 2: 3 + 5 - 5 = 3 (not 3 + 5 - 3 = 5). v2 leg 1: 1 + 5 - 1 = 5.
    expect(candidates(p).slice(0, 2)).toEqual([
      ["v1", 2, 3],
      ["v2", 1, 5],
    ]);
  });

  it("refuses positions whose route would keep a closed edge elsewhere; a closed edge inside the replaced leg is fine", () => {
    const w = worldG();
    w.graph.closeEdge("B-D"); // hazard on v1's leg 2
    const p = inserted(w, "E");
    const v1 = p.candidates.filter((c) => c.vehicleId === "v1");
    // Leg 1 would keep the closed B-D in leg 2: refused. Leg 2 replaces it:
    // 3 + 5 - 5 (closed edge at base weight) = 3.
    expect(v1).toEqual([{ vehicleId: "v1", legIndex: 2, position: 1, delta: 3 }]);
  });
});

// ---------------------------------------------------------------------------
// the committed prefix and the in-flight edge
// ---------------------------------------------------------------------------

/**
 * D -> Y (2), Y -> A (3), A -> D (5), Y -> Z (2), Z -> A (2). v1 serves A:
 * leg 0 D-Y-A (two edges; D-Y-Z-A costs 6 > 5), leg 1 A-D. N (at Z) is
 * unassigned.
 */
function worldY(): World {
  const graph = new RoadGraph();
  ["D", "Y", "A", "Z"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "Y", 2);
  addEdge(graph, "Y", "A", 3);
  addEdge(graph, "A", "D", 5);
  addEdge(graph, "Y", "Z", 2);
  addEdge(graph, "Z", "A", 2);
  const orders = [order("A", "A"), order("N", "Z")];
  const vehicles = [vehicle("v1")];
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [route("v1", "A")],
    orders,
    vehicles,
    closedEdgePolicy: "block",
  });
  engine.start();
  return { graph, engine, orders, vehicles };
}

describe("planInsertion: committed prefix and in-flight edge (M8.2)", () => {
  it("inserts on the boundary leg from the decision node, keeping the committed in-flight edge", () => {
    const w = worldY();
    w.engine.advanceTo(1); // on D-Y, the first of the two edges of leg 0
    const p = inserted(w, "N");

    expect(w.engine.getRouteProgressSnapshot().routes[0]?.legs[0]?.edgeIds).toEqual(["D-Y", "Y-A"]);
    // Leg 0 from Y (after the kept D-Y): c(Y,Z)=2 + c(Z,A)=2 - C_existing(Y-A)=3 = 1.
    // Leg 1 (A->D): c(A,Z)=A-D-Y-Z=9 + c(Z,D)=Z-A-D=7 - 5 = 11.
    expect(candidates(p)).toEqual([
      ["v1", 0, 1],
      ["v1", 1, 11],
    ]);
    expect(p).toMatchObject({ legIndex: 0, position: 0, delta: 1 });
    expect(p.route.legs[0]).toMatchObject({ fromNodeId: "D", toNodeId: "Z", arrivalOrderId: "N", arrivalSequenceNo: 1, edgeIds: ["D-Y", "Y-Z"] });
    expect(p.route.legs[1]).toMatchObject({ fromNodeId: "Z", toNodeId: "A", arrivalOrderId: "A", arrivalSequenceNo: 2, edgeIds: ["Z-A"] });

    commit(w, p);
    runChecked(w, 20);
    expect(w.engine.getState().deliveries.map((d) => d.orderId)).toEqual(["N", "A"]);
  });

  it("does not let a weight change on the locked in-flight edge enter the delta", () => {
    const before = worldY();
    before.engine.advanceTo(1);
    const p0 = inserted(before, "N");

    const after = worldY();
    after.engine.advanceTo(1);
    after.graph.setTravelTimeMultiplier("D-Y", 10); // the in-flight edge
    const p1 = inserted(after, "N");

    const leg0 = (p: Extract<InsertionPlan, { kind: "inserted" }>) => p.candidates.find((c) => c.legIndex === 0);
    expect(leg0(p1)?.delta).toBe(leg0(p0)?.delta);
    expect(leg0(p1)?.delta).toBe(1);
    // Leg 1 (A->D) is priced through D-Y (c(A,Z) = A-D-Y-Z), so it does change.
    const leg1 = (p: Extract<InsertionPlan, { kind: "inserted" }>) => p.candidates.find((c) => c.legIndex === 1);
    expect(leg1(p1)?.delta).not.toBe(leg1(p0)?.delta);
  });
});

// ---------------------------------------------------------------------------
// no position, inputs, determinism
// ---------------------------------------------------------------------------

describe("planInsertion: no position and inputs (M8.2)", () => {
  it("reports no feasible position for an unreachable order, and when no vehicle has a modifiable part", () => {
    const w = worldG();
    expect(planInsertion(inputFor(w, "Q"))).toEqual({ ok: true, plan: { kind: "no_feasible_position", orderId: "Q" } });

    w.engine.advanceTo(12.5); // v1 completed; v2 on its final edge home
    expect(planInsertion(inputFor(w, "E"))).toMatchObject({ ok: true, plan: { kind: "no_feasible_position" } });
  });

  it("refuses an order that is not unassigned in the engine map", () => {
    const w = worldG();
    expect(planInsertion(inputFor(w, "A"))).toMatchObject({ ok: false, reason: "ORDER_NOT_UNASSIGNED" });
    expect(planInsertion(inputFor(w, "nope"))).toMatchObject({ ok: false, reason: "ORDER_NOT_UNASSIGNED" });
    w.engine.cancelOrder("E");
    expect(planInsertion(inputFor(w, "E"))).toMatchObject({ ok: false, reason: "ORDER_NOT_UNASSIGNED" });
  });

  it("is deterministic and pure", () => {
    const w = worldG();
    const input = inputFor(w, "E");
    const before = JSON.stringify(input.snapshot);
    expect(JSON.stringify(planInsertion(input))).toBe(JSON.stringify(planInsertion(input)));
    expect(JSON.stringify(input.snapshot)).toBe(before);
    expect(w.engine.getOrderAssignments().find((a) => a.orderId === "E")?.state).toBe("unassigned");
  });
});

// ---------------------------------------------------------------------------
// mode B (M8.3)
// ---------------------------------------------------------------------------

type Replanned = Extract<ModeBPlan, { kind: "replanned" }>;

function modeB(w: World, orderId: string): ModeBPlan {
  const result = planInsertionModeB(inputFor(w, orderId));
  if (!result.ok) {
    throw new Error(`expected a mode B result: ${JSON.stringify(result)}`);
  }
  return result.plan;
}

function replanned(w: World, orderId: string): Replanned {
  const plan = modeB(w, orderId);
  if (plan.kind !== "replanned") {
    throw new Error(`expected a re-plan: ${JSON.stringify(plan)}`);
  }
  return plan;
}

function commitB(w: World, p: Replanned): void {
  const result = w.engine.replaceCommittedPlan({
    vehicleId: p.vehicleId,
    expectedSimTime: p.expectedSimTime,
    expectedRoute: p.expectedRoute,
    expectedVehicleState: p.expectedVehicleState,
    newRoute: p.route,
  });
  expect(result.ok, result.ok ? "" : result.detail).toBe(true);
}

/**
 * Graph H: D -> P (1), P -> Q (1), Q -> D (1), P -> S (2), S -> Q (2),
 * Q -> T (1), T -> D (1). v1 serves P, Q (legs D-P, P-Q, Q-D); O (at T) is
 * unassigned.
 */
function worldH(extra?: (graph: RoadGraph) => void): World {
  const graph = new RoadGraph();
  ["D", "P", "Q", "S", "T", "W"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "P", 1);
  addEdge(graph, "P", "Q", 1);
  addEdge(graph, "Q", "D", 1);
  addEdge(graph, "P", "S", 2);
  addEdge(graph, "S", "Q", 2);
  addEdge(graph, "Q", "T", 1);
  addEdge(graph, "T", "D", 1);
  extra?.(graph);
  // U sits at the isolated node W.
  const orders = [order("P", "P"), order("Q", "Q"), order("O", "T"), order("U", "W")];
  const vehicles = [vehicle("v1")];
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [route("v1", "P", "Q")],
    orders,
    vehicles,
    closedEdgePolicy: "block",
  });
  engine.start();
  return { graph, engine, orders, vehicles };
}

describe("planInsertionModeB: per-vehicle re-plan with the order added (M8.3)", () => {
  it("serves an order mode C cannot place, re-planning one vehicle around two closed legs", () => {
    const w = worldH();
    w.graph.closeEdge("P-Q");
    w.graph.closeEdge("Q-D");
    // Every single-leg insertion keeps the other closed leg: mode C refuses all.
    expect(planInsertion(inputFor(w, "O"))).toMatchObject({ ok: true, plan: { kind: "no_feasible_position" } });

    const p = replanned(w, "O");
    // From P: P-S-Q (4), Q-T (1), T-D (1) = 6, minus the current P-Q + Q-D at
    // base weight (closed) = 2.
    expect(p).toMatchObject({ vehicleId: "v1", delta: 4, sequence: ["Q", "O"], fromVersion: 1, toVersion: 2 });
    expect(p.route.legs.map((l) => [l.arrivalOrderId, l.edgeIds])).toEqual([
      ["P", ["D-P"]],
      ["Q", ["P-S", "S-Q"]],
      ["O", ["Q-T"]],
      [null, ["T-D"]],
    ]);

    commitB(w, p);
    expect(w.engine.getOrderAssignments().find((a) => a.orderId === "O")).toMatchObject({ state: "assigned", vehicleId: "v1" });
    runChecked(w, 30);
    expect(w.engine.getState().deliveries.map((d) => d.orderId)).toEqual(["P", "Q", "O"]);
  });

  it("compares vehicles by the extra cost of the order, not by their whole remaining tour", () => {
    // Extra edge B -> X (1). v2's kept C-D becomes 10 (its tour still uses it).
    const w = worldG(undefined, (g) => addEdge(g, "B", "X", 1));
    w.graph.setTravelTimeMultiplier("C-D", 2);
    const p = replanned(w, "E");
    // v1 from A: A-B-X-D = 8 vs current A-B + B-D = 7 -> +1.
    // v2 from A: A-C-X-D = 9 vs current A-C + C-D = 13 -> -4.
    // By whole tour v1 (8) would beat v2 (9).
    expect(p.candidates).toEqual([
      { vehicleId: "v2", delta: -4 },
      { vehicleId: "v1", delta: 1 },
    ]);
    expect(p).toMatchObject({ vehicleId: "v2", sequence: ["C", "E"] });
    commitB(w, p);
    runChecked(w, 40);
    expect(w.engine.getState().deliveries.map((d) => [d.orderId, d.vehicleId])).toContainEqual(["E", "v2"]);
  });

  it("breaks a tie by vehicle ID", () => {
    // v1: A-B-X-D 8 vs 7 (+1); v2: A-C-X-D 9 vs A-C-D 8 (+1).
    const w = worldG(undefined, (g) => addEdge(g, "B", "X", 1));
    expect(replanned(w, "E").candidates).toEqual([
      { vehicleId: "v1", delta: 1 },
      { vehicleId: "v2", delta: 1 },
    ]);
    expect(replanned(w, "E").vehicleId).toBe("v1");
  });

  it("refuses a re-plan that would drop another order", () => {
    // S-Q also closed: Q cannot be reached any more; T can (P -> T).
    const w = worldH((g) => addEdge(g, "P", "T", 5));
    w.graph.closeEdge("P-Q");
    w.graph.closeEdge("Q-D");
    w.graph.closeEdge("S-Q");
    expect(modeB(w, "O")).toEqual({ kind: "no_feasible_plan", orderId: "O" });
  });

  it("does not count a re-plan that repairs the vehicle but cannot serve the order", () => {
    // v1 needs a re-plan anyway (two closed legs), but U cannot be reached.
    const w = worldH();
    w.graph.closeEdge("P-Q");
    w.graph.closeEdge("Q-D");
    expect(modeB(w, "U")).toEqual({ kind: "no_feasible_plan", orderId: "U" });
  });

  it("counts orders the vehicle holds off its route against its capacity (engine map)", () => {
    // v2 (capacity 2) serves C and G (at X); G is then taken off its route
    // without a cancellation, so v2 still holds it: C + G = 2, no room for E.
    const graph = graphG();
    addEdge(graph, "B", "X", 1);
    const orders = [order("A", "A"), order("B", "B"), order("C", "C"), order("E", "X"), order("G", "X")];
    const vehicles = [vehicle("v1"), vehicle("v2", 2)];
    const engine = new SimulationEngine({
      graph,
      depot: { id: "d1", name: "Depot", nodeId: "D" },
      routes: [route("v1", "A", "B"), route("v2", "C", "G")],
      orders,
      vehicles,
      closedEdgePolicy: "block",
    });
    engine.start();
    const snapshot = engine.getRouteProgressSnapshot();
    const v2 = snapshot.routes.find((r) => r.vehicleId === "v2");
    const state = snapshot.vehicleStates.find((st) => st.vehicleId === "v2");
    if (v2 === undefined || state === undefined) {
      throw new Error("no v2");
    }
    const withoutG = {
      ...v2,
      version: v2.version + 1,
      legs: [
        { ...(v2.legs[0] as (typeof v2.legs)[number]) },
        { ...(v2.legs[1] as (typeof v2.legs)[number]), toNodeId: "D", arrivalOrderId: null, arrivalSequenceNo: null, kind: "stop_to_depot" as const, edgeIds: ["C-D"], duration: 5 },
      ],
      totalTravelTime: 13,
    };
    const dropped = engine.replaceCommittedPlan({
      vehicleId: "v2",
      expectedSimTime: snapshot.simTime,
      expectedRoute: v2,
      expectedVehicleState: state,
      newRoute: withoutG,
    });
    expect(dropped.ok, dropped.ok ? "" : dropped.detail).toBe(true);
    expect(engine.getOrderAssignments().find((a) => a.orderId === "G")).toMatchObject({ state: "assigned", vehicleId: "v2" });

    const w = { graph, engine, orders, vehicles };
    graph.setTravelTimeMultiplier("C-D", 2); // v2 would otherwise win (-4)
    expect(replanned(w, "E").candidates).toEqual([{ vehicleId: "v1", delta: 1 }]);
    expect(inserted(w, "E").candidates.every((c) => c.vehicleId === "v1")).toBe(true);
  });

  it("respects capacity and skips vehicles with nothing modifiable", () => {
    const full = worldG([vehicle("v1"), vehicle("v2", 1)], (g) => addEdge(g, "B", "X", 1));
    full.graph.setTravelTimeMultiplier("C-D", 2);
    expect(replanned(full, "E").candidates).toEqual([{ vehicleId: "v1", delta: 1 }]);

    const late = worldG();
    late.engine.advanceTo(12.5); // v1 completed; v2 on its final edge home
    expect(modeB(late, "E")).toEqual({ kind: "no_feasible_plan", orderId: "E" });
  });

  it("reports no plan for an unreachable order and refuses orders that are not unassigned", () => {
    const w = worldG();
    expect(modeB(w, "Q")).toEqual({ kind: "no_feasible_plan", orderId: "Q" });
    expect(planInsertionModeB(inputFor(w, "A"))).toMatchObject({ ok: false, reason: "ORDER_NOT_UNASSIGNED" });
    w.engine.cancelOrder("E");
    expect(planInsertionModeB(inputFor(w, "E"))).toMatchObject({ ok: false, reason: "ORDER_NOT_UNASSIGNED" });
  });

  it("passes the search limits through and is pure", () => {
    const w = worldH();
    w.graph.closeEdge("P-Q");
    w.graph.closeEdge("Q-D");
    const input = { ...inputFor(w, "O"), maxEvaluations: 1 };
    const before = JSON.stringify(input.snapshot);
    const result = planInsertionModeB(input);
    expect(result).toMatchObject({ ok: true, plan: { kind: "replanned", limitReached: true } });
    expect(JSON.stringify(planInsertionModeB(input))).toBe(JSON.stringify(result));
    expect(JSON.stringify(input.snapshot)).toBe(before);
    expect(w.engine.getOrderAssignments().find((a) => a.orderId === "O")?.state).toBe("unassigned");
  });
});
