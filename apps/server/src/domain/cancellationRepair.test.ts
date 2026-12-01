import { describe, expect, it } from "vitest";

import {
  planCancellationRepair,
  type CancellationPlan,
  type CancellationRepairInput,
} from "./cancellationRepair.js";
import { planFallback } from "./fallbackPlanner.js";
import { checkFleetInvariants } from "./fleetInvariants.js";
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
 * D -> A (5), A -> D (5), A -> B (2), B -> C (2), A -> C (3), C -> D (5),
 * B -> D (5), C -> X (1), X -> D (5), D -> X (9).
 */
function graphG(): RoadGraph {
  const graph = new RoadGraph();
  ["D", "A", "B", "C", "X"].forEach((id) => addNode(graph, id));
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

/** D -> Y (2), Y -> A (3), Y -> B (4), A -> B (2), B -> D (5), A -> D (5). Leg 0 to A is D-Y-A. */
function graphY(): RoadGraph {
  const graph = new RoadGraph();
  ["D", "Y", "A", "B"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "Y", 2);
  addEdge(graph, "Y", "A", 3);
  addEdge(graph, "Y", "B", 4);
  addEdge(graph, "A", "B", 2);
  addEdge(graph, "B", "D", 5);
  addEdge(graph, "A", "D", 5);
  return graph;
}

const vehicle = (id: string): Vehicle => ({ id, label: id, capacity: 10, depotId: "d1", status: "idle" });
const order = (id: string, nodeId: string): Order => ({ id, nodeId, demand: 1, status: "pending" });

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  const stops: RouteStop[] = orderIds.map((orderId, index) => ({ orderId, sequenceNo: index + 1 }));
  return { id: `route-${vehicleId}`, vehicleId, version: 1, stops };
}

const VEHICLES = [vehicle("v1")];

interface World {
  readonly graph: RoadGraph;
  readonly engine: SimulationEngine;
  readonly orders: readonly Order[];
}

/**
 * Graph G, v1 serves A, B, C: legs D-A (t 0-5), A-B (5-7), B-C (7-9), C-D
 * (9-14). E (at X) is known but on no route.
 */
function worldG(serviceTimePerStop?: number): World {
  const graph = graphG();
  const orders = [order("A", "A"), order("B", "B"), order("C", "C"), order("E", "X")];
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [route("v1", "A", "B", "C")],
    orders: orders.filter((o) => o.id !== "E"),
    vehicles: VEHICLES,
    closedEdgePolicy: "block",
    ...(serviceTimePerStop === undefined ? {} : { serviceTimePerStop }),
  });
  engine.start();
  return { graph, engine, orders };
}

function plan(world: World, orderId: string, extra: Partial<CancellationRepairInput> = {}): CancellationPlan {
  const result = planCancellationRepair({
    snapshot: world.engine.getRouteProgressSnapshot(),
    graph: world.graph,
    orders: world.orders,
    vehicles: VEHICLES,
    orderId,
    cancelledOrderIds: [orderId],
    ...extra,
  });
  if (!result.ok) {
    throw new Error(`${result.reason}: ${result.detail}`);
  }
  return result.plan;
}

/** Commits a plan to the engine as the orchestrator will (M7.4). */
function commit(world: World, p: CancellationPlan): void {
  switch (p.kind) {
    case "off_route":
      return;
    case "spliced": {
      const result = world.engine.replaceCommittedPlan({
        vehicleId: p.vehicleId,
        expectedSimTime: p.expectedSimTime,
        expectedRoute: p.expectedRoute,
        expectedVehicleState: p.expectedVehicleState,
        newRoute: p.route,
      });
      expect(result.ok, result.ok ? "" : result.detail).toBe(true);
      return;
    }
    case "replanned": {
      const f = p.fallback;
      const result = world.engine.replaceCommittedPlan({
        vehicleId: f.vehicleId,
        expectedSimTime: f.expectedSimTime,
        expectedRoute: f.expectedRoute,
        expectedVehicleState: f.expectedVehicleState,
        newRoute: f.route,
      });
      expect(result.ok, result.ok ? "" : result.detail).toBe(true);
      return;
    }
    case "skip":
      expect(world.engine.cancelStopService(p.request)).toEqual({ ok: true });
  }
}

/** Advances to `until`, checking the fleet invariants every half unit. */
function runChecked(world: World, until: number, heldOrders?: ReadonlyMap<string, string>): void {
  for (let t = world.engine.getState().simTime; t <= until; t += 0.5) {
    world.engine.advanceTo(t);
    const report = checkFleetInvariants({
      snapshot: world.engine.getRouteProgressSnapshot(),
      graph: world.graph,
      orders: world.orders,
      vehicles: VEHICLES,
      ...(heldOrders === undefined ? {} : { heldOrders }),
    });
    expect(report.violations, `t=${String(t)}`).toEqual([]);
  }
}

const delivered = (world: World): string[] => world.engine.getState().deliveries.map((d) => d.orderId);

// ---------------------------------------------------------------------------
// mode C: drop and splice
// ---------------------------------------------------------------------------

describe("planCancellationRepair: drop and splice (mode C)", () => {
  it("removes a middle stop: legs A-B and B-C become one A-C leg; other legs keep their edges", () => {
    const world = worldG();
    world.engine.advanceTo(1); // on D-A, the final edge of leg 0: leg 1 onward is modifiable
    const before = world.engine.getRouteProgressSnapshot().routes[0];
    const p = plan(world, "B");

    expect(p).toMatchObject({ kind: "spliced", orderId: "B", vehicleId: "v1", legIndex: 1, fromVersion: 1, toVersion: 2 });
    if (p.kind !== "spliced") return;
    expect(p.route.legs.map((l) => [l.legIndex, l.kind, l.fromNodeId, l.toNodeId, l.arrivalOrderId, l.arrivalSequenceNo, l.edgeIds])).toEqual([
      [0, "depot_to_stop", "D", "A", "A", 1, ["D-A"]],
      [1, "stop_to_stop", "A", "C", "C", 2, ["A-C"]],
      [2, "stop_to_depot", "C", "D", null, null, ["C-D"]],
    ]);
    expect(p.route.legs[0]).toBe(before?.legs[0]); // committed leg reused as is
    expect(p.route.legs[2]?.edgeIds).toEqual(before?.legs[3]?.edgeIds);
    expect(p.route.totalTravelTime).toBe(13);

    commit(world, p);
    runChecked(world, 20);
    expect(delivered(world)).toEqual(["A", "C"]);
    expect(world.engine.getState().completedAtSimTime).toBe(13);
  });

  it("removes the last stop: the B-C and C-D legs become one B-D leg", () => {
    const world = worldG();
    world.engine.advanceTo(1);
    const p = plan(world, "C");

    expect(p).toMatchObject({ kind: "spliced", legIndex: 2 });
    if (p.kind !== "spliced") return;
    expect(p.route.legs.at(-1)).toMatchObject({ legIndex: 2, kind: "stop_to_depot", fromNodeId: "B", toNodeId: "D", edgeIds: ["B-D"], arrivalOrderId: null });

    commit(world, p);
    runChecked(world, 20);
    expect(delivered(world)).toEqual(["A", "B"]);
    expect(world.engine.getState().completedAtSimTime).toBe(12);
  });

  it("splices from the decision node when the stop's leg is in progress on a non-final edge", () => {
    const graph = graphY();
    const orders = [order("A", "A"), order("B", "B")];
    const engine = new SimulationEngine({
      graph,
      depot: { id: "d1", name: "Depot", nodeId: "D" },
      routes: [route("v1", "A", "B")],
      orders,
      vehicles: VEHICLES,
      closedEdgePolicy: "block",
    });
    engine.start();
    engine.advanceTo(1); // on D-Y, the first of the two edges of leg 0
    const world = { graph, engine, orders };

    const p = plan(world, "A");
    expect(p).toMatchObject({ kind: "spliced", legIndex: 0 });
    if (p.kind !== "spliced") return;
    // The committed in-flight edge stays; the leg continues from Y to B.
    expect(p.route.legs[0]).toMatchObject({ fromNodeId: "D", toNodeId: "B", arrivalOrderId: "B", arrivalSequenceNo: 1, edgeIds: ["D-Y", "Y-B"] });

    commit(world, p);
    runChecked(world, 20);
    expect(delivered(world)).toEqual(["B"]);
    expect(world.engine.getState().completedAtSimTime).toBe(11);
  });

  it("splices for a blocked vehicle from its actual node, which resumes it", () => {
    const world = worldG();
    world.graph.closeEdge("A-B");
    world.engine.advanceTo(6); // served A, refused A-B
    expect(world.engine.getState().vehicles[0]).toMatchObject({ phase: "blocked", currentNodeId: "A" });

    const p = plan(world, "B");
    expect(p).toMatchObject({ kind: "spliced", legIndex: 1 });
    commit(world, p);
    expect(world.engine.getState().vehicles[0]?.phase).toBe("traveling");

    runChecked(world, 20);
    expect(delivered(world)).toEqual(["A", "C"]);
  });
});

// ---------------------------------------------------------------------------
// skip on arrival
// ---------------------------------------------------------------------------

describe("planCancellationRepair: committed stop (skip on arrival)", () => {
  it("skips a stop at the end of the in-flight final edge; the route is unchanged", () => {
    const world = worldG();
    world.engine.advanceTo(1); // on D-A, the final edge into A
    const p = plan(world, "A");

    expect(p).toMatchObject({ kind: "skip", reason: "COMMITTED_STOP", orderId: "A", legIndex: 0 });
    commit(world, p);
    runChecked(world, 20);
    expect(delivered(world)).toEqual(["B", "C"]);
    expect(world.engine.getState().completedAtSimTime).toBe(14);
  });
});

// ---------------------------------------------------------------------------
// mode B fallback and the last resort
// ---------------------------------------------------------------------------

describe("planCancellationRepair: fallback (mode B)", () => {
  it("re-plans when the spliced leg has no path, never re-inserting the cancelled order", () => {
    const world = worldG();
    world.engine.advanceTo(1);
    world.graph.closeEdge("B-C"); // hazard on leg 2
    world.graph.closeEdge("A-C"); // and no other way from A to C

    const p = plan(world, "B");
    expect(p).toMatchObject({ kind: "replanned", reason: "SPLICE_NO_PATH" });
    if (p.kind !== "replanned") return;
    expect(p.fallback).toMatchObject({ removed: ["B"], dropped: ["C"], sequence: [] });

    commit(world, p);
    runChecked(world, 20, new Map([["C", "v1"]]));
    expect(delivered(world)).toEqual(["A"]);
    expect(world.engine.getState().completedAtSimTime).toBe(10);
  });

  it("re-plans when a later leg still holds a closed edge (the engine accepts only open edges)", () => {
    const world = worldG();
    world.engine.advanceTo(1);
    world.graph.closeEdge("C-D"); // hazard on the return leg; C-X-D remains

    const p = plan(world, "B");
    expect(p).toMatchObject({ kind: "replanned", reason: "SPLICE_INVALID" });
    if (p.kind !== "replanned") return;
    expect(p.fallback).toMatchObject({ removed: ["B"], dropped: [], sequence: ["C"] });

    commit(world, p);
    runChecked(world, 20);
    expect(delivered(world)).toEqual(["A", "C"]);
    expect(world.engine.getState().completedAtSimTime).toBe(14);
  });

  it("excludes every cancelled order, on the route and in the pool", () => {
    const base = (): World => {
      const world = worldG();
      world.engine.advanceTo(1);
      world.graph.closeEdge("C-D");
      return world;
    };
    const held = new Map([["E", "v1"]]);

    // Control: E is held and not cancelled, so the fallback re-inserts it.
    const control = plan(base(), "B", { heldOrders: held });
    expect(control).toMatchObject({ kind: "replanned" });
    if (control.kind === "replanned") {
      expect(control.fallback.reinserted).toEqual(["E"]);
    }

    // C cancelled earlier (still on the route) and E cancelled in the pool.
    const p = plan(base(), "B", { heldOrders: held, cancelledOrderIds: ["B", "C", "E"] });
    expect(p).toMatchObject({ kind: "replanned" });
    if (p.kind !== "replanned") return;
    expect(p.fallback).toMatchObject({ removed: ["B", "C"], reinserted: [], stillHeld: [], dropped: [], sequence: [] });
  });

  it("falls back to skip-on-arrival when no plan is feasible (depot unreachable)", () => {
    const world = worldG();
    world.engine.advanceTo(1);
    ["A-D", "B-D", "C-D", "X-D"].forEach((id) => world.graph.closeEdge(id));

    const p = plan(world, "B");
    expect(p).toMatchObject({ kind: "skip", reason: "NO_FEASIBLE_REPLAN", orderId: "B", legIndex: 1 });
    if (p.kind !== "skip") return;
    expect(p.detail).toMatch(/DEPOT_UNREACHABLE|cannot be reached/);
    commit(world, p);
    expect(world.engine.getState().vehicles[0]?.pendingSkipOrderIds).toEqual(["B"]);
  });
});

// ---------------------------------------------------------------------------
// other cases
// ---------------------------------------------------------------------------

describe("planCancellationRepair: other cases", () => {
  it("reports an order on no route as off_route", () => {
    const world = worldG();
    world.engine.advanceTo(1);
    expect(plan(world, "E")).toEqual({ kind: "off_route", orderId: "E" });
  });

  it("refuses a passed or in-service stop as not cancellable", () => {
    const passed = worldG();
    passed.engine.advanceTo(6);
    expect(
      planCancellationRepair({
        snapshot: passed.engine.getRouteProgressSnapshot(),
        graph: passed.graph,
        orders: passed.orders,
        vehicles: VEHICLES,
        orderId: "A",
        cancelledOrderIds: ["A"],
      }),
    ).toMatchObject({ ok: false, reason: "NOT_CANCELLABLE" });

    const inService = worldG(1);
    inService.engine.advanceTo(5.5);
    expect(
      planCancellationRepair({
        snapshot: inService.engine.getRouteProgressSnapshot(),
        graph: inService.graph,
        orders: inService.orders,
        vehicles: VEHICLES,
        orderId: "A",
        cancelledOrderIds: ["A"],
      }),
    ).toMatchObject({ ok: false, reason: "NOT_CANCELLABLE" });
  });

  it("reports inconsistent input instead of throwing", () => {
    const world = worldG();
    world.engine.advanceTo(1);
    const snapshot = world.engine.getRouteProgressSnapshot();
    expect(
      planCancellationRepair({
        snapshot: { ...snapshot, vehicleStates: [] },
        graph: world.graph,
        orders: world.orders,
        vehicles: VEHICLES,
        orderId: "B",
        cancelledOrderIds: ["B"],
      }),
    ).toMatchObject({ ok: false, reason: "INCONSISTENT_INPUT" });
  });

  it("is deterministic and pure", () => {
    const world = worldG();
    world.engine.advanceTo(1);
    const input: CancellationRepairInput = {
      snapshot: world.engine.getRouteProgressSnapshot(),
      graph: world.graph,
      orders: world.orders,
      vehicles: VEHICLES,
      orderId: "B",
      cancelledOrderIds: ["B"],
    };
    const before = JSON.stringify(input.snapshot);
    const first = planCancellationRepair(input);
    const second = planCancellationRepair(input);

    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(JSON.stringify(input.snapshot)).toBe(before);
    expect(world.engine.getState().vehicles[0]?.routeVersion).toBe(1);
  });

  it("leaves planFallback unchanged without excluded orders (removed is empty)", () => {
    const world = worldG();
    world.engine.advanceTo(1);
    world.graph.closeEdge("C-D");
    const result = planFallback({
      snapshot: world.engine.getRouteProgressSnapshot(),
      graph: world.graph,
      orders: world.orders,
      vehicles: VEHICLES,
      vehicleId: "v1",
      heldOrderIds: [],
    });
    expect(result).toMatchObject({ ok: true, plan: { kind: "replanned", removed: [], sequence: ["B", "C"] } });
  });

  it("makes planFallback remove an excluded order even from an otherwise feasible plan (churn guard)", () => {
    const world = worldG();
    world.engine.advanceTo(1);
    const input = {
      snapshot: world.engine.getRouteProgressSnapshot(),
      graph: world.graph,
      orders: world.orders,
      vehicles: VEHICLES,
      vehicleId: "v1",
      heldOrderIds: [],
    };

    expect(planFallback(input)).toMatchObject({ ok: true, plan: { kind: "unchanged", reason: "PLAN_ALREADY_FEASIBLE" } });
    expect(planFallback({ ...input, excludedOrderIds: ["B"] })).toMatchObject({
      ok: true,
      plan: { kind: "replanned", removed: ["B"], sequence: ["C"], dropped: [] },
    });
  });
});
