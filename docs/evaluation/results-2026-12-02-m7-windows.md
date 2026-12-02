# FleetSync evaluation results

Seeds: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20 (n=20 per cell). Node v24.13.1 on win32; 1680 runs in 125.9 s.

Mean ± sample SD over seeds. Every metric is reported on its own. Latency is wall clock and machine-dependent; everything else is deterministic.

## Tier A

### S1_none

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 204.2 ± 21.2 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 264.1 ± 21.2 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 161.1 ± 16.7 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 221.1 ± 16.7 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 161.1 ± 16.7 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 221.1 ± 16.7 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 161.1 ± 16.7 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 221.1 ± 16.7 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | N/A | N/A | N/A | N/A | N/A | N/A |
| static_only | N/A | N/A | N/A | N/A | N/A | N/A |
| cold | N/A | N/A | N/A | N/A | N/A | N/A |
| fleetsync | N/A | N/A | N/A | N/A | N/A | N/A |

Derived: recovery efficiency = N/A (static-only lost no orders).

### S2_closure

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 95.0 ± 7.5 | 0.00 ± 0.00 | 0.90 ± 0.72 | 183.6 ± 32.3 | 0.0 ± 0.0 (n=5) | 0.17 ± 0.37 | 0.17 ± 0.37 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 243.6 ± 32.3 |
| static_only | 89.0 ± 10.9 | 0.00 ± 0.00 | 1.20 ± 0.52 | 138.1 ± 21.8 | N/A | 0.09 ± 0.05 | 0.09 ± 0.05 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 198.1 ± 21.8 |
| cold | 99.3 ± 2.1 | 0.10 ± 0.31 | 0.00 ± 0.00 | 168.2 ± 17.3 | 6.2 ± 5.7 (n=18) | 1.93 ± 1.39 | 1.93 ± 1.39 | 1.4 ± 0.6 | 0.8 ± 0.8 | 0.00 ± 0.00 | 0 | 232.2 ± 17.9 |
| fleetsync | 99.3 ± 2.1 | 0.10 ± 0.31 | 0.00 ± 0.00 | 169.6 ± 18.1 | 7.1 ± 5.2 (n=18) | 0.59 ± 0.68 | 0.59 ± 0.68 | 1.2 ± 0.5 | 0.1 ± 0.3 | 0.10 ± 0.31 | 0 | 230.1 ± 17.6 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.087 | 0.178 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.068 | 0.124 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 1.526 | 2.917 | 45.76 | 4.69 | 0.00 | 100.00 |
| fleetsync | 0.410 | 0.739 | 40.68 | 0.00 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.307; local repair rate = 90.0% of 20 affecting events; recovery efficiency = 93.9% (undelivered: static-only 33, fleetsync 2).

### S2_multi_closure

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 94.0 ± 7.5 | 0.00 ± 0.00 | 1.75 ± 0.79 | 173.3 ± 32.0 | 0.0 ± 0.0 (n=1) | 0.07 ± 0.03 | 0.10 ± 0.05 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 233.3 ± 32.0 |
| static_only | 81.3 ± 10.3 | 0.00 ± 0.00 | 2.00 ± 0.56 | 123.5 ± 19.6 | N/A | 0.09 ± 0.06 | 0.13 ± 0.17 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 183.4 ± 19.6 |
| cold | 99.0 ± 2.4 | 0.05 ± 0.22 | 0.10 ± 0.31 | 187.6 ± 18.3 | 17.9 ± 9.4 (n=17) | 1.35 ± 0.45 | 1.91 ± 0.64 | 3.5 ± 0.9 | 1.2 ± 1.2 | 0.00 ± 0.00 | 0 | 253.6 ± 17.4 |
| fleetsync | 99.0 ± 2.4 | 0.05 ± 0.22 | 0.10 ± 0.31 | 189.3 ± 17.9 | 19.0 ± 7.9 (n=17) | 0.48 ± 0.26 | 0.62 ± 0.37 | 3.3 ± 0.7 | 0.1 ± 0.4 | 0.15 ± 0.37 | 0 | 249.8 ± 17.2 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.062 | 0.138 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.061 | 0.135 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 1.196 | 2.620 | 41.76 | 3.91 | 0.00 | 100.00 |
| fleetsync | 0.387 | 0.879 | 38.82 | 0.13 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.353; local repair rate = 94.9% of 59 affecting events; recovery efficiency = 94.6% (undelivered: static-only 56, fleetsync 3).

### S2_isolation

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 91.0 ± 10.4 | 0.00 ± 0.00 | 0.80 ± 0.77 | 177.3 ± 32.0 | 0.0 ± 0.0 (n=7) | 0.07 ± 0.02 | 0.10 ± 0.03 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 237.3 ± 32.0 |
| static_only | 85.7 ± 7.3 | 0.00 ± 0.00 | 1.10 ± 0.31 | 134.9 ± 17.7 | N/A | 0.06 ± 0.02 | 0.09 ± 0.03 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 194.9 ± 17.7 |
| cold | 93.7 ± 1.5 | 0.95 ± 0.22 | 0.00 ± 0.00 | 163.9 ± 20.7 | 20.4 ± 0.0 (n=1) | 1.60 ± 0.42 | 1.85 ± 0.52 | 2.4 ± 0.8 | 1.9 ± 1.3 | 0.00 ± 0.00 | 0 | 233.2 ± 23.2 |
| fleetsync | 93.7 ± 1.5 | 0.95 ± 0.22 | 0.00 ± 0.00 | 165.1 ± 20.7 | 20.4 ± 0.0 (n=1) | 0.61 ± 0.23 | 1.09 ± 0.34 | 2.1 ± 0.7 | 1.0 ± 0.3 | 0.95 ± 0.22 | 0 | 230.1 ± 20.3 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.065 | 0.139 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.055 | 0.122 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 1.479 | 2.774 | 27.91 | 2.04 | 0.00 | 100.00 |
| fleetsync | 0.380 | 1.514 | 24.42 | 0.11 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.383; local repair rate = 53.7% of 41 affecting events; recovery efficiency = 55.8% (undelivered: static-only 43, fleetsync 19).

### S2_closure_reopen

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 204.2 ± 21.2 | 0.0 ± 0.0 (n=20) | 0.09 ± 0.05 | 0.12 ± 0.09 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 264.1 ± 21.2 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 161.1 ± 16.7 | 0.0 ± 0.0 (n=20) | 0.10 ± 0.08 | 0.13 ± 0.15 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 221.1 ± 16.7 |
| cold | 99.7 ± 1.5 | 0.05 ± 0.22 | 0.00 ± 0.00 | 165.4 ± 19.4 | 3.8 ± 5.2 (n=19) | 1.05 ± 0.38 | 1.58 ± 0.55 | 1.6 ± 0.8 | 0.9 ± 0.9 | 0.00 ± 0.00 | 0 | 230.2 ± 19.3 |
| fleetsync | 99.7 ± 1.5 | 0.05 ± 0.22 | 0.00 ± 0.00 | 170.7 ± 20.7 | 7.2 ± 5.3 (n=19) | 0.33 ± 0.13 | 0.43 ± 0.19 | 1.1 ± 0.2 | 0.1 ± 0.2 | 0.05 ± 0.22 | 0 | 230.9 ± 20.3 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.080 | 0.175 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.067 | 0.185 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 1.000 | 2.032 | 29.63 | 4.88 | 0.00 | 100.00 |
| fleetsync | 0.290 | 0.776 | 19.44 | 0.00 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.309; local repair rate = 95.0% of 20 affecting events; recovery efficiency = N/A (static-only lost no orders).

### S2_retime

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 221.7 ± 26.9 | 8.5 ± 5.7 (n=20) | 0.08 ± 0.08 | 0.14 ± 0.20 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 281.6 ± 26.9 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 189.9 ± 18.7 | 18.1 ± 5.4 (n=20) | 0.06 ± 0.03 | 0.08 ± 0.03 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 249.9 ± 18.7 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 178.4 ± 20.4 | 10.9 ± 6.3 (n=20) | 1.62 ± 0.55 | 1.92 ± 0.66 | 1.6 ± 1.0 | 1.0 ± 1.1 | 0.00 ± 0.00 | 0 | 243.4 ± 20.0 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 181.8 ± 20.9 | 12.8 ± 5.0 (n=20) | 0.33 ± 0.12 | 0.44 ± 0.21 | 1.3 ± 1.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 241.8 ± 20.9 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.049 | 0.117 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.047 | 0.110 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 1.434 | 2.850 | 18.64 | 2.68 | 0.00 | 100.00 |
| fleetsync | 0.296 | 0.523 | 14.12 | 0.00 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.204; local repair rate = 100.0% of 59 affecting events; recovery efficiency = N/A (static-only lost no orders).

### S6_cancellation

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 204.2 ± 21.2 | 0.0 ± 0.0 (n=20) | 0.13 ± 0.15 | 0.18 ± 0.26 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 264.1 ± 21.2 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 161.1 ± 16.7 | 0.0 ± 0.0 (n=20) | 0.12 ± 0.08 | 0.16 ± 0.13 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 221.1 ± 16.7 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 154.8 ± 18.2 | -3.9 ± 4.7 (n=20) | 1.37 ± 0.44 | 1.56 ± 0.66 | 1.9 ± 0.7 | 2.1 ± 1.1 | 0.00 ± 0.00 | 0 | 225.3 ± 18.2 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 155.4 ± 18.0 | -3.5 ± 4.6 (n=20) | 0.45 ± 0.39 | 0.57 ± 0.64 | 1.6 ± 0.5 | 1.6 ± 0.5 | 0.00 ± 0.00 | 0 | 223.4 ± 18.0 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.095 | 0.209 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.098 | 0.185 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 1.228 | 2.144 | 32.20 | 2.04 | 0.00 | 100.00 |
| fleetsync | 0.336 | 0.742 | 27.12 | 0.00 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.326; local repair rate = 100.0% of 40 affecting events; recovery efficiency = N/A (static-only lost no orders); cancelled orders (all strategies) = 148; travel saved vs static-only: cold 6.3 ± 7.5, fleetsync 5.7 ± 7.3; stops driven to but skipped: static-only 40, cold 8, fleetsync 8.

## Tier B

### S1_none

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 553.8 ± 42.6 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 672.3 ± 43.5 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 412.9 ± 35.1 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 532.9 ± 35.1 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 412.9 ± 35.1 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 532.9 ± 35.1 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 412.9 ± 35.1 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 532.9 ± 35.1 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | N/A | N/A | N/A | N/A | N/A | N/A |
| static_only | N/A | N/A | N/A | N/A | N/A | N/A |
| cold | N/A | N/A | N/A | N/A | N/A | N/A |
| fleetsync | N/A | N/A | N/A | N/A | N/A | N/A |

Derived: recovery efficiency = N/A (static-only lost no orders).

### S2_closure

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 93.9 ± 7.0 | 0.00 ± 0.00 | 0.65 ± 0.59 | 503.3 ± 51.6 | 0.0 ± 0.0 (n=8) | 0.15 ± 0.12 | 0.15 ± 0.12 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 621.8 ± 52.7 |
| static_only | 91.4 ± 3.7 | 0.00 ± 0.00 | 1.15 ± 0.49 | 369.2 ± 36.2 | N/A | 0.11 ± 0.03 | 0.11 ± 0.03 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 489.2 ± 36.2 |
| cold | 99.6 ± 1.2 | 0.15 ± 0.49 | 0.00 ± 0.00 | 415.6 ± 33.1 | 1.3 ± 2.8 (n=18) | 7.79 ± 2.90 | 7.79 ± 2.90 | 2.5 ± 0.9 | 2.9 ± 1.4 | 0.00 ± 0.00 | 0 | 550.0 ± 35.2 |
| fleetsync | 99.6 ± 1.2 | 0.15 ± 0.49 | 0.00 ± 0.00 | 422.4 ± 34.6 | 3.1 ± 1.6 (n=18) | 0.88 ± 0.74 | 0.88 ± 0.74 | 1.1 ± 0.5 | 0.1 ± 0.5 | 0.10 ± 0.31 | 0 | 543.1 ± 34.6 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.108 | 0.232 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.093 | 0.162 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 6.838 | 12.775 | 52.08 | 6.41 | 0.00 | 100.00 |
| fleetsync | 0.670 | 2.606 | 23.96 | 0.00 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.113; local repair rate = 90.0% of 20 affecting events; recovery efficiency = 95.7% (undelivered: static-only 69, fleetsync 3).

### S2_multi_closure

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 91.8 ± 8.6 | 0.00 ± 0.00 | 1.75 ± 1.16 | 474.9 ± 74.1 | 0.0 ± 0.0 (n=2) | 0.11 ± 0.03 | 0.13 ± 0.05 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 593.4 ± 76.1 |
| static_only | 83.8 ± 7.1 | 0.00 ± 0.00 | 2.35 ± 0.67 | 336.3 ± 42.6 | N/A | 0.10 ± 0.02 | 0.11 ± 0.03 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 456.3 ± 42.6 |
| cold | 99.8 ± 0.8 | 0.10 ± 0.31 | 0.00 ± 0.00 | 429.6 ± 40.2 | 4.4 ± 4.2 (n=18) | 5.80 ± 1.43 | 9.28 ± 2.74 | 4.7 ± 1.1 | 4.3 ± 2.2 | 0.00 ± 0.00 | 0 | 571.3 ± 46.6 |
| fleetsync | 99.8 ± 0.8 | 0.10 ± 0.31 | 0.00 ± 0.00 | 445.3 ± 46.3 | 8.2 ± 4.1 (n=18) | 0.65 ± 0.27 | 0.81 ± 0.46 | 3.3 ± 0.6 | 0.1 ± 0.3 | 0.10 ± 0.31 | 0 | 565.8 ± 45.8 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.092 | 0.169 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.086 | 0.150 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 4.917 | 11.140 | 34.18 | 5.30 | 0.00 | 100.00 |
| fleetsync | 0.520 | 1.337 | 23.64 | 0.00 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.112; local repair rate = 96.7% of 60 affecting events; recovery efficiency = 98.5% (undelivered: static-only 130, fleetsync 2).

### S2_isolation

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 94.1 ± 6.3 | 0.00 ± 0.00 | 1.05 ± 0.69 | 494.8 ± 58.2 | 0.0 ± 0.0 (n=4) | 0.10 ± 0.03 | 0.12 ± 0.04 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 613.3 ± 57.3 |
| static_only | 91.5 ± 5.5 | 0.00 ± 0.00 | 1.05 ± 0.22 | 372.7 ± 35.4 | N/A | 0.10 ± 0.04 | 0.12 ± 0.06 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 492.7 ± 35.4 |
| cold | 97.6 ± 0.6 | 0.95 ± 0.22 | 0.00 ± 0.00 | 414.8 ± 38.6 | 3.1 ± 0.0 (n=1) | 7.63 ± 2.22 | 8.55 ± 2.67 | 3.4 ± 1.2 | 5.3 ± 3.3 | 0.00 ± 0.00 | 0 | 561.5 ± 46.5 |
| fleetsync | 97.6 ± 0.6 | 0.95 ± 0.22 | 0.00 ± 0.00 | 417.7 ± 37.4 | 3.1 ± 0.0 (n=1) | 1.54 ± 0.76 | 3.31 ± 1.61 | 1.9 ± 0.8 | 1.6 ± 0.8 | 0.95 ± 0.22 | 0 | 545.5 ± 38.9 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.079 | 0.163 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.082 | 0.180 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 6.519 | 12.006 | 23.51 | 4.00 | 0.00 | 100.00 |
| fleetsync | 0.563 | 4.895 | 13.33 | 0.37 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.202; local repair rate = 50.0% of 38 affecting events; recovery efficiency = 72.1% (undelivered: static-only 68, fleetsync 19).

### S2_closure_reopen

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 553.8 ± 42.6 | 0.0 ± 0.0 (n=20) | 0.11 ± 0.03 | 0.12 ± 0.03 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 672.3 ± 43.5 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 412.9 ± 35.1 | 0.0 ± 0.0 (n=20) | 0.12 ± 0.05 | 0.13 ± 0.06 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 532.9 ± 35.1 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 415.8 ± 36.2 | 0.7 ± 2.6 (n=20) | 5.27 ± 1.81 | 8.67 ± 3.14 | 2.6 ± 1.1 | 3.1 ± 2.0 | 0.00 ± 0.00 | 0 | 551.5 ± 41.4 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 423.3 ± 36.8 | 2.5 ± 1.6 (n=20) | 0.66 ± 0.38 | 0.78 ± 0.48 | 1.1 ± 0.3 | 0.1 ± 0.7 | 0.10 ± 0.45 | 0 | 544.0 ± 37.7 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.104 | 0.177 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.092 | 0.264 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 3.104 | 13.047 | 30.64 | 6.79 | 0.00 | 100.00 |
| fleetsync | 0.545 | 1.084 | 12.72 | 0.05 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.124; local repair rate = 95.0% of 20 affecting events; recovery efficiency = N/A (static-only lost no orders).

### S2_retime

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 573.0 ± 47.1 | 3.4 ± 1.8 (n=20) | 0.10 ± 0.02 | 0.12 ± 0.04 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 691.5 ± 47.6 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 439.7 ± 36.9 | 6.5 ± 1.3 (n=20) | 0.09 ± 0.03 | 0.11 ± 0.03 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 559.7 ± 36.9 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 423.4 ± 36.2 | 2.6 ± 3.1 (n=20) | 7.62 ± 1.82 | 8.64 ± 2.27 | 2.9 ± 1.1 | 3.0 ± 1.8 | 0.00 ± 0.00 | 0 | 558.2 ± 40.0 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 431.4 ± 36.4 | 4.5 ± 1.9 (n=20) | 0.49 ± 0.13 | 0.59 ± 0.20 | 1.3 ± 0.9 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 551.4 ± 36.4 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.097 | 0.175 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.088 | 0.142 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 7.039 | 11.426 | 19.79 | 2.17 | 0.00 | 100.00 |
| fleetsync | 0.426 | 0.883 | 9.03 | 0.00 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.064; local repair rate = 100.0% of 59 affecting events; recovery efficiency = N/A (static-only lost no orders).

### S6_cancellation

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 553.8 ± 42.6 | 0.0 ± 0.0 (n=20) | 0.10 ± 0.02 | 0.16 ± 0.02 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 672.3 ± 43.5 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 412.9 ± 35.1 | 0.0 ± 0.0 (n=20) | 0.13 ± 0.04 | 0.17 ± 0.05 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 532.9 ± 35.1 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 399.9 ± 36.1 | -3.1 ± 2.8 (n=20) | 6.55 ± 1.64 | 7.76 ± 2.25 | 4.9 ± 1.1 | 6.5 ± 2.0 | 0.00 ± 0.00 | 0 | 552.1 ± 40.3 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 406.2 ± 36.8 | -1.6 ± 1.9 (n=20) | 0.64 ± 0.22 | 0.84 ± 0.43 | 3.5 ± 0.7 | 3.5 ± 0.7 | 0.00 ± 0.00 | 0 | 544.0 ± 37.3 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.100 | 0.178 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.120 | 0.208 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 5.949 | 10.460 | 25.52 | 1.79 | 0.00 | 100.00 |
| fleetsync | 0.532 | 1.097 | 18.49 | 0.00 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.097; local repair rate = 100.0% of 80 affecting events; recovery efficiency = N/A (static-only lost no orders); cancelled orders (all strategies) = 297; travel saved vs static-only: cold 13.0 ± 11.9, fleetsync 6.7 ± 7.6; stops driven to but skipped: static-only 80, cold 9, fleetsync 9.

## Tier C

### S1_none

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 1141.3 ± 77.7 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1351.3 ± 77.7 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 874.0 ± 34.6 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1097.5 ± 34.8 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 874.0 ± 34.6 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1097.5 ± 34.8 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 874.0 ± 34.6 | 0.0 ± 0.0 (n=20) | 0.00 ± 0.00 | 0.00 ± 0.00 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1097.5 ± 34.8 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | N/A | N/A | N/A | N/A | N/A | N/A |
| static_only | N/A | N/A | N/A | N/A | N/A | N/A |
| cold | N/A | N/A | N/A | N/A | N/A | N/A |
| fleetsync | N/A | N/A | N/A | N/A | N/A | N/A |

Derived: recovery efficiency = N/A (static-only lost no orders).

### S2_closure

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 99.3 ± 1.1 | 0.00 ± 0.00 | 0.70 ± 0.86 | 1115.5 ± 92.9 | 0.0 ± 0.0 (n=10) | 0.20 ± 0.06 | 0.20 ± 0.06 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1325.5 ± 92.9 |
| static_only | 96.5 ± 3.2 | 0.00 ± 0.00 | 1.15 ± 0.49 | 831.4 ± 37.6 | N/A | 0.18 ± 0.04 | 0.18 ± 0.04 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1054.8 ± 36.9 |
| cold | 99.9 ± 0.2 | 0.05 ± 0.22 | 0.00 ± 0.00 | 867.8 ± 37.6 | -0.6 ± 1.0 (n=19) | 29.65 ± 6.71 | 29.65 ± 6.71 | 4.0 ± 1.3 | 5.7 ± 2.8 | 0.00 ± 0.00 | 0 | 1119.5 ± 37.8 |
| fleetsync | 99.9 ± 0.2 | 0.05 ± 0.22 | 0.00 ± 0.00 | 878.9 ± 36.7 | 0.6 ± 0.5 (n=19) | 1.61 ± 1.21 | 1.61 ± 1.21 | 1.1 ± 0.5 | 0.1 ± 0.2 | 0.05 ± 0.22 | 0 | 1102.6 ± 36.4 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.174 | 0.301 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.167 | 0.286 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 28.464 | 38.352 | 49.38 | 5.86 | 0.00 | 100.00 |
| fleetsync | 1.109 | 2.958 | 14.20 | 0.00 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.054; local repair rate = 95.0% of 20 affecting events; recovery efficiency = 98.4% (undelivered: static-only 63, fleetsync 1).

### S2_multi_closure

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 96.8 ± 3.2 | 0.00 ± 0.00 | 2.30 ± 1.49 | 1025.5 ± 88.5 | 0.0 ± 0.0 (n=1) | 0.19 ± 0.06 | 0.22 ± 0.08 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1235.5 ± 88.5 |
| static_only | 90.6 ± 3.7 | 0.00 ± 0.00 | 2.60 ± 0.60 | 757.5 ± 42.0 | N/A | 0.19 ± 0.04 | 0.22 ± 0.06 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 981.0 ± 43.5 |
| cold | 99.7 ± 0.8 | 0.30 ± 0.73 | 0.00 ± 0.00 | 891.6 ± 42.0 | 2.0 ± 2.8 (n=16) | 19.89 ± 4.72 | 34.96 ± 8.50 | 6.8 ± 1.8 | 10.1 ± 4.6 | 0.00 ± 0.00 | 0 | 1165.4 ± 41.5 |
| fleetsync | 99.7 ± 0.8 | 0.30 ± 0.73 | 0.00 ± 0.00 | 904.3 ± 39.4 | 3.9 ± 1.5 (n=16) | 1.49 ± 0.73 | 2.13 ± 1.71 | 3.3 ± 0.6 | 0.3 ± 0.7 | 0.25 ± 0.55 | 0 | 1129.3 ± 37.2 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.165 | 0.299 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.162 | 0.281 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 15.388 | 46.407 | 28.66 | 6.43 | 0.00 | 100.00 |
| fleetsync | 1.033 | 4.946 | 13.60 | 0.00 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.075; local repair rate = 91.7% of 60 affecting events; recovery efficiency = 96.4% (undelivered: static-only 169, fleetsync 6).

### S2_isolation

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 94.7 ± 5.4 | 0.00 ± 0.00 | 1.20 ± 0.62 | 1039.0 ± 76.9 | 0.0 ± 0.0 (n=2) | 0.16 ± 0.04 | 0.20 ± 0.05 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1249.0 ± 76.9 |
| static_only | 95.8 ± 2.2 | 0.00 ± 0.00 | 1.10 ± 0.31 | 830.7 ± 35.3 | N/A | 0.20 ± 0.13 | 0.29 ± 0.37 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1054.2 ± 33.9 |
| cold | 98.8 ± 0.4 | 1.05 ± 0.39 | 0.00 ± 0.00 | 866.2 ± 38.3 | -0.8 ± 0.0 (n=1) | 25.24 ± 5.53 | 27.41 ± 6.53 | 5.0 ± 1.3 | 7.2 ± 3.2 | 0.00 ± 0.00 | 0 | 1125.5 ± 36.9 |
| fleetsync | 98.8 ± 0.4 | 1.05 ± 0.39 | 0.00 ± 0.00 | 875.9 ± 36.9 | 1.2 ± 0.0 (n=1) | 2.83 ± 1.51 | 5.78 ± 2.85 | 1.9 ± 0.9 | 1.4 ± 0.8 | 0.95 ± 0.22 | 0 | 1106.4 ± 36.4 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.147 | 0.258 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.151 | 0.402 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 23.405 | 34.723 | 20.24 | 1.97 | 0.00 | 100.00 |
| fleetsync | 1.015 | 7.992 | 7.89 | 0.09 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.112; local repair rate = 51.3% of 39 affecting events; recovery efficiency = 72.4% (undelivered: static-only 76, fleetsync 21).

### S2_closure_reopen

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 1141.3 ± 77.7 | 0.0 ± 0.0 (n=20) | 0.24 ± 0.12 | 0.26 ± 0.13 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1351.3 ± 77.7 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 874.0 ± 34.6 | 0.0 ± 0.0 (n=20) | 0.20 ± 0.05 | 0.22 ± 0.07 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1097.5 ± 34.8 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 871.8 ± 42.0 | -0.3 ± 1.7 (n=20) | 15.99 ± 4.44 | 28.02 ± 7.83 | 4.0 ± 1.5 | 5.7 ± 2.7 | 0.00 ± 0.00 | 0 | 1123.8 ± 45.0 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 887.5 ± 37.9 | 1.5 ± 1.2 (n=20) | 1.31 ± 0.93 | 1.61 ± 1.47 | 1.1 ± 0.3 | 0.1 ± 0.7 | 0.10 ± 0.45 | 0 | 1111.8 ± 40.1 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.179 | 0.429 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.173 | 0.307 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 7.151 | 40.372 | 26.51 | 5.08 | 0.00 | 100.00 |
| fleetsync | 0.995 | 2.730 | 7.33 | 0.02 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.082; local repair rate = 95.0% of 20 affecting events; recovery efficiency = N/A (static-only lost no orders).

### S2_retime

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 1168.9 ± 75.1 | 2.5 ± 1.6 (n=20) | 0.18 ± 0.06 | 0.23 ± 0.10 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1378.9 ± 75.1 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 908.3 ± 37.3 | 3.9 ± 1.4 (n=20) | 0.16 ± 0.03 | 0.19 ± 0.04 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1131.8 ± 35.3 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 883.6 ± 36.9 | 1.1 ± 1.4 (n=20) | 25.43 ± 5.63 | 27.73 ± 6.38 | 4.5 ± 1.8 | 6.2 ± 3.4 | 0.00 ± 0.00 | 0 | 1138.2 ± 39.2 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 896.3 ± 35.1 | 2.5 ± 0.7 (n=20) | 1.04 ± 0.29 | 1.21 ± 0.38 | 1.5 ± 1.3 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1119.8 ± 35.7 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.169 | 0.308 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.145 | 0.249 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 23.742 | 37.780 | 18.52 | 2.18 | 0.00 | 100.00 |
| fleetsync | 0.915 | 1.677 | 6.17 | 0.00 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.041; local repair rate = 100.0% of 60 affecting events; recovery efficiency = N/A (static-only lost no orders).

### S6_cancellation

| Strategy | Service rate % | Unreachable | Blocked veh. | Travel time | Travel overhead vs S1 % | Mean latency ms | Max latency ms | Route changes | Stop churn | Fallback events | Invariant violations | BenchmarkCost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| naive | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 1141.3 ± 77.7 | 0.0 ± 0.0 (n=20) | 0.16 ± 0.02 | 0.27 ± 0.07 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1351.3 ± 77.7 |
| static_only | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 874.0 ± 34.6 | 0.0 ± 0.0 (n=20) | 0.20 ± 0.04 | 0.29 ± 0.11 | 0.0 ± 0.0 | 0.0 ± 0.0 | 0.00 ± 0.00 | 0 | 1097.5 ± 34.8 |
| cold | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 848.7 ± 40.9 | -2.9 ± 1.6 (n=20) | 22.03 ± 4.81 | 28.26 ± 8.03 | 10.8 ± 1.4 | 14.7 ± 2.6 | 0.00 ± 0.00 | 0 | 1145.5 ± 44.4 |
| fleetsync | 100.0 ± 0.0 | 0.00 ± 0.00 | 0.00 ± 0.00 | 859.5 ± 40.5 | -1.7 ± 1.4 (n=20) | 1.39 ± 0.32 | 1.90 ± 0.72 | 8.2 ± 0.8 | 8.2 ± 0.8 | 0.00 ± 0.00 | 0 | 1124.0 ± 40.9 |

| Strategy | Latency p50 ms | Latency p95 ms | Modified-route rate % | Route sequence disruption % | Customer reassignment % | Committed-progress preservation % |
|---|---|---|---|---|---|---|
| naive | 0.170 | 0.312 | 0.00 | 0.00 | 0.00 | 100.00 |
| static_only | 0.176 | 0.311 | 0.00 | 0.00 | 0.00 | 100.00 |
| cold | 20.482 | 34.083 | 14.88 | 0.80 | 0.00 | 100.00 |
| fleetsync | 1.228 | 2.335 | 11.25 | 0.00 | 0.00 | 100.00 |

Derived: latency ratio fleetsync/cold = 0.063; local repair rate = 100.0% of 180 affecting events; recovery efficiency = N/A (static-only lost no orders); cancelled orders (all strategies) = 678; travel saved vs static-only: cold 25.4 ± 13.2, fleetsync 14.5 ± 11.6; stops driven to but skipped: static-only 180, cold 18, fleetsync 16.

