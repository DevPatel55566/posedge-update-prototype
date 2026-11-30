// PosEdge Update Manager — Vercel serverless API.
//
// Replaces the Render/server/server.js WebSocket server. Vercel serverless
// functions cannot hold a long-lived WebSocket server or call
// server.listen(), and in-memory state does not survive cold starts, so
// agents now talk to this API over plain HTTPS polling:
//
//   Agent  --POST /api/agent-state (every 30s)-->  this API
//   Agent  --GET  /api/agent-commands/:id (every 10s)--> this API
//   Dashboard --GET /api/status / POST /api/run-backup--> this API
//
// The dashboard HTTP calls are unchanged from the Render version.
// server/server.js is left untouched so the Render / local path still works.
//
// SECURITY: no credential is hardcoded anywhere in this file. The NAS
// WebDAV credentials come ONLY from environment variables, and the
// rclone.conf is built at runtime in /tmp (the only writable dir on
// Vercel). Never commit a .env, rclone.conf, token or password.

import express from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import os from "os";
import { execFile } from "child_process";

const app = express();
app.use(express.json());

// ---------------------------------------------------------------------------
// In-memory state — EPHEMERAL on Vercel: resets on cold start / redeploy,
// exactly like BundlBox's /tmp SQLite. Agents re-register within 30s of
// their next poll, so the dashboard refills itself automatically.
// ---------------------------------------------------------------------------
const agents = new Map(); // id -> agent state + lastSeen
const pendingCommands = new Map(); // id -> [{ type: "run_backup", folderName, queuedAt }]

// Agent posts state every 30s; allow 4 missed polls before calling it offline.
const ONLINE_WINDOW_MS = 120_000;

function agentIdFor(req, body) {
  if (body && typeof body.id === "string" && body.id.trim()) return body.id.trim();
  const seed = `${body?.computer || ""}|${req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown"}`;
  return crypto.createHash("md5").update(seed).digest("hex");
}

function isOnline(agent) {
  return agent && Date.now() - agent.lastSeen <= ONLINE_WINDOW_MS;
}

function publicAgent(agent) {
  return {
    ...agent,
    status: isOnline(agent) ? agent.status || "Online" : "Offline",
    lastSeen: new Date(agent.lastSeen).toISOString(),
  };
}

function checkToken(req, body) {
  const expected = process.env.AGENT_TOKEN;
  if (!expected) {
    console.warn("[posedge] AGENT_TOKEN is not set — accepting agent requests without auth. Set AGENT_TOKEN in Vercel.");
    return true;
  }
  const supplied =
    body?.token ||
    req.headers["authorization"]?.replace(/^Bearer\s+/i, "") ||
    req.query.token;
  return supplied === expected;
}

// ---------------------------------------------------------------------------
// Dashboard endpoints (unchanged contract vs the Render server)
// ---------------------------------------------------------------------------
app.get("/api/health", (req, res) => {
  res.json({ ok: true, agents: agents.size });
});

app.get("/api/status", (req, res) => {
  res.json(Array.from(agents.values()).map(publicAgent));
});

app.post("/api/run-backup", (req, res) => {
  const { agentId, folderName } = req.body || {};
  if (!agentId) return res.status(400).json({ error: "agentId is required" });
  const agent = agents.get(agentId);
  if (!isOnline(agent)) {
    return res.status(400).json({ error: "Agent is offline" });
  }
  const queue = pendingCommands.get(agentId) || [];
  queue.push({ type: "run_backup", folderName: folderName || agent.folderName || "", queuedAt: new Date().toISOString() });
  pendingCommands.set(agentId, queue);
  // Reflect the requested folder immediately so the dashboard input matches
  // what the agent will save when it picks the command up.
  if (folderName) agent.folderName = folderName;
  res.json({ success: true, queued: true });
});

// ---------------------------------------------------------------------------
// Agent polling endpoints (replace the WebSocket)
// ---------------------------------------------------------------------------
app.post("/api/agent-state", (req, res) => {
  if (!checkToken(req, req.body)) return res.status(401).json({ error: "Invalid agent token" });
  const body = req.body || {};
  const id = agentIdFor(req, body);
  const previous = agents.get(id);
  const now = Date.now();
  const agent = {
    id,
    computer: body.computer || previous?.computer || "unknown",
    folderName: body.folderName ?? previous?.folderName ?? "",
    status: body.status || previous?.status || "Online",
    lastBackup: body.lastBackup ?? previous?.lastBackup ?? null,
    nextBackup: body.nextBackup ?? previous?.nextBackup ?? null,
    currentOperation: body.currentOperation ?? previous?.currentOperation ?? "Idle",
    error: body.error ?? previous?.error ?? null,
    dateStarted: previous?.dateStarted || new Date().toISOString(),
    lastSeen: now,
  };
  agents.set(id, agent);
  res.json({ success: true, id });
});

app.get("/api/agent-commands/:id", (req, res) => {
  if (!checkToken(req, null)) return res.status(401).json({ error: "Invalid agent token" });
  const id = req.params.id;
  const agent = agents.get(id);
  if (agent) {
    // A command poll is also a heartbeat.
    agent.lastSeen = Date.now();
    if (agent.status === "Offline") agent.status = "Online";
  }
  const commands = pendingCommands.get(id) || [];
  pendingCommands.set(id, []);
  res.json({ commands });
});

// ---------------------------------------------------------------------------
// NAS folders — best effort on serverless.
// The rclone config is built at runtime in /tmp from env vars ONLY:
//   NAS_WEBDAV_URL, NAS_WEBDAV_USER, NAS_WEBDAV_PASS, NAS_REMOTE_PATH
// If those vars are absent (or rclone cannot be obtained/run), this returns
// a clear 503 JSON error instead of faking success. No binary or config is
// committed to the repo and nothing is written outside /tmp.
// ---------------------------------------------------------------------------
function nasEnv() {
  return {
    url: process.env.NAS_WEBDAV_URL || "",
    user: process.env.NAS_WEBDAV_USER || "",
    pass: process.env.NAS_WEBDAV_PASS || "",
    remotePath: process.env.NAS_REMOTE_PATH || "XTREME POS DATA",
  };
}

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${cmd} failed: ${error.message}${stderr ? ` — ${stderr}` : ""}`));
      else resolve(stdout);
    });
  });
}

async function ensureRclone() {
  const bundled = path.join(os.tmpdir(), "rclone");
  if (fs.existsSync(bundled)) return bundled;
  try {
    const which = (await run("which", ["rclone"], 5000)).trim();
    if (which) return which;
  } catch { /* not on PATH — try the download */ }
  // Download the Linux amd64 build into /tmp (Vercel's only writable dir).
  // Use Node's built-in fetch + adm-zip: the serverless runtime has no
  // curl/unzip binaries, which is why the old curl-based download failed
  // instantly. This is slow on first use and can exceed the Hobby 10s
  // function limit; in that case this endpoint returns 503 and a retry
  // may succeed once the binary is cached in /tmp for the lifetime of
  // the warm instance.
  const zip = path.join(os.tmpdir(), "rclone.zip");
  const dir = path.join(os.tmpdir(), "rclone-dist");
  try {
    const res = await fetch("https://downloads.rclone.org/rclone-current-linux-amd64.zip");
    if (!res.ok) throw new Error(`rclone download HTTP ${res.status}`);
    fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    const AdmZip = (await import("adm-zip")).default;
    new AdmZip(zip).extractAllTo(dir, true);
  } catch (e) {
    // Fallback to the old curl/unzip path (works where those binaries exist).
    await run("curl", ["-L", "-o", zip, "https://downloads.rclone.org/rclone-current-linux-amd64.zip"], 55000);
    await run("unzip", ["-o", zip, "-d", dir], 30000);
  }
  const extracted = fs.readdirSync(dir).find((d) => d.startsWith("rclone-"));
  if (!extracted) throw new Error("rclone download did not contain an rclone-* directory");
  const src = path.join(dir, extracted, "rclone");
  fs.copyFileSync(src, bundled);
  fs.chmodSync(bundled, 0o755);
  return bundled;
}

app.get("/api/nas-folders", async (req, res) => {
  const nas = nasEnv();
  if (!nas.url || !nas.user || !nas.pass) {
    return res.status(503).json({
      error: "NAS not configured on this deployment",
      nasAvailable: false,
      detail: "Set NAS_WEBDAV_URL, NAS_WEBDAV_USER and NAS_WEBDAV_PASS in Vercel env vars to enable the NAS Data Viewer.",
    });
  }
  try {
    const confPath = path.join(os.tmpdir(), "rclone.conf");
    const conf = [
      "[Synology-R]",
      "type = webdav",
      `url = ${nas.url}`,
      "vendor = other",
      `user = ${nas.user}`,
      `pass = ${nas.pass}`,
      "no_check_certificate = true",
      "",
    ].join("\n");
    fs.writeFileSync(confPath, conf, { mode: 0o600 });

    const rclonePath = await ensureRclone();
    const stdout = await run(
      rclonePath,
      ["lsd", `Synology-R:${nas.remotePath}`, "--config", confPath, "--no-check-certificate"],
      25000
    );
    const folders = [];
    for (const line of stdout.split("\n")) {
      const match = line.match(/^\s*-1\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s+-1\s+(.*)$/);
      if (match) folders.push({ name: match[2].trim(), date: match[1] });
    }
    res.json(folders);
  } catch (err) {
    console.error("[posedge] NAS error:", err.message);
    res.status(503).json({
      error: "Failed to read NAS",
      nasAvailable: false,
      detail: err.message || "NAS listing needs the rclone binary and reachable WebDAV credentials; on Vercel serverless this is best-effort. See README-VERCEL.md.",
    });
  }
});

app.use("/api", (req, res) => res.status(404).json({ error: "Unknown API route" }));

export default app;
