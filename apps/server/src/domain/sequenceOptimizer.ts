/**
 * Warm-started, bounded re-sequencing of one vehicle's remaining stops
 * (Phase 3, M5.1). Pure and deterministic; knows nothing about the engine.
 *
 * A tour is start -> stops (in order) -> end on DIRECTED costs, so reversing
 * a segment changes its cost and every candidate is re-evaluated in full.
 * Scores are compared lexicographically: first the number of legs with no
 * path (infinite cost), then the total finite cost. The search therefore
 * moves towards feasibility before it optimizes distance.
 *
 * Local search (mode B):
 *   - warm start: the current order is the initial solution;
 *   - neighbourhoods, in this fixed order: 2-opt (reverse stops i..j), then
 *     Or-opt (move a run of 1..3 consecutive stops to another position);
 *   - first improvement, scanned in a fixed order; after an improvement the
 *     pass restarts;
 *   - bounded by a pass limit and an evaluation limit (no wall clock), so
 *     results are reproducible.
 *
 * Infeasible stops: a stop that cannot be reached from the start, or from
 * which the end cannot be reached, can never be in a feasible tour and is
 * dropped first. If the best order is still infeasible (directed graphs can
 * make two individually serviceable stops mutually exclusive), stops are
 * dropped one at a time, each time removing the stop whose removal gives the
 * best re-optimized score (ties: smaller stop ID), until the tour is
 * feasible. When the end itself cannot be reached from the start, no tour
 * exists: `depotReachable` is false.
 */

/** Directed travel cost; Number.POSITIVE_INFINITY when there is no path. */
export type CostFunction = (fromNodeId: string, toNodeId: string) => number;

export interface SequenceStop {
  readonly id: string;
  readonly nodeId: string;
}

export type SequenceMove = "two_opt" | "or_opt";

export interface SequenceLimits {
  /** Neighbourhoods to use, always scanned 2-opt first. Default both. */
  readonly moves?: readonly SequenceMove[];
  /** Maximum full passes over both neighbourhoods. Default 50. */
  readonly maxPasses?: number;
  /** Maximum tour evaluations across the whole call. Default 20 000. */
  readonly maxEvaluations?: number;
}

export interface SequenceInput extends SequenceLimits {
  readonly startNodeId: string;
  readonly endNodeId: string;
  /** Current order: the warm start. */
  readonly stops: readonly SequenceStop[];
  readonly cost: CostFunction;
}

export interface SequenceScore {
  /** Legs without a path. Zero means the tour is feasible. */
  readonly infiniteLegs: number;
  /** Sum of the finite leg costs. */
  readonly cost: number;
}

export interface SequenceResult {
  /** Stop IDs in the chosen order. */
  readonly order: readonly string[];
  readonly score: SequenceScore;
  readonly improved: boolean;
  readonly passes: number;
  readonly evaluations: number;
  /** True when a limit stopped the search before a local optimum. */
  readonly limitReached: boolean;
}

export interface FeasibleSequenceResult extends SequenceResult {
  readonly feasible: boolean;
  /** False when the end cannot be reached from the start at all. */
  readonly depotReachable: boolean;
  /** Stops removed to reach feasibility, in removal order. */
  readonly dropped: readonly string[];
  /** Score of the warm start, before any change. */
  readonly initialScore: SequenceScore;
}

const DEFAULT_MAX_PASSES = 50;
const DEFAULT_MAX_EVALUATIONS = 20_000;
const MAX_SEGMENT = 3;

/** Scores a tour start -> stops -> end. */
export function scoreSequence(
  startNodeId: string,
  endNodeId: string,
  stops: readonly SequenceStop[],
  cost: CostFunction,
): SequenceScore {
  let infiniteLegs = 0;
  let total = 0;
  let from = startNodeId;
  for (const node of [...stops.map((stop) => stop.nodeId), endNodeId]) {
    const leg = cost(from, node);
    if (Number.isFinite(leg)) {
      total += leg;
    } else {
      infiniteLegs += 1;
    }
    from = node;
  }
  return { infiniteLegs, cost: total };
}

/** True when `a` is strictly better than `b`. */
export function isBetter(a: SequenceScore, b: SequenceScore): boolean {
  if (a.infiniteLegs !== b.infiniteLegs) {
    return a.infiniteLegs < b.infiniteLegs;
  }
  // Relative tolerance so float noise can never make the search cycle.
  return a.cost < b.cost - 1e-9 * Math.max(1, Math.abs(b.cost));
}

/** Warm-started bounded 2-opt + Or-opt. Never drops a stop. */
export function optimizeSequence(input: SequenceInput): SequenceResult {
  const maxPasses = input.maxPasses ?? DEFAULT_MAX_PASSES;
  const maxEvaluations = input.maxEvaluations ?? DEFAULT_MAX_EVALUATIONS;
  const moves = new Set<SequenceMove>(input.moves ?? ["two_opt", "or_opt"]);
  const score = (stops: readonly SequenceStop[]): SequenceScore =>
    scoreSequence(input.startNodeId, input.endNodeId, stops, input.cost);

  let current = [...input.stops];
  let best = score(current);
  let evaluations = 1;
  let passes = 0;
  let improved = false;
  let limitReached = false;

  search: while (true) {
    if (passes >= maxPasses) {
      limitReached = true;
      break;
    }
    passes += 1;

    for (const candidate of neighbours(current, moves)) {
      if (evaluations >= maxEvaluations) {
        limitReached = true;
        break search;
      }
      evaluations += 1;
      const candidateScore = score(candidate);
      if (isBetter(candidateScore, best)) {
        current = candidate;
        best = candidateScore;
        improved = true;
        continue search;
      }
    }

    break; // a full pass without improvement: local optimum
  }

  return Object.freeze({
    order: Object.freeze(current.map((stop) => stop.id)),
    score: Object.freeze(best),
    improved,
    passes,
    evaluations,
    limitReached,
  });
}

/**
 * Re-sequences and, only if needed, drops stops until the tour is feasible.
 * See the module doc for the drop rule.
 */
export function planFeasibleSequence(input: SequenceInput): FeasibleSequenceResult {
  const { startNodeId, endNodeId, cost } = input;
  const initialScore = scoreSequence(startNodeId, endNodeId, input.stops, cost);

  if (!Number.isFinite(cost(startNodeId, endNodeId))) {
    return Object.freeze({
      order: Object.freeze(input.stops.map((stop) => stop.id)),
      score: Object.freeze(initialScore),
      initialScore: Object.freeze(initialScore),
      improved: false,
      passes: 0,
      evaluations: 0,
      limitReached: false,
      feasible: false,
      depotReachable: false,
      dropped: Object.freeze([]),
    });
  }

  const dropped: string[] = [];
  let remaining = input.stops.filter((stop) => {
    const serviceable =
      Number.isFinite(cost(startNodeId, stop.nodeId)) &&
      Number.isFinite(cost(stop.nodeId, endNodeId));
    return serviceable;
  });
  dropped.push(
    ...input.stops
      .filter((stop) => !remaining.includes(stop))
      .map((stop) => stop.id)
      .sort(compareIds),
  );

  let passes = 0;
  let evaluations = 0;
  let limitReached = false;
  const run = (stops: readonly SequenceStop[]): SequenceResult => {
    const result = optimizeSequence({ ...input, stops });
    passes += result.passes;
    evaluations += result.evaluations;
    limitReached ||= result.limitReached;
    return result;
  };

  let result = run(remaining);
  while (result.score.infiniteLegs > 0 && remaining.length > 0) {
    let bestDrop: { stop: SequenceStop; result: SequenceResult } | null = null;
    for (const stop of [...remaining].sort((a, b) => compareIds(a.id, b.id))) {
      const trial = run(remaining.filter((other) => other !== stop));
      if (bestDrop === null || isBetter(trial.score, bestDrop.result.score)) {
        bestDrop = { stop, result: trial };
      }
    }
    if (bestDrop === null) {
      break;
    }
    const removed = bestDrop.stop;
    remaining = remaining.filter((stop) => stop !== removed);
    dropped.push(removed.id);
    result = bestDrop.result;
  }

  const unchangedOrder =
    dropped.length === 0 &&
    result.order.every((id, index) => id === input.stops[index]?.id);

  return Object.freeze({
    order: result.order,
    score: result.score,
    initialScore: Object.freeze(initialScore),
    improved: !unchangedOrder,
    passes,
    evaluations,
    limitReached,
    feasible: result.score.infiniteLegs === 0,
    depotReachable: true,
    dropped: Object.freeze(dropped),
  });
}

/** Candidate orders in a fixed scan order: all 2-opt moves, then Or-opt. */
function* neighbours(
  stops: readonly SequenceStop[],
  moves: ReadonlySet<SequenceMove>,
): Generator<SequenceStop[]> {
  const n = stops.length;

  for (let i = 0; moves.has("two_opt") && i < n - 1; i++) {
    for (let j = i + 1; j < n; j++) {
      yield [
        ...stops.slice(0, i),
        ...stops.slice(i, j + 1).reverse(),
        ...stops.slice(j + 1),
      ];
    }
  }

  const maxLength = moves.has("or_opt") ? Math.min(MAX_SEGMENT, n - 1) : 0;
  for (let length = 1; length <= maxLength; length++) {
    for (let i = 0; i + length <= n; i++) {
      const segment = stops.slice(i, i + length);
      const rest = [...stops.slice(0, i), ...stops.slice(i + length)];
      for (let k = 0; k <= rest.length; k++) {
        if (k === i) {
          continue; // same position
        }
        yield [...rest.slice(0, k), ...segment, ...rest.slice(k)];
      }
    }
  }
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
