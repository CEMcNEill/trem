// Runs worker.js on localhost with in-memory KV + R2 mocks
import http from "node:http";
import worker from "../worker.js";

const kvStore = new Map();
const r2Store = new Map();
const b64u = (s) => Buffer.from(s).toString("base64url");
const FAKE_SUB = "google-sub-1122334455";
const FAKE_EMAIL = "sso-user@gmail.com";

const env = {
  ADMIN_SECRET: "test-admin-secret",
  TOKEN_SECRET: "test-token-secret",
  GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "test-client-secret",
  GOOGLE_AUTH_URL: "http://localhost:8787/mock/google/auth",
  GOOGLE_TOKEN_URL: "http://localhost:8787/mock/google/token",
  MAX_BYTES: "524288000",
  TREM_KV: {
    async get(k){ return kvStore.has(k) ? kvStore.get(k) : null; },
    async put(k, v, opts){ kvStore.set(k, v); },
    async delete(k){ kvStore.delete(k); },
    async list({ prefix = "", cursor } = {}){
      const keys = [...kvStore.keys()].filter(k => k.startsWith(prefix)).sort().map(name => ({ name }));
      return { keys, list_complete: true };
    },
  },
  TREM_BUCKET: {
    async put(k, body, opts){
      const chunks = [];
      for await (const c of body) chunks.push(c);
      r2Store.set(k, { data: Buffer.concat(chunks), type: opts?.httpMetadata?.contentType });
    },
    async head(k){ const o = r2Store.get(k); return o ? { size: o.data.length } : null; },
    async get(k, opts){
      const o = r2Store.get(k); if (!o) return null;
      let d = o.data;
      if (opts?.range) d = d.subarray(opts.range.offset, opts.range.offset + opts.range.length);
      return { size: d.length, body: new Blob([d]).stream() };
    },
    async delete(k){ r2Store.delete(k); },
  },
};

http.createServer(async (req, res) => {
  // ---- mock Google endpoints ----
  const u = new URL(req.url, "http://localhost:8787");
  if (u.pathname === "/mock/google/auth"){
    const cb = u.searchParams.get("redirect_uri");
    const state = u.searchParams.get("state");
    res.writeHead(302, { Location: cb + "?code=mock-code-ok&state=" + encodeURIComponent(state) });
    res.end(); return;
  }
  if (u.pathname === "/mock/google/token"){
    const header = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = b64u(JSON.stringify({
      iss: "https://accounts.google.com", aud: "test-client-id.apps.googleusercontent.com",
      sub: FAKE_SUB, email: FAKE_EMAIL, email_verified: true, exp: Math.floor(Date.now()/1000) + 3600,
    }));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id_token: header + "." + payload + ".mocksig", access_token: "mock-at" }));
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const request = new Request(`http://localhost:8787${req.url}`, {
    method: req.method,
    headers: req.headers,
    body: ["GET", "HEAD", "OPTIONS"].includes(req.method) ? undefined : body,
    duplex: "half",
  });
  const r = await worker.fetch(request, env);
  res.writeHead(r.status, Object.fromEntries(r.headers));
  const buf = Buffer.from(await r.arrayBuffer());
  res.end(buf);
}).listen(8787, () => console.log("bridge up on :8787"));
