import { createHash, randomUUID } from "node:crypto";
import type { SavedRun } from "../../../../packages/live.js";
import { PlaybackController, type Change, type Frame } from "../api/playback.js";
import { SimulationService } from "../api/simulationService.js";

export interface Input {
  action: string;
  simTime: number;
  payload: unknown;
}
export interface RecordData {
  id: string;
  name: string;
  network: string;
  commands: Input[];
}
export interface Stored extends RecordData {
  digest: string;
  engineVersion: number;
}
export interface Checkpoint extends RecordData {
  snapshot: Frame;
  previous?: Frame;
  offset: number;
}
export interface Repository {
  startup(): Promise<{ revision: number; run: Stored } | null>;
  load(id: string): Promise<Stored | null>;
  list(): Promise<SavedRun[]>;
  // Switches save the old run and change the active pointer in one transaction.
  commit(revision: number, activeId: string, saves: Checkpoint[]): Promise<number>;
  disconnect(): Promise<void>;
}

export const ENGINE_VERSION = 1;
export function fingerprint(frame: Frame) {
  const { scenario, state, events, impact } = frame;
  return createHash("sha256")
    .update(JSON.stringify([scenario, state, events, impact]))
    .digest("hex");
}

// A live activation gets its own ID. Reopening the same stored run therefore
// invalidates pending writes, including those from before a process restart.
export class Activation {
  readonly controller: PlaybackController;
  pending: Change | undefined;
  checkpoint: Frame | undefined;
  offset = 0;

  constructor(
    readonly data: RecordData,
    rollback?: Frame,
  ) {
    const service = SimulationService.dashboard();
    if (data.network !== "synthetic" && data.network !== "greater-noida")
      throw Error("Unknown saved network");
    if (data.network !== "synthetic") service.reset(data.network);
    this.controller = new PlaybackController(
      service,
      (change) => {
        this.pending = change;
      },
      rollback ? { runId: rollback.run_id, revision: rollback.revision + 1 - data.commands.length } : {},
    );
    for (const input of data.commands) {
      if (
        !["start", "events", "advance", "close"].includes(input.action) ||
        this.controller.current.state.simTime !== input.simTime
      )
        throw Error("Invalid saved command");
      const res = this.controller.handle({
        method: "POST",
        path: "/api/simulation/" + input.action,
        body: input.payload,
      });
      if (res.status !== 200) throw Error("Saved command rejected");
    }
    this.pending = undefined;
  }

  static fresh(network: string, name?: string) {
    const id = randomUUID();
    const label = network === "synthetic" ? "Synthetic demo" : "Greater Noida";
    return new Activation({ id, network, name: name ?? label + " · " + id.slice(0, 6), commands: [] });
  }

  static restore(stored: Stored) {
    if (stored.engineVersion !== ENGINE_VERSION) throw Error("Unsupported saved version");
    const loaded = new Activation(stored);
    const frame = loaded.snapshot();
    if (fingerprint(frame) !== stored.digest) throw Error("Saved state did not match replay");
    loaded.markSaved(frame);
    return loaded;
  }

  snapshot(): Frame {
    const { id, name } = this.data;
    return { ...this.controller.snapshot(), savedRun: { id, name } };
  }

  save(snapshot: Frame): Checkpoint {
    return {
      ...this.data,
      snapshot,
      offset: this.offset,
      ...(this.checkpoint ? { previous: this.checkpoint } : {}),
    };
  }
  markSaved(frame: Frame) {
    this.checkpoint = frame;
    this.offset = this.data.commands.length;
  }
}
