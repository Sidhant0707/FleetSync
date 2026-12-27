import { identifyAffectedEntities } from "../domain/affectedEntities.js";
import { OperationalEventOrchestrator, PRODUCT_POLICIES } from "../domain/eventOrchestrator.js";
import { planFallback } from "../domain/fallbackPlanner.js";
import { checkFleetInvariants } from "../domain/fleetInvariants.js";
import { planInsertion, planInsertionModeB } from "../domain/insertionPlanner.js";
import type { OperationalEvent } from "../domain/operationalEvents.js";
import { OperationalEventProcessor } from "../domain/operationalEventProcessor.js";
import { planReturn } from "../domain/returnPlanner.js";
import type { RoadGraph } from "../domain/RoadGraph.js";
import { SimulationEngine } from "../domain/simulation.js";
import { buildCostMatrix, getCost } from "../domain/travelCost.js";
import type { Order, Route, RouteStop, Vehicle } from "../domain/types.js";
import type { BenchmarkInstance } from "./instance.js";

/**
 * The four compared strategies (Phase 3, M6.1). All run the same engine
 * (closedEdgePolicy "block": a vehicle that meets a closed edge waits in
 * front of it), see the same events at the same simulation times, and are
 * measured the same way.
 *
 *   naive        nearest-neighbour routes, no repair
 *   static_only  the static Clarke-Wright plan, no repair
 *   cold         static plan; on every event, every vehicle's remaining
 *                stops are re-planned from scratch (nearest-neighbour start,
 *                unbounded 2-opt/Or-opt, no churn guard): a cold full
 *                re-optimization reference, still a heuristic
 *   fleetsync    static plan; localized repair (M4), warm-started bounded
 *                fallback (M5) only where that fails
 *
 * Every strategy retries blocked vehicles after a reopening (the engine
 * behaviour of a waiting vehicle), so "no repair" means no re-planning.
 *
 * Order cancellation (M7.5, S6): naive and static-only do not react: each
 * vehicle still drives to a cancelled stop, but the engine skips its service
 * (an inactive order is never delivered). Cold re-plans every vehicle with all
 * cancelled orders excluded and then skips any cancelled stop it could not
 * remove (a committed one). FleetSync uses the orchestrator (M7.4). Cancelled
 * orders count neither as delivered nor as undelivered.
 *
 * Vehicle breakdown (M9, S3): in every strategy the engine stops the vehicle
 * and its unserved orders become unassigned. Naive and static-only do not
 * react, so those orders are lost. Cold first offers each one (ascending ID)
 * to the vehicles still in service with the same insertion planner FleetSync
 * uses (mode C, else mode B), then re-plans every vehicle from scratch as on
 * any event. Cold has no inter-vehicle optimizer of its own, so S3 compares
 * sequencing, latency and stability after the same kind of reassignment, not
 * two ways of choosing the new vehicle. FleetSync uses the orchestrator (M9).
 *
 * New orders (M10, S4): in every strategy the engine registers the order as
 * unassigned. Naive and static-only do not react, so it is lost. Cold inserts
 * it with the same planner as FleetSync, then re-plans every vehicle, exactly
 * as after a breakdown. FleetSync uses the orchestrator. Only fleetsync_full
 * (and fleetsync_multitrip) may send out vehicles that are parked at the depot.
 *
 * Repaired vehicle (M11, S3_breakdown_return): in every strategy it continues
 * from where it broke down. Naive and static-only do not re-plan: the vehicle
 * resumes its old route, with every order it had left. Cold lets it take
 * waiting orders with the same planner as FleetSync, then re-plans every
 * vehicle. FleetSync uses the orchestrator. In this scenario the simulation
 * stays open until the last event for every strategy, so that nobody loses the
 * repaired vehicle because all the others happen to be home already.
 *
 * Next trips (M11): only fleetsync_multitrip sends a vehicle out again once it
 * is home. It also stays open until the last event in every scenario.
 */

/**
 * fleetsync_reassign (M8.5): fleetsync with unreachablePolicy "reassign".
 * fleetsync_full (M10): "reassign" plus reserveVehicles "dispatch".
 * fleetsync_multitrip (M11): fleetsync with PRODUCT_POLICIES, that is
 * fleetsync_full plus homeVehicles "next_trip".
 */
export const STRATEGIES = [
  "naive",
  "static_only",
  "cold",
  "fleetsync",
  "fleetsync_reassign",
  "fleetsync_full",
  "fleetsync_multitrip",
] as const;
export type StrategyId = (typeof STRATEGIES)[number];

export interface RunMetrics {
  readonly strategy: StrategyId;
  /** The instance's orders plus every new order of the scenario (M10). */
  readonly totalOrders: number;
  /** Orders cancelled by an applied event (never delivered, M7.5). */
  readonly cancelledOrders: number;
  /**
   * Stops a vehicle reached without serving them (order.skipped): cancelled
   * stops that were driven to instead of removed from the plan.
   */
  readonly skippedStops: number;
  /** Vehicles broken down at the end (M9). */
  readonly brokenVehicles: number;
  /** Orders assigned to no vehicle at the end, never delivered (M8.5). */
  readonly unassignedOrders: number;
  /**
   * Orders that became unassigned: dropped orders a vehicle released (M8.5)
   * and the unserved orders of a broken-down vehicle (M9).
   */
  readonly releasedOrders: number;
  /** T3 insertions from the unassigned pool, modes C and B (M8.5). */
  readonly poolInsertions: number;
  /** New orders in the scenario (M10), whether or not anybody took them. */
  readonly createdOrders: number;
  readonly createdDelivered: number;
  /** Sum over delivered new orders of delivery time minus arrival time. */
  readonly createdWaitTotal: number;
  /**
   * Repaired vehicles that continued, and the orders they were given at that
   * moment (M11). For a strategy without re-planning: its own old orders.
   */
  readonly returnedVehicles: number;
  readonly returnedOrders: number;
  /** Sum of all delivery times; divided by `delivered`, the mean one (M11). */
  readonly deliveryTimeTotal: number;
  /** Trips after a vehicle's first one, and their orders at departure (M11). */
  readonly nextTrips: number;
  readonly nextTripOrders: number;
  /** Parked vehicles sent out, and the orders they left the depot with (M10). */
  readonly dispatchedVehicles: number;
  readonly dispatchedOrders: number;
  readonly delivered: number;
  /** Orders taken off routes as unreachable and still undelivered. */
  readonly unreachable: number;
  readonly blockedVehicles: number;
  readonly completed: boolean;
  /** Completion time, or null if the run did not complete. */
  readonly makespan: number | null;
  readonly totalTravelTime: number;
  readonly vehiclesUsed: number;
  readonly events: number;
  /** Events whose M2 identification reported at least one affected route. */
  readonly affectingEvents: number;
  /** Wall-clock ms spent handling events (processing + any re-planning). */
  readonly latencyMeanMs: number;
  readonly latencyMaxMs: number;
  /** Committed route changes (sum of committed-path version increments). */
  readonly routeChanges: number;
  /** Remaining stops whose position changed or that were dropped/added. */
  readonly stopChurn: number;
  /** fleetsync: events that needed the warm fallback for some vehicle. */
  readonly fallbackEvents: number;
  /** Invariant violations seen after any event or at the end (must be 0). */
  readonly invariantViolations: number;
  /** Per-event handling latencies (ms), for pooled percentiles. */
  readonly latenciesMs: readonly number[];
  /**
   * Modified-route rate: over events, vehicles with an active route whose
   * committed route changed, divided by vehicles with an active route.
   */
  readonly modifiedRoutes: number;
  readonly activeRoutes: number;
  /**
   * Route sequence disruption: pairs of remaining stops kept on the same
   * vehicle whose relative order flipped, out of all such pairs.
   */
  readonly invertedPairs: number;
  readonly comparablePairs: number;
  /** Customer reassignment: remaining orders whose vehicle changed. */
  readonly reassignedOrders: number;
  readonly comparableOrders: number;
  /** Committed-progress preservation: committed items kept / checked. */
  readonly committedPreserved: number;
  readonly committedChecked: number;
}

export interface RunOptions {
  /** Simulation time to run to after the last event. */
  readonly horizon: number;
}

export function runStrategy(
  strategy: StrategyId,
  instance: BenchmarkInstance,
  events: readonly OperationalEvent[],
  options: RunOptions,
): RunMetrics {
  const graph = instance.buildGraph();
  const routes = strategy === "naive" ? nearestNeighbourRoutes(instance, graph) : instance.staticRoutes;
  const engine = new SimulationEngine({
    graph,
    depot: instance.depot,
    routes,
    orders: instance.orders,
    vehicles: instance.vehicles,
    closedEdgePolicy: "block",
  });
  engine.start();
  if (events.some((event) => event.type === "vehicle_available")) {
    engine.keepOpen();
  }

  const orchestrator =
    strategy === "fleetsync" ||
    strategy === "fleetsync_reassign" ||
    strategy === "fleetsync_full" ||
    strategy === "fleetsync_multitrip"
      ? new OperationalEventOrchestrator({
          engine,
          graph,
          orders: instance.orders,
          vehicles: instance.vehicles,
          ...(strategy === "fleetsync_reassign" ? { unreachablePolicy: "reassign" as const } : {}),
          ...(strategy === "fleetsync_full"
            ? { unreachablePolicy: "reassign" as const, reserveVehicles: "dispatch" as const }
            : {}),
          ...(strategy === "fleetsync_multitrip" ? PRODUCT_POLICIES : {}),
        })
      : null;
  const processor =
    orchestrator === null
      ? new OperationalEventProcessor({ engine, graph, orders: instance.orders, vehicles: instance.vehicles })
      : null;
  const coldHeld = new Map<string, string>();
  const processorCancelled = new Set<string>();
  /** The orders cold plans with; the instance's own array until one is created. */
  let coldOrders = instance.orders;

  const latencies: number[] = [];
  let modifiedRoutes = 0;
  let activeRoutes = 0;
  let invertedPairs = 0;
  let comparablePairs = 0;
  let reassignedOrders = 0;
  let comparableOrders = 0;
  let committedPreserved = 0;
  let committedChecked = 0;
  let stopChurn = 0;
  let fallbackEvents = 0;
  let affectingEvents = 0;
  let invariantViolations = 0;
  let releasedOrders = 0;
  let poolInsertions = 0;

  const held = (): ReadonlyMap<string, string> =>
    orchestrator !== null
      ? new Map(orchestrator.getUnreachableOrders().map((u) => [u.orderId, u.vehicleId]))
      : coldHeld;

  const brokenDownVehicleIds = (): ReadonlySet<string> =>
    new Set(
      (orchestrator ?? processor)
        ?.getVehicles()
        .filter((v) => v.status === "broken_down")
        .map((v) => v.id),
    );

  /** Orders with derived statuses (cancellations included). */
  const currentOrders = (): readonly Order[] =>
    orchestrator?.getOrders() ?? processor?.getOrders() ?? instance.orders;
  const cancelledIds = (): string[] =>
    currentOrders()
      .filter((o) => o.status === "cancelled")
      .map((o) => o.id);

  // ORDER_STATUS is checked too, against the engine's delivery records (M7.5).
  const check = (): void => {
    invariantViolations += checkFleetInvariants({
      snapshot: engine.getRouteProgressSnapshot(),
      graph,
      orders: currentOrders(),
      vehicles: instance.vehicles,
      heldOrders: held(),
      ...(orchestrator === null ? {} : { unassignedOrders: new Set(orchestrator.getUnassignedOrders()) }),
      deliveries: engine.getState().deliveries,
      assignments: engine.getOrderAssignments(),
      brokenDownVehicleIds: brokenDownVehicleIds(),
    }).violations.length;
  };

  /**
   * Advances simulated time; returns the stops of trips that left on the way
   * (M11), which are added stops like those of any other departure.
   */
  const advance = (time: number): number => {
    if (orchestrator === null) {
      engine.advanceTo(time);
      return 0;
    }
    return orchestrator.advanceTo(time).departures.filter((a) => a.kind === "dispatched").length;
  };

  for (const event of [...events].sort((a, b) => a.effectiveTime - b.effectiveTime)) {
    // Bring the engine to the event time outside the timed section, so the
    // latency measures handling only, not simulated travel.
    if (engine.getState().simTime < event.effectiveTime && engine.getState().status === "running") {
      stopChurn += advance(event.effectiveTime);
    }
    const before = remainingSequences(engine);
    const snapshot = engine.getRouteProgressSnapshot();

    const start = performance.now();
    if (orchestrator !== null) {
      const result = orchestrator.handle(event);
      if (result.repair?.status === "completed" && result.repair.fallbacks.length > 0) {
        fallbackEvents += 1;
      }
      if (result.repair?.status === "cancellation" && result.repair.cancellation.kind === "replanned") {
        fallbackEvents += 1;
      }
      if (
        result.repair?.status === "completed" ||
        result.repair?.status === "cancellation" ||
        result.repair?.status === "breakdown" ||
        result.repair?.status === "new_order" ||
        result.repair?.status === "vehicle_return"
      ) {
        for (const a of result.repair.assignments) {
          if (a.kind === "released") releasedOrders += 1;
          if (a.kind === "inserted") poolInsertions += 1;
        }
      }
      if (
        (result.repair?.status === "breakdown" ||
          result.repair?.status === "new_order" ||
          result.repair?.status === "vehicle_return") &&
        result.repair.assignments.some((a) => a.kind === "inserted" && a.mode === "B")
      ) {
        fallbackEvents += 1;
      }
    } else if (processor !== null) {
      const result = processor.process(event);
      if (result.status === "applied") {
        // An applied cancellation is final, so a set kept here is exact and
        // keeps status derivation out of the timed section.
        if (event.type === "order_cancelled") {
          processorCancelled.add(event.orderId);
          // M8.1: a held (cold) or unassigned order is cancelled in the
          // engine in one operation; the held set follows on success.
          if (engine.cancelOrder(event.orderId).ok) {
            coldHeld.delete(event.orderId);
          }
        }
        if (event.type === "vehicle_broken_down") {
          releasedOrders += stopVehicle(engine, event.vehicleId, coldHeld);
        }
        if (event.type === "vehicle_available") {
          returnVehicle(engine, graph, coldOrders, instance.vehicles, event.vehicleId, strategy === "cold");
        }
        if (event.type === "order_created" && engine.registerOrder(event.orderId).ok) {
          const { orderId: createdId, nodeId, demand } = event;
          coldOrders = [...coldOrders, { id: createdId, nodeId, demand, status: "pending" }];
        }
        if (strategy === "cold") {
          // Only a breakdown or a new order leaves cold with unassigned orders;
          // without one this step must not add to cold's measured latency.
          if (releasedOrders > 0 || coldOrders !== instance.orders) {
            poolInsertions += insertUnassigned(engine, graph, coldOrders, instance.vehicles);
          }
          coldReplan(engine, graph, coldOrders, instance.vehicles, coldHeld, [...processorCancelled]);
        }
        if (event.type === "road_reopened") {
          engine.retryBlockedVehicles();
        }
        if (event.type === "order_cancelled") {
          skipCancelledAhead(engine, processorCancelled);
        }
      }
    }
    latencies.push(performance.now() - start);

    if (isAffecting(event, snapshot)) {
      affectingEvents += 1;
    }
    const after = remainingSequences(engine);
    stopChurn += churnBetween(before, after);

    const afterSnapshot = engine.getRouteProgressSnapshot();
    snapshot.routes.forEach((route, index) => {
      const state = snapshot.vehicleStates[index];
      if (state === undefined || state.phase === "completed" || state.phase === "broken_down") return;
      activeRoutes += 1;
      const next = afterSnapshot.routes.find((r) => r.vehicleId === route.vehicleId);
      if (next !== undefined && next.version !== route.version) modifiedRoutes += 1;
    });

    const owner = (m: Map<string, string[]>): Map<string, string> =>
      new Map([...m].flatMap(([v, ids]) => ids.map((id) => [id, v] as const)));
    const ownerBefore = owner(before);
    const ownerAfter = owner(after);
    for (const [orderId, vehicleId] of ownerBefore) {
      const now = ownerAfter.get(orderId);
      if (now !== undefined) {
        comparableOrders += 1;
        if (now !== vehicleId) reassignedOrders += 1;
      }
    }
    for (const [vehicleId, old] of before) {
      const next = after.get(vehicleId) ?? [];
      const common = old.filter((id) => next.includes(id));
      for (let i = 0; i < common.length; i++) {
        for (let j = i + 1; j < common.length; j++) {
          comparablePairs += 1;
          if (next.indexOf(common[i] as string) > next.indexOf(common[j] as string)) invertedPairs += 1;
        }
      }
    }

    const later = [...afterSnapshot.finishedTrips.map((t) => t.vehicleState), ...afterSnapshot.vehicleStates];
    snapshot.vehicleStates.forEach((state) => {
      // The same trip: by now the vehicle may be on its next one (M11).
      const now = later.find((s) => s.vehicleId === state.vehicleId && s.routeId === state.routeId);
      const items: [readonly string[], readonly string[] | undefined][] = [
        [state.completedEdgeIds, now?.completedEdgeIds],
        [state.servedOrderIds, now?.servedOrderIds],
      ];
      for (const [old, next] of items) {
        old.forEach((id, k) => {
          committedChecked += 1;
          if (next?.[k] === id) committedPreserved += 1;
        });
      }
      if (state.currentEdgeId !== null) {
        committedChecked += 1;
        if (now?.currentEdgeId === state.currentEdgeId && now.edgeDuration === state.edgeDuration) {
          committedPreserved += 1;
        }
      }
    });
    check();
  }

  // No further events: an open simulation may end once everybody is home.
  engine.close();
  if (engine.getState().status === "running") {
    stopChurn += advance(Math.max(options.horizon, engine.getState().simTime));
  }
  check();

  const state = engine.getState();
  const createdAt = new Map(
    events.flatMap((e) => (e.type === "order_created" ? [[e.orderId, e.effectiveTime] as const] : [])),
  );
  const createdWaits = state.deliveries.flatMap((d) => {
    const arrived = createdAt.get(d.orderId);
    return arrived === undefined ? [] : [d.deliveredAtSimTime - arrived];
  });
  const final = engine.getRouteProgressSnapshot();
  const finalRoutes = [...final.finishedTrips.map((t) => t.route), ...final.routes];
  const finalStates = [...final.finishedTrips.map((t) => t.vehicleState), ...final.vehicleStates];
  const departed = engine.getEvents().flatMap((e) => (e.type === "vehicle.dispatched" ? [e] : []));
  const firstTrips = departed.filter((e) => e.tripNumber === 1);
  const nextTrips = departed.filter((e) => e.tripNumber > 1);
  const returns = engine.getEvents().flatMap((e) => (e.type === "vehicle.available" ? [e] : []));
  const ordersOf = (list: readonly { readonly orderIds: readonly string[] }[]): number =>
    list.reduce((sum, e) => sum + e.orderIds.length, 0);
  return Object.freeze({
    strategy,
    totalOrders: instance.orders.length + createdAt.size,
    cancelledOrders: cancelledIds().length,
    skippedStops: engine.getEvents().filter((e) => e.type === "order.skipped").length,
    brokenVehicles: state.vehicles.filter((v) => v.phase === "broken_down").length,
    unassignedOrders: engine.getOrderAssignments().filter((a) => a.state === "unassigned").length,
    releasedOrders,
    poolInsertions,
    createdOrders: createdAt.size,
    createdDelivered: createdWaits.length,
    createdWaitTotal: createdWaits.reduce((sum, wait) => sum + wait, 0),
    deliveryTimeTotal: state.deliveries.reduce((sum, d) => sum + d.deliveredAtSimTime, 0),
    returnedVehicles: returns.length,
    returnedOrders: ordersOf(returns),
    nextTrips: nextTrips.length,
    nextTripOrders: ordersOf(nextTrips),
    dispatchedVehicles: firstTrips.length,
    dispatchedOrders: ordersOf(firstTrips),
    delivered: state.deliveries.length,
    unreachable: [...held().keys()].filter((id) => !state.deliveries.some((d) => d.orderId === id)).length,
    blockedVehicles: state.vehicles.filter((v) => v.phase === "blocked").length,
    completed: state.status === "completed",
    makespan: state.completedAtSimTime,
    totalTravelTime: finalStates.reduce((sum, v) => sum + v.totalTravelTime, 0),
    vehiclesUsed: new Set(finalRoutes.filter((r) => r.legs.length > 1).map((r) => r.vehicleId)).size,
    events: events.length,
    affectingEvents,
    latencyMeanMs: latencies.length === 0 ? 0 : latencies.reduce((a, b) => a + b, 0) / latencies.length,
    latencyMaxMs: latencies.length === 0 ? 0 : Math.max(...latencies),
    routeChanges: finalRoutes.reduce((sum, r) => sum + (r.version - 1), 0),
    stopChurn,
    fallbackEvents,
    invariantViolations,
    latenciesMs: Object.freeze(latencies),
    modifiedRoutes,
    activeRoutes,
    invertedPairs,
    comparablePairs,
    reassignedOrders,
    comparableOrders,
    committedPreserved,
    committedChecked,
  });
}

/**
 * Stops a vehicle in the engine (M9) and returns how many orders became
 * unassigned. A vehicle without a route, or home already, has nothing to stop;
 * a completed one releases the orders cold still holds for it.
 */
function stopVehicle(engine: SimulationEngine, vehicleId: string, held: Map<string, string>): number {
  const request = (): Parameters<SimulationEngine["breakDownVehicle"]>[0] | null => {
    const snapshot = engine.getRouteProgressSnapshot();
    const expectedRoute = snapshot.routes.find((r) => r.vehicleId === vehicleId);
    const expectedVehicleState = snapshot.vehicleStates.find((v) => v.vehicleId === vehicleId);
    return expectedRoute === undefined || expectedVehicleState === undefined
      ? null
      : { vehicleId, expectedSimTime: snapshot.simTime, expectedRoute, expectedVehicleState };
  };

  const first = request();
  if (first === null) {
    return 0;
  }
  const stopped = engine.breakDownVehicle(first);
  if (stopped.ok) {
    for (const orderId of stopped.releasedOrderIds) held.delete(orderId);
    return stopped.releasedOrderIds.length;
  }
  let released = 0;
  for (const orderId of [...held].filter(([, v]) => v === vehicleId).map(([o]) => o)) {
    const next = request();
    if (next !== null && engine.releaseOrder({ ...next, orderId }).ok) {
      held.delete(orderId);
      released += 1;
    }
  }
  return released;
}

/**
 * Lets a repaired vehicle continue (M11). With `replan` it takes waiting
 * orders (planReturn), as FleetSync's does; without, it resumes its old route
 * from where it stands. A vehicle at the depot has nothing to resume.
 */
function returnVehicle(
  engine: SimulationEngine,
  graph: RoadGraph,
  orders: readonly Order[],
  vehicles: readonly Vehicle[],
  vehicleId: string,
  replan: boolean,
): void {
  const snapshot = engine.getRouteProgressSnapshot();
  const expectedRoute = snapshot.routes.find((r) => r.vehicleId === vehicleId);
  const expectedVehicleState = snapshot.vehicleStates.find((s) => s.vehicleId === vehicleId);
  if (expectedRoute === undefined || expectedVehicleState?.phase !== "broken_down") {
    return;
  }
  const request = { vehicleId, expectedSimTime: snapshot.simTime, expectedRoute, expectedVehicleState };
  if (!replan) {
    engine.returnToService({ ...request, newRoute: { ...expectedRoute, version: expectedRoute.version + 1 } });
    return;
  }
  const planned = planReturn({
    snapshot,
    graph,
    depotNodeId: engine.getState().depotNodeId,
    orders,
    vehicles,
    vehicleId,
    waitingOrderIds: engine
      .getOrderAssignments()
      .filter((a) => a.state === "unassigned")
      .map((a) => a.orderId),
  });
  if (planned.ok && planned.plan.kind === "resume") {
    engine.returnToService({ ...request, newRoute: planned.plan.route });
  }
}

/**
 * Cold's reassignment step (M9): every unassigned order, in ascending ID, goes
 * where the insertion planner puts it (mode C, else mode B). Returns how many
 * were placed. Without unassigned orders it does nothing.
 */
function insertUnassigned(
  engine: SimulationEngine,
  graph: RoadGraph,
  orders: readonly Order[],
  vehicles: readonly Vehicle[],
): number {
  let placed = 0;
  for (const { orderId, state } of engine.getOrderAssignments()) {
    if (state !== "unassigned") {
      continue;
    }
    const input = {
      snapshot: engine.getRouteProgressSnapshot(),
      graph,
      orders,
      vehicles,
      assignments: engine.getOrderAssignments(),
      orderId,
    };
    const c = planInsertion(input);
    const b = c.ok && c.plan.kind === "no_feasible_position" ? planInsertionModeB(input) : null;
    const plan =
      c.ok && c.plan.kind === "inserted"
        ? c.plan
        : b !== null && b.ok && b.plan.kind === "replanned"
          ? b.plan
          : null;
    if (plan === null) {
      continue;
    }
    const committed = engine.replaceCommittedPlan({
      vehicleId: plan.vehicleId,
      expectedSimTime: plan.expectedSimTime,
      expectedRoute: plan.expectedRoute,
      expectedVehicleState: plan.expectedVehicleState,
      newRoute: plan.route,
    });
    if (committed.ok) {
      placed += 1;
    }
  }
  return placed;
}

/** Cold reference: every vehicle re-planned from scratch, in vehicleId order. */
function coldReplan(
  engine: SimulationEngine,
  graph: RoadGraph,
  orders: readonly Order[],
  vehicles: readonly Vehicle[],
  held: Map<string, string>,
  cancelledOrderIds: readonly string[],
): void {
  for (const vehicle of [...vehicles].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const result = planFallback({
      snapshot: engine.getRouteProgressSnapshot(),
      graph,
      orders,
      vehicles,
      vehicleId: vehicle.id,
      heldOrderIds: [...held.entries()].filter(([, v]) => v === vehicle.id).map(([o]) => o),
      start: "cold",
      churnGuard: false,
      excludedOrderIds: cancelledOrderIds,
      maxPasses: 10_000,
      maxEvaluations: 10_000_000,
    });
    if (!result.ok || result.plan.kind !== "replanned") {
      continue;
    }
    const plan = result.plan;
    const committed = engine.replaceCommittedPlan({
      vehicleId: plan.vehicleId,
      expectedSimTime: plan.expectedSimTime,
      expectedRoute: plan.expectedRoute,
      expectedVehicleState: plan.expectedVehicleState,
      newRoute: plan.route,
      cancelledOrderIds: plan.removed,
    });
    if (committed.ok) {
      for (const orderId of plan.reinserted) held.delete(orderId);
      for (const orderId of plan.dropped) held.set(orderId, plan.vehicleId);
    }
  }
}

/**
 * Makes the engine skip every cancelled stop still ahead on a route that is
 * not already pending a skip (the no-repair response to a cancellation, and
 * cold's response for stops it could not remove). One request at a time on a
 * fresh snapshot, because each success changes the vehicle state.
 */
function skipCancelledAhead(engine: SimulationEngine, cancelled: ReadonlySet<string>): void {
  for (;;) {
    const snapshot = engine.getRouteProgressSnapshot();
    let request: Parameters<SimulationEngine["cancelStopService"]>[0] | null = null;
    snapshot.routes.forEach((route, index) => {
      const state = snapshot.vehicleStates[index];
      if (
        request !== null ||
        state === undefined ||
        state.phase === "completed" ||
        state.phase === "broken_down"
      ) {
        return;
      }
      const from = state.phase === "servicing" ? state.legIndex + 1 : state.legIndex;
      for (const leg of route.legs.slice(from)) {
        const orderId = leg.arrivalOrderId;
        if (orderId !== null && cancelled.has(orderId) && !state.pendingSkipOrderIds.includes(orderId)) {
          request = {
            vehicleId: route.vehicleId,
            orderId,
            expectedSimTime: snapshot.simTime,
            expectedRoute: route,
            expectedVehicleState: state,
          };
          return;
        }
      }
    });
    if (request === null || !engine.cancelStopService(request).ok) {
      return;
    }
  }
}

/** Naive baseline: vehicles in turn take the nearest order that still fits. */
export function nearestNeighbourRoutes(instance: BenchmarkInstance, graph: RoadGraph): Route[] {
  const matrix = buildCostMatrix({
    graph,
    nodeIds: [instance.depot.nodeId, ...instance.orders.map((o) => o.nodeId)],
  });
  const cost = (a: string, b: string): number => getCost(matrix, a, b)?.distance ?? Number.POSITIVE_INFINITY;
  const left = [...instance.orders].sort((a, b) => (a.id < b.id ? -1 : 1));
  const routes: Route[] = [];

  for (const vehicle of instance.vehicles) {
    const stops: RouteStop[] = [];
    let at = instance.depot.nodeId;
    let load = 0;
    while (true) {
      let best: Order | undefined;
      for (const o of left) {
        if (load + o.demand <= vehicle.capacity && (best === undefined || cost(at, o.nodeId) < cost(at, best.nodeId))) {
          best = o;
        }
      }
      if (best === undefined) break;
      left.splice(left.indexOf(best), 1);
      stops.push({ orderId: best.id, sequenceNo: stops.length + 1 });
      load += best.demand;
      at = best.nodeId;
    }
    if (stops.length > 0) {
      routes.push({ id: `route-${vehicle.id}`, vehicleId: vehicle.id, version: 1, stops });
    }
  }
  if (left.length > 0) {
    throw new Error(`Naive construction left ${String(left.length)} orders unassigned`);
  }
  return routes;
}

function remainingSequences(engine: SimulationEngine): Map<string, string[]> {
  const snapshot = engine.getRouteProgressSnapshot();
  const result = new Map<string, string[]>();
  snapshot.routes.forEach((r, index) => {
    const state = snapshot.vehicleStates[index];
    const served = new Set(state?.servedOrderIds ?? []);
    result.set(
      r.vehicleId,
      // A broken-down vehicle serves nothing more (M9).
      state?.phase === "broken_down"
        ? []
        : r.legs.flatMap((leg) =>
            leg.arrivalOrderId === null || served.has(leg.arrivalOrderId) ? [] : [leg.arrivalOrderId],
          ),
    );
  });
  return result;
}

/**
 * Stop churn per vehicle: stops dropped or added, plus the minimum number of
 * common stops that must move to turn the old order into the new one
 * (common count minus the longest common subsequence). Every stop of a vehicle
 * that was sent out in between is an added stop (M10).
 */
export function churnBetween(before: Map<string, string[]>, after: Map<string, string[]>): number {
  let churn = 0;
  for (const [vehicleId, old] of before) {
    const next = after.get(vehicleId) ?? [];
    const common = old.filter((id) => next.includes(id));
    const nextCommon = next.filter((id) => old.includes(id));
    churn += old.length - common.length + (next.length - nextCommon.length);
    churn += common.length - lcsLength(common, nextCommon);
  }
  for (const [vehicleId, stops] of after) {
    if (!before.has(vehicleId)) churn += stops.length;
  }
  return churn;
}

function lcsLength(a: readonly string[], b: readonly string[]): number {
  const row = new Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j] as number;
      row[j] = x === b[j - 1] ? diagonal + 1 : Math.max(above, row[j - 1] as number);
      diagonal = above;
    }
  }
  return row[b.length] as number;
}

/**
 * Closures and retimes affect a route when M2 reports one. A cancellation
 * affects a route when its order is a stop the vehicle has not passed yet. A
 * breakdown affects a route when the vehicle leaves an undelivered stop. A new
 * order is on no route yet, but the plan must change to serve it: it counts.
 * So does a repaired vehicle that stands on the road (M11).
 */
function isAffecting(event: OperationalEvent, snapshot: ReturnType<SimulationEngine["getRouteProgressSnapshot"]>): boolean {
  const input = { routes: snapshot.routes, vehicleStates: snapshot.vehicleStates };
  if (event.type === "order_cancelled") {
    const result = identifyAffectedEntities(event, input);
    return (
      result.ok &&
      result.kind === "order_cancelled" &&
      (result.assignment?.stop === "committed" || result.assignment?.stop === "modifiable")
    );
  }
  if (event.type === "vehicle_broken_down") {
    const result = identifyAffectedEntities(event, input);
    return (
      result.ok && result.kind === "vehicle_broken_down" && (result.route?.remainingStops.length ?? 0) > 0
    );
  }
  if (event.type === "order_created") {
    return true;
  }
  if (event.type === "vehicle_available") {
    return snapshot.vehicleStates.some((s) => s.vehicleId === event.vehicleId && s.phase === "broken_down");
  }
  if (event.type !== "road_closed" && event.type !== "travel_time_changed") {
    return false;
  }
  const result = identifyAffectedEntities(event, input);
  return result.ok && result.affectedRoutes.length > 0;
}
