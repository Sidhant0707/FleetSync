import { RoadGraph } from "../domain/RoadGraph.js";
import { buildStaticPlan } from "../domain/planBuilder.js";
import { DEFAULT_LATENESS_WEIGHT, DEFAULT_MAX_ROUTE_DURATION } from "../domain/schedule.js";
import type { Order, Vehicle } from "../domain/types.js";
import { DEMO_SERVICE_TIME_PER_STOP, type DemoScenario } from "./scenario.js";

// Three loops with cross-links. Each direction can be closed independently.
// Synthetic coordinates, not a map of actual roads.
const positions: readonly [string, number, number][] = [
  ["D", 0, 0],
  ["A", -3, 1], ["B", -5, 4], ["C", -1, 5],
  ["E", 2, 4], ["F", 5, 3], ["G", 3, 0],
  ["H", 2, -4], ["I", -1, -5], ["J", -4, -3],
];
const roads: readonly [string, string, number][] = [
  ["D", "A", 4], ["A", "B", 3], ["B", "C", 4], ["C", "D", 6],
  ["D", "E", 5], ["E", "F", 3], ["F", "G", 4], ["G", "D", 4],
  ["D", "H", 5], ["H", "I", 3], ["I", "J", 4], ["J", "D", 6],
  ["A", "C", 5], ["E", "G", 5], ["D", "I", 6],
  ["C", "E", 7], ["G", "H", 8], ["J", "A", 7],
];

export function createDispatchScenario(): DemoScenario {
  const graph = new RoadGraph();
  const depot = { id: "depot-1", name: "Central Depot", nodeId: "D" };
  const nodes = positions.map(([id, x, y]) => ({ id, lng: 77.5 + x / 100, lat: 28.47 + y / 100 }));
  const edges = roads.flatMap(([a, b, weight]) => [
    { id: a + "-" + b, fromNodeId: a, toNodeId: b, weight },
    { id: b + "-" + a, fromNodeId: b, toNodeId: a, weight },
  ]);
  for (const node of nodes) graph.addNode(node);
  for (const edge of edges) graph.addEdge({ ...edge, baseWeight: edge.weight });

  const vehicles: Vehicle[] = [1, 2, 3, 4].map((n) => ({
    id: "v" + n, label: "Van " + n, capacity: 10, depotId: depot.id, status: "idle",
  }));
  const orders: Order[] = nodes.slice(1).map((node, i) => ({
    id: "o" + (i + 1), nodeId: node.id, demand: 3, status: "pending",
    ...(i % 3 === 1 ? { window: { earliest: 9, latest: 12 } } : {}),
  }));
  const time = {
    serviceTimePerStop: DEMO_SERVICE_TIME_PER_STOP,
    maxRouteDuration: DEFAULT_MAX_ROUTE_DURATION,
    latenessWeight: DEFAULT_LATENESS_WEIGHT,
  };
  return {
    name: "Central Depot · Dispatch simulation", graph, depot, nodes, edges, vehicles, orders,
    plan: buildStaticPlan(graph, depot, orders, vehicles, { time }),
    serviceTimePerStop: time.serviceTimePerStop,
  };
}
