import type { Arm, Comparison } from "../../../packages/benchmark";

export const names: Record<Arm, string> = {
  naive: "Naive",
  static_only: "Static only",
  cold: "Cold replan",
  fleetsync: "FleetSync original",
  fleetsync_reassign: "Reassignment",
  fleetsync_full: "Reserve dispatch",
  fleetsync_multitrip: "Multiple trips",
  fleetsync_timed: "FleetSync current",
};
export const scenarios: Record<string, string> = {
  all: "All scenarios",
  S1_none: "No disruption",
  S2_closure: "Road closure",
  S2_multi_closure: "Multiple closures",
  S2_isolation: "Isolated stop",
  S2_closure_reopen: "Closure and reopening",
  S2_retime: "Slower roads",
  S6_cancellation: "Order cancellations",
  S3_breakdown: "Vehicle breakdown",
  S4_new_orders: "New orders",
  S3_breakdown_return: "Breakdown and return",
  S3_known_short: "Short repair",
  S3_known_return: "Expected repair",
  S3_known_long: "Long repair",
  S3_known_wrong: "Inaccurate repair estimate",
  S7_windows: "Time windows",
  S7_windows_retime: "Windows and delays",
  S7_windows_breakdown: "Windows and breakdown",
  S7_windows_new_orders: "Windows and new orders",
  S8_limit_retime: "Trip limit and delays",
  S8_limit_new_orders: "Trip limit and new orders",
};
export type Field = Exclude<keyof Comparison, "strategy">;
type Metric = { key: Field; label: string; unit?: string; note: string };
export const sections: Record<"Quality" | "Latency" | "Repairs", Metric[]> = {
  Quality: [
    {
      key: "deliveryRate",
      label: "Delivered",
      unit: "%",
      note: "Delivered orders as a share of all non-cancelled orders across the selected runs.",
    },
    {
      key: "travel",
      label: "Travel",
      unit: "min",
      note: "Average total driving time across the fleet per run.",
    },
    {
      key: "lateness",
      label: "Lateness",
      unit: "min",
      note: "Average total minutes past delivery windows per run.",
    },
    { key: "lateOrders", label: "Late orders", note: "Total late deliveries across the selected runs." },
    {
      key: "cost",
      label: "Weighted cost",
      note: "Secondary score per run. Travel + 30 per extra vehicle + 5 per changed stop + 2 per late minute.",
    },
  ],
  Latency: [
    {
      key: "median",
      label: "Median",
      unit: "ms",
      note: "Half of event handling times fall at or below this value. Simulated driving is excluded.",
    },
    {
      key: "p95",
      label: "95th percentile",
      unit: "ms",
      note: "95% of measured events took this long or less. Actual times vary by computer and load.",
    },
    {
      key: "average",
      label: "Mean",
      unit: "ms",
      note: "Average handling time across individual events, including any replanning.",
    },
    { key: "max", label: "Maximum", unit: "ms", note: "Slowest individual event in this selection." },
    { key: "events", label: "Events", note: "Total number of timed events per strategy." },
  ],
  Repairs: [
    {
      key: "localRate",
      label: "Local repair",
      unit: "%",
      note: "Share of affecting events handled without fallback, using the benchmark’s per-run calculation. FleetSync only.",
    },
    {
      key: "fallback",
      label: "Fallbacks",
      note: "Total events that required a fallback across these runs. FleetSync only.",
    },
    {
      key: "routeChanges",
      label: "Route changes",
      note: "Average number of committed route revisions per run.",
    },
    {
      key: "stopChurn",
      label: "Stop changes",
      note: "Average number of stops added, dropped or moved per run.",
    },
    {
      key: "preserved",
      label: "Preserved",
      unit: "%",
      note: "Share of checked commitments preserved. No checks means N/A.",
    },
    {
      key: "reassigned",
      label: "Reassigned",
      unit: "%",
      note: "Share of comparable orders that changed vehicles.",
    },
  ],
};
export const format = (value: number | null, unit?: string) => {
  if (value === null) return "N/A";
  const digits = unit === "ms" ? 3 : 2;
  const suffix = unit === "%" ? "%" : unit ? " " + unit : "";
  if (value > 0 && value < 10 ** -digits) return "<" + (10 ** -digits).toFixed(digits) + suffix;
  return value.toLocaleString("en-US", { maximumFractionDigits: digits }) + suffix;
};
export function comparisonRows(group: Comparison[], key: Field) {
  return group.map((row) => ({
    label: names[row.strategy],
    value: row[key],
    fill:
      row.strategy === "fleetsync_timed" ? "#08785b" : row.strategy === "fleetsync" ? "#2256d7" : "#8499b6",
  }));
}
