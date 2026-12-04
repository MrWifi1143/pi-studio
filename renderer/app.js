/* Pi Studio — renderer. Talks to the hub through window.bridge (IPC on desktop, WebSocket remotely). */
"use strict";

// ================================================================= utilities
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function svg(inner, cls) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 20 20");
  if (cls) s.setAttribute("class", cls);
  s.innerHTML = inner;
  return s;
}
const ICON = {
  caret: '<path d="m8 5 5 5-5 5"/>',
  bash: '<path d="m4.5 6 4 4-4 4M10.5 15h5"/>',
  read: '<path d="M6 3h5.5L15 6.5V17H6z"/><path d="M11 3v4h4"/>',
  write: '<path d="M6 3h5.5L15 6.5V17H6z"/><path d="M10.5 9.5v5M8 12h5"/>',
  edit: '<path d="m13 4.5 2.5 2.5L8 14.5l-3.2.7.7-3.2z"/>',
  search: '<circle cx="9" cy="9" r="4.5"/><path d="m12.5 12.5 3.5 3.5"/>',
  agent: '<path d="M3.5 10h9M9.5 6l4 4-4 4"/><circle cx="16" cy="10" r="1.3"/>',
  tool: '<circle cx="10" cy="10" r="2.8"/><path d="M10 3.5v2M10 14.5v2M3.5 10h2M14.5 10h2"/>',
  dots: '<circle cx="5" cy="10" r="1.1"/><circle cx="10" cy="10" r="1.1"/><circle cx="15" cy="10" r="1.1"/>',
  trash: '<path d="M4.5 6h11M8 6V4.5h4V6M6 6l.7 10h6.6L14 6"/>',
};
const fmtNum = (n) => (n == null || isNaN(n) ? "—" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "K" : String(Math.round(n)));
function ago(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  if (s < 86400 * 7) return Math.floor(s / 86400) + "d";
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b.type === "text").map((b) => b.text).join("\n") : "");
const call = (name, args) => window.bridge.call(name, args);
const tilde = (p) => (p && S.info ? p.replace(S.info.home, "~") : p || "");
const baseName = (p) => (p || "").split("/").filter(Boolean).pop() || "/";
// Speakers get distinct colors in the order they first appear.
const speakerColors = new Map();
function colorFor(key) {
  const pal = ["#4eb7dd", "#f0b44c", "#3fd1c0", "#b48cff", "#ff8fa3", "#8fe3b6", "#9ccbfb", "#ffcf70"];
  if (!speakerColors.has(key)) speakerColors.set(key, pal[speakerColors.size % pal.length]);
  return speakerColors.get(key);
}
const realModel = (m) => (m && m.provider && m.provider !== "unknown" ? m : null);
function openExternal(url) {
  if (window.bridge.desktop) call("openExternal", { url });
  else if (window.PiStudioApp?.openExternal) window.PiStudioApp.openExternal(url); // Android app: system browser
  else window.open(url, "_blank", "noopener");
}

// ================================================================= state
const S = {
  info: null,
  agents: new Map(), // id -> status
  agentId: null,
  state: null,
  models: [],
  commands: [],
  sessions: [],
  busy: false,
  dead: false,
  queueMode: "steer",
  images: [],
  files: [], // non-picture attachments: { name, size, path once uploaded, progress, error }
  outputs: new Map(),
  ext: new Map(), // agentId -> {status: Map, widgets: Map}
  stderr: [],
  stick: true,
  live: null,
  bash: new Map(),
  limits: {},
  limitDismissed: "",
  rtModels: [],
  unread: new Set(),
  health: {},
  fallback: null,
};
const isOffline = (provider) => S.health[provider] && !S.health[provider].online;
const agentName = (id) => S.agents.get(id)?.name || "agent";
const isPhone = () => !!S.agents.get(S.agentId)?.phone;
const appMode = () => !!window.bridge.app;
const deviceWord = () => (window.PiStudioApp?.isDesktop ? "computer" : "phone");
const serverOn = () => !appMode() || window.bridge.remoteState() === "on";
const extFor = (id) => { if (!S.ext.has(id)) S.ext.set(id, { status: new Map(), widgets: new Map() }); return S.ext.get(id); };

// ================================================================= images (tap to view full size)
function openImage(src) {
  const back = h("div", "lightbox");
  const img = h("img"); img.src = src;
  const bar = h("div", "lb-bar");
  const dl = h("a", "small-btn", "Save"); dl.href = src; dl.download = `image-${Date.now()}.${(src.match(/^data:image\/(\w+)/) || [])[1] || "png"}`;
  // In the phone apps, Save goes through the app (gallery on Android, share sheet on iPhone).
  dl.onclick = (e) => { if (window.PiStudioApp?.download) { e.preventDefault(); window.PiStudioApp.download(src); } };
  const x = h("button", "small-btn", "Close");
  bar.append(dl, x);
  back.append(img, bar);
  const close = () => { back.remove(); window.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  back.onclick = (e) => { if (e.target === back) close(); };
  x.onclick = close;
  window.addEventListener("keydown", onKey);
  document.body.append(back);
  zoomable(img);
}
// Zoom for the image viewer only (the rest of the app doesn't zoom): pinch or mouse wheel to zoom, drag to pan,
// double-tap / double-click to zoom into a spot and back out.
function zoomable(img) {
  let scale = 1, x = 0, y = 0;
  const apply = (anim) => { img.style.transition = anim ? "transform .2s ease" : "none"; img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`; img.style.cursor = scale > 1 ? "grab" : "zoom-in"; };
  // Zoom around a point on screen (cx, cy), keeping that point where it is.
  const zoomTo = (next, cx, cy, anim) => {
    next = Math.min(6, Math.max(1, next));
    const r = img.getBoundingClientRect(), ox = r.left + r.width / 2, oy = r.top + r.height / 2;
    const f = next / scale;
    x += (cx - ox) * (1 - f); y += (cy - oy) * (1 - f);
    scale = next;
    if (scale === 1) { x = 0; y = 0; }
    apply(anim);
  };
  img.style.touchAction = "none";
  img.draggable = false;
  apply();
  // touch: pinch, pan, double-tap
  let pts = new Map(), startDist = 0, startScale = 1, last = null, lastTap = 0;
  const mid = () => { const [a, b] = [...pts.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) }; };
  img.addEventListener("pointerdown", (e) => {
    img.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) { const m = mid(); startDist = m.d; startScale = scale; }
    last = { x: e.clientX, y: e.clientY };
  });
  img.addEventListener("pointermove", (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2 && startDist) { const m = mid(); zoomTo(startScale * (m.d / startDist), m.x, m.y); }
    else if (pts.size === 1 && scale > 1 && last) { x += e.clientX - last.x; y += e.clientY - last.y; apply(); }
    last = { x: e.clientX, y: e.clientY };
  });
  const up = (e) => {
    pts.delete(e.pointerId);
    if (pts.size < 2) startDist = 0;
    last = pts.size ? [...pts.values()][0] : null;
    if (e.type === "pointerup" && e.pointerType !== "mouse") {
      const now = Date.now();
      if (now - lastTap < 300) { zoomTo(scale > 1 ? 1 : 2.5, e.clientX, e.clientY, true); lastTap = 0; } else lastTap = now;
    }
  };
  img.addEventListener("pointerup", up);
  img.addEventListener("pointercancel", up);
  img.addEventListener("dblclick", (e) => zoomTo(scale > 1 ? 1 : 2.5, e.clientX, e.clientY, true));
  img.addEventListener("wheel", (e) => { e.preventDefault(); zoomTo(scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX, e.clientY); }, { passive: false });
}
// Pictures inside replies open in the viewer too.
document.addEventListener("click", (e) => {
  const im = e.target.closest?.(".md img");
  if (im && !im.closest(".lightbox") && im.src) { e.preventDefault(); openImage(im.src); }
});
function imgThumb(src, cls = "thumb") { const i = h("img", cls); i.src = src; i.loading = "lazy"; i.onclick = (e) => { e.stopPropagation(); openImage(src); }; return i; }

// ================================================================= markdown
marked.setOptions({ gfm: true, breaks: false });
function renderMd(el, text) {
  el._md = text || "";
  el.innerHTML = DOMPurify.sanitize(marked.parse(text || ""));
  for (const pre of el.querySelectorAll("pre")) {
    const b = h("button", "copy-code", "Copy");
    b.onclick = () => { navigator.clipboard.writeText(pre.querySelector("code")?.innerText ?? pre.innerText); b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1200); };
    pre.appendChild(b);
  }
}

// ================================================================= scrolling
const scroller = $("#scroller");
scroller.addEventListener("scroll", () => { S.stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 140; });
function autoscroll(force) { if (force) S.stick = true; if (S.stick) scroller.scrollTop = scroller.scrollHeight; }

// ================================================================= transcript
const AGENT_MSG = /^\[Message from agent "([^"]*)"[^\]]*\]\s*/;
// Messages between chats: "[Message from Claude Code "title" on Gaming PC …]", "[Message from chat "title" (model · …) …]".
const PEER_MSG = /^\[Message from (agent|Claude Code|chat) "([^"]*)"(?: \(([^)]*)\))?(?: on ([^\]—]+?))?(?: —[^\]]*)?\]\s*/;
function peerColor(kind, label = "") {
  if (kind === "Claude Code" || /Claude Code/.test(label)) return "#e08a5f";
  if (/local model/i.test(label)) return "#3fd1c0";
  if (/ChatGPT/.test(label)) return "#19c37d";
  if (/Gemini/.test(label)) return "#6d9cff";
  if (/Claude/.test(label)) return "#e08a5f";
  return "#9ccbfb";
}
function parsePeer(text) {
  const m = String(text || "").match(PEER_MSG);
  if (!m || (m[1] === "agent" && !m[3])) return null; // plain agent messages keep their own look
  const label = m[3] || (m[1] === "Claude Code" ? `Claude Code${m[4] ? " on " + m[4].trim() : ""}` : "");
  return { kind: m[1], name: m[2], label, color: peerColor(m[1], label), body: String(text).slice(m[0].length) };
}
// A message from another chat, shown with its sender (colored badge), not as if you typed it.
function peerBubble(p) {
  const w = h("div", "peer-msg");
  w.style.setProperty("--c", p.color);
  const hd = h("div", "peer-h");
  hd.append(h("i"), h("b", null, p.kind === "Claude Code" ? "Claude Code" : p.name), h("span", null, p.kind === "Claude Code" ? `· ${p.name}` : p.label ? `· ${p.label}` : ""));
  const md = h("div", "md"); renderMd(md, p.body);
  w.append(hd, md);
  return w;
}
const RT_MSG = /^\[Roundtable — you are ([^,\]]+)[^\]]*\]/;
function modelLabel(provider, id) {
  const m = S.models.find((x) => x.provider === provider && x.id === id);
  return m?.name || id || "model";
}
const T = {
  root: $("#transcript"),
  group: null,
  tools: new Map(),
  lastSpeaker: null,
  clear() { this.root.innerHTML = ""; this.group = null; this.tools.clear(); this.lastSpeaker = null; },
  closeGroup() { if (!this.group) return; this.group.el.classList.remove("live"); this.updateGroupLabel(this.group); this.group = null; },
  speaker(provider, model) {
    if (!model) return;
    const key = `${provider}/${model}`;
    if (key === this.lastSpeaker) return;
    this.lastSpeaker = key;
    this.closeGroup();
    const s = h("div", "speaker");
    s.style.setProperty("--c", colorFor(key));
    const b = h("b", null, modelLabel(provider, model));
    s.append(h("span", "sd"), b, h("span", null, provider));
    this.root.appendChild(s);
  },
  ensureGroup() {
    if (this.group) return this.group;
    const el = h("details", "tool-group");
    const sum = h("summary");
    const label = h("span", "label");
    sum.append(label, svg(ICON.caret, "caret"));
    const items = h("div", "items");
    el.append(sum, items);
    this.root.appendChild(el);
    this.group = { el, label, items, list: [] };
    return this.group;
  },
  updateGroupLabel(g) {
    const counts = {};
    for (const it of g.list) counts[it.kind] = (counts[it.kind] || 0) + 1;
    const words = { bash: ["Ran", "command"], read: ["Read", "file"], write: ["Wrote", "file"], edit: ["Edited", "file"], search: ["Searched", "time"], agent: ["Messaged", "agent"], tool: ["Used", "tool"] };
    const parts = Object.entries(counts).map(([k, n], i) => {
      const [verb, noun] = words[k] || words.tool;
      return `${i === 0 ? verb : verb.toLowerCase()} ${n} ${noun}${n === 1 ? "" : "s"}`;
    });
    const errs = g.list.filter((it) => it.error).length;
    g.label.textContent = parts.join(", ") + (errs ? ` · ${errs} failed` : "");
  },
  addUser(msg) {
    this.closeGroup();
    let text = textOf(msg.content);
    const peer = parsePeer(text);
    if (peer) { this.lastSpeaker = null; this.root.appendChild(peerBubble(peer)); return; }
    // Roundtable hand-offs read as a quiet divider rather than a user bubble.
    const rt = text.match(RT_MSG);
    if (rt) { this.addDivider(`Roundtable · ${rt[1]} answers`); return; }
    this.lastSpeaker = null;
    const wrap = h("div", "msg-user");
    const col = h("div");
    Object.assign(col.style, { maxWidth: "80%", display: "flex", flexDirection: "column", alignItems: "flex-end" });
    const am = text.match(AGENT_MSG);
    if (am) {
      text = text.replace(AGENT_MSG, "");
      wrap.classList.add("agent-msg");
      const tag = h("div", "from-agent");
      const dot = h("i");
      const from = [...S.agents.values()].find((a) => a.name === am[1]);
      dot.style.setProperty("--c", from?.color || "var(--accent)");
      tag.append(dot, h("span", null, am[1] === "user" ? "Forwarded by you" : `From agent ${am[1]}`));
      col.appendChild(tag);
    }
    const imgs = Array.isArray(msg.content) ? msg.content.filter((b) => b.type === "image") : [];
    if (imgs.length) {
      const row = h("div", "imgs");
      for (const im of imgs) row.appendChild(imgThumb(`data:${im.mimeType};base64,${im.data}`, ""));
      col.appendChild(row);
    }
    if (text) {
      const b = h("div", "bubble", text);
      b.style.maxWidth = "100%";
      col.appendChild(b);
      if (!am) {
        const acts = h("div", "msg-acts");
        const cp = h("button", "msg-act", "Copy");
        cp.onclick = () => { navigator.clipboard.writeText(text); toast("Copied.", "info"); };
        const rw = h("button", "msg-act", "↶ Edit from here");
        rw.title = "Go back to this message, change it and continue — in a copy, so this chat stays as it was";
        rw.onclick = () => editFromHere(text);
        acts.append(cp, rw);
        queueMicrotask(() => col.appendChild(acts));
      }
      if (text.length > 1200) {
        b.classList.add("collapsed");
        const more = h("button", "more-btn", "Show more");
        more.onclick = () => { b.classList.toggle("collapsed"); more.textContent = b.classList.contains("collapsed") ? "Show more" : "Show less"; };
        col.appendChild(more);
      }
    }
    wrap.appendChild(col);
    this.root.appendChild(wrap);
  },
  addText(text) { this.closeGroup(); const el = h("div", "md"); renderMd(el, text); this.root.appendChild(el); return el; },
  addThinking(text, live) {
    this.closeGroup();
    const d = h("details", "thinking");
    const sum = h("summary");
    const lbl = h("span", null, live ? "Thinking…" : "Thought process");
    sum.append(lbl, svg(ICON.caret, "caret"));
    const body = h("div", "body", text || "");
    d.append(sum, body);
    this.root.appendChild(d);
    return { el: d, body, lbl };
  },
  toolItem(callBlk, { live } = {}) {
    if (this.tools.has(callBlk.id)) return this.tools.get(callBlk.id);
    // A Claude helper is shown on its own (like a subagent card), not folded into "Used N tools".
    const solo = callBlk.name === "ask_claude" || callBlk.name === "send_file";
    if (solo) this.closeGroup();
    const g = solo ? (() => { const el = h("div", "helper-wrap"); this.root.appendChild(el); return { el, label: h("span"), items: el, list: [] }; })() : this.ensureGroup();
    const el = h("div", "tool-item");
    const head = h("button", "tool-head");
    const ic = h("span", "ic"), desc = h("span", "desc"), st = h("span", "st");
    head.append(ic, desc, st);
    const body = h("div", "tool-body");
    el.append(head, body);
    head.onclick = () => el.classList.toggle("open");
    g.items.appendChild(el);
    const item = { id: callBlk.id, name: callBlk.name, args: callBlk.arguments || {}, el, ic, desc, st, body, kind: "tool", group: g, output: "", error: false };
    g.list.push(item);
    this.tools.set(callBlk.id, item);
    this.setToolArgs(item, item.args);
    if (live) { g.el.classList.add("live"); el.classList.add("running"); st.textContent = "…"; }
    if (solo) el.classList.add("open");
    this.updateGroupLabel(g);
    return item;
  },
  setToolArgs(item, args) {
    item.args = args || {};
    const name = item.name, a = item.args;
    const kind = name === "bash" ? "bash" : name === "read" ? "read" : name === "write" ? "write" : name === "edit" ? "edit"
      : name === "message_agent" || name === "list_agents" ? "agent" : name === "ask_claude" ? "helper" : /grep|find|ls|glob|search/.test(name) ? "search" : "tool";
    item.kind = kind;
    item.ic.replaceChildren(svg(ICON[kind] || ICON.agent || ICON.tool));
    item.el.classList.toggle("helper-item", kind === "helper");
    const rel = (p) => { const ws = S.agents.get(S.agentId)?.workspace; return p && ws && p.startsWith(ws + "/") ? p.slice(ws.length + 1) : p; };
    let desc;
    if (kind === "bash") desc = a.command ? `$ ${a.command.split("\n")[0]}` : "bash";
    else if (name === "message_agent") desc = `→ ${a.agent || "…"}: ${(a.message || "").split("\n")[0]}`;
    else if (name === "list_agents") desc = "list agents";
    else if (name === "ask_claude") desc = `Claude helper · ${String(a.task || "…").split("\n")[0].slice(0, 120)}`;
    else if (a.path) desc = `${["read", "write", "edit"].includes(name) ? "" : name + " "}${rel(a.path)}${a.offset ? ` :${a.offset}` : ""}`;
    else if (a.pattern) desc = `${name} ${a.pattern}`;
    else desc = `${name} ${Object.keys(a).length ? JSON.stringify(a).slice(0, 120) : ""}`;
    item.desc.textContent = desc;
    if ((kind === "write" || kind === "edit") && a.path) trackOutput(a.path, kind);
    this.renderToolBody(item);
    if (item.group) this.updateGroupLabel(item.group);
  },
  renderToolBody(item) {
    const a = item.args;
    item.body.replaceChildren();
    if (item.name === "send_file") { // a file the AI handed over: a card with a Download button
      item.el.classList.add("sent-file-item");
      item.el.querySelector(".sent-file")?.remove();
      if (a.path) item.el.append(sentFileCard(item.details?.path || a.path, item.error ? item.output : a.note, () => downloadChatFile({ agentId: S.agentId }, item.details?.path || a.path)));
      return;
    }
    if ((item.kind === "write" || item.kind === "edit") && a.path && !item.el.querySelector(".dl-btn")) item.el.querySelector(".tool-head")?.append(dlButton(() => downloadChatFile({ agentId: S.agentId }, a.path)));
    const section = (label, node) => item.body.append(h("div", "lbl", label), node);
    if (item.kind === "helper") {
      const ask = h("div", "md"); renderMd(ask, String(a.task || "")); section("Asked to", ask);
      if (item.output && !item.error) { const md = h("div", "md"); renderMd(md, item.details?.reply ?? item.output.replace(/^Claude's answer:\n\n/, "")); section("Reported back", md); }
      else if (item.output) section("Couldn't ask Claude", h("pre", null, item.output));
      const d = item.details;
      if (d?.sessionId) {
        const b = h("button", "small-btn", "Open Claude's chat");
        b.onclick = (e) => { e.stopPropagation(); openClaudeChat({ kind: "claude-code", id: d.sessionId, nodeId: d.nodeId, nodeName: d.nodeName, cwd: d.cwd, cwdExists: true, title: `Helper · ${String(a.task || "").split("\n")[0].slice(0, 60)}` }); };
        item.body.append(b);
      }
      return;
    }
    if (item.kind === "bash" && a.command) section("Command", h("pre", null, a.command));
    else if (item.name === "message_agent" && a.message) section(`Message to ${a.agent}`, h("pre", null, a.message));
    else if (item.kind === "edit") {
      const edits = Array.isArray(a.edits) ? a.edits : a.oldText != null ? [{ oldText: a.oldText, newText: a.newText }] : [];
      if (edits.length) {
        const pre = h("pre", "diff");
        edits.forEach((e, i) => {
          if (i) pre.append(h("span", null, "  ⋯\n"));
          for (const l of String(e.oldText ?? "").split("\n")) pre.append(h("span", "del", "- " + l));
          for (const l of String(e.newText ?? "").split("\n")) pre.append(h("span", "add", "+ " + l));
        });
        section("Changes", pre);
      }
    } else if (item.kind === "write" && a.content != null) {
      const c = String(a.content);
      section("Content", h("pre", null, c.length > 6000 ? c.slice(0, 6000) + "\n… (truncated)" : c));
    } else if (!["read", "agent"].includes(item.kind) && Object.keys(a).length) section("Arguments", h("pre", null, JSON.stringify(a, null, 2)));
    if (item.output) section(item.error ? "Error" : item.kind === "agent" ? "Reply" : "Output", h("pre", null, item.output.length > 20000 ? item.output.slice(0, 20000) + "\n… (truncated)" : item.output));
    if (item.images?.length) { const g = h("div", "thumbs"); for (const src of item.images) g.append(imgThumb(src)); section("Image", g); }
  },
  setToolResult(id, result, isError, durationMs) {
    const item = this.tools.get(id);
    if (!item) return;
    item.output = (result?.content || []).map((b) => (b.type === "text" ? b.text : "")).join("\n").trimEnd();
    item.images = (result?.content || []).filter((b) => b.type === "image" && b.data).map((b) => `data:${b.mimeType || "image/png"};base64,${b.data}`);
    item.error = !!isError;
    item.details = result?.details;
    item.el.classList.remove("running");
    item.el.classList.toggle("err", item.error);
    item.st.textContent = item.error ? "failed" : durationMs != null ? (durationMs < 1000 ? `${durationMs}ms` : `${(durationMs / 1000).toFixed(1)}s`) : "";
    this.renderToolBody(item);
    if (!item.group.list.some((it) => it.el.classList.contains("running"))) item.group.el.classList.remove("live");
    this.updateGroupLabel(item.group);
  },
  setToolPartial(id, partial) {
    const item = this.tools.get(id);
    if (!item || !partial) return;
    item.output = (partial.content || []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    this.renderToolBody(item);
  },
  addNote(text, kind) { this.closeGroup(); const n = h("div", "note" + (kind ? " " + kind : ""), text); this.root.appendChild(n); return n; },
  addDivider(text) { this.closeGroup(); this.root.appendChild(h("div", "divider", text)); },
  addBash(cmd, opts = {}) {
    this.closeGroup();
    const b = h("div", "bash-block");
    const head = h("div", "bh");
    head.append(h("span", null, `${opts.excluded ? "!!" : "!"} ${cmd}`));
    const ex = h("span", "ex", opts.exit != null ? `exit ${opts.exit}` : "running…");
    head.append(ex);
    const pre = h("pre", null, opts.output || "");
    b.append(head, pre);
    this.root.appendChild(b);
    return { pre, ex };
  },
};

// "Working…" indicator: says what the model is doing; tap it to watch its thinking live.
const working = h("div", "working hidden");
Object.assign(working.style, { maxWidth: "780px", margin: "0 auto 24px", padding: "0 32px" });
const workHead = h("button", "work-head");
const workingText = h("span", null, "Working…");
const workCaret = svg(ICON.caret, "caret");
workHead.append(h("span", "orb"), workingText, workCaret);
const workPanel = h("div", "work-panel hidden");
const workNow = h("div", "work-now");
const workThink = h("div", "work-think");
workPanel.append(workNow, workThink);
working.append(workHead, workPanel);
scroller.appendChild(working);
S.act = { phase: "waiting", detail: "", thinking: "", started: Date.now(), open: false };
workHead.onclick = () => { S.act.open = !S.act.open; renderWork(); if (S.act.open) autoscroll(true); };
function actReset() { S.act = { ...S.act, phase: "waiting", detail: "", thinking: "", started: Date.now(), tokens: 0, tokBase: 0 }; renderWork(); }
function actSet(phase, detail) { if (S.act.phase !== phase || detail !== undefined) { S.act.phase = phase; if (detail !== undefined) S.act.detail = detail; renderWork(); } }
// Playful status words (like Claude Code's "Crystallizing…"). Toggle: side panel → Playful status words.
const FLAVOR = ["Crystallizing", "Pondering", "Percolating", "Noodling", "Ruminating", "Conjuring", "Brewing", "Tinkering", "Musing", "Simmering", "Untangling", "Wrangling", "Hatching", "Spelunking", "Synthesizing", "Marinating", "Finagling", "Divining", "Puzzling", "Whirring", "Forging", "Churning", "Scheming", "Mulling", "Incubating", "Moonwalking", "Stargazing", "Distilling", "Weaving", "Tuning"];
const FLAVOR_PAST = ["Cogitated", "Crystallized", "Pondered", "Percolated", "Brewed", "Mulled", "Conjured", "Simmered", "Tinkered", "Mused", "Forged", "Distilled", "Woven", "Churned"];
const flavorOn = () => localStorage.getItem("pistudio.flavor") !== "off";
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const fmtSecs = (secs) => (secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`);
function flavorWord(started) { const slot = Math.floor((Date.now() - started) / 6000); return FLAVOR[(Math.floor(started / 1000) + slot * 7) % FLAVOR.length]; }
function renderWork() {
  const secs = Math.max(0, Math.round((Date.now() - S.act.started) / 1000));
  const t = fmtSecs(secs);
  const label = { waiting: "Waiting for the model…", thinking: "Thinking…", writing: "Writing…", tool: S.act.detail ? `Running ${S.act.detail}…` : "Using a tool…" }[S.act.phase] || "Working…";
  const tok = S.act.tokens ? ` · ↓ ${fmtNum(S.act.tokens)} tokens` : "";
  if (!workingText.dataset.override) workingText.textContent = flavorOn() && S.act.phase !== "tool" ? `${flavorWord(S.act.started)}… (${t}${tok})` : `${label} ${t}${tok}`;
  working.classList.toggle("open", S.act.open);
  workPanel.classList.toggle("hidden", !S.act.open);
  if (!S.act.open) return;
  const m = realModel(S.state?.model);
  workNow.textContent = S.act.phase === "waiting"
    ? `${m ? m.name || m.id : "The model"} hasn't started answering yet${secs > 8 && m && (S.health[m.provider] || /^pc-/.test(m.provider)) ? " — a local model may still be loading onto the GPU, or reading a long conversation" : ""}.`
    : S.act.phase === "tool" ? `Running ${S.act.detail || "a tool"}` : S.act.phase === "writing" ? "Writing the reply" : "Thinking";
  workThink.textContent = S.act.thinking ? S.act.thinking.slice(-6000) : S.act.phase === "waiting" ? "" : "This model isn't sharing its thinking for this step.";
  workThink.scrollTop = workThink.scrollHeight;
}
setInterval(() => { if (S.busy) renderWork(); }, 1000);

// ================================================================= history
function renderMessages(messages) {
  T.clear();
  S.outputs.clear();
  for (const m of messages) {
    switch (m.role) {
      case "user": T.addUser(m); break;
      case "assistant":
        T.speaker(m.provider, m.model);
        for (const b of m.content || []) {
          if (b.type === "text" && b.text?.trim()) T.addText(b.text);
          else if (b.type === "thinking" && (b.thinking || "").trim()) T.addThinking(b.thinking, false);
          else if (b.type === "toolCall") T.toolItem(b);
        }
        assistantEndNotes(m);
        break;
      case "toolResult": T.setToolResult(m.toolCallId, m, m.isError); break;
      case "bashExecution": T.addBash(m.command, { output: m.output, exit: m.cancelled ? "cancelled" : m.exitCode, excluded: m.excludeFromContext }); break;
      case "custom": if (m.display) T.addNote(textOf(m.content)); break;
      case "compactionSummary": T.addDivider(`Context compacted · ${fmtNum(m.tokensBefore)} tokens summarized`); break;
      case "branchSummary": T.addDivider("Branch summary"); T.addNote(m.summary); break;
    }
  }
  T.closeGroup();
  renderOutputs();
  $("#welcome").classList.toggle("hidden", messages.some((m) => m.role === "user" || m.role === "assistant"));
  autoscroll(true);
}
function assistantEndNotes(m) {
  if (m.stopReason === "error" && m.errorMessage) T.addNote(m.errorMessage, "error");
  else if (m.stopReason === "aborted") T.addNote("Stopped.", "warn");
  else if (m.stopReason === "length") T.addNote("The reply hit the model's output limit.", "warn");
}

// ================================================================= live events (active agent)
function onAssistantDelta(ev) {
  const L = S.live || (S.live = { blocks: new Map() });
  if (!L.spoke) { L.spoke = true; const m = realModel(S.state?.model); if (m) T.speaker(m.provider, m.id); }
  const ci = ev.contentIndex;
  let b = L.blocks.get(ci);
  switch (ev.type) {
    case "text_start": L.blocks.set(ci, { kind: "text", el: T.addText(""), text: "" }); break;
    case "text_delta":
      actSet("writing");
      if (!b) { b = { kind: "text", el: T.addText(""), text: "" }; L.blocks.set(ci, b); }
      b.text += ev.delta;
      scheduleMd(b);
      break;
    case "text_end": if (b) { b.text = ev.content ?? b.text; renderMd(b.el, b.text); } break;
    case "thinking_start": L.blocks.set(ci, { kind: "thinking", ...T.addThinking("", true), text: "" }); break;
    case "thinking_delta":
      if (!b) { b = { kind: "thinking", ...T.addThinking("", true), text: "" }; L.blocks.set(ci, b); }
      b.text += ev.delta;
      b.body.textContent = b.text;
      S.act.thinking = (S.act.thinking + ev.delta).slice(-12000);
      actSet("thinking");
      if (S.act.open) renderWork();
      break;
    case "thinking_end": if (b) { b.text = ev.content ?? b.text; b.body.textContent = b.text; b.lbl.textContent = "Thought process"; if (!b.text.trim()) b.el.remove(); } break;
    case "toolcall_start": L.blocks.set(ci, { kind: "tool", item: T.toolItem({ id: ev.id, name: ev.toolName, arguments: {} }, { live: true }) }); break;
    case "toolcall_end": if (ev.toolCall) { const it = T.toolItem(ev.toolCall, { live: true }); T.setToolArgs(it, ev.toolCall.arguments); } break;
  }
  autoscroll();
}
// Tell the server which chat is on screen, so it only streams that one to this device (battery).
function pushFocus() { window.bridge.focus?.({ agentId: S.agentId, ccKey: typeof S_CC !== "undefined" && S_CC.view ? S_CC.open || null : null }); }
function scheduleMd(b) {
  if (b.pending) return;
  b.pending = true;
  // Redraw streaming text ~8 times a second (re-rendering Markdown on every word is wasted battery).
  setTimeout(() => requestAnimationFrame(() => { b.pending = false; renderMd(b.el, b.text); autoscroll(); }), 120);
}
function finalizeAssistant(m) {
  const L = S.live;
  if (!L?.spoke) T.speaker(m.provider, m.model);
  (m.content || []).forEach((blk, i) => {
    const b = L?.blocks.get(i);
    if (blk.type === "text") {
      if (b) { b.text = blk.text; renderMd(b.el, b.text); if (!blk.text.trim()) b.el.remove(); }
      else if (blk.text?.trim()) T.addText(blk.text);
    } else if (blk.type === "thinking") {
      if (b) { b.body.textContent = blk.thinking; b.lbl.textContent = "Thought process"; if (!(blk.thinking || "").trim()) b.el.remove(); }
      else if ((blk.thinking || "").trim()) T.addThinking(blk.thinking, false);
    } else if (blk.type === "toolCall") {
      const it = T.toolItem(blk, { live: true });
      T.setToolArgs(it, blk.arguments);
    }
  });
  assistantEndNotes(m);
  S.live = null;
}

function onEvent(r) {
  switch (r.type) {
    case "agent_start": actReset(); setBusy(true); break;
    case "agent_settled": {
      const secs = Math.round((Date.now() - S.act.started) / 1000);
      setBusy(false); T.closeGroup();
      if (flavorOn() && secs >= 3) { const d = h("div", "flavor-done", `✻ ${pick(FLAVOR_PAST)} for ${fmtSecs(secs)}${S.act.tokens ? ` · ${fmtNum(S.act.tokens)} tokens` : ""}`); T.root.appendChild(d); }
      refreshStats(); refreshSessions(); refreshTitle();
      break;
    }
    case "message_start":
      if (r.message?.role === "assistant") {
        S.live = { blocks: new Map(), spoke: !!r.message.model };
        if (r.message.model) T.speaker(r.message.provider, r.message.model);
      }
      break;
    case "message_update": onAssistantDelta(r.assistantMessageEvent); if (r.usage?.output) S.act.tokens = (S.act.tokBase || 0) + r.usage.output; break;
    case "message_end": {
      const m = r.message;
      if (!m) break;
      if (m.role === "assistant") { finalizeAssistant(m); S.act.tokBase = (S.act.tokBase || 0) + (m.usage?.output || 0); S.act.tokens = S.act.tokBase; }
      else if (m.role === "user") { T.addUser(m); $("#welcome").classList.add("hidden"); autoscroll(true); }
      else if (m.role === "toolResult") T.setToolResult(m.toolCallId, m, m.isError);
      else if (m.role === "custom" && m.display) T.addNote(textOf(m.content));
      autoscroll();
      break;
    }
    case "turn_end": refreshStats(); break;
    case "tool_execution_start": { if (r.toolName === "ask_claude") { S.helpersRun.add(r.toolCallId); renderHelpersBar(); } const it = T.tools.get(r.toolCallId); if (it) { it.el.classList.add("running"); it.group.el.classList.add("live"); } actSet("tool", `${r.toolName}${r.args?.command ? ": " + String(r.args.command).split("\n")[0].slice(0, 60) : r.args?.path ? " " + baseName(r.args.path) : ""}`); break; }
    case "tool_execution_end_act": break;
    case "tool_execution_update": T.setToolPartial(r.toolCallId, r.partialResult); break;
    case "tool_execution_end": T.setToolResult(r.toolCallId, r.result, r.isError, r.durationMs); actSet("waiting", ""); if (S.helpersRun.delete(r.toolCallId)) renderHelpersBar(); break;
    case "queue_update": renderQueue(r.steering || [], r.followUp || []); break;
    case "compaction_start": banner("compact", `Compacting context (${r.reason})…`); break;
    case "compaction_end":
      banner("compact", null);
      if (r.result) T.addDivider(`Context compacted · ${fmtNum(r.result.tokensBefore)} → ~${fmtNum(r.result.estimatedTokensAfter)} tokens`);
      else if (r.errorMessage) toast(`Compaction failed: ${r.errorMessage}`, "error");
      refreshStats();
      break;
    case "auto_retry_start": banner("retry", `Retrying (attempt ${r.attempt}/${r.maxAttempts}) in ${Math.round(r.delayMs / 1000)}s — ${r.errorMessage}`, "warn", [["Cancel retry", () => cmd({ type: "abort_retry" })]]); break;
    case "auto_retry_end": banner("retry", null); if (!r.success && r.finalError) T.addNote(r.finalError, "error"); break;
    case "summarization_retry_scheduled": banner("sretry", `Summary failed, retrying (${r.attempt}/${r.maxAttempts})…`, "warn"); break;
    case "summarization_retry_finished": banner("sretry", null); break;
    case "session_info_changed": refreshTitle(); refreshSessions(); break;
    case "thinking_level_changed": $("#thinking-level").textContent = r.level; break;
    case "bash_execution_update": { const b = S.bash.get(r.id); if (b) { b.pre.textContent += r.delta; autoscroll(); } break; }
    case "extension_error": toast(`Extension error (${r.event}): ${r.error}`, "error"); break;
  }
}

// Events from every agent arrive here; only the active agent's drive the transcript.
window.bridge.on("pi:event", ({ agentId, rec }) => {
  if (rec.type === "extension_ui_request") return onExtensionUI(rec, agentId);
  if (agentId === S.agentId) return onEvent(rec);
  if (rec.type === "agent_settled") { S.unread.add(agentId); renderAgents(); }
  if (rec.type === "extension_error") toast(`${agentName(agentId)}: extension error — ${rec.error}`, "error");
});

// ================================================================= busy state
function setBusy(b) {
  S.busy = b;
  working.classList.toggle("hidden", !b);
  $("#run-indicator").className = "run-indicator" + (b ? " busy" : S.dead ? " dead" : "");
  $("#run-indicator").title = b ? "Working" : "Idle";
  $("#queue-mode-wrap").classList.toggle("hidden", !b);
  updateSendBtn();
  if (b) autoscroll();
}
function updateSendBtn() {
  const stop = S.busy && !$("#input").value.trim() && !S.images.length && !S.files?.length;
  $("#btn-send").classList.toggle("stop", stop);
  $("#btn-send").title = stop ? "Stop (Esc)" : S.busy ? `Queue as ${S.queueMode} (Enter)` : "Send (Enter)";
}

// ================================================================= rpc helpers
async function cmd(c, { quiet, agentId } = {}) {
  let r;
  try { r = await call("pi", { agentId: agentId || S.agentId, cmd: c }); } catch (e) { r = { success: false, error: e.message }; }
  if (!r.success && !quiet) toast(`${c.type}: ${r.error || "failed"}`, "error");
  return r;
}
async function safe(fn, ...a) { try { return await fn(...a); } catch (e) { toast(e.message, "error"); return undefined; } }

// ================================================================= boot / agents
async function boot() {
  S.info = await call("info");
  $("#env-version").textContent = S.info.piVersion;
  S.limits = S.info.limits || {};
  S.health = S.info.health || {};
  S.fallback = S.info.fallbackModel || null;
  S.agents.clear();
  for (const a of S.info.agents) S.agents.set(a.id, a);
  renderAgents();
  await selectAgent(S.info.activeAgent || S.info.agents[0]?.id, { force: true });
}

async function selectAgent(id, { force } = {}) {
  closeDrawers();
  if (typeof exitCcView === "function") exitCcView();
  if (!id || (!force && id === S.agentId)) return;
  S.agentId = id;
  S.unread.delete(id);
  S.live = null;
  S.rtModels = [];
  renderRoundtable();
  call("setActiveAgent", { agentId: id }).catch(() => {});
  pushFocus();
  renderAgents();
  renderExtStatus();
  renderWidgets();
  renderQueue([], []);
  $$("#banners .banner").forEach((b) => b.remove());
  const a = S.agents.get(id);
  $("#ws-name").textContent = a?.phone ? a.name : baseName(a?.workspace);
  $("#ws-path").textContent = a?.phone ? "chats go straight to the AI" : tilde(a?.workspace);
  $("#roundtable-btn").classList.toggle("hidden", !!a?.phone);
  $("#nav-computers").classList.toggle("hidden", !serverOn());
  $("#nav-fork").classList.toggle("hidden", !!a?.phone);
  $("#nav-commands").classList.toggle("hidden", !!a?.phone);
  $("#env-folder").textContent = tilde(a?.workspace);
  $("#env-folder").title = a?.workspace || "";
  if (a && !a.running) { S.dead = true; return; }
  await loadAgentData();
}

async function loadAgentData() {
  S.dead = false;
  banner("dead", null);
  const [models, commands] = await Promise.all([cmd({ type: "get_available_models" }, { quiet: true }), cmd({ type: "get_commands" }, { quiet: true })]);
  S.models = models.data?.models || [];
  S.commands = commands.data?.commands || [];
  // The direct agent has no models (no API key) but the server has agents: use the server instead.
  if (isPhone() && !S.models.length) {
    const srv = [...S.agents.values()].find((x) => !x.phone && x.running !== false);
    if (srv) return selectAgent(srv.id);
  }
  await loadCurrent();
}

async function loadCurrent() {
  const st = await cmd({ type: "get_state" }, { quiet: true });
  if (!st.success) return;
  S.state = st.data;
  setBusy(!!S.state.isStreaming);
  applyModelUI();
  $("#opt-autocompact").checked = !!S.state.autoCompactionEnabled;
  $("#opt-steering").value = S.state.steeringMode || "one-at-a-time";
  $("#opt-followup").value = S.state.followUpMode || "one-at-a-time";
  const msgs = await cmd({ type: "get_messages" }, { quiet: true });
  renderMessages(msgs.data?.messages || []);
  renderWelcome();
  refreshTitle();
  refreshStats();
  refreshSessions();
  renderLimits();
}
function renderOfflineBanner() {
  const m = realModel(S.state?.model);
  if (!m || !isOffline(m.provider)) return banner("offline", null);
  const fb = S.fallback;
  const acts = [];
  if (fb) acts.push([`Use ${fb.name || fb.id}`, async () => { const r = await cmd({ type: "set_model", provider: fb.provider, modelId: fb.id }); if (r.success) loadState(); }]);
  acts.push(["Choose model", () => openModelPicker()]);
  banner("offline", `${m.name || m.id} is on ${S.health[m.provider].baseUrl.replace(/^https?:\/\//, "").replace(/\/v1$/, "")}, which isn't answering — is that computer off?${fb ? " Messages will switch to the fallback automatically." : ""}`, "warn", acts);
}
// ---- Security level (per agent): where its tools act — the container, one sandboxed folder, or your PC.
const SEC_LEVELS = [
  ["sandbox", "Sandboxed", "Runs in Pi Studio's container on the server. Can't touch your PCs."],
  ["folder", "Folder only", "Works in one folder on your PC, in a sandbox: it can't see or change anything else."],
  ["ask", "Ask before acting", "Your whole PC, as you. Edits and commands wait for your OK (also on your phone)."],
  ["full", "Full access", "Your whole PC, as you — every drive and folder, any command, without asking."],
];
function renderSecurity() {
  const a = S.agents.get(S.agentId), btn = $("#sec-btn");
  if (!btn) return;
  btn.classList.toggle("hidden", !a || a.phone);
  const sec = a?.security || { level: "sandbox" };
  const name = SEC_LEVELS.find((x) => x[0] === sec.level)?.[1] || "Sandboxed";
  $("#sec-label").textContent = (sec.level === "folder" ? `Folder · ${baseName(sec.folder || "")}` : name) + (sec.net === false ? " · offline" : "");
  btn.className = `meta-btn sec-btn lvl-${sec.level}`;
  btn.title = `${name}${sec.folder ? ` — ${sec.folder}` : ""}`;
  // The workspace chip shows where the agent really works: its PC folder when it works on a PC.
  if (a && !a.phone) {
    const onPc = sec.level !== "sandbox" && sec.folder;
    $("#ws-name").textContent = onPc ? baseName(sec.folder) || sec.folder : baseName(a.workspace);
    $("#ws-path").textContent = onPc ? `${tilde(sec.folder)} · on your PC` : `${tilde(a.workspace)} · on the server`;
  }
}
$("#sec-btn").onclick = (e) => floatingMenu(e.currentTarget, (m) => {
  const a = S.agents.get(S.agentId);
  const cur = a?.security || { level: "sandbox" };
  m.append(h("div", "menu-group", `What ${a?.name || "this agent"} can touch`));
  for (const [lvl, label, desc] of SEC_LEVELS) m.append(menuItem(label, () => setSecurity(lvl), { desc, check: cur.level === lvl }));
  if (cur.level === "folder") m.append(h("div", "menu-sep"), menuItem("Change folder…", () => setSecurity("folder", true), { desc: cur.folder }));
  // Internet for the agent's tools (its commands); the model itself still talks to its AI as usual.
  const netOn = cur.net !== false;
  m.append(h("div", "menu-sep"), menuItem(`Internet for tools: ${netOn ? "On" : "Off"}`, async () => {
    if (cur.level === "sandbox") return toast("For Sandboxed agents this needs a one-time setup on the server first — ask Claude in Pi Studio. It works now for Folder only, Ask before acting and Full access.", "warn");
    const st = await safe(call, "setSecurity", { agentId: a.id, level: cur.level, nodeId: cur.nodeId, folder: cur.folder, net: !netOn });
    if (st) { S.agents.set(a.id, { ...a, ...st }); renderSecurity(); toast(netOn ? `${a.name}'s commands now have no internet (downloads, installs and web requests will fail).` : `${a.name}'s commands can use the internet again.`, "info"); }
  }, { desc: netOn ? "Tap to cut its commands off from the network" : "Its commands have no network — tap to allow" }));
});
async function setSecurity(level, changeFolder) {
  const a = S.agents.get(S.agentId);
  if (!a) return;
  const cur = a.security || { level: "sandbox" };
  let nodeId = cur.nodeId, folder = null;
  if (level !== "sandbox") {
    const nodes = ((await call("nodes").catch(() => [])) || []).filter((n) => n.online);
    if (!nodes.length) return toast("None of your PCs is online right now.", "warn");
    const prov = (S.state?.model?.provider || "").replace(/^pc-/, "");
    const node = nodes.find((n) => n.id === nodeId) || nodes.find((n) => n.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") === prov) || nodes[0];
    nodeId = node.id;
    if (level === "folder") {
      // Folder only: always ask which folder (it's the only place it can touch).
      const dir = await pickNodePath(node.id, { mode: "folder", start: (cur.level === "folder" && cur.folder) || node.info?.home, title: `Which folder on ${node.name} may ${a.name} use?` });
      if (!dir) return;
      folder = dir;
    } else folder = node.info?.home || "/"; // whole PC: it just starts in your home folder
  }
  if (level === "full" && cur.level !== "full" && !(await confirmModal("Give this chat full access?", `${a.name} will be able to read, change and delete anything your user can on that PC, and run any command — without asking. Local models can make mistakes; "Ask before acting" is safer.`))) return;
  const st = await safe(call, "setSecurity", { agentId: a.id, level, nodeId, folder });
  if (!st) return;
  S.agents.set(a.id, { ...a, ...st });
  renderSecurity();
  const node = level === "sandbox" ? null : ((await call("nodes").catch(() => [])) || []).find((n) => n.id === nodeId);
  toast(`${a.name}: ${SEC_LEVELS.find((x) => x[0] === level)[1]}${level === "folder" ? ` — only ${folder}` : level === "sandbox" ? "" : ` on ${node?.name || "your PC"}`}${a.busy ? " (applies once the current reply finishes)" : ""}.`, "info");
}
function applyModelUI() {
  renderSecurity();
  renderOfflineBanner();
  const m = realModel(S.state?.model);
  $("#model-name").textContent = m ? m.name || m.id : "No model";
  $("#env-model").textContent = m ? `${m.provider}/${m.id}` : "none";
  $("#thinking-level").textContent = S.state?.thinkingLevel || "off";
  $("#thinking-btn").classList.toggle("hidden", !m?.reasoning);
}
async function loadState() {
  const st = await cmd({ type: "get_state" }, { quiet: true });
  if (!st.success) return;
  S.state = st.data;
  applyModelUI();
  refreshStats();
  renderLimits();
}

function renderAgents() {
  const list = $("#agent-list");
  list.replaceChildren();
  for (const a of S.agents.values()) {
    const row = h("button", "agent-row" + (a.id === S.agentId ? " active" : "") + (a.busy ? " busy" : "") + (S.unread.has(a.id) ? " unread" : ""));
    const dot = h("span", "agent-dot", (a.name[0] || "?").toUpperCase());
    dot.style.setProperty("--c", a.color);
    row.style.setProperty("--c", a.color);
    const meta = h("span", "agent-meta");
    meta.append(h("span", "nm", a.name), h("span", "fd", a.phone ? "direct" : baseName(a.workspace)));
    const more = h("span", "more");
    more.appendChild(svg(ICON.dots));
    more.title = "Agent options";
    more.onclick = (e) => { e.stopPropagation(); agentMenu(more, a); };
    row.title = `${a.name} — ${tilde(a.workspace)}${a.model ? "\n" + a.model : ""}${a.busy ? "\nworking…" : ""}`;
    row.append(dot, meta, more);
    row.onclick = () => selectAgent(a.id);
    list.appendChild(row);
  }
}
function agentMenu(anchor, a) {
  floatingMenu(anchor, (m) => {
    m.append(
      menuItem("Rename…", async () => {
        const n = await promptModal("Rename agent", "Other agents use this name to message it.", { value: a.name });
        if (n) await safe(call, "updateAgent", { agentId: a.id, name: n });
      }),
      menuItem("Change folder…", async () => {
        const dir = await pickFolder(a.workspace);
        if (dir) { await safe(call, "updateAgent", { agentId: a.id, workspace: dir }); }
      }),
      menuItem("Restart", () => call("restartAgent", { agentId: a.id })),
      h("div", "menu-sep"),
      menuItem("Remove agent", async () => {
        if (await confirmModal(`Remove ${a.name}?`, "Its sessions stay on disk; you can add the folder again later.")) await safe(call, "removeAgent", { agentId: a.id });
      }),
    );
  });
}
async function addAgent() {
  const res = await modal((box, close) => {
    box.append(h("h3", null, "Add an agent"), h("p", null, "Each agent is its own Pi with its own folder and sessions. Agents can message each other — just ask one to talk to another by name."));
    const grid = h("div", "form-grid");
    const name = h("input");
    name.placeholder = "e.g. Backend";
    const folderBtn = h("button", "small-btn", "Choose folder…");
    let folder = null;
    folderBtn.onclick = async () => { const d = await pickFolder(); if (d) { folder = d; folderBtn.textContent = tilde(d); if (!name.value) name.value = baseName(d); } };
    grid.append(h("span", null, "Name"), name, h("span", null, "Folder"), folderBtn);
    const acts = h("div", "actions");
    const no = h("button", "btn", "Cancel"), ok = h("button", "primary-btn", "Add agent");
    no.onclick = () => close(null);
    ok.onclick = () => { if (!folder) return toast("Choose a folder for the agent.", "warning"); close({ name: name.value.trim(), workspace: folder }); };
    acts.append(no, ok);
    box.append(grid, acts);
    setTimeout(() => name.focus(), 0);
  });
  if (!res) return;
  const a = await safe(call, "addAgent", res);
  if (a) { S.agents.set(a.id, a); renderAgents(); setTimeout(() => selectAgent(a.id), 300); }
}

window.bridge.on("sessions:changed", () => refreshSessions());
window.bridge.on("agent:status", (a) => {
  const prev = S.agents.get(a.id);
  S.agents.set(a.id, { ...prev, ...a });
  renderAgents();
  if (a.id === S.agentId) renderSecurity();
});
window.bridge.on("agents", (list) => {
  const ids = new Set(list.map((a) => a.id));
  for (const a of list) S.agents.set(a.id, a);
  for (const id of [...S.agents.keys()]) if (!ids.has(id)) S.agents.delete(id);
  renderAgents();
  if (!S.agents.has(S.agentId)) selectAgent(list[0]?.id, { force: true });
  else { const a = S.agents.get(S.agentId); $("#ws-name").textContent = baseName(a.workspace); $("#ws-path").textContent = tilde(a.workspace); }
});
window.bridge.on("pi:started", ({ agentId }) => {
  const a = S.agents.get(agentId);
  if (a) { a.running = true; S.agents.set(agentId, a); }
  extFor(agentId).status.clear();
  extFor(agentId).widgets.clear();
  if (agentId === S.agentId) { renderExtStatus(); renderWidgets(); setTimeout(loadAgentData, 400); }
});
window.bridge.on("pi:stderr", ({ agentId, text }) => { if (agentId === S.agentId) { S.stderr.push(...text.split("\n").filter(Boolean)); S.stderr = S.stderr.slice(-40); } });
window.bridge.on("pi:exit", ({ agentId, code, signal, error, stderr }) => {
  const a = S.agents.get(agentId);
  if (a) { a.running = false; a.busy = false; renderAgents(); }
  if (agentId !== S.agentId) return;
  S.dead = true;
  setBusy(false);
  const tail = (stderr || S.stderr.slice(-3)).join(" · ");
  banner("dead", `Pi stopped${code != null ? ` (exit ${code})` : signal ? ` (${signal})` : ""}${error ? `: ${error}` : ""}${tail ? ` — ${tail}` : ""}`, "error",
    [["Restart", () => call("restartAgent", { agentId, sessionPath: S.state?.sessionFile })]]);
});
window.bridge.on("bus:message", (m) => {
  if (m.to !== S.agentId) { S.unread.add(m.to); renderAgents(); }
  toast(`${m.fromName} → ${m.toName}: ${m.message.slice(0, 120)}${m.message.length > 120 ? "…" : ""}`, "info", () => selectAgent(m.to));
});
window.bridge.on("bus:reply", (m) => { if (m.to && m.to !== S.agentId) toast(`${m.fromName} replied to ${m.toName}.`, "info", () => selectAgent(m.to)); });
window.bridge.on("toast", (t) => toast(t.message, t.type));
window.bridge.on("health", (hl) => { S.health = hl; renderOfflineBanner(); });
window.bridge.on("model:changed", ({ agentId }) => { if (agentId === S.agentId) loadState(); });
window.bridge.on("roundtable", (r) => {
  if (r.agentId !== S.agentId) return;
  if (r.done) { banner("rt", null); delete workingText.dataset.override; workingText.textContent = "Working…"; return; }
  banner("rt", `Roundtable · ${r.index + 1} of ${r.total} · ${r.model} is answering`, "", [["Stop roundtable", () => stopAll()]]);
  workingText.textContent = `${r.model} is thinking…`; workingText.dataset.override = "1";
});

// ================================================================= titles, stats, sessions
async function refreshTitle() {
  if (S_CC?.view) return; // a Claude Code chat owns the title while it's open
  const st = await cmd({ type: "get_state" }, { quiet: true });
  if (st.success) S.state = st.data;
  if (S_CC?.view) return; // a Claude Code chat opened while we were waiting — leave its title alone
  let title = S.state?.sessionName;
  if (!title) {
    const firstUser = $(".msg-user .bubble", T.root)?.textContent;
    title = firstUser ? firstUser.slice(0, 80) : "New session";
  }
  $("#session-title").textContent = title;
  document.title = `${title} — ${agentName(S.agentId)} — Pi Studio`;
}
async function refreshStats() {
  if (S_CC?.view) return S_CC.paintPanel?.(); // a Claude Code chat shows its own numbers
  const r = await cmd({ type: "get_session_stats" }, { quiet: true });
  if (!r.success || S_CC?.view) return;
  const d = r.data, cu = d.contextUsage;
  if (cu && cu.percent != null) {
    $("#ctx-pct").textContent = `${Math.round(cu.percent)}% used`;
    $("#ctx-tokens").textContent = `${fmtNum(cu.tokens)} / ${fmtNum(cu.contextWindow)}`;
    $("#ctx-fill").style.width = Math.min(100, cu.percent) + "%";
    $("#ctx-fill").classList.toggle("hot", cu.percent > 80);
  } else {
    $("#ctx-pct").textContent = realModel(S.state?.model) ? "0% used" : "No model";
    $("#ctx-tokens").textContent = cu?.contextWindow ? `0 / ${fmtNum(cu.contextWindow)}` : "";
    $("#ctx-fill").style.width = "0";
  }
  $("#tk-input").textContent = fmtNum(d.tokens?.input);
  $("#tk-output").textContent = fmtNum(d.tokens?.output);
  $("#tk-cread").textContent = fmtNum(d.tokens?.cacheRead);
  $("#tk-cwrite").textContent = fmtNum(d.tokens?.cacheWrite);
  $("#tk-cost").textContent = d.cost != null ? `$${d.cost.toFixed(d.cost < 1 ? 4 : 2)}` : "—";
  $("#st-user").textContent = d.userMessages ?? 0;
  $("#st-assist").textContent = d.assistantMessages ?? 0;
  $("#st-tools").textContent = d.toolCalls ?? 0;
}
// ---- Recents: every chat and session in one list, tagged with the AI that ran it ----
function aiTag(provider, model) {
  const p = (provider || "").toLowerCase(), m = (model || "").toLowerCase();
  const isLocal = p.startsWith("pc-") || ["ollama", "lmstudio", "llamacpp", "llama.cpp", "vllm", "jan", "sglang"].includes(p) || (S.health[p] && /127\.0\.0\.1|localhost|:8766|:11434|192\.168|10\.\d/.test(S.health[p].baseUrl || ""));
  if (isLocal) return { label: `Local · ${(model || "").split(/[/:]/)[0] || "model"}`, color: "#3fd1c0" };
  const fam = /claude|anthropic/.test(p + " " + m) ? "Claude" : /gpt|openai|codex|^o\d|chatgpt/.test(p + " " + m) ? "ChatGPT" : /gemini|google/.test(p + " " + m) ? "Gemini" : /grok|xai/.test(p + " " + m) ? "Grok" : /deepseek/.test(p + " " + m) ? "DeepSeek" : /mistral|codestral/.test(p + " " + m) ? "Mistral" : /llama|qwen|gemma|phi/.test(m) ? "Open model" : null;
  const colors = { Claude: "#e08a5f", ChatGPT: "#19c37d", Gemini: "#6d9cff", Grok: "#c7ccd6", DeepSeek: "#5f8bff", Mistral: "#ff8a3d", "Open model": "#b48cff" };
  if (fam) return { label: fam, color: colors[fam] };
  return model ? { label: model.split("/").pop().slice(0, 18), color: "#9ccbfb" } : null;
}
S.recentFilter = localStorage.getItem("pistudio.recentFilter") || "all";
async function refreshSessions() {
  if (!S.agentId) return;
  try { S.recents = (await call("recents", { limit: 60 })) || []; }
  catch { S.recents = ((await call("sessions", { agentId: S.agentId }).catch(() => [])) || []).map((x) => ({ ...x, kind: "pi", key: `pi:${x.path}`, agentId: S.agentId, agentName: agentName(S.agentId) })); }
  renderSessions();
}
function renderSessions() {
  const list = $("#session-list");
  const q = $("#session-filter").value.trim().toLowerCase();
  list.replaceChildren();
  const f = S.recentFilter;
  const nHelpers = (S.recents || []).filter((s) => s.helper).length;
  const hb = $("#helpers-tab"); if (hb) { hb.textContent = `Helpers${nHelpers ? ` · ${nHelpers}` : ""}`; hb.classList.toggle("on", f === "helpers"); hb.classList.toggle("hidden", !nHelpers && f !== "helpers"); }
  const rows = (S.recents || []).filter((s) => (f === "helpers" ? !!s.helper : !s.helper && (f === "all" || (f === "cc" && s.kind === "claude-code") || (f === "pi" && s.kind === "pi") || (f === "phone" && s.kind === "phone") || (f === "agent" && s.agentId === S.agentId)))
    && (!q || `${s.title} ${s.cwd || ""} ${s.nodeName || ""} ${s.agentName || ""} ${s.model || ""}`.toLowerCase().includes(q)));
  if (!rows.length) { list.appendChild(h("div", "session-empty", q ? "No matching sessions." : f === "helpers" ? "No helper chats yet. When a local chat asks Claude for help, the chat Claude used shows up here." : "Nothing here yet.")); return; }
  for (const s of rows.slice(0, 120)) {
    const ccv = typeof S_CC !== "undefined" ? S_CC.view : null;
    const active = ccv ? s.kind === "claude-code" && s.nodeId === ccv.nodeId && s.id && s.id === ccv.id : (s.kind === "pi" || s.kind === "phone") && s.path === S.state?.sessionFile;
    const row = h("button", "session-row rec" + (active ? " active" : ""));
    row.title = `${s.title}${s.cwd ? "\n" + s.cwd : ""}${s.model ? "\n" + s.model : ""}`;
    const top = h("span", "rt-top");
    if (s.pending) top.append(h("span", "need-dot"));
    else if (s.live) top.append(h("span", "live-dot"));
    top.append(h("span", "t", s.title), h("span", "when" + (s.pending ? " need" : ""), s.pending ? "needs you" : s.busy ? "working" : s.live ? "live" : ago(s.mtime)));
    const meta = h("span", "rt-meta");
    const tag = aiTag(s.provider, s.model);
    if (tag) { const t = h("span", "ai-tag", tag.label); t.style.setProperty("--c", tag.color); meta.append(t); }
    const where = s.kind === "claude-code" ? `${s.agentKind === "gemini" ? "Gemini CLI" : "Claude Code"} · ${s.nodeName}` : s.kind === "phone" ? `Direct · ${s.device || agentName("phone")}` : `Pi · ${s.agentName}`;
    meta.append(h("span", "src", s.helper ? `Helper for “${String(s.helper.parent || "a chat").slice(0, 40)}”` : where));
    if (s.kind === "claude-code" && s.cwd) meta.append(h("span", "dir", baseName(s.cwd)));
    row.append(top, meta);
    if (s.kind !== "claude-code") {
      const del = h("span", "del");
      del.appendChild(svg(ICON.trash));
      del.title = "Delete";
      del.onclick = async (e) => {
        e.stopPropagation();
        if (active) return toast("Switch to another chat before deleting this one.", "warning");
        if (await confirmModal("Delete this chat?", `“${s.title}” will be removed.`)) { await call("deleteSession", { file: s.path }); refreshSessions(); }
      };
      top.append(del);
    }
    row.onclick = () => openRecent(s);
    list.appendChild(row);
  }
}
async function openRecent(s) {
  closeDrawers();
  if (s.kind === "claude-code") return openClaudeChat(s);
  exitCcView();
  const agentId = s.kind === "phone" ? "phone" : s.agentId;
  if (agentId !== S.agentId) await selectAgent(agentId);
  await switchSession(s.path);
}
$("#recent-filter").onchange = (e) => { S.recentFilter = e.target.value; localStorage.setItem("pistudio.recentFilter", S.recentFilter); renderSessions(); };
$("#helpers-tab").onclick = () => { S.recentFilter = S.recentFilter === "helpers" ? "all" : "helpers"; localStorage.setItem("pistudio.recentFilter", S.recentFilter); $("#recent-filter").value = S.recentFilter; renderSessions(); };
// "N Claude helpers working" above the message box while a local chat waits on Claude.
S.helpersRun = new Set();
function renderHelpersBar() {
  let bar = $("#helpers-bar");
  if (!bar) { bar = h("button", "helpers-bar hidden"); bar.id = "helpers-bar"; $("#composer").before(bar); bar.onclick = () => [...document.querySelectorAll("#transcript .helper-item.running")].pop()?.scrollIntoView({ block: "center", behavior: "smooth" }); }
  const n = S.helpersRun.size;
  bar.classList.toggle("hidden", !n);
  bar.replaceChildren(h("span", "cc-bgspin"), h("span", null, `${n} Claude helper${n === 1 ? "" : "s"} working`));
}
$("#recent-filter").value = S.recentFilter;
setInterval(() => { if (document.visibilityState === "visible") refreshSessions(); }, 60e3);
async function switchSession(p) {
  closeDrawers();
  if (p === S.state?.sessionFile) return;
  if (S.busy) return toast("Stop the current run before switching sessions.", "warning");
  const r = await cmd({ type: "switch_session", sessionPath: p });
  if (r.success && !r.data?.cancelled) await loadCurrent();
}
async function newSession() {
  closeDrawers();
  if (typeof exitCcView === "function") exitCcView();
  const cur = S.agents.get(S.agentId);
  if (S.busy && cur && !cur.phone) {
    // An agent runs one chat at a time. Like the Claude app, start the new chat alongside: in an idle copy of this
    // agent (same folder, security level and model), making one ("Pi 2") if needed.
    const base = cur.name.replace(/ \d+$/, "");
    let twin = [...S.agents.values()].find((x) => x.id !== cur.id && !x.phone && !x.busy && x.workspace === cur.workspace && x.name.replace(/ \d+$/, "") === base);
    const model = realModel(S.state?.model);
    if (!twin) {
      twin = await safe(call, "addAgent", { name: `${base} 2`, workspace: cur.workspace });
      if (!twin) return;
      S.agents.set(twin.id, twin);
    }
    if (cur.security && cur.security.level !== "sandbox") await call("setSecurity", { agentId: twin.id, ...cur.security }).catch(() => {});
    await selectAgent(twin.id, { force: true });
    if (model) await cmd({ type: "set_model", provider: model.provider, modelId: model.id }, { quiet: true }).catch(() => {});
    const r2 = await cmd({ type: "new_session" });
    if (r2.success) { S.outputs.clear(); renderOutputs(); await loadCurrent(); $("#input").focus(); }
    toast(`${cur.name} is still working, so this new chat runs in “${twin.name}” alongside it.`, "info");
    return;
  }
  if (S.busy) return toast("Stop the current run first.", "warning");
  const r = await cmd({ type: "new_session" });
  if (r.success && !r.data?.cancelled) { S.outputs.clear(); renderOutputs(); await loadCurrent(); $("#input").focus(); }
}

// ================================================================= welcome
function renderWelcome() {
  const w = $("#welcome");
  w.replaceChildren();
  w.append(h("div", "moon"));
  if (!S.models.length && isPhone()) {
    w.append(h("h1", null, "Add a model to start chatting"), h("p", null, `On this ${deviceWord()}, Pi Studio talks to the AI directly — fast, and it works without your other computers. Connect your server for local models, files, Claude Code and chats shared between your devices.`));
    const grid = h("div", "suggestions");
    const k = h("button", "suggestion"); k.append(h("b", null, "Add an API key"), h("div", "small muted", "Claude, OpenAI or OpenRouter")); k.onclick = () => openConnections("phone");
    const sv = h("button", "suggestion"); sv.append(h("b", null, "Connect to your server"), h("div", "small muted", "Local models, files, Claude Code")); sv.onclick = () => openConnections("server");
    grid.append(k, sv); w.append(grid);
  } else if (!S.models.length) {
    w.append(h("h1", null, "Connect a model to get started"), h("p", null, "Sign in with Claude, paste an API key, or use a model running on this computer."));
    const grid = h("div", "suggestions");
    const claude = h("button", "suggestion");
    claude.append(h("b", null, "Connect Claude"), h("div", "small muted", "Claude Pro/Max sign-in or an Anthropic API key"));
    claude.onclick = () => openConnections("accounts");
    const local = h("button", "suggestion");
    local.append(h("b", null, "Use a local model"), h("div", "small muted", "Ollama, LM Studio, llama.cpp, vLLM…"));
    local.onclick = () => openConnections("local");
    grid.append(claude, local);
    w.append(grid);
  } else {
    const a = S.agents.get(S.agentId);
    w.append(h("h1", null, "What should we build?"), h("p", null, `${a?.name || "Pi"} is working in ${tilde(a?.workspace)}`));
    const grid = h("div", "suggestions");
    for (const s of ["Give me a tour of this project", "Find and fix a bug in this code", "Write tests for the main module", "Summarize what changed recently"]) {
      const b = h("button", "suggestion", s);
      b.onclick = () => { input.value = s; autosize(); input.focus(); };
      grid.appendChild(b);
    }
    w.append(grid);
  }
}

// ================================================================= composer
const input = $("#input");
function autosize() { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.4) + "px"; $("#composer").classList.toggle("bash-mode", input.value.startsWith("!")); updateSendBtn(); }
input.addEventListener("input", () => { autosize(); updatePopup(); });

const APP_COMMANDS = [
  { name: "new", description: "Start a fresh session", source: "app" },
  { name: "permissions", description: "What this chat's tools may touch (security level)", source: "app" },
  { name: "compact", description: "Compact context (optional instructions)", source: "app" },
  { name: "name", description: "Rename this session", source: "app" },
  { name: "model", description: "Choose a model", source: "app" },
  { name: "roundtable", description: "Pick models to answer in turn", source: "app" },
  { name: "connect", description: "Models & connections", source: "app" },
  { name: "fork", description: "Fork from an earlier message", source: "app" },
  { name: "clone", description: "Duplicate this session", source: "app" },
  { name: "export", description: "Export session as HTML", source: "app" },
  { name: "reload", description: "Restart this agent's Pi", source: "app" },
];

const slugAgent = (n) => n.toLowerCase().replace(/\s+/g, "-");
function resolveMention(tok) {
  const t = tok.toLowerCase();
  const agent = [...S.agents.values()].find((a) => slugAgent(a.name) === t);
  if (agent) return { type: "agent", agent };
  const model = S.models.find((m) => m.id.toLowerCase() === t) || S.models.find((m) => `${m.provider}/${m.id}`.toLowerCase() === t);
  if (model) return { type: "model", model };
  return null;
}

async function submit() {
  if (S.files.some((f) => !f.path && !f.error)) return toast("Wait for the files to finish uploading.", "warning");
  const raw = input.value;
  const files = S.files.filter((f) => f.path);
  const text = (raw.trim() + attachNote(files)).trim();
  if (!text && !S.images.length) { if (S.busy) stopAll(); return; }
  closePopup();

  // ! runs a shell command directly (!! keeps output out of the model's context)
  if (text.startsWith("!") && !S.images.length && !files.length && isPhone()) return toast("Shell commands run on a computer — switch to one of your server's agents.", "warning");
  if (text.startsWith("!") && !S.images.length && !files.length) {
    const excluded = text.startsWith("!!");
    const command = text.slice(excluded ? 2 : 1).trim();
    if (!command) return;
    clearInput();
    const id = "bash-" + Date.now();
    $("#welcome").classList.add("hidden");
    const blk = T.addBash(command, { excluded });
    S.bash.set(id, blk);
    autoscroll(true);
    const r = await cmd({ id, type: "bash", command, excludeFromContext: excluded });
    S.bash.delete(id);
    if (r.success) { if (!blk.pre.textContent) blk.pre.textContent = r.data.output; blk.ex.textContent = r.data.cancelled ? "cancelled" : `exit ${r.data.exitCode}`; }
    else blk.ex.textContent = "failed";
    return;
  }

  // app-level slash commands (only when Pi doesn't define one with the same name)
  const sm = text.match(/^\/(\S+)\s*([\s\S]*)$/);
  if (sm && APP_COMMANDS.some((c) => c.name === sm[1]) && !S.commands.some((c) => c.name === sm[1])) { clearInput(); return runAppCommand(sm[1], sm[2].trim()); }

  // @mentions: @agent forwards the message to that agent; @model(s) pick who answers.
  const mentions = [...text.matchAll(/(^|\s)@([\w.:/-]+)/g)].map((m) => ({ tok: m[2], hit: resolveMention(m[2]) })).filter((m) => m.hit);
  const stripped = mentions.reduce((t, m) => t.replace(new RegExp(`(^|\\s)@${m.tok.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?=\\s|$)`), "$1"), text).trim();
  const images = S.images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }));
  const agentHit = mentions.find((m) => m.hit.type === "agent" && m.hit.agent.id !== S.agentId);
  if (agentHit) {
    clearInput();
    const r = await safe(call, "sendToAgent", { agentId: agentHit.hit.agent.id, message: stripped });
    if (r?.success) toast(`Sent to ${agentHit.hit.agent.name}.`, "info", () => selectAgent(agentHit.hit.agent.id));
    return;
  }
  const modelHits = [...new Map(mentions.filter((m) => m.hit.type === "model").map((m) => [m.hit.model.provider + "/" + m.hit.model.id, m.hit.model])).values()];
  let rtModels = S.rtModels.length >= 2 ? S.rtModels : null;
  if (modelHits.length >= 2) rtModels = modelHits;
  if (rtModels) {
    if (S.busy) return toast("Wait for the current run to finish before starting a roundtable.", "warning");
    clearInput();
    $("#welcome").classList.add("hidden");
    safe(call, "roundtable", { agentId: S.agentId, models: rtModels.map((m) => ({ provider: m.provider, id: m.id, name: m.name })), text: stripped || text, images }).then(loadState);
    return;
  }
  if (modelHits.length === 1) {
    const m = modelHits[0];
    const r = await cmd({ type: "set_model", provider: m.provider, modelId: m.id });
    if (!r.success) return;
    await loadState();
  }
  const c = { type: "prompt", message: modelHits.length ? stripped : text };
  if (images.length) c.images = images;
  if (S.busy) c.streamingBehavior = S.queueMode;
  clearInput();
  window.PiStudioApp?.haptic?.("light");
  const r = await cmd(c);
  if (!r.success) { input.value = raw; S.files = files; renderAttachments(); autosize(); }
}
function clearInput() { input.value = ""; S.images = []; S.files = []; renderAttachments(); autosize(); }

async function runAppCommand(name, arg) {
  switch (name) {
    case "new": return newSession();
    case "permissions": { const b = $("#sec-btn"); if (b && !b.classList.contains("hidden")) return b.click(); return toast("Chats on this phone go straight to the AI and have no tools to limit.", "info"); }
    case "compact": return compact(arg);
    case "name": return arg ? (await cmd({ type: "set_session_name", name: arg }), refreshTitle(), refreshSessions()) : renameSession();
    case "model": return openModelPicker();
    case "roundtable": return openRoundtableMenu($("#roundtable-btn"));
    case "connect": return openConnections();
    case "fork": return forkPicker();
    case "clone": { const r = await cmd({ type: "clone" }); if (r.success && !r.data?.cancelled) { await loadCurrent(); toast("Session cloned.", "info"); } return; }
    case "export": return exportHtml();
    case "reload": return call("restartAgent", { agentId: S.agentId, sessionPath: S.state?.sessionFile });
  }
}

// Interrupt the current run and send what's queued straight away.
async function sendQueuedNow() {
  const q = await cmd({ type: "clear_queue" }, { quiet: true });
  const texts = [...(q.data?.steering || []), ...(q.data?.followUp || [])];
  await cmd({ type: "abort" }, { quiet: true });
  for (let i = 0; i < 60 && S.busy; i++) await new Promise((r) => setTimeout(r, 100));
  if (texts.length) await cmd({ type: "prompt", message: texts.join("\n\n") });
}
// "Edit from here" on a Pi chat message: fork just before it and put its text back in the box.
async function editFromHere(text) {
  if (S.busy) return toast("Stop the current run first.", "warning");
  const r = await cmd({ type: "get_fork_messages" });
  const msgs = (r.data?.messages || []).slice().reverse();
  const t = text.trim();
  const m = msgs.find((x) => (x.text || "").trim() === t) || msgs.find((x) => t.startsWith((x.text || "").trim().slice(0, 80)));
  if (!m) return toast("Couldn't find that message to go back to.", "warning");
  const f = await cmd({ type: "fork", entryId: m.entryId });
  if (f.success && !f.data?.cancelled) { await loadCurrent(); input.value = f.data.text || text; autosize(); input.focus(); toast("Editing a copy — the original chat is unchanged.", "info"); refreshSessions(); }
}
async function stopAll() {
  call("stopRoundtable", { agentId: S.agentId }).catch(() => {});
  const q = await cmd({ type: "clear_queue" }, { quiet: true });
  const restore = [...(q.data?.steering || []), ...(q.data?.followUp || [])];
  if (restore.length) { input.value = [restore.join("\n\n"), input.value].filter(Boolean).join("\n\n"); autosize(); }
  await cmd({ type: "abort" }, { quiet: true });
}

$("#btn-send").onclick = () => ($("#btn-send").classList.contains("stop") ? stopAll() : submit());
input.addEventListener("keydown", (e) => {
  if (!$("#slash-menu").classList.contains("hidden")) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); movePopup(e.key === "ArrowDown" ? 1 : -1); return; }
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) { e.preventDefault(); pickPopup(); return; }
    if (e.key === "Escape") { e.preventDefault(); closePopup(); return; }
  }
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  else if (e.key === "Escape" && S.busy) { e.preventDefault(); stopAll(); }
});
$("#queue-mode").onclick = () => { S.queueMode = S.queueMode === "steer" ? "followUp" : "steer"; $("#queue-mode").textContent = S.queueMode === "steer" ? "steer" : "follow-up"; updateSendBtn(); };

// ---- popup: "/" commands and "@" mentions ----
let popItems = [], popSel = 0, popMode = null;
function updatePopup() {
  const v = input.value;
  const pos = input.selectionStart;
  const slash = v.match(/^\/(\S*)$/);
  const at = v.slice(0, pos).match(/(^|\s)@([\w.:/-]*)$/);
  if (slash) {
    const q = slash[1].toLowerCase();
    const all = [...S.commands, ...APP_COMMANDS.filter((a) => !S.commands.some((c) => c.name === a.name))];
    popItems = all.filter((c) => c.name.toLowerCase().includes(q))
      .sort((a, b) => a.name.toLowerCase().indexOf(q) - b.name.toLowerCase().indexOf(q))
      .slice(0, 40).map((c) => ({ label: "/" + c.name, desc: c.description || "", src: c.source, insert: "/" + c.name + " ", replaceAll: true }));
    popMode = "slash";
  } else if (at) {
    const q = at[2].toLowerCase();
    const agentsItems = [...S.agents.values()].filter((a) => a.id !== S.agentId && slugAgent(a.name).includes(q))
      .map((a) => ({ label: "@" + slugAgent(a.name), desc: `send to agent · ${baseName(a.workspace)}`, src: "agent", insert: "@" + slugAgent(a.name) + " ", tokLen: at[2].length }));
    const modelItems = S.models.filter((m) => `${m.id} ${m.name} ${m.provider}`.toLowerCase().includes(q)).slice(0, 30)
      .map((m) => ({ label: "@" + m.id, desc: `${m.name || ""} · ${m.provider}`, src: "model", insert: "@" + m.id + " ", tokLen: at[2].length }));
    popItems = [...agentsItems, ...modelItems];
    popMode = "at";
  } else return closePopup();
  if (!popItems.length) return closePopup();
  popSel = 0;
  renderPopup();
}
function renderPopup() {
  const menu = $("#slash-menu");
  menu.replaceChildren();
  if (popMode === "at") menu.append(h("div", "menu-group", "Mention an agent to send it this message · a model to have it answer · two or more models for a roundtable"));
  popItems.forEach((c, i) => {
    const b = h("button", "menu-item" + (i === popSel ? " sel" : ""));
    b.append(h("span", "n", c.label), h("span", "d", c.desc), h("span", "src", c.src));
    b.onmousedown = (e) => { e.preventDefault(); popSel = i; pickPopup(); };
    menu.appendChild(b);
  });
  menu.classList.remove("hidden");
  menu.querySelectorAll(".menu-item")[popSel]?.scrollIntoView({ block: "nearest" });
}
function movePopup(d) { popSel = (popSel + d + popItems.length) % popItems.length; renderPopup(); }
function pickPopup() {
  const c = popItems[popSel];
  if (!c) return;
  if (c.replaceAll) input.value = c.insert;
  else {
    const pos = input.selectionStart;
    const before = input.value.slice(0, pos - c.tokLen - 1), after = input.value.slice(pos);
    input.value = before + c.insert + after.replace(/^\s/, "");
    const np = (before + c.insert).length;
    input.setSelectionRange(np, np);
  }
  closePopup(); autosize(); input.focus();
}
function closePopup() { $("#slash-menu").classList.add("hidden"); popMode = null; }

function renderQueue(steering, followUp) {
  const q = $("#queue");
  q.replaceChildren();
  for (const t of steering) { const d = h("div", "q"); d.append(h("b", null, "steer"), h("span", "ellip", t)); q.appendChild(d); }
  for (const t of followUp) { const d = h("div", "q"); d.append(h("b", null, "follow-up"), h("span", "ellip", t.replace(AGENT_MSG, ""))); q.appendChild(d); }
  if (q.children.length) {
    const now = h("button", "q-now", "Send now");
    now.title = "Stop what the model is doing so it reads your message right away";
    now.onclick = () => { now.disabled = true; now.textContent = "Interrupting…"; sendQueuedNow(); };
    q.appendChild(now);
  }
  q.classList.toggle("hidden", !q.children.length);
}

// ---- images ----
// Phone photos are big (and sometimes HEIC, which the AIs don't accept): send a JPEG of at most 2000px instead.
async function imageForAI(file) {
  const raw = () => new Promise((res) => { const fr = new FileReader(); fr.onload = () => res({ mimeType: file.type || "image/png", data: String(fr.result).split(",")[1] }); fr.readAsDataURL(file); });
  const ok = /^image\/(png|jpeg|gif|webp)$/.test(file.type);
  if (ok && file.size < 1.5 * 1024 * 1024) return raw();
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close?.();
    return { mimeType: "image/jpeg", data: c.toDataURL("image/jpeg", 0.85).split(",")[1] };
  } catch {
    if (ok) return raw();
    toast(`Couldn't read ${file.name || "that image"} — try a PNG or JPEG.`, "warn");
    return null;
  }
}
// ---- Files that aren't pictures: uploaded into the chat's folder (".pi-attachments") on the computer its tools
// act on; the message then lists their paths so the AI opens them with its file tools.
const isPicture = (file) => /^image\/(png|jpe?g|gif|webp|heic|heif|bmp)$/i.test(file.type || "");
function uploadAttachment(file, target, onProgress) {
  return call("attachTicket", { ...target, name: file.name }).then((rel) => new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("PUT", xferUrl(rel));
    x.upload.onprogress = (ev) => { if (ev.lengthComputable) onProgress?.(ev.loaded / ev.total); };
    x.onload = () => { let j = {}; try { j = JSON.parse(x.responseText); } catch {} if (x.status >= 400 || !j.path) reject(new Error(j.error || `upload failed (${x.status})`)); else resolve({ name: file.name, path: j.path, size: file.size }); };
    x.onerror = () => reject(new Error("upload failed"));
    x.send(file);
  }));
}
function attachNote(files) {
  if (!files.length) return "";
  return `\n\n[Attached file${files.length > 1 ? "s" : ""} — open with your file tools:\n${files.map((f) => `- ${f.path} (${bytes(f.size)})`).join("\n")}]`;
}
// ---- Files from a chat: downloaded from the computer the chat works on (phone: Downloads; PC: save dialog).
async function downloadChatFile(target, p) {
  try {
    const rel = await call("fileTicket", { ...target, path: p });
    const name = String(p).split("/").pop() || "file";
    const url = xferUrl(rel) + "/" + encodeURIComponent(name); // the name at the end is what Android saves it as
    if (window.bridge.desktop) return call("download", { url });
    if (window.PiStudioApp?.download) return window.PiStudioApp.download(url);
    const el = h("a"); el.href = url; el.download = name; document.body.append(el); el.click(); el.remove();
  } catch (e) { toast(`Couldn't download: ${e.message}`, "error"); }
}
// The card for a file the AI sent with send_file.
function sentFileCard(p, note, onDownload) {
  const name = String(p || "").split("/").pop() || "file";
  const card = h("div", "sent-file");
  const meta = h("div", "sf-meta");
  meta.append(h("span", "sf-name", name), h("span", "sf-sub", note || p));
  const b = h("button", "sf-dl", "Download");
  b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); onDownload(); };
  card.append(h("span", "att-ic", (name.includes(".") ? name.split(".").pop() : "file").slice(0, 4).toUpperCase()), meta, b);
  return card;
}
// A small download button for a step that wrote a file.
function dlButton(onDownload) {
  const b = h("span", "dl-btn"); // not a <button>: it sits inside a step's header, which is one
  b.setAttribute("role", "button");
  b.title = "Download this file";
  b.append(svg('<path d="M10 3v10M6 9l4 4 4-4M4 16h12"/>'));
  b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); onDownload(); };
  return b;
}
// A chip for a non-picture attachment: name, then upload progress or size.
function fileChip(f, onRemove) {
  const d = h("div", "att file");
  const ic = h("span", "att-ic", (f.name.split(".").pop() || "file").slice(0, 4).toUpperCase());
  const meta = h("div", "att-meta");
  meta.append(h("span", "att-name", f.name), h("span", "att-sub", f.error ? "failed" : f.path ? bytes(f.size) : `uploading ${Math.round((f.progress || 0) * 100)}%`));
  if (f.error) d.classList.add("error");
  const x = h("button", null, "×");
  x.onclick = onRemove;
  d.append(ic, meta, x);
  return d;
}
function addPiFile(file) {
  if (isPicture(file)) return addImageFile(file);
  if (!S.agentId) return toast("Open a chat first.", "warning");
  const f = { name: file.name, size: file.size, progress: 0 };
  S.files.push(f);
  renderAttachments();
  uploadAttachment(file, { agentId: S.agentId }, (p) => { f.progress = p; renderAttachments(); })
    .then((r) => { Object.assign(f, r); renderAttachments(); })
    .catch((e) => { f.error = e.message; renderAttachments(); toast(`${file.name}: ${e.message}`, "error"); });
}
async function addImageFile(file) {
  const im = await imageForAI(file);
  if (!im) return;
  S.images.push({ name: file.name, ...im });
  renderAttachments();
}
function renderAttachments() {
  const a = $("#attachments");
  a.replaceChildren();
  S.images.forEach((im, i) => {
    const d = h("div", "att");
    const img = h("img");
    img.src = `data:${im.mimeType};base64,${im.data}`;
    const x = h("button", null, "×");
    x.onclick = () => { S.images.splice(i, 1); renderAttachments(); };
    d.append(img, x);
    a.appendChild(d);
  });
  S.files.forEach((f, i) => a.appendChild(fileChip(f, () => { S.files.splice(i, 1); renderAttachments(); })));
  a.classList.toggle("hidden", !S.images.length && !S.files.length);
  updateSendBtn();
}
$("#btn-attach").onclick = () => pickImageFiles((file) => addPiFile(file), true);
// A file picker that works in Android's WebView too: the input must stay in the page until the pick comes back.
function pickImageFiles(onFile, anyFile) {
  const f = h("input"); f.type = "file"; if (!anyFile) f.accept = "image/*"; f.multiple = true;
  f.style.display = "none";
  document.body.append(f);
  f.onchange = () => { for (const file of f.files) onFile(file); f.remove(); };
  f.addEventListener("cancel", () => f.remove());
  f.click();
}
input.addEventListener("paste", (e) => { for (const it of e.clipboardData.items) if (it.kind === "file") { e.preventDefault(); addPiFile(it.getAsFile()); } });
$("#composer").addEventListener("dragover", (e) => e.preventDefault());
$("#composer").addEventListener("drop", (e) => { e.preventDefault(); for (const f of e.dataTransfer.files) addPiFile(f); });

// ================================================================= roundtable
function renderRoundtable() {
  const bar = $("#roundtable-bar");
  bar.replaceChildren();
  const on = S.rtModels.length > 0;
  $("#roundtable-btn").classList.toggle("on", on);
  $("#roundtable-label").textContent = on ? `Roundtable · ${S.rtModels.length}` : "Roundtable";
  bar.classList.toggle("hidden", !on);
  if (!on) return;
  bar.append(h("span", null, "Roundtable:"));
  S.rtModels.forEach((m, i) => {
    const c = h("span", "chip");
    c.append(h("span", "n", String(i + 1)), h("span", null, m.name || m.id));
    const x = h("button", null, "×");
    x.onclick = () => { S.rtModels.splice(i, 1); renderRoundtable(); };
    c.append(x);
    bar.append(c);
  });
  bar.append(h("span", null, S.rtModels.length < 2 ? "— add at least one more model" : "— each answers in turn and sees the others"));
}
function openRoundtableMenu(anchor) {
  if (S.models.length < 2) return toast("Connect at least two models to run a roundtable.", "warning");
  floatingMenu(anchor, (m) => {
    m.append(h("div", "menu-group", "Models answer in the order you pick them"));
    const draw = () => {
      $$(".menu-item", m).forEach((e) => e.remove());
      for (const md of S.models) {
        const idx = S.rtModels.findIndex((x) => x.provider === md.provider && x.id === md.id);
        const b = h("button", "menu-item cb" + (idx >= 0 ? " on" : ""));
        b.append(h("span", "n", md.name || md.id), h("span", "d", idx >= 0 ? `#${idx + 1} · ${md.provider}` : md.provider));
        b.onclick = () => { if (idx >= 0) S.rtModels.splice(idx, 1); else S.rtModels.push(md); renderRoundtable(); draw(); };
        m.append(b);
      }
      if (S.rtModels.length) { const clr = menuItem("Turn off roundtable", () => { S.rtModels = []; renderRoundtable(); }); m.append(clr); }
    };
    draw();
  }, { above: true });
}
$("#roundtable-btn").onclick = (e) => openRoundtableMenu(e.currentTarget);

// ================================================================= menus
function floatingMenu(anchor, build, { above } = {}) {
  closeMenus();
  const m = h("div", "popover floating-menu");
  m.id = "floating-menu";
  document.body.appendChild(m);
  build(m);
  const r = anchor.getBoundingClientRect(), mr = m.getBoundingClientRect();
  const left = Math.min(r.left, window.innerWidth - mr.width - 10);
  const top = above || r.bottom + mr.height > window.innerHeight - 10 ? r.top - mr.height - 6 : r.bottom + 6;
  m.style.left = Math.max(10, left) + "px";
  m.style.top = Math.max(10, top) + "px";
  setTimeout(() => document.addEventListener("mousedown", outside), 0);
  function outside(e) { if (!m.contains(e.target)) { closeMenus(); document.removeEventListener("mousedown", outside); } }
  return m;
}
function closeMenus() { $("#floating-menu")?.remove(); }
function menuItem(label, onClick, { check, desc } = {}) {
  const b = h("button", "menu-item" + (check === true ? " check" : check === false ? " nocheck" : ""));
  const n = h("span", "n", label);
  n.style.fontFamily = "var(--font)";
  b.append(n);
  if (desc) b.append(h("span", "d", desc));
  b.onclick = () => { closeMenus(); onClick(); };
  return b;
}
function openModelMenu(anchor) {
  if (!S.models.length) return openConnections();
  floatingMenu(anchor, (m) => {
    const f = h("input", "menu-filter");
    f.placeholder = "Search models…";
    const list = h("div");
    m.append(f, list);
    const cur = realModel(S.state?.model);
    const draw = () => {
      list.replaceChildren();
      const q = f.value.toLowerCase();
      const byProv = {};
      for (const md of S.models) if (!q || `${md.provider} ${md.id} ${md.name}`.toLowerCase().includes(q)) (byProv[md.provider] ||= []).push(md);
      for (const [prov, ms] of Object.entries(byProv)) {
        list.append(h("div", "menu-group", prov + (isOffline(prov) ? " · offline" : "")));
        for (const md of ms) list.append(menuItem(md.name || md.id, async () => {
          const r = await cmd({ type: "set_model", provider: md.provider, modelId: md.id });
          if (r.success) loadState();
        }, { check: !!(cur && cur.id === md.id && cur.provider === md.provider), desc: isOffline(md.provider) ? "server off" : md.contextWindow ? `${fmtNum(md.contextWindow)} ctx` : "" }));
      }
      list.append(h("div", "menu-sep"), menuItem("Add models & connections…", () => openConnections()));
    };
    f.oninput = draw;
    draw();
    setTimeout(() => f.focus(), 0);
  }, { above: true });
}
async function openThinkingMenu(anchor) {
  const r = await cmd({ type: "get_available_thinking_levels" }, { quiet: true });
  const levels = r.data?.levels || ["off"];
  floatingMenu(anchor, (m) => {
    m.append(h("div", "menu-group", "Thinking level"));
    for (const l of levels) m.append(menuItem(l, async () => { await cmd({ type: "set_thinking_level", level: l }); $("#thinking-level").textContent = l; if (S.state) S.state.thinkingLevel = l; }, { check: l === S.state?.thinkingLevel }));
  }, { above: true });
}

$("#thinking-btn").onclick = (e) => openThinkingMenu(e.currentTarget);

// ---- Dictation (Android's speech recognizer through the app bridge): words appear live as you speak.
const VOICE = { active: false, keep: false, ta: null, btn: null, base: "", last: "" };
const canVoice = () => !!window.PiStudioApp?.startVoice;
function voiceButton(ta) {
  const b = h("button", "icon-btn mic-btn" + (canVoice() ? "" : " hidden"));
  b.title = "Dictate";
  b.append(svg('<rect x="7.5" y="3" width="5" height="9" rx="2.5"/><path d="M5 9.5a5 5 0 0 0 10 0M10 14.5V17"/>'));
  b.onclick = (e) => { e.preventDefault(); VOICE.active && VOICE.ta === ta ? voiceStop() : voiceStart(ta, b); };
  return b;
}
function voiceStart(ta, btn) {
  if (VOICE.active) voiceStop();
  Object.assign(VOICE, { active: true, keep: true, ta, btn, base: ta.value && !/\s$/.test(ta.value) ? ta.value + " " : ta.value, last: ta.value });
  btn.classList.add("rec");
  window.PiStudioApp.startVoice();
}
function voiceStop(cancel) {
  VOICE.keep = false; VOICE.active = false;
  VOICE.btn?.classList.remove("rec");
  VOICE.btn?.style.removeProperty("--lvl");
  try { cancel ? window.PiStudioApp.cancelVoice() : window.PiStudioApp.stopVoice(); } catch {}
}
window.__voice = (type, text) => {
  const ta = VOICE.ta;
  if (!ta) return;
  if ((type === "partial" || type === "final") && ta.value !== VOICE.last) {
    // You typed or sent in the meantime: sent (empty box) stops dictation; edits become the new start.
    if (!ta.value.trim()) return voiceStop(true);
    VOICE.base = /\s$/.test(ta.value) ? ta.value : ta.value + " ";
  }
  const put = (t) => { ta.value = VOICE.base + t; VOICE.last = ta.value; ta.dispatchEvent(new Event("input")); ta.scrollTop = ta.scrollHeight; };
  if (type === "partial") put(text);
  else if (type === "final") {
    if (text) { put(text); VOICE.base = ta.value + " "; }
    if (VOICE.keep) window.PiStudioApp.startVoice(); else VOICE.ta = null; // keep listening until you tap stop
  } else if (type === "level") VOICE.btn?.style.setProperty("--lvl", Math.max(0, Math.min(1, (+text + 2) / 10)).toFixed(2));
  else if (type === "error") {
    const code = text;
    if ((code === "7" || code === "6") && VOICE.keep) return window.PiStudioApp.startVoice(); // silence: keep listening
    if (code === "5" || code === "8") return; // our own stop / busy restart
    voiceStop(true);
    toast(code === "denied" || code === "9" ? "Pi Studio needs microphone permission for dictation." : code === "2" || code === "1" ? "Dictation needs an internet connection." : /^\d+$/.test(code) ? `Dictation stopped (error ${code}).` : code, "warn");
  }
};

// ---- Copy a reply: a small button on Claude's (or any model's) messages, shown on hover / tap.
function armCopy(e) {
  const md = e.target.closest?.(".md");
  if (!md || !md.closest("#transcript, #ccview") || md.closest(".tool, .ag-card, .ap-card")) return;
  document.querySelectorAll(".md.copy-show").forEach((x) => x !== md && x.classList.remove("copy-show"));
  if (e.type === "click") md.classList.add("copy-show");
  if (md.querySelector(":scope > .md-copy")) return;
  const b = h("button", "md-copy", "Copy");
  b.onclick = (ev) => { ev.stopPropagation(); navigator.clipboard.writeText(md._md || md.innerText); b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1400); };
  md.append(b);
}
document.addEventListener("pointerover", armCopy);
$("#btn-send").before(voiceButton($("#input")));
document.addEventListener("click", armCopy);

// ---- Find in chat: highlights matches without touching the messages (CSS Highlight API).
function openFind() {
  const cc = S_CC?.view;
  const root = cc ? $("#ccview .inner") : $("#transcript");
  const scroller = cc ? $("#ccview .cv-body") : $("#scroller");
  if (!root) return;
  $(".find-bar")?.remove();
  const bar = h("div", "find-bar");
  const inp = h("input"); inp.placeholder = "Find in this chat";
  const count = h("span", "find-count", "");
  const prev = h("button", "icon-btn", "↑"), next = h("button", "icon-btn", "↓"), x = h("button", "icon-btn", "✕");
  bar.append(inp, count, prev, next, x);
  $("#main").append(bar);
  let ranges = [], at = 0;
  const hl = typeof Highlight !== "undefined" && CSS.highlights;
  const clear = () => { if (hl) { CSS.highlights.delete("find"); CSS.highlights.delete("find-cur"); } };
  const show = () => {
    count.textContent = inp.value ? (ranges.length ? `${at + 1} of ${ranges.length}` : "No matches") : "";
    if (!hl) return;
    CSS.highlights.set("find", new Highlight(...ranges));
    if (ranges[at]) {
      CSS.highlights.set("find-cur", new Highlight(ranges[at]));
      const el = ranges[at].startContainer.parentElement;
      el?.closest("details")?.setAttribute("open", "");
      const r = ranges[at].getBoundingClientRect(), s = scroller.getBoundingClientRect();
      scroller.scrollTop += r.top - s.top - s.height / 3;
    } else CSS.highlights.delete("find-cur");
  };
  const run = () => {
    ranges = []; at = 0;
    const q = inp.value.toLowerCase();
    if (q) {
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement?.closest(".md-copy, .msg-acts, button.copy-code") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
      for (let n; (n = w.nextNode()) && ranges.length < 500; ) {
        const t = n.data.toLowerCase();
        for (let i = t.indexOf(q); i >= 0 && ranges.length < 500; i = t.indexOf(q, i + q.length)) { const r = new Range(); r.setStart(n, i); r.setEnd(n, i + q.length); ranges.push(r); }
      }
      at = Math.max(0, ranges.length - 1); // start from the newest match
    }
    show();
  };
  let t; inp.oninput = () => { clearTimeout(t); t = setTimeout(run, 150); };
  const step = (d) => { if (ranges.length) { at = (at + d + ranges.length) % ranges.length; show(); } };
  prev.onclick = () => step(-1); next.onclick = () => step(1);
  const close = () => { clear(); bar.remove(); };
  x.onclick = close;
  inp.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? 1 : -1); } else if (e.key === "Escape") close(); };
  inp.focus();
}
document.addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && !e.shiftKey) { e.preventDefault(); openFind(); } });
$("#session-title-btn").onclick = (e) => S_CC?.view && S_CC.menu ? S_CC.menu(e.currentTarget) : floatingMenu(e.currentTarget, (m) => {
  if (isPhone()) return m.append(menuItem("Rename…", renameSession), menuItem("Find in chat", openFind), menuItem("Fork from a message…", forkPicker), menuItem("New chat", newSession));
  m.append(
    menuItem("Rename…", renameSession),
    menuItem("Find in chat", openFind, { desc: "Ctrl+F" }),
    menuItem("Fork from a message…", forkPicker),
    menuItem("Clone session", () => runAppCommand("clone")),
    menuItem("Compact context", () => compact("")),
    h("div", "menu-sep"),
    menuItem("Export as HTML", exportHtml),
    menuItem("Copy session file path", () => { if (S.state?.sessionFile) navigator.clipboard.writeText(S.state.sessionFile); }),
    menuItem("Restart this agent", () => runAppCommand("reload")),
    ...(window.PiStudioApp ? [h("div", "menu-sep"), menuItem("Change server…", () => window.PiStudioApp.changeServer())] : []),
  );
});
$("#workspace-chip").onclick = (e) => isPhone() ? openConnections("phone") : floatingMenu(e.currentTarget, (m) => {
  const a = S.agents.get(S.agentId);
  m.append(h("div", "menu-group", `${a?.name || "Agent"}'s folder`));
  for (const d of S.info.recentWorkspaces || []) {
    m.append(menuItem(tilde(d), async () => { if (S.busy) return toast("Stop the current run first.", "warning"); await safe(call, "updateAgent", { agentId: S.agentId, workspace: d }); }, { check: d === a?.workspace }));
  }
  const sec = a?.security || { level: "sandbox" };
  m.append(h("div", "menu-sep"), menuItem("Choose folder…", async () => {
    if (S.busy) return toast("Stop the current run first.", "warning");
    // An agent that works on your PC picks a folder there (where its tools act); a sandboxed one picks on the server.
    if (sec.level !== "sandbox" && sec.nodeId) {
      const nodes = (await call("nodes").catch(() => [])) || [];
      const node = nodes.find((x) => x.id === sec.nodeId);
      if (!node?.online) return toast(`${node?.name || "That PC"} isn't reachable right now.`, "warning");
      const d = await pickNodePath(node.id, { mode: "folder", start: sec.folder || node.info?.home, title: `Which folder on ${node.name} should ${a.name} work in?` });
      if (!d) return;
      const st = await safe(call, "setSecurity", { agentId: a.id, level: sec.level, nodeId: node.id, folder: d });
      if (st) { S.agents.set(a.id, { ...a, ...st }); renderSecurity(); toast(`${a.name} now works in ${d} on ${node.name}.`, "info"); }
      return;
    }
    const d = await pickFolder(a?.workspace);
    if (d) await safe(call, "updateAgent", { agentId: S.agentId, workspace: d });
  }, { desc: sec.level !== "sandbox" && sec.folder ? `now: ${sec.folder}` : "on the server (sandboxed)" }));
}, { above: true });

// A folder tree on the server (for sandboxed agents): tap a folder to open it, the path bar to go back up.
async function pickFolder(defaultPath) {
  if (window.bridge.desktop) return call("pickFolder", { defaultPath });
  return modal((box, close) => {
    box.classList.add("sheet");
    box.append(h("h3", null, "Choose a folder on the server"), h("div", "hint", "Sandboxed agents work inside the server's projects folder. To work on your PC, use the security button (Folder only / Full access)."));
    const crumbs = h("div", "fb-crumbs");
    const list = h("div", "folder-browser");
    let dir = defaultPath || "/workspace";
    const acts = h("div", "actions");
    const no = h("button", "btn", "Cancel"), ok = h("button", "primary-btn", "Use this folder");
    no.onclick = () => close(null); ok.onclick = () => close(dir);
    const load = async (d) => {
      const r = await safe(call, "listDirs", { dir: d });
      if (!r) return;
      dir = r.dir;
      // Path bar: every part is tappable.
      crumbs.replaceChildren();
      const parts = dir.split("/").filter(Boolean);
      const root = h("button", "fb-crumb", "/"); root.onclick = () => load("/"); crumbs.append(root);
      parts.forEach((p, i) => { const b = h("button", "fb-crumb", p); b.onclick = () => load("/" + parts.slice(0, i + 1).join("/")); crumbs.append(h("span", "fb-sep", "›"), b); });
      list.replaceChildren();
      if (r.parent) { const up = h("button", "fb-row up"); up.append(h("span", "fb-ic", "↑"), h("span", "fb-name", "Up")); up.onclick = () => load(r.parent); list.append(up); }
      if (!r.entries.length) list.append(h("div", "hint fb-empty", "No folders in here."));
      for (const e of r.entries) { const b = h("button", "fb-row"); b.append(h("span", "fb-ic", "📁"), h("span", "fb-name", e), h("span", "fb-go", "›")); b.onclick = () => load((dir === "/" ? "" : dir) + "/" + e); list.append(b); }
      ok.textContent = `Use “${parts[parts.length - 1] || "/"}”`;
    };
    acts.append(no, ok);
    box.append(crumbs, list, acts);
    load(dir);
  });
}

// ================================================================= session actions
async function renameSession() {
  const name = await promptModal("Rename session", "", { value: S.state?.sessionName || $("#session-title").textContent });
  if (name == null || !name.trim()) return;
  await cmd({ type: "set_session_name", name: name.trim() });
  refreshTitle(); refreshSessions();
}
async function compact(instructions) {
  if (S.busy) return toast("Wait for the current run to finish.", "warning");
  const c = { type: "compact" };
  if (instructions) c.customInstructions = instructions;
  const r = await cmd(c);
  if (r.success) { toast(`Compacted: ${fmtNum(r.data.tokensBefore)} → ~${fmtNum(r.data.estimatedTokensAfter)} tokens.`, "info"); refreshStats(); }
}
async function exportHtml() {
  const r = await cmd({ type: "export_html" });
  if (r.success) toast(`Exported to ${r.data.path}`, "info", window.bridge.desktop ? () => call("openPath", { agentId: S.agentId, p: r.data.path }) : null);
}
async function forkPicker() {
  if (S.busy) return toast("Stop the current run first.", "warning");
  const r = await cmd({ type: "get_fork_messages" });
  const msgs = r.data?.messages || [];
  if (!msgs.length) return toast("No earlier messages to fork from yet.", "info");
  const pick = await selectModal("Fork from which message?", msgs.map((m) => m.text.slice(0, 140)), "The new session starts just before that message; its text goes back in the composer so you can change it.");
  if (pick == null) return;
  const f = await cmd({ type: "fork", entryId: msgs[pick].entryId });
  if (f.success && !f.data?.cancelled) { await loadCurrent(); input.value = f.data.text || ""; autosize(); input.focus(); }
}
async function showCommands() {
  const all = [...S.commands, ...APP_COMMANDS];
  const pick = await selectModal("Skills & commands", all.map((c) => `/${c.name}${c.description ? " — " + c.description : ""}  [${c.source}]`), "Pick one to put it in the composer. Add skills in ~/.pi/agent/skills or .pi/skills, prompt templates in …/prompts.");
  if (pick == null) return;
  input.value = "/" + all[pick].name + " ";
  autosize(); input.focus();
}

// ================================================================= usage limits
function parseReset(v) {
  if (v == null || v === "") return null;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n > 1e12) return n;
    if (n > 1e9) return n * 1000;
    return Date.now() + n * 1000;
  }
  const dur = s.match(/^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:(\d+)ms)?$/);
  if (dur && dur[0]) return Date.now() + ((+dur[1] || 0) * 3600 + (+dur[2] || 0) * 60 + (+dur[3] || 0)) * 1000 + (+dur[4] || 0);
  const t = Date.parse(s);
  return isNaN(t) ? null : t;
}
function fmtReset(ms) {
  if (!ms) return "";
  const diff = ms - Date.now();
  if (diff <= 0) return "Resets now";
  if (diff < 3600e3) return `Resets in ${Math.max(1, Math.round(diff / 60e3))} min`;
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  return "Resets " + (sameDay ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }));
}
const LIMIT_LABELS = { "5h": "5-hour limit", "7d": "Weekly limit", "7d_opus": "Weekly limit (Opus)", "7d_sonnet": "Weekly limit (Sonnet)", "7d_model": "Weekly limit (this model)", "7d_oauth_apps": "Weekly limit (apps)" };
function parseLimits(snap) {
  const hd = snap.headers || {};
  const items = [];
  const uni = {};
  for (const [k, v] of Object.entries(hd)) {
    const m = k.match(/^anthropic-ratelimit-unified-([a-z0-9_]+)-(utilization|reset|status)$/);
    if (m) (uni[m[1]] ||= {})[m[2]] = v;
  }
  for (const [w, d] of Object.entries(uni)) {
    let u = parseFloat(d.utilization);
    if (!isFinite(u)) continue; // no percentage reported for this window
    if (u <= 1.0001) u *= 100;
    const reset = parseReset(d.reset);
    // The window has reset since these numbers came in: they're stale until the next update.
    if (reset && reset <= Date.now()) { items.push({ label: LIMIT_LABELS[w] || `${w} limit`, pct: 0, detail: "Reset", reset: null, status: d.status }); continue; }
    items.push({ label: LIMIT_LABELS[w] || `${w} limit`, pct: u, reset, status: d.status });
  }
  const pairs = {};
  for (const [k, v] of Object.entries(hd)) {
    if (k.startsWith("anthropic-ratelimit-unified")) continue;
    const a = k.match(/^(?:anthropic-)?ratelimit-(.+)-(limit|remaining|reset)$/);
    const b = k.match(/^x-ratelimit-(limit|remaining|reset)-(.+)$/);
    if (a) (pairs[a[1]] ||= {})[a[2]] = v;
    else if (b) (pairs[b[2]] ||= {})[b[1]] = v;
  }
  for (const [name, d] of Object.entries(pairs)) {
    const lim = Number(d.limit), rem = Number(d.remaining);
    if (!(lim > 0) || isNaN(rem)) continue;
    items.push({ label: name.replace(/[-_]/g, " ").replace(/^./, (c) => c.toUpperCase()) + " per minute", pct: (1 - rem / lim) * 100, detail: `${fmtNum(rem)} of ${fmtNum(lim)} left`, reset: parseReset(d.reset) });
  }
  return { items, status: hd["anthropic-ratelimit-unified-status"], overallReset: parseReset(hd["anthropic-ratelimit-unified-reset"]), retryAfter: hd["retry-after"], http: snap.status };
}
function renderLimits() {
  const box = $("#limits");
  box.replaceChildren();
  const cur = realModel(S.state?.model);
  const provs = Object.keys(S.limits).sort((a, b) => (a === cur?.provider ? -1 : b === cur?.provider ? 1 : 0));
  if (!provs.length) {
    const isLocal = cur && S.models.find((m) => m.provider === cur.provider && m.id === cur.id)?.cost?.input === 0 && /localhost|127\.0\.0\.1/.test(cur.baseUrl || "");
    box.textContent = isLocal ? "Local model — no usage limits." : "Limits appear after the first reply from a provider that reports them.";
    banner("usage", null);
    return;
  }
  for (const p of provs) {
    const L = parseLimits(S.limits[p]);
    box.append(h("div", "limits-prov", `${p}${S.limits[p].model ? " · " + S.limits[p].model : ""}`));
    if (!L.items.length) box.append(h("div", "small muted", L.http === 429 ? `Rate limited${L.retryAfter ? ` — retry after ${L.retryAfter}s` : ""}.` : "No limit details reported."));
    for (const it of L.items) {
      const row = h("div", "limit");
      const lt = h("div", "lt");
      lt.append(h("span", null, it.label), h("span", null, it.detail || `${Math.round(it.pct)}% used`));
      const bar = h("div", "bar");
      const fill = h("i", it.pct >= 100 || it.status === "rejected" ? "full" : it.pct >= 75 ? "warn" : "");
      fill.style.width = Math.min(100, Math.max(1, it.pct)) + "%";
      bar.append(fill);
      row.append(lt, bar);
      if (it.reset) row.append(h("div", "rs", fmtReset(it.reset)));
      box.append(row);
    }
    const raw = h("details", "raw");
    raw.append(h("summary", null, "Raw headers"), h("pre", null, Object.entries(S.limits[p].headers || {}).map(([k, v]) => `${k}: ${v}`).join("\n") || "(none)"));
    box.append(raw);
  }
  // Banner for the active model's provider, like "Approaching weekly usage limit".
  const snap = cur && S.limits[cur.provider];
  if (!snap) return banner("usage", null);
  const L = parseLimits(snap);
  const worst = L.items.slice().sort((a, b) => b.pct - a.pct)[0];
  const blocked = L.status === "rejected" || snap.status === 429 || (worst && worst.pct >= 100);
  const warn = L.status === "allowed_warning" || (worst && worst.pct >= 75);
  const key = `${cur.provider}:${worst?.label}:${blocked ? "b" : warn ? "w" : ""}`;
  if ((!blocked && !warn) || S.limitDismissed === key) return banner("usage", null);
  const what = worst ? worst.label.replace(/ limit/, " usage limit").replace(/^./, (c) => c.toLowerCase()) : "usage limit";
  const reset = fmtReset(worst?.reset || L.overallReset);
  banner("usage", `${blocked ? "Reached" : "Approaching"} ${what}${reset ? ` · ${reset}` : ""}`, blocked ? "error" : "warn",
    [["Details", () => { $("#app").classList.remove("no-panel"); $("#limits-sec").scrollIntoView({ behavior: "smooth" }); }], ["✕", () => { S.limitDismissed = key; banner("usage", null); }]]);
}
window.bridge.on("limits", (l) => { S.limits = l; renderLimits(); });
setInterval(() => { if (Object.keys(S.limits).length) renderLimits(); }, 60e3);

// ================================================================= connections (Claude, cloud, local models)
async function openConnections(tab = "accounts") {
  let close;
  const p = modal((box, c) => {
    close = c;
    box.classList.add("wide");
    const mh = h("div", "mh");
    mh.append(h("h3", null, "Models & connections"));
    const x = h("button", "icon-btn", "✕");
    x.onclick = () => c(null);
    mh.append(x);
    const tabs = h("div", "tabs");
    const body = h("div", "mbody");
    const tabsDef = appMode()
      ? [["phone", `This ${deviceWord()}`], ["server", "Server"], ...(serverOn() ? [["accounts", "Server: cloud"], ["local", "Server: local models"], ["remote", "Remote access"]] : [])]
      : [["accounts", "Claude & cloud"], ["local", "Local models"], ["remote", "Remote access"]];
    if (!tabsDef.some((t) => t[0] === tab)) tab = tabsDef[0][0];
    const show = (id) => {
      $$(".tab", tabs).forEach((t) => t.classList.toggle("on", t.dataset.id === id));
      body.replaceChildren(h("div", "muted small", "Checking…"));
      ({ accounts: renderAccounts, local: renderLocal, remote: renderRemote, phone: renderPhoneKeys, server: renderServerTab })[id](body);
    };
    for (const [id, label] of tabsDef) { const t = h("button", "tab", label); t.dataset.id = id; t.onclick = () => show(id); tabs.append(t); }
    box.append(mh, tabs, body);
    show(tab);
  });
  await p;
  // Pick up new models after the dialog closes.
  setTimeout(loadAgentData, 300);
}
$("#nav-connections").onclick = () => openConnections();

async function renderAccounts(body) {
  const providers = await safe(call, "providers");
  if (!providers) return;
  body.replaceChildren();
  const anth = providers.find((p) => p.id === "anthropic");
  const connectedLabel = (p) => p.status === "ready" ? (p.stored === "oauth" ? "Signed in" : p.stored === "api_key" ? "API key saved" : p.fromEnv ? `Using ${p.env}` : "Connected") : null;

  // Claude hero
  const hero = h("div", "hero");
  hero.append(h("div", "logo", "C"));
  const txt = h("div");
  const title = h("h4");
  title.append(document.createTextNode("Claude "));
  const pill = h("span", "status-pill" + (anth.status === "ready" ? " ok" : ""), connectedLabel(anth) || "Not connected");
  title.append(pill);
  txt.append(title, h("p", null, "Sign in with your Claude Pro or Max plan, or use an API key from the Anthropic Console."));
  const keyRow = h("div", "keyrow hidden");
  const keyIn = h("input");
  keyIn.type = "password"; keyIn.placeholder = "sk-ant-…";
  const keySave = h("button", "small-btn primary", "Save key");
  keySave.onclick = async () => { if (await safe(call, "saveApiKey", { provider: "anthropic", key: keyIn.value })) { toast("Anthropic API key saved.", "info"); renderAccounts(body); } };
  keyRow.append(keyIn, keySave);
  const note = h("div", "hint", "Pi notes that using a Claude subscription through Pi may draw on paid extra usage. An API key is billed to your Anthropic Console account.");
  txt.append(keyRow, note);
  const acts = h("div", "acts");
  const signIn = h("button", "small-btn primary", anth.stored === "oauth" ? "Sign in again" : "Sign in with Claude Pro/Max");
  signIn.onclick = () => loginTerminal("anthropic", () => renderAccounts(body));
  const useKey = h("button", "small-btn", "Use an API key");
  useKey.onclick = () => { keyRow.classList.toggle("hidden"); keyIn.focus(); };
  acts.append(signIn, useKey);
  if (anth.stored) { const out = h("button", "small-btn danger", "Sign out"); out.onclick = async () => { await safe(call, "logout", { provider: "anthropic" }); renderAccounts(body); }; acts.append(out); }
  hero.append(txt, acts);
  body.append(hero);

  // Other providers
  body.append(h("div", "sec-title", "Other providers"));
  const list = h("div", "prov-list");
  for (const p of providers.filter((x) => x.id !== "anthropic")) {
    const row = h("div", "prov");
    const pn = h("div", "pn");
    pn.append(h("b", null, p.name), h("span", null, connectedLabel(p) || (p.oauthOnly ? "Sign in with your account" : "Not connected")));
    const pa = h("div", "pa");
    if (p.status === "ready") pa.append(h("span", "status-pill ok", "Connected"));
    if (!p.oauthOnly) {
      const kb = h("button", "small-btn", "API key");
      kb.onclick = async () => {
        const key = await promptModal(`${p.name} API key`, p.keyUrl ? `Create one at ${p.keyUrl}` : "", { placeholder: "Paste key" });
        if (key && (await safe(call, "saveApiKey", { provider: p.id, key }))) { toast(`${p.name} key saved.`, "info"); renderAccounts(body); }
      };
      pa.append(kb);
    }
    const sb = h("button", "small-btn", p.oauthOnly ? "Sign in" : "Sign in…");
    sb.title = "Opens Pi's sign-in flow (OAuth or key) in a terminal here";
    sb.onclick = () => loginTerminal(p.id, () => renderAccounts(body));
    pa.append(sb);
    if (p.stored) { const ob = h("button", "small-btn danger", "Remove"); ob.onclick = async () => { await safe(call, "logout", { provider: p.id }); renderAccounts(body); }; pa.append(ob); }
    row.append(pn, pa);
    list.append(row);
  }
  body.append(list);
}

function loginTerminal(provider, done) {
  const XTerm = window.Terminal?.Terminal || window.Terminal;
  let termId = null, finished = false, raw = "";
  modal((box, close) => {
    box.classList.add("wide");
    const mh = h("div", "mh");
    mh.append(h("h3", null, `Sign in · ${provider}`));
    const x = h("button", "icon-btn", "✕");
    x.onclick = () => close(null);
    mh.append(x);
    const body = h("div", "mbody");

    // Phone-friendly helper: a button for the sign-in link and a box to paste the code back.
    const help = h("div", "signin-help");
    const s1 = h("div", "step", "Starting sign-in…");
    const linkRow = h("div", "row hidden");
    const openBtn = h("button", "small-btn primary big", "Open sign-in page");
    const copyBtn = h("button", "small-btn big", "Copy link");
    linkRow.append(openBtn, copyBtn);
    const s2 = h("div", "step hidden");
    s2.innerHTML = "<b>2.</b> Approve it, then copy the code the page shows (or, if your browser lands on a broken <code>localhost</code> page, copy the whole address from the address bar) and paste it here:";
    const pasteRow = h("div", "row");
    const pasteIn = h("input");
    pasteIn.placeholder = "Paste code or address";
    pasteIn.autocapitalize = "off"; pasteIn.spellcheck = false;
    const sendBtn = h("button", "small-btn primary big", "Send");
    const sendIt = () => { const v = pasteIn.value.trim(); if (!v || !termId) return; call("termInput", { id: termId, data: v + "\r" }); pasteIn.value = ""; s1.textContent = "Checking…"; };
    sendBtn.onclick = sendIt;
    pasteIn.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); sendIt(); } });
    pasteRow.append(pasteIn, sendBtn);
    help.append(s1, linkRow, s2, pasteRow);

    const det = h("details", "term-details");
    det.open = !narrow();
    det.append(h("summary", null, "Terminal (for choices that need the arrow keys)"));
    const wrap = h("div", "term-wrap");
    det.append(wrap);
    const acts = h("div", "actions");
    const closeBtn = h("button", "btn", "Cancel");
    closeBtn.onclick = () => close(null);
    acts.append(closeBtn);
    body.append(help, det, acts);
    box.append(mh, body);

    // Size the terminal to the screen so nothing is cut off on a phone.
    const avail = Math.max(280, Math.min(window.innerWidth - 48, 860));
    const fontSize = narrow() ? 11 : 13;
    const cols = Math.max(36, Math.floor((avail - 24) / (fontSize * 0.61)));
    const rows = narrow() ? 16 : 22;
    const term = new XTerm({
      cols, rows, cursorBlink: true, fontFamily: "JetBrains Mono, Fira Code, monospace", fontSize,
      theme: { background: "#050a12", foreground: "#e0e6ee", cursor: "#38bdff", selectionBackground: "#4eb7dd55", blue: "#4eb7dd", brightBlue: "#7fd6ff", cyan: "#3fd1c0", yellow: "#f0b44c" },
    });
    if (window.WebLinksAddon) term.loadAddon(new window.WebLinksAddon.WebLinksAddon((_e, uri) => openExternal(uri)));
    term.open(wrap);
    if (!narrow()) term.focus();

    let url = null;
    const strip = (t) => t.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
    const onOut = (data) => {
      raw = (raw + strip(data)).slice(-20000);
      const m = raw.match(/https:\/\/[^\s"'<>]+/g);
      const found = m && m.find((u) => { try { return !/^(localhost|127\.0\.0\.1)$/.test(new URL(u).hostname); } catch { return false; } });
      if (found && found !== url) {
        url = found;
        linkRow.classList.remove("hidden");
        s2.classList.remove("hidden");
        s1.innerHTML = "<b>1.</b> Open the sign-in page and log in.";
      }
      if (/success|logged in|saved|signed in/i.test(strip(data))) s1.textContent = "✓ Signed in.";
      else if (!url && /api key|paste.*key|enter.*key/i.test(raw)) s1.textContent = "Paste the API key below and press Send.";
    };
    openBtn.onclick = () => url && openExternal(url);
    copyBtn.onclick = () => { if (url) { navigator.clipboard.writeText(url); copyBtn.textContent = "Copied"; } };

    const offData = window.bridge.on("term:data", (d) => { if (d.id === termId) { term.write(d.data); onOut(d.data); } });
    const offExit = window.bridge.on("term:exit", (d) => {
      if (d.id !== termId) return;
      finished = true;
      term.write(`\r\n\x1b[36m[finished${d.code ? ` with code ${d.code}` : ""}]\x1b[0m\r\n`);
      s1.textContent = d.code ? "Sign-in didn't finish — open the terminal below to see why." : "✓ Done. Your models are loading.";
      if (d.code) det.open = true;
      closeBtn.textContent = "Done";
      closeBtn.className = "primary-btn";
      call("reloadAgents").catch(() => {});
    });
    term.onData((data) => termId && call("termInput", { id: termId, data }));
    call("login", { provider, cols, rows }).then((id) => { termId = id; }).catch((e) => term.write(`\x1b[31m${e.message}\x1b[0m`));
    box._cleanup = () => { offData(); offExit(); if (termId && !finished) call("termKill", { id: termId }); term.dispose(); };
  }).then(() => done && setTimeout(done, 600));
}

async function renderLocal(body) {
  body.replaceChildren(h("div", "muted small", "Checking your computers…"));
  const nodes = (await call("nodes").catch(() => [])) || [];
  body.replaceChildren();
  // Claude helpers: local chats may ask Claude (Claude Code on your PC) for help when they're stuck.
  const hc = await call("helpersGet").catch(() => null);
  if (hc) {
    const card = h("div", "server");
    const tg = h("label", "toggle-row");
    const cb = h("input"); cb.type = "checkbox"; cb.checked = hc.on;
    cb.onchange = async () => { await call("helpersSet", { on: cb.checked }); toast(cb.checked ? "Local chats can ask Claude for help." : "Local chats won't ask Claude.", "info"); };
    tg.append(document.createTextNode("Let local chats ask Claude for help"), cb, h("span", "switch"));
    card.append(tg, h("div", "hint", `When a local model is stuck (or you tell it to), it starts a Claude Code chat as a helper, like a subagent. Helper chats are listed under Recents → Helpers. They use your Claude plan, so they pause once you've used ${hc.maxPct}% of your limit${hc.limitPct != null ? ` (you're at ${Math.round(hc.limitPct)}% now)` : ""}.`));
    body.append(card);
  }
  // Fallback for when the PC with local models is switched off.
  const fbCard = h("div", "server");
  const fbRow = h("div", "kv sel");
  const sel = h("select");
  sel.append(new Option("Don't switch — just warn me", ""));
  for (const m of S.models.filter((m) => !S.health[m.provider])) {
    const o = new Option(`${m.name || m.id} · ${m.provider}`, `${m.provider}/${m.id}`);
    if (S.fallback && S.fallback.provider === m.provider && S.fallback.id === m.id) o.selected = true;
    sel.append(o);
  }
  sel.onchange = async () => {
    const m = S.models.find((x) => `${x.provider}/${x.id}` === sel.value);
    S.fallback = await safe(call, "setFallback", { model: m ? { provider: m.provider, id: m.id, name: m.name || m.id } : null });
    toast(m ? `If a local model's computer is off, Pi switches to ${m.name || m.id}.` : "Fallback turned off.", "info");
  };
  fbRow.append(h("span", null, "If the computer running a local model is off, switch to"), sel);
  fbCard.append(fbRow, h("div", "hint", "Connect a cloud model (Claude) in “Server: cloud” to use it as the fallback."));

  // Your computers: where local models actually run.
  body.append(h("div", "sec-title", "Your computers"));
  if (!nodes.length) body.append(h("div", "hint", "No computers connected yet. Add one in Computers (sidebar) — then its models show up here."));
  const sorted = nodes.slice().sort((a, b) => ((b.info?.gpus || []).length - (a.info?.gpus || []).length));
  for (const n of sorted) {
    const card = h("div", "server" + (n.online ? "" : " off"));
    const sh = h("div", "sh");
    const gpu = (n.info?.gpus || [])[0];
    sh.append(h("b", null, n.name), h("span", "url", n.online ? (gpu ? `${gpu.name} · ${bytes(gpu.memTotal)} VRAM` : "no GPU") : "offline"), h("span", "sp"));
    card.append(sh);
    if (!n.online) { card.append(h("div", "hint", "Switched off or the agent isn't running.")); body.append(card); continue; }
    if (!gpu) { card.append(h("div", "hint", "Server only — used for files and Claude Code, not for running models.")); body.append(card); continue; }
    const [st, inPi] = await Promise.all([call("node", { id: n.id, path: "/models/status" }).catch(() => null), call("nodeModelsInPi", { id: n.id }).catch(() => ({ models: [] }))]);
    sh.append(h("span", "status-pill" + (st?.reachable ? " ok" : ""), st?.reachable ? `Ollama ${st.version}` : "Ollama stopped"));
    if (st?.reachable && !st.models.length) card.append(h("div", "hint", "No models yet. Download one or add a .gguf you already have."));
    const checks = h("div", "model-checks");
    for (const m of st?.models || []) {
      const on = inPi.models.includes(m.name);
      const c = h("span", "mcheck" + (on ? " on added" : ""), m.name);
      c.title = on ? "In Pi's model picker — tap to remove" : "Tap to use in Pi";
      c.onclick = async () => {
        const set = new Set(inPi.models);
        on ? set.delete(m.name) : set.add(m.name);
        if (set.size) await safe(call, "nodeAddModels", { id: n.id, models: [...set] });
        else if (inPi.provider) await safe(call, "removeLocalProvider", { provider: inPi.provider });
        setTimeout(() => renderLocal(body), 400);
      };
      checks.append(c);
    }
    card.append(checks);
    const acts = h("div", "pull-box");
    const dl = h("button", "small-btn primary", "Download a model");
    const have = h("button", "small-btn", "Add a .gguf I already have");
    const manage = h("button", "small-btn", "Storage folder & more");
    const openModels = () => { C.cur = n.id; C.tab = "models"; openComputers(); };
    dl.onclick = openModels; manage.onclick = openModels;
    have.onclick = async () => { const f = await pickNodePath(n.id, { mode: "file", ext: ".gguf", start: n.info.home, title: "Pick a .gguf model file" }); if (f) importToOllama(n, f, () => renderLocal(body)); };
    acts.append(dl, have, manage);
    card.append(acts, h("div", "hint", "Tap a model to add it to (or remove it from) Pi's model picker. Pi talks to it through the Pi Studio agent on that PC."));
    body.append(card);
    // Model files sitting on the PC that aren't in Ollama yet.
    const files = h("div");
    card.append(files);
    renderModelFiles(files, n, () => renderLocal(body));
  }
  body.append(fbCard);

  // Other OpenAI-compatible servers (LM Studio on another box, a homelab, etc.)
  const adv = h("details", "adv");
  adv.append(h("summary", null, "Advanced: connect another model server by address"));
  const card = h("div", "server");
  const grid = h("div", "form-grid");
  const nameIn = h("input"); nameIn.placeholder = "e.g. homelab";
  const urlIn = h("input"); urlIn.placeholder = "http://192.168.1.20:1234/v1";
  const keyIn = h("input"); keyIn.placeholder = "optional"; keyIn.type = "password";
  grid.append(h("span", null, "Name"), nameIn, h("span", null, "Base URL"), urlIn, h("span", null, "API key"), keyIn);
  const res = h("div");
  const find = h("button", "small-btn primary", "Find models");
  find.style.marginTop = "10px";
  find.onclick = async () => {
    const models = await safe(call, "probeEndpoint", { baseUrl: urlIn.value.trim(), apiKey: keyIn.value.trim() || undefined });
    if (!models) return;
    if (!models.length) return toast("That endpoint answered but listed no models.", "warning");
    res.replaceChildren(serverCard({ kind: "custom", name: nameIn.value.trim() || "custom", provider: (nameIn.value.trim() || "custom").toLowerCase().replace(/[^a-z0-9_.-]/g, "-"), baseUrl: urlIn.value.trim(), apiKey: keyIn.value.trim(), online: true, models, configured: [] }, body));
  };
  card.append(grid, find, res, h("div", "hint", "For anything with an OpenAI-compatible /v1 API that isn't running the Pi Studio agent."));
  adv.append(card);
  body.append(adv);
}

function serverCard(s, body) {
  const card = h("div", "server" + (s.online ? "" : " off"));
  const sh = h("div", "sh");
  sh.append(h("b", null, s.name), h("span", "url", s.baseUrl), h("span", "sp"));
  if (s.configured.length) sh.append(h("span", "status-pill ok", `${s.configured.length} in Pi`));
  else if (s.online) sh.append(h("span", "status-pill", "Not added"));
  card.append(sh);
  if (!s.online) { card.append(h("div", "hint", "Not reachable right now.")); }
  const picked = new Set(s.configured.length ? s.configured.filter((m) => s.models.includes(m)) : s.models);
  if (s.models.length) {
    const checks = h("div", "model-checks");
    for (const m of s.models) {
      const c = h("span", "mcheck" + (picked.has(m) ? " on" : "") + (s.configured.includes(m) ? " added" : ""), m);
      c.onclick = () => { picked.has(m) ? picked.delete(m) : picked.add(m); c.classList.toggle("on"); };
      checks.append(c);
    }
    card.append(checks);
  } else if (s.online) card.append(h("div", "hint", s.kind === "ollama" ? "Ollama is running but has no models yet — download one below." : "The server is running but reports no models."));
  const acts = h("div", "pull-box");
  if (s.models.length) {
    const add = h("button", "small-btn primary", s.configured.length ? "Update models in Pi" : "Add to Pi");
    add.onclick = async () => {
      if (!picked.size) return toast("Pick at least one model.", "warning");
      if (await safe(call, "addLocalModels", { provider: s.provider, baseUrl: s.baseUrl, apiKey: s.apiKey, models: [...picked], kind: s.kind })) {
        toast(`Added ${picked.size} model${picked.size > 1 ? "s" : ""} from ${s.name}. They're in the model picker now.`, "info");
        setTimeout(() => renderLocal(body), 800);
      }
    };
    acts.append(add);
  }
  if (s.configured.length) {
    const rm = h("button", "small-btn danger", "Remove from Pi");
    rm.onclick = async () => { if (await safe(call, "removeLocalProvider", { provider: s.provider })) setTimeout(() => renderLocal(body), 600); };
    acts.append(rm);
  }
  card.append(acts);
  if (s.kind === "ollama" && s.online) card.append(ollamaPullBox(body));
  return card;
}

function ollamaPullBox(body) {
  const wrap = h("div");
  wrap.style.marginTop = "12px";
  wrap.append(h("div", "small muted", "Download a model with Ollama"));
  const row = h("div", "pull-box");
  const inp = h("input"); inp.placeholder = "model name, e.g. qwen3-coder:30b";
  const go = h("button", "small-btn primary", "Download");
  row.append(inp, go);
  const sugg = h("div", "sugg");
  // Sizes chosen for a 24 GB GPU; Ollama's library has the full list.
  for (const [m, d] of [["qwen3-coder:30b", "≈19 GB · strong coder"], ["gpt-oss:20b", "≈14 GB · general + tools"], ["devstral", "≈14 GB · agentic coding"], ["qwen2.5-coder:14b", "≈9 GB · fast coder"], ["llama3.1:8b", "≈5 GB · small & quick"]]) {
    const b = h("button", null, m); b.title = d; b.onclick = () => { inp.value = m; }; sugg.append(b);
  }
  const prog = h("div", "progress hidden"); const fill = h("i"); prog.append(fill);
  const status = h("div", "hint");
  go.onclick = async () => {
    const model = inp.value.trim();
    if (!model) return;
    go.disabled = true; prog.classList.remove("hidden"); status.textContent = "Starting download…";
    const off = window.bridge.on("ollama:pull", (p) => {
      if (p.model !== model) return;
      status.textContent = p.total ? `${p.status} — ${fmtNum(p.completed || 0)}B of ${fmtNum(p.total)}B` : p.status;
      if (p.total) fill.style.width = ((p.completed || 0) / p.total) * 100 + "%";
    });
    const ok = await safe(call, "ollamaPull", { model });
    off(); go.disabled = false;
    if (ok) { status.textContent = `${model} downloaded.`; fill.style.width = "100%"; setTimeout(() => renderLocal(body), 500); }
    else status.textContent = "Download failed.";
  };
  wrap.append(row, sugg, prog, status, h("div", "hint", "Tip: Pi's prompts and tools need room — start Ollama with OLLAMA_CONTEXT_LENGTH=32768 (or more) so local models don't run out of context."));
  return wrap;
}


// ================================================================= app: phone keys & server connection
async function renderPhoneKeys(body) {
  const ks = await safe(call, "phoneKeys");
  if (!ks) return;
  body.replaceChildren(h("p", "small muted", `Keys are stored only on this ${deviceWord()}. Chats go straight from here to the AI company — your other computers don't need to be on. When you're connected to your server, these chats are saved there too, so you can continue them on any device.`));
  const list = h("div", "prov-list");
  for (const [id, p] of Object.entries(ks)) {
    const row = h("div", "prov");
    const pn = h("div", "pn");
    pn.append(h("b", null, p.name), h("span", null, p.set ? "Key saved" : "Not set"));
    const pa = h("div", "pa");
    if (p.set) pa.append(h("span", "status-pill ok", "Connected"));
    const kb = h("button", "small-btn" + (p.set ? "" : " primary"), p.set ? "Change key" : "Add key");
    kb.onclick = async () => {
      const key = await promptModal(`${p.name} API key`, `Create one at ${p.keyUrl}`, { placeholder: "Paste key" });
      if (key && (await safe(call, "setPhoneKey", { provider: id, key }))) { toast(`${p.name} connected.`, "info"); renderPhoneKeys(body); if (isPhone()) loadAgentData(); }
    };
    const gk = h("button", "small-btn", "Get a key");
    gk.onclick = () => openExternal(p.keyUrl);
    pa.append(kb, gk);
    if (p.set) { const rm = h("button", "small-btn danger", "Remove"); rm.onclick = async () => { await safe(call, "setPhoneKey", { provider: id, key: "" }); renderPhoneKeys(body); }; pa.append(rm); }
    row.append(pn, pa);
    list.append(row);
  }
  body.append(list, h("div", "hint", `Your Claude Pro/Max sign-in works through Pi on your server (Server: cloud tab). This ${deviceWord()} itself uses API keys.`));
}
// "Pair a new device": a code + QR on screen. Scanning the QR with the new phone's camera opens the server's /pair
// page, which hands the code to the app (or pairs the browser). Shows when the new device has connected.
async function openPairDevice() {
  let st = await safe(call, "remotePairCode");
  if (!st?.pairing) return;
  let base;
  if (window.bridge.desktop) base = (st.urls || []).find((u) => !/127\.0\.0\.1/.test(u)) || st.tailscaleUrl;
  else { const si = await call("serverInfo").catch(() => ({})); base = [...(si.urls || []), si.url].filter(Boolean).find((u) => u.startsWith("http://")) || si.url; }
  const before = new Set((st.devices || []).map((d) => d.id));
  return modal((box, close) => {
    box.classList.add("pair-modal");
    const qrBox = h("div", "pair-qr"), codeEl = h("div", "pair-code big"), left = h("div", "hint"), done = h("div", "pair-done hidden");
    const steps = h("div", "pair-steps");
    const draw = () => {
      codeEl.textContent = st.pairing.code.replace(/(\d{3})(\d{3})/, "$1 $2");
      qrBox.replaceChildren();
      if (base && window.qrcode) { const qr = qrcode(0, "M"); qr.addData(`${base}/pair?c=${st.pairing.code}`); qr.make(); qrBox.innerHTML = qr.createSvgTag({ cellSize: 5, margin: 2 }); }
      steps.replaceChildren(
        h("div", null, "On the new phone, point the camera at the QR code and tap the link, then Open in Pi Studio."),
        h("div", null, `Or open Pi Studio there → Models & connections → Server, enter ${base || "this server's address"} and type the code.`));
    };
    draw();
    let timer = null, alive = true;
    const tick = () => {
      if (!alive) return;
      const sec = Math.max(0, Math.round((st.pairing.expires - Date.now()) / 1000));
      left.textContent = sec ? `Expires in ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}` : "Expired.";
      timer = setTimeout(tick, 1000);
    };
    tick();
    // Watch for the new device.
    const watch = setInterval(async () => {
      const now = await call("remoteStatus").catch(() => null);
      const fresh = (now?.devices || []).find((d) => !before.has(d.id));
      if (!fresh) return;
      clearInterval(watch);
      done.textContent = `✓ Connected: ${fresh.name}`;
      done.classList.remove("hidden");
      qrBox.classList.add("dim");
      setTimeout(() => close(true), 2500);
    }, 2000);
    const again = h("button", "btn", "New code");
    again.onclick = async () => { const r = await safe(call, "remotePairCode"); if (r?.pairing) { st = r; draw(); } };
    const ok = h("button", "primary-btn", "Done"); ok.onclick = () => close(null);
    const a = h("div", "actions"); a.append(again, h("span", "spacer"), ok);
    box.append(h("h3", null, "Pair a new device"), qrBox, codeEl, left, done, steps, a);
    box._cleanup = () => { alive = false; clearTimeout(timer); clearInterval(watch); };
  });
}
async function renderServerTab(body) {
  const s = await call("serverInfo");
  body.replaceChildren();
  const card = h("div", "server");
  if (s.url && s.state !== "unpaired") {
    const sh = h("div", "sh");
    sh.append(h("b", null, "Server"), h("span", "url", s.url), h("span", "sp"), h("span", "status-pill" + (s.state === "on" ? " ok" : ""), s.state === "on" ? "Connected" : s.state === "connecting" ? "Connecting…" : "Can't reach it"));
    card.append(sh, h("div", "hint", s.state === "on" ? "Its agents, local models, Computers and Claude Code are available. Chats with “This phone” still go directly to the AI." : "Is Tailscale on? Pi Studio keeps trying in the background."));
    if (s.state === "on") { const pb = h("button", "small-btn primary", "Pair a new device"); pb.onclick = () => openPairDevice(); card.append(pb); }
    if (s.canPush) {
      const tg = h("label", "toggle-row");
      const cb = h("input"); cb.type = "checkbox"; cb.checked = s.push;
      cb.onchange = () => { call("setPush", { on: cb.checked }); toast(cb.checked ? "You'll get approval notifications even when the app is closed." : "Background notifications off.", "info"); };
      tg.append(document.createTextNode("Notify me about approvals when the app is closed"), cb, h("span", "switch"));
      card.append(tg, h("div", "hint", window.PiStudioApp?.platform?.() === "ios"
        ? "Keeps Pi Studio running quietly in the background (it plays silence, like a music app does) so approvals reach you, with Allow / Deny. Uses a little battery; swiping the app away stops it."
        : "Keeps a quiet “Watching for approvals” notification so Android lets it run. Approvals come with Allow / Deny buttons."));
    }
    // Remote control for debugging (no USB needed): one Claude Code chat may inspect and drive this app.
    if (window.__setRemoteControl) {
      let rc = {}; try { rc = JSON.parse(localStorage.getItem("pistudio.remoteControl") || "{}"); } catch {}
      const tg = h("label", "toggle-row");
      const cb = h("input"); cb.type = "checkbox"; cb.checked = !!rc.on;
      tg.append(document.createTextNode("Let a Claude Code chat control this app"), cb, h("span", "switch"));
      const sel = h("select", "rc-chat");
      const chats = (S.recents || []).filter((r) => r.kind === "claude-code" && r.id && (r.live || r.ccKey));
      sel.append(new Option(chats.length ? "Pick the chat…" : "No Claude Code chat is running", ""));
      for (const r of chats) sel.append(new Option(`${r.title} · ${r.nodeName}`, r.id));
      if (rc.sessionId && !chats.some((r) => r.id === rc.sessionId)) sel.append(new Option(rc.title || "(chat not running)", rc.sessionId));
      sel.value = rc.sessionId || "";
      const save = () => {
        const id = sel.value, title = id ? sel.selectedOptions[0].textContent : "";
        if (cb.checked && !id) { toast("Pick which Claude Code chat may control the app.", "warn"); }
        window.__setRemoteControl({ on: cb.checked && !!id, sessionId: id || null, title });
        if (cb.checked && id) toast(`“${title}” can now see and control this app.`, "info");
      };
      cb.onchange = save; sel.onchange = save;
      card.append(tg, sel, h("div", "hint", "For debugging without a USB cable: that chat can take screenshots of this app and click around in it. Only the chat you pick — others are refused. Turn it off when you're done."));
    }
    const dc = h("button", "small-btn danger", "Disconnect");
    dc.onclick = async () => { if (await confirmModal("Disconnect from your server?", "You can pair again later with a new code.")) { await call("serverDisconnect"); location.reload(); } };
    const row = h("div", "pull-box"); row.append(dc);
    card.append(row);
    body.append(card);
    return;
  }
  card.append(h("b", null, "Connect to your server"), h("div", "hint", "Adds your server's Pi agents, local models, file explorer and Claude Code resume. Get a pairing code on the server: docker exec pi-studio node server.js pair"));
  const g = h("div", "form-grid");
  const url = h("input"); url.placeholder = "https://pi-studio.yourtailnet.ts.net"; url.value = s.url || "https://pi-studio.your-tailnet.ts.net";
  const code = h("input"); code.placeholder = "123456"; code.inputMode = "numeric";
  g.append(h("span", null, "Address"), url, h("span", null, "Pairing code"), code);
  const go = h("button", "small-btn primary", "Connect");
  go.style.marginTop = "12px";
  go.onclick = async () => { go.textContent = "Connecting…"; if (await safe(call, "serverConnect", { url: url.value, code: code.value })) { toast("Connected to your server.", "info"); setTimeout(() => location.reload(), 600); } else go.textContent = "Connect"; };
  card.append(g, go);
  body.append(card);
  if (window.PiStudioApp?.isDesktop) {
    const alt = h("div", "hint");
    const b = h("button", "small-btn", "Run Pi on this computer instead (no server)");
    b.onclick = async () => { if (await confirmModal("Switch to standalone mode?", "Pi Studio restarts and runs Pi, agents and everything else on this computer, without the server. You can switch back from Models & connections → Remote access.")) window.PiStudioApp.setMode("hub"); };
    alt.append(b);
    body.append(alt);
  }
}
window.bridge.on("remote:state", (st) => { $("#nav-computers").classList.toggle("hidden", !serverOn()); if (st === "on") boot(); });
window.bridge.on("remote:reconnected", () => boot());
// A direct chat changed on another device: refresh Recents, and the open chat if it's that one.
window.bridge.on("direct:changed", (d) => { refreshSessions(); if (d.current && isPhone()) loadCurrent(); });

// ================================================================= remote access tab
async function renderRemote(body) {
  const st = await safe(call, "remoteStatus");
  if (!st) return;
  body.replaceChildren();
  const draw = (st) => renderRemoteInner(body, st);
  draw(st);
}
function renderRemoteInner(body, st) {
  body.replaceChildren();
  if (window.bridge.desktop) {
    const sw = h("div", "server");
    const b = h("button", "small-btn primary", "Use my Pi Studio server instead");
    b.onclick = async () => { if (await confirmModal("Switch to server mode?", "Pi Studio restarts as a client of your server (like the phone app), so chats, Claude Code sessions and approvals are shared between devices.")) call("useServerMode"); };
    sw.append(h("div", "small", "This computer is running everything itself (standalone)."), b);
    body.append(sw);
  }
  body.append(h("p", "small muted", "Use Pi Studio from your phone or another computer — like Jellyfin: run it here, then open its address on the other device (or in the Pi Studio Android app) and pair once with a code."));

  // --- server switch ---
  const card = h("div", "server");
  const tg = h("label", "toggle-row");
  const en = h("input"); en.type = "checkbox"; en.checked = st.enabled;
  tg.append(document.createTextNode(st.listening ? `Remote access is on · port ${st.port}${st.connected ? ` · ${st.connected} connected` : ""}` : "Turn on remote access"), en, h("span", "switch"));
  const lanRow = h("label", "toggle-row");
  const lan = h("input"); lan.type = "checkbox"; lan.checked = st.lan;
  lanRow.append(document.createTextNode("Allow devices on my home network (Wi-Fi/LAN)"), lan, h("span", "switch"));
  const portRow = h("div", "kv sel");
  const port = h("input"); port.value = st.port; port.style.width = "90px"; port.className = "mono";
  Object.assign(port.style, { background: "var(--bg-app)", border: "1px solid var(--border-2)", borderRadius: "6px", padding: "3px 8px", color: "var(--text)" });
  portRow.append(h("span", null, "Port"), port);
  const apply = async () => { const r = await safe(call, "remoteConfigure", { enabled: en.checked, lan: lan.checked, port: port.value }); if (r) draw(r); };
  en.onchange = apply; lan.onchange = apply; port.onchange = apply;
  card.append(tg, lanRow, portRow);
  if (st.error) card.append(h("div", "note error", st.error));
  card.append(h("div", "hint", st.lan ? "Anyone on your network can reach the pairing screen, but only paired devices can use Pi. Pi can run commands on this computer — only pair devices you trust." : "Only this computer and Tailscale (below) can reach it. Turn on home network access to use it over Wi-Fi."));
  body.append(card);
  if (!st.listening) return;

  // --- addresses + QR ---
  body.append(h("div", "sec-title", "Open it on another device"));
  const grid = h("div", "remote-grid");
  const left = h("div");
  const urls = [...(st.tailscaleUrl ? [st.tailscaleUrl] : []), ...st.urls.filter((u) => !u.includes("127.0.0.1"))];
  const list = h("div", "url-list");
  if (!urls.length) list.append(h("div", "hint", "No outside address yet — turn on home network access or Tailscale sharing."));
  for (const u of urls) {
    const r = h("div", "url-row");
    const a = h("a", null, u); a.href = u; a.onclick = (e) => { e.preventDefault(); openExternal(u); };
    const cp = h("button", "small-btn", "Copy"); cp.onclick = () => { navigator.clipboard.writeText(u); cp.textContent = "Copied"; };
    r.append(a, cp, h("span", "muted", u === st.tailscaleUrl ? "Tailscale · works anywhere" : "home network"));
    list.append(r);
  }
  left.append(list);
  if (st.tailscale?.running) {
    const tsRow = h("div", "pull-box");
    if (st.tailscaleUrl) {
      const off = h("button", "small-btn danger", "Stop sharing on Tailscale");
      off.onclick = async () => { const r = await safe(call, "tailscaleServe", { on: false }); if (r) draw(r); };
      tsRow.append(off);
    } else {
      const on = h("button", "small-btn primary", "Share over Tailscale (HTTPS)");
      on.onclick = async () => { on.textContent = "Setting up…"; const r = await safe(call, "tailscaleServe", { on: true }); if (r) draw(r); else on.textContent = "Share over Tailscale (HTTPS)"; };
      tsRow.append(on, h("span", "hint", `as https://${st.tailscale.dns}:8443 — reachable from your tailnet only`));
    }
    left.append(tsRow);
  }
  grid.append(left);
  if (urls[0] && window.qrcode) {
    const qr = window.qrcode(0, "M"); qr.addData(urls[0]); qr.make();
    const box = h("div", "qr"); box.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0 });
    grid.append(box);
  }
  body.append(grid);

  // --- pairing ---
  body.append(h("div", "sec-title", "Pair a device"));
  const pc = h("div", "server");
  if (st.pairing) {
    pc.append(h("div", "small muted", "Enter this code on the other device:"), h("div", "pair-code", st.pairing.code));
    const left = h("div", "hint");
    const tick = () => { const s = Math.max(0, Math.round((st.pairing.expires - Date.now()) / 1000)); left.textContent = s ? `Expires in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "Expired — make a new code."; if (s && body.isConnected) setTimeout(tick, 1000); };
    tick();
    pc.append(left);
  }
  const mk = h("button", "small-btn primary", "Pair a device");
  mk.onclick = async () => { await openPairDevice(); draw(await call("remoteStatus")); };
  pc.append(mk);
  body.append(pc);

  // --- devices ---
  body.append(h("div", "sec-title", "Paired devices"));
  const devs = h("div", "server");
  if (!st.devices.length) devs.append(h("div", "hint", "None yet."));
  for (const d of st.devices) {
    const r = h("div", "dev-row");
    const info = h("div", "grow");
    info.append(h("div", null, d.name), h("div", "muted", `paired ${new Date(d.created).toLocaleDateString()} · last seen ${ago(d.lastSeen)}${d.lastSeen > Date.now() - 60e3 ? "" : " ago"}`));
    const rv = h("button", "small-btn danger", "Remove");
    rv.onclick = async () => { const r = await safe(call, "remoteRevoke", { id: d.id }); if (r) draw(r); };
    r.append(info, rv);
    devs.append(r);
  }
  body.append(devs);

  // --- android ---
  body.append(h("div", "sec-title", "Android app"));
  const apk = h("div", "server");
  apk.append(h("div", "small", "Install the Pi Studio app on your phone, open it, and type in one of the addresses above. It remembers the server, like Jellyfin."));
  const dl = urls[0] ? `${urls[0]}/download/PiStudio.apk` : null;
  apk.append(h("div", "hint", dl ? `Download it on your phone from ${dl} — or copy android/PiStudio.apk from the Pi Studio folder.` : "Copy android/PiStudio.apk from the Pi Studio folder to your phone."));
  body.append(apk);
}

// ================================================================= right panel
$("#opt-autocompact").onchange = (e) => cmd({ type: "set_auto_compaction", enabled: e.target.checked });
$("#opt-autoretry").onchange = (e) => cmd({ type: "set_auto_retry", enabled: e.target.checked });
$("#opt-steering").onchange = (e) => cmd({ type: "set_steering_mode", mode: e.target.value });
$("#opt-followup").onchange = (e) => cmd({ type: "set_follow_up_mode", mode: e.target.value });
$("#btn-compact").onclick = () => (S_CC?.view && S_CC.compact ? S_CC.compact() : compact(""));
$("#opt-flavor").checked = flavorOn();
$("#opt-flavor").onchange = (e) => localStorage.setItem("pistudio.flavor", e.target.checked ? "on" : "off");
function trackOutput(p, kind) { S.outputs.delete(p); S.outputs.set(p, kind); renderOutputs(); }
function renderOutputs() {
  const o = $("#outputs");
  o.replaceChildren();
  if (!S.outputs.size) { o.textContent = "Files Pi writes or edits show up here."; return; }
  const ws = S.agents.get(S.agentId)?.workspace;
  for (const [p, kind] of [...S.outputs].reverse()) {
    const b = h("button", "out");
    b.title = `${kind === "write" ? "Wrote" : "Edited"} ${p}${window.bridge.desktop ? " — click to open, right-click to show in folder" : ""}`;
    b.append(svg(kind === "write" ? ICON.write : ICON.edit), h("span", "p", ws && p.startsWith(ws + "/") ? p.slice(ws.length + 1) : p));
    if (window.bridge.desktop) {
      b.onclick = () => call("openPath", { agentId: S.agentId, p });
      b.oncontextmenu = (e) => { e.preventDefault(); call("revealPath", { agentId: S.agentId, p }); };
    } else { b.title += " — click to download"; b.onclick = () => downloadChatFile({ agentId: S.agentId }, p); }
    o.appendChild(b);
  }
}
function renderExtStatus() {
  const vals = [...extFor(S.agentId).status.entries()];
  $("#ext-status").textContent = vals.map(([, v]) => v).join(" · ");
  const box = $("#ext-statuses");
  box.replaceChildren();
  if (!vals.length) { box.textContent = "No extension status yet."; return; }
  for (const [k, v] of vals) { const d = h("div", "ext-line"); d.append(h("b", null, k), h("span", null, v)); box.appendChild(d); }
}
function renderWidgets() {
  const above = $("#widgets-above"), below = $("#widgets-below");
  above.replaceChildren(); below.replaceChildren();
  for (const [, w] of extFor(S.agentId).widgets) (w.placement === "belowEditor" ? below : above).appendChild(h("div", "widget", w.lines.join("\n")));
}

// ================================================================= extension UI protocol
function onExtensionUI(r, agentId) {
  const respond = (payload) => call("uiRespond", { agentId, response: { type: "extension_ui_response", id: r.id, ...payload } });
  const ext = extFor(agentId);
  const who = agentId === S.agentId ? "" : `${agentName(agentId)}: `;
  switch (r.method) {
    case "notify": toast(who + r.message, r.notifyType || "info"); break;
    case "setStatus": if (r.statusText) ext.status.set(r.statusKey, r.statusText); else ext.status.delete(r.statusKey); if (agentId === S.agentId) renderExtStatus(); break;
    case "setWidget": if (r.widgetLines) ext.widgets.set(r.widgetKey, { lines: r.widgetLines, placement: r.widgetPlacement }); else ext.widgets.delete(r.widgetKey); if (agentId === S.agentId) renderWidgets(); break;
    case "setTitle": if (agentId === S.agentId) document.title = r.title; break;
    case "set_editor_text": if (agentId === S.agentId) { input.value = r.text || ""; autosize(); input.focus(); } break;
    case "select": selectModal(who + r.title, r.options || [], r.message, r.timeout).then((i) => respond(i == null ? { cancelled: true } : { value: r.options[i] })); break;
    case "confirm": confirmModal(who + r.title, r.message, r.timeout).then((ok) => respond(ok == null ? { cancelled: true } : { confirmed: ok })); break;
    case "input": promptModal(who + r.title, r.message, { placeholder: r.placeholder, timeout: r.timeout }).then((v) => respond(v == null ? { cancelled: true } : { value: v })); break;
    case "editor": promptModal(who + r.title, r.message, { value: r.prefill, multiline: true, timeout: r.timeout }).then((v) => respond(v == null ? { cancelled: true } : { value: v })); break;
  }
}

// ================================================================= modals
const MODALS = new Set();
function closeAllModals() { for (const c of [...MODALS]) c(null); }
function modal(build, timeout) {
  return new Promise((resolve) => {
    const back = h("div", "modal-back");
    const box = h("div", "modal");
    back.appendChild(box);
    $("#modal-root").appendChild(back);
    let done = false;
    const close = (v) => { if (done) return; done = true; MODALS.delete(close); box._cleanup?.(); back.remove(); resolve(v); };
    MODALS.add(close);
    build(box, close);
    if (timeout) {
      const bar = h("div", "timer");
      box.insertBefore(bar, box.children[1] || null);
      bar.animate([{ transform: "scaleX(1)" }, { transform: "scaleX(0)" }], { duration: timeout, easing: "linear", fill: "forwards" });
      setTimeout(() => close(undefined), timeout);
    }
    back.addEventListener("mousedown", (e) => { if (e.target === back) close(null); });
    back.addEventListener("keydown", (e) => { if (e.key === "Escape" && !box.querySelector(".xterm")) { e.stopPropagation(); close(null); } });
  });
}
function confirmModal(title, message, timeout) {
  return modal((box, close) => {
    box.append(h("h3", null, title));
    if (message) box.append(h("p", null, message));
    const a = h("div", "actions");
    const no = h("button", "btn", "Cancel"), yes = h("button", "primary-btn", "Confirm");
    no.onclick = () => close(false); yes.onclick = () => close(true);
    a.append(no, yes); box.append(a);
    setTimeout(() => yes.focus(), 0);
  }, timeout);
}
function promptModal(title, message, { value = "", placeholder = "", multiline, timeout } = {}) {
  return modal((box, close) => {
    box.append(h("h3", null, title));
    if (message) box.append(h("p", null, message));
    const f = h(multiline ? "textarea" : "input");
    f.value = value || ""; f.placeholder = placeholder || "";
    f.addEventListener("keydown", (e) => { if (e.key === "Enter" && (!multiline || e.ctrlKey)) { e.preventDefault(); close(f.value); } });
    const a = h("div", "actions");
    const no = h("button", "btn", "Cancel"), ok = h("button", "primary-btn", multiline ? "Save (Ctrl+Enter)" : "OK");
    no.onclick = () => close(null); ok.onclick = () => close(f.value);
    a.append(no, ok); box.append(f, a);
    setTimeout(() => { f.focus(); f.select?.(); }, 0);
  }, timeout);
}
function selectModal(title, options, message, timeout) {
  return modal((box, close) => {
    box.append(h("h3", null, title));
    if (message) box.append(h("p", null, message));
    const list = h("div", "opts");
    options.forEach((o, i) => { const b = h("button", "opt", o); b.onclick = () => close(i); list.appendChild(b); });
    const a = h("div", "actions");
    const no = h("button", "btn", "Cancel");
    no.onclick = () => close(null);
    a.append(no); box.append(list, a);
    setTimeout(() => list.firstChild?.focus(), 0);
  }, timeout);
}

// ================================================================= toasts & banners
function toast(msg, type = "info", onClick) {
  const t = h("div", `toast ${type}`, msg);
  if (onClick) { t.style.cursor = "pointer"; t.onclick = () => { onClick(); t.remove(); }; }
  $("#toasts").appendChild(t);
  setTimeout(() => t.remove(), type === "error" ? 9000 : 5500);
}
function banner(key, text, kind = "", actions = []) {
  $(`#banners [data-key="${key}"]`)?.remove();
  if (!text) return;
  const b = h("div", `banner ${kind}`);
  b.dataset.key = key;
  const lead = kind ? svg(kind === "error" ? '<circle cx="10" cy="10" r="7"/><path d="M6 6l8 8"/>' : '<circle cx="10" cy="10" r="7"/><path d="M10 6v4l2.5 2"/>', "banner-ic") : h("span", "orb");
  b.append(lead, h("span", "grow", text));
  for (const [label, fn] of actions) { const btn = h("button", "pill", label); btn.onclick = fn; b.append(btn); }
  $("#banners").appendChild(b);
}

// ================================================================= app updates
// The release script publishes builds on the server; the phone / PC app offers a one-tap update.
const UPD = { busy: false, skip: Number(localStorage.getItem("pistudio.skipBuild") || 0) };
async function checkForUpdate(manual) {
  const app = window.PiStudioApp;
  if (!app?.installUpdate || UPD.busy) return;
  const info = await call("serverInfo").catch(() => null);
  if (!info?.url) return;
  const v = await fetch(info.url.replace(/\/$/, "") + "/api/version").then((r) => r.json()).catch(() => null);
  const plat = app.platform?.() === "desktop" ? "desktop" : "android";
  const rel = v?.[plat], mine = Number(window.PI_BUILD || 0);
  if (!rel?.build || rel.build <= mine || (!manual && rel.build <= UPD.skip)) { if (manual) toast(rel?.build ? "Pi Studio is up to date." : "No update published on the server yet.", "info"); return; }
  banner("update", `Pi Studio update available${rel.notes ? ` — ${rel.notes}` : ""}`, "", [
    ["Update", () => {
      UPD.busy = true;
      banner("update", plat === "desktop" ? "Downloading the update…" : "Downloading the update — Android will ask to install it.");
      app.installUpdate(info.url.replace(/\/$/, "") + "/releases/" + encodeURIComponent(rel.file));
    }],
    ["Later", () => { UPD.skip = rel.build; localStorage.setItem("pistudio.skipBuild", String(rel.build)); banner("update", ""); }],
  ]);
}
window.__appEvent = (name, text) => {
  if (name === "update-progress") banner("update", `Downloading the update… ${text}%`);
  else if (name === "update-ready") { banner("update", window.PiStudioApp?.platform?.() === "desktop" ? "Update installed — restarting…" : ""); UPD.busy = false; }
  else if (name === "update-failed") { UPD.busy = false; banner("update", ""); toast(`Update failed: ${text}`, "error"); }
  else if (name === "download-done") toast(`Saved ${text} to Downloads.`, "info");
  else if (name === "download-ready") toast(`${text} is ready — pick where to save it (e.g. Save to Files).`, "info");
  else if (name === "download-failed") toast(`Download failed: ${text}`, "error");
};
window.PiStudioApp?.onAppEvent?.((n, t) => window.__appEvent(n, t));
if (window.PiStudioApp?.installUpdate) {
  setTimeout(() => checkForUpdate(), 8000);
  setInterval(() => checkForUpdate(), 30 * 60e3);
  // A release restarts the server, so look again when we reconnect — and whenever you come back to the app.
  let lastCheck = 0;
  const soon = () => { if (Date.now() - lastCheck > 20e3) { lastCheck = Date.now(); setTimeout(() => checkForUpdate(), 4000); } };
  window.bridge.on("remote:state", (st) => { if (st === "on") soon(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) soon(); });
}

// ================================================================= chrome
$("#nav-new").onclick = newSession;
$("#nav-search").onclick = () => { $("#side-search").classList.toggle("hidden"); $("#session-filter").focus(); };
$("#session-filter").oninput = renderSessions;
$("#nav-commands").onclick = showCommands;
$("#nav-fork").onclick = forkPicker;
$("#btn-add-agent").onclick = addAgent;
$("#btn-export").onclick = exportHtml;
const narrow = () => matchMedia("(max-width: 860px)").matches;
function closeDrawers() { $("#app").classList.remove("side-open", "panel-open"); }
$("#btn-toggle-panel").onclick = (e) => {
  if (narrow()) { $("#app").classList.remove("side-open"); $("#app").classList.toggle("panel-open"); return; }
  $("#app").classList.toggle("no-panel"); e.currentTarget.classList.toggle("active");
};
$("#btn-collapse-side").onclick = () => { $("#app").classList.add("no-side"); $("#btn-expand-side").classList.remove("hidden"); };
$("#btn-expand-side").onclick = () => {
  if (narrow()) { $("#app").classList.remove("panel-open"); $("#app").classList.toggle("side-open"); return; }
  $("#app").classList.remove("no-side"); $("#btn-expand-side").classList.add("hidden");
};
$("#scrim").onclick = closeDrawers;
if (window.bridge.desktop) {
  $("#win-min").onclick = () => call("minimize");
  $("#win-max").onclick = () => call("maximize");
  $("#win-close").onclick = () => call("close");
  $("#topbar").addEventListener("dblclick", (e) => { if (e.target === e.currentTarget) call("maximize"); });
} else if (window.PiStudioApp?.isDesktop) {
  $("#win-min").onclick = () => window.PiStudioApp.minimize();
  $("#win-max").onclick = () => window.PiStudioApp.maximize();
  $("#win-close").onclick = () => window.PiStudioApp.close();
  $("#topbar").addEventListener("dblclick", (e) => { if (e.target === e.currentTarget) window.PiStudioApp.maximize(); });
} else $(".win-controls").classList.add("hidden");
T.root.addEventListener("click", (e) => { const a = e.target.closest("a[href]"); if (a) { e.preventDefault(); openExternal(a.href); } });
document.addEventListener("keydown", (e) => {
  const k = e.key.toLowerCase();
  if (e.ctrlKey && k === "n") { e.preventDefault(); newSession(); }
  else if (e.ctrlKey && k === "k") { e.preventDefault(); $("#side-search").classList.remove("hidden"); $("#session-filter").focus(); }
  else if (e.ctrlKey && k === "l") { e.preventDefault(); input.focus(); }
  else if (e.ctrlKey && k === "p") { e.preventDefault(); openModelPicker(); }
  else if (e.altKey && /^[1-9]$/.test(e.key)) { const a = [...S.agents.values()][+e.key - 1]; if (a) { e.preventDefault(); selectAgent(a.id); } }
  else if (e.key === "Escape" && S.busy && document.activeElement !== input && !$("#modal-root").children.length) stopAll();
});

// Android back button: close the top dialog, menu or drawer before leaving the app.
window.__piBack = () => {
  const back = [...document.querySelectorAll("#modal-root .modal-back")].pop();
  if (back) { back.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); return true; }
  if ($("#floating-menu")) { closeMenus(); return true; }
  if ($("#app").classList.contains("side-open") || $("#app").classList.contains("panel-open")) { closeDrawers(); return true; }
  return false;
};
autosize();
if (!matchMedia("(pointer: coarse)").matches) input.focus(); // don't pop the keyboard on phones
boot();
