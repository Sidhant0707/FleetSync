import { describe, expect, it } from "vitest";
import { createGreaterNoidaScenario } from "../demo/greaterNoida.js";
import { shortestPath } from "../domain/shortestPath.js";
import { PlaybackController } from "./playback.js";
import { SimulationService } from "./simulationService.js";

describe("Greater Noida street graph", () => {
  it("preserves the public extract, all parallel segments and positive travel times", () => {
    const { nodes, edges, graph } = createGreaterNoidaScenario();
    expect(nodes).toHaveLength(245);
    expect(edges).toHaveLength(569);
    expect(edges.filter((e) => e.id.includes("."))).toHaveLength(6);
    for (const n of nodes) {
      if (n.lat < 28.458 || n.lat > 28.476 || n.lng < 77.492 || n.lng > 77.516) throw Error(n.id);
    }
    for (const e of edges) {
      const road = graph.getEdge(e.id);
      if (road.baseWeight !== e.weight || !(e.weight > 0)) throw Error(e.id);
    }
    // Traverse in each direction from the depot to prove every return path.
    for (const reverse of [true, false]) {
      const reached = new Set(["D"]);
      for (const node of reached) {
        for (const e of edges) {
          if (node === (reverse ? e.toNodeId : e.fromNodeId)) reached.add(reverse ? e.fromNodeId : e.toNodeId);
        }
      }
      expect(reached.size).toBe(nodes.length);
    }
  });

  it("obeys the one-way Pari Chowk loop and converts seconds to minutes once", () => {
    const { graph } = createGreaterNoidaScenario();
    // 44.56 m at 12 km/h rounds to 13 s. The return takes 36 + 13 + 9 s.
    expect(graph.hasEdge("N006-F")).toBe(false);
    expect(shortestPath(graph, "F", "N006").distance).toBeCloseTo(13 / 60);
    const back = shortestPath(graph, "N006", "F");
    expect(back.edgePath).toEqual(["N006-N002", "N002-N004", "N004-F"]);
    expect(back.distance).toBeCloseTo(58 / 60);
    graph.closeEdge("N004-F");
    expect(shortestPath(graph, "D", "F").reachable).toBe(false);
    expect(shortestPath(graph, "F", "D").reachable).toBe(true);
    graph.reopenEdge("N004-F");
    expect(shortestPath(graph, "D", "F").distance).toBeCloseTo(377 / 60);
  });

  it("delivers all nine orders with one reserve van and allows normal close", () => {
    const service = SimulationService.dashboard();
    service.reset("greater-noida");
    expect(service.getScenario().unassignedOrders).toEqual([]);
    const start = service.start();
    expect(start.state.dispatch?.routes).toHaveLength(3);
    const { state } = service.advance(22);
    expect(state.orders.filter((o) => o.delivered)).toHaveLength(9);
    expect(state.dispatch?.canClose).toBe(true);
    expect(service.close().state.status).toBe("completed");
  });

  it("reroutes around one direction only, including after a reset on the same map", () => {
    const service = SimulationService.dashboard();
    service.reset("greater-noida");
    for (let i = 0; i < 2; i++) {
      const before = service.start().state;
      expect(before.vehicles.find((v) => v.vehicleId === "v1")?.currentEdgeId).toBe("D-N183");
      const id = "N183-N066";
      expect(before.dispatch?.roads.find((r) => r.id === id)?.status).toBe("open");
      const result = service.sendEvent({ type: "road_closed", edgeId: id });
      const after = result.state.dispatch!;
      expect(result.repair).toMatchObject({ invariants: { ok: true } });
      expect(after.roads.find((r) => r.id === "N066-N183")?.status).toBe("open");
      const route = after.routes.find((r) => r.vehicleId === "v1")!;
      expect(route.version).toBe(2);
      expect(route.legs[0]?.edgeIds[0]).toBe("D-N183");
      expect(route.legs.flatMap((l) => l.edgeIds)).not.toContain(id);
      service.reset();
      expect(service.getScenario().network).toBe("greater-noida");
      expect(service.getEvents().nextSeq).toBe(0);
    }
  });

  it("switches via the existing reset endpoint and rejects stale commands and bad network IDs", () => {
    const service = SimulationService.dashboard();
    const clock = new PlaybackController(service, () => {});
    const post = (path: string, body: unknown, run = clock.current.run_id) =>
      clock.handle({ method: "POST", path: "/api/simulation/" + path, body }, run);
    const original = clock.current.run_id;
    expect(clock.snapshot().scenario?.network).toBe("synthetic");
    post("start", {});
    const live = clock.current;
    for (const network of [null, "", 1, "missing", "__proto__", {}, []]) {
      expect(post("reset", { network }).status).toBe(400);
      expect(clock.current).toBe(live);
    }
    expect(post("reset", { network: "greater-noida" }).status).toBe(200);
    expect(clock.current.run_id).not.toBe(original);
    expect(clock.snapshot().scenario?.network).toBe("greater-noida");
    expect(post("start", {}, original).status).toBe(409);
    expect(post("start", {}).status).toBe(200);
    expect(post("events", { type: "road_closed", edgeId: "A-B" }).status).toBe(400);
    expect(post("reset", { network: "synthetic" }).status).toBe(200);
    expect(clock.snapshot().scenario?.nodes).toHaveLength(10);
    expect(clock.current).toMatchObject({ revision: 0, playing: false, state: { eventCount: 0 } });
    expect(() => SimulationService.live().reset("greater-noida")).toThrow("unavailable");
    clock.dispose();
  });
});
