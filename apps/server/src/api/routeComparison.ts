import type { DispatchImpact, RouteChange } from "../../../../packages/live.js";
import type { RepairReport } from "../domain/eventOrchestrator.js";
import type { EventsDto, SimulationStateDto } from "./dto.js";

/** Capture the last operator decision at its actual revision, even for viewers
 * joining later. Compare committed legs, never compute another route here. */
export function compareRoutes(
  previous: SimulationStateDto,
  state: SimulationStateDto,
  events: EventsDto,
  repair?: RepairReport | null,
): DispatchImpact | undefined {
  const operator = events.events.find((e) => e.source === "operator");
  if (!operator) return undefined;
  const changes: RouteChange[] = [];
  for (const route of state.dispatch?.routes ?? []) {
    const before = previous.dispatch?.routes.find((r) => r.vehicleId === route.vehicleId);
    if (
      !before ||
      before.trip !== route.trip ||
      before.routeId !== route.routeId ||
      before.version === route.version
    )
      continue;
    const sameStops =
      before.stops.length === route.stops.length &&
      before.stops.every((stop, i) => stop.orderId === route.stops[i]?.orderId);
    const changed = route.legs.filter((leg, i) => {
      const old = before.legs[i];
      return (
        !old ||
        old.duration !== leg.duration ||
        old.edgeIds.length !== leg.edgeIds.length ||
        old.edgeIds.some((id, j) => leg.edgeIds[j] !== id)
      );
    });
    const leg = changed.length === 1 && sameStops ? changed[0] : undefined;
    const old = leg && before.legs[leg.legIndex];
    const fallback =
      repair?.status === "completed" &&
      repair.fallbacks.some((o) => o.vehicleId === route.vehicleId && o.kind !== "failed");
    const local =
      repair?.status === "completed" &&
      repair.outcomes.some((o) => o.vehicleId === route.vehicleId && o.kind === "repaired");
    changes.push({
      vehicleId: route.vehicleId,
      trip: route.trip,
      from: before.version,
      to: route.version,
      mode: fallback ? "Replan" : local ? "Local repair" : "Route update",
      sameStops,
      stopCount: route.stops.length,
      ...(leg && old
        ? {
            leg: {
              orderId: leg.arrivalOrderId,
              previous: old.duration,
              current: leg.duration,
              oldEdges: old.edgeIds,
              newEdges: leg.edgeIds,
            },
          }
        : {}),
    });
  }
  return { seq: operator.seq, changes };
}
