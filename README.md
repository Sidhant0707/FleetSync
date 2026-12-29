# FleetSync

Real-Time Dynamic Vehicle Routing and Dispatch Simulation

## Dispatcher workspace (M17)

Use Node 24 and npm from the repository root. The server listens on loopback.
Both dashboards share one clock. Vehicle movement and deliveries are simulated.

### Saved runs and sign-in

Use a dedicated, empty PostgreSQL database. PostgreSQL 17 was tested. The
connection URL must include the database name and URL-encoded credentials.
If PostgreSQL is already running, set `$env:DATABASE_URL` in PowerShell to its
connection URL. For a fresh local database with Docker Desktop you can instead run

```powershell
$dbPass = node -p "require('node:crypto').randomBytes(24).toString('hex')"
docker run --name fleetsync-pg17 -e POSTGRES_USER=fleetsync -e "POSTGRES_PASSWORD=$dbPass" -e POSTGRES_DB=fleetsync -p 127.0.0.1:5433:5432 -v fleetsync_pg17:/var/lib/postgresql/data -d postgres:17
$env:DATABASE_URL = "postgresql://fleetsync:${dbPass}@127.0.0.1:5433/fleetsync"
docker exec fleetsync-pg17 pg_isready -U fleetsync -d fleetsync
```

Wait until PostgreSQL accepts connections. Run setup once. Store the printed
password immediately. The default email is `dispatcher@fleetsync.local`.
Set `$env:DISPATCHER_EMAIL` before setup to use another address. The setup
script writes the connection URL, salted password hash and a random session
secret to the ignored `apps/server/.env` and refuses to overwrite it. Keep
that file private. Environment variables take precedence over the file.

```powershell
npm ci
npm run setup:dispatcher --workspace=apps/server
Remove-Item Env:DATABASE_URL
npm run db:deploy --workspace=apps/server
npm run typecheck
npm run build
npm run start --workspace=apps/server
```

On later starts, start PostgreSQL first (for Docker, `docker start fleetsync-pg17`)
and run the last command. Rebuild after source changes. Open
[localhost:4000](http://localhost:4000) using that exact host. Sign in and
choose **Runs → New run**. Choose a network and name. Switch to another run,
then find the first by name and choose **Open**. All tabs switch together.
Reset and network changes also archive the current run. Reopened runs stay
paused until resumed. Finished runs remain available for review.

Express serves the Next.js static export, the classic dashboard, Auth.js
credentials endpoints, REST and Socket.IO. One dispatcher account owns all
runs. Signing out revokes the current session and disconnects its sockets.
Sessions expire after eight hours and are invalidated by a server restart.
Use one server process per database. On configuration, migration or recovery
errors, the protected workspace fails to start. Do not expose this local setup
as a public service.

The runtime saves manual changes, route revisions, automatic stops, switches
and quiet playback every five simulated minutes. A sudden crash can lose up
to four quiet automatic steps. A graceful stop flushes pending steps. On
restart, FleetSync verifies the stored command history by replaying it against
the same scenario and checking the resulting state, timeline and latest
comparison. Incompatible runs fail verification. A failed update pauses
playback at the previous state. A failed switch keeps the current run active.

Run the tests **after building**. To include the database test, set
`$env:FLEETSYNC_TEST_DATABASE_URL` to a dedicated test connection URL with
schema creation privileges. The test creates and drops its own random schema.
It is skipped when the variable is absent.

```powershell
npm test --workspace=apps/server -- --maxWorkers=1 --testTimeout=120000
npm test --workspace=apps/web
```

### Benchmark reports (M18)

For an existing M17 workspace, stop the app, keep the server `.env` and
PostgreSQL volume, and start the database. From the repository root run

```bash
npm ci
npm run db:deploy --workspace=apps/server
npm run typecheck
npm run build
npm run start --workspace=apps/server
```

Sign in, open **Reports**, select **Tier A** and **1 seed**, then choose
**Run benchmark**. This runs 20 controlled synthetic scenarios with four
strategies. Each strategy sees the same instances and events. To compare
the current product, choose **All 8 strategies**. Switch between Quality,
Latency and Repairs, filter by scenario or export the full per-run CSV.
Select a saved report to reopen it. Refresh loads the newest job.

- The original four are naive, static only, cold replan and FleetSync
  original (`fleetsync`). The other four add reassignment, reserve
  dispatch, multiple trips and FleetSync current (`fleetsync_timed`).
  Only the last uses the current product policies.
- Delivery is the total delivered divided by all non-cancelled orders.
  Travel and lateness are fleet totals averaged across runs. Weighted
  cost is secondary. The repair share uses the CLI's per-run count of
  affecting events less fallbacks, bounded below by zero, divided after
  pooling by the number of affecting events.
- Median and p95 use individual event timings measured by the worker.
  These vary with the machine and load. The CSV retains the CLI's per-run
  mean and maximum. It cannot reconstruct the pooled percentiles. N/A
  indicates an inapplicable measure or a missing denominator or sample.

Reports require the authenticated workspace. Send a same-origin JSON
`POST /api/benchmarks` with `{"tier":"A","seedCount":5,"advanced":false}`.
Tier A, B or C is required. Seed count defaults to 5 and accepts 1–20.
The seeds start at 1. The optional advanced flag enables all eight strategies.
A successful request returns 202 with a job ID. A competing request returns
409. Use `GET /api/benchmarks/:id/report` for job progress, history and
completed results. Use `latest` for the newest job or an empty history.

One separate worker runs at a time with a one-hour limit. Its inputs are
independent of the dispatch workspace. It leaves the existing benchmark
CLI and its files untouched. PostgreSQL stores the configuration, status
and complete output separately from saved simulations. A failed worker
leaves a failed job. After a server restart an unfinished job is marked
interrupted. Start a new benchmark to retry either case. Only completed
jobs have a report.

### In-memory demo

With no server `.env` and no dispatcher or database settings, the following
commands start the original local demo without authentication or persistence.
Restarting clears this demo. Only the protected workspace exposes saved runs.

```powershell
npm ci
npm run build
npm run start --workspace=apps/server
```

Open http://localhost:4000 in two tabs. The default network is synthetic.

### Reproduce a local repair

1. Open **•••** (Run controls) and choose **Switch to Greater Noida**. Click
   **Start**. The simulation starts paused at zero.
2. In **•••**, set **Minutes** to 6 and click **Advance**. Select **Dispatch**
   and **Van 2**. Its next stop is near Kailash Hospital.
3. Choose **+ Add event → Close road**. Search for `N046-H`, select the result
   and check the direction. Click **Close direction**. Van 2 keeps its stops
   and takes a detour. Leg time goes from 2m 03s to 3m 09s. H → N046 stays open.
4. In the second tab, open **Activity** and review the latest decision.
   Reload and check the comparison again. The optional `impact` field on a live
   frame records the latest operator event sequence and route revisions. When
   one leg changes with the same stops it includes both paths and durations.
   The next operator event replaces that comparison. Reset clears it.
5. Use **Resume** and **Pause** across the tabs. One simulated minute takes
   600 ms. Playback can continue with every tab closed. **Finish run** becomes
   available when the engine can close the run. Reset keeps the network.
   Changing networks starts a new run for everyone.

Click or tap a road while running to preview an event. Select the direction and
exact segment before submitting. The event menu also supports reopening roads,
changing travel times, breakdowns, returns to service, new orders and cancellations.
Open **Orders** to filter by status, search, or locate an order. On small screens
use **Expand panel** to read details and **Show map** to return.

MapLibre draws local data. Without WebGL the dashboard draws the routable network
in 2D with the same road selection, pan, zoom and fit controls. No tile server or
API key is needed. The connection state is in **•••**. HTTP polling takes over
when a socket is unavailable. When disconnected, controls wait for resync.

### Classic dashboard (M15)

Visit http://localhost:4000/index.html to use the original controls on the same
run. The following examples use the classic button labels.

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
   a fresh session for all tabs. The unconfigured demo resets to synthetic on restart.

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
In the in-memory demo, a missing header targets the current run. A stale ID returns 409.

In protected mode, include the dispatcher session cookie, the configured Origin
and a JSON body on writes. Use the active `run_id` header on unscoped writes,
including creation and opening. A missing or stale activation returns 409.
Each activation gets a fresh ID, even after reopening the same saved run.
Use a stable event `id` to identify a retry. A duplicate event returns 409.

- `GET /api/simulations` lists saved runs and the active saved ID.
- `POST /api/simulations` accepts `{"name":"Morning","network":"greater-noida"}`.
  The other network is `synthetic`. This creates a run ready to start.
- `POST /api/simulations/:savedId/open` with `{}` opens a saved run by its
  permanent ID. Both switching endpoints return the new live frame.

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
