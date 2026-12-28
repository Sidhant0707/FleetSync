import type { StyleSpecification } from "maplibre-gl";
import type { Feature, LineString, Polygon } from "geojson";
import type { Network, Pair } from "./geometry";
import context from "./context.json";

export function offlineStyle(g: Network, city: boolean): StyleSpecification {
  const features: Feature<LineString | Polygon>[] = [];
  if (city) {
    for (const [kind, line] of context as [string, Pair[]][]) {
      features.push({
        type: "Feature",
        properties: { kind },
        geometry: ["park", "building", "campus"].includes(kind)
          ? { type: "Polygon", coordinates: [line] }
          : { type: "LineString", coordinates: line },
      });
    }
  }
  for (const l of g.edges)
    features.push({
      type: "Feature",
      properties: { kind: "street" },
      geometry: { type: "LineString", coordinates: l.coords },
    });
  const layers: StyleSpecification["layers"] = [
    { id: "paper", type: "background", paint: { "background-color": city ? "#eef1f2" : "#edf2f8" } },
  ];
  for (const [kind, col] of Object.entries({ park: "#d6e9d9", campus: "#e6e9ee", building: "#e0e6ea" })) {
    layers.push({
      id: kind,
      type: "fill",
      source: "local",
      filter: ["==", "kind", kind],
      paint: { "fill-color": col },
    });
  }
  const lines: [string, string, string, number][] = [
    ["stream", "water", "#c4e0ed", 3],
    ["lane", "secondary", "#fff", 2.5],
    ["highway", "express", "#fff8ea", 9],
    ["outline", "street", "#d2dce3", city ? 7 : 10],
    ["streets", "street", "#fff", city ? 5 : 7],
  ];
  for (const [id, kind, col, width] of lines)
    layers.push({
      id,
      type: "line",
      source: "local",
      filter: ["==", "kind", kind],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": col,
        "line-width": ["interpolate", ["linear"], ["zoom"], 12, width * 0.5, 15, width, 18, width * 2],
      },
    });
  return {
    version: 8,
    sources: { local: { type: "geojson", data: { type: "FeatureCollection", features }, maxzoom: 17 } },
    layers,
  };
}
