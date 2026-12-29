import { Client } from "pg";
import type { PrismaClient, Prisma } from "../generated/prisma/client.js";
import type { Job, JobStore } from "./jobs.js";
import type { Report } from "../../../../packages/benchmark.js";

// One Postgres session lock per database/schema. No transaction or dispatch
// connection is held open while the child computes. A crash releases the lock.
export class PostgresJobs implements JobStore {
  constructor(
    private db: PrismaClient,
    private url: string,
  ) {}
  async claim() {
    const client = new Client({ connectionString: this.url, connectionTimeoutMillis: 4000 });
    const lost = new AbortController();
    client.on("error", () => lost.abort());
    client.on("end", () => lost.abort());
    try {
      await client.connect();
      const schema = new URL(this.url).searchParams.get("schema") ?? "public";
      const check = await client.query(
        "SELECT pg_try_advisory_lock(hashtext('FleetSync benchmark'),hashtext($1)) AS acquired",
        [schema],
      );
      if (check.rows[0].acquired) return { lost: lost.signal, release: () => client.end() };
    } catch (e) {
      await client.end().catch(() => {});
      throw e;
    }
    await client.end();
    return null;
  }

  async interrupt() {
    await this.db.benchmarkJob.updateMany({
      where: { status: "running" },
      data: { slot: null, status: "interrupted", finishedAt: new Date() },
    });
  }
  async create(job: Job) {
    await this.db.benchmarkJob.create({ data: { ...job, slot: 1 } });
  }
  async finish(id: string, status: "completed" | "interrupted" | "failed", report?: Report) {
    await this.db.benchmarkJob.updateMany({
      where: { id, status: "running" },
      data: {
        slot: null,
        status,
        finishedAt: new Date(),
        ...(report ? { report: JSON.parse(JSON.stringify(report)) as Prisma.InputJsonValue } : {}),
      },
    });
  }
  async history(): Promise<Job[]> {
    const rows = await this.db.benchmarkJob.findMany({
      omit: { report: true, slot: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return rows.map((r) => ({
      ...r,
      tier: r.tier as Job["tier"],
      status: r.status as Job["status"],
      createdAt: r.createdAt.toISOString(),
      finishedAt: r.finishedAt?.toISOString() ?? null,
    }));
  }
  async result(id: string) {
    const row = await this.db.benchmarkJob.findUnique({ where: { id }, select: { report: true } });
    return (row?.report ?? null) as Report | null;
  }
}
