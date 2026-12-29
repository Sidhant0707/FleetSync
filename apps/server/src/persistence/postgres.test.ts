import { setTimeout as sleep } from "node:timers/promises";
import type { ReportResponse, BenchmarkSummary } from "../../../../packages/benchmark.js";
import { once } from "node:events";
import { randomBytes, scryptSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { Client } from "pg";
import { io } from "socket.io-client";
import { it, expect } from "vitest";
import { createPersistentServer } from "../persistentServer.js";
import { Workspace } from "./workspace.js";
import { PostgresRuns } from "./postgres.js";

const database = process.env["FLEETSYNC_TEST_DATABASE_URL"];

// Use a unique schema. Never reset or migrate an existing workspace.
it.skipIf(!database)(
  "migrates, protects HTTP and live access, persists a detour and recovers it across restart",
  async () => {
    const db = new Client({ connectionString: database! });
    const schema = "test_" + randomBytes(10).toString("hex");
    const url = new URL(database!);
    url.searchParams.set("schema", schema);
    const connection = url.toString();
    await db.connect();
    await db.query("CREATE SCHEMA " + schema);
    try {
      await db.query("SET search_path TO " + schema);
      const migration = await readFile(
        new URL("../../prisma/migrations/202612280001_dispatch/migration.sql", import.meta.url),
        "utf8",
      );
      await db.query(migration.replace('CREATE SCHEMA IF NOT EXISTS "public";', ""));
      await db.query(
        await readFile(
          new URL("../../prisma/migrations/202612290001_benchmarks/migration.sql", import.meta.url),
          "utf8",
        ),
      );
      const probe = createServer().listen(0, "127.0.0.1");
      await once(probe, "listening");
      const { port } = probe.address() as AddressInfo;
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      const origin = "http://127.0.0.1:" + port;
      const email = "dispatcher@example.test",
        password = randomBytes(20).toString("hex");
      const salt = randomBytes(16),
        secret = randomBytes(40).toString("hex");
      const hash =
        salt.toString("hex") +
        ":" +
        scryptSync(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }).toString("hex");
      const { server, workspace } = await createPersistentServer(connection, {
        origin,
        email,
        hash,
        secret,
      });
      const cookies = new Map<string, string>();
      const cookie = () => [...cookies].map(([k, v]) => k + "=" + v).join("; ");
      async function request(
        path: string,
        body?: object | URLSearchParams,
        headers: Record<string, string> = {},
      ) {
        const form = body instanceof URLSearchParams;
        const response = await fetch(origin + path, {
          redirect: "manual",
          method: body ? "POST" : "GET",
          headers: {
            origin,
            cookie: cookie(),
            "X-Auth-Return-Redirect": "1",
            ...(body && !form ? { "Content-Type": "application/json" } : {}),
            ...headers,
          },
          ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
        });
        for (const field of response.headers.getSetCookie()) {
          const [key, value] = field.split(";")[0]!.split("=");
          cookies.set(key!, value!);
        }
        return response;
      }
      const csrf = async () =>
        ((await (await request("/api/auth/csrf")).json()) as { csrfToken: string }).csrfToken;
      const login = async (p: string) =>
        request(
          "/api/auth/callback/credentials",
          new URLSearchParams({ email, password: p, csrfToken: await csrf(), callbackUrl: origin }),
        );
      const socket = () =>
        io(origin, {
          transports: ["websocket"],
          extraHeaders: { origin, cookie: cookie() },
          forceNew: true,
          reconnection: false,
        });
      let previous = workspace.current;
      let benchmarkId = "";
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
      try {
        for (const path of ["/", "/index.html"]) expect((await request(path)).status).toBe(303);
        expect((await request("/api/simulations")).status).toBe(401);
        expect((await request("/api/benchmarks/latest/report")).status).toBe(401);
        expect((await request("/api/benchmarks", { tier: "A" })).status).toBe(401);
        const denied = socket();
        await new Promise<void>((resolve) => denied.once("connect_error", () => resolve()));
        denied.close();
        await login("wrong");
        expect((await request("/api/simulation/state")).status).toBe(401);
        await login(password);
        expect((await request("/api/simulations")).status).toBe(200);
        expect((await request("/api/simulations", {}, { origin: "https://example.test" })).status).toBe(
          403,
        );
        expect(
          (await request("/api/benchmarks", { tier: "A" }, { origin: "https://example.test" })).status,
        ).toBe(403);
        expect((await request("/api/benchmarks", { tier: "Z" })).status).toBe(400);
        expect((await request("/api/benchmarks/latest/report")).status).toBe(200);
        const viewer = socket();
        try {
          await new Promise<void>((resolve, reject) => {
            viewer.once("connect", () => resolve());
            viewer.once("connect_error", reject);
          });
          const post = (path: string, body: object = {}) =>
            request("/api/" + path, body, { "X-FleetSync-Run": workspace.current.run_id });
          expect((await post("simulations", { network: "greater-noida", name: "Noida" })).status).toBe(200);
          const ack = await viewer
            .timeout(6000)
            .emitWithAck("join_simulation", { run_id: workspace.current.run_id });
          expect(ack.ok).toBe(true);
          await post("simulation/start");
          await post("simulation/advance", { delta: 6 });
          const before = workspace.current;
          await db.query("ALTER TABLE \"Command\" ADD CONSTRAINT reject_test CHECK (action <> 'events')");
          const event = { type: "road_closed", edgeId: "N046-H", id: "test1" };
          expect((await post("simulation/events", event)).status).toBe(503);
          expect(workspace.current.state).toEqual(before.state);
          expect(
            (await db.query("SELECT count(*)::int n FROM \"Command\" WHERE action='events'")).rows[0].n,
          ).toBe(0);
          await db.query('ALTER TABLE "Command" DROP CONSTRAINT reject_test');
          expect((await post("simulation/events", event)).status).toBe(200);
          expect((await post("simulation/events", event)).status).toBe(409);
          previous = workspace.current;
          expect(previous.impact?.changes[0]?.leg?.current).toBeCloseTo(3.15);
          expect(
            (
              await db.query('SELECT count(*)::int n FROM "RoadEdge" WHERE "runId"=$1', [
                previous.savedRun!.id,
              ])
            ).rows[0].n,
          ).toBe(569);
          const stale = await Workspace.start(new PostgresRuns(connection));
          try {
            await post("simulations", { name: "Second", network: "synthetic" });
            expect(
              (
                await stale.handle(
                  { method: "POST", path: "/api/simulation/advance", body: { delta: 1 } },
                  stale.current.run_id,
                )
              ).status,
            ).toBe(503);
          } finally {
            await stale.shutdown();
          }
          expect((await post("simulations/" + previous.savedRun!.id + "/open")).status).toBe(200);
          expect(workspace.current.state).toEqual(previous.state);
          // The worker runs on synthetic fixtures while the same dispatcher
          // is reviewing a Greater Noida detour. Neither ID nor clock may change.
          const active = workspace.current;
          const initial = await request("/api/benchmarks", { tier: "A", seedCount: 1 });
          expect(initial.status).toBe(202);
          const started = (await initial.json()) as BenchmarkSummary;
          benchmarkId = started.id;
          expect(started.total).toBe(80);
          expect((await request("/api/benchmarks", { tier: "A" })).status).toBe(409);
          const link = "/api/benchmarks/" + benchmarkId + "/report";
          expect((await request("/api/simulation/state")).status).toBe(200);
          let result = (await (await request(link)).json()) as ReportResponse;
          for (let i = 0; result.job?.status === "running" && i < 350; i++) {
            await sleep(120);
            result = (await (await request(link)).json()) as ReportResponse;
          }
          expect(result.job?.status).toBe("completed");
          expect(result.report?.groups.all).toHaveLength(4);
          expect(result.report?.csv.trim().split("\n")).toHaveLength(81);
          expect(workspace.current).toBe(active);
          const savedCookie = cookie();
          const ended = new Promise<void>((resolve) => viewer.once("disconnect", () => resolve()));
          await request(
            "/api/auth/signout",
            new URLSearchParams({ csrfToken: await csrf(), callbackUrl: origin + "/login" }),
          );
          await ended;
          expect((await request(link, undefined, { cookie: savedCookie })).status).toBe(401);
          expect((await request("/api/simulations", undefined, { cookie: savedCookie })).status).toBe(401);
        } finally {
          viewer.close();
        }
      } finally {
        server.close();
        await workspace.shutdown();
      }
      // Simulate unclean termination immediately after a durable reservation.
      await db.query(`INSERT INTO "BenchmarkJob" (id,slot,status,tier,"seedCount",advanced,total)
      VALUES ('22222222-2222-2222-2222-222222222222',1,'running','A',1,false,80)`);
      const secondRepo = new PostgresRuns(connection);
      const restored = await Workspace.start(secondRepo);
      try {
        await secondRepo.benchmarks.recover();
        expect(await secondRepo.benchmarks.get("latest")).toMatchObject({
          body: { job: { status: "interrupted" }, report: null },
        });
        expect(await secondRepo.benchmarks.get(benchmarkId)).toMatchObject({
          body: { job: { status: "completed" }, report: { version: 1 } },
        });
        expect(restored.current.state).toEqual(previous.state);
        expect(restored.current.events).toEqual(previous.events);
        expect(restored.current.impact).toEqual(previous.impact);
        expect(restored.current.playing).toBe(false);
        expect(restored.current.run_id).not.toBe(previous.run_id);
      } finally {
        await restored.shutdown();
      }
    } finally {
      await db.query("DROP SCHEMA " + schema + " CASCADE");
      await db.end();
    }
  },
  120_000,
);
