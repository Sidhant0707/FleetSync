import { describe, expect, it } from "vitest";

import { OperationalEventOrchestrator } from "./eventOrchestrator.js";
import {
  checkFleetInvariants,
  type FleetInvariantInput,
} from "./fleetInvariants.js";
import { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute, RouteLeg } from "./routeExpansion.js";
import { SimulationEngine } from "./simulation.js";
import type { Order, Route, RouteStop, Vehicle } from "./types.js";

function addNode(graph: RoadGraph, id: string): void {
  graph.addNode({ id, lat: 0, lng: 0 });
}

function addEdge(graph: RoadGraph, from: string, to: string, weight: number): void {
  graph.addEdge({ id: `${from}-${to}`, fromNodeId: from, toNodeId: to, baseWeight: weight });
}

/** D <-> A (5), D <-> B (5), A -> B (2); with `exit` also B -> A (2). */
function buildGraph(exit: boolean): RoadGraph {
  const graph = new RoadGraph();
  ["D", "A", "B"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "A", 5);
  addEdge(graph, "A", "D", 5);
  addEdge(graph, "D", "B", 5);
  addEdge(graph, "B", "D", 5);
  addEdge(graph, "A", "B", 2);
  if (exit) {
    addEdge(graph, "B", "A", 2);
  }
  return graph;
}

const vehicle = (id: string, capacity = 10): Vehicle => ({
  id,
  label: id,
  capacity,
  depotId: "d1",
  status: "idle",
});

const order = (id: string, nodeId: string, demand = 1): Order => ({
  id,
  nodeId,
  demand,
  status: "pending",
});

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  const stops: RouteStop[] = orderIds.map((orderId, index) => ({
    orderId,
    sequenceNo: index + 1,
  }));
  return { id: `route-${vehicleId}`, vehicleId, version: 1, stops };
}

interface Fixture {
  readonly engine: SimulationEngine;
  readonly graph: RoadGraph;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
}

/** v1 serves A then B; v2 serves C (at A). Started, block policy. */
function fixture(exit = true): Fixture {
  const graph = buildGraph(exit);
  const orders = [order("A", "A", 3), order("B", "B", 4), order("C", "A", 2)];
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
  return { engine, graph, orders, vehicles };
}

function inputOf(fx: Fixture, extra: Partial<FleetInvariantInput> = {}): FleetInvariantInput {
  return {
    snapshot: fx.engine.getRouteProgressSnapshot(),
    graph: fx.graph,
    orders: fx.orders,
    vehicles: fx.vehicles,
    ...extra,
  };
}

function invariantsOf(input: FleetInvariantInput): readonly string[] {
  return checkFleetInvariants(input).violations.map(
    (v) => `${String(v.vehicleId)}:${v.invariant}`,
  );
}

/** The fixture's routes with one route replaced by `change(route)`. */
function withRoute(
  fx: Fixture,
  vehicleId: string,
  change: (route: ExpandedRoute) => ExpandedRoute,
): FleetInvariantInput {
  const snapshot = fx.engine.getRouteProgressSnapshot();
  return inputOf(fx, {
    snapshot: {
      routes: snapshot.routes.map((r) => (r.vehicleId === vehicleId ? change(r) : r)),
      vehicleStates: snapshot.vehicleStates,
    },
  });
}

function mapLegs(
  r: ExpandedRoute,
  change: (leg: RouteLeg) => RouteLeg,
): ExpandedRoute {
  return { ...r, legs: r.legs.map(change) };
}

describe("RoadGraph.hasEdge", () => {
  it("reports existing edges, open or closed", () => {
    const graph = buildGraph(false);
    expect(graph.hasEdge("D-A")).toBe(true);
    graph.closeEdge("D-A");
    expect(graph.hasEdge("D-A")).toBe(true);
    expect(graph.hasEdge("B-A")).toBe(false);
  });
});

describe("checkFleetInvariants: healthy plans", () => {
  it("holds at every instant of an undisturbed run", () => {
    const fx = fixture();
    for (let t = 0; t <= 12; t++) {
      fx.engine.advanceTo(t);
      expect(checkFleetInvariants(inputOf(fx))).toEqual({
        ok: true,
        violations: [],
        hazards: [],
      });
    }
  });

  it("holds after a localized repair and through completion", () => {
    const fx = fixture();
    const orchestrator = new OperationalEventOrchestrator({
      engine: fx.engine,
      graph: fx.graph,
      orders: fx.orders,
      vehicles: fx.vehicles,
    });
    orchestrator.handle({ id: "e1", type: "road_closed", effectiveTime: 5, edgeId: "B-D" });

    for (let t = 5; t <= 14; t++) {
      fx.engine.advanceTo(t);
      const report = checkFleetInvariants(inputOf(fx));
      expect(report.ok).toBe(true);
      expect(report.hazards).toEqual([]);
    }
  });

  it("does not report closed completed or in-flight edges", () => {
    const fx = fixture();
    fx.engine.advanceTo(5); // v1: D-A done, A-B in flight
    fx.graph.closeEdge("D-A");
    fx.graph.closeEdge("A-B");
    const report = checkFleetInvariants(inputOf(fx));
    expect(report.ok).toBe(true);
    // v2 is on A-D at t=5 with nothing modifiable; v1's suffix is B-D.
    expect(report.hazards).toEqual([]);
  });
});

describe("checkFleetInvariants: hazards", () => {
  it("reports a closed edge left in a modifiable suffix, without a violation", () => {
    const fx = fixture(false);
    fx.engine.advanceTo(3);
    fx.graph.closeEdge("B-D");

    expect(checkFleetInvariants(inputOf(fx))).toEqual({
      ok: true,
      violations: [],
      hazards: [
        { vehicleId: "v1", position: { legIndex: 2, edgeIndexInLeg: 0 }, edgeId: "B-D" },
      ],
    });
  });

  it("reports the refused edge of a blocked vehicle", () => {
    const fx = fixture(false);
    fx.graph.closeEdge("B-D");
    fx.engine.advanceTo(10);
    expect(fx.engine.getState().vehicles[0]?.phase).toBe("blocked");

    expect(checkFleetInvariants(inputOf(fx)).hazards).toEqual([
      { vehicleId: "v1", position: { legIndex: 2, edgeIndexInLeg: 0 }, edgeId: "B-D" },
    ]);
  });
});

describe("checkFleetInvariants: violations", () => {
  it("COMMITMENT: a state that rewrites completed work", () => {
    const fx = fixture();
    fx.engine.advanceTo(6);
    const snapshot = fx.engine.getRouteProgressSnapshot();
    const tampered = inputOf(fx, {
      snapshot: {
        routes: snapshot.routes,
        vehicleStates: snapshot.vehicleStates.map((s) =>
          s.vehicleId === "v1" ? { ...s, servedOrderIds: [] } : s,
        ),
      },
    });
    expect(invariantsOf(tampered)).toEqual(["v1:COMMITMENT"]);
  });

  it("COMMITMENT: a route without a state and a state without a route", () => {
    const fx = fixture();
    const snapshot = fx.engine.getRouteProgressSnapshot();
    expect(
      invariantsOf(
        inputOf(fx, {
          snapshot: { routes: snapshot.routes, vehicleStates: snapshot.vehicleStates.slice(0, 1) },
        }),
      ),
    ).toEqual(["v2:COMMITMENT"]);
    expect(
      invariantsOf(
        inputOf(fx, {
          snapshot: { routes: snapshot.routes.slice(0, 1), vehicleStates: snapshot.vehicleStates },
        }),
      ),
    ).toEqual(["v2:COMMITMENT"]);
  });

  it.each([
    ["a leg numbered out of order", (r: ExpandedRoute) =>
      mapLegs(r, (leg) => (leg.legIndex === 1 ? { ...leg, legIndex: 5 } : leg))],
    ["a leg that does not start where the previous ended", (r: ExpandedRoute) =>
      mapLegs(r, (leg) => (leg.legIndex === 2 ? { ...leg, fromNodeId: "A" } : leg))],
    ["a wrong leg kind", (r: ExpandedRoute) =>
      mapLegs(r, (leg) => (leg.legIndex === 1 ? { ...leg, kind: "depot_to_stop" } : leg))],
    ["a last leg that arrives at an order", (r: ExpandedRoute) =>
      mapLegs(r, (leg) =>
        leg.legIndex === 2 ? { ...leg, arrivalOrderId: "X", arrivalSequenceNo: 3 } : leg,
      )],
    ["a middle leg that arrives at no order", (r: ExpandedRoute) =>
      mapLegs(r, (leg) =>
        leg.legIndex === 1 ? { ...leg, arrivalOrderId: null, arrivalSequenceNo: null } : leg,
      )],
    ["a sequence-number gap", (r: ExpandedRoute) =>
      mapLegs(r, (leg) => (leg.legIndex === 1 ? { ...leg, arrivalSequenceNo: 3 } : leg))],
    ["an unknown edge", (r: ExpandedRoute) =>
      mapLegs(r, (leg) => (leg.legIndex === 2 ? { ...leg, edgeIds: ["B-Z"] } : leg))],
    ["a non-contiguous leg", (r: ExpandedRoute) =>
      mapLegs(r, (leg) => (leg.legIndex === 2 ? { ...leg, edgeIds: ["A-D"] } : leg))],
    ["a route that does not end at the depot", (r: ExpandedRoute) =>
      mapLegs(r, (leg) =>
        leg.legIndex === 2 ? { ...leg, toNodeId: "A", edgeIds: ["B-A"] } : leg,
      )],
  ] as const)("ROUTE_STRUCTURE: %s", (_label, change) => {
    const fx = fixture();
    const invariants = invariantsOf(withRoute(fx, "v1", change));
    expect(invariants).toContain("v1:ROUTE_STRUCTURE");
    expect(invariants.every((name) => name.startsWith("v1:"))).toBe(true);
  });

  it("UNIQUE_ASSIGNMENT: an order on two routes", () => {
    const fx = fixture();
    const input = withRoute(fx, "v2", (r) =>
      mapLegs(r, (leg) => (leg.legIndex === 0 ? { ...leg, arrivalOrderId: "A" } : leg)),
    );
    expect(invariantsOf(input)).toContain("v2:UNIQUE_ASSIGNMENT");
  });

  it("UNIQUE_ASSIGNMENT: an order on a route and in the UNREACHABLE pool", () => {
    const fx = fixture();
    expect(
      invariantsOf(inputOf(fx, { heldOrders: new Map([["B", "v1"]]) })),
    ).toContain("v1:UNIQUE_ASSIGNMENT");
  });

  it("CAPACITY: route demand over capacity, held orders counted, unknown order or vehicle", () => {
    const fx = fixture();
    expect(invariantsOf(inputOf(fx, { vehicles: [vehicle("v1", 6), vehicle("v2")] }))).toEqual([
      "v1:CAPACITY",
    ]);
    // v2 carries C (2) plus a held order of demand 9.
    const orders = [...fx.orders, order("H", "B", 9)];
    expect(
      invariantsOf(inputOf(fx, { orders, heldOrders: new Map([["H", "v2"]]) })),
    ).toEqual(["v2:CAPACITY"]);
    expect(invariantsOf(inputOf(fx, { orders: fx.orders.slice(1) }))).toEqual([
      "v1:CAPACITY",
    ]);
    expect(invariantsOf(inputOf(fx, { vehicles: [vehicle("v1")] }))).toEqual([
      "v2:CAPACITY",
    ]);
  });

  it("is deterministic and independent of input order", () => {
    const fx = fixture();
    const snapshot = fx.engine.getRouteProgressSnapshot();
    const broken = {
      routes: snapshot.routes,
      vehicleStates: snapshot.vehicleStates.map((s) => ({ ...s, servedOrderIds: ["X"] })),
    };
    const a = checkFleetInvariants(inputOf(fx, { snapshot: broken }));
    const b = checkFleetInvariants(
      inputOf(fx, {
        snapshot: {
          routes: [...broken.routes].reverse(),
          vehicleStates: [...broken.vehicleStates].reverse(),
        },
      }),
    );
    expect(a).toEqual(b);
    expect(a.violations.map((v) => v.vehicleId)).toEqual(["v1", "v2"]);
  });
});
