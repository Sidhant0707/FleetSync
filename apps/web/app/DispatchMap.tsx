import { useEffect, useMemo, useRef, useState } from "react";
import type { Map as GLMap } from "maplibre-gl";
import type { RouteChange } from "../../../packages/live";
import { along, type Point } from "../src/streets";
import { extent, geometry, nearest, position, world, type Pair } from "./geometry";
import { offlineStyle } from "./mapStyle";
import { orderName, status, type Model } from "./model";

type Camera = { center: Point; scale: number; width: number; height: number };
const places: [string, number, number][] = [
  ["KNOWLEDGE PARK II", 77.4951, 28.4693],
  ["ALPHA I", 77.51015, 28.47206],
  ["TUGALPUR", 77.5032, 28.4673],
  ["OMEGA II", 77.5128, 28.4602],
  ["Central Park", 77.4966, 28.4726],
  ["Tugalpur Park", 77.5009, 28.4692],
  ["India Expo Mart", 77.502, 28.46103],
  ["Pari Chowk", 77.5131, 28.46555],
  ["Kailash Hospital", 77.5042, 28.47136],
  ["Jaypee Greens", 77.5144, 28.4673],
  ["NIET", 77.494, 28.463],
];
interface Props {
  m: Model;
  van?: string;
  order?: string;
  edge?: string;
  comparison?: RouteChange;
  selectVan: (id: string) => void;
  selectOrder: (id: string) => void;
  selectRoad: (id: string) => void;
}
export default function DispatchMap({
  m,
  van,
  edge,
  order,
  comparison,
  selectVan,
  selectOrder,
  selectRoad,
}: Props) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<GLMap | null>(null);
  const [fallback, setFallback] = useState(false);
  const [camera, setCamera] = useState<Camera>();
  const [size, setSize] = useState("");
  const [g] = useState(() => geometry(m.scenario));
  const city = m.scenario.network === "greater-noida";
  const [focus, setFocus] = useState(0);
  const [labels, setLabels] = useState<boolean>();
  const showLabels = labels ?? (camera?.width ?? 0) > 500;
  const [all, setAll] = useState(false);
  const picked = m.state.orders.find((o) => o.orderId === order);
  const selected = van ?? (picked && m.vanFor(picked)) ?? comparison?.vehicleId;
  const last = useRef({ selectRoad, preferred: new Set<string>() });
  const route = m.live.routes.find((r) => r.vehicleId === selected);
  last.current = {
    selectRoad,
    preferred: new Set((route ? [route] : m.live.routes).flatMap((r) => r.legs.flatMap((l) => l.edgeIds))),
  };
  const reset = () => setFocus((v) => v + 1);
  // Snapshot identity can change with each HTTP poll, but the network cannot change within a run.
  const network = g;
  const zoomPoints = useMemo(() => {
    if (focus > 0) return network.all;
    if (comparison?.leg)
      return [...comparison.leg.oldEdges, ...comparison.leg.newEdges].flatMap(
        (id) => network.lines.get(id)?.coords ?? [],
      );
    if (picked)
      return [
        m.scenario.nodes.filter((n) => n.id === picked.nodeId).map((n) => [n.lng, n.lat] as Pair)[0]!,
      ];
    return network.all;
  }, [network, focus, comparison?.from, comparison?.vehicleId, picked?.nodeId]);
  useEffect(() => {
    setAll(false);
    setFocus(0);
  }, [selected, comparison?.from, order]);
  useEffect(() => {
    let disposed = false;
    const host = el.current!;
    let gl: GLMap | undefined;
    function fail() {
      if (!disposed) setFallback(true);
    }
    async function start() {
      try {
        if (!window.WebGL2RenderingContext) {
          fail();
          return;
        }
        const { Map } = await import("maplibre-gl");
        if (disposed) return;
        gl = new Map({
          container: host,
          style: offlineStyle(network, city),
          bounds: extent(network.all),
          minZoom: 9,
          maxZoom: 18,
          renderWorldCopies: false,
          attributionControl: false,
          dragRotate: false,
          pitchWithRotate: false,
          maxPitch: 0,
          touchPitch: false,
          keyboard: false,
        });
        map.current = gl;
        gl.touchZoomRotate.disableRotation();
        const sync = () => {
          if (!gl || disposed) return;
          const center = gl.getCenter();
          setCamera({
            center: world([center.lng, center.lat]),
            scale: 512 * 2 ** gl.getZoom(),
            width: host.clientWidth,
            height: host.clientHeight,
          });
        };
        gl.on("move", sync);
        gl.on("resize", sync);
        gl.on("error", fail);
        gl.on("webglcontextlost", fail);
        gl.on("click", (e) => {
          if (!gl) return;
          const hit = nearest(
            network,
            world([e.lngLat.lng, e.lngLat.lat]),
            1 / (512 * 2 ** gl.getZoom()),
            last.current.preferred,
          );
          if (hit) last.current.selectRoad(hit.id);
        });
        sync();
        gl.fitBounds(extent(network.all), {
          padding: Math.min(host.clientHeight * 0.12, host.clientWidth * 0.13, 84),
          duration: 0,
        });
      } catch {
        fail();
      }
    }
    if (!fallback) void start();
    const obs = new ResizeObserver(() => {
      if (gl) gl.resize();
      setSize(host.clientWidth + "x" + host.clientHeight);
      if (fallback)
        setCamera((old) => (old ? { ...old, width: host.clientWidth, height: host.clientHeight } : old));
    });
    obs.observe(host);
    return () => {
      disposed = true;
      obs.disconnect();
      map.current = null;
      gl?.remove();
    };
  }, [network, city, fallback]);
  const available = !!camera;
  useEffect(() => {
    if (!zoomPoints.length) return;
    const bounds = extent(zoomPoints);
    const width = el.current!.clientWidth,
      height = el.current!.clientHeight;
    const pad = Math.min(86, width * 0.16, height * 0.16);
    const gl = map.current;
    if (gl) gl.fitBounds(bounds, { duration: 0, padding: pad, maxZoom: 16 });
    if (fallback) {
      const a = world(bounds[0]),
        b = world(bounds[1]);
      const scale = Math.min(
        512 * 2 ** 16,
        (width - 2 * pad) / Math.abs(a.x - b.x),
        (height - 2 * pad) / Math.abs(a.y - b.y),
      );
      setCamera({ width, height, scale, center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } });
    }
  }, [zoomPoints, available, fallback, focus, size]);
  const zoom = (by: number) => {
    const gl = map.current;
    if (gl) gl.zoomTo(gl.getZoom() + by, { duration: 0 });
    else
      setCamera(
        (o) => o && { ...o, scale: Math.max(512 * 2 ** 9, Math.min(512 * 2 ** 18, o.scale * 2 ** by)) },
      );
  };
  const drag = useRef<{ x: number; y: number; cam: Camera } | null>(null);
  const project = (p: Point): Point => ({
    x: camera!.width / 2 + (p.x - camera!.center.x) * camera!.scale,
    y: camera!.height / 2 + (p.y - camera!.center.y) * camera!.scale,
  });
  const screen = (p: Point) => {
    const s = project(p);
    return { left: s.x, top: s.y };
  };
  const path = (ids: readonly string[]) =>
    ids
      .flatMap((id) => g.lines.get(id)?.points.map(project) ?? [])
      .map((p) => p.x.toFixed(2) + "," + p.y.toFixed(2))
      .join(" ");
  const badgePoint = (id: string) => {
    const ps = g.lines.get(id)?.points;
    return ps ? screen(along(ps, 0.5)) : undefined;
  };
  const selectedEdge = g.lines.get(edge ?? "");
  const closed = m.live.roads.filter((r) => r.status === "closed");
  const changed = m.live.roads.filter(
    (r) => r.status === "open" && r.currentWeight !== m.edges.get(r.id)?.weight,
  );
  const [first, lastPoint] = selectedEdge
    ? [project(selectedEdge.points[0]!), project(selectedEdge.points.at(-1)!)]
    : [];
  return (
    <section className="map" aria-label="Route map" data-engine={fallback ? "svg" : "MapLibre"}>
      <div ref={el} className="base" />
      {camera && (
        <>
          {fallback && (
            <div
              className="fallback"
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                drag.current = { x: e.clientX, y: e.clientY, cam: camera };
              }}
              onPointerMove={(e) => {
                const a = drag.current;
                if (a)
                  setCamera({
                    ...a.cam,
                    center: {
                      x: a.cam.center.x - (e.clientX - a.x) / a.cam.scale,
                      y: a.cam.center.y - (e.clientY - a.y) / a.cam.scale,
                    },
                  });
              }}
              onPointerCancel={() => {
                drag.current = null;
              }}
              onPointerUp={(e) => {
                const a = drag.current;
                drag.current = null;
                if (!a || Math.hypot(e.clientX - a.x, e.clientY - a.y) > 4) return;
                const r = e.currentTarget.getBoundingClientRect();
                const hit = nearest(
                  g,
                  {
                    x: camera.center.x + (e.clientX - r.left - camera.width / 2) / camera.scale,
                    y: camera.center.y + (e.clientY - r.top - camera.height / 2) / camera.scale,
                  },
                  1 / camera.scale,
                  last.current.preferred,
                );
                if (hit) selectRoad(hit.id);
              }}
            />
          )}
          {city &&
            showLabels &&
            places.map(([l, x, y]) => (
              <span aria-hidden key={l} style={screen(world([x, y]))} className="place">
                {l}
              </span>
            ))}
          <svg className="tracks" aria-hidden="true">
            {fallback &&
              g.edges.map((l) => (
                <polyline key={l.edge.id} points={path([l.edge.id])} stroke="white" strokeWidth="5" />
              ))}
            {m.live.routes.map((r) => {
              if (m.live.brokenVehicleIds.includes(r.vehicleId)) return null;
              const v = m.state.vehicles.find((v) => v.vehicleId === r.vehicleId);
              const ids = r.legs.flatMap((l) => l.edgeIds),
                n = v?.completedEdgeIds.length ?? 0;
              const dim = !all && selected && selected !== r.vehicleId;
              const col = dim ? "#94a6b9" : m.color(r.vehicleId);
              return (
                <g key={r.vehicleId} opacity={dim ? 0.58 : 1}>
                  <polyline
                    points={path(ids.slice(0, n))}
                    stroke={col}
                    strokeWidth="3.4"
                    strokeDasharray="3 6"
                  />
                  <polyline points={path(ids.slice(n))} stroke="white" strokeWidth={dim ? 4 : 7} />
                  <polyline points={path(ids.slice(n))} stroke={col} strokeWidth={dim ? 2.5 : 4.4} />
                </g>
              );
            })}
            {comparison?.leg && (
              <>
                <polyline
                  points={path(comparison.leg.oldEdges)}
                  stroke="#6e7f94"
                  strokeWidth="4"
                  strokeDasharray="4 7"
                />
                <polyline points={path(comparison.leg.newEdges)} stroke="#2256d7" strokeWidth="6" />
              </>
            )}
            {changed.map((r) => (
              <polyline
                key={r.id}
                points={path([r.id])}
                stroke="#b35b10"
                strokeWidth="5"
                strokeDasharray="6 5"
              />
            ))}
            {closed.map((r) => (
              <polyline
                key={r.id}
                points={path([r.id])}
                stroke="#bc3737"
                strokeWidth="6"
                strokeDasharray="8 6"
              />
            ))}
            {selectedEdge && (
              <polyline points={path([selectedEdge.edge.id])} stroke="#c65a1c" strokeWidth="7" />
            )}
          </svg>
          {closed.map((r) => (
            <button
              key={r.id}
              className="pin closed"
              aria-label={"Closed direction " + r.id}
              style={badgePoint(r.id)}
              onClick={() => selectRoad(r.id)}
            >
              −
            </button>
          ))}
          {selectedEdge && first && lastPoint && (
            <span className="pin direction" style={badgePoint(selectedEdge.edge.id)}>
              <b
                style={{
                  transform: "rotate(" + Math.atan2(lastPoint.y - first.y, lastPoint.x - first.x) + "rad)",
                }}
              >
                ➜
              </b>
            </span>
          )}
          <span className="pin depot" style={screen(g.nodes.get(m.state.depotNodeId)!)}>
            <svg width="20" height="20" viewBox="0 0 20 20">
              <path
                d="M2 9L10 3L18 9V17H2ZM6 11H14M6 14H14"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
              />
            </svg>
            {showLabels && <strong>Depot</strong>}
          </span>
          {m.state.orders
            .filter((o) => o.status !== "cancelled")
            .map((o) => {
              const who = m.vanFor(o),
                col = who ? m.color(who) : "#556477",
                s = status(o, m.state);
              const bad = s === "Unreachable" || m.live.noDepotPathOrderIds.includes(o.orderId);
              return (
                <button
                  key={o.orderId}
                  onClick={() => selectOrder(o.orderId)}
                  aria-label={orderName(o.orderId) + " · " + s + " · " + m.place(o.nodeId)}
                  className={"pin stop " + (bad ? "blocked " : "") + (order === o.orderId ? "chosen" : "")}
                  style={{
                    ...screen(g.nodes.get(o.nodeId)!),
                    borderColor: bad ? "#b43132" : col,
                    background: o.delivered ? col : "white",
                    color: o.delivered ? "white" : bad ? "#b43132" : col,
                  }}
                >
                  {o.delivered ? "✓" : bad ? "!" : o.orderId.replace(/^o(?=\d)/, "").slice(0, 4)}
                </button>
              );
            })}
          {m.state.vehicles.map((v) => {
            const { p, angle } = position(g, v);
            if (!p || (v.currentNodeId === m.state.depotNodeId && !v.currentEdgeId)) return null;
            const xy = project(p);
            const broken = m.live.brokenVehicleIds.includes(v.vehicleId);
            return (
              <button
                key={v.vehicleId}
                aria-label={"Inspect " + m.name(v.vehicleId)}
                className={
                  "pin car " +
                  (selected === v.vehicleId ? "chosen " : "") +
                  (xy.x > camera.width * 0.6 ? "east" : "")
                }
                onClick={() => selectVan(v.vehicleId)}
                style={{ ...screen(p), background: broken ? "#b43132" : m.color(v.vehicleId) }}
              >
                {broken ? (
                  "!"
                ) : (
                  <svg
                    viewBox="0 0 20 20"
                    width="21"
                    height="21"
                    style={{ transform: "rotate(" + angle + "deg)" }}
                  >
                    <path fill="white" d="M10 1L18 18L10 15L2 18Z" />
                  </svg>
                )}
                {showLabels && (
                  <strong style={{ color: broken ? "#b43132" : m.color(v.vehicleId) }}>
                    {m.name(v.vehicleId)}
                  </strong>
                )}
              </button>
            );
          })}
        </>
      )}
      <div className="mapLayers">
        <button className="float" onClick={() => setLabels(!showLabels)} aria-pressed={showLabels}>
          {showLabels ? "Hide labels" : "Show labels"}
        </button>
        {selected && (
          <button className="float" onClick={() => setAll(!all)}>
            {all ? "Focus route" : "All routes"}
          </button>
        )}
      </div>
      <div className="mapTools">
        <button aria-label="Zoom in" onClick={() => zoom(1)}>
          +
        </button>
        <button aria-label="Zoom out" onClick={() => zoom(-1)}>
          −
        </button>
        <button onClick={reset} aria-label="Fit network">
          Fit
        </button>
      </div>
      <div className="legend">
        {comparison?.leg ? (
          <>
            <i />
            New route
            <i className="past" />
            Previous
            <i className="red" />
            Closed
          </>
        ) : (
          <>
            <b>7</b>Order<b>✓</b>Delivered
            <i />
            Route
            <i className="past" />
            Past
          </>
        )}
        {fallback && <small>2D mode</small>}
      </div>
      {city && (
        <div className="credit">
          <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
            © OpenStreetMap contributors
          </a>{" "}
          ·{" "}
          <a href="https://opendatacommons.org/licenses/odbl/1-0/" target="_blank" rel="noreferrer">
            ODbL 1.0
          </a>
        </div>
      )}
    </section>
  );
}
