import { describe, expect, it } from "vitest";

import { RoadGraph } from "./RoadGraph.js";
import { resolveRepairBoundary } from "./routeRepair.js";
import { projectRoute, runSchedule, tripDeadline, windowProblem, windowsOf, type RouteProjection } from "./schedule.js";
import { SimulationEngine } from "./simulation.js";
import type { Order } from "./types.js";

describe("runSchedule (M12)", () => {
  it("drives, waits, serves and counts lateness", () => {
    // Start 10. X at 14, opens 20: served 20..22. Y at 25, closed 21: 4 late, until 27. Home 30.
    expect(
      runSchedule(
        10,
        [
          { travel: 4, orderId: "X", window: { earliest: 20, latest: 30 } },
          { travel: 3, orderId: "Y", window: { earliest: 0, latest: 21 } },
          { travel: 3, orderId: null },
        ],
        2,
      ),
    ).toEqual({
      returnTime: 30, travel: 10, lateness: 4,
      stops: [
        { orderId: "X", arrival: 14, delivered: 22, late: 0 },
        { orderId: "Y", arrival: 25, delivered: 27, late: 4 },
      ],
    });
  });

  it("a stop without an order takes no time", () => {
    expect(runSchedule(0, [{ travel: 1, orderId: null }, { travel: 2, orderId: null }], 5).returnTime).toBe(3);
  });
});

describe("windowProblem and windowsOf (M12)", () => {
  it("accepts an instant and names every defect", () => {
    expect(windowProblem({ earliest: 3, latest: 3 })).toBeNull();
    expect(windowProblem({ earliest: 4, latest: 3 })).toMatch(/ends before it starts/);
    expect(windowProblem({ earliest: -1, latest: 3 })).toMatch(/starts before 0/);
    expect(windowProblem({ earliest: Number.NaN, latest: 3 })).toMatch(/not finite/);
  });

  it("lists only the orders that have one", () => {
    const orders: Order[] = [
      { id: "a", nodeId: "A", demand: 1, status: "pending" },
      { id: "b", nodeId: "B", demand: 1, status: "pending", window: { earliest: 1, latest: 2 } },
    ];
    expect([...windowsOf(orders)]).toEqual([["b", { earliest: 1, latest: 2 }]]);
  });
});

describe("projectRoute (M12)", () => {
  /** D-A 4, A-B 3 (two edges 1 + 2 through M), B-D 5; A opens at 10; service 1. */
  function setup() {
    const graph = new RoadGraph();
    for (const id of ["D", "A", "M", "B"]) graph.addNode({ id, lat: 0, lng: 0 });
    for (const [a, b, w] of [["D", "A", 4], ["A", "M", 1], ["M", "B", 2], ["B", "D", 5], ["A", "D", 4]] as const) {
      graph.addEdge({ id: `${a}-${b}`, fromNodeId: a, toNodeId: b, baseWeight: w });
    }
    const orders: Order[] = [
      { id: "a", nodeId: "A", demand: 1, status: "pending", window: { earliest: 10, latest: 12 } },
      { id: "b", nodeId: "B", demand: 1, status: "pending", window: { earliest: 0, latest: 9 } },
    ];
    const engine = new SimulationEngine({
      graph, orders,
      depot: { id: "d1", name: "Depot", nodeId: "D" },
      routes: [{ id: "r", vehicleId: "v", version: 1, stops: [{ orderId: "a", sequenceNo: 1 }, { orderId: "b", sequenceNo: 2 }] }],
      vehicles: [{ id: "v", label: "v", capacity: 9, depotId: "d1", status: "idle" }],
      closedEdgePolicy: "block", serviceTimePerStop: 1,
    });
    engine.start();
    const project = (): RouteProjection | null => {
      const snapshot = engine.getRouteProgressSnapshot();
      const route = snapshot.routes[0];
      const state = snapshot.vehicleStates[0];
      if (route === undefined || state === undefined) throw new Error("no route");
      const boundary = resolveRepairBoundary(route, state, graph);
      if (!boundary.ok) throw new Error(boundary.detail);
      return projectRoute({
        route, state, boundary: boundary.boundary?.modifiableFrom ?? null, simTime: snapshot.simTime,
        graph, windows: windowsOf(orders), serviceTimePerStop: 1,
      });
    };
    return { engine, graph, project };
  }
  // a: at 4, served 10..11. b: at 14 (5 late), served until 15. Home 20.
  const truth = { returnTime: 20, lateness: 5 };

  it.each([
    ["on the edge to a", 1.5, 11, 8],
    ["waiting at a", 7, 11, 8],
    ["serving a", 10.25, 11, 8],
    ["on the first edge to b", 11.5, 12, 7],
  ])("is exact %s", (_label, at, decisionTime, travelLeft) => {
    const { engine, project } = setup();
    engine.advanceTo(at);
    expect(project()).toMatchObject({ ...truth, decisionTime, travelAfterDecision: travelLeft, latenessAfterDecision: 5 });
  });

  it("counts a committed stop, but not as something that can change", () => {
    const { engine, project } = setup();
    engine.advanceTo(13); // on the last edge into b
    expect(project()).toMatchObject({
      ...truth, decisionTime: 15, travelAfterDecision: 5, latenessAfterDecision: 0,
      stops: [{ orderId: "b", arrival: 14, delivered: 15, late: 5 }],
    });
  });

  it("uses the locked duration of the current edge and current weights after it", () => {
    const { engine, graph, project } = setup();
    engine.advanceTo(2);
    graph.setTravelTimeMultiplier("D-A", 10);
    graph.setTravelTimeMultiplier("B-D", 2);
    expect(project()).toMatchObject({ returnTime: 25 });
  });

  it("counts a closed road at its base weight, as every planner does", () => {
    const { engine, graph, project } = setup();
    engine.advanceTo(2);
    graph.closeEdge("B-D");
    expect(project()).toMatchObject({ returnTime: 20 });
  });

  it("does not wait or serve at a stop that will be skipped", () => {
    const { engine, project } = setup();
    engine.advanceTo(2);
    const snapshot = engine.getRouteProgressSnapshot();
    engine.cancelStopService({
      vehicleId: "v", orderId: "a", expectedSimTime: 2,
      expectedRoute: snapshot.routes[0] as never, expectedVehicleState: snapshot.vehicleStates[0] as never,
    });
    // b at 7, served until 8, home 13.
    expect(project()).toMatchObject({ returnTime: 13, lateness: 0, stops: [{ orderId: "b", arrival: 7 }] });
  });

  it("has nothing to say about a vehicle that is home, and no decision on its last edge", () => {
    const { engine, project } = setup();
    engine.advanceTo(17);
    expect(project()).toMatchObject({ returnTime: 20, decisionTime: null, stops: [] });
    engine.advanceTo(100);
    expect(project()).toBeNull();
  });

  it("the deadline counts from the departure of the trip", () => {
    const rules = { serviceTimePerStop: 0, maxRouteDuration: 480, latenessWeight: 2 };
    expect(tripDeadline({ departedAtSimTime: 30 }, 100, rules)).toBe(510);
    expect(tripDeadline({ departedAtSimTime: null }, 100, rules)).toBe(580);
  });
});
