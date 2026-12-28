import { useState } from "react";
import { commandPayload } from "../src/dispatchControls";
import { streetName } from "../src/streets";
import {
  commands,
  isRoad,
  relatedRoads,
  roadsFor,
  orderName,
  duration,
  type Command,
  type Model,
} from "./model";
import { send, clearFailure } from "./store";

export function EventPanel({
  m,
  cmd,
  edge,
  choose,
  back,
  done,
  van,
  order,
  enabled,
  failure,
}: {
  m: Model;
  cmd: Command;
  edge: string;
  choose: (id: string) => void;
  back: () => void;
  done: () => void;
  van?: string;
  order?: string;
  enabled: boolean;
  failure: string;
}) {
  const [error, setError] = useState("");
  const { live, scenario, state } = m;
  const roads = isRoad(cmd) ? roadsFor(state, scenario, cmd) : [];
  const road = m.edges.get(edge);
  const available = roads.some((r) => r.id === edge);
  const directions = road ? relatedRoads(scenario.edges, road) : [];
  const vans = scenario.vehicles.filter(
    (v) => live.brokenVehicleIds.includes(v.id) === (cmd === "vehicle_available"),
  );
  const orders = state.orders.filter((o) => !o.delivered && !o.inService && o.status !== "cancelled");
  const [target, setTarget] = useState(() => {
    if (cmd === "order_cancelled")
      return orders.find((o) => o.orderId === order)?.orderId ?? orders[0]?.orderId ?? "";
    return vans.find((v) => v.id === van)?.id ?? vans[0]?.id ?? "";
  });
  const [newId] = useState(() => {
    let n = state.orders.length + 1;
    while (state.orders.some((o) => o.orderId === "o" + n)) n++;
    return "o" + n;
  });
  const vehicle = cmd === "vehicle_available" || cmd === "vehicle_broken_down";
  const affected = m.view.vehicles.filter((v) => v.remainingEdges.includes(edge));
  const invalid =
    isRoad(cmd) && !available
      ? "Select an eligible road direction."
      : vehicle && !vans.some((v) => v.id === target)
        ? "No eligible van selected."
        : cmd === "order_cancelled" && !orders.some((o) => o.orderId === target)
          ? "Select a pending order."
          : "";
  const [search, setSearch] = useState("");
  const filtered = roads.filter(
    (r) =>
      streetName(r).toLowerCase().includes(search.toLowerCase().trim()) ||
      r.id.toLowerCase().includes(search.toLowerCase().trim()),
  );
  function pick(id: string) {
    setSearch("");
    setError("");
    clearFailure();
    choose(id);
  }
  return (
    <form
      className="panelContent form"
      onChange={() => {
        setError("");
        clearFailure();
      }}
      onSubmit={async (e) => {
        e.preventDefault();
        if (!enabled || invalid) return;
        try {
          const data = new FormData(e.currentTarget);
          if (isRoad(cmd)) data.set("edgeId", edge);
          const payload = commandPayload(data);
          const interval = payload.window as { earliest: number; latest: number } | undefined;
          if (interval && interval.earliest > interval.latest)
            throw Error("The latest time must be at or after the earliest.");
          if (cmd === "order_created" && state.orders.some((o) => o.orderId === payload.orderId))
            throw Error("This order ID is already in use.");
          if (cmd === "travel_time_changed" && Number(payload.multiplier) <= 0)
            throw Error("Enter a multiplier greater than zero.");
          if (await send("events", payload, m.frame.run_id)) done();
        } catch (err) {
          setError((err as Error).message);
        }
      }}
    >
      <input name="type" type="hidden" value={cmd} />
      <header>
        <h1>{commands[cmd]}</h1>
        <p>Applies to this shared simulation.</p>
      </header>
      {isRoad(cmd) && (
        <>
          <label>
            Find road
            <input
              type="search"
              placeholder="Road name or N046-H"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          {search && (
            <div className="results">
              {!filtered.length && <small>No matching roads</small>}
              {filtered.slice(0, 12).map((e) => (
                <button type="button" key={e.id} onClick={() => pick(e.id)}>
                  {streetName(e)}
                </button>
              ))}
            </div>
          )}
          <label>
            Directed road
            <select name="edgeId" value={available ? edge : ""} onChange={(e) => pick(e.target.value)}>
              {!available && (
                <option value="">{roads.length ? "Choose a road" : "No eligible roads"}</option>
              )}
              {roads.map((e) => (
                <option value={e.id} key={e.id}>
                  {streetName(e)}
                </option>
              ))}
            </select>
          </label>
          {road && (
            <>
              <p className="text-sm">
                {road.street
                  ? road.street.name + " · " + Math.round(road.street.metres) + " m"
                  : "Synthetic link"}{" "}
                · {directions.some((r) => r.fromNodeId === road.toNodeId) ? "Two-way" : "One-way"}
              </p>
              <fieldset>
                <legend>Direction</legend>
                {directions.map((r) => {
                  const on = roads.some((q) => q.id === r.id);
                  return (
                    <label key={r.id} className={"radio " + (r.id === edge ? "checked" : "")}>
                      <input
                        type="radio"
                        name="direction"
                        value={r.id}
                        checked={r.id === edge}
                        disabled={!on}
                        onChange={() => pick(r.id)}
                      />
                      <span>
                        {m.place(r.fromNodeId)} → {m.place(r.toNodeId)}
                        <small>
                          {r.id} {r.street ? " · " + Math.round(r.street.metres) + " m" : ""}{" "}
                          {!on ? " · unavailable" : ""}
                        </small>
                      </span>
                    </label>
                  );
                })}
              </fieldset>
              <div className="notice">
                <b>{affected.map((v) => m.name(v.vehicleId)).join(", ") || "No active routes"}</b>
                <p>
                  {affected.some((v) => v.currentEdgeId === edge)
                    ? "A van already on this road will finish crossing it."
                    : "Only the selected direction changes."}
                </p>
              </div>
              {cmd === "travel_time_changed" && (
                <label>
                  Base time multiplier
                  <input name="multiplier" type="number" step="any" min="0" required defaultValue="2" />
                  <small>Base time {duration(road.weight)}</small>
                </label>
              )}
            </>
          )}
        </>
      )}
      {vehicle && (
        <>
          <label>
            Vehicle
            <select name="vehicleId" value={target} onChange={(e) => setTarget(e.target.value)} required>
              {!vans.some((v) => v.id === target) && <option value="">Choose a van</option>}
              {vans.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </select>
          </label>
          {cmd === "vehicle_broken_down" && (
            <label>
              Expected repair (minutes)
              <input
                name="expectedRepairDuration"
                type="number"
                min="0"
                step="any"
                placeholder="Optional"
              />
            </label>
          )}
        </>
      )}
      {cmd === "order_created" && (
        <>
          <label>
            Order ID
            <input required name="orderId" defaultValue={newId} />
          </label>
          <label>
            Delivery stop
            <select name="nodeId" required>
              {scenario.nodes
                .filter((n) => n.id !== state.depotNodeId)
                .map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.id}
                    {n.label ? " · " + m.place(n.id) : ""}
                  </option>
                ))}
            </select>
          </label>
          <label>
            Demand (units)
            <input name="demand" required type="number" min="0" step="any" defaultValue="1" />
          </label>
          <div className="pair">
            <label>
              Earliest (min)
              <input name="earliest" type="number" min="0" step="any" placeholder="Optional" />
            </label>
            <label>
              Latest (min)
              <input type="number" name="latest" min="0" step="any" placeholder="Optional" />
            </label>
          </div>
        </>
      )}
      {cmd === "order_cancelled" && (
        <>
          <label>
            Pending order
            <select name="orderId" value={target} required onChange={(e) => setTarget(e.target.value)}>
              {!orders.some((o) => o.orderId === target) && <option value="">Choose an order</option>}
              {orders.map((o) => (
                <option key={o.orderId} value={o.orderId}>
                  {orderName(o.orderId)} · {m.place(o.nodeId)}
                </option>
              ))}
            </select>
          </label>
          <p>
            Cancellation is final for this run. Delivered orders and stops in service cannot be cancelled.
          </p>
        </>
      )}
      {(error || failure || invalid) && (
        <p className="alert" role="alert">
          {error || failure || invalid}
        </p>
      )}
      <div className="actions">
        <button type="button" className="btn" onClick={back}>
          Cancel
        </button>
        <button className="btn primary" disabled={!enabled || !!invalid}>
          {cmd === "road_closed" ? "Close direction" : commands[cmd]}
        </button>
      </div>
    </form>
  );
}
