import type { ScenarioDto, SimulationStateDto } from "./apiTypes.js";
import { along, polyline, streetName, streetProjection, STREET_SIZE } from "./streets.js";
import { escapeHtml } from "./format.js";
import { LAYOUT_HEIGHT, LAYOUT_WIDTH, type DashboardView } from "./viewModel.js";

const colours = ["#62b3ff", "#f4b860", "#52d6b1", "#c79aff"];
export function vehicleColour(index: number): string {
  return colours[index % colours.length]!;
}

/** Separate opposite directions and use a mid-road arrow so nodes never hide it. */
export function renderNetwork(view: DashboardView, scenario: ScenarioDto, state: SimulationStateDto): string {
  const project = scenario.network === "greater-noida" ? streetProjection(scenario.nodes) : undefined;
  const width = project ? STREET_SIZE : LAYOUT_WIDTH;
  const height = project ? STREET_SIZE : LAYOUT_HEIGHT;
  const points = new Map(view.layout.map((node) => [node.id, node]));
  const roads = new Map(state.dispatch?.roads.map((road) => [road.id, road]));
  const base: string[] = [];
  const paths: string[] = [];
  const disruptions: string[] = [];
  const previews: string[] = [];
  const edges = new Map(scenario.edges.map((e) => [e.id, e]));
  const remaining = view.vehicles.map((v) => new Set(v.remainingEdges));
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
    const drivers = remaining.flatMap((ids, i) => ids.has(edge.id) ? [i] : []);
    if (project && edge.street) {
      const line = polyline(from, to, edge, project);
      const d = line.map((p, i) => (i ? "L" : "M") + p.x.toFixed(2) + " " + p.y.toFixed(2)).join("");
      const mid = along(line, 0.5);
      const next = along(line, 0.55);
      const angle = Math.atan2(next.y - mid.y, next.x - mid.x) * 180 / Math.PI;
      const arrow = (fill: string) => `<path fill="${fill}" d="M-3 -3L4 0L-3 3Z"
        transform="translate(${mid.x} ${mid.y}) rotate(${angle})"/>`;
      const label = escapeHtml(streetName(edge));
      base.push(`<path d="${d}" stroke="#435264" stroke-width="1.6"><title>${label}</title></path>`);
      drivers.forEach((driver, i) => {
        const colour = vehicleColour(driver);
        paths.push(`<path d="${d}" stroke="${colour}" stroke-width="${2.5 + (drivers.length - i - 1) * 2}"/>` +
          (length > 22 ? arrow(colour) : ""));
      });
      if (closed || changed) {
        const colour = closed ? "#ff7373" : "#f1eb91";
        disruptions.push(`<path d="${d}" stroke="${colour}" stroke-width="4" stroke-dasharray="5 3"/>` + arrow(colour));
      }
      // The form can highlight a road without rebuilding the map.
      previews.push(`<path data-street="${escapeHtml(edge.id)}" data-turn="translate(${mid.x} ${mid.y}) rotate(${angle})"
        d="${d}" stroke="white" stroke-width="8" opacity=".34"/>`);
      continue;
    }
    const label = escapeHtml(edge.id + (closed ? " closed" : " · " + (road?.currentWeight ?? edge.weight) + " min"));
    base.push(`<g transform="${transform}"><title>${label}</title><path d="M0 0H${length}" stroke="#314254" stroke-width="3" /></g>`);
    const line = (colour: string, offset: number, dashed: boolean) =>
      `<g transform="${transform} translate(0 ${offset})"><title>${label}</title>
        <path d="M0 0H${length}" stroke="${colour}" stroke-width="2.6" ${dashed ? 'stroke-dasharray="5 4"' : ""} />
        <path d="M-5 -5L5 0L-5 5Z" fill="${colour}" transform="translate(${length / 2} 0)" /></g>`;
    drivers.forEach((index, n) => paths.push(line(vehicleColour(index), 3 + 4 * n, false)));
    if (closed || changed) disruptions.push(line(closed ? "#ff7373" : "#f1eb91", 3 + drivers.length * 4, true));
  }

  const stops = new Set(state.orders.filter((o) => o.status !== "cancelled").map((o) => o.nodeId));
  const visible = project ? view.layout.filter((node) => node.isDepot || stops.has(node.id)) : view.layout;
  const nodes = visible.map((node) => {
    const orders = state.orders.filter((o) => o.nodeId === node.id && o.status !== "cancelled");
    const done = orders.length && orders.every((o) => o.delivered);
    const label = node.isDepot ? "Depot" : escapeHtml(node.id);
    const shape = node.isDepot
      ? '<rect x="-25" y="-12" width="50" height="24" rx="6" class="map-depot"/>'
      : `<circle r="${project ? (label.length > 1 ? 15 : 10) : 12}" class="map-node ${done ? "served" : orders.length ? "map-stop" : ""}"/>`;
    return `<g transform="translate(${node.x} ${node.y})">
      <title>${escapeHtml(orders.map((o) => o.orderId + " · " + (o.status ?? "order")).join(", ") || node.id)}</title>
      ${shape}<text y="4" class="map-label">${label}</text></g>`;
  }).join("");

  // Keep the position exact. Only the callout moves to avoid other labels.
  const labels: { x: number; y: number }[] = [];
  const markers = view.markers.map((m) => {
    const index = view.vehicles.findIndex((v) => v.vehicleId === m.vehicleId);
    const vehicle = view.vehicles[index]!;
    const peers = view.markers.filter((p) => p.x === m.x && p.y === m.y);
    const offset = (peers.indexOf(m) - (peers.length - 1) / 2) * 32;
    const preferred = Math.max(17, Math.min(width - 17, m.x + offset));
    const candidates = [-28, 28, -52, 52].flatMap((dy) =>
      [0, -32, 32, -64, 64].map((dx) => ({ x: preferred + dx, y: m.y + dy })));
    const { x, y } = candidates.find((p) =>
      p.x >= 16 && p.x <= width - 16 && p.y >= 12 && p.y <= height - 12 &&
      !labels.some((q) => Math.abs(p.x - q.x) < 31 && Math.abs(p.y - q.y) < 22) &&
      !visible.some((q) => Math.abs(p.x - q.x) < (q.isDepot ? 41 : 28) && Math.abs(p.y - q.y) < 24)
    ) ?? candidates[0]!;
    labels.push({ x, y });
    const colour = vehicle.phase === "broken_down" ? "#ff7373" : vehicleColour(index);
    return `<g><path d="M${m.x} ${m.y} L${x} ${y}" stroke="${colour}" stroke-width="1.25" />
      <circle cx="${m.x}" cy="${m.y}" r="4" fill="${colour}" stroke="#10141a"/>
      <rect x="${x - 14}" y="${y - 10}" width="28" height="20" rx="6" fill="${colour}" />
      <text class="van-label" x="${x}" y="${y + 4}">${escapeHtml(m.vehicleId)}</text></g>`;
  }).join("");

  const alerts = state.dispatch?.roads.filter((road) => road.status === "closed" ||
    road.currentWeight !== edges.get(road.id)?.weight) ?? [];
  const locations = project ? `<div class="street-key">
    <strong>Delivery points</strong>
    ${scenario.nodes.filter((node) => stops.has(node.id)).map((node) =>
      `<div><b>${escapeHtml(node.id)}</b><span>${escapeHtml(node.label ?? "Added order")}</span></div>`).join("")}
    <small>White arrow shows the selected road direction. Times are estimates.</small>
    <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>
  </div>` : "";
  return `<div class="panel-title"><h2>${project ? "Greater Noida" : "Road network"}</h2>
    <span class="muted">${project ? scenario.edges.length + " directed roads · " : ""}${alerts.filter((r) => r.status === "closed").length} closed</span></div>
    ${project ? '<div class="street-view">' : ""}
    <svg viewBox="0 0 ${width} ${height}" class="map" role="img" aria-label="Live directed routes and vehicle positions">
      <g fill="none" stroke-linejoin="round" stroke-linecap="round">${base.join("")}${paths.join("")}${disruptions.join("")}${previews.join("")}
        ${project ? '<path id="street-arrow" d="M-4 -4L5 0L-4 4Z" fill="white" stroke="#10161e" visibility="hidden"/>' : ""}
      </g>${markers}${nodes}
    </svg>${project ? locations + "</div>" : ""}
    <div class="legend">${view.vehicles.map((v, i) =>
      `<span style="--route:${vehicleColour(i)}">${escapeHtml(v.vehicleId)}</span>`).join("")}
      <small>Arrows show remaining routes</small></div>
    ${alerts.length ? `<div class="road-alert">${alerts.map((r) => escapeHtml(r.id.replace("-", " → ") +
      (r.status === "closed" ? " closed" : " · " + Number(r.currentWeight?.toFixed(2)) + " min"))).join(" &nbsp; / &nbsp; ")}</div>` : ""}`;
}
