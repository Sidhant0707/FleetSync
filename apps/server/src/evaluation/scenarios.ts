import type { OperationalEvent } from "../domain/operationalEvents.js";
import { SimulationEngine } from "../domain/simulation.js";
import { createRandom, type BenchmarkInstance } from "./instance.js";

/**
 * Disruption scenarios (Phase 3, M6.0). Events are derived from the static
 * plan's undisturbed run, so they hit edges the plan really uses in the
 * future, and are then applied identically to every strategy.
 *
 * Implemented scenario classes (breakdown and new-order scenarios, S3/S4,
 * need features that are deferred and are not evaluated):
 *   S1_none            no disruption: quality baseline
 *   S2_closure         one future route edge closes at 25% of the makespan
 *   S2_multi_closure   three future route edges close at 20%, 35%, 50%
 *   S2_isolation       every edge into one future stop closes at 25%: the
 *                      order becomes unreachable (exercises the fallback)
 *   S2_closure_reopen  one closure at 25%, reopened at 60%
 *   S2_retime          three future route edges become 3x slower at 25%
 */

export const SCENARIOS = [
  "S1_none",
  "S2_closure",
  "S2_multi_closure",
  "S2_isolation",
  "S2_closure_reopen",
  "S2_retime",
] as const;

export type ScenarioId = (typeof SCENARIOS)[number];

export interface Baseline {
  /** Undisturbed makespan of the static plan. */
  readonly makespan: number;
  /** Every edge entry of the undisturbed run, in time order. */
  readonly entries: readonly { readonly simTime: number; readonly edgeId: string; readonly toNodeId: string }[];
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
  return { makespan: state.completedAtSimTime, entries };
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

function allEdgeIds(graph: ReturnType<BenchmarkInstance["buildGraph"]>): string[] {
  const ids: string[] = [];
  // Every node of a generated grid is named n<r>_<c>; walk outgoing edges.
  for (let r = 0; r < 64; r++) {
    for (let c = 0; c < 64; c++) {
      const nodeId = `n${String(r)}_${String(c)}`;
      if (graph.hasNode(nodeId)) {
        ids.push(...graph.getOutgoingEdges(nodeId).map((e) => e.id));
      }
    }
  }
  return ids;
}
