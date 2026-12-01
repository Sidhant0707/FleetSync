import { describe, expect, it } from "vitest";
import { resolveRouteCommitment } from "./affectedEntities.js";
import { RoadGraph } from "./RoadGraph.js";
import { expandRoute } from "./routeExpansion.js";
import { SimulationEngine } from "./simulation.js";
import type {
  RouteReplacementRequest,
  SimulationEngineOptions,
  VehicleSimulationState,
} from "./simulation.js";
import type { ExpandedRoute } from "./routeExpansion.js";
import type { SimulationEvent } from "./simulationEvents.js";
import type { Depot, Order, Route, RouteStop, Vehicle } from "./types.js";

function addNode(graph: RoadGraph, id: string): void {
  graph.addNode({ id, lat: 0, lng: 0 });
}

function addEdge(
  graph: RoadGraph,
  from: string,
  to: string,
  weight: number,
): void {
  graph.addEdge({
    id: `${from}-${to}`,
    fromNodeId: from,
    toNodeId: to,
    baseWeight: weight,
  });
}

/**
 * D <-> A, D <-> B, plus a one-way A -> B shortcut.
 * U is reachable from D but cannot return.
 */
function buildGraph(): RoadGraph {
  const graph = new RoadGraph();

  ["D", "A", "B", "U"].forEach((id) => addNode(graph, id));

  addEdge(graph, "D", "A", 5);
  addEdge(graph, "A", "D", 5);
  addEdge(graph, "D", "B", 5);
  addEdge(graph, "B", "D", 5);
  addEdge(graph, "A", "B", 2);
  addEdge(graph, "D", "U", 5);

  return graph;
}

function createDepot(): Depot {
  return { id: "d1", name: "Depot d1", nodeId: "D" };
}

function createVehicle(id: string, capacity = 10): Vehicle {
  return {
    id,
    label: `Vehicle ${id}`,
    capacity,
    depotId: "d1",
    status: "idle",
  };
}

function createOrder(id: string, nodeId: string, demand = 1): Order {
  return { id, nodeId, demand, status: "pending" };
}

function createRoute(vehicleId: string, ...orderIds: readonly string[]): Route {
  const stops: RouteStop[] = orderIds.map((orderId, index) => ({
    orderId,
    sequenceNo: index + 1,
  }));

  return {
    id: `route-${vehicleId}`,
    vehicleId,
    version: 1,
    stops: Object.freeze(stops),
  };
}

/**
 * Single vehicle serving A then B, exactly the plan buildStaticPlan produces
 * for this graph: D -> A (5) -> B (2) -> D (5).
 */
function twoStopSetup(
  overrides: Partial<SimulationEngineOptions> = {},
): SimulationEngineOptions {
  return {
    graph: buildGraph(),
    depot: createDepot(),
    routes: [createRoute("v1", "A", "B")],
    orders: [createOrder("A", "A"), createOrder("B", "B")],
    vehicles: [createVehicle("v1")],
    ...overrides,
  };
}

function summarize(
  events: readonly SimulationEvent[],
): readonly (readonly [number, number, string])[] {
  return events.map((event) => [event.seq, event.simTime, event.type] as const);
}

describe("SimulationEngine", () => {
  describe("lifecycle", () => {
    it("emits the started event and departs the vehicle", () => {
      const engine = new SimulationEngine(twoStopSetup());

      const events = engine.start();

      expect(summarize(events)).toEqual([
        [0, 0, "simulation.started"],
        [1, 0, "vehicle.departed"],
        [2, 0, "vehicle.edge_entered"],
      ]);

      const vehicle = engine.getState().vehicles[0];
      expect(vehicle).toMatchObject({
        phase: "traveling",
        currentNodeId: null,
        currentEdgeId: "D-A",
        edgeDuration: 5,
        edgeElapsed: 0,
        legIndex: 0,
        nextStopSequenceNo: 1,
        departedAtSimTime: 0,
      });
      expect(engine.getState().status).toBe("running");
    });

    it("rejects a second start", () => {
      const engine = new SimulationEngine(twoStopSetup());
      engine.start();

      expect(() => engine.start()).toThrow(
        /Simulation has already been started/,
      );
    });

    it("rejects advancing before start", () => {
      const engine = new SimulationEngine(twoStopSetup());

      expect(() => engine.advanceBy(5)).toThrow(
        /Cannot advance a simulation that has not been started/,
      );
      expect(engine.getState().status).toBe("not_started");
    });

    it("rejects a negative or non-finite delta", () => {
      const engine = new SimulationEngine(twoStopSetup());
      engine.start();

      for (const delta of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => engine.advanceBy(delta)).toThrow(
          /Invalid simulation time delta/,
        );
      }
      expect(engine.getState().simTime).toBe(0);
    });

    it("reports idle_at_depot before start", () => {
      const engine = new SimulationEngine(twoStopSetup());

      expect(engine.getState()).toMatchObject({
        status: "not_started",
        simTime: 0,
        depotNodeId: "D",
      });
      expect(engine.getState().vehicles[0]).toMatchObject({
        phase: "idle_at_depot",
        currentNodeId: "D",
        currentEdgeId: null,
        totalTravelTime: 0,
      });
    });
  });

  describe("movement, delivery and completion", () => {
    it("produces the full deterministic event sequence", () => {
      const engine = new SimulationEngine(twoStopSetup());

      engine.start();
      engine.advanceBy(20);

      expect(summarize(engine.getEvents())).toEqual([
        [0, 0, "simulation.started"],
        [1, 0, "vehicle.departed"],
        [2, 0, "vehicle.edge_entered"],
        [3, 5, "vehicle.edge_completed"],
        [4, 5, "order.served"],
        [5, 5, "vehicle.departed"],
        [6, 5, "vehicle.edge_entered"],
        [7, 7, "vehicle.edge_completed"],
        [8, 7, "order.served"],
        [9, 7, "vehicle.departed"],
        [10, 7, "vehicle.edge_entered"],
        [11, 12, "vehicle.edge_completed"],
        [12, 12, "vehicle.route_completed"],
        [13, 12, "simulation.completed"],
      ]);
    });

    it("holds partial progress in the middle of an edge", () => {
      const engine = new SimulationEngine(twoStopSetup());
      engine.start();

      engine.advanceBy(5);
      const events = engine.advanceBy(1);

      expect(events).toEqual([]);
      expect(engine.getState().simTime).toBe(6);
      expect(engine.getState().vehicles[0]).toMatchObject({
        phase: "traveling",
        currentNodeId: null,
        currentEdgeId: "A-B",
        edgeElapsed: 1,
        edgeDuration: 2,
        edgeProgress: 0.5,
        legIndex: 1,
        completedEdgeIds: ["D-A"],
        servedOrderIds: ["A"],
        totalTravelTime: 6,
      });
    });

    it("serves each order on arrival at its own route stop", () => {
      const engine = new SimulationEngine(twoStopSetup());
      engine.start();
      engine.advanceBy(20);

      expect(engine.getState().deliveries).toEqual([
        {
          orderId: "A",
          nodeId: "A",
          vehicleId: "v1",
          routeId: "route-v1",
          sequenceNo: 1,
          deliveredAtSimTime: 5,
        },
        {
          orderId: "B",
          nodeId: "B",
          vehicleId: "v1",
          routeId: "route-v1",
          sequenceNo: 2,
          deliveredAtSimTime: 7,
        },
      ]);
    });

    it("returns the vehicle to the depot and completes at the makespan", () => {
      const engine = new SimulationEngine(twoStopSetup());
      engine.start();
      engine.advanceBy(100);

      const state = engine.getState();

      expect(state.status).toBe("completed");
      expect(state.simTime).toBe(12);
      expect(state.completedAtSimTime).toBe(12);
      expect(state.vehicles[0]).toMatchObject({
        phase: "completed",
        currentNodeId: "D",
        currentEdgeId: null,
        completedEdgeIds: ["D-A", "A-B", "B-D"],
        completedLegIndexes: [0, 1, 2],
        servedOrderIds: ["A", "B"],
        totalTravelTime: 12,
        completedAtSimTime: 12,
        nextStopSequenceNo: null,
      });
    });

    it("stops the clock and emits nothing once completed", () => {
      const engine = new SimulationEngine(twoStopSetup());
      engine.start();
      engine.advanceBy(100);

      const events = engine.advanceBy(50);

      expect(events).toEqual([]);
      expect(engine.getState().simTime).toBe(12);
      expect(engine.getState().status).toBe("completed");
    });

    it("completes a zero-stop route immediately at start", () => {
      const engine = new SimulationEngine(
        twoStopSetup({
          routes: [createRoute("v1")],
        }),
      );

      const events = engine.start();

      expect(summarize(events)).toEqual([
        [0, 0, "simulation.started"],
        [1, 0, "vehicle.route_completed"],
        [2, 0, "simulation.completed"],
      ]);
      expect(engine.getState()).toMatchObject({
        status: "completed",
        simTime: 0,
        completedAtSimTime: 0,
      });
      expect(engine.getState().vehicles[0]).toMatchObject({
        phase: "completed",
        currentNodeId: "D",
        totalTravelTime: 0,
      });
    });
  });

  describe("zero-duration work", () => {
    it("resolves a zero-duration leg and zero service time without another advanceBy", () => {
      // Two orders on node A: the A -> A leg has no edges and zero duration.
      const engine = new SimulationEngine(
        twoStopSetup({
          routes: [createRoute("v1", "A1", "A2")],
          orders: [createOrder("A1", "A"), createOrder("A2", "A")],
        }),
      );

      engine.start();
      const events = engine.advanceBy(5);

      expect(summarize(events)).toEqual([
        [3, 5, "vehicle.edge_completed"],
        [4, 5, "order.served"],
        [5, 5, "vehicle.departed"],
        [6, 5, "order.served"],
        [7, 5, "vehicle.departed"],
        [8, 5, "vehicle.edge_entered"],
      ]);
      expect(engine.getState().vehicles[0]).toMatchObject({
        servedOrderIds: ["A1", "A2"],
        currentEdgeId: "A-D",
      });
    });

    it("delays delivery by the configured service time", () => {
      const engine = new SimulationEngine(
        twoStopSetup({ serviceTimePerStop: 3 }),
      );

      engine.start();
      engine.advanceBy(100);

      expect(
        engine
          .getState()
          .deliveries.map((delivery) => delivery.deliveredAtSimTime),
      ).toEqual([8, 13]);
      // 12 units of travel plus two three-unit stops.
      expect(engine.getState().simTime).toBe(18);
      expect(engine.getState().vehicles[0]?.totalTravelTime).toBe(12);
    });
  });

  describe("multiple vehicles", () => {
    it("orders same-instant events by ascending vehicleId", () => {
      const engine = new SimulationEngine(
        twoStopSetup({
          routes: [createRoute("v2", "B"), createRoute("v1", "A")],
          orders: [createOrder("A", "A"), createOrder("B", "B")],
          vehicles: [createVehicle("v2"), createVehicle("v1")],
        }),
      );

      engine.start();
      engine.advanceBy(100);

      const vehicleOrderAtDeparture = engine
        .getEvents()
        .filter((event) => event.type === "vehicle.departed" && event.simTime === 0)
        .map((event) => (event.type === "vehicle.departed" ? event.vehicleId : ""));

      expect(vehicleOrderAtDeparture).toEqual(["v1", "v2"]);
      expect(engine.getState().vehicles.map((v) => v.vehicleId)).toEqual([
        "v1",
        "v2",
      ]);
      expect(engine.getState().deliveries.map((d) => d.orderId)).toEqual([
        "A",
        "B",
      ]);
      expect(engine.getState().status).toBe("completed");
      expect(engine.getState().simTime).toBe(10);
    });

    it("completes only after every route has finished", () => {
      // v1: D -> A -> D = 2. v2: D -> B -> D = 10.
      const graph = new RoadGraph();
      ["D", "A", "B"].forEach((id) => addNode(graph, id));
      addEdge(graph, "D", "A", 1);
      addEdge(graph, "A", "D", 1);
      addEdge(graph, "D", "B", 5);
      addEdge(graph, "B", "D", 5);

      const engine = new SimulationEngine(
        twoStopSetup({
          graph,
          routes: [createRoute("v1", "A"), createRoute("v2", "B")],
          orders: [createOrder("A", "A"), createOrder("B", "B")],
          vehicles: [createVehicle("v1"), createVehicle("v2")],
        }),
      );

      engine.start();
      engine.advanceBy(2);

      const midState = engine.getState();
      expect(midState.status).toBe("running");
      expect(midState.vehicles[0]?.phase).toBe("completed");
      expect(midState.vehicles[1]?.phase).toBe("traveling");

      engine.advanceBy(8);

      expect(engine.getState().status).toBe("completed");
      expect(engine.getState().simTime).toBe(10);
      expect(engine.getEvents().at(-1)?.type).toBe("simulation.completed");
    });
  });

  describe("determinism", () => {
    it("is unaffected by how a total delta is partitioned", () => {
      const whole = new SimulationEngine(twoStopSetup());
      whole.start();
      whole.advanceBy(10);

      const split = new SimulationEngine(twoStopSetup());
      split.start();
      split.advanceBy(5);
      split.advanceBy(5);

      const fine = new SimulationEngine(twoStopSetup());
      fine.start();
      for (let i = 0; i < 10; i++) {
        fine.advanceBy(1);
      }

      expect(split.getEvents()).toEqual(whole.getEvents());
      expect(fine.getEvents()).toEqual(whole.getEvents());
      expect(split.getState()).toEqual(whole.getState());
      expect(fine.getState()).toEqual(whole.getState());
    });

    it("produces identical results for identical initial state", () => {
      const first = new SimulationEngine(twoStopSetup());
      const second = new SimulationEngine(twoStopSetup());

      first.start();
      first.advanceBy(100);
      second.start();
      second.advanceBy(100);

      expect(second.getEvents()).toEqual(first.getEvents());
      expect(second.getState()).toEqual(first.getState());
    });

    it("keeps the clock multiplier out of state transitions", () => {
      const normal = new SimulationEngine(twoStopSetup());
      const accelerated = new SimulationEngine(
        twoStopSetup({ clockMultiplier: 60 }),
      );

      normal.start();
      normal.advanceBy(100);
      accelerated.start();
      accelerated.advanceBy(100);

      expect(accelerated.getEvents()).toEqual(normal.getEvents());
      expect(accelerated.getState()).toEqual(normal.getState());
    });
  });

  describe("completed segment immutability", () => {
    it("only ever extends completedEdgeIds and never rewrites earlier snapshots", () => {
      const engine = new SimulationEngine(twoStopSetup());
      engine.start();

      const snapshots: (readonly string[])[] = [];

      engine.advanceBy(5);
      const afterFirst = engine.getState().vehicles[0]?.completedEdgeIds ?? [];
      snapshots.push(afterFirst);

      engine.advanceBy(2);
      snapshots.push(engine.getState().vehicles[0]?.completedEdgeIds ?? []);

      engine.advanceBy(5);
      snapshots.push(engine.getState().vehicles[0]?.completedEdgeIds ?? []);

      expect(snapshots).toEqual([
        ["D-A"],
        ["D-A", "A-B"],
        ["D-A", "A-B", "B-D"],
      ]);

      // Every earlier snapshot remains a strict prefix of every later one,
      // and the array handed out earlier is untouched by later progress.
      for (let i = 0; i < snapshots.length - 1; i++) {
        const earlier = snapshots[i] ?? [];
        const later = snapshots[i + 1] ?? [];
        expect(later.slice(0, earlier.length)).toEqual(earlier);
      }
      expect(afterFirst).toEqual(["D-A"]);
    });

    it("hands out frozen snapshots that cannot be mutated by callers", () => {
      const engine = new SimulationEngine(twoStopSetup());
      engine.start();
      engine.advanceBy(5);

      const state = engine.getState();
      const vehicle = state.vehicles[0];
      expect(vehicle).toBeDefined();
      if (vehicle === undefined) {
        return;
      }

      expect(() => {
        (state as { simTime: number }).simTime = 99;
      }).toThrow();
      expect(() => {
        (vehicle.completedEdgeIds as string[]).push("X-Y");
      }).toThrow();
      expect(() => {
        (vehicle as { phase: string }).phase = "completed";
      }).toThrow();

      expect(engine.getState().vehicles[0]?.completedEdgeIds).toEqual(["D-A"]);
    });
  });

  describe("construction gates", () => {
    it("rejects an infeasible plan", () => {
      expect(
        () =>
          new SimulationEngine(
            twoStopSetup({
              // Demand 99 exceeds the vehicle's capacity of 10.
              orders: [createOrder("A", "A", 99), createOrder("B", "B")],
            }),
          ),
      ).toThrow(/Simulation requires a feasible plan; violations:.*exceeds vehicle capacity/);
    });

    it("rejects a plan whose route cannot return to the depot", () => {
      expect(
        () =>
          new SimulationEngine(
            twoStopSetup({
              routes: [createRoute("v1", "U")],
              orders: [createOrder("U", "U")],
            }),
          ),
      ).toThrow(/Cannot return from last order node U to depot node D/);
    });

    it("rejects an invalid clock multiplier", () => {
      expect(
        () => new SimulationEngine(twoStopSetup({ clockMultiplier: 0 })),
      ).toThrow(/Invalid clock multiplier/);
    });

    it("rejects an invalid service time", () => {
      expect(
        () => new SimulationEngine(twoStopSetup({ serviceTimePerStop: -1 })),
      ).toThrow(/Invalid service time per stop/);
      expect(
        () =>
          new SimulationEngine(
            twoStopSetup({ serviceTimePerStop: Number.NaN }),
          ),
      ).toThrow(/Invalid service time per stop/);
    });

    it("rejects two routes for the same vehicle", () => {
      expect(
        () =>
          new SimulationEngine(
            twoStopSetup({
              routes: [
                { ...createRoute("v1", "A"), id: "route-a" },
                { ...createRoute("v1", "B"), id: "route-b" },
              ],
            }),
          ),
      ).toThrow(
        /Vehicle v1 has more than one route: route-a, route-b/,
      );
    });

    it("rejects a route referencing an unknown vehicle", () => {
      expect(
        () =>
          new SimulationEngine(
            twoStopSetup({
              routes: [createRoute("ghost", "A")],
            }),
          ),
      ).toThrow(/Route route-ghost references unknown vehicle ghost/);
    });

    it("rejects a depot node that is absent from the graph", () => {
      expect(
        () =>
          new SimulationEngine(
            twoStopSetup({
              depot: { id: "d1", name: "Depot d1", nodeId: "missing" },
            }),
          ),
      ).toThrow(/Depot node missing for depot d1 does not exist in graph/);
    });
  });

  describe("caller-owned inputs", () => {
    it("does not mutate the supplied routes, orders or vehicles", () => {
      const options = twoStopSetup({
        routes: [createRoute("v2", "B"), createRoute("v1", "A")],
        orders: [createOrder("A", "A"), createOrder("B", "B")],
        vehicles: [createVehicle("v2"), createVehicle("v1")],
      });

      const before = JSON.stringify({
        routes: options.routes,
        orders: options.orders,
        vehicles: options.vehicles,
      });

      const engine = new SimulationEngine(options);
      engine.start();
      engine.advanceBy(100);

      expect(
        JSON.stringify({
          routes: options.routes,
          orders: options.orders,
          vehicles: options.vehicles,
        }),
      ).toBe(before);

      // Delivery is recorded by the engine, never by rewriting order status.
      expect(options.orders.map((order) => order.status)).toEqual([
        "pending",
        "pending",
      ]);
      expect(options.vehicles.map((vehicle) => vehicle.capacity)).toEqual([
        10, 10,
      ]);
    });
  });
});

describe("SimulationEngine.getRouteProgressSnapshot", () => {
  it("returns the engine's own committed routes with ids, versions and leg order", () => {
    const engine = new SimulationEngine(twoStopSetup());
    engine.start();

    const snapshot = engine.getRouteProgressSnapshot();

    expect(snapshot.routes).toHaveLength(1);
    const route = snapshot.routes[0];
    expect(route).toMatchObject({
      routeId: "route-v1",
      vehicleId: "v1",
      version: 1,
      depotNodeId: "D",
      totalTravelTime: 12,
    });
    expect(
      route?.legs.map((leg) => [
        leg.legIndex,
        leg.kind,
        leg.fromNodeId,
        leg.toNodeId,
        [...leg.edgeIds],
        leg.arrivalOrderId,
        leg.arrivalSequenceNo,
      ]),
    ).toEqual([
      [0, "depot_to_stop", "D", "A", ["D-A"], "A", 1],
      [1, "stop_to_stop", "A", "B", ["A-B"], "B", 2],
      [2, "stop_to_depot", "B", "D", ["B-D"], null, null],
    ]);

    // The very same objects on every call: exposed, not reconstructed.
    expect(engine.getRouteProgressSnapshot().routes[0]).toBe(route);
  });

  it("keeps the committed legs after the graph changes, unlike a fresh expansion", () => {
    const options = twoStopSetup();
    const engine = new SimulationEngine(options);
    engine.start();

    const committed = engine.getRouteProgressSnapshot().routes[0];

    // Closing A-B would send a re-expanded leg A -> B through the depot.
    options.graph.closeEdge("A-B");

    const reExpanded = expandRoute(
      createRoute("v1", "A", "B"),
      new Map(options.orders.map((order) => [order.id, order])),
      "D",
      options.graph,
    );

    expect(reExpanded.ok).toBe(true);
    if (reExpanded.ok) {
      expect(reExpanded.expanded.legs[1]?.edgeIds).toEqual(["A-D", "D-B"]);
    }

    expect(committed?.legs[1]?.edgeIds).toEqual(["A-B"]);
    expect(engine.getRouteProgressSnapshot().routes[0]).toBe(committed);
  });

  it("cannot be used to change the engine", () => {
    const engine = new SimulationEngine(twoStopSetup());
    engine.start();

    const snapshot = engine.getRouteProgressSnapshot();
    const route = snapshot.routes[0];
    const leg = route?.legs[1];
    const state = snapshot.vehicleStates[0];

    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.routes)).toBe(true);
    expect(Object.isFrozen(snapshot.vehicleStates)).toBe(true);
    expect(Object.isFrozen(route)).toBe(true);
    expect(Object.isFrozen(route?.legs)).toBe(true);
    expect(Object.isFrozen(leg)).toBe(true);
    expect(Object.isFrozen(leg?.edgeIds)).toBe(true);
    expect(Object.isFrozen(state)).toBe(true);
    expect(Object.isFrozen(state?.completedEdgeIds)).toBe(true);

    // Every write is refused; none reaches the engine.
    expect(Reflect.set(snapshot.routes, 0, undefined)).toBe(false);
    expect(Reflect.set(route ?? {}, "version", 99)).toBe(false);
    expect(Reflect.set(route?.legs ?? [], 1, undefined)).toBe(false);
    expect(Reflect.set(leg?.edgeIds ?? [], 0, "X")).toBe(false);
    expect(Reflect.set(state ?? {}, "phase", "completed")).toBe(false);

    expect(engine.getRouteProgressSnapshot().routes[0]?.legs[1]?.edgeIds).toEqual([
      "A-B",
    ]);

    engine.advanceBy(100);
    expect(engine.getState().status).toBe("completed");
    expect(engine.getState().simTime).toBe(12);
  });

  it("returns fresh arrays on each call that share the same route objects", () => {
    const engine = new SimulationEngine(twoStopSetup());
    engine.start();

    const first = engine.getRouteProgressSnapshot();
    const second = engine.getRouteProgressSnapshot();

    expect(second).not.toBe(first);
    expect(second.routes).not.toBe(first.routes);
    expect(second.vehicleStates).not.toBe(first.vehicleStates);
    expect(second.routes[0]).toBe(first.routes[0]);
  });

  it("describes one consistent instant: routes, vehicle states and time agree", () => {
    const engine = new SimulationEngine(
      twoStopSetup({
        routes: [createRoute("v2", "B"), createRoute("v1", "A")],
        vehicles: [createVehicle("v2"), createVehicle("v1")],
      }),
    );
    engine.start();
    engine.advanceBy(3);

    const snapshot = engine.getRouteProgressSnapshot();
    const state = engine.getState();

    expect(snapshot.status).toBe(state.status);
    expect(snapshot.simTime).toBe(3);
    expect(snapshot.simTime).toBe(state.simTime);
    expect(snapshot.vehicleStates).toEqual(state.vehicles);

    // Both arrays are sorted by vehicleId and line up index for index.
    expect(snapshot.routes.map((route) => route.vehicleId)).toEqual(["v1", "v2"]);
    expect(snapshot.vehicleStates.map((vehicle) => vehicle.vehicleId)).toEqual([
      "v1",
      "v2",
    ]);
    snapshot.routes.forEach((route, index) => {
      expect(snapshot.vehicleStates[index]).toMatchObject({
        vehicleId: route.vehicleId,
        routeId: route.routeId,
        routeVersion: route.version,
      });
    });
  });

  it("is available before start, with every vehicle idle at the depot", () => {
    const engine = new SimulationEngine(twoStopSetup());

    const snapshot = engine.getRouteProgressSnapshot();

    expect(snapshot.status).toBe("not_started");
    expect(snapshot.simTime).toBe(0);
    expect(snapshot.routes).toHaveLength(1);
    expect(snapshot.vehicleStates[0]).toMatchObject({
      phase: "idle_at_depot",
      currentNodeId: "D",
    });
  });

  it("is taken at a settled instant: a vehicle arriving exactly now has entered its next edge", () => {
    const engine = new SimulationEngine(twoStopSetup());
    engine.start();
    engine.advanceBy(5);

    const snapshot = engine.getRouteProgressSnapshot();

    expect(snapshot.simTime).toBe(5);
    expect(snapshot.vehicleStates[0]).toMatchObject({
      phase: "traveling",
      currentEdgeId: "A-B",
      edgeElapsed: 0,
      legIndex: 1,
      edgeIndexInLeg: 0,
      completedEdgeIds: ["D-A"],
      completedLegIndexes: [0],
      servedOrderIds: ["A"],
    });
  });
});


describe("SimulationEngine.advanceTo", () => {
  function startedEngine(
    overrides: Partial<SimulationEngineOptions> = {},
  ): SimulationEngine {
    const engine = new SimulationEngine(twoStopSetup(overrides));
    engine.start();
    return engine;
  }

  it("lands exactly on 0.9 from 0.2, where adding a computed delta does not", () => {
    // The floating-point fact this method exists to avoid.
    expect(0.2 + (0.9 - 0.2)).not.toBe(0.9);

    const engine = startedEngine();
    engine.advanceBy(0.2);
    expect(engine.getState().simTime).toBe(0.2);

    engine.advanceTo(0.9);

    const state = engine.getState();
    expect(state.simTime).toBe(0.9);
    expect(state.status).toBe("running");
    expect(state.vehicles[0]).toMatchObject({
      phase: "traveling",
      currentEdgeId: "D-A",
    });
    expect(state.vehicles[0]?.edgeElapsed).toBeCloseTo(0.9, 12);
  });

  it("lands exactly on every reachable pair of tenths up to 2.0", () => {
    for (let from = 1; from <= 20; from += 1) {
      for (let to = from + 1; to <= 20; to += 1) {
        const engine = startedEngine();
        engine.advanceTo(from / 10);
        engine.advanceTo(to / 10);

        expect(engine.getState().simTime, `${from / 10} -> ${to / 10}`).toBe(
          to / 10,
        );
      }
    }
  });

  it("stops at each transition on the way and lands exactly on the target", () => {
    const engine = startedEngine();

    const events = engine.advanceTo(7.1);

    expect(engine.getState().simTime).toBe(7.1);
    expect(engine.getState().vehicles[0]?.completedEdgeIds).toEqual([
      "D-A",
      "A-B",
    ]);
    // Transitions keep their own exact instants (5 and 7), not the target's.
    expect(
      events
        .filter((event) => event.type === "vehicle.edge_completed")
        .map((event) => event.simTime),
    ).toEqual([5, 7]);
  });

  it("matches advanceBy on integer times: same events, same state", () => {
    const byTarget = startedEngine();
    const byDelta = startedEngine();

    const targetEvents = byTarget.advanceTo(5);
    const deltaEvents = byDelta.advanceBy(5);

    expect(targetEvents).toEqual(deltaEvents);
    expect(byTarget.getState()).toEqual(byDelta.getState());
    // Same-instant transitions are settled before returning.
    expect(byTarget.getState().vehicles[0]).toMatchObject({
      currentEdgeId: "A-B",
      edgeElapsed: 0,
      servedOrderIds: ["A"],
    });
  });

  it("is a no-op when the target equals the current time", () => {
    const engine = startedEngine();
    engine.advanceTo(3);
    const before = engine.getState();

    expect(engine.advanceTo(3)).toEqual([]);
    expect(engine.getState()).toEqual(before);
  });

  it("rejects an unstarted engine, a past target, and a non-finite target", () => {
    const unstarted = new SimulationEngine(twoStopSetup());
    expect(() => unstarted.advanceTo(1)).toThrow(/has not been started/);

    const engine = startedEngine();
    engine.advanceTo(3);
    expect(() => engine.advanceTo(2.9)).toThrow(/Invalid simulation target time/);
    for (const target of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(() => engine.advanceTo(target)).toThrow(
        /Invalid simulation target time/,
      );
    }
    expect(engine.getState().simTime).toBe(3);
  });

  it("stops at the makespan when the plan completes before the target", () => {
    const engine = startedEngine();

    const events = engine.advanceTo(100);

    expect(engine.getState()).toMatchObject({ status: "completed", simTime: 12 });
    expect(events.at(-1)?.type).toBe("simulation.completed");

    // Completed: a later target changes nothing and emits nothing.
    expect(engine.advanceTo(200)).toEqual([]);
    expect(engine.getState().simTime).toBe(12);
    // A target in the past is still invalid.
    expect(() => engine.advanceTo(5)).toThrow(/Invalid simulation target time/);
  });

  it("stops where the engine stalls on a closed edge instead of reaching the target", () => {
    const options = twoStopSetup();
    // Close after construction: routes are expanded at construction, so the
    // committed route still uses A-B, as it does for an operational closure.
    const engine = new SimulationEngine(options);
    engine.start();
    options.graph.closeEdge("A-B");

    const events = engine.advanceTo(10);

    expect(events.at(-1)?.type).toBe("vehicle.edge_entered");
    expect(engine.getState().status).toBe("running");
    expect(engine.getState().simTime).toBe(5);
    expect(engine.getState().vehicles[0]).toMatchObject({
      currentEdgeId: "A-B",
      edgeDuration: Number.POSITIVE_INFINITY,
    });
    // Repeating the request is stable and does not throw.
    expect(engine.advanceTo(10)).toEqual([]);
    expect(engine.getState().simTime).toBe(5);
  });
});

describe("SimulationEngine closedEdgePolicy", () => {
  function blockSetup(
    overrides: Partial<SimulationEngineOptions> = {},
  ): SimulationEngineOptions {
    return twoStopSetup({ closedEdgePolicy: "block", ...overrides });
  }

  /** Every vehicle's state must still be a valid commitment for its route. */
  function expectConsistent(engine: SimulationEngine): void {
    const snapshot = engine.getRouteProgressSnapshot();
    snapshot.routes.forEach((route, index) => {
      const state = snapshot.vehicleStates[index];
      if (state === undefined) {
        throw new Error("missing vehicle state");
      }
      const result = resolveRouteCommitment(route, state);
      if (!result.ok) {
        throw new Error(result.detail);
      }
    });
  }

  function enteredEdges(engine: SimulationEngine): readonly string[] {
    return engine
      .getEvents()
      .flatMap((event) =>
        event.type === "vehicle.edge_entered" ? [event.edgeId] : [],
      );
  }

  /** D-A, A-B, B-D with B-D closed after construction, blocked at B at t=7. */
  function blockedAtB(): {
    engine: SimulationEngine;
    graph: RoadGraph;
    options: SimulationEngineOptions;
  } {
    const options = blockSetup();
    const engine = new SimulationEngine(options);
    engine.start();
    options.graph.closeEdge("B-D");
    engine.advanceTo(7);
    return { engine, graph: options.graph, options };
  }

  describe("policy option", () => {
    it("defaults to stall and accepts block", () => {
      expect(new SimulationEngine(twoStopSetup()).closedEdgePolicy).toBe(
        "stall",
      );
      expect(new SimulationEngine(blockSetup()).closedEdgePolicy).toBe(
        "block",
      );
    });

    it("rejects an unknown policy", () => {
      expect(
        () =>
          new SimulationEngine(
            twoStopSetup({
              closedEdgePolicy: "skip" as unknown as "block",
            }),
          ),
      ).toThrow(/Invalid closed-edge policy/);
    });
  });

  describe("block mode gate", () => {
    it("refuses a closed edge at a leg start and holds the vehicle at the node", () => {
      const { engine } = blockedAtB();

      const types = engine
        .getEvents()
        .filter((event) => event.simTime === 7)
        .map((event) => event.type);
      expect(types).toEqual([
        "vehicle.edge_completed",
        "order.served",
        "vehicle.departed",
        "vehicle.blocked",
      ]);

      const blocked = engine.getEvents().at(-1);
      expect(blocked).toMatchObject({
        type: "vehicle.blocked",
        simTime: 7,
        vehicleId: "v1",
        routeId: "route-v1",
        legIndex: 2,
        edgeIndexInLeg: 0,
        edgeId: "B-D",
        nodeId: "B",
      });

      expect(engine.getState().vehicles[0]).toMatchObject({
        phase: "blocked",
        currentNodeId: "B",
        currentEdgeId: null,
        edgeDuration: null,
        edgeElapsed: 0,
        legIndex: 2,
        edgeIndexInLeg: 0,
        completedEdgeIds: ["D-A", "A-B"],
        completedLegIndexes: [0, 1],
        servedOrderIds: ["A", "B"],
        completedAtSimTime: null,
      });

      // Never entered: no edge_entered for B-D at all.
      expect(enteredEdges(engine)).toEqual(["D-A", "A-B"]);
      expectConsistent(engine);
    });

    it("is resolved by M2 as nothing in flight, the refused edge modifiable", () => {
      const { engine } = blockedAtB();
      const snapshot = engine.getRouteProgressSnapshot();
      const route = snapshot.routes[0];
      const state = snapshot.vehicleStates[0];
      if (route === undefined || state === undefined) {
        throw new Error("missing snapshot entry");
      }

      expect(resolveRouteCommitment(route, state)).toEqual({
        ok: true,
        commitment: {
          routeId: "route-v1",
          vehicleId: "v1",
          routeVersion: 1,
          phase: "blocked",
          inFlight: null,
          modifiableFrom: { legIndex: 2, edgeIndexInLeg: 0 },
        },
      });
    });

    it("refuses the very first edge at start and holds the vehicle at the depot", () => {
      const options = blockSetup();
      const engine = new SimulationEngine(options);
      options.graph.closeEdge("D-A");

      expect(summarize(engine.start())).toEqual([
        [0, 0, "simulation.started"],
        [1, 0, "vehicle.departed"],
        [2, 0, "vehicle.blocked"],
      ]);
      expect(engine.getState().vehicles[0]).toMatchObject({
        phase: "blocked",
        currentNodeId: "D",
        legIndex: 0,
        edgeIndexInLeg: 0,
        departedAtSimTime: 0,
        completedEdgeIds: [],
      });
      expectConsistent(engine);
    });

    it("refuses a closed edge in the middle of a multi-edge leg", () => {
      // Serving B only, D-B removed: leg 0 is D-A, A-B; leg 1 is B-A, A-D.
      const graph = new RoadGraph();
      ["D", "A", "B"].forEach((id) => addNode(graph, id));
      addEdge(graph, "D", "A", 5);
      addEdge(graph, "A", "D", 5);
      addEdge(graph, "A", "B", 2);
      addEdge(graph, "B", "A", 2);

      const engine = new SimulationEngine({
        graph,
        depot: createDepot(),
        routes: [createRoute("v1", "B")],
        orders: [createOrder("B", "B")],
        vehicles: [createVehicle("v1")],
        closedEdgePolicy: "block",
      });
      engine.start();
      graph.closeEdge("A-B");

      expect(engine.advanceTo(5).map((event) => event.type)).toEqual([
        "vehicle.edge_completed",
        "vehicle.blocked",
      ]);
      expect(engine.getState().vehicles[0]).toMatchObject({
        phase: "blocked",
        currentNodeId: "A",
        legIndex: 0,
        edgeIndexInLeg: 1,
        completedEdgeIds: ["D-A"],
        completedLegIndexes: [],
        servedOrderIds: [],
      });
      expectConsistent(engine);

      // Reopen and resume mid-leg.
      graph.reopenEdge("A-B");
      engine.retryBlockedVehicles();
      engine.advanceTo(100);
      expect(engine.getState()).toMatchObject({
        status: "completed",
        simTime: 14,
      });
      expect(engine.getState().vehicles[0]?.completedEdgeIds).toEqual([
        "D-A",
        "A-B",
        "B-A",
        "A-D",
      ]);
    });

    it("never re-checks or interrupts an edge that was already entered", () => {
      const options = blockSetup();
      const engine = new SimulationEngine(options);
      engine.start();
      engine.advanceTo(5); // A served, A-B entered at t=5

      options.graph.closeEdge("A-B");
      expect(engine.getState().vehicles[0]).toMatchObject({
        phase: "traveling",
        currentEdgeId: "A-B",
        edgeDuration: 2,
      });

      engine.advanceTo(6);
      expect(engine.getState().vehicles[0]).toMatchObject({
        phase: "traveling",
        currentEdgeId: "A-B",
        edgeDuration: 2,
        edgeElapsed: 1,
      });

      engine.advanceTo(100);
      expect(engine.getState()).toMatchObject({
        status: "completed",
        simTime: 12,
      });
      expect(
        engine.getEvents().some((event) => event.type === "vehicle.blocked"),
      ).toBe(false);
    });

    it("leaves a retimed edge's locked duration untouched while in flight", () => {
      const options = blockSetup();
      const engine = new SimulationEngine(options);
      engine.start();
      engine.advanceTo(5);

      options.graph.setTravelTimeMultiplier("A-B", 10);
      engine.advanceTo(100);

      expect(engine.getState().simTime).toBe(12);
    });

    it("lets the stall policy behave exactly as before", () => {
      const options = twoStopSetup();
      const engine = new SimulationEngine(options);
      engine.start();
      options.graph.closeEdge("B-D");

      engine.advanceTo(30);

      expect(engine.getState().simTime).toBe(7);
      expect(engine.getState().vehicles[0]).toMatchObject({
        phase: "traveling",
        currentEdgeId: "B-D",
        edgeDuration: Number.POSITIVE_INFINITY,
      });
      expect(
        engine.getEvents().some((event) => event.type === "vehicle.blocked"),
      ).toBe(false);
    });
  });

  describe("time while blocked", () => {
    it("advances to the target and never completes the simulation", () => {
      const { engine } = blockedAtB();

      expect(engine.advanceTo(20)).toEqual([]);
      expect(engine.getState()).toMatchObject({
        status: "running",
        simTime: 20,
        completedAtSimTime: null,
      });

      expect(engine.advanceBy(5)).toEqual([]);
      expect(engine.getState().simTime).toBe(25);
      expect(engine.getState().vehicles[0]?.phase).toBe("blocked");
      expect(
        engine.getEvents().some((event) => event.type === "simulation.completed"),
      ).toBe(false);
      expectConsistent(engine);
    });

    it("keeps other vehicles running and still reaches the target", () => {
      const options = blockSetup({
        routes: [createRoute("v1", "A", "B"), createRoute("v2", "C")],
        orders: [
          createOrder("A", "A"),
          createOrder("B", "B"),
          createOrder("C", "A"),
        ],
        vehicles: [createVehicle("v1"), createVehicle("v2")],
      });
      const engine = new SimulationEngine(options);
      engine.start();
      options.graph.closeEdge("B-D");

      engine.advanceTo(30);

      const [v1, v2] = engine.getState().vehicles;
      expect(v1).toMatchObject({ phase: "blocked", currentNodeId: "B" });
      expect(v2).toMatchObject({ phase: "completed", completedAtSimTime: 10 });
      expect(engine.getState()).toMatchObject({
        status: "running",
        simTime: 30,
      });
      expectConsistent(engine);
    });
  });

  describe("retryBlockedVehicles", () => {
    it("resumes the original route once the edge is reopened", () => {
      const { engine, graph } = blockedAtB();
      engine.advanceTo(20);
      graph.reopenEdge("B-D");

      const events = engine.retryBlockedVehicles();

      expect(summarize(events).map(([, time, type]) => [time, type])).toEqual([
        [20, "vehicle.unblocked"],
        [20, "vehicle.edge_entered"],
      ]);
      expect(events[0]).toMatchObject({
        vehicleId: "v1",
        legIndex: 2,
        edgeIndexInLeg: 0,
        edgeId: "B-D",
        nodeId: "B",
      });
      expect(events[1]).toMatchObject({ edgeId: "B-D", edgeDuration: 5 });
      expect(engine.getState().simTime).toBe(20);
      expectConsistent(engine);

      engine.advanceTo(100);
      expect(engine.getState()).toMatchObject({
        status: "completed",
        simTime: 25,
        completedAtSimTime: 25,
      });
      expect(engine.getState().vehicles[0]).toMatchObject({
        completedEdgeIds: ["D-A", "A-B", "B-D"],
        servedOrderIds: ["A", "B"],
      });
      expectConsistent(engine);
    });

    it("locks the weight current at re-entry", () => {
      const { engine, graph } = blockedAtB();
      graph.reopenEdge("B-D");
      graph.setTravelTimeMultiplier("B-D", 2);

      const events = engine.retryBlockedVehicles();

      expect(events[1]).toMatchObject({ edgeId: "B-D", edgeDuration: 10 });
      engine.advanceTo(100);
      expect(engine.getState().simTime).toBe(17);
    });

    it("is a no-op while the edge is still closed", () => {
      const { engine } = blockedAtB();
      const before = engine.getState();
      const eventCount = engine.getEvents().length;

      expect(engine.retryBlockedVehicles()).toEqual([]);
      expect(engine.getState()).toEqual(before);
      expect(engine.getEvents()).toHaveLength(eventCount);
    });

    it("is a no-op without blocked vehicles and rejects an unstarted engine", () => {
      const engine = new SimulationEngine(blockSetup());
      expect(() => engine.retryBlockedVehicles()).toThrow(
        /before the simulation has started/,
      );

      engine.start();
      const before = engine.getState();
      expect(engine.retryBlockedVehicles()).toEqual([]);
      expect(engine.getState()).toEqual(before);
    });

    it("retries in ascending vehicleId order and only those whose edge is open", () => {
      // v1 serves A then B (blocked on B-D); v2 serves C at A (blocked on A-D).
      const options = blockSetup({
        routes: [createRoute("v2", "C"), createRoute("v1", "A", "B")],
        orders: [
          createOrder("A", "A"),
          createOrder("B", "B"),
          createOrder("C", "A"),
        ],
        vehicles: [createVehicle("v1"), createVehicle("v2")],
      });
      const engine = new SimulationEngine(options);
      engine.start();
      options.graph.closeEdge("B-D");
      options.graph.closeEdge("A-D");
      engine.advanceTo(10);

      expect(engine.getState().vehicles.map((v) => v.phase)).toEqual([
        "blocked",
        "blocked",
      ]);

      options.graph.reopenEdge("A-D");
      options.graph.reopenEdge("B-D");
      const events = engine.retryBlockedVehicles();
      expect(
        events
          .filter((event) => event.type === "vehicle.unblocked")
          .map((event) => ("vehicleId" in event ? event.vehicleId : "")),
      ).toEqual(["v1", "v2"]);

      engine.advanceTo(100);
      expect(engine.getState().status).toBe("completed");
    });
  });

  describe("determinism", () => {
    it("produces identical events and state for identical runs", () => {
      function run(): unknown {
        const { engine, graph } = blockedAtB();
        engine.advanceTo(12);
        graph.reopenEdge("B-D");
        engine.retryBlockedVehicles();
        engine.advanceTo(100);
        return { events: engine.getEvents(), state: engine.getState() };
      }

      expect(run()).toEqual(run());
    });
  });
});

describe("SimulationEngine.replaceCommittedRoute", () => {
  /** buildGraph() plus a B -> A (2) edge, so B can leave via A. */
  function g2(): RoadGraph {
    const graph = buildGraph();
    addEdge(graph, "B", "A", 2);
    return graph;
  }

  function setup(
    overrides: Partial<SimulationEngineOptions> = {},
  ): { engine: SimulationEngine; graph: RoadGraph } {
    const graph = g2();
    const engine = new SimulationEngine(
      twoStopSetup({ graph, closedEdgePolicy: "block", ...overrides }),
    );
    engine.start();
    return { engine, graph };
  }

  /** Copy of `route` with some legs' edges replaced; unfrozen on purpose. */
  function withLegs(
    route: ExpandedRoute,
    legEdges: Readonly<Record<number, readonly string[]>>,
    versionDelta = 1,
  ): ExpandedRoute {
    return {
      ...route,
      version: route.version + versionDelta,
      legs: route.legs.map((leg) => ({
        ...leg,
        edgeIds: [...(legEdges[leg.legIndex] ?? leg.edgeIds)],
      })),
    };
  }

  function request(
    engine: SimulationEngine,
    legEdges: Readonly<Record<number, readonly string[]>>,
    vehicleIndex = 0,
  ): RouteReplacementRequest {
    const snapshot = engine.getRouteProgressSnapshot();
    const route = snapshot.routes[vehicleIndex];
    const state = snapshot.vehicleStates[vehicleIndex];
    if (route === undefined || state === undefined) {
      throw new Error("missing snapshot entry");
    }

    return {
      vehicleId: route.vehicleId,
      expectedSimTime: snapshot.simTime,
      expectedRoute: route,
      expectedVehicleState: state,
      newRoute: withLegs(route, legEdges),
    };
  }

  function expectRejected(
    engine: SimulationEngine,
    req: RouteReplacementRequest,
    reason: string,
    detail?: RegExp,
  ): void {
    const before = engine.getRouteProgressSnapshot();
    const eventCount = engine.getEvents().length;

    const result = engine.replaceCommittedRoute(req);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe(reason);
      if (detail !== undefined) {
        expect(detail.test(result.detail)).toBe(true);
      }
    }

    // Byte-identical engine: same route objects, same states, no events.
    const after = engine.getRouteProgressSnapshot();
    expect(after).toEqual(before);
    after.routes.forEach((route, index) => {
      expect(route === before.routes[index]).toBe(true);
    });
    expect(engine.getEvents()).toHaveLength(eventCount);
  }

  function expectConsistent(engine: SimulationEngine): void {
    const snapshot = engine.getRouteProgressSnapshot();
    snapshot.routes.forEach((route, index) => {
      const state = snapshot.vehicleStates[index];
      if (state === undefined) {
        throw new Error("missing vehicle state");
      }
      const result = resolveRouteCommitment(route, state);
      if (!result.ok) {
        throw new Error(result.detail);
      }
    });
  }

  function isDeepFrozen(value: unknown): boolean {
    if (typeof value !== "object" || value === null) {
      return true;
    }
    return (
      Object.isFrozen(value) &&
      Object.values(value).every((child) => isDeepFrozen(child))
    );
  }

  function enteredEdges(engine: SimulationEngine): readonly string[] {
    return engine
      .getEvents()
      .flatMap((event) =>
        event.type === "vehicle.edge_entered" ? [event.edgeId] : [],
      );
  }

  describe("critical scenario: D -> A -> B -> D, B-D closed at t=5", () => {
    it("repairs the future leg while A-B stays in flight with its locked duration", () => {
      const { engine, graph } = setup();
      engine.advanceTo(5);
      graph.closeEdge("B-D");
      const before = engine.getState().vehicles[0];

      const result = engine.replaceCommittedRoute(
        request(engine, { 2: ["B-A", "A-D"] }),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.events).toEqual([]);
      expect(result.route.version).toBe(2);
      expect(result.route.legs.map((leg) => leg.edgeIds)).toEqual([
        ["D-A"],
        ["A-B"],
        ["B-A", "A-D"],
      ]);
      expect(isDeepFrozen(result.route)).toBe(true);

      // Same physical state; only the committed path version moved.
      expect(engine.getState().vehicles[0]).toEqual({
        ...before,
        routeVersion: 2,
      });
      expect(engine.getState().vehicles[0]).toMatchObject({
        phase: "traveling",
        currentEdgeId: "A-B",
        edgeDuration: 2,
        edgeElapsed: 0,
        completedEdgeIds: ["D-A"],
        servedOrderIds: ["A"],
      });
      expect(engine.getRouteProgressSnapshot().routes[0] === result.route).toBe(
        true,
      );
      expectConsistent(engine);

      engine.advanceTo(7);
      expect(engine.getState().vehicles[0]).toMatchObject({
        currentEdgeId: "B-A",
        servedOrderIds: ["A", "B"],
      });
      expectConsistent(engine);

      engine.advanceTo(100);
      expect(engine.getState()).toMatchObject({
        status: "completed",
        simTime: 14,
      });
      expect(engine.getState().vehicles[0]?.completedEdgeIds).toEqual([
        "D-A",
        "A-B",
        "B-A",
        "A-D",
      ]);
      expect(enteredEdges(engine)).not.toContain("B-D");
      expect(
        engine.getEvents().some((event) => event.type === "vehicle.blocked"),
      ).toBe(false);
      expectConsistent(engine);
    });

    it("accepts a preserved prefix whose edges are now closed", () => {
      const { engine, graph } = setup();
      engine.advanceTo(5);
      graph.closeEdge("D-A"); // completed
      graph.closeEdge("A-B"); // in flight
      graph.closeEdge("B-D"); // future

      const result = engine.replaceCommittedRoute(
        request(engine, { 2: ["B-A", "A-D"] }),
      );

      expect(result.ok).toBe(true);
      // The in-flight traversal is not interrupted by its own closure.
      engine.advanceTo(100);
      expect(engine.getState().simTime).toBe(14);
    });

    it("repairs before the vehicle reaches the affected leg (closure at t=3)", () => {
      const { engine, graph } = setup();
      engine.advanceTo(3);
      graph.closeEdge("A-B");

      const result = engine.replaceCommittedRoute(
        request(engine, { 1: ["A-D", "D-B"] }),
      );

      expect(result.ok).toBe(true);
      engine.advanceTo(100);
      expect(engine.getState()).toMatchObject({
        status: "completed",
        simTime: 20,
      });
      expect(engine.getState().vehicles[0]?.completedEdgeIds).toEqual([
        "D-A",
        "A-D",
        "D-B",
        "B-D",
      ]);
      expect(engine.getState().vehicles[0]?.servedOrderIds).toEqual(["A", "B"]);
    });
  });

  describe("phase boundaries", () => {
    it("keeps a mid-leg in-flight edge and re-paths only the rest of that leg", () => {
      // Serving B only: leg 0 is D-A, A-B; an alternative A-X-B exists.
      const graph = new RoadGraph();
      ["D", "A", "B", "X"].forEach((id) => addNode(graph, id));
      addEdge(graph, "D", "A", 5);
      addEdge(graph, "A", "D", 5);
      addEdge(graph, "A", "B", 2);
      addEdge(graph, "B", "A", 2);
      addEdge(graph, "A", "X", 1);
      addEdge(graph, "X", "B", 2);

      const engine = new SimulationEngine({
        graph,
        depot: createDepot(),
        routes: [createRoute("v1", "B")],
        orders: [createOrder("B", "B")],
        vehicles: [createVehicle("v1")],
        closedEdgePolicy: "block",
      });
      engine.start();
      engine.advanceTo(2); // on D-A, position (0,0)
      graph.closeEdge("A-B");

      // Touching the in-flight edge is refused.
      expectRejected(
        engine,
        request(engine, { 0: ["D-B"] }),
        "INVALID_ROUTE",
        /preserved edge 0/,
      );

      const result = engine.replaceCommittedRoute(
        request(engine, { 0: ["D-A", "A-X", "X-B"] }),
      );
      expect(result.ok).toBe(true);
      expect(engine.getState().vehicles[0]).toMatchObject({
        currentEdgeId: "D-A",
        edgeElapsed: 2,
        edgeDuration: 5,
      });

      engine.advanceTo(100);
      expect(engine.getState().vehicles[0]?.completedEdgeIds).toEqual([
        "D-A",
        "A-X",
        "X-B",
        "B-A",
        "A-D",
      ]);
      expect(engine.getState().simTime).toBe(15);
    });

    it("refuses to change the leg of the in-flight edge before the boundary", () => {
      const { engine, graph } = setup();
      engine.advanceTo(5); // A-B in flight, the only edge of leg 1
      graph.closeEdge("B-D");

      expectRejected(
        engine,
        request(engine, { 1: ["A-D", "D-B"], 2: ["B-A", "A-D"] }),
        "INVALID_ROUTE",
        /Leg 1/,
      );
    });

    it("re-paths the next leg of a servicing vehicle and leaves service untouched", () => {
      const { engine, graph } = setup({ serviceTimePerStop: 3 });
      engine.advanceTo(6); // servicing A until t=8
      graph.closeEdge("A-B");
      const before = engine.getState().vehicles[0];
      expect(before?.phase).toBe("servicing");

      const result = engine.replaceCommittedRoute(
        request(engine, { 1: ["A-D", "D-B"] }),
      );

      expect(result.ok).toBe(true);
      expect(engine.getState().vehicles[0]).toEqual({
        ...before,
        routeVersion: 2,
      });

      engine.advanceTo(100);
      // service 5-8, A-D 8-13, D-B 13-18, service 18-21, B-D 21-26
      expect(engine.getState().simTime).toBe(26);
      expect(engine.getState().deliveries.map((d) => d.deliveredAtSimTime)).toEqual(
        [8, 21],
      );
    });

    it("resumes a blocked vehicle at once along the new route", () => {
      const graph = g2();
      const engine = new SimulationEngine(
        twoStopSetup({ graph, closedEdgePolicy: "block" }),
      );
      engine.start();
      graph.closeEdge("B-D");
      engine.advanceTo(7);
      expect(engine.getState().vehicles[0]?.phase).toBe("blocked");

      const result = engine.replaceCommittedRoute(
        request(engine, { 2: ["B-A", "A-D"] }),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(
        result.events.map((event) => [event.simTime, event.type]),
      ).toEqual([
        [7, "vehicle.unblocked"],
        [7, "vehicle.edge_entered"],
      ]);
      expect(result.events[1]).toMatchObject({ edgeId: "B-A", edgeDuration: 2 });
      expect(engine.getState().vehicles[0]).toMatchObject({
        phase: "traveling",
        currentEdgeId: "B-A",
        legIndex: 2,
        edgeIndexInLeg: 0,
      });
      expectConsistent(engine);

      engine.advanceTo(100);
      expect(engine.getState()).toMatchObject({
        status: "completed",
        simTime: 14,
      });
    });
  });

  describe("structural validation", () => {
    function atFive(): { engine: SimulationEngine; graph: RoadGraph } {
      const fixture = setup();
      fixture.engine.advanceTo(5);
      fixture.graph.closeEdge("B-D");
      return fixture;
    }

    it("rejects a closed edge in the modifiable suffix", () => {
      const { engine, graph } = atFive();
      graph.closeEdge("A-D");
      expectRejected(
        engine,
        request(engine, { 2: ["B-A", "A-D"] }),
        "INVALID_ROUTE",
        /closed edge A-D/,
      );
    });

    it("rejects an unknown, non-contiguous or wrongly ending suffix", () => {
      const { engine } = atFive();
      expectRejected(
        engine,
        request(engine, { 2: ["B-Z"] }),
        "INVALID_ROUTE",
        /unknown edge/,
      );
      expectRejected(
        engine,
        request(engine, { 2: ["A-D"] }),
        "INVALID_ROUTE",
        /not contiguous/,
      );
      expectRejected(
        engine,
        request(engine, { 2: ["B-A"] }),
        "INVALID_ROUTE",
        /ends at A/,
      );
    });

    it("rejects a completed leg being changed", () => {
      const { engine } = atFive();
      expectRejected(
        engine,
        request(engine, { 0: ["D-B", "B-A"], 2: ["B-A", "A-D"] }),
        "INVALID_ROUTE",
        /Leg 0/,
      );
    });

    it("rejects a same-length swap inside a committed leg", () => {
      const { engine } = atFive();
      // Leg 0 is completed; D-U has the same length but is a different edge.
      expectRejected(
        engine,
        request(engine, { 0: ["D-U"], 2: ["B-A", "A-D"] }),
        "INVALID_ROUTE",
        /alters preserved edge 0/,
      );
      // Leg 1 holds the in-flight A-B; swapping it is refused the same way.
      expectRejected(
        engine,
        request(engine, { 1: ["A-D"], 2: ["B-A", "A-D"] }),
        "INVALID_ROUTE",
        /alters preserved edge 0/,
      );
    });

    it("rejects an unchanged path", () => {
      const { engine, graph } = atFive();
      graph.reopenEdge("B-D");
      expectRejected(
        engine,
        request(engine, {}),
        "INVALID_ROUTE",
        /does not change/,
      );
    });

    it("rejects any version other than old + 1", () => {
      const { engine } = atFive();
      for (const delta of [0, 2, -1]) {
        const req = request(engine, {});
        expectRejected(
          engine,
          {
            ...req,
            newRoute: withLegs(req.expectedRoute, { 2: ["B-A", "A-D"] }, delta),
          },
          "INVALID_ROUTE",
          /version must be 2/,
        );
      }
    });

    it("rejects a changed stop sequence or identity", () => {
      const { engine } = atFive();
      const base = request(engine, { 2: ["B-A", "A-D"] });
      const legs = base.newRoute.legs;

      const variants: ExpandedRoute[] = [
        { ...base.newRoute, routeId: "route-other" },
        { ...base.newRoute, vehicleId: "v9" },
        { ...base.newRoute, depotNodeId: "A" },
        { ...base.newRoute, legs: legs.slice(0, 2) },
        {
          ...base.newRoute,
          legs: legs.map((leg) =>
            leg.legIndex === 1 ? { ...leg, arrivalOrderId: "A" } : leg,
          ),
        },
        {
          ...base.newRoute,
          legs: legs.map((leg) =>
            leg.legIndex === 2 ? { ...leg, toNodeId: "A" } : leg,
          ),
        },
        {
          ...base.newRoute,
          legs: legs.map((leg) =>
            leg.legIndex === 2 ? { ...leg, kind: "stop_to_stop" } : leg,
          ),
        },
        {
          ...base.newRoute,
          legs: legs.map((leg) =>
            leg.legIndex === 2 ? { ...leg, duration: Number.NaN } : leg,
          ),
        },
      ];

      for (const newRoute of variants) {
        expectRejected(engine, { ...base, newRoute }, "INVALID_ROUTE");
      }
    });
  });

  describe("stale-snapshot guards", () => {
    function atFive(): { engine: SimulationEngine; graph: RoadGraph } {
      const fixture = setup();
      fixture.engine.advanceTo(5);
      fixture.graph.closeEdge("B-D");
      return fixture;
    }

    it("rejects a different simulation time", () => {
      const { engine } = atFive();
      const req = request(engine, { 2: ["B-A", "A-D"] });
      engine.advanceTo(6);
      expectRejected(
        engine,
        { ...req, expectedVehicleState: engine.getState().vehicles[0] as VehicleSimulationState },
        "STALE_SIM_TIME",
      );
    });

    it("rejects a structurally equal copy of the route (identity, not shape)", () => {
      const { engine } = atFive();
      const req = request(engine, { 2: ["B-A", "A-D"] });
      expectRejected(
        engine,
        { ...req, expectedRoute: { ...req.expectedRoute } },
        "STALE_ROUTE",
      );
    });

    it("rejects a second plan made from the pre-repair snapshot", () => {
      const { engine } = atFive();
      const first = request(engine, { 2: ["B-A", "A-D"] });
      const second = request(engine, { 2: ["B-A", "A-D"] });

      expect(engine.replaceCommittedRoute(first).ok).toBe(true);
      expectRejected(engine, second, "STALE_ROUTE");
      // The pre-repair state no longer matches the committed route in M2.
      const route = engine.getRouteProgressSnapshot().routes[0];
      if (route === undefined) {
        throw new Error("missing route");
      }
      const stale = resolveRouteCommitment(route, first.expectedVehicleState);
      expect(stale.ok).toBe(false);
      if (!stale.ok) {
        expect(stale.reason).toBe("ROUTE_STATE_MISMATCH");
      }
    });

    const FIELD_CHANGES: readonly (readonly [
      keyof VehicleSimulationState,
      (state: VehicleSimulationState) => unknown,
    ])[] = [
      ["phase", () => "servicing"],
      ["currentNodeId", () => "A"],
      ["currentEdgeId", () => "B-D"],
      ["edgeElapsed", (state) => state.edgeElapsed + 1],
      ["edgeDuration", () => 3],
      ["legIndex", (state) => state.legIndex + 1],
      ["edgeIndexInLeg", (state) => state.edgeIndexInLeg + 1],
      ["serviceElapsed", (state) => state.serviceElapsed + 1],
      ["totalTravelTime", (state) => state.totalTravelTime + 1],
      ["completedEdgeIds", (state) => [...state.completedEdgeIds, "A-B"]],
      ["completedLegIndexes", (state) => [...state.completedLegIndexes, 1]],
      ["servedOrderIds", (state) => [...state.servedOrderIds, "B"]],
      ["routeVersion", (state) => state.routeVersion + 1],
    ];

    it.each(FIELD_CHANGES)(
      "rejects a vehicle state that differs in %s",
      (field, change) => {
        const { engine } = atFive();
        const req = request(engine, { 2: ["B-A", "A-D"] });
        const expectedVehicleState = {
          ...req.expectedVehicleState,
          [field]: change(req.expectedVehicleState),
        } as VehicleSimulationState;

        expectRejected(
          engine,
          { ...req, expectedVehicleState },
          "PROGRESS_MISMATCH",
          new RegExp(`field ${field}$`),
        );
      },
    );

    it("rejects before start, after completion, and an unknown vehicle", () => {
      const graph = g2();
      const unstarted = new SimulationEngine(
        twoStopSetup({ graph, closedEdgePolicy: "block" }),
      );
      const early = request(unstarted, { 2: ["B-A", "A-D"] });
      expect(unstarted.replaceCommittedRoute(early)).toMatchObject({
        ok: false,
        reason: "NOT_RUNNING",
      });

      const { engine } = atFive();
      expectRejected(
        engine,
        { ...request(engine, { 2: ["B-A", "A-D"] }), vehicleId: "v9" },
        "UNKNOWN_VEHICLE",
      );

      engine.replaceCommittedRoute(request(engine, { 2: ["B-A", "A-D"] }));
      engine.advanceTo(100);
      expect(engine.getState().status).toBe("completed");
      expect(
        engine.replaceCommittedRoute(request(engine, { 2: ["B-A", "A-D"] })),
      ).toMatchObject({ ok: false, reason: "NOT_RUNNING" });
    });

    it("rejects a vehicle that has completed while others still run", () => {
      const graph = g2();
      const engine = new SimulationEngine(
        twoStopSetup({
          graph,
          closedEdgePolicy: "block",
          routes: [createRoute("v1", "A", "B"), createRoute("v2", "C")],
          orders: [
            createOrder("A", "A"),
            createOrder("B", "B"),
            createOrder("C", "A"),
          ],
          vehicles: [createVehicle("v1"), createVehicle("v2")],
        }),
      );
      engine.start();
      engine.advanceTo(10);
      expect(engine.getState().vehicles[1]?.phase).toBe("completed");

      expectRejected(
        engine,
        request(engine, { 0: ["D-B", "B-A"] }, 1),
        "VEHICLE_COMPLETED",
      );
    });
  });

  describe("isolation and determinism", () => {
    it("stores its own frozen copy and leaves other vehicles untouched", () => {
      const graph = g2();
      const engine = new SimulationEngine(
        twoStopSetup({
          graph,
          closedEdgePolicy: "block",
          routes: [createRoute("v1", "A", "B"), createRoute("v2", "C")],
          orders: [
            createOrder("A", "A"),
            createOrder("B", "B"),
            createOrder("C", "A"),
          ],
          vehicles: [createVehicle("v1"), createVehicle("v2")],
        }),
      );
      engine.start();
      engine.advanceTo(5);
      graph.closeEdge("B-D");
      const before = engine.getRouteProgressSnapshot();

      const req = request(engine, { 2: ["B-A", "A-D"] });
      const result = engine.replaceCommittedRoute(req);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }

      expect(result.route === req.newRoute).toBe(false);
      (req.newRoute.legs[2]?.edgeIds as string[]).push("D-U");
      expect(engine.getRouteProgressSnapshot().routes[0]?.legs[2]?.edgeIds).toEqual([
        "B-A",
        "A-D",
      ]);

      const after = engine.getRouteProgressSnapshot();
      expect(after.routes[1] === before.routes[1]).toBe(true);
      expect(after.vehicleStates[1]).toEqual(before.vehicleStates[1]);
    });

    it("produces identical results for identical runs", () => {
      function run(): unknown {
        const { engine, graph } = setup();
        engine.advanceTo(5);
        graph.closeEdge("B-D");
        const result = engine.replaceCommittedRoute(
          request(engine, { 2: ["B-A", "A-D"] }),
        );
        engine.advanceTo(100);
        return { result, events: engine.getEvents(), state: engine.getState() };
      }

      expect(run()).toEqual(run());
    });
  });
});
