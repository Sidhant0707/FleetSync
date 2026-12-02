import { describe, expect, it } from "vitest";

import { planCancellationRepair } from "./cancellationRepair.js";
import { planFallback } from "./fallbackPlanner.js";
import { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute } from "./routeExpansion.js";
import {
  SimulationEngine,
  type OrderReleaseRequest,
  type RouteReplacementRequest,
  type VehicleSimulationState,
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

const vehicle = (id: string): Vehicle => ({ id, label: id, capacity: 10, depotId: "d1", status: "idle" });
const order = (id: string, nodeId: string): Order => ({ id, nodeId, demand: 1, status: "pending" });

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  const stops: RouteStop[] = orderIds.map((orderId, index) => ({ orderId, sequenceNo: index + 1 }));
  return { id: `route-${vehicleId}`, vehicleId, version: 1, stops };
}

const VEHICLES = [vehicle("v1"), vehicle("v2")];
/** E (at X) is known to the engine but on no route. */
const ORDERS = [order("A", "A"), order("B", "B"), order("C", "C"), order("E", "X")];

interface World {
  readonly graph: RoadGraph;
  readonly engine: SimulationEngine;
  readonly orders: Order[];
}

/** v1 serves A, B (D-A t 0-5, A-B 5-7, B-D 7-12); v2 serves C (D-A-C t 0-8, C-D 8-13). */
function world(): World {
  const graph = buildGraph();
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [route("v1", "A", "B"), route("v2", "C")],
    orders: ORDERS,
    vehicles: VEHICLES,
    closedEdgePolicy: "block",
  });
  engine.start();
  return { graph, engine, orders: [...ORDERS] };
}

const assignments = (w: World): Record<string, string> =>
  Object.fromEntries(
    w.engine.getOrderAssignments().map((a) => [a.orderId, a.state === "assigned" ? `assigned:${String(a.vehicleId)}` : a.state]),
  );

function snapshotOf(w: World, vehicleId: string): { route: ExpandedRoute; state: VehicleSimulationState } {
  const snapshot = w.engine.getRouteProgressSnapshot();
  const index = snapshot.vehicleStates.findIndex((s) => s.vehicleId === vehicleId);
  return {
    route: snapshot.routes[index] as ExpandedRoute,
    state: snapshot.vehicleStates[index] as VehicleSimulationState,
  };
}

/** A warm fallback plan for `vehicleId` (held orders re-inserted, excluded ones dropped). */
function fallbackPlan(
  w: World,
  vehicleId: string,
  options: { held?: string[]; excluded?: string[] } = {},
): RouteReplacementRequest {
  const result = planFallback({
    snapshot: w.engine.getRouteProgressSnapshot(),
    graph: w.graph,
    orders: w.orders,
    vehicles: VEHICLES,
    vehicleId,
    heldOrderIds: options.held ?? [],
    ...(options.excluded === undefined ? {} : { excludedOrderIds: options.excluded }),
  });
  if (!result.ok || result.plan.kind !== "replanned") {
    throw new Error(`no replanned fallback for ${vehicleId}: ${JSON.stringify(result)}`);
  }
  const p = result.plan;
  return {
    vehicleId,
    expectedSimTime: p.expectedSimTime,
    expectedRoute: p.expectedRoute,
    expectedVehicleState: p.expectedVehicleState,
    newRoute: p.route,
  };
}

function releaseRequest(w: World, vehicleId: string, orderId: string): OrderReleaseRequest {
  const { route: r, state } = snapshotOf(w, vehicleId);
  return {
    vehicleId,
    orderId,
    expectedSimTime: w.engine.getState().simTime,
    expectedRoute: r,
    expectedVehicleState: state,
  };
}

const delivered = (w: World): [string, string][] =>
  w.engine.getState().deliveries.map((d) => [d.orderId, d.vehicleId]);

// ---------------------------------------------------------------------------
// registration and the departure map
// ---------------------------------------------------------------------------

describe("order assignment map: registration (M8.0)", () => {
  it("registers every known order: initial-route orders to their vehicle, all others unassigned", () => {
    const w = world();
    expect(w.engine.getOrderAssignments()).toEqual([
      { orderId: "A", state: "assigned", vehicleId: "v1" },
      { orderId: "B", state: "assigned", vehicleId: "v1" },
      { orderId: "C", state: "assigned", vehicleId: "v2" },
      { orderId: "E", state: "unassigned", vehicleId: null },
    ]);
    expect(Object.isFrozen(w.engine.getOrderAssignments())).toBe(true);
  });

  it("registers a new order as unassigned, and rejects an empty or already registered ID", () => {
    const w = world();
    expect(w.engine.registerOrder("N1")).toEqual({ ok: true });
    expect(assignments(w)).toMatchObject({ N1: "unassigned" });

    expect(w.engine.registerOrder("N1")).toMatchObject({ ok: false, reason: "ORDER_ALREADY_REGISTERED" });
    expect(w.engine.registerOrder("A")).toMatchObject({ ok: false, reason: "ORDER_ALREADY_REGISTERED" });
    expect(w.engine.registerOrder("")).toMatchObject({ ok: false, reason: "INVALID_ORDER_ID" });

    // A cancelled ID is never reused.
    w.engine.cancelOrder("N1");
    expect(w.engine.registerOrder("N1")).toMatchObject({ ok: false, reason: "ORDER_ALREADY_REGISTERED" });
  });
});

// ---------------------------------------------------------------------------
// claiming, and orders assigned elsewhere
// ---------------------------------------------------------------------------

describe("order assignment map: claiming (M8.0)", () => {
  it("lets a vehicle claim an unassigned order with a plan, and serve it", () => {
    const w = world();
    w.engine.advanceTo(1);
    const result = w.engine.replaceCommittedPlan(fallbackPlan(w, "v1", { held: ["E"] }));

    expect(result.ok).toBe(true);
    expect(assignments(w)).toMatchObject({ E: "assigned:v1" });
    w.engine.advanceTo(100);
    expect(delivered(w)).toContainEqual(["E", "v1"]);
  });

  it("lets a vehicle claim a newly registered order", () => {
    const w = world();
    w.engine.advanceTo(1);
    w.engine.registerOrder("N1");
    w.orders.push(order("N1", "X"));

    expect(w.engine.replaceCommittedPlan(fallbackPlan(w, "v1", { held: ["N1"] })).ok).toBe(true);
    expect(assignments(w)).toMatchObject({ N1: "assigned:v1" });
  });

  it("rejects an order on another vehicle's route, and one held by another vehicle; nothing changes", () => {
    const w = world();
    w.engine.advanceTo(1);
    const onRoute = fallbackPlan(w, "v1", { held: ["C"] });
    const beforeRoutes = w.engine.getRouteProgressSnapshot();
    const beforeMap = w.engine.getOrderAssignments();

    expect(w.engine.replaceCommittedPlan(onRoute)).toMatchObject({ ok: false, reason: "ORDER_ASSIGNED_ELSEWHERE" });
    expect(w.engine.getRouteProgressSnapshot()).toEqual(beforeRoutes);
    expect(w.engine.getOrderAssignments()).toEqual(beforeMap);

    // v2 drops C (T1): C is held by v2 and still assigned to it.
    expect(w.engine.replaceCommittedPlan(fallbackPlan(w, "v2", { excluded: ["C"] })).ok).toBe(true);
    expect(assignments(w)).toMatchObject({ C: "assigned:v2" });
    expect(w.engine.replaceCommittedPlan(fallbackPlan(w, "v1", { held: ["C"] }))).toMatchObject({
      ok: false,
      reason: "ORDER_ASSIGNED_ELSEWHERE",
    });
  });

  it("moves an order between vehicles: drop, release, claim; never on two routes", () => {
    const w = world();
    w.engine.advanceTo(1);
    const onRoutes = (orderId: string): string[] =>
      w.engine
        .getRouteProgressSnapshot()
        .routes.filter((r) => r.legs.some((l) => l.arrivalOrderId === orderId))
        .map((r) => r.vehicleId);

    expect(w.engine.replaceCommittedPlan(fallbackPlan(w, "v2", { excluded: ["C"] })).ok).toBe(true); // T1
    expect([onRoutes("C"), assignments(w).C]).toEqual([[], "assigned:v2"]);

    expect(w.engine.releaseOrder(releaseRequest(w, "v2", "C"))).toEqual({ ok: true }); // T2
    expect([onRoutes("C"), assignments(w).C]).toEqual([[], "unassigned"]);

    expect(w.engine.replaceCommittedPlan(fallbackPlan(w, "v1", { held: ["C"] })).ok).toBe(true); // T3
    expect([onRoutes("C"), assignments(w).C]).toEqual([["v1"], "assigned:v1"]);

    w.engine.advanceTo(100);
    expect(delivered(w).filter(([id]) => id === "C")).toEqual([["C", "v1"]]);
  });
});

// ---------------------------------------------------------------------------
// release
// ---------------------------------------------------------------------------

describe("order assignment map: releaseOrder (M8.0)", () => {
  it("refuses a stop still on the route (modifiable or committed), a served or cancelled order, and another vehicle's order", () => {
    const w = world();
    w.engine.advanceTo(1); // v1 on D-A, the final edge into A: A is committed
    const before = w.engine.getOrderAssignments();

    expect(w.engine.releaseOrder(releaseRequest(w, "v1", "A"))).toMatchObject({ ok: false, reason: "ORDER_STILL_ON_ROUTE" });
    expect(w.engine.releaseOrder(releaseRequest(w, "v1", "B"))).toMatchObject({ ok: false, reason: "ORDER_STILL_ON_ROUTE" });
    expect(w.engine.releaseOrder(releaseRequest(w, "v1", "C"))).toMatchObject({ ok: false, reason: "ORDER_NOT_ASSIGNED_TO_VEHICLE" });
    expect(w.engine.releaseOrder(releaseRequest(w, "v1", "E"))).toMatchObject({ ok: false, reason: "ORDER_NOT_ASSIGNED_TO_VEHICLE" });
    expect(w.engine.releaseOrder(releaseRequest(w, "v1", "Z"))).toMatchObject({ ok: false, reason: "UNKNOWN_ORDER" });
    expect(w.engine.getOrderAssignments()).toEqual(before);

    // A committed stop cannot be removed by a plan either (M5.2), so it can
    // never become releasable while the vehicle is committed to it.
    const dropA = fallbackPlan(w, "v1", { excluded: ["B"] });
    const tampered: RouteReplacementRequest = {
      ...dropA,
      newRoute: { ...dropA.newRoute, legs: dropA.newRoute.legs.map((l) => (l.legIndex === 0 ? { ...l, arrivalOrderId: "B" } : l)) },
    };
    expect(w.engine.replaceCommittedPlan(tampered)).toMatchObject({ ok: false, reason: "INVALID_ROUTE" });

    w.engine.advanceTo(6); // A served
    expect(w.engine.releaseOrder(releaseRequest(w, "v1", "A"))).toMatchObject({ ok: false, reason: "ORDER_ALREADY_SERVED" });

    w.engine.cancelStopService({ ...releaseRequest(w, "v1", "B") });
    expect(w.engine.releaseOrder(releaseRequest(w, "v1", "B"))).toMatchObject({ ok: false, reason: "ORDER_CANCELLED" });
  });

  it("applies the staleness guards", () => {
    const w = world();
    w.engine.advanceTo(1);
    w.engine.replaceCommittedPlan(fallbackPlan(w, "v2", { excluded: ["C"] }));
    const good = releaseRequest(w, "v2", "C");

    expect(w.engine.releaseOrder({ ...good, expectedSimTime: 0 })).toMatchObject({ reason: "STALE_SIM_TIME" });
    expect(w.engine.releaseOrder({ ...good, expectedRoute: { ...good.expectedRoute } })).toMatchObject({ reason: "STALE_ROUTE" });
    expect(
      w.engine.releaseOrder({ ...good, expectedVehicleState: { ...good.expectedVehicleState, legIndex: 99 } }),
    ).toMatchObject({ reason: "PROGRESS_MISMATCH" });
    expect(w.engine.releaseOrder({ ...good, vehicleId: "nope" })).toMatchObject({ reason: "UNKNOWN_VEHICLE" });
    expect(assignments(w)).toMatchObject({ C: "assigned:v2" });
    expect(w.engine.releaseOrder(good)).toEqual({ ok: true });
  });

  it("lets a completed vehicle release an order it still holds", () => {
    const w = world();
    w.engine.advanceTo(1);
    w.engine.replaceCommittedPlan(fallbackPlan(w, "v2", { excluded: ["C"] })); // v2 goes home without C
    w.engine.advanceTo(11);
    expect(snapshotOf(w, "v2").state.phase).toBe("completed");
    expect(w.engine.getState().status).toBe("running"); // v1 still out

    expect(w.engine.releaseOrder(releaseRequest(w, "v2", "C"))).toEqual({ ok: true });
    expect(assignments(w)).toMatchObject({ C: "unassigned" });
  });
});

// ---------------------------------------------------------------------------
// cancellation in the map
// ---------------------------------------------------------------------------

describe("order assignment map: cancellation (M8.0)", () => {
  it("cancelOrder handles unassigned and held orders only; cancelled is terminal and idempotent", () => {
    const w = world();
    w.engine.advanceTo(1);

    expect(w.engine.cancelOrder("E")).toEqual({ ok: true }); // unassigned -> cancelled
    w.engine.replaceCommittedPlan(fallbackPlan(w, "v2", { excluded: ["C"] }));
    expect(w.engine.cancelOrder("C")).toEqual({ ok: true }); // held -> cancelled
    expect(assignments(w)).toMatchObject({ C: "cancelled", E: "cancelled" });

    const before = w.engine.getOrderAssignments();
    expect(w.engine.cancelOrder("C")).toEqual({ ok: true }); // idempotent
    expect(w.engine.getOrderAssignments()).toEqual(before);

    expect(w.engine.cancelOrder("B")).toMatchObject({ ok: false, reason: "ORDER_STILL_ON_ROUTE" });
    expect(w.engine.cancelOrder("Z")).toMatchObject({ ok: false, reason: "UNKNOWN_ORDER" });
    w.engine.advanceTo(6);
    expect(w.engine.cancelOrder("A")).toMatchObject({ ok: false, reason: "ORDER_ALREADY_SERVED" });

    // A cancelled order can never be claimed again.
    expect(w.engine.replaceCommittedPlan(fallbackPlan(w, "v1", { held: ["E"] }))).toMatchObject({
      ok: false,
      reason: "ORDER_CANCELLED",
    });
  });

  it("cancelStopService cancels in the same operation; arrival records the skip without changing the map", () => {
    const w = world();
    w.engine.advanceTo(6); // v1 on A-B, the final edge into B
    expect(w.engine.cancelStopService(releaseRequest(w, "v1", "B"))).toEqual({ ok: true });
    expect(assignments(w)).toMatchObject({ B: "cancelled" });

    const before = w.engine.getOrderAssignments();
    w.engine.advanceTo(8); // B skipped at t=7
    expect(snapshotOf(w, "v1").state.skippedOrderIds).toEqual(["B"]);
    expect(w.engine.getOrderAssignments()).toEqual(before);
  });

  it("a plan's cancelledOrderIds drops and cancels in one operation; an invalid list changes nothing", () => {
    const w = world();
    w.engine.advanceTo(1); // B is modifiable for v1
    const result = planCancellationRepair({
      snapshot: w.engine.getRouteProgressSnapshot(),
      graph: w.graph,
      orders: w.orders,
      vehicles: VEHICLES,
      orderId: "B",
      cancelledOrderIds: ["B"],
    });
    if (!result.ok || result.plan.kind !== "spliced") throw new Error("expected a splice");
    const p = result.plan;
    const base: RouteReplacementRequest = {
      vehicleId: "v1",
      expectedSimTime: p.expectedSimTime,
      expectedRoute: p.expectedRoute,
      expectedVehicleState: p.expectedVehicleState,
      newRoute: p.route,
    };
    const beforeRoutes = w.engine.getRouteProgressSnapshot();
    const beforeMap = w.engine.getOrderAssignments();

    for (const [ids, reason] of [
      [["A"], "INVALID_ROUTE"], // A stays on the route
      [["C"], "ORDER_ASSIGNED_ELSEWHERE"],
      [["E"], "ORDER_ASSIGNED_ELSEWHERE"], // unassigned, not this vehicle's
      [["Z"], "UNKNOWN_ORDER"],
    ] as const) {
      expect(w.engine.replaceCommittedPlan({ ...base, cancelledOrderIds: ids })).toMatchObject({ ok: false, reason });
      expect(w.engine.getRouteProgressSnapshot()).toEqual(beforeRoutes);
      expect(w.engine.getOrderAssignments()).toEqual(beforeMap);
    }
    expect(w.engine.replaceCommittedRoute({ ...base, cancelledOrderIds: ["B"] })).toMatchObject({
      ok: false,
      reason: "INVALID_ROUTE",
    });

    expect(w.engine.replaceCommittedPlan({ ...base, cancelledOrderIds: ["B"] }).ok).toBe(true);
    expect(assignments(w)).toMatchObject({ B: "cancelled", A: "assigned:v1" });
    w.engine.advanceTo(100);
    expect(delivered(w).map(([id]) => id)).not.toContain("B");
  });

  it("cancelOrder is idempotent for an order already cancelled by a pending skip", () => {
    const w = world();
    w.engine.advanceTo(1);
    expect(w.engine.cancelStopService(releaseRequest(w, "v1", "B"))).toEqual({ ok: true });
    const before = w.engine.getOrderAssignments();
    // B is cancelled and still on the route as a pending skip: a repeat is a no-op.
    expect(w.engine.cancelOrder("B")).toEqual({ ok: true });
    expect(w.engine.getOrderAssignments()).toEqual(before);
  });

  it("refuses cancelledOrderIds on a path-only replacement; nothing changes", () => {
    const w = world();
    w.engine.advanceTo(1);
    const { route: current, state } = snapshotOf(w, "v1");
    // A valid path-only change: the return leg B -> D goes B-C-D instead of B-D.
    const newRoute: ExpandedRoute = {
      ...current,
      version: current.version + 1,
      legs: current.legs.map((l) => (l.legIndex === 2 ? { ...l, edgeIds: ["B-C", "C-D"], duration: 7 } : l)),
    };
    const request: RouteReplacementRequest = {
      vehicleId: "v1",
      expectedSimTime: 1,
      expectedRoute: current,
      expectedVehicleState: state,
      newRoute,
    };
    const before = w.engine.getOrderAssignments();

    expect(w.engine.replaceCommittedRoute({ ...request, cancelledOrderIds: ["E"] })).toMatchObject({
      ok: false,
      reason: "INVALID_ROUTE",
    });
    expect(w.engine.getOrderAssignments()).toEqual(before);
    expect(w.engine.replaceCommittedRoute(request).ok).toBe(true); // the same change without the list is fine
  });

  it("a plan may keep a pending-skip order, but may not put back a cancelled one", () => {
    const w = world();
    w.engine.advanceTo(1);
    // B is pending a skip (cancelled) but still on v1's route.
    expect(w.engine.cancelStopService(releaseRequest(w, "v1", "B"))).toEqual({ ok: true });
    // A plan for v1 that keeps B and claims E: allowed, B stays a pending skip.
    expect(w.engine.replaceCommittedPlan(fallbackPlan(w, "v1", { held: ["E"] })).ok).toBe(true);
    expect(snapshotOf(w, "v1").state.pendingSkipOrderIds).toEqual(["B"]);

    w.engine.advanceTo(100);
    expect(snapshotOf(w, "v1").state.skippedOrderIds).toEqual(["B"]);
    expect(delivered(w).map(([id]) => id)).not.toContain("B");
  });
});
