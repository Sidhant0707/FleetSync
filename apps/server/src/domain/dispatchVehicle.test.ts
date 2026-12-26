import { describe, expect, it } from "vitest";

import { planDispatch, type DispatchPlan } from "./dispatchPlanner.js";
import { checkFleetInvariants } from "./fleetInvariants.js";
import { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute } from "./routeExpansion.js";
import { SimulationEngine } from "./simulation.js";
import type { Order, Route, Vehicle } from "./types.js";

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

/**
 * Both directions: D-A 4, A-B 3, B-C 2, C-D 4, D-P 4, P-Q 2, Q-D 3, Q-C 2.
 * W has no road at all. v1 serves A, B: at A t=4, at B t=7, home t=13.
 * C, P, Q and W are unassigned; v2 and v3 are parked.
 */
function buildGraph(): RoadGraph {
  const graph = new RoadGraph();
  for (const id of ["D", "A", "B", "C", "P", "Q", "W"]) {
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

const order = (id: string, demand = 1): Order => ({ id, nodeId: id, demand, status: "pending" });
const ORDERS: readonly Order[] = ["A", "B", "C", "P", "Q", "W"].map((id) => order(id));
const vehicle = (id: string, capacity = 10, status: Vehicle["status"] = "idle"): Vehicle => ({
  id, label: id, capacity, depotId: "d1", status,
});
const VEHICLES = [vehicle("v1"), vehicle("v2"), vehicle("v3")];

const ROUTE: Route = {
  id: "route-v1",
  vehicleId: "v1",
  version: 1,
  stops: [{ orderId: "A", sequenceNo: 1 }, { orderId: "B", sequenceNo: 2 }],
};

function fixture(at = 0): { engine: SimulationEngine; graph: RoadGraph } {
  const graph = buildGraph();
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [ROUTE],
    orders: ORDERS,
    vehicles: VEHICLES,
    closedEdgePolicy: "block",
  });
  engine.start();
  engine.advanceTo(at);
  return { engine, graph };
}

interface PlanOptions {
  readonly waiting?: readonly string[];
  readonly vehicles?: readonly Vehicle[];
  readonly orders?: readonly Order[];
}

function plan(f: ReturnType<typeof fixture>, options: PlanOptions = {}): DispatchPlan {
  const result = planDispatch({
    snapshot: f.engine.getRouteProgressSnapshot(),
    graph: f.graph,
    depotNodeId: "D",
    orders: options.orders ?? ORDERS,
    vehicles: options.vehicles ?? VEHICLES,
    waitingOrderIds: options.waiting ?? ["C", "P", "Q"],
  });
  if (!result.ok) throw new Error(result.detail);
  return result.plan;
}

type Dispatch = Extract<DispatchPlan, { kind: "dispatch" }>;
function dispatchPlan(f: ReturnType<typeof fixture>, options: PlanOptions = {}): Dispatch {
  const p = plan(f, options);
  if (p.kind !== "dispatch") throw new Error(`no dispatch: ${p.reason}`);
  return p;
}

const everything = (engine: SimulationEngine): string =>
  JSON.stringify([engine.getState(), engine.getRouteProgressSnapshot(), engine.getOrderAssignments(), engine.getEvents()]);

function violations(f: ReturnType<typeof fixture>, orders = ORDERS): readonly string[] {
  return checkFleetInvariants({
    snapshot: f.engine.getRouteProgressSnapshot(),
    graph: f.graph,
    orders,
    vehicles: VEHICLES,
    deliveries: f.engine.getState().deliveries,
    assignments: f.engine.getOrderAssignments(),
  }).violations.map((v) => `${v.invariant}/${v.vehicleId ?? "-"}: ${v.detail}`);
}

// ---------------------------------------------------------------------------
// planner
// ---------------------------------------------------------------------------

describe("planDispatch (M10)", () => {
  it("plans all orders of one parked vehicle together, in the best order it finds", () => {
    const f = fixture(2);
    const before = everything(f.engine);
    const p = dispatchPlan(f);
    // Nearest neighbour from D: Q (3), then C or P (2 each; C by ID), then P.
    // D-Q-C-P-D = 3+2+4+4 = 13; the search finds D-P-Q-C-D = 4+2+2+4 = 12.
    expect(p.cost).toBe(12);
    expect([["P", "Q", "C"], ["C", "Q", "P"]]).toContainEqual([...p.sequence]);
    expect(p).toMatchObject({ vehicleId: "v2", expectedSimTime: 2 });
    expect(p.route).toMatchObject({ routeId: "route-v2", vehicleId: "v2", version: 1, depotNodeId: "D", totalTravelTime: 12 });
    expect(p.route.legs.map((l) => [l.kind, l.arrivalSequenceNo])).toEqual([
      ["depot_to_stop", 1], ["stop_to_stop", 2], ["stop_to_stop", 3], ["stop_to_depot", null],
    ]);
    expect(everything(f.engine)).toBe(before);
    expect(plan(f)).toEqual(p);
  });

  it("respects capacity greedily by order ID, passing over what does not fit", () => {
    const f = fixture();
    const orders = [order("A"), order("B"), order("C", 2), order("P", 3), order("Q", 1)];
    // Capacity 3: C (2), not P (3), then Q (1).
    const p = dispatchPlan(f, { orders, vehicles: [vehicle("v1"), vehicle("v2", 3)] });
    expect([...p.sequence].sort()).toEqual(["C", "Q"]);
  });

  it("sends the vehicle that can take the most orders; ties by vehicle ID", () => {
    const f = fixture();
    expect(dispatchPlan(f, { vehicles: [vehicle("v1"), vehicle("v2", 1), vehicle("v3", 2)] }).vehicleId).toBe("v3");
    expect(dispatchPlan(f, { vehicles: [vehicle("v3", 2), vehicle("v2", 2), vehicle("v1")] }).vehicleId).toBe("v2");
  });

  it("never sends a routed or broken-down vehicle", () => {
    const f = fixture();
    expect(plan(f, { vehicles: [vehicle("v1")] })).toEqual({ kind: "none", reason: "NO_VEHICLE_AT_DEPOT" });
    expect(plan(f, { vehicles: [vehicle("v1"), vehicle("v2", 10, "broken_down")] })).toEqual({ kind: "none", reason: "NO_VEHICLE_AT_DEPOT" });
    expect(dispatchPlan(f, { vehicles: [vehicle("v1"), vehicle("v2", 10, "broken_down"), vehicle("v3")] }).vehicleId).toBe("v3");
    f.engine.advanceTo(12.5);
    expect(plan(f, { vehicles: [vehicle("v1")] })).toMatchObject({ kind: "none" }); // nearly home, still not parked
  });

  it("leaves out orders without a way there or back; nothing servable means no dispatch", () => {
    const f = fixture();
    expect(dispatchPlan(f, { waiting: ["C", "W"] }).sequence).toEqual(["C"]);
    expect(plan(f, { waiting: ["W"] })).toEqual({ kind: "none", reason: "NO_SERVABLE_ORDER" });
    expect(plan(f, { waiting: [] })).toEqual({ kind: "none", reason: "NO_SERVABLE_ORDER" });
    f.graph.closeEdge("P-D"); // P can be entered, and left only through Q
    f.graph.closeEdge("P-Q");
    expect(plan(f, { waiting: ["P"] })).toMatchObject({ kind: "none" });
    expect(plan(f, { waiting: ["C"], vehicles: [vehicle("v2", 0)] })).toMatchObject({ kind: "none" });
  });

  it("an order it cannot serve takes no capacity from one it can", () => {
    const one = [vehicle("v1"), vehicle("v2", 1)];
    const noWayIn = fixture();
    for (const edgeId of ["B-C", "D-C", "Q-C"]) noWayIn.graph.closeEdge(edgeId);
    expect(dispatchPlan(noWayIn, { waiting: ["C", "Q"], vehicles: one }).sequence).toEqual(["Q"]);
    const noWayBack = fixture();
    for (const edgeId of ["C-B", "C-D", "C-Q"]) noWayBack.graph.closeEdge(edgeId);
    expect(dispatchPlan(noWayBack, { waiting: ["C", "Q"], vehicles: one }).sequence).toEqual(["Q"]);
  });

  it("uses current travel times and open roads only", () => {
    const f = fixture();
    f.graph.closeEdge("D-C");
    f.graph.setTravelTimeMultiplier("D-Q", 3); // 9
    // To C: D-Q-C = 11, D-P-Q-C = 8, D-A-B-C = 9.
    const p = dispatchPlan(f, { waiting: ["C"] });
    expect(p.route.legs[0]?.edgeIds).toEqual(["D-P", "P-Q", "Q-C"]);
    expect(p.cost).toBe(12);
  });

  it("does not reuse a route ID, and reports unknown orders", () => {
    const f = fixture();
    const snapshot = f.engine.getRouteProgressSnapshot();
    const routes = [{ ...(snapshot.routes[0] as ExpandedRoute), routeId: "route-v2" }];
    const base = { graph: f.graph, depotNodeId: "D", orders: ORDERS, vehicles: VEHICLES };
    expect(planDispatch({ ...base, snapshot: { simTime: 0, routes }, waitingOrderIds: ["C"] })).toMatchObject({
      plan: { route: { routeId: "route-v2-dispatched" } },
    });
    expect(planDispatch({ ...base, snapshot, waitingOrderIds: ["Z"] })).toMatchObject({ ok: false, reason: "INCONSISTENT_INPUT" });
    const offMap = [...ORDERS, { ...order("Z"), nodeId: "nowhere" }];
    expect(planDispatch({ ...base, orders: offMap, snapshot, waitingOrderIds: ["C", "Z"] })).toMatchObject({ ok: false, reason: "INCONSISTENT_INPUT" });
  });
});

// ---------------------------------------------------------------------------
// engine
// ---------------------------------------------------------------------------

describe("SimulationEngine.dispatchVehicle (M10)", () => {
  it("assigns the orders and sends the vehicle out at once, in one operation", () => {
    const f = fixture(2);
    const p = dispatchPlan(f, { waiting: ["C"] });
    const result = f.engine.dispatchVehicle({ expectedSimTime: 2, route: p.route });
    if (!result.ok) throw new Error(result.detail);

    expect(result.events.map((e) => e.type)).toEqual(["vehicle.dispatched", "vehicle.departed", "vehicle.edge_entered"]);
    expect(result.events[0]).toMatchObject({ simTime: 2, vehicleId: "v2", routeId: "route-v2", depotNodeId: "D", orderIds: ["C"] });
    expect(result.route).toEqual(p.route);
    expect(result.route).not.toBe(p.route); // the engine's own frozen copy
    expect(f.engine.getOrderAssignments().find((a) => a.orderId === "C")).toMatchObject({ state: "assigned", vehicleId: "v2" });

    const snapshot = f.engine.getRouteProgressSnapshot();
    expect(snapshot.routes.map((r) => r.vehicleId)).toEqual(["v1", "v2"]);
    expect(snapshot.vehicleStates.map((s) => s.vehicleId)).toEqual(["v1", "v2"]);
    expect(snapshot.vehicleStates[1]).toMatchObject({ phase: "traveling", currentEdgeId: "D-C", departedAtSimTime: 2, legIndex: 0 });

    for (let t = 2; t <= 14; t += 0.5) {
      f.engine.advanceTo(t);
      expect(violations(f), `t=${String(t)}`).toEqual([]);
    }
    expect(f.engine.getState().deliveries.map((d) => [d.orderId, d.vehicleId, d.deliveredAtSimTime])).toEqual([
      ["A", "v1", 4], ["C", "v2", 6], ["B", "v1", 7],
    ]);
    expect(f.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 13 });
  });

  it("keeps vehicles sorted when the new one comes before the others", () => {
    const graph = buildGraph();
    const engine = new SimulationEngine({
      graph,
      depot: { id: "d1", name: "Depot", nodeId: "D" },
      routes: [{ ...ROUTE, id: "route-v2", vehicleId: "v2" }],
      orders: ORDERS,
      vehicles: VEHICLES,
    });
    engine.start();
    const p = dispatchPlan({ engine, graph }, { waiting: ["C"] });
    expect(p.vehicleId).toBe("v1");
    expect(engine.dispatchVehicle({ expectedSimTime: 0, route: p.route }).ok).toBe(true);
    expect(engine.getState().vehicles.map((v) => v.vehicleId)).toEqual(["v1", "v2"]);
  });

  it("settles a trip that is over at once, and may leave the simulation open for the next vehicle", () => {
    // Only v1's breakdown leaves the engine idle; order X is at the depot.
    for (const deferCompletion of [false, true]) {
      const f = fixture(5);
      const orders = [...ORDERS, { ...order("X"), nodeId: "D" }];
      f.engine.registerOrder("X");
      const snapshot = f.engine.getRouteProgressSnapshot();
      f.engine.breakDownVehicle({
        vehicleId: "v1",
        expectedSimTime: 5,
        expectedRoute: snapshot.routes[0] as ExpandedRoute,
        expectedVehicleState: snapshot.vehicleStates[0] as (typeof snapshot.vehicleStates)[number],
        deferCompletion: true,
      });
      const { route } = dispatchPlan(f, { waiting: ["X"], orders });
      const sent = f.engine.dispatchVehicle({ expectedSimTime: 5, route, deferCompletion });
      expect(sent.ok && sent.events.map((e) => e.type)).toEqual([
        "vehicle.dispatched", "vehicle.departed", "order.served", "vehicle.departed", "vehicle.route_completed",
        ...(deferCompletion ? [] : ["simulation.completed"]),
      ]);
      expect(f.engine.getState().status).toBe(deferCompletion ? "running" : "completed");
      expect(f.engine.completeIfIdle().map((e) => e.type)).toEqual(deferCompletion ? ["simulation.completed"] : []);
    }
  });

  it("a route much longer than all the others does not trip the endless-loop guard", () => {
    // 200 orders at one node are 200 transitions at one instant; the guard's
    // limit was computed from v1's two stops when the engine was created.
    const f = fixture();
    const many = Array.from({ length: 200 }, (_, k) => ({ ...order(`m${String(k).padStart(3, "0")}`), nodeId: "C" }));
    for (const o of many) f.engine.registerOrder(o.id);
    const { route } = dispatchPlan(f, {
      waiting: many.map((o) => o.id),
      orders: [...ORDERS, ...many],
      vehicles: [vehicle("v1"), vehicle("v2", 1000)],
    });
    expect(f.engine.dispatchVehicle({ expectedSimTime: 0, route }).ok).toBe(true);
    f.engine.advanceTo(50);
    expect(f.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 13 });
    expect(f.engine.getState().deliveries).toHaveLength(202);
  });

  it("refuses anything inconsistent and changes nothing", () => {
    const f = fixture(2);
    const good = dispatchPlan(f, { waiting: ["C", "Q"] }).route;
    const refusal = (route: ExpandedRoute, reason: string, expectedSimTime = 2): void => {
      const before = everything(f.engine);
      expect(f.engine.dispatchVehicle({ expectedSimTime, route })).toMatchObject({ ok: false, reason });
      expect(everything(f.engine)).toBe(before);
    };
    const withOrder = (orderId: string): ExpandedRoute => ({
      ...good,
      legs: good.legs.map((l, i) => (i === 0 ? { ...l, arrivalOrderId: orderId } : l)),
    });

    refusal(good, "STALE_SIM_TIME", 1);
    refusal({ ...good, vehicleId: "v9" }, "UNKNOWN_VEHICLE");
    refusal({ ...good, vehicleId: "v1" }, "VEHICLE_ALREADY_ROUTED");
    refusal({ ...good, routeId: "route-v1" }, "INVALID_ROUTE");
    refusal({ ...good, routeId: "" }, "INVALID_ROUTE");
    refusal({ ...good, version: 2 }, "INVALID_ROUTE");
    refusal({ ...good, depotNodeId: "A" }, "INVALID_ROUTE");
    refusal({ ...good, legs: good.legs.slice(0, -1) }, "INVALID_ROUTE");
    refusal({ ...good, legs: good.legs.slice(1) }, "INVALID_ROUTE");
    refusal({ ...good, legs: [] }, "INVALID_ROUTE");
    // Well formed, but a drive that serves nobody.
    const loop = { ...(good.legs[0] as (typeof good.legs)[number]), kind: "stop_to_depot" as const, toNodeId: "D", arrivalOrderId: null, arrivalSequenceNo: null };
    refusal({ ...good, legs: [{ ...loop, edgeIds: ["D-A", "A-D"], duration: 8 }] }, "INVALID_ROUTE");
    refusal({ ...good, legs: [{ ...loop, edgeIds: [], duration: 0 }] }, "INVALID_ROUTE");
    expect(good.legs.map((l) => l.arrivalOrderId)).toEqual(["Q", "C", null]);
    refusal(withOrder("C"), "INVALID_ROUTE"); // C twice
    refusal(withOrder("Z"), "UNKNOWN_ORDER");
    refusal(withOrder("A"), "ORDER_ASSIGNED_ELSEWHERE");
    f.engine.cancelOrder("P");
    refusal(withOrder("P"), "ORDER_CANCELLED");

    const first = good.legs[0]?.edgeIds[0] ?? "";
    f.graph.closeEdge(first);
    refusal(good, "INVALID_ROUTE");
    f.graph.reopenEdge(first);
    expect(f.engine.dispatchVehicle({ expectedSimTime: 2, route: good }).ok).toBe(true);
    refusal({ ...good, routeId: "route-again" }, "VEHICLE_ALREADY_ROUTED");
  });

  it("refuses before the start and after completion", () => {
    const f = fixture();
    const route = dispatchPlan(f, { waiting: ["C"] }).route;
    const idle = new SimulationEngine({
      graph: f.graph, depot: { id: "d1", name: "Depot", nodeId: "D" }, routes: [ROUTE], orders: ORDERS, vehicles: VEHICLES,
    });
    expect(idle.dispatchVehicle({ expectedSimTime: 0, route })).toMatchObject({ ok: false, reason: "NOT_RUNNING" });
    f.engine.advanceTo(50);
    expect(f.engine.dispatchVehicle({ expectedSimTime: 13, route })).toMatchObject({ ok: false, reason: "NOT_RUNNING" });
  });

  it("a deferred breakdown of the last vehicle leaves room for a replacement; completeIfIdle ends it otherwise", () => {
    for (const replace of [true, false]) {
      const f = fixture(5);
      const snapshot = f.engine.getRouteProgressSnapshot();
      const stopped = f.engine.breakDownVehicle({
        vehicleId: "v1",
        expectedSimTime: 5,
        expectedRoute: snapshot.routes[0] as ExpandedRoute,
        expectedVehicleState: snapshot.vehicleStates[0] as (typeof snapshot.vehicleStates)[number],
        deferCompletion: true,
      });
      expect(stopped).toMatchObject({ ok: true, releasedOrderIds: ["B"] });
      expect(stopped.ok && stopped.events.map((e) => e.type)).toEqual(["vehicle.broken_down"]);
      expect(f.engine.getState().status).toBe("running");

      if (replace) {
        const { route } = dispatchPlan(f, { waiting: ["B"] });
        expect(f.engine.dispatchVehicle({ expectedSimTime: 5, route }).ok).toBe(true);
        expect(f.engine.completeIfIdle()).toEqual([]);
        f.engine.advanceTo(50);
        // D-C-B = 6: delivered at 11, home at 17.
        expect(f.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 17 });
        expect(f.engine.getState().deliveries.map((d) => d.orderId)).toEqual(["A", "B"]);
      } else {
        expect(f.engine.completeIfIdle().map((e) => e.type)).toEqual(["simulation.completed"]);
        expect(f.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 5 });
        expect(f.engine.completeIfIdle()).toEqual([]);
      }
    }
  });

  it("ROUTE_STRUCTURE: a stop must be at its order's node", () => {
    const f = fixture(2);
    expect(violations(f)).toEqual([]);
    const moved = ORDERS.map((o) => (o.id === "B" ? { ...o, nodeId: "C" } : o));
    expect(violations(f, moved)).toEqual(["ROUTE_STRUCTURE/v1: Route route-v1 serves order B at B, but it is at C"]);
  });
});
