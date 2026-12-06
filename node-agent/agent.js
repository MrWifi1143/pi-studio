#!/usr/bin/env node
// Pi Studio PC agent: lets a Pi Studio hub browse this computer's files and manage its Ollama models.
// No dependencies (Node 18+).
//   node agent.js            run
//   node agent.js pair       print a pairing code (from the running agent)
//   node agent.js install    install + start as a systemd user service (pi-node)
//   node agent.js uninstall  remove the service
"use strict";
const http = require("http");
const https = require("https");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const net = require("net");
const { spawn, execFile } = require("child_process");

const VERSION = "1.0.0";
const CONF_DIR = process.env.PI_NODE_DIR || path.join(os.homedir(), ".config", "pi-node");
const CONF = path.join(CONF_DIR, "config.json");
const CTL_LONG = path.join(CONF_DIR, "control.sock");
// Unix socket paths are limited to ~108 bytes; fall back to a short one in /tmp.
const CTL = CTL_LONG.length < 100 ? CTL_LONG : path.join(os.tmpdir(), `pi-node-${require("crypto").createHash("sha256").update(CONF_DIR).digest("hex").slice(0, 10)}.sock`);
const OLLAMA = (process.env.OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/$/, "");
const sha = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");

let cfg = { name: os.hostname(), port: 8766, bind: "0.0.0.0", tokens: [] };
function loadCfg() { try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(CONF, "utf8")) }; } catch {} }
function saveCfg() {
  fs.mkdirSync(CONF_DIR, { recursive: true });
  fs.writeFileSync(CONF + ".tmp", JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(CONF + ".tmp", CONF);
}

// ------------------------------------------------------------------ CLI
const cmd = process.argv[2];
if (cmd === "pair") {
  const c = net.connect(CTL, () => c.write("pair"));
  c.on("data", (d) => process.stdout.write(d));
  c.on("end", () => process.exit(0));
  c.on("error", () => { console.error("The agent isn't running. Start it with: node agent.js   (or: systemctl --user start pi-node)"); process.exit(1); });
  return;
}
if (cmd === "install" || cmd === "uninstall") {
  const unitDir = path.join(os.homedir(), ".config", "systemd", "user");
  const unit = path.join(unitDir, "pi-node.service");
  const sc = (...a) => new Promise((r) => execFile("systemctl", ["--user", ...a], (e, o, er) => r({ ok: !e, out: (o || "") + (er || "") })));
  (async () => {
    if (cmd === "uninstall") {
      await sc("disable", "--now", "pi-node");
      try { fs.unlinkSync(unit); } catch {}
      await sc("daemon-reload");
      console.log("Removed the pi-node service.");
      return;
    }
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(unit, `[Unit]
Description=Pi Studio PC agent (files + models)
After=network-online.target

[Service]
ExecStart=${process.execPath} ${path.resolve(__filename)}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`);
    await sc("daemon-reload");
    const r = await sc("enable", "--now", "pi-node");
    if (!r.ok) { console.error(r.out); process.exit(1); }
    console.log("Installed and started the pi-node service (systemctl --user status pi-node).");
    execFile("loginctl", ["show-user", os.userInfo().username, "-p", "Linger"], (e, o) => {
      if (!/yes/.test(o || "")) console.log(`To keep it running when you're logged out (servers): sudo loginctl enable-linger ${os.userInfo().username}`);
      console.log("Get a pairing code with: node agent.js pair");
    });
  })();
  return;
}

// ------------------------------------------------------------------ helpers
const expand = (p) => { p = String(p || "~"); if (p === "~" || p.startsWith("~/")) p = path.join(os.homedir(), p.slice(1)); return path.resolve(p); };
const run = (bin, args, opts = {}) => new Promise((resolve) => execFile(bin, args, { timeout: opts.timeout || 8000, maxBuffer: 8 << 20 }, (e, out, err) => resolve({ ok: !e, out: out || "", err: (err || (e && e.message) || "") })));
function send(res, code, body) { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); }
function readBody(req, limit = 4 << 20) {
  return new Promise((resolve, reject) => {
    let d = "", n = 0;
    req.on("data", (c) => { n += c.length; if (n > limit) { reject(new Error("body too large")); req.destroy(); } else d += c; });
    req.on("end", () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}
const MIME = { txt: "text/plain", md: "text/markdown", json: "application/json", js: "text/javascript", html: "text/html", css: "text/css", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", avif: "image/avif", mp4: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", mov: "video/quicktime", mp3: "audio/mpeg", flac: "audio/flac", ogg: "audio/ogg", wav: "audio/wav", m4a: "audio/mp4", pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", apk: "application/vnd.android.package-archive" };
const mimeOf = (p) => MIME[path.extname(p).slice(1).toLowerCase()] || "application/octet-stream";
function disposition(name, inline) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// ------------------------------------------------------------------ system info
// Is a command installed for this user (checked in the usual places, no shell needed)?
const hasCmd = (name) => [path.join(os.homedir(), ".local", "bin"), "/usr/local/bin", "/usr/bin", path.join(os.homedir(), ".npm-global", "bin"), ...(process.env.PATH || "").split(":")].some((d) => d && fs.existsSync(path.join(d, name)));
async function sysinfo() {
  let distro = os.type();
  try { distro = (fs.readFileSync("/etc/os-release", "utf8").match(/^PRETTY_NAME="?([^"\n]*)/m) || [])[1] || distro; } catch {}
  const df = await run("df", ["-kPT", "-x", "tmpfs", "-x", "devtmpfs", "-x", "squashfs", "-x", "overlay", "-x", "efivarfs"]);
  const disks = df.out.split("\n").slice(1).filter(Boolean).map((l) => l.split(/\s+/)).filter((c) => c.length >= 7 && !c[6].startsWith("/boot") && !c[6].startsWith("/snap") && !c[6].startsWith("/var/lib/docker"))
    .map((c) => ({ fs: c[1], total: +c[2] * 1024, used: +c[3] * 1024, mount: c.slice(6).join(" ") }));
  const gpus = [];
  const nv = await run("nvidia-smi", ["--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw", "--format=csv,noheader,nounits"], { timeout: 4000 });
  if (nv.ok) for (const l of nv.out.trim().split("\n").filter(Boolean)) {
    const [name, util, used, total, temp, power] = l.split(",").map((s) => s.trim());
    gpus.push({ name, util: +util, memUsed: +used * 1048576, memTotal: +total * 1048576, temp: +temp, power: parseFloat(power) || null });
  }
  return {
    name: cfg.name, hostname: os.hostname(), user: os.userInfo().username, home: os.homedir(), distro, kernel: os.release(), arch: os.arch(),
    uptime: os.uptime(), load: os.loadavg(), cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, memTotal: os.totalmem(), memFree: os.freemem(),
    disks, gpus, version: VERSION,
    agents: { claude: hasCmd("claude"), gemini: hasCmd("gemini"), agy: hasCmd("agy") }, // coding agents Pi Studio can host here
  };
}

// ------------------------------------------------------------------ files
async function entryInfo(dir, name) {
  const full = path.join(dir, name);
  try {
    const l = await fsp.lstat(full);
    let type = l.isDirectory() ? "dir" : l.isFile() ? "file" : l.isSymbolicLink() ? "link" : "other";
    let size = l.size, target;
    if (type === "link") {
      try { target = await fsp.readlink(full); const s = await fsp.stat(full); type = s.isDirectory() ? "dir" : "file"; size = s.size; } catch { type = "link"; }
    }
    return { name, type, size, mtime: l.mtimeMs, mode: l.mode & 0o777, link: l.isSymbolicLink() || undefined, target };
  } catch (e) { return { name, type: "other", error: e.code }; }
}
async function list(p, hidden) {
  const dir = expand(p);
  const names = (await fsp.readdir(dir)).filter((n) => hidden || !n.startsWith("."));
  const out = [];
  for (let i = 0; i < names.length; i += 64) out.push(...(await Promise.all(names.slice(i, i + 64).map((n) => entryInfo(dir, n)))));
  return { path: dir, parent: path.dirname(dir) !== dir ? path.dirname(dir) : null, entries: out };
}
async function roots() {
  const out = [{ label: "Home", path: os.homedir() }, { label: "Computer", path: "/" }];
  try {
    const seen = new Set(["/", os.homedir()]);
    for (const l of fs.readFileSync("/proc/mounts", "utf8").split("\n")) {
      const [, mnt, type] = l.split(" ");
      if (!mnt || !/^(ext[234]|btrfs|xfs|zfs|ntfs3?|fuseblk|vfat|exfat|f2fs|nfs4?|cifs)$/.test(type)) continue;
      const m = mnt.replace(/\\040/g, " ");
      if (seen.has(m) || /^\/(boot|snap|var\/lib|run\/(docker|user\/\d+\/doc))/.test(m)) continue;
      seen.add(m);
      out.push({ label: path.basename(m) || m, path: m });
    }
  } catch {}
  for (const d of ["Desktop", "Documents", "Downloads", "Pictures", "Videos", "Music"]) {
    const p = path.join(os.homedir(), d);
    if (fs.existsSync(p)) out.push({ label: d, path: p, kind: "folder" });
  }
  return out;
}
async function search(p, q, limit = 300) {
  const root = expand(p), needle = String(q || "").toLowerCase();
  const results = [];
  const queue = [root];
  const deadline = Date.now() + 6000;
  let visited = 0;
  while (queue.length && results.length < limit && Date.now() < deadline && visited < 200000) {
    const dir = queue.shift();
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      visited++;
      if (e.name.startsWith(".") && !needle.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.name.toLowerCase().includes(needle)) results.push({ path: full, name: e.name, type: e.isDirectory() ? "dir" : "file" });
      if (e.isDirectory() && !["node_modules", "proc", "sys", "dev"].includes(e.name)) queue.push(full);
      if (results.length >= limit) break;
    }
  }
  return { results, truncated: queue.length > 0 };
}
async function trash(p) {
  // freedesktop.org trash in the home folder; falls back to `gio trash` for other drives.
  const full = expand(p);
  const tdir = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "Trash");
  await fsp.mkdir(path.join(tdir, "files"), { recursive: true });
  await fsp.mkdir(path.join(tdir, "info"), { recursive: true });
  let name = path.basename(full), n = 1;
  while (fs.existsSync(path.join(tdir, "files", name))) name = `${path.basename(full)}.${n++}`;
  try {
    await fsp.rename(full, path.join(tdir, "files", name));
    await fsp.writeFile(path.join(tdir, "info", name + ".trashinfo"), `[Trash Info]\nPath=${encodeURI(full)}\nDeletionDate=${new Date().toISOString().slice(0, 19)}\n`);
  } catch (e) {
    if (e.code !== "EXDEV") throw e;
    const g = await run("gio", ["trash", full]);
    if (!g.ok) throw new Error("Can't move that to the trash (it's on another drive). Delete it permanently instead.");
  }
}
function streamFile(req, res, p, inline) {
  const full = expand(p);
  fs.stat(full, (err, st) => {
    if (err) return send(res, 404, { error: err.code });
    if (st.isDirectory()) return send(res, 400, { error: "That's a folder; use /fs/archive" });
    const headers = { "content-type": mimeOf(full), "accept-ranges": "bytes", "content-disposition": disposition(path.basename(full), inline), "last-modified": st.mtime.toUTCString() };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (range && st.size) {
      let start = range[1] ? +range[1] : st.size - +range[2], end = range[1] && range[2] ? +range[2] : st.size - 1;
      if (!range[1]) end = st.size - 1;
      if (start > end || start >= st.size) { res.writeHead(416, { "content-range": `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${st.size}`, "content-length": end - start + 1 });
      return fs.createReadStream(full, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, "content-length": st.size });
    fs.createReadStream(full).pipe(res);
  });
}
function streamArchive(res, p) {
  const full = expand(p);
  res.writeHead(200, { "content-type": "application/gzip", "content-disposition": disposition(path.basename(full) + ".tar.gz") });
  const t = spawn("tar", ["-czf", "-", "-C", path.dirname(full), path.basename(full)]);
  t.stdout.pipe(res);
  res.on("close", () => t.kill());
}
async function receiveFile(req, res, p, overwrite) {
  const full = expand(p);
  if (!overwrite && fs.existsSync(full)) return send(res, 409, { error: "A file with that name already exists." });
  await fsp.mkdir(path.dirname(full), { recursive: true });
  const tmp = `${full}.part-${crypto.randomBytes(3).toString("hex")}`;
  const ws = fs.createWriteStream(tmp);
  req.pipe(ws);
  ws.on("finish", async () => { try { await fsp.rename(tmp, full); send(res, 200, { ok: true, path: full }); } catch (e) { send(res, 500, { error: e.message }); } });
  ws.on("error", (e) => { fsp.rm(tmp, { force: true }); send(res, 500, { error: e.message }); });
  req.on("aborted", () => { ws.destroy(); fsp.rm(tmp, { force: true }); });
}
function extractInto(req, res, dir) {
  const t = spawn("tar", ["-xzf", "-", "-C", expand(dir)]);
  let err = "";
  t.stderr.on("data", (d) => (err += d));
  req.pipe(t.stdin);
  t.on("close", (code) => (code === 0 ? send(res, 200, { ok: true }) : send(res, 500, { error: err.trim() || `tar exited ${code}` })));
}

// ------------------------------------------------------------------ ollama
async function ollama(p, body, timeout = 15000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeout);
  try {
    const r = await fetch(OLLAMA + p, { method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined, signal: ac.signal, headers: body ? { "content-type": "application/json" } : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `Ollama answered ${r.status}`);
    return j;
  } finally { clearTimeout(t); }
}
async function ollamaService() {
  const u = await run("systemctl", ["--user", "is-active", "ollama"]);
  if (u.out.trim() === "active" || (await run("systemctl", ["--user", "cat", "ollama"])).ok) return { scope: "user", active: u.out.trim() === "active" };
  const s = await run("systemctl", ["is-active", "ollama"]);
  return { scope: "system", active: s.out.trim() === "active", exists: !/could not be found/i.test(s.err) && s.out.trim() !== "" };
}
let latestOllama = { at: 0, v: null };
async function ollamaLatest() {
  if (Date.now() - latestOllama.at < 6 * 3600e3) return latestOllama.v;
  try { const r = await fetch("https://api.github.com/repos/ollama/ollama/releases/latest", { signal: AbortSignal.timeout(5000) }); latestOllama = { at: Date.now(), v: (await r.json()).tag_name?.replace(/^v/, "") || null }; } catch { latestOllama.at = Date.now(); }
  return latestOllama.v;
}
async function ollamaUpdate() {
  // Ollama's official installer; keeps models and settings (drop-in files).
  const script = "curl -fsSL https://ollama.com/install.sh | sh";
  const r = await run("sudo", ["-n", "sh", "-c", script], { timeout: 30 * 60e3 });
  if (!r.ok) return { ok: false, needsSudo: true, command: script };
  return { ok: true, ...(await ollamaStatus()) };
}
async function ollamaStatus() {
  const svc = await ollamaService();
  try {
    const [v, tags, ps] = await Promise.all([ollama("/api/version", null, 3000), ollama("/api/tags", null, 5000), ollama("/api/ps", null, 5000)]);
    const unalias = (m) => (isCtxAlias(m.name) ? { ...m, name: (m.name || "").replace(ALIAS_RE, ""), model: (m.model || "").replace(ALIAS_RE, ""), ctx: +((m.name.match(/-pictx(\d+)k/) || [])[1] || 0) * 1024 } : m);
    return { reachable: true, version: v.version, latest: await ollamaLatest(), models: (tags.models || []).filter((m) => !isCtxAlias(m.name)).map((m) => ({ ...m, ctxProfile: cfg.ctxProfiles?.[m.name] || null, engine: engineOf(m.name), llamaBudget: cfg.llamaBudget?.[m.name] ?? null, llamaKv: cfg.llamaKv?.[m.name] || "q8_0" })), running: [...(ps.models || []).map(unalias), ...(llama.model ? [{ name: llama.model, model: llama.model, engine: llama.rpc ? "llama-pool" : "llama", context_length: llama.ctx, size: 0, size_vram: 0 }] : [])], service: svc, llamaAvailable: !!llamaBin(), poolAvailable: await poolUp(cfg.llamaRpc || RPC_DEFAULT) };
  } catch (e) { return { reachable: false, error: e.message, models: [], running: [], service: svc }; }
}
async function ollamaControl(action) {
  if (!["start", "stop", "restart"].includes(action)) throw new Error("bad action");
  const svc = await ollamaService();
  const r = svc.scope === "user" ? await run("systemctl", ["--user", action, "ollama"], { timeout: 30000 }) : await run("sudo", ["-n", "systemctl", action, "ollama"], { timeout: 30000 });
  if (!r.ok) {
    if (svc.scope === "system" && /password|sudo/i.test(r.err)) throw new Error(`Starting/stopping the system Ollama service needs permission. On this PC run once:\necho "${os.userInfo().username} ALL=(root) NOPASSWD: /usr/bin/systemctl start ollama, /usr/bin/systemctl stop ollama, /usr/bin/systemctl restart ollama" | sudo tee /etc/sudoers.d/pi-node-ollama`);
    throw new Error(r.err.trim() || `systemctl ${action} failed`);
  }
  return ollamaStatus();
}
// Where Ollama keeps models, and moving that somewhere else (e.g. a bigger drive).
async function ollamaStorage() {
  const svc = await ollamaService();
  const env = (await run("systemctl", [...(svc.scope === "user" ? ["--user"] : []), "show", "ollama", "-p", "Environment", "--value"])).out;
  let dir = (env.match(/OLLAMA_MODELS=("[^"]+"|\S+)/) || [])[1]?.replace(/"/g, "");
  let owner = os.userInfo().username;
  if (!dir) {
    if (svc.scope === "system") {
      const pw = (await run("getent", ["passwd", "ollama"])).out.split(":");
      owner = "ollama";
      dir = pw[5] ? path.join(pw[5].trim(), ".ollama", "models") : "/usr/share/ollama/.ollama/models";
    } else dir = path.join(os.homedir(), ".ollama", "models");
  } else if (svc.scope === "system") owner = "ollama";
  let free = null, total = null;
  // The folder may belong to the ollama user; measure the drive from the nearest folder we can read.
  for (let d = dir; d && d !== path.dirname(d); d = path.dirname(d)) {
    try { const st = await fsp.statfs(d); free = st.bavail * st.bsize; total = st.blocks * st.bsize; break; } catch {}
  }
  return { dir, owner, scope: svc.scope, free, total };
}
async function setOllamaStorage({ dir, move }) {
  const target = expand(dir);
  const cur = await ollamaStorage();
  // Quote once, for a shell. The script never contains single quotes; paths go in as $1 / $2.
  const q = (x) => "'" + String(x).split("'").join("'\"'\"'") + "'";
  if (cur.scope === "system") {
    const script = [
      'mkdir -p "$1"',
      ...(move && fs.existsSync(cur.dir) ? ['systemctl stop ollama', 'cp -a "$2"/. "$1"/'] : []),
      'chown -R ollama:ollama "$1"',
      'mkdir -p /etc/systemd/system/ollama.service.d',
      'printf "[Service]\\nEnvironment=\\"OLLAMA_MODELS=%s\\"\\n" "$1" > /etc/systemd/system/ollama.service.d/models-dir.conf',
      'systemctl daemon-reload',
      'systemctl restart ollama',
    ].join(" && ");
    const r = await run("sudo", ["-n", "sh", "-c", script, "sh", target, cur.dir], { timeout: 60 * 60e3 });
    if (!r.ok) return { ok: false, needsSudo: true, command: `sudo sh -c ${q(script)} sh ${q(target)} ${q(cur.dir)}`, note: move ? `After it works, you can delete the old copy in ${cur.dir}.` : null };
    return { ok: true, ...(await ollamaStorage()) };
  }
  // user service: no sudo needed
  await fsp.mkdir(target, { recursive: true });
  if (move && fs.existsSync(cur.dir)) { await run("systemctl", ["--user", "stop", "ollama"]); await fsp.cp(cur.dir, target, { recursive: true }); }
  const dropin = path.join(os.homedir(), ".config", "systemd", "user", "ollama.service.d");
  await fsp.mkdir(dropin, { recursive: true });
  await fsp.writeFile(path.join(dropin, "models-dir.conf"), `[Service]\nEnvironment="OLLAMA_MODELS=${target}"\n`);
  await run("systemctl", ["--user", "daemon-reload"]);
  await run("systemctl", ["--user", "restart", "ollama"]);
  return { ok: true, ...(await ollamaStorage()) };
}
// Hugging Face GGUF search and downloads to any folder.
async function hfSearch(qs) {
  const r = await fetch(`https://huggingface.co/api/models?search=${encodeURIComponent(qs)}&filter=gguf&sort=downloads&direction=-1&limit=25`);
  const j = await r.json();
  return (j || []).map((m) => ({ repo: m.id, downloads: m.downloads, likes: m.likes, updated: m.lastModified }));
}
async function hfFiles(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("bad repo");
  const r = await fetch(`https://huggingface.co/api/models/${repo}/tree/main?recursive=1`);
  if (!r.ok) throw new Error(`Hugging Face answered ${r.status}`);
  const j = await r.json();
  return j.filter((f) => f.type === "file" && /\.gguf$/i.test(f.path) && !/mmproj/i.test(f.path)).map((f) => ({ path: f.path, size: f.lfs?.size || f.size }));
}
// Hugging Face downloads run as background jobs on this PC: they keep going whatever the app does,
// resume from a partial file, and the app can list them (GET /models/jobs) to show progress again.
const hfJobs = new Map(); // dest path -> job
async function writableDir(dir, create = true) {
  try {
    if (create) await fsp.mkdir(dir, { recursive: true });
    let d = dir; while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d); // would be created inside d
    await fsp.access(d, fs.constants.W_OK);
    return true;
  } catch { return false; }
}
async function suggestDownloadDir(near) {
  for (const d of [near && path.join(path.dirname(near), "GGUF"), path.join(os.homedir(), "models")].filter(Boolean)) if (await writableDir(d, false)) return d;
  return null;
}
// Downloads use Node's https module: on this kind of setup it reaches full line speed (~40 MB/s), where fetch()
// crawled at ~1 MB/s. One connection writing straight through is also what a hard drive likes best.
function httpsGet(url, headers = {}, hops = 0) {
  return new Promise((ok, no) => {
    const req = https.get(url, { headers: { "user-agent": "pi-studio", ...headers } }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && hops < 8) { r.resume(); return ok(httpsGet(new URL(r.headers.location, url).href, headers, hops + 1)); }
      ok(r);
    });
    req.on("error", no);
    req.setTimeout(60000, () => req.destroy(new Error("The download stalled (no data for a minute).")));
  });
}
async function startHf({ repo, file, dir }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || "") || !file || file.includes("..")) throw new Error("bad request");
  const target = expand(dir);
  if (!(await writableDir(target))) {
    const alt = await suggestDownloadDir(target);
    throw Object.assign(new Error(`Can't save to ${target} — this PC's user isn't allowed to write there (it belongs to another user, like Ollama's).${alt ? ` Pick a folder you own — for example ${alt}` : ""}`), { status: 403 });
  }
  const m = file.match(/^(.*-)(\d{5})-of-(\d{5})\.gguf$/i); // split models need every part
  const files = m ? Array.from({ length: +m[3] }, (_, i) => `${m[1]}${String(i + 1).padStart(5, "0")}-of-${m[3]}.gguf`) : [file];
  const dest0 = path.join(target, path.basename(files[0]));
  const running = hfJobs.get(dest0);
  if (running && !running.finished) return running;
  const job = { id: crypto.randomBytes(4).toString("hex"), repo, file, dir: target, path: dest0, status: "starting", completed: 0, total: 0, part: 0, parts: files.length, started: Date.now(), finished: false, error: null };
  hfJobs.set(dest0, job);
  (async () => {
    try {
      let before = 0; // bytes of finished parts
      for (const [i, f] of files.entries()) {
        job.part = i + 1;
        const dest = path.join(target, path.basename(f)), tmp = dest + ".part";
        if (fs.existsSync(dest)) { before += (await fsp.stat(dest)).size; continue; }
        // Leftovers from an older download method.
        for (const x of await fsp.readdir(target).catch(() => [])) if (x.startsWith(path.basename(tmp) + ".")) await fsp.unlink(path.join(target, x)).catch(() => {});
        const url = `https://huggingface.co/${repo}/resolve/main/${f.split("/").map(encodeURIComponent).join("/")}`;
        let done = fs.existsSync(tmp) ? (await fsp.stat(tmp)).size : 0, size = 0, tries = 0;
        for (;;) {
          try {
            const r = await httpsGet(url, done ? { Range: `bytes=${done}-` } : {});
            if (r.statusCode === 416) { // "nothing after that point": complete only if the sizes agree
              const full = +String(r.headers["content-range"] || "").split("/")[1];
              r.resume();
              if (full && full === done) break;
              await fsp.unlink(tmp).catch(() => {}); done = 0;
              throw new Error("partial file didn't match — starting over");
            }
            if (r.statusCode !== 200 && r.statusCode !== 206) { r.resume(); throw Object.assign(new Error(`Hugging Face said ${r.statusCode} for ${f}`), { fatal: r.statusCode < 500 && r.statusCode !== 429 }); }
            if (r.statusCode === 200) done = 0; // server ignored the range: start over
            size = done + (+r.headers["content-length"] || 0);
            if (files.length === 1) job.total = size; else if (!job.total) job.total = size * files.length;
            job.status = `downloading ${path.basename(f)}${done ? " (resumed)" : ""}`;
            const ws = fs.createWriteStream(tmp, { flags: done ? "a" : "w" });
            try {
              await new Promise((ok, no) => {
                r.on("data", (c) => { done += c.length; job.completed = before + done; });
                r.on("error", no); r.on("aborted", () => no(new Error("connection dropped")));
                ws.on("error", no); ws.on("finish", ok);
                r.pipe(ws);
              });
            } catch (e) {
              r.destroy();
              await new Promise((ok) => { ws.once("close", ok); ws.end(); }); // flush what we have before resuming
              throw e;
            }
            if (!size || done >= size) break;
            throw new Error("connection dropped");
          } catch (e) {
            if (e.fatal || e.code === "EACCES" || e.code === "ENOSPC" || ++tries > 12) throw e;
            job.status = `reconnecting (${e.message})…`;
            await new Promise((ok) => setTimeout(ok, Math.min(30000, 2000 * tries)));
            done = fs.existsSync(tmp) ? (await fsp.stat(tmp)).size : 0;
          }
        }
        await fsp.rename(tmp, dest);
        before += done;
      }
      job.completed = job.total = Math.max(job.total, before);
      job.status = "success";
    } catch (e) {
      job.error = e.code === "EACCES" ? `Not allowed to write to ${target}.` : e.code === "ENOSPC" ? "The drive is full." : e.message;
      job.status = "failed";
    } finally { job.finished = Date.now(); }
  })();
  return job;
}
// The old streaming endpoint: progress lines for one job. Leaving the page no longer stops the download.
async function hfDownload(res, b) {
  const job = await startHf(b);
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  let open = true; res.on("close", () => (open = false));
  while (open) {
    if (job.finished) { res.end(JSON.stringify(job.error ? { error: job.error } : { status: "success", path: job.path }) + "\n"); return; }
    res.write(JSON.stringify({ status: job.status, completed: job.completed, total: job.total }) + "\n");
    await new Promise((ok) => setTimeout(ok, 700));
  }
}
const listJobs = () => [...hfJobs.values()].filter((j) => !j.finished || Date.now() - j.finished < 15 * 60e3).map(({ id, repo, file, dir, path: p, status, completed, total, part, parts, started, finished, error }) => ({ id, kind: "hf", repo, file, dir, path: p, status, completed, total, part, parts, started, finished, error }));

// Find .gguf model files on this PC (Ollama doesn't see raw GGUFs until they're imported).
function suggestName(full) {
  const file = path.basename(full).replace(/(-\d{5}-of-\d{5})?\.gguf$/i, "");
  const folder = path.basename(path.dirname(full)).replace(/[-_]?gguf$/i, "");
  const quant = (file.match(/(?:^|[-_.])((?:UD-)?(?:I?Q\d[\w]*|F16|BF16|F32|MXFP4))$/i) || [])[1];
  let base = folder && !/^(models?|llmodels|gguf|downloads?)$/i.test(folder) ? folder : file.replace(quant ? new RegExp(`[-_.]?${quant}$`, "i") : /$^/, "");
  base = base.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return quant ? `${base}:${quant.toLowerCase().replace(/^ud-/, "")}` : base;
}
async function modelFiles() {
  const st = await ollamaStorage();
  const home = os.homedir();
  // Only model folders (not whole drives), and a time budget so the app never waits long.
  const roots = [...new Set([st.dir, path.join(home, ".lmstudio", "models"), path.join(home, ".cache", "lm-studio", "models"), path.join(home, "models"), path.join(home, "Models"), path.join(home, "Downloads"), ...(cfg.modelDirs || [])])].filter((d) => fs.existsSync(d));
  const deadline = Date.now() + 6000;
  const found = new Map();
  const walk = async (dir, depth, maxDepth) => {
    if (depth > maxDepth || Date.now() > deadline) return;
    let ents; try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith(".") && depth > 0) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!["blobs", "manifests", "node_modules", ".git"].includes(e.name)) await walk(full, depth + 1, maxDepth); continue; }
      if (!/\.gguf$/i.test(e.name) || /mmproj/i.test(e.name)) continue;
      const split = e.name.match(/-(\d{5})-of-(\d{5})\.gguf$/i);
      if (split && split[1] !== "00001") continue;
      if (found.has(full)) continue;
      let size = 0; try { size = (await fsp.stat(full)).size; } catch {}
      if (size < 50e6) continue;
      const mmproj = (await fsp.readdir(dir).catch(() => [])).find((n) => /mmproj.*\.gguf$/i.test(n));
      found.set(full, { path: full, size, parts: split ? +split[2] : 1, mmproj: mmproj ? path.join(dir, mmproj) : null, suggested: suggestName(full), imported: (cfg.imported || {})[full] || null });
    }
  };
  for (const r of roots) await walk(r, 0, /Downloads$/.test(r) ? 2 : 5);
  return { roots, files: [...found.values()].sort((a, b) => a.path.localeCompare(b.path)) };
}

// Add a GGUF file that's already on this PC to Ollama, with real progress:
// 1) hash the file, 2) copy it into Ollama's blob store, 3) create the model.
const importing = new Set();
async function ollamaImport(res, { file, name }) {
  const full = expand(file);
  if (!fs.existsSync(full)) throw Object.assign(new Error("File not found"), { code: "ENOENT" });
  if (importing.has(full)) throw new Error("That file is already being added to Ollama — watch the progress bar.");
  const safeName = String(name || suggestName(full)).toLowerCase().replace(/[^a-z0-9._:-]+/g, "-").slice(0, 80);
  const size = (await fsp.stat(full)).size;
  importing.add(full);
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  let closed = false;
  res.on("close", () => { closed = true; });
  let last = 0;
  // Overall progress: reading 0–45%, copying 45–97%, creating 97–100%.
  const tell = (status, overall, force) => {
    if (!force && Date.now() - last < 400) return;
    last = Date.now();
    if (!closed) res.write(JSON.stringify({ status, completed: Math.round(overall * 1000), total: 1000, pct: true }) + "\n");
  };
  try {
    const hash = crypto.createHash("sha256");
    let done = 0;
    for await (const chunk of fs.createReadStream(full, { highWaterMark: 8 << 20 })) {
      hash.update(chunk); done += chunk.length;
      tell(`Step 1 of 3 · reading the file (${Math.round((done / size) * 100)}%)`, (done / size) * 0.45);
    }
    const digest = "sha256:" + hash.digest("hex");
    const have = await fetch(`${OLLAMA}/api/blobs/${digest}`, { method: "HEAD" }).then((r) => r.ok).catch(() => false);
    if (!have) {
      await new Promise((resolve, reject) => {
        const u = new URL(`${OLLAMA}/api/blobs/${digest}`);
        const up = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "content-length": size, "content-type": "application/octet-stream" } }, (r) => {
          let d = ""; r.on("data", (c) => (d += c));
          r.on("end", () => (r.statusCode < 300 ? resolve() : reject(new Error(`Ollama refused the file (${r.statusCode}) ${d}`))));
        });
        up.on("error", reject);
        let sent = 0;
        const rs = fs.createReadStream(full, { highWaterMark: 8 << 20 });
        rs.on("data", (c) => { sent += c.length; tell(`Step 2 of 3 · copying into Ollama (${Math.round((sent / size) * 100)}%)`, 0.45 + (sent / size) * 0.52); });
        rs.on("error", reject);
        rs.pipe(up);
      });
    }
    tell("Step 3 of 3 · creating the model", 0.97, true);
    const r = await fetch(`${OLLAMA}/api/create`, { method: "POST", body: JSON.stringify({ model: safeName, files: { [path.basename(full)]: digest }, stream: true }) });
    let buf = "", err = null;
    for await (const c of r.body) {
      buf += Buffer.from(c).toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const l = buf.slice(0, nl); buf = buf.slice(nl + 1);
        try { const j = JSON.parse(l); if (j.error) err = j.error; else if (j.status) tell(`Step 3 of 3 · ${j.status}`, 0.98, true); } catch {}
      }
    }
    if (err || !r.ok) throw new Error(err || `Ollama answered ${r.status}`);
    cfg.imported = { ...(cfg.imported || {}), [full]: safeName };
    saveCfg();
    if (!closed) res.write(JSON.stringify({ status: "success", model: safeName, completed: 1000, total: 1000, pct: true }) + "\n");
  } catch (e) {
    if (!closed) res.write(JSON.stringify({ error: e.message }) + "\n");
  } finally {
    importing.delete(full);
    res.end();
  }
}

// Load a model with progress: Ollama doesn't report it, so watch GPU memory fill up relative to the model's size.
async function gpuUsed() {
  const r = await run("nvidia-smi", ["--query-gpu=memory.used", "--format=csv,noheader,nounits"], { timeout: 3000 });
  if (!r.ok) return null;
  return r.out.trim().split("\n").reduce((a, l) => a + (parseFloat(l) || 0) * 1048576, 0);
}
// Sectors read so far from the drive holding Ollama's models (/proc/diskstats is readable by everyone).
async function diskReadBytes(dev) {
  try {
    for (const l of (await fsp.readFile("/proc/diskstats", "utf8")).split("\n")) {
      const f = l.trim().split(/\s+/);
      if (f[2] === dev) return +f[5] * 512;
    }
  } catch {}
  return null;
}
async function loadWithProgress(res, b) {
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  let closed = false;
  res.on("close", () => { closed = true; });
  const line = (o) => { if (!closed) res.write(JSON.stringify(o) + "\n"); };
  const tags = await ollama("/api/tags", null, 5000).catch(() => ({ models: [] }));
  const size = (tags.models || []).find((m) => m.name === b.model || m.model === b.model)?.size || 0;
  const base = await gpuUsed();
  // Most of a load is reading the file from disk, then GPU memory fills — track both.
  const store = await ollamaStorage().catch(() => null);
  const src = store ? (await run("findmnt", ["-no", "SOURCE", "--target", store.dir])).out.trim() : "";
  const dev = src.startsWith("/dev/") ? path.basename(src) : null;
  const disk0 = dev ? await diskReadBytes(dev) : null;
  const body = { model: b.model, prompt: "", stream: false, keep_alive: b.keepAlive ?? -1 };
  if (b.numCtx) body.options = { num_ctx: b.numCtx };
  let done = false, err = null;
  ollama("/api/generate", body, 10 * 60e3).then(() => (done = true)).catch((e) => { err = e; done = true; });
  const started = Date.now();
  while (!done && !closed) {
    await new Promise((r) => setTimeout(r, 600));
    if (done) break;
    const used = base != null ? await gpuUsed() : null;
    const read = disk0 != null ? (await diskReadBytes(dev)) - disk0 : null;
    const secs = Math.round((Date.now() - started) / 1000);
    if (size && (used != null || read != null)) {
      const vram = used != null ? (used - base) / size : 0;
      const disk = read != null ? (read / size) * 0.9 : 0;
      const frac = Math.max(0, Math.min(0.97, Math.max(vram, disk)));
      const what = vram >= disk ? "filling GPU memory" : "reading the model from disk";
      line({ status: `Loading · ${what} · ${Math.round(frac * 100)}% · ${secs}s`, completed: Math.round(frac * 1000), total: 1000, pct: true });
    } else line({ status: `Loading… ${secs}s` });
  }
  if (err) {
    const svc = await ollamaService();
    const log = (await run("journalctl", [...(svc.scope === "user" ? ["--user"] : []), "-u", "ollama", "-n", "80", "--no-pager"])).out;
    const why = (log.match(/unknown model architecture: '[^']+'/g) || []).pop() || (log.match(/out of memory[^\n]*/gi) || []).pop();
    line({ error: why ? `${err.message} — ${why}` : err.message });
  } else line({ status: "success", completed: 1000, total: 1000, pct: true });
  res.end();
}

// ---- Auto context size. Ollama runs a model with one fixed context; too small and long chats get cut off, too big
// and the model spills off the GPU (half the speed). So: measure once per model how much context fits fully on
// the GPU, then give each chat request the smallest size that holds it (in 8K steps, growing as the chat grows).
// Sizes are applied through light model aliases ("<name>-pictx48k:<tag>") that share the model's files.
const CTX_STEP = 8192;
// Settings Ollama only takes as model parameters (not over its OpenAI-style API): carried in the alias too.
const OLLAMA_ONLY = ["top_k", "min_p", "repeat_penalty", "repeat_last_n", "typical_p"];
const paramTag = (p) => (Object.keys(p).length ? "-s" + crypto.createHash("sha1").update(JSON.stringify(Object.entries(p).sort())).digest("hex").slice(0, 6) : "");
const ctxAlias = (model, ctx, extra = {}) => { const i = model.lastIndexOf(":"); const [n, t] = i > 0 ? [model.slice(0, i), model.slice(i + 1)] : [model, "latest"]; return `${n}-pictx${ctx / 1024}k${paramTag(extra)}:${t}`; };
const ALIAS_RE = /-pictx\d+k(?:-s[0-9a-f]{6})?(?=:|$)/;
const isCtxAlias = (name) => ALIAS_RE.test(name || "");
const aliasesMade = new Set();
const ctxNow = new Map(); // model -> { ctx, at }: what it's loaded with, so it only grows (no reload ping-pong)
const calibrating = new Map();
async function nvidia() {
  const q = await run("nvidia-smi", ["--query-gpu=memory.total,memory.used", "--format=csv,noheader,nounits"]);
  if (!q.ok) return null;
  const [total, used] = q.out.trim().split("\n")[0].split(",").map((x) => +x.trim() * 1048576);
  return { total, used };
}
async function loadAt(model, ctx) {
  await ollama("/api/generate", { model, prompt: "", keep_alive: "5m", options: { num_ctx: ctx } }, 240000);
  const ps = await ollama("/api/ps", null, 5000);
  return (ps.models || []).find((m) => m.name === model || m.model === model) || null;
}
async function ctxProfile(model, force, userMax) {
  cfg.ctxProfiles ||= {};
  const have = cfg.ctxProfiles[model];
  // Your own choice ("Context size" in the model's settings): a fixed size, or null for automatic.
  if (userMax !== undefined && have && !force) { have.userMax = userMax ? Math.max(4096, Math.min(have.modelMax || 1048576, +userMax)) : null; saveCfg(); return have; }
  if (have && !force) return have;
  if (calibrating.has(model)) return calibrating.get(model);
  const job = (async () => {
    const show = await ollama("/api/show", { model }, 30000);
    const k = Object.keys(show.model_info || {}).find((x) => x.endsWith(".context_length"));
    const max = Math.min(k ? show.model_info[k] : 32768, 262144);
    await stopLlama(); // the GPU goes back to Ollama for measuring
    // Measure with nothing else of Ollama's on the GPU (another loaded model isn't "taken" memory).
    const ps0 = await ollama("/api/ps", null, 5000).catch(() => ({ models: [] }));
    for (const m of ps0.models || []) if (m.name !== model && m.model !== model) await ollama("/api/generate", { model: m.name, keep_alive: 0 }, 30000).catch(() => {});
    const a = await loadAt(model, 8192), b = await loadAt(model, 24576);
    const g = await nvidia();
    if (!a || !b || !g) throw new Error("Couldn't measure this model on the GPU.");
    const perTok = Math.max(1, (b.size - a.size) / 16384), base = a.size - perTok * 8192;
    const ps1 = await ollama("/api/ps", null, 5000).catch(() => ({ models: [] }));
    const ollamaVram = (ps1.models || []).reduce((t, m) => t + (m.size_vram || 0), 0);
    const others = Math.max(0, g.used - ollamaVram); // the desktop, browsers…
    const avail = g.total - others - 600 * 1048576;
    const fits = async (ctx) => { const m = await loadAt(model, ctx); return !!m && m.size_vram >= m.size - 64 * 1048576; };
    // Binary search (in 4K steps) between a size that fits and the estimate, checking with real loads.
    let hi = Math.min(max, Math.max(8192, Math.floor((avail - base) / perTok / 4096) * 4096)), lo = 4096;
    if (await fits(hi)) lo = hi;
    else for (let i = 0; i < 6 && hi - lo > 4096; i++) { const mid = Math.floor((lo + hi) / 8192) * 4096; if (await fits(mid)) lo = mid; else hi = mid; }
    let fit = Math.max(4096, lo);
    ctxNow.set(model, { ctx: fit, at: Date.now() });
    const prof = { maxCtx: fit, modelMax: max, perTokKB: Math.round(perTok / 1024), at: Date.now(), userMax: have?.userMax ?? null };
    cfg.ctxProfiles[model] = prof; saveCfg();
    return prof;
  })().finally(() => calibrating.delete(model));
  calibrating.set(model, job);
  return job;
}
async function ensureAlias(model, ctx, extra = {}) {
  const alias = ctxAlias(model, ctx, extra);
  if (aliasesMade.has(alias)) return alias;
  const tags = await ollama("/api/tags", null, 5000).catch(() => ({ models: [] }));
  if (!(tags.models || []).some((m) => m.name === alias)) await ollama("/api/create", { model: alias, from: model, parameters: { num_ctx: ctx, ...extra }, stream: false }, 60000);
  aliasesMade.add(alias);
  return alias;
}
async function pickCtx(model, bodyLen, maxOut) {
  const prof = cfg.ctxProfiles?.[model];
  if (!prof) setTimeout(() => ctxProfile(model).catch(() => {}), 15000); // measure it soon, when it's quiet
  const cap = prof?.userMax || prof?.maxCtx || 32768, hardMax = Math.max(prof?.modelMax || 131072, prof?.userMax || 0);
  const need = Math.ceil(bodyLen / 3.2) + Math.min(maxOut || 4096, 8192) + 1024; // ~3.2 characters per token (JSON-heavy)
  let ctx = Math.ceil(need / CTX_STEP) * CTX_STEP;
  if (ctx > cap) ctx = need <= cap ? cap : Math.min(hardMax, ctx); // bigger than fits on the GPU: still answer (slower)
  const cur = ctxNow.get(model);
  if (cur && Date.now() - cur.at < 4.5 * 60e3 && cur.ctx >= ctx && cur.ctx <= Math.max(cap, ctx)) ctx = cur.ctx; // already loaded big enough
  ctx = Math.max(8192, ctx);
  ctxNow.set(model, { ctx, at: Date.now() });
  return ctx;
}
// ---- llama.cpp engine for models Ollama can't fully drive (e.g. thinking set through the chat template, thinking
// budgets). Uses the llama.cpp server bundled with Ollama, sized to the GPU with --fit. One engine owns the GPU at
// a time: starting one unloads Ollama's models, and an Ollama request stops it.
const LLAMA_PORT = 18090;
const llama = { model: null, ctx: 0, budget: null, unit: null, starting: null, idle: null };
// Prefer a current llama.cpp build (much faster, and its --rpc matches the laptop's rpc-server); fall back to the
// copy bundled with Ollama.
function llamaBin() {
  const own = [cfg.llamaBin, path.join(os.homedir(), ".local", "src", "llama.cpp", "build", "bin", "llama-server")].filter(Boolean).find((b) => fs.existsSync(b));
  if (own) return { bin: own, dir: null, own: true };
  for (const d of ["/usr/local/lib/ollama", "/usr/lib/ollama"]) if (fs.existsSync(path.join(d, "llama-server"))) return { bin: path.join(d, "llama-server"), dir: d };
  return hasCmd("llama-server") ? { bin: "llama-server", dir: null } : null;
}
// Mild anti-repeat: tokens used in the last 64 get a small push away, which knocks a model out of writing the
// same sentence over and over. (Not DRY: that also stopped models copying paths and code they'd already seen.)
// A model's own settings (presence_penalty from its card) override this per request.
const LLAMA_ANTI_REPEAT = ["--presence-penalty", "0.5", "--repeat-last-n", "64"];
// The other PC whose GPU can be pooled (its ggml-rpc-server, host:port): "llamaRpc" in this agent's config.json.
const RPC_DEFAULT = process.env.PI_LLAMA_RPC || "";
const rpcReachable = (hp) => new Promise((ok) => { const [h, p] = hp.split(":"); const sk = require("net").connect({ host: h, port: +p, timeout: 1200 }); sk.on("connect", () => { sk.destroy(); ok(true); }); sk.on("error", () => ok(false)); sk.on("timeout", () => { sk.destroy(); ok(false); }); });
// The laptop's rpc-server serves one connection at a time: while our llama-server is using it, a fresh probe
// can time out. So "is the pool up?" is yes if a running model is already pooled through it; otherwise probe.
async function poolUp(addr) {
  if (!addr) return false; // no second GPU set up
  if (llama.rpc === addr && (await llamaHealthy())) return true;
  const left = await run("systemctl", ["--user", "list-units", "pi-llama-*", "--state=active", "--no-legend", "--plain"], { timeout: 5000 });
  for (const u of (left.out || "").split("\n").map((l) => l.trim().split(/\s+/)[0]).filter((x) => /^pi-llama-/.test(x))) {
    const sh = await run("systemctl", ["--user", "show", u, "-p", "ExecStart"], { timeout: 5000 });
    if ((sh.out || "").includes(`--rpc ${addr} ;`) && (await llamaHealthy())) return true;
  }
  for (let i = 0; i < 2; i++) if (await rpcReachable(addr)) return true;
  return false;
}
function cudaBackend(dir) {
  if (!dir) return null;
  const vs = fs.readdirSync(dir).filter((x) => /^cuda_v\d+$/.test(x) && fs.existsSync(path.join(dir, x, "libggml-cuda.so"))).sort((a, b) => +b.slice(6) - +a.slice(6));
  return vs.length ? path.join(dir, vs[0]) : null;
}
const engineOf = (model) => (cfg.engines || {})[model] || "ollama";
const isLlama = (model) => /^llama/.test(engineOf(model));
async function stopLlama() {
  if (!llama.unit) return;
  const u = llama.unit;
  Object.assign(llama, { model: null, ctx: 0, unit: null, starting: null });
  clearTimeout(llama.idle);
  await run("systemctl", ["--user", "stop", u], { timeout: 20000 });
}
// How long one reply may be (thinking + answer) for a context size — the same rule as Pi Studio's server.
const replyAllowance = (ctx) => Math.max(Math.min(8192, Math.floor(ctx / 4)), Math.min(32768, Math.floor(ctx / 8)));
async function llamaHealthy() { try { const r = await fetch(`http://127.0.0.1:${LLAMA_PORT}/health`, { signal: AbortSignal.timeout(2000) }); return r.ok; } catch { return false; } }
async function ensureLlama(model) {
  const prof = cfg.ctxProfiles?.[model];
  const ctx = prof?.userMax || prof?.maxCtx || 32768;
  // Thinking limit: yours if set; otherwise half of what one reply may be (Pi Studio's allowance for this
  // context: 8K / 16K / 32K), so long thinking can't use up the whole reply before the answer.
  const budget = cfg.llamaBudget?.[model] ?? Math.floor(replyAllowance(ctx) / 2);
  const kv = cfg.llamaKv?.[model] || "q8_0";
  const rpc = engineOf(model) === "llama-pool" && (await poolUp(cfg.llamaRpc || RPC_DEFAULT)) ? cfg.llamaRpc || RPC_DEFAULT : null;
  if (llama.model === model && llama.ctx === ctx && llama.budget === budget && llama.kv === kv && llama.rpc === rpc && (await llamaHealthy())) return LLAMA_PORT;
  if (llama.starting && llama.model === model) return llama.starting;
  await stopLlama();
  const lb = llamaBin();
  if (!lb) throw new Error("No llama.cpp server on this PC (it comes with Ollama).");
  const show = await ollama("/api/show", { model }, 30000);
  const blob = ((show.modelfile || "").match(/^FROM (\S+)/m) || [])[1];
  if (!blob || !fs.existsSync(blob)) throw new Error("Couldn't find this model's file to run it with llama.cpp.");
  // Hand the GPU over: unload everything Ollama has loaded.
  const ps = await ollama("/api/ps", null, 5000).catch(() => ({ models: [] }));
  for (const m of ps.models || []) await ollama("/api/generate", { model: m.name, keep_alive: 0 }, 30000).catch(() => {});
  const unit = `pi-llama-${crypto.createHash("sha1").update(model).digest("hex").slice(0, 8)}`;
  const cuda = lb.own ? null : cudaBackend(lb.dir);
  const env = cuda ? ["-E", `GGML_BACKEND_PATH=${path.join(cuda, "libggml-cuda.so")}`, "-E", `LD_LIBRARY_PATH=${lb.dir}:${cuda}`] : [];
  const args = ["-m", blob, "-c", String(ctx), "-fit", "on", "-fitt", "600", "-fa", "on", "-ctk", kv, "-ctv", kv, "--jinja", "--reasoning-budget", String(budget), ...LLAMA_ANTI_REPEAT, "-np", "1", "--host", "127.0.0.1", "--port", String(LLAMA_PORT), "--alias", model, ...(rpc ? ["--rpc", rpc] : [])];
  // A model left running from before this agent restarted: reuse it if it's this model with these settings,
  // otherwise stop it (it holds the GPU and the port, and its unit name would clash).
  const left = await run("systemctl", ["--user", "list-units", "pi-llama-*", "--state=active,activating", "--no-legend", "--plain"], { timeout: 5000 });
  for (const u of (left.out || "").split("\n").map((l) => l.trim().split(/\s+/)[0]).filter((x) => /^pi-llama-/.test(x))) {
    if (u === unit) {
      const sh = await run("systemctl", ["--user", "show", u, "-p", "ExecStart"], { timeout: 5000 });
      if ((sh.out || "").includes(`${lb.bin} ${args.join(" ")} ;`) && (await llamaHealthy())) {
        Object.assign(llama, { model, ctx, budget, kv, rpc, unit });
        return LLAMA_PORT;
      }
    }
    await run("systemctl", ["--user", "stop", u], { timeout: 20000 });
  }
  await run("systemctl", ["--user", "reset-failed", unit], { timeout: 5000 });
  Object.assign(llama, { model, ctx, budget, kv, rpc, unit });
  llama.starting = (async () => {
    const sr = await run("systemd-run", ["--user", "--collect", "--quiet", `--unit=${unit}`, ...env, lb.bin, ...args], { timeout: 15000 });
    if (!sr.ok) throw new Error(`Couldn't start llama.cpp: ${sr.err.trim().slice(0, 200)}`);
    for (let i = 0; i < 120; i++) {
      if (await llamaHealthy()) return LLAMA_PORT;
      const act = await run("systemctl", ["--user", "is-active", unit], { timeout: 5000 });
      if (!/active|activating/.test(act.out) || /inactive|failed/.test(act.out)) {
        const log = await run("journalctl", ["--user", "-u", unit, "--no-pager", "-n", "40"], { timeout: 5000 });
        const why = (log.out.match(/(out of memory[^\n]*|error[^\n]*)/i) || [])[1] || "it stopped while loading";
        throw new Error(`llama.cpp couldn't load ${model}: ${why.trim().slice(0, 200)}`);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error("llama.cpp took too long to load the model.");
  })();
  try { return await llama.starting; } catch (e) { Object.assign(llama, { model: null, unit: null }); throw e; } finally { llama.starting = null; }
}
// Free the GPU after a while unused (like Ollama does), so games and other models get it back.
function touchLlama() { clearTimeout(llama.idle); llama.idle = setTimeout(() => stopLlama().catch(() => {}), 15 * 60e3); }

// Earlier thinking notes are left out of what's sent back to a local model, every time, for two reasons:
//  - some chat templates (Inkling's) replay every note, and small models then copy their own past notes and loop;
//  - the conversation must never change once read. Removing notes from only the older steps (as this used to)
//    changed a message mid-conversation on every step, and models with a running memory (Qwen 3.5's "qwen35"
//    design) can't partly rewind their cache, so llama.cpp re-read ~45K tokens (~2 min) before each step.
// With all earlier notes always removed, each step only reads what's new at the end.
function trimReasoning(messages) {
  for (const m of messages) {
    if (m?.role !== "assistant") continue;
    if (!["reasoning_content", "reasoning", "reasoning_text"].some((k) => m[k])) continue;
    delete m.reasoning_content; delete m.reasoning; delete m.reasoning_text;
    if (m.content == null && !m.tool_calls?.length) m.content = "";
  }
}
function proxyOllama(req, res, p) {
  // OpenAI-compatible and native Ollama API, so Pi can use this PC's models without Ollama listening on the network.
  const u = new URL(OLLAMA + p);
  const headers = { ...req.headers, host: u.host };
  delete headers.authorization;
  const forward = (body) => {
    if (body) headers["content-length"] = Buffer.byteLength(body);
    const pr = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    pr.on("error", (e) => { if (!res.headersSent) send(res, 502, { error: `Ollama isn't running on ${cfg.name}: ${e.message}` }); });
    res.on("close", () => pr.destroy());
    if (body != null) pr.end(body); else req.pipe(pr);
  };
  // Chat requests: run the model with a context that fits this conversation.
  if (req.method === "POST" && /\/v1\/chat\/completions$|\/api\/chat$/.test(u.pathname)) {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      try {
        const b = JSON.parse(raw);
        // Models set to the llama.cpp engine: send the request there (same OpenAI-style API).
        if (Array.isArray(b.messages)) trimReasoning(b.messages);
        if (b.model && isLlama(b.model) && /\/v1\/chat\/completions$/.test(u.pathname)) {
          const port = await ensureLlama(b.model);
          // Chats set up before replies scaled with context still ask for 8K: raise it to this context's allowance,
          // so long thinking doesn't stop the reply ("hit the output limit").
          const allow = replyAllowance(llama.ctx || 32768);
          for (const k of ["max_tokens", "max_completion_tokens"]) if (b[k] && b[k] < allow) b[k] = allow;
          touchLlama();
          const body = JSON.stringify(b);
          const lr = http.request({ hostname: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
          lr.on("error", (e) => { if (!res.headersSent) send(res, 502, { error: `llama.cpp didn't answer: ${e.message}` }); });
          res.on("close", () => lr.destroy());
          return lr.end(body);
        }
        if (llama.unit && b.model) await stopLlama(); // an Ollama model needs the GPU back
        if (b.model && !isCtxAlias(b.model) && cfg.autoCtx !== false) {
          const ctx = await pickCtx(b.model, raw.length, b.max_tokens || b.max_completion_tokens || b.options?.num_predict);
          const extra = {};
          for (const k of OLLAMA_ONLY) if (b[k] != null && isFinite(+b[k])) { extra[k] = +b[k]; delete b[k]; }
          b.model = await ensureAlias(b.model, ctx, extra);
          return forward(JSON.stringify(b));
        }
      } catch (e) { if (/llama\.cpp/.test(e.message || "")) return send(res, 503, { error: e.message }); }
      forward(raw);
    });
    return;
  }
  forward(null);
}

// ------------------------------------------------------------------ Notes (an Obsidian vault: a folder of Markdown)
// Chats search, read and write notes here; Obsidian can open the same folder. Paths never leave the vault folder.
const VAULT_SKIP = new Set([".obsidian", ".trash", ".git", "node_modules"]);
const vaultCache = new Map(); // root -> { at, files }
async function vaultFiles(root) {
  const hit = vaultCache.get(root);
  if (hit && Date.now() - hit.at < 5000) return hit.files;
  const files = [];
  async function walk(dir, depth) {
    if (depth > 12 || files.length >= 20000) return;
    let ents; try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (VAULT_SKIP.has(e.name) || (e.isDirectory() && e.name.startsWith("."))) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full, depth + 1);
      else if (/\.md$/i.test(e.name)) { try { const st = await fsp.stat(full); files.push({ rel: path.relative(root, full), mtime: st.mtimeMs, size: st.size }); } catch {} }
    }
  }
  await walk(root, 0);
  vaultCache.set(root, { at: Date.now(), files });
  return files;
}
const noteName = (rel) => rel.replace(/\.md$/i, "");
const noteTitle = (rel) => path.basename(rel).replace(/\.md$/i, "");
// "Folder/Note", "Note.md", "[[Note|alias]]" or just a title → a path inside the vault (existing note if one matches).
async function vaultResolve(root, ref, { forWrite } = {}) {
  let r = String(ref || "").trim().replace(/^\[\[|\]\]$/g, "").split("|")[0].split("#")[0].trim();
  if (!r) throw Object.assign(new Error("Which note?"), { status: 400 });
  const inside = (rel) => { const full = path.resolve(root, rel); if (full !== root && !full.startsWith(root + path.sep)) throw Object.assign(new Error("That's outside the notes folder."), { status: 400 }); return full; };
  if (r.includes("/") || /\.md$/i.test(r)) { const rel = /\.md$/i.test(r) ? r : r + ".md"; return { rel: path.relative(root, inside(rel)), full: inside(rel) }; }
  const files = await vaultFiles(root);
  const lc = r.toLowerCase();
  const m = files.filter((f) => noteTitle(f.rel).toLowerCase() === lc).sort((a, b) => a.rel.length - b.rel.length)[0];
  if (m) return { rel: m.rel, full: inside(m.rel) };
  if (!forWrite) throw Object.assign(new Error(`No note called "${r}".`), { status: 404 });
  return { rel: r + ".md", full: inside(r + ".md") };
}
const wikiLinks = (text) => [...new Set([...String(text).matchAll(/\[\[([^\]|#\n]+)/g)].map((m) => m[1].trim()))];
async function vaultOp(b) {
  const root = expand(b.root || "");
  if (!b.root) throw Object.assign(new Error("No notes folder set up."), { status: 400 });
  if (b.op === "init") { await fsp.mkdir(root, { recursive: true }); vaultCache.delete(root); return { ok: true, root, notes: (await vaultFiles(root)).length }; }
  if (!fs.existsSync(root)) throw Object.assign(new Error(`The notes folder ${root} isn't there.`), { status: 404 });
  if (b.op === "recent") {
    const files = (await vaultFiles(root)).slice().sort((a, c) => c.mtime - a.mtime);
    return { total: files.length, notes: files.slice(0, Math.min(+b.limit || 50, 200)).map((f) => ({ note: noteName(f.rel), title: noteTitle(f.rel), mtime: f.mtime })) };
  }
  if (b.op === "search") {
    const words = String(b.query || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) throw Object.assign(new Error("Search for what?"), { status: 400 });
    const out = [];
    for (const f of await vaultFiles(root)) {
      const title = noteTitle(f.rel).toLowerCase();
      let text = "";
      if (f.size < 2 << 20) try { text = await fsp.readFile(path.join(root, f.rel), "utf8"); } catch {}
      const low = text.toLowerCase();
      let score = 0;
      for (const w of words) { if (title.includes(w)) score += 10; let i = -1, n = 0; while ((i = low.indexOf(w, i + 1)) !== -1 && n < 50) n++; score += n; if (!title.includes(w) && !n) { score = 0; break; } }
      if (!score) continue;
      const at = Math.max(0, low.indexOf(words[0]));
      const snip = text.slice(Math.max(0, at - 80), at + 160).replace(/\s+/g, " ").trim();
      out.push({ note: noteName(f.rel), title: noteTitle(f.rel), score, mtime: f.mtime, snippet: snip });
    }
    out.sort((a, c) => c.score - a.score || c.mtime - a.mtime);
    return { results: out.slice(0, Math.min(+b.limit || 20, 100)) };
  }
  if (b.op === "read") {
    const { rel, full } = await vaultResolve(root, b.note);
    const st = await fsp.stat(full);
    const text = await fsp.readFile(full, "utf8");
    const title = noteTitle(rel).toLowerCase(), backlinks = [];
    for (const f of await vaultFiles(root)) {
      if (f.rel === rel || f.size > 2 << 20) continue;
      let t = ""; try { t = await fsp.readFile(path.join(root, f.rel), "utf8"); } catch {}
      if (wikiLinks(t).some((l) => path.basename(l).toLowerCase() === title || l.toLowerCase() === noteName(rel).toLowerCase())) backlinks.push(noteName(f.rel));
    }
    return { note: noteName(rel), title: noteTitle(rel), path: full, mtime: st.mtimeMs, content: text.length > 400000 ? text.slice(0, 400000) + "\n\n[…note cut off here]" : text, links: wikiLinks(text), backlinks: backlinks.slice(0, 100) };
  }
  if (b.op === "write") {
    const mode = ["create", "append", "replace"].includes(b.mode) ? b.mode : "create";
    const { rel, full } = await vaultResolve(root, b.note, { forWrite: true });
    const exists = fs.existsSync(full);
    if (mode === "create" && exists) throw Object.assign(new Error(`"${noteName(rel)}" already exists — use append or replace.`), { status: 409 });
    await fsp.mkdir(path.dirname(full), { recursive: true });
    const content = String(b.content ?? "");
    if (mode === "append" && exists) { const cur = await fsp.readFile(full, "utf8"); await fsp.writeFile(full, cur.replace(/\s*$/, "") + "\n\n" + content.replace(/^\s+/, "") + "\n"); }
    else await fsp.writeFile(full, content.endsWith("\n") ? content : content + "\n");
    vaultCache.delete(root);
    return { ok: true, note: noteName(rel), path: full, created: !exists };
  }
  throw Object.assign(new Error(`Unknown notes action ${b.op}`), { status: 400 });
}

// ------------------------------------------------------------------ Claude Code permission rules
// What /permissions edits in the terminal: allow / ask / deny rules and extra folders, in Claude Code's three
// settings files. Only the "permissions" section is changed; everything else in the file is kept as it is.
function permFiles(cwd) {
  const dir = cwd ? expand(cwd) : null;
  return { local: dir && path.join(dir, ".claude", "settings.local.json"), project: dir && path.join(dir, ".claude", "settings.json"), user: path.join(os.homedir(), ".claude", "settings.json") };
}
async function readPerms(cwd) {
  const out = {};
  for (const [scope, f] of Object.entries(permFiles(cwd))) {
    if (!f) continue;
    let j = {}, exists = false, error = null;
    try { j = JSON.parse(await fsp.readFile(f, "utf8")); exists = true; } catch (e) { if (e.code !== "ENOENT") { exists = true; error = "This file isn't valid JSON, so it's read-only here."; } }
    const p = j.permissions || {};
    out[scope] = { file: f, exists, error, allow: p.allow || [], ask: p.ask || [], deny: p.deny || [], additionalDirectories: p.additionalDirectories || [], defaultMode: p.defaultMode || null };
  }
  return out;
}
async function writePerms(b) {
  const f = permFiles(b.cwd)[b.scope];
  if (!f) throw Object.assign(new Error("Which settings file?"), { status: 400 });
  let j = {};
  try { j = JSON.parse(await fsp.readFile(f, "utf8")); }
  catch (e) { if (e.code !== "ENOENT") throw Object.assign(new Error(`${f} isn't valid JSON — fix it by hand first.`), { status: 409 }); }
  const clean = (a) => [...new Set((Array.isArray(a) ? a : []).map((x) => String(x).trim()).filter(Boolean))];
  const perm = { ...(j.permissions || {}) };
  for (const k of ["allow", "ask", "deny", "additionalDirectories"]) { const v = clean(b[k]); if (v.length) perm[k] = v; else delete perm[k]; }
  if (Object.keys(perm).length) j.permissions = perm; else delete j.permissions;
  await fsp.mkdir(path.dirname(f), { recursive: true });
  await fsp.writeFile(f, JSON.stringify(j, null, 2) + "\n");
  return readPerms(b.cwd);
}

// ------------------------------------------------------------------ Claude Code sessions
const CLAUDE_DIR = path.join(os.homedir(), ".claude", "projects");
function readSlice(file, start, len) {
  return new Promise((resolve) => fs.open(file, "r", (e, fd) => {
    if (e) return resolve("");
    const b = Buffer.alloc(len);
    fs.read(fd, b, 0, len, start, (e2, n) => { fs.close(fd, () => {}); resolve(e2 ? "" : b.subarray(0, n).toString("utf8")); });
  }));
}
const promptText = (m) => {
  const c = m?.content;
  const t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b.type === "text").map((b) => b.text).join(" ") : "";
  return /^\s*<(command|local-command|system-reminder|bash-|task-notification)/.test(t) || /^Caveat:/.test(t) ? "" : t.trim();
};
const sessionCache = new Map(); // file -> { key, value } so repeat scans only read changed sessions
async function claudeSessions(limit = 150) {
  let dirs = [];
  try { dirs = await fsp.readdir(CLAUDE_DIR, { withFileTypes: true }); } catch { return { installed: false, sessions: [] }; }
  const files = [];
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    let ents = [];
    try { ents = await fsp.readdir(path.join(CLAUDE_DIR, d.name)); } catch {}
    for (const f of ents) if (/^[0-9a-f-]{36}\.jsonl$/.test(f)) files.push(path.join(CLAUDE_DIR, d.name, f));
  }
  const stats = await Promise.all(files.map(async (f) => { try { const s = await fsp.stat(f); return { f, mtime: s.mtimeMs, size: s.size }; } catch { return null; } }));
  const top = stats.filter(Boolean).sort((a, b) => b.mtime - a.mtime).slice(0, limit);
  const sessions = await Promise.all(top.map(async ({ f, mtime, size }) => {
    const ck = `${mtime}:${size}`;
    const hit = sessionCache.get(f);
    if (hit && hit.key === ck) return hit.value;
    const head = await readSlice(f, 0, 96 * 1024);
    const tail = size > 96 * 1024 ? await readSlice(f, Math.max(0, size - 256 * 1024), 256 * 1024) : head;
    let cwd = null, branch = null, title = null, first = null, last = null, version = null, model = null, custom = false;
    const scan = (txt, fromTail) => {
      for (const line of txt.split("\n")) {
        if (!line.startsWith("{")) continue;
        let e; try { e = JSON.parse(line); } catch { continue; }
        if (e.cwd && (!cwd || fromTail)) cwd = e.cwd;
        if (e.gitBranch && (!branch || fromTail)) branch = e.gitBranch;
        if (e.version) version = e.version;
        if (e.type === "ai-title" && e.aiTitle && !custom) title = e.aiTitle;
        if (e.type === "custom-title" && e.customTitle) { title = e.customTitle; custom = true; }
        if (e.type === "summary" && e.summary && !title) title = e.summary;
        if (e.type === "last-prompt" && e.lastPrompt) last = e.lastPrompt;
        if (e.type === "assistant" && e.message?.model && !/^<.*>$/.test(e.message.model)) model = e.message.model;
        if (!first && e.type === "user" && !e.isMeta && !e.isSidechain) { const t = promptText(e.message); if (t) first = t.slice(0, 300); }
      }
    };
    scan(head, false);
    if (tail !== head) scan(tail, true);
    let exists = false;
    try { exists = !!cwd && (await fsp.stat(cwd)).isDirectory(); } catch {}
    const value = { id: path.basename(f, ".jsonl"), cwd, cwdExists: exists, branch, title, firstPrompt: first, lastPrompt: last ? String(last).slice(0, 300) : null, mtime, size, version, model };
    sessionCache.set(f, { key: ck, value });
    return value;
  }));
  // "Live" = written to in the last 3 minutes (someone is using it right now).
  for (const s of sessions) s.live = Date.now() - s.mtime < 3 * 60e3;
  return { installed: true, sessions };
}

// Read a Claude Code session as simple chat entries, from a byte range, so a viewer can tail it live.
async function findSession(id) {
  if (!/^[0-9a-f-]{36}$/.test(id || "")) throw new Error("bad session id");
  for (const d of await fsp.readdir(CLAUDE_DIR)) {
    const f = path.join(CLAUDE_DIR, d, id + ".jsonl");
    if (fs.existsSync(f)) return f;
  }
  throw Object.assign(new Error("Session not found"), { code: "ENOENT" });
}
const clip = (t, n = 2500) => (t.length > n ? t.slice(0, n) + `\n… (${t.length - n} more characters)` : t);
// Images in a session (pasted by you, or returned by tools like Read on a screenshot) come back as data URLs,
// within a size budget per response so phones stay fast.
function imgSrc(b, budget) {
  const src = b?.source;
  if (!src || src.type !== "base64" || !src.data) return null;
  if (budget.left < src.data.length) return { omitted: true };
  budget.left -= src.data.length;
  return { src: `data:${src.media_type || "image/png"};base64,${src.data}` };
}
// Claude Code's own notices (background task finished, etc.) arrive as "user" messages; show them as notes.
function notice(t) {
  const m = /^\s*<task-notification>([\s\S]*)<\/task-notification>/.exec(t || "");
  if (!m) return null;
  const tag = (n) => ((m[1].match(new RegExp(`<${n}>([\\s\\S]*?)</${n}>`)) || [])[1] || "").trim();
  const sum = tag("summary") || `Background task ${tag("status") || "update"}`;
  return sum.replace(/^Background command "([^"]+)"/, "Background task: $1");
}
function toEntries(text, budget = { left: 12 * 1024 * 1024 }, firstPrev = null) {
  const out = [];
  let prevUuid = firstPrev; // last conversation entry before this one: where "rewind to before this message" forks
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    const before = prevUuid;
    if (e.uuid && !e.isSidechain) prevUuid = e.uuid;
    if (e.isSidechain || e.isMeta) continue;
    const ts = e.timestamp ? Date.parse(e.timestamp) : null;
    if (e.type === "user") {
      const c = e.message?.content;
      if (typeof c === "string") { const nn = notice(c); if (nn) { out.push({ role: "note", text: nn, raw: c.slice(0, 2000), ts }); continue; } const t = promptText(e.message); if (t) out.push({ role: "user", text: clip(t, 6000), before, ts }); }
      else if (Array.isArray(c)) {
        // One message = one bubble: its text and its pasted images together, whatever order they came in.
        const texts = [], images = [];
        for (const b of c) {
          if (b.type === "text") { const nn = notice(b.text); if (nn) { out.push({ role: "note", text: nn, raw: b.text.slice(0, 2000), ts }); continue; } const t = promptText({ content: b.text }); if (t) texts.push(t); }
          else if (b.type === "image") { const im = imgSrc(b, budget); if (im) images.push(im); }
        }
        if (texts.length || images.length) out.push({ role: "user", text: clip(texts.join("\n\n"), 6000), images, before, ts });
        for (const b of c) {
        if (b.type === "tool_result") {
          const parts = Array.isArray(b.content) ? b.content : [];
          const t = typeof b.content === "string" ? b.content : parts.filter((x) => x.type === "text").map((x) => x.text).join("\n");
          const images = parts.filter((x) => x.type === "image").map((x) => imgSrc(x, budget)).filter(Boolean);
          out.push({ role: "tool_result", id: b.tool_use_id, text: clip(t), error: !!b.is_error, images, ts });
        }
      }
      }
    } else if (e.type === "assistant") {
      // Context size after this reply (for the context meter).
      const u = e.message?.usage;
      if (u) out.push({ role: "usage", used: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0), model: e.message.model, msg: e.message.id, tk: [u.input_tokens || 0, u.output_tokens || 0, u.cache_read_input_tokens || 0, u.cache_creation_input_tokens || 0], ts });
      for (const b of e.message?.content || []) {
        if (b.type === "text" && b.text.trim()) out.push({ role: "assistant", text: b.text, model: e.message.model, ts });
        else if (b.type === "thinking" && b.thinking) out.push({ role: "thinking", text: clip(b.thinking, 4000), ts });
        else if (b.type === "tool_use") {
          const i = b.input || {};
          const brief = String(i.command || i.file_path || i.path || i.pattern || i.url || i.query || i.description || i.prompt || "").split("\n")[0].slice(0, 160);
          out.push({ role: "tool_use", id: b.id, name: b.name, brief, input: clip(JSON.stringify(i, null, 1), 4000), ts });
        }
      }
    } else if (e.type === "system" && e.subtype === "compact_boundary") out.push({ role: "note", text: "Conversation compacted", ts });
  }
  return out;
}
// Where the last `want` of your messages start, reading backwards (so screenshot-heavy chats still show
// a real amount of conversation, not just the last few megabytes).
async function turnsStart(f, before, want) {
  const fh = await fsp.open(f, "r");
  try {
    const CH = 4 << 20, LIMIT = 64 << 20;
    let pos = before, carry = Buffer.alloc(0), count = 0;
    while (pos > 0 && before - pos < LIMIT) {
      const s0 = Math.max(0, pos - CH);
      const chunk = Buffer.alloc(pos - s0);
      await fh.read(chunk, 0, chunk.length, s0);
      const buf = Buffer.concat([chunk, carry]);
      let end = buf.length;
      const prevNl = () => (end > 0 ? buf.lastIndexOf(0x0a, end - 1) : -1);
      for (let i = prevNl(); ; i = prevNl()) {
        const ls = i + 1;
        if (i < 0 && s0 > 0) break; // partial line: finish it with the next chunk
        const line = buf.subarray(ls, end);
        if (line.length && line.indexOf('"type":"user"') !== -1 && line.indexOf('"tool_result"') === -1 && line.indexOf('"isMeta":true') === -1 && line.indexOf('"isSidechain":true') === -1 && line.indexOf("<task-notification>") === -1) {
          if (++count >= want) return s0 + ls;
        }
        if (i < 0) return 0;
        end = i;
      }
      carry = buf.subarray(0, end);
      pos = s0;
    }
    return pos;
  } finally { await fh.close(); }
}
// Keep the image allowance for the newest images.
function trimImages(entries, limit) {
  let used = 0;
  for (let k = entries.length - 1; k >= 0; k--) {
    const imgs = entries[k].images;
    if (!imgs) continue;
    for (let j = imgs.length - 1; j >= 0; j--) {
      if (!imgs[j]?.src) continue;
      if (used + imgs[j].src.length > limit) imgs[j] = { omitted: true }; else used += imgs[j].src.length;
    }
  }
  return entries;
}
async function claudeTranscript(q) {
  const f = await findSession(q.get("id"));
  const size = (await fsp.stat(f)).size;
  let start, end = size;
  if (q.get("turns") && q.get("from") == null) {
    end = q.get("before") != null ? Math.min(+q.get("before"), size) : size;
    start = await turnsStart(f, end, Math.max(1, Math.min(200, +q.get("turns"))));
    let text = end > start ? await readSlice(f, start, end - start) : "";
    if (start > 0 && !text.startsWith("{")) { const i = text.indexOf("\n"); text = i >= 0 ? text.slice(i + 1) : ""; start = end - Buffer.byteLength(text); } // whole lines only
    // The conversation entry just before this page, so its first message can still be rewound to.
    let prev = null;
    if (start > 0) for (const line of (await readSlice(f, Math.max(0, start - (4 << 20)), Math.min(start, 4 << 20))).split("\n").reverse()) {
      if (!line.startsWith("{")) continue;
      try { const e = JSON.parse(line); if (e.uuid && !e.isSidechain) { prev = e.uuid; break; } } catch {}
    }
    const lastNl = text.lastIndexOf("\n");
    if (lastNl < text.length - 1) { text = text.slice(0, lastNl + 1); end = start + Buffer.byteLength(text); }
    return { entries: trimImages(toEntries(text, { left: Infinity }, prev), 14 * 1024 * 1024), start, end, size, mtime: (await fsp.stat(f)).mtimeMs };
  }
  if (q.get("from") != null) start = Math.min(+q.get("from"), size);
  else { const before = q.get("before") != null ? +q.get("before") : size; end = before; start = Math.max(0, before - +(q.get("tail") || 400000)); }
  let text = end > start ? await readSlice(f, start, end - start) : "";
  // Only whole lines: drop a partial first line (unless at the start) and a partial last line.
  if (start > 0 && q.get("from") == null) { const i = text.indexOf("\n"); text = i >= 0 ? text.slice(i + 1) : ""; start = end - Buffer.byteLength(text); }
  const lastNl = text.lastIndexOf("\n");
  if (lastNl < text.length - 1) { text = text.slice(0, lastNl + 1); end = start + Buffer.byteLength(text); }
  return { entries: toEntries(text), start, end, size, mtime: (await fsp.stat(f)).mtimeMs };
}

// ------------------------------------------------------------------ terminals (Claude Code, shells)
// A tiny Python pty host gives real terminals (with resize) without native Node modules.
const PTYHOST = `import os, pty, sys, select, json, fcntl, termios, struct, signal
cols, rows, cwd = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
argv = sys.argv[4:]
pid, fd = pty.fork()
if pid == 0:
    try: os.chdir(cwd)
    except Exception as e: print("Couldn't open folder %s: %s" % (cwd, e))
    os.environ["TERM"] = "xterm-256color"
    os.environ["COLORTERM"] = "truecolor"
    os.execvp(argv[0], argv)
def setsize(c, r): fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
setsize(cols, rows)
def wall(f, d):
    while d:
        n = os.write(f, d); d = d[n:]
fds, buf = [fd, 0, 3], b""
while True:
    try: r, _, _ = select.select(fds, [], [])
    except InterruptedError: continue
    if fd in r:
        try: d = os.read(fd, 65536)
        except OSError: break
        if not d: break
        wall(1, d)
    if 0 in r:
        d = os.read(0, 65536)
        if d: wall(fd, d)
        else: fds.remove(0)
    if 3 in r:
        d = os.read(3, 4096)
        if not d: fds.remove(3)
        else:
            buf += d
            while b"\\n" in buf:
                line, buf = buf.split(b"\\n", 1)
                try:
                    m = json.loads(line); setsize(int(m["cols"]), int(m["rows"])); os.kill(pid, signal.SIGWINCH)
                except Exception: pass
_, st = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(st) if hasattr(os, "waitstatus_to_exitcode") else 0)
`;
const PTYHOST_FILE = path.join(CONF_DIR, "ptyhost.py");
const terms = new Map(); // id -> { proc, scroll, listeners, title, cwd, started, exited, code }
const userShell = () => { try { return os.userInfo().shell || process.env.SHELL || "/bin/bash"; } catch { return process.env.SHELL || "/bin/bash"; } };
function startTerm({ kind, sessionId, cwd, cols = 100, rows = 30 }) {
  fs.writeFileSync(PTYHOST_FILE, PTYHOST);
  const sh = userShell();
  const dir = cwd && fs.existsSync(expand(cwd)) ? expand(cwd) : os.homedir();
  let argv, title;
  if (kind === "claude-resume") {
    if (!/^[0-9a-f-]{36}$/.test(sessionId || "")) throw new Error("bad session id");
    argv = [sh, "-lc", `exec claude --resume ${sessionId}`]; title = "Claude Code";
  } else if (kind === "claude-new") { argv = [sh, "-lc", "exec claude"]; title = "Claude Code"; }
  else if (kind === "claude-login") { argv = [sh, "-lc", "claude auth login; echo; claude auth status --text 2>/dev/null || claude auth status; echo; echo 'You can close this terminal.'; sleep 600"]; title = "Sign in to Claude"; } // /login in a Claude Code chat
  else if (kind === "agy") { argv = [sh, "-lc", "exec agy"]; title = "Antigravity"; } // Google's own CLI, used directly
  else { argv = [sh, "-l"]; title = path.basename(sh); }
  const proc = spawn("python3", [PTYHOST_FILE, String(cols), String(rows), dir, ...argv], { stdio: ["pipe", "pipe", "pipe", "pipe"], env: { ...process.env, HOME: os.homedir() } });
  const id = crypto.randomBytes(4).toString("hex");
  const t = { proc, scroll: [], scrollLen: 0, listeners: new Set(), title, cwd: dir, kind, sessionId, started: Date.now(), exited: false, code: null };
  const push = (d) => {
    t.scroll.push(d); t.scrollLen += d.length;
    while (t.scrollLen > 400 * 1024 && t.scroll.length > 1) t.scrollLen -= t.scroll.shift().length;
    for (const res of t.listeners) res.write(d);
  };
  proc.stdout.on("data", push);
  proc.stderr.on("data", push);
  proc.on("error", (e) => push(Buffer.from(`\r\n[couldn't start: ${e.message} — is python3 installed?]\r\n`)));
  proc.on("exit", (code) => {
    t.exited = true; t.code = code;
    for (const res of t.listeners) res.end();
    t.listeners.clear();
    setTimeout(() => terms.delete(id), 10 * 60e3); // keep the scrollback a while
  });
  terms.set(id, t);
  return { id, title, cwd: dir };
}

// ------------------------------------------------------------------ Claude Code chats (SDK protocol)
// Each chat runs in its own background host (cchost.js, its own systemd unit), separate from this agent,
// so chats keep going when the agent restarts or updates. The agent just finds them by their sockets.
const CC_DIR = path.join(CONF_DIR, "cc");
const CCHOST = path.join(__dirname, "cchost.js");
const ccSock = (id) => path.join(CC_DIR, `${id}.sock`);
function hostReq(id, method, p, body, { stream } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: ccSock(id), path: p, method, headers: body !== undefined ? { "content-type": "application/json" } : {} }, (r) => {
      if (stream) return resolve(r);
      let d = ""; r.on("data", (x) => (d += x));
      r.on("end", () => { let j = {}; try { j = JSON.parse(d); } catch {} r.statusCode >= 400 ? reject(Object.assign(new Error(j.error || `host ${r.statusCode}`), { status: r.statusCode })) : resolve(j); });
    });
    req.on("error", (e) => reject(Object.assign(new Error("That Claude Code chat has ended."), { status: 404, cause: e })));
    req.setTimeout(stream ? 0 : 5000, () => req.destroy(new Error("host timeout")));
    req.end(body !== undefined ? JSON.stringify(body) : undefined);
  });
}
async function startCc({ sessionId, cwd, mode = "default", model, fork, at, kind }) {
  if (at && !/^[0-9a-f-]{36}$/.test(at)) throw new Error("bad message id");
  const gem = kind === "gemini";
  const HOST = gem ? path.join(__dirname, "gemhost.js") : CCHOST; // Gemini CLI chats get their own host, same API
  if (!fs.existsSync(HOST)) throw new Error(`${path.basename(HOST)} is missing next to the agent (${HOST}). Copy it from Pi Studio's node-agent folder.`);
  if (gem && !hasCmd("agy")) throw new Error("Antigravity CLI isn't installed on this PC — install it (agy) and sign in.");
  if (sessionId && !/^[0-9a-f-]{36}$/.test(sessionId)) throw new Error("bad session id");
  if (model && !/^[\w.:-]+$/.test(model)) throw new Error("bad model");
  const dir = cwd && fs.existsSync(expand(cwd)) ? expand(cwd) : os.homedir();
  const id = crypto.randomBytes(4).toString("hex");
  fs.mkdirSync(CC_DIR, { recursive: true });
  const cfgArg = JSON.stringify({ id, sock: ccSock(id), cwd: dir, mode: mode === "default" ? null : mode, sessionId: sessionId || null, model: model || null, fork: !!(fork && sessionId), at: (sessionId && at) || null, shell: userShell() });
  const sr = await run("systemd-run", ["--user", "--collect", "--quiet", `--unit=pi-${gem ? "gem" : "cc"}-${id}`, `--working-directory=${dir}`, "--", process.execPath, HOST, cfgArg], { timeout: 10000 });
  if (!sr.ok) { const p = spawn(process.execPath, [HOST, cfgArg], { cwd: dir, detached: true, stdio: "ignore" }); p.unref(); }
  for (let i = 0; i < 50 && !fs.existsSync(ccSock(id)); i++) await new Promise((r) => setTimeout(r, 100));
  if (!fs.existsSync(ccSock(id))) throw new Error(gem ? "Antigravity (agy) didn't start on this PC — is it installed and signed in?" : "Claude Code didn't start (is `claude` installed and logged in on this PC?)");
  return { id, cwd: dir };
}
// Rename like Claude Code's /rename (a custom-title entry), delete = move to a recoverable trash folder.
async function renameClaude({ id, title }) {
  const f = await findSession(id);
  title = String(title || "").trim().slice(0, 200);
  if (!title) throw new Error("Give it a name.");
  await fsp.appendFile(f, JSON.stringify({ type: "custom-title", customTitle: title, sessionId: id }) + "\n");
  return { ok: true };
}
async function deleteClaude({ id }) {
  const f = await findSession(id);
  if ((await ccList()).some((c) => c.sessionId === id)) throw new Error("That chat is still running — end it first.");
  const trash = path.join(os.homedir(), ".claude", "pi-studio-trash");
  await fsp.mkdir(trash, { recursive: true });
  const tag = `${path.basename(path.dirname(f))}__${id}`;
  await fsp.rename(f, path.join(trash, tag + ".jsonl"));
  const sub = f.replace(/\.jsonl$/, "");
  if (fs.existsSync(sub)) await fsp.rename(sub, path.join(trash, tag)).catch(() => {});
  return { ok: true, trash };
}
async function ccList() {
  let socks = [];
  try { socks = fs.readdirSync(CC_DIR).filter((f) => f.endsWith(".sock")); } catch { return []; }
  const out = [];
  await Promise.all(socks.map(async (f) => {
    const id = f.replace(/\.sock$/, "");
    try { const i = await hostReq(id, "GET", "/info"); if (!i.exited) out.push({ ...i, id }); }
    catch (e) { if (e.cause?.code === "ECONNREFUSED" || e.cause?.code === "ENOENT") { try { fs.unlinkSync(ccSock(id)); } catch {} } }
  }));
  return out;
}

// ------------------------------------------------------------------ server
let pairing = null;
const fails = new Map();
function newCode() {
  pairing = { code: String(crypto.randomInt(0, 1e6)).padStart(6, "0"), expires: Date.now() + 30 * 60e3 };
  console.log(`\n  Pi Studio PC agent pairing code: ${pairing.code}   (valid 30 minutes)\n`);
  return pairing;
}
function authed(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
  return m && cfg.tokens.some((t) => t.hash === sha(m[1]));
}

// ---- "@file" autocomplete: files in a project folder (git-aware), fuzzy-ranked.
const projCache = new Map(); // root -> { at, files }
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", ".next", ".cache", "__pycache__", ".venv", "venv", "target", ".gradle", ".idea", ".sdk", "dist-desktop"]);
async function projectList(root) {
  const hit = projCache.get(root);
  if (hit && Date.now() - hit.at < 30e3) return hit.files;
  let files = null;
  const g = await run("git", ["-C", root, "ls-files", "-z", "-co", "--exclude-standard"], { timeout: 5000 });
  if (g.ok && g.out.trim()) files = g.out.split("\0").filter(Boolean);
  if (!files) {
    files = [];
    const deadline = Date.now() + 3000;
    const walk = async (dir, rel, depth) => {
      if (depth > 8 || files.length > 20000 || Date.now() > deadline) return;
      let ents; try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (e.name.startsWith(".") && e.name !== ".github") continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) await walk(path.join(dir, e.name), r, depth + 1); }
        else files.push(r);
      }
    };
    await walk(root, "", 0);
  }
  const dirs = new Set();
  for (const f of files) { let d = path.posix.dirname(f); while (d && d !== ".") { dirs.add(d + "/"); d = path.posix.dirname(d); } }
  files = [...dirs, ...files];
  projCache.set(root, { at: Date.now(), files });
  return files;
}
async function projectFiles(root, q) {
  root = expand(root);
  const all = await projectList(root);
  q = q.toLowerCase();
  const score = (f) => {
    const l = f.toLowerCase(), base = path.posix.basename(f.replace(/\/$/, "")).toLowerCase();
    if (!q) return f.endsWith("/") ? (f.split("/").length === 2 ? 2 : -1) : f.includes("/") ? -1 : 3;
    if (base === q) return 100;
    if (base.startsWith(q)) return 80 - base.length / 100;
    if (base.includes(q)) return 60 - base.length / 100;
    if (l.includes(q)) return 40 - l.length / 1000;
    let i = 0; for (const ch of l) if (ch === q[i]) i++;
    return i === q.length ? 10 - l.length / 1000 : -1;
  };
  return { root, total: all.length, files: all.map((f) => [f, score(f) - (q ? f.length / 10000 : 0)]).filter((x) => x[1] >= 0).sort((a, b) => b[1] - a[1]).slice(0, 30).map((x) => x[0]) };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname, q = url.searchParams;
  try {
    if (p === "/ping") return send(res, 200, { app: "pi-node", version: VERSION, name: cfg.name, hostname: os.hostname() });
    if (p === "/pair" && req.method === "POST") {
      const ip = req.socket.remoteAddress;
      const f = fails.get(ip) || { n: 0, t: Date.now() };
      if (Date.now() - f.t > 10 * 60e3) Object.assign(f, { n: 0, t: Date.now() });
      if (f.n >= 6) return send(res, 429, { error: "Too many attempts; wait 10 minutes." });
      const b = await readBody(req);
      if (!pairing || Date.now() > pairing.expires || String(b.code || "").replace(/\D/g, "") !== pairing.code) { f.n++; fails.set(ip, f); return send(res, 401, { error: "Wrong or expired code. Run `node agent.js pair` on that PC for a new one." }); }
      const token = crypto.randomBytes(32).toString("hex");
      cfg.tokens.push({ id: crypto.randomBytes(4).toString("hex"), name: String(b.hubName || "hub").slice(0, 60), hash: sha(token), created: Date.now() });
      pairing = null;
      saveCfg();
      return send(res, 200, { token, name: cfg.name });
    }
    if (!authed(req)) return send(res, 401, { error: "not paired" });

    if (p.startsWith("/ollama/")) return proxyOllama(req, res, p.slice("/ollama".length) + url.search);
    if (p === "/info") return send(res, 200, await sysinfo());
    if (p === "/fs/roots") return send(res, 200, await roots());
    if (p === "/fs/list") return send(res, 200, await list(q.get("path"), q.get("hidden") === "1"));
    if (p === "/fs/stat") return send(res, 200, await entryInfo(path.dirname(expand(q.get("path"))), path.basename(expand(q.get("path")))));
    if (p === "/fs/search") return send(res, 200, await search(q.get("path"), q.get("q")));
    if (p === "/fs/project") return send(res, 200, await projectFiles(q.get("path"), q.get("q") || ""));
    if (p === "/fs/read") return await streamFile(req, res, q.get("path"), q.get("inline") === "1");
    if (p === "/fs/archive") return await streamArchive(res, q.get("path"));
    if (p === "/fs/write" && req.method === "PUT") return await receiveFile(req, res, q.get("path"), q.get("overwrite") === "1");
    if (p === "/fs/extract" && req.method === "PUT") return await extractInto(req, res, q.get("dir"));
    if (req.method === "POST" && p.startsWith("/fs/")) {
      const b = await readBody(req);
      if (p === "/fs/mkdir") { await fsp.mkdir(expand(b.path), { recursive: false }); return send(res, 200, { ok: true }); }
      if (p === "/fs/rename") {
        const to = expand(b.to);
        if (fs.existsSync(to)) return send(res, 409, { error: `${path.basename(to)} already exists there.` });
        try { await fsp.rename(expand(b.from), to); } catch (e) {
          if (e.code !== "EXDEV") throw e;
          await fsp.cp(expand(b.from), to, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
          await fsp.rm(expand(b.from), { recursive: true });
        }
        return send(res, 200, { ok: true });
      }
      if (p === "/fs/copy") {
        const to = expand(b.to);
        if (fs.existsSync(to)) return send(res, 409, { error: `${path.basename(to)} already exists there.` });
        await fsp.cp(expand(b.from), to, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
        return send(res, 200, { ok: true });
      }
      if (p === "/fs/delete") {
        const errors = [];
        for (const x of b.paths || []) {
          try { if (b.permanent) await fsp.rm(expand(x), { recursive: true }); else await trash(x); } catch (e) { errors.push(`${path.basename(x)}: ${e.message}`); }
        }
        return send(res, errors.length ? 500 : 200, errors.length ? { error: errors.join("\n") } : { ok: true });
      }
      if (p === "/fs/writetext") { await fsp.writeFile(expand(b.path), String(b.text ?? "")); return send(res, 200, { ok: true }); }
      if (p === "/vault") { try { return send(res, 200, await vaultOp(b)); } catch (e) { return send(res, e.status || 500, { error: e.message }); } }
    }
    if (p === "/models/status") return send(res, 200, await ollamaStatus());
    if (p === "/models/storage" && req.method === "GET") return send(res, 200, await ollamaStorage());
    if (p === "/models/files") return send(res, 200, await modelFiles());
    if (p === "/models/jobs") return send(res, 200, { jobs: listJobs() });
    if (p === "/bus/stream") { // Pi Studio's server listening for relayed chat-tool requests
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" });
      res.write(JSON.stringify({ type: "hello" }) + "\n");
      for (const w of relay.waiting.values()) res.write(JSON.stringify(w.ev) + "\n"); // asked before it (re)connected
      relay.listeners.add(res);
      const ka = setInterval(() => res.write(JSON.stringify({ type: "ka" }) + "\n"), 25000);
      req.on("close", () => { clearInterval(ka); relay.listeners.delete(res); });
      return;
    }
    if (p === "/bus/reply" && req.method === "POST") {
      const b = await readBody(req);
      const w = relay.waiting.get(b.reqId);
      if (!w) return send(res, 409, { error: "That request is no longer waiting." });
      relay.waiting.delete(b.reqId); w.done(b.result || { error: "empty answer" });
      return send(res, 200, { ok: true });
    }
    if (p === "/claude/sessions") return send(res, 200, await claudeSessions(+(q.get("limit") || 150)));
    if (p === "/claude/transcript") return send(res, 200, await claudeTranscript(q));
    if (p === "/claude/permissions") {
      try { return send(res, 200, req.method === "POST" ? await writePerms(await readBody(req)) : await readPerms(q.get("cwd"))); }
      catch (e) { return send(res, e.status || 500, { error: e.message }); }
    }
    if ((p === "/claude/rename" || p === "/claude/delete") && req.method === "POST") {
      const b = await readBody(req);
      return send(res, 200, p === "/claude/rename" ? await renameClaude(b) : await deleteClaude(b));
    }
    if (p === "/cc/list") return send(res, 200, await ccList());
    if (p === "/cc/stream") {
      const id = q.get("id");
      if (!/^[0-9a-f]{8}$/.test(id || "")) return send(res, 400, { error: "bad id" });
      let up;
      try { up = await hostReq(id, "GET", "/stream", undefined, { stream: true }); } catch (e) { return send(res, 404, { error: e.message }); }
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" });
      up.pipe(res);
      req.on("close", () => up.destroy());
      return;
    }
    if (req.method === "POST" && p.startsWith("/cc/")) {
      const b = await readBody(req, 32 << 20);
      if (p === "/cc/start") return send(res, 200, await startCc(b));
      if (!/^[0-9a-f]{8}$/.test(b.id || "")) return send(res, 400, { error: "bad id" });
      const route = { "/cc/send": "/send", "/cc/permission": "/permission", "/cc/control": "/control", "/cc/stop": "/stop", "/cc/bus": "/busreply" }[p];
      if (!route) return send(res, 404, { error: "not found" });
      try { return send(res, 200, await hostReq(b.id, "POST", route, b)); } catch (e) { return send(res, e.status || 500, { error: e.message }); }
    }
    if (p === "/term/list") return send(res, 200, [...terms].map(([id, t]) => ({ id, title: t.title, cwd: t.cwd, kind: t.kind, sessionId: t.sessionId, started: t.started, exited: t.exited, code: t.code })));
    if (p === "/term/stream") {
      const t = terms.get(q.get("id"));
      if (!t) return send(res, 404, { error: "That terminal has ended." });
      res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-cache" });
      for (const c of t.scroll) res.write(c);
      if (t.exited) return res.end();
      t.listeners.add(res);
      req.on("close", () => t.listeners.delete(res));
      return;
    }
    if (p === "/term/input" && req.method === "POST") {
      const t = terms.get(q.get("id"));
      if (!t || t.exited) return send(res, 404, { error: "That terminal has ended." });
      req.on("data", (c) => t.proc.stdin.write(c));
      req.on("end", () => send(res, 200, { ok: true }));
      return;
    }
    if (req.method === "POST" && p.startsWith("/term/")) {
      const b = await readBody(req);
      if (p === "/term/start") return send(res, 200, startTerm(b));
      const t = terms.get(b.id);
      if (!t) return send(res, 404, { error: "That terminal has ended." });
      if (p === "/term/resize") { if (!t.exited) t.proc.stdio[3].write(JSON.stringify({ cols: b.cols, rows: b.rows }) + "\n"); return send(res, 200, { ok: true }); }
      if (p === "/term/kill") { t.proc.kill("SIGTERM"); return send(res, 200, { ok: true }); }
    }
    if (req.method === "POST" && p.startsWith("/remote/")) {
      const b = await readBody(req, 64 << 20);
      if (p === "/remote/fs") return send(res, 200, await remoteFs(b));
      if (p === "/remote/exec") return await remoteExec(req, res, b);
    }
    if (req.method === "POST" && p.startsWith("/models/")) {
      const b = await readBody(req);
      if (p === "/models/pull") {
        // Stream Ollama's progress lines straight back.
        const r = await fetch(OLLAMA + "/api/pull", { method: "POST", body: JSON.stringify({ model: b.model, stream: true }) });
        if (!r.ok || !r.body) return send(res, 502, { error: `Ollama refused (HTTP ${r.status})` });
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        for await (const chunk of r.body) res.write(chunk);
        return res.end();
      }
      if (p === "/models/delete") {
        const tags = await ollama("/api/tags", null, 5000).catch(() => ({ models: [] }));
        for (const m of tags.models || []) if (isCtxAlias(m.name) && m.name.replace(ALIAS_RE, "") === b.model) { await fetch(OLLAMA + "/api/delete", { method: "DELETE", body: JSON.stringify({ model: m.name }) }).catch(() => {}); aliasesMade.delete(m.name); }
        if (cfg.ctxProfiles) delete cfg.ctxProfiles[b.model];
        await fetch(OLLAMA + "/api/delete", { method: "DELETE", body: JSON.stringify({ model: b.model }) }); return send(res, 200, await ollamaStatus());
      }
      if (p === "/models/ctxprofile") { const r = await ctxProfile(b.model, !!b.force, b.userMax); if (llama.model === b.model) await stopLlama(); return send(res, 200, r); }
      if (p === "/models/engine") {
        cfg.engines ||= {}; cfg.llamaBudget ||= {}; cfg.llamaKv ||= {};
        if (b.engine === "llama" || b.engine === "llama-pool") { if (!llamaBin()) throw new Error("No llama.cpp server on this PC (it comes with Ollama)."); cfg.engines[b.model] = b.engine; } else delete cfg.engines[b.model];
        if (b.kv) { if (["q8_0", "q4_0", "f16"].includes(b.kv)) cfg.llamaKv[b.model] = b.kv; }
        if (b.budget !== undefined) { if (b.budget === null || b.budget === "" || +b.budget < 0) delete cfg.llamaBudget[b.model]; else cfg.llamaBudget[b.model] = Math.floor(+b.budget); }
        saveCfg();
        if (llama.model === b.model) await stopLlama(); // restarts with the new settings on the next request
        return send(res, 200, { engine: engineOf(b.model), budget: cfg.llamaBudget[b.model] ?? null, kv: cfg.llamaKv[b.model] || "q8_0", available: !!llamaBin(), pool: await poolUp(cfg.llamaRpc || RPC_DEFAULT) });
      }
      if (p === "/models/load" || p === "/models/unload") await stopLlama(); // Ollama gets the GPU back
      if (p === "/models/load" && b.stream) return await loadWithProgress(res, b);
      if (p === "/models/load") {
        const body = { model: b.model, prompt: "", stream: false, keep_alive: b.keepAlive ?? -1 };
        if (b.numCtx) body.options = { num_ctx: b.numCtx };
        try { await ollama("/api/generate", body, 10 * 60e3); }
        catch (e) {
          // Ollama only says "unable to load model"; the reason is in its log.
          const svc = await ollamaService();
          const log = (await run("journalctl", [...(svc.scope === "user" ? ["--user"] : []), "-u", "ollama", "-n", "80", "--no-pager"])).out;
          const why = (log.match(/unknown model architecture: '[^']+'/g) || []).pop() || (log.match(/out of memory[^\n]*/gi) || []).pop();
          throw new Error(why ? `${e.message} — ${why}` : e.message);
        }
        return send(res, 200, await ollamaStatus());
      }
      if (p === "/models/unload") { await ollama("/api/generate", { model: b.model, keep_alive: 0, stream: false }, 60e3); return send(res, 200, await ollamaStatus()); }
      if (p === "/models/show") return send(res, 200, await ollama("/api/show", { model: b.model }));
      if (p === "/models/service") return send(res, 200, await ollamaControl(b.action));
      if (p === "/models/storage") return send(res, 200, await setOllamaStorage(b));
      if (p === "/models/update") return send(res, 200, await ollamaUpdate());
      if (p === "/models/hf/search") return send(res, 200, await hfSearch(b.q));
      if (p === "/models/hf/files") return send(res, 200, await hfFiles(b.repo));
      if (p === "/models/hf/download") return await hfDownload(res, b);
      if (p === "/models/import") return await ollamaImport(res, b);
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    if (!res.headersSent) send(res, e.status || (e.code === "ENOENT" ? 404 : e.code === "EACCES" || e.code === "EPERM" ? 403 : 500), { error: e.code === "EACCES" || e.code === "EPERM" ? "Permission denied." : e.code === "ENOENT" ? "Not found." : e.message });
    else res.destroy();
  }
});

// ---- Remote tools for Pi chats whose security level lets them work on this PC (see studio-ext/pi-studio.ts).
// With a `root` ("Folder only"), commands run in a bubblewrap sandbox that can only see and write that folder,
// and file operations outside it are refused.
const BWRAP = ["/usr/bin/bwrap", "/bin/bwrap"].find((x) => fs.existsSync(x)) || null;
function sandboxArgs(root, cwd, net = true) {
  const a = ["--die-with-parent", "--new-session", "--unshare-all", ...(net ? ["--share-net"] : []), "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/run"];
  for (const d of ["/usr", "/etc", "/opt"]) if (fs.existsSync(d)) a.push("--ro-bind", d, d);
  for (const l of ["/bin", "/sbin", "/lib", "/lib64"]) {
    try { const st = fs.lstatSync(l); if (st.isSymbolicLink()) a.push("--symlink", fs.readlinkSync(l), l); else a.push("--ro-bind", l, l); } catch {}
  }
  for (const d of ["/run/systemd/resolve"]) if (fs.existsSync(d)) a.push("--ro-bind", d, d); // DNS
  a.push("--bind", root, root, "--setenv", "HOME", root, "--chdir", cwd);
  return a;
}
async function inRoot(p, root) {
  const target = path.resolve(String(p || "."));
  if (!root) return target;
  const rr = await fsp.realpath(root);
  let probe = target;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const real = path.join(await fsp.realpath(probe), path.relative(probe, target));
  if (real !== rr && !real.startsWith(rr + path.sep)) throw Object.assign(new Error(`That's outside the folder this chat may use (${root}).`), { status: 403 });
  return real;
}
async function remoteFs(b) {
  const root = b.root ? expand(b.root) : null;
  const p = await inRoot(b.path ?? b.cwd ?? root ?? os.homedir(), root);
  switch (b.op) {
    case "read": return { data: (await fsp.readFile(p)).toString("base64") };
    case "write": await fsp.writeFile(p, String(b.text ?? "")); return { ok: true };
    case "mkdir": await fsp.mkdir(p, { recursive: true }); return { ok: true };
    case "access": await fsp.access(p, b.write ? fs.constants.R_OK | fs.constants.W_OK : fs.constants.R_OK); return { ok: true };
    case "exists": return { exists: fs.existsSync(p) };
    case "stat": { const st = await fsp.stat(p); return { isDirectory: st.isDirectory(), size: st.size }; }
    case "readdir": return { names: await fsp.readdir(p) };
    case "imageType": {
      const fh = await fsp.open(p, "r"); const head = Buffer.alloc(12); await fh.read(head, 0, 12, 0); await fh.close();
      const mime = head[0] === 0x89 && head[1] === 0x50 ? "image/png" : head[0] === 0xff && head[1] === 0xd8 ? "image/jpeg" : head.toString("ascii", 0, 3) === "GIF" ? "image/gif" : head.toString("ascii", 8, 12) === "WEBP" ? "image/webp" : null;
      return { mime };
    }
    case "glob": {
      const ignore = new Set(["node_modules", ".git", ...(b.ignore || []).map((x) => String(x).replace(/^\*\*\/|\/\*\*$/g, ""))]);
      const pat = String(b.pattern || "*").replace(/^(?:\.\/)+/, ""), limit = Math.max(1, Math.min(5000, +b.limit || 1000));
      const out = [], deadline = Date.now() + 8000;
      const walk = async (dir, rel) => {
        if (out.length >= limit || Date.now() > deadline) return;
        let ents; try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          if (ignore.has(e.name)) continue;
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) await walk(path.join(dir, e.name), r);
          else if (pat.includes("/") ? path.matchesGlob(r, pat) : path.matchesGlob(e.name, pat)) { out.push(path.join(p, r)); if (out.length >= limit) return; }
        }
      };
      await walk(p, "");
      return { files: out };
    }
  }
  throw new Error(`unknown op ${b.op}`);
}
async function remoteExec(req, res, b) {
  const root = b.root ? expand(b.root) : null;
  let cwd = await inRoot(b.cwd || root || os.homedir(), root);
  if (!root && !fs.existsSync(cwd)) cwd = os.homedir(); // never fail a command over a missing starting folder
  const net = b.net !== false; // "Internet for tools: Off" runs the command with no network at all
  if ((root || !net) && !BWRAP) throw new Error(`This PC has no bubblewrap (bwrap), so it can't ${root ? "sandbox commands" : "turn off the internet for commands"}. Install bubblewrap, or change the security setting.`);
  const shell = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  const [cmd, args] = root ? [BWRAP, [...sandboxArgs(await fsp.realpath(root), cwd, net), shell, "-lc", String(b.command)]]
    : !net ? [BWRAP, ["--dev-bind", "/", "/", "--unshare-net", "--die-with-parent", "--chdir", cwd, "--", shell, "-lc", String(b.command)]]
    : [shell, ["-lc", String(b.command)]];
  const child = spawn(cmd, args, { cwd, env: { ...process.env, TERM: "dumb" }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  const kill = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
  const t = b.timeout ? setTimeout(() => { res.write(JSON.stringify({ d: Buffer.from(`\n[timed out after ${b.timeout}s]\n`).toString("base64") }) + "\n"); kill(); }, b.timeout * 1000) : null;
  const out = (c) => res.write(JSON.stringify({ d: c.toString("base64") }) + "\n");
  child.stdout.on("data", out); child.stderr.on("data", out);
  res.on("close", () => { if (child.exitCode == null) kill(); });
  child.on("error", (e) => { clearTimeout(t); if (!res.writableEnded) res.end(JSON.stringify({ d: Buffer.from(String(e.message)).toString("base64"), exit: 127 }) + "\n"); });
  child.on("close", (code, sig) => { clearTimeout(t); if (!res.writableEnded) res.end(JSON.stringify({ exit: code ?? (sig ? 128 + (os.constants.signals[sig] || 9) : 1) }) + "\n"); });
}

// ---- Chat-tool relay for programs on this PC that aren't Pi Studio chats (e.g. Antigravity via its MCP tools).
// They post to a private Unix socket (only this user can open it); Pi Studio's server listens on /bus/stream,
// delivers the request (list chats / message a chat) and answers on /bus/reply.
const BUS_SOCK = path.join(os.homedir(), ".config", "pi-node", "bus.sock");
const relay = { listeners: new Set(), waiting: new Map(), seq: 1 };
function relayRequest(b) {
  return new Promise((resolve) => {
    if (!relay.listeners.size) return resolve({ error: "Pi Studio's server isn't connected to this PC right now, so your other chats can't be reached." });
    const reqId = `relay-${Date.now().toString(36)}-${relay.seq++}`;
    const ev = { type: "pi_bus", reqId, kind: b.kind, args: b.args || {}, from: b.from || {} };
    const t = setTimeout(() => { if (relay.waiting.delete(reqId)) resolve({ error: "No answer from the other chat within 30 minutes." }); }, 30 * 60e3);
    relay.waiting.set(reqId, { ev, done: (r) => { clearTimeout(t); resolve(r); } });
    for (const r of relay.listeners) r.write(JSON.stringify(ev) + "\n");
  });
}
function startBusRelay() {
  try { fs.mkdirSync(path.dirname(BUS_SOCK), { recursive: true }); fs.unlinkSync(BUS_SOCK); } catch {}
  const srv = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/bus") return send(res, 404, { error: "not found" });
    try { send(res, 200, await relayRequest(await readBody(req))); } catch (e) { send(res, 500, { error: e.message }); }
  });
  srv.listen(BUS_SOCK, () => { try { fs.chmodSync(BUS_SOCK, 0o600); } catch {} });
  srv.on("error", (e) => console.error("Chat-tool relay unavailable:", e.message));
}

// One unexpected error (a broken download stream, say) must not take the whole agent down.
process.on("uncaughtException", (e) => console.error("Unexpected error (kept running):", e));
process.on("unhandledRejection", (e) => console.error("Unhandled rejection (kept running):", e));
loadCfg();
saveCfg();
startBusRelay();
server.listen(cfg.port, cfg.bind, () => {
  console.log(`Pi Studio PC agent ${VERSION} on ${cfg.bind}:${cfg.port} as "${cfg.name}" (${cfg.tokens.length} paired hub${cfg.tokens.length === 1 ? "" : "s"})`);
  if (!cfg.tokens.length) newCode();
});
try { fs.unlinkSync(CTL); } catch {}
net.createServer((c) => c.on("data", (d) => {
  const w = d.toString().trim();
  if (w === "pair") { const pr = newCode(); c.end(`Pairing code for ${cfg.name}: ${pr.code} (valid 30 minutes)\n`); }
  else c.end("unknown\n");
})).on("error", (e) => console.error(`(pairing socket unavailable: ${e.message}; restart the agent to get a new code)`)).listen(CTL, () => fs.chmodSync(CTL, 0o600));
process.on("SIGTERM", () => process.exit(0));
