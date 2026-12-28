"""Compile a local OSM road extract for FleetSync. No network calls."""
import json
from collections import Counter
from math import floor
from xml.etree import ElementTree as ET

import networkx as nx
import osmnx as ox

from prepare import BOUNDS, HERE

INPUT = HERE / "greater-noida.osm"
OUTPUT = HERE.parents[1] / "apps/server/src/demo/greaterNoida.json"
# Simulated delivery points. Use existing OSM junctions, never move the roads.
STOPS = {
    1013677829: ("D", "Depot"),
    1013677795: ("A", "Knowledge Park II"),
    9748260856: ("B", "Southwest"),
    11001477330: ("C", "Expo Mart vicinity"),
    6537514249: ("E", "Pari Chowk metro vicinity"),
    784810129: ("F", "Pari Chowk"),
    784810454: ("G", "Maharshi Dayanand Chowk"),
    12072656105: ("H", "Kailash Hospital vicinity"),
    4218886530: ("I", "North"),
    1013469238: ("J", "West"),
}
# Model assumptions in km/h. The retained ways have no tagged speeds.
SPEED = {"secondary": 30, "secondary_link": 18, "tertiary": 24, "tertiary_link": 16,
         "residential": 16, "unclassified": 16, "living_street": 10}


def road_graph(source):
    west, south, east, north = BOUNDS
    excluded = {int(n.attrib["id"]) for n in ET.parse(source).findall("node")
                if n.find("tag[@k='access'][@v='no']") is not None}
    g = ox.graph_from_xml(source, simplify=False, retain_all=True, bidirectional=False)
    inside = [n for n, p in g.nodes(data=True) if n not in excluded
              and west <= p["x"] <= east and south <= p["y"] <= north]
    # Clip before simplification. Removing a gate must not create a shortcut.
    clipped = g.subgraph(inside).copy()
    main = max(nx.strongly_connected_components(clipped), key=lambda c: (len(c), -min(c)))
    graph = ox.simplify_graph(clipped.subgraph(main).copy(), edge_attrs_differ=["osmid"])
    if not nx.is_strongly_connected(graph) or not STOPS.keys() <= graph.nodes:
        raise ValueError("A demo stop or its return path is missing")
    return graph


def compile_network(graph):
    ids = {n: STOPS[n][0] if n in STOPS else f"N{i:03}"
           for i, n in enumerate(sorted(graph), 1)}
    nodes = []
    for n, key in sorted(ids.items(), key=lambda pair: pair[1]):
        p = graph.nodes[n]
        node = dict(id=key, osmId=str(n), lat=p["y"], lng=p["x"])
        if n in STOPS:
            node["label"] = STOPS[n][1]
        nodes.append(node)

    roads = []
    counts = Counter()
    for u, v, k, data in sorted(graph.edges(keys=True, data=True),
                                 key=lambda e: (e[0], e[1], e[3]["osmid"], e[2])):
        if u == v or data["length"] <= 0:
            raise ValueError("Degenerate road")
        link = f"{ids[u]}-{ids[v]}"
        counts[link] += 1
        key = link if counts[link] == 1 else f"{link}.{counts[link]}"
        road_type = data["highway"]
        speed = 12 if data.get("junction") == "roundabout" else SPEED[road_type]
        if "maxspeed" in data:
            speed = min(speed, float(data["maxspeed"]))
        if speed <= 0:
            raise ValueError("Invalid speed")
        metres = round(float(data["length"]), 2)
        seconds = max(1, floor(3.6 * metres / speed + 0.5))
        shape = list(data["geometry"].coords)[1:-1] if "geometry" in data else []
        label = data.get("name", road_type.replace("_", " ").capitalize())
        street = dict(wayId=str(data["osmid"]), name=label, metres=metres,
                      oneWay=bool(data["oneway"]), shape=shape)
        roads.append(dict(id=key, fromNodeId=ids[u], toNodeId=ids[v],
                          seconds=seconds, kph=speed, street=street))
    return nodes, roads


def render(source=INPUT):
    nodes, roads = compile_network(road_graph(source))
    def rows(items):
        return ",\n".join("    " + json.dumps(row, separators=(",", ":")) for row in items)
    return ('{\n  "attribution": "© OpenStreetMap contributors, ODbL 1.0",\n'
            '  "nodes": [\n' + rows(nodes) + '\n  ],\n  "roads": [\n' + rows(roads) + '\n  ]\n}\n')


if __name__ == "__main__":
    OUTPUT.write_text(render(), encoding="utf-8", newline="\n")
