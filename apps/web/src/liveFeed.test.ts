import { describe, expect, it } from "vitest";
import { mergeFrame, type Frame } from "./liveFeed.js";

function frame(revision: number, since: number, count: number, full = false, run_id = "initial"): Frame {
  return {
    run_id, revision, playing: true,
    state: {
      status: "running", simTime: revision, depotNodeId: "D", vehicles: [], orders: [],
      completedAtSimTime: null, eventCount: count,
    },
    events: {
      nextSeq: count,
      events: Array.from({ length: count - since }, (_, i) => ({
        seq: since + i, type: "simulation.started", simTime: revision, source: "system",
        nodeId: null, edgeId: null, vehicleId: null, orderId: null,
      })),
    },
    ...(full ? { scenario: {
      name: "test", depot: { id: "d", nodeId: "D", name: "Depot" },
      edges: [], nodes: [], vehicles: [], orders: [], routes: [], unassignedOrders: [], serviceTimePerStop: 1,
    } } : {}),
  };
}

describe("server-authoritative dashboard", () => {
  it("requires an initial snapshot and ignores duplicate or delayed command responses", () => {
    const a = frame(2, 0, 2, true);
    expect(mergeFrame(null, frame(1, 0, 2))).toBe("resync");
    expect(mergeFrame(null, a)).toEqual(a);
    expect(mergeFrame(a, frame(2, 0, 2))).toBeNull();
    expect(mergeFrame(a, frame(1, 0, 1, true))).toBeNull();
    const merged = mergeFrame(a, frame(4, 2, 3)) as Frame;
    expect(merged.events.events.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(mergeFrame(merged, frame(4, 2, 3))).toBeNull();
  });

  it("permits coalesced position frames and catches missing or scrambled events", () => {
    const a = frame(1, 0, 3, true);
    const position = mergeFrame(a, frame(9, 3, 3)) as Frame;
    expect(position.events).toEqual(a.events);
    expect(position.state.simTime).toBe(9);
    expect(mergeFrame(a, frame(9, 5, 5))).toBe("resync");
    const duplicate = frame(3, 3, 5);
    expect(mergeFrame(a, { ...duplicate, events: { nextSeq: 5, events: [...duplicate.events.events].reverse() } })).toBe("resync");
    expect(mergeFrame(a, { ...duplicate, state: a.state })).toBe("resync");
  });

  it("drops the entire previous log on reset even at the same cursor", () => {
    const a = frame(100, 0, 7, true);
    const reset = frame(1, 0, 7, true, "second");
    expect(mergeFrame(a, reset)).toEqual(reset);
    expect(mergeFrame(reset, frame(101, 7, 8))).toBe("resync");
    expect(mergeFrame(reset, frame(4, 0, 10, true, "second"))).toEqual(frame(4, 0, 10, true, "second"));
  });

  it("preserves exactly one copy of every event through 1,024 deterministic reconnect streams", () => {
    for (let seed = 1; seed <= 1024; seed++) {
      let current = frame(0, 0, 0, true);
      let x = seed;
      for (let i = 1; i <= 24; i++) {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
        const from = current.events.nextSeq;
        const count = from + (x % 3);
        const delta = frame(i, from, count);
        const incoming = x % 5 === 0 ? frame(i, 0, count, true) : delta;
        const next = mergeFrame(current, incoming);
        if (!next || next === "resync" || next.events.events.length !== count ||
            next.events.events.some((e, k) => e.seq !== k) || mergeFrame(next, current) !== null ||
            mergeFrame(next, delta) !== null) throw new Error("Seed " + seed + ", revision " + i);
        current = next;
      }
    }
  });
});
