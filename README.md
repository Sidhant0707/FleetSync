# FleetSync

Real-Time Dynamic Vehicle Routing and Dispatch Simulation

## Live dispatch demo (M13)

From the repository root with Node 24 and npm, run:

```powershell
npm ci
npm run build
npm run start --workspace=apps/server
```

Open http://localhost:4000 in one tab. The server holds one simulation in memory.
The browser sends one-minute advances every 600 ms while playing. Pause stops
that timer. Reloading reads the current run. Reset or a server restart clears it.
Build again after changing the web sources. Run `npm test` after building.

### Try a disruption

1. Click **Start**. The three active vans leave D. Van 4 is in reserve.
2. Close **A → B** at t=0. Van 1 finishes D → A, changes its stop order to
   o1 → o3 → o2, and approaches B via C. B → A stays open. Check the latest
   decision, the updated route version and the dashed closure on the map.
3. Click **Play**. With no further changes, o2 arrives three minutes late and
   is served at t=16. Playback pauses when there is no automatic work left.
4. Add an order at A for two units with a window of 40–41 minutes. Play again.
   Watch the next trip leave at t=36. **Finish run** closes the idle run.
5. Reset and start again to try a breakdown, return to service or cancellation.
   A repair estimate may reserve orders. Only **Return vehicle** repairs a van.
   If all remaining vans are blocked, reopen a road or step manually.

### HTTP contract

All paths below start with `/api/simulation`. The server entry point selects
`SimulationService.live()`. The default service constructor keeps the original
two-vehicle demo. There is no database or background clock.

- `GET /scenario` returns the initial plan even after road changes.
- `GET /state` includes current orders, vehicles and a live `dispatch` section.
  Routes describe the latest committed trip, including completed legs. A broken
  van keeps its frozen geometry. Read assignment from the orders. Unreachable
  orders released for reassignment are in the unassigned pool. Its
  `noDepotPathOrderIds` subset lacks an open depot round trip.
- `GET /events?sinceSeq=0` reads operator commands, system events and decisions.
  Use the returned `nextSeq` for the next request. Reset restarts the cursor at 0.
- `POST /start`, `POST /advance` with `{"delta":1}`, and `POST /reset` keep their
  existing roles. `POST /close` ends an idle run when `dispatch.canClose` is true.
  It can leave unresolved orders, which remain visible.
- `POST /events` applies a JSON command at the current simulated minute. An
  optional unique `id` prevents duplicates. If supplied, `effectiveTime` must
  equal the current time. Success includes the event, applied or no-op status,
  repair report, delayed returns, state and event delta. Invalid input returns
  400 and lifecycle or state conflicts return 409.

| Example command | Effect |
| --- | --- |
| `{"type":"road_closed","edgeId":"A-B"}` | Close one direction |
| `{"type":"road_reopened","edgeId":"A-B"}` | Reopen at base travel time |
| `{"type":"travel_time_changed","edgeId":"A-B","multiplier":2}` | Set a multiple of base time |
| `{"type":"vehicle_broken_down","vehicleId":"v1","expectedRepairDuration":4}` | Stop a van, optionally estimate its downtime |
| `{"type":"vehicle_available","vehicleId":"v1"}` | Return a van to service where it stopped |
| `{"type":"order_created","orderId":"o10","nodeId":"A","demand":2,"window":{"earliest":40,"latest":41}}` | Add an order, optionally with a soft window |
| `{"type":"order_cancelled","orderId":"o3"}` | Cancel an order before service begins |
