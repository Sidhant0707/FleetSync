import { describe, expect, it } from "vitest";

import {
  isBetter,
  optimizeSequence,
  planFeasibleSequence,
  scoreSequence,
  type CostFunction,
  type SequenceScore,
  type SequenceStop,
} from "./sequenceOptimizer.js";

const INF = Number.POSITIVE_INFINITY;

/** Cost table "from>to": value; missing pairs default to `fallback`. */
function table(entries: Record<string, number>, fallback = INF): CostFunction {
  return (from, to) => (from === to ? 0 : (entries[`${from}>${to}`] ?? fallback));
}

/** Points on a line: |x - y|. Symmetric. */
function line(positions: Record<string, number>): CostFunction {
  return (from, to) => Math.abs((positions[from] ?? 0) - (positions[to] ?? 0));
}

const stop = (id: string, nodeId = id): SequenceStop => ({ id, nodeId });

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) {
    return [[...items]];
  }
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(
      (rest) => [item, ...rest],
    ),
  );
}

/** Deterministic pseudo-random directed instance. */
function randomInstance(seed: number, n: number): {
  stops: SequenceStop[];
  cost: CostFunction;
} {
  let state = seed;
  const next = (): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const nodes = ["S", ...Array.from({ length: n }, (_, i) => `n${String(i)}`)];
  const entries: Record<string, number> = {};
  for (const a of nodes) {
    for (const b of nodes) {
      if (a !== b) {
        entries[`${a}>${b}`] = 1 + Math.floor(next() * 20);
      }
    }
  }
  return {
    stops: nodes.slice(1).map((node) => stop(node)),
    cost: table(entries),
  };
}

describe("scoreSequence and isBetter", () => {
  it("sums finite legs and counts legs without a path", () => {
    const cost = table({ "S>A": 2, "A>B": 3, "B>S": 4 });
    expect(scoreSequence("S", "S", [stop("A"), stop("B")], cost)).toEqual({
      infiniteLegs: 0,
      cost: 9,
    });
    expect(scoreSequence("S", "S", [stop("B"), stop("A")], cost)).toEqual({
      infiniteLegs: 3,
      cost: 0,
    });
    expect(scoreSequence("S", "S", [], cost)).toEqual({ infiniteLegs: 0, cost: 0 });
  });

  it("prefers fewer infinite legs, then lower cost, never a float-noise tie", () => {
    const a: SequenceScore = { infiniteLegs: 0, cost: 100 };
    expect(isBetter(a, { infiniteLegs: 1, cost: 1 })).toBe(true);
    expect(isBetter({ infiniteLegs: 0, cost: 99 }, a)).toBe(true);
    expect(isBetter({ infiniteLegs: 0, cost: 100 - 1e-12 }, a)).toBe(false);
    expect(isBetter(a, a)).toBe(false);
  });
});

describe("optimizeSequence", () => {
  it("keeps an already optimal order (warm start, no change)", () => {
    const cost = line({ S: 0, A: 1, B: 2, C: 3 });
    const result = optimizeSequence({
      startNodeId: "S",
      endNodeId: "S",
      stops: [stop("A"), stop("B"), stop("C")],
      cost,
    });
    expect(result).toMatchObject({
      order: ["A", "B", "C"],
      improved: false,
      passes: 1,
      limitReached: false,
      score: { infiniteLegs: 0, cost: 6 },
    });
  });

  it("untangles a crossing order", () => {
    const cost = line({ S: 0, A: 1, B: 2, C: 3, E: 4 });
    const result = optimizeSequence({
      startNodeId: "S",
      endNodeId: "S",
      stops: [stop("C"), stop("A"), stop("E"), stop("B")],
      cost,
    });
    expect(result.improved).toBe(true);
    expect(result.score.cost).toBe(8);
  });

  it("each neighbourhood works on its own", () => {
    const cost = line({ S: 0, A: 1, B: 2, C: 3, E: 4 });
    // Zig-zag order costs 12; the optimum (A, B, C, E) costs 8.
    const stops = [stop("C"), stop("A"), stop("E"), stop("B")];
    const base = { startNodeId: "S", endNodeId: "S", stops, cost };
    expect(scoreSequence("S", "S", stops, cost).cost).toBe(12);

    const twoOpt = optimizeSequence({ ...base, moves: ["two_opt"] });
    expect(twoOpt.score.cost).toBe(8);

    const orOpt = optimizeSequence({ ...base, moves: ["or_opt"] });
    expect(orOpt.score.cost).toBe(8);

    const none = optimizeSequence({ ...base, moves: [] });
    expect(none).toMatchObject({ improved: false, evaluations: 1 });
  });

  it("reorders to restore feasibility on a directed graph", () => {
    // A -> B has no path, B -> A does.
    const cost = table({ "S>B": 1, "B>A": 1, "A>S": 1, "S>A": 1, "B>S": 1 });
    const result = optimizeSequence({
      startNodeId: "S",
      endNodeId: "S",
      stops: [stop("A"), stop("B")],
      cost,
    });
    expect(result.order).toEqual(["B", "A"]);
    expect(result.score).toEqual({ infiniteLegs: 0, cost: 3 });
  });

  it("never worsens the warm start and ends at a local optimum (directed, random)", () => {
    for (let seed = 1; seed <= 25; seed++) {
      const { stops, cost } = randomInstance(seed, 6);
      const initial = scoreSequence("S", "S", stops, cost);
      const result = optimizeSequence({ startNodeId: "S", endNodeId: "S", stops, cost });
      expect(isBetter(initial, result.score)).toBe(false);
      expect(result.limitReached).toBe(false);

      // No single 2-opt or Or-opt move improves the result.
      const byId = new Map(stops.map((s) => [s.id, s]));
      const chosen = result.order.map((id) => byId.get(id) as SequenceStop);
      const again = optimizeSequence({ startNodeId: "S", endNodeId: "S", stops: chosen, cost });
      expect(again.improved).toBe(false);
    }
  });

  it("stays close to the brute-force optimum on small instances", () => {
    let matches = 0;
    for (let seed = 1; seed <= 25; seed++) {
      const { stops, cost } = randomInstance(seed, 5);
      const result = optimizeSequence({ startNodeId: "S", endNodeId: "S", stops, cost });
      const optimum = Math.min(
        ...permutations(stops).map((p) => scoreSequence("S", "S", p, cost).cost),
      );
      expect(result.score.cost).toBeGreaterThanOrEqual(optimum);
      if (result.score.cost === optimum) {
        matches += 1;
      }
    }
    // A heuristic, not exact: report the rate, but require it to be useful.
    expect(matches).toBeGreaterThanOrEqual(15);
  });

  it("respects the evaluation and pass limits", () => {
    const cost = line({ S: 0, A: 1, B: 2, C: 3 });
    const stops = [stop("C"), stop("A"), stop("B")];
    const byEvaluations = optimizeSequence({
      startNodeId: "S",
      endNodeId: "S",
      stops,
      cost,
      maxEvaluations: 1,
    });
    expect(byEvaluations).toMatchObject({
      order: ["C", "A", "B"],
      improved: false,
      limitReached: true,
      evaluations: 1,
    });

    const byPasses = optimizeSequence({ startNodeId: "S", endNodeId: "S", stops, cost, maxPasses: 1 });
    expect(byPasses.passes).toBe(1);
    expect(byPasses.limitReached).toBe(true);
  });

  it("is deterministic and does not mutate its input", () => {
    const { stops, cost } = randomInstance(7, 7);
    const copy = stops.map((s) => ({ ...s }));
    const a = optimizeSequence({ startNodeId: "S", endNodeId: "S", stops, cost });
    const b = optimizeSequence({ startNodeId: "S", endNodeId: "S", stops, cost });
    expect(a).toEqual(b);
    expect(stops).toEqual(copy);
  });
});

describe("planFeasibleSequence", () => {
  it("reports an unreachable end: no tour exists", () => {
    const cost = table({ "S>A": 1, "A>S": 1 });
    expect(
      planFeasibleSequence({ startNodeId: "X", endNodeId: "S", stops: [stop("A")], cost }),
    ).toMatchObject({ feasible: false, depotReachable: false, dropped: [] });
  });

  it("returns the feasible warm start unchanged without dropping", () => {
    const cost = line({ S: 0, A: 1, B: 2 });
    expect(
      planFeasibleSequence({ startNodeId: "S", endNodeId: "S", stops: [stop("A"), stop("B")], cost }),
    ).toMatchObject({
      order: ["A", "B"],
      feasible: true,
      depotReachable: true,
      improved: false,
      dropped: [],
      initialScore: { infiniteLegs: 0, cost: 4 },
    });
  });

  it("drops stops unreachable from the start or that cannot reach the end", () => {
    const cost = table({
      "S>A": 1, "A>S": 1, // A fine
      "U>S": 1, // U cannot be reached from S
      "S>T": 1, // T cannot reach S
      "A>U": 1, "A>T": 1, "T>A": 1, "U>A": 1,
    });
    const result = planFeasibleSequence({
      startNodeId: "S",
      endNodeId: "S",
      stops: [stop("T"), stop("A"), stop("U")],
      cost,
    });
    expect(result).toMatchObject({ order: ["A"], feasible: true, dropped: ["T", "U"], improved: true });
  });

  it("drops the fewest stops when two are mutually exclusive, ties by ID", () => {
    // P and Q are each serviceable alone, but P -> Q and Q -> P have no path.
    const cost = table({ "S>P": 1, "P>S": 1, "S>Q": 1, "Q>S": 1 });
    const result = planFeasibleSequence({
      startNodeId: "S",
      endNodeId: "S",
      stops: [stop("Q"), stop("P")],
      cost,
    });
    expect(result).toMatchObject({ feasible: true, dropped: ["P"], order: ["Q"] });
  });

  it("drops the stop whose removal leaves the cheaper tour", () => {
    // P and R conflict (no path between them); either alone is feasible,
    // but S-P-S costs 2 and S-R-S costs 18, so R is dropped.
    const cost = table({ "S>P": 1, "P>S": 1, "S>R": 9, "R>S": 9 });
    const result = planFeasibleSequence({
      startNodeId: "S",
      endNodeId: "S",
      stops: [stop("P"), stop("R")],
      cost,
    });
    expect(result).toMatchObject({
      feasible: true,
      dropped: ["R"],
      order: ["P"],
      score: { infiniteLegs: 0, cost: 2 },
    });
  });

  it("handles no stops", () => {
    const cost = table({ "S>D": 3 });
    expect(planFeasibleSequence({ startNodeId: "S", endNodeId: "D", stops: [], cost })).toMatchObject({
      order: [],
      feasible: true,
      score: { infiniteLegs: 0, cost: 3 },
    });
  });
});
