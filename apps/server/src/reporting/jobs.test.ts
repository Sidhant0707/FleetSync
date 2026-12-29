import { it, expect } from "vitest";
import { BenchmarkJobs, type Job, type JobStore, type Runner } from "./jobs.js";
import type { Report } from "../../../../packages/benchmark.js";
class Store implements JobStore {
  rows: Job[] = [];
  reports = new Map<string, Report>();
  held = false;
  fail = false;
  async claim() {
    if (this.held) return null;
    this.held = true;
    return {
      lost: new AbortController().signal,
      release: async () => {
        this.held = false;
      },
    };
  }
  async create(job: Job) {
    if (this.fail) throw Error("DB down");
    this.rows.unshift({ ...job });
  }
  async history() {
    return this.rows;
  }
  async result(id: string) {
    return this.reports.get(id) ?? null;
  }
  async interrupt() {
    for (const j of this.rows) if (j.status === "running") j.status = "interrupted";
  }
  async finish(id: string, status: "completed" | "interrupted" | "failed", report?: Report) {
    const job = this.rows.find((j) => j.id === id)!;
    if (report) this.reports.set(id, report);
    job.status = status;
  }
}
const cfg = { tier: "A", seedCount: 1 } as const;
const wait: Runner = (_o, progress, signal) =>
  new Promise((_, reject) => {
    progress(24);
    progress(-5);
    progress(30000);
    signal.addEventListener("abort", () => reject(Error("aborted")), { once: true });
  });
it("serializes simultaneous submissions and protects active work from another owner", async () => {
  const db = new Store(),
    a = new BenchmarkJobs(db, wait),
    b = new BenchmarkJobs(db, wait);
  expect(await a.get("latest")).toMatchObject({
    status: 200,
    body: { job: null, history: [], report: null },
  });
  const results = await Promise.all([a.start(cfg), a.start(cfg)]);
  expect(results.map((r) => r.status)).toEqual([202, 409]);
  await b.recover();
  expect(await b.get("latest")).toMatchObject({ body: { job: { status: "running" } } });
  expect((await b.start(cfg)).status).toBe(409);
  expect(await a.get("latest")).toMatchObject({
    body: { job: { status: "running", done: 24, total: 80 }, report: null },
  });
  await a.close();
  expect(db.held).toBe(false);
  expect(await b.get("latest")).toMatchObject({ body: { job: { status: "interrupted" }, report: null } });
  expect((await a.start(cfg)).status).toBe(503);
  await b.close();
});
it("keeps a worker failure separate from a completed report, and releases the slot", async () => {
  const db = new Store(),
    jobs = new BenchmarkJobs(db, async () => {
      throw Error("worker failed");
    });
  expect((await jobs.start({})).status).toBe(400);
  expect((await jobs.get("abc")).status).toBe(400);
  expect((await jobs.get("11111111-1111-1111-1111-111111111111")).status).toBe(404);
  db.fail = true;
  expect((await jobs.start(cfg)).status).toBe(503);
  expect(db.held).toBe(false);
  db.fail = false;
  expect((await jobs.start(cfg)).status).toBe(202);
  await jobs.close();
  expect(db.rows[0]!.status).toBe("failed");
  expect(db.reports.size).toBe(0);
  expect(db.held).toBe(false);
});
it("rejects an incomplete result and recovers an orphan after restart", async () => {
  const db = new Store(),
    jobs = new BenchmarkJobs(db, async () => ({ version: 1, groups: { all: [] } }) as unknown as Report);
  await jobs.start(cfg);
  await jobs.close();
  expect(db.rows[0]!.status).toBe("failed");
  db.rows[0]!.status = "running";
  await new BenchmarkJobs(db).recover();
  expect(db.rows[0]!.status).toBe("interrupted");
  expect(db.reports.size).toBe(0);
});

it("clears a stale running status after storage becomes available again", async () => {
  const db = new Store();
  const jobs = new BenchmarkJobs(db, async () => {
    throw Error("failed");
  });
  const job = {
    ...cfg,
    id: "11111111-1111-1111-1111-111111111111",
    advanced: false,
    total: 80,
    status: "running",
    createdAt: new Date().toISOString(),
    finishedAt: null,
  } as const;
  await db.create(job);
  expect(await jobs.get(job.id)).toMatchObject({ body: { job: { status: "interrupted" }, report: null } });
  expect((await jobs.start(cfg)).status).toBe(202);
  await jobs.close();
});
