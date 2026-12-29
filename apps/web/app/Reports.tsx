"use client";
import { useEffect, useRef, useState } from "react";
import { BarChart, Bar, CartesianGrid, LabelList, ResponsiveContainer, XAxis, YAxis } from "recharts";
import type { BenchmarkSummary, ReportResponse, Report } from "../../../packages/benchmark";
import { comparisonRows, format, names, scenarios, sections } from "./reportModel";
import { Logout } from "./SavedRuns";

type Section = keyof typeof sections;
const label = (j: BenchmarkSummary) => "Tier " + j.tier + " · " + (j.advanced ? "8" : "4") + " strategies";
const date = (d: string) =>
  new Date(d).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
const endpoint = "/api/benchmarks";
const choices = ["A · 15 orders · 3 vans", "B · 40 orders · 5 vans", "C · 90 orders · 9 vans"];
function useReports() {
  const [id, select] = useState("latest");
  const [data, set] = useState<ReportResponse>();
  const [refresh, update] = useState(0);
  const [busy, busySet] = useState(false);
  const [error, fail] = useState("");
  const starting = useRef(false);
  const reload = (target: string) => {
    fail("");
    select(target);
    set(undefined);
    update((n) => n + 1);
  };
  useEffect(() => {
    const control = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const r = await fetch(endpoint + "/" + id + "/report", {
          signal: AbortSignal.any([control.signal, AbortSignal.timeout(12000)]),
        });
        if (control.signal.aborted) return;
        if (r.status === 401) {
          location.replace("/login");
          return;
        }
        if (!r.ok) throw Error();
        const page: ReportResponse = await r.json();
        if (control.signal.aborted) return;
        set(page);
        if (page.job?.status === "running") timer = setTimeout(load, 1100);
      } catch {
        if (!control.signal.aborted) fail("Could not load the report. Refresh to check its status.");
      }
    }
    void load();
    return () => {
      clearTimeout(timer);
      control.abort();
    };
  }, [id, refresh]);

  const start = async (tier: string, seedCount: number, advanced: boolean) => {
    if (starting.current) return;
    starting.current = true;
    busySet(true);
    fail("");
    try {
      const r = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tier, seedCount, advanced }),
        signal: AbortSignal.timeout(16000),
      });
      if (r.status === 401) {
        location.replace("/login");
        return;
      }
      if (r.status === 409) {
        reload("latest");
        return;
      }
      if (!r.ok) throw Error();
      const job: BenchmarkSummary = await r.json();
      reload(job.id);
    } catch {
      fail("Could not confirm the request. Refresh before starting another benchmark.");
    } finally {
      starting.current = false;
      busySet(false);
    }
  };
  return { data, busy, error, reload, start };
}

function download(report: Report, id: string) {
  const link = document.createElement("a");
  const url = URL.createObjectURL(new Blob([report.csv], { type: "text/csv;charset=utf-8" }));
  link.href = url;
  link.download = "fleetsync-" + report.options.tier + "-" + id + ".csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export default function Reports({ back }: { back: () => void }) {
  const { data, busy, error, reload, start } = useReports();
  const [tier, setTier] = useState("A");
  const [seedCount, setSeeds] = useState(5);
  const [advanced, setAdvanced] = useState(false);
  const job = data?.job;
  const running = data?.history.find((j) => j.status === "running");
  const result = useRef<HTMLDivElement>(null);
  const focusReport = () => {
    if (window.innerWidth <= 820) result.current?.scrollIntoView({ block: "start" });
  };
  useEffect(() => {
    document.getElementById("report-title")?.focus({ preventScroll: true });
  }, []);
  const count = seedCount * 20 * (advanced ? 8 : 4);
  return (
    <main className="reports">
      <header className="reportBar">
        <button onClick={back} className="brand">
          <img width="32" height="32" src="/fleet.svg" alt="" />
          FleetSync
        </button>
        <button className="link" onClick={back}>
          ‹ Back to dispatch
        </button>
        <Logout />
      </header>
      <div className="reportWrap">
        <div className="reportTitle">
          <div>
            <h1 tabIndex={-1} id="report-title">
              Benchmark reports
            </h1>
            <p>Compare routing strategies on the same simulated orders and disruptions.</p>
          </div>
          {data?.history.length ? (
            <div className="historySelect">
              <div>
                <label htmlFor="history">Saved reports</label>
                <button disabled={busy} className="link" onClick={() => reload("latest")}>
                  Refresh
                </button>
              </div>
              <select
                id="history"
                disabled={busy}
                value={job?.id}
                onChange={(e) => {
                  reload(e.target.value);
                  focusReport();
                }}
              >
                {data.history.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.tier} · {item.advanced ? 8 : 4} strategies · {date(item.createdAt)}
                    {item.status === "completed" ? "" : " · " + item.status}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
        </div>
        <div className="reportGrid">
          <form
            className="reportCard settingsForm"
            onSubmit={(e) => {
              e.preventDefault();
              void start(tier, seedCount, advanced);
              focusReport();
            }}
          >
            <h2>New benchmark</h2>
            <label>
              Network tier
              <select value={tier} onChange={(e) => setTier(e.target.value)}>
                {choices.map((c) => (
                  <option key={c} value={c[0]}>
                    Tier {c}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Seeds per scenario
              <select value={seedCount} onChange={(e) => setSeeds(+e.target.value)}>
                {[1, 5, 10, 20].map((n) => (
                  <option key={n} value={n}>
                    {n === 1 ? "1 seed · Quick check" : n + " seeds"}
                  </option>
                ))}
              </select>
            </label>
            <fieldset>
              <legend>Comparison</legend>
              {[false, true].map((mode) => (
                <label key={String(mode)} className="variant">
                  <input
                    type="radio"
                    name="mode"
                    value={mode ? "advanced" : "standard"}
                    checked={advanced === mode}
                    onChange={() => setAdvanced(mode)}
                  />
                  <span>
                    <b>{mode ? "All 8 strategies" : "Original 4 strategies"}</b>
                    <small>{mode ? "Includes current FleetSync" : "Academic baseline"}</small>
                  </span>
                </label>
              ))}
            </fieldset>
            <div className="plan">
              <strong>{count.toLocaleString("en-US")} runs</strong>
              <small>
                20 scenarios × {seedCount} {seedCount === 1 ? "seed" : "seeds"} × {advanced ? 8 : 4}{" "}
                strategies
              </small>
            </div>
            <button className="btn primary" disabled={busy || !!running || !data || !!error}>
              {busy ? "Starting…" : running ? "Benchmark in progress" : "Run benchmark"}
            </button>
            <small>Your dispatch simulation can keep running while the comparison runs.</small>
          </form>
          <div ref={result} className="reportCard benchmarkResults" aria-busy={!data && !error}>
            {error ? (
              <div className="reportMessage" role="alert">
                <h2>Report unavailable</h2>
                <p>{error}</p>
                <button className="btn" onClick={() => reload("latest")}>
                  Refresh
                </button>
              </div>
            ) : !data ? (
              <p role="status">Loading reports…</p>
            ) : !job ? (
              <div className="reportMessage preview">
                <h4>Comparison preview</h4>
                <h2>{advanced ? "All eight strategies" : "The original four strategies"}</h2>
                <p>
                  Each strategy gets the same {seedCount === 1 ? "seed" : "set of seeds"} for every
                  scenario, from a clear network to a breakdown during deliveries.
                </p>
                <ol>
                  {Object.values(names)
                    .slice(0, advanced ? 8 : 4)
                    .map((name, i) => (
                      <li key={name}>
                        <small>0{i + 1}</small>
                        {name}
                      </li>
                    ))}
                </ol>
                <h3>What the report covers</h3>
                <dl>
                  <dt>Quality</dt>
                  <dd>Deliveries, travel time and lateness</dd>
                  <dt>Latency</dt>
                  <dd>Median and 95th percentile event times</dd>
                  <dt>Repairs</dt>
                  <dd>Local repairs, fallbacks and route changes</dd>
                </dl>
              </div>
            ) : job.status === "running" ? (
              <div className="reportMessage" role="status">
                <h4>Running benchmark</h4>
                <h2>{label(job)}</h2>
                <progress aria-label="Completed runs" value={job.done} max={job.total} />
                <strong>
                  {job.done} of {job.total} runs
                </strong>
                <p>
                  {job.done === job.total
                    ? "Saving results…"
                    : "You can return to dispatch and reopen Reports at any time."}
                </p>
              </div>
            ) : data.report ? (
              <Results key={job.id} job={job} report={data.report} />
            ) : (
              <div className="reportMessage" role="status">
                <h2>Benchmark {job.status}</h2>
                <p>
                  {label(job)} · {date(job.createdAt)}
                </p>
                <p>No complete report was saved. Start a new benchmark to try again.</p>
              </div>
            )}
            {running && job?.id !== running.id && (
              <button className="link" onClick={() => reload("latest")}>
                View running benchmark
              </button>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}

function Results({ report, job }: { report: Report; job: BenchmarkSummary }) {
  const [section, show] = useState<Section>("Quality");
  const [index, setMetric] = useState(0);
  const [scenario, setScenario] = useState("all");
  const group = report.groups[scenario]!;
  const columns = sections[section];
  const metric = columns[index]!;
  const data = comparisonRows(group, metric.key);
  const issues = group.reduce((n, r) => n + r.violations, 0);
  const height = group.length * 38 + 24;
  const hasValues = data.some((d) => d.value !== null);
  return (
    <>
      <div className="reportHead">
        <div>
          <h2>{label(job)}</h2>
          <small>
            {date(job.createdAt)} · {job.total} runs ·{" "}
            {job.seedCount === 1 ? "Seed 1" : "Seeds 1–" + job.seedCount}
          </small>
        </div>
        <button className="btn" onClick={() => download(report, job.id)}>
          Export CSV
        </button>
      </div>
      <div className="tabs">
        {(Object.keys(sections) as Section[]).map((s) => (
          <button
            key={s}
            aria-pressed={section === s}
            onClick={() => {
              show(s);
              setMetric(0);
            }}
          >
            {s}
          </button>
        ))}
      </div>
      <div className="filters">
        <label>
          Scenario
          <select value={scenario} onChange={(e) => setScenario(e.target.value)}>
            {["all", ...report.scenarios].map((s) => (
              <option key={s} value={s}>
                {scenarios[s] ?? s}
              </option>
            ))}
          </select>
        </label>
        <label>
          Measure
          <select value={index} onChange={(e) => setMetric(+e.target.value)}>
            {columns.map((c, i) => (
              <option key={c.key} value={i}>
                {c.label}
                {c.unit ? " (" + c.unit + ")" : ""}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="definition">{metric.note}</p>
      {hasValues ? (
        <div className="reportPlot" aria-hidden="true">
          <ResponsiveContainer width="100%" height={height} minWidth={0}>
            <BarChart
              layout="vertical"
              data={data.map((d) => ({ ...d, annotation: format(d.value, metric.unit) }))}
              margin={{ top: 8, left: 0, bottom: 4, right: 75 }}
              accessibilityLayer={false}
            >
              <CartesianGrid horizontal={false} stroke="#e2e9f2" />
              <XAxis type="number" hide domain={metric.unit === "%" ? [0, 100] : [0, "auto"]} />
              <YAxis
                dataKey="label"
                type="category"
                tickLine={false}
                axisLine={false}
                width={137}
                tick={{ fill: "#293e5b", fontSize: 13 }}
                interval={0}
              />
              <Bar dataKey="value" isAnimationActive={false} barSize={18} radius={[0, 4, 4, 0]}>
                <LabelList position="right" dataKey="annotation" fill="#25374e" fontSize={12} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      ) : (
        <p className="noSamples">No eligible samples for this measure.</p>
      )}
      <div className="reportTable" role="region" aria-label={section + " metrics by strategy"} tabIndex={0}>
        <table>
          <caption>
            {group[0]!.runs} {group[0]!.runs === 1 ? "run" : "runs"} per strategy ·{" "}
            {scenario === "all" ? "All scenarios" : scenarios[scenario]}
          </caption>
          <thead>
            <tr>
              <th>Strategy</th>
              {columns.map((c) => (
                <th key={c.key} className={c.key === metric.key ? "chosen" : ""}>
                  {c.label}
                  {c.unit ? " (" + c.unit + ")" : ""}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {group.map((r) => (
              <tr key={r.strategy}>
                <th scope="row">{names[r.strategy]}</th>
                {columns.map((c) => (
                  <td
                    key={c.key}
                    className={c.key === metric.key ? "chosen" : ""}
                    title={c.key === "deliveryRate" ? r.delivered + " of " + r.eligible : undefined}
                  >
                    {format(r[c.key], c.unit)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="reportNotes">
        <small className={issues ? "violations" : ""}>
          {issues} invariant violations · {report.platform} · {format(report.durationMs / 1000)} s
        </small>
        <small>N/A means the measure does not apply or has no samples. CSV includes all scenarios.</small>
      </div>
    </>
  );
}
