import { describe, it, expect } from "vitest";
import { clock, duration, relatedRoads, matches, status, roadsFor } from "./model";
import { geometry, position, nearest, world } from "./geometry";
import type { ScenarioDto, SimulationStateDto, VehicleDto, OrderStatusDto } from "../src/apiTypes";

const edge = {
  id: "A-B",
  fromNodeId: "A",
  toNodeId: "B",
  weight: 1,
  street: { shape: [[77, 29]], metres: 22, name: "Bend", wayId: "7", oneWay: false },
};
const reverse = { ...edge, id: "B-A", fromNodeId: "B", toNodeId: "A" };
const parallel = { ...edge, id: "A-B.2", street: { ...edge.street, shape: [] } };
const map = {
  nodes: [
    { id: "A", lng: 77, lat: 28 },
    { id: "B", lng: 78, lat: 29 },
  ],
  edges: [edge, reverse, parallel],
} as unknown as ScenarioDto;
const state = {
  vehicles: [],
  dispatch: {
    routes: [],
    roads: [{ id: "A-B", status: "closed" }],
    unassignedOrders: ["p"],
    noDepotPathOrderIds: ["p"],
    unreachableOrders: [{ orderId: "u" }],
  },
} as unknown as SimulationStateDto;
describe("dispatch presentation", () => {
  it("rounds elapsed time only once at a minute boundary", () => {
    expect(clock(59.999, true)).toBe("01:00:00");
    expect(clock(61.5)).toBe("61:30");
    expect(duration(3.15 - 2.05)).toBe("1m 06s");
  });
  it("normalises display names and separators", () => {
    expect(matches("Kailash Hospital", "kailash-hos")).toBe(true);
    expect(matches("o13", "o17")).toBe(false);
  });
  it("preserves both orientations and the exact parallel ID", () => {
    expect(relatedRoads(map.edges, edge).map((e) => e.id)).toEqual(["A-B", "B-A", "A-B.2"]);
    expect(roadsFor(state, map, "road_reopened").map((e) => e.id)).toEqual(["A-B"]);
    expect(roadsFor(state, map, "road_closed").map((e) => e.id)).toEqual(["B-A", "A-B.2"]);
  });
  it("selects a preferred direction on a shared segment and respects curves", () => {
    const g = geometry(map);
    expect(nearest(g, world([77, 28.4]), 1e-6, new Set(["B-A"]))?.id).toBe("B-A");
    expect(nearest(g, world([77, 28.4]), 1e-6, new Set(["A-B"]))?.id).toBe("A-B");
    expect(nearest(g, world([77.5, 28.49]), 1e-5, new Set())?.id).toBe("A-B.2");
    expect(nearest(g, world([72, 30]), 1e-6, new Set())).toBeUndefined();
    const v = { currentEdgeId: "A-B", edgeProgress: 0.25 } as VehicleDto;
    expect(position(g, v).p?.x).toBeCloseTo(world([77, 28]).x, 8);
    expect(position(g, { ...v, edgeProgress: 1 }).p).toEqual(world([78, 29]));
  });
  it("separates free orders, unreachable assignments and terminal states", () => {
    const o = { orderId: "p" } as OrderStatusDto;
    expect(status(o, state)).toBe("Unassigned");
    expect(status({ ...o, orderId: "u" }, state)).toBe("Unreachable");
    expect(status({ ...o, status: "cancelled" }, state)).toBe("Cancelled");
    expect(status({ ...o, delivered: true }, state)).toBe("Delivered");
  });
});
