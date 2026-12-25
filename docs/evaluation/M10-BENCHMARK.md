# M10: new orders and parked vehicles, design decisions and S4 benchmark plan

Written on 2026-12-26, before any S4 row and any `fleetsync_full` row was run. The plan (sections 2 to 5) is not changed after seeing results; results are in `results-2026-12-26-m10.md/.csv`.

## 1. Design decisions

**New orders**

1. **A new order is an unassigned order.** An applied `order_created` event registers it with the engine and puts it in the same unassigned pool that reassignment (M8) and breakdowns (M9) use. The M8 insertion pass places it: cheapest feasible position (mode C), else mode B, within capacity.
2. **It is never rejected for lack of a vehicle.** It waits in the pool and is retried after every later event. A new report, `new_order`, says where it went: `assigned` (and whether a vehicle was sent out for it), `waiting` or `failed`.
3. **From then on it is an ordinary order**: it can be cancelled, dropped, released or reassigned like any other.

**Parked vehicles**

4. **A parked vehicle is one that never had a route and is not broken down.** With the option `reserveVehicles: "dispatch"`, orders that no vehicle on the road can take are given to parked vehicles.
5. **Vehicles on the road come first.** An extra stop on a vehicle that can still be changed never costs more travel than a separate trip from the depot, because going through the depot is always one of its options.
6. **All orders of a sent-out vehicle are planned together, before it leaves.** A vehicle is committed to its first road as soon as it moves. The one that can take the most waiting orders goes first; ties by vehicle ID.
7. **One engine operation.** `dispatchVehicle` assigns the orders and starts the route together, or changes nothing.
8. **A breakdown may be answered by a replacement.** If the last vehicle on the road breaks down, the simulation now ends only after the insertion and dispatch pass, so a parked vehicle can still take over.
9. **A vehicle that is home, or broken down, is never sent out again** (M8, Q3; M9). This is unchanged.

**Configuration.** The default stays `reserveVehicles: "hold"`, so every earlier result can be reproduced. `PRODUCT_POLICIES` (`reassign` + `dispatch`) is the configuration meant for real use, and is measured as its own arm, `fleetsync_full`.

The `ROUTE_STRUCTURE` invariant is stricter: a stop must be at its order's node.

## 2. Scenario S4_new_orders

ceil(10% of orders) new orders per instance (2, 4 and 9 in tiers A, B and C) arrive one by one, evenly spread over 10% to 50% of the undisturbed makespan. Each is at a random node that has no order and is not the depot, with demand 1 to 3 like the original orders. The same events are applied to every strategy.

- Rows: 2400 existing + 480 (`fleetsync_full` on the 8 existing scenarios) + 360 (S4, 6 strategies) = **3240**.
- Five columns are appended to the CSV: `createdOrders`, `createdDelivered`, `createdWaitTotal`, `dispatchedVehicles`, `dispatchedOrders`. `totalOrders` includes the new orders.

## 3. How each strategy reacts to a new order

| Strategy | Reaction |
|---|---|
| naive, static_only | None. The order is registered and never delivered. |
| cold | Places it with the same insertion planner as FleetSync, then re-plans every vehicle from scratch. |
| fleetsync, fleetsync_reassign | Orchestrator: insertion pass only. |
| fleetsync_full | As above, and may send out a parked vehicle. |

Limits of the comparison: as in M9, cold has no planner of its own for choosing the vehicle. Cold does not send out parked vehicles, so `fleetsync_full` is compared with `fleetsync`, not with cold.

## 4. Gate

1. The 2400 existing rows are identical to `results-2026-12-25-m9.csv` in every non-latency column, with the five new columns = 0.
2. 0 invariant violations in all 3240 rows.
3. A second run reproduces every non-latency column.

## 5. Expected result, stated before running

From the instances alone:

| Tier | New orders | New demand | Free capacity on routed vehicles | Seeds where free capacity < new demand | Seeds with a parked vehicle |
|---|---|---|---|---|---|
| A | 40 | 80 | 136 | 3 of 20 | 0 |
| B | 80 | 169 | 293 | 0 of 20 | 0 |
| C | 180 | 362 | 348 | 11 of 20 | 11 (the same seeds) |

- naive and static-only should deliver none of the 300 new orders.
- FleetSync should deliver most of them in tiers A and B, and clearly fewer in tier C, where capacity runs out in 11 seeds.
- Cold and FleetSync should deliver nearly the same number. It can differ in single runs, because a different stop order changes which vehicles are already on their last road home.
- `fleetsync_full` should be identical to `fleetsync` in tiers A and B (no parked vehicle) and deliver more in tier C, in exactly the 11 seeds with a parked vehicle at most.
- In S3, tier C, `fleetsync_full` should recover up to 50 of the 63 orders that M9 left behind.
- In S1 and S2, `fleetsync_full` should be identical to `fleetsync_reassign` in every non-latency column. An order that a vehicle on the road cannot reach, although it can still get home, cannot be reached from the depot either.

## 6. Results (added after the run; sections 2 to 5 unchanged)

Gate: all 2400 existing rows identical outside latency, the five new columns = 0 in them, 0 invariant violations in 3240 rows, second run identical.

**S4, new orders** (all original orders were delivered in every run)

| Tier | New orders | Delivered: static-only / cold / FleetSync / full | Service rate: static-only / FleetSync / full | Travel, FleetSync vs cold | Modified routes, cold / FleetSync | Sequence disruption, cold / FleetSync | Median latency ms, cold / FleetSync |
|---|---|---|---|---|---|---|---|
| A | 40 | 0 / 28 / 28 / 28 | 88.2% / 96.5% / 96.5% | +0.6% | 33.3% / 24.6% | 4.30% / 0.00% | 1.39 / 0.31 |
| B | 80 | 0 / 66 / 67 / 67 | 90.9% / 98.5% / 98.5% | +1.4% | 29.9% / 17.4% | 4.24% / 0.00% | 5.59 / 1.05 |
| C | 180 | 0 / 104 / 101 / 160 | 90.9% / 96.0% / 99.0% | +1.0% | 15.9% / 6.9% | 3.32% / 0.00% | 19.69 / 2.80 |

- Cold and FleetSync delivered the same number in 57 of 60 runs. FleetSync delivered one more in one run, cold one and two more in two runs.
- In tier C, `fleetsync_full` sent out one vehicle in each of the 11 seeds that have one parked. In those seeds the delivered new orders went from 40 to 99 of 99, for 8.6% more travel over the whole tier. It never delivered fewer orders than `fleetsync` in any scenario.

**S3, breakdown, tier C:** `fleetsync_full` recovered 50 of the 63 orders M9 had left behind (service rate 96.5% to 99.3%, travel +5.2%). Tiers A and B have no parked vehicle and are unchanged.

**S1 and S2:** `fleetsync_full` is identical to `fleetsync_reassign`, as expected. The same holds in S6.

Latency is wall clock and depends on the machine.

**What still limits the service rate.** Under the product policies these orders stayed unassigned:

| Scenario | Tier | Left unassigned | A vehicle had room, but was already home or on its last road | No vehicle had room |
|---|---|---|---|---|
| S4 | A | 12 | 5 | 7 |
| S4 | B | 13 | 12 | 1 |
| S4 | C | 20 | 20 | 0 |
| S3 | A | 41 | 13 | 28 |
| S3 | B | 44 | 36 | 8 |
| S3 | C | 13 | 13 | 0 |

In 99 of these 143 cases the reason is not capacity but the rule that a vehicle returning home, or already home, is never sent out again (M8, Q3). Capacity here still counts everything the vehicle carried earlier; a vehicle that reloads at the depot could take more. Allowing a second trip is a new design decision and not part of M10.

Known limit: when the last vehicle is home the simulation is over, so an order that arrives later is not accepted, even if a vehicle is parked.
