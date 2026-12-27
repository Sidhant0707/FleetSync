import type { OperationalEvent } from "../domain/operationalEvents.js";
import { SimulationEngine } from "../domain/simulation.js";
import { createRandom, type BenchmarkInstance } from "./instance.js";

/**
 * Disruption scenarios (Phase 3, M6.0). Events are derived from the static
 * plan's undisturbed run, so they hit edges the plan really uses in the
 * future, and are then applied identically to every strategy.
 *
 * Implemented scenario classes (S6 is new in M7.5 and has no Notion ID of its
 * own):
 *   S1_none            no disruption: quality baseline
 *   S2_closure         one future route edge closes at 25% of the makespan
 *   S2_multi_closure   three future route edges close at 20%, 35%, 50%
 *   S2_isolation       every edge into one future stop closes at 25%: the
 *                      order becomes unreachable (exercises the fallback)
 *   S2_closure_reopen  one closure at 25%, reopened at 60%
 *   S2_retime          three future route edges become 3x slower at 25%
 *   S6_cancellation    ceil(10% of orders) are cancelled at 25%, chosen from
 *                      the orders the undisturbed run serves strictly after
 *                      that instant (so each is still on a route then). With
 *                      no service time no order is in service at an instant.
 *                      Fewer eligible orders than required is an error: the
 *                      disruption size never varies silently.
 *   S3_breakdown       one vehicle breaks down for good at 25% (M9), chosen at
 *                      random from the vehicles that, in the undisturbed run,
 *                      still serve at least one order strictly after that
 *                      instant, so it always leaves orders behind. No such
 *                      vehicle is an error.
 *   S3_breakdown_return  as S3_breakdown, and the vehicle is repaired where it
 *                      stands at 50% (M11).
 *   S4_new_orders      ceil(10% of orders) new orders arrive one by one, evenly
 *                      spread over 10% to 50% of the makespan (M10), each at a
 *                      random node that has no order and is not the depot,
 *                      with demand 1 to 3 like the original orders.
 */

export const SCENARIOS = [
  "S1_none",
  "S2_closure",
  "S2_multi_closure",
  "S2_isolation",
  "S2_closure_reopen",
  "S2_retime",
  "S6_cancellation",
  "S3_breakdown",
  "S4_new_orders",
  "S3_breakdown_return",
] as const;

export type ScenarioId = (typeof SCENARIOS)[number];

export interface Baseline {
  /** Undisturbed makespan of the static plan. */
  readonly makespan: number;
  /** Every edge entry of the undisturbed run, in time order. */
  readonly entries: readonly { readonly simTime: number; readonly edgeId: string; readonly toNodeId: string }[];
  /** When the undisturbed run served each order. */
  readonly servedAt: ReadonlyMap<string, number>;
  /** Which vehicle served each order in the undisturbed run. */
  readonly servedBy: ReadonlyMap<string, string>;
}

export function runBaseline(instance: BenchmarkInstance): Baseline {
  const engine = new SimulationEngine({
    graph: instance.buildGraph(),
    depot: instance.depot,
    routes: instance.staticRoutes,
    orders: instance.orders,
    vehicles: instance.vehicles,
  });
  engine.start();
  engine.advanceTo(1e9);
  const state = engine.getState();
  if (state.status !== "completed" || state.completedAtSimTime === null) {
    throw new Error("The undisturbed static plan did not complete");
  }
  const entries = engine.getEvents().flatMap((e) =>
    e.type === "vehicle.edge_entered"
      ? [{ simTime: e.simTime, edgeId: e.edgeId, toNodeId: e.toNodeId }]
      : [],
  );
  const servedAt = new Map(state.deliveries.map((d) => [d.orderId, d.deliveredAtSimTime] as const));
  const servedBy = new Map(state.deliveries.map((d) => [d.orderId, d.vehicleId] as const));
  return { makespan: state.completedAtSimTime, entries, servedAt, servedBy };
}

export function buildScenario(
  scenario: ScenarioId,
  instance: BenchmarkInstance,
  baseline: Baseline,
): readonly OperationalEvent[] {
  const random = createRandom(instance.seed * 104729 + scenario.length * 31 + instance.tier.charCodeAt(0));
  const at = (fraction: number): number => Math.max(1, Math.round(baseline.makespan * fraction));
  const used = new Set<string>();
  let counter = 0;
  const id = (): string => `${scenario}-${String(++counter)}`;

  /** A random edge entered strictly after `time` in the undisturbed run. */
  const futureEdge = (time: number): string | null => {
    const options = [
      ...new Set(baseline.entries.filter((e) => e.simTime > time).map((e) => e.edgeId)),
    ]
      .filter((edgeId) => !used.has(edgeId))
      .sort();
    if (options.length === 0) {
      return null;
    }
    const edgeId = options[Math.floor(random() * options.length)] as string;
    used.add(edgeId);
    return edgeId;
  };

  const close = (time: number): OperationalEvent[] => {
    const edgeId = futureEdge(time);
    return edgeId === null ? [] : [{ id: id(), type: "road_closed", effectiveTime: time, edgeId }];
  };

  switch (scenario) {
    case "S1_none":
      return [];

    case "S2_closure":
      return close(at(0.25));

    case "S2_multi_closure":
      return [...close(at(0.2)), ...close(at(0.35)), ...close(at(0.5))];

    case "S2_closure_reopen": {
      const closure = close(at(0.25));
      const first = closure[0];
      if (first === undefined || first.type !== "road_closed") {
        return closure;
      }
      return [...closure, { id: id(), type: "road_reopened", effectiveTime: at(0.6), edgeId: first.edgeId }];
    }

    case "S2_retime": {
      const time = at(0.25);
      const events: OperationalEvent[] = [];
      for (let k = 0; k < 3; k++) {
        const edgeId = futureEdge(time);
        if (edgeId !== null) {
          events.push({ id: id(), type: "travel_time_changed", effectiveTime: time, edgeId, multiplier: 3 });
        }
      }
      return events;
    }

    case "S6_cancellation": {
      const time = at(0.25);
      const count = Math.ceil(instance.orders.length * 0.1);
      const eligible = instance.orders
        .map((o) => o.id)
        .filter((orderId) => (baseline.servedAt.get(orderId) ?? -1) > time)
        .sort();
      if (eligible.length < count) {
        throw new Error(
          `S6_cancellation needs ${String(count)} orders served after t=${String(time)}, but tier ${instance.tier} seed ${String(instance.seed)} has ${String(eligible.length)}`,
        );
      }
      const events: OperationalEvent[] = [];
      for (let k = 0; k < count; k++) {
        const [orderId] = eligible.splice(Math.floor(random() * eligible.length), 1);
        if (orderId !== undefined) {
          events.push({ id: id(), type: "order_cancelled", effectiveTime: time, orderId });
        }
      }
      return events;
    }

    case "S3_breakdown":
    case "S3_breakdown_return": {
      const time = at(0.25);
      const eligible = [
        ...new Set(
          [...baseline.servedAt]
            .filter(([, servedAt]) => servedAt > time)
            .map(([orderId]) => baseline.servedBy.get(orderId) ?? ""),
        ),
      ]
        .filter((vehicleId) => vehicleId !== "")
        .sort();
      const vehicleId = eligible[Math.floor(random() * eligible.length)];
      if (vehicleId === undefined) {
        throw new Error(
          `${scenario} needs a vehicle with an order served after t=${String(time)}, but tier ${instance.tier} seed ${String(instance.seed)} has none`,
        );
      }
      const breakdown: OperationalEvent = { id: id(), type: "vehicle_broken_down", effectiveTime: time, vehicleId };
      return scenario === "S3_breakdown"
        ? [breakdown]
        : [breakdown, { id: id(), type: "vehicle_available", effectiveTime: at(0.5), vehicleId }];
    }

    case "S4_new_orders": {
      const count = Math.ceil(instance.orders.length * 0.1);
      const taken = new Set([instance.depot.nodeId, ...instance.orders.map((o) => o.nodeId)]);
      const free = allNodeIds(instance.buildGraph())
        .filter((nodeId) => !taken.has(nodeId))
        .sort();
      if (free.length < count) {
        throw new Error(
          `S4_new_orders needs ${String(count)} free nodes, but tier ${instance.tier} seed ${String(instance.seed)} has ${String(free.length)}`,
        );
      }
      const events: OperationalEvent[] = [];
      for (let k = 0; k < count; k++) {
        const [nodeId] = free.splice(Math.floor(random() * free.length), 1);
        if (nodeId !== undefined) {
          events.push({
            id: id(),
            type: "order_created",
            effectiveTime: at(0.1 + (count === 1 ? 0 : (0.4 * k) / (count - 1))),
            orderId: `new${String(k + 1).padStart(3, "0")}`,
            nodeId,
            demand: 1 + Math.floor(random() * 3),
          });
        }
      }
      return events;
    }

    case "S2_isolation": {
      const time = at(0.25);
      const orderNodes = new Set(instance.orders.map((o) => o.nodeId));
      const targets = [
        ...new Set(
          baseline.entries
            .filter((e) => e.simTime > time && orderNodes.has(e.toNodeId))
            .map((e) => e.toNodeId),
        ),
      ].sort();
      if (targets.length === 0) {
        return [];
      }
      const target = targets[Math.floor(random() * targets.length)] as string;
      const graph = instance.buildGraph();
      const incoming = allEdgeIds(graph)
        .filter((edgeId) => graph.getEdge(edgeId).toNodeId === target)
        .sort();
      return incoming.map((edgeId) => ({ id: id(), type: "road_closed" as const, effectiveTime: time, edgeId }));
    }
  }
}

/** Every node of a generated grid is named n<r>_<c>. */
function allNodeIds(graph: ReturnType<BenchmarkInstance["buildGraph"]>): string[] {
  const ids: string[] = [];
  for (let r = 0; r < 64; r++) {
    for (let c = 0; c < 64; c++) {
      const nodeId = `n${String(r)}_${String(c)}`;
      if (graph.hasNode(nodeId)) {
        ids.push(nodeId);
      }
    }
  }
  return ids;
}

function allEdgeIds(graph: ReturnType<BenchmarkInstance["buildGraph"]>): string[] {
  return allNodeIds(graph).flatMap((nodeId) => graph.getOutgoingEdges(nodeId).map((e) => e.id));
}
