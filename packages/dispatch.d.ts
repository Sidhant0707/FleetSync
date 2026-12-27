/** Additive wire fields shared by the live server and the browser. */
export interface DispatchState<Route> {
  readonly routes: readonly (Route & { readonly trip: number })[];
  readonly roads: readonly {
    readonly id: string;
    readonly status: "open" | "closed";
    readonly currentWeight: number | null;
  }[];
  readonly unassignedOrders: readonly string[];
  /** Subset of the free pool without an open depot round trip. */
  readonly noDepotPathOrderIds: readonly string[];
  readonly unreachableOrders: readonly { readonly orderId: string; readonly vehicleId: string }[];
  readonly brokenVehicleIds: readonly string[];
  readonly nextWakeUp: number | null;
  readonly canPlay: boolean;
  readonly canClose: boolean;
}

export interface DispatchOrder {
  readonly status?: "pending" | "assigned" | "unreachable" | "delivered" | "cancelled";
  readonly window?: { readonly earliest: number; readonly latest: number };
  readonly late?: number;
  readonly waited?: number;
  readonly inService?: boolean;
}

export interface DispatchEvent {
  readonly source?: "operator" | "system" | "decision";
  readonly detail?: string;
}
