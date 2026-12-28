# Greater Noida demo data

The included road extract and derived graph contain **© OpenStreetMap
contributors** data, available under the [Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/).
[OpenStreetMap copyright and attribution](https://www.openstreetmap.org/copyright).
The dashboard includes this credit. Keep it with the data and any maps.

## Provenance

- [OSM API map response](https://api.openstreetmap.org/api/0.6/map?bbox=77.492,28.458,77.516,28.476) retrieved 2026-12-28.
  West 77.492°, south 28.458°, east 77.516°, north 28.476°.
  The API returns current data, so a new download can differ.
- `greater-noida.osm` is the pinned roads-only XML. `prepare.py` filters a local
  response, removes edit metadata and unrelated features, and retains complete
  references including points immediately outside the bounds. The compiler clips
  these before joining road segments. No external requests occur during the
  build, tests or simulation.
- `apps/server/src/demo/greaterNoida.json` is the derived, distributable graph.
  It contains OSM node and way IDs, coordinates, intermediate shapes, road
  names or classes, directions, distances and assumed speeds. Only the demo
  uses this data. Evaluation inputs and the paper are unchanged.

## Rebuild offline

The checked-in JSON runs with the usual Node build. Python is only needed
to regenerate or audit it. Use Python 3.12 with the versions in
`requirements.txt`. To set up a separate environment on Windows from the repo
root, run the following once. The dependency installation requires packages
from PyPI or a local cache.

```powershell
py -3.12 -m venv "$env:TEMP\fleetsync-geo"
& "$env:TEMP\fleetsync-geo\Scripts\python.exe" -m pip install -r tools/osm/requirements.txt
```

With dependencies installed, disconnect if desired and run

```powershell
& "$env:TEMP\fleetsync-geo\Scripts\python.exe" tools/osm/build.py
& "$env:TEMP\fleetsync-geo\Scripts\python.exe" tools/osm/test_build.py
git diff --exit-code -- apps/server/src/demo/greaterNoida.json
```

To deliberately refresh the source, save a new OSM XML response for the
same box outside the repo. Run `python tools/osm/prepare.py path/to/map.osm`
before rebuilding. This replaces the pinned input. Recheck the selected
stops, access rules, junction IDs, geometry, times and tests before adopting
any new snapshot. Never commit the raw response.

## Model and limits

1. Keep secondary, tertiary, their links, residential, living street and
   unclassified ways. Exclude motorways, service lanes, areas, paths and
   restricted ways. Treat barriers and restricted nodes as breaks. This is
   a conservative demonstration subset of the local streets.
2. OSMnx builds a directed multigraph from the local XML using one-way and
   roundabout tags. NetworkX selects the largest strongly connected component
   so every initial stop has a path back to the depot. The original 830
   retained vertices reduce to 245 nodes and 569 directed segments. Preserve
   way changes and curves. Keep parallel arcs distinct, including arcs of
   the same way. A segment ID identifies a direction within this snapshot.
3. Sum distances along the road geometry. The retained snapshot lacks speed
   tags. Assume 30 km/h on secondary roads, 24 on tertiary roads, 18 on
   secondary links, 16 on tertiary links, residential and unclassified roads,
   12 on roundabouts and 10 on living streets. Round `3.6 × metres / km/h`
   to the nearest second with a one-second minimum. Convert to minutes once
   when loading the TypeScript graph. The simulation clock and multipliers
   use the existing minute-based contract.
4. The depot and nine orders are simulated at existing junctions. Names
   describe nearby landmarks. The model omits real traffic, turn penalties,
   turn restrictions, lane-level rules and address access. It is unsuitable
   for navigation. A link can become unreachable after a simulated closure.

## Dispatcher basemap

`apps/web/app/context.json` contains display geometry for buildings, parks,
campuses, waterways and additional streets. It uses the same OpenStreetMap
source and ODbL terms above. The server graph alone determines which streets
can be selected or routed. The 2D fallback omits the decorative layer.

To regenerate the display layer, run `python tools/osm/context.py area.osm`
from the repository root with the full local API response described above.
Its SHA-256 was `09e67ba5b3f8a782549cf0dac6f67d17a2696ed9dd9d8437fc401bd6ff5bc142`.
The full source response is not checked in. The roads-only XML excludes buildings
and parks. Keep the existing JSON for a reproducible build.
