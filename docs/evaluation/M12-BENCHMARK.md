# Phase 3 Milestone 12: time windows, lateness and the maximum route time

Status: done. Decisions, plan and prediction were written before the benchmark run,
results and checks after it.

## What was missing

The frozen design has two time rules that were not implemented:

- **Soft time windows.** An order may have a window `[e, l]`. A vehicle that
  arrives before `e` waits at the stop until `e`. Between `e` and `l` it is on
  time. After `l` it is late, and lateness costs in proportion to the minutes.
  A window never makes a plan infeasible.
- **Maximum route duration `T_max`** (default 8 simulated hours), a hard limit.

One feature is new, not part of the frozen design: a breakdown may say how long
the repair is expected to take. M11 showed why: after a quick repair, waiting
for the vehicle was better than spreading its orders, and without a repair
waiting loses all of them.

Simulation time is in minutes, as in `BenchmarkCost`.

## Decisions

1. **Engine.** It waits and it measures; it does not plan. A vehicle that is
   early is in the new phase `waiting` and starts the service at `e`. Lateness
   is measured at the arrival, as the design says. The delivery record of an
   order with a window carries its arrival, waiting time and lateness.
2. **Waiting is not service.** A stop where a vehicle waits can still be
   cancelled, and the vehicle leaves at once. A stop in service cannot (M7).
3. **Planning cost = travel time + 2 x late minutes.** This is the headline
   objective with the policy weight of `BenchmarkCost`, so plans are made for
   what is measured. Waiting has no price of its own.
4. **`T_max` counts from departure to return**, waiting, service and a repair on
   the road included, and holds per trip. Every planner keeps it. When a
   disruption makes a route too long, the vehicle is re-planned: first a new
   order of its stops, then it gives stops back until it is home in time. Those
   orders are not unreachable, so they go to the unassigned pool under every
   policy. If even driving straight home takes too long, it drives home with
   the stops that lie on that way, and the overrun is not a violation.
5. **A late vehicle.** If an event hits the road ahead of a vehicle and it would
   now be late somewhere, its remaining stops are re-sequenced when this lowers
   the planning cost (the scoped 2-opt/Or-opt of mode C in the design). Vehicles
   the event does not touch are left alone.
6. **An order whose window opens later.** It goes to a vehicle on the road only
   if this keeps that vehicle out no longer than a separate trip would take.
   Otherwise it waits in the pool until a vehicle leaving the depot would arrive
   exactly at `e`. FleetSync wakes up at that moment by itself. So a vehicle sent
   out of the depot never waits at a stop.
7. **Late on the road, or another vehicle?** An insertion that causes lateness is
   compared with a separate trip from the depot (its travel, its lateness, and
   30 for a vehicle that was not used before). The cheaper one is taken. Without
   lateness nothing changes: vehicles on the road come first.
8. **Pool order.** Orders with a window go first, earliest `l` first, then the
   rest by ID as before.
9. **Static plan.** Clarke-Wright still ignores windows. A new option improves
   every route with 2-opt/Or-opt on the planning cost and keeps `T_max`. This
   also adds the improvement step that FR-4 asks for. It is off by default.
10. **Expected repair time** (`expectedRepairDuration` on a breakdown,
    optional). FleetSync compares two plans for the orders of the vehicle:
    start with all of them waiting for the repair and move single orders away
    while that is cheaper; or give away whatever can be given away. The cheaper
    one is taken. For this comparison an order without a window is due when the
    old plan would have delivered it, otherwise waiting would look free. The
    orders that wait are reserved for the vehicle. If it is not back at the
    expected time, the reservation ends and the orders are placed like any other.
11. **Policies.** `timeWindows: "plan" | "ignore"` (default "plan"; "ignore" is
    the M11 planner on orders with windows, as a reference), `latenessWeight`
    (default 2), `maxRouteDuration` (default: no limit).
    `PRODUCT_POLICIES` now sets 480 minutes.

Without windows, without a limit and without an estimate, every plan is the
same as in M11. This is checked by the gate below and by a random test.

## Benchmark plan

Fixed before the run. Tiers A, B, C and seeds 1 to 20, as always.

**Arms.** `fleetsync_multitrip` is pinned to its M11 meaning (no limit, windows
ignored, estimates ignored). New arm `fleetsync_timed`: the product policies.
Cold plans with the same time rules. Naive and static-only do not react.

**Scenarios.** The ten old ones stay as they are. New ones, appended:

| Scenario | Content |
|---|---|
| S3_known_short | the breakdown of S3_breakdown_return, repaired after 10% of the makespan, estimate correct |
| S3_known_return | the events of S3_breakdown_return, estimate correct (25%) |
| S3_known_long | repaired after 60% of the makespan, estimate correct |
| S3_known_wrong | estimate 25%, really repaired after 60% |
| S7_windows | windows, no disruption |
| S7_windows_retime | windows, events as in S2_retime |
| S7_windows_breakdown | windows, events as in S3_breakdown |
| S7_windows_new_orders | windows, events as in S4_new_orders, new orders with windows |
| S8_limit_retime | tight `T_max`, events as in S2_retime |
| S8_limit_new_orders | tight `T_max`, events as in S4_new_orders |

**Windows.** Every second order (in ID order) gets one. Its centre is the time
at which the plain static plan would serve the order, moved by a random amount
of up to 15% of the makespan either way. Its width is 20% of the makespan. New
orders get a window that opens 10% to 30% of the makespan after they arrive,
with the same width. All strategies but naive start from the same static plan,
improved with decision 9.

**Tight limit.** `T_max` is the longest route of the undisturbed plan plus 5%.
In all other scenarios it is 480.

**Measures.** Late orders, late minutes, delivered orders, travel time, orders
delivered on time as a share of all orders with a window, minutes over the
limit, mean delivery time, `BenchmarkCost` (now with its lateness term).

**Gate.** All 4200 rows of M11 must be identical in every non-latency column.
No invariant violation. A second run must be identical.

## Prediction

- On the ten old scenarios `fleetsync_timed` gives the same rows as
  `fleetsync_multitrip`: there is no window and no estimate, and 480 minutes is
  far more than any route takes.
- S7: `fleetsync_timed` has clearly fewer late minutes than
  `fleetsync_multitrip`, for somewhat more travel. Without a disruption both
  equal static-only. After retimes the difference is small, because one vehicle
  re-sequences only a few stops. Cold has the fewest late minutes after retimes,
  because it re-plans every vehicle.
- S3 with an estimate: after a short repair nearly all orders wait, with less
  travel than `fleetsync_multitrip`. After a long one most orders move and the
  arms are close. With a wrong estimate `fleetsync_timed` is worse than
  `fleetsync_multitrip`: later deliveries, not fewer.
- S8: `fleetsync_timed` never goes over the limit when it can be avoided.
  `fleetsync_multitrip` does in some runs. The price is more travel, and in a
  few runs an order that is not delivered.

## Results (2026-12-27)

Data: `results-2026-12-27-m12.csv` and `.md`, 9600 runs (20 scenarios, 3 tiers,
20 seeds, 8 arms).

**Gate: passed.** The 4200 rows of M11 are identical in every non-latency
column. No invariant violation in 9600 runs. The second run is identical. On the
ten old scenarios `fleetsync_timed` equals `fleetsync_multitrip` in all 600 rows.

The tables compare `fleetsync_timed` (timed) with `fleetsync_multitrip` (M11).
Three numbers are tiers A / B / C. Both arms delivered every order in every new
scenario.

### Time windows

| Scenario | Late minutes per run, M11 | timed | Change | Travel |
|---|---|---|---|---|
| S7_windows_retime | 12.0 / 14.3 / 43.5 | 9.5 / 10.2 / 41.1 | -21 / -29 / -6 % | -0.1 / +0.4 / -0.1 % |
| S7_windows_breakdown | 40.8 / 113.3 / 156.0 | 37.0 / 68.3 / 66.8 | -9 / -40 / -57 % | +1.4 / -1.3 / -0.6 % |
| S7_windows_new_orders | 20.4 / 87.8 / 340.6 | 16.5 / 33.4 / 152.8 | -19 / -62 / -55 % | +0.7 / 0.0 / +1.5 % |

By seed, over all tiers, the lateness was lower / the same / higher in 21 / 37 /
2 runs (retime), 43 / 14 / 3 (breakdown) and 42 / 18 / 0 (new orders). Without a
disruption (S7_windows) all arms but naive are the same.

Cold has fewer late minutes in some cells (breakdown A and B, new orders A and
C, retime C). In the breakdown and new-order scenarios it does not deliver every
order, and an order that is not delivered is not counted as late: it misses 41 /
43 / 65 orders after a breakdown and 12 / 4 / 74 with new orders.

### Known repair time

| Scenario | Orders that waited | Travel against M11 | Mean delivery time against M11 |
|---|---|---|---|
| S3_known_short (10 %) | 80 of 83 / 117 of 124 / 143 of 158 | -17.1 / -18.3 / -14.4 % | -4.0 / -4.1 / -2.9 min |
| S3_known_return (25 %) | 64 / 95 / 102 | -12.1 / -15.2 / -11.8 % | -2.6 / -2.2 / -1.4 min |
| S3_known_long (60 %) | 50 / 50 / 7 | -11.4 / -9.7 / -1.5 % | -0.7 / +0.3 / 0.0 min |
| S3_known_wrong (said 25 %, took 60 %) | 64 / 99 / 111 | -0.6 / -0.3 / +0.8 % | -0.5 / +0.7 / +0.7 min |

After a short repair the travel is almost that of a run without a breakdown
(static-only, +0.3 / +0.1 / +0.2 %), and the orders arrive slightly earlier. This
removes the weakness that M11 reported. A wrong estimate costs little: the
reservation ends at the expected time, and the orders are then given away.

### Maximum route time

| Scenario | Trips over the limit, M11 | Minutes over it | timed | Travel |
|---|---|---|---|---|
| S8_limit_retime | 24 / 10 / 8 | 176 / 55 / 36 | 0 / 0 / 0 | +14.4 / +0.7 / +0.4 % |
| S8_limit_new_orders | 11 / 15 / 22 | 91 / 263 / 812 | 0 / 0 / 0 | +1.9 / 0.0 / +0.9 % |

Orders that no longer fit into a trip leave with a later one. Cold keeps the
limit too, but has no next trips and leaves 23 / 6 / 1 and 22 / 22 / 91 orders
undelivered.

### Prediction and result

- Right: no change on the old scenarios; clearly less lateness after a breakdown
  and with new orders; a small effect after retimes; nearly all orders wait for a
  short repair; the limit is never missed.
- Wrong: I expected less lateness to cost travel. It costs almost none (between
  -1.3 and +1.5 %).
- Wrong: cold does not always have the fewest late minutes after retimes. In
  tier A it ties, in tier B `fleetsync_timed` has slightly fewer (10.2 against
  10.7).
- Wrong for tiers A and B: after a long repair I expected most orders to move. 50
  of 83 and 50 of 124 still wait, and that is cheaper.
- Too pessimistic: with a wrong estimate the travel is the same and the
  deliveries are at most 0.7 minutes later on average. No order was lost to the
  route limit.

### Limits of this evaluation

- Windows are generated around the plan, so they can be met without a disruption.
  Windows that contradict each other would show more lateness for every arm.
- The weight of one late minute (2) is a policy, not a measured value.
- A window that is known hours ahead is not used to keep a vehicle free for it.
- `T_max` holds per trip. There is no limit on a driver's whole day.
- Deciding about a repair takes about four times as long as handling a breakdown
  did in M11 (roughly 20 ms instead of 5 ms), because many placements are compared.

## Checks

- Tests: 1037 server (52 files), 13 web. Existing tests changed only where M12
  changes the rule on purpose: windows are accepted now, and the product policies
  have a route limit.
- Hand-computed cases for the engine, every planner and the orchestrator; plans
  without windows, limit and estimate are the same as in M11 in random streams.
- About 13,500 random event streams with windows, limits and estimates. After
  every half minute: all invariants, exact predictions, no reserved order touched,
  no due order left while a vehicle could take it. They found one bug, now fixed:
  a run did not end if the last waiting order left with a vehicle that came home
  at that very moment.
- 120 deliberate bugs in the new code: the tests catch 114. The other 6 cannot
  change a result.
