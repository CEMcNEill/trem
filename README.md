# Trem 🪷

*Named for the tremolo — the famous call of the loon on the logo.*

A cozy, self-contained screen recorder — plus an optional, self-hostable cloud
for sharing what you record.

Trem has two parts, and the first works entirely without the second:

| Part | What it is | Requirements |
|---|---|---|
| **`trem.html`** | The recorder. One HTML file, no install, no account, works offline. Records your screen + microphone + system audio to a local video file. | A desktop browser. That's it. |
| **`trem-cloud/`** | An optional backend you (or anyone) can deploy. Adds accounts, uploads, share links, viewer passwords, and a recordings manager to the same `trem.html`. | ~10 minutes and a place to run it (Cloudflare's free tier, any Docker host, or a machine on your tailnet). |

Design philosophy: the recorder must stay a single file you can email to a
coworker, and the cloud must be something *you* control — no vendor accounts
required, no analytics, no lock-in. The same backend code runs on Cloudflare
Workers or as a plain Node process on your own hardware.

---

## Part 1 — The recorder

### Quick start (30 seconds)

1. Download `trem.html`.
2. Double-click it (opens in your browser — Chrome or Edge recommended).
3. Press the big shutter button, choose what to share, wait for the 3-2-1
   countdown, talk.
4. Press stop → preview → **Save recording**.

Nothing leaves your machine unless you explicitly use the cloud features.

### Features

- **Screen + audio capture.** Records any screen, window, or browser tab.
  Microphone and system/tab audio are mixed into one track. Toggle either
  source off with the **Mic** / **System** buttons before recording.
- **Live level meters** for both audio sources, so you know you're actually
  being heard before you narrate five minutes into a dead mic.
- **3-second countdown** after you grant the screen share, with cues that
  work even when Chrome switches you to the tab being recorded: three soft
  audio ticks + a "go" chime through your speakers (never mixed into the
  recording), and the tab title itself counts `3… · Trem`, then shows
  `● Rec · Trem` for the whole take and `❚❚ Paused · Trem` while paused.
  Click the button again during the countdown to cancel.
- **Pause / resume**, elapsed timecode, spacebar to start/stop.
- **Local save.** Output is `.webm` (Chrome, Edge, Firefox) or `.mp4`
  (Safari), named `trem-<timestamp>.<ext>`. WebM plays in browsers, Slack,
  and Google Drive; convert if needed with
  `ffmpeg -i recording.webm recording.mp4`.
- **Floating controls window.** When recording starts, a small controller
  pops out (all browsers): timecode, live mic/system level bars, Pause, and
  Stop — park it next to whatever you're demoing. It also shows the
  countdown (with a Cancel button), closes itself when you stop, and stays
  in lockstep with the main tab. Two notes: if your browser blocks the
  popup, allow popups for the Trem page (recording works fine without it);
  and if you record the **entire monitor**, the controller window is on
  that monitor, so it appears in the take — tab and window captures don't
  include it.
- **Trem Cursor (bookmarklet).** A drag-to-your-bookmarks-bar chip lives
  above the ☁ panel. Click it once on any page you're demoing, then hold
  **Ctrl+Shift**: a soft spotlight ring follows your cursor and every click
  pulses a ripple — release to vanish, click the bookmark again to remove
  it. No extension, no permissions. Limits: it works on normal webpages
  only (not browser-internal pages, the built-in PDF viewer, or native
  apps), a few strict-CSP sites refuse bookmarklets, and after a full page
  navigation you click it again.
- **Guard rails:** the browser warns you before closing a tab mid-recording,
  and ending the share from the browser's own "Stop sharing" button stops
  the recording cleanly.

### Recorder requirements & notes

- **Best:** desktop Chrome or Edge — they support capturing **tab/system
  audio** (tick *"Share tab audio"* or *"Share system audio"* in the picker).
- **Works:** Firefox and Safari for screen + mic; system-audio capture is
  spotty or absent there.
- **Not supported:** mobile browsers (no screen-capture API).
- The file runs fully offline. When online it fetches two Google Fonts for
  the intended look; offline it falls back to system fonts. No other network
  requests exist until you use the cloud.

---

## Part 2 — Trem Cloud

### What it adds

Once someone deploys the backend and you sign in from `trem.html`:

- **Share to cloud**: upload a finished recording with a progress bar and get
  an unlisted link (`https://<server>/v/<128-bit-random-id>`) to copy.
- **Viewer passwords** (optional, per video): viewers hit a password gate;
  the password is never stored, only a salted PBKDF2 hash.
- **☁ My recordings**: list every upload with size/date/🔒, copy links,
  delete recordings, see storage usage against your quota.
- **Accounts**: email + password, **Sign in with Google**, or
  **Sign in with Tailscale** (see deployment options). Self-service account
  deletion removes every recording you own.
- **A blind admin**: the operator can list accounts and delete them, but the
  admin API has no route that returns video ids, links, or content.

### Using it (as a user)

1. In `trem.html`, click **☁ My recordings** (bottom of the card).
2. Enter the server URL your admin gave you
   (e.g. `https://trem-cloud.example.workers.dev`).
3. Sign in — email + password (**Create account**), **Continue with
   Google**, or **Continue with Tailscale**, depending on what the server
   has enabled. If the server requires an invite code, a field appears.
4. Record something. In the preview area, optionally type a viewer password,
   then **Share to cloud** → copy the link.
5. Manage everything from the ☁ panel: copy/delete recordings, **Sign out**,
   or **Delete account…** (confirms with your password — or by typing your
   email, for Google/Tailscale accounts that have no password).

Sessions last 30 days and are remembered in your browser's local storage.
Changing your password signs you out everywhere else.

---

## Deployment options

All options run the **same core** (`worker.js`). Pick one.

### Option A — Cloudflare Workers (managed; the cheap-at-scale option)

Good when you want zero servers and possibly many viewers: R2 storage has
**no egress fees**, so people watching videos costs you nothing in bandwidth.

**Requirements:** a free Cloudflare account, Node.js + npm locally.

```sh
npm i -g wrangler
wrangler login

# storage
wrangler r2 bucket create trem-videos
wrangler kv namespace create TREM_KV
#   -> copy the printed id into wrangler.toml (kv_namespaces -> id)

# secrets (any long random strings; `openssl rand -base64 32` works)
wrangler secret put ADMIN_SECRET
wrangler secret put TOKEN_SECRET

wrangler deploy
#   -> https://trem-cloud.<your-subdomain>.workers.dev
```

Verify: `curl https://<your-worker>/api/config` → `{"googleSSO":false,...}`.
That URL is what users paste into `trem.html`.

Free-tier fit: Workers 100k requests/day; R2 10 GB storage free, then
~$0.015/GB-month. A hundred 50 MB recordings ≈ **7¢/month**, watched as much
as you like.

### Option B — Docker on anything (the self-host option)

`server.mjs` wraps the same core in plain Node with **zero npm
dependencies**: metadata in SQLite (Node's built-in driver), video bytes on
the filesystem, everything under one `/data` directory. Backing up your
entire Trem Cloud = copying that folder.

**Requirements:** Docker (or bare Node ≥ 23; Node 22 works with
`node --experimental-sqlite server.mjs`).

```sh
# in trem-cloud/
echo "ADMIN_SECRET=$(openssl rand -hex 32)" > .env
docker compose up -d
curl localhost:8787/api/config      # -> it's alive
```

`TOKEN_SECRET` is auto-generated on first run and persisted in `/data`, so
sessions survive restarts. If `ADMIN_SECRET` is unset, admin routes are
effectively disabled (safe default) — set it when you want admin access.

For a **public** server you need TLS in front (required for `getDisplayMedia`
pages elsewhere isn't the issue — but Google SSO and general sanity want
HTTPS). One line of Caddy does it:

```sh
caddy reverse-proxy --from trem.example.com --to localhost:8787
```

### Option C — Fly.io

```sh
cd trem-cloud
fly launch --no-deploy            # uses the included fly.toml + Dockerfile
fly volumes create trem_data -s 10
fly secrets set ADMIN_SECRET=... TOKEN_SECRET=...
fly deploy                        # -> https://trem-cloud.fly.dev
```

The included `fly.toml` mounts the volume at `/data` and suspends the
machine when idle (cold-starts in ~a second on the next request).

### Option D — Railway

1. Push `trem-cloud/` to a repo; create a Railway service from it (the
   Dockerfile is auto-detected).
2. Add a **volume** mounted at `/data`.
3. Set `ADMIN_SECRET` in service variables; generate a domain.

### Option E — Render

Connect the repo — the included `render.yaml` blueprint configures the
Docker service and a 10 GB disk at `/data`. Note: persistent disks require a
paid plan on Render; the free tier's filesystem is ephemeral (you'd lose
videos on every deploy), so don't use free Render for this.

### Option F — Hetzner / any VPS / a machine in your closet

Same as Option B: `docker compose up -d`, then either Caddy/nginx for public
TLS, or skip public exposure entirely with Tailscale:

### Option G — Tailscale (private cloud + passwordless sign-in)

Run the container on any machine in your tailnet and **don't publish the
port publicly**. Then:

```sh
tailscale serve --bg 8787
# -> https://<machine>.<tailnet>.ts.net   (automatic TLS certificates)
```

Only tailnet members can reach it. Optionally set `TRUST_TAILSCALE=1` in the
container's environment to enable **Continue with Tailscale** in
`trem.html`: `tailscale serve` injects a cryptographically verified
`Tailscale-User-Login` header on tailnet traffic, and the server turns that
identity into an account. No passwords, no OAuth console, one click.

**The one rule:** only set `TRUST_TAILSCALE=1` when the port is reachable
*exclusively* through `tailscale serve`. If the port is also exposed
directly, anyone can forge that header. (Compose file note: remove the
`ports:` mapping in that setup.)

---

## Google SSO setup (optional, any deployment)

**Requirements:** a Google Cloud project (free).

1. [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials)
   → **Create credentials → OAuth client ID → Web application**.
2. Under **Authorized redirect URIs**, add exactly:
   `https://<your-server>/auth/google/callback`
   (No "JavaScript origins" needed — the server performs the whole OAuth
   exchange; this is also why it works from a local `file://` page.)
3. Configure the server:
   - Cloudflare: `GOOGLE_CLIENT_ID` in `wrangler.toml` `[vars]`,
     `wrangler secret put GOOGLE_CLIENT_SECRET`, redeploy.
   - Docker: set both as environment variables, restart.
4. Verify: `/api/config` now reports `"googleSSO": true`, and `trem.html`
   shows **Continue with Google** automatically.

Until you *publish* the OAuth consent screen, Google only allows sign-ins
from test users you list — fine for a small crew, one click to lift later.

Account model: Google sign-in with an email that already has a password
account **links** to it (both methods work afterward, keyed to Google's
stable `sub`). A brand-new email creates a passwordless account; such
accounts can add a password later (`POST /api/me/password` with empty
`current`), and destructive confirmations ask you to type your email.

---

## Admin guide

Admins hold `ADMIN_SECRET`. Two capabilities, on purpose no more:

```sh
# list accounts — metadata only
curl https://<server>/api/admin/users -H "X-Admin-Secret: $ADMIN_SECRET"
#   [{ uid, email, created, videos: <count>, usedBytes }, ...]

# delete an account and everything it owns
curl -X DELETE https://<server>/api/admin/user/<uid> \
     -H "X-Admin-Secret: $ADMIN_SECRET"
```

What the admin **cannot** do through the API: list, watch, download, or link
to anyone's videos. Deletion cascades blindly through index keys. See the
security section for the honest limits of that promise.

---

## Configuration reference

| Variable | Default | Meaning |
|---|---|---|
| `ADMIN_SECRET` | *(unset = admin disabled)* | Grants the two admin routes. |
| `TOKEN_SECRET` | auto-generated (self-host) | Signs sessions & playback tokens. Changing it signs everyone out. |
| `INVITE_CODE` | *(unset = open signup)* | Required at signup (email **and** Google). Tailscale identities skip it — tailnet membership is the gate. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | *(unset = SSO off)* | Enables Google sign-in. |
| `TRUST_TAILSCALE` | *(unset = off)* | `1` trusts `Tailscale-User-Login` headers. **Only behind `tailscale serve`.** |
| `MAX_BYTES` | `524288000` (500 MB) | Per-video size cap. |
| `USER_QUOTA_BYTES` | `5368709120` (5 GB) | Per-user storage quota. |
| `PORT` / `DATA_DIR` | `8787` / `/data` | Self-host only. |

---

## Security model & considerations

**Passwords & sessions.** Account and viewer passwords are salted
PBKDF2-SHA256 (100k iterations); plaintext is never stored or logged.
Sessions are 30-day HMAC tokens carrying a per-user version — changing your
password (or deleting the account) bumps the version and instantly
invalidates every session. Password-protected videos issue 6-hour playback
tokens after a correct guess and are served `Cache-Control: no-store`.

**Rate limits** (per IP, coarse fixed windows): signup 5/hour, login
20/10 min, video-password guesses 30/10 min, video creation 60/hour. These
stop scripts, not nation-states; add `INVITE_CODE` to close signup entirely.

**Unlisted links.** Share ids are 128-bit random — unguessable and
unenumerable, Loom-style. Anyone with a link to an *unprotected* video can
watch it; use viewer passwords when that matters.

**Admin blindness — and its honest limit.** The admin *API* cannot reach
video content or links, by construction. But whoever operates the
infrastructure (the Cloudflare dashboard, or the box holding `/data`) can
read stored bytes directly — that's inherent to any server-side host,
including Loom. If you ever need the server itself to be unable to read
recordings, that's a client-side encryption feature with real costs (no
streaming/scrubbing, heavier share pages); it isn't built.

**CORS is `*` on purpose.** The recorder runs from `file://`, whose origin
is `null`, so origin-based restrictions are meaningless here.
Authentication is the bearer session on every request, never the origin.
No cookies are used, so `*` doesn't leak ambient credentials.

**Tailscale header trust.** `TRUST_TAILSCALE=1` means "believe the
`Tailscale-User-Login` header." That is exactly as safe as your guarantee
that only `tailscale serve` can reach the port — behind it, the header is
verified by Tailscale; exposed directly, it's attacker-controlled. Never
combine the flag with a published port.

**Client-side storage.** `trem.html` keeps your server URL and session
token in the browser's localStorage on your machine. Anyone with access to
your browser profile can use your session — same trust model as staying
signed in to any site. Sign out on shared machines.

**No email verification.** Emails are login identifiers only; nothing is
ever sent. Someone can register an address they don't own — accounts hold
only what that person uploads, so the impact is squatting an address, not
accessing anyone's data. The invite code is the mitigation if it bothers you.

**Uploads.** Size caps, per-user quotas, and content-type enforcement
(`video/webm|mp4` only) are applied server-side.

**Backups (self-host).** Everything is `/data`: `trem.db` (SQLite, WAL
mode) + `videos/`. Snapshot the directory; restoring it restores accounts,
sessions and videos. On Cloudflare, KV + R2 are managed/durable.

---

## Limits & known behaviors

- **Recording format** follows the browser: WebM (VP9/VP8+Opus) on
  Chrome/Edge/Firefox, MP4 on Safari. Saved filenames get the right
  extension automatically.
- **Old iPhones** may not play WebM shared links in-browser; there's no
  server-side transcoding (deliberately — it's a whole pipeline). Viewers
  can always download the file.
- **System audio capture** is a Chrome/Edge feature; remember to tick
  *Share tab audio* in the picker — Trem warns you when no system audio
  arrived.
- **Approximate rate limiting**: counters use eventually-consistent storage;
  precise enforcement was traded for zero dependencies.
- **One upload per recording**: re-sharing the same take creates a new id.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Recorder button does nothing / capture error | Open `trem.html` directly in its own tab (some embedded contexts block screen capture). Use desktop Chrome/Edge/Firefox. |
| No system audio in the recording | Re-record and tick **Share tab audio** / **Share system audio** in Chrome's picker. Firefox/Safari largely can't capture it. |
| `Continue with Google` missing | The server hasn't set both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`; check `/api/config`. |
| Google popup ends in an error page | Redirect URI in Google Console must be exactly `https://<server>/auth/google/callback`; consent screen in testing mode only admits listed test users. |
| `Continue with Tailscale` says "no Tailscale identity" | You're not reaching the server through `tailscale serve` (direct port hits have no identity header). |
| Self-host fails on startup with a SQLite error | Node < 23: run `node --experimental-sqlite server.mjs`, or use the Docker image (Node 24). |
| `429 too many …` during testing | You hit a rate limit window; wait it out (signup: 1 h) or use a fresh data dir/KV in dev. |
| Sessions died after a redeploy (self-host) | `/data` wasn't persisted (no volume), so the auto-generated `TOKEN_SECRET` rotated. Mount a volume, or pin `TOKEN_SECRET` explicitly. |

---

## Files in this project

```
trem.html                  the recorder (also the cloud client)
trem-cloud/
  worker.js                the backend core — runs unmodified on every option
  server.mjs               Node adapter: SQLite + filesystem (self-host)
  Dockerfile               node:24-slim, no build step, no dependencies
  docker-compose.yml       volume at ./data, env pass-through
  fly.toml                 Fly.io app config (volume at /data)
  render.yaml              Render blueprint (paid disk required)
  wrangler.toml            Cloudflare Workers config (KV + R2 bindings)
```
