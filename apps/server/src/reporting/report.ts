import type { BenchmarkOptions, Comparison, Report } from "../../../../packages/benchmark.js";
import { percentile, runBenchmark, toCsv, type BenchmarkRow } from "../evaluation/benchmark.js";
import { STRATEGIES, type StrategyId } from "../evaluation/strategies.js";
import { SCENARIOS } from "../evaluation/scenarios.js";

const original = ["naive", "static_only", "cold", "fleetsync"] as const;
export function options(input: unknown): BenchmarkOptions | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  if (Object.keys(input).some((k) => !["tier", "seedCount", "advanced"].includes(k))) return null;
  const { tier, seedCount = 5, advanced = false } = input as Record<string, unknown>;
  if (tier !== "A" && tier !== "B" && tier !== "C") return null;
  if (
    typeof seedCount !== "number" ||
    !Number.isInteger(seedCount) ||
    seedCount < 1 ||
    seedCount > 20 ||
    typeof advanced !== "boolean"
  )
    return null;
  return { tier, seedCount, advanced };
}
export function design(o: BenchmarkOptions) {
  const strategies = o.advanced ? [...STRATEGIES] : [...original];
  const seeds = Array.from({ length: o.seedCount }, (_, i) => i + 1);
  return { strategies, seeds, scenarios: [...SCENARIOS], tiers: [o.tier] };
}
export function size(o: BenchmarkOptions) {
  const { strategies, scenarios, seeds } = design(o);
  return strategies.length * scenarios.length * seeds.length;
}

const percent = (a: number, b: number) => (b ? (100 * a) / b : null);
export function compare(rows: readonly BenchmarkRow[], strategy: StrategyId): Comparison {
  const runs = rows.filter((r) => r.strategy === strategy);
  if (!runs.length) throw Error("Missing strategy");
  const sum = (get: (r: BenchmarkRow) => number) => runs.reduce((s, r) => s + get(r), 0);
  const mean = (get: (r: BenchmarkRow) => number) => sum(get) / runs.length;
  const delivered = sum((r) => r.delivered);
  const eligible = sum((r) => r.totalOrders - r.cancelledOrders);
  const times = runs.flatMap((r) => r.latenciesMs);
  const events = times.length;
  if (events !== sum((r) => r.events) || times.some((t) => t < 0 || !Number.isFinite(t)))
    throw Error("Inconsistent timing samples");
  const repair = strategy.startsWith("fleetsync");
  const affecting = sum((r) => r.affectingEvents);
  // Match the CLI's per-run clamp. A new-order fallback may have no affected route.
  const local = sum((r) => Math.max(0, r.affectingEvents - r.fallbackEvents));
  return {
    strategy,
    runs: runs.length,
    delivered,
    eligible,
    deliveryRate: percent(delivered, eligible),
    travel: mean((r) => r.totalTravelTime),
    lateness: mean((r) => r.latenessTotal),
    lateOrders: sum((r) => r.lateOrders),
    violations: sum((r) => r.invariantViolations),
    cost: mean((r) => r.benchmarkCost),
    events,
    median: events ? percentile(times, 50) : null,
    p95: events ? percentile(times, 95) : null,
    average: events ? times.reduce((a, b) => a + b, 0) / events : null,
    max: events ? Math.max(...times) : null,
    routeChanges: mean((r) => r.routeChanges),
    stopChurn: mean((r) => r.stopChurn),
    affecting,
    fallback: repair ? sum((r) => r.fallbackEvents) : null,
    localRate: repair ? percent(local, affecting) : null,
    preserved: percent(
      sum((r) => r.committedPreserved),
      sum((r) => r.committedChecked),
    ),
    reassigned: percent(
      sum((r) => r.reassignedOrders),
      sum((r) => r.comparableOrders),
    ),
  };
}

export function summarize(o: BenchmarkOptions, rows: BenchmarkRow[], durationMs: number): Report {
  const { scenarios, strategies, seeds } = design(o);
  const keys = new Set(rows.map((r) => [r.tier, r.scenario, r.seed, r.strategy].join("/")));
  if (keys.size !== rows.length || rows.length !== size(o)) throw Error("Unexpected result count");
  for (const sc of scenarios)
    for (const seed of seeds)
      for (const arm of strategies) {
        if (!keys.has([o.tier, sc, seed, arm].join("/"))) throw Error("Unpaired benchmark observation");
      }
  const groups: Report["groups"] = {};
  for (const name of ["all", ...scenarios]) {
    const group = name === "all" ? rows : rows.filter((r) => r.scenario === name);
    groups[name] = strategies.map((strategy) => compare(group, strategy));
  }
  return {
    version: 1,
    options: o,
    seeds,
    scenarios,
    strategies,
    groups,
    durationMs,
    csv: toCsv(rows),
    platform: "Node " + process.version + " · " + process.platform + " " + process.arch,
  };
}

export function evaluate(o: BenchmarkOptions, progress: (done: number) => void) {
  const start = performance.now();
  const total = size(o);
  let count = 0;
  const rows = runBenchmark(design(o), () => {
    count++;
    if (count % Math.ceil(total / 100) === 0) progress(count);
  });
  return summarize(o, rows, Math.round(performance.now() - start));
}
