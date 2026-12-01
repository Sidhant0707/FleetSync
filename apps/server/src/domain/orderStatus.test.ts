import { describe, expect, it } from "vitest";

import { deriveOrderStatuses, withDerivedStatuses } from "./orderStatus.js";
import { RoadGraph } from "./RoadGraph.js";
import { SimulationEngine } from "./simulation.js";
import type { Order, OrderStatus, Route, RouteStop, Vehicle } from "./types.js";

function addNode(graph: RoadGraph, id: string): void {
  graph.addNode({ id, lat: 0, lng: 0 });
}

function addEdge(graph: RoadGraph, from: string, to: string, weight: number): void {
  graph.addEdge({ id: `${from}-${to}`, fromNodeId: from, toNodeId: to, baseWeight: weight });
}

/** D <-> A (5), D <-> B (5), A -> B (2), D -> U (5). */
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

const vehicle = (id: string): Vehicle => ({
  id,
  label: id,
  capacity: 10,
  depotId: "d1",
  status: "idle",
});

const order = (id: string, nodeId: string, status: OrderStatus = "pending"): Order => ({
  id,
  nodeId,
  demand: 1,
  status,
});

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  const stops: RouteStop[] = orderIds.map((orderId, index) => ({
    orderId,
    sequenceNo: index + 1,
  }));
  return { id: `route-${vehicleId}`, vehicleId, version: 1, stops };
}

/**
 * v1 serves A (t=5) then B (t=7) and is home at t=12; v2 serves C (at A, t=5).
 * Order U exists but is on no route. No service time.
 */
function fixture(): { engine: SimulationEngine; orders: readonly Order[] } {
  const orders = [order("A", "A"), order("B", "B"), order("C", "A"), order("U", "U")];
  const engine = new SimulationEngine({
    graph: buildGraph(),
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: [route("v1", "A", "B"), route("v2", "C")],
    orders: orders.filter((o) => o.id !== "U"),
    vehicles: [vehicle("v1"), vehicle("v2")],
  });
  engine.start();
  return { engine, orders };
}

function statusesAt(time: number, heldOrders?: ReadonlyMap<string, string>): Record<string, OrderStatus> {
  const { engine, orders } = fixture();
  engine.advanceTo(time);
  const statuses = deriveOrderStatuses({
    orders,
    snapshot: engine.getRouteProgressSnapshot(),
    ...(heldOrders === undefined ? {} : { heldOrders }),
  });
  return Object.fromEntries(statuses);
}

describe("deriveOrderStatuses", () => {
  it("marks every routed order assigned and an unrouted one pending at the start", () => {
    expect(statusesAt(0)).toEqual({ A: "assigned", B: "assigned", C: "assigned", U: "pending" });
  });

  it("follows the engine: an order becomes delivered once its vehicle has served it", () => {
    expect(statusesAt(4)).toEqual({ A: "assigned", B: "assigned", C: "assigned", U: "pending" });
    // t=5: A and C are served on arrival (no service time); B is still ahead.
    expect(statusesAt(5)).toEqual({ A: "delivered", B: "assigned", C: "delivered", U: "pending" });
    expect(statusesAt(7)).toEqual({ A: "delivered", B: "delivered", C: "delivered", U: "pending" });
    expect(statusesAt(12)).toEqual({ A: "delivered", B: "delivered", C: "delivered", U: "pending" });
  });

  it("derives delivered even though the registry still says pending (the M3 registry never changes it)", () => {
    const { engine, orders } = fixture();
    engine.advanceTo(5);
    expect(orders.find((o) => o.id === "A")?.status).toBe("pending");
    expect(
      deriveOrderStatuses({ orders, snapshot: engine.getRouteProgressSnapshot() }).get("A"),
    ).toBe("delivered");
  });

  it("marks held orders unreachable, but a served order stays delivered", () => {
    const held = new Map([
      ["B", "v1"],
      ["U", "v2"],
    ]);
    expect(statusesAt(4, held)).toMatchObject({ B: "unreachable", U: "unreachable" });
    expect(statusesAt(7, new Map([["B", "v1"]]))).toMatchObject({ B: "delivered" });
  });

  it("keeps a registry cancellation over every derived status", () => {
    const { engine } = fixture();
    engine.advanceTo(5);
    const orders = [
      order("A", "A", "cancelled"), // served by the engine: precedence shows cancelled
      order("B", "B", "cancelled"), // still on a route
      order("U", "U", "cancelled"), // nowhere
    ];
    const statuses = deriveOrderStatuses({
      orders,
      snapshot: engine.getRouteProgressSnapshot(),
      heldOrders: new Map([["U", "v1"]]),
    });
    expect(Object.fromEntries(statuses)).toEqual({ A: "cancelled", B: "cancelled", U: "cancelled" });
  });

  it("respects a delivered status supplied by the registry and re-derives every other registry status", () => {
    const { engine } = fixture();
    const orders = [
      order("A", "A", "delivered"),
      order("B", "B", "unreachable"),
      order("C", "A", "pending"),
      order("U", "U", "assigned"),
    ];
    const statuses = deriveOrderStatuses({ orders, snapshot: engine.getRouteProgressSnapshot() });
    expect(Object.fromEntries(statuses)).toEqual({
      A: "delivered",
      B: "assigned",
      C: "assigned",
      U: "pending",
    });
  });

  it("follows registry order, ignores engine orders it does not know, and is deterministic and pure", () => {
    const { engine, orders } = fixture();
    engine.advanceTo(5);
    const snapshot = engine.getRouteProgressSnapshot();
    const reversed = [...orders].reverse();
    const before = JSON.stringify({ reversed, snapshot });

    const first = deriveOrderStatuses({ orders: reversed, snapshot });
    const second = deriveOrderStatuses({ orders: reversed, snapshot });

    expect([...first.keys()]).toEqual(["U", "C", "B", "A"]);
    expect([...first]).toEqual([...second]);
    expect(JSON.stringify({ reversed, snapshot })).toBe(before);
    expect(deriveOrderStatuses({ orders: [order("B", "B")], snapshot }).size).toBe(1);
  });
});

describe("withDerivedStatuses", () => {
  it("returns frozen orders with derived statuses and reuses unchanged objects", () => {
    const { engine, orders } = fixture();
    engine.advanceTo(5);
    const result = withDerivedStatuses({ orders, snapshot: engine.getRouteProgressSnapshot() });

    expect(result.map((o) => [o.id, o.status])).toEqual([
      ["A", "delivered"],
      ["B", "assigned"],
      ["C", "delivered"],
      ["U", "pending"],
    ]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result[0])).toBe(true);
    expect(result[3]).toBe(orders[3]); // U: pending -> pending, same object
    expect(result[0]).not.toBe(orders[0]);
    expect(result[0]).toMatchObject({ id: "A", nodeId: "A", demand: 1 });
  });
});
