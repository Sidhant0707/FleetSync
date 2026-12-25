import { describe, expect, it } from "vitest";

import { OperationalEventOrchestrator, type OrchestratedEventResult } from "./eventOrchestrator.js";
import { checkFleetInvariants } from "./fleetInvariants.js";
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
 * D -> A (5), A -> D (5), A -> B (2), B -> C (2), A -> C (3), C -> D (5),
 * B -> D (5), C -> X (1), X -> D (5), D -> X (9).
 */
function buildGraph(): RoadGraph {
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

const VEHICLES: readonly Vehicle[] = [{ id: "v1", label: "v1", capacity: 10, depotId: "d1", status: "idle" }];
const order = (id: string, nodeId: string): Order => ({ id, nodeId, demand: 1, status: "pending" });
const ORDERS: readonly Order[] = [order("A", "A"), order("B", "B"), order("C", "C")];

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  const stops: RouteStop[] = orderIds.map((orderId, index) => ({ orderId, sequenceNo: index + 1 }));
  return { id: `route-${vehicleId}`, vehicleId, version: 1, stops };
}

interface World {
  readonly graph: RoadGraph;
  readonly engine: SimulationEngine;
  readonly orchestrator: OperationalEventOrchestrator;
}

/** v1 serves A, B, C: D-A (t 0-5), A-B (5-7), B-C (7-9), C-D (9-14). */
function world(serviceTimePerStop?: number): World {
  const graph = buildGraph();
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [route("v1", "A", "B", "C")],
    orders: ORDERS,
    vehicles: VEHICLES,
    closedEdgePolicy: "block",
    ...(serviceTimePerStop === undefined ? {} : { serviceTimePerStop }),
  });
  engine.start();
  return { graph, engine, orchestrator: new OperationalEventOrchestrator({ engine, graph, orders: ORDERS, vehicles: VEHICLES }) };
}

let nextId = 0;
const cancel = (t: number, orderId: string): OperationalEvent => ({ type: "order_cancelled", id: `c${String(++nextId)}`, effectiveTime: t, orderId });
const closed = (t: number, edgeId: string): OperationalEvent => ({ type: "road_closed", id: `x${String(++nextId)}`, effectiveTime: t, edgeId });
const reopened = (t: number, edgeId: string): OperationalEvent => ({ type: "road_reopened", id: `r${String(++nextId)}`, effectiveTime: t, edgeId });

/** Handles an event and requires its own invariant report (ORDER_STATUS included) to be clean. */
function handle(w: World, event: OperationalEvent): OrchestratedEventResult {
  const result = w.orchestrator.handle(event);
  const repair = result.repair;
  if (repair !== null && (repair.status === "completed" || repair.status === "cancellation")) {
    expect(repair.invariants.violations, `after ${event.id}`).toEqual([]);
  }
  return result;
}

/** Advances to `until`, checking every invariant (ORDER_STATUS included) every half unit. */
function runChecked(w: World, until: number): void {
  for (let t = w.engine.getState().simTime; t <= until; t += 0.5) {
    w.engine.advanceTo(t);
    const report = checkFleetInvariants({
      snapshot: w.engine.getRouteProgressSnapshot(),
      graph: w.graph,
      orders: w.orchestrator.getOrders(),
      vehicles: VEHICLES,
      heldOrders: new Map(w.orchestrator.getUnreachableOrders().map((u) => [u.orderId, u.vehicleId])),
      deliveries: w.engine.getState().deliveries,
    });
    expect(report.violations, `t=${String(t)}`).toEqual([]);
  }
}

const delivered = (w: World): string[] => w.engine.getState().deliveries.map((d) => d.orderId);
const statuses = (w: World): Record<string, string> =>
  Object.fromEntries(w.orchestrator.getOrders().map((o) => [o.id, o.status]));

// ---------------------------------------------------------------------------
// the cancellation cases end to end
// ---------------------------------------------------------------------------

describe("OperationalEventOrchestrator: order cancellation (M7.4)", () => {
  it("splices out a modifiable stop; the other orders are delivered", () => {
    const w = world();
    const result = handle(w, cancel(1, "B"));

    expect(result.repair).toMatchObject({
      status: "cancellation",
      cancellation: { kind: "spliced", orderId: "B", legIndex: 1, fromVersion: 1, toVersion: 2 },
      unreachableOrders: [],
    });
    runChecked(w, 20);
    expect(delivered(w)).toEqual(["A", "C"]);
    expect(w.engine.getState().completedAtSimTime).toBe(13);
    expect(statuses(w)).toEqual({ A: "delivered", B: "cancelled", C: "delivered" });
  });

  it("skips a committed stop on arrival (vehicle on the final edge into it)", () => {
    const w = world();
    const result = handle(w, cancel(1, "A"));

    expect(result.repair).toMatchObject({
      status: "cancellation",
      cancellation: { kind: "skipped", reason: "COMMITTED_STOP", orderId: "A", legIndex: 0 },
    });
    runChecked(w, 20);
    expect(delivered(w)).toEqual(["B", "C"]);
    expect(w.engine.getEvents().filter((e) => e.type === "order.skipped").map((e) => e.orderId)).toEqual(["A"]);
    expect(statuses(w)).toEqual({ A: "cancelled", B: "delivered", C: "delivered" });
  });

  it("handles a committed skip and a later splice on the same vehicle", () => {
    const w = world();
    handle(w, cancel(6, "B")); // on A-B, the final edge into B: skip
    const second = handle(w, cancel(6, "C")); // leg B-C is modifiable: splice B-D

    expect(second.repair).toMatchObject({ cancellation: { kind: "spliced", orderId: "C", legIndex: 2 } });
    expect(w.engine.getState().vehicles[0]?.pendingSkipOrderIds).toEqual(["B"]);
    runChecked(w, 20);
    expect(delivered(w)).toEqual(["A"]);
    expect(w.engine.getState().vehicles[0]).toMatchObject({ skippedOrderIds: ["B"] });
    expect(w.engine.getState().completedAtSimTime).toBe(12);
  });

  it("cancels a created order: off route while it waits, spliced out once it was inserted (M10)", () => {
    for (const [demand, kind] of [[100, "off_route"], [1, "spliced"]] as const) {
      const w = world();
      handle(w, { type: "order_created", id: "n1", effectiveTime: 1, orderId: "N1", nodeId: "X", demand });
      const result = handle(w, cancel(2, "N1"));

      expect(result.repair).toMatchObject({ cancellation: { kind, orderId: "N1" }, unassignedOrders: [] });
      expect(statuses(w)).toMatchObject({ N1: "cancelled" });
      runChecked(w, 20);
      expect(delivered(w)).toEqual(["A", "B", "C"]);
    }
  });

  it("removes a cancelled order from the UNREACHABLE pool; a later reopening does not bring it back", () => {
    const w = world();
    handle(w, closed(1, "B-C"));
    const isolated = handle(w, closed(1, "A-C")); // C has no way in: dropped to the pool
    expect(isolated.repair).toMatchObject({ unreachableOrders: [{ orderId: "C", vehicleId: "v1" }] });
    expect(statuses(w)).toMatchObject({ C: "unreachable" });

    const result = handle(w, cancel(2, "C"));
    expect(result.repair).toMatchObject({
      cancellation: { kind: "off_route", orderId: "C", removedFromPool: true },
      unreachableOrders: [],
    });

    const reopen = handle(w, reopened(3, "A-C"));
    expect(reopen.repair).toMatchObject({ status: "completed", fallbacks: [], unreachableOrders: [] });
    runChecked(w, 30);
    expect(delivered(w)).toEqual(["A", "B"]);
    expect(statuses(w)).toMatchObject({ C: "cancelled" });
  });

  it("control: without the cancellation, the same reopening re-inserts and delivers the pool order", () => {
    const w = world();
    handle(w, closed(1, "B-C"));
    handle(w, closed(1, "A-C"));
    const reopen = handle(w, reopened(3, "A-C"));

    expect(reopen.repair).toMatchObject({ fallbacks: [{ kind: "replanned", reinserted: ["C"] }] });
    runChecked(w, 30);
    expect(delivered(w)).toContain("C");
  });

  it("re-plans the vehicle when the splice has no path, and pools the stop it cannot reach", () => {
    const w = world();
    w.engine.advanceTo(1);
    // Closed outside the orchestrator to leave a hazard on the route, as an
    // unhandled closure would: the splice A -> C then has no path.
    w.graph.closeEdge("B-C");
    w.graph.closeEdge("A-C");

    const result = w.orchestrator.handle(cancel(1, "B"));
    expect(result.repair).toMatchObject({
      status: "cancellation",
      cancellation: { kind: "replanned", reason: "SPLICE_NO_PATH", removed: ["B"], dropped: ["C"], sequence: [] },
      unreachableOrders: [{ orderId: "C", vehicleId: "v1" }],
      invariants: { ok: true },
    });
    runChecked(w, 20);
    expect(delivered(w)).toEqual(["A"]);
    expect(statuses(w)).toEqual({ A: "delivered", B: "cancelled", C: "unreachable" });
  });

  it("skips when no plan is feasible (depot unreachable), and honours the skip after a reopening", () => {
    const w = world();
    for (const edgeId of ["A-D", "B-D", "C-D", "X-D"]) {
      handle(w, closed(1, edgeId));
    }
    const result = handle(w, cancel(2, "B"));
    expect(result.repair).toMatchObject({ cancellation: { kind: "skipped", reason: "NO_FEASIBLE_REPLAN", orderId: "B" } });

    // When C-D closed, M4 re-routed the return leg via C-X-D; X-D closing next
    // left no way home. A served, B skipped, C served, then held at X.
    runChecked(w, 15);
    expect(w.engine.getState().vehicles[0]).toMatchObject({ phase: "blocked", currentNodeId: "X" });

    handle(w, reopened(15, "X-D"));
    runChecked(w, 30);
    expect(delivered(w)).toEqual(["A", "C"]);
    expect(w.engine.getState().vehicles[0]).toMatchObject({ skippedOrderIds: ["B"] });
    expect(w.engine.getState().completedAtSimTime).toBe(20);
  });

  it("excludes cancelled orders from a fallback triggered by a later event", () => {
    const w = world();
    for (const edgeId of ["A-D", "B-D", "C-D", "X-D"]) {
      handle(w, closed(1, edgeId));
    }
    handle(w, cancel(2, "B")); // NO_FEASIBLE_REPLAN: B stays on the route as a pending skip

    // Reopening A-D makes the depot reachable from A, but not from B or C:
    // localized repair still fails on the return leg, so the fallback runs.
    const reopen = handle(w, reopened(3, "A-D"));
    expect(reopen.repair).toMatchObject({
      status: "completed",
      fallbacks: [{ kind: "replanned", sequence: [], dropped: ["C"] }],
      unreachableOrders: [{ orderId: "C", vehicleId: "v1" }],
    });
    expect(w.engine.getState().vehicles[0]?.pendingSkipOrderIds).toEqual([]);

    runChecked(w, 30);
    expect(delivered(w)).toEqual(["A"]);
    expect(statuses(w)).toEqual({ A: "delivered", B: "cancelled", C: "unreachable" });
  });

  it("rejects a cancellation during service and changes nothing", () => {
    const w = world(1);
    const result = w.orchestrator.handle(cancel(5.5, "A"));

    expect(result.processing).toMatchObject({ status: "rejected", reason: "ORDER_IN_SERVICE" });
    expect(result.repair).toBeNull();
    runChecked(w, 30);
    expect(delivered(w)).toEqual(["A", "B", "C"]);
  });

  it("is deterministic", () => {
    const run = (): unknown => {
      const w = world();
      w.orchestrator.handle(cancel(1, "B"));
      w.orchestrator.handle(cancel(6, "C"));
      w.engine.advanceTo(50);
      return [w.engine.getEvents(), w.orchestrator.getOrders()];
    };
    expect(JSON.stringify(run())).toBe(JSON.stringify(run()));
  });
});

// ---------------------------------------------------------------------------
// ORDER_STATUS invariant
// ---------------------------------------------------------------------------

describe("checkFleetInvariants ORDER_STATUS (M7.4)", () => {
  function input(w: World) {
    return {
      snapshot: w.engine.getRouteProgressSnapshot(),
      graph: w.graph,
      orders: w.orchestrator.getOrders(),
      vehicles: VEHICLES,
      deliveries: w.engine.getState().deliveries,
    };
  }

  it("is clean on a normal run and is skipped without delivery records", () => {
    const w = world();
    w.engine.advanceTo(8);
    expect(checkFleetInvariants(input(w)).violations).toEqual([]);

    const cancelledServed = [...ORDERS.map((o) => (o.id === "A" ? { ...o, status: "cancelled" as const } : o))];
    const { deliveries: _ignored, ...withoutDeliveries } = input(w);
    expect(checkFleetInvariants({ ...withoutDeliveries, orders: cancelledServed }).violations).toEqual([]);
  });

  it("reports a cancelled order that was served, even though its display status is cancelled", () => {
    const w = world();
    w.engine.advanceTo(8); // A and B served
    const orders = ORDERS.map((o) => (o.id === "A" ? { ...o, status: "cancelled" as const } : o));

    const violations = checkFleetInvariants({ ...input(w), orders }).violations;
    expect(violations.map((v) => v.invariant)).toContain("ORDER_STATUS");
    expect(violations.map((v) => v.detail).join(" ")).toMatch(/Cancelled order A has a delivery record/);
    expect(violations.map((v) => v.detail).join(" ")).toMatch(/Cancelled order A is on route/);
  });

  it("reports a duplicate delivery and served orders that differ from the delivery records", () => {
    const w = world();
    w.engine.advanceTo(8);
    const deliveries = w.engine.getState().deliveries;
    const first = deliveries[0];
    if (first === undefined) throw new Error("no delivery");

    const duplicate = checkFleetInvariants({ ...input(w), deliveries: [...deliveries, first] }).violations;
    expect(duplicate.map((v) => v.detail).join(" ")).toMatch(/Order A has 2 delivery records/);

    const missing = checkFleetInvariants({ ...input(w), deliveries: deliveries.slice(1) }).violations;
    expect(missing.map((v) => v.detail).join(" ")).toMatch(/servedOrderIds \[A, B\] differ from its delivery records \[B\]/);

    // A missing last record leaves a matching prefix: only the length differs.
    const truncated = checkFleetInvariants({ ...input(w), deliveries: deliveries.slice(0, 1) }).violations;
    expect(truncated.map((v) => v.detail).join(" ")).toMatch(/servedOrderIds \[A, B\] differ from its delivery records \[A\]/);
  });

  it("reports a cancelled order held in the pool and a stop both served and skipped", () => {
    const w = world();
    w.engine.advanceTo(8);
    const base = input(w);
    const orders = ORDERS.map((o) => (o.id === "C" ? { ...o, status: "cancelled" as const } : o));
    const held = checkFleetInvariants({ ...base, orders, heldOrders: new Map([["C", "v1"]]) }).violations;
    expect(held.map((v) => v.detail).join(" ")).toMatch(/Cancelled order C is held/);

    const state = base.snapshot.vehicleStates[0];
    if (state === undefined) throw new Error("no state");
    const both = checkFleetInvariants({
      ...base,
      snapshot: { ...base.snapshot, vehicleStates: [{ ...state, skippedOrderIds: ["A"] }] },
    }).violations;
    expect(both.map((v) => v.detail).join(" ")).toMatch(/Order A is both served and skipped/);
  });

  it("reports a pending skip for a stop already passed", () => {
    const w = world();
    w.engine.advanceTo(8);
    const base = input(w);
    const state = base.snapshot.vehicleStates[0];
    if (state === undefined) throw new Error("no state");
    const violations = checkFleetInvariants({
      ...base,
      snapshot: { ...base.snapshot, vehicleStates: [{ ...state, pendingSkipOrderIds: ["A"] }] },
    }).violations;
    expect(violations.map((v) => v.detail).join(" ")).toMatch(/Pending skip A is not a stop ahead/);
  });

  it("does not count cancelled orders towards capacity", () => {
    const w = world();
    w.engine.advanceTo(1);
    const tight = [{ ...VEHICLES[0], capacity: 2 } as Vehicle];
    const base = { ...input(w), vehicles: tight };
    expect(checkFleetInvariants(base).violations.map((v) => v.invariant)).toContain("CAPACITY");

    // B is cancelled while the vehicle is on the final edge into it, so B
    // stays on the route as a pending skip; it no longer counts, leaving 2.
    const result = w.orchestrator.handle(cancel(6, "B"));
    expect(result.repair).toMatchObject({ cancellation: { kind: "skipped", reason: "COMMITTED_STOP" } });
    expect(w.engine.getRouteProgressSnapshot().routes[0]?.legs.map((l) => l.arrivalOrderId)).toContain("B");
    expect(
      checkFleetInvariants({ ...input(w), vehicles: tight }).violations.map((v) => v.invariant),
    ).not.toContain("CAPACITY");
  });
});
