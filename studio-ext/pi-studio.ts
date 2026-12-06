// Pi Studio companion extension. Pi Studio loads it into every agent it starts.
//  1. Usage limits: forwards provider rate-limit headers to the app.
//  2. Agent messaging: list_agents / message_agent tools that talk to the other agents through the app's local bus.
import { Type } from "typebox";
import { statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { resolve as resolvePath } from "node:path";
import {
  createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createBashToolDefinition,
  createLsToolDefinition, createFindToolDefinition, createGrepToolDefinition,
} from "@earendil-works/pi-coding-agent";

const BUS = process.env.PI_STUDIO_BUS;
const TOKEN = process.env.PI_STUDIO_TOKEN || "";
const SELF = process.env.PI_STUDIO_AGENT_ID || "";

function headerEntries(h: any): [string, string][] {
  if (!h) return [];
  if (typeof h.entries === "function" && typeof h.get === "function") return [...h.entries()];
  return Object.entries(h).map(([k, v]) => [k, String(v)]);
}

// Calls to Pi Studio's server. Plain http on purpose: fetch gives up after 5 minutes without a response, and a
// Claude helper or another chat can take much longer to answer — that cut-off was stopping helpers mid-work.
// Cancelling (the tool call was stopped) still ends the request.
function bus(path: string, body?: unknown, signal?: AbortSignal): Promise<any> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const u = new URL(BUS + path);
    const req = httpRequest({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: data === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", "x-studio-token": TOKEN, "x-studio-agent": SELF || "", ...(data ? { "content-length": Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (buf += d));
      res.on("end", () => {
        let j: any = {};
        try { j = JSON.parse(buf || "{}"); } catch {}
        if ((res.statusCode || 0) >= 400) reject(new Error(j.error || `bus error ${res.statusCode}`)); else resolve(j);
      });
    });
    req.on("error", reject);
    if (signal) {
      if (signal.aborted) { req.destroy(); return reject(new Error("cancelled")); }
      signal.addEventListener("abort", () => req.destroy(new Error("cancelled")), { once: true });
    }
    if (data) req.write(data);
    req.end();
  });
}

// ---- Security levels: where this chat's tools act (set by Pi Studio's security button).
// No PI_STUDIO_REMOTE: tools act inside Pi Studio's own container ("Sandboxed").
// Otherwise they act on one of the user's PCs through its Pi Studio agent: "folder" (bubblewrap sandbox locked to
// one folder), "ask" (as the user, with approval for edits and commands) or "full" (as the user, no asking).
const REMOTE: { url: string; token: string; cwd: string; root?: string | null; level: string; nodeName: string; net?: boolean } | null = (() => {
  try { return process.env.PI_STUDIO_REMOTE ? JSON.parse(process.env.PI_STUDIO_REMOTE) : null; } catch { return null; }
})();
const sq = (s: string) => "'" + String(s).replace(/'/g, "'\\''") + "'";

function setupRemote(pi: any, R: NonNullable<typeof REMOTE>) {
  const cwd = R.cwd;
  // Pi passes its own working directory (inside Pi Studio's container) to some operations: map it onto the PC folder.
  const local = process.cwd();
  const onPc = (p: string) => (!p ? cwd : p === local ? cwd : p.startsWith(local + "/") ? cwd + p.slice(local.length) : p);
  const call = async (p: string, body: any, signal?: AbortSignal) => {
    const r = await fetch(R.url + p, { method: "POST", signal, headers: { authorization: `Bearer ${R.token}`, "content-type": "application/json" }, body: JSON.stringify({ ...body, root: R.root || undefined }) });
    if (p === "/remote/exec") { if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`); return r; }
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) { const e: any = new Error(j.error || `HTTP ${r.status}`); if (r.status === 404) e.code = "ENOENT"; throw e; }
    return j;
  };
  const fsop = (op: string, extra: any) => call("/remote/fs", { op, ...extra, ...(extra.path ? { path: onPc(extra.path) } : {}) });
  const readOps = {
    readFile: async (p: string) => Buffer.from((await fsop("read", { path: p })).data || "", "base64"),
    access: async (p: string) => { await fsop("access", { path: p }); },
    detectImageMimeType: async (p: string) => (await fsop("imageType", { path: p })).mime || null,
  };
  const writeOps = {
    writeFile: async (p: string, content: string) => { await fsop("write", { path: p, text: content }); },
    mkdir: async (d: string) => { await fsop("mkdir", { path: d }); },
  };
  const editOps = { readFile: readOps.readFile, writeFile: writeOps.writeFile, access: async (p: string) => { await fsop("access", { path: p, write: true }); } };
  const lsOps = {
    exists: async (p: string) => !!(await fsop("exists", { path: p })).exists,
    stat: async (p: string) => { const st = await fsop("stat", { path: p }); return { isDirectory: () => !!st.isDirectory }; },
    readdir: async (p: string) => (await fsop("readdir", { path: p })).names || [],
  };
  const findOps = { exists: lsOps.exists, glob: async (pattern: string, c: string, o: any) => (await fsop("glob", { pattern, cwd: onPc(c), ignore: o?.ignore, limit: o?.limit })).files || [] };
  const bashOps = {
    exec: async (command: string, c: string, { onData, signal, timeout }: any) => {
      const r: any = await call("/remote/exec", { command, cwd: onPc(c), timeout, net: R.net !== false }, signal);
      let buf = "", exitCode: number | null = null;
      const dec = new TextDecoder();
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          if (!line) continue;
          const j = JSON.parse(line);
          if (j.d) onData(Buffer.from(j.d, "base64"));
          if (j.exit != null) exitCode = j.exit;
        }
      }
      return { exitCode };
    },
  };
  pi.registerTool(createReadToolDefinition(cwd, { operations: readOps }));
  pi.registerTool(createWriteToolDefinition(cwd, { operations: writeOps }));
  pi.registerTool(createEditToolDefinition(cwd, { operations: editOps }));
  pi.registerTool(createBashToolDefinition(cwd, { operations: bashOps }));
  pi.registerTool(createLsToolDefinition(cwd, { operations: lsOps }));
  pi.registerTool(createFindToolDefinition(cwd, { operations: findOps }));
  // grep always runs ripgrep locally, so run it on the PC instead.
  const grepDef: any = createGrepToolDefinition(cwd);
  pi.registerTool({
    ...grepDef,
    async execute(_id: string, params: any, signal: AbortSignal) {
      const limit = Math.max(1, params.limit ?? 100), ctx = params.context > 0 ? params.context : 0;
      const cmd = ["rg", "-n", "--no-heading", "--color=never", params.ignoreCase ? "-i" : "", params.literal ? "-F" : "", ctx ? `-C ${ctx}` : "", params.glob ? `--glob ${sq(params.glob)}` : "", "-e", sq(params.pattern), "--", sq(params.path || ".")]
        .filter(Boolean).join(" ") + ` 2>&1 | head -n ${limit * (1 + 2 * ctx) + 20}`;
      let out = "";
      const { exitCode } = await bashOps.exec(cmd, cwd, { onData: (d: Buffer) => (out += d.toString("utf8")), signal, timeout: 60 });
      out = out.trim();
      if (!out || (exitCode === 1 && !out)) return { content: [{ type: "text", text: "No matches found" }], details: undefined };
      return { content: [{ type: "text", text: out.length > 50000 ? out.slice(0, 50000) + "\n\n[output truncated]" : out }], details: undefined };
    },
  });
  pi.on("user_bash", async () => ({ operations: bashOps }));
  const where = R.level === "folder"
    ? `${cwd} on the user's PC "${R.nodeName}" (sandboxed: you can only see and change this folder)`
    : `${cwd} on the user's PC "${R.nodeName}". You can work anywhere on this PC as the user — every drive and folder (e.g. /mnt)${R.level === "ask" ? "; the user approves each edit and command" : ", without asking; be careful with destructive commands"}`;
  pi.on("before_agent_start", async (event: any) => {
    const localLine = `Current working directory: ${process.cwd()}`;
    const line = `Current working directory: ${where}${R.net === false ? ". Commands have NO internet access (the user turned it off) — don't try to download or install anything; say so if a task needs the internet" : ""}`;
    return { systemPrompt: event.systemPrompt.includes(localLine) ? event.systemPrompt.replace(localLine, line) : `${event.systemPrompt}\n\n${line}` };
  });
  // "Ask before acting": edits and commands need the user's OK (shown in the app and as a phone notification).
  if (R.level === "ask") {
    pi.on("tool_call", async (event: any, ctx: any) => {
      const n = event.toolName, i = event.input || {};
      if (!["bash", "write", "edit"].includes(n)) return;
      const title = n === "bash" ? "Run this command?" : n === "write" ? "Write this file?" : "Edit this file?";
      const what = n === "bash" ? `$ ${i.command}` : `${i.path}${n === "write" ? ` (${String(i.content ?? "").length} characters)` : ""}`;
      const ok = await ctx.ui.confirm(title, `${what}\n\non ${R.nodeName}`);
      if (!ok) return { block: true, reason: "The user said no. Ask them what they'd like instead." };
    });
  }
}

// ---- send_file: hand the user a file to download (the app shows a card with a Download button) ----
function setupSendFile(pi: any) {
  pi.registerTool({
    name: "send_file",
    label: "Send file",
    description:
      "Give the user a file to download: it appears in the chat as a file card with a Download button, on their phone or PC. " +
      "Use it when you've made or found a file the user wants to keep or open elsewhere (a document, export, image, archive…). Call it once per file.",
    promptSnippet: "Give the user a file to download",
    parameters: Type.Object({
      path: Type.String({ description: "The file's path (absolute, or relative to the working folder)" }),
      note: Type.Optional(Type.String({ description: "Optional one-line description shown on the card" })),
    }),
    async execute(_id: string, params: any, signal: AbortSignal) {
      const p = String(params.path || "");
      let full: string, size: number | null = null;
      if (REMOTE) {
        full = p.startsWith("/") || p.startsWith("~") ? p : `${REMOTE.cwd.replace(/\/+$/, "")}/${p}`;
        const r = await fetch(REMOTE.url + "/remote/fs", { method: "POST", signal, headers: { authorization: `Bearer ${REMOTE.token}`, "content-type": "application/json" }, body: JSON.stringify({ op: "access", path: full, root: REMOTE.root || undefined }) });
        if (!r.ok) throw new Error(`No file at ${full} on ${REMOTE.nodeName}.`);
      } else {
        full = resolvePath(process.cwd(), p);
        let st: any = null;
        try { st = statSync(full); } catch {}
        if (!st?.isFile()) throw new Error(`No file at ${full}.`);
        size = st.size;
      }
      return { content: [{ type: "text", text: `Shown to the user with a Download button: ${full}${size != null ? ` (${size} bytes)` : ""}.` }], details: { path: full, size } };
    },
  });
}

// ---- Notes: the user's Obsidian vault (Markdown notes on one of their computers), through Pi Studio ----
function setupNotes(pi: any) {
  const run = async (op: string, args: any, signal?: AbortSignal) => {
    const r = await bus("/bus/notes", { op, args }, signal);
    if (r.error) throw new Error(r.error);
    return { content: [{ type: "text", text: r.text }], details: {} };
  };
  pi.registerTool({
    name: "notes_search",
    label: "Search notes",
    description: "Search the user's notes (their Obsidian vault) by title and content. Returns the best-matching notes with a snippet. Use it to find what the user has written about something before answering or writing about it.",
    promptSnippet: "Search the user's Obsidian notes",
    parameters: Type.Object({ query: Type.String({ description: "Words to look for" }) }),
    execute: (_id: string, p: any, signal: AbortSignal) => run("search", { query: p.query }, signal),
  });
  pi.registerTool({
    name: "notes_read",
    label: "Read note",
    description: "Read one of the user's notes in full, with the notes it links to ([[links]]) and the notes that link back to it. `note` is a title, a [[link]], or a path inside the vault.",
    promptSnippet: "Read a note from the user's Obsidian vault",
    parameters: Type.Object({ note: Type.String({ description: "Note title, [[link]] or path in the vault" }) }),
    execute: (_id: string, p: any, signal: AbortSignal) => run("read", { note: p.note }, signal),
  });
  pi.registerTool({
    name: "notes_write",
    label: "Write note",
    description: "Create a note in the user's Obsidian vault, add to the end of one, or replace one. Write Markdown; link related notes with [[Note title]]. Use append to add to an existing note (e.g. a running log or memory) rather than replacing it.",
    promptSnippet: "Write or add to a note in the user's Obsidian vault",
    parameters: Type.Object({
      note: Type.String({ description: "Note title or path in the vault (folders are created as needed)" }),
      content: Type.String({ description: "Markdown to write" }),
      mode: Type.Optional(Type.String({ description: "create (default; fails if the note exists), append, or replace" })),
    }),
    execute: (_id: string, p: any, signal: AbortSignal) => run("write", { note: p.note, content: p.content, mode: p.mode || "create" }, signal),
  });
  pi.registerTool({
    name: "notes_recent",
    label: "Recent notes",
    description: "List the user's most recently edited notes, to see what's in their vault.",
    promptSnippet: "List recent notes in the user's Obsidian vault",
    parameters: Type.Object({}),
    execute: (_id: string, _p: any, signal: AbortSignal) => run("recent", {}, signal),
  });
}

// ---- Loop guard ----
// Small models in long chats can get stuck redoing the same steps (e.g. re-reading the same file sections over
// and over). Within one task, a repeat of an identical call with nothing written or edited since is blocked with a
// nudge to move on; if the model keeps at it, the run is stopped.
const READ_ONLY_BASH = /^\s*(sed\s+-n|cat|head|tail|less|grep|rg|ls|find|wc|stat|file|tree)\b/;
function setupLoopGuard(pi: any) {
  const seen = new Map<string, number>();
  let blocked = 0;
  pi.on("agent_start", () => { seen.clear(); blocked = 0; });
  pi.on("tool_call", async (event: any, ctx: any) => {
    const n = event.toolName, i = event.input || {};
    if (n === "write" || n === "edit") { seen.clear(); return; } // files changed: earlier output may be stale now
    const key = `${n} ${JSON.stringify(i)}`;
    const count = (seen.get(key) || 0) + 1;
    seen.set(key, count);
    const readOnly = n !== "bash" || READ_ONLY_BASH.test(String(i.command || ""));
    if (count < (readOnly ? 2 : 3)) return;
    if (++blocked >= 6) {
      ctx.abort?.();
      return { block: true, reason: "Stopped: this task kept repeating the same steps." };
    }
    return {
      block: true,
      reason: `Loop check: you already made this exact ${n} call ${count - 1} time${count > 2 ? "s" : ""} in this task and nothing has been written or edited since, so its output above is unchanged. Don't repeat it. Use what you already have and move on to the next step (if you were reading to prepare, start the actual work now).`,
    };
  });
}

export default function (pi: any) {
  if (REMOTE) setupRemote(pi, REMOTE);
  setupLoopGuard(pi);
  setupSendFile(pi);
  if (BUS && process.env.PI_STUDIO_NOTES) setupNotes(pi);
  // ---- 1. usage limits ----
  pi.on("after_provider_response", (event: any, ctx: any) => {
    const picked: Record<string, string> = {};
    for (const [k, v] of headerEntries(event.headers)) {
      if (/ratelimit|rate-limit|retry-after|quota|x-usage/i.test(k)) picked[k.toLowerCase()] = v;
    }
    if (!Object.keys(picked).length && event.status < 400) return;
    try {
      ctx.ui.setStatus(
        "pi-studio:limits",
        JSON.stringify({ provider: ctx.model?.provider, model: ctx.model?.id, status: event.status, headers: picked, at: Date.now() }),
      );
    } catch {}
  });

  if (!BUS) return;

  // ---- 2. agent messaging ----
  pi.registerTool({
    name: "list_agents",
    label: "List agents",
    description: "List what you can message in Pi Studio: the other agents, plus recent chats (Claude, ChatGPT, local models) and Claude Code chats on the user's computers.",
    promptSnippet: "List the agents and chats you can message",
    parameters: Type.Object({}),
    async execute() {
      const { agents, text: listing } = await bus("/bus/agents");
      const others = agents.filter((a: any) => a.id !== SELF);
      const text = listing ? listing : others.length
        ? others.map((a: any) => `- ${a.name} (id ${a.id}) — folder ${a.workspace} — ${a.busy ? "busy" : "idle"}${a.model ? ` — model ${a.model}` : ""}`).join("\n")
        : "No other agents are running. The user can add agents in Pi Studio's sidebar.";
      return { content: [{ type: "text", text }], details: { agents: others } };
    },
  });

  pi.registerTool({
    name: "message_agent",
    label: "Message agent",
    description:
      "Send a message to another agent or chat in Pi Studio — an agent by name, or any chat (including Claude Code chats on the user's computers) by words from its title, e.g. \"farmer\" or \"Pi.Dev\". " +
      "With wait_for_reply=true, this waits until that agent finishes and returns its final reply.",
    promptSnippet: "Send a message or task to another Pi agent and optionally wait for its reply",
    promptGuidelines: [
      "Use list_agents before message_agent when you don't know the other agents' names.",
      "When the user asks you to ask, tell or check with another chat (\"ask the Claude chat what it did\"), use message_agent with words from that chat's title.",
      "Use message_agent to delegate work that belongs in another agent's folder, or to ask another agent a question; give it full context because it cannot see your conversation.",
    ],
    parameters: Type.Object({
      agent: Type.String({ description: "Agent name, or words from the chat's title (see list_agents)" }),
      message: Type.String({ description: "The message or task. Include all context the other agent needs." }),
      wait_for_reply: Type.Optional(Type.Boolean({ description: "Wait for the agent to finish and return its reply (default true)" })),
    }),
    async execute(_id: string, params: any, signal: AbortSignal, onUpdate: any) {
      const wait = params.wait_for_reply !== false;
      onUpdate?.({ content: [{ type: "text", text: wait ? `Waiting for ${params.agent} to reply…` : `Sending to ${params.agent}…` }], details: {} });
      const r = await bus("/bus/send", { from: SELF, to: params.agent, message: params.message, wait }, signal);
      const text = wait ? `Reply from ${r.to}:\n\n${r.reply ?? "(no text reply)"}` : `Delivered to ${r.to}.`;
      return { content: [{ type: "text", text }], details: { to: r.to, reply: r.reply } };
    },
  });

  // ---- 3. Claude helper: a stronger model to turn to when stuck (like a subagent) ----
  pi.registerTool({
    name: "ask_claude",
    label: "Ask Claude",
    description:
      "Get help from Claude — a much stronger model, running as Claude Code on the user's PC — with something you can't solve well yourself. " +
      "Claude starts fresh and can't see this conversation, so describe the goal, the relevant details (code, errors, file paths) and what you already tried. " +
      "Claude can read files on that PC and asks the user before editing or running anything. Returns Claude's answer. It uses the user's Claude plan, so don't use it for easy things.",
    promptSnippet: "Ask Claude (a stronger model) for help when stuck",
    promptGuidelines: [
      "Use ask_claude when you've tried twice and still can't get something right, when accuracy really matters and you're unsure, or when the user tells you to ask Claude.",
      "Don't use ask_claude for things you can do yourself.",
      "Give ask_claude the full picture — it can't see this chat.",
    ],
    parameters: Type.Object({
      task: Type.String({ description: "What you need from Claude, with all the context it needs and what you already tried" }),
      folder: Type.Optional(Type.String({ description: "A folder on the user's PC for Claude to look at, if the task is about files there" })),
    }),
    async execute(_id: string, params: any, signal: AbortSignal, onUpdate: any) {
      onUpdate?.({ content: [{ type: "text", text: "Asking Claude…" }], details: {} });
      const r = await bus("/bus/claude", { from: SELF, task: params.task, folder: params.folder }, signal);
      return {
        content: [{ type: "text", text: `Claude's answer:\n\n${r.reply || "(no answer)"}` }],
        details: { helper: true, sessionId: r.sessionId, nodeId: r.nodeId, nodeName: r.nodeName, cwd: r.cwd, reply: r.reply },
      };
    },
  });
}
