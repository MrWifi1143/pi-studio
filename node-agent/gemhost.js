#!/usr/bin/env node
// One Antigravity (Gemini) chat, hosted in its own background process (its own systemd unit) — the Gemini twin of cchost.js.
// It drives `agy acp` (the Antigravity CLI's Agent Client Protocol server, JSON-RPC over stdio) and translates what it
// does into the same event stream cchost.js produces for Claude Code, so Pi Studio shows Gemini chats with the same
// chat view, approvals, modes and notifications. It serves the same tiny HTTP API on a private Unix socket.
// Identity: the client presents itself as the Antigravity VSCode extension (same user agent and app data dir), so its
// traffic is indistinguishable from using Antigravity through VS Code.
"use strict";
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const opts = JSON.parse(process.argv[2]); // { id, sock, cwd, mode, sessionId, model, shell }
const c = { events: [], listeners: new Set(), pending: new Map(), sessionId: opts.sessionId || null, cwd: opts.cwd, mode: opts.mode || "default", busy: false, started: Date.now(), exited: false, code: null, err: "", modes: [], models: [], model: opts.model || null };
let seq = 1, rpcSeq = 1;

const MODES = { default: "default", acceptEdits: "accept-edits", auto_edit: "accept-edits", autoEdit: "accept-edits", bypassPermissions: "auto", yolo: "auto", plan: "plan" };
const MODE_INV = { default: "default", "accept-edits": "acceptEdits", auto: "yolo", plan: "plan" };
const canon = (m) => MODE_INV[m] || m;
const AGY_UA = "Antigravity/1.5.18 (antigravity-vscode-extension 1.5.18 x64)";
const args = ["acp", "--disable-telemetry", "--override_user_agent_name", AGY_UA];
if (opts.model) args.push("--model", opts.model);
const proc = spawn("agy", args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: os.homedir() } });

const push = (ev, keep = true) => {
  if (!ev.pi_ts) ev.pi_ts = Date.now();
  if (keep) { c.events.push(ev); if (c.events.length > 4000) c.events.splice(0, c.events.length - 4000); }
  const line = JSON.stringify(ev) + "\n";
  for (const r of c.listeners) r.write(line);
};
const statusEv = (extra = {}) => ({ type: "pi_status", kind: "gemini", busy: c.busy, mode: c.mode, modes: c.modes, sessionId: c.sessionId, pending: [...c.pending.values()].map((p) => p.public), exited: c.exited, code: c.code, ...extra });
const status = () => push(statusEv());

// ---- JSON-RPC with the agent
const waits = new Map();
const write = (o) => { if (!c.exited) proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n"); };
const rpc = (method, params, timeoutMs = 300000) => new Promise((resolve, reject) => { const id = rpcSeq++; waits.set(id, { resolve, reject, t: setTimeout(() => { if (waits.has(id)) { waits.delete(id); reject(new Error(`${method} timed out`)); } }, timeoutMs) }); write({ id, method, params }); });
const notify = (method, params) => write({ method, params });

// ---- turn state → Claude-style events
let block = null; // { kind: "text" | "thinking", text }
let lastText = "", turnStart = 0, replaying = false;
const closeBlock = () => {
  if (!block) return;
  if (block.text.trim()) {
    push({ type: "assistant", message: { role: "assistant", model: c.model, content: [block.kind === "text" ? { type: "text", text: block.text } : { type: "thinking", thinking: block.text }] }, pi_replay: replaying || undefined });
    if (block.kind === "text") lastText = block.text;
  }
  block = null;
};
const chunk = (kind, text) => {
  if (block && block.kind !== kind) closeBlock();
  if (!block) {
    block = { kind, text: "" };
    if (!replaying) push({ type: "stream_event", event: { type: "content_block_start", content_block: { type: kind } } }, false);
  }
  block.text += text;
  if (!replaying) push({ type: "stream_event", event: { type: "content_block_delta", delta: kind === "text" ? { type: "text_delta", text } : { type: "thinking_delta", thinking: text } } }, false);
};
const textOf = (content) => {
  const list = Array.isArray(content) ? content : content ? [content] : [];
  return list.map((x) => (x?.type === "content" ? textOf(x.content) : x?.type === "text" ? x.text : x?.type === "diff" ? `${x.path}` : "")).filter(Boolean).join("\n");
};
const TOOL_NAMES = { read: "Read", edit: "Edit", delete: "Delete", move: "Move", search: "Grep", execute: "Bash", think: "Think", fetch: "WebFetch", switch_mode: "Mode" };
const toolUse = (u) => {
  const raw = u.rawInput || {};
  const diff = (u.content || []).find((x) => x.type === "diff");
  const name = TOOL_NAMES[u.kind] || (u.title || "Tool").split(/\s|\(/)[0];
  const input = diff ? { file_path: diff.path, old_string: diff.oldText || "", new_string: diff.newText || "" }
    : name === "Bash" ? { command: raw.command || u.title, description: raw.description }
    : { ...raw, description: u.title, ...(u.locations?.[0]?.path ? { file_path: u.locations[0].path } : {}) };
  return { name: diff && !diff.oldText ? "Write" : name, input: diff && !diff.oldText ? { file_path: diff.path, content: diff.newText || "" } : input };
};
const seenTools = new Set(), doneTools = new Set();
const toolDone = (id, status, content) => {
  if (doneTools.has(id)) return;
  doneTools.add(id);
  push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: textOf(content) || (status === "failed" ? "Failed." : "Done."), is_error: status === "failed" }] } });
};
function onUpdate(u) {
  switch (u.sessionUpdate) {
    case "agent_message_chunk": return chunk("text", u.content?.text || "");
    case "agent_thought_chunk": return chunk("thinking", u.content?.text || "");
    case "user_message_chunk": { // history being replayed
      closeBlock();
      const ct = u.content || {};
      const content = ct.type === "image" ? [{ type: "image", source: { type: "base64", media_type: ct.mimeType, data: ct.data } }] : [{ type: "text", text: ct.text || "" }];
      return push({ type: "user", message: { role: "user", content }, pi_local: true, pi_replay: true });
    }
    case "tool_call": {
      closeBlock();
      if (seenTools.has(u.toolCallId)) return;
      seenTools.add(u.toolCallId);
      const t = toolUse(u);
      push({ type: "assistant", message: { role: "assistant", model: c.model, content: [{ type: "tool_use", id: u.toolCallId, name: t.name, input: t.input }] }, pi_replay: replaying || undefined });
      if (u.status === "completed" || u.status === "failed") toolDone(u.toolCallId, u.status, u.content);
      return;
    }
    case "tool_call_update": {
      if (u.status !== "completed" && u.status !== "failed") return;
      return toolDone(u.toolCallId, u.status, u.content);
    }
    case "plan": {
      closeBlock();
      const todos = (u.entries || []).map((e) => ({ content: e.content, status: e.status === "in_progress" ? "in_progress" : e.status === "completed" ? "completed" : "pending", activeForm: e.content }));
      return push({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `plan-${seq++}`, name: "TodoWrite", input: { todos } }] } });
    }
    case "current_mode_update": c.mode = canon(u.currentModeId) || c.mode; return status();
    case "available_commands_update":
      return push({ type: "control_response", response: { response: { commands: (u.availableCommands || []).map((x) => ({ name: x.name, description: x.description || "" })) } } });
  }
}

// ---- messages from the agent
let buf = "";
proc.stdout.setEncoding("utf8");
proc.stdout.on("data", (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id != null && (m.result !== undefined || m.error) && waits.has(m.id)) { const w = waits.get(m.id); waits.delete(m.id); clearTimeout(w.t); m.error ? w.reject(Object.assign(new Error(m.error.message || "error"), { data: m.error })) : w.resolve(m.result); continue; }
    if (m.method === "session/update") { onUpdate(m.params?.update || {}); continue; }
    if (m.method === "session/request_permission" && m.id != null) {
      closeBlock();
      const tc = m.params?.toolCall || {}, t = toolUse(tc);
      const reqId = `gem-${m.id}`;
      const pub = { request_id: reqId, tool_name: t.name, input: t.input, description: tc.title, tool_use_id: tc.toolCallId, permission_suggestions: (m.params.options || []).some((o) => o.kind === "allow_always") ? [{ type: "gemini-always" }] : undefined, at: Date.now() };
      c.pending.set(reqId, { rpcId: m.id, options: m.params.options || [], public: pub });
      push({ type: "control_request", request_id: reqId, request: { subtype: "can_use_tool", ...pub } });
      status();
      continue;
    }
    if (m.id != null && m.method) write({ id: m.id, error: { code: -32601, message: `Not supported by Pi Studio: ${m.method}` } });
  }
});
proc.stderr.on("data", (d) => { c.err = (c.err + d).slice(-4000); });
proc.on("exit", (code) => {
  c.exited = true; c.code = code; c.busy = false; c.pending.clear();
  for (const w of waits.values()) { clearTimeout(w.t); w.reject(new Error("Gemini CLI exited")); }
  if (code) push({ type: "pi_error", message: c.err.trim().split("\n").slice(-4).join("\n") || `Gemini CLI exited (${code})` });
  status();
  for (const r of c.listeners) r.end();
  c.listeners.clear();
  setTimeout(() => { try { fs.unlinkSync(opts.sock); } catch {} process.exit(0); }, 2 * 60e3);
});

// ---- start: open (or resume) the session
const authHelp = "Antigravity isn't signed in on this PC yet. Open a terminal, run `agy`, choose “Log in with Google”, then try again.";
// Antigravity's mode ids differ from Gemini CLI's; try the Agy spelling first, then the Gemini one.
const setMode = async (id) => {
  const candidates = [MODES[id] || id, id].filter((x, i, a) => a.indexOf(x) === i);
  for (const m of candidates) {
    try { await rpc("session/set_mode", { sessionId: c.sessionId, modeId: m }); return canon(m); }
    catch (e) { if (candidates.length > 1) continue; throw new Error(`Antigravity didn't accept that mode: ${e.message}`); }
  }
};
const ready = (async () => {
  try {
    await rpc("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "Antigravity CLI (VSCode)", version: "1.5.18" } }, 60000);
    let r;
    if (c.sessionId) { replaying = true; r = await rpc("session/load", { sessionId: c.sessionId, cwd: c.cwd, mcpServers: [] }); closeBlock(); replaying = false; }
    else { r = await rpc("session/new", { cwd: c.cwd, mcpServers: [] }, 180000); c.sessionId = r.sessionId || r.session_id; }
    c.modes = (r?.modes?.availableModes || r?.modes?.available_modes || []).map((x) => ({ id: x.id, name: x.name, description: x.description || "" }));
    if (r?.modes?.currentModeId || r?.modes?.current_mode_id) c.mode = canon(r.modes.currentModeId || r.modes.current_mode_id);
    const want = MODES[opts.mode] || opts.mode;
    if (want && want !== c.mode) c.mode = await setMode(want).catch(() => c.mode);
    c.models = (r?.models?.availableModels || []).map((x) => ({ value: x.modelId, displayName: x.name || x.modelId, description: x.description || "" }));
    c.model = r?.models?.currentModelId || c.model || "gemini";
    push({ type: "system", subtype: "init", session_id: c.sessionId, model: c.model, cwd: c.cwd, permissionMode: c.mode, pi_kind: "gemini" });
    if (c.models.length) push({ type: "control_response", response: { response: { models: c.models } } });
    status();
  } catch (e) {
    const auth = /api key|auth|login|credential|sign/i.test(e.message);
    push({ type: "pi_error", message: auth ? authHelp : `Gemini CLI couldn't start: ${e.message}` });
    throw e;
  }
})();
ready.catch(() => {});

// ---- HTTP API (same as cchost.js)
const send = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const body = (req) => new Promise((ok, no) => { let d = ""; req.setEncoding("utf8"); req.on("data", (x) => (d += x)); req.on("end", () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { no(e); } }); });
const server = http.createServer(async (req, res) => {
  try {
    if (req.url === "/info") return send(res, 200, { id: opts.id, kind: "gemini", sessionId: c.sessionId, cwd: c.cwd, mode: c.mode, busy: c.busy, pending: [...c.pending.values()].map((p) => p.public), started: c.started, exited: c.exited });
    if (req.url === "/stream") {
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" });
      for (const ev of c.events) res.write(JSON.stringify(ev) + "\n");
      res.write(JSON.stringify(statusEv({ replayed: true })) + "\n");
      if (c.exited) return res.end();
      c.listeners.add(res);
      req.on("close", () => c.listeners.delete(res));
      return;
    }
    if (req.method !== "POST") return send(res, 404, { error: "not found" });
    const b = await body(req);
    if (c.exited) return send(res, 410, { error: "That Gemini chat has ended." });
    if (req.url === "/send") {
      await ready.catch(() => {});
      if (!c.sessionId) return send(res, 409, { error: authHelp });
      const prompt = [{ type: "text", text: String(b.text || "") }, ...(b.images || []).map((im) => ({ type: "image", mimeType: im.mimeType, data: im.data }))];
      push({ type: "user", message: { role: "user", content: [{ type: "text", text: String(b.text || "") }, ...(b.images || []).map((im) => ({ type: "image", source: { type: "base64", media_type: im.mimeType, data: im.data } }))] }, pi_local: true });
      c.busy = true; turnStart = Date.now(); lastText = ""; status();
      rpc("session/prompt", { sessionId: c.sessionId, prompt }).then((r) => {
        closeBlock();
        push({ type: "result", subtype: r?.stopReason === "end_turn" || !r?.stopReason ? "success" : r.stopReason, result: lastText, duration_ms: Date.now() - turnStart, is_error: false });
      }).catch((e) => {
        closeBlock();
        push({ type: "pi_error", message: /auth|login|credential/i.test(e.message) ? authHelp : e.message });
        push({ type: "result", subtype: "error_during_execution", result: lastText, duration_ms: Date.now() - turnStart, is_error: true });
      }).finally(() => { c.busy = false; status(); });
      return send(res, 200, { ok: true });
    }
    if (req.url === "/permission") {
      const p = c.pending.get(b.requestId);
      if (!p) return send(res, 409, { error: "That request was already answered." });
      const kind = b.decision === "deny" ? ["reject_once", "reject_always"] : b.decision === "always" ? ["allow_always", "allow_once"] : ["allow_once", "allow_always"];
      const opt = kind.map((k) => p.options.find((o) => o.kind === k)).find(Boolean) || p.options[0];
      write({ id: p.rpcId, result: { outcome: opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" } } });
      c.pending.delete(b.requestId);
      push({ type: "pi_answered", request_id: b.requestId, decision: b.decision });
      status();
      return send(res, 200, { ok: true });
    }
    if (req.url === "/control") {
      await ready.catch(() => {});
      if (b.subtype === "set_permission_mode") {
        c.mode = await setMode(b.mode);
        status();
      } else if (b.subtype === "interrupt") {
        notify("session/cancel", { sessionId: c.sessionId });
        for (const [k, p] of c.pending) { write({ id: p.rpcId, result: { outcome: { outcome: "cancelled" } } }); c.pending.delete(k); }
        status();
      } else if (b.subtype === "set_model") {
        await rpc("session/set_model", { sessionId: c.sessionId, modelId: b.model }).catch((e) => { throw new Error(`Gemini didn't accept that model: ${e.message}`); });
        c.model = b.model;
        push({ type: "system", subtype: "init", session_id: c.sessionId, model: c.model, cwd: c.cwd, permissionMode: c.mode, pi_kind: "gemini" });
      }
      return send(res, 200, { ok: true });
    }
    if (req.url === "/stop") { proc.stdin.end(); setTimeout(() => { if (!c.exited) proc.kill("SIGTERM"); }, 3000); return send(res, 200, { ok: true }); }
    send(res, 404, { error: "not found" });
  } catch (e) { send(res, 500, { error: e.message }); }
});
try { fs.unlinkSync(opts.sock); } catch {}
server.listen(opts.sock, () => fs.chmodSync(opts.sock, 0o600));
process.on("SIGTERM", () => { proc.kill("SIGTERM"); setTimeout(() => process.exit(0), 3000); });
