import { useState } from "react";
import { clock, duration, matches, orderName, status, type Model } from "./model";
import type { RouteChange } from "../../../packages/live";
import type { OrderStatusDto } from "../src/apiTypes";

export function VanIcon({ col }: { col: string }) {
  return (
    <span className="vanIcon" style={{ color: col }}>
      <svg
        aria-hidden
        width="25"
        height="24"
        viewBox="0 0 26 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      >
        <path d="M4 17H2V6H15V17H9M15 10H20L24 14V17H22M15 17H17" />
        <circle cx="6.5" cy="17" r="2.4" />
        <circle cx="19.5" cy="17" r="2.4" />
      </svg>
    </span>
  );
}
function phase(s: string) {
  return s === "Traveling" ? "En route" : s === "Waiting for time window" ? "Waiting" : s;
}
export function Fleet({
  m,
  query,
  setQuery,
  filter,
  setFilter,
  open,
  orders,
  activity,
  settings,
}: {
  m: Model;
  query: string;
  setQuery: (v: string) => void;
  filter: string;
  setFilter: (v: string) => void;
  open: (v: string) => void;
  orders: (status?: string) => void;
  activity: () => void;
  settings: () => void;
}) {
  const vans = m.view.vehicles
    .filter((v) => !filter || phase(v.phaseLabel) === filter)
    .filter((v) => {
      const stops = m.routeFor(v.vehicleId)?.stops ?? [];
      return matches(
        [
          m.name(v.vehicleId),
          v.vehicleId,
          ...stops.map((s) => s.orderId + " " + orderName(s.orderId) + " " + m.place(s.nodeId)),
        ].join(" "),
        query,
      );
    });
  const recent = m.activity.filter((e) => e.source !== "system" || e.type === "order.served").slice(0, 2);
  const active = m.state.status === "running";
  const total = m.view.orderCount - m.view.cancelledCount;
  return (
    <div className="fleet">
      <header className="intro">
        <button className="area" onClick={settings} aria-label="Network and run settings">
          {m.scenario.network === "greater-noida" ? "Greater Noida" : "Synthetic demo"} <span>⌄</span>
        </button>
        <p>
          {m.scenario.network === "greater-noida"
            ? "Pari Chowk & Knowledge Park II"
            : "Central Depot · Simulated streets"}
        </p>
        <div className="metrics">
          <div>
            <b>{m.active}</b> / {m.scenario.vehicles.length}
            <small>Active vans</small>
          </div>
          <button onClick={() => orders("Delivered")}>
            <b>{m.view.deliveredCount}</b> / {total}
            <small>Delivered</small>
          </button>
          <button onClick={() => orders("Unassigned")}>
            <b>{m.live.unassignedOrders.length}</b>
            <small>Unassigned</small>
          </button>
        </div>
        {m.scenario.network === "synthetic" && (
          <button className="link" onClick={settings}>
            Switch to Greater Noida
          </button>
        )}
      </header>
      <div className="fleetList">
        <div className="between">
          <h2>Fleet</h2>
          <select
            aria-label="Fleet status"
            className="compact"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          >
            <option value="">All statuses</option>
            {Array.from(
              new Set([...m.view.vehicles.map((v) => phase(v.phaseLabel)), filter].filter(Boolean)),
            ).map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </div>
        <input
          type="search"
          placeholder="Search vans or orders"
          aria-label="Search vans or orders"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {vans.map((v) => {
          const n = m.next(v.vehicleId);
          const stops =
            m
              .routeFor(v.vehicleId)
              ?.stops.filter(
                (o) => !m.state.orders.some((s) => s.orderId === o.orderId && s.status === "cancelled"),
              ) ?? [];
          const served = stops.filter((s) => v.servedOrderIds.includes(s.orderId)).length;
          const broken = m.live.brokenVehicleIds.includes(v.vehicleId);
          return (
            <button className="vehicle" key={v.vehicleId} onClick={() => open(v.vehicleId)}>
              <VanIcon col={m.color(v.vehicleId)} />
              <span className="grow">
                <b>{m.name(v.vehicleId)}</b>
                <small>
                  {broken
                    ? "Out of service"
                    : n
                      ? m.place(n.nodeId)
                      : v.currentEdgeId
                        ? "Returning to depot"
                        : m.scenario.depot.name}
                </small>
              </span>
              <span className={broken || v.phase === "blocked" ? "bad" : ""}>
                {active || m.view.isCompleted ? phase(v.phaseLabel) : "Ready"}
                <small>{!broken && stops.length ? served + "/" + stops.length + " stops" : ""}</small>
              </span>
              <span className="chevron">›</span>
            </button>
          );
        })}
        {!vans.length && <p className="py-4">No matching vehicles.</p>}
        {query && (
          <button className="link" onClick={() => orders()}>
            Search all orders
          </button>
        )}
      </div>
      <div className="recent">
        <div className="between">
          <h3>Recent activity</h3>
          <button className="link" onClick={activity}>
            View log
          </button>
        </div>
        {recent.length ? (
          recent.map((e) => (
            <button key={e.seq} onClick={activity} className="row">
              <span className="dot">{e.source === "operator" ? "•" : "✓"}</span>
              <span className="grow">
                {e.type === "order.served"
                  ? m.name(e.vehicleId!) + " delivered " + orderName(e.orderId!)
                  : e.source === "decision"
                    ? e.detail
                    : m.title(e)}
              </span>
              <small>{clock(e.simTime)}</small>
            </button>
          ))
        ) : (
          <p className="pt-3">No deliveries or disruptions yet.</p>
        )}
      </div>
    </div>
  );
}
export function Vehicle({ m, id, open }: { m: Model; id: string; open: (id: string) => void }) {
  const v = m.view.vehicles.find((x) => x.vehicleId === id)!;
  const r = m.routeFor(id),
    n = m.next(id),
    broken = m.live.brokenVehicleIds.includes(id);
  const raw = m.state.vehicles.find((v) => v.vehicleId === id);
  let eta: number | undefined;
  if (raw && r && raw.phase === "traveling" && raw.currentEdgeId && n) {
    const l = r.legs[raw.legIndex];
    if (l?.arrivalOrderId === n.orderId) {
      const offset =
        raw.completedEdgeIds.length -
        r.legs.slice(0, raw.legIndex).reduce((a, b) => a + b.edgeIds.length, 0);
      const times = l.edgeIds
        .slice(offset + 1)
        .map((key) => m.live.roads.find((e) => e.id === key)?.currentWeight);
      if (
        l.edgeIds[offset] === raw.currentEdgeId &&
        times.every((x) => x != null) &&
        raw.edgeDuration != null
      )
        eta = raw.edgeDuration - raw.edgeElapsed + times.reduce<number>((s, t) => s + (t ?? 0), 0);
    }
  }
  return (
    <div className="panelContent">
      <div className="row">
        <VanIcon col={m.color(id)} />
        <div className="grow">
          <h1>{m.name(id)}</h1>
          <small>{r ? "Trip " + r.trip + " · Route v" + r.version : "At depot"}</small>
        </div>
        <span className={"tag " + (broken ? "warn" : "")}>{phase(v.phaseLabel)}</span>
      </div>
      <hr />
      <section>
        <h4>{n ? "Next stop" : "Position"}</h4>
        <h2>{n ? m.place(n.nodeId) : broken ? "Out of service" : v.locationLabel}</h2>
        {n && (
          <p>
            {orderName(n.orderId)} · {n.demand} units
          </p>
        )}
        {eta != null && (
          <div className="notice between mt-4">
            Time to arrival <strong>{duration(eta)}</strong>
          </div>
        )}
      </section>
      {r && !broken && (
        <section>
          <h2>Stops</h2>
          {r.stops.map((st) => {
            const o = m.state.orders.find((x) => x.orderId === st.orderId)!;
            return (
              <button key={st.orderId} className="row stoprow" onClick={() => open(o.orderId)}>
                <span className={"num " + (o.delivered ? "served" : o === n ? "next" : "")}>
                  {o.delivered ? "✓" : o.sequenceNo}
                </span>
                <span>
                  <b>{m.place(st.nodeId)}</b>
                  <small>
                    {orderName(o.orderId)} ·{" "}
                    {o.delivered ? "Delivered " + clock(o.deliveredAtSimTime!) : status(o, m.state)}
                  </small>
                </span>
              </button>
            );
          })}
          <div className="row stoprow">
            <span className="num">D</span>Return to depot
          </div>
        </section>
      )}
      <small>
        {v.locationLabel} · {duration(v.totalTravelTime)} travelled
      </small>
    </div>
  );
}
export function Activity({ m, view }: { m: Model; view: () => void }) {
  const [all, setAll] = useState(false);
  const latest = m.frame.impact?.seq;
  return (
    <div className="panelContent">
      <div className="between">
        <h1>Activity</h1>
        <button className="link" onClick={() => setAll(!all)}>
          {all ? "Highlights" : "All events"}
        </button>
      </div>
      <div className="notice between">
        <div>
          <small>On time</small>
          <b>{m.onTime}</b>
        </div>
        <div>
          <small>Current trips</small>
          <b>
            {m.scenario.network === "greater-noida" ? (m.metres / 1000).toFixed(2) + " km" : "Synthetic"}
          </b>
        </div>
        <div>
          <small>Active</small>
          <b>{m.active}</b>
        </div>
      </div>
      {m.frame.impact && (
        <button onClick={view} className="btn">
          {m.frame.impact.changes[0]?.mode ?? "Latest decision"} · View result
        </button>
      )}
      <section className="log">
        {(all ? [...m.events].reverse() : m.activity).map((e) => (
          <article key={e.seq}>
            <div className="row">
              <b>{clock(e.simTime)}</b>
              <span className={"tag " + (e.source === "operator" ? "amber" : "")}>
                {e.source === "operator" ? "Dispatcher" : e.source === "decision" ? "Engine" : "System"}
              </span>
            </div>
            <h3>{m.title(e)}</h3>
            <p>{m.detail(e)}</p>
            {e.seq === latest && (
              <button className="link" onClick={view}>
                Review response
              </button>
            )}
          </article>
        ))}
        {m.events.length === 0 && <p>No events yet.</p>}
      </section>
    </div>
  );
}
export function Impact({
  m,
  change,
  pick,
  activity,
}: {
  m: Model;
  change?: RouteChange;
  pick: (id: string) => void;
  activity: () => void;
}) {
  const info = m.frame.impact;
  if (!info) return <p>There are no commands in this run.</p>;
  const event = m.events[info.seq]!,
    leg = change?.leg;
  const decision = m.events.slice(info.seq).find((e) => e.source === "decision");
  const now = leg?.orderId && m.state.orders.find((o) => o.orderId === leg.orderId);
  const delta = leg ? Math.round((leg.current - leg.previous) * 60) / 60 : 0;
  const edge = event.edgeId && m.edges.get(event.edgeId);
  const reverse = edge
    ? m.scenario.edges.filter((r) => r.toNodeId === edge.fromNodeId && r.fromNodeId === edge.toNodeId)
    : [];
  return (
    <div className="panelContent">
      <section>
        <span className="tag">{change?.mode ?? "Dispatch decision"}</span>
        <h1 className="mt-4">
          {change
            ? m.name(change.vehicleId) +
              (leg && leg.oldEdges.join(",") !== leg.newEdges.join(",") ? " rerouted" : " updated")
            : m.title(event)}
        </h1>
        <p>
          {clock(event.simTime)} · {m.title(event)} · {m.detail(event)}
        </p>
      </section>
      {info.changes.length > 1 && (
        <label>
          Changed route
          <select value={change?.vehicleId} onChange={(e) => pick(e.target.value)}>
            {info.changes.map((c) => (
              <option key={c.vehicleId} value={c.vehicleId}>
                {m.name(c.vehicleId)}
              </option>
            ))}
          </select>
        </label>
      )}
      {leg && (
        <>
          <hr />
          <section>
            <h4>Affected leg</h4>
            <h2>{now ? m.place(now.nodeId) : "Depot"}</h2>
            <div className="stat">
              Previous travel time<b>{duration(leg.previous)}</b>
            </div>
            <div className="stat">
              New travel time<b>{duration(leg.current)}</b>
            </div>
            <div className="stat">
              Time change
              <b className={delta > 0 ? "delay" : ""}>
                {delta > 0 ? "+" : delta < 0 ? "−" : ""}
                {duration(delta)}
              </b>
            </div>
          </section>
        </>
      )}
      <div>
        {change?.sameStops && <p className="check">Stop sequence unchanged</p>}
        {event.type === "road_closed" &&
          reverse.length > 0 &&
          reverse.every((back) => m.live.roads.find((r) => r.id === back.id)?.status === "open") && (
            <p className="check">Reverse direction open</p>
          )}
        {change && (
          <small>
            Trip {change.trip} · Route v{change.from} → v{change.to}
          </small>
        )}
      </div>
      {decision && <p className="notice">{decision.detail}</p>}
      <button className="btn primary" onClick={activity}>
        View activity
      </button>
    </div>
  );
}
export function Orders({
  m,
  open,
  query,
  setQuery,
  filter,
  setFilter,
}: {
  m: Model;
  open: (id: string) => void;
  query: string;
  setQuery: (q: string) => void;
  filter: string;
  setFilter: (s: string) => void;
}) {
  const rows = m.state.orders;
  const visible = rows.filter(
    (o) =>
      (!filter || status(o, m.state) === filter) &&
      matches(
        [o.orderId, orderName(o.orderId), m.place(o.nodeId), m.name(m.vanFor(o) ?? "")].join(" "),
        query,
      ),
  );
  return (
    <section className="orders">
      <div className="between">
        <div>
          <h1>Orders</h1>
          <p>
            {rows.length} orders · {m.view.deliveredCount} delivered · {m.view.cancelledCount} cancelled
          </p>
        </div>
        <input
          type="search"
          placeholder="Search by order, stop or van"
          aria-label="Search orders"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <div className="tabs">
        {["", "Unassigned", "Unreachable", "Delivered", "Cancelled"].map((f) => (
          <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {f || "All orders"} {rows.filter((o) => !f || status(o, m.state) === f).length}
          </button>
        ))}
      </div>
      <table>
        <thead>
          <tr>
            {["Order", "Destination", "Vehicle", "Stop", "Window", "Status"].map((l) => (
              <th key={l}>{l}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visible.map((o) => {
            const who = m.vanFor(o),
              s = status(o, m.state);
            return (
              <tr key={o.orderId} onClick={() => open(o.orderId)}>
                <td>
                  <button className="link">{orderName(o.orderId)}</button>
                </td>
                <td>{m.place(o.nodeId)}</td>
                <td>{who ? <b style={{ color: m.color(who) }}>{m.name(who)}</b> : "—"}</td>
                <td>{o.sequenceNo ?? "—"}</td>
                <td>{o.window ? clock(o.window.earliest) + " – " + clock(o.window.latest) : "—"}</td>
                <td>
                  <span className={"tag " + (s === "Delivered" ? "ok" : s === "Unreachable" ? "warn" : "")}>
                    {s}
                  </span>
                  {m.live.noDepotPathOrderIds.includes(o.orderId) && <small>No depot path</small>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {!visible.length && <p className="py-6">No orders match this filter.</p>}
    </section>
  );
}
export function Order({
  m,
  o,
  van,
  cancel,
  enabled,
  review,
}: {
  m: Model;
  o: OrderStatusDto;
  van: (id: string) => void;
  cancel: () => void;
  enabled: boolean;
  review: () => void;
}) {
  const who = m.vanFor(o);
  return (
    <div className="panelContent">
      <section>
        <h1>{orderName(o.orderId)}</h1>
        <p>
          {m.place(o.nodeId)} · {o.demand} units
        </p>
      </section>
      <div>
        <div className="stat">
          Status <b>{status(o, m.state)}</b>
        </div>
        <div className="stat">
          Stop <b>{o.nodeId}</b>
        </div>
        {o.window && (
          <div className="stat">
            Window{" "}
            <b>
              {clock(o.window.earliest)} – {clock(o.window.latest)}
            </b>
          </div>
        )}
        {o.deliveredAtSimTime != null && (
          <div className="stat">
            Delivered <b>{clock(o.deliveredAtSimTime)}</b>
          </div>
        )}
        {o.late != null && (
          <div className="stat">
            Timing <b>{o.late > 0 ? duration(o.late) + " late" : "On time"}</b>
          </div>
        )}
      </div>
      {m.live.noDepotPathOrderIds.includes(o.orderId) && (
        <p role="status" className="alert">
          No open round trip from the depot. This order is unassigned.
        </p>
      )}
      {who && (
        <button className="btn primary" onClick={() => van(who)}>
          View {m.name(who)}
        </button>
      )}
      {m.frame.impact?.changes.some((c) => c.leg?.orderId === o.orderId) && (
        <button className="btn" onClick={review}>
          Review route change
        </button>
      )}
      {!o.delivered && !o.inService && o.status !== "cancelled" && (
        <button disabled={!enabled} className="btn" onClick={cancel}>
          Cancel order
        </button>
      )}
    </div>
  );
}
