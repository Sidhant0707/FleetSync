import type { RouteProgressSnapshot } from "./simulation.js";
import type { Order, OrderStatus } from "./types.js";

/**
 * Order status derivation (Phase 3, M7.0).
 *
 * An order's status is DERIVED on demand from the authoritative runtime state.
 * It is never stored as a second mutable field that could drift out of sync
 * with the engine.
 *
 * Inputs and what each one decides
 * --------------------------------
 *   registry   the known orders. Their own `status` is read for the two facts
 *              that do not come from the engine: `cancelled` (an operational
 *              event) and `delivered` supplied at construction for an order
 *              delivered before this run. Any other registry status is
 *              ignored and re-derived.
 *   snapshot   the engine's committed routes and vehicle states. An order in
 *              some vehicle's `servedOrderIds` is `delivered`. An order that
 *              is the arrival order of a leg of a committed route and has not
 *              been served is `assigned`. The route of a broken-down vehicle
 *              (M9) assigns nothing: whatever it had not served was released.
 *              Earlier trips (`finishedTrips`, M11) count for `delivered`.
 *   held       the UNREACHABLE pool (orderId -> vehicleId): `unreachable`.
 *
 * Anything else is `pending`.
 *
 * Precedence (display only): cancelled > delivered > unreachable > assigned >
 * pending. Precedence picks ONE status for display; it never repairs or hides
 * a contradiction, such as an order that is both cancelled and served. Such
 * states are reported separately by the fleet invariants (M7.4).
 *
 * Purity: reads its arguments only, returns fresh frozen values, and has no
 * clock, randomness or I/O. Output order follows the registry order.
 */

export interface OrderStatusInput {
  /** The order registry, in registration order. */
  readonly orders: readonly Order[];
  readonly snapshot: Pick<RouteProgressSnapshot, "routes" | "vehicleStates"> &
    Partial<Pick<RouteProgressSnapshot, "finishedTrips">>;
  /** UNREACHABLE pool: orderId -> vehicleId still carrying it. */
  readonly heldOrders?: ReadonlyMap<string, string>;
}

export function deriveOrderStatuses(
  input: OrderStatusInput,
): ReadonlyMap<string, OrderStatus> {
  const served = new Set<string>();
  const finished = (input.snapshot.finishedTrips ?? []).map((trip) => trip.vehicleState);
  for (const state of [...finished, ...input.snapshot.vehicleStates]) {
    for (const orderId of state.servedOrderIds) {
      served.add(orderId);
    }
  }

  const brokenDown = new Set(
    input.snapshot.vehicleStates
      .filter((state) => state.phase === "broken_down")
      .map((state) => state.vehicleId),
  );
  const onRoute = new Set<string>();
  for (const route of input.snapshot.routes) {
    if (brokenDown.has(route.vehicleId)) {
      continue;
    }
    for (const leg of route.legs) {
      if (leg.arrivalOrderId !== null) {
        onRoute.add(leg.arrivalOrderId);
      }
    }
  }

  const held = input.heldOrders ?? EMPTY_HELD;
  const statuses = new Map<string, OrderStatus>();

  for (const order of input.orders) {
    statuses.set(order.id, statusOf(order, served, held, onRoute));
  }

  return statuses;
}

/**
 * The registry with each order's `status` replaced by its derived status.
 * Orders whose status does not change are returned as the same object.
 */
export function withDerivedStatuses(
  input: OrderStatusInput,
): readonly Order[] {
  const statuses = deriveOrderStatuses(input);

  return Object.freeze(
    input.orders.map((order) => {
      const status = statuses.get(order.id) ?? order.status;
      return status === order.status
        ? order
        : Object.freeze({ ...order, status });
    }),
  );
}

function statusOf(
  order: Order,
  served: ReadonlySet<string>,
  held: ReadonlyMap<string, string>,
  onRoute: ReadonlySet<string>,
): OrderStatus {
  if (order.status === "cancelled") {
    return "cancelled";
  }
  if (order.status === "delivered" || served.has(order.id)) {
    return "delivered";
  }
  if (held.has(order.id)) {
    return "unreachable";
  }
  if (onRoute.has(order.id)) {
    return "assigned";
  }
  return "pending";
}

const EMPTY_HELD: ReadonlyMap<string, string> = new Map();
