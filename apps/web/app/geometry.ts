import type { EdgeDto, ScenarioDto, VehicleDto } from "../src/apiTypes";
import { along, type Point } from "../src/streets";

export type Pair = [number, number];
export type Network = ReturnType<typeof geometry>;

// World coordinates in Web Mercator, matching MapLibre with rotation and pitch disabled.
export function world([lon, lat]: Pair): Point {
  return { x: (lon + 180) / 360, y: (1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2 };
}
export function geometry(s: ScenarioDto) {
  const coords = new Map(s.nodes.map((n) => [n.id, [n.lng, n.lat] as Pair]));
  const edges = s.edges.map((edge) => {
    const coordsList = [
      coords.get(edge.fromNodeId)!,
      ...(edge.street?.shape ?? []).map((p) => [p[0]!, p[1]!] as Pair),
      coords.get(edge.toNodeId)!,
    ];
    return { edge, coords: coordsList, points: coordsList.map(world) };
  });
  const all = [...coords.values()];
  return {
    edges,
    lines: new Map(edges.map((e) => [e.edge.id, e])),
    nodes: new Map(all.map((p, i) => [s.nodes[i]!.id, world(p)])),
    all,
  };
}
export function position(g: Network, v: VehicleDto) {
  const ps = g.lines.get(v.currentEdgeId ?? "")?.points;
  if (!ps) return { p: g.nodes.get(v.currentNodeId ?? ""), angle: 0 };
  const p = along(ps, v.edgeProgress);
  const a = along(ps, Math.max(0, v.edgeProgress - 0.001)),
    b = along(ps, Math.min(1, v.edgeProgress + 0.001));
  return { p, angle: 90 + (180 / Math.PI) * Math.atan2(b.y - a.y, b.x - a.x) };
}
export function nearest(
  g: Network,
  p: Point,
  px: number,
  preferred: ReadonlySet<string>,
): EdgeDto | undefined {
  let best: EdgeDto | undefined,
    distance = 12 * px;
  for (const { points, edge } of g.edges) {
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!,
        b = points[i]!,
        dx = b.x - a.x,
        dy = b.y - a.y;
      const f = Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
      const d = Math.hypot(p.x - a.x - f * dx, p.y - a.y - f * dy);
      if (
        d < distance - 1e-12 ||
        (best && Math.abs(d - distance) < 1e-12 && preferred.has(edge.id) && !preferred.has(best.id))
      ) {
        best = edge;
        distance = d;
      }
    }
  }
  return best;
}
export function extent(coords: Pair[]): [Pair, Pair] {
  const xs = coords.map((p) => p[0]),
    ys = coords.map((p) => p[1]);
  return [
    [Math.min(...xs), Math.min(...ys)],
    [Math.max(...xs), Math.max(...ys)],
  ];
}
