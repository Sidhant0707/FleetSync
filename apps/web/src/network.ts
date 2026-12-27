import type { ScenarioDto, SimulationStateDto } from "./apiTypes.js";
import { escapeHtml } from "./format.js";
import { LAYOUT_HEIGHT, LAYOUT_WIDTH, type DashboardView } from "./viewModel.js";

const colours = ["#62b3ff", "#f4b860", "#52d6b1", "#c79aff"];
export function vehicleColour(index: number): string {
  return colours[index % colours.length]!;
}

/** Separate opposite directions and use a mid-road arrow so nodes never hide it. */
export function renderNetwork(view: DashboardView, scenario: ScenarioDto, state: SimulationStateDto): string {
  const points = new Map(view.layout.map((node) => [node.id, node]));
  const roads = new Map(state.dispatch?.roads.map((road) => [road.id, road]));
  const base: string[] = [];
  const paths: string[] = [];
  const disruptions: string[] = [];
  for (const edge of scenario.edges) {
    const from = points.get(edge.fromNodeId);
    const to = points.get(edge.toNodeId);
    if (!from || !to) continue;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy);
    if (!length) continue;
    const rotate = Math.atan2(dy, dx) * 180 / Math.PI;
    const transform = `translate(${from.x} ${from.y}) rotate(${rotate})`;
    const road = roads.get(edge.id);
    const closed = road?.status === "closed";
    const changed = road && !closed && road.currentWeight !== edge.weight;
    const drivers = view.vehicles.flatMap((van, i) => van.remainingEdges.includes(edge.id) ? [i] : []);
    const label = escapeHtml(edge.id + (closed ? " closed" : " · " + (road?.currentWeight ?? edge.weight) + " min"));
    base.push(`<g transform="${transform}"><title>${label}</title><path d="M0 0H${length}" stroke="#314254" stroke-width="3" /></g>`);
    const line = (colour: string, offset: number, dashed: boolean) =>
      `<g transform="${transform} translate(0 ${offset})"><title>${label}</title>
        <path d="M0 0H${length}" stroke="${colour}" stroke-width="2.6" ${dashed ? 'stroke-dasharray="5 4"' : ""} />
        <path d="M-5 -5L5 0L-5 5Z" fill="${colour}" transform="translate(${length / 2} 0)" /></g>`;
    drivers.forEach((index, n) => paths.push(line(vehicleColour(index), 3 + 4 * n, false)));
    if (closed || changed) disruptions.push(line(closed ? "#ff7373" : "#f1eb91", 3 + drivers.length * 4, true));
  }

  const nodes = view.layout.map((node) => {
    const orders = state.orders.filter((o) => o.nodeId === node.id && o.status !== "cancelled");
    const done = orders.length && orders.every((o) => o.delivered);
    const shape = node.isDepot
      ? '<rect x="-25" y="-12" width="50" height="24" rx="6" class="map-depot"/>'
      : `<circle r="12" class="map-node ${done ? "served" : orders.length ? "map-stop" : ""}"/>`;
    return `<g transform="translate(${node.x} ${node.y})">
      <title>${escapeHtml(orders.map((o) => o.orderId + " · " + (o.status ?? "order")).join(", ") || node.id)}</title>
      ${shape}<text y="4" class="map-label">${node.isDepot ? "Depot" : escapeHtml(node.id)}</text></g>`;
  }).join("");

  // Keep the position exact. Only the callout moves to avoid other labels.
  const labels: { x: number; y: number }[] = [];
  const markers = view.markers.map((m) => {
    const index = view.vehicles.findIndex((v) => v.vehicleId === m.vehicleId);
    const vehicle = view.vehicles[index]!;
    const peers = view.markers.filter((p) => p.x === m.x && p.y === m.y);
    const offset = (peers.indexOf(m) - (peers.length - 1) / 2) * 32;
    const preferred = Math.max(17, Math.min(LAYOUT_WIDTH - 17, m.x + offset));
    const candidates = [-28, 28, -52, 52].flatMap((dy) =>
      [0, -32, 32, -64, 64].map((dx) => ({ x: preferred + dx, y: m.y + dy })));
    const { x, y } = candidates.find((p) =>
      p.x >= 16 && p.x <= LAYOUT_WIDTH - 16 && p.y >= 12 && p.y <= LAYOUT_HEIGHT - 12 &&
      !labels.some((q) => Math.abs(p.x - q.x) < 31 && Math.abs(p.y - q.y) < 22) &&
      !view.layout.some((q) => Math.abs(p.x - q.x) < (q.isDepot ? 41 : 28) && Math.abs(p.y - q.y) < 24)
    ) ?? candidates[0]!;
    labels.push({ x, y });
    const colour = vehicle.phase === "broken_down" ? "#ff7373" : vehicleColour(index);
    return `<g><path d="M${m.x} ${m.y} L${x} ${y}" stroke="${colour}" stroke-width="1.25" />
      <circle cx="${m.x}" cy="${m.y}" r="4" fill="${colour}" stroke="#10141a"/>
      <rect x="${x - 14}" y="${y - 10}" width="28" height="20" rx="6" fill="${colour}" />
      <text class="van-label" x="${x}" y="${y + 4}">${escapeHtml(m.vehicleId)}</text></g>`;
  }).join("");

  const alerts = state.dispatch?.roads.filter((road) => road.status === "closed" ||
    road.currentWeight !== scenario.edges.find((e) => e.id === road.id)?.weight) ?? [];
  return `<div class="panel-title"><h2>Road network</h2>
    <span class="muted">${alerts.filter((r) => r.status === "closed").length} closed</span></div>
    <svg viewBox="0 0 ${LAYOUT_WIDTH} ${LAYOUT_HEIGHT}" class="map" role="img" aria-label="Live directed routes and vehicle positions">
      ${base.join("")}${paths.join("")}${disruptions.join("")}${markers}${nodes}
    </svg>
    <div class="legend">${view.vehicles.map((v, i) =>
      `<span style="--route:${vehicleColour(i)}">${escapeHtml(v.vehicleId)}</span>`).join("")}
      <small>Arrows show remaining routes</small></div>
    ${alerts.length ? `<div class="road-alert">${alerts.map((r) => escapeHtml(r.id.replace("-", " → ") +
      (r.status === "closed" ? " closed" : " · " + r.currentWeight + " min"))).join(" &nbsp; / &nbsp; ")}</div>` : ""}`;
}
