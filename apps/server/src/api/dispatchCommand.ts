import type { OperationalEvent } from "../domain/operationalEvents.js";
import { ApiError } from "./apiError.js";

function object(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ApiError(400, "Expected a JSON object");
  }
  return input as Record<string, unknown>;
}

function identifier(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) {
    throw new ApiError(400, name + " must be a non-empty ID without surrounding spaces");
  }
  return value;
}

function numeric(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
    throw new ApiError(400, name + " must be a finite number in the safe range");
  }
  return value;
}

// Only immediate commands. Reject stale client times and leave domain validation
// (IDs in the registry, cancellation rules, window ordering, etc.) to the processor.
export function readCommand(input: unknown, effectiveTime: number, generatedId: string): OperationalEvent {
  const body = object(input);
  if (body.effectiveTime !== undefined && body.effectiveTime !== effectiveTime) {
    throw new ApiError(409, "Events must use the current simulation time");
  }
  const base = { effectiveTime, id: body.id === undefined ? generatedId : identifier(body.id, "id") };
  const type = body.type;
  switch (type) {
    case "road_closed":
    case "road_reopened":
      return { ...base, type, edgeId: identifier(body.edgeId, "edgeId") };
    case "travel_time_changed":
      return { ...base, type, edgeId: identifier(body.edgeId, "edgeId"), multiplier: numeric(body.multiplier, "multiplier") };
    case "vehicle_available":
    case "vehicle_broken_down":
      return {
        ...base, type, vehicleId: identifier(body.vehicleId, "vehicleId"),
        ...(type === "vehicle_broken_down" && body.expectedRepairDuration !== undefined
          ? { expectedRepairDuration: numeric(body.expectedRepairDuration, "expectedRepairDuration") } : {}),
      };
    case "order_cancelled":
      return { ...base, type, orderId: identifier(body.orderId, "orderId") };
    case "order_created": {
      const window = body.window === undefined ? undefined : object(body.window);
      return {
        ...base, type, orderId: identifier(body.orderId, "orderId"),
        nodeId: identifier(body.nodeId, "nodeId"), demand: numeric(body.demand, "demand"),
        ...(window ? { window: {
          earliest: numeric(window.earliest, "window.earliest"),
          latest: numeric(window.latest, "window.latest"),
        } } : {}),
      };
    }
    default:
      throw new ApiError(400, "Unknown operational event type");
  }
}
