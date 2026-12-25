import { describe, expect, it } from "vitest";

import { OperationalEventOrchestrator } from "./eventOrchestrator.js";
import { checkFleetInvariants, type FleetInvariantInput } from "./fleetInvariants.js";
import type { OperationalEvent } from "./operationalEvents.js";
import { RoadGraph } from "./RoadGraph.js";
import { SimulationEngine, type OrderAssignment } from "./simulation.js";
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

/** D -> A (5), A -> D (5), A -> B (2), B -> C (2), A -> C (3), C -> D (5), B -> D (5), C -> X (1), X -> D (5), D -> X (9). */
function buildGraph(): RoadGraph {
  const graph = new RoadGraph();
  ["D", "A", "B", "C", "X"].forEach((id) => addNode(graph, id));
  addEdge(graph, "D", "A", 5);
  addEdge(graph, "A", "D", 5);
  addEdge(graph, "A", "B", 2);
  addEdge(graph, "B", "C", 2);
  addEdge(graph, "A", "C", 3);
  addEdge(graph, "C", "D", 5);
  addEdge(graph, "B", "D", 5);
  addEdge(graph, "C", "X", 1);
  addEdge(graph, "X", "D", 5);
  addEdge(graph, "D", "X", 9);
  return graph;
}

const vehicle = (id: string, capacity = 10): Vehicle => ({ id, label: id, capacity, depotId: "d1", status: "idle" });
const order = (id: string, nodeId: string, status: Order["status"] = "pending"): Order => ({ id, nodeId, demand: 1, status });

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  const stops: RouteStop[] = orderIds.map((orderId, index) => ({ orderId, sequenceNo: index + 1 }));
  return { id: `route-${vehicleId}`, vehicleId, version: 1, stops };
}

const VEHICLES = [vehicle("v1"), vehicle("v2")];
/** E (at X) is known to the engine but on no route: unassigned. */
const ORDERS = [order("A", "A"), order("B", "B"), order("C", "C"), order("E", "X")];

/** v1 serves A, B (t 0-12); v2 serves C (t 0-13). */
function engineAt(time: number): { engine: SimulationEngine; graph: RoadGraph } {
  const graph = buildGraph();
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [route("v1", "A", "B"), route("v2", "C")],
    orders: ORDERS,
    vehicles: VEHICLES,
    closedEdgePolicy: "block",
  });
  engine.start();
  engine.advanceTo(time);
  return { engine, graph };
}

function input(time: number, overrides: Partial<FleetInvariantInput> = {}): FleetInvariantInput {
  const { engine, graph } = engineAt(time);
  return {
    snapshot: engine.getRouteProgressSnapshot(),
    graph,
    orders: ORDERS,
    vehicles: VEHICLES,
    deliveries: engine.getState().deliveries,
    assignments: engine.getOrderAssignments(),
    ...overrides,
  };
}

function withEntry(base: readonly OrderAssignment[], entry: OrderAssignment): OrderAssignment[] {
  return [...base.filter((a) => a.orderId !== entry.orderId), entry];
}

const details = (i: FleetInvariantInput, invariant: string): string =>
  checkFleetInvariants(i)
    .violations.filter((v) => v.invariant === invariant)
    .map((v) => v.detail)
    .join(" | ");

// ---------------------------------------------------------------------------
// ASSIGNMENT_CONSISTENCY
// ---------------------------------------------------------------------------

describe("ASSIGNMENT_CONSISTENCY (M8.1)", () => {
  it("is clean on a real run at every instant, and is skipped without an assignment map", () => {
    for (let t = 0; t <= 14; t += 0.5) {
      expect(checkFleetInvariants(input(t)).violations, `t=${String(t)}`).toEqual([]);
    }
    const { assignments: _ignored, ...without } = input(1);
    const broken = { ...without, orders: ORDERS.map((o) => (o.id === "A" ? { ...o, status: "cancelled" as const } : o)) };
    expect(details(broken, "ASSIGNMENT_CONSISTENCY")).toBe("");
  });

  it("reports an orphaned assignment and an order that is somewhere but not in the map", () => {
    const base = input(1);
    const orphan = withEntry(base.assignments ?? [], { orderId: "Q", state: "assigned", vehicleId: "v1" });
    expect(details({ ...base, assignments: orphan }, "ASSIGNMENT_CONSISTENCY")).toMatch(
      /Order Q is assigned to v1 but is at nowhere/,
    );

    const missing = (base.assignments ?? []).filter((a) => a.orderId !== "A");
    expect(details({ ...base, assignments: missing }, "ASSIGNMENT_CONSISTENCY")).toMatch(
      /Order A is at route:v1 but not in the assignment map/,
    );
  });

  it("reports an order assigned to one vehicle but on another's route, or both on the route and held", () => {
    const base = input(1);
    const wrong = withEntry(base.assignments ?? [], { orderId: "C", state: "assigned", vehicleId: "v1" });
    expect(details({ ...base, assignments: wrong }, "ASSIGNMENT_CONSISTENCY")).toMatch(
      /Order C is assigned to v1 but is at route:v2/,
    );

    const twice = details({ ...base, heldOrders: new Map([["B", "v1"]]) }, "ASSIGNMENT_CONSISTENCY");
    expect(twice).toMatch(/Order B is assigned to v1 but is at route:v1, held:v1/);
  });

  it("reports an unassigned order outside the pool, and one on a route", () => {
    const base = input(1);
    // With a pool given, an unassigned order must be exactly there.
    expect(details({ ...base, unassignedOrders: new Set() }, "ASSIGNMENT_CONSISTENCY")).toMatch(
      /Order E is unassigned but is at nowhere/,
    );
    expect(details({ ...base, unassignedOrders: new Set(["E"]) }, "ASSIGNMENT_CONSISTENCY")).toBe("");

    const onRoute = withEntry(base.assignments ?? [], { orderId: "B", state: "unassigned", vehicleId: null });
    expect(details({ ...base, assignments: onRoute }, "ASSIGNMENT_CONSISTENCY")).toMatch(
      /Order B is unassigned but is at route:v1/,
    );
  });

  it("reports a cancelled order that is held, in the pool, or on a route without a pending skip", () => {
    const base = input(1);
    const cancelled = (id: string): OrderAssignment[] =>
      withEntry(base.assignments ?? [], { orderId: id, state: "cancelled", vehicleId: null });
    const orders = (id: string): Order[] => ORDERS.map((o) => (o.id === id ? { ...o, status: "cancelled" as const } : o));

    expect(
      details({ ...base, assignments: cancelled("E"), orders: orders("E"), heldOrders: new Map([["E", "v1"]]) }, "ASSIGNMENT_CONSISTENCY"),
    ).toMatch(/Order E is cancelled but is at held:v1/);
    expect(
      details({ ...base, assignments: cancelled("E"), orders: orders("E"), unassignedOrders: new Set(["E"]) }, "ASSIGNMENT_CONSISTENCY"),
    ).toMatch(/Order E is cancelled but is at pool/);
    expect(details({ ...base, assignments: cancelled("B"), orders: orders("B") }, "ASSIGNMENT_CONSISTENCY")).toMatch(
      /Order B is cancelled but is at route:v1/,
    );
  });
});

// ---------------------------------------------------------------------------
// UNIQUE_ASSIGNMENT, ORDER_STATUS and CAPACITY with the map
// ---------------------------------------------------------------------------

describe("pool uniqueness, ORDER_STATUS and CAPACITY with the engine map (M8.1)", () => {
  it("reports an order in the pool and held, and in the pool and on a route", () => {
    const base = input(1);
    expect(
      details({ ...base, unassignedOrders: new Set(["E"]), heldOrders: new Map([["E", "v1"]]) }, "UNIQUE_ASSIGNMENT"),
    ).toMatch(/Order E is in the unassigned pool and on UNREACHABLE pool of v1/);
    expect(details({ ...base, unassignedOrders: new Set(["E", "B"]) }, "UNIQUE_ASSIGNMENT")).toMatch(
      /Order B is on route route-v1 and on the unassigned pool/,
    );
  });

  it("reports a registry cancellation the engine does not know, and the reverse", () => {
    const base = input(1);
    const registryOnly = ORDERS.map((o) => (o.id === "B" ? { ...o, status: "cancelled" as const } : o));
    expect(details({ ...base, orders: registryOnly }, "ORDER_STATUS")).toMatch(
      /Order B is cancelled in the registry but assigned in the engine/,
    );
    const engineOnly = withEntry(base.assignments ?? [], { orderId: "E", state: "cancelled", vehicleId: null });
    expect(details({ ...base, assignments: engineOnly }, "ORDER_STATUS")).toMatch(
      /Order E is pending in the registry but cancelled in the engine/,
    );
  });

  it("reports an unassigned-pool order that has a delivery record", () => {
    const base = input(6); // A delivered at t=5
    expect(details({ ...base, unassignedOrders: new Set(["A"]) }, "ORDER_STATUS")).toMatch(
      /Unassigned order A has a delivery record/,
    );
  });

  it("computes capacity from the map: assigned orders count, cancelled and unassigned do not", () => {
    const base = input(1);
    const tight = [vehicle("v1", 2), vehicle("v2", 2)];
    expect(details({ ...base, vehicles: tight }, "CAPACITY")).toBe("");

    const claimed = withEntry(base.assignments ?? [], { orderId: "E", state: "assigned", vehicleId: "v1" });
    expect(details({ ...base, vehicles: tight, assignments: claimed }, "CAPACITY")).toMatch(
      /Vehicle v1 carries 3 over capacity 2/,
    );
    const cancelled = withEntry(base.assignments ?? [], { orderId: "E", state: "cancelled", vehicleId: null });
    expect(details({ ...base, vehicles: tight, assignments: cancelled }, "CAPACITY")).toBe("");
  });
});

// ---------------------------------------------------------------------------
// M7 cancellation paths keep the engine map consistent (wiring)
// ---------------------------------------------------------------------------

describe("orchestrator cancellations keep the engine map consistent (M8.1)", () => {
  let nextId = 0;
  const cancel = (t: number, orderId: string): OperationalEvent => ({ type: "order_cancelled", id: `c${String(++nextId)}`, effectiveTime: t, orderId });
  const closed = (t: number, edgeId: string): OperationalEvent => ({ type: "road_closed", id: `x${String(++nextId)}`, effectiveTime: t, edgeId });

  function orchestrated(): { engine: SimulationEngine; orchestrator: OperationalEventOrchestrator } {
    const { engine, graph } = engineAt(0);
    return { engine, orchestrator: new OperationalEventOrchestrator({ engine, graph, orders: ORDERS, vehicles: VEHICLES }) };
  }
  const stateOf = (engine: SimulationEngine, id: string): string => {
    const a = engine.getOrderAssignments().find((x) => x.orderId === id);
    return a === undefined ? "absent" : a.state === "assigned" ? `assigned:${String(a.vehicleId)}` : a.state;
  };
  function expectClean(result: ReturnType<OperationalEventOrchestrator["handle"]>): void {
    const repair = result.repair;
    if (repair !== null && (repair.status === "completed" || repair.status === "cancellation")) {
      expect(repair.invariants.violations).toEqual([]);
    }
  }

  it("splice: the order becomes cancelled in the same operation", () => {
    const { engine, orchestrator } = orchestrated();
    const result = orchestrator.handle(cancel(1, "B"));
    expect(result.repair).toMatchObject({ cancellation: { kind: "spliced" } });
    expectClean(result);
    expect(stateOf(engine, "B")).toBe("cancelled");
  });

  it("committed skip: cancelled at once, and still cancelled after the skip", () => {
    const { engine, orchestrator } = orchestrated();
    const result = orchestrator.handle(cancel(1, "A"));
    expect(result.repair).toMatchObject({ cancellation: { kind: "skipped", reason: "COMMITTED_STOP" } });
    expectClean(result);
    expect(stateOf(engine, "A")).toBe("cancelled");
    engine.advanceTo(6);
    expect(stateOf(engine, "A")).toBe("cancelled");
  });

  it("an engine order on no route (unassigned) and a created order that is still waiting", () => {
    const { engine, orchestrator } = orchestrated();
    expectClean(orchestrator.handle(cancel(1, "E")));
    expect(stateOf(engine, "E")).toBe("cancelled");

    orchestrator.handle({ type: "order_created", id: "n1", effectiveTime: 1, orderId: "N1", nodeId: "X", demand: 1000 });
    expect(stateOf(engine, "N1")).toBe("unassigned");
    const created = orchestrator.handle(cancel(2, "N1"));
    expect(created.repair).toMatchObject({ cancellation: { kind: "off_route", removedFromPool: false } });
    expectClean(created);
    expect(stateOf(engine, "N1")).toBe("cancelled");
  });

  it("a held (UNREACHABLE) order: cancelled in the engine, removed from the held set", () => {
    const { engine, orchestrator } = orchestrated();
    // Isolate B: every edge into B closes; v1 drops it to its held set.
    const isolated = orchestrator.handle(closed(1, "A-B"));
    expectClean(isolated);
    expect(orchestrator.getUnreachableOrders()).toEqual([{ orderId: "B", vehicleId: "v1" }]);
    expect(stateOf(engine, "B")).toBe("assigned:v1");

    const result = orchestrator.handle(cancel(2, "B"));
    expect(result.repair).toMatchObject({ cancellation: { kind: "off_route", removedFromPool: true }, unreachableOrders: [] });
    expectClean(result);
    expect(stateOf(engine, "B")).toBe("cancelled");
  });
});
