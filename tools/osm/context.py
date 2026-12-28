"""Extract only decorative geometry for the offline dispatcher basemap."""
import json
from pathlib import Path
import sys
import xml.etree.ElementTree as ET


def context(source):
    root = ET.parse(source)
    points = {p.get("id"): [round(float(p.get(k)), 6) for k in ("lon", "lat")]
              for p in root.findall("node")}
    features = []
    for way in root.findall("way"):
        tags = {tag.get("k"): tag.get("v") for tag in way.findall("tag")}
        line = [points[n.get("ref")] for n in way.findall("nd") if n.get("ref") in points]
        if len(line) < 2:
            continue
        if "waterway" in tags:
            kind = "water"
        elif tags.get("highway") in ("service", "motorway", "motorway_link"):
            kind = "secondary" if tags["highway"] == "service" else "express"
        elif len(line) < 4 or line[0] != line[-1]:
            continue
        elif tags.get("leisure") in ("park", "garden", "pitch", "golf_course", "playground"):
            kind = "park"
        elif "building" in tags:
            kind = "building"
        elif tags.get("amenity") in ("college", "university", "school"):
            kind = "campus"
        else:
            continue
        features.append([kind, line])
    return features


if __name__ == "__main__":
    output = Path(__file__).resolve().parents[2] / "apps/web/app/context.json"
    data = context(sys.argv[1])
    output.write_text("[\n" + ",\n".join(json.dumps(row, separators=(",", ":")) for row in data) + "\n]\n",
                      encoding="utf8", newline="\n")
