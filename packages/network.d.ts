/** Only the product dashboard advertises a network choice. */
export type DemoNetwork = "synthetic" | "greater-noida";

export interface Street {
  readonly wayId: string;
  readonly name: string;
  readonly metres: number;
  readonly oneWay: boolean;
  /** Interior points in longitude, latitude order. Endpoints are in nodes. */
  readonly shape: readonly (readonly number[])[];
}
