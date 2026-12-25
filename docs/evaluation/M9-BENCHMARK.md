# M9: vehicle breakdown, design decisions and S3 benchmark plan

Written on 2026-12-25, before the 300 S3 rows were run. The plan (sections 2 to 5) is not changed after seeing results; results are in `results-2026-12-25-m9.md/.csv`.

## 1. What a breakdown means (design decisions)

1. **Permanent.** The vehicle stops where it is, on an edge or at a node, and never moves again. The operational event model has no repair event, so there is no way back into service.
2. **Every undelivered order is released at once**, in one engine operation (`breakDownVehicle`): stops ahead, the stop at the end of the edge in progress, the stop being serviced, and orders the vehicle held as UNREACHABLE. This settles the question M8 left open (committed stops of a broken vehicle): a commitment protects a stop from re-planning only while its vehicle can still honour it.
3. **A service in progress is lost.** An order is delivered only when its service completes.
4. **Only the assignment moves.** How goods get from the broken vehicle to another one is not simulated (the rule already used in M8).
5. **Redistribution is the M8 insertion pass**, unchanged: released orders enter the unassigned pool, in ascending ID each goes to the cheapest feasible position (mode C, else mode B), within capacity. What does not fit stays in the pool and is retried after every later event.
6. **The policy option does not matter here.** A broken vehicle can keep nothing, so its orders are released under `keep_with_vehicle` too.
7. **History is never rewritten.** The broken vehicle's route object stays as the record of the plan. Its unfinished legs no longer count as anybody's plan (statuses, identification and invariants ignore them).
8. **Already home or never routed.** A vehicle that completed its route stays `completed` and only gives up orders it still holds. A vehicle without a route changes nothing.

New invariant `VEHICLE_STATUS`: a broken vehicle holds no order and has no pending skip, and the event registry and the engine agree on which vehicles are broken.

## 2. Scenario S3_breakdown

One vehicle breaks down at 25% of the undisturbed makespan. It is drawn at random (seeded) from the vehicles that still serve at least one order strictly after that instant in the undisturbed run, so orders are always left behind. The same event is applied to every strategy.

- Rows: 2100 existing + 300 new (3 tiers x 20 seeds x 5 strategies) = **2400**.
- One column is appended to the CSV: `brokenVehicles`. `releasedOrders` also counts orders left by a breakdown; `unassignedOrders` is read from the engine for every strategy.

## 3. How each strategy reacts

| Strategy | Reaction |
|---|---|
| naive, static_only | None. The vehicle stops and its orders are lost. |
| cold | Places each released order with the same insertion planner as FleetSync, then re-plans every vehicle from scratch. |
| fleetsync, fleetsync_reassign | Orchestrator: insertion pass only; no other vehicle is re-planned. |

Limit of the comparison: cold has no inter-vehicle optimizer of its own, so S3 compares sequencing, latency and stability after the same kind of reassignment. It does not compare two ways of choosing the new vehicle. Naive uses different routes, so the same vehicle may have a different amount of work left.

## 4. Gate

1. The 2100 existing rows are identical to `results-2026-12-02-m8.csv` in every non-latency column, with `brokenVehicles` = 0.
2. 0 invariant violations in all 2400 rows.
3. A second run reproduces every non-latency column.

## 5. Expected result, stated before running

Capacity is the main limit. It counts all assigned demand, served orders included (M8, Q1), and instance capacity is only about 15% above the average load. From the instances alone:

| Tier | Orders left | Demand left | Free capacity on other routes | Seeds where free capacity < demand left |
|---|---|---|---|---|
| A | 70 | 147 | 95 | 17 of 20 |
| B | 126 | 230 | 255 | 4 of 20 |
| C | 141 | 283 | 325 | 11 of 20 |

- Static-only should lose exactly 70, 126 and 141 orders.
- FleetSync should recover roughly half in tier A and more in tiers B and C, never all of them. Free capacity is split over vehicles and orders are placed one at a time, so some capacity stays unused.
- Cold and FleetSync should recover the same or nearly the same number, because they share the insertion planner and capacity does not depend on the sequence.
- Cold should travel slightly less and change more routes; FleetSync should be faster.
- `fleetsync` and `fleetsync_reassign` should be identical (nothing is dropped as unreachable).

## 6. Results (added after the run; sections 2 to 5 unchanged)

Gate: all 2100 existing rows identical outside latency, `brokenVehicles` = 0 in them, 0 invariant violations in 2400 rows, second run identical.

| Tier | Orders left by the broken vehicle | Reassigned by FleetSync | Service rate, static-only | Service rate, FleetSync | Travel vs cold | Modified routes, cold / FleetSync | Sequence disruption, cold / FleetSync | Median latency ms, cold / FleetSync |
|---|---|---|---|---|---|---|---|---|
| A | 70 | 29 (41.4%) | 76.7% | 86.3% | +0.9% | 39.0% / 35.6% | 3.73% / 0.00% | 1.63 / 0.81 |
| B | 126 | 82 (65.1%) | 84.2% | 94.5% | +1.8% | 63.5% / 43.8% | 7.13% / 0.00% | 10.64 / 4.24 |
| C | 141 | 78 (55.3%) | 92.2% | 96.5% | +1.1% | 53.1% / 27.2% | 5.65% / 0.00% | 27.88 / 9.61 |

- Cold and FleetSync delivered the same number of orders in every one of the 60 runs, as expected from the shared insertion planner. `fleetsync` and `fleetsync_reassign` are identical.
- Every insertion used mode C; mode B was never needed (no road is closed in S3).
- Latency is wall clock and depends on the machine.

Why orders stayed unassigned (each of the 148 checked):

| Tier | Left unassigned | No vehicle in service had room | The only vehicle with room was on its last edge to the depot | Could have gone to a parked vehicle that never had a route |
|---|---|---|---|---|
| A | 41 | 34 | 7 | 0 |
| B | 44 | 27 | 17 | 0 |
| C | 63 | 63 | 0 | 50 |

(The last column overlaps with the others: it asks what a spare vehicle at the depot could have carried.) Both limits come from M8 rules: capacity counts served orders, and a vehicle that is home, or was never dispatched, is not sent out. Dispatching a vehicle from the depot after a breakdown is therefore the change most likely to raise the service rate. It is a new design decision and not part of M9.
