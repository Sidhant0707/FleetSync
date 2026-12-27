# M11: vehicles returning to service, design decisions and benchmark plan

Written on 2026-12-26, before the benchmark was run. The plan (sections 2 to 5) is not changed after seeing results; results are in `results-2026-12-26-m11.md/.csv`. While writing the code, unit tests had already run the new arm and the new scenario on tier A, seeds 1 to 6, so the prediction is not blind for those.

## 1. Design decisions

**Repaired vehicle (`vehicle_available`)**. This event is part of the frozen design and was missing in M9, which treated every breakdown as permanent.

1. **It continues from where it stands.** It first finishes the edge it stopped on, with the time locked when it entered it. Everything it drove and delivered stays as it was. The rest of its route is new, as the next version of the same route.
2. **It has no claim on its old orders.** They were released when it broke down. Vehicles on the road are asked first, as always; then the repaired vehicle takes what still waits, in ascending ID, within its free capacity on this trip.
3. **It plans before it moves.** A vehicle that broke down during a service is still at that customer. If that order still waits, the service starts again there, from the beginning.
4. **No open way home means not yet back.** It stays out of service and is retried after every later event.
5. **At the depot** it is simply available again; whether it goes out is up to the policies.

**Next trips**. This replaces the M8 rule that a vehicle which completed its route is never sent out again. It follows the frozen design, in which vehicles go `idle` <-> `enroute`.

6. **A next trip is a new route** (`route-v1-trip2`), from the depot and back. The finished trip is archived unchanged, so completed work is never rewritten and every route still starts and ends at the depot.
7. **Capacity counts per trip.** A vehicle that leaves again is empty and has its whole capacity.
8. **A vehicle leaves the moment it is home** if an order waits, not only when the next event happens.
9. **Order of preference:** vehicles on the road, then repaired vehicles, then vehicles at the depot. Between two vehicles at the depot that can take equally many orders, one that already drove goes before one that never left, which keeps the number of vehicles used low.
10. **The simulation stays open** until it is told that no more events will come. Otherwise it would end when everybody happens to be home, and a later order or repair would be lost.

**Configuration.** Next trips are an option, `homeVehicles: "next_trip"`; the default `"stay"` keeps every earlier result reproducible. `PRODUCT_POLICIES` now includes it and is measured as a new arm, `fleetsync_multitrip`. `fleetsync_full` keeps its M10 meaning. `vehicle_available` does not depend on any option.

## 2. Scenario S3_breakdown_return

The breakdown of S3 (one random vehicle that still has work, at 25% of the undisturbed makespan), and the same vehicle is repaired where it stands at 50%.

- Rows: 3240 existing + 540 (`fleetsync_multitrip` on the 9 existing scenarios) + 420 (new scenario, 7 strategies) = **4200**.
- Five columns are appended: `returnedVehicles`, `returnedOrders`, `nextTrips`, `nextTripOrders`, `deliveryTimeTotal`.

## 3. How each strategy reacts to the repair

| Strategy | Reaction |
|---|---|
| naive, static_only | No re-planning: the vehicle resumes its old route, with every order it had left. |
| cold | The vehicle takes waiting orders with the same planner as FleetSync, then every vehicle is re-planned from scratch. |
| fleetsync, _reassign, _full | Orchestrator. |
| fleetsync_multitrip | Orchestrator, with next trips. |

In this scenario the simulation stays open until the last event for every strategy. Limits: as in M9 and M10, cold has no planner of its own for choosing the vehicle, and it does not make next trips, so `fleetsync_multitrip` is compared with `fleetsync_full`. Planning a trip between two events is not part of the event latency.

## 4. Gate

1. The 3240 existing rows are identical to `results-2026-12-26-m10.csv` in every non-latency column, with the first four new columns = 0.
2. 0 invariant violations in all 4200 rows.
3. A second run reproduces every non-latency column.

## 5. Expected result, stated before running

- **Next trips deliver everything in S3 and S4.** Every node can be reached from the depot in these scenarios, the largest demand (3) is below the smallest capacity (9), and the simulation stays open. So `fleetsync_multitrip` should reach a service rate of 100% in S1, S3, S3_breakdown_return, S4 and S6. That is 98 more orders than `fleetsync_full` in S3 and 45 more in S4.
- It should cost clearly more travel per extra order, because a next trip starts at the depot and often carries one or two orders. The mean time to delivery should rise, because the extra orders are the late ones.
- In S1 and S2 it should be identical to `fleetsync_full` in every column except, possibly, `makespan`: isolated orders cannot be reached from the depot either.
- **In S3_breakdown_return every strategy delivers everything**, static-only included: the vehicle left 365 orders in all, and each of them fits on it again. Static-only should drive exactly the undisturbed distance, only later. FleetSync should have the lower mean delivery time, because other vehicles deliver part of the stranded orders meanwhile, for a little more travel.

## 6. Results (added after the run; sections 2 to 5 unchanged)

Gate: all 3240 existing rows identical outside latency, the first four new columns = 0 in them, 0 invariant violations in 4200 rows, second run identical.

**Next trips.** `fleetsync_multitrip` delivered every order in all 60 runs of S3 and all 60 of S4.

| Scenario | Tier | Undelivered: static-only / FleetSync / full / multitrip | Service rate %: static-only / FleetSync / full / multitrip | Next trips (orders) | Travel, multitrip vs full |
|---|---|---|---|---|---|
| S3 | A | 70 / 41 / 41 / 0 | 76.7 / 86.3 / 86.3 / 100 | 19 (41) | +28.5% |
| S3 | B | 126 / 44 / 44 / 0 | 84.2 / 94.5 / 94.5 / 100 | 12 (44) | +9.5% |
| S3 | C | 141 / 63 / 13 / 0 | 92.2 / 96.5 / 99.3 / 100 | 6 (13) | +2.0% |
| S4 | A | 40 / 12 / 12 / 0 | 88.2 / 96.5 / 96.5 / 100 | 11 (11) | +10.0% |
| S4 | B | 80 / 13 / 13 / 0 | 90.9 / 98.5 / 98.5 / 100 | 11 (11) | +4.3% |
| S4 | C | 180 / 79 / 20 / 0 | 90.9 / 96.0 / 99.0 / 100 | 7 (7) | +3.8% |

It never delivered fewer orders than `fleetsync_full` in any run, and never used more vehicles.

**Repaired vehicle (S3_breakdown_return).** Every strategy delivered every order.

| Tier | Orders left at the breakdown | Travel: static-only / cold / FleetSync / multitrip | Mean delivery time: static-only / cold / FleetSync / multitrip | Sequence disruption, cold / FleetSync | Median latency ms, cold / FleetSync |
|---|---|---|---|---|---|
| A | 83 | 161.1 / 188.1 / 189.5 / 194.9 | 33.6 / 35.0 / 35.8 / 35.4 | 2.43% / 0.00% | 1.24 / 0.55 |
| B | 124 | 412.9 / 479.5 / 485.4 / 506.1 | 48.7 / 49.3 / 50.7 / 50.1 | 4.82% / 0.00% | 6.26 / 2.02 |
| C | 158 | 874.0 / 969.3 / 979.5 / 1023.4 | 56.0 / 56.4 / 57.4 / 56.8 | 5.62% / 0.00% | 18.66 / 5.36 |

**Two predictions were wrong.**

1. *FleetSync was expected to have the lower mean delivery time after a repair. It has a higher one* (+2.2, +2.0 and +1.4), and drives 12 to 18% more. The stranded orders do not arrive clearly sooner on other vehicles (53.6 against 53.1 for waiting in tier A, 85.4 against 83.1 in B, 97.9 against 101.6 in C), and all other orders are delayed by the detours, by 1.9 to 3.0 on average. So if a vehicle is repaired this quickly, waiting for it is better. FleetSync cannot know that: a breakdown event does not say how long it will last, and without a repair the same waiting loses every one of these orders (S3). An expected repair time in the event would allow this decision; that is not part of M11.
2. *S1 and S2 were expected to be identical to `fleetsync_full`.* One run differs (S2_closure_reopen, tier A, seed 14). A closed road cuts an order off and reopens too late for the vehicles on the road. All strategies that re-plan give it up; a next trip delivers it.

As predicted, the extra orders are the late ones, so the mean delivery time over all orders rises slightly in S3 and S4. The mean waiting time of a new order does not: it falls from 26.9 to 26.7, 43.2 to 39.7 and 65.8 to 64.3 (tiers A, B, C).

Latency is wall clock and depends on the machine. It does not include planning a trip between two events.

**What limits the result now.** With the product policies, an order stays undelivered in these scenarios only if no open road leads to it. A next trip often carries a single order, because vehicles leave at once; waiting a little to combine orders would save travel but needs a rule for how long.
