// Pi Studio desktop entry point.
// "client" (default): a fast local UI connected to your Pi Studio server, exactly like the phone app,
//                     so everything — Recents, Claude Code chats, approvals, direct chats — is shared.
// "hub":              runs Pi and everything else on this computer (no server needed) — see main.js.
const { app, BrowserWindow, ipcMain, shell, Notification } = require("electron");
const path = require("path");
const fs = require("fs");

const CFG = () => path.join(app.getPath("userData"), "client.json");
let cfg = { mode: "client", server: null };
try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(CFG(), "utf8")) }; } catch {}
const save = () => { fs.mkdirSync(path.dirname(CFG()), { recursive: true }); fs.writeFileSync(CFG(), JSON.stringify(cfg, null, 2)); };
const mode = process.env.PI_STUDIO_MODE || cfg.mode;

if (mode === "hub") {
  require("./main.js");
} else {
  let win = null;
  ipcMain.on("client:getServer", (e) => { e.returnValue = cfg.server || ""; });
  ipcMain.on("client:saveServer", (e, url) => { cfg.server = url || null; save(); e.returnValue = true; });
  ipcMain.on("client:setMode", (_e, m) => { cfg.mode = m === "hub" ? "hub" : "client"; save(); app.relaunch(); app.exit(0); });
  ipcMain.handle("client:openExternal", (_e, url) => (/^https?:\/\//.test(url) ? shell.openExternal(url) : false));
  ipcMain.handle("client:notify", (_e, { title, body }) => {
    const n = new Notification({ title, body, icon: path.join(__dirname, "renderer", "icon-192.png") });
    n.on("click", () => { win?.show(); win?.focus(); });
    n.show();
  });
  ipcMain.handle("client:download", (_e, url) => { if (/^(https?:\/\/|data:)/.test(url)) win?.webContents.downloadURL(url); }); // data: = a chat image
  ipcMain.handle("client:screenshot", async () => {
    if (!win) return null;
    let img = await win.webContents.capturePage();
    const { width } = img.getSize();
    if (width > 1280) img = img.resize({ width: 1280 });
    return img.toJPEG(78).toString("base64");
  });
  // Update: download the new AppImage next to the running one, swap it in, restart.
  ipcMain.handle("client:installUpdate", async (_e, url) => {
    const target = process.env.APPIMAGE;
    const tell = (n, t) => win?.webContents.send("client:appEvent", n, t);
    if (!target || !/^https?:\/\//.test(url)) { tell("update-failed", "Not running as an AppImage — download it from the server instead."); return false; }
    const tmp = path.join(path.dirname(target), `.${path.basename(target)}.update`);
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const total = +res.headers.get("content-length") || 0;
      const out = fs.createWriteStream(tmp);
      let got = 0, last = 0;
      for await (const chunk of res.body) {
        got += chunk.length;
        if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
        if (total && Date.now() - last > 400) { last = Date.now(); tell("update-progress", String(Math.round((got / total) * 100))); }
      }
      await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
      if (total && got !== total) throw new Error("download was cut short");
      fs.chmodSync(tmp, 0o755);
      fs.renameSync(tmp, target);
      tell("update-ready", "");
      setTimeout(() => { app.relaunch({ execPath: target, args: process.argv.slice(1) }); app.exit(0); }, 800);
      return true;
    } catch (e) { try { fs.unlinkSync(tmp); } catch {} tell("update-failed", e.message); return false; }
  });
  ipcMain.on("client:win", (_e, a) => { if (!win) return; if (a === "min") win.minimize(); else if (a === "max") win.isMaximized() ? win.unmaximize() : win.maximize(); else if (a === "close") win.close(); });

  app.whenReady().then(() => {
    win = new BrowserWindow({
      width: 1440, height: 900, minWidth: 420, minHeight: 560, frame: false, backgroundColor: "#070d16", title: "Pi Studio",
      icon: path.join(__dirname, "renderer", "icon-512.png"),
      webPreferences: { preload: path.join(__dirname, "preload-client.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    win.loadFile(path.join(__dirname, "renderer", "index.html"));
    win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: "deny" }; });
    win.webContents.on("will-navigate", (e, url) => { if (!url.startsWith("file://")) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); } });
  });
  app.on("window-all-closed", () => app.quit());
}
