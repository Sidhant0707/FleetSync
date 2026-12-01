import { describe, expect, it } from "vitest";

import {
  identifyAffectedEntities,
  type OrderCancelledAffectedResult,
} from "./affectedEntities.js";
import { OperationalEventOrchestrator } from "./eventOrchestrator.js";
import { OperationalEventProcessor } from "./operationalEventProcessor.js";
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
  graph.addEdge({ id: `${from}-${to}`, fromNodeId: from, toNodeId: to, baseWeight: weight });
}

/**
 * D -> X (2) -> A (3), A -> B (2), B -> D (5), A -> D (5), D -> B (6), D -> U (5).
 * The shortest D -> A path is D-X-A, so leg 0 has two edges.
 */
function buildGraph(): RoadGraph {
  const graph = new RoadGraph();
  ["D", "X", "A", "B", "U"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "X", 2);
  addEdge(graph, "X", "A", 3);
  addEdge(graph, "A", "B", 2);
  addEdge(graph, "B", "D", 5);
  addEdge(graph, "A", "D", 5);
  addEdge(graph, "D", "B", 6);
  addEdge(graph, "D", "U", 5);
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

/**
 * v1: leg 0 D-X-A, leg 1 A-B, leg 2 B-D. Without service time:
 *   t 0-2 on D-X (not the final edge of leg 0)   t 2-5 on X-A (final edge)
 *   t 5-7 on A-B (final edge of leg 1)           t 7-12 on B-D
 * With serviceTimePerStop 1: A serviced t 5-6, A-B t 6-8, B serviced t 8-9.
 */
function setup(options: { serviceTimePerStop?: number; block?: boolean } = {}) {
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
  engine.start();
  const processor = new OperationalEventProcessor({ engine, graph, orders: ORDERS, vehicles: VEHICLES });
  return { graph, engine, processor };
}

const cancel = (id: string, effectiveTime: number, orderId: string): OperationalEvent => ({
  type: "order_cancelled",
  id,
  effectiveTime,
  orderId,
});

function identificationOf(result: ReturnType<OperationalEventProcessor["process"]>): OrderCancelledAffectedResult {
  if (result.status !== "applied") {
    throw new Error(`expected applied, got ${result.status}`);
  }
  if (!result.identification.ok || result.identification.kind !== "order_cancelled") {
    throw new Error("expected an order_cancelled identification");
  }
  return result.identification;
}

const statusOf = (processor: OperationalEventProcessor, orderId: string): string | undefined =>
  processor.getOrders().find((o) => o.id === orderId)?.status;

// ---------------------------------------------------------------------------
// identification through the processor (real engine)
// ---------------------------------------------------------------------------

describe("order_cancelled identification (M7.2)", () => {
  it("classifies the stop of a leg whose in-flight edge is not its last as modifiable", () => {
    const { processor, engine } = setup();
    const result = processor.process(cancel("e1", 1, "A"));

    expect(engine.getState().vehicles[0]).toMatchObject({ currentEdgeId: "D-X", legIndex: 0 });
    expect(identificationOf(result)).toEqual({
      ok: true,
      kind: "order_cancelled",
      orderId: "A",
      assignment: { routeId: "route-v1", vehicleId: "v1", routeVersion: 1, legIndex: 0, stop: "modifiable" },
      affectedRoutes: [],
    });
  });

  it("classifies the stop at the end of the in-flight final edge as committed, and later stops as modifiable", () => {
    const first = setup();
    const onFinalEdge = identificationOf(first.processor.process(cancel("e1", 3, "A")));
    expect(first.engine.getState().vehicles[0]).toMatchObject({ currentEdgeId: "X-A" });
    expect(onFinalEdge.assignment).toMatchObject({ legIndex: 0, stop: "committed" });

    const second = setup();
    expect(identificationOf(second.processor.process(cancel("e1", 3, "B"))).assignment).toMatchObject({
      legIndex: 1,
      stop: "modifiable",
    });

    const third = setup();
    expect(identificationOf(third.processor.process(cancel("e1", 6, "B"))).assignment).toMatchObject({
      legIndex: 1,
      stop: "committed",
    });
  });

  it("classifies the stop behind a blocked vehicle as modifiable (the refused edge is not committed)", () => {
    const { processor, engine, graph } = setup({ block: true });
    graph.closeEdge("A-B");
    const result = processor.process(cancel("e1", 6, "B"));

    expect(engine.getState().vehicles[0]).toMatchObject({ phase: "blocked", legIndex: 1 });
    expect(identificationOf(result).assignment).toMatchObject({ legIndex: 1, stop: "modifiable" });
  });

  it("reports no assignment for an order on no route", () => {
    const { processor } = setup();
    processor.process({ type: "order_created", id: "e1", effectiveTime: 1, orderId: "N1", nodeId: "U", demand: 1 });

    expect(identificationOf(processor.process(cancel("e2", 1, "N1"))).assignment).toBeNull();
  });

  it("classifies passed stops when asked directly (the processor rejects those events earlier)", () => {
    const { engine } = setup();
    engine.advanceTo(6); // A served at t=5
    const atSix = engine.getRouteProgressSnapshot();
    const event = { type: "order_cancelled", id: "e1", effectiveTime: 6, orderId: "A" } as const;
    const passed = identifyAffectedEntities(event, atSix);
    expect(passed).toMatchObject({ ok: true, assignment: { legIndex: 0, stop: "passed" } });

    engine.advanceTo(12);
    expect(identifyAffectedEntities({ ...event, orderId: "B" }, engine.getRouteProgressSnapshot())).toMatchObject({
      ok: true,
      assignment: { legIndex: 1, stop: "passed" },
    });
  });

  it("classifies the stop being serviced as in_service when asked directly", () => {
    const { engine } = setup({ serviceTimePerStop: 1 });
    engine.advanceTo(5.5);
    const event = { type: "order_cancelled", id: "e1", effectiveTime: 5.5, orderId: "A" } as const;
    expect(identifyAffectedEntities(event, engine.getRouteProgressSnapshot())).toMatchObject({
      ok: true,
      assignment: { legIndex: 0, stop: "in_service" },
    });
  });

  it("validates the route input like the other route-reading events", () => {
    const { engine } = setup();
    engine.advanceTo(1);
    const snapshot = engine.getRouteProgressSnapshot();
    const event = { type: "order_cancelled", id: "e1", effectiveTime: 1, orderId: "A" } as const;
    expect(
      identifyAffectedEntities(event, { routes: snapshot.routes, vehicleStates: [] }),
    ).toMatchObject({ ok: false, reason: "VEHICLE_STATE_MISSING" });
  });
});

// ---------------------------------------------------------------------------
// processing
// ---------------------------------------------------------------------------

describe("order_cancelled processing (M7.2)", () => {
  it("marks the order cancelled in the registry only; the route is untouched; a repeat is a no-op", () => {
    const { processor, engine } = setup();
    const routeBefore = engine.getRouteProgressSnapshot().routes[0];

    expect(processor.process(cancel("e1", 3, "B")).status).toBe("applied");
    expect(statusOf(processor, "B")).toBe("cancelled");
    expect(statusOf(processor, "A")).toBe("assigned");
    expect(engine.getRouteProgressSnapshot().routes[0]).toBe(routeBefore);

    expect(processor.process(cancel("e2", 4, "B"))).toMatchObject({ status: "no_op" });
  });

  it("rejects a cancellation during service, at the gate and from the exact service-start instant", () => {
    // Gate: already servicing when the event is submitted.
    const atGate = setup({ serviceTimePerStop: 1 });
    atGate.engine.advanceTo(5.5);
    expect(atGate.processor.process(cancel("e1", 5.5, "A"))).toMatchObject({
      status: "rejected",
      reason: "ORDER_IN_SERVICE",
      simulationEvents: [],
    });

    // Step 4: not servicing at submission, servicing at the settled instant.
    const atStep4 = setup({ serviceTimePerStop: 1 });
    const result = atStep4.processor.process(cancel("e1", 5, "A"));
    expect(result).toMatchObject({ status: "rejected", reason: "ORDER_IN_SERVICE" });
    expect(result.simulationEvents.length).toBeGreaterThan(0); // the engine was advanced
    expect(atStep4.engine.getState().simTime).toBe(5);
    expect(statusOf(atStep4.processor, "A")).toBe("assigned");
    // The rejected event did not consume its ID; B can be cancelled with it.
    expect(atStep4.processor.process(cancel("e1", 5, "B")).status).toBe("applied");
  });

  it("rejects an order whose service completes exactly at the event time as already delivered", () => {
    const { processor } = setup({ serviceTimePerStop: 1 });
    expect(processor.process(cancel("e1", 6, "A"))).toMatchObject({
      status: "rejected",
      reason: "ORDER_ALREADY_DELIVERED",
    });
  });

  it("cancels a pending created order", () => {
    const { processor } = setup();
    processor.process({ type: "order_created", id: "e1", effectiveTime: 1, orderId: "N1", nodeId: "U", demand: 1 });
    expect(statusOf(processor, "N1")).toBe("pending");

    expect(processor.process(cancel("e2", 2, "N1")).status).toBe("applied");
    expect(statusOf(processor, "N1")).toBe("cancelled");
  });
});

// ---------------------------------------------------------------------------
// orchestrator boundary until M7.4
// ---------------------------------------------------------------------------

describe("orchestrator and order_cancelled before M7.4", () => {
  it("reports the cancellation as applied with repair skipped, and changes no route", () => {
    const { graph, engine } = setup({ block: true });
    const orchestrator = new OperationalEventOrchestrator({ engine, graph, orders: ORDERS, vehicles: VEHICLES });
    const routeBefore = engine.getRouteProgressSnapshot().routes[0];

    const result = orchestrator.handle(cancel("e1", 3, "B"));

    expect(result.processing.status).toBe("applied");
    expect(result.repair).toEqual({ status: "skipped", reason: "CANCELLATION_REPAIR_DEFERRED" });
    expect(engine.getRouteProgressSnapshot().routes[0]).toBe(routeBefore);
    expect(orchestrator.getOrders().find((o) => o.id === "B")?.status).toBe("cancelled");
  });
});
