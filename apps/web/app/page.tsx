"use client";

import { useEffect, useMemo, useState, useRef } from "react";
import { MotionConfig, motion } from "framer-motion";
import { connect, send, ready, clearFailure, useDispatch } from "./store";
import { commands, clock, isRoad, model, roadsFor, type Command, type Model } from "./model";
import { EventPanel } from "./EventPanel";
import { Activity, Fleet, Impact, Order, Orders, Vehicle } from "./Panels";
import { SavedRuns, Logout } from "./SavedRuns";
import DispatchMap from "./DispatchMap";
import dynamic from "next/dynamic";

const Reports = dynamic(() => import("./Reports"), {
  ssr: false,
  loading: () => <main className="loading">Loading reports…</main>,
});

type Panel = "fleet" | "van" | "order" | "orders" | "event" | "activity" | "result" | "settings" | "runs";

export default function Page() {
  const data = useDispatch();
  useEffect(connect, []);
  const [reporting, setReporting] = useState(false);
  const reports = useMemo(
    () => (reporting ? <Reports back={() => setReporting(false)} /> : null),
    [reporting],
  );
  const m = useMemo(
    () => (data.scenario && data.frame?.state.dispatch ? model(data.scenario, data.frame) : null),
    [data.scenario, data.frame],
  );
  if (!m)
    return (
      <main className="loading" role="status">
        <img src="/fleet.svg" width="40" alt="FleetSync" />
        {data.connection === "Offline" ? "Server unavailable. Retrying…" : "Connecting to dispatch…"}
      </main>
    );
  return (
    <MotionConfig reducedMotion="user">
      {reports && m.frame.savedRun ? (
        reports
      ) : (
        <Dashboard key={m.frame.run_id} m={m} openReports={() => setReporting(true)} />
      )}
    </MotionConfig>
  );
}
function Dashboard({ m, openReports }: { m: Model; openReports: () => void }) {
  const data = useDispatch();
  const [panel, setPanel] = useState<Panel>("fleet");
  const [van, setVan] = useState<string>();
  const [order, setOrder] = useState<string>();
  const [cmd, setCmd] = useState<Command>("road_closed");
  const [road, setRoad] = useState("");
  const [menu, setMenu] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState(""),
    [filter, setFilter] = useState("");
  const [search, setSearch] = useState(""),
    [tab, setTab] = useState("");
  const [review, setReview] = useState<string>();
  const [delta, setDelta] = useState("1");
  const pane = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuEl = useRef<HTMLDivElement>(null);
  const { frame, scenario, state, live, view } = m;
  const online = ready(data),
    running = state.status === "running",
    enabled = online && running;
  const selected = state.orders.find((o) => o.orderId === order);
  const comparison =
    panel === "result"
      ? (frame.impact?.changes.find((c) => c.vehicleId === review) ?? frame.impact?.changes[0])
      : undefined;
  const issue =
    data.connection === "Live"
      ? ""
      : data.connection === "Polling"
        ? "Using HTTP fallback"
        : data.connection === "Connecting"
          ? "Resynchronising · actions paused"
          : "Offline · showing last known state";
  const go = (to: Panel) => {
    clearFailure();
    setPanel(to);
    setMenu(false);
    setExpanded(false);
    if (to !== "event" && to !== "van") setVan(undefined);
    if (to !== "event" && to !== "order") setOrder(undefined);
  };
  const home = () => go("fleet");
  const openVan = (id: string) => {
    setVan(id);
    go("van");
  };
  const openOrder = (id: string) => {
    setOrder(id);
    go("order");
  };
  const result = () => {
    setReview(undefined);
    go("result");
  };
  const add = (type: Command, id?: string) => {
    setCmd(type);
    setRoad(id ?? (isRoad(type) ? (roadsFor(state, scenario, type)[0]?.id ?? "") : ""));
    go("event");
  };
  const pick = (id: string) => {
    if (!enabled) return;
    const closed = live.roads.find((e) => e.id === id)?.status === "closed";
    if (panel === "event" && isRoad(cmd)) {
      setRoad(id);
      clearFailure();
      return;
    }
    add(closed ? "road_reopened" : "road_closed", id);
  };
  const swap = scenario.network === "greater-noida" ? "synthetic" : "greater-noida";
  function reset(change = false) {
    if (
      frame.savedRun
        ? window.confirm("Save the current run and start a fresh one in every tab?")
        : view.canStart || window.confirm("Reset the run and clear activity in every connected tab?")
    ) {
      void send("reset", change ? { network: swap } : {}, frame.run_id);
    }
  }
  useEffect(() => {
    if (pane.current) {
      pane.current.scrollTop = 0;
      pane.current.focus({ preventScroll: true });
    }
  }, [panel, cmd, van, order]);
  useEffect(() => {
    if (!menu) return;
    menuEl.current?.querySelector("button")?.focus();
    const outside = (e: PointerEvent) => {
      if (!menuEl.current?.contains(e.target as Node) && !trigger.current?.contains(e.target as Node))
        setMenu(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [menu]);
  useEffect(() => {
    if (!running) {
      setMenu(false);
      if (panel === "event") setPanel("fleet");
    }
  }, [running, panel]);
  const back = () => {
    if (panel === "event" && van) openVan(van);
    else if (panel === "event" && order) openOrder(order);
    else if (panel === "order") go("orders");
    else home();
  };
  return (
    <main
      className="dashboard"
      data-link={data.connection}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          if (menu) {
            setMenu(false);
            trigger.current?.focus();
          } else back();
        }
      }}
    >
      <header className="bar">
        <button className="brand" onClick={home}>
          <img alt="" width="34" height="32" src="/fleet.svg" />
          FleetSync
        </button>
        <nav aria-label="Dispatcher">
          {(frame.savedRun
            ? (["fleet", "orders", "activity", "runs"] as const)
            : (["fleet", "orders", "activity"] as const)
          ).map((item, i) => {
            const current =
              (panel === "activity" || panel === "runs" || panel === "orders"
                ? panel
                : panel === "order"
                  ? "orders"
                  : "fleet") === item;
            return (
              <button key={item} aria-current={current ? "page" : undefined} onClick={() => go(item)}>
                {["Dispatch", "Orders", "Activity", "Runs"][i]}
                {current && (
                  <motion.span className="underline" layoutId="page" transition={{ duration: 0.15 }} />
                )}
              </button>
            );
          })}
          {frame.savedRun && <button onClick={openReports}>Reports</button>}
        </nav>
        <div className="toolbar">
          <button
            className="timer"
            onClick={() => go("settings")}
            title="Playback, metrics and network"
            aria-label={"Run settings · " + view.statusLabel + " · " + clock(state.simTime, true)}
          >
            <span>{frame.playing ? "▶" : "Ⅱ"} Simulation</span> <b>{clock(state.simTime, true)}</b>
          </button>
          {view.canStart ? (
            <button className="btn primary" disabled={!online} onClick={() => send("start")}>
              Start
            </button>
          ) : view.isCompleted ? (
            <button className="btn" disabled={!online} onClick={() => reset()}>
              Reset
            </button>
          ) : (
            <button
              className="btn"
              disabled={!enabled || (!frame.playing && !live.canPlay && !live.canClose)}
              onClick={() =>
                frame.playing ? send("pause") : live.canClose ? send("close") : send("resume")
              }
            >
              {frame.playing ? "Pause" : live.canClose ? "Finish run" : "Resume"}
            </button>
          )}
          <button
            ref={trigger}
            className={"btn " + (running && panel !== "event" && panel !== "result" ? "primary" : "")}
            aria-expanded={menu}
            disabled={!enabled}
            onClick={() => setMenu(!menu)}
          >
            + Add event
          </button>
          <button
            className="btn settings"
            aria-label="Run controls"
            title="Run controls"
            onClick={() => go("settings")}
          >
            •••
          </button>
        </div>
        {menu && (
          <div className="popup" ref={menuEl}>
            <h2>Add event</h2>
            <p>Applies to this simulation only.</p>
            {(Object.keys(commands) as Command[]).map((k, i) => (
              <div key={k}>
                {[0, 3, 5].includes(i) && <h4>{i === 0 ? "Roads" : i === 3 ? "Fleet" : "Orders"}</h4>}
                <button onClick={() => add(k)}>
                  {commands[k]}
                  <span>›</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </header>
      {issue && (
        <div className="connection" role="status">
          {issue}
        </div>
      )}
      {data.failure && panel !== "event" && (
        <div className="alert" role="alert">
          {data.failure} <button onClick={clearFailure}>Dismiss</button>
        </div>
      )}
      {panel === "orders" ? (
        <Orders
          m={m}
          open={openOrder}
          query={search}
          setQuery={setSearch}
          filter={tab}
          setFilter={setTab}
        />
      ) : (
        <div className={"workspace " + (expanded ? "expanded" : "")}>
          <aside ref={pane} tabIndex={-1} aria-label="Dispatch details" key={panel}>
            <button className="handle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {expanded ? "Show map" : "Expand panel"}
            </button>
            {panel !== "fleet" && (
              <button className="back" onClick={back}>
                ‹ {panel === "order" ? "All orders" : panel === "event" ? "Back" : "Fleet overview"}
              </button>
            )}
            {panel === "fleet" && (
              <Fleet
                m={m}
                query={query}
                setQuery={setQuery}
                filter={filter}
                setFilter={setFilter}
                open={openVan}
                settings={() => go("settings")}
                activity={() => go("activity")}
                orders={(filter) => {
                  setSearch(filter ? "" : query);
                  setTab(filter ?? "");
                  go("orders");
                }}
              />
            )}
            {panel === "van" && van && <Vehicle m={m} id={van} open={openOrder} />}
            {panel === "order" && selected && (
              <Order
                m={m}
                o={selected}
                van={openVan}
                cancel={() => add("order_cancelled")}
                enabled={enabled}
                review={result}
              />
            )}
            {panel === "activity" && <Activity m={m} view={result} />}
            {panel === "result" && (
              <Impact m={m} change={comparison} pick={setReview} activity={() => go("activity")} />
            )}
            {panel === "event" && (
              <EventPanel
                key={cmd}
                m={m}
                cmd={cmd}
                edge={road}
                choose={setRoad}
                back={back}
                van={van}
                order={order}
                enabled={enabled}
                failure={data.failure}
                done={result}
              />
            )}
            {panel === "runs" && frame.savedRun && <SavedRuns m={m} enabled={online} />}
            {panel === "settings" && (
              <div className="panelContent">
                <section>
                  <h1>Run controls</h1>
                  {frame.savedRun && <h2 className="runName">{frame.savedRun.name}</h2>}
                  <p>
                    {scenario.name} · {scenario.edges.length} directed roads
                  </p>
                </section>
                <div>
                  <div className="stat">
                    Simulation<b>{frame.playing ? "Playing" : running ? "Paused" : view.statusLabel}</b>
                  </div>
                  <div className="stat">
                    Connection<b>{data.connection}</b>
                  </div>
                  <div className="stat">
                    On time<b>{m.onTime}</b>
                  </div>
                  {live.nextWakeUp != null && (
                    <div className="stat">
                      Next check<b>{clock(live.nextWakeUp)}</b>
                    </div>
                  )}
                </div>
                <form
                  className="step"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (enabled && !frame.playing) void send("advance", { delta: Number(delta) });
                  }}
                >
                  <label>
                    Minutes
                    <input
                      name="delta"
                      type="number"
                      required
                      min=".001"
                      step="any"
                      value={delta}
                      onChange={(e) => setDelta(e.target.value)}
                    />
                  </label>
                  <button className="btn primary" disabled={!enabled || frame.playing}>
                    Advance
                  </button>
                </form>
                <small>Start paused for manual steps. Resume to play for every connected tab.</small>
                <button className="btn" onClick={() => reset(true)} disabled={!online}>
                  Switch to {swap === "synthetic" ? "synthetic demo" : "Greater Noida"}
                </button>
                <button className="btn" onClick={() => reset()} disabled={!online}>
                  Reset run
                </button>
                {frame.savedRun && (
                  <div className="between">
                    <button className="link" onClick={() => go("runs")}>
                      Saved runs
                    </button>
                    <Logout />
                  </div>
                )}
                <a className="link" href="/index.html">
                  Open classic dashboard
                </a>
              </div>
            )}
          </aside>
          <DispatchMap
            m={m}
            van={van}
            edge={panel === "event" && isRoad(cmd) ? road : undefined}
            order={order}
            comparison={comparison}
            selectVan={openVan}
            selectOrder={openOrder}
            selectRoad={pick}
          />
        </div>
      )}
    </main>
  );
}
