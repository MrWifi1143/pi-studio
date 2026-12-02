// Desktop client mode: the same "app" interface the Android app provides (see renderer/bridge-app.js).
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("PiStudioApp", {
  platform: () => "desktop",
  isDesktop: true,
  getServer: () => ipcRenderer.sendSync("client:getServer"),
  saveServer: (url) => ipcRenderer.sendSync("client:saveServer", url),
  openExternal: (url) => ipcRenderer.invoke("client:openExternal", url),
  notify: (title, body) => ipcRenderer.invoke("client:notify", { title, body }),
  download: (url) => ipcRenderer.invoke("client:download", url),
  installUpdate: (url) => ipcRenderer.invoke("client:installUpdate", url),
  screenshot: () => ipcRenderer.invoke("client:screenshot"),
  onAppEvent: (fn) => ipcRenderer.on("client:appEvent", (_e, name, text) => fn(name, text)),
  setMode: (m) => ipcRenderer.send("client:setMode", m),
  minimize: () => ipcRenderer.send("client:win", "min"),
  maximize: () => ipcRenderer.send("client:win", "max"),
  close: () => ipcRenderer.send("client:win", "close"),
});
