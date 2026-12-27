import { describe, expect, it } from "vitest";

import { planDispatch } from "./dispatchPlanner.js";
import { checkFleetInvariants } from "./fleetInvariants.js";
import { planInsertion } from "./insertionPlanner.js";
import { deriveOrderStatuses } from "./orderStatus.js";
import { planReturn, type ReturnPlan } from "./returnPlanner.js";
import { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute } from "./routeExpansion.js";
import { SimulationEngine, type RouteProgressSnapshot, type VehicleReturnResult } from "./simulation.js";
import type { Order, Route, Vehicle } from "./types.js";

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

/**
 * Both directions: D-A 4, A-B 3, B-C 2, C-D 4, D-P 4, P-Q 2, Q-D 3, Q-C 2.
 * v1 serves A, B: at A t=4, at B t=7, home through C t=13. C, P, Q wait.
 */
function buildGraph(): RoadGraph {
  const graph = new RoadGraph();
  for (const id of ["D", "A", "B", "C", "P", "Q"]) {
    graph.addNode({ id, lat: 0, lng: 0 });
  }
  const pairs: [string, string, number][] = [
    ["D", "A", 4], ["A", "B", 3], ["B", "C", 2], ["C", "D", 4],
    ["D", "P", 4], ["P", "Q", 2], ["Q", "D", 3], ["Q", "C", 2],
  ];
  for (const [a, b, weight] of pairs) {
    graph.addEdge({ id: `${a}-${b}`, fromNodeId: a, toNodeId: b, baseWeight: weight });
    graph.addEdge({ id: `${b}-${a}`, fromNodeId: b, toNodeId: a, baseWeight: weight });
  }
  return graph;
}

const ORDERS: readonly Order[] = ["A", "B", "C", "P", "Q"].map((id) => ({
  id, nodeId: id, demand: 1, status: "pending",
}));
const vehicle = (id: string, capacity = 10): Vehicle => ({ id, label: id, capacity, depotId: "d1", status: "idle" });
const ROUTE: Route = {
  id: "route-v1",
  vehicleId: "v1",
  version: 1,
  stops: [{ orderId: "A", sequenceNo: 1 }, { orderId: "B", sequenceNo: 2 }],
};

interface World {
  readonly graph: RoadGraph;
  readonly engine: SimulationEngine;
  readonly vehicles: readonly Vehicle[];
}

function world(options: { capacity?: number; service?: number; beforeStart?: (g: RoadGraph) => void } = {}): World {
  const graph = buildGraph();
  const vehicles = [vehicle("v1", options.capacity), vehicle("v2")];
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [ROUTE],
    orders: ORDERS,
    vehicles,
    closedEdgePolicy: "block",
    serviceTimePerStop: options.service ?? 0,
  });
  engine.keepOpen();
  options.beforeStart?.(graph);
  engine.start();
  return { graph, engine, vehicles };
}

const current = (w: World): { route: ExpandedRoute; state: RouteProgressSnapshot["vehicleStates"][number]; snapshot: RouteProgressSnapshot } => {
  const snapshot = w.engine.getRouteProgressSnapshot();
  return { snapshot, route: snapshot.routes[0] as ExpandedRoute, state: snapshot.vehicleStates[0] as RouteProgressSnapshot["vehicleStates"][number] };
};

function breakDown(w: World, at: number): readonly string[] {
  w.engine.advanceTo(at);
  const { route, state, snapshot } = current(w);
  const result = w.engine.breakDownVehicle({
    vehicleId: "v1", expectedSimTime: snapshot.simTime, expectedRoute: route, expectedVehicleState: state,
  });
  if (!result.ok) throw new Error(result.detail);
  return result.releasedOrderIds;
}

function plan(w: World, waiting: readonly string[]): ReturnPlan {
  const result = planReturn({
    snapshot: w.engine.getRouteProgressSnapshot(),
    graph: w.graph,
    depotNodeId: "D",
    orders: ORDERS,
    vehicles: w.vehicles,
    vehicleId: "v1",
    waitingOrderIds: waiting,
  });
  if (!result.ok) throw new Error(result.detail);
  return result.plan;
}

function comeBack(w: World, waiting: readonly string[]): Extract<VehicleReturnResult, { ok: true }> {
  const p = plan(w, waiting);
  if (p.kind !== "resume") throw new Error(p.kind);
  const result = w.engine.returnToService({
    vehicleId: "v1",
    expectedSimTime: p.expectedSimTime,
    expectedRoute: p.expectedRoute,
    expectedVehicleState: p.expectedVehicleState,
    newRoute: p.route,
  });
  if (!result.ok) throw new Error(result.detail);
  expect(result.orderIds).toEqual(p.sequence);
  return result;
}

const everything = (e: SimulationEngine): string =>
  JSON.stringify([e.getState(), e.getRouteProgressSnapshot(), e.getOrderAssignments(), e.getEvents()]);
const delivered = (w: World): [string, number][] =>
  w.engine.getState().deliveries.map((d) => [d.orderId, d.deliveredAtSimTime]);

function violations(w: World, orders = ORDERS): readonly string[] {
  return checkFleetInvariants({
    snapshot: w.engine.getRouteProgressSnapshot(),
    graph: w.graph,
    orders,
    vehicles: w.vehicles,
    deliveries: w.engine.getState().deliveries,
    assignments: w.engine.getOrderAssignments(),
  }).violations.map((v) => `${v.invariant}/${v.vehicleId ?? "-"}: ${v.detail}`);
}

function runToEnd(w: World): void {
  w.engine.close();
  for (let t = w.engine.getState().simTime; t <= 60 && w.engine.getState().status === "running"; t += 0.5) {
    w.engine.advanceTo(t);
    expect(violations(w), `t=${String(t)}`).toEqual([]);
  }
  expect(w.engine.getState().status).toBe("completed");
}

// ---------------------------------------------------------------------------
// return to service
// ---------------------------------------------------------------------------

describe("returnToService (M11)", () => {
  it("on an edge: finishes it with its locked time and serves the order it lost", () => {
    const w = world();
    expect(breakDown(w, 5.5)).toEqual(["B"]); // 1.5 into A-B (3)
    w.graph.setTravelTimeMultiplier("A-B", 5); // the edge under it is already paid for
    w.engine.advanceTo(10);
    const before = current(w);
    const result = comeBack(w, ["B"]);

    expect(result.events).toEqual([
      expect.objectContaining({ type: "vehicle.available", simTime: 10, vehicleId: "v1", routeId: "route-v1", legIndex: 1, edgeId: "A-B", nodeId: null, orderIds: ["B"] }),
    ]);
    // Same legs as the old plan, next version.
    expect(result.route.version).toBe(2);
    expect(result.route.legs.map((l) => l.edgeIds)).toEqual(before.route.legs.map((l) => l.edgeIds));
    expect(current(w).state).toEqual({ ...before.state, phase: "traveling", routeVersion: 2, nextStopSequenceNo: 2 });
    runToEnd(w);
    expect(delivered(w)).toEqual([["A", 4], ["B", 11.5]]);
    expect(w.engine.getState()).toMatchObject({ completedAtSimTime: 17.5, vehicles: [{ totalTravelTime: 13 }] });
  });

  it("without any order it just drives home", () => {
    const w = world();
    breakDown(w, 5.5);
    w.engine.cancelOrder("B");
    w.engine.advanceTo(10);
    const { route } = comeBack(w, []);
    expect(route.legs.map((l) => [l.kind, l.arrivalOrderId, l.edgeIds])).toEqual([
      ["depot_to_stop", "A", ["D-A"]],
      ["stop_to_depot", null, ["A-B", "B-C", "C-D"]],
    ]);
    w.engine.close();
    w.engine.advanceTo(50);
    expect(delivered(w)).toEqual([["A", 4]]);
    expect(w.engine.getState().completedAtSimTime).toBe(17.5);
  });

  it("during a service: starts it again at once, from the beginning, if the order still waits", () => {
    const w = world({ service: 2 });
    expect(breakDown(w, 5)).toEqual(["A", "B"]); // service at A ran from 4 to 6
    w.engine.advanceTo(8);
    expect(current(w).state).toMatchObject({ completedLegIndexes: [0], completedEdgeIds: ["D-A"] });
    const { events } = comeBack(w, ["A", "B"]);
    expect(events.map((e) => e.type)).toEqual(["vehicle.available"]);
    expect(events[0]).toMatchObject({ edgeId: null, nodeId: "A" });
    expect(current(w).state).toMatchObject({ phase: "servicing", serviceElapsed: 0, completedLegIndexes: [0] });
    runToEnd(w);
    expect(delivered(w)).toEqual([["A", 10], ["B", 15]]);
  });

  it("during a service whose order is gone: leaves that stop without serving it", () => {
    const w = world({ service: 2 });
    breakDown(w, 5);
    w.engine.cancelOrder("A");
    w.engine.advanceTo(8);
    const { route } = comeBack(w, ["B"]);
    // The visit to A no longer counts as a leg: one leg D -> A -> B.
    expect(route.legs[0]).toMatchObject({ arrivalOrderId: "B", edgeIds: ["D-A", "A-B"], duration: 7 });
    expect(current(w).state).toMatchObject({ legIndex: 0, edgeIndexInLeg: 1, completedLegIndexes: [], completedEdgeIds: ["D-A"], currentEdgeId: "A-B", serviceElapsed: 0 });
    const orders = ORDERS.map((o) => (o.id === "A" ? { ...o, status: "cancelled" as const } : o));
    expect(violations(w, orders)).toEqual([]);
    w.engine.close();
    w.engine.advanceTo(50);
    expect(delivered(w)).toEqual([["B", 13]]);
    expect(w.engine.getState().completedAtSimTime).toBe(19);
  });

  it("while blocked: goes on from that node, another way", () => {
    const w = world();
    w.engine.advanceTo(1);
    w.graph.closeEdge("A-B");
    w.engine.advanceTo(5);
    expect(current(w).state).toMatchObject({ phase: "blocked", currentNodeId: "A", legIndex: 1 });
    expect(breakDown(w, 5)).toEqual(["B"]);
    w.engine.advanceTo(6);
    const { events } = comeBack(w, ["B"]); // A-D-C-B = 10
    expect(events.map((e) => e.type)).toEqual(["vehicle.available", "vehicle.edge_entered"]);
    runToEnd(w);
    expect(delivered(w)).toEqual([["A", 4], ["B", 16]]);
  });

  it("blocked at the depot before its first edge: leaves with orders, or is home at once", () => {
    for (const waiting of [["A", "B"], []]) {
      const w = world({ beforeStart: (g) => g.closeEdge("D-A") });
      expect(current(w).state).toMatchObject({ phase: "blocked", currentNodeId: "D" });
      breakDown(w, 1);
      const { events } = comeBack(w, waiting);
      if (waiting.length === 0) {
        expect(events.map((e) => e.type)).toEqual(["vehicle.available", "vehicle.route_completed"]);
        expect(current(w).state).toMatchObject({ phase: "completed", totalTravelTime: 0 });
      } else {
        w.engine.close();
        w.engine.advanceTo(50); // D-C-B (6), B-A (3), A-D (4)
        expect(delivered(w)).toEqual([["B", 7], ["A", 10]]);
      }
    }
  });

  it("on the last edge home: nothing to plan, it arrives and is home", () => {
    const w = world();
    breakDown(w, 12); // on C-D since t=9
    w.engine.advanceTo(20);
    expect(plan(w, ["C"])).toMatchObject({ kind: "resume", sequence: ["C"] }); // through the depot
    const { route } = comeBack(w, []);
    expect(route.legs.at(-1)?.edgeIds).toEqual(["B-C", "C-D"]);
    runToEnd(w);
    expect(w.engine.getState().completedAtSimTime).toBe(21);
  });

  it("may come back with far more stops than the fleet had before", () => {
    // 200 orders at one node are 200 transitions at one instant; the engine's
    // endless-loop guard must know about them.
    const w = world({ capacity: 1000 });
    breakDown(w, 5);
    const many: Order[] = Array.from({ length: 200 }, (_, k) => ({ id: `m${String(k).padStart(3, "0")}`, nodeId: "C", demand: 1, status: "pending" }));
    for (const o of many) w.engine.registerOrder(o.id);
    const { snapshot } = current(w);
    const p = planReturn({
      snapshot, graph: w.graph, depotNodeId: "D", orders: [...ORDERS, ...many], vehicles: w.vehicles, vehicleId: "v1", waitingOrderIds: many.map((o) => o.id),
    });
    if (!p.ok || p.plan.kind !== "resume") throw new Error("no plan");
    expect(w.engine.returnToService({ ...p.plan, newRoute: p.plan.route }).ok).toBe(true);
    w.engine.close();
    w.engine.advanceTo(50);
    expect(w.engine.getState().deliveries).toHaveLength(201);
  });

  it("can break down and return again and again", () => {
    const w = world();
    for (const at of [5, 7, 8.5]) {
      expect(breakDown(w, at)).toEqual(["B"]);
      w.engine.advanceTo(at + 1);
      comeBack(w, ["B"]);
      expect(violations(w)).toEqual([]);
    }
    runToEnd(w);
    // A-B takes 3, entered at 4: driven 4-5, 6-7, 8-8.5 and from 9.5 on.
    expect(delivered(w)).toEqual([["A", 4], ["B", 10]]);
    expect(current(w).route.version).toBe(4);
  });
});

describe("planReturn (M11)", () => {
  it("takes waiting orders by ID within what is free on this trip", () => {
    const w = world({ capacity: 2 }); // A delivered: one place left
    breakDown(w, 5);
    expect(plan(w, ["C", "B"])).toMatchObject({ sequence: ["B"] });
    expect(plan(w, ["C", "Q"])).toMatchObject({ sequence: ["C"] });
  });

  it("orders its stops from where it stands", () => {
    const w = world();
    breakDown(w, 5); // continues from B
    // B-C-Q-P-D = 2+2+2+4 = 10
    expect(plan(w, ["P", "Q", "C"])).toMatchObject({ sequence: ["C", "Q", "P"], cost: 10 });
  });

  it("leaves out what it cannot serve; without a way home it cannot return", () => {
    const w = world();
    breakDown(w, 5);
    w.graph.closeEdge("Q-P");
    w.graph.closeEdge("D-P");
    expect(plan(w, ["P", "C"])).toMatchObject({ sequence: ["C"] });
    w.graph.closeEdge("B-C");
    w.graph.closeEdge("B-A");
    expect(plan(w, ["B"])).toEqual({ kind: "no_way_home", vehicleId: "v1", nodeId: "B" });
  });

  it("an order it cannot serve takes no place from one it can", () => {
    for (const closed of [["B-C", "D-C", "Q-C"], ["C-B", "C-D", "C-Q"]]) { // no way in; no way out
      const w = world({ capacity: 2 });
      breakDown(w, 5);
      for (const edgeId of closed) w.graph.closeEdge(edgeId);
      expect(plan(w, ["C", "P"])).toMatchObject({ kind: "resume", sequence: ["P"] });
    }
  });

  it("reports what is not a broken-down vehicle", () => {
    const w = world();
    const input = { snapshot: w.engine.getRouteProgressSnapshot(), graph: w.graph, depotNodeId: "D", orders: ORDERS, vehicles: w.vehicles };
    expect(planReturn({ ...input, vehicleId: "v1", waitingOrderIds: [] })).toMatchObject({ ok: false, reason: "VEHICLE_NOT_BROKEN_DOWN" });
    expect(planReturn({ ...input, vehicleId: "v2", waitingOrderIds: [] })).toMatchObject({ ok: false, reason: "INCONSISTENT_INPUT" });
    breakDown(w, 5);
    expect(planReturn({ ...input, snapshot: w.engine.getRouteProgressSnapshot(), vehicleId: "v1", waitingOrderIds: ["Z"] })).toMatchObject({ ok: false, reason: "INCONSISTENT_INPUT" });
  });
});

describe("returnToService refusals (M11)", () => {
  it("refuses anything inconsistent and changes nothing", () => {
    const w = world();
    breakDown(w, 5);
    w.engine.advanceTo(6);
    const p = plan(w, ["B", "C"]);
    if (p.kind !== "resume") throw new Error(p.kind);
    const good = {
      vehicleId: "v1", expectedSimTime: 6, expectedRoute: p.expectedRoute, expectedVehicleState: p.expectedVehicleState, newRoute: p.route,
    };
    const refusal = (change: Partial<typeof good>, reason: string): void => {
      const before = everything(w.engine);
      expect(w.engine.returnToService({ ...good, ...change })).toMatchObject({ ok: false, reason });
      expect(everything(w.engine)).toBe(before);
    };
    const legs = (change: (l: ExpandedRoute["legs"][number]) => object): ExpandedRoute => ({
      ...p.route, legs: p.route.legs.map((l) => ({ ...l, ...change(l) })),
    });
    refusal({ vehicleId: "v2" }, "UNKNOWN_VEHICLE");
    refusal({ expectedSimTime: 5 }, "STALE_SIM_TIME");
    refusal({ expectedRoute: { ...p.expectedRoute } }, "STALE_ROUTE");
    refusal({ expectedVehicleState: { ...p.expectedVehicleState, edgeElapsed: 0 } }, "PROGRESS_MISMATCH");
    refusal({ newRoute: { ...p.route, version: 1 } }, "INVALID_ROUTE");
    // What it has driven stays: the leg to A, and the edge under it.
    refusal({ newRoute: legs((l) => (l.legIndex === 0 ? { edgeIds: ["D-C", "C-B", "B-A"] } : {})) }, "INVALID_ROUTE");
    refusal({ newRoute: legs((l) => (l.legIndex === 1 ? { edgeIds: ["A-D", "D-C", "C-B"] } : {})) }, "INVALID_ROUTE");
    refusal({ newRoute: legs((l) => (l.legIndex === 1 ? { arrivalOrderId: "Z" } : {})) }, "UNKNOWN_ORDER");
    refusal({ newRoute: { ...p.route, legs: p.route.legs.slice(0, -1) } }, "INVALID_ROUTE");
    w.engine.cancelOrder("C");
    refusal({}, "ORDER_CANCELLED");

    // B goes to v2: v1 can no longer have it.
    const sent = planDispatch({
      snapshot: w.engine.getRouteProgressSnapshot(), graph: w.graph, depotNodeId: "D", orders: ORDERS, vehicles: w.vehicles, waitingOrderIds: ["B"],
    });
    if (!sent.ok || sent.plan.kind !== "dispatch") throw new Error("no dispatch");
    expect(w.engine.dispatchVehicle({ expectedSimTime: 6, route: sent.plan.route }).ok).toBe(true);
    refusal({}, "ORDER_ASSIGNED_ELSEWHERE");
    w.graph.closeEdge("B-C");
    refusal({}, "INVALID_ROUTE");
    w.graph.reopenEdge("B-C");

    comeBack(w, []);
    const now = current(w);
    refusal({ expectedRoute: now.route, expectedVehicleState: now.state }, "VEHICLE_NOT_BROKEN_DOWN");
    w.engine.advanceTo(40);
    const home = current(w);
    refusal({ expectedSimTime: 40, expectedRoute: home.route, expectedVehicleState: home.state }, "VEHICLE_NOT_BROKEN_DOWN");
    w.engine.close();
    refusal({}, "NOT_RUNNING");
  });
});

// ---------------------------------------------------------------------------
// next trips
// ---------------------------------------------------------------------------

function nextTrip(w: World, waiting: readonly string[], candidates = { parked: false, home: true }) {
  return planDispatch({
    snapshot: w.engine.getRouteProgressSnapshot(),
    graph: w.graph,
    depotNodeId: "D",
    orders: ORDERS,
    vehicles: w.vehicles,
    waitingOrderIds: waiting,
    candidates,
  });
}

function leaveAgain(w: World, waiting: readonly string[]): ExpandedRoute {
  const result = nextTrip(w, waiting);
  if (!result.ok || result.plan.kind !== "dispatch") throw new Error(JSON.stringify(result));
  const sent = w.engine.dispatchVehicle({ expectedSimTime: w.engine.getState().simTime, route: result.plan.route });
  if (!sent.ok) throw new Error(sent.detail);
  expect(sent.events[0]).toMatchObject({ type: "vehicle.dispatched", tripNumber: w.engine.getRouteProgressSnapshot().finishedTrips.length + 1 });
  return sent.route;
}

describe("next trips (M11)", () => {
  it("a vehicle that is home leaves on a route of its own; the finished trip stays as it was", () => {
    const w = world({ capacity: 2 }); // full on the first trip, empty again on the second
    w.engine.advanceTo(14);
    const first = current(w);
    expect(first.state.phase).toBe("completed");
    const route = leaveAgain(w, ["P", "Q", "C"]);
    expect(route).toMatchObject({ routeId: "route-v1-trip2", version: 1 });
    expect(route.legs.flatMap((l) => l.arrivalOrderId ?? []).sort()).toEqual(["C", "P"]);

    const now = w.engine.getRouteProgressSnapshot();
    expect(now.finishedTrips).toEqual([{ route: first.route, vehicleState: first.state }]);
    expect(now.finishedTrips[0]?.route).toBe(first.route);
    expect(now.routes).toHaveLength(1);
    expect(now.vehicleStates[0]).toMatchObject({ routeId: "route-v1-trip2", servedOrderIds: [], totalTravelTime: 0, departedAtSimTime: 14 });
    runToEnd(w);
    expect(delivered(w).map(([o]) => o).slice(0, 2)).toEqual(["A", "B"]);
    expect(delivered(w)).toHaveLength(4); // two per trip
    expect(w.engine.getState().deliveries.map((d) => d.routeId)).toEqual(["route-v1", "route-v1", "route-v1-trip2", "route-v1-trip2"]);
  });

  it("is refused on the road or broken down, and for a route ID that was used before", () => {
    const w = world();
    w.engine.advanceTo(14);
    const second = leaveAgain(w, ["C"]);
    const again = { ...second, routeId: "route-x" };
    const at = (t: number) => ({ expectedSimTime: t });
    expect(w.engine.dispatchVehicle({ ...at(14), route: again })).toMatchObject({ ok: false, reason: "VEHICLE_ALREADY_ROUTED" });
    breakDown(w, 15);
    expect(w.engine.dispatchVehicle({ ...at(15), route: again })).toMatchObject({ ok: false, reason: "VEHICLE_ALREADY_ROUTED" });
    comeBack(w, ["C"]);
    w.engine.advanceTo(30);
    for (const routeId of ["route-v1", "route-v1-trip2"]) {
      expect(w.engine.dispatchVehicle({ ...at(30), route: { ...second, routeId } })).toMatchObject({ ok: false, reason: "INVALID_ROUTE" });
    }
    expect(leaveAgain(w, ["P"]).routeId).toBe("route-v1-trip3");
  });

  it("trips are numbered per vehicle", () => {
    const w = world();
    w.engine.advanceTo(14);
    leaveAgain(w, ["C"]);
    const first = nextTrip(w, ["P"], { parked: true, home: false });
    if (!first.ok || first.plan.kind !== "dispatch") throw new Error("no dispatch");
    const sent = w.engine.dispatchVehicle({ expectedSimTime: 14, route: first.plan.route });
    expect(sent.ok && sent.events[0]).toMatchObject({ type: "vehicle.dispatched", vehicleId: "v2", routeId: "route-v2", tripNumber: 1 });
    w.engine.advanceTo(40);
    const again = nextTrip(w, ["Q"]);
    expect(again).toMatchObject({ plan: { vehicleId: "v1", route: { routeId: "route-v1-trip3" } } });
  });

  it("a breakdown on the second trip releases nothing that the first one delivered", () => {
    const w = world();
    w.engine.advanceTo(14);
    leaveAgain(w, ["C", "Q"]);
    expect(breakDown(w, 15)).toEqual(["C", "Q"]);
    expect(violations(w)).toEqual([]);
    expect(w.engine.cancelOrder("A")).toMatchObject({ ok: false, reason: "ORDER_ALREADY_SERVED" });
    const { snapshot, route, state } = current(w);
    expect(snapshot.finishedTrips).toHaveLength(1);
    comeBack(w, ["C", "Q"]);
    const after = current(w);
    expect(w.engine.releaseOrder({ vehicleId: "v1", orderId: "A", expectedSimTime: 15, expectedRoute: after.route, expectedVehicleState: after.state }))
      .toMatchObject({ ok: false, reason: "ORDER_ALREADY_SERVED" });
    expect([route.routeId, state.phase]).toEqual(["route-v1-trip2", "broken_down"]);
    runToEnd(w);
  });

  it("only the candidates that were asked for; on a tie the home vehicle goes, not a new one", () => {
    const w = world();
    expect(nextTrip(w, ["C"])).toMatchObject({ plan: { kind: "none", reason: "NO_VEHICLE_AT_DEPOT" } });
    w.engine.advanceTo(14);
    expect(nextTrip(w, ["C"], { parked: true, home: false })).toMatchObject({ plan: { vehicleId: "v2" } });
    expect(nextTrip(w, ["C"], { parked: false, home: true })).toMatchObject({ plan: { vehicleId: "v1" } });
    expect(nextTrip(w, ["C"], { parked: true, home: true })).toMatchObject({ plan: { vehicleId: "v1" } });
    // Not a tie: v2 can take both.
    const small = { ...w, vehicles: [vehicle("v1", 1), vehicle("v2")] };
    expect(nextTrip(small, ["C", "Q"], { parked: true, home: true })).toMatchObject({ plan: { vehicleId: "v2" } });
    // Whatever its ID: v0 never left.
    const older = { ...w, vehicles: [vehicle("v0"), vehicle("v1")] };
    expect(nextTrip(older, ["C"], { parked: true, home: true })).toMatchObject({ plan: { vehicleId: "v1" } });
    const broken = { ...w, vehicles: [{ ...vehicle("v1"), status: "broken_down" as const }, vehicle("v2")] };
    expect(nextTrip(broken, ["C"])).toMatchObject({ plan: { kind: "none" } });
  });

  it("load and status look at the right trip", () => {
    const w = world({ capacity: 2 });
    w.engine.advanceTo(14);
    leaveAgain(w, ["C"]);
    const snapshot = w.engine.getRouteProgressSnapshot();
    const input = { snapshot, graph: w.graph, orders: ORDERS, vehicles: w.vehicles, assignments: w.engine.getOrderAssignments(), orderId: "Q" };
    // One of two places is free. Counting trip 1 it would be over-full.
    expect(planInsertion(input)).toMatchObject({ plan: { kind: "inserted", vehicleId: "v1" } });
    const { finishedTrips: _omitted, ...forgetful } = snapshot;
    expect(planInsertion({ ...input, snapshot: forgetful })).toMatchObject({ plan: { kind: "no_feasible_position" } });
    const statuses = deriveOrderStatuses({ orders: ORDERS, snapshot });
    expect(Object.fromEntries(statuses)).toEqual({ A: "delivered", B: "delivered", C: "assigned", P: "pending", Q: "pending" });
  });
});

// ---------------------------------------------------------------------------
// time
// ---------------------------------------------------------------------------

describe("keepOpen, close and stopWhenVehicleReturns (M11)", () => {
  it("time passes while nobody is on the road, until close", () => {
    const w = world();
    w.engine.advanceTo(20);
    expect(w.engine.getState()).toMatchObject({ status: "running", simTime: 20, completedAtSimTime: null });
    w.engine.advanceBy(2.5);
    expect(w.engine.getState().simTime).toBe(22.5);
    expect(w.engine.completeIfIdle()).toEqual([]);
    expect(w.engine.close().map((e) => e.type)).toEqual(["simulation.completed"]);
    expect(w.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 22.5 });
    expect(w.engine.close()).toEqual([]);
  });

  it("close while a vehicle is on the road ends it when that vehicle is home", () => {
    const w = world();
    w.engine.advanceTo(5);
    expect(w.engine.close()).toEqual([]);
    w.engine.advanceTo(50);
    expect(w.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 13 });
  });

  it("an open simulation still stalls on an edge that never ends", () => {
    const graph = buildGraph();
    const engine = new SimulationEngine({
      graph, depot: { id: "d1", name: "Depot", nodeId: "D" }, routes: [ROUTE], orders: ORDERS, vehicles: [vehicle("v1")], // policy "stall"
    });
    engine.keepOpen();
    engine.start();
    graph.closeEdge("A-B");
    engine.advanceTo(20);
    expect(engine.getState().simTime).toBe(4);
  });

  it("stops at the instant of a return, before the simulation can end", () => {
    const w = world();
    w.engine.close();
    const events = w.engine.advanceTo(50, { stopWhenVehicleReturns: true });
    expect(events.at(-1)).toMatchObject({ type: "vehicle.route_completed", simTime: 13 });
    expect(w.engine.getState()).toMatchObject({ status: "running", simTime: 13 });
    expect(w.engine.completeIfIdle().map((e) => e.type)).toEqual(["simulation.completed"]);

    // Without a return on the way it is an ordinary advance.
    const plain = world();
    const stopping = world();
    expect(stopping.engine.advanceTo(12, { stopWhenVehicleReturns: true })).toEqual(plain.engine.advanceTo(12));
    expect(everything(stopping.engine)).toBe(everything(plain.engine));
  });
});

// ---------------------------------------------------------------------------
// invariants over several trips
// ---------------------------------------------------------------------------

describe("fleet invariants over several trips (M11)", () => {
  function twoTrips(): World {
    const w = world({ capacity: 2 });
    w.engine.advanceTo(14);
    leaveAgain(w, ["C", "Q"]);
    expect(violations(w)).toEqual([]);
    return w;
  }
  interface More {
    readonly vehicles?: readonly Vehicle[];
    readonly held?: ReadonlyMap<string, string>;
    readonly pool?: ReadonlySet<string>;
    readonly assignments?: ReturnType<SimulationEngine["getOrderAssignments"]> | null;
  }
  /** Violations as "INVARIANT: detail", after tampering with the snapshot. */
  const details = (w: World, change: (s: RouteProgressSnapshot) => object, more: More = {}): string[] => {
    const snapshot = w.engine.getRouteProgressSnapshot();
    return checkFleetInvariants({
      snapshot: { ...snapshot, ...change(snapshot) },
      graph: w.graph, orders: ORDERS, vehicles: more.vehicles ?? w.vehicles,
      deliveries: w.engine.getState().deliveries,
      ...(more.assignments === null ? {} : { assignments: more.assignments ?? w.engine.getOrderAssignments() }),
      ...(more.held === undefined ? {} : { heldOrders: more.held }),
      ...(more.pool === undefined ? {} : { unassignedOrders: more.pool }),
    }).violations.map((v) => `${v.invariant}: ${v.detail}`);
  };
  const check = (w: World, change: (s: RouteProgressSnapshot) => object, vehicles = w.vehicles): string[] =>
    details(w, change, { vehicles }).map((d) => d.split(":")[0] as string);

  it("notices a lost, unfinished, rewritten or overloaded earlier trip", () => {
    const w = twoTrips();
    const trip = (s: RouteProgressSnapshot) => s.finishedTrips[0] as RouteProgressSnapshot["finishedTrips"][number];
    expect(check(w, () => ({ finishedTrips: [] }))).toEqual(
      expect.arrayContaining(["ASSIGNMENT_CONSISTENCY", "CAPACITY", "ORDER_STATUS"]),
    );
    expect(check(w, (s) => ({ finishedTrips: [{ ...trip(s), vehicleState: { ...trip(s).vehicleState, phase: "broken_down" } }] }))).toContain("COMMITMENT");
    expect(check(w, (s) => ({ finishedTrips: [{ ...trip(s), vehicleState: { ...trip(s).vehicleState, servedOrderIds: ["B", "A"] } }] }))).toEqual(
      expect.arrayContaining(["COMMITMENT", "ORDER_STATUS"]),
    );
    expect(check(w, () => ({}), [vehicle("v1", 1), vehicle("v2")]).filter((i) => i === "CAPACITY")).toHaveLength(2); // both trips
  });

  it("an earlier trip has to be over, however consistent it looks", () => {
    const early = world({ capacity: 2 });
    breakDown(early, 5);
    const stopped = { route: current(early).route, vehicleState: current(early).state };
    expect(details(twoTrips(), () => ({ finishedTrips: [stopped] }))).toContain("COMMITMENT: Earlier trip route-v1 is broken_down, not completed");
  });

  it("capacity is judged trip by trip, with held orders on the current one", () => {
    const w = world({ capacity: 2 });
    w.engine.advanceTo(14);
    leaveAgain(w, ["C"]);
    // Two orders on the first trip, one on the second.
    const small = [vehicle("v1", 1), vehicle("v2")];
    expect(details(w, () => ({}), { vehicles: small })).toEqual(["CAPACITY: Vehicle v1 carries 2 over capacity 1"]);
    // P held for v1 counts now, not for the trip that is over.
    expect(details(w, () => ({}), { held: new Map([["P", "v1"]]), assignments: null })).toEqual([]);
  });

  it("an order skipped on an earlier trip cannot be waiting as well", () => {
    const w = world();
    const { snapshot, route, state } = current(w);
    expect(w.engine.cancelStopService({ vehicleId: "v1", orderId: "A", expectedSimTime: snapshot.simTime, expectedRoute: route, expectedVehicleState: state }).ok).toBe(true);
    w.engine.advanceTo(14);
    leaveAgain(w, ["C"]);
    const assignments = w.engine.getOrderAssignments().map((a) => (a.orderId === "A" ? { ...a, state: "unassigned" as const } : a));
    expect(details(w, () => ({}), { assignments, pool: new Set(["A", "P", "Q"]) })).toContain(
      "ASSIGNMENT_CONSISTENCY: Order A is unassigned but is at skipped:v1, pool",
    );
  });

  it("notices an order on two trips", () => {
    const w = twoTrips();
    expect(check(w, (s) => ({ finishedTrips: [s.finishedTrips[0], s.finishedTrips[0]] }))).toContain("UNIQUE_ASSIGNMENT");
  });
});
