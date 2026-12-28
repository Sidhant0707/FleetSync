import { STEP_MS, type Frame, type Change } from "../api/playback.js";
import type { ApiRequest, ApiResponse } from "../api/router.js";
import { Activation, type Repository } from "./runs.js";

const collection = "/api/simulations";
const openPath = /^\/api\/simulations\/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\/open$/;
const error = (status: number, message: string): ApiResponse => ({ status, body: { error: message } });
const ok = (body: unknown): ApiResponse => ({ status: 200, body });
const checkpointTicks = 5;

/** One owner serializes HTTP commands, automatic steps, switches and shutdown.
 * Socket joins see only the last published snapshot, even during a DB await. */
export class Workspace {
  #queue = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #view: Frame;
  #accepting = true;
  #shutdown: Promise<void> | undefined;
  publish: (change: Change) => void = () => {};
  private constructor(
    private readonly repo: Repository,
    private active: Activation,
    private revision: number,
    private readonly stepMs: number,
  ) {
    this.#view = active.snapshot();
  }

  static async start(repo: Repository, stepMs = STEP_MS) {
    const saved = await repo.startup();
    if (saved) return new Workspace(repo, Activation.restore(saved.run), saved.revision, stepMs);
    const first = Activation.fresh("synthetic");
    const frame = first.snapshot();
    const revision = await repo.commit(0, first.data.id, [first.save(frame)]);
    first.markSaved(frame);
    return new Workspace(repo, first, revision, stepMs);
  }

  snapshot() {
    return this.#view;
  }
  get current() {
    return this.#view;
  }

  #enqueue<T>(work: () => Promise<T>) {
    const task = this.#queue.then(work);
    this.#queue = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  handle(req: ApiRequest, expected?: string): Promise<ApiResponse> {
    if (!this.#accepting) return Promise.resolve(error(503, "Server shutting down"));
    return this.#enqueue(async () => {
      const { path, method } = req;
      if (method === "GET" && path === collection) {
        try {
          return ok({ runs: await this.repo.list(), activeId: this.active.data.id });
        } catch {
          return error(503, "Unable to load saved runs.");
        }
      }
      const run = this.#view.run_id;
      if (expected !== undefined && expected !== run)
        return error(409, "Run changed. Refresh before retrying.");
      if (method === "POST") {
        const open = openPath.exec(path);
        if (!expected && !path.startsWith(collection + "/" + run + "/"))
          return error(409, "The active run ID is required. Refresh before retrying.");
        if (open || path === collection || path === "/api/simulation/reset")
          return this.#switch(req.body, open?.[1]);
        return this.#change(req);
      }
      if (method === "GET" && path === collection + "/" + run + "/state") return ok(this.#view);
      const response = this.active.controller.handle(req, expected);
      if (path === "/api/simulation/state" && response.status === 200) {
        const body = response.body as { playback: object };
        return ok({ ...body, playback: { ...body.playback, savedRun: this.#view.savedRun } });
      }
      return response;
    });
  }

  async #switch(body: unknown, id?: string): Promise<ApiResponse> {
    if (id === this.active.data.id) return error(409, "This run is already active.");
    let next: Activation;
    if (id) {
      try {
        const stored = await this.repo.load(id);
        if (!stored) return error(404, "Saved run not found.");
        next = Activation.restore(stored);
      } catch {
        return error(503, "Could not verify the saved run. Your current run is unchanged.");
      }
    } else {
      if (!body || typeof body !== "object" || Array.isArray(body))
        return error(400, "Expected a run configuration.");
      const { network = this.active.data.network, name } = body as Record<string, unknown>;
      if (network !== "synthetic" && network !== "greater-noida") return error(400, "Unknown network.");
      if (
        name !== undefined &&
        (typeof name !== "string" ||
          !name.trim() ||
          name.trim().length > 80 ||
          /[\u0000-\u001f]/.test(name))
      )
        return error(400, "Choose a run name of 1–80 characters.");
      next = Activation.fresh(network, name?.trim());
    }
    const previous = this.#view,
      frame = next.snapshot();
    const saves = [this.active.save(previous)];
    if (!id) saves.push(next.save(frame));
    try {
      this.revision = await this.repo.commit(this.revision, next.data.id, saves);
    } catch {
      next.controller.dispose();
      return error(503, "Switch failed. Your current run is unchanged.");
    }
    this.#stop();
    this.active.controller.dispose();
    this.active = next;
    this.active.markSaved(frame);
    this.#view = frame;
    this.publish({ action: "reset", previous, frame });
    return ok(frame);
  }

  async #change(req?: ApiRequest): Promise<ApiResponse> {
    const a = this.active,
      previous = this.#view;
    const count = a.data.commands.length;
    a.pending = undefined;
    let response: ApiResponse;
    // The command is private until its history and any route changes commit.
    try {
      if (req) response = a.controller.handle(req);
      else {
        a.controller.tick();
        response = ok({});
      }
      if (response.status !== 200) {
        if (response.status >= 500) throw Error("Engine rejected update");
        return response;
      }
      const pending: Change | undefined = this.#pending();
      if (!pending) return ok({ ...(response.body as object), savedRun: previous.savedRun });
      const action = pending.action;
      const snapshot = a.snapshot();
      if (snapshot.error) throw Error(snapshot.error);
      if (action !== "pause" && action !== "resume") {
        const payload =
          action === "events"
            ? (response.body as { event: unknown }).event
            : action === "advance"
              ? { delta: req ? (req.body as { delta: number }).delta : 1 }
              : {};
        a.data.commands.push({ action, payload, simTime: previous.state.simTime });
      }
      const changedRoute = snapshot.state.dispatch?.routes.some(
        (r) =>
          !previous.state.dispatch?.routes.some(
            (p) => r.vehicleId === p.vehicleId && r.trip === p.trip && r.version === p.version,
          ),
      );
      // The live clock remains in memory. Flush on manual actions, route changes,
      // automatic stops, and every five automatic minutes at most.
      if (
        req ||
        changedRoute ||
        !snapshot.playing ||
        a.data.commands.length - a.offset >= checkpointTicks
      ) {
        this.revision = await this.repo.commit(this.revision, a.data.id, [a.save(snapshot)]);
        a.markSaved(snapshot);
      }
      this.#view = snapshot;
    } catch {
      this.#stop();
      a.data.commands.length = count;
      a.controller.dispose();
      const restored = new Activation(a.data, previous);
      restored.offset = a.offset;
      restored.checkpoint = a.checkpoint;
      this.active = restored;
      const message = "Update failed. Playback paused at the previous state. Check the database and retry.";
      const frame = (this.#view = { ...restored.snapshot(), error: message });
      this.publish({
        action: "pause",
        frame: { ...frame, events: { events: [], nextSeq: frame.state.eventCount } },
        previous,
      });
      return error(503, message);
    }
    const pending = this.#pending()!;
    const frame = { ...pending.frame, savedRun: this.#view.savedRun! };
    this.#schedule();
    this.publish({ ...pending, frame, previous });
    return ok({ ...(response.body as object), ...frame });
  }

  #pending() {
    return this.active.pending;
  }
  #stop() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
  #schedule() {
    if (!this.#view.playing || !this.#accepting) {
      this.#stop();
      return;
    }
    if (this.#timer) return;
    const run = this.#view.run_id;
    this.#timer = setTimeout(() => {
      const timer = this.#timer;
      void this.#enqueue(async () => {
        if (timer !== this.#timer || run !== this.#view.run_id || !this.#accepting) return;
        this.#timer = undefined;
        if (this.#view.playing) await this.#change();
      });
    }, this.stepMs);
    this.#timer.unref();
  }

  shutdown() {
    this.#accepting = false;
    this.#stop();
    return (this.#shutdown ??= this.#enqueue(async () => {
      this.active.controller.dispose();
      try {
        if (this.active.data.commands.length !== this.active.offset)
          await this.repo.commit(this.revision, this.active.data.id, [this.active.save(this.#view)]);
      } finally {
        await this.repo.disconnect();
      }
    }));
  }
  dispose() {
    void this.shutdown().catch(() => console.error("Final FleetSync checkpoint failed."));
  }
}
