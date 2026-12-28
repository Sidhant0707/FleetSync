import type { IncomingMessage } from "node:http";
import { randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import type { Express } from "express";
import type { Socket } from "socket.io";
import { ExpressAuth, type ExpressAuthConfig } from "@auth/express";
import Credentials from "@auth/express/providers/credentials";
import { getToken } from "@auth/core/jwt";

export interface Settings {
  origin: string;
  email: string;
  hash: string;
  secret: string;
}

const lifetime = 8 * 60 * 60;
function verify(password: string, hash: string) {
  const [salt, expected] = hash.split(":");
  return new Promise<boolean>((resolve, reject) => {
    scrypt(
      password,
      Buffer.from(salt!, "hex"),
      64,
      { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (err, result) => {
        if (err) reject(err);
        else resolve(timingSafeEqual(result, Buffer.from(expected!, "hex")));
      },
    );
  });
}

/** One local dispatcher role. Sessions are process-bound and never outlive
 * logout, expiry or a server restart. Saved simulations survive all three. */
export class DispatcherAccess {
  private sessions = new Map<string, { sockets: Set<Socket>; timer: NodeJS.Timeout; until: number }>();
  private auth: ExpressAuthConfig;
  constructor(private settings: Settings) {
    const { origin, email, secret, hash } = settings;
    const url = new URL(origin);
    if (
      url.origin !== origin ||
      !["http:", "https:"].includes(url.protocol) ||
      (url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) ||
      !/^\S+@\S+\.\S+$/.test(email) ||
      secret.length < 32 ||
      !/^([a-f0-9]{32}):[a-f0-9]{128}$/.test(hash)
    )
      throw Error("Invalid dispatcher configuration. Check the server environment.");
    this.auth = {
      basePath: "/api/auth",
      trustHost: true,
      secret,
      session: { strategy: "jwt", maxAge: lifetime },
      pages: { signIn: "/login", error: "/login" },
      providers: [
        Credentials({
          credentials: { email: {}, password: {} },
          authorize: async (fields) => {
            const password = fields.password;
            if (typeof password !== "string" || !password || password.length > 256) return null;
            const matches = await verify(password, hash);
            if (
              !matches ||
              typeof fields.email !== "string" ||
              fields.email.trim().toLowerCase() !== email.toLowerCase()
            )
              return null;
            return { id: "dispatcher", name: "Dispatcher", email };
          },
        }),
      ],
      callbacks: {
        jwt: ({ token, user }) => {
          if (!user) return this.sessions.has(String(token.sid)) ? token : null;
          const sid = randomUUID();
          const timer = setTimeout(() => this.revoke(sid), lifetime * 1000);
          timer.unref();
          this.sessions.set(sid, { until: Date.now() + lifetime * 1000, sockets: new Set(), timer });
          return { ...token, sid };
        },
        redirect: ({ url }) => {
          if (url === "/login" || url === origin + "/login") return origin + "/login";
          return origin + "/";
        },
      },
      events: {
        signOut: async (info) => {
          if ("token" in info) this.revoke(String(info.token?.sid));
        },
      },
      logger: {
        error: (e) => {
          if (e.name !== "CredentialsSignin") console.error("Dispatcher sign-in error", e.name);
        },
      },
    };
  }

  private revoke(id: string) {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    clearTimeout(session.timer);
    for (const socket of session.sockets) socket.disconnect(true);
  }

  private allowed(req: IncomingMessage) {
    const { origin } = this.settings;
    return (
      req.headers.host === new URL(origin).host &&
      (!req.headers.origin || req.headers.origin === origin) &&
      req.headers["sec-fetch-site"] !== "cross-site"
    );
  }

  private async session(req: IncomingMessage) {
    if (!this.allowed(req)) return;
    const token = await getToken({
      req: { headers: { cookie: req.headers.cookie ?? "" } },
      secret: this.settings.secret,
      secureCookie: this.settings.origin.startsWith("https:"),
    });
    if (token?.sub !== "dispatcher" || typeof token.sid !== "string") return;
    const session = this.sessions.get(token.sid);
    if (session && session.until > Date.now()) return session;
  }

  async connect(socket: Socket) {
    const session = await this.session(socket.request);
    if (!session) throw Error("Sign in required");
    session.sockets.add(socket);
    socket.once("disconnect", () => session.sockets.delete(socket));
  }

  install(app: Express) {
    const attempts = new Map<string, { until: number; count: number }>();
    app.use((req, res, next) => {
      res.set("Cache-Control", "no-store");
      res.set("X-Content-Type-Options", "nosniff");
      res.set("X-Frame-Options", "DENY");
      if (!this.allowed(req) || (req.method === "POST" && req.headers.origin !== this.settings.origin)) {
        res.status(403).json({ error: "Use the configured FleetSync origin." });
        return;
      }
      // Express and the static/API handler must classify the same path.
      const target = URL.parse(req.originalUrl, this.settings.origin);
      if (!target || target.origin !== this.settings.origin || target.pathname !== req.path) {
        res.status(400).json({ error: "Invalid request path." });
        return;
      }
      if (req.method === "POST" && req.path.startsWith("/api/auth/callback/")) {
        const key = req.socket.remoteAddress ?? "local";
        const now = Date.now();
        for (const [ip, a] of attempts) if (a.until <= now) attempts.delete(ip);
        const a = attempts.get(key) ?? { until: now + 60_000, count: 0 };
        attempts.set(key, a);
        if (++a.count > 10) {
          res.set("Retry-After", "60").status(429).json({ error: "Too many sign-in attempts." });
          return;
        }
      }
      next();
    });
    app.use("/api/auth", ExpressAuth(this.auth));
    app.use(async (req, res, next) => {
      if (
        req.method === "GET" &&
        (req.path === "/login" || req.path === "/fleet.svg" || req.path.startsWith("/_next/static/"))
      )
        return next();
      if (!(await this.session(req))) {
        if (req.path.startsWith("/api/")) res.status(401).json({ error: "Sign in to continue." });
        else res.redirect(303, "/login");
        return;
      }
      if (req.method === "POST" && !req.is("application/json")) {
        res.status(415).json({ error: "Expected a JSON request." });
        return;
      }
      next();
    });
  }

  dispose() {
    for (const id of this.sessions.keys()) this.revoke(id);
  }
}
