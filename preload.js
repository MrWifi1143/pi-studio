// Exposes one small bridge: call(name, args) and on(channel, fn).
// The browser/remote build provides the same `window.bridge` over WebSocket.
const { contextBridge, ipcRenderer } = require("electron");

const listeners = new Map();
ipcRenderer.on("evt", (_e, channel, payload) => {
  for (const fn of listeners.get(channel) || []) { try { fn(payload); } catch (err) { console.error(err); } }
});

contextBridge.exposeInMainWorld("bridge", {
  desktop: true,
  call: async (name, args) => {
    const r = await ipcRenderer.invoke("api", name, args);
    if (r && r.__error) throw new Error(r.__error);
    return r ? r.value : undefined;
  },
  on: (channel, fn) => {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(fn);
    return () => listeners.get(channel).delete(fn);
  },
});
