import { identifyAffectedEntities } from "./affectedEntities.js";
import { planFallback, type FallbackPlan } from "./fallbackPlanner.js";
import { checkFleetInvariants } from "./fleetInvariants.js";
import type { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute, RouteLeg, RouteLegKind } from "./routeExpansion.js";
import { resolveRepairBoundary } from "./routeRepair.js";
import type { TimeRules } from "./schedule.js";
import type { SequenceLimits } from "./sequenceOptimizer.js";
import { shortestPath } from "./shortestPath.js";
import type {
  RouteProgressSnapshot,
  StopServiceCancellationRequest,
  VehicleSimulationState,
} from "./simulation.js";
import type { Order, RoadEdge, Vehicle } from "./types.js";

/**
 * Cancellation repair for ONE cancelled order (Phase 3, M7.3). Pure: it reads
 * the snapshot and the graph and returns what the orchestrator should commit;
 * it never touches the engine.
 *
 * Where the order's stop sits decides the response (classified by M2's
 * `order_cancelled` identification, the same rule plan replacement uses):
 *
 *   on no route       `off_route`. A pending or UNREACHABLE order: nothing on
 *                     a route changes (the orchestrator updates the pool).
 *   committed stop    `skip`, reason COMMITTED_STOP. The leg into the stop is
 *                     fully committed (the vehicle is on its final edge), so
 *                     the plan cannot change; the engine's skip-on-arrival
 *                     (cancelStopService) removes the service obligation.
 *   modifiable stop   mode C, drop and splice: the leg into the stop and the
 *                     leg out of it become ONE shortest-path leg from the leg's
 *                     start (the decision node, after the committed prefix,
 *                     when it is the boundary leg) to the next stop or the
 *                     depot. Every other leg keeps its edges and arrival
 *                     order; later legs are renumbered and their sequence
 *                     numbers move down by one. Offered as `spliced` for
 *                     replaceCommittedPlan.
 *   splice infeasible mode B: when the spliced leg has no open path, or the
 *                     remaining route would still contain a closed edge (a
 *                     hazard left by an earlier failed repair; the engine only
 *                     accepts open edges after the boundary), the M5 fallback
 *                     re-plans the vehicle with EVERY cancelled order excluded
 *                     from both the remaining stops and the held orders, so a
 *                     cancelled order can never be re-inserted. `replanned`.
 *   no feasible plan  when the fallback cannot produce a plan (e.g. the depot
 *                     is unreachable from the decision node), `skip`, reason
 *                     NO_FEASIBLE_REPLAN: the plan is left as it is and the
 *                     stop is skipped if the vehicle ever reaches it.
 *
 * A passed or in-service stop is not cancellable; the processor rejects such
 * events first, so reaching it here means inconsistent input (NOT_CANCELLABLE).
 */

export interface CancellationRepairInput extends SequenceLimits {
  readonly snapshot: Pick<RouteProgressSnapshot, "simTime" | "routes" | "vehicleStates">;
  /** Current graph. Read only. */
  readonly graph: RoadGraph;
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
  /** The order being cancelled now. */
  readonly orderId: string;
  /** Every cancelled order, this one included; excluded from any re-plan. */
  readonly cancelledOrderIds: readonly string[];
  /** UNREACHABLE pool: orderId -> vehicleId still carrying it. */
  readonly heldOrders?: ReadonlyMap<string, string>;
  /** For the re-plan of mode B only: a splice never makes a vehicle later (M12). */
  readonly time?: TimeRules | undefined;
}

interface PlanBase {
  readonly orderId: string;
}

interface OnRouteBase extends PlanBase {
  readonly vehicleId: string;
  readonly routeId: string;
  /** Leg whose arrival order is the cancelled order. */
  readonly legIndex: number;
}

export type CancellationPlan =
  | (PlanBase & { readonly kind: "off_route" })
  | (OnRouteBase & {
      readonly kind: "spliced";
      readonly fromVersion: number;
      readonly toVersion: number;
      readonly route: ExpandedRoute;
      readonly expectedSimTime: number;
      readonly expectedRoute: ExpandedRoute;
      readonly expectedVehicleState: VehicleSimulationState;
    })
  | (OnRouteBase & {
      readonly kind: "replanned";
      /** Why the splice was not used. */
      readonly reason: "SPLICE_NO_PATH" | "SPLICE_INVALID";
      readonly detail: string;
      readonly fallback: Extract<FallbackPlan, { readonly kind: "replanned" }>;
    })
  | (OnRouteBase & {
      readonly kind: "skip";
      readonly reason: "COMMITTED_STOP" | "NO_FEASIBLE_REPLAN";
      readonly detail: string;
      readonly request: StopServiceCancellationRequest;
    });

export type CancellationRepairResult =
  | { readonly ok: true; readonly plan: CancellationPlan }
  | {
      readonly ok: false;
      readonly reason: "INCONSISTENT_INPUT" | "NOT_CANCELLABLE";
      readonly detail: string;
    };

export function planCancellationRepair(
  input: CancellationRepairInput,
): CancellationRepairResult {
  const { snapshot, graph, orderId } = input;

  const identification = identifyAffectedEntities(
    { type: "order_cancelled", id: `cancellation-repair:${orderId}`, effectiveTime: snapshot.simTime, orderId },
    { routes: snapshot.routes, vehicleStates: snapshot.vehicleStates },
  );
  if (!identification.ok) {
    return failure("INCONSISTENT_INPUT", identification.detail);
  }
  if (identification.kind !== "order_cancelled") {
    return failure("INCONSISTENT_INPUT", `Unexpected identification ${identification.kind}`);
  }

  const assignment = identification.assignment;
  if (assignment === null) {
    return ok({ kind: "off_route", orderId });
  }

  const route = snapshot.routes.find((r) => r.routeId === assignment.routeId);
  const state = snapshot.vehicleStates.find((s) => s.vehicleId === assignment.vehicleId);
  if (route === undefined || state === undefined) {
    return failure("INCONSISTENT_INPUT", `No route and state for vehicle ${assignment.vehicleId}`);
  }

  const base = {
    orderId,
    vehicleId: assignment.vehicleId,
    routeId: assignment.routeId,
    legIndex: assignment.legIndex,
  };
  const request: StopServiceCancellationRequest = {
    vehicleId: assignment.vehicleId,
    orderId,
    expectedSimTime: snapshot.simTime,
    expectedRoute: route,
    expectedVehicleState: state,
  };

  switch (assignment.stop) {
    case "passed":
    case "in_service":
      return failure(
        "NOT_CANCELLABLE",
        `Order ${orderId} is ${assignment.stop === "passed" ? "already passed" : "being serviced"} by vehicle ${assignment.vehicleId}`,
      );

    case "committed":
      return ok({
        ...base,
        kind: "skip",
        reason: "COMMITTED_STOP",
        detail: `Leg ${String(assignment.legIndex)} into order ${orderId} is fully committed`,
        request,
      });

    case "modifiable":
      break;
  }

  const boundaryResult = resolveRepairBoundary(route, state, graph);
  if (!boundaryResult.ok) {
    return failure("INCONSISTENT_INPUT", boundaryResult.detail);
  }
  const boundary = boundaryResult.boundary;
  if (boundary === null) {
    return failure("INCONSISTENT_INPUT", `Stop of order ${orderId} is modifiable but nothing is`);
  }

  const spliced = spliceOut(route, assignment.legIndex, boundary.modifiableFrom, boundary.decisionNodeId, graph);
  const problem =
    typeof spliced === "string"
      ? { reason: "SPLICE_NO_PATH" as const, detail: spliced }
      : validateSplice(input, route, state, spliced, boundary.modifiableFrom);

  if (problem === null && typeof spliced !== "string") {
    return ok({
      ...base,
      kind: "spliced",
      fromVersion: route.version,
      toVersion: spliced.version,
      route: spliced,
      expectedSimTime: snapshot.simTime,
      expectedRoute: route,
      expectedVehicleState: state,
    });
  }

  const why = problem ?? { reason: "SPLICE_INVALID" as const, detail: "unknown" };
  const held = [...(input.heldOrders ?? new Map<string, string>())]
    .filter(([, vehicleId]) => vehicleId === assignment.vehicleId)
    .map(([id]) => id);
  const fallback = planFallback({
    snapshot,
    graph,
    orders: input.orders,
    vehicles: input.vehicles,
    vehicleId: assignment.vehicleId,
    heldOrderIds: held,
    excludedOrderIds: input.cancelledOrderIds,
    time: input.time,
    ...(input.moves === undefined ? {} : { moves: input.moves }),
    ...(input.maxPasses === undefined ? {} : { maxPasses: input.maxPasses }),
    ...(input.maxEvaluations === undefined ? {} : { maxEvaluations: input.maxEvaluations }),
  });
  if (!fallback.ok) {
    return failure("INCONSISTENT_INPUT", fallback.detail);
  }

  const plan = fallback.plan;
  if (plan.kind === "replanned") {
    return ok({ ...base, kind: "replanned", reason: why.reason, detail: why.detail, fallback: plan });
  }

  return ok({
    ...base,
    kind: "skip",
    reason: "NO_FEASIBLE_REPLAN",
    detail: `${why.detail}; fallback ${plan.kind}: ${plan.kind === "failed" ? plan.detail : plan.reason}`,
    request,
  });
}

/**
 * The route with the stop at `legIndex` removed: legs `legIndex` and
 * `legIndex + 1` become one shortest-path leg. Returns a problem when that
 * leg has no path.
 */
function spliceOut(
  route: ExpandedRoute,
  legIndex: number,
  boundary: { readonly legIndex: number; readonly edgeIndexInLeg: number },
  decisionNodeId: string,
  graph: RoadGraph,
): ExpandedRoute | string {
  const into = route.legs[legIndex];
  const outOf = route.legs[legIndex + 1];
  if (into === undefined || outOf === undefined) {
    return `Route ${route.routeId} has no legs ${String(legIndex)} and ${String(legIndex + 1)}`;
  }

  const onBoundaryLeg = legIndex === boundary.legIndex;
  const prefix = onBoundaryLeg ? into.edgeIds.slice(0, boundary.edgeIndexInLeg) : [];
  const start = onBoundaryLeg ? decisionNodeId : into.fromNodeId;
  const path = shortestPath(graph, start, outOf.toNodeId);
  if (!path.reachable) {
    return `No path from ${start} to ${outOf.toNodeId} to replace legs ${String(legIndex)} and ${String(legIndex + 1)}`;
  }

  const count = route.legs.length - 1;
  const edgeIds = [...prefix, ...path.edgePath];
  const merged: RouteLeg = Object.freeze({
    legIndex,
    kind: legKind(legIndex, count),
    fromNodeId: into.fromNodeId,
    toNodeId: outOf.toNodeId,
    arrivalOrderId: outOf.arrivalOrderId,
    arrivalSequenceNo: outOf.arrivalSequenceNo === null ? null : outOf.arrivalSequenceNo - 1,
    edgeIds: Object.freeze(edgeIds),
    duration: edgeIds.reduce((sum, id) => sum + estimate(graph.getEdge(id)), 0),
  });

  const later = route.legs.slice(legIndex + 2).map((leg) =>
    Object.freeze({
      ...leg,
      legIndex: leg.legIndex - 1,
      kind: legKind(leg.legIndex - 1, count),
      arrivalSequenceNo: leg.arrivalSequenceNo === null ? null : leg.arrivalSequenceNo - 1,
    }),
  );

  const legs = [...route.legs.slice(0, legIndex), merged, ...later];
  return Object.freeze({
    routeId: route.routeId,
    vehicleId: route.vehicleId,
    version: route.version + 1,
    depotNodeId: route.depotNodeId,
    legs: Object.freeze(legs),
    totalTravelTime: legs.reduce((sum, leg) => sum + leg.duration, 0),
  });
}

/**
 * A splice is offered only if what the engine will check holds: every edge
 * from the boundary on is open (the merged leg is, but a later leg may hold
 * a hazard from an earlier failed repair) and the fleet invariants hold for
 * this vehicle with the new route.
 */
function validateSplice(
  input: CancellationRepairInput,
  route: ExpandedRoute,
  state: VehicleSimulationState,
  spliced: ExpandedRoute,
  boundary: { readonly legIndex: number; readonly edgeIndexInLeg: number },
): { readonly reason: "SPLICE_INVALID"; readonly detail: string } | null {
  for (const leg of spliced.legs.slice(boundary.legIndex)) {
    const from = leg.legIndex === boundary.legIndex ? boundary.edgeIndexInLeg : 0;
    const closed = leg.edgeIds.slice(from).find((id) => input.graph.getEdge(id).status === "closed");
    if (closed !== undefined) {
      return { reason: "SPLICE_INVALID", detail: `Leg ${String(leg.legIndex)} still uses closed edge ${closed}` };
    }
  }

  const report = checkFleetInvariants({
    snapshot: {
      routes: input.snapshot.routes.map((r) => (r === route ? spliced : r)),
      vehicleStates: input.snapshot.vehicleStates.map((s) =>
        s === state ? { ...s, routeVersion: spliced.version } : s,
      ),
    },
    graph: input.graph,
    orders: input.orders,
    vehicles: input.vehicles,
    ...(input.heldOrders === undefined ? {} : { heldOrders: input.heldOrders }),
  });
  const own = report.violations.filter((v) => v.vehicleId === route.vehicleId);
  if (own.length > 0) {
    return {
      reason: "SPLICE_INVALID",
      detail: own.map((v) => `${v.invariant}: ${v.detail}`).join("; "),
    };
  }

  return null;
}

function legKind(legIndex: number, count: number): RouteLegKind {
  if (legIndex === count - 1) {
    return "stop_to_depot";
  }
  return legIndex === 0 ? "depot_to_stop" : "stop_to_stop";
}

/** Planning estimate only: closed (committed) edges count at base weight. */
function estimate(edge: RoadEdge): number {
  return edge.status === "closed" ? edge.baseWeight : edge.currentWeight;
}

function ok(plan: CancellationPlan): CancellationRepairResult {
  return Object.freeze({ ok: true, plan: Object.freeze(plan) });
}

function failure(
  reason: "INCONSISTENT_INPUT" | "NOT_CANCELLABLE",
  detail: string,
): CancellationRepairResult {
  return Object.freeze({ ok: false, reason, detail });
}
