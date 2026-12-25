import { describe, expect, it } from "vitest";

import { resolveRouteCommitment } from "./affectedEntities.js";
import {
  OperationalEventOrchestrator,
  type OrchestratedEventResult,
  type VehicleRepairOutcome,
} from "./eventOrchestrator.js";
import type { OperationalEvent } from "./operationalEvents.js";
import { RoadGraph } from "./RoadGraph.js";
import { SimulationEngine } from "./simulation.js";
import type { Order, Route, RouteStop, Vehicle } from "./types.js";

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function addNode(graph: RoadGraph, id: string): void {
  graph.addNode({ id, lat: 0, lng: 0 });
}

function addEdge(graph: RoadGraph, from: string, to: string, weight: number): void {
  graph.addEdge({
    id: `${from}-${to}`,
    fromNodeId: from,
    toNodeId: to,
    baseWeight: weight,
  });
}

/**
 * The M3 harness graph: D <-> A (5), D <-> B (5), A -> B (2), D -> U (5).
 * With `exit`, also B -> A (2), so B can be left without B-D.
 */
function buildGraph(exit: boolean): RoadGraph {
  const graph = new RoadGraph();
  ["D", "A", "B", "U"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "A", 5);
  addEdge(graph, "A", "D", 5);
  addEdge(graph, "D", "B", 5);
  addEdge(graph, "B", "D", 5);
  addEdge(graph, "A", "B", 2);
  addEdge(graph, "D", "U", 5);
  if (exit) {
    addEdge(graph, "B", "A", 2);
  }
  return graph;
}

function vehicle(id: string, capacity = 10): Vehicle {
  return { id, label: id, capacity, depotId: "d1", status: "idle" };
}

function order(id: string, nodeId: string, demand = 1): Order {
  return { id, nodeId, demand, status: "pending" };
}

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  const stops: RouteStop[] = orderIds.map((orderId, index) => ({
    orderId,
    sequenceNo: index + 1,
  }));
  return { id: `route-${vehicleId}`, vehicleId, version: 1, stops };
}

interface Harness {
  readonly engine: SimulationEngine;
  readonly graph: RoadGraph;
  readonly orchestrator: OperationalEventOrchestrator;
}

function harness(
  options: {
    exit?: boolean;
    graph?: RoadGraph;
    routes?: readonly Route[];
    orders?: readonly Order[];
    vehicles?: readonly Vehicle[];
    serviceTimePerStop?: number;
  } = {},
): Harness {
  const graph = options.graph ?? buildGraph(options.exit ?? true);
  const orders = options.orders ?? [order("A", "A"), order("B", "B")];
  const vehicles = options.vehicles ?? [vehicle("v1")];
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: options.routes ?? [route("v1", "A", "B")],
    orders,
    vehicles,
    closedEdgePolicy: "block",
    serviceTimePerStop: options.serviceTimePerStop ?? 0,
  });
  engine.start();
  const orchestrator = new OperationalEventOrchestrator({
    engine,
    graph,
    orders,
    vehicles,
  });
  return { engine, graph, orchestrator };
}

let nextId = 0;
function eventId(): string {
  nextId += 1;
  return `ev-${String(nextId)}`;
}

const close = (edgeId: string, effectiveTime: number): OperationalEvent => ({
  id: eventId(),
  type: "road_closed",
  effectiveTime,
  edgeId,
});

const reopen = (edgeId: string, effectiveTime: number): OperationalEvent => ({
  id: eventId(),
  type: "road_reopened",
  effectiveTime,
  edgeId,
});

const retime = (
  edgeId: string,
  effectiveTime: number,
  multiplier: number,
): OperationalEvent => ({
  id: eventId(),
  type: "travel_time_changed",
  effectiveTime,
  edgeId,
  multiplier,
});

function outcomesOf(result: OrchestratedEventResult): readonly VehicleRepairOutcome[] {
  expect(result.processing.status).toBe("applied");
  const repair = result.repair;
  if (repair === null || repair.status !== "completed") {
    throw new Error(`expected a completed repair report, got ${JSON.stringify(repair)}`);
  }
  return repair.outcomes;
}

function outcomeOf(result: OrchestratedEventResult, vehicleId = "v1"): VehicleRepairOutcome {
  const outcome = outcomesOf(result).find((o) => o.vehicleId === vehicleId);
  if (outcome === undefined) {
    throw new Error(`no outcome for ${vehicleId}`);
  }
  return outcome;
}

/** Every vehicle's state is a valid commitment for its committed route. */
function expectConsistent(engine: SimulationEngine): void {
  const snapshot = engine.getRouteProgressSnapshot();
  snapshot.routes.forEach((r, index) => {
    const state = snapshot.vehicleStates[index];
    if (state === undefined) {
      throw new Error("missing state");
    }
    const result = resolveRouteCommitment(r, state);
    if (!result.ok) {
      throw new Error(result.detail);
    }
  });
}

/** Advance one unit at a time, checking consistency at every instant. */
function runToEnd(engine: SimulationEngine, limit = 100): void {
  for (let t = engine.getState().simTime + 1; t <= limit; t++) {
    engine.advanceTo(t);
    expectConsistent(engine);
    if (engine.getState().status === "completed") {
      return;
    }
  }
}

function entered(engine: SimulationEngine): readonly string[] {
  return engine
    .getEvents()
    .flatMap((e) => (e.type === "vehicle.edge_entered" ? [e.edgeId] : []));
}

function typesOf(engine: SimulationEngine): readonly string[] {
  return engine.getEvents().map((e) => e.type);
}

/** Repaired routes must keep assignment and capacity intact across the fleet. */
function expectAssignmentAndCapacity(
  engine: SimulationEngine,
  orders: readonly Order[],
  vehicles: readonly Vehicle[],
): void {
  const seen = new Set<string>();
  for (const r of engine.getRouteProgressSnapshot().routes) {
    let demand = 0;
    for (const leg of r.legs) {
      if (leg.arrivalOrderId === null) {
        continue;
      }
      expect(seen.has(leg.arrivalOrderId)).toBe(false);
      seen.add(leg.arrivalOrderId);
      demand += orders.find((o) => o.id === leg.arrivalOrderId)?.demand ?? 0;
    }
    const capacity = vehicles.find((v) => v.id === r.vehicleId)?.capacity ?? 0;
    expect(demand).toBeLessThanOrEqual(capacity);
  }
}

// ---------------------------------------------------------------------------
// construction
// ---------------------------------------------------------------------------

describe("OperationalEventOrchestrator: construction", () => {
  it("requires an engine with the block policy", () => {
    const graph = buildGraph(true);
    const orders = [order("A", "A"), order("B", "B")];
    const vehicles = [vehicle("v1")];
    const engine = new SimulationEngine({
      graph,
      depot: { id: "d1", name: "Depot", nodeId: "D" },
      routes: [route("v1", "A", "B")],
      orders,
      vehicles,
    });

    expect(
      () => new OperationalEventOrchestrator({ engine, graph, orders, vehicles }),
    ).toThrow(/closedEdgePolicy "block"/);
  });
});

// ---------------------------------------------------------------------------
// critical scenario
// ---------------------------------------------------------------------------

describe("critical scenario: D -> A -> B -> D, B-D closed at t=5", () => {
  it("repairs the suffix, keeps completed and in-flight work, and completes", () => {
    const { engine, orchestrator } = harness();

    const result = orchestrator.handle(close("B-D", 5));

    expect(outcomesOf(result)).toEqual([
      {
        vehicleId: "v1",
        routeId: "route-v1",
        kind: "repaired",
        fromVersion: 1,
        toVersion: 2,
        legIndexes: [2],
      },
    ]);

    // D-A completed, A served, A-B in flight with its locked duration.
    expect(engine.getState().vehicles[0]).toMatchObject({
      phase: "traveling",
      currentEdgeId: "A-B",
      edgeDuration: 2,
      edgeElapsed: 0,
      completedEdgeIds: ["D-A"],
      servedOrderIds: ["A"],
      routeVersion: 2,
    });
    expect(
      engine.getRouteProgressSnapshot().routes[0]?.legs.map((leg) => leg.edgeIds),
    ).toEqual([["D-A"], ["A-B"], ["B-A", "A-D"]]);

    runToEnd(engine);

    expect(engine.getState()).toMatchObject({ status: "completed", simTime: 14 });
    expect(engine.getState().vehicles[0]).toMatchObject({
      completedEdgeIds: ["D-A", "A-B", "B-A", "A-D"],
      servedOrderIds: ["A", "B"],
    });
    expect(entered(engine)).not.toContain("B-D");
    expect(typesOf(engine)).not.toContain("vehicle.blocked");
  });

  it("without another exit: explicit failure, held at B instead of stalling, resumes on reopen", () => {
    const { engine, orchestrator } = harness({ exit: false });

    expect(outcomeOf(orchestrator.handle(close("B-D", 5)))).toMatchObject({
      kind: "unrepairable",
      reason: "NO_PATH",
      legIndexes: [2],
    });
    expect(engine.getRouteProgressSnapshot().routes[0]?.version).toBe(1);

    // The vehicle still serves B, then is held in front of B-D.
    engine.advanceTo(7);
    expect(engine.getState().vehicles[0]).toMatchObject({
      phase: "blocked",
      currentNodeId: "B",
      currentEdgeId: null,
      servedOrderIds: ["A", "B"],
    });
    expect(entered(engine)).not.toContain("B-D");
    expectConsistent(engine);

    // Time keeps moving, so the reopening at t=20 is reached and processed.
    const reopened = orchestrator.handle(reopen("B-D", 20));
    expect(reopened.processing.status).toBe("applied");
    expect(outcomeOf(reopened)).toEqual({
      vehicleId: "v1",
      routeId: "route-v1",
      kind: "resumed",
    });
    expect(
      reopened.repair?.status === "completed"
        ? reopened.repair.simulationEvents.map((e) => [e.simTime, e.type])
        : [],
    ).toEqual([
      [20, "vehicle.unblocked"],
      [20, "vehicle.edge_entered"],
    ]);

    runToEnd(engine);
    expect(engine.getState()).toMatchObject({ status: "completed", simTime: 25 });
  });

  it("closure before the vehicle reaches the affected leg (t=3, A-B)", () => {
    const { engine, orchestrator } = harness();

    expect(outcomeOf(orchestrator.handle(close("A-B", 3)))).toMatchObject({
      kind: "repaired",
      legIndexes: [1],
    });

    runToEnd(engine);
    expect(engine.getState()).toMatchObject({ status: "completed", simTime: 20 });
    expect(engine.getState().vehicles[0]?.completedEdgeIds).toEqual([
      "D-A",
      "A-D",
      "D-B",
      "B-D",
    ]);
  });
});

// ---------------------------------------------------------------------------
// transition instants and commitment
// ---------------------------------------------------------------------------

describe("closure at an edge-transition timestamp", () => {
  it("t=5 on A-B: entered at that instant, so committed and unaffected", () => {
    const { engine, orchestrator } = harness();

    expect(outcomeOf(orchestrator.handle(close("A-B", 5)))).toMatchObject({
      kind: "unchanged",
      reason: "NOT_AFFECTED",
    });
    expect(engine.getState().vehicles[0]).toMatchObject({
      currentEdgeId: "A-B",
      edgeDuration: 2,
    });

    runToEnd(engine);
    expect(engine.getState()).toMatchObject({ status: "completed", simTime: 12 });
  });

  it("t=7 on B-D: entered at that instant, so committed and unaffected", () => {
    const { engine, orchestrator } = harness({ exit: false });

    expect(outcomeOf(orchestrator.handle(close("B-D", 7)))).toMatchObject({
      kind: "unchanged",
    });
    runToEnd(engine);
    expect(engine.getState()).toMatchObject({ status: "completed", simTime: 12 });
    expect(typesOf(engine)).not.toContain("vehicle.blocked");
  });
});

// ---------------------------------------------------------------------------
// travel-time changes
// ---------------------------------------------------------------------------

describe("travel_time_changed", () => {
  it.each([
    // [multiplier, expected outcome kind, makespan]
    [10, "repaired", 20], // A-B 20 > A-D-B 10: detour adopted
    [2, "unchanged", 14], // A-B 4 < 10: kept, arrives later
    [5, "unchanged", 20], // tie 10 = 10: kept (minimal change)
    [0.5, "unchanged", 11], // decrease: kept, arrives earlier
  ] as const)(
    "multiplier %s on the future A-B at t=3 -> %s, completes at t=%s",
    (multiplier, kind, makespan) => {
      const { engine, orchestrator } = harness();

      expect(outcomeOf(orchestrator.handle(retime("A-B", 3, multiplier))).kind).toBe(
        kind,
      );
      runToEnd(engine);
      expect(engine.getState()).toMatchObject({
        status: "completed",
        simTime: makespan,
      });
    },
  );

  it("never retimes the edge in flight: its locked duration holds", () => {
    const { engine, orchestrator } = harness();

    expect(outcomeOf(orchestrator.handle(retime("A-B", 5, 10)))).toMatchObject({
      kind: "unchanged",
      reason: "NOT_AFFECTED",
    });
    expect(engine.getState().vehicles[0]).toMatchObject({
      currentEdgeId: "A-B",
      edgeDuration: 2,
    });
    runToEnd(engine);
    expect(engine.getState().simTime).toBe(12);
  });
});

// ---------------------------------------------------------------------------
// other event outcomes
// ---------------------------------------------------------------------------

describe("no-op, order_created and rejected events", () => {
  it("a no-op event repairs nothing and changes nothing", () => {
    const { engine, graph, orchestrator } = harness();
    graph.closeEdge("D-U");
    const before = engine.getRouteProgressSnapshot();

    const result = orchestrator.handle(close("D-U", 2));

    expect(result.processing.status).toBe("no_op");
    expect(result.repair).toBeNull();
    const after = engine.getRouteProgressSnapshot();
    expect(after.routes[0] === before.routes[0]).toBe(true);
  });

  it("order_created for a node nobody can reach is registered and waits (M10)", () => {
    const { engine, orchestrator } = harness();
    const before = engine.getRouteProgressSnapshot().routes[0];

    const result = orchestrator.handle({
      id: eventId(),
      type: "order_created",
      effectiveTime: 2,
      orderId: "N1",
      nodeId: "U",
      demand: 1,
    });

    expect(result.processing.status).toBe("applied");
    expect(result.repair).toMatchObject({
      status: "new_order",
      newOrder: { orderId: "N1", kind: "waiting" },
      unassignedOrders: ["N1"],
      invariants: { violations: [] },
    });
    expect(engine.getRouteProgressSnapshot().routes[0] === before).toBe(true);
    expect(orchestrator.getOrders().map((o) => o.id)).toContain("N1");
  });

  it("a rejected event returns no repair report", () => {
    const { orchestrator } = harness();
    const result = orchestrator.handle(close("NO-SUCH-EDGE", 2));
    expect(result.processing.status).toBe("rejected");
    expect(result.repair).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// fleet properties
// ---------------------------------------------------------------------------

describe("fleet properties", () => {
  /**
   * v1 serves A then B; v2 serves C (at node C). B -> D is the only way back
   * from B; v2's return can go C-B-D (6) or C-D (10).
   */
  function fleet(): Harness & {
    orders: readonly Order[];
    vehicles: readonly Vehicle[];
  } {
    const graph = new RoadGraph();
    ["D", "A", "B", "C"].forEach((id) => addNode(graph, id));
    addEdge(graph, "D", "A", 5);
    addEdge(graph, "A", "B", 2);
    addEdge(graph, "B", "D", 5);
    addEdge(graph, "D", "C", 5);
    addEdge(graph, "C", "B", 1);
    addEdge(graph, "C", "D", 10);
    const orders = [order("A", "A", 3), order("B", "B", 4), order("C", "C", 2)];
    const vehicles = [vehicle("v1", 10), vehicle("v2", 10)];
    const h = harness({
      graph,
      orders,
      vehicles,
      routes: [route("v1", "A", "B"), route("v2", "C")],
    });
    return { ...h, orders, vehicles };
  }

  it("leaves an unaffected vehicle exactly as it would run without the event", () => {
    const baseline = harness({
      routes: [route("v1", "A", "B"), route("v2", "C")],
      orders: [order("A", "A"), order("B", "B"), order("C", "A")],
      vehicles: [vehicle("v1"), vehicle("v2")],
    });
    runToEnd(baseline.engine);

    const h = harness({
      routes: [route("v1", "A", "B"), route("v2", "C")],
      orders: [order("A", "A"), order("B", "B"), order("C", "A")],
      vehicles: [vehicle("v1"), vehicle("v2")],
    });
    const v2RouteBefore = h.engine.getRouteProgressSnapshot().routes[1];

    // t=2: v2 is on D-A, its return A-D is still modifiable.
    const result = h.orchestrator.handle(close("B-D", 2));
    expect(outcomeOf(result, "v1").kind).toBe("repaired");
    expect(outcomeOf(result, "v2")).toMatchObject({
      kind: "unchanged",
      reason: "NOT_AFFECTED",
    });
    expect(h.engine.getRouteProgressSnapshot().routes[1] === v2RouteBefore).toBe(
      true,
    );

    runToEnd(h.engine);
    const v2Events = (engine: SimulationEngine): unknown =>
      engine
        .getEvents()
        .filter((e) => "vehicleId" in e && e.vehicleId === "v2")
        .map((e) => ({ ...e, seq: 0 }));
    expect(v2Events(h.engine)).toEqual(v2Events(baseline.engine));
    expect(h.engine.getState().vehicles[1]).toEqual(
      baseline.engine.getState().vehicles[1],
    );
  });

  it("is atomic per vehicle, not across vehicles: one repaired, one held", () => {
    const { engine, orchestrator, orders, vehicles } = fleet();

    const result = orchestrator.handle(close("B-D", 3));

    expect(outcomesOf(result).map((o) => [o.vehicleId, o.kind])).toEqual([
      ["v1", "unrepairable"],
      ["v2", "repaired"],
    ]);
    expect(
      engine.getRouteProgressSnapshot().routes[1]?.legs.map((leg) => leg.edgeIds),
    ).toEqual([["D-C"], ["C-D"]]);
    expectAssignmentAndCapacity(engine, orders, vehicles);

    engine.advanceTo(40);
    const [v1, v2] = engine.getState().vehicles;
    expect(v1).toMatchObject({ phase: "blocked", currentNodeId: "B" });
    expect(v2).toMatchObject({ phase: "completed", completedAtSimTime: 15 });
    expect(engine.getState()).toMatchObject({ status: "running", simTime: 40 });
    expect(entered(engine)).not.toContain("B-D");
    expectConsistent(engine);
  });

  it("never serves an order twice and never undoes a delivery", () => {
    const { engine, orchestrator, orders, vehicles } = fleet();
    engine.advanceTo(5);
    const servedBefore = [...(engine.getState().vehicles[0]?.servedOrderIds ?? [])];

    orchestrator.handle(close("C-B", 6));
    expectAssignmentAndCapacity(engine, orders, vehicles);
    runToEnd(engine);

    const delivered = engine.getState().deliveries.map((d) => d.orderId);
    expect(new Set(delivered).size).toBe(delivered.length);
    expect(
      engine.getState().vehicles[0]?.servedOrderIds.slice(0, servedBefore.length),
    ).toEqual(servedBefore);
  });
});

// ---------------------------------------------------------------------------
// repeated disruptions
// ---------------------------------------------------------------------------

describe("repeated disruptions", () => {
  it("a detour that later closes: blocked mid-leg, then resumes on reopen", () => {
    const { engine, orchestrator } = harness();

    expect(outcomeOf(orchestrator.handle(close("B-D", 5)))).toMatchObject({
      kind: "repaired",
      toVersion: 2,
    });
    // The detour's A-D closes too; from B there is no other way back.
    expect(outcomeOf(orchestrator.handle(close("A-D", 6)))).toMatchObject({
      kind: "unrepairable",
      reason: "NO_PATH",
    });

    engine.advanceTo(15);
    expect(engine.getState().vehicles[0]).toMatchObject({
      phase: "blocked",
      currentNodeId: "A",
      legIndex: 2,
      edgeIndexInLeg: 1,
      routeVersion: 2,
      completedEdgeIds: ["D-A", "A-B", "B-A"],
    });
    expectConsistent(engine);

    expect(outcomeOf(orchestrator.handle(reopen("A-D", 20)))).toMatchObject({
      kind: "resumed",
    });
    runToEnd(engine);
    expect(engine.getState()).toMatchObject({ status: "completed", simTime: 25 });
  });

  it("reopening the original edge does not snap a repaired route back", () => {
    const { engine, orchestrator } = harness();
    orchestrator.handle(close("B-D", 5));

    expect(outcomeOf(orchestrator.handle(reopen("B-D", 6)))).toMatchObject({
      kind: "unchanged",
      reason: "NOT_AFFECTED",
    });
    expect(engine.getRouteProgressSnapshot().routes[0]?.version).toBe(2);
    runToEnd(engine);
    expect(engine.getState().vehicles[0]?.completedEdgeIds).toEqual([
      "D-A",
      "A-B",
      "B-A",
      "A-D",
    ]);
  });

  it("a reopening before the vehicle reaches the edge needs no repair", () => {
    const { engine, orchestrator } = harness({ exit: false });
    // t=5: A-B in flight; from B nothing leads home, so neither localized
    // repair nor the fallback can change the route (DEPOT_UNREACHABLE).
    const closed = orchestrator.handle(close("B-D", 5));
    expect(outcomeOf(closed)).toMatchObject({ kind: "unrepairable" });
    expect(closed.repair?.status === "completed" && closed.repair.fallbacks).toMatchObject([
      { vehicleId: "v1", kind: "failed", reason: "DEPOT_UNREACHABLE" },
    ]);

    // Reopened at t=6, before the vehicle reaches B at t=7.
    expect(outcomeOf(orchestrator.handle(reopen("B-D", 6)))).toMatchObject({
      kind: "unchanged",
      reason: "ROUTE_ALREADY_VALID",
    });
    expect(engine.getRouteProgressSnapshot().routes[0]?.version).toBe(1);
    runToEnd(engine);
    expect(engine.getState()).toMatchObject({ status: "completed", simTime: 12 });
    expect(typesOf(engine)).not.toContain("vehicle.blocked");
  });
});

// ---------------------------------------------------------------------------
// determinism
// ---------------------------------------------------------------------------

describe("determinism", () => {
  it("identical inputs give identical reports, events and states", () => {
    function run(): unknown {
      const { engine, orchestrator } = harness({ exit: false });
      const ids = ["x1", "x2", "x3"];
      const results = [
        orchestrator.handle({ ...close("B-D", 3), id: ids[0] as string }),
        orchestrator.handle({ ...retime("A-B", 4, 3), id: ids[1] as string }),
        orchestrator.handle({ ...reopen("B-D", 20), id: ids[2] as string }),
      ];
      runToEnd(engine);
      return { results, events: engine.getEvents(), state: engine.getState() };
    }

    expect(run()).toEqual(run());
  });
});
