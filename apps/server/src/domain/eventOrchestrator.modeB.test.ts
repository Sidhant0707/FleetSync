import { describe, expect, it, vi } from "vitest";

import { OperationalEventOrchestrator } from "./eventOrchestrator.js";
import { RoadGraph } from "./RoadGraph.js";
import { SimulationEngine } from "./simulation.js";
import type { Order, Route, RouteStop, Vehicle } from "./types.js";

// Mode C is replaced by a planner that never finds a position, so the
// orchestrator has to fall back to mode B. (Inside one event, M4/M5 repair
// routes before the insertion pass, so mode C rarely fails on its own; the
// planner's mode B is unit-tested in insertionPlanner.test.ts.)
vi.mock("./insertionPlanner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./insertionPlanner.js")>();
  return {
    ...actual,
    planInsertion: (input: { orderId: string }) => ({
      ok: true,
      plan: { kind: "no_feasible_position", orderId: input.orderId },
    }),
  };
});

function addNode(graph: RoadGraph, id: string): void {
  graph.addNode({ id, lat: 0, lng: 0 });
}

function addEdge(graph: RoadGraph, from: string, to: string, weight: number): void {
  graph.addEdge({ id: `${from}-${to}`, fromNodeId: from, toNodeId: to, baseWeight: weight });
}

const vehicle = (id: string): Vehicle => ({ id, label: id, capacity: 10, depotId: "d1", status: "idle" });
const order = (id: string, nodeId: string): Order => ({ id, nodeId, demand: 1, status: "pending" });

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  const stops: RouteStop[] = orderIds.map((orderId, index) => ({ orderId, sequenceNo: index + 1 }));
  return { id: `route-${vehicleId}`, vehicleId, version: 1, stops };
}

describe("orchestrator reassignment (M8.4): mode B fallback", () => {
  it("uses mode B when mode C finds no position", () => {
    // D <-> A (5), D <-> K (4), K -> X (3), X -> D (3). X is on no route.
    const graph = new RoadGraph();
    ["D", "A", "K", "X"].forEach((n) => addNode(graph, n));
    addEdge(graph, "D", "A", 5);
    addEdge(graph, "A", "D", 5);
    addEdge(graph, "D", "K", 4);
    addEdge(graph, "K", "D", 4);
    addEdge(graph, "K", "X", 3);
    addEdge(graph, "X", "D", 3);
    const orders = [order("A", "A"), order("K", "K"), order("X", "X")];
    const vehicles = [vehicle("v1"), vehicle("v2")];
    const engine = new SimulationEngine({
      graph,
      depot: { id: "d1", name: "Depot", nodeId: "D" },
      routes: [route("v1", "A"), route("v2", "K")],
      orders,
      vehicles,
      closedEdgePolicy: "block",
    });
    engine.start();
    const orchestrator = new OperationalEventOrchestrator({ engine, graph, orders, vehicles });

    const result = orchestrator.handle({ id: "mb-1", type: "travel_time_changed", effectiveTime: 1, edgeId: "A-D", multiplier: 1.5 });
    // v1 from A: A-D-K-X-D (5+4+3+3) - A-D (5) = 10; v2 from K: K-X-D (6) - K-D (4) = 2.
    expect(result.repair).toMatchObject({
      status: "completed",
      assignments: [{ orderId: "X", kind: "inserted", mode: "B", vehicleId: "v2", fromVersion: 1, toVersion: 2, delta: 2 }],
      unassignedOrders: [],
      invariants: { violations: [] },
    });
    engine.advanceTo(40);
    expect(engine.getState().deliveries.map((d) => [d.orderId, d.vehicleId])).toContainEqual(["X", "v2"]);
  });
});
