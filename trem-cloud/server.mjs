#!/usr/bin/env node
/* Trem Cloud — self-hosted Node server
 * Wraps the same worker.js core used on Cloudflare with:
 *   - SQLite (node:sqlite, built in — zero npm deps) for metadata
 *   - the filesystem for video bytes (streamed both ways)
 *
 * Env:  PORT (8787)  DATA_DIR (./data)  ADMIN_SECRET  TOKEN_SECRET (auto-generated+persisted if unset)
 *       INVITE_CODE  GOOGLE_CLIENT_ID  GOOGLE_CLIENT_SECRET  TRUST_TAILSCALE=1
 *       MAX_BYTES (500MB)  USER_QUOTA_BYTES (5GB)
 *
 * Run:  node server.mjs          (Node >= 23; on Node 22 add --experimental-sqlite)
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import worker from "./worker.js";

const PORT = Number(process.env.PORT || 8787);
const DATA_DIR = path.resolve(process.env.DATA_DIR || "./data");
const VIDEO_DIR = path.join(DATA_DIR, "videos");
fs.mkdirSync(VIDEO_DIR, { recursive: true });

/* ---------- TOKEN_SECRET: use env, else generate once and persist ---------- */
let tokenSecret = process.env.TOKEN_SECRET;
const secretFile = path.join(DATA_DIR, ".token-secret");
if (!tokenSecret) {
  if (fs.existsSync(secretFile)) tokenSecret = fs.readFileSync(secretFile, "utf8").trim();
  else {
    tokenSecret = crypto.randomBytes(32).toString("base64url");
    fs.writeFileSync(secretFile, tokenSecret, { mode: 0o600 });
    console.log("generated TOKEN_SECRET ->", secretFile);
  }
}
if (!process.env.ADMIN_SECRET) {
  console.log("note: ADMIN_SECRET not set — admin routes are disabled");
}

/* ---------- KV on SQLite ---------- */
const db = new DatabaseSync(path.join(DATA_DIR, "trem.db"));
db.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER)`);
db.exec(`PRAGMA journal_mode = WAL`);
const q = {
  get: db.prepare(`SELECT v, exp FROM kv WHERE k = ?`),
  put: db.prepare(`INSERT INTO kv (k, v, exp) VALUES (?, ?, ?)
                   ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp`),
  del: db.prepare(`DELETE FROM kv WHERE k = ?`),
  list: db.prepare(`SELECT k FROM kv WHERE k >= ? AND k < ? ORDER BY k`),
  sweep: db.prepare(`DELETE FROM kv WHERE exp IS NOT NULL AND exp < ?`),
};
setInterval(() => { try { q.sweep.run(Date.now()); } catch {} }, 60_000).unref();

const TREM_KV = {
  async get(k) {
    const row = q.get.get(k);
    if (!row) return null;
    if (row.exp != null && row.exp < Date.now()) { q.del.run(k); return null; }
    return row.v;
  },
  async put(k, v, opts = {}) {
    const exp = opts.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : null;
    q.put.run(k, v, exp);
  },
  async delete(k) { q.del.run(k); },
  async list({ prefix = "", cursor } = {}) {
    const keys = q.list.all(prefix, prefix + "\uffff").map(r => ({ name: r.k }));
    return { keys, list_complete: true };
  },
};

/* ---------- R2 on the filesystem (streamed) ---------- */
const safeName = (key) => key.replace(/[^\w-]/g, "_");   // keys are "videos/<b64url id>"
const fileFor = (key) => path.join(VIDEO_DIR, safeName(key));

const TREM_BUCKET = {
  async put(key, body, opts = {}) {
    const file = fileFor(key);
    const tmp = file + ".part";
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmp, { mode: 0o600 });
      Readable.fromWeb(body).pipe(out).on("finish", resolve).on("error", reject);
    });
    fs.renameSync(tmp, file);
  },
  async head(key) {
    try { return { size: fs.statSync(fileFor(key)).size }; } catch { return null; }
  },
  async get(key, opts = {}) {
    const file = fileFor(key);
    let size;
    try { size = fs.statSync(file).size; } catch { return null; }
    let start = 0, end = size - 1;
    if (opts.range) { start = opts.range.offset; end = start + opts.range.length - 1; }
    const stream = Readable.toWeb(fs.createReadStream(file, { start, end }));
    return { size: end - start + 1, body: stream };
  },
  async delete(key) { try { fs.unlinkSync(fileFor(key)); } catch {} },
};

/* ---------- env for the core ---------- */
const env = {
  TREM_KV, TREM_BUCKET,
  TOKEN_SECRET: tokenSecret,
  ADMIN_SECRET: process.env.ADMIN_SECRET || crypto.randomBytes(32).toString("hex"), // unguessable if unset
  MAX_BYTES: process.env.MAX_BYTES || "524288000",
  USER_QUOTA_BYTES: process.env.USER_QUOTA_BYTES || "5368709120",
  INVITE_CODE: process.env.INVITE_CODE || "",
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || "",
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET || "",
  GOOGLE_AUTH_URL: process.env.GOOGLE_AUTH_URL || "",
  GOOGLE_TOKEN_URL: process.env.GOOGLE_TOKEN_URL || "",
  TRUST_TAILSCALE: process.env.TRUST_TAILSCALE || "",
};

/* ---------- Node http -> Web Request/Response ---------- */
const server = http.createServer(async (req, res) => {
  try {
    const proto = req.headers["x-forwarded-proto"] || "http";
    const host = req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`;
    const request = new Request(`${proto}://${host}${req.url}`, {
      method: req.method,
      headers: req.headers,
      body: ["GET", "HEAD", "OPTIONS"].includes(req.method) ? undefined : Readable.toWeb(req),
      duplex: "half",
    });
    const r = await worker.fetch(request, env);
    const headers = {};
    r.headers.forEach((v, k) => { headers[k] = v; });
    res.writeHead(r.status, headers);
    if (r.body) Readable.fromWeb(r.body).pipe(res);
    else res.end();
  } catch (e) {
    console.error("request error:", e);
    try { res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "server error" })); } catch {}
  }
});
server.listen(PORT, () => {
  console.log(`Trem Cloud listening on :${PORT}  (data: ${DATA_DIR})`);
  if (env.TRUST_TAILSCALE) console.log("Tailscale identity trust is ON — only expose this via `tailscale serve`");
});
process.on("unhandledRejection", (e) => console.error("unhandled:", e));
