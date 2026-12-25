import { describe, expect, it } from "vitest";

import {
  OperationalEventOrchestrator,
  type OrchestratedEventResult,
  type RepairReport,
  type UnreachablePolicy,
} from "./eventOrchestrator.js";
import { checkFleetInvariants, type FleetInvariantViolation } from "./fleetInvariants.js";
import type { OperationalEvent } from "./operationalEvents.js";
import { RoadGraph } from "./RoadGraph.js";
import { SimulationEngine } from "./simulation.js";
import type { Order, Route, Vehicle } from "./types.js";

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

/**
 * Both directions: D-A 4, A-B 3, B-C 2, C-D 4, D-P 4, P-Q 2, Q-D 3, Q-C 2.
 *
 * v1 serves A, B, C: at A t=4, at B t=7, at C t=9, home t=13.
 * v2 serves P, Q:    at P t=4, at Q t=6, home t=9.
 */
function buildGraph(): RoadGraph {
  const graph = new RoadGraph();
  for (const id of ["D", "A", "B", "C", "P", "Q"]) {
    graph.addNode({ id, lat: 0, lng: 0 });
  }
  const pairs: [string, string, number][] = [
    ["D", "A", 4], ["A", "B", 3], ["B", "C", 2], ["C", "D", 4],
    ["D", "P", 4], ["P", "Q", 2], ["Q", "D", 3], ["Q", "C", 2],
  ];
  for (const [a, b, weight] of pairs) {
    graph.addEdge({ id: `${a}-${b}`, fromNodeId: a, toNodeId: b, baseWeight: weight });
    graph.addEdge({ id: `${b}-${a}`, fromNodeId: b, toNodeId: a, baseWeight: weight });
  }
  return graph;
}

const ORDERS: readonly Order[] = ["A", "B", "C", "P", "Q"].map((id) => ({
  id,
  nodeId: id,
  demand: 1,
  status: "pending",
}));
const vehicle = (id: string, capacity = 10): Vehicle => ({ id, label: id, capacity, depotId: "d1", status: "idle" });

function route(vehicleId: string, ...orderIds: readonly string[]): Route {
  return {
    id: `route-${vehicleId}`,
    vehicleId,
    version: 1,
    stops: orderIds.map((orderId, index) => ({ orderId, sequenceNo: index + 1 })),
  };
}

interface Harness {
  readonly engine: SimulationEngine;
  readonly graph: RoadGraph;
  readonly orchestrator: OperationalEventOrchestrator;
  readonly vehicles: readonly Vehicle[];
  /** Violations seen right before each insertion or release, i.e. between transactions. */
  readonly between: FleetInvariantViolation[];
}

function harness(
  options: {
    readonly vehicles?: readonly Vehicle[];
    readonly routes?: readonly Route[];
    readonly policy?: UnreachablePolicy;
    readonly serviceTimePerStop?: number;
  } = {},
): Harness {
  const graph = buildGraph();
  const vehicles = options.vehicles ?? [vehicle("v1"), vehicle("v2")];
  const engine = new SimulationEngine({
    graph,
    depot: { id: "d1", name: "Depot", nodeId: "D" },
    routes: options.routes ?? [route("v1", "A", "B", "C"), route("v2", "P", "Q")],
    orders: ORDERS,
    vehicles,
    closedEdgePolicy: "block",
    serviceTimePerStop: options.serviceTimePerStop ?? 0,
  });
  engine.start();
  const orchestrator = new OperationalEventOrchestrator({
    engine,
    graph,
    orders: ORDERS,
    vehicles,
    ...(options.policy === undefined ? {} : { unreachablePolicy: options.policy }),
  });
  const h: Harness = { engine, graph, orchestrator, vehicles, between: [] };
  for (const name of ["replaceCommittedPlan", "releaseOrder"] as const) {
    const original = engine[name].bind(engine) as (request: never) => unknown;
    (engine as unknown as Record<string, unknown>)[name] = (request: never) => {
      h.between.push(...check(h));
      return original(request);
    };
  }
  return h;
}

function check(h: Harness): readonly FleetInvariantViolation[] {
  return checkFleetInvariants({
    snapshot: h.engine.getRouteProgressSnapshot(),
    graph: h.graph,
    orders: h.orchestrator.getOrders(),
    vehicles: h.vehicles,
    heldOrders: new Map(h.orchestrator.getUnreachableOrders().map((u) => [u.orderId, u.vehicleId])),
    unassignedOrders: new Set(h.orchestrator.getUnassignedOrders()),
    deliveries: h.engine.getState().deliveries,
    assignments: h.engine.getOrderAssignments(),
    brokenDownVehicleIds: new Set(
      h.orchestrator.getVehicles().filter((v) => v.status === "broken_down").map((v) => v.id),
    ),
  }).violations;
}

let counter = 0;
const id = (): string => `bd-${String(++counter)}`;
const breakdown = (vehicleId: string, t: number): OperationalEvent => ({ id: id(), type: "vehicle_broken_down", effectiveTime: t, vehicleId });
const close = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "road_closed", effectiveTime: t, edgeId });
const reopen = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "road_reopened", effectiveTime: t, edgeId });
const slow = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "travel_time_changed", effectiveTime: t, edgeId, multiplier: 1.5 });
const cancel = (orderId: string, t: number): OperationalEvent => ({ id: id(), type: "order_cancelled", effectiveTime: t, orderId });

type BreakdownReport = Extract<RepairReport, { status: "breakdown" }>;

function broke(result: OrchestratedEventResult): BreakdownReport {
  if (result.repair === null || result.repair.status !== "breakdown") {
    throw new Error(`no breakdown report: ${JSON.stringify(result)}`);
  }
  expect(result.repair.invariants.violations).toEqual([]);
  return result.repair;
}

/** Runs to `until`, checking every invariant at every half time unit. */
function runChecked(h: Harness, until = 60): void {
  for (let t = h.engine.getState().simTime + 0.5; t <= until; t += 0.5) {
    h.engine.advanceTo(t);
    expect(check(h), `t=${String(t)}`).toEqual([]);
    if (h.engine.getState().status === "completed") {
      return;
    }
  }
}

/** [order, vehicle, time] in delivery order. */
const deliveries = (h: Harness): [string, string, number][] =>
  h.engine.getState().deliveries.map((d) => [d.orderId, d.vehicleId, d.deliveredAtSimTime]);
const stops = (h: Harness, vehicleId: string): (string | null)[] | undefined =>
  h.engine
    .getRouteProgressSnapshot()
    .routes.find((r) => r.vehicleId === vehicleId)
    ?.legs.map((l) => l.arrivalOrderId);

// ---------------------------------------------------------------------------
// redistribution
// ---------------------------------------------------------------------------

describe("orchestrator breakdown (M9): redistribution", () => {
  it("moves every order the vehicle had not served to the cheapest place on the others", () => {
    for (const policy of ["keep_with_vehicle", "reassign"] as const) {
      const h = harness({ policy });
      const report = broke(h.orchestrator.handle(breakdown("v1", 5)));

      expect(report.breakdown).toEqual({
        vehicleId: "v1",
        kind: "stopped",
        routeId: "route-v1",
        legIndex: 1,
        edgeId: "A-B",
        nodeId: null,
        releasedOrders: ["B", "C"],
      });
      // v2 is on P-Q, the final edge into Q, so only Q -> D can change.
      //   B: c(Q,B) = 4, c(B,D) = 6, minus Q-D = 3           -> +7
      //   C: on the way from Q to B (and from B to D) already ->  0, earlier leg wins
      expect(report.assignments).toEqual([
        { orderId: "B", kind: "released", fromVehicleId: "v1" },
        { orderId: "C", kind: "released", fromVehicleId: "v1" },
        { orderId: "B", kind: "inserted", mode: "C", vehicleId: "v2", routeId: "route-v2", fromVersion: 1, toVersion: 2, delta: 7 },
        { orderId: "C", kind: "inserted", mode: "C", vehicleId: "v2", routeId: "route-v2", fromVersion: 2, toVersion: 3, delta: 0 },
      ]);
      expect(report.unassignedOrders).toEqual([]);
      expect(report.simulationEvents.map((e) => e.type)).toEqual(["vehicle.broken_down"]);
      expect(h.between).toEqual([]);
      expect(h.orchestrator.getVehicles().map((v) => [v.id, v.status])).toEqual([
        ["v1", "broken_down"],
        ["v2", "idle"],
      ]);

      runChecked(h);
      expect(deliveries(h)).toEqual([
        ["A", "v1", 4],
        ["P", "v2", 4],
        ["Q", "v2", 6],
        ["C", "v2", 8],
        ["B", "v2", 10],
      ]);
      expect(h.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 16 });
    }
  });

  it("respects capacity: what does not fit waits in the pool, and a later cancellation makes room", () => {
    // v2 carries P and Q and has room for one more.
    const h = harness({ vehicles: [vehicle("v1"), vehicle("v2", 3)] });
    const report = broke(h.orchestrator.handle(breakdown("v1", 5)));
    expect(report.assignments.slice(2)).toMatchObject([
      { orderId: "B", kind: "inserted", vehicleId: "v2" },
      { orderId: "C", kind: "still_unassigned" },
    ]);
    expect(report.unassignedOrders).toEqual(["C"]);
    expect(h.orchestrator.getOrders().find((o) => o.id === "C")?.status).toBe("pending");

    // B is now v2's; v1's abandoned leg to B must not be mistaken for it.
    const cancelled = h.orchestrator.handle(cancel("B", 5.5)).repair;
    expect(cancelled).toMatchObject({
      status: "cancellation",
      cancellation: { kind: "spliced", vehicleId: "v2", orderId: "B" },
      // c(Q,C) = 2, c(C,D) = 4, minus Q-D = 3.
      assignments: [{ orderId: "C", kind: "inserted", vehicleId: "v2", delta: 3 }],
      unassignedOrders: [],
      invariants: { violations: [] },
    });
    runChecked(h);
    expect(deliveries(h).map(([o, v]) => [o, v])).toEqual([["A", "v1"], ["P", "v2"], ["Q", "v2"], ["C", "v2"]]);
  });

  it("an order nobody can reach waits in the pool until a road reopens", () => {
    const h = harness();
    // Every road into B closes once v1 is already on A-B.
    h.orchestrator.handle(close("A-B", 5));
    h.orchestrator.handle(close("C-B", 5));
    const report = broke(h.orchestrator.handle(breakdown("v1", 5)));
    expect(report.assignments.slice(2)).toMatchObject([
      { orderId: "B", kind: "still_unassigned" },
      { orderId: "C", kind: "inserted", vehicleId: "v2", delta: 3 },
    ]);
    expect(h.orchestrator.handle(slow("D-A", 5.25)).repair).toMatchObject({
      status: "completed",
      assignments: [{ orderId: "B", kind: "still_unassigned" }],
      outcomes: [{ vehicleId: "v1", kind: "unchanged", reason: "NOTHING_MODIFIABLE" }, { vehicleId: "v2", kind: "unchanged" }],
    });
    expect(h.orchestrator.handle(reopen("C-B", 5.5)).repair).toMatchObject({
      assignments: [{ orderId: "B", kind: "inserted", vehicleId: "v2" }],
      unassignedOrders: [],
      invariants: { violations: [] },
    });
    runChecked(h);
    expect(deliveries(h).map(([o]) => o).sort()).toEqual(["A", "B", "C", "P", "Q"]);
  });

  it("a stop in service is lost and served again by another vehicle", () => {
    const h = harness({ serviceTimePerStop: 2 });
    const report = broke(h.orchestrator.handle(breakdown("v1", 5)));
    expect(report.breakdown).toMatchObject({ kind: "stopped", edgeId: null, nodeId: "A", releasedOrders: ["A", "B", "C"] });
    expect(report.unassignedOrders).toEqual([]);
    runChecked(h);
    expect(deliveries(h).map(([o, v]) => [o, v]).sort()).toEqual([
      ["A", "v2"], ["B", "v2"], ["C", "v2"], ["P", "v2"], ["Q", "v2"],
    ]);
  });

  it("releases orders the vehicle was holding as unreachable, whatever the policy", () => {
    const h = harness();
    // B is cut off while v1 is still on D-A, so v1 drops it and holds it.
    h.orchestrator.handle(close("A-B", 1));
    expect(h.orchestrator.handle(close("C-B", 1)).repair).toMatchObject({
      unreachableOrders: [{ orderId: "B", vehicleId: "v1" }],
    });
    const report = broke(h.orchestrator.handle(breakdown("v1", 2)));
    expect(report.breakdown).toMatchObject({ kind: "stopped", releasedOrders: ["A", "B", "C"] });
    expect(report.unreachableOrders).toEqual([]);
    expect(report.unassignedOrders).toEqual(["B"]);
    runChecked(h);
    expect(deliveries(h).map(([o]) => o).sort()).toEqual(["A", "C", "P", "Q"]);
  });

  it("does not release a cancelled stop the vehicle was still going to skip", () => {
    const h = harness();
    h.orchestrator.handle(cancel("B", 5)); // committed: v1 is on the final edge into B
    const report = broke(h.orchestrator.handle(breakdown("v1", 5.5)));
    expect(report.breakdown).toMatchObject({ releasedOrders: ["C"] });
    runChecked(h);
    expect(deliveries(h).map(([o]) => o)).not.toContain("B");
    expect(h.orchestrator.getOrders().find((o) => o.id === "B")?.status).toBe("cancelled");
  });

  it("a waiting order can be cancelled", () => {
    const h = harness({ vehicles: [vehicle("v1"), vehicle("v2", 2)] });
    expect(broke(h.orchestrator.handle(breakdown("v1", 5))).unassignedOrders).toEqual(["B", "C"]);
    expect(h.orchestrator.handle(cancel("C", 5.5)).repair).toMatchObject({
      status: "cancellation",
      cancellation: { orderId: "C", kind: "off_route", removedFromPool: false },
      unassignedOrders: ["B"],
      invariants: { violations: [] },
    });
    runChecked(h);
  });
});

// ---------------------------------------------------------------------------
// several breakdowns
// ---------------------------------------------------------------------------

describe("orchestrator breakdown (M9): several vehicles", () => {
  const three = {
    vehicles: [vehicle("v1"), vehicle("v2"), vehicle("v3")],
    routes: [route("v1", "A", "B"), route("v2", "P"), route("v3", "Q", "C")],
  };

  it("orders move on when the vehicle that took them breaks down too", () => {
    const h = harness(three);
    // t=1: A costs +5 after C on v3 (+8 on v2); B is then on the way C -> A.
    const first = broke(h.orchestrator.handle(breakdown("v1", 1)));
    expect(first.assignments.slice(2)).toMatchObject([
      { orderId: "A", kind: "inserted", vehicleId: "v3", delta: 5 },
      { orderId: "B", kind: "inserted", vehicleId: "v3", delta: 0 },
    ]);
    expect(stops(h, "v3")).toEqual(["Q", "C", "B", "A", null]);

    // t=3.5: v3 served Q and is on its way to C. Only v2 is left.
    const second = broke(h.orchestrator.handle(breakdown("v3", 3.5)));
    expect(second.breakdown).toMatchObject({ releasedOrders: ["A", "B", "C"] });
    expect(second.assignments.slice(3)).toMatchObject([
      { orderId: "A", kind: "inserted", vehicleId: "v2", delta: 8 },
      { orderId: "B", kind: "inserted", vehicleId: "v2", delta: 1 },
      { orderId: "C", kind: "inserted", vehicleId: "v2", delta: 0 },
    ]);
    expect(h.between).toEqual([]);
    runChecked(h);
    expect(deliveries(h)).toEqual([
      ["Q", "v3", 3],
      ["P", "v2", 4],
      ["C", "v2", 8],
      ["B", "v2", 10],
      ["A", "v2", 13],
    ]);
  });

  it("when the whole fleet is down the simulation ends and the pool keeps the orders", () => {
    const h = harness(three);
    broke(h.orchestrator.handle(breakdown("v1", 1)));
    broke(h.orchestrator.handle(breakdown("v2", 1)));
    const last = broke(h.orchestrator.handle(breakdown("v3", 1)));
    expect(last.assignments.slice(5).every((a) => a.kind === "still_unassigned")).toBe(true);
    expect(last.unassignedOrders).toEqual(["A", "B", "C", "P", "Q"]);
    expect(last.simulationEvents.map((e) => e.type)).toEqual(["vehicle.broken_down", "simulation.completed"]);
    expect(h.engine.getState()).toMatchObject({ status: "completed", deliveries: [] });
    expect(h.orchestrator.handle(slow("D-A", 2)).processing).toMatchObject({
      status: "time_not_reached",
      reason: "SIMULATION_COMPLETED_BEFORE_EVENT",
    });
  });
});

// ---------------------------------------------------------------------------
// nothing to stop, repeats, refusals and later events
// ---------------------------------------------------------------------------

describe("orchestrator breakdown (M9): edge cases", () => {
  it("a vehicle without a route is only marked in the registry", () => {
    const h = harness({ vehicles: [vehicle("v1"), vehicle("v2"), vehicle("v9")] });
    const report = broke(h.orchestrator.handle(breakdown("v9", 5)));
    expect(report).toMatchObject({
      breakdown: { vehicleId: "v9", kind: "not_active", reason: "NO_ROUTE", releasedOrders: [] },
      assignments: [],
      simulationEvents: [],
    });
    expect(h.orchestrator.getVehicles().find((v) => v.id === "v9")?.status).toBe("broken_down");
    runChecked(h);
    expect(deliveries(h)).toHaveLength(5);
  });

  it("a vehicle that completed its route stays completed, but gives up what it still holds", () => {
    const h = harness();
    for (const edgeId of ["P-Q", "D-Q", "C-Q"]) {
      h.orchestrator.handle(close(edgeId, 1)); // Q is cut off: v2 holds it
    }
    h.orchestrator.handle(reopen("C-Q", 8.25)); // v2 is home since t=8: too late for it
    expect(h.orchestrator.getUnreachableOrders()).toEqual([{ orderId: "Q", vehicleId: "v2" }]);

    const report = broke(h.orchestrator.handle(breakdown("v2", 8.5)));
    expect(report.breakdown).toEqual({ vehicleId: "v2", kind: "not_active", reason: "ROUTE_COMPLETED", releasedOrders: ["Q"] });
    // v1 is on the final edge into C: c(C,Q) = 2, c(Q,D) = 3, minus C-D = 4.
    expect(report.assignments).toMatchObject([
      { orderId: "Q", kind: "released", fromVehicleId: "v2" },
      { orderId: "Q", kind: "inserted", vehicleId: "v1", delta: 1 },
    ]);
    expect(h.engine.getState().vehicles[1]?.phase).toBe("completed");
    runChecked(h);
    expect(deliveries(h).at(-1)).toEqual(["Q", "v1", 11]);
  });

  it("a completed vehicle gives up only its own held orders, not another vehicle's", () => {
    const h = harness();
    for (const edgeId of ["P-Q", "D-Q", "C-Q", "A-B", "C-B"]) {
      h.orchestrator.handle(close(edgeId, 1)); // v2 holds Q, v1 holds B
    }
    h.orchestrator.handle(reopen("C-Q", 8.25));
    const report = broke(h.orchestrator.handle(breakdown("v2", 8.5)));
    expect(report.breakdown).toMatchObject({ reason: "ROUTE_COMPLETED", releasedOrders: ["Q"] });
    expect(report.assignments.map((x) => [x.orderId, x.kind])).toEqual([["Q", "released"], ["Q", "inserted"]]);
    expect(report.unreachableOrders).toEqual([{ orderId: "B", vehicleId: "v1" }]);
    expect(report.unassignedOrders).toEqual([]);
    runChecked(h);
    expect(deliveries(h).map(([o, v]) => [o, v])).toEqual([["A", "v1"], ["P", "v2"], ["C", "v1"], ["Q", "v1"]]);
  });

  it("a second breakdown of the same vehicle is a no-op; unknown vehicles are rejected", () => {
    const h = harness();
    broke(h.orchestrator.handle(breakdown("v1", 5)));
    const events = h.engine.getEvents().length;
    expect(h.orchestrator.handle(breakdown("v1", 5))).toMatchObject({ processing: { status: "no_op" }, repair: null });
    expect(h.orchestrator.handle(breakdown("v7", 5))).toMatchObject({
      processing: { status: "rejected", reason: "UNKNOWN_VEHICLE" },
      repair: null,
    });
    expect(h.engine.getEvents()).toHaveLength(events);
  });

  it("closing or reopening a road on the abandoned route touches nobody", () => {
    const h = harness({ vehicles: [vehicle("v1"), vehicle("v2", 2)] });
    broke(h.orchestrator.handle(breakdown("v1", 5)));
    for (const event of [close("B-C", 5.25), reopen("B-C", 5.5)]) {
      const report = h.orchestrator.handle(event).repair;
      expect(report).toMatchObject({ status: "completed", fallbacks: [], invariants: { violations: [], hazards: [] } });
      expect(report?.status === "completed" && report.outcomes.map((o) => o.kind)).toEqual(["unchanged", "unchanged"]);
    }
    expect(h.engine.getRouteProgressSnapshot().routes.map((r) => r.version)).toEqual([1, 1]);
  });

  it("an engine refusal releases nothing, is reported, and the invariants flag the disagreement", () => {
    const h = harness();
    (h.engine as unknown as Record<string, unknown>)["breakDownVehicle"] = () => ({
      ok: false,
      reason: "PROGRESS_MISMATCH",
      detail: "refused by the test",
    });
    const result = h.orchestrator.handle(breakdown("v1", 5));
    expect(result.repair).toMatchObject({
      status: "breakdown",
      breakdown: { vehicleId: "v1", kind: "failed", reason: "PROGRESS_MISMATCH", detail: "refused by the test" },
      assignments: [],
      unassignedOrders: [],
      invariants: { ok: false, violations: [{ invariant: "VEHICLE_STATUS", vehicleId: "v1" }] },
    });
    expect(h.engine.getOrderAssignments().filter((a) => a.vehicleId === "v1")).toHaveLength(3);
  });

  it("a refused insertion leaves the order in the pool for the next event", () => {
    const h = harness();
    const original = h.engine.replaceCommittedPlan.bind(h.engine);
    let refusals = 1;
    h.engine.replaceCommittedPlan = (request) =>
      refusals-- > 0 ? { ok: false, reason: "STALE_ROUTE", detail: "refused by the test" } : original(request);
    const report = broke(h.orchestrator.handle(breakdown("v1", 5)));
    expect(report.assignments.slice(2)).toMatchObject([
      { orderId: "B", kind: "insert_failed", reason: "STALE_ROUTE" },
      { orderId: "C", kind: "inserted", vehicleId: "v2" },
    ]);
    expect(report.unassignedOrders).toEqual(["B"]);
    expect(h.orchestrator.handle(slow("D-A", 5.5)).repair).toMatchObject({
      assignments: [{ orderId: "B", kind: "inserted", vehicleId: "v2" }],
      unassignedOrders: [],
    });
    runChecked(h);
    expect(deliveries(h)).toHaveLength(5);
  });
});
