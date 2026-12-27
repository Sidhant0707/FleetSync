import { describe, expect, it } from "vitest";

import { RoadGraph } from "./RoadGraph.js";
import { SimulationEngine, type VehicleSimulationState } from "./simulation.js";
import type { Order, Route, SoftTimeWindow, Vehicle } from "./types.js";

/**
 * Both directions: D-A 4, A-B 3, B-C 2, C-D 4.
 * v1 serves A, B: at A t=4, at B t=7, home (through C) t=13.
 */
function buildGraph(): RoadGraph {
  const graph = new RoadGraph();
  for (const id of ["D", "A", "B", "C"]) graph.addNode({ id, lat: 0, lng: 0 });
  for (const [a, b, weight] of [["D", "A", 4], ["A", "B", 3], ["B", "C", 2], ["C", "D", 4]] as const) {
    graph.addEdge({ id: `${a}-${b}`, fromNodeId: a, toNodeId: b, baseWeight: weight });
    graph.addEdge({ id: `${b}-${a}`, fromNodeId: b, toNodeId: a, baseWeight: weight });
  }
  return graph;
}

const vehicles: readonly Vehicle[] = ["v1", "v2"].map((id) => ({ id, label: id, capacity: 10, depotId: "d1", status: "idle" }));
const order = (id: string, nodeId: string, window?: SoftTimeWindow): Order => ({
  id, nodeId, demand: 1, status: "pending", ...(window === undefined ? {} : { window }),
});
const route = (vehicleId: string, ...ids: readonly string[]): Route => ({
  id: `route-${vehicleId}`, vehicleId, version: 1, stops: ids.map((orderId, k) => ({ orderId, sequenceNo: k + 1 })),
});

function engineWith(window: SoftTimeWindow | undefined, service = 0, orders?: readonly Order[]): SimulationEngine {
  const all = orders ?? [order("A", "A", window), order("B", "B")];
  const engine = new SimulationEngine({
    graph: buildGraph(),
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [route("v1", ...all.map((o) => o.id))],
    orders: all,
    vehicles,
    closedEdgePolicy: "block",
    serviceTimePerStop: service,
  });
  engine.start();
  return engine;
}

const v1 = (engine: SimulationEngine): VehicleSimulationState => {
  const state = engine.getState().vehicles.find((v) => v.vehicleId === "v1");
  if (state === undefined) throw new Error("no v1");
  return state;
};
const request = (engine: SimulationEngine) => {
  const snapshot = engine.getRouteProgressSnapshot();
  const expectedRoute = snapshot.routes[0];
  const expectedVehicleState = snapshot.vehicleStates[0];
  if (expectedRoute === undefined || expectedVehicleState === undefined) throw new Error("no route");
  return { vehicleId: "v1", expectedSimTime: snapshot.simTime, expectedRoute, expectedVehicleState };
};

describe("SimulationEngine time windows (M12)", () => {
  it("waits at the stop until the window opens, then serves", () => {
    const engine = engineWith({ earliest: 10, latest: 20 }, 1);
    engine.advanceTo(6);
    expect(v1(engine)).toMatchObject({
      phase: "waiting", currentNodeId: "A", currentEdgeId: null, waitingUntil: 10,
      legIndex: 0, completedLegIndexes: [0], servedOrderIds: [], serviceElapsed: 0, totalTravelTime: 4,
    });
    expect(engine.getEvents().find((e) => e.type === "vehicle.waiting")).toMatchObject({
      simTime: 4, vehicleId: "v1", routeId: "route-v1", orderId: "A", nodeId: "A", untilSimTime: 10,
    });

    engine.advanceTo(10);
    expect(v1(engine)).toMatchObject({ phase: "servicing", serviceElapsed: 0 });
    expect("waitingUntil" in v1(engine)).toBe(false);

    engine.advanceTo(100);
    // Served 10..11, at B 14, served until 15, home after 6 more.
    expect(engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 21 });
    expect(engine.getState().deliveries).toEqual([
      {
        orderId: "A", nodeId: "A", vehicleId: "v1", routeId: "route-v1", sequenceNo: 1, deliveredAtSimTime: 11,
        timing: { window: { earliest: 10, latest: 20 }, arrivedAtSimTime: 4, waited: 6, late: 0 },
      },
      { orderId: "B", nodeId: "B", vehicleId: "v1", routeId: "route-v1", sequenceNo: 2, deliveredAtSimTime: 15 },
    ]);
    expect(v1(engine).totalTravelTime).toBe(13); // waiting is not travel
  });

  it("serves late without any other consequence, and measures it at the arrival", () => {
    const engine = engineWith({ earliest: 0, latest: 2 }, 5);
    engine.advanceTo(100);
    expect(engine.getState().deliveries[0]).toMatchObject({
      deliveredAtSimTime: 9, timing: { arrivedAtSimTime: 4, waited: 0, late: 2 },
    });
    expect(engine.getEvents().some((e) => e.type === "vehicle.waiting")).toBe(false);
  });

  it.each([
    ["opens at the arrival", { earliest: 4, latest: 9 }],
    ["closes at the arrival", { earliest: 1, latest: 4 }],
    ["is only the instant of the arrival", { earliest: 4, latest: 4 }],
  ])("is on time without waiting if the window %s", (_label, window) => {
    const engine = engineWith(window);
    engine.advanceTo(100);
    expect(engine.getState().deliveries[0]).toMatchObject({ deliveredAtSimTime: 4, timing: { waited: 0, late: 0 } });
    expect(engine.getEvents().some((e) => e.type === "vehicle.waiting")).toBe(false);
  });

  it("waits at the depot for an order there", () => {
    const engine = engineWith(undefined, 0, [order("X", "D", { earliest: 5, latest: 6 })]);
    expect(v1(engine)).toMatchObject({ phase: "waiting", currentNodeId: "D", waitingUntil: 5 });
    engine.advanceTo(100);
    expect(engine.getState()).toMatchObject({ completedAtSimTime: 5, deliveries: [{ deliveredAtSimTime: 5 }] });
  });

  it("gives the same run however the wait is split into steps", () => {
    const whole = engineWith({ earliest: 10.7, latest: 20 }, 0.3);
    whole.advanceTo(100);
    const split = engineWith({ earliest: 10.7, latest: 20 }, 0.3);
    for (const t of [4.1, 4.3, 7.7, 10.6999, 10.7, 10.8, 100]) split.advanceTo(t);
    expect(split.getState().deliveries[0]).toEqual(whole.getState().deliveries[0]);
    const steps = engineWith({ earliest: 10.7, latest: 20 }, 0.3);
    for (let k = 0; k < 300; k++) steps.advanceBy(0.1);
    expect(steps.getState().deliveries[0]?.deliveredAtSimTime).toBeCloseTo(11, 9);
  });

  it("does not make anybody else wait", () => {
    const graph = buildGraph();
    const engine = new SimulationEngine({
      graph, depot: { id: "d1", name: "Depot", nodeId: "D" }, vehicles, closedEdgePolicy: "block",
      routes: [route("v1", "A"), route("v2", "C")],
      orders: [order("A", "A", { earliest: 50, latest: 60 }), order("C", "C")],
    });
    engine.start();
    engine.advanceTo(100);
    expect(engine.getState().deliveries.map((d) => [d.orderId, d.deliveredAtSimTime])).toEqual([["C", 4], ["A", 50]]);
    expect(engine.getState().completedAtSimTime).toBe(54);
  });

  it("a cancelled stop is left at once while the vehicle is waiting there", () => {
    const engine = engineWith({ earliest: 10, latest: 20 }, 1);
    engine.advanceTo(6);
    const result = engine.cancelStopService({ ...request(engine), orderId: "A" });
    expect(result).toMatchObject({
      ok: true,
      events: [
        { type: "order.skipped", simTime: 6, orderId: "A", nodeId: "A" },
        { type: "vehicle.departed", simTime: 6, toNodeId: "B" },
        { type: "vehicle.edge_entered", simTime: 6, edgeId: "A-B" },
      ],
    });
    expect(v1(engine)).toMatchObject({ phase: "traveling", skippedOrderIds: ["A"], pendingSkipOrderIds: [], legIndex: 1 });
    expect(engine.getOrderAssignments().find((a) => a.orderId === "A")).toMatchObject({ state: "cancelled" });
    engine.advanceTo(100);
    expect(engine.getState().deliveries.map((d) => [d.orderId, d.deliveredAtSimTime])).toEqual([["B", 10]]);
  });

  it("then serves the next order at the same place at that instant", () => {
    const engine = engineWith(undefined, 0, [order("A", "A", { earliest: 10, latest: 20 }), order("A2", "A")]);
    engine.advanceTo(6);
    engine.cancelStopService({ ...request(engine), orderId: "A" });
    expect(engine.getState().deliveries).toMatchObject([{ orderId: "A2", deliveredAtSimTime: 6 }]);
    expect(v1(engine)).toMatchObject({ phase: "traveling", currentEdgeId: "A-D" });
  });

  it("a stop cancelled on the way there is not waited for", () => {
    const engine = engineWith({ earliest: 10, latest: 20 });
    engine.advanceTo(2);
    expect(engine.cancelStopService({ ...request(engine), orderId: "A" })).toEqual({ ok: true });
    engine.advanceTo(100);
    expect(engine.getEvents().some((e) => e.type === "vehicle.waiting")).toBe(false);
    expect(engine.getState().deliveries.map((d) => [d.orderId, d.deliveredAtSimTime])).toEqual([["B", 7]]);
  });

  it("once the window is open the stop is in service and cannot be cancelled", () => {
    const engine = engineWith({ earliest: 10, latest: 20 }, 1);
    engine.advanceTo(10);
    expect(engine.cancelStopService({ ...request(engine), orderId: "A" })).toMatchObject({ ok: false, reason: "ORDER_IN_SERVICE" });
  });

  it("a breakdown ends the wait; after the repair it starts again", () => {
    const engine = engineWith({ earliest: 10, latest: 20 }, 1);
    engine.keepOpen();
    engine.advanceTo(6);
    expect(engine.breakDownVehicle(request(engine))).toMatchObject({ ok: true, releasedOrderIds: ["A", "B"] });
    expect(v1(engine)).toMatchObject({ phase: "broken_down", currentNodeId: "A" });
    expect("waitingUntil" in v1(engine)).toBe(false);

    engine.advanceTo(8);
    const r = request(engine);
    expect(engine.returnToService({ ...r, newRoute: { ...r.expectedRoute, version: 2 } })).toMatchObject({ ok: true });
    expect(v1(engine)).toMatchObject({ phase: "waiting", waitingUntil: 10 });
    engine.advanceTo(12);
    expect(engine.getState().deliveries[0]).toMatchObject({ deliveredAtSimTime: 11, timing: { arrivedAtSimTime: 8, waited: 2 } });
  });

  it("the arrival that counts is the one after the repair", () => {
    const engine = engineWith({ earliest: 10, latest: 20 }, 1);
    engine.keepOpen();
    engine.advanceTo(6);
    engine.breakDownVehicle(request(engine));
    engine.advanceTo(25);
    const r = request(engine);
    const returned = engine.returnToService({ ...r, newRoute: { ...r.expectedRoute, version: 2 } });
    expect(returned).toMatchObject({ ok: true, orderIds: ["A", "B"] });
    engine.close();
    engine.advanceTo(100);
    expect(engine.getState().deliveries[0]).toMatchObject({
      orderId: "A", deliveredAtSimTime: 26, timing: { arrivedAtSimTime: 25, waited: 0, late: 5 },
    });
  });

  it("the route behind a waiting vehicle cannot change, the one ahead can", () => {
    const engine = engineWith({ earliest: 10, latest: 20 });
    engine.advanceTo(6);
    const r = request(engine);
    const [first, second, last] = r.expectedRoute.legs;
    if (first === undefined || second === undefined || last === undefined) throw new Error("legs");
    // Drop B: from A straight home.
    const home = {
      ...r.expectedRoute, version: 2,
      legs: [first, { ...last, legIndex: 1, fromNodeId: "A", edgeIds: ["A-D"], duration: 4 }],
      totalTravelTime: 8,
    };
    expect(engine.replaceCommittedPlan({ ...r, newRoute: home })).toMatchObject({ ok: true });
    expect(v1(engine)).toMatchObject({ phase: "waiting", routeVersion: 2 });
    engine.advanceTo(100);
    expect(engine.getState()).toMatchObject({ completedAtSimTime: 14, deliveries: [{ orderId: "A", deliveredAtSimTime: 10 }] });
  });

  it.each([
    ["ends before it starts", { earliest: 5, latest: 4 }],
    ["starts before 0", { earliest: -1, latest: 4 }],
    ["is not finite", { earliest: 0, latest: Number.POSITIVE_INFINITY }],
  ])("refuses a window that %s", (_label, window) => {
    expect(() => engineWith(window)).toThrow(/Invalid time window for order A/);
    const engine = engineWith(undefined);
    expect(engine.registerOrder("N", window)).toMatchObject({ ok: false, reason: "INVALID_TIME_WINDOW" });
    expect(engine.getOrderAssignments().some((a) => a.orderId === "N")).toBe(false);
  });

  it("knows the window of an order registered later", () => {
    const engine = engineWith(undefined);
    expect(engine.registerOrder("N", { earliest: 30, latest: 31 })).toEqual({ ok: true });
    const leg = { fromNodeId: "D", toNodeId: "C", arrivalOrderId: "N", arrivalSequenceNo: 1, edgeIds: ["D-C"], duration: 4 };
    const sent = engine.dispatchVehicle({
      expectedSimTime: 0,
      route: {
        routeId: "route-v2", vehicleId: "v2", version: 1, depotNodeId: "D", totalTravelTime: 8,
        legs: [
          { ...leg, legIndex: 0, kind: "depot_to_stop" },
          { legIndex: 1, kind: "stop_to_depot", fromNodeId: "C", toNodeId: "D", arrivalOrderId: null, arrivalSequenceNo: null, edgeIds: ["C-D"], duration: 4 },
        ],
      },
    });
    expect(sent.ok).toBe(true);
    engine.advanceTo(100);
    expect(engine.getState().deliveries.at(-1)).toMatchObject({ orderId: "N", deliveredAtSimTime: 30, timing: { waited: 26 } });
  });
});
