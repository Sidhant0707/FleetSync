import { describe, expect, it } from "vitest";

import {
  OperationalEventOrchestrator,
  type OrchestratedEventResult,
  type RepairReport,
  type ReserveVehiclePolicy,
} from "./eventOrchestrator.js";
import { checkFleetInvariants, type FleetInvariantViolation } from "./fleetInvariants.js";
import type { OperationalEvent } from "./operationalEvents.js";
import { RoadGraph } from "./RoadGraph.js";
import { SimulationEngine } from "./simulation.js";
import type { Order, Route, Vehicle } from "./types.js";

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

/**
 * Both directions: D-A 4, A-B 3, B-C 2, C-D 4, D-P 4, P-Q 2, Q-D 3, Q-C 2.
 *
 * v1 serves A, B: at A t=4, at B t=7, home (through C) t=13.
 * v2 serves P:    at P t=4, home t=8.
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

const vehicle = (id: string, capacity = 10): Vehicle => ({ id, label: id, capacity, depotId: "d1", status: "idle" });
const order = (id: string): Order => ({ id, nodeId: id, demand: 1, status: "pending" });

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  return {
    id: `route-${vehicleId}`,
    vehicleId,
    version: 1,
    stops: orderIds.map((orderId, index) => ({ orderId, sequenceNo: index + 1 })),
  };
}

interface Harness {
  readonly engine: SimulationEngine;
  readonly graph: RoadGraph;
  readonly orchestrator: OperationalEventOrchestrator;
  readonly vehicles: readonly Vehicle[];
  readonly between: FleetInvariantViolation[];
}

interface Options {
  readonly vehicles?: readonly Vehicle[];
  readonly routes?: readonly Route[];
  readonly orders?: readonly Order[];
  readonly reserve?: ReserveVehiclePolicy;
  readonly product?: boolean;
}

function harness(options: Options = {}): Harness {
  const graph = buildGraph();
  const orders = options.orders ?? ["A", "B", "P"].map(order);
  const vehicles = options.vehicles ?? [vehicle("v1"), vehicle("v2")];
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: options.routes ?? [route("v1", "A", "B"), route("v2", "P")],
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
    ...(options.reserve === undefined ? {} : { reserveVehicles: options.reserve }),
    // The product policies as of M10, without next trips (M11).
    ...(options.product === true
      ? { unreachablePolicy: "reassign" as const, reserveVehicles: "dispatch" as const }
      : {}),
  });
  const h: Harness = { engine, graph, orchestrator, vehicles, between: [] };
  // Each of these starts a transaction: the state before it must be consistent.
  for (const name of ["replaceCommittedPlan", "releaseOrder", "dispatchVehicle"] as const) {
    const original = engine[name].bind(engine) as (request: never) => unknown;
    (engine as unknown as Record<string, unknown>)[name] = (request: never) => {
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
    brokenDownVehicleIds: new Set(
      h.orchestrator.getVehicles().filter((v) => v.status === "broken_down").map((v) => v.id),
    ),
  }).violations;
}

let counter = 0;
const id = (): string => `no-${String(++counter)}`;
const created = (orderId: string, nodeId: string, t: number, demand = 1): OperationalEvent => ({
  id: id(), type: "order_created", effectiveTime: t, orderId, nodeId, demand,
});
const breakdown = (vehicleId: string, t: number): OperationalEvent => ({ id: id(), type: "vehicle_broken_down", effectiveTime: t, vehicleId });
const close = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "road_closed", effectiveTime: t, edgeId });
const reopen = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "road_reopened", effectiveTime: t, edgeId });
const slow = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "travel_time_changed", effectiveTime: t, edgeId, multiplier: 1.5 });
const cancel = (orderId: string, t: number): OperationalEvent => ({ id: id(), type: "order_cancelled", effectiveTime: t, orderId });

type NewOrderReport = Extract<RepairReport, { status: "new_order" }>;
function placed(result: OrchestratedEventResult): NewOrderReport {
  if (result.repair === null || result.repair.status !== "new_order") {
    throw new Error(`no new-order report: ${JSON.stringify(result)}`);
  }
  expect(result.repair.invariants.violations).toEqual([]);
  return result.repair;
}

function runChecked(h: Harness, until = 60): void {
  for (let t = h.engine.getState().simTime + 0.5; t <= until; t += 0.5) {
    h.engine.advanceTo(t);
    expect(check(h), `t=${String(t)}`).toEqual([]);
    if (h.engine.getState().status === "completed") return;
  }
}

const deliveries = (h: Harness): [string, string, number][] =>
  h.engine.getState().deliveries.map((d) => [d.orderId, d.vehicleId, d.deliveredAtSimTime]);
const statusOf = (h: Harness, orderId: string) => h.orchestrator.getOrders().find((o) => o.id === orderId)?.status;

/** Both vehicles are full, so a new order fits nobody on the road. */
const FULL = [vehicle("v1", 2), vehicle("v2", 1)];

// ---------------------------------------------------------------------------
// insertion into routes on the road
// ---------------------------------------------------------------------------

describe("orchestrator new orders (M10): insertion", () => {
  it("puts a new order at the cheapest place on a vehicle already on the road", () => {
    const h = harness();
    // At C: on v1's way home from B (+0); on v2 it would cost 4 + 4 - 4 = +4.
    const report = placed(h.orchestrator.handle(created("N", "C", 1)));
    expect(report.newOrder).toEqual({ orderId: "N", kind: "assigned", vehicleId: "v1", dispatched: false });
    expect(report.assignments).toEqual([
      { orderId: "N", kind: "inserted", mode: "C", vehicleId: "v1", routeId: "route-v1", fromVersion: 1, toVersion: 2, delta: 0 },
    ]);
    expect(report.unassignedOrders).toEqual([]);
    expect(statusOf(h, "N")).toBe("assigned");
    expect(h.between).toEqual([]);
    runChecked(h);
    expect(deliveries(h)).toEqual([["A", "v1", 4], ["P", "v2", 4], ["B", "v1", 7], ["N", "v1", 9]]);
    expect(statusOf(h, "N")).toBe("delivered");
  });

  it("waits when nobody has room, and takes the first chance later", () => {
    const h = harness({ vehicles: FULL });
    expect(placed(h.orchestrator.handle(created("N", "C", 1)))).toMatchObject({
      newOrder: { orderId: "N", kind: "waiting" },
      assignments: [{ orderId: "N", kind: "still_unassigned" }],
      unassignedOrders: ["N"],
    });
    expect(statusOf(h, "N")).toBe("pending");
    expect(h.orchestrator.handle(cancel("B", 2)).repair).toMatchObject({
      assignments: [{ orderId: "N", kind: "inserted", vehicleId: "v1" }],
      unassignedOrders: [],
      invariants: { violations: [] },
    });
    runChecked(h);
    expect(deliveries(h).map(([o]) => o)).toEqual(["A", "P", "N"]);
  });

  it("an order larger than any vehicle waits for good and harms nobody", () => {
    const h = harness({ reserve: "dispatch", vehicles: [vehicle("v1"), vehicle("v2"), vehicle("v3")] });
    expect(placed(h.orchestrator.handle(created("N", "C", 1, 11))).newOrder.kind).toBe("waiting");
    runChecked(h);
    expect(h.engine.getState().status).toBe("completed");
    expect(h.orchestrator.getUnassignedOrders()).toEqual(["N"]);
  });

  it("handles a new order at the depot itself and at the node of another order", () => {
    const h = harness();
    placed(h.orchestrator.handle(created("N", "D", 1)));
    placed(h.orchestrator.handle(created("M", "B", 1)));
    runChecked(h);
    const at = new Map(deliveries(h).map(([o, , t]) => [o, t]));
    expect(at.get("M")).toBe(7);
    expect(at.get("N")).toBe(13); // +0 on both vehicles; the tie goes to v1
  });

  it("several new orders at the same instant are placed one after the other", () => {
    const h = harness();
    for (const [orderId, nodeId] of [["N1", "C"], ["N2", "Q"], ["N3", "C"]] as const) {
      expect(placed(h.orchestrator.handle(created(orderId, nodeId, 1))).newOrder.kind).toBe("assigned");
    }
    expect(h.between).toEqual([]);
    runChecked(h);
    expect(deliveries(h)).toHaveLength(6);
  });

  it("a new order can be cancelled or left behind by a breakdown like any other", () => {
    const h = harness();
    placed(h.orchestrator.handle(created("N", "C", 1)));
    expect(h.orchestrator.handle(breakdown("v1", 5)).repair).toMatchObject({
      status: "breakdown",
      breakdown: { releasedOrders: ["B", "N"] },
      invariants: { violations: [] },
    });
    const h2 = harness();
    placed(h2.orchestrator.handle(created("N", "C", 1)));
    expect(h2.orchestrator.handle(cancel("N", 2)).repair).toMatchObject({
      cancellation: { kind: "spliced", vehicleId: "v1" },
      invariants: { violations: [] },
    });
    runChecked(h2);
    expect(deliveries(h2).map(([o]) => o)).not.toContain("N");
  });

  it("rejects a reused ID, and cannot place an order after the simulation has ended", () => {
    const h = harness();
    expect(h.orchestrator.handle(created("A", "C", 1))).toMatchObject({
      processing: { status: "rejected", reason: "DUPLICATE_ORDER_ID" }, repair: null,
    });
    expect(h.orchestrator.handle(created("N", "C", 99))).toMatchObject({
      processing: { status: "time_not_reached", reason: "SIMULATION_COMPLETED_BEFORE_EVENT" }, repair: null,
    });
    expect(h.orchestrator.getOrders().map((o) => o.id)).not.toContain("N");
  });

  it("an engine refusal is reported and leaves the pool alone", () => {
    const h = harness({ vehicles: FULL });
    placed(h.orchestrator.handle(created("M", "C", 1)));
    h.engine.registerOrder = () => ({ ok: false, reason: "ORDER_ALREADY_REGISTERED", detail: "refused by the test" });
    expect(placed(h.orchestrator.handle(created("N", "C", 1)))).toMatchObject({
      newOrder: { orderId: "N", kind: "failed", reason: "ORDER_ALREADY_REGISTERED" },
      assignments: [],
      unassignedOrders: ["M"],
    });
  });
});

// ---------------------------------------------------------------------------
// parked vehicles
// ---------------------------------------------------------------------------

describe("orchestrator parked vehicles (M10): reserveVehicles", () => {
  const withReserve = [...FULL, vehicle("v3")];

  it("hold (default) keeps them parked; dispatch sends one when nobody on the road can take the order", () => {
    const held = harness({ vehicles: withReserve });
    expect(placed(held.orchestrator.handle(created("N", "C", 1))).newOrder.kind).toBe("waiting");

    const h = harness({ vehicles: withReserve, reserve: "dispatch" });
    const report = placed(h.orchestrator.handle(created("N", "C", 1)));
    expect(report.newOrder).toEqual({ orderId: "N", kind: "assigned", vehicleId: "v3", dispatched: true });
    expect(report.assignments).toEqual([{ orderId: "N", kind: "dispatched", vehicleId: "v3", routeId: "route-v3" }]);
    expect(report.simulationEvents.map((e) => e.type)).toEqual(["vehicle.dispatched", "vehicle.departed", "vehicle.edge_entered"]);
    expect(report.unassignedOrders).toEqual([]);
    expect(h.between).toEqual([]);
    runChecked(h);
    expect(deliveries(h)).toContainEqual(["N", "v3", 5]);
  });

  it("vehicles on the road come first: cheaper, though a parked one could be there sooner", () => {
    // N at P, v2 full. v1 after B: B-C-Q-P-D = 10 instead of 6, so +4, there at
    // t=13. v3 alone: D-P-D = 8, there at t=5. An extra stop never costs more
    // than a separate trip, because going through the depot is always an option.
    const h = harness({ vehicles: [vehicle("v1"), vehicle("v2", 1), vehicle("v3")], reserve: "dispatch" });
    expect(placed(h.orchestrator.handle(created("N", "P", 1)))).toMatchObject({
      newOrder: { kind: "assigned", vehicleId: "v1", dispatched: false },
      assignments: [{ kind: "inserted", delta: 4 }],
    });
    expect(h.engine.getRouteProgressSnapshot().routes).toHaveLength(2);
    runChecked(h);
    expect(deliveries(h)).toContainEqual(["N", "v1", 13]);
  });

  it("once out, it takes further orders like any vehicle on the road", () => {
    const h = harness({ vehicles: withReserve, reserve: "dispatch" });
    placed(h.orchestrator.handle(created("N1", "C", 1)));
    // v3 is on D-C, the final edge into C: C-Q-D instead of C-D costs +1.
    expect(placed(h.orchestrator.handle(created("N2", "Q", 1))).assignments).toMatchObject([
      { orderId: "N2", kind: "inserted", vehicleId: "v3", delta: 1 },
    ]);
    runChecked(h);
    expect(deliveries(h).slice(-2)).toEqual([["B", "v1", 7], ["N2", "v3", 7]]);
  });

  it("plans everything that waits together, and uses a second vehicle for the rest", () => {
    // C, Q and A2 start unassigned; each parked vehicle takes two.
    const orders = [...["A", "B", "P"].map(order), { ...order("C") }, { ...order("Q") }, { ...order("A2"), nodeId: "A" }];
    const h = harness({ orders, vehicles: [...FULL, vehicle("v3", 2), vehicle("v4", 2)], reserve: "dispatch" });
    const report = h.orchestrator.handle(slow("B-A", 0.5)).repair;
    if (report?.status !== "completed") throw new Error("expected a completed report");
    // In ascending ID: A2 and C go with v3, Q with v4.
    expect(report.assignments.map((a) => (a.kind === "dispatched" ? [a.orderId, a.vehicleId] : [a.kind]))).toEqual([
      ["A2", "v3"], ["C", "v3"], ["Q", "v4"],
    ]);
    expect(report.invariants.violations).toEqual([]);
    expect(h.between).toEqual([]);
    runChecked(h);
    expect(deliveries(h)).toHaveLength(6);
  });

  it("replaces a broken-down vehicle, even when it was the last one on the road", () => {
    const h = harness({
      vehicles: [vehicle("v1"), vehicle("v2")],
      routes: [route("v1", "A", "B")],
      orders: ["A", "B"].map(order),
      product: true,
    });
    const report = h.orchestrator.handle(breakdown("v1", 5)).repair;
    expect(report).toMatchObject({
      status: "breakdown",
      breakdown: { kind: "stopped", releasedOrders: ["B"] },
      assignments: [{ orderId: "B", kind: "released" }, { orderId: "B", kind: "dispatched", vehicleId: "v2" }],
      unassignedOrders: [],
      invariants: { violations: [] },
    });
    expect(report?.status === "breakdown" && report.simulationEvents.map((e) => e.type)).toEqual([
      "vehicle.broken_down", "vehicle.dispatched", "vehicle.departed", "vehicle.edge_entered",
    ]);
    runChecked(h);
    expect(deliveries(h)).toEqual([["A", "v1", 4], ["B", "v2", 11]]);
    expect(h.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 17 });
  });

  it("product policies: an order cut off from everyone goes to a parked vehicle once a road reopens", () => {
    // Every road into C closes while v1 drives A-B (B at t=7). C is released,
    // v1 goes home B-A-D (t=14). At t=13 it is on its last road and cannot be
    // changed any more, so v3 takes C: D-C, there at t=17.
    const h = harness({
      orders: ["A", "B", "C", "P"].map(order),
      routes: [route("v1", "A", "B", "C"), route("v2", "P")],
      vehicles: [vehicle("v1", 3), vehicle("v2", 1), vehicle("v3")],
      product: true,
    });
    for (const edgeId of ["D-C", "Q-C", "B-C"]) h.orchestrator.handle(close(edgeId, 5));
    expect(h.orchestrator.getUnassignedOrders()).toEqual(["C"]);
    expect(h.engine.getRouteProgressSnapshot().routes).toHaveLength(2);
    expect(h.orchestrator.handle(reopen("D-C", 13)).repair).toMatchObject({
      assignments: [{ orderId: "C", kind: "dispatched", vehicleId: "v3" }],
      unassignedOrders: [],
      invariants: { violations: [] },
    });
    expect(h.between).toEqual([]);
    runChecked(h);
    expect(deliveries(h)).toContainEqual(["C", "v3", 17]);
  });

  it("never sends out a vehicle that broke down at the depot, or one that is already home", () => {
    const h = harness({ vehicles: withReserve, reserve: "dispatch" });
    h.orchestrator.handle(breakdown("v3", 1));
    expect(placed(h.orchestrator.handle(created("N", "C", 2))).newOrder.kind).toBe("waiting");
    // v2 is home since t=8, with its capacity used up by P; v1 is still out.
    expect(placed(h.orchestrator.handle(created("M", "Q", 9))).newOrder.kind).toBe("waiting");
    expect(h.engine.getRouteProgressSnapshot().routes.map((r) => r.vehicleId)).toEqual(["v1", "v2"]);
  });

  it("a dispatched vehicle that is back home stays there, even with room left (M8, Q3)", () => {
    const h = harness({ vehicles: withReserve, reserve: "dispatch" });
    placed(h.orchestrator.handle(created("N", "C", 1))); // v3: D-C-D, home at t=9
    expect(placed(h.orchestrator.handle(created("M", "Q", 10))).newOrder.kind).toBe("waiting");
    expect(h.engine.getState().vehicles[2]).toMatchObject({ vehicleId: "v3", phase: "completed", completedAtSimTime: 9 });
  });

  it("an order without any way in waits, and is dispatched when a road reopens", () => {
    const h = harness({ vehicles: withReserve, reserve: "dispatch" });
    for (const edgeId of ["B-C", "D-C", "Q-C"]) h.orchestrator.handle(close(edgeId, 1));
    expect(placed(h.orchestrator.handle(created("N", "C", 1))).newOrder.kind).toBe("waiting");
    expect(h.orchestrator.handle(reopen("Q-C", 2)).repair).toMatchObject({
      assignments: [{ orderId: "N", kind: "dispatched", vehicleId: "v3" }],
      unassignedOrders: [],
      invariants: { violations: [] },
    });
    runChecked(h);
    expect(deliveries(h)).toContainEqual(["N", "v3", 7]); // D-Q-C = 5
  });

  it("a refused dispatch changes nothing; the order waits for the next event", () => {
    const h = harness({ vehicles: withReserve, reserve: "dispatch" });
    const original = h.engine.dispatchVehicle.bind(h.engine);
    let refusals = 1;
    h.engine.dispatchVehicle = (request) =>
      refusals-- > 0 ? { ok: false, reason: "INVALID_ROUTE", detail: "refused by the test" } : original(request);
    expect(placed(h.orchestrator.handle(created("N", "C", 1)))).toMatchObject({
      newOrder: { kind: "waiting" },
      assignments: [{ orderId: "N", kind: "insert_failed", reason: "INVALID_ROUTE" }],
      unassignedOrders: ["N"],
    });
    expect(h.engine.getRouteProgressSnapshot().routes).toHaveLength(2);
    // The next event is a new order too large for anybody: N goes, M waits, and
    // the report does not confuse the two.
    expect(placed(h.orchestrator.handle(created("M", "Q", 2, 99)))).toMatchObject({
      newOrder: { orderId: "M", kind: "waiting" },
      assignments: [{ orderId: "N", kind: "dispatched", vehicleId: "v3" }, { orderId: "M", kind: "still_unassigned" }],
      unassignedOrders: ["M"],
    });
    runChecked(h);
  });

  it("an order at the depot itself is served by a parked vehicle at once, without driving", () => {
    const h = harness({ vehicles: withReserve, reserve: "dispatch" });
    expect(placed(h.orchestrator.handle(created("N", "D", 1))).simulationEvents.map((e) => e.type)).toEqual([
      "vehicle.dispatched", "vehicle.departed", "order.served", "vehicle.departed", "vehicle.route_completed",
    ]);
    expect(deliveries(h)).toContainEqual(["N", "v3", 1]);
    expect(h.engine.getState().vehicles[2]).toMatchObject({ phase: "completed", totalTravelTime: 0 });
    runChecked(h);
  });

  it("a trip that ends at once does not end the simulation before the other vehicles are sent", () => {
    // v1 breaks down as the last vehicle on the road. v2 serves the depot order
    // and is home at the same instant; v3 must still get B.
    const h = harness({
      vehicles: [vehicle("v1"), vehicle("v2", 1), vehicle("v3", 1)],
      routes: [route("v1", "A", "B")],
      orders: [order("A"), order("B"), { ...order("0"), nodeId: "D" }],
      reserve: "dispatch",
    });
    expect(h.orchestrator.handle(breakdown("v1", 5)).repair).toMatchObject({
      assignments: [
        { orderId: "B", kind: "released" },
        { orderId: "0", kind: "dispatched", vehicleId: "v2" },
        { orderId: "B", kind: "dispatched", vehicleId: "v3" },
      ],
      unassignedOrders: [],
      invariants: { violations: [] },
    });
    expect(h.engine.getState().status).toBe("running");
    runChecked(h);
    expect(deliveries(h)).toEqual([["A", "v1", 4], ["0", "v2", 5], ["B", "v3", 11]]);
    expect(h.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 17 });
  });

  it("the simulation ends once, right after the pass, when that trip was all there was", () => {
    const h = harness({
      vehicles: [vehicle("v1"), vehicle("v2", 1)],
      routes: [route("v1", "A")],
      orders: [order("A"), { ...order("0"), nodeId: "D" }],
      reserve: "dispatch",
    });
    const report = h.orchestrator.handle(breakdown("v1", 5)).repair;
    expect(report?.status === "breakdown" && report.simulationEvents.map((e) => e.type)).toEqual([
      "vehicle.broken_down", "vehicle.dispatched", "vehicle.departed", "order.served", "vehicle.departed",
      "vehicle.route_completed", "simulation.completed",
    ]);
    expect(h.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 5 });
  });

  it("an order at the very instant the last vehicle gets home comes too late", () => {
    const h = harness({ vehicles: withReserve, reserve: "dispatch" });
    const report = placed(h.orchestrator.handle(created("N", "C", 13)));
    expect(report).toMatchObject({
      newOrder: { orderId: "N", kind: "waiting" },
      assignments: [{ orderId: "N", kind: "still_unassigned" }],
      unassignedOrders: ["N"],
    });
    expect(report.simulationEvents).toEqual([]);
    expect(h.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 13 });
  });

  it("a dispatched vehicle can break down in turn", () => {
    const h = harness({ vehicles: [...withReserve, vehicle("v4")], reserve: "dispatch" });
    placed(h.orchestrator.handle(created("N", "C", 1)));
    expect(h.orchestrator.handle(breakdown("v3", 3)).repair).toMatchObject({
      breakdown: { kind: "stopped", edgeId: "D-C", releasedOrders: ["N"] },
      assignments: [{ kind: "released" }, { orderId: "N", kind: "dispatched", vehicleId: "v4" }],
      invariants: { violations: [] },
    });
    runChecked(h);
    expect(deliveries(h)).toContainEqual(["N", "v4", 7]);
  });
});
