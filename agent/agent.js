// PosEdge Windows agent — HTTP polling version (for the Vercel deployment).
//
// The old WebSocket agent is kept as agent-ws-legacy.js for the Render /
// local server (server/server.js). Vercel serverless cannot hold a WebSocket
// open, so this version talks to the same server over plain HTTPS:
//
//   POST /api/agent-state            every 30s (registers + heartbeat)
//   GET  /api/agent-commands/:id     every 10s (picks up queued run_backup)
//
// Everything else is identical to the old agent: backupEngine.js,
// the 24-hour backup schedule, folderName.txt and backup_state.json.
//
// Config (config.json — copy from config.example.json):
//   "serverUrl": "https://<your-vercel-url>"   <-- HTTPS base URL, NOT ws://
//   "agentToken": "<same value as the server AGENT_TOKEN env var>"
//   "dataPath": "C:\\Posedge\\Data"
//   "pollIntervalMs": 30000      (optional, state heartbeat)
//   "commandPollMs": 10000       (optional, command check)

import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import https from "https";
import http from "http";
import { performBackup } from "./backupEngine.js";

// Windows 7 fix: global fetch only exists in Node 18+, and Node 18
// cannot run on Windows 7. setup.ps1 installs portable Node 16 on
// Windows 7, so use this minimal fetch built on https/http whenever
// the global fetch is missing. It returns the same shape the agent
// uses: { ok, status, json(), text() }.
function nodeFetch(url, options = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const lib = u.protocol === "http:" ? http : https;
        const req = lib.request(
            u,
            { method: options.method || "GET", headers: options.headers || {} },
            (res) => {
                const chunks = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    resolve({
                        ok: res.statusCode >= 200 && res.statusCode < 300,
                        status: res.statusCode,
                        json: async () => JSON.parse(text),
                        text: async () => text,
                    });
                });
            }
        );
        req.on("error", reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}
const fetchFn = typeof fetch === "function" ? fetch : nodeFetch;

const CONFIG_PATH = path.join(process.cwd(), "config.json");
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
const computerName = os.hostname();

// Stable per-machine id, persisted so the dashboard keeps the same row
// (and the same "Date Started") across restarts.
const agentIdFile = path.join(process.cwd(), "agent-id.txt");
let agentId;
if (fs.existsSync(agentIdFile)) {
    agentId = fs.readFileSync(agentIdFile, "utf8").trim();
}
if (!agentId) {
    agentId = crypto.randomUUID();
    fs.writeFileSync(agentIdFile, agentId);
}

const serverUrl = String(config.serverUrl || "").replace(/\/$/, "");
const POLL_MS = Number(config.pollIntervalMs || 30000);
const COMMAND_POLL_MS = Number(config.commandPollMs || 10000);

const folderNameFile = path.join(process.cwd(), "folderName.txt");
const stateFile = path.join(process.cwd(), "backup_state.json");

let backupTimer = null;

let savedState = { lastBackup: null };
if (fs.existsSync(stateFile)) {
    try { savedState = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch (e) {}
}

let state = {
    computer: computerName,
    folderName: "",
    status: "Connecting",
    lastBackup: savedState.lastBackup,
    nextBackup: null,
    currentOperation: "Idle",
    error: null
};

// Load saved folder name if it exists, otherwise leave it blank
if (fs.existsSync(folderNameFile)) {
    state.folderName = fs.readFileSync(folderNameFile, "utf8").trim();
}

function log(msg) {
    console.log(`[${new Date().toLocaleTimeString()}] ${msg}`);
}

async function postState() {
    try {
        const res = await fetchFn(`${serverUrl}/api/agent-state`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: config.agentToken, id: agentId, ...state }),
        });
        if (!res.ok) {
            console.error(`[STATE] Server rejected state: ${res.status}`);
            return;
        }
        if (state.status !== "Online") state.status = "Online";
    } catch (err) {
        state.status = "Offline";
        console.error(`[STATE] Failed to reach server: ${err.message}`);
    }
}

async function pollCommands() {
    try {
        const res = await fetchFn(
            `${serverUrl}/api/agent-commands/${agentId}?token=${encodeURIComponent(config.agentToken || "")}`
        );
        if (!res.ok) return;
        const { commands = [] } = await res.json();
        for (const cmd of commands) {
            if (cmd.type === "run_backup") {
                if (cmd.folderName) {
                    state.folderName = cmd.folderName;
                    fs.writeFileSync(folderNameFile, state.folderName);
                }
                if (backupTimer) clearTimeout(backupTimer);
                await triggerBackup();
            }
        }
    } catch (err) {
        console.error(`[COMMANDS] Poll failed: ${err.message}`);
    }
}

async function triggerBackup() {
    // STRICT CHECK: If no name, do absolutely nothing.
    if (!state.folderName) {
        log("Backup skipped: No folder name set. Please type one in the dashboard.");
        state.error = "No folder name set.";
        await postState();
        return;
    }

    state.currentOperation = "Running Backup";
    state.error = null;
    await postState();
    log(`Starting backup for ${state.folderName}...`);

    try {
        await performBackup(config.dataPath, config.backupPath, state.folderName);

        state.currentOperation = "Idle";
        state.lastBackup = new Date().toISOString();
        savedState.lastBackup = state.lastBackup;
        fs.writeFileSync(stateFile, JSON.stringify(savedState));

        log(`Backup successful!`);
    } catch (error) {
        state.currentOperation = "Idle";
        state.error = error.message;
        log(`Backup failed: ${error.message}`);
    }

    scheduleNextBackup();
    await postState();
}

function scheduleNextBackup() {
    if (backupTimer) clearTimeout(backupTimer);

    // Safety check: Never schedule if there's no name
    if (!state.folderName) return;

    const TWENTY_FOUR_HOURS = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const lastEventTime = state.lastBackup ? new Date(state.lastBackup).getTime() : now;
    let nextTime = lastEventTime + TWENTY_FOUR_HOURS;

    if (nextTime < now) {
        nextTime = now + (60 * 1000);
    }

    state.nextBackup = new Date(nextTime).toISOString();
    postState();

    const delay = nextTime - now;
    log(`Scheduling next backup in ${Math.round(delay / 1000 / 60 / 60)} hours.`);

    backupTimer = setTimeout(triggerBackup, delay);
}

async function start() {
    log(`PosEdge agent (HTTP polling) starting — server: ${serverUrl}`);
    await postState();
    log("Connected to dashboard.");
    // ONLY schedule on startup IF a name was already saved
    if (state.folderName) {
        scheduleNextBackup();
    } else {
        log("Waiting for user to enter a backup folder name on the dashboard.");
    }
    setInterval(postState, POLL_MS);
    setInterval(pollCommands, COMMAND_POLL_MS);
    // Check for a queued command right away instead of waiting 10s.
    pollCommands();
}

start();
