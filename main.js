// Pi Studio — Electron main process ("hub").
// Runs one `pi --mode rpc` process per agent, bridges the JSONL protocol to the UI,
// routes agent-to-agent messages, manages provider connections and local models,
// and tracks provider usage limits.
// Runs two ways: inside Electron (desktop window) or headless with plain Node (`node server.js`, e.g. on a home server).
const HEADLESS = !process.versions.electron;
const { spawn, spawnSync, execFile } = require("child_process");
const http = require("http");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const os = require("os");

const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version;
const DATA_DIR = process.env.PI_STUDIO_DATA || path.join(os.homedir(), ".config", "pi-studio");
const { app, BrowserWindow, ipcMain, dialog, shell } = HEADLESS
  ? {
      app: {
        getVersion: () => PKG_VERSION,
        getPath: () => DATA_DIR,
        whenReady: () => Promise.resolve(),
        on: (ev, fn) => { if (ev === "before-quit") { const q = async () => { try { await fn(); } catch {} process.exit(0); }; process.once("SIGTERM", q); process.once("SIGINT", q); } },
        quit: () => process.exit(0),
      },
      shell: { trashItem: (p) => fs.promises.rm(p), openPath: async () => "", showItemInFolder: () => {}, openExternal: async () => {} },
      ipcMain: { handle: () => {} },
      dialog: null,
      BrowserWindow: null,
    }
  : require("electron");
const PI_PKG_DIR = path.join(__dirname, "node_modules", "@earendil-works", "pi-coding-agent");
const PI_CLI = path.join(PI_PKG_DIR, "dist", "bundle", "cli.js");
const PI_VERSION = JSON.parse(fs.readFileSync(path.join(PI_PKG_DIR, "package.json"), "utf8")).version;
const STUDIO_EXT = path.join(__dirname, "studio-ext", "pi-studio.ts");
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const AUTH_FILE = path.join(AGENT_DIR, "auth.json");
const MODELS_FILE = path.join(AGENT_DIR, "models.json");
const SESSIONS_ROOT = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(AGENT_DIR, "sessions");
const SETTINGS_FILE = () => path.join(app.getPath("userData"), "settings.json");
const BUS_TOKEN = crypto.randomBytes(24).toString("hex");
const AGENT_COLORS = ["#4eb7dd", "#f0b44c", "#3fd1c0", "#b48cff", "#ff8fa3", "#8fe3b6", "#9ccbfb"];

let win = null;
let busPort = 0;
let settings = { agents: [], activeAgent: null, recentWorkspaces: [] };
const agents = new Map(); // id -> Agent
const limits = {}; // provider -> latest rate-limit snapshot
const waitingOn = new Map(); // agentId -> agentId it is waiting on (deadlock guard)

// ================================================================= settings
function loadSettings() {
  try { settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE(), "utf8")) }; } catch {}
  if (!Array.isArray(settings.agents) || !settings.agents.length) {
    const envWs = process.env.PI_STUDIO_WORKSPACE;
    const ws = settings.workspace && fs.existsSync(settings.workspace) ? settings.workspace : envWs && fs.existsSync(envWs) ? envWs : os.homedir();
    settings.agents = [{ id: newId(), name: "Pi", workspace: ws, color: AGENT_COLORS[0] }];
  }
  delete settings.workspace;
  for (const a of settings.agents) if (!fs.existsSync(a.workspace)) a.workspace = os.homedir();
  if (!settings.agents.some((a) => a.id === settings.activeAgent)) settings.activeAgent = settings.agents[0].id;
}
function saveSettings() {
  settings.agents = [...agents.values()].map((a) => a.config());
  fs.mkdirSync(path.dirname(SETTINGS_FILE()), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(settings, null, 2));
}
function newId() { return crypto.randomBytes(4).toString("hex"); }
function rememberWorkspace(dir) {
  settings.recentWorkspaces = [dir, ...(settings.recentWorkspaces || []).filter((d) => d !== dir)].slice(0, 10);
}

// ================================================================= node runtime
// Pi needs Node >= 22.19. Prefer the system node; fall back to Electron's bundled node.
function nodeCommand() {
  const r = spawnSync("node", ["-e", "process.stdout.write(process.versions.node)"], { encoding: "utf8" });
  if (r.status === 0) {
    const [maj, min] = r.stdout.split(".").map(Number);
    if (maj > 22 || (maj === 22 && min >= 19)) return { cmd: "node", env: {} };
  }
  return { cmd: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
}
const NODE = nodeCommand();
const piEnv = (extra = {}) => ({ ...process.env, ...NODE.env, ...extra });

// ================================================================= broadcast (UI transports)
const transports = new Set(); // functions (channel, payload) => void; the window, plus remote clients later
const PI_ALWAYS = new Set(["extension_ui_request", "extension_error", "agent_start", "agent_end", "agent_settled"]);
const CC_ALWAYS = new Set(["result", "pi_settings"]);
function slimUpdate(r) {
  const ev = r.assistantMessageEvent;
  const { partial, ...rest } = ev || {}; // "partial" is the whole reply so far — resent on every word
  return { type: r.type, assistantMessageEvent: ev ? rest : ev, usage: r.usage || r.message?.usage };
}
function broadcast(channel, payload) {
  for (const t of transports) { try { t(channel, payload); } catch {} }
}

// ================================================================= Agent
class Agent {
  constructor(cfg) {
    Object.assign(this, { id: cfg.id, name: cfg.name, workspace: cfg.workspace, color: cfg.color || AGENT_COLORS[0], sessionPath: cfg.sessionPath || null, security: cfg.security || { level: "sandbox" } });
    this.confirms = new Set(); // open "Ask before acting" approvals
    this.proc = null;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.seq = 1;
    this.busy = false;
    this.model = null;
    this.settledWaiters = [];
    this.stderr = [];
    this.roundtable = null;
  }
  config() { return { id: this.id, name: this.name, workspace: this.workspace, color: this.color, sessionPath: this.sessionPath, security: this.security }; }
  status() { return { ...this.config(), busy: this.busy, model: this.model, running: !!this.proc, roundtable: !!this.roundtable }; }

  start({ sessionPath } = {}) {
    this.stop();
    if (sessionPath !== undefined) this.sessionPath = sessionPath;
    const args = [PI_CLI, "--mode", "rpc", "-e", STUDIO_EXT];
    if (this.sessionPath && fs.existsSync(this.sessionPath)) args.push("--session", this.sessionPath);
    const proc = spawn(NODE.cmd, args, {
      cwd: this.workspace,
      env: piEnv({ PI_STUDIO_BUS: `http://127.0.0.1:${busPort}`, PI_STUDIO_TOKEN: BUS_TOKEN, PI_STUDIO_AGENT_ID: this.id, ...(notesCfg() ? { PI_STUDIO_NOTES: "1" } : {}), ...this.remoteEnv() }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;
    this.buf = Buffer.alloc(0);
    this.busy = false;
    // Strict JSONL: split on LF bytes only (never readline — it splits on U+2028/9).
    proc.stdout.on("data", (chunk) => {
      if (this.proc !== proc) return;
      this.buf = Buffer.concat([this.buf, chunk]);
      let nl;
      while ((nl = this.buf.indexOf(0x0a)) !== -1) {
        let line = this.buf.subarray(0, nl).toString("utf8");
        this.buf = this.buf.subarray(nl + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        this.onRecord(rec);
      }
    });
    proc.stderr.on("data", (d) => {
      const t = d.toString("utf8");
      this.stderr.push(...t.split("\n").filter(Boolean));
      this.stderr = this.stderr.slice(-40);
      broadcast("pi:stderr", { agentId: this.id, text: t });
    });
    proc.on("error", (err) => broadcast("pi:exit", { agentId: this.id, code: null, error: String(err) }));
    proc.on("exit", (code, signal) => {
      for (const { resolve } of this.pending.values()) resolve({ type: "response", success: false, error: "Pi exited" });
      this.pending.clear();
      const ws = this.settledWaiters; this.settledWaiters = [];
      ws.forEach((fn) => fn({ type: "agent_settled", aborted: true, exited: true }));
      if (this.proc === proc) {
        this.proc = null;
        this.setBusy(false);
        broadcast("pi:exit", { agentId: this.id, code, signal, stderr: this.stderr.slice(-3) });
      }
    });
    broadcast("pi:started", { agentId: this.id });
    this.refreshState();
  }

  // Security level → where the tools act (see studio-ext/pi-studio.ts). Sandboxed = this container only.
  remoteEnv() {
    const sec = this.security || {};
    if (!sec.level || sec.level === "sandbox" || !sec.nodeId || !sec.folder) return {};
    const node = nodesCfg().find((n) => n.id === sec.nodeId);
    if (!node) return {};
    return { PI_STUDIO_REMOTE: JSON.stringify({ url: node.url, token: node.token, cwd: sec.folder, root: sec.level === "folder" ? sec.folder : null, level: sec.level, nodeName: node.name, net: sec.net !== false }) };
  }

  stop() {
    if (!this.proc) return;
    const proc = this.proc;
    this.proc = null;
    try { proc.stdin.end(); } catch {}
    const t = setTimeout(() => { try { proc.kill("SIGTERM"); } catch {} }, 1500);
    proc.once("exit", () => clearTimeout(t));
  }

  onRecord(rec) {
    if (rec.type === "response" && rec.id && this.pending.has(rec.id)) {
      const { resolve } = this.pending.get(rec.id);
      this.pending.delete(rec.id);
      return resolve(rec);
    }
    if (rec.type === "agent_start") this.setBusy(true);
    if (rec.type === "extension_ui_request" && rec.method === "confirm" && this.security?.level === "ask" && !guests.has(this.id)) {
      this.confirms.add(rec.id);
      pushNotify({ type: "approval", key: `pi:${this.id}`, requestId: rec.id, node: nodesCfg().find((n) => n.id === this.security.nodeId)?.name || "PC", folder: this.name, title: `${this.name}: ${rec.title || "Approve?"}`, body: String(rec.message || "").slice(0, 400) });
    }
    if (rec.type === "agent_settled") {
      this.setBusy(false);
      if (this.restartWhenIdle) { this.restartWhenIdle = false; setTimeout(() => !this.busy && this.start(), 300); } // new security level
      const ws = this.settledWaiters;
      this.settledWaiters = [];
      ws.forEach((fn) => fn(rec));
      this.refreshState();
    }
    // The companion extension reports rate-limit headers through a status key.
    if (rec.type === "extension_ui_request" && rec.method === "setStatus" && rec.statusKey === "pi-studio:limits") {
      try {
        const d = JSON.parse(rec.statusText);
        if (d.provider) { limits[d.provider] = d; broadcast("limits", limits); }
      } catch {}
      return;
    }
    broadcast("pi:event", { agentId: this.id, rec });
  }

  setBusy(b) {
    if (this.busy === b) return;
    this.busy = b;
    broadcast("agent:status", this.status());
  }

  async refreshState() {
    const st = await this.command({ type: "get_state" });
    if (st.success) {
      const m = st.data.model;
      this.model = m && m.provider !== "unknown" ? `${m.provider}/${m.id}` : null;
      if (st.data.sessionFile && st.data.sessionFile !== this.sessionPath) { this.sessionPath = st.data.sessionFile; saveSettings(); }
      broadcast("agent:status", this.status());
    }
    return st;
  }

  command(cmd) {
    return new Promise((resolve) => {
      if (!this.proc) return resolve({ type: "response", success: false, error: "Pi is not running" });
      const id = cmd.id || `hub-${this.seq++}`;
      this.pending.set(id, { resolve });
      this.proc.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
    });
  }

  nextSettled(timeoutMs = 0, signal) {
    return new Promise((resolve, reject) => {
      const fn = (rec) => { clearTimeout(t); resolve(rec); };
      this.settledWaiters.push(fn);
      const t = timeoutMs ? setTimeout(() => { this.settledWaiters = this.settledWaiters.filter((f) => f !== fn); reject(new Error("timed out")); }, timeoutMs) : null;
      signal?.addEventListener("abort", () => { clearTimeout(t); this.settledWaiters = this.settledWaiters.filter((f) => f !== fn); reject(new Error("aborted")); });
    });
  }

  // Send a prompt and wait for the run to settle. Returns the final assistant text.
  async promptAndWait(message, { images, timeoutMs = 0, signal, skipFallback } = {}) {
    if (!skipFallback) await ensureModelReachable(this);
    const settled = this.nextSettled(timeoutMs, signal);
    settled.catch(() => {});
    const c = { type: "prompt", message };
    if (images?.length) c.images = images;
    if (this.busy) c.streamingBehavior = "followUp";
    const r = await this.command(c);
    if (!r.success) throw new Error(r.error || "prompt rejected");
    if (r.data?.disposition === "handled") return { text: null, aborted: false };
    const s = await settled;
    if (s.exited) throw new Error(`${this.name} stopped before answering.`);
    const last = await this.command({ type: "get_last_assistant_text" });
    return { text: last.data?.text ?? null, aborted: !!s.aborted };
  }
}

function getAgent(id) {
  const a = agents.get(id);
  if (!a) throw new Error(`Unknown agent ${id}`);
  return a;
}
function findAgent(ref) {
  const r = String(ref || "").trim().toLowerCase();
  return [...agents.values()].find((a) => a.id === ref || a.name.toLowerCase() === r);
}
// ================================================================= chat-to-chat messaging
// Any chat can message any other: Pi agents, saved Pi chats (Claude, ChatGPT, local models…) and Claude Code chats.
// A saved Pi chat that isn't open in an agent is answered by a temporary background agent running that chat.
const guests = new Map(); // id -> GuestAgent
class GuestAgent extends Agent {
  setBusy(b) { this.busy = b; } // quiet: not shown in the sidebar
  async refreshState() {
    const st = await this.command({ type: "get_state" });
    if (st.success) { const m = st.data.model; this.model = m && m.provider !== "unknown" ? `${m.provider}/${m.id}` : null; }
    return st;
  }
}
const pcSlug = (name) => `pc-${String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
function modelLabel(provider, model) {
  if (!model) return "no model yet";
  if (provider?.startsWith("pc-")) { const n = nodesCfg().find((x) => pcSlug(x.name) === provider); return `${model} · local model on ${n?.name || provider.slice(3)}`; }
  const who = /anthropic/.test(provider || "") ? "Claude" : /openai/.test(provider || "") ? "ChatGPT" : /google|gemini/.test(provider || "") ? "Gemini" : provider;
  return `${model} · ${who}`;
}
const agentLabel = (a) => (a.model ? modelLabel(a.model.split("/")[0], a.model.split("/").slice(1).join("/")) : "no model yet");
async function chatCatalog() {
  const seen = new Set(), pi = [];
  for (const a of agents.values()) for (const s of listSessions(a.workspace).slice(0, 40)) { if (!seen.has(s.path)) { seen.add(s.path); pi.push({ ...s, agent: a }); } }
  pi.sort((x, y) => y.mtime - x.mtime);
  const cc = (await api.recents({ limit: 60 }).catch(() => [])).filter((r) => r.kind === "claude-code" && (r.id || r.ccKey));
  return { pi, cc };
}
const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 60 ? `${m}m ago` : m < 2880 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };
async function busListText(self = {}) {
  const { pi, cc } = await chatCatalog();
  const lines = ["Agents (each has its own folder; messages go to its open chat):"];
  for (const a of agents.values()) if (a.id !== self.agentId) lines.push(`- ${a.name} — ${agentLabel(a)} — folder ${a.workspace} — ${a.busy ? "busy" : "idle"}`);
  lines.push("", "Recent chats (newest first; refer to one by words from its title):");
  for (const x of pi.filter((x) => x.path !== self.path).slice(0, 18)) lines.push(`- "${x.title}" — ${modelLabel(x.provider, x.model)} — ${ago(x.mtime)}`);
  for (const r of cc.filter((r) => r.id !== self.sessionId).slice(0, 12)) lines.push(`- "${r.title}" — Claude Code on ${r.nodeName} in ${r.cwd || "?"}${r.live ? " — running now" : ""} — ${ago(r.mtime)}`);
  return lines.join("\n");
}
async function resolveChat(ref, self = {}) {
  const q = String(ref || "").trim().toLowerCase();
  if (!q) throw new Error("Say which chat or agent to message.");
  const ag = findAgent(ref);
  if (ag && ag.id !== self.agentId) return { kind: "agent", agent: ag, id: ag.id, name: ag.name, label: agentLabel(ag) };
  const { pi, cc } = await chatCatalog();
  const words = q.split(/\s+/).filter(Boolean);
  const hit = (...ts) => ts.some((t) => { t = String(t || "").toLowerCase(); return t.includes(q) || words.every((w) => t.includes(w)); });
  const cands = [
    ...pi.filter((x) => x.path !== self.path && hit(x.title)).map((x) => ({ kind: "pi", x, mtime: x.mtime })),
    ...cc.filter((r) => r.id !== self.sessionId && hit(r.title, r.cwd && path.basename(r.cwd))).map((r) => ({ kind: "cc", r, mtime: r.mtime })),
  ].sort((a, b) => b.mtime - a.mtime);
  if (!cands.length) throw new Error(`No chat or agent matches "${ref}".\n\n${await busListText(self)}`);
  const c = cands[0];
  if (c.kind === "pi") {
    const owner = [...agents.values()].find((a) => a.sessionPath === c.x.path && a.proc);
    return { kind: "pi", x: c.x, owner, id: owner ? owner.id : `pi:${c.x.path}`, name: c.x.title, label: modelLabel(c.x.provider, c.x.model), more: cands.length - 1 };
  }
  return { kind: "cc", r: c.r, id: `cc:${c.r.id || c.r.ccKey}`, name: c.r.title, label: `Claude Code on ${c.r.nodeName}`, more: cands.length - 1 };
}
// Wait for a Claude Code chat's next finished turn.
function ccNextResult(c, ms, signal) {
  return new Promise((resolve, reject) => {
    const drop = () => { c.resultWaiters = (c.resultWaiters || []).filter((f) => f !== fn); };
    const t = setTimeout(() => { drop(); reject(new Error("No reply within 30 minutes.")); }, ms);
    const fn = (ev) => { clearTimeout(t); resolve(ev); };
    signal?.addEventListener("abort", () => { clearTimeout(t); drop(); reject(new Error("cancelled")); });
    (c.resultWaiters ||= []).push(fn);
  });
}
// A Claude Code chat's answer to a message: everything it writes (main thread) until a turn ends. A turn that ends
// with nothing written — e.g. one it started by itself when a background task finished — doesn't count; keep
// waiting for the real answer (the turn's "result" field is often empty when it ended on a tool step, so the
// text it wrote along the way is used instead).
function ccReply(c, ms, signal) {
  return new Promise((resolve, reject) => {
    let parts = [], quiet = 0;
    const stop = () => { clearTimeout(t); c.replyCollectors = (c.replyCollectors || []).filter((f) => f !== fn); };
    const t = setTimeout(() => { stop(); reject(new Error("No reply within 30 minutes.")); }, ms);
    const fn = (ev) => {
      if (ev.type === "assistant" && !ev.parent_tool_use_id) {
        for (const b of ev.message?.content || []) if (b.type === "text" && b.text?.trim()) parts.push(b.text.trim());
      } else if (ev.type === "result") {
        const text = String(ev.result || "").trim() || parts.join("\n\n");
        if (text || ev.subtype !== "success" || ++quiet >= 4) { stop(); resolve(text || (ev.subtype === "success" ? "" : `(Claude Code stopped: ${ev.subtype})`)); return; }
        parts = []; // an empty turn (e.g. a background task finishing): keep waiting
      } else if (ev.exited) { stop(); resolve(parts.join("\n\n") || "(Claude Code ended)"); }
    };
    signal?.addEventListener("abort", () => { stop(); reject(new Error("cancelled")); });
    (c.replyCollectors ||= []).push(fn);
  });
}
const guestLocks = new Map(); // session path -> promise: one background helper per chat at a time
const sleep = (ms, signal) => new Promise((ok, no) => { const t = setTimeout(ok, ms); signal?.addEventListener("abort", () => { clearTimeout(t); no(new Error("cancelled")); }); });
// Deliver `message` from `from` ({ id, desc }) to a resolved target and return its reply text.
async function busDeliver(from, target, message, signal) {
  let cur = target.id;
  while (cur) { if (cur === from.id) throw new Error(`"${target.name}" is waiting on you right now. Put your answer in your reply instead of messaging it.`); cur = waitingOn.get(cur); }
  const header = `[Message from ${from.desc} — just answer in your reply; it's sent back to them automatically (don't message them back with a tool)]`;
  broadcast("bus:message", { fromName: from.name, toName: target.name, message, wait: true });
  waitingOn.set(from.id, target.id);
  try {
    let text;
    if (target.kind === "agent" || target.owner) {
      text = (await (target.agent || target.owner).promptAndWait(`${header}\n\n${message}`, { timeoutMs: 30 * 60e3, signal })).text;
    } else if (target.kind === "pi") {
      const x = target.x;
      // One helper per chat at a time: a second message waits its turn (two writers would corrupt the chat file).
      const run = async () => {
        const owner = [...agents.values()].find((a) => a.sessionPath === x.path && a.proc); // opened in the meantime?
        if (owner) return (await owner.promptAndWait(`${header}\n\n${message}`, { timeoutMs: 30 * 60e3, signal })).text;
        const g = new GuestAgent({ id: `guest-${newId()}`, name: x.title.slice(0, 60), workspace: x.agent.workspace, sessionPath: x.path });
        guests.set(g.id, g);
        try {
          g.start();
          await g.refreshState();
          if (x.provider && x.model && g.model !== `${x.provider}/${x.model}`) { await g.command({ type: "set_model", provider: x.provider, modelId: x.model }); g.model = `${x.provider}/${x.model}`; }
          return (await g.promptAndWait(`${header}\n\n${message}`, { timeoutMs: 30 * 60e3, signal })).text;
        } finally { g.stop(); guests.delete(g.id); }
      };
      const turn = (guestLocks.get(x.path) || Promise.resolve()).then(run);
      const mark = turn.catch(() => {});
      guestLocks.set(x.path, mark);
      try { text = await turn; } finally { if (guestLocks.get(x.path) === mark) guestLocks.delete(x.path); }
      broadcast("sessions:changed", {});
    } else {
      const r = target.r;
      let key = r.ccKey && ccState.get(r.ccKey) && !ccState.get(r.ccKey).status.exited ? r.ccKey : null, startedHere = false;
      if (!key) {
        if (!r.id) throw new Error(`"${target.name}" has no saved session to continue yet.`);
        if (r.live) throw new Error(`"${target.name}" is open somewhere else (a terminal or the Claude app), so it can't be messaged from here — running it twice would split the conversation.`);
        const st = await api.ccStart({ id: r.nodeId, sessionId: r.id, cwd: r.cwd });
        key = st.key; startedHere = !st.existing;
      }
      const c = ccState.get(key);
      try {
        for (let i = 0; c.status.busy && i < 1800; i++) await sleep(1000, signal); // let it finish what it's doing
        const done = ccReply(c, 30 * 60e3, signal);
        await api.ccSend({ key, text: `${header}\n\n${message}` });
        text = await done;
      } finally { if (startedHere) api.ccStop({ key }).catch(() => {}); }
    }
    broadcast("bus:reply", { fromName: target.name, toName: from.name, reply: text });
    return text ?? "";
  } finally { waitingOn.delete(from.id); }
}
// ---- Remote control of a Pi Studio app (phone / PC) by the one Claude Code chat the app allows.
const dbgWait = new Map();
let dbgSeq = 1;
function appsFor(sessionId) { return [...remote.clients].filter((ws) => ws.readyState === 1 && ws.dbg && ws.dbg.sessionId === sessionId); }
function appRequest(ws, op, args = {}, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const id = `d${dbgSeq++}`;
    const t = setTimeout(() => { dbgWait.delete(id); reject(new Error("The app didn't answer (is it open and in the foreground?).")); }, timeoutMs);
    dbgWait.set(id, (m) => { clearTimeout(t); m.error ? reject(new Error(m.error)) : resolve(m); });
    ws.send(JSON.stringify({ t: "dbg", id, op, ...args }));
  });
}
async function appBus(c, ev) {
  const apps = appsFor(c.status.sessionId);
  const none = "No Pi Studio app has given this chat control. In the app: Models & connections → Server → “Let a Claude Code chat control this app”, and pick this chat.";
  if (ev.kind === "app_devices") return { text: apps.length ? apps.map((w) => `- ${w.dbg.name} (${w.dbg.platform || "app"})`).join("\n") : none };
  if (!apps.length) return { error: none };
  const want = String(ev.args.device || "").toLowerCase();
  const ws = (want && apps.find((w) => `${w.dbg.name} ${w.dbg.platform || ""}`.toLowerCase().includes(want))) || apps[0];
  if (ev.kind === "app_eval") { const r = await appRequest(ws, "eval", { js: String(ev.args.js || "") }); return { text: r.value ?? "undefined" }; }
  if (ev.kind === "app_screenshot") { const r = await appRequest(ws, "screenshot"); if (!r.image) return { error: "The app couldn't take a screenshot." }; return { text: `Screenshot of Pi Studio on ${ws.dbg.name}`, image: r.image, mime: r.mime || "image/jpeg" }; }
  return { error: `Unknown request ${ev.kind}` };
}
// ---- Claude helpers: a local chat asks Claude (Claude Code on a PC) for help, like a subagent.
// The helper is a real Claude Code chat (you can open and continue it), listed under Helpers instead of Recents.
const helperCfg = () => ({ on: true, maxPct: 90, ...(settings.claudeHelpers || {}) });
function claudeLimitPct() {
  const hd = limits.anthropic?.headers || {};
  const vals = Object.entries(hd).filter(([k]) => /-utilization$/.test(k)).map(([, v]) => parseFloat(v)).filter((v) => !isNaN(v)).map((v) => (v <= 1.0001 ? v * 100 : v));
  return vals.length ? Math.max(...vals) : null;
}
async function askClaude(from, { task, folder }, signal) {
  const hc = helperCfg();
  if (!hc.on) throw new Error("Claude helpers are turned off (Models & connections → Local models). Keep going on your own, or ask the user.");
  const pct = claudeLimitPct();
  if (pct != null && pct >= hc.maxPct) throw new Error(`Not asking Claude: the user has used ${Math.round(pct)}% of their Claude limit (helpers stop at ${hc.maxPct}%). Keep going on your own, or ask the user.`);
  if (!String(task || "").trim()) throw new Error("Describe the task for Claude.");
  const recents = await api.recents({ limit: 60 }).catch(() => []);
  const nodeId = settings.helperNodeId || recents.find((r) => r.kind === "claude-code")?.nodeId || nodesCfg()[0]?.id;
  if (!nodeId) throw new Error("No computer with Claude Code is connected to Pi Studio.");
  const node = getNode(nodeId);
  let cwd = folder ? String(folder) : null;
  if (!cwd) {
    const home = (await pingNode(node)).info?.home;
    if (!home) throw new Error(`${node.name} isn't reachable right now, so Claude can't be asked.`);
    cwd = `${home}/PiStudio-helpers`;
    await nodeJson(node, "POST", "/fs/mkdir", { path: cwd }).catch(() => {});
  }
  const st = await api.ccStart({ id: nodeId, cwd, mode: "default" });
  const key = st.key, c = ccState.get(key);
  c.helper = { parent: from.name, parentPath: from.path || null, task: String(task).slice(0, 300) };
  const header = `[Message from chat "${String(from.name).replace(/"/g, "'").slice(0, 80)}" (${from.label}) — you're its Claude helper. It can't see this chat, so put everything it needs in your final reply; that reply goes back to it automatically. Prefer reading and explaining; only edit files or run commands if the task really needs it.]`;
  waitingOn.set(from.id, `cc:${key}`);
  broadcast("bus:message", { fromName: from.name, toName: "Claude helper", message: task, wait: true });
  try {
    const done = ccNextResult(c, 30 * 60e3, signal);
    await api.ccSend({ key, text: `${header}\n\n${task}` });
    // Remember it as a helper as soon as it has a session id, so Recents files it under Helpers.
    for (let i = 0; !c.status.sessionId && i < 40; i++) await sleep(250, signal);
    if (c.status.sessionId) {
      settings.helpers ||= {};
      settings.helpers[c.status.sessionId] = { ...c.helper, nodeId, at: Date.now() };
      nodeJson(node, "POST", "/claude/rename", { id: c.status.sessionId, title: `Helper · ${String(task).split("\n")[0].slice(0, 80)}` }).catch(() => {});
      const ids = Object.keys(settings.helpers); if (ids.length > 300) for (const k of ids.slice(0, ids.length - 300)) delete settings.helpers[k];
      saveSettings(); recentsCache.delete(nodeId); broadcast("sessions:changed", {});
    }
    const ev = await done;
    const text = ev.result || (ev.subtype === "success" ? "" : `(Claude stopped: ${ev.subtype})`);
    broadcast("bus:reply", { fromName: "Claude helper", toName: from.name, reply: text });
    return { reply: text, sessionId: c.status.sessionId || null, nodeId, nodeName: node.name, cwd };
  } finally {
    waitingOn.delete(from.id);
    api.ccStop({ key }).catch(() => {}); // the chat stays saved: open it under Helpers to read or continue
  }
}
// A Claude Code chat used its list_chats / message_chat tool (through cchost → the stream we're attached to).
// ================================================================= notes (an Obsidian vault on one of the computers)
const notesCfg = () => { const n = settings.notes; return n?.nodeId && n?.path && nodesCfg().some((x) => x.id === n.nodeId) ? n : null; };
async function notesOp(op, args = {}) {
  const cfg = notesCfg();
  if (!cfg) throw new Error("No notes vault is set up yet. In Pi Studio: Notes → choose a folder.");
  return nodeJson(getNode(cfg.nodeId), "POST", "/vault", { ...args, op, root: cfg.path }, 30000);
}
const fmtWhen = (ms) => new Date(ms).toISOString().slice(0, 10);
// What the AI sees from the notes tools.
async function notesToolText(op, a = {}) {
  if (op === "search") {
    const r = await notesOp("search", { query: a.query, limit: 15 });
    if (!r.results.length) return `No notes match "${a.query}".`;
    return `Notes matching "${a.query}" (best first):\n` + r.results.map((x, i) => `${i + 1}. [[${x.note}]] (edited ${fmtWhen(x.mtime)}) — ${x.snippet}`).join("\n");
  }
  if (op === "read") {
    const r = await notesOp("read", { note: a.note });
    return `# ${r.note}\n\n${r.content}\n\n---\nLinks to: ${r.links.length ? r.links.map((l) => `[[${l}]]`).join(", ") : "none"}\nLinked from: ${r.backlinks.length ? r.backlinks.map((l) => `[[${l}]]`).join(", ") : "none"}`;
  }
  if (op === "write") {
    const r = await notesOp("write", { note: a.note, content: a.content, mode: a.mode });
    return `${r.created ? "Created" : "Updated"} [[${r.note}]].`;
  }
  if (op === "recent") {
    const r = await notesOp("recent", { limit: 30 });
    return r.notes.length ? `${r.total} notes. Most recently edited:\n` + r.notes.map((x) => `- [[${x.note}]] (${fmtWhen(x.mtime)})`).join("\n") : "The vault is empty.";
  }
  throw new Error(`Unknown notes action ${op}`);
}

async function ccBus(c, ev) {
  let result;
  try {
    const self = { sessionId: c.status.sessionId };
    if (String(ev.kind).startsWith("app_")) result = await appBus(c, ev);
    else if (String(ev.kind).startsWith("notes_")) result = { text: await notesToolText(ev.kind.slice(6), ev.args || {}) };
    else if (ev.kind === "list") result = { text: await busListText(self) };
    else {
      const target = await resolveChat(ev.args.chat, self);
      let title = (await api.recents({ limit: 60 }).catch(() => [])).find((r) => r.kind === "claude-code" && r.id === c.status.sessionId)?.title;
      if (!title || title === "New Claude Code chat") title = ccTitleOf(c);
      const reply = await busDeliver({ id: `cc:${c.status.sessionId || c.ccId}`, name: title, desc: `Claude Code "${String(title).replace(/"/g, "'")}" on ${c.node.name}` }, target, String(ev.args.message || ""));
      result = { text: `Reply from "${target.name}" (${target.label}):\n\n${reply || "(no text reply)"}${target.more ? `\n\n(${target.more} other chat${target.more > 1 ? "s" : ""} also matched; this was the most recent.)` : ""}` };
    }
  } catch (e) { result = { error: e.message }; }
  await nodeJson(c.node, "POST", "/cc/bus", { id: c.ccId, reqId: ev.reqId, result }).catch(() => {});
}
// Small local models: Pi's default compaction (keep the last 20K tokens, start when <16K is free) is tuned for big
// cloud models and barely frees anything on a 32K model, so it compacts over and over. Scale it to the context.
function tuneCompaction(provider, id, ctx) {
  if (!ctx) return;
  const file = path.join(AGENT_DIR, "settings.json");
  const st = readJson(file, {});
  st.compaction ||= {};
  st.compaction.modelOverrides ||= {};
  st.compaction.modelOverrides[`${provider}/${id}`] = { reserveTokens: Math.max(4096, Math.round(ctx * 0.25)), keepRecentTokens: Math.max(4096, Math.round(ctx * 0.2)) };
  writeJsonPrivate(file, st);
}
function restartIdleAgents() {
  for (const a of agents.values()) if (!a.busy) a.start();
}

// ================================================================= agent bus (used by the companion extension)
function startBus() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.url.startsWith("/xfer/")) return xferHandler(req, res); // desktop window file transfers (ticket-protected)
      if (req.headers["x-studio-token"] !== BUS_TOKEN) return send(403, { error: "forbidden" });
      try {
        if (req.method === "GET" && req.url === "/bus/agents") {
          const me = agents.get(req.headers["x-studio-agent"]) || guests.get(req.headers["x-studio-agent"]);
          return send(200, { agents: [...agents.values()].map((a) => ({ id: a.id, name: a.name, workspace: a.workspace, busy: a.busy, model: a.model })), text: await busListText(me ? { agentId: me.id, path: me.sessionPath } : {}) });
        }
        if (req.method === "POST" && req.url === "/bus/notes") {
          const body = JSON.parse(await readBody(req));
          try { return send(200, { text: await notesToolText(body.op, body.args || {}) }); } catch (e) { return send(200, { error: e.message }); }
        }
        if (req.method === "POST" && req.url === "/bus/claude") {
          const body = JSON.parse(await readBody(req));
          const from = agents.get(body.from) || guests.get(body.from);
          if (!from) return send(400, { error: "Unknown sender." });
          const ac = new AbortController();
          res.on("close", () => { if (!res.writableEnded) ac.abort(); });
          const title = guests.has(from.id) ? from.name : listSessions(from.workspace).find((x) => x.path === from.sessionPath)?.title || from.name;
          try {
            const r = await askClaude({ id: guests.has(from.id) ? `pi:${from.sessionPath}` : from.id, name: title, path: from.sessionPath, label: agentLabel(from) }, { task: body.task, folder: body.folder }, ac.signal);
            return send(200, r);
          } catch (e) { return send(e.message === "cancelled" ? 499 : 409, { error: e.message }); }
        }
        if (req.method === "POST" && req.url === "/bus/send") {
          const body = JSON.parse(await readBody(req));
          const from = agents.get(body.from) || guests.get(body.from);
          const fromId = from ? (guests.has(from.id) ? `pi:${from.sessionPath}` : from.id) : null; // guests are known by their chat
          const ac = new AbortController();
          res.on("close", () => { if (!res.writableEnded) ac.abort(); }); // the sender gave up (its tool call was cancelled)
          const to = findAgent(body.to);
          if (!to) {
            // Not an agent: any chat by title — saved Pi chats (any model) and Claude Code chats.
            const self = from ? { agentId: from.id, path: from.sessionPath } : {};
            try {
              const target = await resolveChat(body.to, self);
              // Name the sender by the chat it has open ("A farmer has 17 rows…"), which is how you'd refer to it.
              const chatTitle = from && !guests.has(from.id) ? listSessions(from.workspace).find((x) => x.path === from.sessionPath)?.title : null;
              const fromName = from ? (chatTitle || from.name) : "user";
              const desc = from ? (guests.has(from.id) || chatTitle ? `chat "${fromName.replace(/"/g, "'").slice(0, 80)}"` : `agent "${fromName}"`) : `agent "user"`;
              const reply = await busDeliver({ id: fromId || `user-${newId()}`, name: fromName, desc: `${desc} (${from ? agentLabel(from) : "you"})` }, target, body.message, ac.signal);
              return send(200, { to: `${target.name} (${target.label})`, reply });
            } catch (e) { return send(e.message.includes("waiting on you") ? 409 : 404, { error: e.message }); }
          }
          if (from && to.id === from.id) return send(400, { error: "An agent cannot message itself." });
          if (body.wait && from) {
            // Refuse a wait that would close a cycle (A waits on B while B waits on A).
            let cur = to.id;
            while (cur) { if (cur === fromId) return send(409, { error: `${to.name} is already waiting on you. Put your answer in your final reply instead of messaging it.` }); cur = waitingOn.get(cur); }
          }
          const fromName = from ? from.name : "user";
          const header = `[Message from agent "${fromName}"${body.wait ? " — your final reply is sent back to them automatically" : ""}]`;
          broadcast("bus:message", { from: from?.id, fromName, to: to.id, toName: to.name, message: body.message, wait: !!body.wait });
          if (!body.wait) {
            await ensureModelReachable(to);
            const c = { type: "prompt", message: `${header}\n\n${body.message}` };
            if (to.busy) c.streamingBehavior = "followUp";
            const r = await to.command(c);
            return r.success ? send(200, { to: to.name }) : send(500, { error: r.error });
          }
          if (from) waitingOn.set(fromId, to.id);
          try {
            const out = await to.promptAndWait(`${header}\n\n${body.message}`, { timeoutMs: 30 * 60 * 1000, signal: ac.signal });
            broadcast("bus:reply", { from: to.id, fromName: to.name, to: from?.id, toName: fromName, reply: out.text });
            return send(200, { to: to.name, reply: out.aborted ? `(${to.name} was stopped before finishing)` : out.text });
          } catch (e) { return send(500, { error: e.message }); }
          finally { if (from) waitingOn.delete(fromId); }
        }
        send(404, { error: "not found" });
      } catch (e) { send(500, { error: String(e.message || e) }); }
    });
    server.listen(0, "127.0.0.1", () => { busPort = server.address().port; resolve(); });
  });
}
function readBody(req) {
  return new Promise((resolve, reject) => { let d = ""; req.on("data", (c) => (d += c)); req.on("end", () => resolve(d)); req.on("error", reject); });
}

// ================================================================= sessions on disk
function sessionDirFor(cwd) {
  const enc = cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
  return path.join(SESSIONS_ROOT, `--${enc}--`);
}
const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b.type === "text").map((b) => b.text).join(" ") : "");
function listSessions(workspace) {
  const dir = sessionDirFor(workspace);
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")); } catch { return []; }
  const out = [];
  for (const f of files) {
    const file = path.join(dir, f);
    try {
      const stat = fs.statSync(file);
      const raw = stat.size > 8 * 1024 * 1024 ? fs.readFileSync(file, "utf8").slice(0, 512 * 1024) : fs.readFileSync(file, "utf8");
      let name = null, firstUser = null, provider = null, model = null;
      for (const line of raw.split("\n")) {
        if (!line) continue;
        let e; try { e = JSON.parse(line); } catch { continue; }
        if (e.type === "session_info") name = e.name || null;
        else if (e.type === "model_change") { provider = e.provider; model = e.modelId; }
        else if (e.type === "message" && e.message?.role === "assistant" && e.message.model) { provider = e.message.provider; model = e.message.model; }
        else if (!firstUser && e.type === "message" && e.message?.role === "user") firstUser = textOf(e.message.content).trim().replace(/^\[Message from [^\]]*\]\s*/, "↪ ").slice(0, 120);
      }
      if (!firstUser && !name) continue; // empty session
      out.push({ path: file, title: name || firstUser, mtime: stat.mtimeMs, provider, model });
    } catch {}
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// ================================================================= auth & providers
const CLOUD_PROVIDERS = [
  { id: "anthropic", name: "Claude (Anthropic)", env: "ANTHROPIC_API_KEY", keyUrl: "https://console.anthropic.com/settings/keys" },
  { id: "openai", name: "OpenAI (API key)", env: "OPENAI_API_KEY", keyUrl: "https://platform.openai.com/api-keys" },
  { id: "openai-codex", name: "ChatGPT Plus/Pro (sign in)", oauthOnly: true },
  { id: "openrouter", name: "OpenRouter", env: "OPENROUTER_API_KEY", keyUrl: "https://openrouter.ai/keys" },
  { id: "google", name: "Google Gemini", env: "GEMINI_API_KEY", keyUrl: "https://aistudio.google.com/apikey" },
  { id: "github-copilot", name: "GitHub Copilot", oauthOnly: true },
  { id: "xai", name: "xAI Grok", env: "XAI_API_KEY", keyUrl: "https://console.x.ai" },
  { id: "groq", name: "Groq", env: "GROQ_API_KEY", keyUrl: "https://console.groq.com/keys" },
  { id: "deepseek", name: "DeepSeek", env: "DEEPSEEK_API_KEY", keyUrl: "https://platform.deepseek.com/api_keys" },
  { id: "mistral", name: "Mistral", env: "MISTRAL_API_KEY", keyUrl: "https://console.mistral.ai/api-keys" },
  { id: "cerebras", name: "Cerebras", env: "CEREBRAS_API_KEY", keyUrl: "https://cloud.cerebras.ai" },
];
function authCheck(provider) {
  return new Promise((resolve) => {
    execFile(NODE.cmd, [PI_CLI, "auth", "check", "--provider", provider, "--json", "--no-refresh"], { env: piEnv(), timeout: 20000 }, (_err, stdout) => {
      try { resolve(JSON.parse(stdout.trim().split("\n").pop())); } catch { resolve({ status: "unknown", provider }); }
    });
  });
}
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; } }
function writeJsonPrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ================================================================= local model servers
const LOCAL_SERVERS = [
  { kind: "ollama", name: "Ollama", provider: "ollama", baseUrl: "http://127.0.0.1:11434/v1" },
  { kind: "lmstudio", name: "LM Studio", provider: "lmstudio", baseUrl: "http://127.0.0.1:1234/v1" },
  { kind: "llamacpp", name: "llama.cpp server", provider: "llamacpp", baseUrl: "http://127.0.0.1:8080/v1" },
  { kind: "vllm", name: "vLLM", provider: "vllm", baseUrl: "http://127.0.0.1:8000/v1" },
  { kind: "jan", name: "Jan", provider: "jan", baseUrl: "http://127.0.0.1:1337/v1" },
  { kind: "sglang", name: "SGLang", provider: "sglang", baseUrl: "http://127.0.0.1:30000/v1" },
];
async function fetchJson(url, opts = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), opts.timeout || 1500);
  try {
    const r = await fetch(url, { signal: ac.signal, headers: opts.headers });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}
async function probeModels(baseUrl, apiKey) {
  const j = await fetchJson(`${baseUrl.replace(/\/$/, "")}/models`, { headers: apiKey ? { authorization: `Bearer ${apiKey}` } : undefined, timeout: 2500 });
  return (j.data || j.models || []).map((m) => m.id || m.name).filter(Boolean);
}
async function ollamaDetails(names) {
  // Ask Ollama for each model's context length and capabilities so Pi gets accurate metadata.
  const out = {};
  await Promise.all(names.map(async (name) => {
    try {
      const r = await fetch("http://127.0.0.1:11434/api/show", { method: "POST", body: JSON.stringify({ model: name }) });
      const j = await r.json();
      const info = j.model_info || {};
      const ctxKey = Object.keys(info).find((k) => k.endsWith(".context_length"));
      out[name] = { contextWindow: ctxKey ? info[ctxKey] : undefined, vision: (j.capabilities || []).includes("vision"), thinking: (j.capabilities || []).includes("thinking") };
    } catch {}
  }));
  return out;
}
function modelsConfig() { return readJson(MODELS_FILE, { providers: {} }); }

// Health of the model servers listed in models.json (e.g. Ollama on another PC that may be switched off).
const health = {}; // provider -> { online, baseUrl, checked }
async function checkHealth() {
  const provs = modelsConfig().providers || {};
  let changed = false;
  for (const id of Object.keys(health)) if (!provs[id]) { delete health[id]; changed = true; }
  await Promise.all(Object.entries(provs).map(async ([id, p]) => {
    if (!p.baseUrl) return;
    let online = false;
    try { await probeModels(p.baseUrl, p.apiKey && !/^[$!]/.test(p.apiKey) ? p.apiKey : undefined); online = true; } catch {}
    if (!health[id] || health[id].online !== online) changed = true;
    health[id] = { online, baseUrl: p.baseUrl, checked: Date.now() };
  }));
  if (changed) broadcast("health", health);
  return health;
}
// Before sending work to an agent whose model lives on an offline server, switch it to the fallback model.
async function ensureModelReachable(agent) {
  const prov = agent.model?.split("/")[0];
  if (!prov || !health[prov] || health[prov].online) return;
  await checkHealth();
  if (health[prov].online) return;
  const fb = settings.fallbackModel;
  if (!fb) { broadcast("toast", { type: "warning", message: `${prov} at ${health[prov].baseUrl} isn't answering (is that computer off?). Pick another model, or set a fallback in Models & connections → Local models.` }); return; }
  const r = await agent.command({ type: "set_model", provider: fb.provider, modelId: fb.id });
  if (!r.success) return;
  agent.model = `${fb.provider}/${fb.id}`;
  if (guests.has(agent.id)) return; // a background helper: nothing to show
  broadcast("toast", { type: "warning", message: `${prov} is offline, so ${agent.name} switched to ${fb.name || fb.id}.` });
  broadcast("model:changed", { agentId: agent.id });
  broadcast("agent:status", agent.status());
}

// ================================================================= embedded terminal (for interactive sign-in)
// `pi auth login` needs a TTY, so run it under util-linux `script`, which gives it a pseudo-terminal.
const terms = new Map();
function startTerm({ args, cols = 100, rows = 28 }) {
  const id = newId();
  const inner = [NODE.cmd, PI_CLI, ...args].map((s) => `'${String(s).replace(/'/g, `'\\''`)}'`).join(" ");
  const shellCmd = `stty cols ${cols} rows ${rows} 2>/dev/null; ${inner}`;
  const proc = spawn("script", ["-qfec", shellCmd, "/dev/null"], { env: piEnv({ TERM: "xterm-256color", COLUMNS: String(cols), LINES: String(rows) }) });
  terms.set(id, proc);
  proc.stdout.on("data", (d) => broadcast("term:data", { id, data: d.toString("utf8") }));
  proc.stderr.on("data", (d) => broadcast("term:data", { id, data: d.toString("utf8") }));
  proc.on("exit", (code) => { terms.delete(id); broadcast("term:exit", { id, code }); });
  return id;
}

// ================================================================= roundtable (several models answer in turn)
async function runRoundtable(agent, { models, text, images }) {
  if (agent.roundtable) throw new Error("A roundtable is already running for this agent.");
  const rt = { stopped: false };
  agent.roundtable = rt;
  broadcast("agent:status", agent.status());
  const st = await agent.command({ type: "get_state" });
  const original = st.data?.model;
  const names = models.map((m) => m.name || m.id);
  try {
    for (let i = 0; i < models.length && !rt.stopped; i++) {
      const m = models[i];
      if (health[m.provider] && !health[m.provider].online) { broadcast("toast", { type: "warning", message: `Roundtable: skipped ${names[i]} — ${m.provider} is offline.` }); continue; }
      const set = await agent.command({ type: "set_model", provider: m.provider, modelId: m.id });
      if (!set.success) { broadcast("toast", { type: "error", message: `Roundtable: couldn't switch to ${names[i]}: ${set.error}` }); continue; }
      broadcast("roundtable", { agentId: agent.id, index: i, total: models.length, model: names[i] });
      const others = names.filter((_, j) => j !== i);
      const msg = i === 0
        ? text
        : `[Roundtable — you are ${names[i]}, joining ${others.join(", ")}.] Give your own answer to the request above. Point out anything you disagree with or would add to the earlier answers; don't repeat what was already said.`;
      await agent.promptAndWait(msg, { images: i === 0 ? images : undefined, skipFallback: true });
    }
  } finally {
    if (original && original.provider !== "unknown") await agent.command({ type: "set_model", provider: original.provider, modelId: original.id });
    agent.roundtable = null;
    broadcast("roundtable", { agentId: agent.id, done: true });
    broadcast("agent:status", agent.status());
  }
}

// ================================================================= API (shared by every UI transport)
const api = {
  info: () => ({
    piVersion: PI_VERSION,
    home: os.homedir(),
    agents: [...agents.values()].map((a) => a.status()),
    activeAgent: settings.activeAgent,
    recentWorkspaces: settings.recentWorkspaces || [],
    limits,
    hostname: os.hostname(),
    headless: HEADLESS,
    localXfer: `http://127.0.0.1:${busPort}`,
    health,
    fallbackModel: settings.fallbackModel || null,
  }),
  pi: async ({ agentId, cmd }) => {
    const a = getAgent(agentId);
    if (["prompt", "steer", "follow_up"].includes(cmd.type) && !(cmd.message || "").startsWith("/")) await ensureModelReachable(a);
    const r = await a.command(cmd);
    if (cmd.type === "set_model" && r.success) { a.model = `${cmd.provider}/${cmd.modelId}`; broadcast("agent:status", a.status()); }
    return r;
  },
  setFallback: ({ model }) => { settings.fallbackModel = model || null; saveSettings(); return settings.fallbackModel; },
  checkHealth: () => checkHealth(),
  // Notes (Obsidian vault): which computer + folder, and the Notes view's actions.
  notesGet: () => { const c = notesCfg(); return c ? { ...c, nodeName: getNode(c.nodeId).name } : null; },
  notesSetup: async ({ nodeId, path: p }) => {
    if (!nodeId) { delete settings.notes; saveSettings(); restartIdleAgents(); return null; }
    const r = await nodeJson(getNode(nodeId), "POST", "/vault", { op: "init", root: p }, 30000);
    const had = !!notesCfg();
    settings.notes = { nodeId, path: r.root };
    saveSettings();
    if (!had) restartIdleAgents(); // chats pick up the notes tools when they next start
    return { ...settings.notes, nodeName: getNode(nodeId).name, notes: r.notes };
  },
  notes: ({ op, ...args }) => {
    if (!["recent", "search", "read", "write"].includes(op)) throw new Error("not allowed");
    return notesOp(op, args);
  },
  helpersGet: () => ({ ...helperCfg(), limitPct: claudeLimitPct() }),
  helpersSet: ({ on, maxPct }) => { settings.claudeHelpers = { ...helperCfg(), ...(on != null ? { on: !!on } : {}), ...(maxPct ? { maxPct: Math.max(10, Math.min(100, +maxPct)) } : {}) }; saveSettings(); return helperCfg(); },
  uiRespond: ({ agentId, response }) => { const a = guests.get(agentId) || getAgent(agentId);
    if (a.confirms?.delete(response?.id)) pushNotify({ type: "resolved", key: `pi:${a.id}`, requestId: response.id }); a.proc?.stdin.write(JSON.stringify(response) + "\n"); return true; },
  restartAgent: ({ agentId, sessionPath }) => { getAgent(agentId).start(sessionPath ? { sessionPath } : {}); return true; },
  setSecurity: ({ agentId, level, nodeId, folder, net }) => {
    const a = getAgent(agentId);
    const keepNet = net === undefined ? a.security?.net : net;
    if (!["sandbox", "folder", "ask", "full"].includes(level)) throw new Error("Unknown security level.");
    if (level !== "sandbox") {
      if (!nodesCfg().some((n) => n.id === nodeId)) throw new Error("Pick a computer for this chat to work on.");
      if (!folder) throw new Error("Pick a folder.");
    }
    a.security = level === "sandbox" ? { level, ...(keepNet === false ? { net: false } : {}) } : { level, nodeId, folder, ...(keepNet === false ? { net: false } : {}) };
    saveSettings();
    if (!a.busy) a.start(); else a.restartWhenIdle = true; // applies from the next message
    broadcast("agent:status", a.status());
    return a.status();
  },
  setActiveAgent: ({ agentId }) => { getAgent(agentId); settings.activeAgent = agentId; saveSettings(); return true; },
  addAgent: ({ name, workspace }) => {
    if (!fs.existsSync(workspace)) throw new Error("That folder doesn't exist.");
    const used = new Set([...agents.values()].map((a) => a.color));
    const color = AGENT_COLORS.find((c) => !used.has(c)) || AGENT_COLORS[agents.size % AGENT_COLORS.length];
    let base = (name || path.basename(workspace) || "Agent").trim(), n = base, k = 2;
    while (findAgent(n)) n = `${base} ${k++}`;
    const a = new Agent({ id: newId(), name: n, workspace, color });
    agents.set(a.id, a);
    rememberWorkspace(workspace);
    settings.activeAgent = a.id;
    saveSettings();
    a.start();
    broadcast("agents", api.info().agents);
    return a.status();
  },
  updateAgent: ({ agentId, name, workspace }) => {
    const a = getAgent(agentId);
    if (name && name.trim()) {
      const other = findAgent(name);
      if (other && other.id !== a.id) throw new Error("Another agent already has that name.");
      a.name = name.trim();
    }
    if (workspace && workspace !== a.workspace) {
      if (!fs.existsSync(workspace)) throw new Error("That folder doesn't exist.");
      a.workspace = workspace;
      a.sessionPath = null;
      rememberWorkspace(workspace);
      a.start();
    }
    saveSettings();
    broadcast("agents", api.info().agents);
    return a.status();
  },
  removeAgent: ({ agentId }) => {
    if (agents.size <= 1) throw new Error("You need at least one agent.");
    const a = getAgent(agentId);
    a.stop();
    agents.delete(agentId);
    if (settings.activeAgent === agentId) settings.activeAgent = agents.keys().next().value;
    saveSettings();
    broadcast("agents", api.info().agents);
    return true;
  },
  sessions: ({ agentId }) => listSessions(getAgent(agentId).workspace),
  // One "Recents" list: every agent's Pi sessions plus Claude Code sessions on every connected computer.
  recents: async ({ limit = 80 } = {}) => {
    const out = [];
    // Agents can share a folder (e.g. "Pi" and "Pi 2"): list each chat once, under the agent that has it open.
    const owner = new Map([...agents.values()].filter((a) => a.sessionPath).map((a) => [a.sessionPath, a]));
    const seen = new Set();
    for (const a of agents.values()) {
      for (const s of listSessions(a.workspace).slice(0, limit)) {
        if (seen.has(s.path)) continue;
        seen.add(s.path);
        const ag = owner.get(s.path) || a;
        out.push({ kind: "pi", key: `pi:${s.path}`, path: s.path, title: s.title, mtime: s.mtime, provider: s.provider, model: s.model, agentId: ag.id, agentName: ag.name, cwd: ag.workspace });
      }
    }
    await Promise.all(nodesCfg().map(async (n) => {
      const cached = recentsCache.get(n.id);
      let r = cached && Date.now() - cached.at < 8e3 ? cached.r : null;
      if (!r) { try { r = await nodeJson(n, "GET", `/claude/sessions?limit=${limit}`, undefined, 5000); recentsCache.set(n.id, { at: Date.now(), r }); } catch { r = cached?.r || null; } }
      for (const s of r?.sessions || []) out.push({ kind: "claude-code", key: `cc:${n.id}:${s.id}`, id: s.id, title: s.title || s.firstPrompt?.slice(0, 120) || "Claude Code session", mtime: s.mtime, provider: "anthropic", model: s.model, nodeId: n.id, nodeName: n.name, cwd: s.cwd, cwdExists: s.cwdExists, branch: s.branch, live: s.live, helper: settings.helpers?.[s.id] || undefined });
      for (const it of out) if (it.kind === "claude-code" && it.helper && /^\[Message from/.test(it.title || "")) it.title = String(it.helper.task || "Claude helper").split("\n")[0].slice(0, 120);
    }));
    // Mark Claude Code sessions that are running through Pi Studio (and whether they're waiting for you).
    for (const [key, c] of ccState) {
      if (c.status.exited) { const done = out.find((x) => x.kind === "claude-code" && x.nodeId === c.node.id && x.id === c.status.sessionId); if (done) done.live = false; continue; }
      const item = out.find((x) => x.kind === "claude-code" && x.nodeId === c.node.id && x.id === c.status.sessionId);
      const gem = c.status.kind === "gemini";
      const info = { ccKey: key, busy: c.status.busy, pending: c.status.pending?.length || 0, live: true, ...(c.helper ? { helper: c.helper } : {}), ...(gem ? { agentKind: "gemini", provider: "google" } : {}) };
      if (item) Object.assign(item, info);
      else out.push({ kind: "claude-code", key: `cc:${c.node.id}:${c.status.sessionId || key}`, id: c.status.sessionId, title: gem ? "New Gemini chat" : "New Claude Code chat", mtime: Date.now(), provider: "anthropic", model: c.status.model, nodeId: c.node.id, nodeName: c.node.name, cwd: c.status.cwd, cwdExists: true, ...info });
    }
    return out.sort((a, b) => (b.pending || 0) - (a.pending || 0) || b.mtime - a.mtime).slice(0, limit * 2);
  },
  deleteSession: async ({ file }) => {
    const resolved = path.resolve(file);
    if (!resolved.startsWith(path.resolve(SESSIONS_ROOT) + path.sep) || !resolved.endsWith(".jsonl")) return false;
    await shell.trashItem(resolved);
    return true;
  },
  listDirs: ({ dir }) => {
    const d = path.resolve(dir || os.homedir());
    const entries = fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort((a, b) => a.localeCompare(b));
    return { dir: d, parent: path.dirname(d) !== d ? path.dirname(d) : null, entries };
  },

  // ---- connections ----
  providers: async () => {
    const auth = readJson(AUTH_FILE, {});
    const checks = await Promise.all(CLOUD_PROVIDERS.map((p) => authCheck(p.id)));
    return CLOUD_PROVIDERS.map((p, i) => ({
      ...p,
      status: checks[i].status,
      reason: checks[i].reason,
      stored: auth[p.id]?.type || null,
      fromEnv: !!(p.env && process.env[p.env]),
    }));
  },
  saveApiKey: ({ provider, key }) => {
    if (!CLOUD_PROVIDERS.some((p) => p.id === provider)) throw new Error("Unknown provider");
    const k = String(key || "").trim();
    if (!k) throw new Error("Paste a key first.");
    const auth = readJson(AUTH_FILE, {});
    auth[provider] = { type: "api_key", key: k };
    writeJsonPrivate(AUTH_FILE, auth);
    restartIdleAgents();
    return true;
  },
  logout: ({ provider }) => {
    const auth = readJson(AUTH_FILE, {});
    delete auth[provider];
    writeJsonPrivate(AUTH_FILE, auth);
    restartIdleAgents();
    return true;
  },
  login: ({ provider, cols, rows }) => {
    if (!/^[a-zA-Z0-9_.-]+$/.test(provider)) throw new Error("bad provider");
    // A server has no browser for the sign-in callback, so use Pi's copy-code flow there.
    return startTerm({ args: ["auth", "login", provider, ...(HEADLESS ? ["--no-browser"] : [])], cols, rows });
  },
  termInput: ({ id, data }) => { terms.get(id)?.stdin.write(data); return true; },
  termKill: ({ id }) => { terms.get(id)?.kill("SIGTERM"); return true; },
  reloadAgents: () => { restartIdleAgents(); return true; },

  // ---- local models ----
  detectLocal: async () => {
    const cfg = modelsConfig().providers || {};
    const found = await Promise.all(LOCAL_SERVERS.map(async (s) => {
      try { return { ...s, online: true, models: await probeModels(s.baseUrl) }; } catch { return { ...s, online: false, models: [] }; }
    }));
    // Custom endpoints the user added that aren't one of the known servers.
    for (const [id, p] of Object.entries(cfg)) {
      if (!p.baseUrl || found.some((s) => s.provider === id)) continue;
      let models = [], online = false;
      try { models = await probeModels(p.baseUrl, p.apiKey && !p.apiKey.startsWith("$") && !p.apiKey.startsWith("!") ? p.apiKey : undefined); online = true; } catch {}
      found.push({ kind: "custom", name: id, provider: id, baseUrl: p.baseUrl, online, models });
    }
    return found.map((s) => ({ ...s, configured: (cfg[s.provider]?.models || []).map((m) => m.id) }));
  },
  probeEndpoint: async ({ baseUrl, apiKey }) => probeModels(baseUrl, apiKey),
  addLocalModels: async ({ provider, baseUrl, apiKey, models, kind }) => {
    if (!/^[a-zA-Z0-9_.-]+$/.test(provider)) throw new Error("Provider name can only use letters, numbers, - _ .");
    const cfg = modelsConfig();
    cfg.providers ||= {};
    const details = kind === "ollama" ? await ollamaDetails(models) : {};
    cfg.providers[provider] = {
      baseUrl,
      api: "openai-completions",
      apiKey: apiKey || provider, // local servers ignore it, but Pi needs one to treat the provider as available
      models: models.map((id) => {
        const d = details[id] || {};
        const m = { id, name: `${id}` };
        if (d.contextWindow) m.contextWindow = d.contextWindow;
        if (d.vision) m.input = ["text", "image"];
        if (d.thinking) m.reasoning = true;
        m.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        return m;
      }),
    };
    if (!cfg.$schema) cfg.$schema = "https://pi.dev/schemas/models.schema.json";
    writeJsonPrivate(MODELS_FILE, cfg);
    restartIdleAgents();
    checkHealth();
    return true;
  },
  removeLocalProvider: ({ provider }) => {
    const cfg = modelsConfig();
    if (cfg.providers) delete cfg.providers[provider];
    writeJsonPrivate(MODELS_FILE, cfg);
    restartIdleAgents();
    return true;
  },
  ollamaPull: async ({ model }) => {
    const res = await fetch("http://127.0.0.1:11434/api/pull", { method: "POST", body: JSON.stringify({ model, stream: true }) });
    if (!res.ok || !res.body) throw new Error(`Ollama refused the download (HTTP ${res.status})`);
    const reader = res.body.getReader();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += Buffer.from(value).toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        try {
          const j = JSON.parse(line);
          if (j.error) throw new Error(j.error);
          broadcast("ollama:pull", { model, status: j.status, completed: j.completed, total: j.total });
        } catch (e) { if (e instanceof SyntaxError) continue; throw e; }
      }
    }
    broadcast("ollama:pull", { model, status: "success", done: true });
    return true;
  },

  // ---- usage limits / roundtable ----
  limits: () => limits,
  roundtable: async ({ agentId, models, text, images }) => { await runRoundtable(getAgent(agentId), { models, text, images }); return true; },
  stopRoundtable: ({ agentId }) => { const a = getAgent(agentId); if (a.roundtable) a.roundtable.stopped = true; return true; },
  sendToAgent: async ({ agentId, message }) => {
    // The user forwards text to another agent (no wait).
    const to = getAgent(agentId);
    const c = { type: "prompt", message: `[Message from agent "user"]\n\n${message}` };
    if (to.busy) c.streamingBehavior = "followUp";
    return to.command(c);
  },
};

// Electron-only helpers (desktop window)
const desktopApi = {
  pickFolder: async ({ defaultPath } = {}) => {
    const r = await dialog.showOpenDialog(win, { properties: ["openDirectory", "createDirectory"], defaultPath });
    return r.canceled ? null : r.filePaths[0];
  },
  pickImages: async () => {
    const r = await dialog.showOpenDialog(win, { properties: ["openFile", "multiSelections"], filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }] });
    if (r.canceled) return [];
    return r.filePaths.map((p) => {
      const ext = path.extname(p).slice(1).toLowerCase();
      return { name: path.basename(p), mimeType: ext === "jpg" ? "image/jpeg" : `image/${ext}`, data: fs.readFileSync(p).toString("base64") };
    });
  },
  openPath: ({ agentId, p }) => shell.openPath(path.resolve(getAgent(agentId).workspace, p)),
  revealPath: ({ agentId, p }) => shell.showItemInFolder(path.resolve(getAgent(agentId).workspace, p)),
  openExternal: ({ url }) => (/^https?:\/\//.test(url) ? shell.openExternal(url) : false),
  download: ({ url }) => { if (/^http:\/\/127\.0\.0\.1:\d+\/xfer\//.test(url)) win?.webContents.downloadURL(url); return true; },
  useServerMode: () => {
    // Switch the desktop app back to being a client of a Pi Studio server (see desktop.js).
    const f = path.join(app.getPath("userData"), "client.json");
    let c = {}; try { c = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
    fs.writeFileSync(f, JSON.stringify({ ...c, mode: "client" }, null, 2));
    app.relaunch(); app.exit(0);
  },
  minimize: () => win?.minimize(),
  maximize: () => (win?.isMaximized() ? win.unmaximize() : win?.maximize()),
  close: () => win?.close(),
};

if (!HEADLESS) ipcMain.handle("api", async (_e, name, args) => {
  const fn = api[name] || desktopApi[name];
  if (!fn) return { __error: `Unknown call ${name}` };
  try { return { value: await fn(args || {}) }; } catch (e) { return { __error: String(e.message || e) }; }
});

// ================================================================= connected computers (Pi Studio PC agents)
// Each PC runs node-agent/agent.js. The hub talks to it with a paired token and relays files,
// model management and terminals (e.g. resuming Claude Code sessions) to every UI.
const https = require("https");
function nodesCfg() { settings.nodes ||= []; return settings.nodes; }
function getNode(id) { const n = nodesCfg().find((x) => x.id === id); if (!n) throw new Error("Unknown computer"); return n; }
// A computer moved to another of its addresses: update the server's list and Pi's routes to its models.
function moveNode(n, url) {
  const old = n.url;
  if (old === url) return;
  n.url = url;
  saveSettings(); recentsCache.delete(n.id); broadcast("sessions:changed", {});
  const mc = modelsConfig();
  let moved = false;
  for (const pv of Object.values(mc.providers || {})) if (pv.baseUrl === `${old}/ollama/v1`) { pv.baseUrl = `${url}/ollama/v1`; moved = true; }
  if (moved) { writeJsonPrivate(MODELS_FILE, mc); restartIdleAgents(); }
  console.log(`${n.name}: now using ${url} (was ${old})`);
}
async function nodeAnswers(url) { try { return (await fetchJson(`${url}/ping`, { timeout: 4000 })).app === "pi-node"; } catch { return false; } }
// Computers with several addresses: use the first one that answers (so it moves back when the preferred one returns).
let addrCheckBusy = false;
async function checkNodeAddresses() {
  if (addrCheckBusy) return;
  addrCheckBusy = true;
  try {
    for (const n of nodesCfg()) {
      if (!(n.urls?.length > 1)) continue;
      for (const u of n.urls) if (await nodeAnswers(u)) { if (u !== n.url) moveNode(n, u); break; }
    }
  } finally { addrCheckBusy = false; }
}
function normalizeNodeUrl(a) {
  let u = String(a || "").trim().replace(/\/+$/, "");
  if (!u) throw new Error("Enter the computer's address.");
  if (!/^https?:\/\//.test(u)) u = "http://" + u;
  const url = new URL(u);
  if (!url.port && url.protocol === "http:") url.port = "8766";
  return url.origin;
}
function nodeRequest(node, method, p, { headers = {}, timeout = 20000 } = {}) {
  const url = new URL(node.url + p);
  const mod = url.protocol === "https:" ? https : http;
  return mod.request({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers: { ...headers, authorization: `Bearer ${node.token}` }, timeout });
}
function nodeJson(node, method, p, body, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const req = nodeRequest(node, method, p, { headers: body !== undefined ? { "content-type": "application/json" } : {}, timeout });
    req.on("response", (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => {
        let j = {};
        try { j = d ? JSON.parse(d) : {}; } catch { return reject(new Error(`Bad reply from ${node.name}`)); }
        res.statusCode >= 400 ? reject(new Error(j.error || `${node.name} answered ${res.statusCode}`)) : resolve(j);
      });
    });
    req.on("timeout", () => req.destroy(new Error(`${node.name} didn't answer (is it on?)`)));
    req.on("error", (e) => reject(e.code === "ECONNREFUSED" || e.code === "EHOSTUNREACH" || e.code === "ETIMEDOUT" ? new Error(`Can't reach ${node.name} (${e.code}) — is it on and is the agent running?`) : e));
    if (body !== undefined) req.end(JSON.stringify(body)); else req.end();
  });
}
async function pingNode(n) {
  try { const info = await nodeJson(n, "GET", "/info", undefined, 4000); return { online: true, info }; } catch (e) { return { online: false, error: e.message }; }
}
const xferTickets = new Map();
const recentsCache = new Map(); // nodeId -> { at, r } // ticket -> { nodeId, op, path, inline, expires }
function xferHandler(req, res) {
  // The phone app's UI is local, so transfers are cross-origin; tickets are the protection.
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-expose-headers", "content-length, content-range, content-disposition");
  if (req.method === "OPTIONS") { res.writeHead(204, { "access-control-allow-methods": "GET, PUT, POST, OPTIONS", "access-control-allow-headers": "content-type, range" }); return res.end(); }
  const t = xferTickets.get(req.url.split("?")[0].slice("/xfer/".length).split("/")[0]);
  if (!t || Date.now() > t.expires) { res.writeHead(404, { "content-type": "text/plain" }); return res.end("This link has expired. Go back and try again."); }
  if (t.op === "localread") { // a file from an agent running here
    fs.stat(t.path, (e, st) => {
      if (e || !st.isFile()) { res.writeHead(404, { "content-type": "text/plain" }); return res.end("That file isn't there any more."); }
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": st.size, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(t.path))}` });
      fs.createReadStream(t.path).pipe(res);
    });
    return;
  }
  if (t.op === "localwrite") { // a chat attachment for an agent running here
    if (req.method !== "PUT" && req.method !== "POST") { res.writeHead(405); return res.end(); }
    const done = (code, body) => { if (!res.headersSent) { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); } };
    try { fs.mkdirSync(path.dirname(t.path), { recursive: true }); } catch (e) { return done(500, { error: e.message }); }
    const tmp = `${t.path}.part`, ws = fs.createWriteStream(tmp);
    req.pipe(ws);
    ws.on("finish", () => { try { fs.renameSync(tmp, t.path); done(200, { ok: true, path: t.path }); } catch (e) { done(500, { error: e.message }); } });
    ws.on("error", (e) => { fs.rm(tmp, { force: true }, () => {}); done(500, { error: e.message }); });
    req.on("aborted", () => { ws.destroy(); fs.rm(tmp, { force: true }, () => {}); });
    return;
  }
  let node;
  try { node = getNode(t.nodeId); } catch { res.writeHead(404); return res.end(); }
  if (t.op === "write") {
    if (req.method !== "PUT" && req.method !== "POST") { res.writeHead(405); return res.end(); }
    const up = nodeRequest(node, "PUT", `/fs/write?path=${encodeURIComponent(t.path)}&overwrite=${t.overwrite ? 1 : 0}`, { headers: { "content-type": "application/octet-stream", ...(req.headers["content-length"] ? { "content-length": req.headers["content-length"] } : {}) }, timeout: 0 });
    up.on("response", (r) => { res.writeHead(r.statusCode, { "content-type": "application/json" }); r.pipe(res); });
    up.on("error", (e) => { if (!res.headersSent) { res.writeHead(502, { "content-type": "application/json" }); res.end(JSON.stringify({ error: e.message })); } });
    req.pipe(up);
    return;
  }
  const p = t.op === "archive" ? `/fs/archive?path=${encodeURIComponent(t.path)}` : `/fs/read?path=${encodeURIComponent(t.path)}${t.inline ? "&inline=1" : ""}`;
  const down = nodeRequest(node, "GET", p, { headers: req.headers.range ? { range: req.headers.range } : {}, timeout: 0 });
  down.on("response", (r) => {
    const keep = ["content-type", "content-length", "content-range", "accept-ranges", "content-disposition", "last-modified"];
    const hd = {};
    for (const k of keep) if (r.headers[k]) hd[k] = r.headers[k];
    res.writeHead(r.statusCode, hd);
    r.pipe(res);
  });
  down.on("error", (e) => { if (!res.headersSent) { res.writeHead(502, { "content-type": "text/plain" }); res.end(e.message); } });
  res.on("close", () => down.destroy());
  down.end();
}
// Terminals on computers, relayed as "term:data" events keyed "<nodeId>:<termId>".
const nodeTerms = new Map(); // key -> { node, termId, buf: [], len, attached }
function attachNodeTerm(node, termId) {
  const key = `${node.id}:${termId}`;
  if (nodeTerms.get(key)?.attached) return key;
  const t = { node, termId, buf: [], len: 0, attached: true };
  nodeTerms.set(key, t);
  const req = nodeRequest(node, "GET", `/term/stream?id=${termId}`, { timeout: 0 });
  req.on("response", (r) => {
    r.on("data", (c) => {
      const d = c.toString("utf8");
      t.buf.push(d); t.len += d.length;
      while (t.len > 300 * 1024 && t.buf.length > 1) t.len -= t.buf.shift().length;
      broadcast("term:data", { id: key, data: d });
    });
    r.on("end", () => { t.attached = false; broadcast("term:exit", { id: key }); });
  });
  req.on("error", (e) => { t.attached = false; broadcast("term:data", { id: key, data: `\r\n[lost connection to ${node.name}: ${e.message}]\r\n` }); broadcast("term:exit", { id: key }); });
  req.end();
  return key;
}
// Claude Code chats running on computers (SDK protocol), relayed as "cc:*" events keyed "<nodeId>:<ccId>".
const ccState = new Map(); // key -> { node, ccId, events, status, attached }
function ccSummary(key) {
  const c = ccState.get(key);
  return { key, nodeId: c.node.id, nodeName: c.node.name, ...c.status };
}
function attachCc(node, ccId, started) {
  const key = `${node.id}:${ccId}`;
  const existing = ccState.get(key);
  if (existing?.attached) return key;
  const c = existing || { node, ccId, events: [], status: { busy: false, pending: [], started: started || Date.now() } };
  c.attached = true;
  // The host replays the whole chat on every attach. On a re-attach (agent restarted, network blip) rebuild
  // quietly instead of sending everything to open chats again.
  let replaying = !!existing && existing.events.length > 0;
  c.events = [];
  ccState.set(key, c);
  const req = nodeRequest(node, "GET", `/cc/stream?id=${ccId}`, { timeout: 0 });
  req.on("response", (r) => {
    r.setEncoding("utf8");
    let buf = "";
    r.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === "pi_status") {
          if (ev.replayed) replaying = false;
          const was = c.status.pending?.length || 0;
          c.status = { ...c.status, busy: ev.busy, mode: ev.mode, sessionId: ev.sessionId || c.status.sessionId, pending: ev.pending || [], exited: ev.exited, kind: ev.kind || c.status.kind || "claude", ...(ev.modes ? { modes: ev.modes } : {}) };
          broadcast("cc:status", ccSummary(key));
          if ((ev.pending?.length || 0) > was && !ev.replayed) broadcast("cc:needs", { ...ccSummary(key), request: ev.pending[ev.pending.length - 1] });
          if (ev.exited && c.resultWaiters?.length) { const ws = c.resultWaiters; c.resultWaiters = []; ws.forEach((f) => f({ type: "result", subtype: "ended", result: "" })); }
          if (ev.exited && c.replyCollectors?.length) for (const f of [...c.replyCollectors]) f({ exited: true });
          // Background notifications: new approvals, and approvals answered (so phones can clear them).
          const before = new Set((c.notified || []));
          const now = new Set((ev.pending || []).map((p) => p.request_id));
          if (!ev.replayed || !c.notified) for (const p of ev.pending || []) if (!before.has(p.request_id)) {
            const d = describeRequest(p, c.status.kind);
            pushNotify({ type: "approval", key, requestId: p.request_id, node: node.name, folder: ccTitleOf(c), title: d.title, body: d.body, question: p.tool_name === "AskUserQuestion" });
          }
          for (const rid of before) if (!now.has(rid)) pushNotify({ type: "resolved", key, requestId: rid });
          c.notified = [...now];
          continue;
        }
        if (ev.type === "pi_bus") { c.busSeen ||= new Set(); if (!c.busSeen.has(ev.reqId)) { c.busSeen.add(ev.reqId); ccBus(c, ev); } continue; }
        if (!replaying && c.replyCollectors?.length) for (const f of [...c.replyCollectors]) f(ev);
        if (ev.type === "result" && !replaying && c.resultWaiters?.length) { const ws = c.resultWaiters; c.resultWaiters = []; ws.forEach((f) => f(ev)); }
        if (ev.type === "system" && ev.subtype === "init") c.status = { ...c.status, model: ev.model, cwd: ev.cwd, sessionId: ev.session_id };
        if (ev.type === "result" && !replaying) {
          const text = String(ev.result || "").replace(/[#*`>]/g, "").trim();
          pushNotify({ type: "done", key, node: node.name, folder: ccTitleOf(c), title: `${c.status.kind === "gemini" ? "Gemini" : "Claude"} ${ev.is_error || ev.subtype !== "success" ? "stopped" : "finished"} · ${ccTitleOf(c)}`, body: text.split("\n").find((l) => l.trim())?.slice(0, 200) || "Done." });
        }
        if (ev.type === "rate_limit_event" && ev.rate_limit_info) {
          const i = ev.rate_limit_info;
          // Newer Claude Code sends every window in unifiedWindows (with a percentage even when far from the limit);
          // older ones only sent the window nearest its limit, sometimes without a percentage.
          const W = { seven_day: "7d", five_hour: "5h", seven_day_opus: "7d_opus", seven_day_sonnet: "7d_sonnet", seven_day_overage_included: "7d_model" };
          const hd = i.unifiedWindows ? {} : { ...(limits.anthropic?.headers || {}) };
          const put = (name, x) => {
            const k = W[name] || name;
            if (typeof x.utilization === "number") hd[`anthropic-ratelimit-unified-${k}-utilization`] = String(x.utilization);
            if (x.resetsAt) hd[`anthropic-ratelimit-unified-${k}-reset`] = String(x.resetsAt);
          };
          if (i.unifiedWindows) for (const [name, x] of Object.entries(i.unifiedWindows)) put(name, x || {});
          else put(i.rateLimitType, i);
          if (i.status) hd["anthropic-ratelimit-unified-status"] = i.status;
          limits.anthropic = { provider: "anthropic", model: c.status.model, status: 200, at: Date.now(), headers: hd };
          broadcast("limits", limits);
        }
        // Claude Code's setup answer (its models and commands) arrives once, at the start: keep it outside the rolling
        // buffer so a long chat's model menu still works after the buffer has moved on.
        if (ev.type === "control_response" && (ev.response?.response?.models || ev.response?.response?.commands)) c.setup = ev;
        if (ev.type !== "stream_event") { c.events.push(ev); if (c.events.length > 3000) c.events.splice(0, c.events.length - 3000); }
        if (!replaying) broadcast("cc:event", { key, ev });
      }
    });
    // A dropped stream isn't the chat ending (the agent may have restarted); pollCc reattaches or retires it.
    r.on("end", () => { c.attached = false; });
    r.on("close", () => { c.attached = false; }); // also fires when the connection dies mid-stream
    r.on("error", () => { c.attached = false; });
  });
  req.on("error", () => { c.attached = false; });
  req.on("close", () => { c.attached = false; });
  req.end();
  return key;
}
// Pick up Claude Code chats started from any device, so approvals show up everywhere.
async function pollCc() {
  await Promise.all(nodesCfg().map(async (n) => {
    let list;
    try { list = await nodeJson(n, "GET", "/cc/list", undefined, 4000); } catch { return; } // computer unreachable: leave as is
    const live = new Set(list.map((c) => `${n.id}:${c.id}`));
    for (const c of list) attachCc(n, c.id, c.started);
    attachRelay(n); // chat tools used by other programs on that PC (Antigravity…)
    // Chats the computer no longer has have ended.
    for (const [key, c] of ccState) if (c.node.id === n.id && !live.has(key) && !c.status.exited && !c.attached) { c.status = { ...c.status, exited: true, busy: false, pending: [] }; broadcast("cc:status", ccSummary(key)); }
  }));
}
setInterval(pollCc, 10e3);
// ---- Chat-tool requests from programs on a PC that aren't Pi Studio chats — e.g. Antigravity using the Pi Studio
// MCP tools you added to it. The PC's agent relays them (GET /bus/stream); answers go back on /bus/reply.
const relays = new Map(); // nodeId -> { alive }
const relaySeen = new Set();
function attachRelay(node) {
  if (relays.get(node.id)?.alive) return;
  const st = { alive: true };
  relays.set(node.id, st);
  const done = () => { st.alive = false; };
  const req = nodeRequest(node, "GET", "/bus/stream", { timeout: 0 });
  req.on("response", (r) => {
    if (r.statusCode !== 200) { r.resume(); return done(); }
    r.setEncoding("utf8");
    let buf = "";
    r.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === "pi_bus") relayBus(node, ev);
      }
    });
    r.on("end", done); r.on("close", done); r.on("error", done);
  });
  req.on("error", done); req.on("close", done);
  req.end();
}
async function relayBus(node, ev) {
  const seen = `${node.id}:${ev.reqId}`;
  if (relaySeen.has(seen)) return; // re-sent after a reconnect while we're already on it
  relaySeen.add(seen); if (relaySeen.size > 500) relaySeen.delete(relaySeen.values().next().value);
  let result;
  try {
    const app = String(ev.from?.app || "Antigravity").slice(0, 40), cwd = String(ev.from?.cwd || ""), folder = path.basename(cwd) || "~";
    if (ev.kind === "list") result = { text: await busListText({}) };
    else if (ev.kind === "send") {
      const target = await resolveChat(ev.args?.chat, {});
      const name = `${app} · ${folder}`;
      const what = /antigravity/i.test(app) ? `Gemini · Antigravity on ${node.name}` : `${app} on ${node.name}`;
      const reply = await busDeliver({ id: `relay:${node.id}:${app}:${cwd}`, name, desc: `chat "${name.replace(/"/g, "'")}" (${what})` }, target, String(ev.args?.message || ""));
      result = { text: `Reply from "${target.name}" (${target.label}):\n\n${reply || "(no text reply)"}${target.more ? `\n\n(${target.more} other chat${target.more > 1 ? "s" : ""} also matched; this was the most recent.)` : ""}` };
    } else result = { error: `"${ev.kind}" isn't available from here.` };
  } catch (e) { result = { error: e.message }; }
  await nodeJson(node, "POST", "/bus/reply", { reqId: ev.reqId, result }).catch(() => {});
}
// A long-running job on a computer that streams NDJSON progress; relayed as "node:pull" events.
function nodeStreamJob(node, p, body, label) {
  return new Promise((resolve, reject) => {
    const req = nodeRequest(node, "POST", p, { headers: { "content-type": "application/json" }, timeout: 0 });
    req.on("response", (r) => {
      if (r.statusCode >= 400) { let d = ""; r.on("data", (c) => (d += c)); r.on("end", () => reject(new Error((() => { try { return JSON.parse(d).error; } catch { return d; } })()))); return; }
      let buf = "", failed = null, final = null;
      r.on("data", (c) => {
        buf += c;
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          try { const j = JSON.parse(line); if (j.error) failed = j.error; if (j.status === "success") final = j; broadcast("node:pull", { id: node.id, model: label, status: j.status || j.error, completed: j.completed, total: j.total, pct: !!j.pct, error: j.error }); } catch {}
        }
      });
      r.on("end", () => (failed ? reject(new Error(failed)) : resolve(final || true)));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}
// ---- Notification feed for phones in the background (long-poll /api/notify, answered via /api/approve).
const notifyFeed = { boot: crypto.randomBytes(4).toString("hex"), seq: 0, events: [], waiters: new Set() };
function pushNotify(ev) {
  ev.id = ++notifyFeed.seq; ev.at = Date.now();
  notifyFeed.events.push(ev);
  if (notifyFeed.events.length > 200) notifyFeed.events.splice(0, notifyFeed.events.length - 200);
  for (const w of notifyFeed.waiters) w();
}
function ccTitleOf(c) { return c.status.cwd ? path.basename(c.status.cwd) : "Claude Code"; }
function describeRequest(r, kind) {
  const i = r.input || {}, ai = kind === "gemini" ? "Gemini" : "Claude";
  if (r.tool_name === "AskUserQuestion") return { title: `${ai} has a question`, body: (i.questions || []).map((q) => q.question).join(" · ") };
  if (r.tool_name === "ExitPlanMode") return { title: `${ai} wants you to approve a plan`, body: String(i.plan || "").replace(/[#*`]/g, "").slice(0, 300) };
  const what = i.command ? `$ ${i.command}` : i.file_path ? `${r.tool_name} ${i.file_path}` : r.description || r.tool_name;
  return { title: `${ai} wants to use ${r.display_name || r.tool_name}`, body: `${r.description && i.command ? r.description + "\n" : ""}${what}`.slice(0, 400) };
}
function splitKey(key) { const i = key.indexOf(":"); return { node: getNode(key.slice(0, i)), termId: key.slice(i + 1) }; }

Object.assign(api, {
  nodes: async () => Promise.all(nodesCfg().map(async (n) => ({ id: n.id, name: n.name, url: n.url, urls: n.urls || null, ...(await pingNode(n)) }))),
  nodeAdd: async ({ address, code, name }) => {
    const url = normalizeNodeUrl(address);
    let ping;
    try { ping = await fetchJson(`${url}/ping`, { timeout: 4000 }); } catch { throw new Error(`Nothing answered at ${url}. Is the agent running there (node agent.js), and is the address right?`); }
    if (ping.app !== "pi-node") throw new Error("That address isn't a Pi Studio PC agent.");
    const r = await fetch(`${url}/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, hubName: `Pi Studio on ${os.hostname()}` }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Pairing failed");
    const node = { id: newId(), name: name || j.name || ping.name, url, token: j.token };
    nodesCfg().push(node);
    saveSettings();
    return { id: node.id, name: node.name };
  },
  nodeRemove: ({ id }) => { settings.nodes = nodesCfg().filter((n) => n.id !== id); saveSettings(); return true; },
  // The computer moved (new router, new address): point at its new address, keeping the pairing.
  // One address, or several separated by commas (e.g. home Wi-Fi first, then a backup path): the server uses the
  // first one that answers and switches between them by itself.
  nodeSetAddress: async ({ id, address }) => {
    const n = getNode(id);
    const urls = [...new Set(String(address || "").split(/[,\s]+/).filter(Boolean).map(normalizeNodeUrl))];
    if (!urls.length) throw new Error("Enter the computer's address.");
    let url = null;
    for (const u of urls) if (await nodeAnswers(u)) { url = u; break; }
    if (!url) throw new Error(`Nothing answered at ${urls.join(" or ")}. Is the address right, and can this server reach it?`);
    const old = n.url; n.url = url;
    try { await nodeJson(n, "GET", "/info", undefined, 8000); } catch (e) { n.url = old; throw new Error(`The agent at ${url} answered but didn't accept this server's pairing (${e.message}). Pair it again instead.`); }
    n.url = old;
    if (urls.length > 1) n.urls = urls; else delete n.urls;
    moveNode(n, url);
    saveSettings();
    return { url, urls };
  },
  nodeRename: ({ id, name }) => { getNode(id).name = String(name).trim() || getNode(id).name; saveSettings(); return true; },
  node: ({ id, method = "GET", path: p, body }) => {
    if (!/^\/(info|fs\/(roots|list|stat|search|project|mkdir|rename|copy|delete|writetext)|models\/(status|delete|load|unload|show|service|storage|update|files|jobs|hf\/search|hf\/files)|claude\/(sessions|transcript|rename|delete|permissions)|term\/(list|start|resize|kill))(\?|$)/.test(p)) throw new Error("not allowed");
    if (/^\/claude\/(rename|delete)/.test(p)) return nodeJson(getNode(id), method, p, body, 30000).then((r) => { recentsCache.delete(id); broadcast("sessions:changed", {}); return r; });
    return nodeJson(getNode(id), method, p, body, /load|service|search|storage|update/.test(p) ? 60 * 60e3 : 30000);
  },
  // Download a file a chat made or sent: from the computer the chat's tools act on. Claude Code chats pass
  // nodeId (+ cwd for relative paths); Pi chats pass agentId.
  fileTicket: ({ agentId, nodeId, cwd, path: p }) => {
    p = String(p || "");
    if (!p) throw new Error("No file given.");
    let tk;
    if (nodeId) { getNode(nodeId); tk = { nodeId, op: "read", path: p.startsWith("/") || p.startsWith("~") || !cwd ? p : `${cwd.replace(/\/+$/, "")}/${p}` }; }
    else {
      const a = getAgent(agentId), sec = a.security || {};
      if (a.remoteEnv().PI_STUDIO_REMOTE) tk = { nodeId: sec.nodeId, op: "read", path: p.startsWith("/") || p.startsWith("~") ? p : `${String(sec.folder).replace(/\/+$/, "")}/${p}` };
      else tk = { op: "localread", path: path.resolve(a.workspace, p) };
    }
    const t = crypto.randomBytes(16).toString("hex");
    xferTickets.set(t, { ...tk, expires: Date.now() + 30 * 60e3 });
    return `/xfer/${t}`;
  },
  // Attach a file to a chat: it's saved in a hidden folder inside the chat's working folder, on the computer the
  // chat's tools act on, and the message tells the AI the path. Claude Code chats pass nodeId + cwd; Pi chats agentId.
  attachTicket: ({ agentId, nodeId, cwd, name }) => {
    const base = String(name || "file").replace(/[\/\\\0]/g, "_").replace(/^\.+/, "_").slice(0, 150) || "file";
    const sub = `.pi-attachments/${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(3).toString("hex")}/${base}`;
    let tk;
    if (nodeId) { getNode(nodeId); tk = { nodeId, op: "write", path: `${String(cwd || "~").replace(/\/+$/, "")}/${sub}` }; }
    else {
      const a = getAgent(agentId), sec = a.security || {};
      if (a.remoteEnv().PI_STUDIO_REMOTE) tk = { nodeId: sec.nodeId, op: "write", path: `${String(sec.folder).replace(/\/+$/, "")}/${sub}` };
      else tk = { op: "localwrite", path: path.join(a.workspace, sub) };
    }
    const t = crypto.randomBytes(16).toString("hex");
    xferTickets.set(t, { ...tk, overwrite: false, expires: Date.now() + 30 * 60e3 });
    return `/xfer/${t}`;
  },
  nodeTicket: ({ id, path: p, op = "read", inline, overwrite }) => {
    getNode(id);
    const t = crypto.randomBytes(16).toString("hex");
    xferTickets.set(t, { nodeId: id, op, path: p, inline: !!inline, overwrite: !!overwrite, expires: Date.now() + 30 * 60e3 });
    for (const [k, v] of xferTickets) if (Date.now() > v.expires) xferTickets.delete(k);
    return `/xfer/${t}`;
  },
  nodeTransfer: async ({ from, to, move }) => {
    // Copy (or move) a file or folder between two computers, streaming through the hub.
    const src = getNode(from.id), dst = getNode(to.id);
    const name = path.posix.basename(from.path);
    const jobId = newId();
    const isDir = from.type === "dir";
    await new Promise((resolve, reject) => {
      const down = nodeRequest(src, "GET", isDir ? `/fs/archive?path=${encodeURIComponent(from.path)}` : `/fs/read?path=${encodeURIComponent(from.path)}`, { timeout: 0 });
      down.on("response", (r) => {
        if (r.statusCode >= 400) { let d = ""; r.on("data", (c) => (d += c)); r.on("end", () => reject(new Error(d || `read failed (${r.statusCode})`))); return; }
        const total = +r.headers["content-length"] || 0;
        let done = 0, last = 0;
        const target = isDir ? `/fs/extract?dir=${encodeURIComponent(to.dir)}` : `/fs/write?path=${encodeURIComponent(path.posix.join(to.dir, name))}`;
        const up = nodeRequest(dst, "PUT", target, { headers: { "content-type": "application/octet-stream", ...(total ? { "content-length": total } : {}) }, timeout: 0 });
        r.on("data", (c) => { done += c.length; if (Date.now() - last > 400) { last = Date.now(); broadcast("xfer", { jobId, name, done, total, from: src.name, to: dst.name }); } });
        up.on("response", (ur) => { let d = ""; ur.on("data", (c) => (d += c)); ur.on("end", () => (ur.statusCode >= 400 ? reject(new Error((() => { try { return JSON.parse(d).error; } catch { return d; } })() || "write failed")) : resolve())); });
        up.on("error", reject);
        r.pipe(up);
      });
      down.on("error", reject);
      down.end();
    });
    broadcast("xfer", { jobId, name, done: 1, total: 1, finished: true, from: src.name, to: dst.name });
    if (move) await nodeJson(src, "POST", "/fs/delete", { paths: [from.path] });
    return true;
  },
  nodeHfDownload: ({ id, repo, file, dir }) => nodeStreamJob(getNode(id), "/models/hf/download", { repo, file, dir }, file),
  nodeImport: ({ id, file, name }) => nodeStreamJob(getNode(id), "/models/import", { file, name }, name || file),
  nodeLoad: ({ id, model }) => nodeStreamJob(getNode(id), "/models/load", { model, stream: true }, `load:${model}`),
  nodePull: async ({ id, model }) => {
    const node = getNode(id);
    await new Promise((resolve, reject) => {
      const req = nodeRequest(node, "POST", "/models/pull", { headers: { "content-type": "application/json" }, timeout: 0 });
      req.on("response", (r) => {
        if (r.statusCode >= 400) { let d = ""; r.on("data", (c) => (d += c)); r.on("end", () => reject(new Error((() => { try { return JSON.parse(d).error; } catch { return d; } })()))); return; }
        let buf = "", failed = null;
        r.on("data", (c) => {
          buf += c;
          let nl;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
            try { const j = JSON.parse(line); if (j.error) failed = j.error; broadcast("node:pull", { id, model, status: j.status || j.error, completed: j.completed, total: j.total }); } catch {}
          }
        });
        r.on("end", () => (failed ? reject(new Error(failed)) : resolve()));
      });
      req.on("error", reject);
      req.end(JSON.stringify({ model }));
    });
    broadcast("node:pull", { id, model, status: "success", done: true });
    return true;
  },
  nodeAddModels: async ({ id, models }) => {
    // Pi reaches this PC's Ollama through the agent (so Ollama itself never has to listen on the network).
    const node = getNode(id);
    const provider = `pc-${node.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
    const cfg = modelsConfig();
    cfg.providers ||= {};
    const list = [];
    const st = await nodeJson(node, "GET", "/models/status", undefined, 15000).catch(() => null);
    const profiles = Object.fromEntries((st?.models || []).map((x) => [x.name, x.ctxProfile]));
    const before = Object.fromEntries((cfg.providers[provider]?.models || []).map((x) => [x.id, x])); // keep their settings
    const needMeasure = [];
    for (const m of models) {
      const entry = { id: m, name: `${m} (${node.name})`, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      try {
        const sh = await nodeJson(node, "POST", "/models/show", { model: m }, 15000);
        const info = sh.model_info || {};
        // The context Ollama actually runs with (its num_ctx, else Ollama's default — 32K on a 24 GB GPU), not the
        // model's theoretical maximum: Pi needs the real size to summarize the chat before it overflows.
        // The PC agent sizes each request's context itself; Pi just needs the largest size that fits on the GPU
        // (measured per model — 32K until it has been), so it summarizes a chat before it gets bigger than that.
        const k = Object.keys(info).find((x) => x.endsWith(".context_length"));
        const prof = profiles[m];
        // Your own "Context size" choice wins over the automatic (fits-on-GPU) size.
        entry.contextWindow = prof?.userMax || Math.min(k ? info[k] : 262144, prof?.maxCtx || 32768);
        entry.maxTokens = localMaxTokens(entry.contextWindow);
        if (!prof) needMeasure.push(m);
        if ((sh.capabilities || []).includes("vision")) entry.input = ["text", "image"];
        if ((sh.capabilities || []).includes("thinking")) entry.reasoning = true;
      } catch {}
      if (before[m]?.samplingParams) entry.samplingParams = before[m].samplingParams;
      for (const k of ["thinkingLevelMap", "compat"]) if (before[m]?.[k]) entry[k] = before[m][k];
      if (before[m]?.compat?.thinkingFormat) entry.reasoning = true;
      list.push(entry);
    }
    for (const e of list) tuneCompaction(provider, e.id, e.contextWindow);
    cfg.providers[provider] = { baseUrl: `${node.url}/ollama/v1`, api: "openai-completions", apiKey: node.token, models: list };
    if (!cfg.$schema) cfg.$schema = "https://pi.dev/schemas/models.schema.json";
    writeJsonPrivate(MODELS_FILE, cfg);
    restartIdleAgents();
    checkHealth();
    // Measure the models that haven't been yet, then give Pi their real size.
    (async () => {
      for (const m of needMeasure) {
        const prof = await nodeJson(node, "POST", "/models/ctxprofile", { model: m }, 10 * 60e3).catch(() => null);
        if (!prof?.maxCtx) continue;
        const c2 = modelsConfig(), e = c2.providers?.[provider]?.models?.find((x) => x.id === m);
        if (e) { e.contextWindow = prof.userMax || prof.maxCtx; e.maxTokens = localMaxTokens(e.contextWindow); tuneCompaction(provider, m, e.contextWindow); writeJsonPrivate(MODELS_FILE, c2); restartIdleAgents(); }
      }
    })();
    return { provider };
  },
  // (see tuneCompaction) Recommended settings for a local model (temperature, top_p…): Pi sends them with every request.
  modelSettingsGet: async ({ id, model }) => {
    const node = getNode(id);
    const prov = Object.entries(modelsConfig().providers || {}).find(([, p]) => p.baseUrl === `${node.url}/ollama/v1`);
    const e = prov?.[1].models?.find((x) => x.id === model);
    const st = await nodeJson(node, "GET", "/models/status", undefined, 15000).catch(() => null);
    const prof = (st?.models || []).find((x) => x.name === model)?.ctxProfile || null;
    const mi = (st?.models || []).find((x) => x.name === model);
    return { inPi: !!e, sampling: e?.samplingParams || {}, context: { auto: prof?.maxCtx || null, user: prof?.userMax || null, modelMax: prof?.modelMax || null, inPi: e?.contextWindow || null }, engine: { engine: mi?.engine || "ollama", budget: mi?.llamaBudget ?? null, kv: mi?.llamaKv || "q8_0", available: st?.llamaAvailable !== false, pool: !!st?.poolAvailable } };
  },
  // Engine for a local model: "ollama", or "llama" (llama.cpp — thinking controls through the chat template and a
  // thinking limit). Pi is told the model thinks, with its levels passed as reasoning_effort into the template.
  modelEngineSet: async ({ id, model, engine, budget, kv }) => {
    const node = getNode(id);
    const r = await nodeJson(node, "POST", "/models/engine", { model, engine, budget, kv }, 30000);
    const cfg = modelsConfig();
    const prov = Object.entries(cfg.providers || {}).find(([, p]) => p.baseUrl === `${node.url}/ollama/v1`);
    const e = prov?.[1].models?.find((x) => x.id === model);
    if (e) {
      if (r.engine === "llama" || r.engine === "llama-pool") {
        e.reasoning = true;
        e.thinkingLevelMap = { off: "none", xhigh: "xhigh", max: "max" };
        e.compat = { ...(e.compat || {}), thinkingFormat: "chat-template", chatTemplateKwargs: { reasoning_effort: { $var: "thinking.effort" } } };
      } else {
        delete e.thinkingLevelMap;
        if (e.compat) { delete e.compat.thinkingFormat; delete e.compat.chatTemplateKwargs; if (!Object.keys(e.compat).length) delete e.compat; }
      }
      writeJsonPrivate(MODELS_FILE, cfg);
      restartIdleAgents();
    }
    return r;
  },
  // Context size: "auto" (largest that fits on the GPU), a number of tokens, or "remeasure".
  modelContextSet: async ({ id, model, context }) => {
    const node = getNode(id);
    const body = context === "remeasure" ? { model, force: true } : { model, userMax: context === "auto" ? null : +context };
    const prof = await nodeJson(node, "POST", "/models/ctxprofile", body, 10 * 60e3);
    const size = prof.userMax || prof.maxCtx;
    const cfg = modelsConfig();
    const prov = Object.entries(cfg.providers || {}).find(([, p]) => p.baseUrl === `${node.url}/ollama/v1`);
    const e = prov?.[1].models?.find((x) => x.id === model);
    if (e) { e.contextWindow = size; e.maxTokens = localMaxTokens(size); tuneCompaction(prov[0], model, size); writeJsonPrivate(MODELS_FILE, cfg); restartIdleAgents(); }
    return { auto: prof.maxCtx, user: prof.userMax || null, modelMax: prof.modelMax, inPi: e?.contextWindow || null };
  },
  modelSettingsSet: ({ id, model, sampling }) => {
    const node = getNode(id);
    const cfg = modelsConfig();
    const prov = Object.entries(cfg.providers || {}).find(([, p]) => p.baseUrl === `${node.url}/ollama/v1`);
    const e = prov?.[1].models?.find((x) => x.id === model);
    if (!e) throw new Error("Add this model to Pi first (Use in Pi).");
    const KEYS = ["temperature", "top_p", "top_k", "min_p", "repeat_penalty", "presence_penalty", "frequency_penalty", "seed"];
    const clean = {};
    for (const k of KEYS) if (sampling?.[k] !== undefined && sampling[k] !== "" && sampling[k] !== null && isFinite(+sampling[k])) clean[k] = +sampling[k];
    if (Object.keys(clean).length) e.samplingParams = clean; else delete e.samplingParams;
    writeJsonPrivate(MODELS_FILE, cfg);
    restartIdleAgents();
    return { sampling: clean };
  },
  nodeModelsInPi: ({ id }) => {
    const node = getNode(id);
    const prov = Object.entries(modelsConfig().providers || {}).find(([, p]) => p.baseUrl === `${node.url}/ollama/v1`);
    return prov ? { provider: prov[0], models: (prov[1].models || []).map((m) => m.id) } : { provider: null, models: [] };
  },
  nodeTermStart: async ({ id, kind, sessionId, cwd, cols, rows }) => {
    const node = getNode(id);
    const t = await nodeJson(node, "POST", "/term/start", { kind, sessionId, cwd, cols, rows });
    return { key: attachNodeTerm(node, t.id), title: t.title, cwd: t.cwd };
  },
  nodeTermAttach: ({ key }) => {
    const { node, termId } = splitKey(key);
    const existing = nodeTerms.get(key);
    if (!existing?.attached) attachNodeTerm(node, termId);
    return { key, scrollback: existing ? existing.buf.join("") : "" };
  },
  nodeTermInput: ({ key, data }) => new Promise((resolve, reject) => {
    const { node, termId } = splitKey(key);
    const req = nodeRequest(node, "POST", `/term/input?id=${termId}`, { headers: { "content-type": "application/octet-stream" } });
    req.on("response", (r) => { r.resume(); resolve(true); });
    req.on("error", reject);
    req.end(Buffer.from(String(data), "utf8"));
  }),
  nodeTermResize: ({ key, cols, rows }) => { const { node, termId } = splitKey(key); return nodeJson(node, "POST", "/term/resize", { id: termId, cols, rows }); },
  nodeTermKill: ({ key }) => { const { node, termId } = splitKey(key); return nodeJson(node, "POST", "/term/kill", { id: termId }); },
  ccStart: async ({ id, sessionId, cwd, mode, model, fork, at, kind }) => {
    const node = getNode(id);
    // Never run one session twice (the copies would drift apart): reuse a copy that's already running.
    if (sessionId && !fork) {
      await pollCc().catch(() => {});
      for (const [key, c] of ccState) if (c.node.id === id && c.status.sessionId === sessionId && !c.status.exited) { if (!c.attached) attachCc(c.node, c.ccId); return { key, cwd: c.status.cwd || cwd, existing: true }; }
    }
    const r = await nodeJson(node, "POST", "/cc/start", { sessionId, cwd, mode, model, fork, at, kind });
    return { key: attachCc(node, r.id, Date.now() - 2000), cwd: r.cwd };
  },
  ccList: async () => { await pollCc(); return [...ccState.keys()].filter((k) => !ccState.get(k).status.exited).map(ccSummary); },
  ccAttach: ({ key }) => { const c = ccState.get(key); if (!c) throw new Error("That Claude Code chat has ended."); if (!c.attached) attachCc(c.node, c.ccId); return { events: c.setup && !c.events.includes(c.setup) ? [c.setup, ...c.events] : c.events, status: ccSummary(key) }; },
  ccSend: ({ key, text, images }) => { const { node, termId } = splitKey(key); return nodeJson(node, "POST", "/cc/send", { id: termId, text, images }); },
  ccPermission: ({ key, requestId, decision, message, updatedInput, interrupt }) => { const { node, termId } = splitKey(key); return nodeJson(node, "POST", "/cc/permission", { id: termId, requestId, decision, message, updatedInput, interrupt }); },
  ccControl: ({ key, subtype, mode, model, settings, serverName }) => { const { node, termId } = splitKey(key); return nodeJson(node, "POST", "/cc/control", { id: termId, subtype, mode, model, settings, serverName }); },
  ccStop: ({ key }) => { const { node, termId } = splitKey(key); return nodeJson(node, "POST", "/cc/stop", { id: termId }); },
});

// ================================================================= synced direct chats
// Chats a device has straight with an AI (phone / desktop "direct" agent) are stored here when that
// device is connected, so any device can pick them up.
const CHATS_DIR = () => path.join(app.getPath("userData"), "chats");
const chatFile = (id) => { if (!/^phone:[\w-]+$/.test(id || "")) throw new Error("bad chat id"); return path.join(CHATS_DIR(), id.replace(":", "_") + ".json"); };
Object.assign(api, {
  chatsList: () => {
    let files = [];
    try { files = fs.readdirSync(CHATS_DIR()).filter((f) => f.endsWith(".json")); } catch { return []; }
    return files.map((f) => { try { const c = JSON.parse(fs.readFileSync(path.join(CHATS_DIR(), f), "utf8")); return { id: c.id, name: c.name, updated: c.updated, device: c.device, count: c.messages?.length || 0, first: c.first, lastModel: c.lastModel, lastProvider: c.lastProvider }; } catch { return null; } }).filter(Boolean);
  },
  chatGet: ({ id }) => { try { return JSON.parse(fs.readFileSync(chatFile(id), "utf8")); } catch { return null; } },
  chatPut: ({ chat }) => {
    const f = chatFile(chat.id);
    let cur = null; try { cur = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
    if (cur && cur.updated > chat.updated) return { ok: false, newer: cur }; // another device moved it on
    const first = chat.messages?.find((m) => m.role === "user");
    const lastA = [...(chat.messages || [])].reverse().find((m) => m.role === "assistant");
    const rec = { ...chat, first: first ? (typeof first.content === "string" ? first.content : (first.content.find((b) => b.type === "text") || {}).text || "").slice(0, 160) : "", lastModel: lastA?.model, lastProvider: lastA?.provider };
    fs.mkdirSync(CHATS_DIR(), { recursive: true });
    fs.writeFileSync(f + ".tmp", JSON.stringify(rec));
    fs.renameSync(f + ".tmp", f);
    broadcast("chats:changed", { id: chat.id, updated: chat.updated, device: chat.device });
    return { ok: true };
  },
  chatDelete: ({ id }) => { try { fs.unlinkSync(chatFile(id)); } catch {} broadcast("chats:changed", { id, deleted: true }); return true; },
});

// ================================================================= remote access (phones, other computers)
// Serves the same UI over HTTP and the bridge over WebSocket. Devices pair once with a short
// code shown on the desktop, then keep a revocable token (only its hash is stored).
const WebSocket = require("ws");
const TS_SOCKET = path.join(os.homedir(), ".local", "share", "tailscale", "tailscaled.sock");
const remote = { server: null, wss: null, pairing: null, fails: new Map(), clients: new Set(), error: null };
const MIME = { ".apk": "application/vnd.android.package-archive", ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".webmanifest": "application/manifest+json", ".map": "application/json" };
const STATIC_ROOTS = [
  ["/renderer/", path.join(__dirname, "renderer")],
  ["/node_modules/marked/", path.join(__dirname, "node_modules", "marked")],
  ["/node_modules/dompurify/", path.join(__dirname, "node_modules", "dompurify")],
  ["/node_modules/@xterm/", path.join(__dirname, "node_modules", "@xterm")],
  ["/node_modules/qrcode-generator/", path.join(__dirname, "node_modules", "qrcode-generator")],
  ["/download/", path.join(__dirname, "android", "dist")],
];
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
function remoteCfg() {
  settings.remote ||= { enabled: false, port: 8765, lan: false, devices: [] };
  settings.remote.devices ||= [];
  return settings.remote;
}
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === "IPv4" && !a.internal && !/^(docker|br-|veth|virbr|vmnet|tun|tap|wg|proton|nordlynx|tailscale|zt)/.test(name)) out.push({ iface: name, address: a.address });
  }
  // The home network first: the connection the internet goes through (lowest-metric default route), so phones on
  // the same Wi-Fi get an address they can reach — not e.g. a direct cable to another PC.
  const metric = {};
  try {
    for (const line of fs.readFileSync("/proc/net/route", "utf8").split("\n").slice(1)) {
      const [iface, dest, , , , , m] = line.trim().split(/\s+/);
      if (dest === "00000000" && iface && !(iface in metric && metric[iface] <= +m)) metric[iface] = +m;
    }
  } catch {}
  return out.sort((a, b) => (metric[a.iface] ?? 1e9) - (metric[b.iface] ?? 1e9));
}
function tailscaleCmd(args) {
  // Async so the hub never blocks. Works with a normal tailscaled and with the userspace (no-root) socket.
  const run = (extra) => new Promise((resolve) => execFile("tailscale", [...extra, ...args], { timeout: 8000 }, (err, stdout) => resolve(err ? null : stdout)));
  const order = tsArgs ? [tsArgs] : fs.existsSync(TS_SOCKET) ? [[`--socket=${TS_SOCKET}`], []] : [[], [`--socket=${TS_SOCKET}`]];
  return (async () => {
    for (const extra of order) {
      const out = await run(extra);
      if (out != null) { tsArgs = extra; return out; }
    }
    return null;
  })();
}
let tsArgs = null; // whichever socket worked last time
async function tailscaleInfo() {
  const out = await tailscaleCmd(["status", "--json"]);
  if (!out) return null;
  try { const j = JSON.parse(out); return { dns: (j.Self?.DNSName || "").replace(/\.$/, ""), ip: (j.Self?.TailscaleIPs || [])[0], running: j.BackendState === "Running" }; } catch { return null; }
}
const RELEASES = path.join(DATA_DIR, "releases");
function serveRelease(req, res) {
  const name = decodeURIComponent(new URL(req.url, "http://x").pathname.slice("/releases/".length));
  if (!/^[\w.-]+\.(apk|AppImage|exe)$/.test(name)) { res.writeHead(404); return res.end("not found"); }
  const file = path.join(RELEASES, name);
  fs.stat(file, (err, st) => {
    if (err) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream", "content-length": st.size, "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-cache" });
    fs.createReadStream(file).pipe(res);
  });
}
function serveStatic(req, res) {
  const url = new URL(req.url, "http://x");
  let p = decodeURIComponent(url.pathname);
  if (p === "/" || p === "/index.html") { res.writeHead(302, { location: "/renderer/index.html" }); return res.end(); }
  if (p === "/manifest.webmanifest") p = "/renderer/manifest.webmanifest";
  for (const [prefix, root] of STATIC_ROOTS) {
    if (!p.startsWith(prefix)) continue;
    const file = path.resolve(root, p.slice(prefix.length));
    if (!file.startsWith(root + path.sep)) break;
    return fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end("not found"); }
      res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream", "cache-control": "no-cache" });
      res.end(data);
    });
  }
  res.writeHead(404); res.end("not found");
}
function startRemote() {
  stopRemote();
  const cfg = remoteCfg();
  remote.error = null;
  const server = http.createServer(async (req, res) => {
    // File transfers first: their own preflight answer allows PUT (uploads from the phone app are cross-origin).
    if (req.url.startsWith("/xfer/")) return xferHandler(req, res);
    // Pairing by QR: the camera opens this page, which hands the code (and this server's addresses) to the app.
    if (req.method === "GET" && /^\/pair(\?|$)/.test(req.url)) return pairPage(req, res);
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "content-type": "application/json" };
    if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
    // App updates: the release script puts builds + latest.json in DATA_DIR/releases.
    if (req.url === "/api/version") { let v = {}; try { v = JSON.parse(fs.readFileSync(path.join(RELEASES, "latest.json"), "utf8")); } catch {} res.writeHead(200, cors); return res.end(JSON.stringify(v)); }
    if (req.url.startsWith("/releases/")) return serveRelease(req, res);
    if (req.url === "/api/ping") { res.writeHead(200, cors); return res.end(JSON.stringify({ app: "pi-studio", version: PKG_VERSION, name: os.hostname(), headless: HEADLESS, urls: (process.env.PI_STUDIO_URLS || "").split(",").map((u) => u.trim()).filter(Boolean) })); }
    if (req.url === "/api/pair" && req.method === "POST") {
      const ip = req.socket.remoteAddress;
      const f = remote.fails.get(ip) || { n: 0, t: Date.now() };
      if (Date.now() - f.t > 10 * 60e3) { f.n = 0; f.t = Date.now(); }
      if (f.n >= 6) { res.writeHead(429, cors); return res.end(JSON.stringify({ error: "Too many attempts. Wait 10 minutes." })); }
      let body = {};
      try { body = JSON.parse(await readBody(req)); } catch {}
      const pr = remote.pairing;
      const ok = pr && Date.now() < pr.expires && typeof body.code === "string" && body.code.replace(/\D/g, "") === pr.code;
      if (!ok) { f.n++; remote.fails.set(ip, f); res.writeHead(401, cors); return res.end(JSON.stringify({ error: "That code is wrong or has expired. Get a new one on the computer running Pi Studio." })); }
      const token = crypto.randomBytes(32).toString("hex");
      const dev = { id: newId(), name: String(body.deviceName || "Device").slice(0, 60), hash: sha(token), created: Date.now(), lastSeen: Date.now() };
      cfg.devices.push(dev);
      remote.pairing = null;
      saveSettings();
      remoteStatus().then((st) => broadcast("remote", st));
      res.writeHead(200, cors);
      return res.end(JSON.stringify({ token, device: dev.name }));
    }
    if (req.url.startsWith("/xfer/")) return xferHandler(req, res);
    if (req.url.startsWith("/api/notify") || req.url.startsWith("/api/approve")) return notifyApi(req, res);
    serveStatic(req, res);
  });
  const wss = new WebSocket.Server({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname !== "/ws") return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const dev = remoteCfg().devices.find((d) => d.hash === sha(url.searchParams.get("token") || ""));
      if (!dev) return ws.close(4401, "unpaired");
      dev.lastSeen = Date.now();
      // Battery: each device gets word-by-word streaming only for the chat it's showing ("focus"); for other
      // chats just start/finish/approvals. Streaming updates are sent without the whole reply-so-far.
      const t = (channel, payload) => {
        if (ws.readyState !== 1) return;
        const f = ws.focus;
        if (channel === "pi:event") {
          const r = payload.rec || {};
          if (f && payload.agentId !== f.agentId && !PI_ALWAYS.has(r.type)) return;
          if (r.type === "message_update") payload = { agentId: payload.agentId, rec: slimUpdate(r) };
        } else if (channel === "cc:event" && f && payload.key !== f.ccKey && !CC_ALWAYS.has(payload.ev?.type)) return;
        ws.send(JSON.stringify({ t: "evt", channel, payload }));
      };
      transports.add(t);
      ws.devId = dev.id;
      remote.clients.add(ws);
      remoteStatus().then((st) => broadcast("remote", st));
      ws.devName = dev.name;
      ws.on("message", async (raw) => {
        let m; try { m = JSON.parse(raw); } catch { return; }
        // Remote control (debugging): the app says which Claude Code chat may control it, and answers its requests.
        if (m.t === "dbgcfg") { ws.dbg = m.on && m.sessionId ? { sessionId: m.sessionId, title: m.title || "", platform: m.platform || "", name: m.name || dev.name } : null; return; }
        if (m.t === "focus") { ws.focus = { agentId: m.agentId || null, ccKey: m.ccKey || null }; return; }
        if (m.t === "dbgres") { const p = dbgWait.get(m.id); if (p) { dbgWait.delete(m.id); p(m); } return; }
        if (m.t !== "call") return;
        // Remote devices get the shared API (not desktop-window helpers). Revoked devices are cut off.
        if (!remoteCfg().devices.includes(dev)) return ws.close(4401, "revoked");
        const fn = api[m.name];
        let reply;
        try { reply = fn ? { value: await fn(m.args || {}) } : { error: `${m.name} isn't available remotely` }; } catch (e) { reply = { error: String(e.message || e) }; }
        if (ws.readyState === 1) ws.send(JSON.stringify({ t: "res", id: m.id, ...reply }));
      });
      ws.on("close", () => { transports.delete(t); remote.clients.delete(ws); remoteStatus().then((st) => broadcast("remote", st)); });
    });
  });
  server.on("error", (e) => { remote.error = String(e.message || e); remoteStatus().then((st) => broadcast("remote", st)); });
  const bind = process.env.PI_STUDIO_BIND || (cfg.lan ? "0.0.0.0" : "127.0.0.1");
  server.listen(cfg.port, bind, () => remoteStatus().then((st) => broadcast("remote", st)));
  remote.server = server;
  remote.wss = wss;
}
// Every address a new device might reach this server at: the one the QR used first, then the configured ones.
async function pairUrls(req) {
  const proto = String(req.headers["x-forwarded-proto"] || (req.socket.encrypted ? "https" : "http")).split(",")[0];
  const here = req.headers.host ? `${proto}://${req.headers.host}` : null;
  const st = await remoteStatus().catch(() => ({}));
  const all = [here, ...(process.env.PI_STUDIO_URLS || "").split(",").map((u) => u.trim()), ...(HEADLESS ? [] : (st.urls || []).filter((u) => !/127\.0\.0\.1/.test(u))), st.tailscaleUrl];
  return [...new Set(all.filter((u) => /^https?:\/\//.test(u || "")).map((u) => u.replace(/\/+$/, "")))];
}
async function pairPage(req, res) {
  const code = (new URL(req.url, "http://x").searchParams.get("c") || "").replace(/\D/g, "").slice(0, 6);
  const urls = await pairUrls(req);
  const q = `c=${code}${urls.map((u) => `&u=${encodeURIComponent(u)}`).join("")}`;
  let apk = null;
  try { const v = JSON.parse(fs.readFileSync(path.join(RELEASES, "latest.json"), "utf8")); if (v.android?.file) apk = `/releases/${v.android.file}`; } catch {}
  const esc = (x) => String(x).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pair with Pi Studio</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#08101b;color:#e0e6ee;font:16px/1.5 system-ui,-apple-system,sans-serif}
main{width:min(380px,92vw);text-align:center}.moon{width:64px;height:64px;margin:0 auto 14px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#b2e7f5,#4eb7dd 55%,#2f6ea2);box-shadow:0 0 24px rgba(78,183,221,.45)}
h1{font-size:21px;margin:0 0 6px}.code{font:600 30px/1 ui-monospace,monospace;letter-spacing:.18em;margin:10px 0 20px;color:#7fd6ff}
a.b{display:block;margin:10px 0;padding:13px;border-radius:12px;text-decoration:none;font-weight:600}
a.p{background:#4eb7dd;color:#04121d}a.s{border:1px solid #22405f;color:#e0e6ee}p.h{color:#7a8ea6;font-size:13px}
</style></head><body><main><div class="moon"></div><h1>Pair with Pi Studio</h1>
${code ? `<div class="code">${esc(code)}</div>` : `<p class="h">No code in this link — make a new one on your other device.</p>`}
<a class="b p" id="app" href="pistudio://pair?${esc(q)}">Open in Pi Studio</a>
<a class="b s" href="/#pair=${esc(code)}">Use in this browser instead</a>
${apk ? `<a class="b s" id="apk" href="${esc(apk)}">Get the Android app</a>` : ""}
<p class="h">The code works once and expires in a few minutes.</p></main>
<script>if(/Android/i.test(navigator.userAgent)){document.getElementById("app").href="intent://pair?${q.replace(/"/g, "")}#Intent;scheme=pistudio;package=dev.pistudio.app;end";}else{const a=document.getElementById("apk");a&&a.remove();}</script>
</body></html>`);
}
// Background notification API for paired devices (Bearer device token).
async function notifyApi(req, res) {
  const json = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const tok = (req.headers.authorization || "").replace(/^Bearer /, "");
  const dev = remoteCfg().devices.find((d) => d.hash === sha(tok));
  if (!dev) return json(401, { error: "unpaired" });
  dev.lastSeen = Date.now();
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/api/notify") {
    let since = Number(url.searchParams.get("since") ?? -1);
    if (url.searchParams.get("boot") !== notifyFeed.boot) since = -1;
    const pick = () => notifyFeed.events.filter((e) => e.id > since);
    if (since < 0) {
      // First contact: no history, but anything still waiting for an answer.
      const pending = [];
      for (const [key, c] of ccState) for (const p of c.status.exited ? [] : c.status.pending || []) { const d = describeRequest(p, c.status.kind); pending.push({ id: 0, type: "approval", key, requestId: p.request_id, node: c.node.name, folder: ccTitleOf(c), title: d.title, body: d.body, question: p.tool_name === "AskUserQuestion" }); }
      return json(200, { boot: notifyFeed.boot, cursor: notifyFeed.seq, events: pending });
    }
    if (!pick().length) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(t); notifyFeed.waiters.delete(done); resolve(); };
        const t = setTimeout(done, 45000);
        notifyFeed.waiters.add(done);
        req.on("close", done);
      });
    }
    return json(200, { boot: notifyFeed.boot, cursor: notifyFeed.seq, events: pick() });
  }
  if (url.pathname === "/api/approve" && req.method === "POST") {
    let b = {};
    try { b = JSON.parse(await readBody(req)); } catch {}
    try {
      if (String(b.key).startsWith("pi:")) { // a local-model chat in "Ask before acting"
        const a = agents.get(String(b.key).slice(3));
        if (!a?.confirms.has(b.requestId)) return json(409, { error: "Already answered." });
        api.uiRespond({ agentId: a.id, response: { type: "extension_ui_response", id: b.requestId, confirmed: b.decision !== "deny" } });
        return json(200, { ok: true });
      }
      await api.ccPermission({ key: b.key, requestId: b.requestId, decision: b.decision === "deny" ? "deny" : "allow", message: b.decision === "deny" ? "The user denied this from a notification." : undefined }); return json(200, { ok: true }); }
    catch (e) { return json(409, { error: e.message }); }
  }
  json(404, { error: "not found" });
}
function stopRemote() {
  for (const ws of remote.clients) try { ws.close(); } catch {}
  remote.clients.clear();
  remote.server?.close();
  remote.server = null;
  remote.wss = null;
}
let tsCache = { at: 0, ts: null, serve: null };
async function tailscaleState(fresh) {
  // Cached: these calls shell out and remoteStatus() runs on every connect/disconnect.
  if (!fresh && Date.now() - tsCache.at < 30e3) return tsCache;
  const cfg = remoteCfg();
  const ts = await tailscaleInfo();
  let serve = null;
  const serveOut = ts ? await tailscaleCmd(["serve", "status", "--json"]) : null;
  if (serveOut) {
    try {
      const j = JSON.parse(serveOut);
      for (const [hp, v] of Object.entries(j.Web || {})) for (const h of Object.values(v.Handlers || {})) if (h.Proxy && h.Proxy.endsWith(`:${cfg.port}`)) serve = `https://${hp.replace(/:443$/, "")}`;
    } catch {}
  }
  tsCache = { at: Date.now(), ts, serve };
  return tsCache;
}
async function remoteStatus(fresh) {
  const cfg = remoteCfg();
  const { ts, serve: tsServe } = await tailscaleState(fresh);
  return {
    enabled: cfg.enabled,
    listening: !!remote.server?.listening,
    error: remote.error,
    port: cfg.port,
    lan: cfg.lan,
    urls: [`http://127.0.0.1:${cfg.port}`, ...(cfg.lan ? lanAddresses().map((a) => `http://${a.address}:${cfg.port}`) : [])],
    tailscale: ts,
    tailscaleUrl: tsServe,
    pairing: remote.pairing && Date.now() < remote.pairing.expires ? remote.pairing : null,
    devices: cfg.devices.map(({ hash, ...d }) => d),
    connected: remote.clients.size,
  };
}
Object.assign(api, {
  remoteStatus: () => remoteStatus(true),
  remoteConfigure: ({ enabled, port, lan }) => {
    const cfg = remoteCfg();
    if (port != null) { const n = Number(port); if (!(n > 1023 && n < 65536)) throw new Error("Pick a port between 1024 and 65535."); cfg.port = n; }
    if (lan != null) cfg.lan = !!lan;
    if (enabled != null) cfg.enabled = HEADLESS ? true : !!enabled; // on a server, remote access is the only way in
    saveSettings();
    cfg.enabled ? startRemote() : stopRemote();
    return new Promise((r) => setTimeout(() => r(remoteStatus()), 300));
  },
  remotePairCode: () => {
    remote.pairing = { code: String(crypto.randomInt(0, 1e6)).padStart(6, "0"), expires: Date.now() + 10 * 60e3 };
    return remoteStatus();
  },
  remoteRevoke: ({ id }) => {
    const cfg = remoteCfg();
    cfg.devices = cfg.devices.filter((d) => d.id !== id);
    saveSettings();
    // Only the removed device is cut off; 4401 makes an app forget its login, so never send it to the others.
    for (const ws of remote.clients) if (ws.devId === id) ws.close(4401, "revoked");
    return remoteStatus();
  },
  tailscaleServe: async ({ on }) => {
    const cfg = remoteCfg();
    const out = on ? await tailscaleCmd(["serve", "--bg", "--https=8443", `http://127.0.0.1:${cfg.port}`]) : await tailscaleCmd(["serve", "--https=8443", "off"]);
    if (out == null) throw new Error(on ? "Tailscale refused. You may need to enable HTTPS certificates for your tailnet first." : "Couldn't turn off Tailscale sharing.");
    return remoteStatus(true);
  },
});

// ================================================================= window & lifecycle
function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 560,
    frame: false, backgroundColor: "#070d16", title: "Pi Studio",
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, "renderer", "index.html"));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (e, url) => { if (!url.startsWith("file://")) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); } });
  const t = (channel, payload) => { if (win && !win.isDestroyed()) win.webContents.send("evt", channel, payload); };
  transports.add(t);
  win.on("closed", () => transports.delete(t));
}

// Local mode (no server): if the Pi Studio agent runs on this same PC, connect it without a pairing step. It's
// the same user, so we can ask the agent's private socket for a code — Computers, Claude Code and Notes then just work.
async function autoPairLocalAgent() {
  if (HEADLESS) return; // a server in Docker can't see this PC's agent socket
  try {
    if (nodesCfg().some((n) => /^http:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(n.url))) return;
    const dir = process.env.PI_NODE_DIR || path.join(os.homedir(), ".config", "pi-node");
    let sock = path.join(dir, "control.sock");
    if (sock.length >= 100) sock = path.join(os.tmpdir(), `pi-node-${crypto.createHash("sha256").update(dir).digest("hex").slice(0, 10)}.sock`);
    if (!fs.existsSync(sock)) return;
    const reply = await new Promise((resolve, reject) => {
      const c = require("net").connect(sock, () => c.write("pair"));
      let buf = "";
      c.on("data", (d) => (buf += d));
      c.on("end", () => resolve(buf));
      c.on("error", reject);
      setTimeout(() => { c.destroy(); reject(new Error("no answer")); }, 5000);
    });
    const code = (reply.match(/\b(\d{6})\b/) || [])[1];
    if (!code) return;
    const n = await api.nodeAdd({ address: "127.0.0.1", code });
    console.log(`Connected this PC's Pi Studio agent ("${n.name}").`);
  } catch (e) { console.log(`(this PC's agent wasn't connected: ${e.message})`); }
}
// How long one reply from a local model may be (thinking + answer). 8K for small contexts; with big contexts a
// thinking model needs much more, or long thinking uses it all up and the reply stops ("hit the output limit").
// 32K ctx → 8K · 128K → 16K · 256K → 32K. (The PC agent limits thinking to half of this unless you set a limit.)
function localMaxTokens(ctx) { return Math.max(Math.min(8192, Math.floor(ctx / 4)), Math.min(32768, Math.floor(ctx / 8))); }
// Models added before that change still have the old 8K cap: raise them (only ever up).
function fixLocalMaxTokens() {
  try {
    const mc = modelsConfig();
    let changed = false;
    for (const [pn, pv] of Object.entries(mc.providers || {})) {
      if (!pn.startsWith("pc-")) continue;
      for (const m of pv.models || []) { const want = m.contextWindow ? localMaxTokens(m.contextWindow) : 0; if (want > (m.maxTokens || 0)) { m.maxTokens = want; changed = true; } }
    }
    if (changed) writeJsonPrivate(MODELS_FILE, mc);
  } catch (e) { console.error("fixLocalMaxTokens:", e.message); }
}
// A computer's address can change (moved networks); keep Pi's model routes (models.json) on its current one.
function healNodeUrls() {
  try {
    const mc = modelsConfig();
    let fixed = false;
    for (const n of nodesCfg()) {
      const pv = mc.providers?.[pcSlug(n.name)];
      if (pv && pv.baseUrl !== `${n.url}/ollama/v1`) { pv.baseUrl = `${n.url}/ollama/v1`; fixed = true; }
    }
    if (fixed) writeJsonPrivate(MODELS_FILE, mc);
  } catch (e) { console.error("healNodeUrls:", e.message); }
}
app.whenReady().then(async () => {
  loadSettings();
  healNodeUrls();
  fixLocalMaxTokens();
  await startBus();
  for (const cfg of settings.agents) agents.set(cfg.id, new Agent(cfg));
  checkHealth();
  setInterval(checkHealth, 30e3);
  setInterval(() => checkNodeAddresses().catch(() => {}), 20e3);
  autoPairLocalAgent();
  setInterval(autoPairLocalAgent, 120e3); // e.g. the agent was installed after the app started
  if (HEADLESS) return startHeadless();
  createWindow();
  win.webContents.once("did-finish-load", () => { for (const a of agents.values()) a.start(); });
  if (remoteCfg().enabled) startRemote();
});

// Headless server: always serve remote access; pair the first device with a code printed to the log,
// later ones from a paired device or with `node server.js pair` (talks to this process over a private socket).
function startHeadless() {
  const cfg = remoteCfg();
  cfg.enabled = true;
  if (process.env.PI_STUDIO_PORT) cfg.port = Number(process.env.PI_STUDIO_PORT);
  saveSettings();
  for (const a of agents.values()) a.start();
  startRemote();
  const announce = () => {
    remote.pairing = { code: String(crypto.randomInt(0, 1e6)).padStart(6, "0"), expires: Date.now() + 30 * 60e3 };
    console.log(`\n  Pi Studio pairing code: ${remote.pairing.code}   (valid 30 minutes)\n`);
    return remote.pairing;
  };
  console.log(`Pi Studio ${PKG_VERSION} (headless) listening on ${process.env.PI_STUDIO_BIND || (cfg.lan ? "0.0.0.0" : "127.0.0.1")}:${cfg.port}; data in ${DATA_DIR}`);
  if (!cfg.devices.length) announce();
  const net = require("net");
  const longSock = path.join(DATA_DIR, "control.sock");
  const sock = longSock.length < 100 ? longSock : path.join(os.tmpdir(), `pi-studio-${crypto.createHash("sha256").update(DATA_DIR).digest("hex").slice(0, 10)}.sock`);
  try { fs.unlinkSync(sock); } catch {}
  const ctl = net.createServer((c) => {
    c.on("data", (d) => {
      const cmdName = d.toString().trim();
      if (cmdName === "pair") { const p = announce(); c.end(`Pairing code: ${p.code} (valid 30 minutes)\n`); }
      else if (cmdName.startsWith("addnode ")) {
        const [, address, code, ...nameParts] = cmdName.split(" ");
        api.nodeAdd({ address, code, name: nameParts.join(" ") || undefined }).then((n) => c.end(`Paired with ${n.name}\n`)).catch((e) => c.end(`Failed: ${e.message}\n`));
      }
      else if (cmdName === "status") c.end(JSON.stringify({ agents: [...agents.values()].map((a) => a.status()), devices: cfg.devices.map((d) => d.name), health }, null, 2) + "\n");
      else c.end("unknown command\n");
    });
  });
  ctl.on("error", (e) => console.error(`(pairing socket unavailable: ${e.message})`));
  ctl.listen(sock, () => fs.chmodSync(sock, 0o600));
}
app.on("before-quit", async () => {
  // An update restarts the server: let agents finish the reply they're writing first (up to 15 minutes),
  // so nobody's task gets cut off. A second stop signal quits right away.
  if (HEADLESS) {
    const busy = () => [...agents.values(), ...guests.values()].filter((a) => a.busy);
    const until = Date.now() + 15 * 60e3;
    if (busy().length) {
      broadcast("toast", { type: "info", message: `Pi Studio is updating — waiting for ${busy().map((a) => a.name).join(", ")} to finish first.` });
      while (busy().length && Date.now() < until) await new Promise((r) => setTimeout(r, 2000));
    }
  }
  stopRemote(); for (const a of agents.values()) a.stop(); for (const t of terms.values()) t.kill();
});
if (!HEADLESS) app.on("window-all-closed", () => app.quit());
