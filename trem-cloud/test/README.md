# Tests

- `bridge.mjs` — runs the unmodified worker core on localhost with in-memory
  KV/R2 mocks (plus mocked Google OAuth endpoints):
  `node test/bridge.mjs` from `trem-cloud/`, then run `test/apitest.sh`.
- `apitest.sh` — full multi-user API battery: signup validation, cross-user
  authorization, session revocation, admin blindness, cascade deletes,
  rate limits. Expects the bridge (or a real server with matching secrets)
  on :8787. Note it deliberately exhausts the signup rate limit at the end.
- `persist-test.sh` — self-host persistence: boots `server.mjs` with a fresh
  data dir, creates state, kills and restarts the process, verifies sessions,
  login, byte-exact video content, Range requests, and share pages survive.
