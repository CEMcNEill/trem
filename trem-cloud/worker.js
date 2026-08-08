/* Trem Cloud v2 — multi-user
 *
 * Accounts:  POST /api/signup {email,password,invite?}     -> {token,email}
 *            POST /api/login  {email,password}             -> {token,email}
 *            GET  /api/me                                  -> {email,usedBytes,quota}
 *            POST /api/me/password {current,next}          -> {token}  (new sessions everywhere)
 *            DELETE /api/me {password}                     -> cascade-deletes account + videos
 * Videos:    GET  /api/videos                              -> own list
 *            POST /api/create {size,type,name,password?}   -> {id,uploadUrl,shareUrl}
 *            PUT  /api/upload/:id                          -> stores bytes
 *            DELETE /api/video/:id                         -> owner delete
 * Viewing:   GET  /v/:id            share page (password gate if protected)
 *            POST /api/unlock/:id   {password} -> {token}
 *            GET  /api/file/:id     bytes, Range supported (?t=token if protected)
 * Admin:     GET    /api/admin/users        (X-Admin-Secret) -> metadata only, never video ids/links
 *            DELETE /api/admin/user/:uid    (X-Admin-Secret) -> blind cascade delete
 *
 * Google SSO: GET /auth/google/start?h=<handoff>&invite=   -> 302 to Google
 *              GET /auth/google/callback                     -> creates/links account, parks session
 *              GET /auth/google/poll?h=<handoff>             -> {token,email} once, then gone
 *              GET /api/config                               -> {googleSSO, inviteRequired}
 *
 * Bindings: TREM_BUCKET (R2), TREM_KV (KV)
 * Secrets:  ADMIN_SECRET, TOKEN_SECRET, GOOGLE_CLIENT_SECRET (if SSO)
 * Vars:     MAX_BYTES (per video, default 500MB), USER_QUOTA_BYTES (default 5GB),
 *           INVITE_CODE (optional — if set, required at signup, Google included),
 *           GOOGLE_CLIENT_ID (if SSO)
 */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,PUT,POST,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Authorization,Content-Type,X-Admin-Secret",
  "Access-Control-Max-Age": "86400",
};
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...CORS, ...extra } });
const err = (status, message) => json({ error: message }, status);

const te = new TextEncoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64url = (buf) => b64(buf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const randomId = (bytes = 16) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));
const sha256hex = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(s)))]
  .map((b) => b.toString(16).padStart(2, "0")).join("");

async function pbkdf2(password, salt, iterations = 100000) {
  const key = await crypto.subtle.importKey("raw", te.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return b64(bits);
}
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, te.encode(msg)));
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

/* ---------- sessions (stateless, revocable via tokenVer) ---------- */
async function makeSession(env, uid, tokenVer, ttlSec = 60 * 60 * 24 * 30) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const sig = await hmac(env.TOKEN_SECRET, `s.${uid}.${exp}.${tokenVer}`);
  return `${uid}.${exp}.${sig}`;
}
async function requireUser(req, env) {
  const m = (req.headers.get("Authorization") || "").match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const parts = m[1].split(".");
  if (parts.length !== 3) return null;
  const [uid, expStr, sig] = parts;
  const exp = parseInt(expStr, 10);
  if (!exp || exp < Date.now() / 1000) return null;
  const rec = await env.TREM_KV.get(`user:${uid}`);
  if (!rec) return null;
  const user = JSON.parse(rec);
  const expect = await hmac(env.TOKEN_SECRET, `s.${uid}.${exp}.${user.tokenVer}`);
  if (!safeEqual(sig, expect)) return null;
  return { uid, user };
}

/* ---------- playback tokens for password-protected videos ---------- */
async function makePlayToken(env, id, ttlSec = 21600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  return `${exp}.${await hmac(env.TOKEN_SECRET, `p.${id}.${exp}`)}`;
}
async function checkPlayToken(env, id, token) {
  if (!token) return false;
  const [expStr, sig] = token.split(".");
  const exp = parseInt(expStr, 10);
  if (!exp || exp < Date.now() / 1000) return false;
  return safeEqual(sig || "", await hmac(env.TOKEN_SECRET, `p.${id}.${exp}`));
}

/* ---------- coarse fixed-window rate limiting (KV; approximate) ---------- */
async function rateLimit(env, bucket, ip, limit, windowSec) {
  const key = `rl:${bucket}:${ip}`;
  const cur = parseInt((await env.TREM_KV.get(key)) || "0", 10);
  if (cur >= limit) return false;
  await env.TREM_KV.put(key, String(cur + 1), { expirationTtl: Math.max(windowSec, 60) });
  return true;
}

/* ---------- blind cascade delete of one user's account + videos ---------- */
async function deleteAccount(env, uid, user) {
  let cursor;
  do {
    const page = await env.TREM_KV.list({ prefix: `uvid:${uid}:`, cursor });
    for (const k of page.keys) {
      const vid = k.name.slice(`uvid:${uid}:`.length);
      await env.TREM_BUCKET.delete(`videos/${vid}`);
      await env.TREM_KV.delete(`video:${vid}`);
      await env.TREM_KV.delete(k.name);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  await env.TREM_KV.delete(`email:${user.email.toLowerCase()}`);
  if (user.googleSub) await env.TREM_KV.delete(`gsub:${user.googleSub}`);
  await env.TREM_KV.delete(`user:${uid}`);
}

const esc = (s) => String(s || "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function sharePage(id, meta) {
  const gated = !!meta.pwHash;
  const title = esc(meta.name || "Trem recording");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} \u00B7 Trem</title>
<style>
  :root{ --paper:#E3D4B4; --card:#EADEC4; --frame:#7A5E3A; --frame-d:#5E482C; --frame-l:#9C7A48;
         --ink:#43372A; --muted:#8A7857; --rust:#B0623C; }
  *{ box-sizing:border-box; } html,body{ margin:0; min-height:100%; }
  body{ background:var(--paper); color:var(--ink); display:flex; align-items:center; justify-content:center;
        padding:24px; font-family:"Iowan Old Style",Georgia,serif; }
  .card{ width:100%; max-width:860px; background:var(--card); border:1px solid rgba(94,72,44,.35);
         border-radius:18px; padding:18px; box-shadow:0 30px 60px -28px rgba(56,42,27,.5); }
  h1{ font-size:20px; font-weight:600; margin:2px 6px 14px; }
  video{ width:100%; border-radius:10px; background:#000; border:4px solid #F2EAD2;
         outline:1px solid rgba(94,72,44,.4); display:block; }
  .gate{ text-align:center; padding:56px 16px; }
  .gate p{ color:var(--muted); margin:0 0 16px; }
  input[type=password]{ font:inherit; padding:10px 14px; border-radius:9px; border:1.5px solid var(--frame-l);
         background:#F2EAD2; color:var(--ink); width:min(280px, 80%); }
  button{ font:inherit; font-weight:600; color:#f3e9d2; background:linear-gradient(180deg,var(--frame-l),var(--frame));
         border:none; border-bottom:3px solid var(--frame-d); border-radius:10px; padding:10px 18px;
         cursor:pointer; margin-left:8px; }
  .bad{ color:var(--rust); min-height:20px; margin-top:12px; }
  footer{ text-align:center; color:var(--muted); font-size:12px; margin-top:12px; }
</style></head><body>
<div class="card">
  <h1>${title}</h1>
  <div id="stage">${gated ? `
    <div class="gate">
      <p>This recording is password protected.</p>
      <form id="f"><input id="pw" type="password" placeholder="Password" autofocus>
      <button>Watch</button></form>
      <div class="bad" id="bad"></div>
    </div>` : `
    <video controls playsinline src="/api/file/${id}"></video>`}
  </div>
  <footer>shared with Trem</footer>
</div>
${gated ? `<script>
  document.getElementById("f").addEventListener("submit", async (e) => {
    e.preventDefault();
    const bad = document.getElementById("bad"); bad.textContent = "";
    try {
      const r = await fetch("/api/unlock/${id}", { method:"POST",
        headers:{ "Content-Type":"application/json" },
        body: JSON.stringify({ password: document.getElementById("pw").value }) });
      if (!r.ok) { bad.textContent = r.status === 401 ? "Wrong password." : "Something went wrong."; return; }
      const { token } = await r.json();
      document.getElementById("stage").innerHTML =
        '<video controls playsinline autoplay src="/api/file/${id}?t=' + encodeURIComponent(token) + '"></video>';
    } catch { bad.textContent = "Network error."; }
  });
<\/script>` : ""}
</body></html>`;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    const ip = req.headers.get("CF-Connecting-IP") || "local";
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

    try {
      /* ================= config ================= */
      if (path === "/api/config" && req.method === "GET") {
        return json({
          googleSSO: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
          tailscale: env.TRUST_TAILSCALE === "1" || env.TRUST_TAILSCALE === "true",
          inviteRequired: !!env.INVITE_CODE,
        });
      }

      /* ================= Tailscale identity login =================
         Only meaningful behind `tailscale serve`, which injects verified
         Tailscale-User-* headers for tailnet traffic. Opt-in via
         TRUST_TAILSCALE=1 and NEVER expose the port directly when on. */
      if (path === "/api/tailscale-login" && req.method === "POST") {
        if (!(env.TRUST_TAILSCALE === "1" || env.TRUST_TAILSCALE === "true"))
          return err(501, "Tailscale sign-in is not enabled on this server");
        const login = (req.headers.get("Tailscale-User-Login") || "").trim().toLowerCase();
        if (!login) return err(401, "no Tailscale identity on this request \u2014 are you connecting through the tailnet?");
        const em = login.includes("@") ? login : login + "@tailscale";
        let uid = await env.TREM_KV.get(`email:${em}`);
        let user;
        if (uid) {
          user = JSON.parse(await env.TREM_KV.get(`user:${uid}`));
          if (!user.tailscale) { user.tailscale = true; await env.TREM_KV.put(`user:${uid}`, JSON.stringify(user)); }
        } else {
          uid = randomId(12);
          user = { email: em, pwSalt: null, pwHash: null, tailscale: true,
                   created: Date.now(), usedBytes: 0, tokenVer: 1 };
          await env.TREM_KV.put(`user:${uid}`, JSON.stringify(user));
          await env.TREM_KV.put(`email:${em}`, uid);
        }
        return json({ token: await makeSession(env, uid, user.tokenVer), email: em });
      }

      /* ================= Google SSO ================= */
      const GAUTH = env.GOOGLE_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth";
      const GTOKEN = env.GOOGLE_TOKEN_URL || "https://oauth2.googleapis.com/token";

      if (path === "/auth/google/start" && req.method === "GET") {
        if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return err(501, "Google sign-in is not configured on this server");
        const h = url.searchParams.get("h") || "";
        if (!/^[\w-]{16,64}$/.test(h)) return err(400, "bad handoff id");
        const invite = url.searchParams.get("invite") || "";
        const payload = b64url(te.encode(JSON.stringify({ h, invite })));
        const state = payload + "." + (await hmac(env.TOKEN_SECRET, "g." + payload));
        const q = new URLSearchParams({
          client_id: env.GOOGLE_CLIENT_ID,
          redirect_uri: `${url.origin}/auth/google/callback`,
          response_type: "code",
          scope: "openid email",
          state,
          prompt: "select_account",
        });
        return Response.redirect(`${GAUTH}?${q}`, 302);
      }

      if (path === "/auth/google/callback" && req.method === "GET") {
        const done = (title, body) => new Response(
          `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#E3D4B4;color:#43372A;font-family:Georgia,serif;text-align:center;padding:24px">
<div><h1 style="font-size:22px">${esc(title)}</h1><p style="color:#8A7857">${esc(body)}</p></div>
<script>setTimeout(()=>{try{window.close()}catch(e){}},1200)<\/script></body>`,
          { headers: { "Content-Type": "text/html; charset=utf-8" } });
        const state = url.searchParams.get("state") || "";
        const code = url.searchParams.get("code") || "";
        const [payload, sig] = state.split(".");
        if (!payload || !sig || !safeEqual(sig, await hmac(env.TOKEN_SECRET, "g." + payload)))
          return done("Sign-in failed", "The sign-in link was invalid or expired. Close this window and try again.");
        let st;
        try { st = JSON.parse(new TextDecoder().decode(fromB64(payload.replace(/-/g, "+").replace(/_/g, "/")))); }
        catch { return done("Sign-in failed", "Bad state. Close this window and try again."); }
        if (!code) return done("Sign-in cancelled", "You can close this window.");
        const tr = await fetch(GTOKEN, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
            redirect_uri: `${url.origin}/auth/google/callback`, grant_type: "authorization_code",
          }),
        });
        const tok = await tr.json().catch(() => ({}));
        if (!tr.ok || !tok.id_token) return done("Sign-in failed", "Google did not confirm the sign-in. Close this window and try again.");
        let claims;
        try {
          const p = tok.id_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
          claims = JSON.parse(new TextDecoder().decode(fromB64(p)));
        } catch { return done("Sign-in failed", "Could not read the Google response."); }
        if (claims.aud !== env.GOOGLE_CLIENT_ID || !/accounts\.google\.com$/.test(String(claims.iss || "").replace(/^https:\/\//, "")))
          return done("Sign-in failed", "The Google response was not for this app.");
        if (!claims.email || claims.email_verified === false)
          return done("Sign-in failed", "Your Google account has no verified email.");
        const em = String(claims.email).toLowerCase();
        // find by google sub, then by email; otherwise create
        let uid = await env.TREM_KV.get(`gsub:${claims.sub}`);
        if (!uid) uid = await env.TREM_KV.get(`email:${em}`);
        let user;
        if (uid) {
          user = JSON.parse(await env.TREM_KV.get(`user:${uid}`));
          if (!user.googleSub) { user.googleSub = claims.sub; await env.TREM_KV.put(`user:${uid}`, JSON.stringify(user)); }
          await env.TREM_KV.put(`gsub:${claims.sub}`, uid);
        } else {
          if (env.INVITE_CODE && st.invite !== env.INVITE_CODE)
            return done("Invite required", "This server needs an invite code for new accounts. Enter it in Trem and try Google again.");
          uid = randomId(12);
          user = { email: em, pwSalt: null, pwHash: null, googleSub: claims.sub,
                   created: Date.now(), usedBytes: 0, tokenVer: 1 };
          await env.TREM_KV.put(`user:${uid}`, JSON.stringify(user));
          await env.TREM_KV.put(`email:${em}`, uid);
          await env.TREM_KV.put(`gsub:${claims.sub}`, uid);
        }
        const session = await makeSession(env, uid, user.tokenVer);
        await env.TREM_KV.put(`handoff:${st.h}`, JSON.stringify({ token: session, email: em }), { expirationTtl: 120 });
        return done("Signed in", "You can close this window and return to Trem.");
      }

      if (path === "/auth/google/poll" && req.method === "GET") {
        const h = url.searchParams.get("h") || "";
        const rec = await env.TREM_KV.get(`handoff:${h}`);
        if (!rec) return json({ pending: true });
        await env.TREM_KV.delete(`handoff:${h}`);   // single read
        return json(JSON.parse(rec));
      }

      /* ================= accounts ================= */
      if (path === "/api/signup" && req.method === "POST") {
        if (!(await rateLimit(env, "signup", ip, 5, 3600))) return err(429, "too many signups, try later");
        const { email = "", password = "", invite = "" } = await req.json().catch(() => ({}));
        if (env.INVITE_CODE && invite !== env.INVITE_CODE) return err(403, "an invite code is required");
        const em = String(email).trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return err(400, "enter a valid email");
        if (String(password).length < 8) return err(400, "password must be at least 8 characters");
        if (await env.TREM_KV.get(`email:${em}`)) return err(409, "account already exists — sign in instead");
        const uid = randomId(12);
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const user = {
          email: em, pwSalt: b64(salt), pwHash: await pbkdf2(String(password), salt),
          created: Date.now(), usedBytes: 0, tokenVer: 1,
        };
        await env.TREM_KV.put(`user:${uid}`, JSON.stringify(user));
        await env.TREM_KV.put(`email:${em}`, uid);
        return json({ token: await makeSession(env, uid, 1), email: em });
      }

      if (path === "/api/login" && req.method === "POST") {
        if (!(await rateLimit(env, "login", ip, 20, 600))) return err(429, "too many attempts, try later");
        const { email = "", password = "" } = await req.json().catch(() => ({}));
        const uid = await env.TREM_KV.get(`email:${String(email).trim().toLowerCase()}`);
        if (!uid) return err(401, "wrong email or password");
        const user = JSON.parse(await env.TREM_KV.get(`user:${uid}`));
        if (!user.pwHash) return err(401, user.tailscale ? "this account signs in with Tailscale" : "this account signs in with Google");
        const hash = await pbkdf2(String(password), fromB64(user.pwSalt));
        if (!safeEqual(hash, user.pwHash)) return err(401, "wrong email or password");
        return json({ token: await makeSession(env, uid, user.tokenVer), email: user.email });
      }

      if (path === "/api/me" && req.method === "GET") {
        const s = await requireUser(req, env);
        if (!s) return err(401, "not signed in");
        return json({ email: s.user.email, usedBytes: s.user.usedBytes || 0,
                      hasPassword: !!s.user.pwHash, google: !!s.user.googleSub,
                      quota: Number(env.USER_QUOTA_BYTES || 5368709120) });
      }

      if (path === "/api/me/password" && req.method === "POST") {
        const s = await requireUser(req, env);
        if (!s) return err(401, "not signed in");
        const { current = "", next = "" } = await req.json().catch(() => ({}));
        if (s.user.pwHash) {
          const hash = await pbkdf2(String(current), fromB64(s.user.pwSalt));
          if (!safeEqual(hash, s.user.pwHash)) return err(401, "current password is wrong");
        }
        if (String(next).length < 8) return err(400, "new password must be at least 8 characters");
        const salt = crypto.getRandomValues(new Uint8Array(16));
        s.user.pwSalt = b64(salt);
        s.user.pwHash = await pbkdf2(String(next), salt);
        s.user.tokenVer = (s.user.tokenVer || 1) + 1;      // invalidates every existing session
        await env.TREM_KV.put(`user:${s.uid}`, JSON.stringify(s.user));
        return json({ token: await makeSession(env, s.uid, s.user.tokenVer) });
      }

      if (path === "/api/me" && req.method === "DELETE") {
        const s = await requireUser(req, env);
        if (!s) return err(401, "not signed in");
        const { password = "", confirm = "" } = await req.json().catch(() => ({}));
        if (s.user.pwHash) {
          const hash = await pbkdf2(String(password), fromB64(s.user.pwSalt));
          if (!safeEqual(hash, s.user.pwHash)) return err(401, "password is wrong");
        } else if (String(confirm).trim().toLowerCase() !== s.user.email) {
          return err(401, "type your email exactly to confirm");
        }
        await deleteAccount(env, s.uid, s.user);
        return json({ ok: true, deleted: s.user.email });
      }

      /* ================= own videos ================= */
      if (path === "/api/videos" && req.method === "GET") {
        const s = await requireUser(req, env);
        if (!s) return err(401, "not signed in");
        const out = [];
        let cursor;
        do {
          const page = await env.TREM_KV.list({ prefix: `uvid:${s.uid}:`, cursor });
          for (const k of page.keys) {
            const vid = k.name.slice(`uvid:${s.uid}:`.length);
            const rec = await env.TREM_KV.get(`video:${vid}`);
            if (!rec) continue;
            const m = JSON.parse(rec);
            out.push({ id: vid, name: m.name, size: m.size, created: m.created,
                       uploaded: !!m.uploaded, protected: !!m.pwHash,
                       shareUrl: `${url.origin}/v/${vid}` });
          }
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor);
        out.sort((a, b) => b.created - a.created);
        return json({ videos: out });
      }

      if (path === "/api/create" && req.method === "POST") {
        const s = await requireUser(req, env);
        if (!s) return err(401, "not signed in");
        if (!(await rateLimit(env, "create", ip, 60, 3600))) return err(429, "slow down a little");
        const body = await req.json().catch(() => ({}));
        const size = Number(body.size || 0);
        const max = Number(env.MAX_BYTES || 524288000);
        if (!size || size > max) return err(413, `size must be 1..${max} bytes`);
        const quota = Number(env.USER_QUOTA_BYTES || 5368709120);
        if ((s.user.usedBytes || 0) + size > quota) return err(413, "storage quota exceeded — delete some recordings first");
        const id = randomId(16);
        const meta = {
          owner: s.uid,
          name: String(body.name || "Trem recording").slice(0, 120),
          type: /^video\/(webm|mp4)/.test(body.type || "") ? body.type : "video/webm",
          size, uploaded: false, created: Date.now(),
        };
        if (body.password) {
          const salt = crypto.getRandomValues(new Uint8Array(16));
          meta.pwSalt = b64(salt);
          meta.pwHash = await pbkdf2(String(body.password), salt);
        }
        await env.TREM_KV.put(`video:${id}`, JSON.stringify(meta));
        await env.TREM_KV.put(`uvid:${s.uid}:${id}`, "1");
        return json({ id, shareUrl: `${url.origin}/v/${id}`, uploadUrl: `${url.origin}/api/upload/${id}` });
      }

      const up = path.match(/^\/api\/upload\/([\w-]+)$/);
      if (up && req.method === "PUT") {
        const s = await requireUser(req, env);
        if (!s) return err(401, "not signed in");
        const id = up[1];
        const rec = await env.TREM_KV.get(`video:${id}`);
        if (!rec) return err(404, "unknown video id");
        const meta = JSON.parse(rec);
        if (meta.owner !== s.uid) return err(403, "not your video");
        if (meta.uploaded) return err(409, "already uploaded");
        const len = Number(req.headers.get("Content-Length") || 0);
        if (len > Number(env.MAX_BYTES || 524288000)) return err(413, "too large");
        await env.TREM_BUCKET.put(`videos/${id}`, req.body, { httpMetadata: { contentType: meta.type } });
        meta.uploaded = true;
        await env.TREM_KV.put(`video:${id}`, JSON.stringify(meta));
        s.user.usedBytes = (s.user.usedBytes || 0) + meta.size;
        await env.TREM_KV.put(`user:${s.uid}`, JSON.stringify(s.user));
        return json({ ok: true, shareUrl: `${url.origin}/v/${id}` });
      }

      const dv = path.match(/^\/api\/video\/([\w-]+)$/);
      if (dv && req.method === "DELETE") {
        const s = await requireUser(req, env);
        if (!s) return err(401, "not signed in");
        const rec = await env.TREM_KV.get(`video:${dv[1]}`);
        if (!rec) return err(404, "unknown video id");
        const meta = JSON.parse(rec);
        if (meta.owner !== s.uid) return err(403, "not your video");
        await env.TREM_BUCKET.delete(`videos/${dv[1]}`);
        await env.TREM_KV.delete(`video:${dv[1]}`);
        await env.TREM_KV.delete(`uvid:${s.uid}:${dv[1]}`);
        if (meta.uploaded) {
          s.user.usedBytes = Math.max(0, (s.user.usedBytes || 0) - meta.size);
          await env.TREM_KV.put(`user:${s.uid}`, JSON.stringify(s.user));
        }
        return json({ ok: true });
      }

      /* ================= public viewing ================= */
      const vp = path.match(/^\/v\/([\w-]+)$/);
      if (vp && req.method === "GET") {
        const rec = await env.TREM_KV.get(`video:${vp[1]}`);
        if (!rec) return new Response("Not found", { status: 404 });
        const meta = JSON.parse(rec);
        if (!meta.uploaded) return new Response("Not ready", { status: 404 });
        return new Response(sharePage(vp[1], meta), { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }

      const un = path.match(/^\/api\/unlock\/([\w-]+)$/);
      if (un && req.method === "POST") {
        if (!(await rateLimit(env, "unlock", ip, 30, 600))) return err(429, "too many attempts, try later");
        const rec = await env.TREM_KV.get(`video:${un[1]}`);
        if (!rec) return err(404, "unknown video id");
        const meta = JSON.parse(rec);
        if (!meta.pwHash) return json({ token: await makePlayToken(env, un[1]) });
        const { password = "" } = await req.json().catch(() => ({}));
        const hash = await pbkdf2(String(password), fromB64(meta.pwSalt));
        if (!safeEqual(hash, meta.pwHash)) return err(401, "wrong password");
        return json({ token: await makePlayToken(env, un[1]) });
      }

      const fp = path.match(/^\/api\/file\/([\w-]+)$/);
      if (fp && req.method === "GET") {
        const id = fp[1];
        const rec = await env.TREM_KV.get(`video:${id}`);
        if (!rec) return err(404, "unknown video id");
        const meta = JSON.parse(rec);
        if (meta.pwHash && !(await checkPlayToken(env, id, url.searchParams.get("t")))) return err(401, "locked");
        const range = req.headers.get("Range");
        let obj, status = 200;
        const headers = new Headers({ ...CORS, "Content-Type": meta.type, "Accept-Ranges": "bytes",
          "Cache-Control": meta.pwHash ? "private, no-store" : "public, max-age=3600" });
        if (range) {
          const m = range.match(/bytes=(\d*)-(\d*)/);
          const head = await env.TREM_BUCKET.head(`videos/${id}`);
          if (!head) return err(404, "file missing");
          const total = head.size;
          let start = m[1] ? parseInt(m[1], 10) : 0;
          let end = m[2] ? parseInt(m[2], 10) : total - 1;
          if (start >= total) return new Response(null, { status: 416, headers: { ...CORS, "Content-Range": `bytes */${total}` } });
          end = Math.min(end, total - 1);
          obj = await env.TREM_BUCKET.get(`videos/${id}`, { range: { offset: start, length: end - start + 1 } });
          status = 206;
          headers.set("Content-Range", `bytes ${start}-${end}/${total}`);
          headers.set("Content-Length", String(end - start + 1));
        } else {
          obj = await env.TREM_BUCKET.get(`videos/${id}`);
          if (obj) headers.set("Content-Length", String(obj.size));
        }
        if (!obj) return err(404, "file missing");
        return new Response(obj.body, { status, headers });
      }

      /* ================= admin (account metadata ONLY — no video access) ================= */
      if (path === "/api/admin/users" && req.method === "GET") {
        if ((req.headers.get("X-Admin-Secret") || "") !== env.ADMIN_SECRET) return err(403, "bad admin secret");
        const users = [];
        let cursor;
        do {
          const page = await env.TREM_KV.list({ prefix: "user:", cursor });
          for (const k of page.keys) {
            const u = JSON.parse(await env.TREM_KV.get(k.name));
            let count = 0, c2;
            do {
              const vids = await env.TREM_KV.list({ prefix: `uvid:${k.name.slice(5)}:`, cursor: c2 });
              count += vids.keys.length;
              c2 = vids.list_complete ? undefined : vids.cursor;
            } while (c2);
            users.push({ uid: k.name.slice(5), email: u.email, created: u.created,
                         videos: count, usedBytes: u.usedBytes || 0 });
          }
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor);
        return json({ users });
      }

      const au = path.match(/^\/api\/admin\/user\/([\w-]+)$/);
      if (au && req.method === "DELETE") {
        if ((req.headers.get("X-Admin-Secret") || "") !== env.ADMIN_SECRET) return err(403, "bad admin secret");
        const rec = await env.TREM_KV.get(`user:${au[1]}`);
        if (!rec) return err(404, "unknown user");
        const user = JSON.parse(rec);
        await deleteAccount(env, au[1], user);
        return json({ ok: true, deleted: user.email });
      }

      return err(404, "no such route");
    } catch (e) {
      return err(500, "server error: " + ((e && e.message) || "unknown"));
    }
  },
};
