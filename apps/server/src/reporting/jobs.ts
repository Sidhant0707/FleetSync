import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import type {
  BenchmarkOptions,
  Report,
  BenchmarkSummary,
  ReportResponse,
} from "../../../../packages/benchmark.js";
import { options, size } from "./report.js";

export type Job = Omit<BenchmarkSummary, "done">;
export interface JobStore {
  claim(): Promise<Lease | null>;
  interrupt(): Promise<void>;
  create(job: Job): Promise<void>;
  finish(id: string, status: "completed" | "failed" | "interrupted", report?: Report): Promise<void>;
  history(): Promise<Job[]>;
  result(id: string): Promise<Report | null>;
}
export interface Lease {
  lost: AbortSignal;
  release(): Promise<void>;
}
export type Runner = (
  config: BenchmarkOptions,
  onProgress: (n: number) => void,
  signal: AbortSignal,
) => Promise<Report>;

export const runChild: Runner = (config, onProgress, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(Error("Stopped"));
    const source = import.meta.url.endsWith(".ts");
    const child = fork(
      new URL(source ? "./worker.ts" : "./worker.js", import.meta.url),
      [JSON.stringify(config)],
      {
        execArgv: source ? ["--import", "tsx"] : [],
        signal,
        timeout: 60 * 60 * 1000,
        stdio: ["ignore", "ignore", "inherit", "ipc"],
        // Do not pass server secrets to benchmark code.
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP },
      },
    );
    let result: Report | undefined;
    child.on("message", (msg: { done?: number; report?: Report }) => {
      if (msg.done !== undefined) onProgress(msg.done);
      if (msg.report) result = msg.report;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0 && result) resolve(result);
      else reject(Error("Worker exited without a complete report"));
    });
  });

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const failure = (status: number, error: string) => ({ status, body: { error } });
const unavailable = () => failure(503, "Benchmark storage unavailable. Refresh before retrying.");

export class BenchmarkJobs {
  private active: { id: string; done: number; abort: AbortController } | undefined;
  private stopping = false;
  private task: Promise<void> | undefined;
  private starting: Promise<unknown> | undefined;

  constructor(
    private store: JobStore,
    private runner: Runner = runChild,
  ) {}

  async recover() {
    const lease = await this.store.claim();
    if (lease)
      try {
        await this.store.interrupt();
      } finally {
        await lease.release();
      }
  }

  async start(input: unknown) {
    const configuration = options(input);
    if (!configuration)
      return failure(400, "Choose tier A, B or C, 1–20 seeds and an optional advanced flag.");
    if (this.stopping) return unavailable();
    if (this.active || this.starting) return failure(409, "A benchmark is already running.");
    const starting = this.reserve(configuration);
    this.starting = starting;
    try {
      return await starting;
    } catch {
      return unavailable();
    } finally {
      this.starting = undefined;
    }
  }

  private async reserve(configuration: BenchmarkOptions) {
    const lease = await this.store.claim();
    if (!lease) return failure(409, "A benchmark is already running.");
    const id = randomUUID();
    const job: Job = {
      ...configuration,
      id,
      total: size(configuration),
      status: "running",
      createdAt: new Date().toISOString(),
      finishedAt: null,
    };
    try {
      // A lost process may have left a running row. Only the lock owner can retire it.
      await this.store.interrupt();
      if (this.stopping || lease.lost.aborted) throw Error("Stopped");
      await this.store.create(job);
    } catch (e) {
      await lease.release();
      throw e;
    }
    const active = (this.active = { id, done: 0, abort: new AbortController() });
    if (this.stopping) active.abort.abort();
    this.task = this.execute(job, configuration, lease, active.abort);
    return { status: 202, body: { ...job, done: 0 } };
  }

  private async execute(job: Job, config: BenchmarkOptions, lease: Lease, abort: AbortController) {
    const signal = AbortSignal.any([abort.signal, lease.lost]);
    try {
      const report = await this.runner(
        config,
        (n) => {
          if (this.active?.id === job.id && Number.isInteger(n) && n > this.active.done && n <= job.total)
            this.active.done = n;
        },
        signal,
      );
      if (
        signal.aborted ||
        report.version !== 1 ||
        report.groups.all?.reduce((n, a) => n + a.runs, 0) !== job.total
      )
        throw Error("Incomplete job");
      await this.store.finish(job.id, "completed", report);
    } catch {
      try {
        await this.store.finish(job.id, signal.aborted ? "interrupted" : "failed");
      } catch {
        console.error("Unable to finalise benchmark", job.id);
      }
    } finally {
      await lease.release().catch(() => console.error("Unable to release benchmark session"));
      this.active = undefined;
    }
  }

  async get(id: string) {
    if (id !== "latest" && !uuid.test(id)) return failure(400, "Invalid benchmark ID.");
    try {
      let jobs = await this.store.history();
      // A database outage can prevent even a failure status from being saved.
      // Check the session lock before retiring an apparently orphaned row.
      if (!this.active && !this.starting && jobs.some((job) => job.status === "running")) {
        await this.recover();
        jobs = await this.store.history();
      }
      const history: BenchmarkSummary[] = jobs.map((job) => ({
        ...job,
        done:
          job.status === "completed"
            ? job.total
            : job.status === "running" && this.active?.id === job.id
              ? this.active.done
              : 0,
      }));
      const job = (id === "latest" ? history[0] : history.find((j) => j.id === id)) ?? null;
      if (!job && id !== "latest") return failure(404, "Report not found.");
      const report = job?.status === "completed" ? await this.store.result(job.id) : null;
      if (job?.status === "completed" && report?.version !== 1) return unavailable();
      return { status: 200, body: { job, report, history } satisfies ReportResponse };
    } catch {
      return unavailable();
    }
  }

  async close() {
    this.stopping = true;
    await this.starting?.catch(() => {});
    this.active?.abort.abort();
    await this.task;
  }
}
