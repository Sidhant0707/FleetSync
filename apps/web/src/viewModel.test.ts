import { along, streetProjection } from "./streets.js";
import { commandFields, commandPayload } from "./dispatchControls.js";
import { renderNetwork } from "./network.js";
import { describe, expect, it } from "vitest";

import {
  buildDashboardView,
  computeLayout,
  computeVehicleMarker,
} from "./viewModel.js";

import type {
  EdgeDto,
  EventDto,
  NodeDto,
  ScenarioDto,
  SimulationStateDto,
  VehicleDto,
} from "./apiTypes.js";

function scenario(): ScenarioDto {
  return {
    name: "Test fleet",
    depot: {
      id: "depot-1",
      name: "Depot",
      nodeId: "D",
    },
    nodes: [
      { id: "D", lat: 0, lng: 0 },
      { id: "A", lat: 1, lng: 0 },
      { id: "B", lat: 1, lng: 1 },
    ],
    edges: [
      {
        id: "D-A",
        fromNodeId: "D",
        toNodeId: "A",
        weight: 4,
      },
      {
        id: "A-D",
        fromNodeId: "A",
        toNodeId: "D",
        weight: 4,
      },
      {
        id: "A-B",
        fromNodeId: "A",
        toNodeId: "B",
        weight: 2,
      },
      {
        id: "B-D",
        fromNodeId: "B",
        toNodeId: "D",
        weight: 6,
      },
    ],
    vehicles: [
      {
        id: "v1",
        label: "Van 1",
        capacity: 10,
      },
    ],
    orders: [
      {
        id: "o1",
        nodeId: "A",
        demand: 3,
      },
      {
        id: "o2",
        nodeId: "B",
        demand: 4,
      },
    ],
    routes: [
      {
        routeId: "route-v1",
        vehicleId: "v1",
        version: 1,
        stops: [
          {
            orderId: "o1",
            sequenceNo: 1,
            nodeId: "A",
          },
          {
            orderId: "o2",
            sequenceNo: 2,
            nodeId: "B",
          },
        ],
        legs: [
          {
            legIndex: 0,
            fromNodeId: "D",
            toNodeId: "A",
            arrivalOrderId: "o1",
            edgeIds: ["D-A"],
            duration: 4,
          },
          {
            legIndex: 1,
            fromNodeId: "A",
            toNodeId: "B",
            arrivalOrderId: "o2",
            edgeIds: ["A-B"],
            duration: 2,
          },
          {
            legIndex: 2,
            fromNodeId: "B",
            toNodeId: "D",
            arrivalOrderId: null,
            edgeIds: ["B-D"],
            duration: 6,
          },
        ],
        totalTravelTime: 12,
      },
    ],
    unassignedOrders: [],
    serviceTimePerStop: 0,
  };
}

function vehicle(
  overrides: Partial<VehicleDto> = {},
): VehicleDto {
  return {
    vehicleId: "v1",
    routeId: "route-v1",
    phase: "idle_at_depot",
    currentNodeId: "D",
    currentEdgeId: null,
    edgeElapsed: 0,
    edgeDuration: null,
    edgeProgress: 0,
    legIndex: 0,
    nextStopSequenceNo: 1,
    completedEdgeIds: [],
    servedOrderIds: [],
    totalTravelTime: 0,
    completedAtSimTime: null,
    ...overrides,
  };
}

function state(
  overrides: Partial<SimulationStateDto> = {},
): SimulationStateDto {
  return {
    status: "not_started",
    simTime: 0,
    depotNodeId: "D",
    completedAtSimTime: null,
    vehicles: [vehicle()],
    orders: [
      {
        orderId: "o1",
        nodeId: "A",
        demand: 3,
        assignedRouteId: "route-v1",
        sequenceNo: 1,
        delivered: false,
        deliveredAtSimTime: null,
        deliveredByVehicleId: null,
      },
      {
        orderId: "o2",
        nodeId: "B",
        demand: 4,
        assignedRouteId: "route-v1",
        sequenceNo: 2,
        delivered: false,
        deliveredAtSimTime: null,
        deliveredByVehicleId: null,
      },
    ],
    eventCount: 0,
    ...overrides,
  };
}

describe("computeLayout", () => {
  it("projects nodes into the SVG canvas and flags the depot", () => {
    const layout = computeLayout(
      scenario().nodes,
      "D",
    );

    expect(
      layout.find((node) => node.id === "D")?.isDepot,
    ).toBe(true);

    expect(
      layout.find((node) => node.id === "A")?.isDepot,
    ).toBe(false);

    expect(layout).toHaveLength(3);
  });

  it("returns an empty layout for no nodes", () => {
    expect(computeLayout([], "D")).toEqual([]);
  });
});

describe("computeVehicleMarker", () => {
  const nodes: readonly NodeDto[] = scenario().nodes;
  const edges: readonly EdgeDto[] = scenario().edges;
  const layout = computeLayout(nodes, "D");

  it("places a stationary vehicle at its node", () => {
    const marker = computeVehicleMarker(
      vehicle({
        currentNodeId: "A",
        currentEdgeId: null,
      }),
      layout,
      edges,
    );

    const nodeA = layout.find(
      (node) => node.id === "A",
    );

    expect(marker).toEqual({
      vehicleId: "v1",
      x: nodeA?.x,
      y: nodeA?.y,
    });
  });

  it("interpolates a vehicle along its current edge", () => {
    const marker = computeVehicleMarker(
      vehicle({
        currentNodeId: null,
        currentEdgeId: "D-A",
        edgeProgress: 0.25,
      }),
      layout,
      edges,
    );

    const from = layout.find(
      (node) => node.id === "D",
    )!;

    const to = layout.find(
      (node) => node.id === "A",
    )!;

    expect(marker?.x).toBeCloseTo(
      from.x + (to.x - from.x) * 0.25,
      5,
    );

    expect(marker?.y).toBeCloseTo(
      from.y + (to.y - from.y) * 0.25,
      5,
    );
  });

  it("returns null for an unknown edge", () => {
    const marker = computeVehicleMarker(
      vehicle({
        currentNodeId: null,
        currentEdgeId: "ghost-edge",
      }),
      layout,
      edges,
    );

    expect(marker).toBeNull();
  });
});

describe("buildDashboardView", () => {
  it("marks a fresh simulation as startable", () => {
    const view = buildDashboardView(
      scenario(),
      state(),
      [],
    );

    expect(view.statusLabel).toBe("Not started");
    expect(view.canStart).toBe(true);
    expect(view.canAdvance).toBe(false);
    expect(view.isCompleted).toBe(false);
    expect(view.deliveredCount).toBe(0);
    expect(view.orderCount).toBe(2);
  });

  it("reflects vehicle and route progress", () => {
    const view = buildDashboardView(
      scenario(),
      state({
        status: "running",
        simTime: 2,
        vehicles: [
          vehicle({
            phase: "traveling",
            currentNodeId: null,
            currentEdgeId: "D-A",
            edgeElapsed: 2,
            edgeDuration: 4,
            edgeProgress: 0.5,
            totalTravelTime: 2,
          }),
        ],
      }),
      [],
    );

    const vehicleView = view.vehicles[0];

    expect(vehicleView?.phaseLabel).toBe("Traveling");
    expect(vehicleView?.locationLabel).toBe(
      "On edge D-A",
    );
    expect(vehicleView?.edgeProgressPercent).toBe(50);
    expect(
      vehicleView?.routeProgressPercent,
    ).toBeCloseTo(16.67, 1);
  });

  it("shows a broken-down vehicle where it stopped, heading nowhere (M9)", () => {
    const view = buildDashboardView(
      scenario(),
      state({
        status: "running",
        simTime: 5,
        vehicles: [
          vehicle({
            phase: "broken_down",
            currentNodeId: null,
            currentEdgeId: "A-B",
            edgeElapsed: 1,
            edgeDuration: 2,
            edgeProgress: 0.5,
            legIndex: 1,
            nextStopSequenceNo: null,
            completedEdgeIds: ["D-A"],
            servedOrderIds: ["o1"],
            totalTravelTime: 5,
          }),
        ],
      }),
      [],
    );

    const vehicleView = view.vehicles[0];
    expect(vehicleView?.phaseLabel).toBe("Broken down");
    expect(vehicleView?.locationLabel).toBe("On edge A-B");
    expect(
      vehicleView?.chain.map((stop) => [stop.label, stop.state]),
    ).toEqual([
      ["Depot", "done"],
      ["o1", "done"],
      ["o2", "pending"],
      ["Depot", "pending"],
    ]);
  });

  it("shows delivered orders using backend data", () => {
    const view = buildDashboardView(
      scenario(),
      state({
        orders: [
          {
            orderId: "o1",
            nodeId: "A",
            demand: 3,
            assignedRouteId: "route-v1",
            sequenceNo: 1,
            delivered: true,
            deliveredAtSimTime: 4,
            deliveredByVehicleId: "v1",
          },
          {
            orderId: "o2",
            nodeId: "B",
            demand: 4,
            assignedRouteId: "route-v1",
            sequenceNo: 2,
            delivered: false,
            deliveredAtSimTime: null,
            deliveredByVehicleId: null,
          },
        ],
      }),
      [],
    );

    expect(view.deliveredCount).toBe(1);

    expect(view.orders[0]).toMatchObject({
      orderId: "o1",
      delivered: true,
      statusLabel: "Delivered at t=4 by v1",
    });

    expect(view.orders[1]).toMatchObject({
      orderId: "o2",
      delivered: false,
      statusLabel: "Pending",
    });
  });

  it("derives chain state from served orders", () => {
    const view = buildDashboardView(
      scenario(),
      state({
        vehicles: [
          vehicle({
            phase: "traveling",
            currentNodeId: null,
            currentEdgeId: "A-B",
            servedOrderIds: ["o1"],
          }),
        ],
      }),
      [],
    );

    expect(
      view.vehicles[0]?.chain.map(
        (stop) => stop.state,
      ),
    ).toEqual([
      "done",
      "done",
      "current",
      "pending",
    ]);
  });

  it("reports completion state correctly", () => {
    const view = buildDashboardView(
      scenario(),
      state({
        status: "completed",
        simTime: 12,
        completedAtSimTime: 12,
        vehicles: [
          vehicle({
            phase: "completed",
            currentNodeId: "D",
            currentEdgeId: null,
            servedOrderIds: ["o1", "o2"],
            totalTravelTime: 12,
            completedAtSimTime: 12,
          }),
        ],
        orders: [
          {
            orderId: "o1",
            nodeId: "A",
            demand: 3,
            assignedRouteId: "route-v1",
            sequenceNo: 1,
            delivered: true,
            deliveredAtSimTime: 6,
            deliveredByVehicleId: "v1",
          },
          {
            orderId: "o2",
            nodeId: "B",
            demand: 4,
            assignedRouteId: "route-v1",
            sequenceNo: 2,
            delivered: true,
            deliveredAtSimTime: 8,
            deliveredByVehicleId: "v1",
          },
        ],
      }),
      [],
    );

    expect(view.isCompleted).toBe(true);
    expect(view.canAdvance).toBe(false);
    expect(view.deliveredCount).toBe(2);
    expect(
      view.vehicles[0]?.routeProgressPercent,
    ).toBe(100);

    expect(
      view.vehicles[0]?.chain.every(
        (stop) => stop.state === "done",
      ),
    ).toBe(true);
  });

  it("renders event detail", () => {
    const events: readonly EventDto[] = [
      {
        seq: 4,
        simTime: 5,
        type: "order.served",
        vehicleId: "v1",
        orderId: "o1",
        edgeId: null,
        nodeId: "A",
      },
      {
        seq: 3,
        simTime: 5,
        type: "vehicle.edge_completed",
        vehicleId: "v1",
        orderId: null,
        edgeId: "D-A",
        nodeId: "A",
      },
    ];

    const view = buildDashboardView(
      scenario(),
      state(),
      events,
    );

    expect(view.events).toEqual([
      {
        seq: 4,
        simTime: 5,
        type: "order.served",
        detail: "v1 · order o1 · node A",
      },
      {
        seq: 3,
        simTime: 5,
        type: "vehicle.edge_completed",
        detail: "v1 · edge D-A",
      },
    ]);
  });

  it("does not fabricate a vehicle position", () => {
    const view = buildDashboardView(
      scenario(),
      state({
        vehicles: [
          vehicle({
            currentNodeId: null,
            currentEdgeId: null,
          }),
        ],
      }),
      [],
    );

    expect(view.markers).toEqual([]);
  });
});
describe("live dispatch dashboard", () => {
  function live(): NonNullable<SimulationStateDto["dispatch"]> {
    const demo = scenario();
    return {
      routes: demo.routes.map((r) => ({ ...r, version: 4, trip: 2, stops: [...r.stops].reverse() })),
      roads: demo.edges.map((e) => ({ id: e.id, status: "open", currentWeight: e.weight })),
      brokenVehicleIds: [], unassignedOrders: [], noDepotPathOrderIds: [], unreachableOrders: [],
      nextWakeUp: null, canPlay: true, canClose: false,
    };
  }

  it("travels along the street geometry, even across zero-length segments", () => {
    const points = [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 3, y: 0 }, { x: 3, y: 5 }];
    expect(along(points, 0)).toEqual(points[0]);
    expect(along(points, 0.5)).toEqual({ x: 3, y: 1 });
    expect(along(points, 1)).toEqual(points.at(-1));
    const van = vehicle({ currentNodeId: null, currentEdgeId: "D-A", edgeProgress: 0.5 });
    const street = { name: "Bend", shape: [[3, 0]], metres: 80, wayId: "7", oneWay: true };
    const layout = [{ id: "D", isDepot: true, x: 0, y: 0 }, { id: "A", isDepot: false, x: 3, y: 5 }];
    const edge = { ...scenario().edges[0]!, street };
    expect(computeVehicleMarker(van, layout, [edge], (x, y) => ({ x, y }))).toMatchObject({ x: 3, y: 1 });
  });

  it("keeps north up and scales longitude at the central latitude", () => {
    const project = streetProjection([{ id: "D", lat: 59, lng: 1 }, { id: "A", lat: 61, lng: 5 }]);
    const sw = project(1, 59), ne = project(5, 61);
    expect(ne.y).toBeLessThan(sw.y);
    expect(ne.x - sw.x).toBeCloseTo(sw.y - ne.y);
  });

  it("credits the extract, labels stops only and escapes imported road names", () => {
    const base = scenario();
    const street = { name: "<Road>", shape: [[0.2, 0.5]], metres: 20, wayId: "3", oneWay: true };
    const demo: ScenarioDto = {
      ...base, network: "greater-noida", nodes: [...base.nodes, { id: "N011", lat: 0.1, lng: 0.1 }],
      edges: base.edges.map((edge) => ({ ...edge, street })),
    };
    const model = state({ dispatch: live() });
    const markup = renderNetwork(buildDashboardView(demo, model, []), demo, model);
    expect(markup).toContain("© OpenStreetMap contributors");
    expect(markup).toContain('data-street="D-A"');
    expect(markup).not.toContain("N011");
    expect(markup).not.toContain("<Road>");
    expect(markup).not.toContain("NaN");
    const fields = commandFields("road_closed", demo, model);
    expect(fields).toContain("&lt;Road&gt; · 20 m · one-way");
    expect(commandFields("order_created", demo, model)).toContain("N011");
    expect(renderNetwork(buildDashboardView(base, model, []), base, model)).not.toContain("OpenStreetMap");
  });

  it("uses live stop order, version, trip and remaining roads after a repair", () => {
    const view = buildDashboardView(scenario(), state({
      status: "running", dispatch: live(),
      vehicles: [vehicle({ phase: "traveling", completedEdgeIds: ["D-A"] })],
    }), []);
    expect(view.vehicles[0]).toMatchObject({ trip: 2, version: 4, remainingEdges: ["A-B", "B-D"] });
    expect(view.vehicles[0]?.chain.map((s) => s.label)).toEqual(["Depot", "o2", "o1", "Depot"]);
  });

  it("shows a broken reserve and hides released stops and route lines", () => {
    const demo = scenario();
    const fleet = { ...demo, vehicles: [...demo.vehicles, { id: "v2", label: "Reserve", capacity: 10 }] };
    const view = buildDashboardView(fleet, state({
      status: "running", dispatch: { ...live(), brokenVehicleIds: ["v1", "v2"], canPlay: false, canClose: true },
    }), []);
    expect(view.vehicles.map((v) => v.phase)).toEqual(["broken_down", "broken_down"]);
    expect(view.vehicles.every((v) => !v.chain.length && !v.remainingEdges.length)).toBe(true);
    expect(view).toMatchObject({ canPlay: false, canClose: true, canAdvance: true });
  });

  it("keeps cancellations out of the chain and carries the actual late minutes", () => {
    const [a, b] = state().orders;
    const view = buildDashboardView(scenario(), state({
      dispatch: live(), orders: [
        { ...a!, status: "cancelled", assignedRouteId: null },
        { ...b!, status: "delivered", delivered: true, late: 3, window: { earliest: 9, latest: 12 } },
      ],
    }), []);
    expect(view.vehicles[0]?.chain.map((s) => s.label)).not.toContain("o1");
    expect(view.orders[0]?.statusLabel).toBe("Cancelled");
    expect(view.orders[1]).toMatchObject({ timing: "3 min late", windowLabel: "9–12" });
  });

  it("shows the operator and the resulting decision as separate entries", () => {
    const base = { simTime: 4, vehicleId: null, orderId: null, edgeId: null, nodeId: null };
    const view = buildDashboardView(scenario(), state(), [
      { ...base, seq: 1, source: "operator", type: "road_closed", edgeId: "A-B" },
      { ...base, seq: 2, source: "decision", type: "dispatch.decision", detail: "Detour via D" },
    ]);
    expect(view.events[0]).toMatchObject({ source: "operator", detail: "edge A-B" });
    expect(view.events[1]).toMatchObject({ source: "decision", detail: "Detour via D" });
  });

  it("uses the directed road state and escapes order IDs in the map and form", () => {
    const demo = scenario();
    const dispatch = live();
    const s = state({
      orders: [{ ...state().orders[0]!, orderId: '"><b>' }],
      dispatch: { ...dispatch, roads: dispatch.roads.map((r) =>
        r.id === "D-A" ? { ...r, status: "closed", currentWeight: null } : r) },
    });
    const map = renderNetwork(buildDashboardView(demo, s, []), demo, s);
    expect(map).toContain("D → A closed");
    expect(map).toContain("&lt;b&gt;");
    expect(commandFields("order_cancelled", demo, s)).not.toContain("<b>");
    expect(commandFields("road_reopened", demo, s)).toContain('value="D-A"');
    expect(commandFields("road_closed", demo, s)).not.toContain('value="D-A"');
    expect(commandFields("road_closed", demo, s)).toContain('value="A-D"');
  });

  it("handles zero-based windows, incomplete windows and optional estimates", () => {
    const fields = new FormData();
    fields.set("type", "order_created");
    fields.set("earliest", "0");
    expect(() => commandPayload(fields)).toThrow("both ends");
    fields.set("latest", "5");
    fields.set("demand", "3");
    expect(commandPayload(fields)).toEqual({ type: "order_created", window: { earliest: 0, latest: 5 }, demand: 3 });
    const breakdown = new FormData();
    breakdown.set("type", "vehicle_broken_down");
    breakdown.set("vehicleId", "v2");
    breakdown.set("expectedRepairDuration", "");
    expect(commandPayload(breakdown)).toEqual({ type: "vehicle_broken_down", vehicleId: "v2" });
  });
});
