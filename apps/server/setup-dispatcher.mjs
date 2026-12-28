import { randomBytes, scryptSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const database = process.env.DATABASE_URL;
const email = process.env.DISPATCHER_EMAIL ?? "dispatcher@fleetsync.local";
if (!database || !/^postgres(ql)?:\/\//.test(database) || /["\r\n]/.test(database))
  throw Error("Set DATABASE_URL to a dedicated PostgreSQL connection URL first.");
if (!/^[^\s"@]+@[^\s"@]+\.[^\s"@]+$/.test(email)) throw Error("Invalid DISPATCHER_EMAIL.");
const password = randomBytes(18).toString("base64url");
const salt = randomBytes(16);
const hash = scryptSync(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
const path = fileURLToPath(new URL(".env", import.meta.url));
const lines = [
  'DATABASE_URL="' + database + '"',
  'DISPATCHER_EMAIL="' + email + '"',
  "DISPATCHER_HASH=" + salt.toString("hex") + ":" + hash.toString("hex"),
  "AUTH_SECRET=" + randomBytes(40).toString("hex"),
];
try {
  writeFileSync(path, lines.join("\n") + "\n", { flag: "wx", mode: 0o600 });
} catch (e) {
  if (e.code === "EEXIST") throw Error("apps/server/.env already exists. Nothing was overwritten.");
  throw e;
}
console.log("Save this dispatcher login in your password manager. The password is shown once.");
console.log("Email", email);
console.log("Password", password);
