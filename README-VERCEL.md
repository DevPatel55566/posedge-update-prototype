# PosEdge Update Manager on Vercel

Same conversion pattern as BundlBox (`~/workspace/bundlbox-vercel/README-VERCEL.md`):
the app runs as serverless functions, so anything that needed a long-lived
server had to change. `server/server.js` (Render / local) is untouched —
this deployment lives in `api/index.js` plus the static `dashboard/`.

## Deploy

Import `DevPatel55566/posedge-update-prototype` in Vercel. No build command,
no framework preset (Vercel detects the Node `api/` function; root
`package.json` installs `express` for it).

`vercel.json` only routes requests — it does NOT rewrite everything to
`/api/index.js` (that was the BundlBox 404 mistake):
- `/api/*` → the serverless function `api/index.js`
- `/`, `/nas.html`, `/settings.html`, `/app.js`, `/nas.js`, `/styles.css`
  → the matching file in `dashboard/`

## Env vars to set in Vercel (names only — never commit values)

- `AGENT_TOKEN` — must match `agentToken` in every agent's `config.json`.
  Without it, agent endpoints accept requests unauthenticated (the old
  WebSocket server never actually checked the token either).
- `NAS_WEBDAV_URL` — e.g. the WebDAV URL of the Synology NAS.
- `NAS_WEBDAV_USER` — NAS WebDAV username.
- `NAS_WEBDAV_PASS` — NAS WebDAV password.
- `NAS_REMOTE_PATH` — folder inside the NAS remote, default `XTREME POS DATA`.

No credential is hardcoded in the Vercel code path. The old Render server
auto-created an `rclone.conf` with a credential baked into `server.js`;
that credential was deliberately NOT copied — `api/index.js` builds its
`rclone.conf` at runtime in `/tmp` from the env vars above, and only there.

## Agent config change (every Windows POS)

The agent no longer uses WebSockets. Replace `agent/agent.js` with the new
polling version in this repo (the old one is kept as
`agent/agent-ws-legacy.js` for the Render server), then edit `config.json`:

```json
{
  "serverUrl": "https://<your-vercel-url>",
  "agentToken": "<same value as AGENT_TOKEN in Vercel>",
  "dataPath": "C:\\Posedge\\Data",
  "pollIntervalMs": 30000,
  "commandPollMs": 10000
}
```

- `serverUrl` is now an **HTTPS** base URL, not `ws://...`.
- The agent POSTs its state to `/api/agent-state` every 30s and GETs
  `/api/agent-commands/<id>` every 10s to pick up a queued backup.
- The agent now saves a stable id in `agent-id.txt` (new file, gitignored)
  so the dashboard keeps the same row after a restart.
- Backup behaviour is unchanged: `backupEngine.js`, the 24-hour schedule,
  `folderName.txt` and `backup_state.json` work exactly as before.
- `agent/package.json` no longer needs the `ws` dependency
  (`npm install` installs nothing). The legacy WS agent still needs it.

## Dashboard — unchanged

`dashboard/app.js` still polls `GET /api/status` every 5s and POSTs
`/api/run-backup {agentId, folderName}`. `run-backup` now queues the
command and returns `{success: true, queued: true}` when the agent was
seen in the last 2 minutes, or `400 {error: "Agent is offline"}` as before.
The agent picks the queued command up within ~10s.

## Known Vercel limits (by design, not bugs)

- **No persistent WebSocket.** Agent communication is HTTP polling
  (state every 30s, commands every 10s). A backup triggered from the
  dashboard can take up to ~10s to reach the agent.
- **Agent state is ephemeral.** Agents and queued commands live in memory
  and reset on cold start / redeploy — same caveat as BundlBox's SQLite.
  Agents re-register within 30s, so the dashboard refills itself, but a
  backup queued during a cold start is lost and must be re-sent. For real
  persistence this needs an external store (e.g. Postgres / Upstash Redis).
- **Agents show Offline if not seen for 2 minutes.** The dashboard derives
  Online/Offline from the last heartbeat, since there is no socket close
  event on serverless.
- **NAS listing is best-effort.** `/api/nas-folders` downloads rclone to
  `/tmp` on first use and runs `lsd` against the WebDAV remote. That first
  call is slow and can exceed the Vercel Hobby 10-second function limit;
  if the NAS env vars are absent, or rclone cannot be obtained/run, the
  endpoint returns a clear `503 {error, nasAvailable: false, detail}`
  instead of faking success. If NAS browsing must be reliable, keep it on
  a persistent host (Render) or move it to a NAS API that answers over
  plain HTTPS without a binary.
- **No `rclone.exe` in the deployment.** The 44 MB Windows binary in
  `agent/` is not shipped to Vercel and is not needed there — it only runs
  on the Windows agent PCs.
- **No background work.** Nothing runs between requests; there is no
  always-on loop to expire or retry anything.
