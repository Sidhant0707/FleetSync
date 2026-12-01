import { describe, expect, it } from "vitest";

import {
  identifyAffectedEntities,
  type AffectedRoute,
  type AffectednessEvent,
} from "./affectedEntities.js";
import { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute } from "./routeExpansion.js";
import {
  planRouteRepairs,
  resolveRepairBoundary,
  validateRepairedRoute,
  type RepairedPlan,
  type RepairValidationInput,
  type RouteRepairInput,
  type VehicleRepairPlan,
} from "./routeRepair.js";
import {
  SimulationEngine,
  type RouteProgressSnapshot,
  type SimulationEngineOptions,
} from "./simulation.js";
import type { Order, Route, RouteStop, Vehicle } from "./types.js";

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function addNode(graph: RoadGraph, id: string): void {
  graph.addNode({ id, lat: 0, lng: 0 });
}

function addEdge(graph: RoadGraph, from: string, to: string, weight: number): void {
  graph.addEdge({
    id: `${from}-${to}`,
    fromNodeId: from,
    toNodeId: to,
    baseWeight: weight,
  });
}

/**
 * D <-> A (5), D <-> B (5), A -> B (2), D -> U (5); with `exit`, also B -> A
 * (2) so B can be left without B-D.
 */
function buildGraph(exit: boolean): RoadGraph {
  const graph = new RoadGraph();
  ["D", "A", "B", "U"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "A", 5);
  addEdge(graph, "A", "D", 5);
  addEdge(graph, "D", "B", 5);
  addEdge(graph, "B", "D", 5);
  addEdge(graph, "A", "B", 2);
  addEdge(graph, "D", "U", 5);
  if (exit) {
    addEdge(graph, "B", "A", 2);
  }
  return graph;
}

function vehicle(id: string, capacity = 10): Vehicle {
  return { id, label: id, capacity, depotId: "d1", status: "idle" };
}

function order(id: string, nodeId: string, demand = 1): Order {
  return { id, nodeId, demand, status: "pending" };
}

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

/** One vehicle serving A then B: D-A (5), A-B (2), B-D (5). Started. */
function fixture(
  options: { exit?: boolean } & Partial<SimulationEngineOptions> = {},
): Fixture {
  const { exit = true, ...overrides } = options;
  const graph = overrides.graph ?? buildGraph(exit);
  const orders = overrides.orders ?? [order("A", "A"), order("B", "B")];
  const vehicles = overrides.vehicles ?? [vehicle("v1")];
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [route("v1", "A", "B")],
    orders,
    vehicles,
    closedEdgePolicy: "block",
    ...overrides,
  });
  engine.start();
  return { engine, graph, orders, vehicles };
}

function closed(edgeId: string): AffectednessEvent {
  return { id: "ev", type: "road_closed", effectiveTime: 0, edgeId };
}

function retimed(edgeId: string, multiplier: number): AffectednessEvent {
  return {
    id: "ev",
    type: "travel_time_changed",
    effectiveTime: 0,
    edgeId,
    multiplier,
  };
}

/**
 * The M3 sequence in miniature: snapshot BEFORE the mutation, mutate, then
 * identify on that snapshot.
 */
function applyEvent(
  fx: Fixture,
  event: AffectednessEvent,
): { snapshot: RouteProgressSnapshot; affected: readonly AffectedRoute[] } {
  const snapshot = fx.engine.getRouteProgressSnapshot();
  if (event.type === "road_closed") {
    fx.graph.closeEdge(event.edgeId);
  } else if (event.type === "road_reopened") {
    fx.graph.reopenEdge(event.edgeId);
  } else if (event.type === "travel_time_changed") {
    fx.graph.setTravelTimeMultiplier(event.edgeId, event.multiplier);
  }
  const identification = identifyAffectedEntities(event, {
    routes: snapshot.routes,
    vehicleStates: snapshot.vehicleStates,
  });
  if (!identification.ok) {
    throw new Error(identification.detail);
  }
  return { snapshot, affected: identification.affectedRoutes };
}

function inputFor(
  fx: Fixture,
  snapshot: RouteProgressSnapshot,
  affected: readonly AffectedRoute[],
  extra: Partial<RouteRepairInput> = {},
): RouteRepairInput {
  return {
    snapshot,
    graph: fx.graph,
    affectedRoutes: affected,
    orders: fx.orders,
    vehicles: fx.vehicles,
    ...extra,
  };
}

function plansOf(input: RouteRepairInput): readonly VehicleRepairPlan[] {
  const result = planRouteRepairs(input);
  if (!result.ok) {
    throw new Error(result.detail);
  }
  return result.plans;
}

function onlyPlan(input: RouteRepairInput): VehicleRepairPlan {
  const [plan] = plansOf(input);
  if (plan === undefined) {
    throw new Error("no plan");
  }
  return plan;
}

function repairedOf(plan: VehicleRepairPlan): RepairedPlan {
  expect(plan.kind).toBe("repaired");
  if (plan.kind !== "repaired") {
    throw new Error(`expected repaired, got ${plan.kind}`);
  }
  return plan;
}

function edgesOf(route: ExpandedRoute): readonly (readonly string[])[] {
  return route.legs.map((leg) => leg.edgeIds);
}

function isDeepFrozen(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return true;
  }
  return (
    Object.isFrozen(value) &&
    Object.values(value).every((child) => isDeepFrozen(child))
  );
}

function graphState(graph: RoadGraph): unknown {
  return ["D", "A", "B", "U", "X"].flatMap((node) =>
    graph.hasNode(node) ? graph.getOutgoingEdges(node) : [],
  );
}

// ---------------------------------------------------------------------------
// boundaries
// ---------------------------------------------------------------------------

describe("resolveRepairBoundary", () => {
  function boundaryOf(fx: Fixture): unknown {
    const snapshot = fx.engine.getRouteProgressSnapshot();
    const [r] = snapshot.routes;
    const [s] = snapshot.vehicleStates;
    if (r === undefined || s === undefined) {
      throw new Error("missing");
    }
    return resolveRepairBoundary(r, s, fx.graph);
  }

  it("idle at the depot: the whole route, from the depot", () => {
    const graph = buildGraph(true);
    const engine = new SimulationEngine({
      graph,
      depot: { id: "d1", name: "Depot", nodeId: "D" },
      routes: [route("v1", "A", "B")],
      orders: [order("A", "A"), order("B", "B")],
      vehicles: [vehicle("v1")],
    });
    expect(boundaryOf({ engine, graph, orders: [], vehicles: [] })).toEqual({
      ok: true,
      boundary: {
        modifiableFrom: { legIndex: 0, edgeIndexInLeg: 0 },
        decisionNodeId: "D",
      },
    });
  });

  it("traveling on the last edge of a leg: the next leg, from the edge's head", () => {
    const fx = fixture();
    fx.engine.advanceTo(5); // A-B in flight
    expect(boundaryOf(fx)).toEqual({
      ok: true,
      boundary: {
        modifiableFrom: { legIndex: 2, edgeIndexInLeg: 0 },
        decisionNodeId: "B",
      },
    });
  });

  it("traveling mid-leg: the next edge of the same leg, from the edge's head", () => {
    const fx = midLegFixture();
    fx.engine.advanceTo(2); // on D-A, leg 0 is D-A, A-B
    expect(boundaryOf(fx)).toEqual({
      ok: true,
      boundary: {
        modifiableFrom: { legIndex: 0, edgeIndexInLeg: 1 },
        decisionNodeId: "A",
      },
    });
  });

  it("servicing: the next leg, from the serviced stop", () => {
    const fx = fixture({ serviceTimePerStop: 3 });
    fx.engine.advanceTo(6);
    expect(fx.engine.getState().vehicles[0]?.phase).toBe("servicing");
    expect(boundaryOf(fx)).toEqual({
      ok: true,
      boundary: {
        modifiableFrom: { legIndex: 1, edgeIndexInLeg: 0 },
        decisionNodeId: "A",
      },
    });
  });

  it("blocked: the refused edge, from the node it waits at", () => {
    const fx = fixture({ exit: false });
    fx.graph.closeEdge("B-D");
    fx.engine.advanceTo(7);
    expect(fx.engine.getState().vehicles[0]?.phase).toBe("blocked");
    expect(boundaryOf(fx)).toEqual({
      ok: true,
      boundary: {
        modifiableFrom: { legIndex: 2, edgeIndexInLeg: 0 },
        decisionNodeId: "B",
      },
    });
  });

  it("completed: nothing modifiable", () => {
    const fx = fixture();
    fx.engine.advanceTo(100);
    expect(boundaryOf(fx)).toEqual({ ok: true, boundary: null });
  });

  it("fails on a state that does not match the route", () => {
    const fx = fixture();
    const snapshot = fx.engine.getRouteProgressSnapshot();
    const [r] = snapshot.routes;
    const [s] = snapshot.vehicleStates;
    if (r === undefined || s === undefined) {
      throw new Error("missing");
    }
    expect(
      resolveRepairBoundary(r, { ...s, completedEdgeIds: ["A-B"] }, fx.graph).ok,
    ).toBe(false);
  });
});

/** Serving B only on a graph where leg 0 is D-A, A-B and A-X-B also exists. */
function midLegFixture(): Fixture {
  const graph = new RoadGraph();
  ["D", "A", "B", "X"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "A", 5);
  addEdge(graph, "A", "D", 5);
  addEdge(graph, "A", "B", 2);
  addEdge(graph, "B", "A", 2);
  addEdge(graph, "A", "X", 1);
  addEdge(graph, "X", "B", 2);
  const orders = [order("B", "B")];
  const vehicles = [vehicle("v1")];
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [route("v1", "B")],
    orders,
    vehicles,
    closedEdgePolicy: "block",
  });
  engine.start();
  return { engine, graph, orders, vehicles };
}

// ---------------------------------------------------------------------------
// closures
// ---------------------------------------------------------------------------

describe("planRouteRepairs: road_closed", () => {
  it("critical scenario: B-D closed at t=5 while A-B is in flight", () => {
    const fx = fixture();
    fx.engine.advanceTo(5);
    const { snapshot, affected } = applyEvent(fx, closed("B-D"));

    const plan = repairedOf(onlyPlan(inputFor(fx, snapshot, affected)));

    expect(plan).toMatchObject({
      vehicleId: "v1",
      routeId: "route-v1",
      fromVersion: 1,
      toVersion: 2,
      legIndexes: [2],
      expectedSimTime: 5,
    });
    expect(plan.expectedRoute === snapshot.routes[0]).toBe(true);
    expect(plan.expectedVehicleState === snapshot.vehicleStates[0]).toBe(true);
    expect(edgesOf(plan.route)).toEqual([["D-A"], ["A-B"], ["B-A", "A-D"]]);
    expect(plan.route.legs[2]?.duration).toBe(7);
    expect(plan.route.legs[0] === snapshot.routes[0]?.legs[0]).toBe(true);
    expect(plan.route.totalTravelTime).toBe(14);
    expect(isDeepFrozen(plan)).toBe(true);

    // The engine accepts the plan as is.
    const result = fx.engine.replaceCommittedRoute({
      vehicleId: plan.vehicleId,
      expectedSimTime: plan.expectedSimTime,
      expectedRoute: plan.expectedRoute,
      expectedVehicleState: plan.expectedVehicleState,
      newRoute: plan.route,
    });
    expect(result.ok).toBe(true);
    fx.engine.advanceTo(100);
    expect(fx.engine.getState()).toMatchObject({
      status: "completed",
      simTime: 14,
    });
  });

  it("closure before the vehicle reaches the affected leg (t=3, A-B)", () => {
    const fx = fixture();
    fx.engine.advanceTo(3);
    const { snapshot, affected } = applyEvent(fx, closed("A-B"));

    const plan = repairedOf(onlyPlan(inputFor(fx, snapshot, affected)));

    expect(plan.legIndexes).toEqual([1]);
    expect(edgesOf(plan.route)).toEqual([["D-A"], ["A-D", "D-B"], ["B-D"]]);
  });

  it("no path: unrepairable NO_PATH and no route offered", () => {
    const fx = fixture({ exit: false });
    fx.engine.advanceTo(5);
    const { snapshot, affected } = applyEvent(fx, closed("B-D"));

    expect(onlyPlan(inputFor(fx, snapshot, affected))).toMatchObject({
      kind: "unrepairable",
      reason: "NO_PATH",
      legIndexes: [2],
    });
  });

  it("closing a completed edge or the in-flight edge leaves the route unchanged", () => {
    for (const edgeId of ["D-A", "A-B"]) {
      const fx = fixture();
      fx.engine.advanceTo(5);
      const { snapshot, affected } = applyEvent(fx, closed(edgeId));
      expect(affected).toEqual([]);
      expect(onlyPlan(inputFor(fx, snapshot, affected))).toEqual({
        vehicleId: "v1",
        routeId: "route-v1",
        routeVersion: 1,
        kind: "unchanged",
        reason: "NOT_AFFECTED",
      });
    }
  });

  it("re-filters occurrences against the boundary instead of trusting them", () => {
    const fx = fixture();
    fx.engine.advanceTo(5);
    const { snapshot } = applyEvent(fx, closed("D-A"));
    // A stale or hand-built M2 answer naming the completed (0,0) and the
    // in-flight (1,0) positions only.
    const injected: AffectedRoute = {
      routeId: "route-v1",
      vehicleId: "v1",
      routeVersion: 1,
      impact: "INVALIDATED",
      occurrences: [
        { legIndex: 0, edgeIndexInLeg: 0 },
        { legIndex: 1, edgeIndexInLeg: 0 },
      ],
      inFlightOnEdge: true,
    };

    expect(onlyPlan(inputFor(fx, snapshot, [injected]))).toMatchObject({
      kind: "unchanged",
      reason: "NO_FUTURE_OCCURRENCE",
    });
  });

  it("repairs only the future occurrence of an in-flight edge that recurs later", () => {
    // Orders A, B, C (at A), E (at B): legs D-A, A-B, B-A, A-B, B-D.
    const graph = buildGraph(true);
    const orders = [
      order("A", "A"),
      order("B", "B"),
      order("C", "A"),
      order("E", "B"),
    ];
    const fx = fixture({
      graph,
      orders,
      routes: [route("v1", "A", "B", "C", "E")],
    });
    expect(edgesOf(fx.engine.getRouteProgressSnapshot().routes[0] as ExpandedRoute)).toEqual([
      ["D-A"],
      ["A-B"],
      ["B-A"],
      ["A-B"],
      ["B-D"],
    ]);
    fx.engine.advanceTo(5); // A-B in flight at (1,0)
    const { snapshot, affected } = applyEvent(fx, closed("A-B"));
    expect(affected[0]).toMatchObject({
      occurrences: [{ legIndex: 3, edgeIndexInLeg: 0 }],
      inFlightOnEdge: true,
    });

    const plan = repairedOf(onlyPlan(inputFor(fx, snapshot, affected)));

    expect(plan.legIndexes).toEqual([3]);
    expect(edgesOf(plan.route)).toEqual([
      ["D-A"],
      ["A-B"],
      ["B-A"],
      ["A-D", "D-B"],
      ["B-D"],
    ]);
  });

  it("keeps the preserved prefix of a mid-leg boundary", () => {
    const fx = midLegFixture();
    fx.engine.advanceTo(2);
    const { snapshot, affected } = applyEvent(fx, closed("A-B"));

    const plan = repairedOf(onlyPlan(inputFor(fx, snapshot, affected)));

    expect(edgesOf(plan.route)).toEqual([
      ["D-A", "A-X", "X-B"],
      ["B-A", "A-D"],
    ]);
    // The duration estimate counts the kept prefix too.
    expect(plan.route.legs[0]?.duration).toBe(8);
  });

  it("re-paths the next leg of a servicing vehicle", () => {
    const fx = fixture({ serviceTimePerStop: 3 });
    fx.engine.advanceTo(6);
    const { snapshot, affected } = applyEvent(fx, closed("A-B"));

    const plan = repairedOf(onlyPlan(inputFor(fx, snapshot, affected)));
    expect(edgesOf(plan.route)).toEqual([["D-A"], ["A-D", "D-B"], ["B-D"]]);
  });

  it("is atomic per vehicle: one unrepairable mandatory leg means no route", () => {
    const fx = fixture({ exit: false });
    fx.engine.advanceTo(3);
    fx.graph.closeEdge("A-B"); // repairable via A-D, D-B
    const { snapshot, affected } = applyEvent(fx, closed("B-D")); // not

    expect(onlyPlan(inputFor(fx, snapshot, affected))).toMatchObject({
      kind: "unrepairable",
      reason: "NO_PATH",
      legIndexes: [2],
    });
  });
});

// ---------------------------------------------------------------------------
// hazards and reopenings
// ---------------------------------------------------------------------------

describe("planRouteRepairs: hazards and road_reopened", () => {
  it("repairs a hazard left by an earlier event on an unrelated event", () => {
    const fx = fixture();
    fx.engine.advanceTo(3);
    fx.graph.closeEdge("B-D"); // earlier, unrepaired
    const { snapshot, affected } = applyEvent(fx, retimed("D-U", 2));
    expect(affected).toEqual([]);

    const plan = repairedOf(onlyPlan(inputFor(fx, snapshot, affected)));
    expect(plan.legIndexes).toEqual([2]);
    expect(edgesOf(plan.route)[2]).toEqual(["B-A", "A-D"]);
  });

  it("plans a blocked vehicle from the node it waits at", () => {
    const fx = fixture();
    fx.graph.closeEdge("B-D");
    fx.engine.advanceTo(7);
    expect(fx.engine.getState().vehicles[0]?.phase).toBe("blocked");
    const { snapshot, affected } = applyEvent(fx, retimed("D-U", 2));

    const plan = repairedOf(onlyPlan(inputFor(fx, snapshot, affected)));
    expect(edgesOf(plan.route)[2]).toEqual(["B-A", "A-D"]);
  });

  it("reopen: a route that was waiting on the edge is already valid", () => {
    const fx = fixture({ exit: false });
    fx.graph.closeEdge("B-D");
    fx.engine.advanceTo(10);
    const { snapshot, affected } = applyEvent(fx, {
      id: "ev",
      type: "road_reopened",
      effectiveTime: 10,
      edgeId: "B-D",
    });

    expect(
      onlyPlan(inputFor(fx, snapshot, affected, { reopenedEdgeId: "B-D" })),
    ).toMatchObject({ kind: "unchanged", reason: "ROUTE_ALREADY_VALID" });
  });

  it("reopen: other hazards are still repaired", () => {
    const fx = fixture();
    fx.engine.advanceTo(3);
    fx.graph.closeEdge("A-B");
    fx.graph.closeEdge("B-D");
    const { snapshot, affected } = applyEvent(fx, {
      id: "ev",
      type: "road_reopened",
      effectiveTime: 3,
      edgeId: "B-D",
    });

    const plan = repairedOf(
      onlyPlan(inputFor(fx, snapshot, affected, { reopenedEdgeId: "B-D" })),
    );
    expect(plan.legIndexes).toEqual([1]);
    expect(edgesOf(plan.route)).toEqual([["D-A"], ["A-D", "D-B"], ["B-D"]]);
  });

  it("reopen: a healthy route is not re-pathed through the reopened edge", () => {
    const fx = fixture();
    fx.graph.closeEdge("A-B");
    fx.engine.advanceTo(3);
    // Repair to A-D, D-B first, then reopen A-B: no snap back.
    const first = applyEvent(fx, retimed("D-U", 2));
    const plan = repairedOf(onlyPlan(inputFor(fx, first.snapshot, first.affected)));
    fx.engine.replaceCommittedRoute({ ...plan, newRoute: plan.route });

    const { snapshot, affected } = applyEvent(fx, {
      id: "ev2",
      type: "road_reopened",
      effectiveTime: 3,
      edgeId: "A-B",
    });
    expect(
      onlyPlan(inputFor(fx, snapshot, affected, { reopenedEdgeId: "A-B" })),
    ).toMatchObject({ kind: "unchanged", reason: "NOT_AFFECTED", routeVersion: 2 });
  });
});

// ---------------------------------------------------------------------------
// travel-time changes
// ---------------------------------------------------------------------------

describe("planRouteRepairs: travel_time_changed", () => {
  function retimeAt3(multiplier: number): VehicleRepairPlan {
    const fx = fixture();
    fx.engine.advanceTo(3);
    const { snapshot, affected } = applyEvent(fx, retimed("A-B", multiplier));
    expect(affected[0]?.impact).toBe("RETIMED");
    return onlyPlan(inputFor(fx, snapshot, affected));
  }

  it("adopts a strictly cheaper detour after an increase", () => {
    const plan = repairedOf(retimeAt3(10)); // A-B 20 vs A-D-B 10
    expect(edgesOf(plan.route)[1]).toEqual(["A-D", "D-B"]);
  });

  it("keeps the path after an increase with no cheaper detour", () => {
    expect(retimeAt3(2)).toMatchObject({
      kind: "unchanged",
      reason: "NO_CHEAPER_PATH",
    });
  });

  it("keeps the path on a tie (minimal change)", () => {
    expect(retimeAt3(5)).toMatchObject({
      kind: "unchanged",
      reason: "NO_CHEAPER_PATH",
    });
  });

  it("keeps the path after a decrease", () => {
    expect(retimeAt3(0.5)).toMatchObject({
      kind: "unchanged",
      reason: "NO_CHEAPER_PATH",
    });
  });

  it("does not repair a retimed edge that is already in flight", () => {
    const fx = fixture();
    fx.engine.advanceTo(5);
    const { snapshot, affected } = applyEvent(fx, retimed("A-B", 10));
    expect(onlyPlan(inputFor(fx, snapshot, affected))).toMatchObject({
      kind: "unchanged",
      reason: "NOT_AFFECTED",
    });
  });
});

// ---------------------------------------------------------------------------
// fleet-level properties
// ---------------------------------------------------------------------------

describe("planRouteRepairs: fleet, determinism and input checks", () => {
  function twoVehicles(): Fixture {
    return fixture({
      routes: [route("v2", "C"), route("v1", "A", "B")],
      orders: [order("A", "A"), order("B", "B"), order("C", "A")],
      vehicles: [vehicle("v1"), vehicle("v2")],
    });
  }

  it("plans every vehicle, sorted by vehicleId, leaving unaffected ones unchanged", () => {
    const fx = twoVehicles();
    fx.engine.advanceTo(5);
    const { snapshot, affected } = applyEvent(fx, closed("B-D"));

    const plans = plansOf(inputFor(fx, snapshot, affected));

    expect(plans.map((plan) => [plan.vehicleId, plan.kind])).toEqual([
      ["v1", "repaired"],
      ["v2", "unchanged"],
    ]);
  });

  it("does not depend on the order of the input arrays", () => {
    const fx = twoVehicles();
    fx.engine.advanceTo(5);
    const { snapshot, affected } = applyEvent(fx, closed("B-D"));
    const reversed = {
      simTime: snapshot.simTime,
      routes: [...snapshot.routes].reverse(),
      vehicleStates: [...snapshot.vehicleStates].reverse(),
    };

    expect(plansOf(inputFor(fx, snapshot, affected))).toEqual(
      plansOf({
        ...inputFor(fx, snapshot, affected),
        snapshot: reversed,
        orders: [...fx.orders].reverse(),
        vehicles: [...fx.vehicles].reverse(),
      }),
    );
  });

  it("is deterministic and pure: same output, graph and snapshot untouched", () => {
    const fx = twoVehicles();
    fx.engine.advanceTo(5);
    const { snapshot, affected } = applyEvent(fx, closed("B-D"));
    const graphBefore = graphState(fx.graph);
    const input = inputFor(fx, snapshot, affected);

    const first = planRouteRepairs(input);
    const second = planRouteRepairs(input);

    expect(first).toEqual(second);
    expect(graphState(fx.graph)).toEqual(graphBefore);
    expect(fx.engine.getRouteProgressSnapshot()).toEqual(snapshot);
  });

  it("never plans a completed vehicle", () => {
    const fx = twoVehicles();
    fx.engine.advanceTo(10); // v2 completed
    const { snapshot, affected } = applyEvent(fx, closed("D-A"));
    const plans = plansOf(inputFor(fx, snapshot, affected));
    expect(plans[1]).toMatchObject({
      vehicleId: "v2",
      kind: "unchanged",
      reason: "NOTHING_MODIFIABLE",
    });
  });

  it("rejects inconsistent input", () => {
    const fx = twoVehicles();
    fx.engine.advanceTo(5);
    const { snapshot, affected } = applyEvent(fx, closed("B-D"));
    const base = inputFor(fx, snapshot, affected);
    const firstAffected = affected[0] as AffectedRoute;

    const variants: RouteRepairInput[] = [
      {
        ...base,
        snapshot: { ...snapshot, vehicleStates: snapshot.vehicleStates.slice(1) },
      },
      {
        ...base,
        snapshot: {
          ...snapshot,
          vehicleStates: [...snapshot.vehicleStates].reverse(),
        },
      },
      { ...base, affectedRoutes: [{ ...firstAffected, vehicleId: "v9" }] },
      { ...base, affectedRoutes: [{ ...firstAffected, routeVersion: 7 }] },
      { ...base, affectedRoutes: [firstAffected, firstAffected] },
      {
        ...base,
        snapshot: {
          ...snapshot,
          vehicleStates: snapshot.vehicleStates.map((state) => ({
            ...state,
            completedEdgeIds: ["U-U"],
          })),
        },
      },
    ];

    for (const input of variants) {
      expect(planRouteRepairs(input)).toMatchObject({
        ok: false,
        reason: "INCONSISTENT_INPUT",
      });
    }
  });
});

// ---------------------------------------------------------------------------
// validator
// ---------------------------------------------------------------------------

describe("validateRepairedRoute", () => {
  /** A valid plan for the critical scenario, as a validator input. */
  function valid(): { fx: Fixture; input: RepairValidationInput } {
    const fx = fixture();
    fx.engine.advanceTo(5);
    const { snapshot, affected } = applyEvent(fx, closed("B-D"));
    const plan = repairedOf(onlyPlan(inputFor(fx, snapshot, affected)));
    return {
      fx,
      input: {
        current: plan.expectedRoute,
        repaired: plan.route,
        state: plan.expectedVehicleState,
        graph: fx.graph,
        allRoutes: snapshot.routes,
        orders: fx.orders,
        vehicles: fx.vehicles,
      },
    };
  }

  function withLegs(
    r: ExpandedRoute,
    legEdges: Readonly<Record<number, readonly string[]>>,
  ): ExpandedRoute {
    return {
      ...r,
      legs: r.legs.map((leg) => ({
        ...leg,
        edgeIds: legEdges[leg.legIndex] ?? leg.edgeIds,
      })),
    };
  }

  function ruleOf(input: RepairValidationInput): string {
    const result = validateRepairedRoute(input);
    return result.ok ? "ok" : result.rule;
  }

  it("accepts the planned repair", () => {
    expect(ruleOf(valid().input)).toBe("ok");
  });

  it("accepts a preserved prefix whose completed and in-flight edges are closed now", () => {
    const { fx, input } = valid();
    fx.graph.closeEdge("D-A");
    fx.graph.closeEdge("A-B");
    expect(ruleOf(input)).toBe("ok");
  });

  it("rejects a closed or unknown edge in the modifiable suffix", () => {
    const { fx, input } = valid();
    expect(
      ruleOf({ ...input, repaired: withLegs(input.repaired, { 2: ["B-Z"] }) }),
    ).toBe("SUFFIX_EDGE");
    fx.graph.closeEdge("A-D");
    expect(ruleOf(input)).toBe("SUFFIX_EDGE");
  });

  it("rejects a non-contiguous suffix or one ending elsewhere", () => {
    const { input } = valid();
    expect(
      ruleOf({ ...input, repaired: withLegs(input.repaired, { 2: ["A-D"] }) }),
    ).toBe("CONTIGUITY");
    expect(
      ruleOf({ ...input, repaired: withLegs(input.repaired, { 2: ["B-A"] }) }),
    ).toBe("CONTIGUITY");
  });

  it("rejects a change to completed or in-flight edges", () => {
    const { input } = valid();
    expect(
      ruleOf({ ...input, repaired: withLegs(input.repaired, { 0: ["D-U"] }) }),
    ).toBe("PRESERVED_PREFIX");
    expect(
      ruleOf({
        ...input,
        repaired: withLegs(input.repaired, { 1: ["A-D", "D-B"] }),
      }),
    ).toBe("PRESERVED_PREFIX");
  });

  it("rejects identity, version and stop-sequence changes", () => {
    const { input } = valid();
    const r = input.repaired;
    expect(ruleOf({ ...input, repaired: { ...r, routeId: "x" } })).toBe(
      "IDENTITY",
    );
    expect(ruleOf({ ...input, repaired: { ...r, version: 3 } })).toBe(
      "VERSION",
    );
    expect(ruleOf({ ...input, repaired: { ...r, version: 1 } })).toBe(
      "VERSION",
    );
    expect(
      ruleOf({ ...input, repaired: { ...r, legs: r.legs.slice(0, 2) } }),
    ).toBe("STOP_SEQUENCE");
    expect(
      ruleOf({
        ...input,
        repaired: {
          ...r,
          legs: r.legs.map((leg) =>
            leg.legIndex === 1 ? { ...leg, arrivalOrderId: "A" } : leg,
          ),
        },
      }),
    ).toBe("STOP_SEQUENCE");
  });

  it("rejects an order assigned to two routes", () => {
    const { input } = valid();
    const other: ExpandedRoute = {
      ...input.current,
      routeId: "route-v2",
      vehicleId: "v2",
      legs: input.current.legs.slice(1),
    };
    expect(ruleOf({ ...input, allRoutes: [...input.allRoutes, other] })).toBe(
      "DUPLICATE_ORDER",
    );
  });

  it("rejects a route over capacity", () => {
    const { input } = valid();
    expect(ruleOf({ ...input, vehicles: [vehicle("v1", 1)] })).toBe(
      "CAPACITY",
    );
    expect(
      ruleOf({ ...input, orders: [order("A", "A", 6), order("B", "B", 5)] }),
    ).toBe("CAPACITY");
    expect(ruleOf({ ...input, vehicles: [] })).toBe("CAPACITY");
  });

  it("rejects a state that does not match the current route", () => {
    const { input } = valid();
    expect(
      ruleOf({ ...input, state: { ...input.state, routeVersion: 2 } }),
    ).toBe("INCONSISTENT_STATE");
  });
});
