"""Offline checks for the pinned Greater Noida data and compiler."""
import json
import unittest

from build import BOUNDS, INPUT, OUTPUT, render
from prepare import public


class ImportTest(unittest.TestCase):
    def test_offline_rebuild(self):
        self.assertEqual(render(INPUT), OUTPUT.read_text(encoding="utf-8"))

    def test_excludes_restricted_access(self):
        self.assertTrue(public({"highway": "residential"}))
        for key in ("access", "vehicle", "motor_vehicle", "motorcar"):
            for value in ("private", "no"):
                self.assertFalse(public({key: value}))

    def test_graph_and_geometry(self):
        data = json.loads(OUTPUT.read_text(encoding="utf-8"))
        nodes = {n["id"]: (n["lng"], n["lat"]) for n in data["nodes"]}
        roads = data["roads"]
        self.assertEqual(len({r["id"] for r in roads}), len(roads))
        self.assertEqual(len(nodes), len(data["nodes"]))
        self.assertEqual(sum(r["street"]["oneWay"] for r in roads), 69)
        # Two arcs of the same OSM way can share both endpoints. Include
        # geometry so that the return arc follows the same physical street.
        by_pair = {}
        for r in roads:
            key = (r["fromNodeId"], r["toNodeId"], r["street"]["wayId"])
            by_pair.setdefault(key, []).append(r)
        west, south, east, north = BOUNDS
        for road in roads:
            u, v = road["fromNodeId"], road["toNodeId"]
            street = road["street"]
            for lng, lat in [nodes[u], *street["shape"], nodes[v]]:
                self.assertTrue(west <= lng <= east and south <= lat <= north)
            self.assertGreater(road["seconds"], 0)
            self.assertAlmostEqual(road["seconds"], 3.6 * street["metres"] / road["kph"], delta=1)
            if not street["oneWay"]:
                matches = [r["seconds"] for r in by_pair[v, u, street["wayId"]]
                           if r["street"]["shape"] == street["shape"][::-1]]
                self.assertEqual(matches, [road["seconds"]])


if __name__ == "__main__":
    unittest.main()
