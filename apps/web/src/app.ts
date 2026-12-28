import type { Playback } from "../../../packages/live.js";
import { LiveFeed, type Connection, type Frame } from "./liveFeed.js";
import { renderNetwork, vehicleColour } from "./network.js";
import { eventForm, commandFields, commandPayload } from "./dispatchControls.js";
import { escapeHtml } from "./format.js";
import type {
  EventDto,
  EventsDto,
  ScenarioDto,
  SimulationStateDto,
} from "./apiTypes.js";
import {
  buildDashboardView,
  type DashboardView,
} from "./viewModel.js";

/**
 * Thin rendering shell.
 *
 * Live playback belongs to the server. The local timer is retained only for
 * a legacy HTTP service that does not advertise server playback.
 */

const PLAY_INTERVAL_MS = 600;
const PLAY_DELTA = 1;

interface AppState {
  scenario: ScenarioDto | null;
  simulation: SimulationStateDto | null;
  events: EventDto[];
  nextSeq: number;
  playing: boolean;
  error: string | null;
}

const state: AppState = {
  scenario: null,
  simulation: null,
  events: [],
  nextSeq: 0,
  playing: false,
  error: null,
};

let feed: LiveFeed | undefined;
let connection: Connection | undefined;
let visibleRun: string | undefined;

function updateLive(frame: Frame | null, link: Connection): void {
  connection = link;
  if (frame) {
    if (frame.run_id !== visibleRun || state.simulation?.status === "not_started" && frame.state.status === "running") {
      document.querySelector("#dispatch-form")?.remove();
      state.error = null;
    }
    visibleRun = frame.run_id;
    if (frame.scenario) state.scenario = frame.scenario;
    state.simulation = frame.state;
    state.playing = frame.playing;
    state.events = [...frame.events.events];
    state.nextSeq = frame.events.nextSeq;
    if (frame.error) state.error = frame.error;
  }
  render();
}

let playTimer: number | null = null;
let playbackGeneration = 0;

/**
 * Every API interaction runs through this queue, so at most one request is in
 * flight at a time -- /api/simulation/advance in particular, whether it comes
 * from the play loop or from a button. Serialising also keeps refresh() from
 * overlapping with itself: two concurrent refreshes would read the same
 * state.nextSeq and append the same events twice.
 *
 * withErrorHandling never rejects, so the chain cannot be poisoned by a failed
 * action and later work still runs.
 */
let queue: Promise<void> = Promise.resolve();

function enqueue(action: () => Promise<void>): Promise<void> {
  const atClick = feed?.runId;
  const next = queue.then(() => withErrorHandling(async () => {
    if (atClick !== feed?.runId) return;
    await action();
  }));
  queue = next;
  return next;
}

async function apiGet<T>(path: string): Promise<T> {
  const response = await fetch(path, { signal: AbortSignal.timeout(8000) });
  if (response.status === 401) window.location.replace("/login");
  const body = (await response.json()) as unknown;

  if (!response.ok) {
    throw new Error(readError(body, response.status));
  }

  return body as T;
}

async function apiPost(path: string, payload: unknown): Promise<void> {
  const response = await fetch(path, {
    method: "POST",
    signal: AbortSignal.timeout(8000),
    headers: { "content-type": "application/json", ...(feed ? { "x-fleetsync-run": feed.runId } : {}) },
    body: JSON.stringify(payload),
  });
  if (response.status === 401) window.location.replace("/login");
  const body = (await response.json()) as unknown;

  if (!response.ok) {
    throw new Error(readError(body, response.status));
  }

  if (feed) feed.acceptResponse(body as Frame);
}

function readError(body: unknown, status: number): string {
  if (typeof body === "object" && body !== null) {
    const message = (body as Record<string, unknown>)["error"];
    if (typeof message === "string") {
      return message;
    }
  }

  return `Request failed with status ${String(status)}`;
}

async function refresh(): Promise<void> {
  if (feed) return;
  state.simulation = await apiGet<SimulationStateDto>("/api/simulation/state");
  if (state.simulation.eventCount < state.nextSeq) {
    state.events = [];
    state.nextSeq = 0;
  }
  const events = await apiGet<EventsDto>(
    `/api/simulation/events?sinceSeq=${String(state.nextSeq)}`,
  );
  state.events = [...state.events, ...events.events];
  state.nextSeq = events.nextSeq;
  if (!canPlay()) stopPlayback();
  render();
}

async function withErrorHandling(action: () => Promise<void>): Promise<void> {
  try {
    state.error = null;
    await action();
  } catch (error) {
    if (!feed) stopPlayback();
    state.error = error instanceof Error ? error.message : String(error);
    render();
  }
}

async function startSimulation(): Promise<void> {
  await apiPost("/api/simulation/start", {});
  if (!feed) document.querySelector("#dispatch-form")?.remove();
  await refresh();
}

async function advanceOnce(delta: number): Promise<void> {
  await apiPost("/api/simulation/advance", { delta });
  await refresh();
}

async function resetSimulation(): Promise<void> {
  await apiPost("/api/simulation/reset", {});
  if (feed) return;
  state.events = [];
  state.nextSeq = 0;
  document.querySelector("#dispatch-form")?.remove();
  await refresh();
}

function canPlay(): boolean {
  return state.simulation?.dispatch?.canPlay ?? (state.simulation?.status === "running");
}

function scheduleNextTick(): void {
  if (feed || !state.playing) {
    return;
  }

  playTimer = window.setTimeout(() => {
    playTimer = null;
    void runPlaybackTick();
  }, PLAY_INTERVAL_MS);
}

async function runPlaybackTick(): Promise<void> {
  // Playback may have been paused or reset while this timeout was pending.
  if (!state.playing || !canPlay()) {
    stopPlayback();
    render();
    return;
  }

  const generation = playbackGeneration;
  await enqueue(async () => {
    if (state.playing && generation === playbackGeneration) await advanceOnce(PLAY_DELTA);
  });
  // A new Play after a mid-request pause already owns its own timer.
  if (generation !== playbackGeneration) return;

  // Only now that advance + refresh have fully settled do we consider another
  // tick. An error inside withErrorHandling already called stopPlayback(), and
  // a pause during the request already cleared state.playing, so re-reading
  // both conditions here covers every way the loop can end.
  if (!state.playing || !canPlay()) {
    stopPlayback();
    render();
    return;
  }

  scheduleNextTick();
}

function startPlayback(): void {
  if (state.playing || !canPlay()) {
    return;
  }

  state.playing = true;
  render();
  scheduleNextTick();
}

function stopPlayback(): void {
  if (playTimer !== null) {
    window.clearTimeout(playTimer);
    playTimer = null;
  }

  playbackGeneration++;
  state.playing = false;
}

function render(): void {
  const root = document.querySelector("#app");
  if (root === null) {
    return;
  }

  if (state.scenario === null || state.simulation === null) {
    root.innerHTML = `<p role="status">${escapeHtml(state.error ?? (connection === "Offline" ? "Disconnected. Retrying…" : "Loading scenario…"))}</p>`;
    return;
  }

  const view = buildDashboardView(state.scenario, state.simulation, state.events);
  // Keep the command form mounted while the clock ticks. Never replace a draft
  // or silently change the selected order as another one is delivered.
  if (!root.querySelector("#top")) {
    root.innerHTML = `<div id="top"></div><div id="errors" role="alert"></div>
      <div class="workspace"><section id="network" class="panel"></section>
      <aside class="panel" id="dispatch"><h2>Dispatch event</h2>
        <div id="editor"></div><div id="decision" aria-live="polite"></div></aside></div>
      <div id="fleet"></div><div class="records"><div id="orders"></div><div id="history"></div></div>`;
  }
  document.querySelector("#top")!.innerHTML = renderHeader(view) + renderControls(view);
  document.querySelector("#errors")!.innerHTML = state.error ? `<p class="error">${escapeHtml(state.error)}</p>` : "";
  document.querySelector("#network")!.innerHTML = renderNetwork(view, state.scenario, state.simulation);
  document.querySelector("#fleet")!.innerHTML = renderVehicles(view);
  document.querySelector("#orders")!.innerHTML = renderOrders(view);
  const history = document.querySelector("#history")!;
  const scroll = history.querySelector(".scroll")?.scrollTop ?? 0;
  history.innerHTML = renderEvents(view);
  history.querySelector(".scroll")!.scrollTop = scroll;
  document.querySelector(".workspace")!.classList.toggle("legacy", !state.simulation.dispatch);
  if (state.simulation.dispatch) updateDispatch(view);
  if (connection === "Offline" || connection === "Connecting") {
    for (const el of root.querySelectorAll<HTMLButtonElement>("button")) el.disabled = true;
  }
  bindControls();
}

function updateDispatch(view: DashboardView): void {
  const live = state.simulation!.dispatch!;
  const editor = document.querySelector("#editor")!;
  if (!editor.querySelector("form")) {
    editor.innerHTML = eventForm();
    const form = editor.querySelector("form")!;
    form.querySelector("select")!.addEventListener("change", () => updateFields(true));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const values = new FormData(form);
      form.querySelector("button")!.disabled = true;
      void enqueue(async () => {
        await apiPost("/api/simulation/events", commandPayload(values));
        await refresh();
        updateFields(true);
      });
    });
  }
  updateFields(false);
  const latest = view.events.findLast((e) => e.source === "decision");
  const command = latest && view.events.findLast((e) => e.seq < latest.seq && e.source === "operator");
  const blocked = view.vehicles.filter((v) => v.phase === "blocked");
  const hint = view.canStart ? "Start the simulation to apply an event."
    : view.isCompleted ? "Run closed. Reset to start again."
    : blocked.length ? "Blocked: " + blocked.map((v) => v.vehicleId).join(", ") + ". Reopen a road to resume."
    : live.nextWakeUp !== null ? "Next dispatch check at t=" + live.nextWakeUp + " min."
    : view.canClose ? "No trips in motion. Add work or finish the run." : "";
  document.querySelector("#decision")!.innerHTML = `
    ${hint ? `<p class="notice">${escapeHtml(hint)}</p>` : ""}
    ${latest ? `<div class="result"><h2>Latest decision · t=${latest.simTime}</h2>
      ${command && command.simTime === latest.simTime ? `<strong>${escapeHtml(command.type.replaceAll("_", " ") + " · " + command.detail)}</strong>` : ""}
      <p>${escapeHtml(latest.detail)}</p></div>` : ""}`;
}

function updateFields(rebuild: boolean): void {
  const form = document.querySelector<HTMLFormElement>("#dispatch-form");
  if (!form || !state.scenario || !state.simulation?.dispatch) return;
  const type = form.querySelector("select")!.value;
  const fields = form.querySelector<HTMLElement>("#fields")!;
  if (rebuild || !fields.children.length) {
    fields.innerHTML = commandFields(type, state.scenario, state.simulation);
  } else if (type !== "order_created") {
    const next = document.createElement("div");
    next.innerHTML = commandFields(type, state.scenario, state.simulation);
    const before = fields.querySelector("select")!;
    const after = next.querySelector("select")!;
    if (before.innerHTML !== after.innerHTML) {
      const selected = before.value;
      before.innerHTML = after.innerHTML;
      if (selected) before.value = selected;
    }
  }
  const running = state.simulation.status === "running" && connection !== "Offline" && connection !== "Connecting";
  for (const el of form.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")) el.disabled = !running;
  const target = fields.querySelector("select");
  form.querySelector("button")!.disabled = !running || !target?.value;
  if (target) target.onchange = () => updateFields(false);
  if (state.scenario.network === "greater-noida") {
    const selected = running && target?.name === "edgeId" ? target.value : "";
    const arrow = document.querySelector("#street-arrow");
    document.querySelector("[data-street].preview")?.classList.remove("preview");
    const road = selected && document.querySelector<SVGElement>(`[data-street="${CSS.escape(selected)}"]`);
    arrow?.setAttribute("visibility", road ? "visible" : "hidden");
    if (road) {
      road.classList.add("preview");
      arrow?.setAttribute("transform", road.dataset.turn!);
    }
    const detail = form.querySelector("#street-detail");
    if (detail) detail.textContent = selected && target ? target.selectedOptions[0]?.text ?? "" : "";
  }
}

function renderHeader(view: DashboardView): string {
  const statusClass = view.isCompleted
    ? "badge badge-done"
    : view.canAdvance
      ? "badge badge-running"
      : "badge";

  return `
    <header class="header">
      <div>
        <h1><span class="mark" aria-hidden="true"></span>FleetSync</h1>
        <p class="muted">${escapeHtml(view.scenarioName)}</p>
      </div>
      <div class="header-status">
        ${connection ? `<span class="connection" data-link="${connection}" role="status">${connection}</span>` : ""}
        <span class="${statusClass}">${view.canAdvance ? state.playing ? "Playing" : "Paused" : escapeHtml(view.statusLabel)}</span>
        <span class="sim-time">t = ${String(view.simTime)} min</span>
        <span class="muted">${view.deliveredCount}/${view.orderCount} delivered${view.cancelledCount ? " · " + view.cancelledCount + " cancelled" : ""}</span>
      </div>
    </header>`;
}

function renderControls(view: DashboardView): string {
  // Advance is disabled during playback so a manual step cannot interleave
  // with the loop's own advance.
  return `
    <section class="controls">
      <button class="primary" id="btn-start" ${view.canStart ? "" : "disabled"}>Start</button>
      <button id="btn-step" ${view.canAdvance && !state.playing ? "" : "disabled"}>Advance +1</button>
      <button id="btn-play" ${view.canPlay && !state.playing ? "" : "disabled"}>Play</button>
      <button id="btn-pause" ${state.playing ? "" : "disabled"}>Pause</button>
      ${state.simulation?.dispatch ? `<button id="btn-close" ${view.canClose ? "" : "disabled"}>Finish run</button>` : ""}
      <button id="btn-reset">Reset</button>
      ${state.scenario?.network ? `<button id="btn-network">Switch to ${state.scenario.network === "synthetic"
        ? "Greater Noida" : "synthetic demo"}</button>` : ""}
    </section>`;
}

function renderVehicles(view: DashboardView): string {
  const cards = view.vehicles
    .map(
      (vehicle, index) => `
      <article class="card" style="--route:${vehicleColour(index)}">
        <div class="card-head">
          <strong>${escapeHtml(vehicle.vehicleId)}</strong>
          <span class="badge">${escapeHtml(vehicle.phaseLabel)}</span>
        </div>
        <dl>
          <div><dt>Route</dt><dd>${vehicle.trip ? escapeHtml(vehicle.routeId) + " · rev " + vehicle.version : "—"}</dd></div>
          <div><dt>Trip</dt><dd>${vehicle.trip || "—"}</dd></div>
          <div><dt>Location</dt><dd>${escapeHtml(vehicle.locationLabel)}</dd></div>
          <div><dt>Edge progress</dt><dd>${String(vehicle.edgeProgressPercent)}%</dd></div>
          <div><dt>Travel time</dt><dd>${Number(vehicle.totalTravelTime.toFixed(2))} / ${Number(vehicle.routeTravelTime.toFixed(2))}</dd></div>
          <div><dt>Served</dt><dd>${vehicle.servedOrderIds.length === 0 ? "—" : escapeHtml(vehicle.servedOrderIds.join(", "))}</dd></div>
        </dl>
        <div class="progress"><div class="progress-fill" style="width:${Math.min(100, vehicle.routeProgressPercent)}%"></div></div>
        <ol class="chain">
          ${vehicle.chain
            .map(
              (stop) =>
                `<li class="chain-${stop.state}">${escapeHtml(stop.label)}<span class="muted"> (${escapeHtml(stop.nodeId)})</span></li>`,
            )
            .join("")}
        </ol>
      </article>`,
    )
    .join("");

  return `<section class="panel"><h2>Vehicles</h2><div class="cards">${cards}</div></section>`;
}

function renderOrders(view: DashboardView): string {
  const rows = view.orders
    .map(
      (order) => `
      <tr class="${order.delivered ? "row-done" : ""}">
        <td>${escapeHtml(order.orderId)}</td>
        <td>${escapeHtml(order.nodeId)}</td>
        <td>${order.demand}</td>
        <td>${escapeHtml(order.assignedTo)}</td>
        <td>${escapeHtml(order.windowLabel)}</td>
        <td>${escapeHtml(order.timing)}</td>
        <td>${escapeHtml(order.statusLabel)}</td>
      </tr>`,
    )
    .join("");

  return `
    <section class="panel">
      <h2>Orders</h2>
      ${renderPools()}
      <div class="scroll"><table>
        <thead><tr><th>Order</th><th>Node</th><th>Qty</th><th>Route</th><th>Window</th><th>Timing</th><th>Status</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
    </section>`;
}

function renderPools(): string {
  const live = state.simulation?.dispatch;
  if (!live) return "";
  return `<div class="pools"><span>Unassigned · ${escapeHtml(live.unassignedOrders.join(", ") || "0")}</span>
    <span>Held unreachable · ${escapeHtml(live.unreachableOrders.map((o) => o.orderId).join(", ") || "0")}</span>
    ${live.noDepotPathOrderIds.length ? `<span class="road-alert">No depot round trip · ${escapeHtml(live.noDepotPathOrderIds.join(", "))}</span>` : ""}</div>`;
}

function renderEvents(view: DashboardView): string {
  const rows = [...view.events]
    .reverse()
    .map(
      (event) => `
      <tr>
        <td>${String(event.seq)}</td>
        <td>${Number(event.simTime.toFixed(2))}</td>
        <td><span class="source ${event.source ?? "system"}">${event.source ?? "system"}</span>
          <div>${escapeHtml(event.type.replaceAll("_", " "))}</div></td>
        <td>${escapeHtml(event.detail)}</td>
      </tr>`,
    )
    .join("");

  return `
    <section class="panel">
      <h2>Events <span class="muted">(${String(view.events.length)})</span></h2>
      <div class="scroll">
        <table>
          <thead><tr><th>#</th><th>t</th><th>Type</th><th>Detail</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>`;
}

function bindControls(): void {
  bind("#btn-start", () => {
    void enqueue(startSimulation);
  });

  bind("#btn-step", () => {
    void enqueue(() => advanceOnce(PLAY_DELTA));
  });

  // Only the legacy HTTP demo has a local playback timer to cancel.
  bind("#btn-reset", () => {
    if (!feed) stopPlayback();
    void enqueue(resetSimulation);
  });

  bind("#btn-network", () => {
    const network = state.scenario?.network === "synthetic" ? "greater-noida" : "synthetic";
    if (state.simulation?.status !== "not_started" &&
        !window.confirm("Switching networks resets the run and event log for every tab. Continue?")) return;
    void enqueue(() => apiPost("/api/simulation/reset", { network }));
  });

  bind("#btn-close", () => {
    const live = state.simulation?.dispatch;
    if (live && (live.unassignedOrders.length || live.brokenVehicleIds.length || live.unreachableOrders.length)
        && !window.confirm("Finish with unresolved orders or broken vehicles?")) return;
    void enqueue(async () => {
      await apiPost("/api/simulation/close", {});
      await refresh();
    });
  });

  const run = feed?.runId;
  bind("#btn-play", () => {
    if (run) void enqueue(() => apiPost("/api/simulations/" + run + "/resume", {}));
    else startPlayback();
  });

  bind("#btn-pause", () => {
    if (run) void enqueue(() => apiPost("/api/simulations/" + run + "/pause", {}));
    else {
      stopPlayback();
      render();
    }
  });
}

function bind(selector: string, handler: () => void): void {
  const element = document.querySelector(selector);
  if (element instanceof HTMLButtonElement) {
    element.addEventListener("click", handler);
  }
}

async function initialize(): Promise<void> {
  let initial: SimulationStateDto & { playback?: Playback };
  try {
    initial = await apiGet<typeof initial>("/api/simulation/state");
  } catch (error) {
    state.error = (error instanceof Error ? error.message : "Disconnected") + ". Retrying…";
    render();
    window.setTimeout(() => void enqueue(initialize), 1500);
    return;
  }
  if (initial.playback) {
    feed = new LiveFeed(initial.playback.run_id, updateLive);
    await feed.connect();
  } else {
    state.scenario = await apiGet<ScenarioDto>("/api/simulation/scenario");
    await refresh();
  }
}

void enqueue(initialize);
