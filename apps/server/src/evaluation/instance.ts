import { buildStaticPlan } from "../domain/planBuilder.js";
import { RoadGraph } from "../domain/RoadGraph.js";
import type { Depot, Order, Route, Vehicle } from "../domain/types.js";

/**
 * Controlled synthetic benchmark instances (Phase 3, M6.0).
 *
 * A directed grid road network generated from a seed: every neighbouring
 * pair of intersections is joined in both directions with independent
 * (asymmetric) weights, then about a quarter of the pairs are turned into
 * one-way streets, keeping the network strongly connected. One-way streets
 * make some closures impossible to repair without re-ordering stops, which
 * is what the fallback exists for. The depot sits in the middle; orders sit
 * on distinct random intersections. The fleet is homogeneous, and its
 * capacity is the smallest value (from a modest slack upwards) for which
 * the existing static planner assigns every order.
 *
 * Everything is a pure function of (tier, seed). `buildGraph` returns a
 * fresh graph on every call, because operational events mutate it.
 */

export type TierId = "A" | "B" | "C";

export interface TierSpec {
  readonly id: TierId;
  readonly rows: number;
  readonly cols: number;
  readonly orders: number;
  readonly vehicles: number;
}

export const TIERS: Readonly<Record<TierId, TierSpec>> = Object.freeze({
  A: { id: "A", rows: 6, cols: 6, orders: 15, vehicles: 3 },
  B: { id: "B", rows: 9, cols: 9, orders: 40, vehicles: 5 },
  C: { id: "C", rows: 12, cols: 12, orders: 90, vehicles: 9 },
});

export interface BenchmarkInstance {
  readonly tier: TierId;
  readonly seed: number;
  readonly buildGraph: () => RoadGraph;
  readonly depot: Depot;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
  /** The static (Clarke-Wright) plan; every order is assigned. */
  readonly staticRoutes: readonly Route[];
}

/** Small deterministic PRNG (mulberry32). */
export function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface EdgeSpec {
  readonly from: string;
  readonly to: string;
  readonly weight: number;
}

const node = (r: number, c: number): string => `n${String(r)}_${String(c)}`;

export function generateInstance(tier: TierId, seed: number): BenchmarkInstance {
  const spec = TIERS[tier];
  const random = createRandom(seed * 7919 + tier.charCodeAt(0));
  const nodes: string[] = [];
  for (let r = 0; r < spec.rows; r++) {
    for (let c = 0; c < spec.cols; c++) {
      nodes.push(node(r, c));
    }
  }

  // Both directions for every neighbouring pair, independent weights 2..9.
  const pairs: [string, string][] = [];
  for (let r = 0; r < spec.rows; r++) {
    for (let c = 0; c < spec.cols; c++) {
      if (c + 1 < spec.cols) pairs.push([node(r, c), node(r, c + 1)]);
      if (r + 1 < spec.rows) pairs.push([node(r, c), node(r + 1, c)]);
    }
  }
  const edges = new Map<string, EdgeSpec>();
  const weight = (): number => 2 + Math.floor(random() * 8);
  for (const [a, b] of pairs) {
    edges.set(`${a}>${b}`, { from: a, to: b, weight: weight() });
    edges.set(`${b}>${a}`, { from: b, to: a, weight: weight() });
  }

  // About a quarter of the pairs become one-way, if connectivity allows.
  for (const [a, b] of pairs) {
    if (random() >= 0.25) {
      continue;
    }
    const key = random() < 0.5 ? `${a}>${b}` : `${b}>${a}`;
    const removed = edges.get(key);
    if (removed === undefined) {
      continue;
    }
    edges.delete(key);
    if (!stronglyConnected(nodes, edges)) {
      edges.set(key, removed);
    }
  }

  const edgeList = [...edges.values()].sort((x, y) =>
    `${x.from}>${x.to}` < `${y.from}>${y.to}` ? -1 : 1,
  );
  const buildGraph = (): RoadGraph => {
    const graph = new RoadGraph();
    for (const id of nodes) {
      graph.addNode({ id, lat: 0, lng: 0 });
    }
    for (const e of edgeList) {
      graph.addEdge({
        id: `${e.from}-${e.to}`,
        fromNodeId: e.from,
        toNodeId: e.to,
        baseWeight: e.weight,
      });
    }
    return graph;
  };

  const depotNode = node(Math.floor(spec.rows / 2), Math.floor(spec.cols / 2));
  const candidates = nodes.filter((id) => id !== depotNode);
  const orders: Order[] = [];
  for (let index = 0; index < spec.orders; index++) {
    const pick = Math.floor(random() * candidates.length);
    const [nodeId] = candidates.splice(pick, 1);
    orders.push({
      id: `o${String(index + 1).padStart(3, "0")}`,
      nodeId: nodeId as string,
      demand: 1 + Math.floor(random() * 3),
      status: "pending",
    });
  }

  const depot: Depot = { id: "depot", name: "Depot", nodeId: depotNode };
  const totalDemand = orders.reduce((sum, o) => sum + o.demand, 0);
  let capacity = Math.ceil((totalDemand / spec.vehicles) * 1.15);

  for (let attempt = 0; attempt < 200; attempt++, capacity++) {
    const vehicles: Vehicle[] = Array.from({ length: spec.vehicles }, (_, i) => ({
      id: `v${String(i + 1).padStart(2, "0")}`,
      label: `Vehicle ${String(i + 1)}`,
      capacity,
      depotId: depot.id,
      status: "idle",
    }));
    const plan = buildStaticPlan(buildGraph(), depot, orders, vehicles);
    if (plan.unassigned.length === 0 && plan.feasibility.feasible) {
      return Object.freeze({
        tier,
        seed,
        buildGraph,
        depot,
        orders: Object.freeze(orders),
        vehicles: Object.freeze(vehicles),
        staticRoutes: plan.routes,
      });
    }
  }

  throw new Error(`Could not build a complete static plan for tier ${tier} seed ${String(seed)}`);
}

function stronglyConnected(nodes: readonly string[], edges: ReadonlyMap<string, EdgeSpec>): boolean {
  const forward = new Map<string, string[]>();
  const backward = new Map<string, string[]>();
  for (const e of edges.values()) {
    (forward.get(e.from) ?? forward.set(e.from, []).get(e.from))?.push(e.to);
    (backward.get(e.to) ?? backward.set(e.to, []).get(e.to))?.push(e.from);
  }
  const reach = (adjacency: Map<string, string[]>): number => {
    const seen = new Set<string>([nodes[0] as string]);
    const stack = [nodes[0] as string];
    while (stack.length > 0) {
      for (const next of adjacency.get(stack.pop() as string) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    return seen.size;
  };
  return reach(forward) === nodes.length && reach(backward) === nodes.length;
}
