import type { EdgeDto, NodeDto } from "./apiTypes.js";

export interface Point { readonly x: number; readonly y: number }
export type Project = (lng: number, lat: number) => Point;
export const STREET_SIZE = 420;

/** Equirectangular projection over just this neighbourhood. Preserve the aspect ratio. */
export function streetProjection(nodes: readonly NodeDto[]): Project {
  const lat = nodes.map((n) => n.lat);
  const lng = nodes.map((n) => n.lng);
  const north = Math.max(...lat), south = Math.min(...lat);
  const west = Math.min(...lng), east = Math.max(...lng);
  const centre = (north + south) / 2;
  const ratio = Math.cos(centre * Math.PI / 180);
  const scale = (STREET_SIZE - 58) / Math.max(north - south, (east - west) * ratio, 1e-8);
  return (x, y) => ({
    x: STREET_SIZE / 2 + (x - (west + east) / 2) * ratio * scale,
    y: STREET_SIZE / 2 + (centre - y) * scale,
  });
}

export function polyline(from: Point, to: Point, edge: EdgeDto, project: Project): Point[] {
  return [from, ...(edge.street?.shape ?? []).map(([lng, lat]) => project(lng!, lat!)), to];
}

/** Interpolate by distance along a street, including bends between junctions. */
export function along(points: readonly Point[], progress: number): Point {
  const lengths = points.slice(1).map((p, i) => Math.hypot(p.x - points[i]!.x, p.y - points[i]!.y));
  let remaining = lengths.reduce((a, b) => a + b, 0) * Math.max(0, Math.min(progress, 1));
  for (const [i, length] of lengths.entries()) {
    if (length && remaining <= length) {
      const a = points[i]!, b = points[i + 1]!;
      return { x: a.x + (b.x - a.x) * remaining / length, y: a.y + (b.y - a.y) * remaining / length };
    }
    remaining -= length;
  }
  return points[points.length - 1]!;
}

export function streetName(edge: EdgeDto): string {
  const street = edge.street;
  if (!street) return edge.id.replace("-", " → ");
  const id = edge.id.replace("-", " → ");
  return id + " · " + street.name + " · " + Math.round(street.metres) + " m" +
    (street.oneWay ? " · one-way" : "");
}
