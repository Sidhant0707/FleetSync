import type { RoadGraph } from "./RoadGraph.js";
import type {
  Depot,
  Order,
  Route,
  Vehicle,
} from "./types.js";
import type { FeasibilityResult } from "./feasibility.js";
import { TIME_TOLERANCE, type TimeRules } from "./schedule.js";
import {
  cheapestPosition,
  planFeasibleSequence,
  scoreSequence,
  type SequenceStop,
} from "./sequenceOptimizer.js";
import {
  buildCostMatrix,
  getCost,
} from "./travelCost.js";
import { runClarkeWright } from "./clarkeWright.js";
import {
  assignVehiclesDeterministic,
} from "./vehicleAssignment.js";
import {
  checkPlanFeasibility,
} from "./planFeasibility.js";

export type UnassignedReason =
  | "CANCELLED"
  | "UNREACHABLE"
  | "DEMAND_EXCEEDS_CAPACITY"
  | "NO_VEHICLE_AVAILABLE"
  /** M12: no vehicle can serve it and be back within the route limit. */
  | "ROUTE_TOO_LONG";

export interface UnassignedOrder {
  readonly orderId: string;
  readonly reason: UnassignedReason;
}

export interface StaticPlanResult {
  readonly routes: readonly Route[];
  readonly unassigned: readonly UnassignedOrder[];
  readonly feasibility: FeasibilityResult;
}

/**
 * Optional second half of the static optimizer (M12): every Clarke-Wright route
 * is improved with 2-opt and Or-opt, both within the route.
 */
export interface StaticPlanOptions {
  /** Improve travel time. Implied by `time`. Default false. */
  readonly improve?: boolean;
  /**
   * Improve travel time plus weighted lateness, and keep the maximum route
   * duration. An order that does not fit into its route in time is moved to the
   * route where it costs least, or to a vehicle without one; if it fits nowhere
   * it is unassigned (ROUTE_TOO_LONG).
   */
  readonly time?: TimeRules;
  /** When the vehicles leave. Matters only with `time`. Default 0. */
  readonly startTime?: number;
}

/**
 * Builds the first complete static FleetSync routing plan.
 *
 * Pipeline:
 *
 * eligible vehicles
 * -> cancelled/pending split
 * -> capacity filter
 * -> directed cost matrix
 * -> reachability filter
 * -> Clarke-Wright
 * -> deterministic vehicle assignment
 * -> optional improvement of every route (M12, see StaticPlanOptions)
 * -> Route construction
 * -> final plan feasibility validation
 *
 * Unassigned orders are a valid outcome.
 *
 * This function does not implement:
 * - dynamic re-optimization
 * - heterogeneous vehicle capacities
 * - API/database/WebSocket logic
 */
export function buildStaticPlan(
  graph: RoadGraph,
  depot: Depot,
  orders: readonly Order[],
  vehicles: readonly Vehicle[],
  options: StaticPlanOptions = {},
): StaticPlanResult {
  const unassigned: UnassignedOrder[] = [];

  /*
   * Step 1: identify vehicles that can participate in this static plan.
   */
  const eligibleVehicles = vehicles
    .filter(
      (vehicle) =>
        vehicle.depotId === depot.id &&
        vehicle.status === "idle",
    )
    .slice()
    .sort((a, b) => compareIds(a.id, b.id));

  /*
   * Step 2: cancelled orders are explicitly reported as unassigned and never
   * enter the planning pipeline.
   */
  for (const order of orders) {
    if (order.status === "cancelled") {
      unassigned.push({
        orderId: order.id,
        reason: "CANCELLED",
      });
    }
  }

  /*
   * Step 3: only pending orders are considered by this static planner.
   */
  const pendingOrders = orders
    .filter((order) => order.status === "pending")
    .slice()
    .sort((a, b) => compareIds(a.id, b.id));

  /*
   * These maps intentionally contain the COMPLETE original input universe.
   * checkPlanFeasibility() must see the original entities, not only filtered
   * working subsets.
   */
  const {
    vehiclesMap,
    ordersMap,
    depotsMap,
  } = buildLookupMaps(
    vehicles,
    orders,
    depot,
  );

  /*
   * Step 4: if no eligible vehicles exist, all pending orders are unassigned.
   * We still run the final feasibility gate against the empty route set.
   */
  if (eligibleVehicles.length === 0) {
    for (const order of pendingOrders) {
      unassigned.push({
        orderId: order.id,
        reason: "NO_VEHICLE_AVAILABLE",
      });
    }

    const feasibility = checkPlanFeasibility(
      [],
      vehiclesMap,
      ordersMap,
      depotsMap,
      graph,
    );

    return {
      routes: Object.freeze([]),
      unassigned: Object.freeze(
        sortUnassigned(unassigned),
      ),
      feasibility,
    };
  }

  /*
   * Step 5: FleetSync assumes homogeneous capacity among eligible vehicles.
   */
  const commonCapacity = eligibleVehicles[0]!.capacity;

  /*
   * Reject invalid fleet configuration before doing any optimization work.
   */
  if (
    !Number.isFinite(commonCapacity) ||
    commonCapacity < 0
  ) {
    throw new Error(
      "FleetSync requires a finite non-negative vehicle capacity",
    );
  }

  for (const vehicle of eligibleVehicles) {
    if (vehicle.capacity !== commonCapacity) {
      throw new Error(
        "FleetSync requires homogeneous vehicle capacity",
      );
    }
  }

  /*
   * Step 6: an order exceeding one vehicle's capacity can never be served
   * by this homogeneous fleet.
   */
  const capacityFilteredOrders: Order[] = [];

  for (const order of pendingOrders) {
    if (order.demand > commonCapacity) {
      unassigned.push({
        orderId: order.id,
        reason: "DEMAND_EXCEEDS_CAPACITY",
      });
    } else {
      capacityFilteredOrders.push(order);
    }
  }

  /*
   * Step 7: build the exact node set needed by this planning run.
   * Duplicate order node IDs are harmless and are removed here.
   */
  const nodeIds = [
    ...new Set([
      depot.nodeId,
      ...capacityFilteredOrders.map(
        (order) => order.nodeId,
      ),
    ]),
  ];

  /*
   * Step 8: build the directed pairwise cost matrix through the existing
   * travel-cost layer. Dijkstra is not called directly here.
   */
  const costs = buildCostMatrix({
    graph,
    nodeIds,
  });

  /*
   * Step 9: an order must be reachable in both directions to form a valid
   * depot -> order -> depot solo route.
   */
  const reachableOrders: Order[] = [];

  for (const order of capacityFilteredOrders) {
    const outbound = getCost(
      costs,
      depot.nodeId,
      order.nodeId,
    );

    const inbound = getCost(
      costs,
      order.nodeId,
      depot.nodeId,
    );

    if (
      outbound === null ||
      inbound === null
    ) {
      unassigned.push({
        orderId: order.id,
        reason: "UNREACHABLE",
      });
    } else {
      reachableOrders.push(order);
    }
  }

  /*
   * Step 10: construct the initial routes with directed Clarke-Wright.
   */
  const { chains } = runClarkeWright({
    depotNodeId: depot.nodeId,
    orders: reachableOrders,
    vehicleCapacity: commonCapacity,
    costs,
  });

  /*
   * Step 11: deterministically assign chains to eligible vehicles.
   */
  const {
    assigned,
    unassignedChains,
  } = assignVehiclesDeterministic({
    chains,
    vehicleIds: eligibleVehicles.map(
      (vehicle) => vehicle.id,
    ),
  });

  /*
   * Step 12: every order belonging to a chain without a vehicle remains
   * unassigned.
   */
  for (const chain of unassignedChains) {
    for (const stop of chain.stops) {
      unassigned.push({
        orderId: stop.id,
        reason: "NO_VEHICLE_AVAILABLE",
      });
    }
  }

  /*
   * Step 12b (M12, optional): improve the order of stops of every route.
   */
  let tours = assigned.map(({ vehicleId, chain }) => ({ vehicleId, orders: chain.stops }));
  if (options.improve === true || options.time !== undefined) {
    const improved = improveTours({
      tours,
      vehicleIds: eligibleVehicles.map((vehicle) => vehicle.id),
      capacity: commonCapacity,
      depotNodeId: depot.nodeId,
      cost: (from, to) => getCost(costs, from, to)?.distance ?? Number.POSITIVE_INFINITY,
      options,
    });
    tours = improved.tours;
    for (const orderId of improved.tooLong) {
      unassigned.push({ orderId, reason: "ROUTE_TOO_LONG" });
    }
  }

  /*
   * Step 13: convert each assigned chain into the existing Route shape.
   *
   * Route sequence numbers are intentionally 1-based.
   */
  const routes: Route[] = tours.map(
    ({ vehicleId, orders: stops }) => ({
      id: `route-${vehicleId}`,
      vehicleId,
      version: 1,
      stops: Object.freeze(
        stops.map((stop, index) => ({
          orderId: stop.id,
          sequenceNo: index + 1,
        })),
      ),
    }),
  );

  /*
   * Step 15: final authoritative feasibility gate.
   *
   * No alternative validation result is substituted here.
   */
  const feasibility = checkPlanFeasibility(
    routes,
    vehiclesMap,
    ordersMap,
    depotsMap,
    graph,
  );

  /*
   * Step 16: return deterministic output.
   */
  return {
    routes: Object.freeze(routes),
    unassigned: Object.freeze(
      sortUnassigned(unassigned),
    ),
    feasibility,
  };
}

interface Tour {
  readonly vehicleId: string;
  readonly orders: readonly Order[];
}

/** See StaticPlanOptions (M12). Pure and deterministic. */
function improveTours(input: {
  readonly tours: readonly Tour[];
  readonly vehicleIds: readonly string[];
  readonly capacity: number;
  readonly depotNodeId: string;
  readonly cost: (from: string, to: string) => number;
  readonly options: StaticPlanOptions;
}): { readonly tours: Tour[]; readonly tooLong: readonly string[] } {
  const { depotNodeId, cost, options } = input;
  const { time, startTime = 0 } = options;
  const ends = {
    startNodeId: depotNodeId,
    endNodeId: depotNodeId,
    cost,
    timing:
      time === undefined
        ? undefined
        : {
            startTime,
            deadline: startTime + time.maxRouteDuration,
            serviceTimePerStop: time.serviceTimePerStop,
            latenessWeight: time.latenessWeight,
          },
  };
  const byId = new Map(input.tours.flatMap((tour) => tour.orders.map((o) => [o.id, o] as const)));
  const stopOf = (o: Order): SequenceStop => ({ id: o.id, nodeId: o.nodeId, window: o.window });
  const improve = (orders: readonly Order[]): { orders: Order[]; left: readonly string[] } => {
    const found = planFeasibleSequence({ ...ends, stops: orders.map(stopOf) });
    return { orders: found.order.map((id) => byId.get(id) as Order), left: found.outOfTime };
  };

  const tours = new Map<string, readonly Order[]>();
  const homeless: string[] = [];
  for (const { vehicleId, orders } of input.tours) {
    const { orders: better, left } = improve(orders);
    tours.set(vehicleId, better);
    homeless.push(...left);
  }

  const tooLong: string[] = [];
  for (const orderId of homeless.sort(compareIds)) {
    const order = byId.get(orderId) as Order;
    let best: { vehicleId: string; extra: number; orders: readonly Order[] } | null = null;
    for (const vehicleId of input.vehicleIds) {
      const orders = tours.get(vehicleId) ?? [];
      const demand = orders.reduce((sum, o) => sum + o.demand, order.demand);
      if (demand > input.capacity) {
        continue;
      }
      const stops = orders.map(stopOf);
      const before = scoreSequence(depotNodeId, depotNodeId, stops, cost, ends.timing);
      const place = cheapestPosition(ends, stops, stopOf(order));
      const extra = place.score.cost - before.cost;
      const tooLate = (place.score.overtime ?? 0) > (before.overtime ?? 0) + TIME_TOLERANCE;
      if (tooLate || place.score.infiniteLegs > 0 || (best !== null && extra >= best.extra)) {
        continue;
      }
      best = { vehicleId, extra, orders: place.stops.map((stop) => byId.get(stop.id) as Order) };
    }
    if (best === null) {
      tooLong.push(orderId);
    } else {
      tours.set(best.vehicleId, improve(best.orders).orders);
    }
  }

  return {
    tours: input.vehicleIds.flatMap((vehicleId) => {
      const orders = tours.get(vehicleId) ?? [];
      return orders.length === 0 ? [] : [{ vehicleId, orders }];
    }),
    tooLong,
  };
}

/**
 * Builds complete lookup maps from the ORIGINAL input collections.
 */
function buildLookupMaps(
  vehicles: readonly Vehicle[],
  orders: readonly Order[],
  depot: Depot,
): {
  vehiclesMap: Map<string, Vehicle>;
  ordersMap: Map<string, Order>;
  depotsMap: Map<string, Depot>;
} {
  const vehiclesMap = new Map<string, Vehicle>();

  for (const vehicle of vehicles) {
    vehiclesMap.set(vehicle.id, vehicle);
  }

  const ordersMap = new Map<string, Order>();

  for (const order of orders) {
    ordersMap.set(order.id, order);
  }

  const depotsMap = new Map<string, Depot>([
    [depot.id, depot],
  ]);

  return {
    vehiclesMap,
    ordersMap,
    depotsMap,
  };
}

function sortUnassigned(
  unassignedOrders: readonly UnassignedOrder[],
): UnassignedOrder[] {
  return [...unassignedOrders].sort(
    (a, b) => compareIds(a.orderId, b.orderId),
  );
}

function compareIds(
  a: string,
  b: string,
): number {
  return a < b ? -1 : a > b ? 1 : 0;
}