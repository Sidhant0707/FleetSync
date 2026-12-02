import { describe, expect, it } from "vitest";

import { toEventDto } from "../api/dto.js";
import { resolveRouteCommitment } from "./affectedEntities.js";
import { checkFleetInvariants } from "./fleetInvariants.js";
import { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute } from "./routeExpansion.js";
import {
  SimulationEngine,
  type StopServiceCancellationRequest,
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

/** D <-> A (5), D <-> B (5), A -> B (2). */
function buildGraph(): RoadGraph {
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

const ORDERS = [order("A", "A"), order("B", "B")];
const VEHICLES = [vehicle("v1")];

interface Fixture {
  readonly engine: SimulationEngine;
  readonly graph: RoadGraph;
}

/**
 * One vehicle, D -> A (5) -> B (2) -> D (5). Without service time:
 *   t 0-5 on D-A (leg 0)   t 5-7 on A-B (leg 1)   t 7-12 on B-D (leg 2)
 * Every leg has a single edge, so the in-flight edge is always the final edge
 * of its leg: the leg, including its arrival order, is fully committed.
 */
function fixture(
  options: { serviceTimePerStop?: number; block?: boolean; start?: boolean } = {},
): Fixture {
  const graph = buildGraph();
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [route("v1", "A", "B")],
    orders: ORDERS,
    vehicles: VEHICLES,
    ...(options.serviceTimePerStop === undefined ? {} : { serviceTimePerStop: options.serviceTimePerStop }),
    ...(options.block === true ? { closedEdgePolicy: "block" as const } : {}),
  });
  if (options.start !== false) {
    engine.start();
  }
  return { engine, graph };
}

/** A request built from the engine's current snapshot (the normal caller path). */
function requestFor(engine: SimulationEngine, orderId: string): StopServiceCancellationRequest {
  const snapshot = engine.getRouteProgressSnapshot();
  const expectedRoute = snapshot.routes[0] as ExpandedRoute;
  const expectedVehicleState = snapshot.vehicleStates[0] as VehicleSimulationState;
  return {
    vehicleId: "v1",
    orderId,
    expectedSimTime: snapshot.simTime,
    expectedRoute,
    expectedVehicleState,
  };
}

function vehicleState(engine: SimulationEngine): VehicleSimulationState {
  return engine.getState().vehicles[0] as VehicleSimulationState;
}

/** M2 resolves and the fleet invariants hold at every half time unit up to `until`. */
function expectConsistentUntil(fixtureValue: Fixture, until: number): void {
  const { engine, graph } = fixtureValue;
  for (let time = engine.getState().simTime; time <= until; time += 0.5) {
    engine.advanceTo(time);
    const snapshot = engine.getRouteProgressSnapshot();
    const resolved = resolveRouteCommitment(
      snapshot.routes[0] as ExpandedRoute,
      snapshot.vehicleStates[0] as VehicleSimulationState,
    );
    expect(resolved.ok, `M2 at t=${String(time)}`).toBe(true);
    const report = checkFleetInvariants({ snapshot, graph, orders: ORDERS, vehicles: VEHICLES });
    expect(report.violations, `invariants at t=${String(time)}`).toEqual([]);
  }
}

// ---------------------------------------------------------------------------
// skip on arrival
// ---------------------------------------------------------------------------

describe("SimulationEngine.cancelStopService: skip on arrival", () => {
  it("skips a stop the vehicle is committed to on its final edge, without changing the route", () => {
    const f = fixture();
    f.engine.advanceTo(6); // on A-B, the final (only) edge of the leg into B
    const routeBefore = f.engine.getRouteProgressSnapshot().routes[0];

    expect(f.engine.cancelStopService(requestFor(f.engine, "B"))).toEqual({ ok: true });
    expect(vehicleState(f.engine)).toMatchObject({
      phase: "traveling",
      currentEdgeId: "A-B",
      pendingSkipOrderIds: ["B"],
      skippedOrderIds: [],
    });
    expect(f.engine.getRouteProgressSnapshot().routes[0]).toBe(routeBefore);

    expectConsistentUntil(f, 12);

    const state = f.engine.getState();
    expect(state.status).toBe("completed");
    expect(state.completedAtSimTime).toBe(12); // still drove A-B and B-D
    expect(state.deliveries.map((d) => d.orderId)).toEqual(["A"]);
    expect(state.vehicles[0]).toMatchObject({
      servedOrderIds: ["A"],
      skippedOrderIds: ["B"],
      pendingSkipOrderIds: [],
      totalTravelTime: 12,
    });

    const events = f.engine.getEvents();
    expect(events.filter((e) => e.type === "order.served").map((e) => e.orderId)).toEqual(["A"]);
    const skipped = events.filter((e) => e.type === "order.skipped");
    expect(skipped).toEqual([
      expect.objectContaining({ simTime: 7, vehicleId: "v1", routeId: "route-v1", orderId: "B", nodeId: "B", sequenceNo: 2 }),
    ]);
    // After the skip the vehicle departs on its next leg at once.
    const skipSeq = skipped[0]?.seq ?? -1;
    expect(events.find((e) => e.seq === skipSeq + 1)).toMatchObject({
      type: "vehicle.departed",
      simTime: 7,
      legIndex: 2,
    });
  });

  it("skips a stop further ahead and still drives there (no-repair behaviour)", () => {
    const f = fixture();
    f.engine.advanceTo(2);

    expect(f.engine.cancelStopService(requestFor(f.engine, "B"))).toEqual({ ok: true });
    expectConsistentUntil(f, 12);

    expect(f.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 12 });
    expect(f.engine.getState().deliveries.map((d) => d.orderId)).toEqual(["A"]);
  });

  it("skips the first stop and serves the second", () => {
    const f = fixture();
    f.engine.advanceTo(1);

    expect(f.engine.cancelStopService(requestFor(f.engine, "A"))).toEqual({ ok: true });
    expectConsistentUntil(f, 12);

    expect(vehicleState(f.engine)).toMatchObject({ servedOrderIds: ["B"], skippedOrderIds: ["A"] });
    expect(f.engine.getState().deliveries.map((d) => [d.orderId, d.sequenceNo])).toEqual([["B", 2]]);
  });

  it("can skip every stop; the vehicle still completes its route", () => {
    const f = fixture();
    f.engine.advanceTo(1);
    expect(f.engine.cancelStopService(requestFor(f.engine, "B"))).toEqual({ ok: true });
    expect(f.engine.cancelStopService(requestFor(f.engine, "A"))).toEqual({ ok: true });
    expect(vehicleState(f.engine).pendingSkipOrderIds).toEqual(["B", "A"]);

    expectConsistentUntil(f, 12);

    expect(f.engine.getState()).toMatchObject({ status: "completed", deliveries: [] });
    expect(vehicleState(f.engine)).toMatchObject({ servedOrderIds: [], skippedOrderIds: ["A", "B"] });
  });

  it("spends no service time at a skipped stop", () => {
    const f = fixture({ serviceTimePerStop: 1 });
    // A served t=5-6, A-B t=6-8, B would be served t=8-9, home at t=14.
    f.engine.advanceTo(7);
    expect(f.engine.cancelStopService(requestFor(f.engine, "B"))).toEqual({ ok: true });

    f.engine.advanceTo(8);
    expect(vehicleState(f.engine)).toMatchObject({ phase: "traveling", currentEdgeId: "B-D", serviceElapsed: 0 });

    f.engine.advanceTo(100);
    expect(f.engine.getState().completedAtSimTime).toBe(13);
  });

  it("is deterministic", () => {
    const run = (): unknown => {
      const f = fixture();
      f.engine.advanceTo(6);
      f.engine.cancelStopService(requestFor(f.engine, "B"));
      f.engine.advanceTo(100);
      return f.engine.getEvents();
    };
    expect(run()).toEqual(run());
  });

  it("maps order.skipped to an event DTO with its order and node", () => {
    const f = fixture();
    f.engine.advanceTo(6);
    f.engine.cancelStopService(requestFor(f.engine, "B"));
    f.engine.advanceTo(7);
    const skipped = f.engine.getEvents().find((e) => e.type === "order.skipped");
    expect(skipped).toBeDefined();
    if (skipped !== undefined) {
      expect(toEventDto(skipped)).toMatchObject({
        type: "order.skipped",
        vehicleId: "v1",
        orderId: "B",
        nodeId: "B",
        edgeId: null,
      });
    }
  });
});

// ---------------------------------------------------------------------------
// service timing and rejections
// ---------------------------------------------------------------------------

describe("SimulationEngine.cancelStopService: rejections", () => {
  it("rejects the order being serviced, from the exact service-start instant", () => {
    const f = fixture({ serviceTimePerStop: 1 });
    f.engine.advanceTo(5); // arrived at A at t=5, servicing t=5-6
    expect(vehicleState(f.engine).phase).toBe("servicing");

    expect(f.engine.cancelStopService(requestFor(f.engine, "A"))).toMatchObject({
      ok: false,
      reason: "ORDER_IN_SERVICE",
    });
    // A later stop can still be cancelled while A is being serviced.
    expect(f.engine.cancelStopService(requestFor(f.engine, "B"))).toEqual({ ok: true });
  });

  it("rejects an order whose service completed exactly at this instant", () => {
    const f = fixture({ serviceTimePerStop: 1 });
    f.engine.advanceTo(6); // A's service ends at t=6 and settles first
    expect(vehicleState(f.engine).servedOrderIds).toEqual(["A"]);

    expect(f.engine.cancelStopService(requestFor(f.engine, "A"))).toMatchObject({
      ok: false,
      reason: "ORDER_ALREADY_PASSED",
    });
  });

  it("rejects an order already served and one already skipped", () => {
    const f = fixture();
    f.engine.advanceTo(5); // A served on arrival
    expect(f.engine.cancelStopService(requestFor(f.engine, "A"))).toMatchObject({
      ok: false,
      reason: "ORDER_ALREADY_PASSED",
    });

    f.engine.cancelStopService(requestFor(f.engine, "B"));
    f.engine.advanceTo(8);
    expect(f.engine.cancelStopService(requestFor(f.engine, "B"))).toMatchObject({
      ok: false,
      reason: "ORDER_ALREADY_PASSED",
    });
  });

  it("rejects an order not on the route; a second cancellation of the same order is a no-op (M8.0)", () => {
    const f = fixture();
    f.engine.advanceTo(1);
    expect(f.engine.cancelStopService(requestFor(f.engine, "X"))).toMatchObject({
      ok: false,
      reason: "ORDER_NOT_ON_ROUTE",
    });

    expect(f.engine.cancelStopService(requestFor(f.engine, "B"))).toEqual({ ok: true });
    const before = vehicleState(f.engine);
    expect(f.engine.cancelStopService(requestFor(f.engine, "B"))).toEqual({ ok: true });
    expect(vehicleState(f.engine)).toEqual(before);
    expect(vehicleState(f.engine).pendingSkipOrderIds).toEqual(["B"]);
  });

  it("applies the staleness guards and changes nothing on any failure", () => {
    const f = fixture();
    f.engine.advanceTo(1);
    const good = requestFor(f.engine, "B");
    const before = vehicleState(f.engine);

    expect(f.engine.cancelStopService({ ...good, vehicleId: "nope" })).toMatchObject({ reason: "UNKNOWN_VEHICLE" });
    expect(f.engine.cancelStopService({ ...good, expectedSimTime: 0.5 })).toMatchObject({ reason: "STALE_SIM_TIME" });
    expect(
      f.engine.cancelStopService({ ...good, expectedRoute: { ...good.expectedRoute } }),
    ).toMatchObject({ reason: "STALE_ROUTE" });
    expect(
      f.engine.cancelStopService({
        ...good,
        expectedVehicleState: { ...good.expectedVehicleState, pendingSkipOrderIds: ["A"] },
      }),
    ).toMatchObject({ reason: "PROGRESS_MISMATCH" });

    expect(vehicleState(f.engine)).toEqual(before);

    // A request planned before a successful cancellation is stale afterwards.
    expect(f.engine.cancelStopService(good)).toEqual({ ok: true });
    expect(f.engine.cancelStopService({ ...good, orderId: "A" })).toMatchObject({
      reason: "PROGRESS_MISMATCH",
    });
  });

  it("rejects before the start and after completion", () => {
    const notStarted = fixture({ start: false });
    const snapshot = notStarted.engine.getRouteProgressSnapshot();
    expect(
      notStarted.engine.cancelStopService({
        vehicleId: "v1",
        orderId: "B",
        expectedSimTime: 0,
        expectedRoute: snapshot.routes[0] as ExpandedRoute,
        expectedVehicleState: snapshot.vehicleStates[0] as VehicleSimulationState,
      }),
    ).toMatchObject({ ok: false, reason: "NOT_RUNNING" });

    const done = fixture();
    done.engine.advanceTo(12);
    expect(done.engine.cancelStopService(requestFor(done.engine, "B"))).toMatchObject({
      ok: false,
      reason: "NOT_RUNNING",
    });
  });
});

// ---------------------------------------------------------------------------
// interaction with blocking and plan replacement
// ---------------------------------------------------------------------------

describe("SimulationEngine.cancelStopService: blocking and replacement", () => {
  it("keeps a blocked vehicle blocked; after the reopening it skips the stop", () => {
    const f = fixture({ block: true });
    f.graph.closeEdge("A-B");
    f.engine.advanceTo(6); // served A at t=5, refused A-B
    expect(vehicleState(f.engine)).toMatchObject({ phase: "blocked", currentNodeId: "A", legIndex: 1 });

    expect(f.engine.cancelStopService(requestFor(f.engine, "B"))).toEqual({ ok: true });
    expect(vehicleState(f.engine).phase).toBe("blocked");

    f.graph.reopenEdge("A-B");
    f.engine.retryBlockedVehicles();
    expectConsistentUntil(f, 20);

    expect(f.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 13 });
    expect(vehicleState(f.engine)).toMatchObject({ servedOrderIds: ["A"], skippedOrderIds: ["B"] });
  });

  it("drops a pending skip when a plan replacement removes the order from the route", () => {
    const f = fixture({ block: true });
    f.engine.advanceTo(2); // on D-A, the final edge of leg 0: leg 1 onward is modifiable
    expect(f.engine.cancelStopService(requestFor(f.engine, "B"))).toEqual({ ok: true });

    const snapshot = f.engine.getRouteProgressSnapshot();
    const current = snapshot.routes[0] as ExpandedRoute;
    const leg0 = current.legs[0];
    if (leg0 === undefined) {
      throw new Error("fixture has no leg 0");
    }
    const newRoute: ExpandedRoute = {
      ...current,
      version: current.version + 1,
      legs: [
        leg0,
        {
          legIndex: 1,
          kind: "stop_to_depot",
          fromNodeId: "A",
          toNodeId: "D",
          arrivalOrderId: null,
          arrivalSequenceNo: null,
          edgeIds: ["A-D"],
          duration: 5,
        },
      ],
      totalTravelTime: 10,
    };

    const replaced = f.engine.replaceCommittedPlan({
      vehicleId: "v1",
      expectedSimTime: snapshot.simTime,
      expectedRoute: current,
      expectedVehicleState: snapshot.vehicleStates[0] as VehicleSimulationState,
      newRoute,
    });
    expect(replaced.ok).toBe(true);
    expect(vehicleState(f.engine).pendingSkipOrderIds).toEqual([]);

    f.engine.advanceTo(100);
    expect(vehicleState(f.engine)).toMatchObject({ servedOrderIds: ["A"], skippedOrderIds: [] });
    expect(f.engine.getState().completedAtSimTime).toBe(10);
  });

  it("keeps a pending skip across a path-only repair of a later leg", () => {
    const f = fixture({ block: true });
    f.engine.advanceTo(2);
    expect(f.engine.cancelStopService(requestFor(f.engine, "B"))).toEqual({ ok: true });

    // A path-only repair (M4) keeps the stop sequence, so B stays on the route
    // and its pending skip must survive the replacement.
    const snapshot = f.engine.getRouteProgressSnapshot();
    const current = snapshot.routes[0] as ExpandedRoute;
    const [leg0, , leg2] = current.legs;
    if (leg0 === undefined || leg2 === undefined) {
      throw new Error("fixture legs missing");
    }
    // Leg 1 goes A -> D -> B instead of A -> B.
    const newRoute: ExpandedRoute = {
      ...current,
      version: current.version + 1,
      legs: [
        leg0,
        {
          legIndex: 1,
          kind: "stop_to_stop",
          fromNodeId: "A",
          toNodeId: "B",
          arrivalOrderId: "B",
          arrivalSequenceNo: 2,
          edgeIds: ["A-D", "D-B"],
          duration: 10,
        },
        leg2,
      ],
      totalTravelTime: 20,
    };
    const replaced = f.engine.replaceCommittedRoute({
      vehicleId: "v1",
      expectedSimTime: snapshot.simTime,
      expectedRoute: current,
      expectedVehicleState: snapshot.vehicleStates[0] as VehicleSimulationState,
      newRoute,
    });
    expect(replaced.ok).toBe(true);
    expect(vehicleState(f.engine).pendingSkipOrderIds).toEqual(["B"]);

    f.engine.advanceTo(100);
    expect(vehicleState(f.engine)).toMatchObject({ servedOrderIds: ["A"], skippedOrderIds: ["B"] });
  });
});

// ---------------------------------------------------------------------------
// M2 history with skipped stops
// ---------------------------------------------------------------------------

describe("resolveRouteCommitment with skipped stops (M7.1)", () => {
  function skippedRun(): { route: ExpandedRoute; state: VehicleSimulationState } {
    const f = fixture();
    f.engine.advanceTo(6);
    f.engine.cancelStopService(requestFor(f.engine, "B"));
    f.engine.advanceTo(8); // B skipped at t=7, now on B-D
    const snapshot = f.engine.getRouteProgressSnapshot();
    return {
      route: snapshot.routes[0] as ExpandedRoute,
      state: snapshot.vehicleStates[0] as VehicleSimulationState,
    };
  }

  it("accepts the engine's history with a skipped stop", () => {
    const { route: r, state } = skippedRun();
    expect(resolveRouteCommitment(r, state).ok).toBe(true);
  });

  it("requires every passed stop in exactly one of the two lists, in leg order", () => {
    const { route: r, state } = skippedRun();

    // M2 checks the partition, not which side a stop is on: from the route
    // alone, "A and B served" is an ordinary run. Whether a stop was really
    // skipped is checked against the delivery records (ORDER_STATUS, M7.4).
    expect(resolveRouteCommitment(r, { ...state, servedOrderIds: ["A", "B"], skippedOrderIds: [] }).ok).toBe(true);
    expect(resolveRouteCommitment(r, { ...state, servedOrderIds: [], skippedOrderIds: ["A", "B"] }).ok).toBe(true);

    // B passed but in neither list.
    expect(resolveRouteCommitment(r, { ...state, servedOrderIds: ["A"], skippedOrderIds: [] })).toMatchObject({
      ok: false,
    });
    // B in both lists.
    expect(resolveRouteCommitment(r, { ...state, servedOrderIds: ["A", "B"], skippedOrderIds: ["B"] })).toMatchObject({
      ok: false,
    });
    // Wrong order.
    expect(resolveRouteCommitment(r, { ...state, servedOrderIds: [], skippedOrderIds: ["B", "A"] })).toMatchObject({
      ok: false,
    });
    expect(
      resolveRouteCommitment(r, { ...state, servedOrderIds: ["A"], skippedOrderIds: ["B", "B"] }),
    ).toMatchObject({ ok: false });
    expect(
      resolveRouteCommitment(r, { ...state, servedOrderIds: ["A"], skippedOrderIds: ["B", "X"] }),
    ).toMatchObject({ ok: false });
  });
});
