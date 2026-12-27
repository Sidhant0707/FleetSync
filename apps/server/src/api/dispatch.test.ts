import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createFleetSyncServer } from "./httpServer.js";
import { handleApiRequest } from "./router.js";
import { SimulationService } from "./simulationService.js";

function running() {
  const s = SimulationService.live();
  s.start();
  return s;
}
const closure = { type: "road_closed", edgeId: "A-B" };
const breakdown = { type: "vehicle_broken_down", vehicleId: "v1" };
const added = { type: "order_created", orderId: "next", demand: 2, nodeId: "A" };
const order = (s: SimulationService, id: string) => s.getState().orders.find((o) => o.orderId === id)!;

describe("live dispatch", () => {
  it("leaves the original scenario and automatic completion available by default", () => {
    const s = new SimulationService();
    expect(s.start().state.dispatch).toBeUndefined();
    expect(() => s.sendEvent(closure)).toThrow("disabled");
    expect(s.advance(50).state.status).toBe("completed");
  });

  it("projects the committed detour without changing the initial plan or the in-flight duration", () => {
    const s = running();
    const original = s.getScenario();
    expect(original.vehicles).toHaveLength(4);
    expect(original.routes).toHaveLength(3);
    s.advance(2);
    s.sendEvent({ type: "travel_time_changed", edgeId: "D-A", multiplier: 3 });
    const { state, repair } = s.sendEvent(closure);
    expect(state.vehicles[0]).toMatchObject({ currentEdgeId: "D-A", edgeDuration: 4, edgeProgress: 0.5 });
    expect(state.dispatch!.roads.find((r) => r.id === "D-A")?.currentWeight).toBe(12);
    expect(state.dispatch!.roads.find((r) => r.id === "A-B")).toMatchObject({ status: "closed", currentWeight: null });
    expect(state.dispatch!.roads.find((r) => r.id === "B-A")?.status).toBe("open");
    expect(repair).toMatchObject({ status: "completed", invariants: { ok: true } });
    const route = state.dispatch!.routes[0]!;
    expect(route.version).toBeGreaterThan(1);
    expect(route.legs.flatMap((l) => l.edgeIds)).toEqual(["D-A", "A-C", "C-B", "B-A", "A-D"]);
    expect(route.stops.map((o) => o.orderId)).toEqual(["o1", "o3", "o2"]);
    expect(order(s, "o2").sequenceNo).toBe(3);
    expect(s.getScenario()).toEqual(original);
    // Arrive at A after 4, C after 4+1+5, B after 10+1+4. Late by 15-12.
    s.advance(14);
    expect(order(s, "o2")).toMatchObject({ deliveredAtSimTime: 16, late: 3, waited: 0 });
  });

  it("reports disconnection separately from pool ownership and reassigns on reopening", () => {
    const s = running();
    s.sendEvent(closure);
    const { state } = s.sendEvent({ ...closure, edgeId: "C-B" });
    expect(state.dispatch).toMatchObject({ unassignedOrders: ["o2"], unreachableOrders: [], noDepotPathOrderIds: ["o2"] });
    expect(order(s, "o2").assignedRouteId).toBeNull();
    const reopened = s.sendEvent({ type: "road_reopened", edgeId: "A-B" });
    expect(reopened.state.dispatch!.unassignedOrders).toEqual([]);
    expect(order(s, "o2").status).toBe("assigned");
    expect(reopened.events.events.at(-1)?.detail).not.toContain("No reroute needed");
  });

  it("allows manual stepping while blocked, stops play, and resumes on reopening", () => {
    const s = running();
    for (const edgeId of ["A-B", "A-D", "A-C", "A-J"]) s.sendEvent({ ...closure, edgeId });
    const { state } = s.advance(40);
    expect(state.vehicles[0]).toMatchObject({ phase: "blocked", currentNodeId: "A" });
    expect(state.dispatch).toMatchObject({ canPlay: false, canClose: false });
    expect(s.advance(1).state.simTime).toBe(41);
    expect(() => s.close()).toThrow(/blocked/);
    const resume = s.sendEvent({ type: "road_reopened", edgeId: "A-D" });
    expect(resume.state.dispatch!.canPlay).toBe(true);
    expect(resume.state.vehicles[0]?.currentEdgeId).toBe("A-D");
    expect(s.advance(50).state.orders.every((o) => o.delivered)).toBe(true);
  });

  it("releases only outstanding orders, sends the reserve, and repairs in place", () => {
    const s = running();
    s.advance(6);
    const { state, repair } = s.sendEvent(breakdown);
    expect(repair).toMatchObject({ status: "breakdown", breakdown: { releasedOrders: ["o2", "o3"] } });
    expect(state.dispatch!.brokenVehicleIds).toEqual(["v1"]);
    expect(order(s, "o1")).toMatchObject({ assignedRouteId: "route-v1", delivered: true });
    expect(order(s, "o2").assignedRouteId).toBe("route-v4");
    expect(state.dispatch!.routes.find((r) => r.vehicleId === "v4")?.trip).toBe(1);
    s.advance(2);
    const back = s.sendEvent({ type: "vehicle_available", vehicleId: "v1" });
    expect(back.state.vehicles[0]).toMatchObject({ phase: "traveling", currentEdgeId: "A-B", edgeElapsed: 1 });
    expect(back.state.dispatch!.brokenVehicleIds).toEqual([]);
  });

  it("keeps the estimate separate from an actual vehicle return", () => {
    const s = running();
    const stop = s.sendEvent({ ...breakdown, expectedRepairDuration: 2 });
    expect(stop.state.dispatch).toMatchObject({ nextWakeUp: 2, unassignedOrders: ["o1", "o2", "o3"] });
    const after = s.advance(3);
    expect(after.state.dispatch).toMatchObject({ nextWakeUp: null, brokenVehicleIds: ["v1"], unassignedOrders: [] });
    expect(after.events.events.some((e) => e.type === "vehicle.dispatched" && e.simTime === 2)).toBe(true);
    expect(order(s, "o2").assignedRouteId).toBe("route-v4");
  });

  it("distinguishes a broken reserve van from an available one", () => {
    const s = running();
    s.sendEvent({ ...breakdown, vehicleId: "v4" });
    s.sendEvent(breakdown);
    expect(s.getState().dispatch!.unassignedOrders).toEqual(["o1", "o2", "o3"]);
    s.sendEvent({ type: "vehicle_available", vehicleId: "v4" });
    expect(order(s, "o1").assignedRouteId).toBe("route-v4");
  });

  it("keeps the run open and advances through a scheduled second trip with earlier deliveries intact", () => {
    const s = running();
    expect(() => s.close()).toThrow();
    s.advance(21);
    expect(order(s, "o2")).toMatchObject({ deliveredAtSimTime: 10, waited: 1, late: 0 });
    expect(s.getState().dispatch).toMatchObject({ canClose: true, canPlay: false });
    const queued = s.sendEvent({ ...added, window: { earliest: 40, latest: 41 } });
    expect(queued.state.dispatch).toMatchObject({ nextWakeUp: 36, canPlay: true, canClose: false });
    expect(() => s.close()).toThrow();
    // 4 min drive, dispatch at 36, reach A at 40, service until 41.
    const { state, events } = s.advance(20);
    expect(events.events.some((e) => e.type === "vehicle.dispatched" && e.simTime === 36)).toBe(true);
    expect(state.dispatch!.routes[0]).toMatchObject({ trip: 2, version: 1 });
    expect(order(s, "next")).toMatchObject({ deliveredAtSimTime: 41, deliveredByVehicleId: "v1", late: 0 });
    expect(order(s, "o1")).toMatchObject({ deliveredAtSimTime: 5, assignedRouteId: "route-v1", sequenceNo: 1 });
    s.advance(4);
    expect(s.close().state.status).toBe("completed");
    expect(() => s.sendEvent(added)).toThrow();
    expect(() => s.close()).toThrow();
  });

  it("cancels committed, modifiable and pooled orders without losing the skip event", () => {
    const s = running();
    const cancel = (orderId: string) => s.sendEvent({ type: "order_cancelled", orderId });
    expect(cancel("o1").repair).toMatchObject({ cancellation: { kind: "skipped" } });
    expect(cancel("o3").repair).toMatchObject({ cancellation: { kind: "spliced" } });
    s.sendEvent({ ...added, demand: 11 });
    expect(cancel("next").repair).toMatchObject({ cancellation: { kind: "off_route" } });
    expect(cancel("next").status).toBe("no_op");
    expect(s.advance(6).events.events.some((e) => e.type === "order.skipped" && e.orderId === "o1")).toBe(true);
    for (const id of ["o1", "o3", "next"]) {
      expect(order(s, id)).toMatchObject({ status: "cancelled", delivered: false, assignedRouteId: null });
    }
    expect(s.getState().dispatch!.unassignedOrders).toEqual([]);
  });

  it("rejects delivered and in-service cancellations, and accepts later work", () => {
    const s = running();
    const cancel = () => s.sendEvent({ type: "order_cancelled", orderId: "o1" });
    s.advance(4);
    expect(order(s, "o1").inService).toBe(true);
    expect(cancel).toThrow("ORDER_IN_SERVICE");
    s.advance(1);
    expect(cancel).toThrow("ORDER_ALREADY_DELIVERED");
    expect(s.sendEvent(added).status).toBe("applied");
  });

  it("keeps a single contiguous cursor, distinguishes no-ops and resets all registries", () => {
    const s = SimulationService.live();
    const initial = s.getState();
    expect(() => s.sendEvent(closure)).toThrow();
    const cursor = s.start().events.nextSeq;
    s.sendEvent({ ...closure, id: "dispatch-1" });
    expect(s.sendEvent(closure).status).toBe("no_op");
    expect(() => s.sendEvent({ ...closure, id: "dispatch-1" })).toThrow("DUPLICATE_EVENT_ID");
    s.sendEvent(added);
    s.advance(20);
    const all = s.getEvents();
    expect(all.events.map((e) => e.seq)).toEqual(all.events.map((_, n) => n));
    expect(all.events[cursor]).toMatchObject({ type: "road_closed", source: "operator", simTime: 0 });
    expect(s.getEvents(cursor).events).toEqual(all.events.slice(cursor));
    expect(all.nextSeq).toBe(s.getState().eventCount);
    expect(s.reset()).toEqual({ state: initial, events: { nextSeq: 0, events: [] } });
    s.start();
    expect(s.sendEvent({ ...closure, id: "dispatch-1" }).status).toBe("applied");
  });

  it("rejects invalid commands without consuming IDs, advancing or changing the timeline", () => {
    const s = running();
    const before = s.getState();
    for (const body of [
      null, [], {}, "bad", { ...closure, edgeId: 1 }, { ...closure, id: " " },
      { ...closure, effectiveTime: 3 }, { ...closure, edgeId: "missing" },
      { ...added, orderId: "" }, { ...added, id: "retry", demand: 0 }, { ...added, nodeId: "unknown" },
      { ...added, window: null }, { ...added, window: { earliest: 5, latest: 2 } },
      { ...added, window: { earliest: 0 } }, { ...added, orderId: "o1" },
      { ...breakdown, expectedRepairDuration: -1 }, { ...breakdown, vehicleId: "bad" },
      { type: "travel_time_changed", edgeId: "A-B", multiplier: Infinity },
    ]) {
      const response = handleApiRequest(s, { method: "POST", path: "/api/simulation/events", body });
      expect([400, 409]).toContain(response.status);
      expect(s.getState()).toEqual(before);
    }
    expect(s.sendEvent({ ...added, id: "retry" }).status).toBe("applied");
  });

  it("serves the live lifecycle over HTTP, including errors, reports, cursors and reset", async () => {
    const server = createFleetSyncServer({ service: SimulationService.live() });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/simulation/";
    const post = (path: string, body: unknown = {}) => fetch(base + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const command = async (path: string, body: unknown = {}) =>
      (await (await post(path, body)).json()) as ReturnType<SimulationService["start"]>;
    try {
      expect((await post("events", closure)).status).toBe(409);
      const { events } = await command("start");
      expect((await post("events", { ...added, window: null })).status).toBe(400);
      const result = await command("events", closure);
      expect(result).toMatchObject({ status: "applied", repair: { invariants: { ok: true } } });
      expect(await (await fetch(base + "events?sinceSeq=" + events.nextSeq)).json()).toEqual(result.events);
      expect(await (await fetch(base + "state")).json()).toEqual(result.state);
      expect((await post("close")).status).toBe(409);
      await post("advance", { delta: 50 });
      expect((await command("close")).state.status).toBe("completed");
      expect((await command("reset")).state.status).toBe("not_started");
    } finally {
      server.close();
      await once(server, "close");
    }
  });
});
