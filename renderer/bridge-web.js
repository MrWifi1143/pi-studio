// Browser / phone version of window.bridge (the desktop app gets it from preload.js).
// Talks to the Pi Studio hub over WebSocket and handles first-time pairing.
(function () {
  if (window.bridge) return;
  const TOKEN_KEY = "pistudio.token";
  const listeners = new Map();
  const pending = new Map();
  let ws = null, seq = 1, queue = [], everConnected = false;

  const emit = (ch, p) => { for (const fn of listeners.get(ch) || []) { try { fn(p); } catch (e) { console.error(e); } } };

  function connect() {
    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) return showPairing();
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?token=${encodeURIComponent(token)}`);
    ws.onopen = () => {
      if (focus) ws.send(JSON.stringify({ t: "focus", ...focus }));
      hideOverlay();
      if (everConnected) return location.reload(); // state may have moved on while we were away
      everConnected = true;
      for (const m of queue) ws.send(m);
      queue = [];
    };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.t === "res") {
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        m.error ? p.reject(new Error(m.error)) : p.resolve(m.value);
      } else if (m.t === "evt") emit(m.channel, m.payload);
    };
    ws.onclose = (e) => {
      for (const p of pending.values()) p.reject(new Error("Disconnected from Pi Studio"));
      pending.clear();
      if (e.code === 4401) { localStorage.removeItem(TOKEN_KEY); return showPairing("This device isn't paired (or was removed). Enter a new code."); }
      showOverlay("Reconnecting to Pi Studio…");
      setTimeout(connect, 2000);
    };
  }

  let focus = null;
  window.bridge = {
    desktop: false,
    focus(f) { focus = f; if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: "focus", ...f })); },
    call(name, args) {
      return new Promise((resolve, reject) => {
        const id = seq++;
        pending.set(id, { resolve, reject });
        const msg = JSON.stringify({ t: "call", id, name, args });
        if (ws && ws.readyState === 1) ws.send(msg); else queue.push(msg);
      });
    },
    on(ch, fn) {
      if (!listeners.has(ch)) listeners.set(ch, new Set());
      listeners.get(ch).add(fn);
      return () => listeners.get(ch).delete(fn);
    },
  };

  // ---- overlay (pairing / reconnecting) ----
  function overlayEl() {
    let o = document.getElementById("pair-overlay");
    if (!o) {
      o = document.createElement("div");
      o.id = "pair-overlay";
      o.className = "pair-overlay";
      (document.body || document.documentElement).appendChild(o);
    }
    return o;
  }
  function hideOverlay() { document.getElementById("pair-overlay")?.remove(); }
  function showOverlay(text) {
    const o = overlayEl();
    o.innerHTML = "";
    const card = document.createElement("div");
    card.className = "pair-card";
    card.innerHTML = `<div class="moon small"></div><p></p>`;
    card.querySelector("p").textContent = text;
    o.appendChild(card);
  }
  function showPairing(message) {
    const o = overlayEl();
    o.innerHTML = `
      <form class="pair-card">
        <div class="moon"></div>
        <h1>Connect to Pi Studio</h1>
        <p class="sub"></p>
        <input class="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="123456" />
        <input class="dev" placeholder="Name this device (e.g. My phone)" />
        <button class="primary-btn" type="submit">Pair this device</button>
        <p class="err"></p>
        <p class="hint">Get a code from any device that's already paired (<b>Models &amp; connections → Remote access → Pair a device</b>). On a server, the first code is in its log, and <code>node server.js pair</code> makes a new one.</p>
      </form>`;
    o.querySelector(".sub").textContent = message || `Enter the 6-digit pairing code for ${location.host}.`;
    const dev = o.querySelector(".dev");
    dev.value = /Android/i.test(navigator.userAgent) ? "Android phone" : /iPhone|iPad/i.test(navigator.userAgent) ? "iPhone" : "Browser";
    // Opened from a pairing QR ("/#pair=123456"): fill the code in and pair straight away.
    const fromQr = (location.hash.match(/^#pair=(\d{6})$/) || [])[1];
    if (fromQr) { o.querySelector(".code").value = fromQr; history.replaceState(null, "", location.pathname); setTimeout(() => o.querySelector("form").requestSubmit(), 50); }
    o.querySelector("form").onsubmit = async (e) => {
      e.preventDefault();
      const err = o.querySelector(".err");
      err.textContent = "";
      try {
        const r = await fetch("/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: o.querySelector(".code").value, deviceName: dev.value }) });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || "Pairing failed");
        localStorage.setItem(TOKEN_KEY, j.token);
        location.reload();
      } catch (ex) { err.textContent = ex.message; }
    };
    setTimeout(() => o.querySelector(".code").focus(), 50);
    o.querySelector(".code").addEventListener("input", (ev) => { if (ev.target.value.replace(/\D/g, "").length === 6) o.querySelector("form").requestSubmit(); });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", connect); else connect();
})();
