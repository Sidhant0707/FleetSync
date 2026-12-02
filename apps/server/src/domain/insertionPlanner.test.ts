import { describe, expect, it } from "vitest";

import { checkFleetInvariants } from "./fleetInvariants.js";
import { planInsertion, type InsertionInput, type InsertionPlan } from "./insertionPlanner.js";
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
function worldG(vehicles = [vehicle("v1"), vehicle("v2")]): World {
  const graph = graphG();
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
