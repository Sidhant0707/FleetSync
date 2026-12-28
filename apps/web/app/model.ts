import type {
  EdgeDto,
  EventDto,
  NodeDto,
  OrderStatusDto,
  ScenarioDto,
  SimulationStateDto as State,
} from "../src/apiTypes";
import type { Frame } from "../src/liveFeed";
import { buildDashboardView } from "../src/viewModel";

export const colors = ["#008478", "#2256d7", "#7849af", "#b55616"];
export const commands = {
  road_closed: "Close road",
  road_reopened: "Reopen road",
  travel_time_changed: "Change travel time",
  vehicle_broken_down: "Report breakdown",
  vehicle_available: "Return van to service",
  order_created: "Create order",
  order_cancelled: "Cancel order",
};
export type Command = keyof typeof commands;
export const isRoad = (cmd?: Command) =>
  cmd === "road_closed" || cmd === "road_reopened" || cmd === "travel_time_changed";
export const orderName = (id: string) => (/^o\d+$/.test(id) ? "Order " + id.slice(1) : id);
export const location = (n?: NodeDto) => n?.label?.replace(/ vicinity$/, "") ?? n?.id ?? "Depot";
export const matches = (text: string, query: string) => {
  const clean = (s: string) => s.toLowerCase().replace(/[\s\W_]+/g, "");
  return clean(text).includes(clean(query));
};
export function clock(min: number, full = false) {
  const s = Math.round(min * 60),
    digits = (v: number) => String(v).padStart(2, "0");
  return (
    (full ? digits(Math.floor(s / 3600)) + ":" : "") +
    digits(Math.floor(s / 60) % (full ? 60 : Infinity)) +
    ":" +
    digits(s % 60)
  );
}
export function duration(minutes: number) {
  const n = Math.round(Math.abs(minutes) * 60);
  return Math.floor(n / 60) + "m " + String(n % 60).padStart(2, "0") + "s";
}
export function roadsFor(s: State, sc: ScenarioDto, cmd: Command) {
  const future = new Set(
    s.dispatch?.routes.flatMap((r) => {
      const v = s.vehicles.find((v) => v.vehicleId === r.vehicleId);
      if (!v || s.dispatch?.brokenVehicleIds.includes(v.vehicleId)) return [];
      return r.legs.flatMap((l) => l.edgeIds).slice(v.completedEdgeIds.length + Number(!!v.currentEdgeId));
    }),
  );
  const closed = new Set(s.dispatch?.roads.filter((e) => e.status === "closed").map((e) => e.id));
  return sc.edges
    .filter((e) => closed.has(e.id) === (cmd === "road_reopened"))
    .sort((a, b) => Number(future.has(b.id)) - Number(future.has(a.id)));
}
export function relatedRoads(edges: readonly EdgeDto[], road: EdgeDto) {
  return edges.filter(
    (e) =>
      (e.fromNodeId === road.fromNodeId && e.toNodeId === road.toNodeId) ||
      (e.fromNodeId === road.toNodeId && e.toNodeId === road.fromNodeId),
  );
}
export function status(o: OrderStatusDto, s: State) {
  if (o.delivered) return "Delivered";
  if (o.status === "cancelled") return "Cancelled";
  if (o.status === "unreachable" || s.dispatch?.unreachableOrders.some((u) => u.orderId === o.orderId))
    return "Unreachable";
  if (s.dispatch?.unassignedOrders.includes(o.orderId)) return "Unassigned";
  if (o.inService) return "In service";
  return s.vehicles.some(
    (v) => v.routeId === o.assignedRouteId && v.nextStopSequenceNo === o.sequenceNo && o.sequenceNo != null,
  )
    ? "Next stop"
    : o.status === "assigned"
      ? "Assigned"
      : "Pending";
}
export function model(scenario: ScenarioDto, frame: Frame) {
  const state = frame.state,
    live = state.dispatch!,
    events = frame.events.events;
  const nodes = new Map(scenario.nodes.map((n) => [n.id, n]));
  const edges = new Map(scenario.edges.map((e) => [e.id, e]));
  const names = new Map(scenario.vehicles.map((v) => [v.id, v.label]));
  const name = (id: string) => names.get(id) ?? id;
  const place = (id: string) => location(nodes.get(id));
  const color = (id: string) =>
    colors[scenario.vehicles.findIndex((v) => v.id === id) % colors.length] ?? "#526275";
  const routeFor = (id: string) => live.routes.find((r) => r.vehicleId === id);
  const vanFor = (o: OrderStatusDto) =>
    o.deliveredByVehicleId ?? live.routes.find((r) => r.routeId === o.assignedRouteId)?.vehicleId;
  const next = (id: string) => {
    const v = state.vehicles.find((v) => v.vehicleId === id);
    return v && !live.brokenVehicleIds.includes(id)
      ? state.orders.find(
          (o) =>
            o.assignedRouteId === v.routeId &&
            o.sequenceNo === v.nextStopSequenceNo &&
            o.sequenceNo != null &&
            !o.delivered &&
            o.status !== "cancelled",
        )
      : undefined;
  };
  const view = buildDashboardView(scenario, state, []);
  const active = state.vehicles.filter((v) =>
    ["traveling", "waiting", "servicing", "blocked"].includes(v.phase),
  ).length;
  const timed = state.orders.filter((o) => o.delivered && o.late != null);
  const onTime = timed.length
    ? Math.round((timed.filter((o) => o.late === 0).length / timed.length) * 100) + "%"
    : "—";
  // Only road runs have physical distances. The state holds the current trip per vehicle.
  const metres = state.vehicles.reduce(
    (sum, v) =>
      sum +
      v.completedEdgeIds.reduce((n, id) => n + (edges.get(id)?.street?.metres ?? 0), 0) +
      (edges.get(v.currentEdgeId ?? "")?.street?.metres ?? 0) * v.edgeProgress,
    0,
  );
  const activity = events
    .filter((e) => e.source !== "system" || !e.type.startsWith("vehicle.edge_"))
    .reverse();
  function title(e: EventDto) {
    if (e.source === "operator") return commands[e.type as Command] ?? e.type;
    if (e.source === "decision") return "Dispatch decision";
    if (e.type === "order.served" && e.orderId) return orderName(e.orderId) + " delivered";
    return e.type.replaceAll(/[._]/g, " ").replace(/^./, (c) => c.toUpperCase());
  }
  const detail = (e: EventDto) =>
    [
      e.vehicleId && name(e.vehicleId),
      e.orderId && e.type !== "order.served" && orderName(e.orderId),
      e.edgeId?.replace("-", " → ") ?? (e.nodeId && place(e.nodeId)),
      e.detail,
    ]
      .filter(Boolean)
      .join(" · ");
  return {
    scenario,
    state,
    frame,
    live,
    events,
    nodes,
    edges,
    name,
    place,
    color,
    routeFor,
    vanFor,
    next,
    view,
    active,
    onTime,
    metres,
    activity,
    title,
    detail,
  };
}
export type Model = ReturnType<typeof model>;
