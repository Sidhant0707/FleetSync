import { describe, expect, it } from "vitest";

import {
  OperationalEventOrchestrator,
  PRODUCT_POLICIES,
  type HomeVehiclePolicy,
  type OrchestratedEventResult,
  type RepairReport,
  type ReserveVehiclePolicy,
  type UnreachablePolicy,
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
const order = (id: string, nodeId = id, demand = 1): Order => ({ id, nodeId, demand, status: "pending" });
const route = (vehicleId: string, ...orderIds: readonly string[]): Route => ({
  id: `route-${vehicleId}`,
  vehicleId,
  version: 1,
  stops: orderIds.map((orderId, index) => ({ orderId, sequenceNo: index + 1 })),
});

interface Options {
  readonly vehicles?: readonly Vehicle[];
  readonly routes?: readonly Route[];
  readonly orders?: readonly Order[];
  readonly unreachable?: UnreachablePolicy;
  readonly reserve?: ReserveVehiclePolicy;
  readonly home?: HomeVehiclePolicy;
  readonly service?: number;
}

interface Harness {
  readonly engine: SimulationEngine;
  readonly graph: RoadGraph;
  readonly orchestrator: OperationalEventOrchestrator;
  readonly vehicles: readonly Vehicle[];
  readonly between: FleetInvariantViolation[];
}

/** Both vehicles are full from the start. */
const FULL = [vehicle("v1", 2), vehicle("v2", 1)];

function harness(options: Options = {}): Harness {
  const graph = buildGraph();
  const orders = options.orders ?? ["A", "B", "P"].map((id) => order(id));
  const vehicles = options.vehicles ?? [vehicle("v1"), vehicle("v2")];
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: options.routes ?? [route("v1", "A", "B"), route("v2", "P")],
    orders,
    vehicles,
    closedEdgePolicy: "block",
    serviceTimePerStop: options.service ?? 0,
  });
  engine.start();
  const orchestrator = new OperationalEventOrchestrator({
    engine,
    graph,
    orders,
    vehicles,
    unreachablePolicy: options.unreachable ?? "reassign",
    reserveVehicles: options.reserve ?? "hold",
    homeVehicles: options.home ?? "stay",
  });
  const h: Harness = { engine, graph, orchestrator, vehicles, between: [] };
  // Each of these starts a transaction: the state before it must be consistent.
  for (const name of ["replaceCommittedPlan", "releaseOrder", "dispatchVehicle", "returnToService"] as const) {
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
const id = (): string => `rt-${String(++counter)}`;
const available = (vehicleId: string, t: number): OperationalEvent => ({ id: id(), type: "vehicle_available", effectiveTime: t, vehicleId });
const breakdown = (vehicleId: string, t: number): OperationalEvent => ({ id: id(), type: "vehicle_broken_down", effectiveTime: t, vehicleId });
const created = (orderId: string, nodeId: string, t: number, demand = 1): OperationalEvent => ({
  id: id(), type: "order_created", effectiveTime: t, orderId, nodeId, demand,
});
const cancel = (orderId: string, t: number): OperationalEvent => ({ id: id(), type: "order_cancelled", effectiveTime: t, orderId });
const close = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "road_closed", effectiveTime: t, edgeId });
const slow = (edgeId: string, t: number, multiplier = 1.5): OperationalEvent => ({ id: id(), type: "travel_time_changed", effectiveTime: t, edgeId, multiplier });
const reopen = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "road_reopened", effectiveTime: t, edgeId });

type ReturnReport = Extract<RepairReport, { status: "vehicle_return" }>;
function returned(result: OrchestratedEventResult): ReturnReport {
  if (result.repair === null || result.repair.status !== "vehicle_return") {
    throw new Error(`no return report: ${JSON.stringify(result)}`);
  }
  expect(result.repair.invariants.violations).toEqual([]);
  expect(result.delayedReturns).toEqual([]);
  return result.repair;
}

/** Steps through the rest with the orchestrator, checking every half unit. */
function runToEnd(h: Harness): void {
  h.orchestrator.close();
  for (let t = h.engine.getState().simTime; t <= 200; t += 0.5) {
    h.orchestrator.advanceTo(t);
    expect(check(h), `t=${String(t)}`).toEqual([]);
    if (h.engine.getState().status === "completed") break;
  }
  expect(h.engine.getState().status).toBe("completed");
  expect(h.between).toEqual([]);
}

const deliveries = (h: Harness): [string, string, number][] =>
  h.engine.getState().deliveries.map((d) => [d.orderId, d.vehicleId, d.deliveredAtSimTime]);

// ---------------------------------------------------------------------------
// vehicle_available
// ---------------------------------------------------------------------------

describe("orchestrator vehicle_available (M11)", () => {
  it("the vehicle continues where it stood and takes back what nobody else could take", () => {
    const h = harness({ vehicles: FULL });
    expect(h.orchestrator.handle(breakdown("v1", 5)).repair).toMatchObject({ unassignedOrders: ["B"] });
    expect(h.orchestrator.getVehicles()[0]?.status).toBe("broken_down");
    const report = returned(h.orchestrator.handle(available("v1", 7)));
    expect(report).toMatchObject({
      vehicleReturn: { vehicleId: "v1", kind: "resumed", routeId: "route-v1", fromVersion: 1, toVersion: 2, edgeId: "A-B", nodeId: null, takenOrders: ["B"] },
      assignments: [{ orderId: "B", kind: "taken_on_return", vehicleId: "v1", routeId: "route-v1" }],
      unassignedOrders: [],
    });
    expect(report.simulationEvents.map((e) => e.type)).toEqual(["vehicle.available"]);
    expect(h.orchestrator.getVehicles()[0]?.status).toBe("idle");
    runToEnd(h);
    expect(deliveries(h)).toEqual([["A", "v1", 4], ["P", "v2", 4], ["B", "v1", 9]]); // 2 of A-B were left
  });

  it("comes back empty if its orders were taken; it is then a normal vehicle again", () => {
    const h = harness({ vehicles: [vehicle("v1"), vehicle("v2")] });
    expect(h.orchestrator.handle(breakdown("v1", 1)).repair).toMatchObject({
      assignments: [{ kind: "released" }, { kind: "released" }, { orderId: "A", kind: "inserted", vehicleId: "v2" }, { orderId: "B", kind: "inserted", vehicleId: "v2" }],
    });
    expect(returned(h.orchestrator.handle(available("v1", 2)))).toMatchObject({
      vehicleReturn: { kind: "resumed", takenOrders: [] }, assignments: [], unassignedOrders: [],
    });
    // It is on D-A until t=5, then drives back; an order at A costs nothing extra.
    expect(h.orchestrator.handle(created("N", "A", 3)).repair).toMatchObject({
      newOrder: { kind: "assigned", vehicleId: "v1", dispatched: false }, assignments: [{ kind: "inserted", delta: 0 }],
    });
    runToEnd(h);
    expect(deliveries(h)).toContainEqual(["N", "v1", 5]);
  });

  it("vehicles on the road still come first at that instant", () => {
    // B waits because v2 is full; cancelling P frees v2, which then takes B.
    const h = harness({ vehicles: FULL });
    h.orchestrator.handle(breakdown("v1", 1));
    expect(h.orchestrator.getUnassignedOrders()).toEqual(["A", "B"]);
    expect(h.orchestrator.handle(cancel("P", 2)).repair).toMatchObject({ assignments: [{ orderId: "A", kind: "inserted", vehicleId: "v2" }, { orderId: "B", kind: "still_unassigned" }] });
    expect(returned(h.orchestrator.handle(available("v1", 2))).vehicleReturn).toMatchObject({ takenOrders: ["B"] });
    runToEnd(h);
  });

  it("without an open way home it stays out of service, and returns when a road reopens", () => {
    const h = harness({ vehicles: FULL });
    h.orchestrator.handle(breakdown("v1", 5));
    for (const edgeId of ["B-A", "B-C"]) h.orchestrator.handle(close(edgeId, 5));
    const stuck = returned(h.orchestrator.handle(available("v1", 6)));
    expect(stuck).toMatchObject({ vehicleReturn: { vehicleId: "v1", kind: "waiting_for_road", nodeId: "B" }, unassignedOrders: ["B"] });
    expect(h.orchestrator.getVehicles()[0]?.status).toBe("broken_down");
    // Any later event retries it, and says so.
    const later = h.orchestrator.handle(slow("P-Q", 6));
    expect(later.delayedReturns).toEqual([{ vehicleId: "v1", kind: "waiting_for_road", nodeId: "B" }]);
    const reopened = h.orchestrator.handle(reopen("B-C", 7));
    expect(reopened.delayedReturns).toMatchObject([{ vehicleId: "v1", kind: "resumed", takenOrders: ["B"] }]);
    expect(reopened.repair).toMatchObject({ status: "completed", invariants: { violations: [] }, unassignedOrders: [] });
    expect(h.orchestrator.handle(slow("P-Q", 7, 2)).delayedReturns).toEqual([]);
    runToEnd(h);
    expect(deliveries(h)).toContainEqual(["B", "v1", 9]);
  });

  it("breaks down again before it could get away", () => {
    const h = harness({ vehicles: FULL });
    h.orchestrator.handle(breakdown("v1", 5));
    for (const edgeId of ["B-A", "B-C"]) h.orchestrator.handle(close(edgeId, 5));
    h.orchestrator.handle(available("v1", 6));
    expect(h.orchestrator.handle(breakdown("v1", 6)).repair).toMatchObject({
      status: "breakdown", breakdown: { kind: "not_active", reason: "NOT_BACK_YET", releasedOrders: [] }, invariants: { violations: [] },
    });
    const reopened = h.orchestrator.handle(reopen("B-C", 7));
    expect(reopened.delayedReturns).toEqual([]);
    expect(h.engine.getRouteProgressSnapshot().vehicleStates[0]?.phase).toBe("broken_down");
    expect(returned(h.orchestrator.handle(available("v1", 7))).vehicleReturn.kind).toBe("resumed");
    runToEnd(h);
  });

  it("a vehicle repaired at the depot is available there, for the policies that send vehicles out", () => {
    const vehicles = [...FULL, vehicle("v3")];
    for (const reserve of ["hold", "dispatch"] as const) {
      const h = harness({ vehicles, reserve });
      h.orchestrator.handle(breakdown("v3", 1));
      expect(h.orchestrator.handle(created("N", "C", 1)).repair).toMatchObject({ newOrder: { kind: "waiting" } });
      expect(returned(h.orchestrator.handle(available("v3", 2)))).toMatchObject({
        vehicleReturn: { vehicleId: "v3", kind: "at_depot", reason: "NO_ROUTE" },
        assignments: [reserve === "hold" ? { orderId: "N", kind: "still_unassigned" } : { orderId: "N", kind: "dispatched", vehicleId: "v3" }],
      });
      runToEnd(h);
    }
    const h = harness({ home: "next_trip", vehicles: FULL });
    h.orchestrator.handle(breakdown("v2", 9)); // home since t=8
    expect(h.orchestrator.handle(created("N", "Q", 9)).repair).toMatchObject({ newOrder: { kind: "waiting" } });
    expect(returned(h.orchestrator.handle(available("v2", 10)))).toMatchObject({
      vehicleReturn: { kind: "at_depot", reason: "ROUTE_COMPLETED" },
      assignments: [{ orderId: "N", kind: "dispatched", vehicleId: "v2", routeId: "route-v2-trip2" }],
    });
    runToEnd(h);
    expect(deliveries(h)).toContainEqual(["N", "v2", 13]);
  });

  it("comes too late at the very instant the simulation ends", () => {
    const h = harness({ vehicles: FULL });
    h.orchestrator.handle(breakdown("v1", 5)); // v2 is the last one, home at 8
    expect(returned(h.orchestrator.handle(available("v1", 8)))).toMatchObject({
      vehicleReturn: { vehicleId: "v1", kind: "too_late" }, unassignedOrders: ["B"], assignments: [{ orderId: "B", kind: "still_unassigned" }],
    });
    expect(h.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 8 });
  });

  it("is a no-op for a vehicle that is not broken down, and rejected for an unknown one", () => {
    const h = harness();
    expect(h.orchestrator.handle(available("v1", 1))).toMatchObject({ processing: { status: "no_op" }, repair: null, departures: [], delayedReturns: [] });
    expect(h.orchestrator.handle(available("v9", 1))).toMatchObject({ processing: { status: "rejected", reason: "UNKNOWN_VEHICLE" } });
  });

  it("an engine refusal is reported; the vehicle is retried at the next event", () => {
    const h = harness({ vehicles: FULL });
    h.orchestrator.handle(breakdown("v1", 5));
    const original = h.engine.returnToService.bind(h.engine);
    let refusals = 1;
    h.engine.returnToService = (request) =>
      refusals-- > 0 ? { ok: false, reason: "INVALID_ROUTE", detail: "refused by the test" } : original(request);
    expect(returned(h.orchestrator.handle(available("v1", 6)))).toMatchObject({
      vehicleReturn: { kind: "failed", reason: "INVALID_ROUTE" }, unassignedOrders: ["B"], assignments: [{ kind: "still_unassigned" }],
    });
    expect(h.orchestrator.handle(slow("P-Q", 6)).delayedReturns).toMatchObject([{ vehicleId: "v1", kind: "resumed", takenOrders: ["B"] }]);
    runToEnd(h);
  });
});

// ---------------------------------------------------------------------------
// next trips
// ---------------------------------------------------------------------------

describe("orchestrator next trips (M11): homeVehicles", () => {
  it("product policies: reassign, dispatch and next trips", () => {
    // M12 added the route limit of the frozen design (8 hours, in minutes).
    expect(PRODUCT_POLICIES).toEqual({
      unreachablePolicy: "reassign",
      reserveVehicles: "dispatch",
      homeVehicles: "next_trip",
      maxRouteDuration: 480,
    });
  });

  it("a waiting order leaves with the first vehicle that gets home, at that very moment", () => {
    const h = harness({ vehicles: FULL, home: "next_trip" });
    expect(h.orchestrator.handle(created("N", "C", 1)).repair).toMatchObject({ newOrder: { kind: "waiting" } });
    const result = h.orchestrator.advanceTo(20); // v2 is home at 8
    expect(result.departures).toEqual([{ orderId: "N", kind: "dispatched", vehicleId: "v2", routeId: "route-v2-trip2" }]);
    expect(result.unassignedOrders).toEqual([]);
    expect(result.simulationEvents.find((e) => e.type === "vehicle.dispatched")).toMatchObject({ simTime: 8, tripNumber: 2, orderIds: ["N"] });
    expect(h.engine.getState()).toMatchObject({ status: "running", simTime: 20 });
    expect(deliveries(h)).toContainEqual(["N", "v2", 12]);
    runToEnd(h);
  });

  it("with stay nothing changes: the order waits for good", () => {
    const h = harness({ vehicles: FULL });
    h.orchestrator.handle(created("N", "C", 1));
    expect(h.orchestrator.advanceTo(20).departures).toEqual([]);
    expect(h.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 13 });
    expect(h.orchestrator.getUnassignedOrders()).toEqual(["N"]);
  });

  it("the same happens on the way to an event, which then sees the vehicle on the road", () => {
    const h = harness({ vehicles: FULL, home: "next_trip" });
    h.orchestrator.handle(created("N", "C", 1));
    // At t=9 v2 is on D-C with N, and full again (capacity 1). M has to wait.
    const result = h.orchestrator.handle(created("M", "C", 9, 1));
    expect(result.departures).toMatchObject([{ orderId: "N", vehicleId: "v2" }]);
    expect(result.processing.simulationEvents.map((e) => e.type)).toContain("vehicle.dispatched");
    expect(result.repair).toMatchObject({ newOrder: { kind: "waiting" }, invariants: { violations: [] } });
    runToEnd(h);
    // v1 is home at 13 and takes M: D-C = 4.
    expect(deliveries(h).slice(-2)).toEqual([["N", "v2", 12], ["M", "v1", 17]]);
  });

  it("an order after everybody is home is served, however late", () => {
    const h = harness({ home: "next_trip" });
    expect(h.orchestrator.handle(created("N", "Q", 100)).repair).toMatchObject({
      newOrder: { kind: "assigned", vehicleId: "v1", dispatched: true },
    });
    runToEnd(h);
    expect(deliveries(h)).toContainEqual(["N", "v1", 103]);
  });

  it("the last vehicle breaks down; its orders wait until it is repaired", () => {
    const h = harness({ home: "next_trip", routes: [route("v1", "A", "B")], vehicles: [vehicle("v1")], orders: [order("A"), order("B")] });
    h.orchestrator.handle(breakdown("v1", 5));
    h.orchestrator.advanceTo(50);
    expect(h.engine.getState().status).toBe("running");
    expect(returned(h.orchestrator.handle(available("v1", 60))).vehicleReturn).toMatchObject({ kind: "resumed", takenOrders: ["B"] });
    runToEnd(h);
    expect(deliveries(h)).toEqual([["A", "v1", 4], ["B", "v1", 62]]);
  });

  it("a home vehicle goes before a parked one, and a parked one before nobody", () => {
    const vehicles = [...FULL, vehicle("v3", 1)];
    const h = harness({ vehicles, home: "next_trip", reserve: "dispatch" });
    expect(h.orchestrator.handle(created("N", "C", 9)).repair).toMatchObject({ newOrder: { vehicleId: "v2", dispatched: true } });
    expect(h.orchestrator.handle(created("M", "C", 9)).repair).toMatchObject({ newOrder: { vehicleId: "v3", dispatched: true } });
    runToEnd(h);
    // The two policies are independent: with "hold" v3 stays where it is.
    const held = harness({ vehicles, home: "next_trip", reserve: "hold" });
    held.orchestrator.handle(created("N", "C", 9));
    expect(held.orchestrator.handle(created("M", "C", 9)).repair).toMatchObject({ newOrder: { kind: "waiting" } });
    runToEnd(held);
    expect(deliveries(held)).toContainEqual(["M", "v1", 17]);
  });

  it("many trips: one vehicle works through a queue", () => {
    const h = harness({ home: "next_trip", vehicles: [vehicle("v1", 1)], routes: [route("v1", "A")], orders: [order("A")] });
    for (const n of ["N1", "N2", "N3"]) h.orchestrator.handle(created(n, "C", 1));
    runToEnd(h); // home at 8, 16, 24, 32
    expect(deliveries(h)).toEqual([["A", "v1", 4], ["N1", "v1", 12], ["N2", "v1", 20], ["N3", "v1", 28]]);
    expect(h.engine.getRouteProgressSnapshot().finishedTrips.map((t) => t.route.routeId)).toEqual(["route-v1", "route-v1-trip2", "route-v1-trip3"]);
    expect(h.engine.getState().completedAtSimTime).toBe(32);
  });

  it("stepping or jumping gives the same history", () => {
    const run = (step: number): string => {
      const h = harness({ home: "next_trip", vehicles: FULL });
      for (const n of ["N1", "N2", "N3"]) h.orchestrator.handle(created(n, "C", 1));
      for (let t = 1 + step; t < 60; t += step) h.orchestrator.advanceTo(t);
      h.orchestrator.advanceTo(60);
      return JSON.stringify([h.engine.getEvents(), h.engine.getState()]);
    };
    expect(run(0.25)).toBe(run(59));
  });

  it("held orders go back to the pool when their vehicle is home, and leave when a road reopens", () => {
    // B is cut off while v1 is on its way: v1 keeps it (keep_with_vehicle).
    const h = harness({ home: "next_trip", unreachable: "keep_with_vehicle", vehicles: FULL });
    for (const edgeId of ["A-B", "C-B"]) h.orchestrator.handle(close(edgeId, 1));
    expect(h.orchestrator.getUnreachableOrders()).toEqual([{ orderId: "B", vehicleId: "v1" }]);
    const report = h.orchestrator.handle(reopen("C-B", 30));
    expect(report.repair).toMatchObject({
      unreachableOrders: [],
      assignments: [{ orderId: "B", kind: "released", fromVehicleId: "v1" }, { orderId: "B", kind: "dispatched" }],
      invariants: { violations: [] },
    });
    runToEnd(h);
    expect(deliveries(h).at(-1)).toEqual(["B", "v1", 36]); // D-C-B = 6
  });

  it("a vehicle leaves for its next trip without the orders it could not deliver, also between events", () => {
    // v1 holds B (cut off) and is home at t=8 (D-A-D). N needs both its places:
    // with B still on board it would carry 3 of 2.
    const h = harness({ home: "next_trip", unreachable: "keep_with_vehicle", vehicles: FULL });
    for (const edgeId of ["A-B", "C-B"]) h.orchestrator.handle(close(edgeId, 1));
    expect(h.orchestrator.handle(created("N", "C", 1, 2)).repair).toMatchObject({ newOrder: { kind: "waiting" }, unreachableOrders: [{ orderId: "B", vehicleId: "v1" }] });
    const result = h.orchestrator.advanceTo(9);
    expect(result.departures).toEqual([
      { orderId: "B", kind: "released", fromVehicleId: "v1" },
      { orderId: "N", kind: "dispatched", vehicleId: "v1", routeId: "route-v1-trip2" },
    ]);
    expect(result.unassignedOrders).toEqual(["B"]);
    expect(h.orchestrator.getUnreachableOrders()).toEqual([]);
    expect(check(h)).toEqual([]);
    runToEnd(h);
  });

  it("a vehicle that breaks down on its second trip and returns", () => {
    const h = harness({ home: "next_trip", vehicles: FULL });
    h.orchestrator.handle(created("N", "C", 9)); // v2 leaves at once, there at 13
    expect(h.orchestrator.handle(breakdown("v2", 10)).repair).toMatchObject({ breakdown: { kind: "stopped", releasedOrders: ["N"] }, unassignedOrders: ["N"] });
    expect(returned(h.orchestrator.handle(available("v2", 12))).vehicleReturn).toMatchObject({ routeId: "route-v2-trip2", takenOrders: ["N"] });
    runToEnd(h);
    expect(deliveries(h)).toContainEqual(["N", "v2", 15]);
  });

  it("an order no vehicle can carry waits for ever and holds nothing up", () => {
    const h = harness({ home: "next_trip" });
    h.orchestrator.handle(created("N", "C", 1, 99));
    h.orchestrator.advanceTo(40);
    expect(h.orchestrator.getUnassignedOrders()).toEqual(["N"]);
    expect(h.orchestrator.close().map((e) => e.type)).toEqual(["simulation.completed"]);
    expect(h.orchestrator.handle(created("M", "C", 41))).toMatchObject({ processing: { status: "time_not_reached" }, repair: null });
  });

  it("after close, an order nobody can carry does not keep the simulation alive", () => {
    const h = harness({ home: "next_trip" });
    h.orchestrator.handle(created("N", "C", 1, 99));
    expect(h.orchestrator.close()).toEqual([]); // both are on the road
    expect(h.orchestrator.advanceTo(100).simulationEvents.at(-1)?.type).toBe("simulation.completed");
    expect(h.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 13 });
  });

  it("after close, vehicles may still leave again until nobody is on the road", () => {
    const h = harness({ home: "next_trip", vehicles: FULL });
    for (const n of ["N1", "N2"]) h.orchestrator.handle(created(n, "C", 1));
    h.orchestrator.close();
    const { departures } = h.orchestrator.advanceTo(100);
    // v2 (capacity 1) takes N1 at 8; v1 is home at 13 and takes N2.
    expect(departures).toMatchObject([{ orderId: "N1", vehicleId: "v2" }, { orderId: "N2", vehicleId: "v1" }]);
    expect(h.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 21 });
  });
});
