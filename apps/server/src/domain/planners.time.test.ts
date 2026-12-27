import { describe, expect, it } from "vitest";

import { planCancellationRepair } from "./cancellationRepair.js";
import { fillTrip, latestUsefulDeparture, planDispatch, separateTripCost, type DispatchInput } from "./dispatchPlanner.js";
import { planFallback, type FallbackInput } from "./fallbackPlanner.js";
import { checkFleetInvariants } from "./fleetInvariants.js";
import { planInsertion, planInsertionModeB, type InsertionInput } from "./insertionPlanner.js";
import { buildStaticPlan } from "./planBuilder.js";
import { planRepairWait } from "./repairWait.js";
import { planReturn } from "./returnPlanner.js";
import { RoadGraph } from "./RoadGraph.js";
import type { TimeRules } from "./schedule.js";
import {
  cheapestPosition,
  isBetter,
  planFeasibleSequence,
  scoreSequence,
  type SequenceStop,
  type SequenceTiming,
} from "./sequenceOptimizer.js";
import { SimulationEngine } from "./simulation.js";
import type { Order, Route, SoftTimeWindow, Vehicle } from "./types.js";
import { createRandom, generateInstance, TIERS } from "../evaluation/instance.js";

// ---------------------------------------------------------------------------
// fixtures: both directions: D-A 4, A-B 3, B-C 2, C-D 4, D-P 4, P-Q 2, Q-D 3, Q-C 2
// ---------------------------------------------------------------------------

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

const vehicle = (id: string, capacity = 10): Vehicle => ({ id, label: id, capacity, depotId: "d1", status: "idle" });
const order = (id: string, window?: readonly [number, number], nodeId = id): Order => ({
  id, nodeId, demand: 1, status: "pending", ...(window === undefined ? {} : { window: { earliest: window[0], latest: window[1] } }),
});
const route = (vehicleId: string, ...ids: readonly string[]): Route => ({
  id: `route-${vehicleId}`, vehicleId, version: 1, stops: ids.map((orderId, k) => ({ orderId, sequenceNo: k + 1 })),
});
const rules = (extra: Partial<TimeRules> = {}): TimeRules => ({
  serviceTimePerStop: 0, maxRouteDuration: Number.POSITIVE_INFINITY, latenessWeight: 2, ...extra,
});

function fleet(options: { readonly orders: readonly Order[]; readonly routes: readonly Route[]; readonly vehicles?: readonly Vehicle[]; readonly at?: number; readonly service?: number }) {
  const graph = buildGraph();
  const vehicles = options.vehicles ?? [vehicle("v1"), vehicle("v2")];
  const engine = new SimulationEngine({
    graph, depot: { id: "d1", name: "Depot", nodeId: "D" }, routes: options.routes, orders: options.orders, vehicles,
    closedEdgePolicy: "block", serviceTimePerStop: options.service ?? 0,
  });
  engine.start();
  engine.keepOpen();
  engine.advanceTo(options.at ?? 0);
  return { engine, graph, vehicles, orders: options.orders };
}
type Fleet = ReturnType<typeof fleet>;

const insertionInput = (f: Fleet, orderId: string, extra: Partial<InsertionInput> = {}): InsertionInput => ({
  snapshot: f.engine.getRouteProgressSnapshot(), graph: f.graph, orders: f.orders, vehicles: f.vehicles,
  assignments: f.engine.getOrderAssignments(), orderId, time: rules(), ...extra,
});
const inserted = (input: InsertionInput) => {
  const result = planInsertion(input);
  if (!result.ok) throw new Error(result.detail);
  return result.plan.kind === "inserted" ? result.plan : null;
};
const fallbackInput = (f: Fleet, extra: Partial<FallbackInput> = {}): FallbackInput => ({
  snapshot: f.engine.getRouteProgressSnapshot(), graph: f.graph, orders: f.orders, vehicles: f.vehicles,
  vehicleId: "v1", heldOrderIds: [], time: rules(), ...extra,
});
const fallback = (input: FallbackInput) => {
  const result = planFallback(input);
  if (!result.ok) throw new Error(result.detail);
  return result.plan;
};

// ---------------------------------------------------------------------------

describe("sequence optimizer with time (M12)", () => {
  // Points on a line: S 0, a 1, b 2, c 10; E is S.
  const at: Readonly<Record<string, number>> = { S: 0, a: 1, b: 2, c: 10 };
  const cost = (x: string, y: string): number => Math.abs((at[x] as number) - (at[y] as number));
  const stop = (id: string, window?: SoftTimeWindow): SequenceStop => ({ id, nodeId: id, window });
  const timing = (extra: Partial<SequenceTiming> = {}): SequenceTiming => ({
    startTime: 0, deadline: Number.POSITIVE_INFINITY, serviceTimePerStop: 0, latenessWeight: 2, ...extra,
  });

  it("scores travel, lateness, waiting and overtime", () => {
    // a at 1, waits until 5, serves until 6. b at 7 (3 late), until 8. Home 10.
    const stops = [stop("a", { earliest: 5, latest: 9 }), stop("b", { earliest: 0, latest: 4 })];
    expect(scoreSequence("S", "S", stops, cost, timing({ serviceTimePerStop: 1, deadline: 8 }))).toEqual({
      infiniteLegs: 0, cost: 4 + 2 * 3, overtime: 2, lateness: 3,
    });
    // Without timing nothing of that exists.
    expect(scoreSequence("S", "S", stops, cost)).toEqual({ infiniteLegs: 0, cost: 4 });
  });

  it("compares missing legs, then overtime, then cost", () => {
    const score = (infiniteLegs: number, overtime: number, value: number) => ({ infiniteLegs, overtime, cost: value, lateness: 0 });
    expect(isBetter(score(0, 9, 9), score(1, 0, 0))).toBe(true);
    expect(isBetter(score(0, 1, 9), score(0, 2, 0))).toBe(true);
    expect(isBetter(score(0, 2, 8), score(0, 2, 9))).toBe(true);
    expect(isBetter(score(0, 2, 9), score(0, 2, 9))).toBe(false);
  });

  it("drives a detour to be on time, as far as it is worth it", () => {
    const stops = (latest: number) => [stop("a"), stop("b"), stop("c", { earliest: 0, latest })];
    // Straight there: c at 10 on time, a and b on the way: no conflict.
    expect(planFeasibleSequence({ startNodeId: "S", endNodeId: "S", stops: stops(10), cost, timing: timing() }).order).toEqual(["a", "b", "c"]);
    // With 3 minutes per stop c comes first: 2 stops x 3 late minutes x 2 = 12 saved, same way back.
    const late = planFeasibleSequence({ startNodeId: "S", endNodeId: "S", stops: stops(10), cost, timing: timing({ serviceTimePerStop: 3 }) });
    expect(late.order[0]).toBe("c");
    expect(late.score).toMatchObject({ cost: 20, lateness: 0 });
  });

  it("drops what does not fit before the deadline, and only that", () => {
    const stops = [stop("a"), stop("b"), stop("c")];
    const plan = planFeasibleSequence({ startNodeId: "S", endNodeId: "S", stops, cost, timing: timing({ deadline: 5 }) });
    expect(plan).toMatchObject({ feasible: true, improved: true, order: ["a", "b"], outOfTime: ["c"], dropped: [] });
    expect(planFeasibleSequence({ startNodeId: "S", endNodeId: "S", stops, cost, timing: timing({ deadline: 20 }) }).outOfTime).toEqual([]);
  });

  it("keeps a stop on the way when even the direct way is too long", () => {
    // From c (10) home to S with a deadline of 3: a and b are on the way.
    const plan = planFeasibleSequence({ startNodeId: "c", endNodeId: "S", stops: [stop("b"), stop("a")], cost, timing: timing({ deadline: 3 }) });
    expect(plan).toMatchObject({ order: ["b", "a"], outOfTime: [], score: { overtime: 7 } });
  });

  it("tells unreachable stops from stops that are too far", () => {
    const blocked = (x: string, y: string): number => (x === "a" || y === "a" ? Number.POSITIVE_INFINITY : cost(x, y));
    expect(
      planFeasibleSequence({ startNodeId: "S", endNodeId: "S", stops: [stop("a"), stop("b"), stop("c")], cost: blocked, timing: timing({ deadline: 5 }) }),
    ).toMatchObject({ order: ["b"], dropped: ["a"], outOfTime: ["c"] });
  });

  it("random instances: the deadline holds, nothing that fits is left out, the result is never worse than the start", () => {
    const random = createRandom(5);
    let dropped = 0;
    for (let round = 0; round < 300; round++) {
      const n = 1 + Math.floor(random() * 6);
      const points = Array.from({ length: n + 1 }, () => [random() * 20, random() * 20] as const);
      const distance = (x: string, y: string): number => {
        const [p, q] = [points[Number(x)], points[Number(y)]];
        return p === undefined || q === undefined ? 0 : Math.hypot(p[0] - q[0], p[1] - q[1]);
      };
      const stops = Array.from({ length: n }, (_, k): SequenceStop => {
        const earliest = random() * 60;
        return { id: String(k + 1), nodeId: String(k + 1), window: random() < 0.5 ? { earliest, latest: earliest + random() * 20 } : undefined };
      });
      const input = {
        startNodeId: "0", endNodeId: "0", stops, cost: distance,
        timing: timing({ startTime: 5, deadline: 5 + random() * 90, serviceTimePerStop: random() < 0.5 ? 0 : 2 }),
      };
      const plan = planFeasibleSequence(input);
      const byId = (id: string): SequenceStop => stops.find((s) => s.id === id) as SequenceStop;
      const chosen = plan.order.map(byId);
      expect(plan.score).toEqual(scoreSequence("0", "0", chosen, distance, input.timing));
      expect(plan.score.overtime).toBeLessThan(1e-6);
      expect([...plan.order, ...plan.outOfTime].sort()).toEqual(stops.map((s) => s.id).sort());
      for (const id of plan.outOfTime) {
        dropped += 1;
        expect(cheapestPosition(input, chosen, byId(id)).score.overtime).toBeGreaterThan(1e-6);
      }
      if (plan.outOfTime.length === 0) {
        expect(isBetter(scoreSequence("0", "0", stops, distance, input.timing), plan.score)).toBe(false);
      }
    }
    expect(dropped).toBeGreaterThan(100);
  });
});

describe("insertion with time (M12)", () => {
  it("charges the lateness of the order and of the stops behind it", () => {
    // v1: A 4, B 7, home (through C) 13. X at Q: B-C-Q 4, then Q-D 3: +1.
    const orders = [order("A"), order("B", [0, 7]), order("X", [0, 10], "Q")];
    const f = fleet({ orders, routes: [route("v1", "A", "B")] });
    const plan = inserted(insertionInput(f, "X"));
    // D-A is under way, so position 0 is before B and position 1 after it.
    // After B: travel +1, X at 11 is 1 late: 1 + 2.
    expect(plan).toMatchObject({ position: 1, delta: 3, latenessAdded: 1 });
    // Before B: A-B-C-Q 7 (at 11), Q-C-B 4 (at 15, 8 late): travel +8, late 1 + 8.
    expect(plan?.candidates.find((c) => c.position === 0)).toMatchObject({ latenessAdded: 9, delta: 8 + 18 });
    expect(plan?.candidates.every((c) => c.delta >= 3)).toBe(true);
    // Not looking at time, the same place costs its travel only.
    expect(inserted(insertionInput(f, "X", { time: undefined }))).toMatchObject({ position: 1, delta: 1 });
    expect("latenessAdded" in (inserted(insertionInput(f, "X", { time: undefined })) ?? {})).toBe(false);
  });

  it("the lateness weight decides between lateness and travel", () => {
    // From D (t=0) with P then Q; X at A due at 4: first costs travel, last costs lateness.
    const orders = [order("P"), order("Q"), order("X", [0, 4], "A")];
    const f = fleet({ orders, routes: [route("v1", "P", "Q")], at: 0 });
    // D-P is already under way, so X can only come after P. After P: P-D-A 8 (12, 8 late), A-D-Q 7: +13, +16.
    // After Q (6): Q-D-A 7 (13, 9 late), A-D 4: +8, +18.
    expect(inserted(insertionInput(f, "X", { time: rules({ latenessWeight: 0 }) }))).toMatchObject({ position: 1, delta: 8 });
    expect(inserted(insertionInput(f, "X"))).toMatchObject({ position: 1, delta: 26 });
    expect(inserted(insertionInput(f, "X", { time: rules({ latenessWeight: 10 }) }))).toMatchObject({ position: 0, delta: 13 + 80 });
  });

  it("a position that misses the route limit does not exist, and mode B finds none either", () => {
    const orders = [order("A"), order("B"), order("X", undefined, "Q")];
    const f = fleet({ orders, routes: [route("v1", "A", "B")] });
    // Home at 13; with X at 14.
    expect(inserted(insertionInput(f, "X", { time: rules({ maxRouteDuration: 14 }) }))).toMatchObject({ delta: 1 });
    const tight = insertionInput(f, "X", { time: rules({ maxRouteDuration: 13.9 }) });
    expect(inserted(tight)).toBeNull();
    expect(planInsertionModeB(tight)).toMatchObject({ ok: true, plan: { kind: "no_feasible_plan" } });
  });

  it("the limit counts from the departure, service and waiting included", () => {
    const orders = [order("A"), order("X", [9, 20], "B")];
    const f = fleet({ orders, routes: [route("v1", "A")], at: 2, service: 1 });
    // A 4..5, B at 8, waits until 9, served until 10, home 16.
    expect(inserted(insertionInput(f, "X", { time: rules({ serviceTimePerStop: 1, maxRouteDuration: 16 }) }))).not.toBeNull();
    expect(inserted(insertionInput(f, "X", { time: rules({ serviceTimePerStop: 1, maxRouteDuration: 15 }) }))).toBeNull();
  });

  it("maxExtraTime counts driving and waiting", () => {
    // v2 at P 4, home 8. X at Q opens at 12: P-Q 6, waits 6, home 15: 7 more minutes, 1 of them driving.
    const orders = [order("P"), order("X", [12, 20], "Q")];
    const f = fleet({ orders, routes: [route("v2", "P")] });
    expect(inserted(insertionInput(f, "X", { maxExtraTime: 7 }))).toMatchObject({ delta: 1 });
    expect(inserted(insertionInput(f, "X", { maxExtraTime: 6.9 }))).toBeNull();
  });

  it("maxExtraTime does not count the service", () => {
    // P 4..5, Q 7, waits until 12, served until 13, home 16 instead of 9: 7, less 1 of service.
    const orders = [order("P"), order("X", [12, 20], "Q")];
    const f = fleet({ orders, routes: [route("v2", "P")], service: 1 });
    const time = rules({ serviceTimePerStop: 1 });
    expect(inserted(insertionInput(f, "X", { time, maxExtraTime: 6 }))).not.toBeNull();
    expect(inserted(insertionInput(f, "X", { time, maxExtraTime: 5.9 }))).toBeNull();
  });

  it("mode B never trades an order for another one", () => {
    // A, P is 16; with Q 17. Within 16.5 A, Q (14) would fit, but P must not be given up for it.
    const orders = [order("A"), order("P"), order("X", undefined, "Q")];
    const f = fleet({ orders, routes: [route("v1", "A", "P")] });
    const time = rules({ maxRouteDuration: 16.5 });
    expect(fallback(fallbackInput(f, { heldOrderIds: ["X"], time }))).toMatchObject({ reinserted: ["X"], outOfTime: ["P"] });
    expect(planInsertionModeB(insertionInput(f, "X", { time }))).toMatchObject({ ok: true, plan: { kind: "no_feasible_plan" } });
  });

  it("mode B does not charge lateness that was there before", () => {
    const orders = [order("A"), order("B", [0, 5]), order("X", undefined, "Q")]; // B is 2 late anyway
    const f = fleet({ orders, routes: [route("v1", "A", "B")] });
    expect(planInsertionModeB(insertionInput(f, "X"))).toMatchObject({ ok: true, plan: { delta: 1, latenessAdded: 0 } });
    expect(inserted(insertionInput(f, "X"))).toMatchObject({ delta: 1, latenessAdded: 0 });
  });

  it("mode B prices lateness like mode C", () => {
    const orders = [order("A"), order("B", [0, 7]), order("X", [0, 10], "Q")];
    const f = fleet({ orders, routes: [route("v1", "A", "B")] });
    const b = planInsertionModeB(insertionInput(f, "X"));
    expect(b).toMatchObject({ ok: true, plan: { kind: "replanned", sequence: ["B", "X"], delta: 3, latenessAdded: 1 } });
  });
});

describe("fallback with time (M12)", () => {
  const abc = () => [order("A"), order("B"), order("C", [0, 10])];

  it("re-sequences a late vehicle only when asked to", () => {
    // At A 4. A-B takes 9 now: B 13, C 15 (5 late), home 19. C first (over D): 12 (2 late), B 14, home 20.
    const f = fleet({ orders: abc(), routes: [route("v1", "A", "B", "C")], at: 1 });
    f.graph.setTravelTimeMultiplier("A-B", 3);
    expect(fallback(fallbackInput(f))).toMatchObject({ kind: "unchanged", reason: "PLAN_ALREADY_FEASIBLE" });
    expect(fallback(fallbackInput(f, { reduceLateness: true }))).toMatchObject({
      kind: "replanned", sequence: ["C", "B"], outOfTime: [], dropped: [], score: { cost: 16 + 4, lateness: 2 },
    });
    // Nothing to gain without a window, or when the lateness costs nothing.
    expect(fallback(fallbackInput(f, { reduceLateness: true, time: rules({ latenessWeight: 0 }) }))).toMatchObject({ kind: "unchanged" });
    expect(fallback(fallbackInput({ ...f, orders: [order("A"), order("B"), order("C")] }, { reduceLateness: true }))).toMatchObject({ kind: "unchanged" });
  });

  it("does not re-sequence only to drive less", () => {
    // A, B, Q, C is 17, A, B, C, Q would be 14: but nobody is late.
    const f = fleet({ orders: [order("A"), order("B"), order("C", [0, 99]), order("Q")], routes: [route("v1", "A", "B", "Q", "C")], at: 1 });
    expect(fallback(fallbackInput(f, { reduceLateness: true }))).toMatchObject({ kind: "unchanged" });
  });

  it("gives back what makes the route too long, and says why", () => {
    const f = fleet({ orders: [order("A"), order("B")], routes: [route("v1", "A", "B")], at: 1 });
    f.graph.setTravelTimeMultiplier("A-B", 3);
    // B at 13, home 19.
    expect(fallback(fallbackInput(f, { time: rules({ maxRouteDuration: 19 }) }))).toMatchObject({ kind: "unchanged" });
    const plan = fallback(fallbackInput(f, { time: rules({ maxRouteDuration: 18 }) }));
    expect(plan).toMatchObject({ kind: "replanned", sequence: [], outOfTime: ["B"], dropped: [], stillHeld: [] });
    if (plan.kind === "replanned") expect(plan.route.legs.map((l) => l.edgeIds)).toEqual([["D-A"], ["A-D"]]);
  });

  it("first tries another order of the stops", () => {
    // Forced order A, B, Q, C is 4+3+4+2+4 = 17. A, B, C, Q is 14.
    const f = fleet({ orders: [order("A"), order("B"), order("C"), order("Q")], routes: [route("v1", "A", "B", "Q", "C")], at: 1 });
    expect(fallback(fallbackInput(f, { time: rules({ maxRouteDuration: 14 }) }))).toMatchObject({
      kind: "replanned", sequence: ["B", "C", "Q"], outOfTime: [],
    });
  });

  it("a held order that can be reached again but not in time is no longer held", () => {
    const f = fleet({ orders: [order("A"), order("X", undefined, "P")], routes: [route("v1", "A")], at: 1 });
    // A 4, P 12, home 16.
    expect(fallback(fallbackInput(f, { heldOrderIds: ["X"], time: rules({ maxRouteDuration: 16 }) }))).toMatchObject({ reinserted: ["X"] });
    expect(fallback(fallbackInput(f, { heldOrderIds: ["X"], time: rules({ maxRouteDuration: 15 }) }))).toMatchObject({
      kind: "unchanged", stillHeld: [], outOfTime: ["X"],
    });
  });
});

describe("cancellation with time (M12)", () => {
  it("counts lateness and the limit if the rest of the route has to be planned again", () => {
    // v1: A, B, C, Q; Q is cancelled at 1. A-B is closed, so a splice is not enough.
    // From A at 4: B, C = 10 + 2 + 4, C at 16, 6 late. C, B = 8 + 2 + 6, C at 12, 2 late.
    const orders = [order("A"), order("B"), order("C", [0, 10]), order("Q")];
    const f = fleet({ orders, routes: [route("v1", "A", "B", "C", "Q")], at: 1 });
    f.graph.closeEdge("A-B");
    const plan = (time: TimeRules | undefined) => {
      const result = planCancellationRepair({
        snapshot: f.engine.getRouteProgressSnapshot(), graph: f.graph, orders, vehicles: f.vehicles, orderId: "Q",
        cancelledOrderIds: ["Q"], time,
      });
      if (!result.ok || result.plan.kind !== "replanned") throw new Error(JSON.stringify(result));
      return result.plan.fallback;
    };
    expect(plan(undefined)).toMatchObject({ sequence: ["B", "C"], score: { cost: 16 } });
    expect(plan(rules())).toMatchObject({ sequence: ["C", "B"], score: { cost: 16 + 4, lateness: 2 } });
    // Both together are home at 20, B alone too, C alone at 16.
    expect(plan(rules({ maxRouteDuration: 19 }))).toMatchObject({ sequence: ["C"], outOfTime: ["B"] });
  });
});

describe("dispatch with time (M12)", () => {
  const depot = (orders: readonly Order[], extra: Partial<DispatchInput> = {}) => {
    // v1 and v2 are home: v1 from Q (6), v2 from P (8).
    const f = fleet({ orders: [order("P"), order("Q"), ...orders], routes: [route("v1", "Q"), route("v2", "P")], at: 10 });
    const result = planDispatch({
      snapshot: f.engine.getRouteProgressSnapshot(), graph: f.graph, depotNodeId: "D", orders: f.orders, vehicles: f.vehicles,
      waitingOrderIds: orders.map((o) => o.id), candidates: { parked: true, home: true }, time: rules(), ...extra,
    });
    if (!result.ok) throw new Error(result.detail);
    return result.plan;
  };

  it("one trip for everything while nobody is late", () => {
    expect(depot([order("X", [0, 100], "A"), order("Y", [0, 100], "P")])).toMatchObject({ kind: "dispatch", vehicleId: "v1" });
    expect(depot([order("X", [0, 100], "A"), order("Y", [0, 100], "P")])).toMatchObject({ sequence: ["X", "Y"] });
  });

  it("leaves an order that would be late to the next vehicle if its own trip is cheaper", () => {
    // Leaving at 10: X at 14 and Y at 14 are both on time only with two vehicles.
    const orders = [order("X", [0, 14], "A"), order("Y", [0, 14], "P")];
    expect(depot(orders)).toMatchObject({ vehicleId: "v1", sequence: ["X"] });
    // Nobody else there: together, one of them late.
    expect(depot(orders, { vehicles: [vehicle("v1")] })).toMatchObject({ vehicleId: "v1", sequence: ["X", "Y"] });
    // Y costs 8 + 2 x 8 in the same trip; a van that was never used costs 8 + 30.
    expect(depot(orders, { vehicles: [vehicle("v1"), vehicle("v9")] })).toMatchObject({ sequence: ["X", "Y"] });
  });

  it("no trip is longer than the limit", () => {
    const orders = [order("X", undefined, "A"), order("Y", undefined, "P")];
    // Both: 4 + 8 + 4 = 16.
    expect(depot(orders, { time: rules({ maxRouteDuration: 16 }) })).toMatchObject({ sequence: ["X", "Y"] });
    expect(depot(orders, { time: rules({ maxRouteDuration: 15 }) })).toMatchObject({ sequence: ["X"] });
    expect(depot(orders, { time: rules({ maxRouteDuration: 7 }) })).toEqual({ kind: "none", reason: "NO_SERVABLE_ORDER" });
  });

  it("without windows and limit it is the trip of M10", () => {
    const orders = ["A", "B", "C"].map((nodeId, k) => order(`X${String(k)}`, undefined, nodeId));
    expect(depot(orders)).toEqual(depot(orders, { time: undefined }));
  });

  it("latestUsefulDeparture and separateTripCost", () => {
    const x = order("X", [30, 40], "Q");
    expect(latestUsefulDeparture(x, 3)).toBe(27);
    expect(latestUsefulDeparture(order("Y"), 3)).toBe(Number.NEGATIVE_INFINITY);
    const f = fleet({ orders: [order("P")], routes: [route("v2", "P")] });
    const costOf = (o: Order, simTime: number, vehicles: readonly Vehicle[], limit = 480): number =>
      separateTripCost({
        order: o, depotNodeId: "D", cost: (a, b) => (a === b ? 0 : 3), simTime, time: rules({ maxRouteDuration: limit }),
        vehicles, snapshot: f.engine.getRouteProgressSnapshot(),
      });
    expect(costOf(x, 0, [vehicle("v2")])).toBe(6); // leaves at 27
    expect(costOf(x, 40, [vehicle("v2")])).toBe(6 + 2 * 3); // at 43
    expect(costOf(x, 0, [vehicle("v1")])).toBe(36); // never used
    expect(costOf(x, 0, [vehicle("v1"), vehicle("v2")])).toBe(6);
    expect(costOf(x, 0, [])).toBe(Number.POSITIVE_INFINITY);
    expect(costOf({ ...x, demand: 11 }, 0, [vehicle("v2")])).toBe(Number.POSITIVE_INFINITY);
    expect(costOf(x, 0, [vehicle("v2")], 5)).toBe(Number.POSITIVE_INFINITY);
  });

  it("fillTrip starts from an earlier plan if that is better", () => {
    // Nearest neighbour takes a, b, ...; with maxPasses 0 no search repairs it.
    const at: Readonly<Record<string, number>> = { D: 0, a: 3, b: -4, c: 10 };
    const input = {
      orders: [order("a"), order("b"), order("c")], freeCapacity: 9, startNodeId: "D", endNodeId: "D", maxPasses: 0,
      cost: (x: string, y: string): number => Math.abs((at[x] as number) - (at[y] as number)),
    };
    expect(fillTrip(input).map((s) => s.id)).toEqual(["a", "b", "c"]);
    expect(fillTrip({ ...input, previousOrder: ["a", "c", "b"] }).map((s) => s.id)).toEqual(["a", "c", "b"]);
  });
});

describe("fillTrip (M12)", () => {
  it("random loads: never fewer orders or a worse trip than everything at once, and within capacity and deadline", () => {
    const random = createRandom(11);
    let built = 0;
    for (let round = 0; round < 200; round++) {
      const points = Array.from({ length: 7 }, () => [random() * 20, random() * 20] as const);
      const cost = (x: string, y: string): number => {
        const [p, q] = [points[Number(x)], points[Number(y)]];
        return p === undefined || q === undefined ? 0 : Math.hypot(p[0] - q[0], p[1] - q[1]);
      };
      const orders = Array.from({ length: 6 }, (_, k): Order => {
        const at = random() * 50;
        return { ...order(String(k + 1), random() < 0.6 ? [at, at + random() * 15] : undefined), demand: 1 + Math.floor(random() * 3) };
      });
      const timing: SequenceTiming = { startTime: 0, deadline: 20 + random() * 60, serviceTimePerStop: 0, latenessWeight: 2 };
      const input = { orders, freeCapacity: 8, startNodeId: "0", endNodeId: "0", cost, timing };
      const trip = fillTrip(input);
      expect(new Set(trip.map((s) => s.id)).size).toBe(trip.length);
      expect(trip.reduce((sum, s) => sum + (orders.find((o) => o.id === s.id)?.demand ?? 99), 0)).toBeLessThanOrEqual(8);
      const score = scoreSequence("0", "0", trip, cost, timing);
      expect(score.overtime).toBeLessThan(1e-6);

      // Everything that fits by weight, in the order offered, from the nearest-neighbour start.
      let demand = 0;
      const load = orders.filter((o) => (demand + o.demand <= 8 ? ((demand += o.demand), true) : false));
      const stops: SequenceStop[] = [];
      let from = "0";
      while (stops.length < load.length) {
        const next = load.filter((o) => !stops.some((s) => s.id === o.id)).sort((a, b) => cost(from, a.nodeId) - cost(from, b.nodeId))[0];
        if (next === undefined) break;
        stops.push({ id: next.id, nodeId: next.nodeId, window: next.window });
        from = next.nodeId;
      }
      const all = planFeasibleSequence({ startNodeId: "0", endNodeId: "0", stops, cost, timing });
      expect(trip.length).toBeGreaterThanOrEqual(all.order.length);
      if (trip.length === all.order.length) expect(isBetter(all.score, score)).toBe(false);
      if (trip.map((s) => s.id).join() !== all.order.join()) built += 1;
    }
    expect(built).toBeGreaterThan(10);
  });
});

describe("ROUTE_DURATION (M12)", () => {
  const violations = (f: Fleet, maxRouteDuration: number): readonly string[] =>
    checkFleetInvariants({
      snapshot: f.engine.getRouteProgressSnapshot(), graph: f.graph, orders: f.orders, vehicles: f.vehicles,
      time: { simTime: f.engine.getState().simTime, rules: rules({ maxRouteDuration }) },
    }).violations.map((v) => `${v.invariant} ${String(v.vehicleId)}: ${v.detail}`);
  const start = () => fleet({ orders: [order("A"), order("B"), order("P")], routes: [route("v1", "A", "B"), route("v2", "P")], at: 1 });

  it("names the vehicle that will be out too long", () => {
    expect(violations(start(), 13)).toEqual([]);
    expect(violations(start(), 12)).toEqual(["ROUTE_DURATION v1: Vehicle v1 would be back at 13, after its limit 12"]);
    // v2 would be home at 8, but it is on its way to P and cannot be home earlier.
    expect(violations(start(), 7)).toHaveLength(1);
    expect(violations(start(), Number.POSITIVE_INFINITY)).toEqual([]);
  });

  it("not if it is on the shortest way home", () => {
    const f = start();
    f.engine.advanceTo(5); // B is the end of the road v1 is on; from there C-D is the way home
    expect(violations(f, 7)).toEqual([]);
  });

  it("not while a closed road makes the time unknown", () => {
    const f = start();
    f.graph.closeEdge("C-D");
    expect(violations(f, 12)).toEqual([]);
  });
});

describe("waiting for a repair (M12)", () => {
  /** v1 (A, B) breaks down at 1 on D-A, 3 minutes before A. v2 (P) is full unless said otherwise. */
  function decide(options: {
    readonly expectedAt: number; readonly room?: number; readonly parked?: readonly Vehicle[];
    readonly time?: TimeRules; readonly close?: readonly string[];
  }) {
    const orders = [order("A"), order("B"), order("P")];
    const vehicles = [vehicle("v1", 2), vehicle("v2", 1 + (options.room ?? 0)), ...(options.parked ?? [])];
    const f = fleet({ orders, routes: [route("v1", "A", "B"), route("v2", "P")], vehicles, at: 1 });
    const before = f.engine.getRouteProgressSnapshot();
    f.engine.breakDownVehicle({
      vehicleId: "v1", expectedSimTime: 1, expectedRoute: before.routes[0] as never, expectedVehicleState: before.vehicleStates[0] as never,
    });
    for (const edge of options.close ?? []) f.graph.closeEdge(edge);
    return planRepairWait({
      before, snapshot: f.engine.getRouteProgressSnapshot(), graph: f.graph, depotNodeId: "D", orders,
      vehicles: vehicles.map((v) => (v.id === "v1" ? { ...v, status: "broken_down" as const } : v)),
      assignments: f.engine.getOrderAssignments(), vehicleId: "v1", orderIds: ["A", "B"], expectedAt: options.expectedAt,
      time: options.time ?? rules(), candidates: { parked: true, home: true },
    });
  }

  it("without anybody else the orders wait, however long it takes", () => {
    // At A 104 instead of 4, at B 107 instead of 7: 9 + 2 x 200. Nobody can take them: the same plan.
    expect(decide({ expectedAt: 101 })).toEqual({ waiting: ["A", "B"], costIfWaiting: 409, costIfSpread: 409 });
  });

  it("a parked vehicle takes both when the repair is long", () => {
    // v3: A 5, B 8, home 14: 13 + 2 x (1 + 1) + 30 for a vehicle that was not used. v1 drives home: 4.
    expect(decide({ expectedAt: 101, parked: [vehicle("v3")] })).toEqual({ waiting: [], costIfWaiting: 409, costIfSpread: 51 });
    // Back at 5: A 8, B 11: 9 + 2 x 8.
    expect(decide({ expectedAt: 5, parked: [vehicle("v3")] })).toEqual({ waiting: ["A", "B"], costIfWaiting: 25, costIfSpread: 51 });
  });

  it("one parked vehicle is one vehicle", () => {
    // Room for one: A goes (8 + 2 x 1 + 30), B waits (9 + 2 x 100).
    expect(decide({ expectedAt: 101, parked: [vehicle("v3", 1)] })).toMatchObject({ waiting: ["B"], costIfSpread: 40 + 209 });
  });

  it("a plan that serves more orders wins over a cheaper one", () => {
    // Limit 16. Back at 6 v1 can serve only A (9, home 13); B with v2 is home at 16.
    // Giving A away first would fill v2, and B could not be served by anybody.
    expect(decide({ expectedAt: 6, room: 1, time: rules({ maxRouteDuration: 16 }) })).toMatchObject({ waiting: ["A"] });
  });

  it("says nothing if the vehicle could not get home even then", () => {
    expect(decide({ expectedAt: 5, close: ["A-D", "A-B"] })).toBeNull();
  });
});

describe("return with time (M12)", () => {
  /** v1 (capacity 2) served A and stands at A since 5; P, Q and B wait. */
  function broken(at = 6) {
    const orders = [order("A"), order("B"), order("P"), order("Q")];
    const f = fleet({ orders, routes: [route("v1", "A", "B")], vehicles: [vehicle("v1", 2)], at: 5 });
    const snapshot = f.engine.getRouteProgressSnapshot();
    f.engine.breakDownVehicle({
      vehicleId: "v1", expectedSimTime: 5, expectedRoute: snapshot.routes[0] as never, expectedVehicleState: snapshot.vehicleStates[0] as never,
    });
    f.engine.advanceTo(at);
    return (extra: Partial<Parameters<typeof planReturn>[0]>) => {
      const result = planReturn({
        snapshot: f.engine.getRouteProgressSnapshot(), graph: f.graph, depotNodeId: "D", orders, vehicles: f.vehicles,
        vehicleId: "v1", waitingOrderIds: ["B", "P", "Q"], ...extra,
      });
      if (!result.ok || result.plan.kind !== "resume") throw new Error(JSON.stringify(result));
      return result.plan.sequence;
    };
  }

  it("takes the orders that waited for it first", () => {
    const plan = broken();
    expect(plan({})).toEqual(["B"]); // room for one, ascending ID
    expect(plan({ reservedOrderIds: ["Q"] })).toEqual(["Q"]);
  });

  it("tries the old sequence of those orders as well", () => {
    // v1 goes on from B; A2 (at A, 3 away) and C (2 away) wait. The road A-D is slow (9 over B and C).
    // Nearest first: C, A2 = 2 + 5 + 9 = 16. The old sequence A2, C = 3 + 5 + 4 = 12.
    const orders = [order("A"), order("B"), order("A2", undefined, "A"), order("C")];
    const f = fleet({ orders, routes: [route("v1", "A", "B")], at: 5 });
    const snapshot = f.engine.getRouteProgressSnapshot();
    f.engine.breakDownVehicle({
      vehicleId: "v1", expectedSimTime: 5, expectedRoute: snapshot.routes[0] as never, expectedVehicleState: snapshot.vehicleStates[0] as never,
    });
    f.graph.setTravelTimeMultiplier("A-D", 3);
    const planWith = (reservedOrderIds: readonly string[]) => {
      const result = planReturn({
        snapshot: f.engine.getRouteProgressSnapshot(), graph: f.graph, depotNodeId: "D", orders, vehicles: f.vehicles, vehicleId: "v1",
        waitingOrderIds: ["A2", "C"], reservedOrderIds, maxPasses: 0,
      });
      return result.ok && result.plan.kind === "resume" ? result.plan.sequence : null;
    };
    expect(planWith([])).toEqual(["C", "A2"]);
    expect(planWith(["A2", "C"])).toEqual(["A2", "C"]);
    expect(planWith(["C", "A2"])).toEqual(["C", "A2"]);
  });

  it("the repair counts toward the route limit", () => {
    // It broke down 1 minute after A, on A-B (3). Repaired at 6: B at 8, home 14.
    expect(broken()({ time: rules({ maxRouteDuration: 14 }) })).toEqual(["B"]);
    expect(broken(7)({ time: rules({ maxRouteDuration: 15 }) })).toEqual(["B"]);
    // B is where the edge ends, so it is on the way home whatever the limit says.
    expect(broken(100)({ time: rules({ maxRouteDuration: 14 }) })).toEqual(["B"]);
    // Q lies on the way as well (B-C-Q-D is 1 longer than B-C-D), P does not.
    expect(broken(100)({ time: rules({ maxRouteDuration: 14 }), waitingOrderIds: ["P"] })).toEqual([]);
    expect(broken(6)({ time: rules({ maxRouteDuration: 480 }), waitingOrderIds: ["P"] })).toEqual(["P"]);
  });

  it("leaves a late order to a cheaper trip", () => {
    const late = { time: rules(), waitingOrderIds: ["P"], orders: [order("A"), order("B"), order("P", [0, 12])] };
    // At B 8, P (through C, Q) 14: 2 late; home 18 instead of 14: 4 + 4.
    expect(broken()({ ...late, separately: () => 8 })).toEqual(["P"]);
    expect(broken()({ ...late, separately: () => 7 })).toEqual([]);
  });
});

describe("static plan with time (M12)", () => {
  it("does nothing without options", () => {
    const i = generateInstance("A", 3);
    expect(buildStaticPlan(i.buildGraph(), i.depot, i.orders, i.vehicles, {}).routes).toEqual(i.staticRoutes);
  });

  const lengthOf = (graph: RoadGraph, orders: readonly Order[], depotNodeId: string, r: Route, service = 0): number => {
    const engine = new SimulationEngine({
      graph, orders, routes: [r], depot: { id: "depot", name: "", nodeId: depotNodeId },
      vehicles: [{ ...vehicle(r.vehicleId, 1e9), depotId: "depot" }], serviceTimePerStop: service,
    });
    engine.start();
    engine.advanceTo(1e6);
    return engine.getState().completedAtSimTime ?? Number.NaN;
  };

  it("improves every route on its own: same orders per vehicle, never longer, mostly shorter", () => {
    let shorter = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const i = generateInstance("B", seed);
      const plan = buildStaticPlan(i.buildGraph(), i.depot, i.orders, i.vehicles, { improve: true });
      expect(plan.feasibility.feasible).toBe(true);
      expect(plan.routes.map((r) => [r.vehicleId, r.stops.map((s) => s.orderId).sort()])).toEqual(
        i.staticRoutes.map((r) => [r.vehicleId, r.stops.map((s) => s.orderId).sort()]),
      );
      const total = (routes: readonly Route[]): number => routes.reduce((sum, r) => sum + lengthOf(i.buildGraph(), i.orders, i.depot.nodeId, r), 0);
      expect(total(plan.routes)).toBeLessThanOrEqual(total(i.staticRoutes));
      if (total(plan.routes) < total(i.staticRoutes)) shorter += 1;
    }
    expect(shorter).toBeGreaterThan(6);
  }, 60_000);

  it("keeps the route limit; what fits nowhere is reported", () => {
    let tooLong = 0;
    let moved = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const i = generateInstance("A", seed);
      const longest = Math.max(...i.staticRoutes.map((r) => lengthOf(i.buildGraph(), i.orders, i.depot.nodeId, r, 1)));
      const maxRouteDuration = longest * 0.75;
      const plan = buildStaticPlan(i.buildGraph(), i.depot, i.orders, i.vehicles, { time: rules({ serviceTimePerStop: 1, maxRouteDuration }) });
      expect(plan.feasibility.feasible).toBe(true);
      for (const r of plan.routes) {
        expect(lengthOf(i.buildGraph(), i.orders, i.depot.nodeId, r, 1)).toBeLessThanOrEqual(maxRouteDuration + 1e-6);
        const before = new Set(i.staticRoutes.find((s) => s.vehicleId === r.vehicleId)?.stops.map((s) => s.orderId));
        moved += r.stops.filter((s) => !before.has(s.orderId)).length;
      }
      const served = plan.routes.flatMap((r) => r.stops.map((s) => s.orderId));
      expect([...served, ...plan.unassigned.map((u) => u.orderId)].sort()).toEqual(i.orders.map((o) => o.id));
      expect(plan.unassigned.every((u) => u.reason === "ROUTE_TOO_LONG")).toBe(true);
      tooLong += plan.unassigned.length;
    }
    expect(tooLong).toBeGreaterThan(5);
    expect(moved).toBeGreaterThan(3);
  });

  it("uses a vehicle without a route rather than leaving an order out", () => {
    const orders = [order("A"), order("P")];
    // Together 4 + 8 + 4 = 16; Clarke-Wright saves nothing by joining them, so force it with one long chain.
    const f = buildStaticPlan(buildGraph(), { id: "d1", name: "", nodeId: "D" }, [order("A"), order("B"), order("C"), order("Q")], [vehicle("v1"), vehicle("v2")], {
      time: rules({ maxRouteDuration: 13 }),
    });
    expect(f.unassigned).toEqual([]);
    expect(f.routes).toHaveLength(2);
    expect(orders).toHaveLength(2);
  });

  it("puts the stops in an order that meets the windows", () => {
    // Shortest: A, B, C (13 either way round). C is due at 4, A at 9.
    const orders = [order("A", [0, 9]), order("B"), order("C", [0, 4])];
    const plan = buildStaticPlan(buildGraph(), { id: "d1", name: "", nodeId: "D" }, orders, [vehicle("v1")], { time: rules() });
    expect(plan.routes[0]?.stops.map((s) => s.orderId)).toEqual(["C", "B", "A"]);
  });

  it("knows the tiers it is tested on", () => {
    expect(TIERS.A.vehicles).toBe(3);
  });
});
