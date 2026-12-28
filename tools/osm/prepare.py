"""Make the pinned, roads-only OSM input from a local OSM API map response."""
import sys
from pathlib import Path
from xml.etree import ElementTree as ET

HERE = Path(__file__).resolve().parent
BOUNDS = (77.492, 28.458, 77.516, 28.476)
CLASSES = {"secondary", "secondary_link", "tertiary", "tertiary_link",
           "residential", "living_street", "unclassified"}
TAGS = ("highway", "junction", "oneway", "name", "maxspeed")


def tags(item):
    return {t.attrib["k"]: t.attrib["v"] for t in item.findall("tag")}


def public(attrs):
    return all(attrs.get(k, "yes") in ("yes", "permissive")
               for k in ("access", "vehicle", "motor_vehicle", "motorcar"))


def prepare(raw, target):
    source = ET.parse(raw)
    bounds = source.find("bounds")
    if bounds is None or tuple(float(bounds.attrib[k]) for k in
                               ("minlon", "minlat", "maxlon", "maxlat")) != BOUNDS:
        raise ValueError("Expected the documented Greater Noida bounds")
    result = ET.Element("osm", version="0.6", generator="FleetSync",
                        copyright="OpenStreetMap contributors",
                        attribution="https://www.openstreetmap.org/copyright",
                        license="https://opendatacommons.org/licenses/odbl/1-0/")
    result.append(bounds)
    used = set()
    ways = []
    for way in sorted(source.findall("way"), key=lambda w: int(w.attrib["id"])):
        attrs = tags(way)
        if (attrs.get("highway") not in CLASSES or not public(attrs)
                or attrs.get("area") == "yes"):
            continue
        clean = ET.Element("way", id=way.attrib["id"])
        for nd in way.findall("nd"):
            used.add(nd.attrib["ref"])
            ET.SubElement(clean, "nd", ref=nd.attrib["ref"])
        for key in TAGS:
            if key in attrs:
                ET.SubElement(clean, "tag", k=key, v=attrs[key])
        ways.append(clean)
    for n in sorted(source.findall("node"), key=lambda n: int(n.attrib["id"])):
        if n.attrib["id"] not in used:
            continue
        used.remove(n.attrib["id"])
        attrs = tags(n)
        clean = ET.SubElement(result, "node", {k: n.attrib[k] for k in ("id", "lat", "lon")})
        # Keep a break in the way. Dropping just the reference would join its neighbours.
        if "barrier" in attrs or not public(attrs):
            ET.SubElement(clean, "tag", k="access", v="no")
    if used or not ways:
        raise ValueError("Incomplete map response")
    result.extend(ways)
    with target.open("w", encoding="utf-8", newline="\n") as out:
        out.write('<?xml version="1.0" encoding="UTF-8"?>\n')
        out.write(ET.tostring(result, encoding="unicode").replace("><node ", ">\n<node ")
                  .replace("><way ", ">\n<way ").replace("></osm>", ">\n</osm>") + "\n")


if __name__ == "__main__":
    prepare(Path(sys.argv[1]), HERE / "greater-noida.osm")
