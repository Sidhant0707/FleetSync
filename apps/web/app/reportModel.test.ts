import { expect, it } from "vitest";
import { comparisonRows, format, names, scenarios, sections } from "./reportModel";
import type { Comparison } from "../../../packages/benchmark";
it("distinguishes a zero from missing samples and tiny wall-clock times", () => {
  expect(format(null, "ms")).toBe("N/A");
  expect(format(0, "%")).toBe("0%");
  expect(format(0.00012, "ms")).toBe("<0.001 ms");
  expect(format(1.0254, "ms")).toBe("1.025 ms");
  expect(format(80.255, "%")).toBe("80.26%");
});
it("preserves original and current strategy identities and sample gaps", () => {
  const bars = comparisonRows(
    [
      { strategy: "fleetsync", localRate: 75 },
      { strategy: "cold", localRate: null },
      { strategy: "fleetsync_timed", localRate: 0 },
    ] as Comparison[],
    "localRate",
  );
  expect(bars.map((b) => b.value)).toEqual([75, null, 0]);
  expect(bars.map((b) => b.label)).toEqual(["FleetSync original", "Cold replan", "FleetSync current"]);
  expect(new Set(Object.values(names)).size).toBe(8);
  expect(Object.keys(scenarios)).toHaveLength(21);
});
it("shows delivery first and keeps timing and repairs separate", () => {
  expect(sections.Quality[0]?.key).toBe("deliveryRate");
  expect(sections.Quality.at(-1)?.key).toBe("cost");
  expect(sections.Latency.map((x) => x.key)).toContain("p95");
  expect(sections.Repairs[0]?.key).toBe("localRate");
});
