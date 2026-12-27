import { generateInstance, type TierId } from "./instance.js";
import { prepareScenario, runBaseline, type ScenarioId } from "./scenarios.js";
import { runStrategy, type RunMetrics, type StrategyId } from "./strategies.js";

/**
 * Benchmark runner and report (Phase 3, M6.2).
 *
 * For every tier x scenario x seed one instance is generated, its events are
 * derived once, and every strategy runs on its own fresh copy of the graph.
 * All outputs except the wall-clock latencies are deterministic.
 *
 * Reported per tier x scenario x strategy as mean and sample standard
 * deviation over seeds, each metric on its own (no single score). Derived:
 *   service rate         delivered / (total orders - cancelled orders)
 *   travel overhead      travel time vs the same seed's S1 run of the same
 *                        strategy (only for runs that completed and
 *                        delivered everything)
 *   latency ratio        fleetsync mean latency / cold mean latency
 *   local repair rate    affecting events resolved without the fallback
 *   recovery efficiency  (undelivered_static - undelivered_fleetsync) /
 *                        undelivered_static; N/A when static-only lost none.
 *                        Cancelled orders are never counted as undelivered.
 *   travel saved         (S6) static-only travel minus the strategy's travel,
 *                        same seed: what responding to cancellations saves
 *   reassignment (M8.5) fleetsync vs fleetsync_reassign, paired by seed:
 *                        unserved = unreachable + unassigned, releases, pool
 *                        insertions, CAR, travel difference, seeds with
 *                        more / fewer / equal deliveries
 *   breakdown (M9, S3)   orders the broken vehicle left (released), how many of
 *                        them another vehicle took, and how many stayed
 *                        unassigned, for static-only, cold and fleetsync
 *   new orders (M10, S4) how many new orders were delivered, how many stayed
 *                        unassigned, vehicles sent out, and the mean time from
 *                        arrival to delivery (delivered ones only)
 *   mean delivery time   (M11, breakdown scenarios) over delivered orders only, so
 *                        compare it only where the same orders were delivered
 *   next trips (M11)     fleetsync vs fleetsync_multitrip, in the same form
 *   product policies (M10) fleetsync vs fleetsync_full, paired by seed, in the
 *                        same form as the M8.5 comparison
 *   time (M12)           fleetsync_multitrip vs fleetsync_timed in the same
 *                        form; on-time rate = delivered on time / all orders with
 *                        a window; minutes over the route limit
 * BenchmarkCost (secondary, Notion policy weights): travel + 30 x (vehicles
 * used - 1) + 5 x stop churn + 2 x late minutes.
 */

export interface BenchmarkConfig {
  readonly tiers: readonly TierId[];
  readonly scenarios: readonly ScenarioId[];
  readonly seeds: readonly number[];
  readonly strategies: readonly StrategyId[];
}

export interface BenchmarkRow extends RunMetrics {
  readonly tier: TierId;
  readonly scenario: ScenarioId;
  readonly seed: number;
  readonly baselineMakespan: number;
  readonly benchmarkCost: number;
}

export function benchmarkCost(m: RunMetrics): number {
  return m.totalTravelTime + 30 * Math.max(0, m.vehiclesUsed - 1) + 5 * m.stopChurn + 2 * m.latenessTotal;
}

export function runBenchmark(
  config: BenchmarkConfig,
  onRow?: (row: BenchmarkRow) => void,
): BenchmarkRow[] {
  const rows: BenchmarkRow[] = [];
  for (const tier of config.tiers) {
    for (const seed of config.seeds) {
      const plain = generateInstance(tier, seed);
      const plainBaseline = runBaseline(plain);
      for (const scenario of config.scenarios) {
        const { instance, events, baseline, maxRouteDuration, timed } = prepareScenario(scenario, plain, plainBaseline);
        for (const strategy of config.strategies) {
          const metrics = runStrategy(strategy, instance, events, {
            horizon: baseline.makespan * 6,
            maxRouteDuration,
            timed,
          });
          const row: BenchmarkRow = {
            tier,
            scenario,
            seed,
            baselineMakespan: baseline.makespan,
            ...metrics,
            benchmarkCost: benchmarkCost(metrics),
          };
          rows.push(row);
          onRow?.(row);
        }
      }
    }
  }
  return rows;
}

export const CSV_COLUMNS = [
  "tier", "scenario", "seed", "strategy", "totalOrders", "delivered", "unreachable",
  "blockedVehicles", "completed", "makespan", "baselineMakespan", "totalTravelTime",
  "vehiclesUsed", "events", "affectingEvents", "latencyMeanMs", "latencyMaxMs",
  "routeChanges", "stopChurn", "fallbackEvents", "invariantViolations", "benchmarkCost",
  "modifiedRoutes", "activeRoutes", "invertedPairs", "comparablePairs",
  "reassignedOrders", "comparableOrders", "committedPreserved", "committedChecked",
  "cancelledOrders", "skippedStops",
  // M8.5 (appended; without a breakdown, 0 for every arm but fleetsync_reassign)
  "unassignedOrders", "releasedOrders", "poolInsertions",
  // M9 (appended; 0 without a breakdown)
  "brokenVehicles",
  // M10 (appended; 0 without a new order or a vehicle sent out)
  "createdOrders", "createdDelivered", "createdWaitTotal", "dispatchedVehicles", "dispatchedOrders",
  // M11 (appended; the first four are 0 without a repaired vehicle or a second trip)
  "returnedVehicles", "returnedOrders", "nextTrips", "nextTripOrders", "deliveryTimeTotal",
  // M12 (appended; 0 without a window, a route limit or a repair estimate)
  "windowedOrders", "windowedDelivered", "lateOrders", "latenessTotal", "waitingTotal",
  "overtimeTrips", "overtimeTotal", "repairWaitOrders",
] as const;

export function toCsv(rows: readonly BenchmarkRow[]): string {
  const lines = [CSV_COLUMNS.join(",")];
  for (const row of rows) {
    lines.push(
      CSV_COLUMNS.map((column) => {
        const value = row[column];
        if (value === null) return "";
        if (typeof value === "number" && !Number.isInteger(value)) return value.toFixed(4);
        return String(value);
      }).join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Arms compared in the one-line breakdown and new-order summaries. */
const DERIVED_ARMS = [
  "static_only", "cold", "fleetsync", "fleetsync_full", "fleetsync_multitrip", "fleetsync_timed",
] as const;

interface Stat {
  readonly mean: number;
  readonly sd: number;
  readonly n: number;
}

/** Nearest-rank percentile. */
export function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] as number;
}

export function stat(values: readonly number[]): Stat {
  const n = values.length;
  if (n === 0) return { mean: Number.NaN, sd: Number.NaN, n };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = n < 2 ? 0 : Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
  return { mean, sd, n };
}

const fmt = (s: Stat, digits = 1): string =>
  Number.isNaN(s.mean) ? "N/A" : `${s.mean.toFixed(digits)} ± ${s.sd.toFixed(digits)}`;

export function toMarkdown(rows: readonly BenchmarkRow[], config: BenchmarkConfig, environment: string): string {
  const out: string[] = [];
  out.push("# FleetSync evaluation results", "");
  out.push(`Seeds: ${config.seeds.join(", ")} (n=${String(config.seeds.length)} per cell). ${environment}`, "");
  out.push(
    "Mean ± sample SD over seeds. Every metric is reported on its own. Latency is wall clock and machine-dependent; everything else is deterministic.",
    "",
  );

  for (const tier of config.tiers) {
    out.push(`## Tier ${tier}`, "");
    for (const scenario of config.scenarios) {
      const cell = rows.filter((r) => r.tier === tier && r.scenario === scenario);
      if (cell.length === 0) continue;
      out.push(`### ${scenario}`, "");
      out.push(
        "| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
      );
      for (const strategy of config.strategies) {
        const runs = cell.filter((r) => r.strategy === strategy);
        if (runs.length === 0) continue;
        const overhead = runs.flatMap((r) => {
          const s1 = rows.find(
            (x) => x.tier === tier && x.seed === r.seed && x.strategy === strategy && x.scenario === "S1_none",
          );
          return s1 !== undefined && r.completed && r.delivered === r.totalOrders - r.cancelledOrders && s1.totalTravelTime > 0
            ? [(100 * (r.totalTravelTime - s1.totalTravelTime)) / s1.totalTravelTime]
            : [];
        });
        out.push(
          `| ${strategy} | ${fmt(stat(runs.map((r) => (100 * r.delivered) / (r.totalOrders - r.cancelledOrders))))} | ${fmt(stat(runs.map((r) => r.unreachable)), 2)} | ${fmt(stat(runs.map((r) => r.blockedVehicles)), 2)} | ${fmt(stat(runs.map((r) => r.totalTravelTime)))} | ${overhead.length === 0 ? "N/A" : `${fmt(stat(overhead))} (n=${String(overhead.length)})`} | ${fmt(stat(runs.map((r) => r.latencyMeanMs)), 2)} | ${fmt(stat(runs.map((r) => r.latencyMaxMs)), 2)} | ${fmt(stat(runs.map((r) => r.routeChanges)))} | ${fmt(stat(runs.map((r) => r.stopChurn)))} | ${fmt(stat(runs.map((r) => r.fallbackEvents)), 2)} | ${String(runs.reduce((a, r) => a + r.invariantViolations, 0))} | ${fmt(stat(runs.map((r) => r.benchmarkCost)))} |`,
        );
      }

      out.push(
        "",
        "| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |",
        "|---|---|---|---|---|---|---|",
      );
      for (const strategy of config.strategies) {
        const runs = cell.filter((r) => r.strategy === strategy);
        if (runs.length === 0) continue;
        const lat = runs.flatMap((r) => r.latenciesMs);
        const ratio = (a: number, b: number): string => (b === 0 ? "N/A" : ((100 * a) / b).toFixed(2));
        const sum = (f: (r: BenchmarkRow) => number): number => runs.reduce((a, r) => a + f(r), 0);
        out.push(
          `| ${strategy} | ${lat.length === 0 ? "N/A" : percentile(lat, 50).toFixed(3)} | ${lat.length === 0 ? "N/A" : percentile(lat, 95).toFixed(3)} | ${ratio(sum((r) => r.modifiedRoutes), sum((r) => r.activeRoutes))} | ${ratio(sum((r) => r.invertedPairs), sum((r) => r.comparablePairs))} | ${ratio(sum((r) => r.reassignedOrders), sum((r) => r.comparableOrders))} | ${ratio(sum((r) => r.committedPreserved), sum((r) => r.committedChecked))} |`,
        );
      }

      const fs = cell.filter((r) => r.strategy === "fleetsync");
      const cold = cell.filter((r) => r.strategy === "cold");
      const so = cell.filter((r) => r.strategy === "static_only");
      const derived: string[] = [];
      const coldLatency = stat(cold.map((r) => r.latencyMeanMs)).mean;
      const fsLatency = stat(fs.map((r) => r.latencyMeanMs)).mean;
      if (fs.length > 0 && cold.length > 0 && coldLatency > 0 && fs.some((r) => r.events > 0)) {
        derived.push(`latency ratio fleetsync/cold = ${(fsLatency / coldLatency).toFixed(3)}`);
      }
      const affecting = fs.reduce((a, r) => a + r.affectingEvents, 0);
      if (affecting > 0) {
        const local = fs.reduce((a, r) => a + Math.max(0, r.affectingEvents - r.fallbackEvents), 0);
        derived.push(`local repair rate = ${((100 * local) / affecting).toFixed(1)}% of ${String(affecting)} affecting events`);
      }
      const lost = (r: BenchmarkRow): number => r.totalOrders - r.cancelledOrders - r.delivered;
      const lostStatic = so.reduce((a, r) => a + lost(r), 0);
      const lostFs = fs.reduce((a, r) => a + lost(r), 0);
      derived.push(
        lostStatic === 0
          ? "recovery efficiency = N/A (static-only lost no orders)"
          : `recovery efficiency = ${((100 * (lostStatic - lostFs)) / lostStatic).toFixed(1)}% (undelivered: static-only ${String(lostStatic)}, fleetsync ${String(lostFs)})`,
      );
      const cancelled = cell.reduce((a, r) => a + r.cancelledOrders, 0);
      if (cancelled > 0) {
        const saved = (strategy: StrategyId): string => {
          const deltas = cell
            .filter((r) => r.strategy === strategy)
            .flatMap((r) => {
              const base = so.find((x) => x.seed === r.seed);
              return base === undefined ? [] : [base.totalTravelTime - r.totalTravelTime];
            });
          return fmt(stat(deltas));
        };
        const skipped = (strategy: StrategyId): string =>
          String(cell.filter((r) => r.strategy === strategy).reduce((a, r) => a + r.skippedStops, 0));
        derived.push(
          `cancelled orders (all strategies) = ${String(cancelled)}; travel saved vs static-only: cold ${saved("cold")}, fleetsync ${saved("fleetsync")}; stops driven to but skipped: static-only ${skipped("static_only")}, cold ${skipped("cold")}, fleetsync ${skipped("fleetsync")}`,
        );
      }
      const broken = so.reduce((a, r) => a + r.brokenVehicles + r.returnedVehicles, 0);
      const repaired = so.reduce((a, r) => a + r.returnedVehicles, 0);
      if (broken > 0) {
        const total = (strategy: StrategyId, f: (r: BenchmarkRow) => number): string =>
          String(cell.filter((r) => r.strategy === strategy).reduce((a, r) => a + f(r), 0));
        const line = (strategy: StrategyId): string =>
          `${strategy} ${total(strategy, (r) => r.releasedOrders)}/${total(strategy, (r) => r.poolInsertions + r.dispatchedOrders + r.returnedOrders + r.nextTripOrders)}/${total(strategy, (r) => r.unassignedOrders)}`;
        derived.push(
          `broken-down vehicles = ${String(broken)}${repaired === 0 ? "" : ` (repaired later: ${String(repaired)})`}; orders released/reassigned/left unassigned: ${DERIVED_ARMS.map(line).join(", ")}`,
        );
        const mean = (strategy: StrategyId): string => {
          const runs = cell.filter((r) => r.strategy === strategy);
          const delivered = runs.reduce((a, r) => a + r.delivered, 0);
          return `${strategy} ${delivered === 0 ? "N/A" : (runs.reduce((a, r) => a + r.deliveryTimeTotal, 0) / delivered).toFixed(1)}`;
        };
        derived.push(`mean delivery time (delivered orders): ${DERIVED_ARMS.map(mean).join(", ")}`);
      }
      if (so.some((r) => r.createdOrders > 0)) {
        const line = (strategy: StrategyId): string => {
          const runs = cell.filter((r) => r.strategy === strategy);
          const sum = (f: (r: BenchmarkRow) => number): number => runs.reduce((a, r) => a + f(r), 0);
          const delivered = sum((r) => r.createdDelivered);
          const wait = delivered === 0 ? "N/A" : (sum((r) => r.createdWaitTotal) / delivered).toFixed(1);
          return `${strategy} ${String(delivered)}/${String(sum((r) => r.unassignedOrders))}/${String(sum((r) => r.dispatchedVehicles + r.nextTrips))}/${wait}`;
        };
        derived.push(
          `new orders = ${String(so.reduce((a, r) => a + r.createdOrders, 0))}; delivered/left unassigned/vehicles sent out/mean time to delivery: ${DERIVED_ARMS.map(line).join(", ")}`,
        );
      }
      if (so.some((r) => r.windowedOrders > 0)) {
        const line = (strategy: StrategyId): string => {
          const runs = cell.filter((r) => r.strategy === strategy);
          const sum = (f: (r: BenchmarkRow) => number): number => runs.reduce((a, r) => a + f(r), 0);
          const onTime = sum((r) => r.windowedDelivered - r.lateOrders);
          return `${strategy} ${((100 * onTime) / sum((r) => r.windowedOrders)).toFixed(1)}%/${(sum((r) => r.latenessTotal) / runs.length).toFixed(1)}/${(sum((r) => r.waitingTotal) / runs.length).toFixed(1)}`;
        };
        derived.push(
          `orders with a window = ${String(so.reduce((a, r) => a + r.windowedOrders, 0))}; on-time rate/late minutes per run/waiting minutes per run: ${DERIVED_ARMS.map(line).join(", ")}`,
        );
      }
      if (cell.some((r) => r.overtimeTrips > 0)) {
        const line = (strategy: StrategyId): string => {
          const runs = cell.filter((r) => r.strategy === strategy);
          return `${strategy} ${String(runs.reduce((a, r) => a + r.overtimeTrips, 0))}/${runs.reduce((a, r) => a + r.overtimeTotal, 0).toFixed(1)}`;
        };
        derived.push(`trips over the route limit/minutes over it: ${DERIVED_ARMS.map(line).join(", ")}`);
      }
      out.push("", `Derived: ${derived.join("; ")}.`, "");
      out.push(...pairedSection(cell, "fleetsync_reassign", "Reassignment (M8.5)", "reassign"));
      out.push(...pairedSection(cell, "fleetsync_full", "Product policies (M10)", "full"));
      out.push(...pairedSection(cell, "fleetsync_multitrip", "Next trips (M11)", "multitrip"));
      out.push(...pairedSection(cell, "fleetsync_timed", "Time (M12)", "timed", "fleetsync_multitrip"));
    }
  }
  return `${out.join("\n")}\n`;
}

/**
 * fleetsync vs one of its other configurations in one cell, paired by seed
 * (design frozen in M8.5-BENCHMARK.md). Descriptive only.
 */
function pairedSection(
  cell: readonly BenchmarkRow[],
  strategy: StrategyId,
  title: string,
  label: string,
  against: StrategyId = "fleetsync",
): string[] {
  const keep = cell.filter((r) => r.strategy === against);
  const other = cell.filter((r) => r.strategy === strategy);
  if (keep.length === 0 || other.length === 0) return [];
  const unserved = (r: BenchmarkRow): number => r.unreachable + r.unassignedOrders;
  const out = [
    `| ${title} | Service rate % | Unserved | Releases | Pool insertions | Customer reassignment % | Latency p50 ms | Latency p95 ms |`,
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const runs of [keep, other]) {
    const lat = runs.flatMap((r) => r.latenciesMs);
    const sum = (f: (r: BenchmarkRow) => number): number => runs.reduce((a, r) => a + f(r), 0);
    const comparable = sum((r) => r.comparableOrders);
    out.push(
      `| ${runs[0]?.strategy ?? ""} | ${fmt(stat(runs.map((r) => (100 * r.delivered) / (r.totalOrders - r.cancelledOrders))))} | ${String(sum(unserved))} | ${String(sum((r) => r.releasedOrders))} | ${String(sum((r) => r.poolInsertions))} | ${comparable === 0 ? "N/A" : ((100 * sum((r) => r.reassignedOrders)) / comparable).toFixed(2)} | ${lat.length === 0 ? "N/A" : percentile(lat, 50).toFixed(3)} | ${lat.length === 0 ? "N/A" : percentile(lat, 95).toFixed(3)} |`,
    );
  }
  let more = 0;
  let fewer = 0;
  let same = 0;
  const deliveredDiff: number[] = [];
  const travelDiff: number[] = [];
  for (const r of other) {
    const k = keep.find((x) => x.seed === r.seed);
    if (k === undefined) continue;
    const d = r.delivered - k.delivered;
    deliveredDiff.push(d);
    if (d > 0) more += 1;
    else if (d < 0) fewer += 1;
    else same += 1;
    if (k.totalTravelTime > 0) travelDiff.push((100 * (r.totalTravelTime - k.totalTravelTime)) / k.totalTravelTime);
  }
  const again = other.reduce((a, r) => a + r.nextTrips, 0);
  const sentOut = other.reduce((a, r) => a + r.dispatchedVehicles, 0);
  const median = (v: readonly number[]): string => (v.length === 0 ? "N/A" : percentile(v, 50).toFixed(2));
  out.push(
    "",
    `Paired by seed (${label} - ${against === "fleetsync" ? "keep" : against}): delivered more in ${String(more)}, fewer in ${String(fewer)}, same in ${String(same)} seeds; median delivered difference ${median(deliveredDiff)}; median travel difference ${median(travelDiff)}%.${sentOut === 0 ? "" : ` Vehicles sent out: ${String(sentOut)}.`}${again === 0 ? "" : ` Next trips: ${String(again)}.`}`,
    "",
  );
  return out;
}
