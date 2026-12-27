# M13 — live dispatch regression check

## Plan and prediction recorded before running

The API will read the orchestrator's next scheduled retry to decide when playback can pause.
This read-only query delegates to the existing wake-up calculation. No planner, engine
transition, scoring rule, benchmark arm or scenario is intended to change.

Run `npm run bench -- tiers=A,B,C seeds=20` twice in apps/server. Compare each run
to `docs/evaluation/results-2026-12-27-m12.csv` and to each other by tier, scenario,
seed and strategy. Require 9,600 unique keys, the same columns, exact matches except
latencyMeanMs and latencyMaxMs, and zero invariant violations. I expect the gate to
pass without changing the reference. The browser demo is outside the benchmark.

## Execution note

The tsx CLI could not open its IPC pipe in the Linux runner (EPERM).
Both runs use the same TypeScript entry point and arguments through
`node --import tsx src/evaluation/runBenchmarks.ts tiers=A,B,C seeds=20`
from apps/server. Compare by key, since elapsed times depend on host load.
