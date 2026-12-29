import { createFleetSyncServer } from "./api/httpServer.js";
import { DispatcherAccess, type Settings } from "./auth/dispatcher.js";
import { Workspace } from "./persistence/workspace.js";
import { PostgresRuns } from "./persistence/postgres.js";
import { SimulationService } from "./api/simulationService.js";

export async function createPersistentServer(databaseUrl: string, settings: Settings) {
  const access = new DispatcherAccess(settings);
  const repo = new PostgresRuns(databaseUrl);
  try {
    await repo.benchmarks.recover();
    const workspace = await Workspace.start(repo);
    const server = createFleetSyncServer({
      service: SimulationService.dashboard(),
      dispatchUI: true,
      saved: { workspace, access, benchmarks: repo.benchmarks },
    });
    return { server, workspace };
  } catch (e) {
    await repo.disconnect();
    throw e;
  }
}

export async function startPersistent(port: number) {
  const required = (key: string) => {
    const value = process.env[key];
    if (!value) throw Error("Missing " + key);
    return value;
  };
  const origin = process.env["FLEETSYNC_ORIGIN"] ?? "http://localhost:" + port;
  const { server, workspace } = await createPersistentServer(required("DATABASE_URL"), {
    email: required("DISPATCHER_EMAIL"),
    hash: required("DISPATCHER_HASH"),
    secret: required("AUTH_SECRET"),
    origin,
  });
  const stop = async () => {
    server.close();
    try {
      await workspace.shutdown();
    } catch {
      console.error("Final FleetSync checkpoint failed.");
      process.exitCode = 1;
    }
  };
  server.once("error", () => {
    console.error("Dispatcher server could not listen on the configured port.");
    process.exitCode = 1;
    void stop();
  });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  server.listen(port, "127.0.0.1", () => console.log("FleetSync dispatcher listening at " + origin));
}
