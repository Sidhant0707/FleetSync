import { describe, expect, it } from "vitest";

import { resolveRouteCommitment } from "./affectedEntities.js";
import { checkFleetInvariants } from "./fleetInvariants.js";
import { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute, RouteLeg } from "./routeExpansion.js";
import { shortestPath } from "./shortestPath.js";
import {
  SimulationEngine,
  type RouteReplacementRequest,
} from "./simulation.js";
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

/** D, A, B, C: depot spokes of 5, A-B 2, A-C 3, B-C 2, both directions. */
function square(): RoadGraph {
  const graph = new RoadGraph();
  ["D", "A", "B", "C"].forEach((id) => addNode(graph, id));
  for (const [a, b, w] of [
    ["D", "A", 5], ["D", "B", 5], ["D", "C", 5],
    ["A", "B", 2], ["A", "C", 3], ["B", "C", 2],
  ] as const) {
    addEdge(graph, a, b, w);
    addEdge(graph, b, a, w);
  }
  return graph;
}

/**
 * Leg 0 to B is D-A, A-B (no D-B), so a vehicle on D-A is mid-leg. X sits
 * next to A: A-X 1, X-B 1, B-X 1, X-D 5, B-D 5.
 */
function midLegGraph(): RoadGraph {
  const graph = new RoadGraph();
  ["D", "A", "B", "X"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "A", 5);
  addEdge(graph, "A", "B", 2);
  addEdge(graph, "A", "X", 1);
  addEdge(graph, "X", "B", 1);
  addEdge(graph, "B", "X", 1);
  addEdge(graph, "X", "D", 5);
  addEdge(graph, "B", "D", 5);
  return graph;
}

const vehicle = (id: string, capacity = 10): Vehicle => ({
  id, label: id, capacity, depotId: "d1", status: "idle",
});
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

function fixture(
  graph: RoadGraph,
  routes: readonly Route[],
  orders: readonly Order[],
  vehicles: readonly Vehicle[] = [vehicle("v1")],
  serviceTimePerStop = 0,
): Fixture {
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes,
    orders,
    vehicles,
    closedEdgePolicy: "block",
    serviceTimePerStop,
  });
  engine.start();
  return { engine, graph, orders, vehicles };
}

/** v1 serves A, B, C on the square graph. */
function abc(serviceTimePerStop = 0): Fixture {
  return fixture(
    square(),
    [route("v1", "A", "B", "C")],
    [order("A", "A"), order("B", "B"), order("C", "C")],
    [vehicle("v1")],
    serviceTimePerStop,
  );
}

/**
 * Builds a replacement plan the way a planner would: committed legs kept,
 * then the given remaining orders from the decision node, via shortestPath.
 */
function planRequest(
  fx: Fixture,
  remainingOrderIds: readonly string[],
  vehicleIndex = 0,
): RouteReplacementRequest {
  const snapshot = fx.engine.getRouteProgressSnapshot();
  const current = snapshot.routes[vehicleIndex] as ExpandedRoute;
  const state = snapshot.vehicleStates[vehicleIndex];
  if (state === undefined) {
    throw new Error("missing state");
  }
  const commitment = resolveRouteCommitment(current, state);
  if (!commitment.ok || commitment.commitment.modifiableFrom === null) {
    throw new Error("nothing modifiable");
  }
  const { legIndex: b, edgeIndexInLeg: kept } = commitment.commitment.modifiableFrom;
  const boundaryLeg = current.legs[b] as RouteLeg;
  const prefix = boundaryLeg.edgeIds.slice(0, kept);
  let node =
    kept > 0 ? fx.graph.getEdge(prefix[kept - 1] as string).toNodeId : boundaryLeg.fromNodeId;

  const nodeOf = (orderId: string): string =>
    (fx.orders.find((o) => o.id === orderId) as Order).nodeId;
  const targets = [...remainingOrderIds.map(nodeOf), current.depotNodeId];
  const count = b + targets.length;
  const legs: RouteLeg[] = current.legs.slice(0, b);
  let from = boundaryLeg.fromNodeId;

  targets.forEach((target, offset) => {
    const legIndex = b + offset;
    const path = shortestPath(fx.graph, node, target);
    if (!path.reachable) {
      throw new Error(`no path ${node} -> ${target}`);
    }
    const isLast = legIndex === count - 1;
    const orderId = remainingOrderIds[offset] ?? null;
    legs.push({
      legIndex,
      kind: isLast ? "stop_to_depot" : legIndex === 0 ? "depot_to_stop" : "stop_to_stop",
      fromNodeId: from,
      toNodeId: target,
      arrivalOrderId: isLast ? null : orderId,
      arrivalSequenceNo: isLast ? null : legIndex + 1,
      edgeIds: offset === 0 ? [...prefix, ...path.edgePath] : [...path.edgePath],
      duration: path.distance,
    });
    from = target;
    node = target;
  });

  return {
    vehicleId: current.vehicleId,
    expectedSimTime: snapshot.simTime,
    expectedRoute: current,
    expectedVehicleState: state,
    newRoute: {
      ...current,
      version: current.version + 1,
      legs,
      totalTravelTime: legs.reduce((sum, leg) => sum + leg.duration, 0),
    },
  };
}

function withLegs(
  req: RouteReplacementRequest,
  change: (legs: RouteLeg[]) => RouteLeg[],
): RouteReplacementRequest {
  return { ...req, newRoute: { ...req.newRoute, legs: change([...req.newRoute.legs]) } };
}

function expectRejected(fx: Fixture, req: RouteReplacementRequest, detail: RegExp): void {
  const before = fx.engine.getRouteProgressSnapshot();
  const result = fx.engine.replaceCommittedPlan(req);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.reason).toBe("INVALID_ROUTE");
    expect(detail.test(result.detail)).toBe(true);
  }
  expect(fx.engine.getRouteProgressSnapshot()).toEqual(before);
  expect(fx.engine.getRouteProgressSnapshot().routes[0] === before.routes[0]).toBe(true);
}

/** Runs to completion checking M2 and fleet invariants at every instant. */
function runChecked(fx: Fixture, limit = 100): void {
  for (let t = fx.engine.getState().simTime + 1; t <= limit; t++) {
    fx.engine.advanceTo(t);
    const report = checkFleetInvariants({
      snapshot: fx.engine.getRouteProgressSnapshot(),
      graph: fx.graph,
      orders: fx.orders,
      vehicles: fx.vehicles,
    });
    expect(report.violations).toEqual([]);
    if (fx.engine.getState().status === "completed") {
      return;
    }
  }
}

const delivered = (fx: Fixture): readonly string[] =>
  fx.engine.getState().deliveries.map((d) => d.orderId);

// ---------------------------------------------------------------------------

describe("SimulationEngine.replaceCommittedPlan: accepted changes", () => {
  it("re-orders the remaining stops; the in-flight leg and its stop stay", () => {
    const fx = abc();
    fx.engine.advanceTo(2); // on D-A, the only edge of leg 0: boundary (1,0)
    const before = fx.engine.getState().vehicles[0];

    const result = fx.engine.replaceCommittedPlan(planRequest(fx, ["C", "B"]));

    expect(result).toMatchObject({ ok: true, events: [] });
    expect(fx.engine.getState().vehicles[0]).toEqual({
      ...before,
      routeVersion: 2,
    });
    runChecked(fx);
    expect(delivered(fx)).toEqual(["A", "C", "B"]);
    expect(fx.engine.getState().deliveries.map((d) => d.sequenceNo)).toEqual([1, 2, 3]);
    // D-A 5, A-C 3, C-B 2, B-D 5
    expect(fx.engine.getState().simTime).toBe(15);
  });

  it("drops a remaining stop", () => {
    const fx = abc();
    fx.engine.advanceTo(2);

    expect(fx.engine.replaceCommittedPlan(planRequest(fx, ["B"])).ok).toBe(true);
    runChecked(fx);
    expect(delivered(fx)).toEqual(["A", "B"]);
  });

  it("drops every remaining stop: the boundary leg becomes the depot return", () => {
    const fx = abc();
    fx.engine.advanceTo(2);
    const result = fx.engine.replaceCommittedPlan(planRequest(fx, []));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.route.legs.map((leg) => [leg.kind, leg.arrivalOrderId])).toEqual([
        ["depot_to_stop", "A"],
        ["stop_to_depot", null],
      ]);
    }
    runChecked(fx);
    expect(delivered(fx)).toEqual(["A"]);
    expect(fx.engine.getState().simTime).toBe(10);
  });

  it("changes the destination of the leg in progress at a mid-leg boundary", () => {
    const fx = fixture(midLegGraph(), [route("v1", "B", "X")], [order("B", "B"), order("X", "X")]);
    fx.engine.advanceTo(2); // on D-A, edge 0 of leg 0 (D-A, A-B): boundary (0,1)

    const result = fx.engine.replaceCommittedPlan(planRequest(fx, ["X", "B"]));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.route.legs.map((leg) => leg.edgeIds)).toEqual([
        ["D-A", "A-X"],
        ["X-B"],
        ["B-D"],
      ]);
    }
    expect(fx.engine.getState().vehicles[0]).toMatchObject({
      currentEdgeId: "D-A",
      edgeElapsed: 2,
      edgeDuration: 5,
      nextStopSequenceNo: 1,
    });
    runChecked(fx);
    expect(delivered(fx)).toEqual(["X", "B"]);
    expect(fx.engine.getState().simTime).toBe(12);
  });

  it("re-plans the legs after a stop being serviced, never that stop", () => {
    const fx = abc(3);
    fx.engine.advanceTo(6); // servicing A until t=8
    expect(fx.engine.getState().vehicles[0]?.phase).toBe("servicing");

    expect(fx.engine.replaceCommittedPlan(planRequest(fx, ["C", "B"])).ok).toBe(true);
    expect(fx.engine.getState().vehicles[0]?.phase).toBe("servicing");
    runChecked(fx);
    expect(delivered(fx)).toEqual(["A", "C", "B"]);
  });

  it("resumes a blocked vehicle along the new plan", () => {
    const fx = abc();
    fx.graph.closeEdge("A-B");
    fx.engine.advanceTo(5); // A served, refused A-B
    expect(fx.engine.getState().vehicles[0]?.phase).toBe("blocked");

    const result = fx.engine.replaceCommittedPlan(planRequest(fx, ["C", "B"]));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.events.map((e) => e.type)).toEqual([
        "vehicle.unblocked",
        "vehicle.edge_entered",
      ]);
    }
    runChecked(fx);
    expect(delivered(fx)).toEqual(["A", "C", "B"]);
  });

  it("lets a dropped order be planned back later (it is still on board)", () => {
    const fx = abc();
    fx.engine.advanceTo(2);
    expect(fx.engine.replaceCommittedPlan(planRequest(fx, ["B"])).ok).toBe(true);
    fx.engine.advanceTo(3);
    expect(fx.engine.replaceCommittedPlan(planRequest(fx, ["B", "C"])).ok).toBe(true);
    runChecked(fx);
    expect(delivered(fx)).toEqual(["A", "B", "C"]);
  });
});

describe("SimulationEngine.replaceCommittedPlan: rejections", () => {
  function atTwo(): { fx: Fixture; req: RouteReplacementRequest } {
    const fx = abc();
    fx.engine.advanceTo(2);
    return { fx, req: planRequest(fx, ["C", "B"]) };
  }

  it("rejects a change to a committed leg", () => {
    const { fx, req } = atTwo();
    expectRejected(
      fx,
      withLegs(req, (legs) => legs.map((leg) => (leg.legIndex === 0 ? { ...leg, arrivalOrderId: "C" } : leg))),
      /Leg 0 is committed/,
    );
  });

  it("rejects an altered committed edge at a mid-leg boundary", () => {
    const fx = fixture(midLegGraph(), [route("v1", "B", "X")], [order("B", "B"), order("X", "X")]);
    fx.engine.advanceTo(2);
    const req = planRequest(fx, ["X", "B"]);
    expectRejected(
      fx,
      withLegs(req, (legs) => legs.map((leg) => (leg.legIndex === 0 ? { ...leg, edgeIds: ["X-D", "D-A"] } : leg))),
      /alters its 1 committed edge/,
    );
  });

  it("rejects serving an order again, twice, or one the engine does not know (M8.0)", () => {
    const { fx } = atTwo();
    const extra = { ...fx, orders: [...fx.orders, order("Z", "B")] };
    expectRejected(fx, planRequest(fx, ["A", "B", "C"]), /serves order A a second time/);
    expectRejected(fx, planRequest(fx, ["B", "B"]), /serves order B a second time/);

    // Z was never registered with the engine: rejected, nothing changes.
    const before = fx.engine.getRouteProgressSnapshot();
    const result = fx.engine.replaceCommittedPlan(planRequest(extra, ["B", "Z"]));
    expect(result).toMatchObject({ ok: false, reason: "UNKNOWN_ORDER" });
    expect(fx.engine.getRouteProgressSnapshot()).toEqual(before);
  });

  it("rejects broken structure", () => {
    const { fx, req } = atTwo();
    const cases: [RegExp, (legs: RouteLeg[]) => RouteLeg[]][] = [
      [/numbered/, (legs) => legs.map((l) => (l.legIndex === 2 ? { ...l, legIndex: 7 } : l))],
      [/starts at/, (legs) => legs.map((l) => (l.legIndex === 2 ? { ...l, fromNodeId: "A" } : l))],
      [/kind/, (legs) => legs.map((l) => (l.legIndex === 1 ? { ...l, kind: "stop_to_depot" } : l))],
      [/sequence number/, (legs) => legs.map((l) => (l.legIndex === 1 ? { ...l, arrivalSequenceNo: 5 } : l))],
      [/arrives at no order/, (legs) => legs.map((l) => (l.legIndex === 1 ? { ...l, arrivalOrderId: null } : l))],
      [/expected stop_to_depot/, (legs) => legs.slice(0, 3)],
      [/return to depot/, (legs) => legs.map((l) => (l.legIndex === 3 ? { ...l, arrivalOrderId: "B", arrivalSequenceNo: 4 } : l))],
      [/unknown edge/, (legs) => legs.map((l) => (l.legIndex === 1 ? { ...l, edgeIds: ["A-Q"] } : l))],
      [/not contiguous/, (legs) => legs.map((l) => (l.legIndex === 1 ? { ...l, edgeIds: ["B-C"] } : l))],
      [/ends at/, (legs) => legs.map((l) => (l.legIndex === 1 ? { ...l, edgeIds: ["A-B"] } : l))],
      [/invalid duration/, (legs) => legs.map((l) => (l.legIndex === 1 ? { ...l, duration: -1 } : l))],
    ];
    for (const [detail, change] of cases) {
      expectRejected(fx, withLegs(req, change), detail);
    }
  });

  it("rejects a closed edge in the new plan", () => {
    const { fx, req } = atTwo();
    fx.graph.closeEdge("A-C");
    expectRejected(fx, req, /closed edge A-C/);
  });

  it("rejects an unchanged plan and keeps every staleness guard", () => {
    const { fx } = atTwo();
    expectRejected(fx, planRequest(fx, ["B", "C"]), /does not change/);

    const req = planRequest(fx, ["C", "B"]);
    const stale = fx.engine.replaceCommittedPlan({
      ...req,
      expectedVehicleState: { ...req.expectedVehicleState, edgeElapsed: 1 },
    });
    expect(stale).toMatchObject({ ok: false, reason: "PROGRESS_MISMATCH" });
    expect(
      fx.engine.replaceCommittedPlan({ ...req, newRoute: { ...req.newRoute, version: 3 } }),
    ).toMatchObject({ ok: false, reason: "INVALID_ROUTE" });
  });

  it("replaceCommittedRoute still refuses stop-sequence changes", () => {
    const { fx, req } = atTwo();
    expect(fx.engine.replaceCommittedRoute(req)).toMatchObject({
      ok: false,
      reason: "INVALID_ROUTE",
    });
  });
});
