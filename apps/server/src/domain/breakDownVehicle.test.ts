import { describe, expect, it } from "vitest";

import { identifyAffectedEntities, resolveRouteCommitment } from "./affectedEntities.js";
import { checkFleetInvariants, type FleetInvariantInput } from "./fleetInvariants.js";
import { deriveOrderStatuses } from "./orderStatus.js";
import { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute } from "./routeExpansion.js";
import {
  SimulationEngine,
  type VehicleBreakdownRequest,
  type VehicleSimulationState,
} from "./simulation.js";
import type { Order, Route, Vehicle } from "./types.js";

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

/**
 * Both directions: D-A 4, A-B 3, B-C 2, C-D 4, D-P 4, P-Q 2, Q-D 3, Q-C 2.
 *
 * v1 serves A, B, C: at A t=4, at B t=7, at C t=9, home t=13.
 * v2 serves P, Q:    at P t=4, at Q t=6, home t=9.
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
  id,
  nodeId: id,
  demand: 1,
  status: "pending",
}));
const VEHICLES: readonly Vehicle[] = ["v1", "v2"].map((id) => ({
  id,
  label: id,
  capacity: 10,
  depotId: "d1",
  status: "idle",
}));

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  return {
    id: `route-${vehicleId}`,
    vehicleId,
    version: 1,
    stops: orderIds.map((orderId, index) => ({ orderId, sequenceNo: index + 1 })),
  };
}

interface Fixture {
  readonly engine: SimulationEngine;
  readonly graph: RoadGraph;
}

function fixture(
  options: { serviceTimePerStop?: number; stall?: boolean; start?: boolean; routes?: readonly Route[] } = {},
): Fixture {
  const graph = buildGraph();
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: options.routes ?? [route("v1", "A", "B", "C"), route("v2", "P", "Q")],
    orders: ORDERS,
    vehicles: VEHICLES,
    serviceTimePerStop: options.serviceTimePerStop ?? 0,
    closedEdgePolicy: options.stall === true ? "stall" : "block",
  });
  if (options.start !== false) {
    engine.start();
  }
  return { engine, graph };
}

function stateOf(engine: SimulationEngine, vehicleId: string): VehicleSimulationState {
  return engine.getState().vehicles.find((v) => v.vehicleId === vehicleId) as VehicleSimulationState;
}

function routeOf(engine: SimulationEngine, vehicleId: string): ExpandedRoute {
  return engine.getRouteProgressSnapshot().routes.find((r) => r.vehicleId === vehicleId) as ExpandedRoute;
}

function requestFor(engine: SimulationEngine, vehicleId: string): VehicleBreakdownRequest {
  return {
    vehicleId,
    expectedSimTime: engine.getState().simTime,
    expectedRoute: routeOf(engine, vehicleId),
    expectedVehicleState: stateOf(engine, vehicleId),
  };
}

function breakDown(engine: SimulationEngine, vehicleId: string): readonly string[] {
  const result = engine.breakDownVehicle(requestFor(engine, vehicleId));
  if (!result.ok) {
    throw new Error(`refused: ${result.reason} ${result.detail}`);
  }
  return result.releasedOrderIds;
}

const assignments = (engine: SimulationEngine): Record<string, string> =>
  Object.fromEntries(
    engine.getOrderAssignments().map((a) => [a.orderId, a.vehicleId ?? a.state]),
  );

/** Everything a refused call must leave alone. */
const everything = (engine: SimulationEngine): string =>
  JSON.stringify([engine.getState(), engine.getOrderAssignments(), engine.getEvents()]);

function violations(f: Fixture, extra: Partial<FleetInvariantInput> = {}): readonly string[] {
  return checkFleetInvariants({
    snapshot: f.engine.getRouteProgressSnapshot(),
    graph: f.graph,
    orders: ORDERS,
    vehicles: VEHICLES,
    deliveries: f.engine.getState().deliveries,
    assignments: f.engine.getOrderAssignments(),
    ...extra,
  }).violations.map((v) => `${v.invariant}/${v.vehicleId ?? "-"}: ${v.detail}`);
}

// ---------------------------------------------------------------------------
// where the vehicle stops, and what it gives up
// ---------------------------------------------------------------------------

describe("SimulationEngine.breakDownVehicle (M9)", () => {
  it("stops a vehicle mid-edge and releases every order it had not served, the committed stop included", () => {
    const f = fixture();
    f.engine.advanceTo(5); // v1 is 1 into A-B, the final (committed) edge into B
    const before = stateOf(f.engine, "v1");
    const routeBefore = routeOf(f.engine, "v1");

    const result = f.engine.breakDownVehicle(requestFor(f.engine, "v1"));
    expect(result).toMatchObject({ ok: true, releasedOrderIds: ["B", "C"] });
    expect(result.ok && result.events).toEqual([
      expect.objectContaining({
        type: "vehicle.broken_down",
        simTime: 5,
        vehicleId: "v1",
        routeId: "route-v1",
        legIndex: 1,
        edgeId: "A-B",
        nodeId: null,
        releasedOrderIds: ["B", "C"],
      }),
    ]);

    // The position, history and route are exactly what they were.
    expect(stateOf(f.engine, "v1")).toEqual({ ...before, phase: "broken_down", nextStopSequenceNo: null });
    expect(stateOf(f.engine, "v1")).toMatchObject({ currentEdgeId: "A-B", edgeElapsed: 1, edgeDuration: 3 });
    expect(routeOf(f.engine, "v1")).toBe(routeBefore);
    expect(assignments(f.engine)).toEqual({ A: "v1", B: "unassigned", C: "unassigned", P: "v2", Q: "v2" });
    expect(violations(f)).toEqual([]);
  });

  it("never moves again, while the rest of the fleet runs on and ends the simulation", () => {
    const f = fixture();
    f.engine.advanceTo(5);
    breakDown(f.engine, "v1");
    const stopped = stateOf(f.engine, "v1");
    for (let time = 5.5; time <= 20; time += 0.5) {
      f.engine.advanceTo(time);
      expect(stateOf(f.engine, "v1")).toEqual(stopped);
      expect(violations(f), `t=${String(time)}`).toEqual([]);
    }
    expect(f.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 9 });
    expect(f.engine.getState().deliveries.map((d) => d.orderId)).toEqual(["A", "P", "Q"]);
    expect(stopped.totalTravelTime).toBe(5);
  });

  it("loses a service in progress: the order is released, not delivered", () => {
    const f = fixture({ serviceTimePerStop: 2 });
    f.engine.advanceTo(5); // v1 has served A for 1 of 2 time units
    expect(stateOf(f.engine, "v1").phase).toBe("servicing");
    expect(breakDown(f.engine, "v1")).toEqual(["A", "B", "C"]);
    expect(stateOf(f.engine, "v1")).toMatchObject({
      phase: "broken_down",
      currentNodeId: "A",
      currentEdgeId: null,
      completedLegIndexes: [0],
      servedOrderIds: [],
      serviceElapsed: 1,
    });
    expect(violations(f)).toEqual([]);
    f.engine.advanceTo(50);
    expect(f.engine.getState().deliveries.map((d) => d.orderId)).toEqual(["P", "Q"]);
  });

  it("at the exact instant a service completes, the delivery stands", () => {
    const f = fixture({ serviceTimePerStop: 2 });
    f.engine.advanceTo(6);
    expect(breakDown(f.engine, "v1")).toEqual(["B", "C"]);
    expect(stateOf(f.engine, "v1")).toMatchObject({ servedOrderIds: ["A"], currentEdgeId: "A-B", edgeElapsed: 0 });
    expect(violations(f)).toEqual([]);
  });

  it("stops a vehicle that is blocked in front of a closed edge", () => {
    const f = fixture();
    f.graph.closeEdge("A-B");
    f.engine.advanceTo(6);
    expect(stateOf(f.engine, "v1").phase).toBe("blocked");
    expect(breakDown(f.engine, "v1")).toEqual(["B", "C"]);
    expect(stateOf(f.engine, "v1")).toMatchObject({ phase: "broken_down", currentNodeId: "A", currentEdgeId: null });
    expect(violations(f)).toEqual([]);

    // A reopening does not wake it up.
    f.graph.reopenEdge("A-B");
    expect(f.engine.retryBlockedVehicles()).toEqual([]);
    f.engine.advanceTo(50);
    expect(stateOf(f.engine, "v1").phase).toBe("broken_down");
  });

  it("on the way home it has nothing to release", () => {
    const f = fixture();
    f.engine.advanceTo(10);
    expect(breakDown(f.engine, "v1")).toEqual([]);
    expect(assignments(f.engine)).toMatchObject({ A: "v1", B: "v1", C: "v1" });
    expect(violations(f)).toEqual([]);
  });

  it("drops pending skips: those orders stay cancelled and are not released", () => {
    const f = fixture();
    f.engine.advanceTo(5);
    expect(f.engine.cancelStopService({ ...requestFor(f.engine, "v1"), orderId: "B" })).toEqual({ ok: true });
    expect(breakDown(f.engine, "v1")).toEqual(["C"]);
    expect(stateOf(f.engine, "v1").pendingSkipOrderIds).toEqual([]);
    expect(assignments(f.engine)).toMatchObject({ B: "cancelled", C: "unassigned" });
    const cancelled = ORDERS.map((o) => (o.id === "B" ? { ...o, status: "cancelled" as const } : o));
    expect(violations(f, { orders: cancelled })).toEqual([]);
  });

  it("ends the simulation when no other vehicle is active", () => {
    const f = fixture();
    f.engine.advanceTo(9); // v2 is home
    const result = f.engine.breakDownVehicle(requestFor(f.engine, "v1"));
    expect(result.ok && result.events.map((e) => e.type)).toEqual([
      "vehicle.broken_down",
      "simulation.completed",
    ]);
    expect(f.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 9 });
  });

  it("frees a clock that was stalled by a vehicle on an endless edge (stall policy)", () => {
    const f = fixture({ stall: true });
    f.graph.closeEdge("A-B");
    f.engine.advanceTo(20); // v1 entered A-B with an infinite duration
    expect(f.engine.getState()).toMatchObject({ status: "running", simTime: 9 });
    expect(breakDown(f.engine, "v1")).toEqual(["B", "C"]);
    expect(f.engine.getState().status).toBe("completed");
  });
});

// ---------------------------------------------------------------------------
// refusals
// ---------------------------------------------------------------------------

describe("SimulationEngine.breakDownVehicle: refusals change nothing (M9)", () => {
  const refusal = (f: Fixture, request: VehicleBreakdownRequest, reason: string): void => {
    const before = everything(f.engine);
    expect(f.engine.breakDownVehicle(request)).toMatchObject({ ok: false, reason });
    expect(everything(f.engine)).toBe(before);
  };

  it("before the start, after completion, for an unknown vehicle and for a completed one", () => {
    const idle = fixture({ start: false });
    refusal(idle, requestFor(idle.engine, "v1"), "NOT_RUNNING");

    const f = fixture();
    f.engine.advanceTo(10);
    refusal(f, { ...requestFor(f.engine, "v1"), vehicleId: "v9" }, "UNKNOWN_VEHICLE");
    refusal(f, requestFor(f.engine, "v2"), "VEHICLE_COMPLETED");
    f.engine.advanceTo(50);
    refusal(f, requestFor(f.engine, "v1"), "NOT_RUNNING");
  });

  it("on a stale time, route or progress", () => {
    const f = fixture();
    const early = requestFor(f.engine, "v1");
    f.engine.advanceTo(5);
    const now = requestFor(f.engine, "v1");
    refusal(f, early, "STALE_SIM_TIME");
    refusal(f, { ...now, expectedRoute: { ...now.expectedRoute } }, "STALE_ROUTE");
    refusal(f, { ...now, expectedVehicleState: early.expectedVehicleState }, "PROGRESS_MISMATCH");
  });

  it("a second time; and a broken-down vehicle refuses every other change", () => {
    const f = fixture();
    f.engine.advanceTo(5);
    breakDown(f.engine, "v1");
    const now = requestFor(f.engine, "v1");
    refusal(f, now, "VEHICLE_BROKEN_DOWN");

    const before = everything(f.engine);
    const broken = { ok: false, reason: "VEHICLE_BROKEN_DOWN" };
    const newRoute = { ...now.expectedRoute, version: 2 };
    expect(f.engine.replaceCommittedRoute({ ...now, newRoute })).toMatchObject(broken);
    expect(f.engine.replaceCommittedPlan({ ...now, newRoute })).toMatchObject(broken);
    expect(f.engine.cancelStopService({ ...now, orderId: "B" })).toMatchObject(broken);
    expect(f.engine.releaseOrder({ ...now, orderId: "B" })).toMatchObject(broken);
    expect(everything(f.engine)).toBe(before);

    // A released order is an ordinary unassigned one: it can be cancelled.
    expect(f.engine.cancelOrder("B")).toEqual({ ok: true });
    expect(f.engine.cancelOrder("A")).toMatchObject({ ok: false, reason: "ORDER_ALREADY_SERVED" });
  });
});

// ---------------------------------------------------------------------------
// identification, derived status and invariants
// ---------------------------------------------------------------------------

describe("identification of a breakdown (M9)", () => {
  const identify = (f: Fixture, vehicleId: string) => {
    const { routes, vehicleStates } = f.engine.getRouteProgressSnapshot();
    return identifyAffectedEntities(
      { type: "vehicle_broken_down", id: "e", effectiveTime: 0, vehicleId },
      { routes, vehicleStates },
    );
  };

  it("lists the undelivered stops ahead with their commitment, without affected routes", () => {
    const f = fixture();
    f.engine.advanceTo(5);
    expect(identify(f, "v1")).toEqual({
      ok: true,
      kind: "vehicle_broken_down",
      vehicleId: "v1",
      route: {
        routeId: "route-v1",
        routeVersion: 1,
        phase: "traveling",
        remainingStops: [
          { orderId: "B", legIndex: 1, stop: "committed" },
          { orderId: "C", legIndex: 2, stop: "modifiable" },
        ],
      },
      affectedRoutes: [],
    });
    expect(identify(f, "v9")).toMatchObject({ ok: true, route: null });

    f.engine.advanceTo(9.5);
    expect(identify(f, "v2")).toMatchObject({ route: { phase: "completed", remainingStops: [] } });
  });

  it("classifies a stop in service and leaves out a pending skip", () => {
    const f = fixture({ serviceTimePerStop: 2 });
    f.engine.advanceTo(5);
    f.engine.cancelStopService({ ...requestFor(f.engine, "v1"), orderId: "C" });
    expect(identify(f, "v1")).toMatchObject({
      route: {
        remainingStops: [
          { orderId: "A", legIndex: 0, stop: "in_service" },
          { orderId: "B", legIndex: 1, stop: "modifiable" },
        ],
      },
    });
  });

  it("a broken-down vehicle has nothing in flight or modifiable, and its history is still checked", () => {
    const f = fixture();
    f.engine.advanceTo(5);
    breakDown(f.engine, "v1");
    const r = routeOf(f.engine, "v1");
    const s = stateOf(f.engine, "v1");
    expect(resolveRouteCommitment(r, s)).toMatchObject({
      ok: true,
      commitment: { phase: "broken_down", inFlight: null, modifiableFrom: null },
    });
    for (const tampered of [
      { ...s, servedOrderIds: [] },
      { ...s, servedOrderIds: ["A", "B"] },
      { ...s, completedEdgeIds: [] },
      { ...s, currentEdgeId: "B-C" },
      { ...s, currentEdgeId: null, legIndex: 9 },
    ]) {
      expect(resolveRouteCommitment(r, tampered)).toMatchObject({ ok: false, reason: "INCONSISTENT_PROGRESS" });
    }
  });

  it("later closures, retimes and cancellations no longer find the abandoned legs", () => {
    const f = fixture();
    f.engine.advanceTo(5);
    breakDown(f.engine, "v1");
    const { routes, vehicleStates } = f.engine.getRouteProgressSnapshot();
    const input = { routes, vehicleStates };
    const base = { id: "e", effectiveTime: 5 };
    expect(identifyAffectedEntities({ ...base, type: "road_closed", edgeId: "B-C" }, input)).toMatchObject({ affectedRoutes: [] });
    expect(
      identifyAffectedEntities({ ...base, type: "travel_time_changed", edgeId: "B-C", multiplier: 2 }, input),
    ).toMatchObject({ affectedRoutes: [] });
    expect(identifyAffectedEntities({ ...base, type: "order_cancelled", orderId: "C" }, input)).toMatchObject({ assignment: null });
    expect(identifyAffectedEntities({ ...base, type: "order_cancelled", orderId: "A" }, input)).toMatchObject({
      assignment: { vehicleId: "v1", stop: "passed" },
    });
  });

  it("released orders read pending; served ones stay delivered", () => {
    const f = fixture();
    f.engine.advanceTo(5);
    breakDown(f.engine, "v1");
    const statuses = deriveOrderStatuses({ orders: ORDERS, snapshot: f.engine.getRouteProgressSnapshot() });
    expect(Object.fromEntries(statuses)).toEqual({
      A: "delivered",
      B: "pending",
      C: "pending",
      P: "delivered",
      Q: "assigned",
    });
  });
});

describe("fleet invariants with a broken-down vehicle (M9)", () => {
  function broken(): Fixture {
    const f = fixture();
    f.engine.advanceTo(5);
    breakDown(f.engine, "v1");
    return f;
  }

  it("VEHICLE_STATUS: a broken-down vehicle holds nothing and has no pending skip", () => {
    const f = broken();
    expect(violations(f, { heldOrders: new Map([["B", "v1"]]) })).toEqual(
      expect.arrayContaining(["VEHICLE_STATUS/v1: Broken-down vehicle v1 still holds [B]"]),
    );
    const snapshot = f.engine.getRouteProgressSnapshot();
    const vehicleStates = snapshot.vehicleStates.map((s) =>
      s.vehicleId === "v1" ? { ...s, pendingSkipOrderIds: ["C"] } : s,
    );
    expect(violations(f, { snapshot: { routes: snapshot.routes, vehicleStates } })).toEqual(
      expect.arrayContaining(["VEHICLE_STATUS/v1: Broken-down vehicle v1 still has pending skips [C]"]),
    );
  });

  it("VEHICLE_STATUS: the registry and the engine agree on who is broken down", () => {
    const f = broken();
    expect(violations(f, { brokenDownVehicleIds: new Set(["v1"]) })).toEqual([]);
    expect(violations(f, { brokenDownVehicleIds: new Set() })).toEqual([
      "VEHICLE_STATUS/v1: Vehicle v1 is broken down in the engine but not in the registry",
    ]);
    expect(violations(f, { brokenDownVehicleIds: new Set(["v1", "v2"]) })).toEqual([
      "VEHICLE_STATUS/v2: Vehicle v2 is broken down in the registry but traveling in the engine",
    ]);
    // A vehicle that broke down after completing its route is consistent.
    f.engine.advanceTo(20);
    expect(violations(f, { brokenDownVehicleIds: new Set(["v1", "v2"]) })).toEqual([]);
  });

  it("ASSIGNMENT_CONSISTENCY: an order left behind on a broken-down vehicle is an orphan", () => {
    const f = broken();
    const stale = f.engine
      .getOrderAssignments()
      .map((a) => (a.orderId === "C" ? { ...a, state: "assigned" as const, vehicleId: "v1" } : a));
    expect(violations(f, { assignments: stale })).toEqual([
      "ASSIGNMENT_CONSISTENCY/v1: Order C is assigned to v1 but is at nowhere",
    ]);
  });

  it("the abandoned legs are no location and carry no demand, but the pool must know the orders", () => {
    const f = broken();
    expect(violations(f, { unassignedOrders: new Set(["B", "C"]) })).toEqual([]);
    expect(violations(f, { unassignedOrders: new Set(["B"]) })).toEqual([
      "ASSIGNMENT_CONSISTENCY/-: Order C is unassigned but is at nowhere",
    ]);
    // Without the engine map, demand comes from the legs: only A counts.
    const small = VEHICLES.map((v) => ({ ...v, capacity: v.id === "v1" ? 1 : 10 }));
    const { snapshot } = { snapshot: f.engine.getRouteProgressSnapshot() };
    expect(checkFleetInvariants({ snapshot, graph: f.graph, orders: ORDERS, vehicles: small }).violations).toEqual([]);
  });
});
