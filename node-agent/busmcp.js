#!/usr/bin/env node
// A tiny MCP server (stdio, no dependencies) that Pi Studio gives every Claude Code chat it hosts, so Claude can
// list and message your other chats — Pi agents, local-model chats, ChatGPT chats… Requests go to this chat's
// host (cchost.js) over its private socket; Pi Studio's server picks them up and delivers them.
"use strict";
const http = require("http");

// Inside a Pi Studio Claude Code chat: talk to that chat's host. Anywhere else on the PC (Antigravity, another
// CLI): use the PC agent's private relay socket, which Pi Studio's server listens on.
const os = require("os"), path = require("path");
const RELAY = !process.env.PI_CC_SOCK;
const SOCK = process.env.PI_CC_SOCK || process.env.PI_BUS_SOCK || path.join(os.homedir(), ".config", "pi-node", "bus.sock");
const FROM = { app: process.env.PI_BUS_APP || "Antigravity", cwd: process.cwd() };
const NOTE_TOOLS = [
  {
    name: "notes_search",
    description: "Search the user's notes (their Obsidian vault, kept by Pi Studio) by title and content. Returns the best matches with a snippet. Use it to find what the user has written about something.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Words to look for" } }, required: ["query"], additionalProperties: false },
  },
  {
    name: "notes_read",
    description: "Read one of the user's notes in full, with the notes it links to ([[links]]) and the notes linking back to it. `note` is a title, a [[link]], or a path inside the vault.",
    inputSchema: { type: "object", properties: { note: { type: "string", description: "Note title, [[link]] or path in the vault" } }, required: ["note"], additionalProperties: false },
  },
  {
    name: "notes_write",
    description: "Create a note in the user's Obsidian vault, add to the end of one (append), or replace one. Write Markdown; link related notes with [[Note title]].",
    inputSchema: {
      type: "object",
      properties: {
        note: { type: "string", description: "Note title or path in the vault (folders are created as needed)" },
        content: { type: "string", description: "Markdown to write" },
        mode: { type: "string", enum: ["create", "append", "replace"], description: "create (default; fails if the note exists), append, or replace" },
      },
      required: ["note", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "notes_recent",
    description: "List the user's most recently edited notes, to see what's in their vault.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];
const TOOLS = [
  ...NOTE_TOOLS,
  {
    name: "send_file",
    description:
      "Give the user a file to download: it appears in the chat as a file card with a Download button, on their phone or PC. " +
      "Use it when you've made or found a file the user wants to keep or open elsewhere (a document, export, image, archive…). Call it once per file.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "The file's path (absolute, or relative to the working folder)" },
        note: { type: "string", description: "Optional one-line description shown on the card" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "list_chats",
    description:
      "List the other chats and agents in Pi Studio that you can message: Pi agents and recent Pi chats (Claude, ChatGPT, local models on the user's PCs…), with the model each one uses.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "message_chat",
    description:
      "Send a message to another Pi Studio chat or agent and wait for its reply. `chat` can be an agent's name or part of a chat's title (e.g. \"farmer\"). " +
      "The other chat cannot see this conversation, so include the context it needs. Its reply is saved in that chat too, so the user sees the exchange in both places.",
    inputSchema: {
      type: "object",
      properties: {
        chat: { type: "string", description: "Agent name, or words from the chat's title" },
        message: { type: "string", description: "What to say or ask" },
      },
      required: ["chat", "message"],
      additionalProperties: false,
    },
  },
  {
    name: "app_devices",
    description: "List the Pi Studio apps (the user's phone or PC app) that have given THIS chat remote control, for debugging the app without USB.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "app_eval",
    description:
      "Run JavaScript inside the Pi Studio app's page on the user's phone or PC (only if the app gave this chat control) and return the result as text. " +
      "Use it to inspect or drive the UI (read the DOM, click buttons, call app functions). Async code is fine; `return` a value or end with an expression.",
    inputSchema: {
      type: "object",
      properties: { js: { type: "string", description: "JavaScript to run in the app" }, device: { type: "string", description: "Which app, if more than one (part of its name)" } },
      required: ["js"],
      additionalProperties: false,
    },
  },
  {
    name: "app_screenshot",
    description: "Take a screenshot of the Pi Studio app's screen on the user's phone or PC (only if the app gave this chat control).",
    inputSchema: { type: "object", properties: { device: { type: "string", description: "Which app, if more than one" } }, additionalProperties: false },
  },
];

function ask(kind, args) {
  return new Promise((resolve) => {
    if (!SOCK) return resolve({ error: "Not running inside Pi Studio." });
    const body = JSON.stringify(RELAY ? { kind, args, from: FROM } : { kind, args });
    const req = http.request({ socketPath: SOCK, path: "/bus", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      let d = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (d += c));
      res.on("end", () => { try { resolve(JSON.parse(d)); } catch { resolve({ error: d || `HTTP ${res.statusCode}` }); } });
    });
    req.on("error", (e) => resolve({ error: RELAY ? `Couldn't reach Pi Studio on this PC (is the Pi Studio agent running?): ${e.message}` : `Couldn't reach the Pi Studio chat host: ${e.message}` }));
    req.end(body);
  });
}

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
    if (line) handle(line);
  }
});
process.stdin.on("end", () => process.exit(0));

async function handle(line) {
  let m; try { m = JSON.parse(line); } catch { return; }
  const reply = (result) => out({ jsonrpc: "2.0", id: m.id, result });
  if (m.id === undefined) return; // notifications
  switch (m.method) {
    case "initialize":
      return reply({ protocolVersion: m.params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "pistudio", version: "1.0.0" } });
    case "ping": return reply({});
    case "tools/list": return reply({ tools: RELAY ? TOOLS.filter((t) => !t.name.startsWith("app_") && !t.name.startsWith("notes_") && t.name !== "send_file") : TOOLS });
    case "tools/call": {
      const name = m.params?.name, args = m.params?.arguments || {};
      if (!TOOLS.some((t) => t.name === name)) return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: `Unknown tool ${name}` } });
      if (name === "send_file") { // checked here; the chat view draws the card from this call
        const full = path.resolve(process.cwd(), String(args.path || "").replace(/^~(?=\/|$)/, os.homedir()));
        let st = null;
        try { st = require("fs").statSync(full); } catch {}
        if (!st || !st.isFile()) return reply({ content: [{ type: "text", text: `No file at ${full}.` }], isError: true });
        return reply({ content: [{ type: "text", text: `Shown to the user with a Download button: ${full} (${st.size} bytes).` }] });
      }
      const r = await ask(name === "list_chats" ? "list" : name === "message_chat" ? "send" : name, args);
      const content = [{ type: "text", text: r.error ? r.error : r.text }];
      if (r.image && !r.error) content.push({ type: "image", data: r.image, mimeType: r.mime || "image/jpeg" });
      return reply({ content, isError: !!r.error });
    }
    default:
      return out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
  }
}
