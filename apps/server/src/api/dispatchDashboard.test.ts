import { describe, expect, it } from "vitest";
import { SimulationService } from "./simulationService.js";
import { PlaybackController } from "./playback.js";

describe("dashboard decision snapshots", () => {
  it("keeps the exact local repair, not a reconstruction from today's roads", () => {
    const controller = new PlaybackController(SimulationService.dashboard(), () => {});
    function post(action: string, body: unknown = {}) {
      return controller.handle({ method: "POST", path: "/api/simulation/" + action, body });
    }
    try {
      expect(post("reset", { network: "greater-noida" }).status).toBe(200);
      post("start");
      post("advance", { delta: 6 });
      const before = controller.snapshot();
      const close = { type: "road_closed", edgeId: "N046-H" };
      expect(post("events", close).status).toBe(200);
      const now = controller.snapshot(),
        impact = now.impact!;
      expect(now.events.events[impact.seq]).toMatchObject({ ...close, source: "operator", simTime: 6 });
      expect(impact.changes).toHaveLength(1);
      expect(impact.changes[0]).toMatchObject({
        mode: "Local repair",
        vehicleId: "v2",
        from: 1,
        to: 2,
        trip: 1,
        sameStops: true,
        stopCount: 3,
      });
      const leg = impact.changes[0]!.leg!;
      expect(leg.orderId).toBe("o7");
      expect(leg.previous * 60).toBeCloseTo(123);
      expect(leg.current * 60).toBeCloseTo(189);
      expect(leg.oldEdges).toContain("N046-H");
      expect(leg.newEdges).not.toContain("N046-H");
      expect(leg.oldEdges).toEqual(
        before.state.dispatch!.routes.find((r) => r.vehicleId === "v2")!.legs[1]!.edgeIds,
      );
      expect(now.state.dispatch?.roads.find((r) => r.id === "H-N046")?.status).toBe("open");
      post("advance", { delta: 1 });
      expect(controller.snapshot().impact).toEqual(impact);
      expect(post("events", { type: "road_closed", edgeId: "missing" }).status).toBe(400);
      expect(controller.snapshot().impact).toEqual(impact);
      post("events", { type: "road_reopened", edgeId: "N046-H" });
      expect(controller.snapshot().impact!.seq).toBeGreaterThan(impact.seq);
      post("reset");
      expect(controller.snapshot().impact).toBeUndefined();
    } finally {
      controller.dispose();
    }
  });
});
