import { BenchmarkJobs } from "../reporting/jobs.js";
import { PostgresJobs } from "../reporting/store.js";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type Prisma } from "../generated/prisma/client.js";
import { metrics } from "../api/playback.js";
import { ENGINE_VERSION, fingerprint, type Checkpoint, type Repository, type Stored } from "./runs.js";

const json = (v: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(v));
const columns = {
  id: true,
  name: true,
  network: true,
  status: true,
  simTime: true,
  savedAt: true,
} as const;

export class PostgresRuns implements Repository {
  private readonly client: PrismaClient;
  readonly benchmarks: BenchmarkJobs;
  constructor(url: string) {
    this.client = new PrismaClient({
      adapter: new PrismaPg(
        { connectionString: url, connectionTimeoutMillis: 4000 },
        { schema: new URL(url).searchParams.get("schema") ?? "public" },
      ),
    });
    this.benchmarks = new BenchmarkJobs(new PostgresJobs(this.client, url));
  }
  async disconnect() {
    await this.benchmarks.close();
    await this.client.$disconnect();
  }
  async startup() {
    const row = await this.client.workspace.findUnique({ where: { id: 1 } });
    if (!row) return null;
    const run = await this.load(row.activeId);
    if (!run) throw Error("Active run is missing");
    return { revision: row.revision, run };
  }
  async list() {
    const rows = await this.client.simulationRun.findMany({
      select: columns,
      orderBy: [{ savedAt: "desc" }, { id: "asc" }],
    });
    return rows.map((row) => ({ ...row, savedAt: row.savedAt.toISOString() }));
  }
  async load(id: string): Promise<Stored | null> {
    const row = await this.client.simulationRun.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        network: true,
        digest: true,
        engineVersion: true,
        commands: {
          orderBy: { seq: "asc" },
          select: { seq: true, action: true, simTime: true, payload: true },
        },
      },
    });
    if (!row) return null;
    if (row.commands.some((c, i) => c.seq !== i)) throw Error("Incomplete saved command history");
    return row;
  }

  async commit(revision: number, activeId: string, saves: Checkpoint[]) {
    return this.client.$transaction(
      async (tx) => {
        // Claim the workspace before writing history. A stale process must not
        // append to a run after another writer switched away.
        if (revision !== 0) {
          const claim = await tx.workspace.updateMany({
            where: { id: 1, revision },
            data: { revision: { increment: 1 } },
          });
          if (claim.count !== 1) throw Error("Workspace changed");
        }
        for (const save of saves) await write(tx, save);
        if (revision === 0) await tx.workspace.create({ data: { id: 1, activeId, revision: 1 } });
        else await tx.workspace.update({ where: { id: 1 }, data: { activeId } });
        return revision + 1;
      },
      { timeout: 15000 },
    );
  }
}

async function write(tx: Prisma.TransactionClient, save: Checkpoint) {
  const { id: runId, snapshot: frame, previous, commands, offset } = save;
  const { state, events } = frame;
  const summary = { status: state.status, simTime: state.simTime, digest: fingerprint(frame) };
  if (!previous) {
    const scenario = frame.scenario!;
    await tx.simulationRun.create({
      data: {
        id: runId,
        name: save.name,
        network: save.network,
        scenario: json(scenario),
        engineVersion: ENGINE_VERSION,
        ...summary,
        depot: {
          create: {
            ...scenario.depot,
            vehicles: { createMany: { data: scenario.vehicles.map((v) => ({ ...v })) } },
          },
        },
        nodes: {
          createMany: {
            data: scenario.nodes.map(({ id, lat, lng, label }) => ({ id, lat, lng, label: label ?? null })),
          },
        },
        edges: {
          createMany: {
            data: scenario.edges.map(({ id, fromNodeId, toNodeId, weight }) => ({
              id,
              fromNodeId,
              toNodeId,
              weight,
            })),
          },
        },
      },
    });
  } else await tx.simulationRun.update({ where: { id: runId }, data: summary });
  if (commands.length > offset)
    await tx.command.createMany({
      data: commands.slice(offset).map((cmd, i) => ({
        runId,
        seq: i + offset,
        action: cmd.action,
        simTime: cmd.simTime,
        payload: json(cmd.payload),
      })),
    });
  const appended = events.events.slice(previous?.state.eventCount ?? 0);
  if (appended.length)
    await tx.event.createMany({
      data: appended.map((e) => ({
        runId,
        seq: e.seq,
        type: e.type,
        simTime: e.simTime,
        payload: json(e),
      })),
    });
  for (const order of state.orders) {
    const status = order.delivered ? "delivered" : (order.status ?? "pending");
    const old = previous?.state.orders.find((o) => o.orderId === order.orderId);
    if (old && (old.delivered ? "delivered" : (old.status ?? "pending")) === status) continue;
    const id = order.orderId;
    await tx.order.upsert({
      where: { runId_id: { runId, id } },
      create: {
        runId,
        id,
        nodeId: order.nodeId,
        demand: order.demand,
        status,
        earliest: order.window?.earliest ?? null,
        latest: order.window?.latest ?? null,
      },
      update: { status },
    });
  }
  for (const r of state.dispatch?.routes ?? []) {
    const { vehicleId, trip, version, routeId } = r;
    if (
      previous?.state.dispatch?.routes.some(
        (p) => p.vehicleId === vehicleId && p.trip === trip && p.version === version,
      )
    )
      continue;
    await tx.route.create({
      data: {
        runId,
        vehicleId,
        trip,
        version,
        routeId,
        legs: json(r.legs),
        stops: { createMany: { data: r.stops.map((s) => ({ ...s })) } },
      },
    });
  }
  const key = { runId, commandCount: commands.length };
  const values = { simTime: state.simTime, metrics: json(metrics(state)), state: json(state) };
  await tx.metricSnapshot.upsert({
    where: { runId_commandCount: key },
    create: { ...key, ...values },
    update: values,
  });
}
