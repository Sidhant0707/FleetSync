import { describe, expect, it } from "vitest";

import { resolveRouteCommitment } from "./affectedEntities.js";
import {
  OperationalEventOrchestrator,
  type OrchestratedEventResult,
  type RepairReport,
} from "./eventOrchestrator.js";
import { checkFleetInvariants } from "./fleetInvariants.js";
import type { OperationalEvent } from "./operationalEvents.js";
import { RoadGraph } from "./RoadGraph.js";
import { SimulationEngine } from "./simulation.js";
import type { Order, Route, RouteStop, Vehicle } from "./types.js";

function addNode(graph: RoadGraph, id: string): void {
  graph.addNode({ id, lat: 0, lng: 0 });
}

function addEdge(graph: RoadGraph, from: string, to: string, weight: number): void {
  graph.addEdge({ id: `${from}-${to}`, fromNodeId: from, toNodeId: to, baseWeight: weight });
}

/** Directed ring D-A 5, A-B 2, B-C 2, C-D 5, plus A-C 3, C-B 2, B-D 5. */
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

/** M3 harness without a second exit from B: D <-> A, D <-> B, A -> B. */
function noExit(): RoadGraph {
  const graph = new RoadGraph();
  ["D", "A", "B"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "A", 5);
  addEdge(graph, "A", "D", 5);
  addEdge(graph, "D", "B", 5);
  addEdge(graph, "B", "D", 5);
  addEdge(graph, "A", "B", 2);
  return graph;
}

const vehicle = (id: string): Vehicle => ({ id, label: id, capacity: 10, depotId: "d1", status: "idle" });
const order = (id: string, nodeId: string): Order => ({ id, nodeId, demand: 1, status: "pending" });

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  const stops: RouteStop[] = orderIds.map((orderId, index) => ({ orderId, sequenceNo: index + 1 }));
  return { id: `route-${vehicleId}`, vehicleId, version: 1, stops };
}

interface Harness {
  readonly engine: SimulationEngine;
  readonly graph: RoadGraph;
  readonly orchestrator: OperationalEventOrchestrator;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
}

function harness(graph: RoadGraph, routes: readonly Route[], orders: readonly Order[], vehicles: readonly Vehicle[]): Harness {
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes,
    orders,
    vehicles,
    closedEdgePolicy: "block",
  });
  engine.start();
  const orchestrator = new OperationalEventOrchestrator({ engine, graph, orders, vehicles });
  return { engine, graph, orchestrator, orders, vehicles };
}

/** v1 serves A, B, C on the ring. */
const abc = (): Harness =>
  harness(ring(), [route("v1", "A", "B", "C")], [order("A", "A"), order("B", "B"), order("C", "C")], [vehicle("v1")]);

let counter = 0;
const id = (): string => `fb-${String(++counter)}`;
const close = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "road_closed", effectiveTime: t, edgeId });
const reopen = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "road_reopened", effectiveTime: t, edgeId });

function reportOf(result: OrchestratedEventResult): Extract<RepairReport, { status: "completed" }> {
  if (result.repair === null || result.repair.status !== "completed") {
    throw new Error(`no completed report: ${JSON.stringify(result.repair)}`);
  }
  expect(result.repair.invariants.violations).toEqual([]);
  return result.repair;
}

/** Advance one unit at a time; M2 and fleet invariants hold at every instant. */
function runChecked(h: Harness): void {
  for (let t = h.engine.getState().simTime + 1; t <= 100; t++) {
    h.engine.advanceTo(t);
    const snapshot = h.engine.getRouteProgressSnapshot();
    snapshot.routes.forEach((r, i) => {
      const state = snapshot.vehicleStates[i];
      expect(state !== undefined && resolveRouteCommitment(r, state).ok).toBe(true);
    });
    const report = checkFleetInvariants({
      snapshot,
      graph: h.graph,
      orders: h.orders,
      vehicles: h.vehicles,
      heldOrders: new Map(h.orchestrator.getUnreachableOrders().map((u) => [u.orderId, u.vehicleId])),
    });
    expect(report.violations).toEqual([]);
    if (h.engine.getState().status === "completed") {
      return;
    }
  }
}

const delivered = (h: Harness): readonly string[] => h.engine.getState().deliveries.map((d) => d.orderId);

describe("fallback: re-sequencing when localized repair fails", () => {
  it("re-orders A, B, C to A, C, B when B can no longer reach C", () => {
    const h = abc();
    // D-A closes while in flight (no effect on it) but removes B-D-A-C.
    expect(reportOf(h.orchestrator.handle(close("D-A", 2))).fallbacks).toEqual([]);
    const report = reportOf(h.orchestrator.handle(close("B-C", 2)));

    expect(report.outcomes).toMatchObject([{ vehicleId: "v1", kind: "unrepairable", reason: "NO_PATH" }]);
    expect(report.fallbacks).toMatchObject([
      {
        vehicleId: "v1",
        kind: "replanned",
        fromVersion: 1,
        toVersion: 2,
        sequence: ["C", "B"],
        dropped: [],
        reinserted: [],
        limitReached: false,
      },
    ]);
    expect(report.unreachableOrders).toEqual([]);

    runChecked(h);
    expect(delivered(h)).toEqual(["A", "C", "B"]);
    expect(h.engine.getState()).toMatchObject({ status: "completed", simTime: 15 });
    expect(h.engine.getEvents().some((e) => e.type === "vehicle.blocked")).toBe(false);
  });

  it("does not run when localized repair succeeds (no churn)", () => {
    const h = abc();
    const report = reportOf(h.orchestrator.handle(close("A-B", 2))); // A-C-B detour exists
    expect(report.outcomes).toMatchObject([{ kind: "repaired" }]);
    expect(report.fallbacks).toEqual([]);
  });
});

describe("fallback: UNREACHABLE pool", () => {
  /** A-B then C-B close at t=2: nothing leads to B any more. */
  function bIsolated(): Harness {
    const h = abc();
    reportOf(h.orchestrator.handle(close("A-B", 2))); // repaired via A-C-B
    const report = reportOf(h.orchestrator.handle(close("C-B", 2)));
    expect(report.fallbacks).toMatchObject([
      { vehicleId: "v1", kind: "replanned", sequence: ["C"], dropped: ["B"] },
    ]);
    expect(report.unreachableOrders).toEqual([{ orderId: "B", vehicleId: "v1" }]);
    return h;
  }

  it("drops an isolated stop and serves the rest", () => {
    const h = bIsolated();
    runChecked(h);
    expect(delivered(h)).toEqual(["A", "C"]);
    // The order stays UNREACHABLE: the vehicle carried it home.
    expect(h.orchestrator.getUnreachableOrders()).toEqual([{ orderId: "B", vehicleId: "v1" }]);
  });

  it("re-inserts the order when a reopening makes it serviceable again", () => {
    const h = bIsolated();
    const report = reportOf(h.orchestrator.handle(reopen("C-B", 4)));

    expect(report.fallbacks).toMatchObject([
      { vehicleId: "v1", kind: "replanned", sequence: ["C", "B"], reinserted: ["B"], dropped: [] },
    ]);
    expect(report.unreachableOrders).toEqual([]);

    runChecked(h);
    expect(delivered(h)).toEqual(["A", "C", "B"]);
  });

  it("keeps holding the order after a reopening that does not help it", () => {
    const h = bIsolated();
    reportOf(h.orchestrator.handle(close("D-A", 3))); // in flight: no effect
    const report = reportOf(h.orchestrator.handle(reopen("D-A", 4)));

    // B is still cut off (A-B and C-B closed): no re-plan, no churn.
    expect(report.fallbacks).toEqual([]);
    expect(report.unreachableOrders).toEqual([{ orderId: "B", vehicleId: "v1" }]);
    expect(h.engine.getRouteProgressSnapshot().routes[0]?.version).toBe(3);
  });

  it("drop rather than wait: a stop with no way back to the depot", () => {
    // Policy (Notion design): a route must end at the depot, so a stop from
    // which the depot cannot be reached is UNREACHABLE; the vehicle does not
    // drive there to wait for a reopening.
    const h = harness(noExit(), [route("v1", "A", "B")], [order("A", "A"), order("B", "B")], [vehicle("v1")]);
    const report = reportOf(h.orchestrator.handle(close("B-D", 3)));

    expect(report.fallbacks).toMatchObject([
      { vehicleId: "v1", kind: "replanned", sequence: [], dropped: ["B"] },
    ]);
    runChecked(h);
    expect(delivered(h)).toEqual(["A"]);
    expect(h.engine.getState().simTime).toBe(10);
    expect(h.engine.getEvents().some((e) => e.type === "vehicle.blocked")).toBe(false);
  });
});

describe("fallback: limits of what can be done", () => {
  it("reports DEPOT_UNREACHABLE and leaves the vehicle blocked, not stalled", () => {
    const h = harness(noExit(), [route("v1", "A", "B")], [order("A", "A"), order("B", "B")], [vehicle("v1")]);
    const report = reportOf(h.orchestrator.handle(close("B-D", 5))); // A-B in flight

    expect(report.fallbacks).toMatchObject([
      { vehicleId: "v1", kind: "failed", reason: "DEPOT_UNREACHABLE" },
    ]);
    h.engine.advanceTo(30);
    expect(h.engine.getState().vehicles[0]).toMatchObject({ phase: "blocked", currentNodeId: "B" });
    expect(h.engine.getState().deliveries.map((d) => d.orderId)).toEqual(["A", "B"]);
  });
});

describe("fallback: determinism", () => {
  it("identical inputs give identical reports and runs", () => {
    function run(): unknown {
      const h = abc();
      const results = [
        h.orchestrator.handle({ ...close("A-B", 2), id: "x1" }),
        h.orchestrator.handle({ ...close("C-B", 2), id: "x2" }),
        h.orchestrator.handle({ ...reopen("C-B", 4), id: "x3" }),
      ];
      runChecked(h);
      return { results, events: h.engine.getEvents(), state: h.engine.getState() };
    }
    expect(run()).toEqual(run());
  });
});
