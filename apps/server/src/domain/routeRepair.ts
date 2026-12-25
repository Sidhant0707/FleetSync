import {
  resolveRouteCommitment,
  type AffectedRoute,
  type RouteEdgePosition,
} from "./affectedEntities.js";
import type { RoadGraph } from "./RoadGraph.js";
import type { ExpandedRoute, RouteLeg } from "./routeExpansion.js";
import { shortestPath } from "./shortestPath.js";
import type {
  RouteProgressSnapshot,
  VehicleSimulationState,
} from "./simulation.js";
import type { Order, RoadEdge, Vehicle } from "./types.js";

/**
 * Localized route repair (Phase 3, M4.1): pure planning and validation.
 *
 * Level 1 repair keeps every vehicle's stop sequence fixed and only re-paths
 * legs. Once the stop sequence is fixed the legs are independent, so the
 * smallest repair is per leg, not per suffix: a leg is re-pathed from its
 * start (or from the end of its preserved prefix) to its own end with the
 * existing Dijkstra `shortestPath` on the post-mutation graph. Orders never
 * move between vehicles and the stop sequence never changes, so assignment
 * and capacity are preserved by construction; the validator still checks
 * both as defence in depth.
 *
 * Preserved prefix and boundary
 * -----------------------------
 * The boundary is M2's `modifiableFrom` for the vehicle's current state.
 * Every edge before it (completed edges and the in-flight edge) is preserved
 * verbatim and is never checked against the current graph: an edge closed
 * after the vehicle traversed or entered it is still part of the committed
 * history. Only the modifiable suffix must be open and contiguous.
 *
 *   phase        boundary                            decision node
 *   traveling    next edge of the leg, else the      head of the in-flight edge
 *                first edge of a later leg
 *   servicing    first edge of a later leg            the serviced stop
 *   blocked      the refused edge                    the node it waits at
 *   idle         first edge of the route             the depot
 *   completed    none                                none
 *   broken_down  none                                none
 *
 * Which legs are repaired
 * -----------------------
 *   event legs   legs of the triggering event's M2 occurrences at or after
 *                the boundary (re-filtered here, not trusted). INVALIDATED
 *                (closure) legs are mandatory; RETIMED legs are optional.
 *   hazard legs  legs whose modifiable edges include an edge closed in the
 *                graph right now, whatever event caused it. Mandatory. This
 *                catches routes left unrepaired by an earlier failure.
 *
 * A mandatory leg must change; if no path exists the whole vehicle is
 * `unrepairable` and nothing about it is planned (per-vehicle atomicity). An
 * optional leg is re-pathed only when a strictly cheaper path exists at the
 * current weights; a tie keeps the old path (minimal change).
 *
 * Nothing here touches the engine. The result carries everything
 * `SimulationEngine.replaceCommittedRoute` needs, and the engine re-checks it
 * independently before committing.
 */

export interface RouteRepairInput {
  /** The consistent snapshot the plan is made against (normally M3's). */
  readonly snapshot: Pick<
    RouteProgressSnapshot,
    "simTime" | "routes" | "vehicleStates"
  >;
  /** The graph as it is now, after the event was applied. Read only. */
  readonly graph: RoadGraph;
  /** M2 affected routes for the triggering event; empty for none. */
  readonly affectedRoutes: readonly AffectedRoute[];
  /** For the assignment and capacity checks. */
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
  /**
   * For a road_reopened event: a route whose modifiable suffix contains this
   * edge and has no other hazard is reported `ROUTE_ALREADY_VALID`.
   */
  readonly reopenedEdgeId?: string;
}

export type UnchangedReason =
  /** No event occurrence or hazard in the modifiable suffix. */
  | "NOT_AFFECTED"
  /** M2 reported the route, but only in completed or in-flight movement. */
  | "NO_FUTURE_OCCURRENCE"
  /** Retimed legs had no strictly cheaper path. */
  | "NO_CHEAPER_PATH"
  /** A reopening made the committed route valid again as it stands. */
  | "ROUTE_ALREADY_VALID"
  /** The vehicle has no modifiable edge left (completed, or last edge). */
  | "NOTHING_MODIFIABLE";

export interface RepairPlanBase {
  readonly vehicleId: string;
  readonly routeId: string;
  readonly routeVersion: number;
}

export interface UnchangedPlan extends RepairPlanBase {
  readonly kind: "unchanged";
  readonly reason: UnchangedReason;
}

export interface RepairedPlan extends RepairPlanBase {
  readonly kind: "repaired";
  readonly fromVersion: number;
  readonly toVersion: number;
  /** Legs whose path changed, ascending. */
  readonly legIndexes: readonly number[];
  readonly route: ExpandedRoute;
  /** What the plan was made against; pass to replaceCommittedRoute. */
  readonly expectedSimTime: number;
  readonly expectedRoute: ExpandedRoute;
  readonly expectedVehicleState: VehicleSimulationState;
}

export interface UnrepairablePlan extends RepairPlanBase {
  readonly kind: "unrepairable";
  readonly reason: "NO_PATH" | "VALIDATION_FAILED";
  /** Mandatory legs with no path (NO_PATH), ascending. */
  readonly legIndexes: readonly number[];
  readonly detail: string;
}

export type VehicleRepairPlan = UnchangedPlan | RepairedPlan | UnrepairablePlan;

export type RouteRepairResult =
  | {
      readonly ok: true;
      readonly simTime: number;
      /** One plan per vehicle, sorted by vehicleId. */
      readonly plans: readonly VehicleRepairPlan[];
    }
  | {
      readonly ok: false;
      readonly reason: "INCONSISTENT_INPUT";
      readonly detail: string;
    };

export interface RepairBoundary {
  readonly modifiableFrom: RouteEdgePosition;
  /** Where the vehicle will be when it reaches `modifiableFrom`. */
  readonly decisionNodeId: string;
}

export type RepairBoundaryResult =
  | { readonly ok: true; readonly boundary: RepairBoundary | null }
  | { readonly ok: false; readonly detail: string };

/**
 * The first position a repair may change and the node the vehicle will be
 * at when it gets there, or `boundary: null` when nothing is modifiable.
 * Fails when the state does not describe progress along the route.
 */
export function resolveRepairBoundary(
  route: ExpandedRoute,
  state: VehicleSimulationState,
  graph: RoadGraph,
): RepairBoundaryResult {
  const commitment = resolveRouteCommitment(route, state);
  if (!commitment.ok) {
    return { ok: false, detail: commitment.detail };
  }

  const modifiableFrom = commitment.commitment.modifiableFrom;
  if (modifiableFrom === null) {
    return { ok: true, boundary: null };
  }

  const leg = route.legs[modifiableFrom.legIndex];
  if (leg === undefined) {
    return { ok: false, detail: `Route ${route.routeId} has no boundary leg` };
  }

  return {
    ok: true,
    boundary: Object.freeze({
      modifiableFrom,
      decisionNodeId: legStartNode(leg, modifiableFrom.edgeIndexInLeg, graph),
    }),
  };
}

/** Plans a repair for every vehicle in the snapshot. Pure and deterministic. */
export function planRouteRepairs(input: RouteRepairInput): RouteRepairResult {
  const { snapshot, graph } = input;

  if (snapshot.routes.length !== snapshot.vehicleStates.length) {
    return inconsistent(
      `Snapshot has ${String(snapshot.routes.length)} routes but ${String(snapshot.vehicleStates.length)} vehicle states`,
    );
  }

  const pairs: { route: ExpandedRoute; state: VehicleSimulationState }[] = [];
  const seenVehicles = new Set<string>();
  for (const [index, route] of snapshot.routes.entries()) {
    const state = snapshot.vehicleStates[index];
    if (state === undefined || state.vehicleId !== route.vehicleId) {
      return inconsistent(
        `Snapshot entry ${String(index)} pairs route ${route.routeId} of vehicle ${route.vehicleId} with state of vehicle ${String(state?.vehicleId)}`,
      );
    }
    if (seenVehicles.has(route.vehicleId)) {
      return inconsistent(`Vehicle ${route.vehicleId} appears more than once`);
    }
    seenVehicles.add(route.vehicleId);
    pairs.push({ route, state });
  }
  pairs.sort((a, b) => compareIds(a.route.vehicleId, b.route.vehicleId));

  const affectedByVehicle = new Map<string, AffectedRoute>();
  for (const affected of input.affectedRoutes) {
    const pair = pairs.find((p) => p.route.vehicleId === affected.vehicleId);
    if (pair === undefined) {
      return inconsistent(
        `Affected route ${affected.routeId} names unknown vehicle ${affected.vehicleId}`,
      );
    }
    if (
      pair.route.routeId !== affected.routeId ||
      pair.route.version !== affected.routeVersion
    ) {
      return inconsistent(
        `Affected route ${affected.routeId} v${String(affected.routeVersion)} does not match committed route ${pair.route.routeId} v${String(pair.route.version)}`,
      );
    }
    if (affectedByVehicle.has(affected.vehicleId)) {
      return inconsistent(
        `Vehicle ${affected.vehicleId} is affected more than once`,
      );
    }
    affectedByVehicle.set(affected.vehicleId, affected);
  }

  const plans: VehicleRepairPlan[] = [];
  for (const { route, state } of pairs) {
    const boundary = resolveRepairBoundary(route, state, graph);
    if (!boundary.ok) {
      return inconsistent(boundary.detail);
    }

    plans.push(
      planVehicle(
        input,
        route,
        state,
        boundary.boundary,
        affectedByVehicle.get(route.vehicleId),
      ),
    );
  }

  return Object.freeze({
    ok: true,
    simTime: snapshot.simTime,
    plans: Object.freeze(plans),
  });
}

function planVehicle(
  input: RouteRepairInput,
  route: ExpandedRoute,
  state: VehicleSimulationState,
  boundary: RepairBoundary | null,
  affected: AffectedRoute | undefined,
): VehicleRepairPlan {
  const base = {
    vehicleId: route.vehicleId,
    routeId: route.routeId,
    routeVersion: route.version,
  };

  if (boundary === null) {
    return unchanged(base, "NOTHING_MODIFIABLE");
  }

  const { graph } = input;
  const from = boundary.modifiableFrom;

  // Event legs: re-filter M2's occurrences against the boundary.
  const mandatory = new Set<number>();
  const optional = new Set<number>();
  let futureOccurrence = false;
  if (affected !== undefined) {
    for (const position of affected.occurrences) {
      if (comparePositions(position, from) < 0) {
        continue;
      }
      futureOccurrence = true;
      (affected.impact === "INVALIDATED" ? mandatory : optional).add(
        position.legIndex,
      );
    }
  }

  // Hazard legs: any closed edge in the modifiable suffix, whatever the event.
  let containsReopened = false;
  for (const [legIndex, leg] of route.legs.entries()) {
    if (legIndex < from.legIndex) {
      continue;
    }
    const start = legIndex === from.legIndex ? from.edgeIndexInLeg : 0;
    for (const edgeId of leg.edgeIds.slice(start)) {
      if (edgeId === input.reopenedEdgeId) {
        containsReopened = true;
      }
      if (graph.getEdge(edgeId).status === "closed") {
        mandatory.add(legIndex);
      }
    }
  }

  for (const legIndex of mandatory) {
    optional.delete(legIndex);
  }

  if (mandatory.size === 0 && optional.size === 0) {
    if (containsReopened) {
      return unchanged(base, "ROUTE_ALREADY_VALID");
    }
    return unchanged(
      base,
      affected !== undefined && !futureOccurrence
        ? "NO_FUTURE_OCCURRENCE"
        : "NOT_AFFECTED",
    );
  }

  const newEdges = new Map<number, readonly string[]>();
  const failed: number[] = [];

  for (const legIndex of [...mandatory, ...optional].sort((a, b) => a - b)) {
    const leg = route.legs[legIndex];
    if (leg === undefined) {
      continue;
    }

    const kept = legIndex === from.legIndex ? from.edgeIndexInLeg : 0;
    const prefix = leg.edgeIds.slice(0, kept);
    const currentSuffix = leg.edgeIds.slice(kept);
    const start = legStartNode(leg, kept, graph);
    const path = shortestPath(graph, start, leg.toNodeId);

    if (mandatory.has(legIndex)) {
      if (!path.reachable) {
        failed.push(legIndex);
        continue;
      }
      newEdges.set(legIndex, [...prefix, ...path.edgePath]);
      continue;
    }

    // Optional (retimed): only a strictly cheaper, different path.
    if (
      path.reachable &&
      !sameIds(path.edgePath, currentSuffix) &&
      path.distance < pathCost(graph, currentSuffix)
    ) {
      newEdges.set(legIndex, [...prefix, ...path.edgePath]);
    }
  }

  if (failed.length > 0) {
    return Object.freeze({
      ...base,
      kind: "unrepairable",
      reason: "NO_PATH",
      legIndexes: Object.freeze(failed),
      detail: `No open path for leg(s) ${failed.join(", ")} of route ${route.routeId}`,
    });
  }

  if (newEdges.size === 0) {
    return unchanged(base, "NO_CHEAPER_PATH");
  }

  const repaired = buildRepairedRoute(route, newEdges, graph);
  const validation = validateRepairedRoute({
    current: route,
    repaired,
    state,
    graph,
    allRoutes: input.snapshot.routes,
    orders: input.orders,
    vehicles: input.vehicles,
  });

  if (!validation.ok) {
    return Object.freeze({
      ...base,
      kind: "unrepairable",
      reason: "VALIDATION_FAILED",
      legIndexes: Object.freeze([...newEdges.keys()].sort((a, b) => a - b)),
      detail: `${validation.rule}: ${validation.detail}`,
    });
  }

  return Object.freeze({
    ...base,
    kind: "repaired",
    fromVersion: route.version,
    toVersion: repaired.version,
    legIndexes: Object.freeze([...newEdges.keys()].sort((a, b) => a - b)),
    route: repaired,
    expectedSimTime: input.snapshot.simTime,
    expectedRoute: route,
    expectedVehicleState: state,
  });
}

/**
 * A copy of `route` at version + 1 with the given legs' edges replaced. The
 * duration of a replaced leg is a planning estimate at current weights
 * (closed prefix edges count at their base weight); the engine never reads
 * leg durations. Untouched legs keep their values verbatim.
 */
function buildRepairedRoute(
  route: ExpandedRoute,
  newEdges: ReadonlyMap<number, readonly string[]>,
  graph: RoadGraph,
): ExpandedRoute {
  const legs = route.legs.map((leg) => {
    const edgeIds = newEdges.get(leg.legIndex);
    if (edgeIds === undefined) {
      return leg;
    }

    return Object.freeze({
      ...leg,
      edgeIds: Object.freeze([...edgeIds]),
      duration: edgeIds.reduce(
        (sum, edgeId) => sum + estimateWeight(graph.getEdge(edgeId)),
        0,
      ),
    });
  });

  return Object.freeze({
    routeId: route.routeId,
    vehicleId: route.vehicleId,
    version: route.version + 1,
    depotNodeId: route.depotNodeId,
    legs: Object.freeze(legs),
    totalTravelTime: legs.reduce((sum, leg) => sum + leg.duration, 0),
  });
}

// ---------------------------------------------------------------------------
// validation
// ---------------------------------------------------------------------------

export type RepairValidationRule =
  | "IDENTITY"
  | "VERSION"
  | "STOP_SEQUENCE"
  | "PRESERVED_PREFIX"
  | "SUFFIX_EDGE"
  | "CONTIGUITY"
  | "DUPLICATE_ORDER"
  | "CAPACITY"
  | "INCONSISTENT_STATE";

export interface RepairValidationInput {
  readonly current: ExpandedRoute;
  readonly repaired: ExpandedRoute;
  /** The vehicle state the repair was planned against. */
  readonly state: VehicleSimulationState;
  readonly graph: RoadGraph;
  /** Every committed route; `repaired` is substituted for its own route. */
  readonly allRoutes: readonly ExpandedRoute[];
  readonly orders: readonly Order[];
  readonly vehicles: readonly Vehicle[];
}

export type RepairValidationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly rule: RepairValidationRule;
      readonly detail: string;
    };

/**
 * Checks a repaired route before it is offered to the engine.
 *
 *   - same route, vehicle and depot; version is exactly old + 1;
 *   - the stop sequence is unchanged (leg count, index, kind, endpoints,
 *     arrival order and sequence number);
 *   - the preserved prefix (everything before M2's modifiableFrom) is
 *     identical. Its edges are NOT checked against the graph: a completed or
 *     in-flight edge may legitimately be closed now;
 *   - every edge of the modifiable suffix exists and is open, and each leg is
 *     a contiguous path from its start to its own end;
 *   - no order appears twice in this route or across all routes;
 *   - the route's total demand does not exceed the vehicle's capacity.
 */
export function validateRepairedRoute(
  input: RepairValidationInput,
): RepairValidationResult {
  const { current, repaired, state, graph } = input;

  if (
    repaired.routeId !== current.routeId ||
    repaired.vehicleId !== current.vehicleId ||
    repaired.depotNodeId !== current.depotNodeId
  ) {
    return invalid(
      "IDENTITY",
      `Repaired route must keep route ${current.routeId}, vehicle ${current.vehicleId} and depot ${current.depotNodeId}`,
    );
  }

  if (repaired.version !== current.version + 1) {
    return invalid(
      "VERSION",
      `Repaired version must be ${String(current.version + 1)}, got ${String(repaired.version)}`,
    );
  }

  if (repaired.legs.length !== current.legs.length) {
    return invalid(
      "STOP_SEQUENCE",
      `Repaired route has ${String(repaired.legs.length)} legs, expected ${String(current.legs.length)}`,
    );
  }

  const commitment = resolveRouteCommitment(current, state);
  if (!commitment.ok) {
    return invalid("INCONSISTENT_STATE", commitment.detail);
  }
  const from = commitment.commitment.modifiableFrom;

  for (const [legIndex, oldLeg] of current.legs.entries()) {
    const leg = repaired.legs[legIndex];
    if (leg === undefined || !sameStop(leg, oldLeg, legIndex)) {
      return invalid(
        "STOP_SEQUENCE",
        `Leg ${String(legIndex)} changes its index, kind, endpoints or arrival order`,
      );
    }

    const kept =
      from === null || legIndex < from.legIndex
        ? oldLeg.edgeIds.length
        : legIndex === from.legIndex
          ? from.edgeIndexInLeg
          : 0;

    const fullyKept = from === null || legIndex < from.legIndex;
    if (
      !sameIds(leg.edgeIds.slice(0, kept), oldLeg.edgeIds.slice(0, kept)) ||
      (fullyKept && leg.edgeIds.length !== oldLeg.edgeIds.length)
    ) {
      return invalid(
        "PRESERVED_PREFIX",
        `Leg ${String(legIndex)} alters its first ${String(kept)} committed edge(s)`,
      );
    }

    if (fullyKept) {
      continue;
    }

    let node = legStartNode(oldLeg, kept, graph);
    for (const edgeId of leg.edgeIds.slice(kept)) {
      let edge: RoadEdge;
      try {
        edge = graph.getEdge(edgeId);
      } catch {
        return invalid(
          "SUFFIX_EDGE",
          `Leg ${String(legIndex)} uses unknown edge ${edgeId}`,
        );
      }
      if (edge.status !== "open") {
        return invalid(
          "SUFFIX_EDGE",
          `Leg ${String(legIndex)} uses closed edge ${edgeId}`,
        );
      }
      if (edge.fromNodeId !== node) {
        return invalid(
          "CONTIGUITY",
          `Leg ${String(legIndex)}: edge ${edgeId} starts at ${edge.fromNodeId}, expected ${node}`,
        );
      }
      node = edge.toNodeId;
    }

    if (node !== leg.toNodeId) {
      return invalid(
        "CONTIGUITY",
        `Leg ${String(legIndex)} ends at ${node}, expected ${leg.toNodeId}`,
      );
    }
  }

  // Assignment: no order twice, within this route or across routes.
  const owner = new Map<string, string>();
  for (const route of input.allRoutes) {
    const effective = route.routeId === repaired.routeId ? repaired : route;
    for (const leg of effective.legs) {
      if (leg.arrivalOrderId === null) {
        continue;
      }
      const previous = owner.get(leg.arrivalOrderId);
      if (previous !== undefined) {
        return invalid(
          "DUPLICATE_ORDER",
          `Order ${leg.arrivalOrderId} is assigned to ${previous} and ${effective.routeId}`,
        );
      }
      owner.set(leg.arrivalOrderId, effective.routeId);
    }
  }

  // Capacity of the repaired route's vehicle.
  const vehicle = input.vehicles.find((v) => v.id === repaired.vehicleId);
  if (vehicle === undefined) {
    return invalid("CAPACITY", `Unknown vehicle ${repaired.vehicleId}`);
  }
  let demand = 0;
  for (const leg of repaired.legs) {
    if (leg.arrivalOrderId === null) {
      continue;
    }
    const order = input.orders.find((o) => o.id === leg.arrivalOrderId);
    if (order === undefined) {
      return invalid("CAPACITY", `Unknown order ${leg.arrivalOrderId}`);
    }
    demand += order.demand;
  }
  if (demand > vehicle.capacity) {
    return invalid(
      "CAPACITY",
      `Route ${repaired.routeId} carries ${String(demand)} but vehicle ${vehicle.id} holds ${String(vehicle.capacity)}`,
    );
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Node where the modifiable part of a leg starts, after `kept` edges. */
function legStartNode(leg: RouteLeg, kept: number, graph: RoadGraph): string {
  const last = kept > 0 ? leg.edgeIds[kept - 1] : undefined;
  return last === undefined ? leg.fromNodeId : graph.getEdge(last).toNodeId;
}

function sameStop(leg: RouteLeg, old: RouteLeg, legIndex: number): boolean {
  return (
    leg.legIndex === legIndex &&
    leg.kind === old.kind &&
    leg.fromNodeId === old.fromNodeId &&
    leg.toNodeId === old.toNodeId &&
    leg.arrivalOrderId === old.arrivalOrderId &&
    leg.arrivalSequenceNo === old.arrivalSequenceNo
  );
}

function pathCost(graph: RoadGraph, edgeIds: readonly string[]): number {
  return edgeIds.reduce(
    (sum, edgeId) => sum + graph.getEdge(edgeId).currentWeight,
    0,
  );
}

function estimateWeight(edge: RoadEdge): number {
  return edge.status === "closed" ? edge.baseWeight : edge.currentWeight;
}

function comparePositions(a: RouteEdgePosition, b: RouteEdgePosition): number {
  return a.legIndex !== b.legIndex
    ? a.legIndex - b.legIndex
    : a.edgeIndexInLeg - b.edgeIndexInLeg;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function unchanged(
  base: RepairPlanBase,
  reason: UnchangedReason,
): UnchangedPlan {
  return Object.freeze({ ...base, kind: "unchanged", reason });
}

function inconsistent(detail: string): RouteRepairResult {
  return Object.freeze({ ok: false, reason: "INCONSISTENT_INPUT", detail });
}

function invalid(
  rule: RepairValidationRule,
  detail: string,
): RepairValidationResult {
  return Object.freeze({ ok: false, rule, detail });
}
