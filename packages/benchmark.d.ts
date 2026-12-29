export type Arm =
  | "naive"
  | "static_only"
  | "cold"
  | "fleetsync"
  | "fleetsync_reassign"
  | "fleetsync_full"
  | "fleetsync_multitrip"
  | "fleetsync_timed";
export interface BenchmarkOptions {
  tier: "A" | "B" | "C";
  seedCount: number;
  advanced: boolean;
}
export interface BenchmarkSummary extends BenchmarkOptions {
  id: string;
  status: "running" | "failed" | "completed" | "interrupted";
  createdAt: string;
  finishedAt: string | null;
  total: number;
  done: number;
}
export interface Comparison {
  strategy: Arm;
  runs: number;
  delivered: number;
  eligible: number;
  deliveryRate: number | null;
  travel: number;
  lateOrders: number;
  lateness: number;
  violations: number;
  cost: number;
  events: number;
  median: number | null;
  p95: number | null;
  average: number | null;
  max: number | null;
  routeChanges: number;
  stopChurn: number;
  affecting: number;
  fallback: number | null;
  localRate: number | null;
  preserved: number | null;
  reassigned: number | null;
}
export interface Report {
  version: 1;
  platform: string;
  options: BenchmarkOptions;
  scenarios: string[];
  strategies: Arm[];
  seeds: number[];
  durationMs: number;
  groups: Record<string, Comparison[]>;
  csv: string;
}
export interface ReportResponse {
  history: BenchmarkSummary[];
  job: BenchmarkSummary | null;
  report: Report | null;
}
