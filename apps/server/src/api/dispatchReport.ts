import type {
  AssignmentOutcome, OrchestratedEventResult, VehicleReturnOutcome,
} from "../domain/eventOrchestrator.js";
import type { OperationalEvent } from "../domain/operationalEvents.js";
import type { EventDto } from "./dto.js";

export function operatorEvent(event: OperationalEvent, seq: number): EventDto {
  const detail = event.type === "travel_time_changed" ? event.multiplier + "× base time"
    : event.type === "order_created" ? "Demand " + event.demand
    : event.type === "vehicle_broken_down" && event.expectedRepairDuration !== undefined
      ? "Estimated repair in " + event.expectedRepairDuration + " min" : "";
  return {
    seq, type: event.type, simTime: event.effectiveTime, source: "operator", detail,
    vehicleId: "vehicleId" in event ? event.vehicleId : null,
    orderId: "orderId" in event ? event.orderId : null,
    nodeId: "nodeId" in event ? event.nodeId : null,
    edgeId: "edgeId" in event ? event.edgeId : null,
  };
}

export function assignmentText(a: AssignmentOutcome): string {
  switch (a.kind) {
    case "released": return a.fromVehicleId + " released " + a.orderId;
    case "inserted": return a.orderId + " added to " + a.vehicleId + " (mode " + a.mode + ", v" + a.toVersion +
      ", cost change " + Number(a.delta.toFixed(2)) + ")";
    case "taken_on_return": return a.vehicleId + " resumed with " + a.orderId;
    case "dispatched": return a.vehicleId + " dispatched for " + a.orderId;
    case "still_unassigned": return a.orderId + " remains unassigned";
    case "release_refused":
    case "insert_failed": return a.orderId + " · " + a.detail;
  }
}

function returnText(outcome: VehicleReturnOutcome): string {
  const van = outcome.vehicleId;
  switch (outcome.kind) {
    case "resumed": return van + " resumed from its breakdown location";
    case "at_depot": return van + " available at depot";
    case "waiting_for_road": return van + " repaired, awaiting a path home from " + outcome.nodeId;
    case "too_late": return van + " could not return before the run ended";
    case "failed": return van + " · " + outcome.detail;
  }
}

/** Compact playback history. The command response also includes the full repair report. */
export function decisionText(result: OrchestratedEventResult): string {
  const r = result.repair;
  if (!r) return "No change. The requested state already holds.";
  if (r.status === "failed") return r.detail;
  const lines: string[] = [];
  if (!r.invariants.ok) {
    lines.push("Invariant failure: " + r.invariants.violations.map((v) => v.invariant).join(", "));
  }
  switch (r.status) {
    case "completed":
      for (const o of r.outcomes) {
        if (o.kind === "repaired") lines.push(o.vehicleId + " rerouted locally (v" + o.fromVersion + " → v" + o.toVersion + ")");
        else if (o.kind === "resumed") lines.push(o.vehicleId + " resumed after reopening");
        else if (o.kind !== "unchanged") lines.push(o.vehicleId + " · " + o.detail);
        else if (o.reason === "NO_CHEAPER_PATH") lines.push(o.vehicleId + " kept its route. No cheaper path.");
      }
      for (const f of r.fallbacks) {
        lines.push(f.kind === "failed" ? f.vehicleId + " · " + f.detail :
          f.vehicleId + " replanned (mode B, v" + f.toVersion + ") · " + (f.sequence.join(" → ") || "Return to depot") +
          (f.dropped.length ? " · unreachable " + f.dropped.join(", ") : "") +
          (f.outOfTime?.length ? " · trip limit " + f.outOfTime.join(", ") : ""));
      }
      if (!lines.length && !r.assignments.length && !result.delayedReturns.length) {
        lines.push("No reroute needed. Vehicles already on a road finish crossing it.");
      }
      break;
    case "cancellation": {
      const c = r.cancellation;
      if (c.kind === "off_route") lines.push(c.orderId + " cancelled off route");
      else if (c.kind === "failed") lines.push(c.detail);
      else if (c.kind === "skipped") lines.push(c.vehicleId + " will skip " + c.orderId + " · " + c.reason.replaceAll("_", " ").toLowerCase());
      else lines.push(c.orderId + " removed from " + c.vehicleId + (c.kind === "spliced" ? " locally" : " by replanning"));
      break;
    }
    case "breakdown": {
      const b = r.breakdown;
      if (b.kind === "failed") lines.push(b.detail);
      else if (b.kind === "not_active") lines.push(b.vehicleId + " out of service · " + b.reason.replaceAll("_", " ").toLowerCase());
      else {
        lines.push(b.vehicleId + " stopped at " + (b.edgeId ?? b.nodeId));
        const wait = b.repairWait;
        if (wait?.waitingOrders.length) {
          lines.push("Reserved " + wait.waitingOrders.join(", ") + " until t=" + wait.expectedAtSimTime +
            " · estimated cost " + wait.costIfWaiting + " waiting vs " + wait.costIfSpread + " reassigning");
        }
      }
      break;
    }
    case "vehicle_return": lines.push(returnText(r.vehicleReturn)); break;
    case "new_order":
      if (r.newOrder.kind === "failed") lines.push(r.newOrder.detail);
      if (r.newOrder.kind === "waiting") lines.push(r.newOrder.orderId + " queued for a later dispatch");
      break;
  }
  lines.push(...result.delayedReturns.map(returnText), ...r.assignments.map(assignmentText));
  return lines.join(" · ");
}
