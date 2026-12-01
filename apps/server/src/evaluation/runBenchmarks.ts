import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runBenchmark, toCsv, toMarkdown, type BenchmarkConfig } from "./benchmark.js";
import type { TierId } from "./instance.js";
import { SCENARIOS } from "./scenarios.js";
import { STRATEGIES } from "./strategies.js";

/**
 * CLI: `npm run bench --workspace=apps/server [-- tiers=A,B seeds=10]`.
 * Writes results.csv, results.json and results.md to apps/server/bench-results.
 */
const args = new Map(
  process.argv.slice(2).map((arg) => {
    const [key, value] = arg.split("=");
    return [key ?? "", value ?? ""] as const;
  }),
);

const tiers = (args.get("tiers") || "A,B").split(",") as TierId[];
const seedCount = Number(args.get("seeds") || "10");
const config: BenchmarkConfig = {
  tiers,
  scenarios: SCENARIOS,
  seeds: Array.from({ length: seedCount }, (_, i) => i + 1),
  strategies: STRATEGIES,
};

const outDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bench-results");
mkdirSync(outDir, { recursive: true });

const started = Date.now();
const rows = runBenchmark(config, (row) => {
  process.stdout.write(`${row.tier} ${row.scenario} seed ${String(row.seed)} ${row.strategy}: ${String(row.delivered)}/${String(row.totalOrders)}\n`);
});
const environment = `Node ${process.version} on ${process.platform}; ${String(rows.length)} runs in ${((Date.now() - started) / 1000).toFixed(1)} s.`;

writeFileSync(join(outDir, "results.csv"), toCsv(rows));
writeFileSync(join(outDir, "results.json"), `${JSON.stringify({ config, environment, rows }, null, 2)}\n`);
writeFileSync(join(outDir, "results.md"), toMarkdown(rows, config, environment));
process.stdout.write(`Wrote ${String(rows.length)} rows to ${outDir}\n`);
