# FleetSync evaluation results

Seeds: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20 (n=20 per cell). Node v24.21.0 on win32; 1440 runs in 57.9 s.

Mean ± sample SD over seeds. Every metric is reported on its own. Latency is wall clock and machine-dependent; everything else is deterministic.

## Tier A

### S1_none

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 204.2 ± 21.2 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 264.1 ± 21.2 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 161.1 ± 16.7 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 221.1 ± 16.7 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 161.1 ± 16.7 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 221.1 ± 16.7 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 161.1 ± 16.7 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 221.1 ± 16.7 |

Derived: recovery efficiency = N/A (static-only lost no orders).

### S2_closure

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 95.0 ± 7.5 | 0.00 ± 0.00 | 0.90 ± 0.72 | 183.6 ± 32.3 | 0.0 ± 0.0 (n=5) | 0.07 ± 0.21 | 0.07 ± 0.21 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 243.6 ± 32.3 |
| static_only | 89.0 ± 10.9 | 0.00 ± 0.00 | 1.20 ± 0.52 | 138.1 ± 21.8 | N/A | 0.03 ± 0.02 | 0.03 ± 0.02 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 198.1 ± 21.8 |
| cold | 99.3 ± 2.1 | 0.10 ± 0.31 | 0.00 ± 0.00 | 168.2 ± 17.3 | 6.2 ± 5.7 (n=18) | 0.86 ± 0.70 | 0.86 ± 0.70 | 1.4 ± 0.6 | 0.8 ± 0.8 | 0.00 ± 0.00 | 0 | 232.2 ± 17.9 |
| fleetsync | 99.3 ± 2.1 | 0.10 ± 0.31 | 0.00 ± 0.00 | 169.6 ± 18.1 | 7.1 ± 5.2 (n=18) | 0.26 ± 0.34 | 0.26 ± 0.34 | 1.2 ± 0.5 | 0.1 ± 0.3 | 0.10 ± 0.31 | 0 | 230.1 ± 17.6 |

Derived: latency ratio fleetsync/cold = 0.307; local repair rate = 90.0% of 20 affecting events; recovery efficiency = 93.9% (undelivered: static-only 33, fleetsync 2).

### S2_multi_closure

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 94.0 ± 7.5 | 0.00 ± 0.00 | 1.75 ± 0.79 | 173.3 ± 32.0 | 0.0 ± 0.0 (n=1) | 0.02 ± 0.01 | 0.03 ± 0.02 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 233.3 ± 32.0 |
| static_only | 81.3 ± 10.3 | 0.00 ± 0.00 | 2.00 ± 0.56 | 123.5 ± 19.6 | N/A | 0.03 ± 0.03 | 0.04 ± 0.06 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 183.4 ± 19.6 |
| cold | 99.0 ± 2.4 | 0.05 ± 0.22 | 0.10 ± 0.31 | 187.6 ± 18.3 | 17.9 ± 9.4 (n=17) | 0.63 ± 0.19 | 0.91 ± 0.27 | 3.5 ± 0.9 | 1.2 ± 1.2 | 0.00 ± 0.00 | 0 | 253.6 ± 17.4 |
| fleetsync | 99.0 ± 2.4 | 0.05 ± 0.22 | 0.10 ± 0.31 | 189.3 ± 17.9 | 19.0 ± 7.9 (n=17) | 0.16 ± 0.11 | 0.23 ± 0.24 | 3.3 ± 0.7 | 0.1 ± 0.4 | 0.15 ± 0.37 | 0 | 249.8 ± 17.2 |

Derived: latency ratio fleetsync/cold = 0.253; local repair rate = 94.9% of 59 affecting events; recovery efficiency = 94.6% (undelivered: static-only 56, fleetsync 3).

### S2_isolation

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 91.0 ± 10.4 | 0.00 ± 0.00 | 0.80 ± 0.77 | 177.3 ± 32.0 | 0.0 ± 0.0 (n=7) | 0.02 ± 0.01 | 0.03 ± 0.02 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 237.3 ± 32.0 |
| static_only | 85.7 ± 7.3 | 0.00 ± 0.00 | 1.10 ± 0.31 | 134.9 ± 17.7 | N/A | 0.01 ± 0.00 | 0.02 ± 0.01 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 194.9 ± 17.7 |
| cold | 93.7 ± 1.5 | 0.95 ± 0.22 | 0.00 ± 0.00 | 163.9 ± 20.7 | 20.4 ± 0.0 (n=1) | 0.76 ± 0.26 | 0.89 ± 0.32 | 2.4 ± 0.8 | 1.9 ± 1.3 | 0.00 ± 0.00 | 0 | 233.2 ± 23.2 |
| fleetsync | 93.7 ± 1.5 | 0.95 ± 0.22 | 0.00 ± 0.00 | 165.1 ± 20.7 | 20.4 ± 0.0 (n=1) | 0.22 ± 0.10 | 0.42 ± 0.14 | 2.1 ± 0.7 | 1.0 ± 0.3 | 0.95 ± 0.22 | 0 | 230.1 ± 20.3 |

Derived: latency ratio fleetsync/cold = 0.290; local repair rate = 53.7% of 41 affecting events; recovery efficiency = 55.8% (undelivered: static-only 43, fleetsync 19).

### S2_closure_reopen

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 204.2 ± 21.2 | 0.0 ± 0.0 (n=20) | 0.04 ± 0.04 | 0.07 ± 0.08 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 264.1 ± 21.2 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 161.1 ± 16.7 | 0.0 ± 0.0 (n=20) | 0.02 ± 0.01 | 0.02 ± 0.01 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 221.1 ± 16.7 |
| cold | 99.7 ± 1.5 | 0.05 ± 0.22 | 0.00 ± 0.00 | 165.4 ± 19.4 | 3.8 ± 5.2 (n=19) | 0.54 ± 0.14 | 0.81 ± 0.21 | 1.6 ± 0.8 | 0.9 ± 0.9 | 0.00 ± 0.00 | 0 | 230.2 ± 19.3 |
| fleetsync | 99.7 ± 1.5 | 0.05 ± 0.22 | 0.00 ± 0.00 | 170.7 ± 20.7 | 7.2 ± 5.3 (n=19) | 0.12 ± 0.07 | 0.17 ± 0.11 | 1.1 ± 0.2 | 0.1 ± 0.2 | 0.05 ± 0.22 | 0 | 230.9 ± 20.3 |

Derived: latency ratio fleetsync/cold = 0.217; local repair rate = 95.0% of 20 affecting events; recovery efficiency = N/A (static-only lost no orders).

### S2_retime

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 221.7 ± 26.9 | 8.5 ± 5.7 (n=20) | 0.02 ± 0.01 | 0.04 ± 0.04 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 281.6 ± 26.9 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 189.9 ± 18.7 | 18.1 ± 5.4 (n=20) | 0.02 ± 0.01 | 0.03 ± 0.02 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 249.9 ± 18.7 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 178.4 ± 20.4 | 10.9 ± 6.3 (n=20) | 0.68 ± 0.18 | 0.81 ± 0.24 | 1.6 ± 1.0 | 1.0 ± 1.1 | 0.00 ± 0.00 | 0 | 243.4 ± 20.0 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 181.8 ± 20.9 | 12.8 ± 5.0 (n=20) | 0.09 ± 0.04 | 0.13 ± 0.06 | 1.3 ± 1.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 241.8 ± 20.9 |

Derived: latency ratio fleetsync/cold = 0.136; local repair rate = 100.0% of 59 affecting events; recovery efficiency = N/A (static-only lost no orders).

## Tier B

### S1_none

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 553.8 ± 42.6 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 672.3 ± 43.5 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 412.9 ± 35.1 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 532.9 ± 35.1 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 412.9 ± 35.1 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 532.9 ± 35.1 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 412.9 ± 35.1 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 532.9 ± 35.1 |

Derived: recovery efficiency = N/A (static-only lost no orders).

### S2_closure

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 93.9 ± 7.0 | 0.00 ± 0.00 | 0.65 ± 0.59 | 503.3 ± 51.6 | 0.0 ± 0.0 (n=8) | 0.04 ± 0.01 | 0.04 ± 0.01 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 621.8 ± 52.7 |
| static_only | 91.4 ± 3.7 | 0.00 ± 0.00 | 1.15 ± 0.49 | 369.2 ± 36.2 | N/A | 0.03 ± 0.00 | 0.03 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 489.2 ± 36.2 |
| cold | 99.6 ± 1.2 | 0.15 ± 0.49 | 0.00 ± 0.00 | 415.6 ± 33.1 | 1.3 ± 2.8 (n=18) | 3.46 ± 0.61 | 3.46 ± 0.61 | 2.5 ± 0.9 | 2.9 ± 1.4 | 0.00 ± 0.00 | 0 | 550.0 ± 35.2 |
| fleetsync | 99.6 ± 1.2 | 0.15 ± 0.49 | 0.00 ± 0.00 | 422.4 ± 34.6 | 3.1 ± 1.6 (n=18) | 0.34 ± 0.32 | 0.34 ± 0.32 | 1.1 ± 0.5 | 0.1 ± 0.5 | 0.10 ± 0.31 | 0 | 543.1 ± 34.6 |

Derived: latency ratio fleetsync/cold = 0.099; local repair rate = 90.0% of 20 affecting events; recovery efficiency = 95.7% (undelivered: static-only 69, fleetsync 3).

### S2_multi_closure

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 91.8 ± 8.6 | 0.00 ± 0.00 | 1.75 ± 1.16 | 474.9 ± 74.1 | 0.0 ± 0.0 (n=2) | 0.03 ± 0.00 | 0.04 ± 0.01 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 593.4 ± 76.1 |
| static_only | 83.8 ± 7.1 | 0.00 ± 0.00 | 2.35 ± 0.67 | 336.3 ± 42.6 | N/A | 0.04 ± 0.05 | 0.07 ± 0.16 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 456.3 ± 42.6 |
| cold | 99.8 ± 0.8 | 0.10 ± 0.31 | 0.00 ± 0.00 | 429.6 ± 40.2 | 4.4 ± 4.2 (n=18) | 2.57 ± 0.43 | 4.00 ± 0.59 | 4.7 ± 1.1 | 4.3 ± 2.2 | 0.00 ± 0.00 | 0 | 571.3 ± 46.6 |
| fleetsync | 99.8 ± 0.8 | 0.10 ± 0.31 | 0.00 ± 0.00 | 445.3 ± 46.3 | 8.2 ± 4.1 (n=18) | 0.20 ± 0.06 | 0.28 ± 0.16 | 3.3 ± 0.6 | 0.1 ± 0.3 | 0.10 ± 0.31 | 0 | 565.8 ± 45.8 |

Derived: latency ratio fleetsync/cold = 0.080; local repair rate = 96.7% of 60 affecting events; recovery efficiency = 98.5% (undelivered: static-only 130, fleetsync 2).

### S2_isolation

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 94.1 ± 6.3 | 0.00 ± 0.00 | 1.05 ± 0.69 | 494.8 ± 58.2 | 0.0 ± 0.0 (n=4) | 0.03 ± 0.01 | 0.04 ± 0.01 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 613.3 ± 57.3 |
| static_only | 91.5 ± 5.5 | 0.00 ± 0.00 | 1.05 ± 0.22 | 372.7 ± 35.4 | N/A | 0.02 ± 0.01 | 0.03 ± 0.02 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 492.7 ± 35.4 |
| cold | 97.6 ± 0.6 | 0.95 ± 0.22 | 0.00 ± 0.00 | 414.8 ± 38.6 | 3.1 ± 0.0 (n=1) | 3.37 ± 0.50 | 3.68 ± 0.51 | 3.4 ± 1.2 | 5.3 ± 3.3 | 0.00 ± 0.00 | 0 | 561.5 ± 46.5 |
| fleetsync | 97.6 ± 0.6 | 0.95 ± 0.22 | 0.00 ± 0.00 | 417.7 ± 37.4 | 3.1 ± 0.0 (n=1) | 0.63 ± 0.32 | 1.40 ± 0.57 | 1.9 ± 0.8 | 1.6 ± 0.8 | 0.95 ± 0.22 | 0 | 545.5 ± 38.9 |

Derived: latency ratio fleetsync/cold = 0.188; local repair rate = 50.0% of 38 affecting events; recovery efficiency = 72.1% (undelivered: static-only 68, fleetsync 19).

### S2_closure_reopen

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 553.8 ± 42.6 | 0.0 ± 0.0 (n=20) | 0.04 ± 0.01 | 0.04 ± 0.01 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 672.3 ± 43.5 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 412.9 ± 35.1 | 0.0 ± 0.0 (n=20) | 0.03 ± 0.00 | 0.03 ± 0.01 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 532.9 ± 35.1 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 415.8 ± 36.2 | 0.7 ± 2.6 (n=20) | 2.10 ± 0.42 | 3.46 ± 0.67 | 2.6 ± 1.1 | 3.1 ± 2.0 | 0.00 ± 0.00 | 0 | 551.5 ± 41.4 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 423.3 ± 36.8 | 2.5 ± 1.6 (n=20) | 0.18 ± 0.11 | 0.23 ± 0.13 | 1.1 ± 0.3 | 0.1 ± 0.7 | 0.10 ± 0.45 | 0 | 544.0 ± 37.7 |

Derived: latency ratio fleetsync/cold = 0.088; local repair rate = 95.0% of 20 affecting events; recovery efficiency = N/A (static-only lost no orders).

### S2_retime

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 573.0 ± 47.1 | 3.4 ± 1.8 (n=20) | 0.03 ± 0.00 | 0.04 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 691.5 ± 47.6 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 439.7 ± 36.9 | 6.5 ± 1.3 (n=20) | 0.02 ± 0.00 | 0.04 ± 0.01 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 559.7 ± 36.9 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 423.4 ± 36.2 | 2.6 ± 3.1 (n=20) | 3.19 ± 0.52 | 3.48 ± 0.52 | 2.9 ± 1.1 | 3.0 ± 1.8 | 0.00 ± 0.00 | 0 | 558.2 ± 40.0 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 431.4 ± 36.4 | 4.5 ± 1.9 (n=20) | 0.16 ± 0.03 | 0.20 ± 0.06 | 1.3 ± 0.9 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 551.4 ± 36.4 |

Derived: latency ratio fleetsync/cold = 0.049; local repair rate = 100.0% of 59 affecting events; recovery efficiency = N/A (static-only lost no orders).

## Tier C

### S1_none

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 1141.3 ± 77.7 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1351.3 ± 77.7 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 874.0 ± 34.6 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1097.5 ± 34.8 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 874.0 ± 34.6 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1097.5 ± 34.8 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 874.0 ± 34.6 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1097.5 ± 34.8 |

Derived: recovery efficiency = N/A (static-only lost no orders).

### S2_closure

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 99.3 ± 1.1 | 0.00 ± 0.00 | 0.70 ± 0.86 | 1115.5 ± 92.9 | 0.0 ± 0.0 (n=10) | 0.07 ± 0.05 | 0.07 ± 0.05 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1325.5 ± 92.9 |
| static_only | 96.5 ± 3.2 | 0.00 ± 0.00 | 1.15 ± 0.49 | 831.4 ± 37.6 | N/A | 0.07 ± 0.04 | 0.07 ± 0.04 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1054.8 ± 36.9 |
| cold | 99.9 ± 0.2 | 0.05 ± 0.22 | 0.00 ± 0.00 | 867.8 ± 37.6 | -0.6 ± 1.0 (n=19) | 15.78 ± 4.54 | 15.78 ± 4.54 | 4.0 ± 1.3 | 5.7 ± 2.8 | 0.00 ± 0.00 | 0 | 1119.5 ± 37.8 |
| fleetsync | 99.9 ± 0.2 | 0.05 ± 0.22 | 0.00 ± 0.00 | 878.9 ± 36.7 | 0.6 ± 0.5 (n=19) | 0.69 ± 0.86 | 0.69 ± 0.86 | 1.1 ± 0.5 | 0.1 ± 0.2 | 0.05 ± 0.22 | 0 | 1102.6 ± 36.4 |

Derived: latency ratio fleetsync/cold = 0.044; local repair rate = 95.0% of 20 affecting events; recovery efficiency = 98.4% (undelivered: static-only 63, fleetsync 1).

### S2_multi_closure

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 96.8 ± 3.2 | 0.00 ± 0.00 | 2.30 ± 1.49 | 1025.5 ± 88.5 | 0.0 ± 0.0 (n=1) | 0.05 ± 0.02 | 0.06 ± 0.02 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1235.5 ± 88.5 |
| static_only | 90.6 ± 3.7 | 0.00 ± 0.00 | 2.60 ± 0.60 | 757.5 ± 42.0 | N/A | 0.06 ± 0.02 | 0.07 ± 0.04 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 981.0 ± 43.5 |
| cold | 99.7 ± 0.8 | 0.30 ± 0.73 | 0.00 ± 0.00 | 891.6 ± 42.0 | 2.0 ± 2.8 (n=16) | 10.99 ± 3.45 | 18.82 ± 6.01 | 6.8 ± 1.8 | 10.1 ± 4.6 | 0.00 ± 0.00 | 0 | 1165.4 ± 41.5 |
| fleetsync | 99.7 ± 0.8 | 0.30 ± 0.73 | 0.00 ± 0.00 | 904.3 ± 39.4 | 3.9 ± 1.5 (n=16) | 0.67 ± 0.33 | 1.00 ± 0.76 | 3.3 ± 0.6 | 0.3 ± 0.7 | 0.25 ± 0.55 | 0 | 1129.3 ± 37.2 |

Derived: latency ratio fleetsync/cold = 0.061; local repair rate = 91.7% of 60 affecting events; recovery efficiency = 96.4% (undelivered: static-only 169, fleetsync 6).

### S2_isolation

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 94.7 ± 5.4 | 0.00 ± 0.00 | 1.20 ± 0.62 | 1039.0 ± 76.9 | 0.0 ± 0.0 (n=2) | 0.06 ± 0.03 | 0.08 ± 0.04 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1249.0 ± 76.9 |
| static_only | 95.8 ± 2.2 | 0.00 ± 0.00 | 1.10 ± 0.31 | 830.7 ± 35.3 | N/A | 0.05 ± 0.03 | 0.07 ± 0.06 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1054.2 ± 33.9 |
| cold | 98.8 ± 0.4 | 1.05 ± 0.39 | 0.00 ± 0.00 | 866.2 ± 38.3 | -0.8 ± 0.0 (n=1) | 14.76 ± 4.16 | 15.91 ± 4.91 | 5.0 ± 1.3 | 7.2 ± 3.2 | 0.00 ± 0.00 | 0 | 1125.5 ± 36.9 |
| fleetsync | 98.8 ± 0.4 | 1.05 ± 0.39 | 0.00 ± 0.00 | 875.9 ± 36.9 | 1.2 ± 0.0 (n=1) | 1.51 ± 1.02 | 3.36 ± 2.25 | 1.9 ± 0.9 | 1.4 ± 0.8 | 0.95 ± 0.22 | 0 | 1106.4 ± 36.4 |

Derived: latency ratio fleetsync/cold = 0.102; local repair rate = 51.3% of 39 affecting events; recovery efficiency = 72.4% (undelivered: static-only 76, fleetsync 21).

### S2_closure_reopen

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 1141.3 ± 77.7 | 0.0 ± 0.0 (n=20) | 0.06 ± 0.02 | 0.07 ± 0.03 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1351.3 ± 77.7 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 874.0 ± 34.6 | 0.0 ± 0.0 (n=20) | 0.06 ± 0.02 | 0.07 ± 0.04 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1097.5 ± 34.8 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 871.8 ± 42.0 | -0.3 ± 1.7 (n=20) | 9.08 ± 3.29 | 15.96 ± 5.83 | 4.0 ± 1.5 | 5.7 ± 2.7 | 0.00 ± 0.00 | 0 | 1123.8 ± 45.0 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 887.5 ± 37.9 | 1.5 ± 1.2 (n=20) | 0.55 ± 0.45 | 0.70 ± 0.68 | 1.1 ± 0.3 | 0.1 ± 0.7 | 0.10 ± 0.45 | 0 | 1111.8 ± 40.1 |

Derived: latency ratio fleetsync/cold = 0.060; local repair rate = 95.0% of 20 affecting events; recovery efficiency = N/A (static-only lost no orders).

### S2_retime

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 1168.9 ± 75.1 | 2.5 ± 1.6 (n=20) | 0.05 ± 0.03 | 0.07 ± 0.05 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1378.9 ± 75.1 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 908.3 ± 37.3 | 3.9 ± 1.4 (n=20) | 0.07 ± 0.07 | 0.12 ± 0.21 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1131.8 ± 35.3 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 883.6 ± 36.9 | 1.1 ± 1.4 (n=20) | 14.72 ± 4.47 | 16.04 ± 5.42 | 4.5 ± 1.8 | 6.2 ± 3.4 | 0.00 ± 0.00 | 0 | 1138.2 ± 39.2 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 896.3 ± 35.1 | 2.5 ± 0.7 (n=20) | 0.43 ± 0.25 | 0.51 ± 0.26 | 1.5 ± 1.3 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1119.8 ± 35.7 |

Derived: latency ratio fleetsync/cold = 0.029; local repair rate = 100.0% of 60 affecting events; recovery efficiency = N/A (static-only lost no orders).

