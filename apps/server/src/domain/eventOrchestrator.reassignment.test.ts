import { describe, expect, it } from "vitest";

import {
  OperationalEventOrchestrator,
  type OrchestratedEventResult,
  type RepairReport,
  type UnreachablePolicy,
} from "./eventOrchestrator.js";
import { checkFleetInvariants, type FleetInvariantViolation } from "./fleetInvariants.js";
import type { OperationalEvent } from "./operationalEvents.js";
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
 * D <-> A (5), D <-> K (4), K -> X (3), X -> D (3). X can only be reached
 * through D-K; K -> D is direct (4 < K-X-D 6).
 */
function graphK(): RoadGraph {
  const graph = new RoadGraph();
  ["D", "A", "K", "X"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "A", 5);
  addEdge(graph, "A", "D", 5);
  addEdge(graph, "D", "K", 4);
  addEdge(graph, "K", "D", 4);
  addEdge(graph, "K", "X", 3);
  addEdge(graph, "X", "D", 3);
  return graph;
}

const vehicle = (id: string, capacity = 10): Vehicle => ({ id, label: id, capacity, depotId: "d1", status: "idle" });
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
  /** Violations seen before any engine mutation, i.e. between transactions. */
  readonly between: FleetInvariantViolation[];
  /** Number of engine mutations seen. */
  readonly calls: { count: number };
}

interface Options {
  readonly policy?: UnreachablePolicy;
  readonly routes?: readonly Route[];
  readonly orders?: readonly Order[];
  readonly vehicles?: readonly Vehicle[];
}

/**
 * v1 serves A then X (A -> D -> K -> X), v2 serves K. At t=1 both are on the
 * final edge of their first leg: v1 on D-A, v2 on D-K.
 */
function harness(options: Options = {}): Harness {
  const graph = graphK();
  const orders = options.orders ?? [order("A", "A"), order("X", "X"), order("K", "K")];
  const vehicles = options.vehicles ?? [vehicle("v1"), vehicle("v2")];
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: options.routes ?? [route("v1", "A", "X"), route("v2", "K")],
    orders,
    vehicles,
    closedEdgePolicy: "block",
  });
  engine.start();
  const orchestrator = new OperationalEventOrchestrator({
    engine,
    graph,
    orders,
    vehicles,
    ...(options.policy === undefined ? {} : { unreachablePolicy: options.policy }),
  });
  const h: Harness = { engine, graph, orchestrator, orders, vehicles, between: [], calls: { count: 0 } };

  // Every engine mutation the orchestrator makes starts a transaction, so the
  // state right before it is a state between transactions. Not for the
  // cancellation operations: a cancellation transaction starts in the
  // processor's registry, so the moment before its engine step is inside it.
  for (const name of ["replaceCommittedRoute", "replaceCommittedPlan", "releaseOrder"] as const) {
    const original = engine[name].bind(engine) as (request: never) => unknown;
    (engine as unknown as Record<string, unknown>)[name] = (request: never) => {
      h.calls.count++;
      h.between.push(...check(h));
      return original(request);
    };
  }
  return h;
}

function check(h: Harness): readonly FleetInvariantViolation[] {
  return checkFleetInvariants({
    snapshot: h.engine.getRouteProgressSnapshot(),
    graph: h.graph,
    orders: h.orchestrator.getOrders(),
    vehicles: h.vehicles,
    heldOrders: new Map(h.orchestrator.getUnreachableOrders().map((u) => [u.orderId, u.vehicleId])),
    unassignedOrders: new Set(h.orchestrator.getUnassignedOrders()),
    deliveries: h.engine.getState().deliveries,
    assignments: h.engine.getOrderAssignments(),
  }).violations;
}

/** Refuse the n-th call (1-based, counted from now) of one engine method. */
function refuseNth(h: Harness, name: "replaceCommittedPlan" | "releaseOrder", n: number): void {
  const original = h.engine[name].bind(h.engine) as (request: never) => unknown;
  let seen = 0;
  (h.engine as unknown as Record<string, unknown>)[name] = (request: never) => {
    seen++;
    if (seen === n) {
      return { ok: false, reason: "STALE_STATE", detail: "refused by the test" };
    }
    return original(request);
  };
}

let counter = 0;
const id = (): string => `ra-${String(++counter)}`;
const close = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "road_closed", effectiveTime: t, edgeId });
const reopen = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "road_reopened", effectiveTime: t, edgeId });
const slow = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "travel_time_changed", effectiveTime: t, edgeId, multiplier: 1.5 });
const cancel = (orderId: string, t: number): OperationalEvent => ({ id: id(), type: "order_cancelled", effectiveTime: t, orderId });

function completed(result: OrchestratedEventResult): Extract<RepairReport, { status: "completed" }> {
  if (result.repair === null || result.repair.status !== "completed") {
    throw new Error(`no completed report: ${JSON.stringify(result.repair)}`);
  }
  expect(result.repair.invariants.violations).toEqual([]);
  return result.repair;
}

function runChecked(h: Harness, until = 60): void {
  for (let t = h.engine.getState().simTime + 0.5; t <= until; t += 0.5) {
    h.engine.advanceTo(t);
    expect(check(h), `t=${String(t)}`).toEqual([]);
    if (h.engine.getState().status === "completed") {
      return;
    }
  }
}

const assignmentOf = (h: Harness, orderId: string) =>
  h.engine.getOrderAssignments().find((a) => a.orderId === orderId);
/** Who served what, sorted by order ID. */
const deliveries = (h: Harness): [string, string][] =>
  h.engine
    .getState()
    .deliveries.map((d): [string, string] => [d.orderId, d.vehicleId])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));

// ---------------------------------------------------------------------------
// policies
// ---------------------------------------------------------------------------

describe("orchestrator reassignment (M8.4): unreachablePolicy", () => {
  it("keep_with_vehicle (default): a dropped order stays held by its vehicle, as before", () => {
    const h = harness();
    const report = completed(h.orchestrator.handle(close("D-K", 1)));

    expect(report.fallbacks).toMatchObject([{ vehicleId: "v1", kind: "replanned", dropped: ["X"] }]);
    expect(report.assignments).toEqual([]);
    expect(report.unreachableOrders).toEqual([{ orderId: "X", vehicleId: "v1" }]);
    expect(report.unassignedOrders).toEqual([]);
    expect(assignmentOf(h, "X")).toMatchObject({ state: "assigned", vehicleId: "v1" });
    expect(h.between).toEqual([]);

    runChecked(h);
    expect(deliveries(h)).toEqual([
      ["A", "v1"],
      ["K", "v2"],
    ]);
  });

  it("reassign: v1 releases X (T2) and v2, already past the closed edge, takes it (T3, mode C)", () => {
    const h = harness({ policy: "reassign" });
    const report = completed(h.orchestrator.handle(close("D-K", 1)));

    expect(report.fallbacks).toMatchObject([{ vehicleId: "v1", kind: "replanned", dropped: ["X"] }]);
    // v2 decides at K: K-X (3) + X-D (3) - K-D (4) = 2.
    expect(report.assignments).toEqual([
      { orderId: "X", kind: "released", fromVehicleId: "v1" },
      { orderId: "X", kind: "inserted", mode: "C", vehicleId: "v2", routeId: "route-v2", fromVersion: 1, toVersion: 2, delta: 2 },
    ]);
    expect(report.unreachableOrders).toEqual([]);
    expect(report.unassignedOrders).toEqual([]);
    expect(assignmentOf(h, "X")).toMatchObject({ state: "assigned", vehicleId: "v2" });
    // T1 (v1 re-plan), T2 (release), T3 (insert): consistent between each.
    expect(h.calls.count).toBe(3);
    expect(h.between).toEqual([]);

    runChecked(h);
    expect(deliveries(h)).toEqual([
      ["A", "v1"],
      ["K", "v2"],
      ["X", "v2"],
    ]);
    expect(check(h)).toEqual([]);
  });

  it("reassign: an order no vehicle can take waits in the pool and is inserted when a later event allows it", () => {
    // v2 is full (capacity 1, serving K).
    const h = harness({ policy: "reassign", vehicles: [vehicle("v1"), vehicle("v2", 1)] });
    const first = completed(h.orchestrator.handle(close("D-K", 1)));
    expect(first.assignments).toEqual([
      { orderId: "X", kind: "released", fromVehicleId: "v1" },
      { orderId: "X", kind: "still_unassigned" },
    ]);
    expect(first.unassignedOrders).toEqual(["X"]);
    expect(assignmentOf(h, "X")).toMatchObject({ state: "unassigned", vehicleId: null });
    expect(h.orchestrator.getOrders().find((o) => o.id === "X")?.status).toBe("pending");

    // An unrelated event retries the pool: still nothing.
    expect(completed(h.orchestrator.handle(slow("A-D", 2))).assignments).toEqual([{ orderId: "X", kind: "still_unassigned" }]);

    // Reopening D-K lets v1 (now at A) take X again: A-D-K-X + X-D replaces A-D.
    const reopened = completed(h.orchestrator.handle(reopen("D-K", 3)));
    expect(reopened.assignments).toMatchObject([{ orderId: "X", kind: "inserted", mode: "C", vehicleId: "v1" }]);
    expect(reopened.unassignedOrders).toEqual([]);
    expect(h.between).toEqual([]);

    runChecked(h);
    expect(deliveries(h)).toContainEqual(["X", "v1"]);
  });

  it("reassign: cancelling a pool order cancels it in the engine and empties the pool", () => {
    const h = harness({ policy: "reassign", vehicles: [vehicle("v1"), vehicle("v2", 1)] });
    completed(h.orchestrator.handle(close("D-K", 1)));
    const result = h.orchestrator.handle(cancel("X", 2));
    expect(result.repair).toMatchObject({
      status: "cancellation",
      cancellation: { orderId: "X", kind: "off_route", removedFromPool: false },
      assignments: [],
      unassignedOrders: [],
      invariants: { violations: [] },
    });
    expect(assignmentOf(h, "X")).toMatchObject({ state: "cancelled", vehicleId: null });
    expect(h.between).toEqual([]);
    runChecked(h);
    expect(deliveries(h).map(([o]) => o)).not.toContain("X");
  });
});

describe("orchestrator reassignment (M8.4): cancellation re-plan", () => {
  it("reassign: an order dropped by a cancellation re-plan is released and taken by another vehicle", () => {
    // Y at node Y (A -> Y 1, Y -> D 1); v1 serves A, Y, X. D-K closes without
    // an event, so the splice of Y (A -> X needs D-K) has no path and v1 is
    // re-planned without Y; X is unreachable for v1 and is dropped (T1).
    const graph = graphK();
    addNode(graph, "Y");
    addEdge(graph, "A", "Y", 1);
    addEdge(graph, "Y", "D", 1);
    const orders = [order("A", "A"), order("X", "X"), order("K", "K"), order("Y", "Y")];
    const vehicles = [vehicle("v1"), vehicle("v2")];
    const engine = new SimulationEngine({
      graph,
      depot: { id: "d1", name: "Depot", nodeId: "D" },
      routes: [route("v1", "A", "Y", "X"), route("v2", "K")],
      orders,
      vehicles,
      closedEdgePolicy: "block",
    });
    engine.start();
    const orchestrator = new OperationalEventOrchestrator({ engine, graph, orders, vehicles, unreachablePolicy: "reassign" });
    const h: Harness = { engine, graph, orchestrator, orders, vehicles, between: [], calls: { count: 0 } };

    engine.advanceTo(1);
    graph.closeEdge("D-K");
    const result = orchestrator.handle(cancel("Y", 1));
    expect(result.repair).toMatchObject({
      status: "cancellation",
      cancellation: { orderId: "Y", kind: "replanned", reason: "SPLICE_NO_PATH", removed: ["Y"], dropped: ["X"] },
      assignments: [
        { orderId: "X", kind: "released", fromVehicleId: "v1" },
        { orderId: "X", kind: "inserted", mode: "C", vehicleId: "v2", delta: 2 },
      ],
      unreachableOrders: [],
      unassignedOrders: [],
      invariants: { violations: [] },
    });
    runChecked(h);
    expect(deliveries(h)).toEqual([
      ["A", "v1"],
      ["K", "v2"],
      ["X", "v2"],
    ]);
  });
});

// ---------------------------------------------------------------------------
// retry contract for orders that start unassigned
// ---------------------------------------------------------------------------

describe("orchestrator reassignment (M8.4): retry contract", () => {
  it("puts an order on no initial route in the pool and inserts it at the next applied event, under either policy", () => {
    for (const policy of ["keep_with_vehicle", "reassign"] as const) {
      // X is on no route at departure.
      const h = harness({ policy, routes: [route("v1", "A"), route("v2", "K")] });
      expect(h.orchestrator.getUnassignedOrders()).toEqual(["X"]);
      expect(check(h)).toEqual([]);

      const report = completed(h.orchestrator.handle(slow("A-D", 1)));
      // v2 at K: 2 (as above). v1 from A: A-D-K-X (12) + X-D (3) - A-D (5) = 10.
      expect(report.assignments).toEqual([
        { orderId: "X", kind: "inserted", mode: "C", vehicleId: "v2", routeId: "route-v2", fromVersion: 1, toVersion: 2, delta: 2 },
      ]);
      expect(report.unassignedOrders).toEqual([]);
      runChecked(h);
      expect(deliveries(h)).toContainEqual(["X", "v2"]);
    }
  });

  it("a cancellation event also retries the pool (it can free capacity)", () => {
    // X starts unassigned; v2 (capacity 1) is full with K. Cancelling K frees v2.
    const h = harness({ routes: [route("v1", "A"), route("v2", "K")], vehicles: [vehicle("v1", 1), vehicle("v2", 1)] });
    const result = h.orchestrator.handle(cancel("K", 1));
    expect(result.repair).toMatchObject({
      status: "cancellation",
      cancellation: { orderId: "K", kind: "skipped" },
      assignments: [{ orderId: "X", kind: "inserted", vehicleId: "v2" }],
      unassignedOrders: [],
      invariants: { violations: [] },
    });
    runChecked(h);
    expect(deliveries(h)).toEqual([
      ["A", "v1"],
      ["X", "v2"],
    ]);
  });
});

// ---------------------------------------------------------------------------
// a refused engine operation leaves both sides unchanged
// ---------------------------------------------------------------------------

describe("orchestrator reassignment (M8.4): refused transactions", () => {
  it("T1 refused: the re-plan fails, X stays on v1's route, nothing is held or pooled", () => {
    const h = harness({ policy: "reassign" });
    refuseNth(h, "replaceCommittedPlan", 1);
    const report = completed(h.orchestrator.handle(close("D-K", 1)));
    expect(report.fallbacks).toMatchObject([{ vehicleId: "v1", kind: "failed", reason: "STALE_STATE" }]);
    expect(report.assignments).toEqual([]);
    expect(report.unreachableOrders).toEqual([]);
    expect(report.unassignedOrders).toEqual([]);
    expect(assignmentOf(h, "X")).toMatchObject({ state: "assigned", vehicleId: "v1" });
    expect(h.engine.getRouteProgressSnapshot().routes[0]?.legs.map((l) => l.arrivalOrderId)).toEqual(["A", "X", null]);
    expect(check(h)).toEqual([]);
  });

  it("T2 refused: X stays held by v1 and assigned to it; nothing is inserted", () => {
    const h = harness({ policy: "reassign" });
    refuseNth(h, "releaseOrder", 1);
    const report = completed(h.orchestrator.handle(close("D-K", 1)));
    expect(report.assignments).toEqual([
      { orderId: "X", kind: "release_refused", vehicleId: "v1", reason: "STALE_STATE", detail: "refused by the test" },
    ]);
    expect(report.unreachableOrders).toEqual([{ orderId: "X", vehicleId: "v1" }]);
    expect(report.unassignedOrders).toEqual([]);
    expect(assignmentOf(h, "X")).toMatchObject({ state: "assigned", vehicleId: "v1" });
    expect(h.between).toEqual([]);
  });

  it("T3 refused: X stays in the pool and unassigned; the next event inserts it", () => {
    const h = harness({ policy: "reassign" });
    refuseNth(h, "replaceCommittedPlan", 2); // 1st: v1's re-plan; 2nd: the insertion
    const report = completed(h.orchestrator.handle(close("D-K", 1)));
    expect(report.assignments).toEqual([
      { orderId: "X", kind: "released", fromVehicleId: "v1" },
      { orderId: "X", kind: "insert_failed", reason: "STALE_STATE", detail: "refused by the test" },
    ]);
    expect(report.unassignedOrders).toEqual(["X"]);
    expect(assignmentOf(h, "X")).toMatchObject({ state: "unassigned", vehicleId: null });
    expect(h.engine.getRouteProgressSnapshot().routes[1]?.version).toBe(1);
    expect(h.between).toEqual([]);

    const next = completed(h.orchestrator.handle(slow("A-D", 2)));
    expect(next.assignments).toMatchObject([{ orderId: "X", kind: "inserted", vehicleId: "v2" }]);
    runChecked(h);
    expect(deliveries(h)).toContainEqual(["X", "v2"]);
  });
});
