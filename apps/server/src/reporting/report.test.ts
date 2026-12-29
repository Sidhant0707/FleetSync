import { describe, expect, it } from "vitest";
import { compare, design, options, size, summarize } from "./report.js";
import { runBenchmark, toCsv, type BenchmarkRow } from "../evaluation/benchmark.js";

const cfg = { tier: "A", seedCount: 1, advanced: false } as const;
const fixture = (v: Partial<BenchmarkRow> = {}) =>
  ({
    strategy: "fleetsync",
    totalOrders: 10,
    delivered: 6,
    cancelledOrders: 2,
    totalTravelTime: 22,
    latenessTotal: 4,
    lateOrders: 2,
    invariantViolations: 0,
    benchmarkCost: 30,
    routeChanges: 3,
    stopChurn: 2,
    affectingEvents: 2,
    fallbackEvents: 1,
    committedPreserved: 1,
    committedChecked: 1,
    reassignedOrders: 1,
    comparableOrders: 4,
    latenciesMs: [1, 10],
    events: 2,
    ...v,
  }) as BenchmarkRow;

describe("paired benchmark reports", () => {
  it("keeps the four original policies by default and expands only on request", () => {
    expect(options({ tier: "C" })).toEqual({ tier: "C", seedCount: 5, advanced: false });
    expect(design(cfg).strategies).toEqual(["naive", "static_only", "cold", "fleetsync"]);
    expect(size(cfg)).toBe(80);
    const full = design({ ...cfg, advanced: true, seedCount: 20 });
    expect(full.strategies.slice(0, 4)).toEqual(design(cfg).strategies);
    expect(full.strategies.length).toBe(8);
    expect(full.strategies.at(-1)).toBe("fleetsync_timed");
    expect(full.seeds).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(full.scenarios.length).toBe(20);
  });
  it("rejects unbounded, malformed and arbitrary configurations", () => {
    for (const item of [
      null,
      [],
      undefined,
      {},
      false,
      { tier: "D" },
      { ...cfg, advanced: 1 },
      { ...cfg, command: "x" },
      ...[0, -1, 21, 1.2, NaN, Infinity, null, "5"].map((seedCount) => ({ ...cfg, seedCount })),
    ]) {
      expect(options(item)).toBeNull();
    }
  });
  it("pools real event samples and weights ratios by eligible opportunities", () => {
    const b = fixture({
      totalOrders: 4,
      delivered: 4,
      cancelledOrders: 0,
      totalTravelTime: 10,
      lateOrders: 0,
      latenessTotal: 0,
      latenciesMs: [2],
      events: 1,
      affectingEvents: 1,
      fallbackEvents: 0,
      committedChecked: 3,
      committedPreserved: 2,
      comparableOrders: 6,
      reassignedOrders: 0,
      invariantViolations: 1,
    });
    const c = compare([fixture(), b, fixture({ strategy: "cold" })], "fleetsync");
    expect(c).toMatchObject({
      runs: 2,
      events: 3,
      median: 2,
      p95: 10,
      max: 10,
      delivered: 10,
      eligible: 12,
      travel: 16,
      lateOrders: 2,
      lateness: 2,
      violations: 1,
      affecting: 3,
      fallback: 1,
      preserved: 75,
      reassigned: 10,
    });
    expect(c.deliveryRate).toBeCloseTo((100 * 10) / 12);
    expect(c.localRate).toBeCloseTo(200 / 3);
    expect(c.average).toBeCloseTo(13 / 3);
  });
  it("keeps real zeros distinct from absent measurements", () => {
    const row = fixture({
      delivered: 0,
      totalOrders: 2,
      cancelledOrders: 2,
      events: 0,
      latenciesMs: [],
      affectingEvents: 0,
      committedChecked: 0,
      comparableOrders: 0,
    });
    expect(compare([row], "fleetsync")).toMatchObject({
      median: null,
      p95: null,
      max: null,
      average: null,
      deliveryRate: null,
      localRate: null,
      preserved: null,
      reassigned: null,
    });
    expect(compare([fixture({ strategy: "cold", delivered: 0 })], "cold")).toMatchObject({
      localRate: null,
      fallback: null,
      deliveryRate: 0,
    });
    expect(() => compare([fixture({ latenciesMs: [1] })], "fleetsync")).toThrow();
  });
  it("clamps the local count per run when a fallback has no previously affected route", () => {
    expect(
      compare([fixture(), fixture({ affectingEvents: 0, fallbackEvents: 1 })], "fleetsync").localRate,
    ).toBe(50);
  });
  it("reuses the CLI rows and rejects partial, duplicate or mismatched observations", () => {
    const rows = runBenchmark(design(cfg));
    const report = summarize(cfg, rows, 100);
    expect(report.csv).toBe(toCsv(rows));
    expect(report.groups.all![0]!.runs).toBe(20);
    expect(report.groups.S1_none![0]!.median).toBeNull();
    expect(report.groups.S2_closure![0]!.events).toBe(1);
    expect(report.groups.all!.every((r) => r.violations === 0)).toBe(true);
    expect(() => summarize(cfg, rows.slice(1), 0)).toThrow();
    expect(() => summarize(cfg, [rows[1]!, ...rows.slice(1)], 0)).toThrow();
    expect(() => summarize(cfg, [{ ...rows[0]!, seed: 2 }, ...rows.slice(1)], 0)).toThrow();
  }, 60000);
});
