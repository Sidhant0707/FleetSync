import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { attachLiveUpdates, type LiveController } from "./liveUpdates.js";
import express, { type ErrorRequestHandler } from "express";
import type { BenchmarkJobs } from "../reporting/jobs.js";
import type { Workspace } from "../persistence/workspace.js";
import type { DispatcherAccess } from "../auth/dispatcher.js";
import { SimulationService } from "./simulationService.js";
import { handleApiRequest, type ApiRequest } from "./router.js";

export interface FleetSyncServerOptions {
  readonly service?: SimulationService;
  readonly webRoot?: string;
  readonly liveUpdates?: boolean;
  readonly dispatchUI?: boolean;
  readonly saved?: { workspace: Workspace; access: DispatcherAccess; benchmarks: BenchmarkJobs };
}

const DEFAULT_WEB_ROOT = resolve(fileURLToPath(new URL("../../../web", import.meta.url)));

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
};

export function createFleetSyncServer(options: FleetSyncServerOptions = {}): Server {
  const service = options.service ?? new SimulationService();

  const webRoot = resolve(options.webRoot ?? DEFAULT_WEB_ROOT);

  const app = express();
  app.disable("x-powered-by");
  app.enable("case sensitive routing");
  options.saved?.access.install(app);
  const server = createServer(app);
  const playback =
    options.liveUpdates || options.saved ? attachLiveUpdates(server, service, options.saved) : undefined;
  app.use("/api", express.json({ limit: "64kb", strict: false }));
  // Reporting is only available inside the authenticated dispatcher. Its
  // synthetic fixtures never take the simulation's write queue or live ID.
  const jobs = options.saved?.benchmarks;
  if (jobs) {
    app.post("/api/benchmarks", async (req, res) => {
      const result = await jobs.start(req.body);
      sendJson(res, result.status, result.body);
    });
    app.get("/api/benchmarks/:id/report", async (req, res) => {
      const result = await jobs.get(req.params.id);
      sendJson(res, result.status, result.body);
    });
  }
  app.use(async (request, response) => {
    await handle(service, webRoot, request, response, playback, options.dispatchUI, request.body);
  });
  const errors: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status === 413 ? 413 : err.status === 400 ? 400 : 500;
    sendJson(res, status, {
      error:
        status === 400
          ? "Request body is not valid JSON"
          : status === 413
            ? "Request body is too large"
            : "Unable to process request",
    });
  };
  app.use(errors);
  return server;
}

async function handle(
  service: SimulationService,
  webRoot: string,
  request: IncomingMessage,
  response: ServerResponse,
  playback?: LiveController,
  dispatchUI = false,
  parsed?: unknown,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");

  const method = request.method ?? "GET";

  if (url.pathname.startsWith("/api/")) {
    const body = method === "POST" ? (parsed === undefined ? {} : parsed) : undefined;
    const apiRequest: ApiRequest = {
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      body,
    };

    const run = request.headers["x-fleetsync-run"];
    const result = playback
      ? await playback.handle(apiRequest, Array.isArray(run) ? run[0] : run)
      : handleApiRequest(service, apiRequest);

    sendJson(response, result.status, result.body);

    return;
  }

  // Only the product entry point opts into the export. Keep /index.html
  // and its native ESM files available to the original dashboard.
  const asset = url.pathname;
  if (dispatchUI && asset === "/login") {
    await serveStatic(join(webRoot, "out"), "/login.html", response);
    return;
  }
  if (dispatchUI && (asset === "/" || asset === "/fleet.svg" || asset.startsWith("/_next/static/"))) {
    await serveStatic(join(webRoot, "out"), asset, response);
    return;
  }
  if (dispatchUI && asset !== "/index.html" && asset !== "/styles.css" && !asset.startsWith("/dist/")) {
    sendJson(response, 404, { error: "Asset not found" });
    return;
  }
  await serveStatic(webRoot, asset, response);
}

export type StaticAssetResolution =
  | {
      readonly ok: true;
      readonly target: string;
      readonly contentType: string;
    }
  | {
      readonly ok: false;
      readonly status: 403 | 404;
    };

export function resolveStaticAssetPath(
  webRoot: string,
  pathname: string,
): StaticAssetResolution {
  const root = resolve(webRoot);

  const relativePath =
    pathname === "/"
      ? "index.html"
      : pathname.slice(1);

  const target = resolve(
    join(
      root,
      normalize(relativePath),
    ),
  );

  if (
    target !== root &&
    !target.startsWith(root + sep)
  ) {
    return {
      ok: false,
      status: 403,
    };
  }

  const contentType =
    CONTENT_TYPES[extname(target)];

  if (contentType === undefined) {
    return {
      ok: false,
      status: 404,
    };
  }

  return {
    ok: true,
    target,
    contentType,
  };
}

async function serveStatic(
  webRoot: string,
  pathname: string,
  response: ServerResponse,
): Promise<void> {
  const resolution =
    resolveStaticAssetPath(
      webRoot,
      pathname,
    );

  if (!resolution.ok) {
    sendJson(
      response,
      resolution.status,
      {
        error:
          resolution.status === 403
            ? "Forbidden"
            : `Not found: ${pathname}`,
      },
    );

    return;
  }

  try {
    const file =
      await readFile(resolution.target);

    response.writeHead(200, {
      "content-type":
        resolution.contentType,
      "cache-control": "no-store",
    });

    response.end(file);
  } catch {
    sendJson(
      response,
      404,
      {
        error: `Not found: ${pathname}`,
      },
    );
  }
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);

  response.writeHead(status, {
    "content-type":
      "application/json; charset=utf-8",
    "cache-control": "no-store",
  });

  response.end(payload);
}