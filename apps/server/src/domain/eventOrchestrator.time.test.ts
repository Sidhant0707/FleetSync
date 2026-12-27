import { describe, expect, it } from "vitest";

import {
  OperationalEventOrchestrator,
  PRODUCT_POLICIES,
  type AssignmentOutcome,
  type OperationalEventOrchestratorOptions,
  type OrchestratedEventResult,
  type RepairReport,
} from "./eventOrchestrator.js";
import { checkFleetInvariants } from "./fleetInvariants.js";
import type { OperationalEvent } from "./operationalEvents.js";
import { RoadGraph } from "./RoadGraph.js";
import { SimulationEngine } from "./simulation.js";
import type { Order, Route, SoftTimeWindow, Vehicle } from "./types.js";

/**
 * Both directions: D-A 4, A-B 3, B-C 2, C-D 4, D-P 4, P-Q 2, Q-D 3, Q-C 2.
 *
 * v1 serves A, B: at A t=4, at B t=7, home (through C) t=13.
 * v2 serves P:    at P t=4, home t=8.
 */
function buildGraph(): RoadGraph {
  const graph = new RoadGraph();
  for (const id of ["D", "A", "B", "C", "P", "Q"]) graph.addNode({ id, lat: 0, lng: 0 });
  for (const [a, b, weight] of [
    ["D", "A", 4], ["A", "B", 3], ["B", "C", 2], ["C", "D", 4], ["D", "P", 4], ["P", "Q", 2], ["Q", "D", 3], ["Q", "C", 2],
  ] as const) {
    graph.addEdge({ id: `${a}-${b}`, fromNodeId: a, toNodeId: b, baseWeight: weight });
    graph.addEdge({ id: `${b}-${a}`, fromNodeId: b, toNodeId: a, baseWeight: weight });
  }
  return graph;
}

type Policies = Omit<OperationalEventOrchestratorOptions, "engine" | "graph" | "orders" | "vehicles">;
const vehicle = (id: string, capacity = 10): Vehicle => ({ id, label: id, capacity, depotId: "d1", status: "idle" });
const win = (earliest: number, latest: number): SoftTimeWindow => ({ earliest, latest });
const order = (id: string, window?: SoftTimeWindow, nodeId = id): Order => ({
  id, nodeId, demand: 1, status: "pending", ...(window === undefined ? {} : { window }),
});
const route = (vehicleId: string, ...ids: readonly string[]): Route => ({
  id: `route-${vehicleId}`, vehicleId, version: 1, stops: ids.map((orderId, k) => ({ orderId, sequenceNo: k + 1 })),
});

function harness(options: {
  readonly orders?: readonly Order[];
  readonly routes?: readonly Route[];
  readonly vehicles?: readonly Vehicle[];
  readonly policies?: Policies;
  readonly service?: number;
} = {}) {
  const graph = buildGraph();
  const orders = options.orders ?? ["A", "B", "P"].map((id) => order(id));
  const vehicles = options.vehicles ?? [vehicle("v1"), vehicle("v2")];
  const policies = options.policies ?? PRODUCT_POLICIES;
  const engine = new SimulationEngine({
    graph, depot: { id: "d1", name: "Depot", nodeId: "D" }, routes: options.routes ?? [route("v1", "A", "B"), route("v2", "P")],
    orders, vehicles, closedEdgePolicy: "block", serviceTimePerStop: options.service ?? 0,
  });
  engine.start();
  const orchestrator = new OperationalEventOrchestrator({ engine, graph, orders, vehicles, ...policies });
  const violations = () =>
    checkFleetInvariants({
      snapshot: engine.getRouteProgressSnapshot(), graph, orders: orchestrator.getOrders(), vehicles,
      heldOrders: new Map(orchestrator.getUnreachableOrders().map((u) => [u.orderId, u.vehicleId])),
      unassignedOrders: new Set(orchestrator.getUnassignedOrders()),
      deliveries: engine.getState().deliveries, assignments: engine.getOrderAssignments(),
      brokenDownVehicleIds: new Set(orchestrator.getVehicles().filter((v) => v.status === "broken_down").map((v) => v.id)),
      time: {
        simTime: engine.getState().simTime,
        rules: { serviceTimePerStop: options.service ?? 0, maxRouteDuration: policies.maxRouteDuration ?? Number.POSITIVE_INFINITY, latenessWeight: 2 },
      },
    }).violations;
  return {
    engine, graph, orchestrator, violations,
    handle: (event: OperationalEvent): OrchestratedEventResult => {
      const result = orchestrator.handle(event);
      expect(result.processing.status, JSON.stringify(result.processing)).toBe("applied");
      expect(violations()).toEqual([]);
      return result;
    },
    /** orderId -> when it was delivered, in order of delivery. */
    delivered: () => engine.getState().deliveries.map((d) => [d.orderId, d.vehicleId, d.deliveredAtSimTime]),
    version: (vehicleId: string) => engine.getRouteProgressSnapshot().routes.find((r) => r.vehicleId === vehicleId)?.version,
  };
}

let counter = 0;
const id = (): string => `tt-${String(++counter)}`;
const slow = (edgeId: string, t: number, multiplier: number): OperationalEvent => ({ id: id(), type: "travel_time_changed", effectiveTime: t, edgeId, multiplier });
const created = (orderId: string, nodeId: string, t: number, window?: SoftTimeWindow): OperationalEvent => ({
  id: id(), type: "order_created", effectiveTime: t, orderId, nodeId, demand: 1, ...(window === undefined ? {} : { window }),
});
const cancel = (orderId: string, t: number): OperationalEvent => ({ id: id(), type: "order_cancelled", effectiveTime: t, orderId });
const breakdown = (vehicleId: string, t: number, expectedRepairDuration?: number): OperationalEvent => ({
  id: id(), type: "vehicle_broken_down", effectiveTime: t, vehicleId, ...(expectedRepairDuration === undefined ? {} : { expectedRepairDuration }),
});
const available = (vehicleId: string, t: number): OperationalEvent => ({ id: id(), type: "vehicle_available", effectiveTime: t, vehicleId });
const close = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "road_closed", effectiveTime: t, edgeId });
const reopen = (edgeId: string, t: number): OperationalEvent => ({ id: id(), type: "road_reopened", effectiveTime: t, edgeId });

const assignmentsOf = (result: OrchestratedEventResult): readonly AssignmentOutcome[] =>
  result.repair !== null && "assignments" in result.repair ? result.repair.assignments : [];
const report = <S extends RepairReport["status"]>(result: OrchestratedEventResult, status: S): Extract<RepairReport, { status: S }> => {
  if (result.repair?.status !== status) throw new Error(JSON.stringify(result.repair));
  return result.repair as Extract<RepairReport, { status: S }>;
};

describe("orchestrator: a late vehicle (M12)", () => {
  const orders = [order("A"), order("B"), order("C", win(0, 10)), order("P", win(0, 1))];
  const routes = [route("v1", "A", "B", "C"), route("v2", "P")];

  it("re-sequences the vehicle whose road was hit if this lowers the cost, and nobody else", () => {
    const h = harness({ orders, routes });
    // A-B takes 9: B 13, C 15 (5 late), home 19: 15 + 10. C first: 12 (2 late), B 14, home 20: 16 + 4.
    const repair = report(h.handle(slow("A-B", 1, 3)), "completed");
    expect(repair.fallbacks).toMatchObject([{ kind: "replanned", vehicleId: "v1", sequence: ["C", "B"], dropped: [] }]);
    expect("outOfTime" in (repair.fallbacks[0] ?? {})).toBe(false);
    expect(h.version("v2")).toBe(1); // P is late too, but its road is as it was
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.delivered()).toEqual([["A", "v1", 4], ["P", "v2", 4], ["C", "v1", 12], ["B", "v1", 14]]);
    expect(h.engine.getState().deliveries.find((d) => d.orderId === "C")?.timing?.late).toBe(2);
  });

  it("does not with timeWindows ignore, nor when lateness costs nothing", () => {
    for (const policies of [{ ...PRODUCT_POLICIES, timeWindows: "ignore" }, { ...PRODUCT_POLICIES, latenessWeight: 0 }] as const) {
      const h = harness({ orders, routes, policies });
      expect(report(h.handle(slow("A-B", 1, 3)), "completed").fallbacks).toEqual([]);
      h.orchestrator.close();
      h.orchestrator.advanceTo(100);
      // The window itself still exists: C is simply 5 minutes late.
      expect(h.engine.getState().deliveries.find((d) => d.orderId === "C")).toMatchObject({ deliveredAtSimTime: 15, timing: { late: 5 } });
    }
  });

  it("changes nothing while everybody is on time", () => {
    const h = harness({ orders: [order("A"), order("B"), order("C", win(0, 15)), order("P")], routes });
    expect(report(h.handle(slow("A-B", 1, 3)), "completed").fallbacks).toEqual([]);
  });
});

describe("orchestrator: orders with a window (M12)", () => {
  it("an order that opens later waits, and a vehicle leaves just in time", () => {
    const h = harness();
    // Q is 3 from the depot. v2 could take it at once, but would stand there from 6 to 30.
    const result = report(h.handle(created("X", "Q", 1, win(30, 40))), "new_order");
    expect(result.newOrder).toMatchObject({ kind: "waiting" });
    expect(result.assignments).toEqual([{ orderId: "X", kind: "still_unassigned" }]);

    expect(h.orchestrator.advanceTo(26).departures).toEqual([]);
    expect(h.engine.getState().status).toBe("running"); // everybody is home, but not done
    expect(h.orchestrator.advanceTo(27).departures).toEqual([]); // due exactly now: the next call
    expect(h.orchestrator.advanceTo(28).departures).toMatchObject([
      { orderId: "X", kind: "dispatched", vehicleId: "v1", routeId: "route-v1-trip2" },
    ]);
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.engine.getState().deliveries.at(-1)).toMatchObject({
      orderId: "X", deliveredAtSimTime: 30, timing: { arrivedAtSimTime: 30, waited: 0, late: 0 },
    });
    expect(h.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 33 });
  });

  it("is still served if the run is closed before its time comes", () => {
    const h = harness();
    h.handle(created("X", "Q", 1, win(30, 40)));
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.delivered().at(-1)).toEqual(["X", "v1", 30]);
    expect(h.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 33 });
  });

  it("ends the run if the last waiting order leaves with a vehicle that comes home at that very moment", () => {
    // Both vehicles are full. X is due at 13 (16 - 3), and v1 is home at 13.
    const h = harness({ vehicles: [vehicle("v1", 2), vehicle("v2", 1)] });
    h.handle(created("X", "Q", 1, win(16, 20)));
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.delivered().at(-1)).toEqual(["X", "v1", 16]);
    expect(h.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 19 });
  });

  it("a short wait on the road is better than a trip of its own", () => {
    const h = harness();
    // v2 is at P at 4, at Q at 6, waits until 7, home 10: 2 minutes more, a separate trip is 6.
    expect(assignmentsOf(h.handle(created("X", "Q", 1, win(7, 9))))).toMatchObject([
      { orderId: "X", kind: "inserted", vehicleId: "v2", delta: 1 },
    ]);
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.delivered()).toContainEqual(["X", "v2", 7]);
  });

  it("without a vehicle that may leave the depot, the order is offered at once", () => {
    const h = harness({ policies: { unreachablePolicy: "reassign" } });
    expect(assignmentsOf(h.handle(created("X", "Q", 1, win(30, 40))))).toMatchObject([
      { kind: "inserted", vehicleId: "v1", delta: 1 }, // v2 costs the same; ties go by ID
    ]);
    h.orchestrator.advanceTo(100);
    // At B 7, at Q 11.
    expect(h.engine.getState().deliveries.at(-1)).toMatchObject({ orderId: "X", deliveredAtSimTime: 30, timing: { waited: 19 } });
  });

  it("an event shortly before does not send anybody early", () => {
    const h = harness();
    h.handle(created("X", "Q", 1, win(30, 40)));
    expect(assignmentsOf(h.handle(slow("A-B", 26.5, 2)))).toEqual([{ orderId: "X", kind: "still_unassigned" }]);
    h.orchestrator.advanceTo(26.9);
    expect(h.engine.getEvents().some((e) => e.type === "vehicle.dispatched")).toBe(false);
  });

  it("an event at the very moment comes first", () => {
    const h = harness();
    h.handle(created("X", "Q", 1, win(30, 40)));
    // At 27 the order is due, but it is cancelled at 27: nobody leaves.
    h.handle(cancel("X", 27));
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.engine.getEvents().some((e) => e.type === "vehicle.dispatched")).toBe(false);
  });

  it("a road that gets slower brings the departure forward", () => {
    const h = harness();
    h.handle(created("X", "Q", 1, win(30, 40)));
    h.handle(slow("D-Q", 15, 2)); // 6 minutes now, as over P (4 + 2): leaves at 24
    expect(h.orchestrator.advanceTo(25).departures).toMatchObject([{ orderId: "X", kind: "dispatched" }]);
    h.orchestrator.advanceTo(31);
    expect(h.delivered().at(-1)).toEqual(["X", "v1", 30]);
  });

  /**
   * v1 (Q) is home at 6. v2 serves B then P: B 6, on B-C until 8, then P 12, home 16.
   * X at A comes at 7 and is due at 11. After C over B: at A 13 (2 late), then P 21:
   * travel +9, late +2: 13. After P: 20, 9 late: +8, 26. From the depot: at 11, cost 8.
   */
  const lateOnTheRoad = (capacity: number) =>
    harness({
      orders: [order("B"), order("P"), order("Q")], routes: [route("v1", "Q"), route("v2", "B", "P")],
      vehicles: [vehicle("v1", capacity), vehicle("v2")],
    });

  it("an order that would be late on the road gets its own trip if that is cheaper", () => {
    const h = lateOnTheRoad(10);
    expect(assignmentsOf(h.handle(created("X", "A", 7, win(0, 11))))).toMatchObject([
      { orderId: "X", kind: "dispatched", vehicleId: "v1", routeId: "route-v1-trip2" },
    ]);
    expect(h.version("v2")).toBe(1);
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.engine.getState().deliveries.find((d) => d.orderId === "X")).toMatchObject({ deliveredAtSimTime: 11, timing: { late: 0 } });
  });

  it("on time enough on the road, it goes with the vehicle that is there", () => {
    // Due at 13: nobody is late, +9 instead of 8: vehicles on the road come first, as always.
    expect(assignmentsOf(lateOnTheRoad(10).handle(created("X", "A", 7, win(0, 13))))).toMatchObject([
      { kind: "inserted", vehicleId: "v2", delta: 8 + 2 * 7 - 13 }, // 9, before P
    ]);
  });

  it("if nobody leaves for it after all, it is late on the road", () => {
    const h = lateOnTheRoad(1); // v1 has room for one order per trip
    expect(assignmentsOf(h.handle(created("X1", "A", 7, win(0, 11))))).toMatchObject([{ orderId: "X1", kind: "dispatched" }]);
    expect(assignmentsOf(h.handle(created("X2", "A", 7, win(0, 11))))).toMatchObject([
      { orderId: "X2", kind: "inserted", vehicleId: "v2", delta: 13 },
    ]);
  });

  it("two orders compete for one trip: the second is inserted late in the same pass", () => {
    // Lateness weighs 10. v2 is at C at 4, at B at 6 and could be at A at 9, 4 minutes late, then over
    // D to P (8) instead of straight there (6): 5 + 40.
    // The parked v3 would be on time for 8 + 30, but has room for one order only.
    const h = harness({
      orders: [order("B"), order("P"), order("X1", win(0, 5), "A"), order("X2", win(0, 5), "A")],
      routes: [route("v2", "B", "P")], vehicles: [vehicle("v2"), vehicle("v3", 1)],
      policies: { ...PRODUCT_POLICIES, latenessWeight: 10 },
    });
    expect(assignmentsOf(h.handle(slow("P-Q", 1, 2)))).toMatchObject([
      { orderId: "X1", kind: "dispatched", vehicleId: "v3" },
      { orderId: "X2", kind: "inserted", vehicleId: "v2", delta: 45 },
    ]);
  });

  it("offers the order that ends first before the others, then by ID", () => {
    // One free place on v2 (capacity 2 with P on board).
    const orders = [order("A"), order("B"), order("P"), order("X", undefined, "Q"), order("Y", win(0, 90), "Q"), order("Z", win(0, 80), "Q")];
    const h = harness({ orders, vehicles: [vehicle("v1", 2), vehicle("v2", 2)], policies: { unreachablePolicy: "reassign" } });
    expect(assignmentsOf(h.handle(slow("Q-C", 1, 2)))).toMatchObject([
      { orderId: "Z", kind: "inserted", vehicleId: "v2" },
      { orderId: "Y", kind: "still_unassigned" },
      { orderId: "X", kind: "still_unassigned" },
    ]);
  });

  it("cancelling the order a vehicle is waiting for sends it on at once", () => {
    const h = harness({ orders: [order("A", win(20, 30)), order("B"), order("P")] });
    const result = h.handle(cancel("A", 6));
    expect(report(result, "cancellation").simulationEvents).toMatchObject([
      { type: "order.skipped", orderId: "A" }, { type: "vehicle.departed" }, { type: "vehicle.edge_entered" },
    ]);
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.delivered()).toEqual([["P", "v2", 4], ["B", "v1", 9]]);
  });
});

describe("orchestrator: maximum route duration (M12)", () => {
  const limit = (maxRouteDuration: number, extra: Policies = {}): Policies => ({ ...PRODUCT_POLICIES, maxRouteDuration, ...extra });

  it("a vehicle that would be out too long gives an order back, and the next trip serves it", () => {
    const h = harness({ policies: limit(14) });
    // A-B takes 9: B 13, home 19. Without B home at 8. v2 cannot take it either: P 4, B 10, home 16.
    const repair = report(h.handle(slow("A-B", 1, 3)), "completed");
    expect(repair.fallbacks).toMatchObject([{ kind: "replanned", vehicleId: "v1", sequence: [], dropped: [], outOfTime: ["B"] }]);
    expect(repair.assignments).toMatchObject([
      { orderId: "B", kind: "released", fromVehicleId: "v1" }, { orderId: "B", kind: "still_unassigned" },
    ]);
    expect(repair.unreachableOrders).toEqual([]); // it is not unreachable
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    // Home at 8, out again at once, through C: B 14, home 20.
    expect(h.delivered().at(-1)).toEqual(["B", "v1", 14]);
    expect(h.engine.getState()).toMatchObject({ status: "completed", completedAtSimTime: 20 });
  });

  it("without the limit it drives on", () => {
    const h = harness({ policies: { ...PRODUCT_POLICIES, maxRouteDuration: 19 } });
    expect(report(h.handle(slow("A-B", 1, 3)), "completed").fallbacks).toEqual([]);
  });

  it("the order goes to the pool under keep_with_vehicle, too", () => {
    const h = harness({ policies: { maxRouteDuration: 14 } });
    const repair = report(h.handle(slow("A-B", 1, 3)), "completed");
    expect(repair).toMatchObject({ unreachableOrders: [], unassignedOrders: ["B"] });
  });

  it("held orders that can be reached again, but not in time, are no longer UNREACHABLE", () => {
    // v1: A 4, P 12, home 16. P is cut off at 1 and held. P-D takes 12 from 2 on (P-Q-D 5): home 17.
    const h = harness({
      orders: [order("A"), order("P")], routes: [route("v1", "A", "P")], policies: { maxRouteDuration: 16 },
    });
    h.handle(close("Q-P", 1));
    h.handle(close("D-P", 1));
    expect(h.orchestrator.getUnreachableOrders()).toMatchObject([{ orderId: "P", vehicleId: "v1" }]);
    h.handle(slow("P-D", 2, 3));
    const repair = report(h.handle(reopen("D-P", 3)), "completed");
    expect(repair).toMatchObject({ unreachableOrders: [], unassignedOrders: ["P"] });
  });

  it("a plan that was too long from the start is repaired at the first event, whatever it is", () => {
    const h = harness({ policies: limit(12) }); // v1 would be home at 13
    const result = h.handle(created("X", "P", 1));
    expect(assignmentsOf(result)).toContainEqual({ orderId: "B", kind: "released", fromVehicleId: "v1" });
  });

  it("another vehicle takes it if it has the time", () => {
    const h = harness({ policies: limit(16) });
    expect(assignmentsOf(h.handle(slow("A-B", 1, 3)))).toMatchObject([
      { orderId: "B", kind: "released" }, { orderId: "B", kind: "inserted", vehicleId: "v2" },
    ]);
  });

  it("if even the direct way home is too long, it drives home with what lies on the way", () => {
    const orders = [order("A"), order("B"), order("C"), order("P")];
    const h = harness({ orders, routes: [route("v1", "A", "B", "C"), route("v2", "P")], policies: limit(14) });
    // At 5 v1 is on its way to B (7). Then every road into the depot takes ten times as long:
    // over C and Q 4 + 30, over C 2 + 40, over A 3 + 40. C lies on the shortest one.
    for (const edge of ["A-D", "C-D", "P-D", "Q-D"]) h.handle(slow(edge, 5, 10));
    expect(h.violations()).toEqual([]);
    h.orchestrator.close();
    h.orchestrator.advanceTo(200);
    expect(h.delivered()).toEqual([["A", "v1", 4], ["P", "v2", 4], ["B", "v1", 7], ["C", "v1", 9]]);
    expect(h.engine.getState().vehicles.find((v) => v.vehicleId === "v1")).toMatchObject({ completedAtSimTime: 41 });
  });

  it("a new order that would make the trip too long goes with the next one", () => {
    const h = harness({ policies: limit(13) });
    // v2 could be home at 9 with Q; v1 is full to the minute. P-A costs v2 8 + 4: home 16.
    expect(assignmentsOf(h.handle(created("Q1", "Q", 1)))).toMatchObject([{ kind: "inserted", vehicleId: "v2" }]);
    expect(assignmentsOf(h.handle(created("A1", "A", 1)))).toMatchObject([{ kind: "inserted", vehicleId: "v1", delta: 0 }]);
    const far = report(h.handle(created("B1", "B", 5)), "new_order");
    expect(far.assignments).toMatchObject([{ kind: "inserted", vehicleId: "v1" }]); // on its way
    // A second A at 5: v1 is past it (B 7, back to A 10, home 14), v2 has Q 6, A 13.
    expect(report(h.handle(created("A2", "A", 5)), "new_order").newOrder.kind).toBe("waiting");
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.delivered().at(-1)).toEqual(["A2", "v2", 13]); // home at 9
  });

  it("an order too far for any trip is never sent out", () => {
    const h = harness({ policies: limit(13) });
    h.handle(slow("D-Q", 1, 9));
    h.handle(slow("Q-D", 1, 9));
    h.handle(slow("P-Q", 1, 9));
    h.handle(slow("C-Q", 1, 9)); // Q: at best 22 away
    expect(report(h.handle(created("X", "Q", 2)), "new_order").newOrder.kind).toBe("waiting");
    h.orchestrator.close();
    h.orchestrator.advanceTo(500);
    expect(h.engine.getState().status).toBe("completed");
    expect(h.orchestrator.getUnassignedOrders()).toEqual(["X"]);
  });

  it("the product policies use the 8 hours of the design", () => {
    expect(PRODUCT_POLICIES.maxRouteDuration).toBe(480);
  });

  it.each([{ maxRouteDuration: 0 }, { maxRouteDuration: Number.NaN }, { latenessWeight: -1 }, { latenessWeight: Number.POSITIVE_INFINITY }])(
    "refuses %s",
    (policies) => {
      expect(() => harness({ policies })).toThrow(/Invalid/);
    },
  );
});

describe("orchestrator: expected repair time (M12)", () => {
  it("after a short repair the vehicle delivers its own orders", () => {
    const h = harness();
    // At 1 v1 is on D-A with 3 to go. Back at 3: A 6, B 9 (2 late each against the plan), home 15: 9 + 8.
    // v2 would need P 4, B 10, A 13, home 17.
    const down = report(h.handle(breakdown("v1", 1, 2)), "breakdown");
    expect(down.breakdown).toMatchObject({
      kind: "stopped", releasedOrders: ["A", "B"],
      repairWait: { expectedAtSimTime: 3, waitingOrders: ["A", "B"], costIfWaiting: 17 },
    });
    expect(down.assignments.filter((a) => a.kind === "inserted")).toEqual([]);
    expect(h.version("v2")).toBe(1);

    const back = report(h.handle(available("v1", 3)), "vehicle_return");
    expect(back.vehicleReturn).toMatchObject({ kind: "resumed", vehicleId: "v1", takenOrders: ["A", "B"] });
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.delivered()).toEqual([["P", "v2", 4], ["A", "v1", 6], ["B", "v1", 9]]);
  });

  it("with a long repair everything goes to the others", () => {
    const h = harness();
    const down = report(h.handle(breakdown("v1", 1, 100)), "breakdown");
    expect(down.breakdown).toMatchObject({ repairWait: { expectedAtSimTime: 101, waitingOrders: [] } });
    expect(down.assignments.filter((a) => a.kind === "inserted")).toHaveLength(2);
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.delivered()).toEqual([["P", "v2", 4], ["B", "v2", 10], ["A", "v2", 13]]);
  });

  it("single orders leave when that is cheaper", () => {
    const h = harness();
    // Back at 6: A 9, B 12, home 18: 9 + 2 x (5 + 5) = 29. B with v2: at 10, 6 + 6 - 4 = 8 more
    // travel and 3 late: 14; v1 with A alone: 4 + 10 = 14. Together 28.
    const down = report(h.handle(breakdown("v1", 1, 5)), "breakdown").breakdown;
    expect(down).toMatchObject({ repairWait: { waitingOrders: ["A"], costIfWaiting: 28 } });
  });

  it("an urgent order leaves, the others wait", () => {
    const h = harness({ orders: [order("A"), order("B", win(0, 10)), order("P")] });
    const down = report(h.handle(breakdown("v1", 1, 8)), "breakdown");
    // Back at 9: A 12, B 15. B is due at 10: 5 late, 10 more cost; with v2 (+8) it is on time.
    expect(down.breakdown).toMatchObject({ repairWait: { expectedAtSimTime: 9, waitingOrders: ["A"] } });
    expect(down.assignments.filter((a) => a.kind === "inserted")).toMatchObject([{ orderId: "B", vehicleId: "v2" }]);
    h.handle(available("v1", 9));
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.delivered()).toEqual([["P", "v2", 4], ["B", "v2", 10], ["A", "v1", 12]]);
  });

  it("no answer about the repair time means the behaviour of M9", () => {
    const h = harness();
    const down = report(h.handle(breakdown("v1", 1)), "breakdown");
    expect("repairWait" in down.breakdown).toBe(false);
    expect(down.assignments.filter((a) => a.kind === "inserted")).toHaveLength(2);
  });

  it("a vehicle that is not back in time loses its orders", () => {
    const h = harness();
    // Back at 5: A 8, B 11. Not a word from v1 after that.
    expect(report(h.handle(breakdown("v1", 1, 4)), "breakdown").breakdown).toMatchObject({ repairWait: { waitingOrders: ["A", "B"] } });
    expect(h.orchestrator.advanceTo(6).departures).toEqual([]);
    // v2 is on its last road (P-D) until 8, then it leaves again with both.
    expect(h.orchestrator.advanceTo(9).departures).toMatchObject([
      { orderId: "A", kind: "dispatched", vehicleId: "v2" }, { orderId: "B", kind: "dispatched", vehicleId: "v2" },
    ]);
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.delivered()).toEqual([["P", "v2", 4], ["A", "v2", 12], ["B", "v2", 15]]);
  });

  it("back exactly on time, it still finds its orders", () => {
    const h = harness();
    h.handle(breakdown("v1", 1, 4));
    expect(report(h.handle(available("v1", 5)), "vehicle_return").vehicleReturn).toMatchObject({ kind: "resumed", takenOrders: ["A", "B"] });
  });

  it("nobody else is offered an order that waits", () => {
    const h = harness();
    h.handle(breakdown("v1", 1, 4));
    // v2 passes P at 4 and could take B; an event at 2 runs the insertion pass.
    const result = h.handle(created("X", "Q", 2));
    expect(assignmentsOf(result)).toMatchObject([{ orderId: "X", kind: "inserted", vehicleId: "v2" }]);
    expect(h.orchestrator.getUnassignedOrders()).toEqual(["A", "B"]);
  });

  it("a waiting order can be cancelled", () => {
    const h = harness();
    h.handle(breakdown("v1", 1, 4));
    expect(report(h.handle(cancel("A", 2)), "cancellation").cancellation).toMatchObject({ kind: "off_route" });
    expect(report(h.handle(available("v1", 5)), "vehicle_return").vehicleReturn).toMatchObject({ takenOrders: ["B"] });
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.delivered()).toEqual([["P", "v2", 4], ["B", "v1", 11]]);
  });

  it("back, but with no way home: the orders are free again", () => {
    // The roads out of A, B are closed while v1 stands before A, and v1 cannot return to service.
    const h = harness({ policies: { ...PRODUCT_POLICIES, reserveVehicles: "hold" }, vehicles: [vehicle("v1"), vehicle("v2", 1)] });
    h.handle(breakdown("v1", 1, 3));
    h.handle(close("A-D", 2));
    h.handle(close("A-B", 2));
    const back = report(h.handle(available("v1", 4)), "vehicle_return");
    expect(back.vehicleReturn.kind).toBe("waiting_for_road");
    expect(back.unassignedOrders).toEqual(["A", "B"]);
    expect(back.assignments).toEqual([{ orderId: "A", kind: "still_unassigned" }, { orderId: "B", kind: "still_unassigned" }]);
    // B can be reached over C; v2 is home at 8 and has room for one.
    expect(h.orchestrator.advanceTo(9).departures).toMatchObject([{ kind: "dispatched", vehicleId: "v2" }]);
    h.handle(reopen("A-D", 10));
    h.orchestrator.close();
    h.orchestrator.advanceTo(200);
    expect(h.engine.getState().deliveries).toHaveLength(3);
  });

  it("another reservation or wake-up leaves the orders alone", () => {
    const h = harness();
    h.handle(breakdown("v1", 1, 4)); // back at 5
    h.handle(created("X", "Q", 2, win(6.5, 9))); // due at 3.5, for v2 (through P) at 6: it takes it
    h.handle(created("Y", "D", 2, win(4.5, 4.5))); // at the depot itself, due at 4.5
    h.orchestrator.advanceTo(4.9);
    expect(h.orchestrator.getUnassignedOrders()).toEqual(expect.arrayContaining(["A", "B"]));
    expect(report(h.handle(available("v1", 5)), "vehicle_return").vehicleReturn).toMatchObject({ takenOrders: ["A", "B"] });
  });

  it("back on time, it leaves an order that would be late to a vehicle at the depot", () => {
    // v2 is full until it is home at 8. v1 (A, P) breaks down at 1 for 12 minutes: nobody else is
    // there, both wait. At 13 v1 would be at A at 16 and at P at 24, 7 late: 8 + 14. v2 from home: 8.
    const h = harness({
      orders: [order("A"), order("Q"), order("P", win(0, 17))],
      routes: [route("v1", "A", "P"), route("v2", "Q")], vehicles: [vehicle("v1"), vehicle("v2", 1)],
    });
    expect(report(h.handle(breakdown("v1", 1, 12)), "breakdown").breakdown).toMatchObject({ repairWait: { waitingOrders: ["A", "P"] } });
    const back = report(h.handle(available("v1", 13)), "vehicle_return");
    expect(back.vehicleReturn).toMatchObject({ kind: "resumed", takenOrders: ["A"] });
    expect(back.assignments).toMatchObject([
      { orderId: "A", kind: "taken_on_return" }, { orderId: "P", kind: "dispatched", vehicleId: "v2" },
    ]);
    h.orchestrator.close();
    h.orchestrator.advanceTo(100);
    expect(h.engine.getState().deliveries.find((d) => d.orderId === "P")).toMatchObject({ deliveredAtSimTime: 17, timing: { late: 0 } });
  });

  it("the route limit counts the repair: what cannot wait is given away", () => {
    // Back at 6, A 9, B 12, home 18, with a limit of 13: only A (on the edge it stands on) can wait.
    const h = harness({ policies: { ...PRODUCT_POLICIES, maxRouteDuration: 13 } });
    const down = report(h.handle(breakdown("v1", 1, 5)), "breakdown").breakdown;
    expect(down).toMatchObject({ repairWait: { waitingOrders: ["A"] } });
  });

  it("is ignored with timeWindows ignore and no limit", () => {
    const h = harness({ policies: { unreachablePolicy: "reassign", timeWindows: "ignore" } });
    expect("repairWait" in report(h.handle(breakdown("v1", 1, 2)), "breakdown").breakdown).toBe(false);
  });
});
