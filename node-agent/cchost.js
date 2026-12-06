#!/usr/bin/env node
// One Claude Code chat, hosted in its own background process (its own systemd unit), so it keeps running when
// the Pi Studio agent restarts or updates. It speaks the Agent SDK's stream-json protocol with Claude Code and
// serves a tiny HTTP API on a private Unix socket that the agent proxies.
"use strict";
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const opts = JSON.parse(process.argv[2]); // { id, sock, cwd, mode, sessionId, model, shell }
const c = { events: [], listeners: new Set(), pending: new Map(), sessionId: opts.sessionId || null, cwd: opts.cwd, mode: opts.mode || "default", busy: false, started: Date.now(), exited: false, code: null, buf: "", err: "" };
let seq = 1;

const args = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--include-partial-messages", "--permission-prompt-tool=stdio"];
if (opts.mode && opts.mode !== "default") args.push("--permission-mode", opts.mode);
if (opts.sessionId) args.push("--resume", opts.sessionId);
if (opts.sessionId && opts.fork) args.push("--fork-session");
if (opts.sessionId && opts.at) args.push("--resume-session-at", opts.at);
if (opts.model) args.push("--model", opts.model);
// Pi Studio's chat-to-chat tools (list_chats, message_chat), served by busmcp.js and delivered by the server.
const BUSMCP = path.join(__dirname, "busmcp.js");
if (fs.existsSync(BUSMCP)) {
  args.push("--mcp-config", JSON.stringify({ mcpServers: { pistudio: { type: "stdio", command: process.execPath, args: [BUSMCP], env: { PI_CC_SOCK: opts.sock } } } }));
  args.push("--allowedTools", "mcp__pistudio__list_chats mcp__pistudio__send_file mcp__pistudio__notes_search mcp__pistudio__notes_read mcp__pistudio__notes_recent");
}
const proc = spawn(opts.shell || "/bin/bash", ["-lc", `exec claude ${args.map((a) => `'${a}'`).join(" ")}`], { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: os.homedir(), MCP_TOOL_TIMEOUT: "1800000" } });

const write = (o) => { if (!c.exited) proc.stdin.write(JSON.stringify(o) + "\n"); };
const push = (ev, keep = true) => {
  if (!ev.pi_ts) ev.pi_ts = Date.now(); // when it really happened, so replays show true durations
  if (keep) { c.events.push(ev); if (c.events.length > 4000) c.events.splice(0, c.events.length - 4000); }
  const line = JSON.stringify(ev) + "\n";
  for (const r of c.listeners) r.write(line);
};
const statusEv = (extra = {}) => ({ type: "pi_status", busy: c.busy, mode: c.mode, sessionId: c.sessionId, pending: [...c.pending.values()], exited: c.exited, code: c.code, ...extra });
const status = () => push(statusEv());
const busWait = new Map(); // pi_bus request id -> reply callback
const ctlWait = new Map(); // request_id -> resolve, for controls whose answer we report back
const request = (request) => {
  const request_id = `pi-${seq++}`;
  write({ type: "control_request", request_id, request });
  return new Promise((resolve) => { ctlWait.set(request_id, resolve); setTimeout(() => { if (ctlWait.delete(request_id)) resolve({ subtype: "timeout" }); }, 8000); });
};

proc.stdout.setEncoding("utf8"); // keeps multi-byte characters intact across chunks
proc.stdout.on("data", (d) => {
  c.buf += d;
  let nl;
  while ((nl = c.buf.indexOf("\n")) !== -1) {
    const line = c.buf.slice(0, nl).trim(); c.buf = c.buf.slice(nl + 1);
    if (!line) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === "keep_alive") continue;
    if (ev.type === "control_request" && ev.request?.subtype === "can_use_tool") { c.pending.set(ev.request_id, { request_id: ev.request_id, ...ev.request, at: Date.now() }); push(ev); status(); continue; }
    if (ev.type === "control_request") { write({ type: "control_response", response: { subtype: "error", request_id: ev.request_id, error: "Not supported by Pi Studio" } }); continue; }
    if (ev.type === "control_response" && (ev.response?.response?.models || ev.response?.response?.commands)) c.setup = ev; // kept for replays (see /stream)
    if (ev.type === "control_response" && ctlWait.has(ev.response?.request_id)) { const r = ctlWait.get(ev.response.request_id); ctlWait.delete(ev.response.request_id); r(ev.response); }
    if (ev.type === "control_cancel_request") { c.pending.delete(ev.request_id); push(ev); status(); continue; }
    if (ev.type === "system" && ev.subtype === "init") { c.sessionId = ev.session_id || c.sessionId; if (ev.permissionMode) c.mode = ev.permissionMode === "manual" ? "default" : ev.permissionMode; }
    if (ev.type === "result") c.busy = false;
    push(ev, ev.type !== "stream_event");
    if (ev.type === "result" || (ev.type === "system" && ev.subtype === "init")) status();
  }
});
proc.stderr.on("data", (d) => { c.err = (c.err + d).slice(-4000); });
proc.on("exit", (code) => {
  c.exited = true; c.code = code; c.busy = false; c.pending.clear();
  // Ended on purpose (a finished helper, /exit): not an error, even if Claude Code had to be told twice to close.
  if (code && !c.stopRequested) push({ type: "pi_error", message: c.err.trim().split("\n").slice(-4).join("\n") || `Claude Code exited (${code})` });
  status();
  for (const r of c.listeners) r.end();
  c.listeners.clear();
  // Keep the transcript around for a while so a device can still see how it ended, then tidy up.
  setTimeout(() => { try { fs.unlinkSync(opts.sock); } catch {} process.exit(0); }, 2 * 60e3);
});
request({ subtype: "initialize", hooks: null });

const send = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const body = (req) => new Promise((ok, no) => { let d = ""; req.on("data", (x) => (d += x)); req.on("end", () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { no(e); } }); });
const server = http.createServer(async (req, res) => {
  try {
    if (req.url === "/info") return send(res, 200, { id: opts.id, sessionId: c.sessionId, cwd: c.cwd, mode: c.mode, busy: c.busy, pending: [...c.pending.values()], started: c.started, exited: c.exited });
    if (req.url === "/stream") {
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" });
      if (c.setup && !c.events.includes(c.setup)) res.write(JSON.stringify(c.setup) + "\n"); // models + commands, even in a long chat
      for (const ev of c.events) res.write(JSON.stringify(ev) + "\n");
      res.write(JSON.stringify(statusEv({ replayed: true })) + "\n");
      // Requests to other chats that haven't been answered yet (Pi Studio may have restarted): ask again.
      for (const w of busWait.values()) res.write(JSON.stringify(w.ev) + "\n");
      if (c.exited) return res.end();
      c.listeners.add(res);
      req.on("close", () => c.listeners.delete(res));
      return;
    }
    if (req.method !== "POST") return send(res, 404, { error: "not found" });
    const b = await body(req);
    // From busmcp.js: hand the request to Pi Studio (listening on /stream) and wait for its answer on /busreply.
    if (req.url === "/bus") {
      if (!c.listeners.size) return send(res, 200, { error: "Pi Studio's server isn't connected to this chat right now, so other chats can't be reached." });
      const reqId = `bus-${seq++}`;
      const ev = { type: "pi_bus", reqId, kind: b.kind, args: b.args || {} };
      const t = setTimeout(() => { if (busWait.delete(reqId)) send(res, 200, { error: "No answer from the other chat within 30 minutes." }); }, 30 * 60e3);
      busWait.set(reqId, { ev, cb: (r) => { clearTimeout(t); send(res, 200, r); } });
      res.on("close", () => { if (!res.writableEnded) { clearTimeout(t); busWait.delete(reqId); } });
      push(ev, false);
      return;
    }
    if (req.url === "/busreply") {
      const w = busWait.get(b.reqId);
      if (!w) return send(res, 409, { error: "That request is no longer waiting." });
      busWait.delete(b.reqId); w.cb(b.result || { error: "empty answer" });
      return send(res, 200, { ok: true });
    }
    if (c.exited) return send(res, 410, { error: "That Claude Code chat has ended." });
    if (req.url === "/send") {
      const content = [{ type: "text", text: String(b.text || "") }, ...(b.images || []).map((im) => ({ type: "image", source: { type: "base64", media_type: im.mimeType, data: im.data } }))];
      write({ type: "user", session_id: "", message: { role: "user", content }, parent_tool_use_id: null });
      c.busy = true;
      push({ type: "user", message: { role: "user", content }, pi_local: true }); // includes any images, so every device sees them
      status();
      return send(res, 200, { ok: true });
    }
    if (req.url === "/permission") {
      const r = c.pending.get(b.requestId);
      if (!r) return send(res, 409, { error: "That request was already answered." });
      const response = b.decision === "deny"
        ? { behavior: "deny", message: b.message || "The user said no.", toolUseID: r.tool_use_id, ...(b.interrupt ? { interrupt: true } : {}) }
        : { behavior: "allow", updatedInput: b.updatedInput || r.input, toolUseID: r.tool_use_id, ...(b.decision === "always" && r.permission_suggestions ? { updatedPermissions: r.permission_suggestions } : {}) };
      write({ type: "control_response", response: { subtype: "success", request_id: b.requestId, response } });
      c.pending.delete(b.requestId);
      push({ type: "pi_answered", request_id: b.requestId, decision: b.decision });
      status();
      return send(res, 200, { ok: true });
    }
    if (req.url === "/control") {
      if (b.subtype === "set_permission_mode") { request({ subtype: "set_permission_mode", mode: b.mode === "default" ? "manual" : b.mode }); c.mode = b.mode; status(); }
      else if (b.subtype === "interrupt") request({ subtype: "interrupt" });
      else if (b.subtype === "set_model") request({ subtype: "set_model", model: b.model });
      else if (b.subtype === "mcp_reconnect") { // reload a tool server (e.g. after Pi Studio's own tools were updated)
        const r = await request({ subtype: "mcp_reconnect", serverName: b.serverName || "pistudio" });
        if (r.subtype === "error") return send(res, 400, { error: r.error || "Claude Code couldn't reload that tool server." });
      }
      else if (b.subtype === "apply_flag_settings") {
        const r = await request({ subtype: "apply_flag_settings", settings: b.settings || {} });
        if (r.subtype === "error") return send(res, 400, { error: r.error || "Claude Code didn't accept that setting." });
        if (r.subtype === "timeout") return send(res, 504, { error: "Claude Code didn't confirm that change — try again in a moment." });
        push({ type: "pi_settings", settings: b.settings || {} });
      }
      return send(res, 200, { ok: true });
    }
    if (req.url === "/stop") { c.stopRequested = true; proc.stdin.end(); setTimeout(() => { if (!c.exited) proc.kill("SIGTERM"); }, 3000); return send(res, 200, { ok: true }); }
    send(res, 404, { error: "not found" });
  } catch (e) { send(res, 500, { error: e.message }); }
});
try { fs.unlinkSync(opts.sock); } catch {}
server.listen(opts.sock, () => fs.chmodSync(opts.sock, 0o600));
process.on("SIGTERM", () => { proc.kill("SIGTERM"); setTimeout(() => process.exit(0), 3000); });
