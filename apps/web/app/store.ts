import { create } from "zustand";
import { io } from "socket.io-client";
import { LiveFeed, type Frame, type Connection } from "../src/liveFeed";
import type { ScenarioDto } from "../src/apiTypes";
interface Store {
  frame?: Frame;
  scenario?: ScenarioDto;
  connection: Connection;
  busy: boolean;
  failure: string;
}
export const useDispatch = create<Store>(() => ({ connection: "Connecting", busy: false, failure: "" }));
const { getState: get, setState: set } = useDispatch;
let feed: LiveFeed | undefined;
export function connect() {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const discover = async () => {
    try {
      const res = await fetch("/api/simulation/state", { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error();
      const { playback } = await res.json();
      if (stopped) return;
      feed = new LiveFeed(
        playback.run_id,
        (frame, connection) => {
          if (stopped) return;
          if (!frame) return set({ connection });
          const reset = frame.run_id !== get().frame?.run_id;
          set({
            frame,
            connection,
            scenario: frame.scenario ?? get().scenario,
            ...(reset ? { failure: "", busy: false } : {}),
          });
        },
        () => io({ transports: ["websocket", "polling"], tryAllTransports: true }),
      );
      void feed.connect();
    } catch {
      if (!stopped) {
        set({ connection: "Offline" });
        timer = setTimeout(discover, 1500);
      }
    }
  };
  void discover();
  return () => {
    stopped = true;
    clearTimeout(timer);
    feed?.dispose();
    feed = undefined;
  };
}
export const clearFailure = () => set({ failure: "" });
export function ready(s: Store) {
  return !s.busy && (s.connection === "Live" || s.connection === "Polling");
}
export async function send(action: string, payload: unknown = {}, run = get().frame?.run_id) {
  const client = feed;
  if (!run || !client || !ready(get()) || run !== client.runId) return false;
  const path =
    action === "pause" || action === "resume" ? "/api/simulations/" + run + "/" : "/api/simulation/";
  set({ busy: true, failure: "" });
  try {
    const response = await fetch(path + action, {
      method: "POST",
      headers: { "content-type": "application/json", "X-FleetSync-Run": run },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    const result = await response.json();
    if (feed !== client || get().frame?.run_id !== run) return false;
    if (!response.ok) {
      set({ failure: result.error || "Command rejected." });
      if (response.status === 409) client.refresh();
      return false;
    }
    client.acceptResponse(result);
    return action !== "events" || get().frame?.impact?.seq === result.impact?.seq;
  } catch {
    if (client === feed && get().frame?.run_id === run) {
      set({ failure: "Confirmation lost. Check activity before retrying." });
      client.refresh();
    }
    return false;
  } finally {
    if (client === feed && get().frame?.run_id === run) set({ busy: false });
  }
}
