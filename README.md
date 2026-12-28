# FleetSync

Real-Time Dynamic Vehicle Routing and Dispatch Simulation

## Live dispatch demo (M15)

From the repository root with Node 24 and npm, run:

```powershell
npm ci
npm run build
npm run start --workspace=apps/server
```

Open http://localhost:4000 in two tabs. Both control the same in-memory run.
Click **Start** and **Play** in one, then **Pause** in the other. The server
advances one simulated minute every 600 ms, even with every tab closed.
Reloading reads the current run. Reset or a server restart clears it for everyone.
The header shows **Live** when subscribed, **Polling** during HTTP fallback,
or **Offline** if the server is unavailable. Offline controls wait for a refresh.
Build again after changing the web sources. Run `npm test` after building.

### Try Greater Noida

1. Click **Switch to Greater Noida**, then **Start**. The clock is paused at
   minute zero. The roads come from OpenStreetMap. The depot, orders, speeds
   and windows are simulated.
2. Choose **Close road**, select **N183 → N066** and click **Apply event**.
   The white arrow previews the direction. Van 1 keeps its current D → N183
   segment and takes a detour. Its route goes from revision 1 to 2.
   The reverse direction stays open.
3. Click **Play**. Try a breakdown, return to service, travel time change,
   new order, cancellation or road reopening. A second tab shares the same run.
4. **Reset** retains the selected network. **Switch to synthetic demo** starts
   a fresh session for all tabs. A server restart restores the synthetic demo.

The import covers a small area around Pari Chowk and Knowledge Park II.
Road data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright),
ODbL 1.0. See [offline import and model assumptions](tools/osm/README.md).
The checked-in graph requires no Python, map tiles or routing service at runtime.

### Try a disruption on the synthetic network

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

The server entry point selects `SimulationService.dashboard()` and enables
`liveUpdates`. The default server factory still offers the original HTTP-only
demo. The following paths are relative to `/api/simulation`.

- `GET /scenario` returns the initial plan even after road changes.
- `GET /state` includes current orders, vehicles and a live `dispatch` section.
  Routes describe the latest committed trip, including completed legs. A broken
  van keeps its frozen geometry. Read assignment from the orders. Unreachable
  orders released for reassignment are in the unassigned pool. Its
  `noDepotPathOrderIds` subset lacks an open depot round trip.
- `GET /events?sinceSeq=0` reads operator commands, system events and decisions.
  Use the returned `nextSeq` for the next request. Reset restarts the cursor at 0.
- `POST /start` starts paused at minute zero. `POST /advance` with `{"delta":1}`
  steps while paused. `POST /reset` with `{}` replaces the run and stops
  playback. The product demo also accepts `{"network":"greater-noida"}`
  or `{"network":"synthetic"}` on reset. Other network IDs return 400
  without replacing the run. The scenario identifies the selected network.
  `POST /close` ends an idle run when `dispatch.canClose` is true.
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

### Shared playback and updates

Read `playback.run_id`, `revision` and `playing` from `GET /api/simulation/state`.
Send the run ID as `X-FleetSync-Run` on writes to the original paths.
Without that header they target whichever run is current. A stale ID returns 409.

Under `/api/simulations/:id`, `POST /start` starts **and plays**. Use
`POST /pause`, `POST /resume` and `POST /events` for controls. `GET /state`
returns the full scenario, state and timeline. `GET /routes` and `GET /metrics`
return the current routes and delivery statistics. Playback stops when no
automatic work remains. Scheduled dispatch checks still run.

The browser sends commands over HTTP. It subscribes through Socket.IO with
`join_simulation { run_id }`. A join or reset delivers a full snapshot through
`simulation.status_changed`. New decisions and events arrive through
`event.logged`. Position updates use 250 ms batches. Other subscribers can
also listen for `route.updated`, `optimization.completed` and `metrics.updated`.
The dashboard ignores repeated revisions and requests a snapshot if an event
is missing. During a socket outage it checks the server every 1.5 seconds.
