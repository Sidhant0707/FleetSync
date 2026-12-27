import { fillTrip, planDispatch, travelCosts, type DepotCandidates } from "./dispatchPlanner.js";
import { planInsertion, planInsertionModeB } from "./insertionPlanner.js";
import { edgeTimeLeft, resumeNode } from "./returnPlanner.js";
import type { RoadGraph } from "./RoadGraph.js";
import {
  projectRoute,
  runSchedule,
  TIME_TOLERANCE,
  tripDeadline,
  UNUSED_VEHICLE_COST,
  windowsOf,
  type TimeRules,
} from "./schedule.js";
import { resolveRepairBoundary } from "./routeRepair.js";
import { scoreSequence } from "./sequenceOptimizer.js";
import type { OrderAssignment, RouteProgressSnapshot } from "./simulation.js";
import type { Order, Vehicle } from "./types.js";

/**
 * Wait for the repair, or give the orders away? (Phase 3, M12). Pure: it only
 * decides; the orchestrator keeps the orders that wait and places the others.
 *
 * A vehicle broke down and is expected back at `expectedAt`. Two plans for its
 * orders are compared:
 *
 *   wait     All of them stay and are delivered after the repair, as far as the
 *            vehicle can do that within its route limit. Then single orders
 *            move to vehicles on the road, always the one that saves most, as
 *            long as that lowers the cost.
 *   spread   Every order goes to another vehicle: on the road (modes C and B),
 *            then from the depot if the policies allow it. What nobody can take
 *            stays.
 *
 * The plan that leaves fewer orders without a vehicle wins, then the cheaper
 * one, then `wait`. Cost is travel plus weighted lateness, for the broken
 * vehicle and for everybody whose route changes, plus UNUSED_VEHICLE_COST for a
 * vehicle that was not used before.
 *
 * Without a window an order cannot be late, so waiting for hours would look
 * free. For this comparison only, such an order is due at the time at which the
 * plan before the breakdown would have delivered it. That holds for the orders
 * of the other vehicles too: a detour that delays them counts.
 *
 * The placement is an estimate. The orders that do not wait are placed
 * afterwards by the ordinary insertion pass.
 *
 * Deterministic: no clock, randomness or I/O.
 */

export interface RepairWaitInput {
  /** Just before the vehicle broke down: what the old plan would have done. */
  readonly before: Pick<RouteProgressSnapshot, "simTime" | "routes" | "vehicleStates">;
  /** Now: the vehicle is broken down and its orders are unassigned. */
  readonly snapshot: RouteProgressSnapshot;
  /** Current graph. Read only. */
  readonly graph: RoadGraph;
  readonly depotNodeId: string;
  readonly orders: readonly Order[];
  /** With registry statuses. */
  readonly vehicles: readonly Vehicle[];
  readonly assignments: readonly OrderAssignment[];
  readonly vehicleId: string;
  /** The orders it left behind. */
  readonly orderIds: readonly string[];
  readonly expectedAt: number;
  readonly time: TimeRules;
  readonly candidates: DepotCandidates;
}

export interface RepairWaitDecision {
  /** Orders that wait for the vehicle, in the order it should serve them. */
  readonly waiting: readonly string[];
  /** Estimated cost of the two plans, for the report. */
  readonly costIfWaiting: number;
  readonly costIfSpread: number;
}

export function planRepairWait(input: RepairWaitInput): RepairWaitDecision | null {
  const { snapshot, graph, depotNodeId, time, vehicleId } = input;
  const vehicle = input.vehicles.find((v) => v.id === vehicleId);
  const route = snapshot.routes.find((r) => r.vehicleId === vehicleId);
  const state = snapshot.vehicleStates.find((s) => s.vehicleId === vehicleId);
  if (vehicle === undefined || route === undefined || state?.phase !== "broken_down") {
    return null;
  }

  const due = plannedDeliveries(input);
  const orders = input.orders.map((o): Order => {
    const planned = due.get(o.id);
    return o.window !== undefined || planned === undefined
      ? o
      : { ...o, window: { earliest: 0, latest: planned } };
  });
  const orderOf = (id: string): Order | undefined => orders.find((o) => o.id === id);

  // ---- the broken vehicle after its repair ----
  const start = resumeNode(route, state, graph);
  const own = input.orderIds.flatMap((id) => orderOf(id) ?? []);
  const cost = travelCosts(graph, [start, depotNodeId, ...own.map((o) => o.nodeId)]);
  if (!Number.isFinite(cost(start, depotNodeId))) {
    return null; // repaired or not, it cannot get home as things are
  }
  const timing = {
    startTime: input.expectedAt + edgeTimeLeft(state),
    deadline: tripDeadline(state, snapshot.simTime, time),
    serviceTimePerStop: time.serviceTimePerStop,
    latenessWeight: time.latenessWeight,
  };
  const position = new Map(route.legs.map((leg) => [leg.arrivalOrderId, leg.legIndex] as const));
  /** What the vehicle can still serve of `ids`, and what its way home costs then. */
  const afterRepair = (ids: readonly string[]): { readonly kept: readonly string[]; readonly cost: number } => {
    const sequence = [...ids].sort(
      (a, b) => (position.get(a) ?? Infinity) - (position.get(b) ?? Infinity) || compareIds(a, b),
    );
    const stops = fillTrip({
      orders: sequence
        .flatMap((id) => orderOf(id) ?? [])
        .filter((o) => Number.isFinite(cost(start, o.nodeId)) && Number.isFinite(cost(o.nodeId, depotNodeId))),
      freeCapacity: vehicle.capacity, // they were all on board already
      startNodeId: start,
      endNodeId: depotNodeId,
      cost,
      timing,
      previousOrder: sequence,
    });
    return {
      kept: stops.map((stop) => stop.id),
      cost: scoreSequence(start, depotNodeId, stops, cost, timing).cost,
    };
  };

  // ---- the other vehicles, as if the orders had been placed ----
  interface Fleet {
    readonly snapshot: RouteProgressSnapshot;
    readonly assignments: readonly OrderAssignment[];
  }
  const insert = (fleet: Fleet, orderId: string): { readonly fleet: Fleet; readonly delta: number } | null => {
    const request = {
      snapshot: fleet.snapshot,
      graph,
      orders,
      vehicles: input.vehicles,
      assignments: fleet.assignments,
      orderId,
      time,
    };
    const c = planInsertion(request);
    const b = c.ok && c.plan.kind === "no_feasible_position" ? planInsertionModeB(request) : null;
    const plan =
      c.ok && c.plan.kind === "inserted" ? c.plan : b?.ok === true && b.plan.kind === "replanned" ? b.plan : null;
    if (plan === null) {
      return null;
    }
    return {
      delta: plan.delta,
      fleet: {
        snapshot: {
          ...fleet.snapshot,
          routes: fleet.snapshot.routes.map((r) => (r === plan.expectedRoute ? plan.route : r)),
          vehicleStates: fleet.snapshot.vehicleStates.map((s) =>
            s === plan.expectedVehicleState ? { ...s, routeVersion: plan.toVersion } : s,
          ),
        },
        assignments: fleet.assignments.map((a) =>
          a.orderId === orderId ? { orderId, state: "assigned", vehicleId: plan.vehicleId } : a,
        ),
      },
    };
  };
  const spread = (
    ids: readonly string[],
  ): { readonly fleet: Fleet; readonly cost: number; readonly left: readonly string[] } => {
    let fleet: Fleet = { snapshot, assignments: input.assignments };
    let total = 0;
    let left: string[] = [];
    for (const orderId of [...ids].sort(compareIds)) {
      const placed = insert(fleet, orderId);
      if (placed === null) {
        left.push(orderId);
      } else {
        fleet = placed.fleet;
        total += placed.delta;
      }
    }
    let vehicles = input.vehicles;
    while (left.length > 0) {
      const sent = planDispatch({
        snapshot,
        graph,
        depotNodeId,
        orders,
        vehicles,
        waitingOrderIds: left,
        candidates: input.candidates,
        time,
      });
      if (!sent.ok || sent.plan.kind === "none") {
        break;
      }
      const { plan } = sent;
      const used = snapshot.routes.some((r) => r.vehicleId === plan.vehicleId);
      const windows = windowsOf(orders);
      const { lateness } = runSchedule(
        snapshot.simTime,
        plan.route.legs.map((leg) => ({
          travel: leg.duration,
          orderId: leg.arrivalOrderId,
          window: leg.arrivalOrderId === null ? undefined : windows.get(leg.arrivalOrderId),
        })),
        time.serviceTimePerStop,
      );
      total += plan.cost + time.latenessWeight * lateness + (used ? 0 : UNUSED_VEHICLE_COST);
      vehicles = vehicles.filter((v) => v.id !== plan.vehicleId);
      left = left.filter((id) => !plan.sequence.includes(id));
    }
    return { fleet, cost: total, left };
  };

  // ---- plan "spread" ----
  const away = spread(input.orderIds);
  const rest = afterRepair(away.left);
  const spreadPlan = {
    waiting: rest.kept,
    lost: away.left.length - rest.kept.length,
    cost: away.cost + rest.cost,
  };

  // ---- plan "wait" ----
  let mine = afterRepair(input.orderIds);
  const tooLate = input.orderIds.filter((id) => !mine.kept.includes(id));
  const others = spread(tooLate);
  let { fleet } = others;
  let moved = others.cost;
  for (;;) {
    let best: { readonly gain: number; readonly mine: typeof mine; readonly placed: NonNullable<ReturnType<typeof insert>> } | null = null;
    for (const orderId of [...mine.kept].sort(compareIds)) {
      const placed = insert(fleet, orderId);
      if (placed === null) {
        continue;
      }
      const without = afterRepair(mine.kept.filter((id) => id !== orderId));
      const gain = mine.cost - without.cost - placed.delta;
      if (without.kept.length === mine.kept.length - 1 && gain > (best?.gain ?? 0) + TIME_TOLERANCE) {
        best = { gain, mine: without, placed };
      }
    }
    if (best === null) {
      break;
    }
    mine = best.mine;
    fleet = best.placed.fleet;
    moved += best.placed.delta;
  }
  const waitPlan = { waiting: mine.kept, lost: others.left.length, cost: moved + mine.cost };

  const spreadIsBetter =
    spreadPlan.lost !== waitPlan.lost
      ? spreadPlan.lost < waitPlan.lost
      : spreadPlan.cost < waitPlan.cost - TIME_TOLERANCE;
  return Object.freeze({
    waiting: Object.freeze([...(spreadIsBetter ? spreadPlan : waitPlan).waiting]),
    costIfWaiting: waitPlan.cost,
    costIfSpread: spreadPlan.cost,
  });
}

/** When the plan before the breakdown would have delivered each order. */
function plannedDeliveries(input: RepairWaitInput): ReadonlyMap<string, number> {
  const { before, graph, time } = input;
  const due = new Map<string, number>();
  const windows = windowsOf(input.orders);
  for (const route of before.routes) {
    const state = before.vehicleStates.find((s) => s.vehicleId === route.vehicleId);
    if (state === undefined) {
      continue;
    }
    const boundary = resolveRepairBoundary(route, state, graph);
    const projection = projectRoute({
      route,
      state,
      boundary: boundary.ok ? (boundary.boundary?.modifiableFrom ?? null) : null,
      simTime: before.simTime,
      graph,
      windows,
      serviceTimePerStop: time.serviceTimePerStop,
    });
    for (const stop of projection?.stops ?? []) {
      due.set(stop.orderId, stop.arrival);
    }
  }
  return due;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
