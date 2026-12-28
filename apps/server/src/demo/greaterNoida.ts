import { RoadGraph } from "../domain/RoadGraph.js";
import { buildStaticPlan } from "../domain/planBuilder.js";
import { DEFAULT_LATENESS_WEIGHT, DEFAULT_MAX_ROUTE_DURATION } from "../domain/schedule.js";
import type { Order, Vehicle } from "../domain/types.js";
import { DEMO_SERVICE_TIME_PER_STOP, type DemoScenario } from "./scenario.js";
import network from "./greaterNoida.json" with { type: "json" };

/** Streets are derived from OSM. Depot, orders and delivery windows are fictional. */
export function createGreaterNoidaScenario(): DemoScenario {
  const graph = new RoadGraph();
  const nodes = structuredClone(network.nodes);
  for (const node of nodes) graph.addNode(node);
  const edges = network.roads.map(({ id, fromNodeId, toNodeId, seconds, street }) => {
    const weight = seconds / 60;
    graph.addEdge({ id, fromNodeId, toNodeId, baseWeight: weight });
    return { id, fromNodeId, toNodeId, weight, street: structuredClone(street) };
  });

  const depot = { id: "depot-1", name: "Greater Noida depot", nodeId: "D" };
  const vehicles: Vehicle[] = [1, 2, 3, 4].map((n) => ({
    id: "v" + n, label: "Van " + n, capacity: 10, depotId: depot.id, status: "idle",
  }));
  const orders: Order[] = ["A", "B", "C", "E", "F", "G", "H", "I", "J"].map((nodeId, i) => ({
    id: "o" + (i + 1), nodeId, demand: 3, status: "pending",
    ...(i % 3 === 1 ? { window: { earliest: 5, latest: 10 } } : {}),
  }));
  const time = {
    serviceTimePerStop: DEMO_SERVICE_TIME_PER_STOP,
    maxRouteDuration: DEFAULT_MAX_ROUTE_DURATION,
    latenessWeight: DEFAULT_LATENESS_WEIGHT,
  };
  return {
    name: "Greater Noida · Pari Chowk & Knowledge Park II",
    graph, depot, nodes, edges, vehicles, orders,
    plan: buildStaticPlan(graph, depot, orders, vehicles, { time }),
    serviceTimePerStop: time.serviceTimePerStop,
  };
}
