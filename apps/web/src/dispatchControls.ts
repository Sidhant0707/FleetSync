import type { ScenarioDto, SimulationStateDto } from "./apiTypes.js";
import { streetName } from "./streets.js";
import { escapeHtml } from "./format.js";

const commands = [
  ["road_closed", "Close road"], ["road_reopened", "Reopen road"],
  ["travel_time_changed", "Change travel time"], ["vehicle_broken_down", "Report breakdown"],
  ["vehicle_available", "Return vehicle"], ["order_created", "Add order"],
  ["order_cancelled", "Cancel order"],
] as const;

function option(id: string, label: string): string {
  return '<option value="' + escapeHtml(id) + '">' + escapeHtml(label) + '</option>';
}

export function eventForm(): string {
  return `<form id="dispatch-form">
    <label>Event<select name="type">${commands.map(([key, label]) => option(key, label)).join("")}</select></label>
    <div id="fields"></div>
    <button class="primary" type="submit">Apply event</button>
  </form>`;
}

export function commandFields(type: string, scenario: ScenarioDto, state: SimulationStateDto): string {
  const live = state.dispatch!;
  const select = (name: string, label: string, choices: string, empty: string) =>
    `<label>${label}<select name="${name}" required>${choices || option("", empty)}</select></label>`;
  if (type === "order_created") {
    let n = state.orders.length + 1;
    while (state.orders.some((o) => o.orderId === "o" + n)) n++;
    return `<div class="pair"><label>Order ID<input name="orderId" required value="o${n}"></label>
      ${select("nodeId", "Node", scenario.nodes.filter((node) => node.id !== state.depotNodeId)
        .map((node) => option(node.id, node.label ? node.id + " · " + node.label : node.id)).join(""), "No stops")}</div>
      <label>Demand<input name="demand" type="number" min="0" step="any" required value="1"></label>
      <div class="pair"><label>Earliest (min)<input name="earliest" type="number" min="0" step="any" placeholder="Optional"></label>
      <label>Latest (min)<input name="latest" type="number" min="0" step="any" placeholder="Optional"></label></div>`;
  }
  if (type === "order_cancelled") {
    return select("orderId", "Order", state.orders
      .filter((o) => !o.delivered && !o.inService && o.status !== "cancelled")
      .map((o) => option(o.orderId, o.orderId + " · " + o.nodeId + " · " + (o.assignedRouteId ?? "unassigned")))
      .join(""), "No cancellable orders");
  }
  if (type === "vehicle_broken_down" || type === "vehicle_available") {
    const repair = type === "vehicle_available";
    return select("vehicleId", "Vehicle", scenario.vehicles
      .filter((v) => live.brokenVehicleIds.includes(v.id) === repair)
      .map((v) => option(v.id, v.label + " · " + v.id)).join(""),
      repair ? "No broken vehicles" : "No available vehicles") +
      (repair ? "" : `<label>Expected repair (min)<input name="expectedRepairDuration" type="number" min="0" step="any" placeholder="Optional estimate"></label>`);
  }

  // Suggest a modifiable edge first. The operator can also pick an in-flight road.
  const upcoming = new Set(live.routes.flatMap((route) => {
    const v = state.vehicles.find((item) => item.vehicleId === route.vehicleId);
    if (!v || v.phase === "broken_down") return [];
    return route.legs.flatMap((leg) => leg.edgeIds).slice(v.completedEdgeIds.length + Number(!!v.currentEdgeId));
  }));
  const map = new Map(scenario.edges.map((e) => [e.id, e]));
  const reopen = type === "road_reopened";
  const roads = live.roads.filter((r) => (r.status === "closed") === reopen)
    .sort((a, b) => Number(upcoming.has(b.id)) - Number(upcoming.has(a.id)));
  return select("edgeId", "Directed road", roads.map((r) => option(r.id,
    (map.get(r.id)?.street ? streetName(map.get(r.id)!) : r.id.replace("-", " → ")) +
    (r.currentWeight === null ? " · closed" : " · " + Number(r.currentWeight.toFixed(2)) + " min") +
    (upcoming.has(r.id) ? " · on route" : ""))).join(""), reopen ? "No closed roads" : "No open roads") +
    (scenario.network === "greater-noida" ? '<small id="street-detail" class="muted"></small>' : "") +
    (type === "travel_time_changed" ? `<label>Base time multiplier<input name="multiplier" type="number" min="0" step="any" value="2" required></label>` : "");
}

export function commandPayload(fields: FormData): Record<string, unknown> {
  const values = Object.fromEntries(fields);
  const payload: Record<string, unknown> = { type: values.type };
  for (const key of ["orderId", "nodeId", "vehicleId", "edgeId"]) {
    if (values[key]) payload[key] = values[key];
  }
  for (const key of ["demand", "multiplier", "expectedRepairDuration"]) {
    if (values[key]) payload[key] = Number(values[key]);
  }
  if (values.earliest || values.latest) {
    if (!values.earliest || !values.latest) throw new Error("Enter both ends of the delivery window.");
    payload.window = { earliest: Number(values.earliest), latest: Number(values.latest) };
  }
  return payload;
}
