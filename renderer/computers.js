/* Pi Studio — "Computers": file explorer, Ollama model management, Claude Code resume and system stats
   for every PC running the Pi Studio PC agent (node-agent/agent.js). Uses helpers from app.js. */
"use strict";

const C = { nodes: [], cur: null, tab: "files", path: null, hidden: false, entries: [], sel: new Set(), clip: null, roots: [], root: null, filter: "" };
const FICON = {
  dir: '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H8l1.5 2h6A1.5 1.5 0 0 1 17 8.5v6a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5z"/>',
  file: '<path d="M6 3h5.5L15 6.5V17H6z"/><path d="M11 3v4h4"/>',
  image: '<rect x="3.5" y="4.5" width="13" height="11" rx="1.5"/><circle cx="8" cy="8.5" r="1.3"/><path d="m4 14 4-4 3 3 2-2 3 3"/>',
  video: '<rect x="3" y="5" width="10" height="10" rx="1.5"/><path d="m13 9 4-2.5v7L13 11"/>',
  audio: '<path d="M8 14.5V5l8-1.5V13"/><circle cx="6" cy="14.5" r="2"/><circle cx="14" cy="13" r="2"/>',
  code: '<path d="m7 6-4 4 4 4M13 6l4 4-4 4"/>',
  archive: '<rect x="4" y="3" width="12" height="14" rx="1.5"/><path d="M10 3v2M10 7v2M10 11v2"/>',
  up: '<path d="M10 16V5M5 10l5-5 5 5"/>',
  refresh: '<path d="M16 10a6 6 0 1 1-1.8-4.3M16 4v3.5h-3.5"/>',
  newdir: '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H8l1.5 2h6A1.5 1.5 0 0 1 17 8.5v6a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5z"/><path d="M10 9.5v4M8 11.5h4"/>',
  upload: '<path d="M10 13V4M6 8l4-4 4 4M4 13v2.5A1.5 1.5 0 0 0 5.5 17h9a1.5 1.5 0 0 0 1.5-1.5V13"/>',
  pc: '<rect x="3" y="4" width="14" height="9.5" rx="1.5"/><path d="M7.5 16.5h5M10 13.5v3"/>',
  dots: '<circle cx="5" cy="10" r="1.1"/><circle cx="10" cy="10" r="1.1"/><circle cx="15" cy="10" r="1.1"/>',
};
const kindOf = (e) => {
  if (e.type === "dir") return "dir";
  const x = (e.name.split(".").pop() || "").toLowerCase();
  if (/^(png|jpe?g|gif|webp|svg|avif|bmp)$/.test(x)) return "image";
  if (/^(mp4|webm|mkv|mov|avi|m4v)$/.test(x)) return "video";
  if (/^(mp3|flac|ogg|wav|m4a|opus|aac)$/.test(x)) return "audio";
  if (/^(zip|gz|tgz|xz|7z|rar|zst|bz2|tar|iso|apk)$/.test(x)) return "archive";
  if (/^(js|ts|tsx|jsx|py|rs|go|c|h|cpp|java|kt|cs|sh|lua|rb|php|json|ya?ml|toml|ini|conf|cfg|md|txt|log|csv|html|css|xml|sql|env|gitignore|dockerfile)$/.test(x) || !e.name.includes(".")) return "code";
  return "file";
};
const isText = (e) => kindOf(e) === "code" && e.size < 3 * 1024 * 1024;
const bytes = (n) => (n == null ? "" : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`);
const pjoin = (a, b) => (a.endsWith("/") ? a + b : a + "/" + b);
const pbase = (p) => p.split("/").filter(Boolean).pop() || "/";
const pdir = (p) => { const s = p.replace(/\/+$/, "").split("/"); s.pop(); return s.join("/") || "/"; };
const ncall = (method, path, body) => call("node", { id: C.cur, method, path, body });
function xferUrl(rel) { return window.bridge.desktop ? S.info.localXfer + rel : window.bridge.app ? window.bridge.serverUrl() + rel : rel; }

// ================================================================= shell
async function openComputers() {
  closeDrawers();
  await modal(async (box, close) => {
    box.classList.add("wide", "sheet");
    const mh = h("div", "mh");
    mh.append(h("h3", null, "Computers"));
    const x = h("button", "icon-btn", "✕"); x.onclick = () => close(null);
    mh.append(x);
    const wrap = h("div", "pc-wrap");
    const side = h("div", "pc-side"), main = h("div", "pc-main");
    wrap.append(side, main);
    box.append(mh, wrap);
    C.side = side; C.main = main; C.box = box;
    const offX = window.bridge.on("xfer", (j) => { if (j.finished) { toast(`Copied ${j.name} to ${j.to}.`, "info"); if (C.tab === "files") loadDir(); } else xferToast(j); });
    const offP = window.bridge.on("node:pull", (p) => C.onPull && C.onPull(p));
    box._cleanup = () => { offX(); offP(); };
    await loadNodes();
  });
}
let xferEl = null;
function xferToast(j) {
  if (!xferEl || !xferEl.isConnected) { xferEl = h("div", "toast info"); $("#toasts").append(xferEl); }
  xferEl.textContent = `Copying ${j.name}: ${bytes(j.done)}${j.total ? ` of ${bytes(j.total)}` : ""}`;
  clearTimeout(xferEl._t); xferEl._t = setTimeout(() => xferEl.remove(), 4000);
}

async function loadNodes() {
  C.side.replaceChildren(h("div", "muted small", "Looking for computers…"));
  C.nodes = (await safe(call, "nodes")) || [];
  renderSide();
  if (!C.nodes.length) return renderEmpty();
  if (!C.nodes.some((n) => n.id === C.cur)) C.cur = (C.nodes.find((n) => n.online) || C.nodes[0]).id;
  selectNode(C.cur);
}
function renderSide() {
  C.side.replaceChildren();
  for (const n of C.nodes) {
    const b = h("button", "pc-item" + (n.id === C.cur ? " on" : "") + (n.online ? "" : " off"));
    const ic = h("span", "pc-ic"); ic.append(svg(FICON.pc));
    const t = h("span", "pc-t");
    t.append(h("b", null, n.name), h("span", null, n.online ? `${n.info.distro}` : "offline"));
    b.append(ic, t, h("span", "pc-dot"));
    b.onclick = () => selectNode(n.id);
    C.side.append(b);
  }
  const add = h("button", "pc-item add");
  add.append(h("span", "pc-ic", "+"), h("span", "pc-t", "Add a computer"));
  add.onclick = addComputer;
  C.side.append(add);
}
function renderEmpty() {
  C.main.replaceChildren();
  const e = h("div", "pc-empty");
  e.append(h("h4", null, "Connect your computers"), h("p", null, "Run the small Pi Studio agent on each PC (the server, your gaming PC, …). Then you can browse their files, manage their Ollama models and resume Claude Code sessions from here — on the phone too."));
  const pre = h("pre", "pc-cmd", "# on each computer (needs Node.js 18+)\nnode agent.js install   # runs it as a background service\nnode agent.js pair      # shows a pairing code");
  const b = h("button", "primary-btn", "Add a computer");
  b.onclick = addComputer;
  e.append(pre, b);
  C.main.append(e);
}
async function addComputer() {
  const r = await modal((box, close) => {
    box.append(h("h3", null, "Add a computer"), h("p", null, "On that computer, run node agent.js pair (or check the agent's log) to get a 6-digit code."));
    const g = h("div", "form-grid");
    const addr = h("input"); addr.placeholder = "e.g. 192.168.1.20 or mypc.local";
    const code = h("input"); code.placeholder = "123456"; code.inputMode = "numeric";
    const name = h("input"); name.placeholder = "optional, e.g. Gaming PC";
    g.append(h("span", null, "Address"), addr, h("span", null, "Code"), code, h("span", null, "Name"), name);
    const a = h("div", "actions");
    const no = h("button", "btn", "Cancel"), ok = h("button", "primary-btn", "Pair");
    no.onclick = () => close(null);
    ok.onclick = () => close({ address: addr.value, code: code.value, name: name.value.trim() || undefined });
    a.append(no, ok); box.append(g, a);
    setTimeout(() => addr.focus(), 0);
  });
  if (!r) return;
  const n = await safe(call, "nodeAdd", r);
  if (n) { toast(`Paired with ${n.name}.`, "info"); C.cur = n.id; loadNodes(); }
}

function selectNode(id) {
  C.cur = id;
  renderSide();
  const n = C.nodes.find((x) => x.id === id);
  C.main.replaceChildren();
  const head = h("div", "pc-head");
  const title = h("div", "pc-title");
  title.append(h("b", null, n.name), h("span", "muted small", n.online ? `${n.info.user}@${n.info.hostname} · ${n.url.replace(/^https?:\/\//, "")}` : `${n.url.replace(/^https?:\/\//, "")} · ${n.error || "offline"}`));
  const more = h("button", "icon-btn"); more.append(svg(FICON.dots));
  more.onclick = () => floatingMenu(more, (m) => m.append(
    menuItem("Change address…", async () => { const v = await promptModal("Computer's address", "Use this if the computer moved to a new network; it keeps the pairing. Add backup addresses after a comma (e.g. 192.168.1.20, 192.168.1.30) and the server switches to whichever one answers, preferring the first.", { value: (n.urls || [n.url]).map((u) => u.replace(/^http:\/\//, "").replace(/:8766$/, "")).join(", ") }); if (v) { const r = await safe(call, "nodeSetAddress", { id, address: v }); if (r) { toast(`Now using ${r.url}`); loadNodes(); } } }),
    menuItem("Rename…", async () => { const v = await promptModal("Rename computer", "", { value: n.name }); if (v) { await safe(call, "nodeRename", { id, name: v }); loadNodes(); } }),
    menuItem("Refresh", loadNodes),
    h("div", "menu-sep"),
    menuItem("Remove from Pi Studio", async () => { if (await confirmModal(`Remove ${n.name}?`, "You can pair it again later.")) { await call("nodeRemove", { id }); C.cur = null; loadNodes(); } }),
  ));
  head.append(title, more);
  const tabs = h("div", "tabs pc-tabs");
  const body = h("div", "pc-body");
  for (const [k, label] of [["files", "Files"], ["models", "Models"], ["claude", "Claude Code"], ["system", "System"]]) {
    const t = h("button", "tab" + (C.tab === k ? " on" : ""), label);
    t.onclick = () => { C.tab = k; $$(".tab", tabs).forEach((x) => x.classList.toggle("on", x === t)); showTab(body, n); };
    tabs.append(t);
  }
  C.main.append(head, tabs, body);
  C.body = body;
  if (!n.online) { body.append(h("div", "note warn", `${n.name} isn't answering. Is it switched on, and is the agent running (systemctl --user status pi-node)?`)); return; }
  showTab(body, n);
}
function showTab(body, n) {
  body.replaceChildren();
  if (!n.online) return;
  ({ files: renderFiles, models: renderModelsTab, claude: renderClaudeTab, system: renderSystemTab })[C.tab](body, n);
}

// ================================================================= files
async function renderFiles(body, n) {
  if (!C.path || C.pathNode !== n.id) { C.path = n.info.home; C.pathNode = n.id; C.sel.clear(); }
  if (!C.roots.length || C.rootsNode !== n.id) { C.roots = (await safe(ncall, "GET", "/fs/roots")) || []; C.rootsNode = n.id; }
  body.replaceChildren();
  const bar = h("div", "fx-bar");
  const place = h("select", "fx-place");
  for (const r of C.roots) place.append(new Option(r.label, r.path));
  place.value = C.roots.find((r) => C.path === r.path)?.path || "";
  if (!place.value) place.prepend(new Option("Go to…", "")), (place.value = "");
  place.onchange = () => place.value && nav(place.value);
  const btn = (icon, title, fn) => { const b = h("button", "icon-btn"); b.title = title; b.append(svg(icon)); b.onclick = fn; return b; };
  const up = btn(FICON.up, "Up one folder", () => nav(pdir(C.path)));
  const rf = btn(FICON.refresh, "Refresh", () => loadDir());
  const nd = btn(FICON.newdir, "New folder", newFolder);
  const ul = btn(FICON.upload, "Upload files", uploadFiles);
  const menu = btn(FICON.dots, "More", () => floatingMenu(menu, (m) => m.append(
    menuItem(C.hidden ? "Hide hidden files" : "Show hidden files", () => { C.hidden = !C.hidden; loadDir(); }),
    menuItem("Search in this folder…", searchHere),
    menuItem("Copy folder path", () => navigator.clipboard.writeText(C.path)),
    menuItem("Download this folder (.tar.gz)", () => downloadItem({ name: pbase(C.path), type: "dir" }, C.path)),
    menuItem("Claude Code chat in this folder", () => openClaudeChat({ kind: "claude-code", nodeId: n.id, nodeName: n.name, cwd: C.path, cwdExists: true, title: `New chat in ${pbase(C.path)}` })),
    ...(n.info?.agents?.agy ? [menuItem("Antigravity in this folder", () => startTerminal(n, "agy", null, C.path))] : []),
    menuItem("Open a shell here", () => startTerminal(n, "shell", null, C.path)),
  )));
  bar.append(place, up, rf, nd, ul, menu);
  const crumbs = h("div", "fx-crumbs");
  const parts = C.path.split("/").filter(Boolean);
  const mk = (label, p) => { const c = h("button", null, label); c.onclick = () => nav(p); return c; };
  crumbs.append(mk("/", "/"));
  parts.forEach((part, i) => { crumbs.append(h("span", "sep", "›"), mk(part, "/" + parts.slice(0, i + 1).join("/"))); });
  crumbs.ondblclick = async () => { const v = await promptModal("Go to folder", "", { value: C.path }); if (v) nav(v); };
  const filter = h("input", "fx-filter"); filter.placeholder = "Filter"; filter.value = C.filter;
  filter.oninput = () => { C.filter = filter.value; drawList(); };
  const clipBar = h("div", "fx-clip hidden");
  const selBar = h("div", "fx-selbar hidden");
  const list = h("div", "fx-list");
  list.addEventListener("dragover", (e) => { e.preventDefault(); list.classList.add("drop"); });
  list.addEventListener("dragleave", () => list.classList.remove("drop"));
  list.addEventListener("drop", (e) => { e.preventDefault(); list.classList.remove("drop"); if (e.dataTransfer.files.length) uploadList([...e.dataTransfer.files]); });
  body.append(bar, crumbs, filter, clipBar, list, selBar);
  C.list = list; C.selBar = selBar; C.clipBar = clipBar;
  await loadDir();
}
function nav(p) { C.path = p; C.sel.clear(); C.filter = ""; renderFiles(C.body, C.nodes.find((x) => x.id === C.cur)); }
async function loadDir() {
  if (!C.list) return;
  C.list.replaceChildren(h("div", "muted small fx-msg", "Loading…"));
  const r = await ncall("GET", `/fs/list?path=${encodeURIComponent(C.path)}${C.hidden ? "&hidden=1" : ""}`).catch((e) => ({ error: e.message }));
  if (r.error) { C.list.replaceChildren(h("div", "note error", r.error)); return; }
  C.path = r.path;
  C.entries = r.entries.sort((a, b) => (a.type === "dir") === (b.type === "dir") ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) : a.type === "dir" ? -1 : 1);
  drawList();
}
function drawList() {
  const list = C.list;
  list.replaceChildren();
  const q = C.filter.toLowerCase();
  const items = C.entries.filter((e) => !q || e.name.toLowerCase().includes(q));
  if (!items.length) list.append(h("div", "muted small fx-msg", q ? "Nothing matches." : "This folder is empty."));
  for (const e of items) {
    const full = pjoin(C.path, e.name);
    const row = h("div", "fx-row" + (C.sel.has(full) ? " sel" : ""));
    const cb = h("span", "fx-cb");
    cb.onclick = (ev) => { ev.stopPropagation(); toggleSel(full); };
    const ic = h("span", "fx-ic k-" + kindOf(e)); ic.append(svg(FICON[kindOf(e)] || FICON.file));
    const nm = h("span", "fx-name");
    nm.append(h("span", "n", e.name), h("span", "m", `${e.type === "dir" ? "" : bytes(e.size) + " · "}${e.mtime ? new Date(e.mtime).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : ""}${e.link ? " · link" : ""}`));
    const more = h("button", "icon-btn fx-more"); more.append(svg(FICON.dots));
    more.onclick = (ev) => { ev.stopPropagation(); itemMenu(more, e, full); };
    row.append(cb, ic, nm, more);
    let pressT = null;
    row.addEventListener("touchstart", () => { pressT = setTimeout(() => { pressT = "long"; toggleSel(full); }, 450); }, { passive: true });
    row.addEventListener("touchend", () => { if (pressT !== "long") clearTimeout(pressT); });
    row.addEventListener("touchmove", () => clearTimeout(pressT), { passive: true });
    row.onclick = () => {
      if (pressT === "long") { pressT = null; return; }
      if (C.sel.size) return toggleSel(full);
      if (e.type === "dir") nav(full); else previewFile(e, full);
    };
    row.oncontextmenu = (ev) => { ev.preventDefault(); itemMenu(more, e, full); };
    list.append(row);
  }
  drawBars();
}
function toggleSel(p) { C.sel.has(p) ? C.sel.delete(p) : C.sel.add(p); drawList(); }
function drawBars() {
  const sb = C.selBar;
  sb.replaceChildren();
  sb.classList.toggle("hidden", !C.sel.size);
  if (C.sel.size) {
    const sel = [...C.sel].map((p) => ({ path: p, e: C.entries.find((e) => pjoin(C.path, e.name) === p) })).filter((x) => x.e);
    const b = (label, fn, cls = "") => { const x = h("button", "small-btn " + cls, label); x.onclick = fn; return x; };
    sb.append(h("span", "muted small", `${C.sel.size} selected`),
      b("Download", () => sel.forEach((x, i) => setTimeout(() => downloadItem(x.e, x.path), i * 400))),
      b("Copy", () => setClip("copy", sel)), b("Cut", () => setClip("cut", sel)),
      b("Delete", () => deletePaths(sel.map((x) => x.path)), "danger"),
      b("✕", () => { C.sel.clear(); drawList(); }));
  }
  const cb = C.clipBar;
  cb.replaceChildren();
  cb.classList.toggle("hidden", !C.clip);
  if (C.clip) {
    const from = C.nodes.find((n) => n.id === C.clip.nodeId)?.name;
    const paste = h("button", "small-btn primary", `Paste ${C.clip.items.length} item${C.clip.items.length > 1 ? "s" : ""} here`);
    paste.onclick = pasteHere;
    const x = h("button", "small-btn", "Cancel");
    x.onclick = () => { C.clip = null; drawBars(); };
    cb.append(h("span", "muted small", `${C.clip.op === "cut" ? "Moving" : "Copying"} from ${from}`), paste, x);
  }
}
function setClip(op, sel) { C.clip = { op, nodeId: C.cur, items: sel.map((x) => ({ path: x.path, type: x.e.type, name: x.e.name })) }; C.sel.clear(); drawList(); toast(`${op === "cut" ? "Cut" : "Copied"} ${sel.length} item${sel.length > 1 ? "s" : ""}. Open a folder (on any computer) and press Paste.`, "info"); }
async function pasteHere() {
  const clip = C.clip;
  C.clip = null; drawBars();
  for (const it of clip.items) {
    const dest = pjoin(C.path, it.name);
    if (clip.nodeId === C.cur) {
      if (dest === it.path) continue;
      await safe(ncall, "POST", clip.op === "cut" ? "/fs/rename" : "/fs/copy", clip.op === "cut" ? { from: it.path, to: dest } : { from: it.path, to: dest });
    } else {
      toast(`Copying ${it.name} between computers…`, "info");
      await safe(call, "nodeTransfer", { from: { id: clip.nodeId, path: it.path, type: it.type }, to: { id: C.cur, dir: C.path }, move: clip.op === "cut" });
    }
  }
  loadDir();
}
function itemMenu(anchor, e, full) {
  floatingMenu(anchor, (m) => m.append(
    ...(e.type === "dir" ? [menuItem("Open", () => nav(full))] : [menuItem("Open / preview", () => previewFile(e, full))]),
    menuItem(e.type === "dir" ? "Download (.tar.gz)" : "Download", () => downloadItem(e, full)),
    menuItem("Rename…", async () => { const v = await promptModal("Rename", "", { value: e.name }); if (v && v !== e.name) { await safe(ncall, "POST", "/fs/rename", { from: full, to: pjoin(C.path, v) }); loadDir(); } }),
    menuItem("Copy", () => setClip("copy", [{ path: full, e }])),
    menuItem("Cut", () => setClip("cut", [{ path: full, e }])),
    menuItem("Select", () => toggleSel(full)),
    menuItem("Copy path", () => navigator.clipboard.writeText(full)),
    ...(/\.gguf$/i.test(e.name) ? [menuItem("Add to Ollama", () => importToOllama(C.nodes.find((x) => x.id === C.cur), full))] : []),
    ...(e.type === "dir" ? [menuItem("Claude Code chat in this folder", () => { const n = C.nodes.find((x) => x.id === C.cur); openClaudeChat({ kind: "claude-code", nodeId: n.id, nodeName: n.name, cwd: full, cwdExists: true, title: `New chat in ${e.name}` }); })] : []),
    h("div", "menu-sep"),
    menuItem("Move to trash", () => deletePaths([full])),
  ));
}
async function deletePaths(paths) {
  if (!(await confirmModal(`Move ${paths.length === 1 ? pbase(paths[0]) : paths.length + " items"} to the trash?`, "They go to that computer's trash, so you can still restore them there."))) return;
  const r = await ncall("POST", "/fs/delete", { paths }).catch((e) => ({ error: e.message }));
  if (r.error) {
    if (await confirmModal("Couldn't use the trash", `${r.error}\n\nDelete permanently instead?`)) await safe(ncall, "POST", "/fs/delete", { paths, permanent: true });
  }
  C.sel.clear(); loadDir();
}
async function newFolder() {
  const v = await promptModal("New folder", "", { placeholder: "Folder name" });
  if (!v) return;
  if (await safe(ncall, "POST", "/fs/mkdir", { path: pjoin(C.path, v) })) loadDir();
}
async function downloadItem(e, full) {
  const rel = await call("nodeTicket", { id: C.cur, path: full, op: e.type === "dir" ? "archive" : "read" });
  const url = xferUrl(rel) + "/" + encodeURIComponent(e.type === "dir" ? `${e.name}.tar.gz` : e.name); // Android names the file from this
  if (window.bridge.desktop) return call("download", { url });
  if (window.PiStudioApp?.download) return window.PiStudioApp.download(url);
  const a = h("a"); a.href = rel; a.download = e.type === "dir" ? `${e.name}.tar.gz` : e.name; document.body.append(a); a.click(); a.remove();
}
function uploadFiles() {
  const f = h("input"); f.type = "file"; f.multiple = true;
  f.onchange = () => uploadList([...f.files]);
  f.click();
}
async function uploadList(files) {
  for (const file of files) {
    const rel = await call("nodeTicket", { id: C.cur, path: pjoin(C.path, file.name), op: "write" });
    const t = h("div", "toast info", `Uploading ${file.name}…`);
    $("#toasts").append(t);
    await new Promise((resolve) => {
      const x = new XMLHttpRequest();
      x.open("PUT", xferUrl(rel));
      x.upload.onprogress = (ev) => { if (ev.lengthComputable) t.textContent = `Uploading ${file.name}: ${Math.round((ev.loaded / ev.total) * 100)}%`; };
      x.onload = () => { t.remove(); if (x.status >= 400) { let m = x.responseText; try { m = JSON.parse(m).error; } catch {} toast(`${file.name}: ${m}`, "error"); } resolve(); };
      x.onerror = () => { t.remove(); toast(`${file.name}: upload failed`, "error"); resolve(); };
      x.send(file);
    });
  }
  loadDir();
}
async function searchHere() {
  const q = await promptModal(`Search in ${pbase(C.path)}`, "Searches file and folder names below this folder.", { placeholder: "name contains…" });
  if (!q) return;
  C.list.replaceChildren(h("div", "muted small fx-msg", "Searching…"));
  const r = await ncall("GET", `/fs/search?path=${encodeURIComponent(C.path)}&q=${encodeURIComponent(q)}`).catch((e) => ({ error: e.message }));
  C.list.replaceChildren();
  if (r.error) return C.list.append(h("div", "note error", r.error));
  if (!r.results.length) C.list.append(h("div", "muted small fx-msg", "No matches."));
  for (const it of r.results) {
    const row = h("div", "fx-row");
    const ic = h("span", "fx-ic k-" + (it.type === "dir" ? "dir" : kindOf(it))); ic.append(svg(it.type === "dir" ? FICON.dir : FICON.file));
    const nm = h("span", "fx-name"); nm.append(h("span", "n", it.name), h("span", "m", pdir(it.path)));
    row.append(h("span"), ic, nm);
    row.onclick = () => (it.type === "dir" ? nav(it.path) : (C.path = pdir(it.path), renderFiles(C.body, C.nodes.find((n) => n.id === C.cur))));
    C.list.append(row);
  }
  if (r.truncated) C.list.append(h("div", "hint", "Stopped early — narrow the search to a smaller folder for more."));
}
async function previewFile(e, full) {
  const kind = kindOf(e);
  const rel = await call("nodeTicket", { id: C.cur, path: full, op: "read", inline: true });
  const url = xferUrl(rel);
  modal((box, close) => {
    box.classList.add("wide", "viewer");
    const mh = h("div", "mh");
    mh.append(h("h3", "ellip", e.name));
    const x = h("button", "icon-btn", "✕"); x.onclick = () => close(null);
    mh.append(x);
    const body = h("div", "mbody");
    const meta = h("div", "muted small", `${bytes(e.size)} · ${full}`);
    const acts = h("div", "actions");
    const dl = h("button", "btn", "Download"); dl.onclick = () => downloadItem(e, full);
    acts.append(dl);
    if (kind === "image") { const i = h("img", "pv-media"); i.src = url; body.append(i); }
    else if (kind === "video") { const v = h("video", "pv-media"); v.src = url; v.controls = true; v.playsInline = true; body.append(v); }
    else if (kind === "audio") { const a = h("audio"); a.src = url; a.controls = true; a.style.width = "100%"; body.append(a); }
    else if (isText(e)) {
      const ta = h("textarea", "pv-text");
      ta.value = "Loading…"; ta.spellcheck = false;
      fetch(url).then((r) => r.text()).then((t) => { ta.value = t; }).catch((er) => { ta.value = er.message; });
      const save = h("button", "primary-btn", "Save");
      save.onclick = async () => { if (await safe(ncall, "POST", "/fs/writetext", { path: full, text: ta.value })) { toast(`Saved ${e.name}.`, "info"); loadDir(); } };
      acts.append(save);
      body.append(ta);
    } else body.append(h("div", "pc-empty", "No preview for this kind of file. Download it to open it."));
    body.append(meta, acts);
    box.append(mh, body);
  });
}

// ================================================================= models
async function renderModelsTab(body, n) {
  body.replaceChildren(h("div", "muted small", "Checking Ollama…"));
  const [st, inPi, info] = await Promise.all([ncall("GET", "/models/status").catch((e) => ({ error: e.message })), call("nodeModelsInPi", { id: n.id }).catch(() => ({ models: [] })), ncall("GET", "/info").catch(() => n.info)]);
  body.replaceChildren();
  if (st.error) return body.append(h("div", "note error", st.error));
  // GPU
  for (const g of info.gpus || []) body.append(gpuCard(g));
  // service
  const svcCard = h("div", "server");
  const sh = h("div", "sh");
  sh.append(h("b", null, "Ollama"), h("span", "url", st.reachable ? `v${st.version}` : "not running"), h("span", "sp"), h("span", "status-pill" + (st.reachable ? " ok" : ""), st.reachable ? "Running" : "Stopped"));
  const row = h("div", "pull-box");
  for (const [label, action] of st.reachable ? [["Restart", "restart"], ["Stop", "stop"]] : [["Start", "start"]]) {
    const b = h("button", "small-btn" + (action === "start" ? " primary" : action === "stop" ? " danger" : ""), label);
    b.onclick = async () => { b.textContent = "…"; const r = await ncall("POST", "/models/service", { action }).catch((e) => ({ error: e.message })); if (r.error) toast(r.error, "error"); setTimeout(() => renderModelsTab(body, n), 1500); };
    row.append(b);
  }
  svcCard.append(sh, row);
  const newer = (a, b) => { const x = String(a || "").split(".").map(Number), y = String(b || "").split(".").map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) > (y[i] || 0)) return true; if ((x[i] || 0) < (y[i] || 0)) return false; } return false; };
  if (st.reachable && st.latest && newer(st.latest, st.version)) {
    const up = h("div", "note warn");
    up.append(document.createTextNode(`Ollama ${st.latest} is out (this PC has ${st.version}). Newer models — like Qwen 3.5/3.8 — need a recent Ollama. `));
    const b = h("button", "small-btn primary", "Update Ollama");
    b.onclick = () => updateOllama(n, () => renderModelsTab(body, n));
    up.append(b);
    svcCard.append(up);
  }
  body.append(svcCard);
  if (!st.reachable) return renderModelExtras(body, n);
  // loaded
  body.append(h("div", "sec-title", "Loaded in memory"));
  const loaded = h("div", "server");
  if (!st.running.length) loaded.append(h("div", "hint", "Nothing loaded. Load a model to keep it ready on the GPU, or it loads on first use."));
  for (const m of st.running) {
    const r = h("div", "dev-row");
    const i = h("div", "grow");
    const until = m.expires_at && new Date(m.expires_at).getFullYear() < 2200 ? `unloads ${new Date(m.expires_at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}` : "stays loaded";
    i.append(h("div", null, m.name), h("div", "muted", `${bytes(m.size_vram)} on GPU${m.size > m.size_vram ? ` · ${bytes(m.size - m.size_vram)} in RAM` : ""} · ${until}`));
    const u = h("button", "small-btn", "Unload");
    u.onclick = async () => { u.textContent = "…"; await safe(ncall, "POST", "/models/unload", { model: m.name }); renderModelsTab(body, n); };
    r.append(i, u); loaded.append(r);
  }
  body.append(loaded);
  // installed
  body.append(h("div", "sec-title", `Installed (${st.models.length})`));
  const inst = h("div", "server");
  if (!st.models.length) inst.append(h("div", "hint", "No models yet — download one below."));
  const runningNames = new Set(st.running.map((m) => m.name));
  for (const m of st.models) {
    const r = h("div", "dev-row mrow");
    const i = h("div", "grow");
    const d = m.details || {};
    i.append(h("div", null, m.name), h("div", "muted", [bytes(m.size), d.parameter_size, d.quantization_level, d.family].filter(Boolean).join(" · ")));
    const acts = h("div", "pa");
    if (runningNames.has(m.name)) { const u = h("button", "small-btn", "Unload"); u.onclick = async () => { u.textContent = "…"; await safe(ncall, "POST", "/models/unload", { model: m.name }); renderModelsTab(body, n); }; acts.append(u); }
    else {
      const l = h("button", "small-btn primary", "Load");
      l.onclick = async () => {
        // Progress bar in the row and in a floating card (GPU memory filling up vs. the model's size).
        const mk = () => { const w = h("div", "imp-prog"); const t = h("div", "imp-t", "Starting…"); const bar = h("div", "progress"); const f = h("i"); bar.append(f); w.append(t, bar); return { w, t, f }; };
        const inline = mk(), card = mk();
        acts.replaceChildren(inline.w);
        card.w.classList.add("toast", "info", "imp-toast");
        $("#toasts").append(card.w);
        const show = (text, frac) => { for (const p of [inline, card]) { p.t.textContent = p === card ? `${m.name}: ${text}` : text; if (frac != null) p.f.style.width = Math.max(2, frac * 100) + "%"; } };
        const off = window.bridge.on("node:pull", (p) => { if (p.id === n.id && p.model === `load:${m.name}`) show(p.status || "", p.total ? (p.completed || 0) / p.total : null); });
        try { await call("nodeLoad", { id: n.id, model: m.name }); show("Loaded ✓", 1); setTimeout(() => card.w.remove(), 2000); }
        catch (e) {
          card.w.remove();
          if (/unknown model architecture/i.test(e.message)) { const arch = (e.message.match(/architecture: '([^']+)'/) || [])[1]; await modelTooNew(n, m.name, arch); }
          else toast(e.message, "error");
        }
        off();
        renderModelsTab(body, n);
      };
      acts.append(l);
    }
    const using = inPi.models.includes(m.name);
    const pi = h("button", "small-btn" + (using ? " on" : ""), using ? "In Pi ✓" : "Use in Pi");
    pi.onclick = async () => {
      const set = new Set(inPi.models);
      using ? set.delete(m.name) : set.add(m.name);
      if (set.size) await safe(call, "nodeAddModels", { id: n.id, models: [...set] });
      else if (inPi.provider) await safe(call, "removeLocalProvider", { provider: inPi.provider });
      toast(using ? `${m.name} removed from Pi's model list.` : `${m.name} is in Pi's model picker now (via ${n.name}).`, "info");
      setTimeout(() => loadAgentData(), 800);
      renderModelsTab(body, n);
    };
    acts.append(pi);
    if (using) { const st = h("button", "small-btn", "⚙ Settings"); st.title = "Recommended settings (temperature, top_p…) sent with every request"; st.onclick = () => openModelSettings(n, m.name); acts.append(st); }
    const del = h("button", "small-btn danger", "Delete");
    del.onclick = async () => { if (await confirmModal(`Delete ${m.name}?`, `Frees ${bytes(m.size)} on ${n.name}.`)) { await safe(ncall, "POST", "/models/delete", { model: m.name }); renderModelsTab(body, n); } };
    acts.append(del);
    r.append(i, acts); inst.append(r);
  }
  body.append(inst);
  // download
  body.append(h("div", "sec-title", "Download from the Ollama library"));
  const dl = h("div", "server");
  const pr = h("div", "pull-box");
  const inp = h("input"); inp.placeholder = "e.g. qwen3-coder:30b";
  const go = h("button", "small-btn primary", "Download");
  pr.append(inp, go);
  const vram = (info.gpus || [])[0]?.memTotal || 0;
  const sugg = h("div", "sugg");
  const picks = [["qwen3-coder:30b", 19], ["gpt-oss:20b", 14], ["devstral", 14], ["qwen2.5-coder:14b", 9], ["llama3.1:8b", 5], ["qwen2.5-coder:3b", 2]];
  for (const [mname, gb] of picks) {
    if (vram && gb * 1.07e9 > vram * 0.95) continue;
    const b = h("button", null, mname); b.title = `≈${gb} GB`; b.onclick = () => (inp.value = mname); sugg.append(b);
  }
  const prog = h("div", "progress hidden"); const fill = h("i"); prog.append(fill);
  const status = h("div", "hint");
  go.onclick = async () => {
    const model = inp.value.trim(); if (!model) return;
    go.disabled = true; prog.classList.remove("hidden"); status.textContent = "Starting…";
    C.onPull = (p) => { if (p.id !== n.id || p.model !== model) return; status.textContent = p.total ? `${p.status} — ${bytes(p.completed || 0)} of ${bytes(p.total)}` : p.status; if (p.total) fill.style.width = ((p.completed || 0) / p.total) * 100 + "%"; };
    const ok = await safe(call, "nodePull", { id: n.id, model });
    go.disabled = false; C.onPull = null;
    if (ok) { toast(`${model} downloaded on ${n.name}.`, "info"); renderModelsTab(body, n); } else status.textContent = "Download failed.";
  };
  dl.append(pr, sugg, prog, status, h("div", "hint", vram ? `Suggestions fit ${n.name}'s ${bytes(vram)} of VRAM. Any model from ollama.com/library works.` : "Any model from ollama.com/library works."));
  body.append(dl);
  await renderModelExtras(body, n);
}
function gpuCard(g) {
  const c = h("div", "server");
  const sh = h("div", "sh");
  sh.append(h("b", null, g.name), h("span", "sp"), h("span", "muted small", `${g.temp}°C${g.power ? ` · ${Math.round(g.power)} W` : ""}`));
  c.append(sh, meter("GPU", g.util, `${g.util}%`), meter("VRAM", (g.memUsed / g.memTotal) * 100, `${bytes(g.memUsed)} / ${bytes(g.memTotal)}`));
  return c;
}
function meter(label, pct, text) {
  const r = h("div", "limit");
  const lt = h("div", "lt"); lt.append(h("span", null, label), h("span", null, text));
  const bar = h("div", "bar"); const f = h("i", pct >= 90 ? "full" : pct >= 75 ? "warn" : ""); f.style.width = Math.min(100, Math.max(1, pct)) + "%"; bar.append(f);
  r.append(lt, bar);
  return r;
}

// ================================================================= Claude Code
async function renderClaudeTab(body, n) {
  body.replaceChildren(h("div", "muted small", "Reading Claude Code sessions…"));
  const [r, terms] = await Promise.all([ncall("GET", "/claude/sessions?limit=150").catch((e) => ({ error: e.message })), ncall("GET", "/term/list").catch(() => [])]);
  body.replaceChildren();
  if (r.error) return body.append(h("div", "note error", r.error));
  const live = terms.filter((t) => !t.exited);
  if (live.length) {
    body.append(h("div", "sec-title", "Running now"));
    const box = h("div", "server");
    for (const t of live) {
      const row = h("div", "dev-row");
      const i = h("div", "grow"); i.append(h("div", null, t.title), h("div", "muted", `${t.cwd} · started ${ago(t.started)}${ago(t.started) === "now" ? "" : " ago"}`));
      const open = h("button", "small-btn primary", "Open");
      open.onclick = () => openTerminalView(n, `${n.id}:${t.id}`, t.title, t.cwd, true);
      row.append(i, open); box.append(row);
    }
    body.append(box);
  }
  const top = h("div", "pull-box");
  const f = h("input"); f.placeholder = "Search sessions by title, folder or prompt";
  const nb = h("button", "small-btn", "New session…");
  nb.onclick = async () => { const dir = await promptModal("Start Claude Code in which folder?", `A folder on ${n.name}.`, { value: C.pathNode === n.id && C.path ? C.path : n.info.home }); if (dir) openClaudeChat({ kind: "claude-code", nodeId: n.id, nodeName: n.name, cwd: dir, cwdExists: true, title: `New chat in ${pbase(dir)}` }); };
  top.append(f, nb);
  body.append(top);
  if (!r.installed) return body.append(h("div", "hint", `No Claude Code sessions on ${n.name} (~/.claude/projects is missing).`));
  const list = h("div", "cc-list");
  const draw = () => {
    list.replaceChildren();
    const q = f.value.toLowerCase();
    const items = r.sessions.filter((s) => !q || `${s.title} ${s.cwd} ${s.firstPrompt} ${s.lastPrompt}`.toLowerCase().includes(q));
    if (!items.length) list.append(h("div", "muted small fx-msg", "No sessions match."));
    for (const s of items) {
      const card = h("div", "cc-card");
      const t = h("div", "cc-title", s.title || s.firstPrompt?.slice(0, 90) || "Untitled session");
      const folder = h("div", "cc-folder");
      folder.append(svg(FICON.dir), h("span", null, s.cwd || "unknown folder"));
      if (s.cwd && !s.cwdExists) folder.append(h("span", "cc-warn", "not on this PC"));
      const meta = h("div", "cc-meta", [s.branch && s.branch !== "HEAD" ? `⎇ ${s.branch}` : null, `${ago(s.mtime)}${ago(s.mtime) === "now" ? "" : " ago"}`, bytes(s.size)].filter(Boolean).join(" · "));
      const lp = s.lastPrompt || s.firstPrompt;
      const prompt = lp ? h("div", "cc-prompt", `“${lp.slice(0, 160)}${lp.length > 160 ? "…" : ""}”`) : null;
      const acts = h("div", "cc-acts");
      const res = h("button", "small-btn primary", "Resume");
      res.disabled = !s.cwdExists;
      res.title = s.cwdExists ? `claude --resume in ${s.cwd}` : "This session's folder isn't on this computer";
      res.onclick = () => openClaudeChat({ ...s, kind: "claude-code", nodeId: n.id, nodeName: n.name });
      const files = h("button", "small-btn", "Open folder");
      files.disabled = !s.cwdExists;
      files.onclick = () => { C.tab = "files"; C.path = s.cwd; C.pathNode = n.id; selectNode(n.id); };
      const cp = h("button", "small-btn", "Copy ID");
      cp.onclick = () => { navigator.clipboard.writeText(s.id); cp.textContent = "Copied"; };
      acts.append(res, files, cp);
      card.append(t, folder, meta);
      if (prompt) card.append(prompt);
      card.append(acts);
      list.append(card);
    }
  };
  f.oninput = draw;
  draw();
  body.append(list);
}

// ================================================================= terminals (phone-friendly)
async function startTerminal(n, kind, sessionId, cwd) {
  const { cols, rows } = termSize();
  const r = await safe(call, "nodeTermStart", { id: n.id, kind, sessionId, cwd, cols, rows });
  if (r) openTerminalView(n, r.key, r.title, r.cwd, false);
}
function termSize() {
  const fs = narrow() ? 11 : 13;
  const w = Math.min(window.innerWidth - (narrow() ? 16 : 120), 1200), hgt = window.innerHeight - (narrow() ? 230 : 260);
  return { cols: Math.max(40, Math.floor(w / (fs * 0.61))), rows: Math.max(12, Math.floor(hgt / (fs * 1.2))), fs };
}
// A terminal on a PC, shown in the main view with the same look as a chat: same header, composer and colors.
// It's a plain terminal — the program's real screen, your keystrokes — just dressed like the rest of Pi Studio.
// Follows the colour scheme (background, text, cursor, selection); the ANSI colours stay fixed.
const cssVar = (k, d) => getComputedStyle(document.documentElement).getPropertyValue(k).trim() || d;
const termTheme = () => ({ ...TERM_THEME, background: cssVar("--bg-app", "#08101b"), foreground: cssVar("--text", "#dbe4ee"), cursor: cssVar("--electric", "#38bdff"), cursorAccent: cssVar("--bg-app", "#08101b"), selectionBackground: cssVar("--accent", "#4eb7dd") + "55" });
const TERM_THEME = {
  background: "#08101b", foreground: "#dbe4ee", cursor: "#38bdff", cursorAccent: "#08101b", selectionBackground: "#4eb7dd55",
  black: "#0d1a2b", red: "#ff6b6b", green: "#3fd1a0", yellow: "#f0b44c", blue: "#4eb7dd", magenta: "#b48cff", cyan: "#3fd1c0", white: "#c9d4e0",
  brightBlack: "#5b6b80", brightRed: "#ff8a8a", brightGreen: "#6fe3b8", brightYellow: "#ffcc66", brightBlue: "#7fd6ff", brightMagenta: "#cfb3ff", brightCyan: "#7fe8dc", brightWhite: "#ffffff",
};
// Web links on screen, including ones a program drew across several lines (login links and the like).
function termLinks(term) {
  const b = term.buffer.active, lines = [];
  for (let i = Math.max(0, b.length - 400); i < b.length; i++) lines.push(b.getLine(i)?.translateToString(true) || "");
  const urlChars = /^[A-Za-z0-9%._~:/?#\[\]@!$&'()*+,;=-]+$/;
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/https?:\/\/[^\s│|"'<>]+/g);
    if (!m) continue;
    for (const start of m) {
      let url = start, j = i;
      // Continue onto following lines while the link reaches the end of its line and the next line is link text.
      while (lines[j].trimEnd().endsWith(url.slice(-Math.min(url.length, 12))) && j + 1 < lines.length) {
        const next = lines[j + 1].replace(/^[\s│|]+|[\s│|]+$/g, "");
        if (!next || !urlChars.test(next)) break;
        url += next; j++;
      }
      if (!found.includes(url)) found.push(url);
    }
  }
  return found.slice(-6).reverse();
}
function openTerminalView(n, key, title, cwd, reattach) {
  const XTerm = window.Terminal?.Terminal || window.Terminal;
  closeAllModals();
  closeDrawers();
  exitCcView();
  const box = $("#ccview");
  box.replaceChildren();
  enterCcView({ title: `${title}`, nodeName: n.name, cwd, term: true, agentKind: "terminal" });
  $("#env-model").textContent = `${title} · ${n.name}`;
  // Header, like a chat's
  const head = h("div", "cv-head");
  const folder = h("div", "cc-folder");
  folder.append(svg(FICON.dir), h("span", null, `${cwd} · ${n.name}`));
  const stateEl = h("span", "cc-state busy", "Running");
  head.append(folder, stateEl);
  // The terminal itself, blended into the page
  const wrap = h("div", "term-main");
  // Links chip + composer + key bar (same pieces as a chat)
  const linksBtn = h("button", "term-links hidden");
  const send = (d) => call("nodeTermInput", { key, data: d });
  const foot = h("div", "cc-composer");
  const ta = h("textarea"); ta.rows = 1; ta.placeholder = `Type to ${title}… (Enter sends)`;
  const sb = h("button", "send-btn"); sb.title = "Send"; sb.append(svg('<path d="M10 16V4M5 9l5-5 5 5"/>'));
  const sendLine = () => { const v = ta.value; ta.value = ""; ta.style.height = "auto"; if (!v) return send("\r"); send(v.replace(/\n/g, "\r")).then(() => setTimeout(() => send("\r"), 60)); };
  sb.onclick = sendLine;
  ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendLine(); } });
  ta.addEventListener("input", () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 140) + "px"; });
  foot.append(ta, sb);
  const keys = h("div", "composer-meta term-keys");
  for (const [label, seq] of [["Esc", "\x1b"], ["Tab", "\t"], ["↑", "\x1b[A"], ["↓", "\x1b[B"], ["←", "\x1b[D"], ["→", "\x1b[C"], ["Enter", "\r"], ["Ctrl+C", "\x03"], ["Shift+Tab", "\x1b[Z"], ["y", "y"], ["n", "n"], ["1", "1"], ["2", "2"], ["3", "3"]]) {
    const b = h("button", "pill", label); b.onclick = () => send(seq); keys.append(b);
  }
  const kill = h("button", "pill danger", "End");
  kill.title = "End this terminal session on the PC";
  kill.onclick = async () => { if (await confirmModal("End this session?", `${title} will be closed on ${n.name}.`)) call("nodeTermKill", { key }); };
  keys.append(kill);
  const compWrap = h("div", "cc-compwrap");
  compWrap.append(linksBtn, foot, keys);
  box.append(head, wrap, compWrap);
  // Terminal sized to the space it has
  const fs = narrow() ? 12 : 13.5;
  const term = new XTerm({ fontSize: fs, lineHeight: 1.15, cursorBlink: true, scrollback: 5000, fontFamily: getComputedStyle(document.body).getPropertyValue("--mono") || "monospace", theme: termTheme(), allowTransparency: false });
  if (window.WebLinksAddon) term.loadAddon(new window.WebLinksAddon.WebLinksAddon((_e, uri) => openExternal(uri)));
  term.open(wrap);
  const fit = () => {
    const w = wrap.clientWidth - 8, hgt = wrap.clientHeight - 4;
    if (w < 50 || hgt < 50) return null;
    const cw = term._core?._renderService?.dimensions?.css?.cell?.width || fs * 0.6, ch = term._core?._renderService?.dimensions?.css?.cell?.height || fs * 1.2;
    const cols = Math.max(30, Math.floor(w / cw)), rows = Math.max(8, Math.floor(hgt / ch));
    if (cols !== term.cols || rows !== term.rows) { term.resize(cols, rows); call("nodeTermResize", { key, cols, rows }).catch(() => {}); }
    return { cols, rows };
  };
  term.onData((d) => send(d));
  if (!narrow()) term.focus();
  let lt;
  const refreshLinks = () => {
    clearTimeout(lt);
    lt = setTimeout(() => {
      const links = termLinks(term);
      linksBtn.classList.toggle("hidden", !links.length);
      linksBtn.textContent = `🔗 ${links.length} link${links.length === 1 ? "" : "s"} on screen`;
      linksBtn.onclick = () => floatingMenu(linksBtn, (m) => { for (const u of links) m.append(menuItem(u.replace(/^https?:\/\//, "").slice(0, 60) + (u.length > 68 ? "…" : ""), () => openExternal(u), { desc: "Tap to open" }), menuItem("Copy", () => { navigator.clipboard.writeText(u); toast("Link copied.", "info"); })); }, { above: true });
    }, 600);
  };
  const offD = window.bridge.on("term:data", (d) => { if (d.id === key) { term.write(d.data); refreshLinks(); } });
  const offE = window.bridge.on("term:exit", (d) => { if (d.id === key) { term.write("\r\n\x1b[36m[session ended]\x1b[0m\r\n"); stateEl.textContent = "Ended"; stateEl.className = "cc-state"; kill.disabled = true; } });
  requestAnimationFrame(() => { fit(); call("nodeTermAttach", { key }).then((r) => { if (reattach && r?.scrollback) { term.write(r.scrollback); refreshLinks(); } fit(); call("nodeTermResize", { key, cols: term.cols, rows: term.rows }).catch(() => {}); }); });
  let rt;
  const onResize = () => { clearTimeout(rt); rt = setTimeout(fit, 200); };
  window.addEventListener("resize", onResize);
  box._cleanup = () => { offD(); offE(); window.removeEventListener("resize", onResize); clearTimeout(lt); term.dispose(); };
}

// ================================================================= system
async function renderSystemTab(body, n) {
  const i = (await ncall("GET", "/info").catch(() => n.info)) || n.info;
  body.replaceChildren();
  const c = h("div", "server");
  const kv = (k, v) => { const r = h("div", "kv"); r.append(h("span", null, k), h("span", null, v)); return r; };
  const up = i.uptime > 86400 ? `${Math.floor(i.uptime / 86400)}d ${Math.floor((i.uptime % 86400) / 3600)}h` : `${Math.floor(i.uptime / 3600)}h ${Math.floor((i.uptime % 3600) / 60)}m`;
  c.append(kv("System", i.distro), kv("Kernel", `${i.kernel} (${i.arch})`), kv("Up for", up), kv("User", `${i.user} · ${i.home}`), kv("CPU", `${i.cpus}× ${i.cpuModel || ""}`), kv("Agent", `v${i.version}`));
  body.append(c);
  const r = h("div", "server");
  r.append(meter("CPU load", (i.load[0] / i.cpus) * 100, `${i.load[0].toFixed(2)} (1 min)`), meter("Memory", ((i.memTotal - i.memFree) / i.memTotal) * 100, `${bytes(i.memTotal - i.memFree)} / ${bytes(i.memTotal)}`));
  body.append(r);
  for (const g of i.gpus || []) body.append(gpuCard(g));
  body.append(h("div", "sec-title", "Drives"));
  const d = h("div", "server");
  for (const k of i.disks) d.append(meter(k.mount, (k.used / k.total) * 100, `${bytes(k.used)} / ${bytes(k.total)}`));
  body.append(d);
}

$("#nav-computers").onclick = openComputers;

// ================================================================= Claude Code live viewer
// Shows a Claude Code session as a chat, following it live while it's being used (e.g. on the PC right now).
function openClaudeViewer(s) {
  const node = { id: s.nodeId, name: s.nodeName };
  const get = (q) => call("node", { id: s.nodeId, path: `/claude/transcript?id=${s.id}&${q}` });
  modal((box, close) => {
    box.classList.add("wide", "sheet", "cvsheet");
    const mh = h("div", "mh");
    const tt = h("div");
    tt.append(h("h3", "ellip", s.title));
    const x = h("button", "icon-btn", "✕"); x.onclick = () => close(null);
    mh.append(tt, x);
    const head = h("div", "cv-head");
    const tag = aiTag(s.provider, s.model);
    if (tag) { const t = h("span", "ai-tag", s.model ? `${tag.label} · ${s.model.replace(/^claude-/, "")}` : tag.label); t.style.setProperty("--c", tag.color); head.append(t); }
    const liveEl = h("span", "muted", "");
    head.append(h("span", null, `Claude Code on ${s.nodeName}`), liveEl);
    const folder = h("div", "cc-folder"); folder.append(svg(FICON.dir), h("span", null, s.cwd || "unknown folder"));
    head.append(folder);
    const body = h("div", "cv-body"), inner = h("div", "inner");
    body.append(inner);
    const foot = h("div", "cv-foot");
    const note = h("span", "grow");
    const resume = h("button", "small-btn primary", "Continue here");
    resume.disabled = !s.cwdExists;
    resume.onclick = async () => {
      if (isLive && !(await confirmModal("This session is open somewhere right now", "Continuing it here starts a second copy that goes its own way. To type into the running one, use Claude's Remote Control instead. Continue anyway?"))) return;
      close(null);
      openClaudeChat({ ...s, live: false });
    };
    const files = h("button", "small-btn", "Open folder");
    files.disabled = !s.cwdExists;
    files.onclick = () => { close(null); C.tab = "files"; C.path = s.cwd; C.pathNode = s.nodeId; C.cur = s.nodeId; openComputers(); };
    foot.append(note, files, resume);
    box.append(mh, head, body, foot);

    let start = null, end = null, isLive = !!s.live, stopped = false, stick = true;
    const results = new Map();
    body.addEventListener("scroll", () => { stick = body.scrollHeight - body.scrollTop - body.clientHeight < 120; });
    const renderEntries = (entries, prepend) => {
      const frag = document.createDocumentFragment();
      for (const e of entries) {
        if (e.role === "user") { const w = h("div", "msg-user"); const b = h("div", "bubble", e.text); w.append(b); frag.append(w); }
        else if (e.role === "image") { const w = h("div", "msg-user"); w.append(e.src ? imgThumb(e.src, "") : h("span", "hint", "(image too large to show)")); frag.append(w); }
        else if (e.role === "assistant") { const d = h("div", "md"); renderMd(d, e.text); frag.append(d); }
        else if (e.role === "thinking") { const d = h("details", "thinking"); const sm = h("summary"); sm.append(h("span", null, "Thought process"), svg(ICON.caret, "caret")); d.append(sm, h("div", "body", e.text)); frag.append(d); }
        else if (e.role === "tool_use") {
          const d = h("details", "cv-tool");
          let inp = {}; try { inp = JSON.parse(e.input); } catch {}
          const brief = e.brief || inp.command || inp.file_path || inp.path || inp.pattern || inp.url || inp.description || inp.prompt || "";
          const sm = h("summary"); sm.append(h("b", null, e.name), document.createTextNode(" " + String(brief).split("\n")[0].slice(0, 140)));
          d.append(sm, h("pre", null, e.input));
          results.set(e.id, d);
          frag.append(d);
        } else if (e.role === "tool_result") {
          const d = results.get(e.id);
          if (d) {
            if (e.text || !(e.images || []).length) d.append(h("pre", null, e.text || "(no output)"));
            const ims = (e.images || []).filter((x) => x.src);
            if (ims.length) { const g = h("div", "thumbs"); for (const x of ims) g.append(imgThumb(x.src)); d.append(g); d.open = true; }
            if (e.error) d.classList.add("err");
          }
        } else if (e.role === "note") frag.append(h("div", "divider", e.text));
      }
      if (prepend) inner.insertBefore(frag, inner.children[1] || null); else inner.append(frag);
    };
    const moreBtn = h("button", "small-btn cv-more", "Load earlier messages");
    moreBtn.onclick = async () => {
      moreBtn.textContent = "Loading…";
      const r = await safe(get, `before=${start}&tail=400000`);
      if (!r) return;
      const hBefore = body.scrollHeight;
      start = r.start;
      renderEntries(r.entries, true);
      body.scrollTop += body.scrollHeight - hBefore;
      moreBtn.textContent = "Load earlier messages";
      moreBtn.classList.toggle("hidden", start <= 0);
    };
    inner.append(moreBtn);
    const setLive = (mtime) => {
      isLive = Date.now() - mtime < 3 * 60e3;
      liveEl.replaceChildren();
      if (isLive) { liveEl.append(h("span", "live-dot"), document.createTextNode(" live — updating as it happens")); liveEl.style.display = "inline-flex"; liveEl.style.gap = "6px"; liveEl.style.alignItems = "center"; }
      else liveEl.textContent = `· last active ${ago(mtime)}${ago(mtime) === "now" ? "" : " ago"}`;
      note.textContent = isLive ? "Watching live. Resume here only after it's closed on the other side." : s.cwdExists ? "" : "This session's folder isn't on that computer.";
    };
    (async () => {
      const r = await safe(get, "tail=400000");
      if (!r) return;
      start = r.start; end = r.end;
      // Sessions full of screenshots can have few messages near the end; reach back for a useful amount.
      let entries = r.entries;
      for (let i = 0; i < 6 && start > 0 && entries.filter((e) => e.role === "user" || e.role === "assistant").length < 12; i++) {
        const more = await get(`before=${start}&tail=800000`).catch(() => null);
        if (!more) break;
        start = more.start;
        entries = [...more.entries, ...entries];
      }
      moreBtn.classList.toggle("hidden", start <= 0);
      renderEntries(entries);
      setLive(r.mtime);
      body.scrollTop = body.scrollHeight;
      // Follow new messages.
      while (!stopped) {
        await new Promise((res) => setTimeout(res, isLive ? 2000 : 6000));
        if (stopped) break;
        const n = await get(`from=${end}`).catch(() => null);
        if (!n) continue;
        setLive(n.mtime);
        if (n.end > end) { end = n.end; renderEntries(n.entries); if (stick) body.scrollTop = body.scrollHeight; }
      }
    })();
    box._cleanup = () => { stopped = true; };
  });
}

// ================================================================= picker (folders/files on any computer)
function pickNodePath(nodeId, { mode = "folder", ext = null, start = null, title } = {}) {
  return modal((box, close) => {
    box.classList.add("wide", "picker");
    const mh = h("div", "mh");
    mh.append(h("h3", null, title || (mode === "folder" ? "Choose a folder" : "Choose a file")));
    const x = h("button", "icon-btn", "✕"); x.onclick = () => close(null);
    mh.append(x);
    const body = h("div", "mbody");
    const bar = h("div", "fx-bar");
    const places = h("select", "fx-place");
    const up = h("button", "icon-btn"); up.append(svg(FICON.up)); up.title = "Up";
    const nf = h("button", "icon-btn"); nf.append(svg(FICON.newdir)); nf.title = "New folder";
    bar.append(places, up, nf);
    const cur = h("div", "fx-crumbs mono small");
    const list = h("div", "fx-list picker-list");
    const acts = h("div", "actions");
    const cancel = h("button", "btn", "Cancel");
    const choose = h("button", "primary-btn", mode === "folder" ? "Use this folder" : "Choose");
    choose.disabled = mode !== "folder";
    cancel.onclick = () => close(null);
    acts.append(cancel, choose);
    body.append(bar, cur, list, acts);
    box.append(mh, body);
    let dir = start, picked = null;
    const ncallP = (p) => call("node", { id: nodeId, path: p });
    const load = async (d) => {
      list.replaceChildren(h("div", "muted small fx-msg", "Loading…"));
      const r = await ncallP(`/fs/list?path=${encodeURIComponent(d || "~")}`).catch((e) => ({ error: e.message }));
      if (r.error) { list.replaceChildren(h("div", "note error", r.error)); return; }
      dir = r.path; picked = null; if (mode !== "folder") choose.disabled = true;
      cur.textContent = dir;
      list.replaceChildren();
      const ents = r.entries.filter((e) => e.type === "dir" || (mode === "file" && (!ext || e.name.toLowerCase().endsWith(ext)))).sort((a, b) => (a.type === "dir") === (b.type === "dir") ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1);
      if (!ents.length) list.append(h("div", "muted small fx-msg", mode === "file" ? `No ${ext || ""} files here — open a folder.` : "No folders inside."));
      for (const e of ents) {
        const row = h("div", "fx-row");
        const ic = h("span", "fx-ic k-" + kindOf(e)); ic.append(svg(FICON[kindOf(e)] || FICON.file));
        const nm = h("span", "fx-name"); nm.append(h("span", "n", e.name), h("span", "m", e.type === "dir" ? "" : bytes(e.size)));
        row.append(ic, nm);
        row.onclick = () => {
          if (e.type === "dir") return load(pjoin(dir, e.name));
          picked = pjoin(dir, e.name);
          $$(".fx-row", list).forEach((x) => x.classList.toggle("sel", x === row));
          choose.disabled = false;
        };
        row.ondblclick = () => { if (e.type !== "dir") close(pjoin(dir, e.name)); };
        list.append(row);
      }
    };
    up.onclick = () => load(pdir(dir));
    nf.onclick = async () => { const v = await promptModal("New folder", "", { placeholder: "Folder name" }); if (v) { await call("node", { id: nodeId, method: "POST", path: "/fs/mkdir", body: { path: pjoin(dir, v) } }).catch((e) => toast(e.message, "error")); load(pjoin(dir, v)); } };
    choose.onclick = () => close(mode === "folder" ? dir : picked);
    places.onchange = () => places.value && load(places.value);
    ncallP("/fs/roots").then((roots) => { places.append(new Option("Go to…", "")); for (const r of roots) places.append(new Option(r.label, r.path)); }).catch(() => {});
    load(start);
  });
}

// ================================================================= models: storage, Hugging Face, import
// Downloads running on a PC (they keep going when you leave this screen): live progress read from the PC.
async function showHfJobs(n, box) {
  const cards = new Map();
  const tick = async () => {
    if (!box.isConnected && cards.size) return; // screen closed: stop polling
    const r = await call("node", { id: n.id, path: "/models/jobs" }).catch(() => null);
    for (const j of r?.jobs || []) {
      let c = cards.get(j.id);
      if (!c) {
        const el = h("div", "hf-job");
        const t = h("div", "hf-job-t"), bar = h("div", "progress"), fill = h("i"), st = h("div", "hint");
        bar.append(fill); el.append(t, bar, st);
        c = { el, t, fill, st, j: null };
        cards.set(j.id, c); box.append(el);
      }
      c.t.textContent = `${pbase(j.path)} → ${j.dir}`;
      const pct = j.total ? (j.completed / j.total) * 100 : 0;
      c.fill.style.width = (j.status === "success" ? 100 : pct) + "%";
      c.el.classList.toggle("failed", !!j.error);
      if (j.error) c.st.textContent = `Failed: ${j.error}`;
      else if (j.status === "success") {
        c.st.textContent = `Saved to ${j.path}`;
        if (!c.el.querySelector(".small-btn")) { const add = h("button", "small-btn primary", "Add to Ollama"); add.onclick = () => importToOllama(n, j.path, () => renderModelsTab(C.body, n)); c.el.append(add); }
      } else c.st.textContent = j.total ? `${j.status} — ${bytes(j.completed)} of ${bytes(j.total)} (${pct.toFixed(1)}%)${j.parts > 1 ? ` · part ${j.part} of ${j.parts}` : ""}` : j.status;
      c.j = j;
    }
    const active = [...cards.values()].some((c) => c.j && !c.j.finished);
    if (box.isConnected && (active || !cards.size)) setTimeout(tick, active ? 1500 : 4000);
  };
  tick();
}
function jobProgress(nodeId, label) {
  const wrap = h("div");
  const prog = h("div", "progress"); const fill = h("i"); prog.append(fill);
  const status = h("div", "hint", "Starting…");
  wrap.append(prog, status);
  const off = window.bridge.on("node:pull", (p) => {
    if (p.id !== nodeId || p.model !== label) return;
    status.textContent = p.total ? `${p.status} — ${bytes(p.completed || 0)} of ${bytes(p.total)}` : p.status;
    if (p.total) fill.style.width = ((p.completed || 0) / p.total) * 100 + "%";
  });
  return { el: wrap, done: (ok, msg) => { off(); fill.style.width = ok ? "100%" : fill.style.width; status.textContent = msg; } };
}
const importsRunning = new Set(); // "<nodeId>|<file>"
async function importToOllama(n, file, after, suggested, slot) {
  const k = `${n.id}|${file}`;
  if (importsRunning.has(k)) return toast("That model is already being added — see the progress bar.", "info");
  const name = await promptModal("Add to Ollama", `${file}\n\nOllama keeps its own copy, so this needs about the file's size in free space where Ollama stores models. Big models take a few minutes.`, { value: suggested || pbase(file).replace(/\.gguf$/i, "").toLowerCase() });
  if (!name) return;
  importsRunning.add(k);
  // Progress shows in the model's row (if given) and in a floating card you can see from anywhere.
  const mk = () => { const w = h("div", "imp-prog"); const t = h("div", "imp-t", "Starting…"); const bar = h("div", "progress"); const f = h("i"); bar.append(f); w.append(t, bar); return { w, t, f }; };
  const inline = slot ? mk() : null;
  if (slot) slot.replaceChildren(inline.w);
  const card = mk();
  card.w.classList.add("toast", "info", "imp-toast");
  card.t.textContent = `Adding ${name} to Ollama on ${n.name}…`;
  $("#toasts").append(card.w);
  const show = (text, frac) => {
    for (const p of [inline, card].filter(Boolean)) { p.t.textContent = p === card ? `${name}: ${text}` : text; if (frac != null) p.f.style.width = Math.max(2, frac * 100) + "%"; }
  };
  const off = window.bridge.on("node:pull", (p) => {
    if (p.id !== n.id || p.model !== name) return;
    show(p.status || "", p.total ? (p.completed || 0) / p.total : null);
  });
  const r = await safe(call, "nodeImport", { id: n.id, file, name });
  off();
  importsRunning.delete(k);
  if (r) { show("Done ✓", 1); toast(`${name} is in Ollama on ${n.name}. Tap it to use it in Pi.`, "info"); setTimeout(() => card.w.remove(), 2500); after && after(); }
  else { show("Couldn't add it — see the error above.", null); setTimeout(() => card.w.remove(), 6000); if (slot) setTimeout(() => after && after(), 1500); }
}
function toastProgress(text) {
  const el = h("div", "toast info", text);
  $("#toasts").append(el);
  return { set: (t) => (el.textContent = t), close: () => el.remove() };
}
// Model files found on the PC that Ollama doesn't know about yet.
async function renderModelFiles(container, n, after) {
  const box = h("div");
  container.append(box);
  box.append(h("div", "muted small", "Looking for model files…"));
  const [r, st] = await Promise.all([call("node", { id: n.id, path: "/models/files" }).catch((e) => ({ error: e.message })), call("node", { id: n.id, path: "/models/status" }).catch(() => ({ models: [] }))]);
  box.replaceChildren();
  if (r.error) return box.append(h("div", "note error", r.error));
  const have = new Set((st.models || []).map((m) => m.name.replace(/:latest$/, "")));
  const files = r.files.map((f) => ({ ...f, inOllama: f.imported && (have.has(f.imported) || have.has(f.imported.replace(/:latest$/, ""))) }));
  if (!files.length) { box.append(h("div", "hint", `No .gguf files found in ${r.roots.join(", ") || "the usual places"}.`)); return; }
  const todo = files.filter((f) => !f.inOllama).length;
  box.append(h("div", "hint", todo ? `${todo} model file${todo > 1 ? "s" : ""} on ${n.name} aren't in Ollama yet — add them to use them.` : "Every model file found is in Ollama."));
  for (const f of files) {
    const row = h("div", "dev-row mrow");
    const i = h("div", "grow");
    i.append(h("div", null, f.suggested), h("div", "muted mono", `${f.path.replace(n.info.home, "~")}`), h("div", "muted", [bytes(f.size), f.parts > 1 ? `${f.parts} parts` : null, f.mmproj ? "vision file found (added as text-only)" : null].filter(Boolean).join(" · ")));
    const acts = h("div", "pa");
    if (f.inOllama) acts.append(h("span", "status-pill ok", `In Ollama as ${f.imported}`));
    else if (importsRunning.has(`${n.id}|${f.path}`)) acts.append(h("span", "status-pill", "Adding…"));
    else { const b = h("button", "small-btn primary", "Add to Ollama"); b.onclick = () => importToOllama(n, f.path, after, f.suggested, acts); acts.append(b); }
    row.append(i, acts);
    box.append(row);
  }
}
async function renderModelExtras(body, n) {
  body.append(h("div", "sec-title", "Model files on this PC"));
  const mf = h("div", "server");
  body.append(mf);
  await renderModelFiles(mf, n, () => renderModelsTab(C.body, n));
  // ---- storage
  body.append(h("div", "sec-title", "Where Ollama keeps models"));
  const st = h("div", "server");
  const info = await call("node", { id: n.id, path: "/models/storage" }).catch((e) => ({ error: e.message }));
  if (info.error) st.append(h("div", "note error", info.error));
  else {
    const row = h("div", "dev-row");
    const i = h("div", "grow");
    i.append(h("div", "mono small", info.dir), h("div", "muted", info.free != null ? `${bytes(info.free)} free of ${bytes(info.total)} on that drive` : ""));
    const ch = h("button", "small-btn", "Change…");
    ch.onclick = async () => {
      const dir = await pickNodePath(n.id, { mode: "folder", start: "/", title: "Where should Ollama keep its models?" });
      if (!dir) return;
      const move = await confirmModal("Move your existing models too?", `Copy the models from ${info.dir} to ${dir}? (Confirm = copy them, Cancel = start empty there.)`);
      const r = await safe(call, "node", { id: n.id, method: "POST", path: "/models/storage", body: { dir, move: !!move } });
      if (!r) return;
      if (r.ok) { toast(`Ollama on ${n.name} now keeps models in ${r.dir}.`, "info"); renderModelsTab(C.body, n); return; }
      if (!r.command) { toast("Couldn't change the folder — the agent on that PC may need updating.", "error"); return; }
      await modal((box, close) => {
        box.append(h("h3", null, "One step needs your password"), h("p", null, `Ollama runs as a system service on ${n.name}, so changing its folder needs sudo. Run this once on ${n.name}:`));
        const pre = h("pre", "ap-code", r.command);
        const a = h("div", "actions");
        const cp = h("button", "btn", "Copy command"); cp.onclick = () => { navigator.clipboard.writeText(r.command); cp.textContent = "Copied"; };
        const ok = h("button", "primary-btn", "Done"); ok.onclick = () => close(true);
        a.append(cp, ok);
        box.append(pre);
        if (r.note) box.append(h("p", "hint", r.note));
        box.append(a);
      });
      renderModelsTab(C.body, n);
    };
    row.append(i, ch);
    st.append(row, h("div", "hint", "Downloads from the Ollama library go here. Pick a folder on a big drive if space is tight."));
  }
  body.append(st);

  // ---- models you already have
  body.append(h("div", "sec-title", "Use a model file you already have"));
  const have = h("div", "server");
  const pick = h("button", "small-btn primary", "Choose a .gguf file…");
  pick.onclick = async () => {
    const f = await pickNodePath(n.id, { mode: "file", ext: ".gguf", start: n.info.home, title: "Pick a .gguf model file" });
    if (f) importToOllama(n, f, () => renderModelsTab(C.body, n));
  };
  have.append(pick, h("div", "hint", "Works with GGUF files from LM Studio, Hugging Face, koboldcpp and so on. You can also open the Files tab and use a .gguf file's ⋯ menu."));
  body.append(have);

  // ---- Hugging Face to a folder
  body.append(h("div", "sec-title", "Download from Hugging Face to a folder"));
  const hf = h("div", "server");
  const srow = h("div", "pull-box");
  const q = h("input"); q.placeholder = "Search GGUF models, e.g. qwen3 coder";
  const sb = h("button", "small-btn primary", "Search");
  srow.append(q, sb);
  const results = h("div", "hf-results");
  q.placeholder = "Search, or paste a Hugging Face link";
  const go = async () => {
    if (!q.value.trim()) return;
    const link = q.value.trim().match(/huggingface\.co\/([\w.-]+\/[\w.-]+)/) || q.value.trim().match(/^([\w.-]+\/[\w.-]+)$/);
    if (link) return showFiles(link[1]);
    results.replaceChildren(h("div", "muted small", "Searching Hugging Face…"));
    const list = await safe(call, "node", { id: n.id, method: "POST", path: "/models/hf/search", body: { q: q.value.trim() } });
    results.replaceChildren();
    if (!list?.length) return results.append(h("div", "hint", "No GGUF models found."));
    for (const m of list) {
      const b = h("button", "hf-repo");
      b.append(h("b", null, m.repo), h("span", null, `${fmtNum(m.downloads)} downloads`));
      b.onclick = () => showFiles(m.repo);
      results.append(b);
    }
  };
  sb.onclick = go;
  q.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
  const showFiles = async (repo) => {
    results.replaceChildren(h("div", "muted small", `Files in ${repo}…`));
    const files = await safe(call, "node", { id: n.id, method: "POST", path: "/models/hf/files", body: { repo } });
    results.replaceChildren();
    const back = h("button", "small-btn", "← Back"); back.onclick = () => (q.value.includes("/") ? results.replaceChildren() : go());
    results.append(back);
    if (!files) return;
    // Group split models (name-00001-of-00003.gguf) into one entry.
    const parts = new Map();
    for (const f of files) {
      const mm = f.path.match(/^(.*)-(\d{5})-of-(\d{5})\.gguf$/i);
      const k = mm ? mm[1] : f.path;
      const cur = parts.get(k) || { first: f.path, size: 0, n: 0 };
      cur.size += f.size || 0; cur.n++; if (/-00001-of-/i.test(f.path)) cur.first = f.path;
      parts.set(k, cur);
    }
    const plan = planQuants(n, [...parts].map(([k, v]) => ({ key: k, ...v })));
    results.append(plan.summary);
    for (const q2 of plan.items) {
      const b = h("button", "hf-file q-" + q2.fit + (q2.best ? " best" : ""));
      const top = h("div", "hf-top");
      top.append(h("b", null, q2.label), h("span", "hf-size", `${bytes(q2.size)}${q2.n > 1 ? ` · ${q2.n} parts` : ""}`));
      if (q2.best) top.append(h("span", "hf-best", "Recommended"));
      b.append(top, h("span", "hf-why", q2.why));
      b.onclick = async () => {
        const last = localStorage.getItem(`pistudio.dlDir:${n.id}`) || pjoin(n.info.home, "models");
        let dir = await pickNodePath(n.id, { mode: "folder", start: last, title: `Save ${pbase(q2.first)} to…` });
        if (!dir) return;
        // The download runs on the PC by itself; the card below just shows its progress (also after you come back).
        const start = () => call("nodeHfDownload", { id: n.id, repo, file: q2.first, dir });
        let started = start(), err = null;
        await Promise.race([started.catch((e) => (err = e)), new Promise((r) => setTimeout(r, 2500))]);
        const alt = err && (err.message.match(/for example (\S+)$/) || [])[1];
        if (err && alt && (await confirmModal("Can't save there", `${err.message.replace(/ Pick a folder.*$/, "")}\n\nSave to ${alt} instead?`))) {
          dir = alt; err = null; started = start();
          await Promise.race([started.catch((e) => (err = e)), new Promise((r) => setTimeout(r, 2500))]);
        }
        if (err) return toast(err.message, "error");
        started.catch(() => {});
        localStorage.setItem(`pistudio.dlDir:${n.id}`, dir);
        results.replaceChildren();
        showHfJobs(n, jobsBox);
      };
      results.append(b);
    }
  };
  const jobsBox = h("div", "hf-jobs");
  hf.append(srow, jobsBox, results);
  showHfJobs(n, jobsBox);
  body.append(hf);
}

// ---- Recommended settings for a local model: what its makers say to use (temperature, top_p…).
const SAMPLING_FIELDS = [
  ["temperature", "Temperature", "Randomness. Many models say not to use 0."],
  ["top_p", "Top P", "Nucleus sampling (1.0 = off)."],
  ["top_k", "Top K", "Only the K likeliest next words."],
  ["min_p", "Min P", "Drop words much less likely than the best one."],
  ["repeat_penalty", "Repeat penalty", "Discourage repeating itself (1.0 = off)."],
];
// Pull values out of a model card (a table or "temperature = 0.6" style text).
function parseModelCard(text) {
  const t = String(text || "").replace(/\r/g, ""), out = {}, unsupported = [];
  const grab = (re) => { const m = t.match(re); return m ? +m[1] : null; };
  const pats = {
    temperature: /\btemp(?:erature)?\b[^0-9\n-]{0,40}(-?\d*\.?\d+)/i,
    top_p: /\btop[_\s-]?p\b[^0-9\n-]{0,40}(\d*\.?\d+)/i,
    top_k: /\btop[_\s-]?k\b[^0-9\n-]{0,40}(\d+)/i,
    min_p: /\bmin[_\s-]?p\b[^0-9\n-]{0,40}(\d*\.?\d+)/i,
    repeat_penalty: /\b(?:repeat|repetition)[_\s-]?penalty\b[^0-9\n-]{0,40}(\d*\.?\d+)/i,
  };
  for (const [k, re] of Object.entries(pats)) { const v = grab(re); if (v != null && isFinite(v)) out[k] = v; }
  const eff = grab(/\breasoning[_\s-]?effort\b[^0-9\n-]{0,40}(\d*\.?\d+)/i);
  if (eff != null) unsupported.push(`reasoning_effort ${eff}: set Engine to llama.cpp, then pick it with the thinking button (0.9 = "high").`);
  const lim = grab(/\bthinking\s*(?:limit|budget)\b[^0-9\n]{0,40}(\d+)/i);
  if (lim != null) unsupported.push(`thinking limit ${lim} tokens: needs Engine llama.cpp (filled in below).`);
  return { values: out, unsupported, budget: lim };
}
async function openModelSettings(n, model) {
  const cur = await safe(call, "modelSettingsGet", { id: n.id, model });
  if (!cur) return;
  await modal((box, close) => {
    box.classList.add("sheet");
    box.append(h("h3", null, "Model settings"), h("div", "muted small ellip", `${model} · ${n.name}`));
    // Context size: automatic (largest that fits on the GPU = full speed) or your own choice.
    const cx = cur.context || {};
    const fmtK = (t) => (t ? `${Math.round(t / 1024)}K` : "?");
    const ctxRow = h("div", "ms-row ms-ctx");
    const ctxTxt = h("div");
    const ctxInfo = h("div", "hint");
    const paintCtx = (c) => { ctxInfo.textContent = `Fits fully on the GPU (full speed): ${fmtK(c.auto)}. Bigger works but runs partly on the CPU — slower. Pi summarizes the chat before it reaches this size.`; };
    paintCtx(cx);
    ctxTxt.append(h("b", null, "Context size"), ctxInfo);
    const sel = h("select");
    const opts = [["auto", `Auto (${fmtK(cx.auto)})`], ...[16, 24, 32, 48, 64, 96, 128, 192, 256].map((k) => [String(k * 1024), `${k}K`]).filter(([v]) => !cx.modelMax || +v <= cx.modelMax), ["remeasure", "Measure again…"]];
    for (const [v, l] of opts) sel.append(new Option(l, v));
    sel.value = cx.user ? String(cx.user) : "auto";
    if (cx.user && ![...sel.options].some((o) => o.value === String(cx.user))) { sel.prepend(new Option(fmtK(cx.user), String(cx.user))); sel.value = String(cx.user); }
    sel.onchange = async () => {
      const v = sel.value;
      sel.disabled = true;
      if (v === "remeasure") toast("Measuring — this loads the model a few times (up to a minute)…", "info");
      const r = await safe(call, "modelContextSet", { id: n.id, model, context: v });
      sel.disabled = false;
      if (!r) return;
      sel.options[0].textContent = `Auto (${fmtK(r.auto)})`;
      sel.value = r.user ? String(r.user) : "auto";
      paintCtx(r);
      toast(`${model}: context ${fmtK(r.inPi || r.user || r.auto)}${r.user && r.user > r.auto ? " — above what fits on the GPU, so a little slower" : ""}.`, "info");
    };
    ctxRow.append(ctxTxt, sel);
    // Engine: Ollama, or llama.cpp for models whose thinking Ollama can't control (chat-template reasoning, budgets).
    const en = cur.engine || { engine: "ollama" };
    const engRow = h("div", "ms-row");
    const engTxt = h("div"); engTxt.append(h("b", null, "Engine"), h("div", "hint", "llama.cpp lets the thinking button and a thinking limit work for models like Inkling (Ollama can't). Only one engine uses the GPU at a time — switching models swaps them automatically."));
    const engSel = h("select");
    engSel.append(new Option("Ollama", "ollama"), new Option("llama.cpp (thinking controls)", "llama"), new Option("llama.cpp + Laptop GPU (pooled)", "llama-pool"));
    engSel.value = en.engine;
    if (!en.available) { engSel.options[1].disabled = true; engSel.options[2].disabled = true; }
    if (!en.pool && en.engine !== "llama-pool") engSel.options[2].textContent += " — laptop not reachable";
    // Memory format for llama.cpp: 8-bit (best) or 4-bit (about twice the context in the same memory).
    const kvRow = h("div", "ms-row" + (/^llama/.test(en.engine) ? "" : " hidden"));
    const kvTxt = h("div"); kvTxt.append(h("b", null, "Memory format"), h("div", "hint", "How the conversation is stored on the GPU. 4-bit fits about twice the context; 8-bit is a little more accurate."));
    const kvSel = h("select"); kvSel.append(new Option("8-bit (best)", "q8_0"), new Option("4-bit (more context)", "q4_0")); kvSel.value = en.kv || "q8_0";
    kvRow.append(kvTxt, kvSel);
    const budRow = h("div", "ms-row" + (/^llama/.test(en.engine) ? "" : " hidden"));
    const budTxt = h("div"); budTxt.append(h("b", null, "Thinking limit"), h("div", "hint", "Most tokens it may think before it must answer (from the model card). Empty = automatic: half of what one reply may be, so it always has room left to answer."));
    const bud = h("input"); bud.type = "number"; bud.min = "0"; bud.step = "256"; bud.placeholder = "no limit"; bud.value = en.budget ?? "";
    budRow.append(budTxt, bud);
    const saveEngine = async () => {
      engSel.disabled = bud.disabled = true;
      const r = await safe(call, "modelEngineSet", { id: n.id, model, engine: engSel.value, budget: bud.value === "" ? null : +bud.value, kv: kvSel.value });
      engSel.disabled = bud.disabled = false;
      if (!r) return;
      budRow.classList.toggle("hidden", !/^llama/.test(r.engine));
      kvRow.classList.toggle("hidden", !/^llama/.test(r.engine));
      if (r.engine === "llama-pool" && !r.pool) toast("The laptop isn't reachable over the cable right now — it'll use the 4090 alone until it is.", "warn");
      toast(r.engine === "llama" ? `${model} now runs on llama.cpp${r.budget ? ` with a ${r.budget}-token thinking limit` : ""} — the thinking button controls it. It starts on the next message (first load takes ~20 s).` : `${model} runs on Ollama again.`, "info");
    };
    engSel.onchange = saveEngine;
    bud.onchange = saveEngine;
    kvSel.onchange = saveEngine;
    engRow.append(engTxt, engSel);
    box.append(ctxRow, engRow, kvRow, budRow, h("div", "sec-title", "Sampling"), h("div", "hint", "Sent with every request from Pi. Leave a box empty to use the model's own default."));
    const inputs = {};
    const grid = h("div", "ms-grid");
    for (const [k, label, desc] of SAMPLING_FIELDS) {
      const row = h("label", "ms-row");
      const inp = h("input"); inp.type = "number"; inp.step = "any"; inp.placeholder = "default"; inp.value = cur.sampling?.[k] ?? "";
      inputs[k] = inp;
      const txt = h("div"); txt.append(h("b", null, label), h("div", "hint", desc));
      row.append(txt, inp);
      grid.append(row);
    }
    // Paste from the model card
    const paste = h("textarea", "ms-paste"); paste.rows = 4; paste.placeholder = "Paste the model card's settings here (a table is fine) — the values above fill in by themselves.";
    const notes = h("div", "ms-notes");
    paste.oninput = () => {
      const { values, unsupported, budget } = parseModelCard(paste.value);
      for (const [k, v] of Object.entries(values)) inputs[k].value = v;
      if (budget != null) bud.value = budget;
      notes.replaceChildren(...(Object.keys(values).length ? [h("div", "hint ok", `Filled in: ${Object.entries(values).map(([k, v]) => `${k} ${v}`).join(", ")}`)] : []),
        ...unsupported.map((u) => h("div", "hint warn", u)));
    };
    const acts = h("div", "actions");
    const reset = h("button", "btn", "Use defaults"), no = h("button", "btn", "Cancel"), ok = h("button", "primary-btn", "Save");
    reset.onclick = () => { for (const i of Object.values(inputs)) i.value = ""; };
    no.onclick = () => close(null);
    ok.onclick = async () => {
      const sampling = Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value === "" ? undefined : +i.value]));
      const r = await safe(call, "modelSettingsSet", { id: n.id, model, sampling });
      if (r) { toast(Object.keys(r.sampling).length ? `Saved — ${model} now uses ${Object.entries(r.sampling).map(([k, v]) => `${k} ${v}`).join(", ")}.` : `${model} uses its own defaults again.`, "info"); close(true); }
    };
    acts.append(reset, no, ok);
    box.append(grid, h("div", "sec-title", "Paste from model card"), paste, notes, acts);
  });
}

// Which GGUF size suits a computer: fits on the GPU with room for the conversation → best quality that does.
const QUANT_NOTES = [
  [/^(F32|F16|BF16)$/, 16, "Full precision — huge, no real benefit for chatting"],
  [/^Q8/, 8, "Near-perfect quality"],
  [/^Q6/, 6, "Excellent — hard to tell from full quality"],
  [/^Q5/, 5, "Very good quality"],
  [/^(Q4|IQ4)/, 4, "Good — the usual sweet spot"],
  [/^(Q3|IQ3)/, 3, "Noticeably weaker"],
  [/^(Q2|IQ2|IQ1)/, 2, "Rough — only if nothing else fits"],
];
function planQuants(n, entries) {
  const GB = 1e9;
  const vram = (n.info?.gpus || []).reduce((a, g) => a + (g.memTotal || 0), 0);
  const ram = n.info?.memTotal || 0;
  const items = entries.map((e) => {
    const name = pbase(e.key).replace(/\.gguf$/i, "");
    const qm = name.match(/(?:^|[-_.])((?:IQ\d_[A-Z]+|Q\d_K(?:_[A-Z]+)?|Q\d_\d|BF16|F16|F32))(?:$|[-_.])/i);
    const quant = qm ? qm[1].toUpperCase() : null;
    const note = quant && QUANT_NOTES.find(([re]) => re.test(quant));
    const addon = !quant && /mtp|draft|eagle|medusa|proj/i.test(name) && e.size < 3 * GB;
    const need = e.size + 1.2 * GB + 0.08 * e.size; // the model + room for the conversation (context) + overhead
    const fit = addon ? "addon" : vram && need <= vram * 0.97 ? "gpu" : need <= vram + ram * 0.6 ? "split" : "no";
    const why = addon ? "Add-on file (speeds up or extends the model) — not a model by itself"
      : `${note ? note[2] : "Unknown size type"} · ${fit === "gpu" ? `fits on the GPU (${bytes(Math.max(0, vram - need))} to spare)` : fit === "split" ? "too big for the GPU — part runs on the CPU, much slower" : "too big for this computer"}`;
    return { ...e, label: quant || name, quant, bits: note ? note[1] : 0, fit, why, need };
  }).sort((a, b) => (a.fit === "addon") - (b.fit === "addon") || b.size - a.size);
  // Best: the highest quality (≤ 8-bit) that fits entirely on the GPU; else the smallest decent one that runs at all.
  const models = items.filter((i) => i.fit !== "addon");
  const onGpu = models.filter((i) => i.fit === "gpu" && i.bits <= 8 && i.bits >= 3);
  const best = onGpu[0] || models.filter((i) => i.fit === "split" && i.bits >= 3).sort((a, b) => a.size - b.size)[0] || null;
  if (best) best.best = true;
  const gpuName = (n.info?.gpus || []).map((g) => g.name.replace(/^NVIDIA (GeForce )?/, "")).join(" + ") || "no GPU found";
  const summary = h("div", "hf-plan");
  summary.append(h("div", "hf-hw", `${n.name}: ${gpuName}${vram ? ` · ${bytes(vram)} VRAM` : ""} · ${bytes(ram)} RAM`));
  summary.append(h("div", "hf-rec", best
    ? best.fit === "gpu"
      ? `Best for it: ${best.label} (${bytes(best.size)}) — the highest quality that fits fully on the GPU, so it's fast.`
      : `Nothing fits fully on the GPU. ${best.label} (${bytes(best.size)}) works but runs partly on the CPU, so it's slow — a smaller model may suit better.`
    : models.length ? "None of these sizes will run well on this computer — try a smaller model." : "No model files found in this repository."));
  return { items, summary, best };
}

async function updateOllama(n, after) {
  if (!(await confirmModal(`Update Ollama on ${n.name}?`, "Uses Ollama's official installer. Your models and settings stay. Models unload while it restarts."))) return;
  const t = toastProgress(`Updating Ollama on ${n.name}…`);
  const r = await call("node", { id: n.id, method: "POST", path: "/models/update" }).catch((e) => ({ error: e.message }));
  t.close();
  if (r.error) return toast(r.error, "error");
  if (r.ok) { toast(`Ollama on ${n.name} is now ${r.version}.`, "info"); return after && after(); }
  await modal((box, close) => {
    box.append(h("h3", null, "One step needs your password"), h("p", null, `Updating Ollama needs sudo on ${n.name}. Run this there:`));
    const pre = h("pre", "ap-code", r.command);
    const a = h("div", "actions");
    const cp = h("button", "btn", "Copy command"); cp.onclick = () => { navigator.clipboard.writeText(r.command); cp.textContent = "Copied"; };
    const ok = h("button", "primary-btn", "Done"); ok.onclick = () => close(true);
    a.append(cp, ok); box.append(pre, a);
  });
  after && after();
}
async function modelTooNew(n, model, arch) {
  const ok = await confirmModal(`${model} needs a newer Ollama`, `This model uses the “${arch || "new"}” architecture, which the Ollama on ${n.name} doesn't know yet. Updating Ollama fixes it. Update now?`);
  if (ok) updateOllama(n);
}
