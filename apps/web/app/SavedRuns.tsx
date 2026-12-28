import { useEffect, useState } from "react";
import { signOut } from "next-auth/react";
import type { SavedRun } from "../../../packages/live";
import { clock, type Model } from "./model";
import { send } from "./store";

export function Logout() {
  const [failed, setFailed] = useState(false);
  return (
    <button
      className="link"
      onClick={async () => {
        try {
          await signOut({ redirectTo: "/login" });
        } catch {
          setFailed(true);
        }
      }}
    >
      {failed ? "Sign-out failed. Retry" : "Sign out"}
    </button>
  );
}

export function SavedRuns({ m, enabled }: { m: Model; enabled: boolean }) {
  const [rows, setRows] = useState<SavedRun[]>();
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState("");
  const current = m.frame.savedRun!;
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    void (async () => {
      try {
        const r = await fetch("/api/simulations", {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        });
        if (r.status === 401) {
          location.replace("/login");
          return;
        }
        if (!r.ok) throw Error();
        const list = await r.json();
        if (!controller.signal.aborted) setRows(list.runs);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    })();
    return () => controller.abort();
  }, [retry, current.id]);
  const filtered = rows?.filter(
    (r) => r.id !== current.id && r.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const confirmSwitch = () =>
    window.confirm("Save the active run and switch all connected tabs? Playback will be paused.");
  return (
    <div className="panelContent saved">
      <div className="between">
        <h1>Saved runs</h1>
        <Logout />
      </div>
      <section className="activeRun">
        <h4>Current run</h4>
        <h2>{current.name}</h2>
        <small>
          {m.frame.playing
            ? "Playing"
            : m.view.isCompleted
              ? "Finished"
              : m.view.canStart
                ? "Ready"
                : "Paused"}{" "}
          · {clock(m.state.simTime, true)}
        </small>
        <p>Switching saves this run for everyone.</p>
      </section>
      {!creating ? (
        <button className="btn primary" disabled={!enabled} onClick={() => setCreating(true)}>
          New run
        </button>
      ) : (
        <form
          className="newRun"
          onSubmit={(e) => {
            e.preventDefault();
            if (!enabled || !confirmSwitch()) return;
            const form = new FormData(e.currentTarget);
            void send("create", { name: form.get("name"), network: form.get("network") }, m.frame.run_id);
          }}
        >
          <label>
            Run name
            <input name="name" required maxLength={80} pattern=".*\S.*" placeholder="Morning dispatch" />
          </label>
          <label>
            Network
            <select name="network" defaultValue={m.scenario.network}>
              <option value="synthetic">Synthetic demo</option>
              <option value="greater-noida">Greater Noida</option>
            </select>
          </label>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setCreating(false)}>
              Cancel
            </button>
            <button className="btn primary" disabled={!enabled}>
              Create run
            </button>
          </div>
        </form>
      )}
      <section>
        <h4>Previous runs</h4>
        <input
          type="search"
          value={query}
          placeholder="Search saved runs"
          aria-label="Search saved runs"
          onChange={(e) => setQuery(e.target.value)}
        />
        {failed ? (
          <button className="link" onClick={() => setRetry((r) => r + 1)}>
            Could not load runs. Retry
          </button>
        ) : !filtered ? (
          <p role="status">Loading runs…</p>
        ) : !filtered.length ? (
          <p className="py-4">{query ? "No matching runs." : "Your earlier runs will appear here."}</p>
        ) : (
          filtered.map((row) => (
            <article className="runItem" key={row.id}>
              <div>
                <b>{row.name}</b>
                <small>
                  {row.network === "synthetic" ? "Synthetic" : "Greater Noida"} · {clock(row.simTime, true)}{" "}
                  ·{" "}
                  {row.status === "completed" ? "Finished" : row.status === "running" ? "Paused" : "Ready"}
                </small>
                <small>Saved {new Date(row.savedAt).toLocaleString()}</small>
              </div>
              <button
                className="btn"
                disabled={!enabled}
                aria-label={"Open " + row.name}
                onClick={() => {
                  if (confirmSwitch()) void send("open", { id: row.id }, m.frame.run_id);
                }}
              >
                Open
              </button>
            </article>
          ))
        )}
      </section>
    </div>
  );
}
