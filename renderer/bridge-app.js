// Pi Studio Android app bridge. The UI ships inside the app (no streaming from a computer).
//  • "This phone" agent: chats directly with Claude / OpenAI / OpenRouter using keys stored on the phone,
//    speaking the same event protocol as Pi so the normal chat screen works unchanged.
//  • When a server is connected, its agents, local models, Computers and remote features appear too.
(function () {
  if (window.bridge || location.protocol !== "file:" || !window.PiStudioApp) return;

  const PHONE = "phone";
  const PLATFORM = (window.PiStudioApp.platform && window.PiStudioApp.platform()) || "android";
  const DIRECT_NAME = PLATFORM === "desktop" ? "This computer" : "This phone";
  const DEVICE = PLATFORM === "desktop" ? "PC" : PLATFORM === "ios" ? "iPhone" : "Android phone";
  const LS = window.localStorage;
  const listeners = new Map();
  const emit = (ch, p) => { for (const fn of listeners.get(ch) || []) { try { fn(p); } catch (e) { console.error(e); } } };
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

  // ------------------------------------------------------------ storage (IndexedDB for chats)
  const dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open("pistudio", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("convs", { keyPath: "id" });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  const tx = async (mode, fn) => { const db = await dbp; return new Promise((res, rej) => { const t = db.transaction("convs", mode); const s = t.objectStore("convs"); const out = fn(s); t.oncomplete = () => res(out instanceof IDBRequest ? out.result : out); t.onerror = () => rej(t.error); }); };
  const localGet = (id) => tx("readonly", (s) => s.get(id));
  const localPut = (c) => tx("readwrite", (s) => s.put(c));
  const localDel = (id) => tx("readwrite", (s) => s.delete(id));
  const localAll = () => tx("readonly", (s) => s.getAll());
  // When connected, chats live on the server too, so every device sees and can continue them.
  const online = () => remoteState === "on";
  async function getConv(id) {
    if (online()) {
      try {
        const r = await remoteCall("chatGet", { id });
        const l = await localGet(id);
        if (r && (!l || r.updated >= l.updated)) { await localPut(r); return r; }
      } catch {}
    }
    return localGet(id);
  }
  async function putConv(c) {
    c.device = c.device || DEVICE;
    await localPut(c);
    if (online() && c.messages.length) {
      remoteCall("chatPut", { chat: { ...c, device: DEVICE } }).then(async (r) => { if (r && r.newer) await localPut(r.newer); }).catch(() => {});
    }
  }
  async function delConv(id) { await localDel(id); if (online()) await remoteCall("chatDelete", { id }).catch(() => {}); }
  async function allConvs() { return localAll(); }
  async function syncUp() {
    // Push chats made while offline.
    for (const c of await localAll()) if (c.messages.length) await remoteCall("chatPut", { chat: { ...c, device: c.device || DEVICE } }).catch(() => {});
  }

  // ------------------------------------------------------------ providers
  const PROVIDERS = {
    anthropic: { name: "Claude (Anthropic)", keyUrl: "https://console.anthropic.com/settings/keys" },
    openai: { name: "OpenAI", base: "https://api.openai.com/v1", keyUrl: "https://platform.openai.com/api-keys" },
    openrouter: { name: "OpenRouter", base: "https://openrouter.ai/api/v1", keyUrl: "https://openrouter.ai/keys" },
  };
  const keys = () => { try { return JSON.parse(LS.getItem("pistudio.keys") || "{}"); } catch { return {}; } };
  const setKeys = (k) => LS.setItem("pistudio.keys", JSON.stringify(k));
  let modelCache = null;
  async function listModels(force) {
    if (modelCache && !force) return modelCache;
    const k = keys(), out = [];
    await Promise.all(Object.entries(k).map(async ([prov, key]) => {
      if (!key) return;
      try {
        if (prov === "anthropic") {
          const r = await fetch("https://api.anthropic.com/v1/models?limit=100", { headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" } });
          const j = await r.json();
          for (const m of j.data || []) out.push({ id: m.id, name: m.display_name || m.id, provider: "anthropic", api: "anthropic-messages", reasoning: true, input: ["text", "image"], contextWindow: 200000 });
        } else {
          const r = await fetch(`${PROVIDERS[prov].base}/models`, { headers: { authorization: `Bearer ${key}` } });
          const j = await r.json();
          let list = j.data || [];
          if (prov === "openai") list = list.filter((m) => /^(gpt|o\d|chatgpt)/.test(m.id) && !/audio|realtime|tts|transcribe|image|search|embedding/.test(m.id));
          for (const m of list) out.push({ id: m.id, name: m.name || m.id, provider: prov, api: "openai-completions", reasoning: false, input: ["text", ...(m.architecture?.input_modalities?.includes("image") ? ["image"] : [])], contextWindow: m.context_length || 128000 });
        }
      } catch (e) { console.warn("models", prov, e); }
    }));
    modelCache = out;
    return out;
  }

  // ------------------------------------------------------------ the phone agent (Pi-compatible)
  const st = { convId: LS.getItem("pistudio.phone.conv") || null, model: null, thinking: LS.getItem("pistudio.phone.thinking") || "off", busy: false, ctrl: null, lastText: null };
  try { st.model = JSON.parse(LS.getItem("pistudio.phone.model") || "null"); } catch {}
  const ev = (rec) => emit("pi:event", { agentId: PHONE, rec });
  const status = () => ({ id: PHONE, name: DIRECT_NAME, workspace: "", color: "#9ccbfb", busy: st.busy, running: true, model: st.model ? `${st.model.provider}/${st.model.id}` : null, phone: true });
  const setBusy = (b) => { st.busy = b; emit("agent:status", status()); };
  async function current() {
    let c = st.convId && (await getConv(st.convId));
    if (!c) { c = { id: "phone:" + uid(), name: null, created: Date.now(), updated: Date.now(), messages: [] }; st.convId = c.id; LS.setItem("pistudio.phone.conv", c.id); }
    return c;
  }
  async function ensureModel() {
    if (st.model) return st.model;
    const ms = await listModels();
    st.model = ms.find((m) => /sonnet/.test(m.id)) || ms[0] || null;
    if (st.model) LS.setItem("pistudio.phone.model", JSON.stringify(st.model));
    return st.model;
  }
  const BUDGET = { off: 0, minimal: 1024, low: 2048, medium: 8000, high: 16000 };
  function toAnthropic(messages) {
    return messages.filter((m) => m.role === "user" || m.role === "assistant").map((m) => {
      if (m.role === "user") {
        const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content.map((b) => b.type === "image" ? { type: "image", source: { type: "base64", media_type: b.mimeType, data: b.data } } : { type: "text", text: b.text });
        return { role: "user", content };
      }
      const text = m.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
      return { role: "assistant", content: text || "(no reply)" };
    });
  }
  function toOpenAI(messages) {
    const out = [{ role: "system", content: `You are a helpful assistant in Pi Studio on the user's ${PLATFORM === "desktop" ? "computer" : "phone"}. Format answers with Markdown.` }];
    for (const m of messages) {
      if (m.role === "user") out.push({ role: "user", content: typeof m.content === "string" ? m.content : m.content.map((b) => b.type === "image" ? { type: "image_url", image_url: { url: `data:${b.mimeType};base64,${b.data}` } } : { type: "text", text: b.text }) });
      else if (m.role === "assistant") out.push({ role: "assistant", content: m.content.filter((b) => b.type === "text").map((b) => b.text).join("\n") });
    }
    return out;
  }
  async function* sse(res) {
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
        if (data && data !== "[DONE]") { try { yield JSON.parse(data); } catch {} }
      }
    }
  }
  function captureLimits(res, provider, model) {
    const hd = {};
    res.headers.forEach((v, k) => { if (/ratelimit|retry-after/i.test(k)) hd[k] = v; });
    if (Object.keys(hd).length) { phoneLimits[provider] = { provider, model, status: res.status, headers: hd, at: Date.now() }; emit("limits", { ...remoteLimits, ...phoneLimits }); }
  }
  const phoneLimits = {};
  let remoteLimits = {};

  async function runPrompt(text, images) {
    const model = await ensureModel();
    if (!model) throw new Error("Add an API key first (Models & connections → This phone).");
    const key = keys()[model.provider];
    const conv = await current();
    const userMsg = { role: "user", content: images?.length ? [{ type: "text", text }, ...images] : text, timestamp: Date.now() };
    conv.messages.push(userMsg);
    if (!conv.name) conv.name = null;
    await putConv(conv);
    setBusy(true);
    ev({ type: "agent_start" });
    ev({ type: "message_end", message: userMsg });
    const asst = { role: "assistant", content: [], provider: model.provider, model: model.id, api: model.api, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "stop", timestamp: Date.now() };
    ev({ type: "message_start", message: { role: "assistant", provider: model.provider, model: model.id, content: [] } });
    const ctrl = new AbortController();
    st.ctrl = ctrl;
    try {
      if (model.provider === "anthropic") {
        const budget = BUDGET[st.thinking] || 0;
        const body = { model: model.id, max_tokens: budget ? budget + 8000 : 8192, stream: true, system: `You are Claude, chatting in Pi Studio on the user's ${PLATFORM === "desktop" ? "computer" : "phone"}. Format answers with Markdown.`, messages: toAnthropic(conv.messages) };
        if (budget) body.thinking = { type: "enabled", budget_tokens: budget };
        const res = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", signal: ctrl.signal, headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true", "content-type": "application/json" }, body: JSON.stringify(body) });
        captureLimits(res, "anthropic", model.id);
        if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error?.message || `Anthropic answered ${res.status}`); }
        for await (const e of sse(res)) {
          if (e.type === "message_start") { asst.usage.input = e.message.usage?.input_tokens || 0; asst.usage.cacheRead = e.message.usage?.cache_read_input_tokens || 0; }
          else if (e.type === "content_block_start") {
            const b = e.content_block.type === "thinking" ? { type: "thinking", thinking: "" } : e.content_block.type === "text" ? { type: "text", text: "" } : null;
            asst.content[e.index] = b || { type: "other" };
            if (b) ev({ type: "message_update", assistantMessageEvent: { type: b.type === "thinking" ? "thinking_start" : "text_start", contentIndex: e.index } });
          } else if (e.type === "content_block_delta") {
            const b = asst.content[e.index];
            if (e.delta.type === "text_delta") { b.text += e.delta.text; ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: e.index, delta: e.delta.text } }); }
            else if (e.delta.type === "thinking_delta") { b.thinking += e.delta.thinking; ev({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: e.index, delta: e.delta.thinking } }); }
          } else if (e.type === "content_block_stop") {
            const b = asst.content[e.index];
            if (b?.type === "text") ev({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: e.index, content: b.text } });
            if (b?.type === "thinking") ev({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: e.index, content: b.thinking } });
          } else if (e.type === "message_delta") { asst.usage.output = e.usage?.output_tokens || asst.usage.output; if (e.delta?.stop_reason === "max_tokens") asst.stopReason = "length"; }
          else if (e.type === "error") throw new Error(e.error?.message || "stream error");
        }
      } else {
        const body = { model: model.id, stream: true, stream_options: { include_usage: true }, messages: toOpenAI(conv.messages) };
        const res = await fetch(`${PROVIDERS[model.provider].base}/chat/completions`, { method: "POST", signal: ctrl.signal, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-title": "Pi Studio" }, body: JSON.stringify(body) });
        captureLimits(res, model.provider, model.id);
        if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error?.message || `${model.provider} answered ${res.status}`); }
        const b = { type: "text", text: "" };
        asst.content[0] = b;
        ev({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
        for await (const e of sse(res)) {
          const d = e.choices?.[0]?.delta?.content;
          if (d) { b.text += d; ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: d } }); }
          if (e.usage) { asst.usage.input = e.usage.prompt_tokens || 0; asst.usage.output = e.usage.completion_tokens || 0; }
        }
        ev({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: b.text } });
      }
    } catch (e) {
      if (e.name === "AbortError") asst.stopReason = "aborted";
      else { asst.stopReason = "error"; asst.errorMessage = e.message; }
    }
    asst.content = asst.content.filter((b) => b && b.type !== "other");
    asst.usage.totalTokens = asst.usage.input + asst.usage.output;
    st.ctrl = null;
    st.lastText = asst.content.filter((b) => b.type === "text").map((b) => b.text).join("\n") || null;
    conv.messages.push(asst);
    conv.updated = Date.now();
    await putConv(conv);
    ev({ type: "message_end", message: asst });
    ev({ type: "turn_end", message: asst, toolResults: [] });
    ev({ type: "agent_end", messages: [userMsg, asst] });
    setBusy(false);
    ev({ type: "agent_settled", aborted: asst.stopReason === "aborted" });
  }

  async function phoneCmd(c) {
    const ok = (data) => ({ type: "response", command: c.type, success: true, data });
    const no = (error) => ({ type: "response", command: c.type, success: false, error });
    switch (c.type) {
      case "get_state": {
        const conv = await current();
        return ok({ model: await ensureModel(), thinkingLevel: st.thinking, isStreaming: st.busy, isCompacting: false, steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", sessionFile: conv.id, sessionId: conv.id, sessionName: conv.name || undefined, autoCompactionEnabled: false, messageCount: conv.messages.length, pendingMessageCount: 0 });
      }
      case "get_messages": return ok({ messages: (await current()).messages });
      case "get_available_models": return ok({ models: await listModels() });
      case "get_commands": return ok({ commands: [] });
      case "set_model": {
        const m = (await listModels()).find((x) => x.provider === c.provider && x.id === c.modelId);
        if (!m) return no("Model not found");
        st.model = m; LS.setItem("pistudio.phone.model", JSON.stringify(m)); emit("agent:status", status());
        return ok(m);
      }
      case "get_available_thinking_levels": return ok({ levels: st.model?.provider === "anthropic" ? ["off", "low", "medium", "high"] : ["off"] });
      case "set_thinking_level": st.thinking = c.level; LS.setItem("pistudio.phone.thinking", c.level); return ok();
      case "prompt": {
        if (st.busy) return no("Wait for the current reply to finish (or stop it).");
        if (c.message.startsWith("/")) return no("Slash commands need Pi — switch to one of your server's agents.");
        runPrompt(c.message, c.images).catch((e) => { setBusy(false); ev({ type: "agent_settled", aborted: false }); emit("toast", { type: "error", message: e.message }); });
        return ok({ disposition: "started" });
      }
      case "steer": case "follow_up": return no("The phone agent can't queue messages; wait for the reply.");
      case "abort": st.ctrl?.abort(); return ok();
      case "clear_queue": return ok({ steering: [], followUp: [] });
      case "new_session": st.convId = null; LS.removeItem("pistudio.phone.conv"); await current(); return ok({ cancelled: false });
      case "switch_session": { const cv = await getConv(c.sessionPath); if (!cv) return no("Chat not found"); st.convId = cv.id; LS.setItem("pistudio.phone.conv", cv.id); return ok({ cancelled: false }); }
      case "set_session_name": { const cv = await current(); cv.name = c.name; await putConv(cv); return ok(); }
      case "get_last_assistant_text": return ok({ text: st.lastText });
      case "get_session_stats": {
        const cv = await current();
        const as = cv.messages.filter((m) => m.role === "assistant");
        const t = as.reduce((a, m) => ({ input: a.input + (m.usage?.input || 0), output: a.output + (m.usage?.output || 0), cacheRead: a.cacheRead + (m.usage?.cacheRead || 0) }), { input: 0, output: 0, cacheRead: 0 });
        const last = as[as.length - 1];
        const win = st.model?.contextWindow || 200000;
        const used = last ? (last.usage?.input || 0) + (last.usage?.output || 0) : 0;
        return ok({ sessionFile: cv.id, sessionId: cv.id, userMessages: cv.messages.filter((m) => m.role === "user").length, assistantMessages: as.length, toolCalls: 0, toolResults: 0, totalMessages: cv.messages.length, tokens: { ...t, cacheWrite: 0, total: t.input + t.output }, cost: null, contextUsage: { tokens: used, contextWindow: win, percent: (used / win) * 100 } });
      }
      case "set_auto_compaction": case "set_auto_retry": case "set_steering_mode": case "set_follow_up_mode": return ok();
      default: return no("That needs Pi on your server — switch to one of the server's agents.");
    }
  }
  async function directChats() {
    // Local chats plus (when connected) every device's chats on the server, newest copy wins.
    const map = new Map();
    for (const c of await localAll()) {
      if (!c.messages.length) continue;
      const first = c.messages.find((m) => m.role === "user");
      const lastA = [...c.messages].reverse().find((m) => m.role === "assistant");
      const t = first ? (typeof first.content === "string" ? first.content : first.content.find((b) => b.type === "text")?.text || "") : "";
      map.set(c.id, { id: c.id, title: c.name || t.slice(0, 120) || "Chat", updated: c.updated, device: c.device || DEVICE, provider: lastA?.provider, model: lastA?.model });
    }
    if (online()) {
      try {
        for (const r of await remoteCall("chatsList")) {
          const cur = map.get(r.id);
          if (!cur || r.updated > cur.updated) map.set(r.id, { id: r.id, title: r.name || r.first || "Chat", updated: r.updated, device: r.device, provider: r.lastProvider, model: r.lastModel });
        }
      } catch {}
    }
    return [...map.values()].sort((a, b) => b.updated - a.updated);
  }
  async function phoneSessions() {
    return (await directChats()).map((c) => ({ path: c.id, title: c.title, mtime: c.updated }));
  }

  // ------------------------------------------------------------ remote (server) connection
  // A server can have several addresses (home network, Tailscale); we use whichever answers first.
  const savedServer = () => (window.PiStudioApp.getServer() || "").replace(/\/+$/, "") || null;
  const serverUrls = () => { try { const l = JSON.parse(LS.getItem("pistudio.serverUrls") || "[]"); return l.length ? l : savedServer() ? [savedServer()] : []; } catch { return savedServer() ? [savedServer()] : []; } };
  let activeUrl = null;
  const server = () => activeUrl || savedServer();
  const tokenKey = () => `pistudio.token:${savedServer()}`;
  async function pickUrl() {
    const urls = serverUrls();
    const ok = await Promise.all(urls.map((u) => fetch(u + "/api/ping", { signal: AbortSignal.timeout(2500) }).then((r) => r.ok).catch(() => false)));
    const i = ok.indexOf(true);
    return i >= 0 ? urls[i] : null;
  }
  let ws = null, wsReady = false, seq = 1, queue = [];
  const pending = new Map();
  let remoteState = "off"; // off | connecting | on | unpaired | error
  // ---- Remote control for debugging: one chosen Claude Code chat may inspect / drive this app and take screenshots.
  const dbgCfg = () => { try { return JSON.parse(LS.getItem("pistudio.remoteControl") || "{}"); } catch { return {}; } };
  function sendDbgCfg() {
    const c = dbgCfg();
    document.body.classList.toggle("remote-ctl", !!(c.on && c.sessionId));
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: "dbgcfg", on: !!c.on, sessionId: c.sessionId || null, title: c.title || "", platform: PLATFORM, name: DEVICE }));
  }
  window.__setRemoteControl = (c) => { LS.setItem("pistudio.remoteControl", JSON.stringify(c || {})); sendDbgCfg(); };
  async function runDbg(m) {
    const c = dbgCfg();
    const reply = (o) => ws && ws.readyState === 1 && ws.send(JSON.stringify({ t: "dbgres", id: m.id, ...o }));
    if (!c.on) return reply({ error: "Remote control is turned off in the app." });
    try {
      if (m.op === "eval") {
        let v;
        try { v = (0, eval)(m.js); } catch (e) { if (!(e instanceof SyntaxError)) throw e; v = new Function(`return (async () => {\n${m.js}\n})()`)(); }
        v = await v;
        let text;
        if (v === undefined) text = "undefined";
        else if (typeof v === "string") text = v;
        else { try { text = JSON.stringify(v, null, 1); } catch { text = String(v); } }
        return reply({ value: String(text).slice(0, 40000) });
      }
      if (m.op === "screenshot") {
        const img = await window.PiStudioApp.screenshot?.();
        return img ? reply({ image: img, mime: "image/jpeg" }) : reply({ error: "This app can't take screenshots." });
      }
      reply({ error: `unknown op ${m.op}` });
    } catch (e) { reply({ error: String(e?.stack || e?.message || e).slice(0, 4000) }); }
  }
  async function connectRemote() {
    const token = savedServer() && LS.getItem(tokenKey());
    if (!savedServer()) { remoteState = "off"; return; }
    if (!token) { remoteState = "unpaired"; return; }
    remoteState = "connecting";
    const srv = await pickUrl();
    if (!srv) { remoteState = "error"; emit("remote:state", remoteState); setTimeout(connectRemote, 8000); return; }
    activeUrl = srv;
    ws = new WebSocket(srv.replace(/^http/, "ws") + "/ws?token=" + encodeURIComponent(token));
    ws.onopen = () => {
      // Learn the server's other addresses (e.g. home network) so we can use the fastest one next time.
      fetch(srv + "/api/ping").then((r) => r.json()).then((p) => { if (p.urls?.length) LS.setItem("pistudio.serverUrls", JSON.stringify([...new Set([...p.urls, savedServer()])].sort((a, b) => (a.startsWith("http://") ? -1 : 0) - (b.startsWith("http://") ? -1 : 0)))); }).catch(() => {});
      // Let the Android background service watch for approvals while the app is closed.
      if (window.PiStudioApp.setPushConfig) { try { window.PiStudioApp.setPushConfig(JSON.stringify(serverUrls()), token, LS.getItem("pistudio.push") !== "off"); } catch {} }
      sendDbgCfg();
      const first = !wsReady; wsReady = true; remoteState = "on"; sendFocus(); for (const m of queue) ws.send(m); queue = []; emit("remote:state", remoteState); if (!first) emit("remote:reconnected", {}); syncUp(); };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.t === "dbg") { runDbg(m); return; }
      if (m.t === "res") { const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p.reject(new Error(m.error)) : p.resolve(m.value); } }
      else if (m.t === "evt") {
        if (m.channel === "limits") { remoteLimits = m.payload; emit("limits", { ...remoteLimits, ...phoneLimits }); return; }
        if (m.channel === "chats:changed") {
          // Another device changed a chat: refresh our copy, and reload it if it's the one open here.
          (async () => {
            if (m.payload.deleted) await localDel(m.payload.id).catch(() => {});
            else if (m.payload.device !== DEVICE || true) { const c = await remoteCall("chatGet", { id: m.payload.id }).catch(() => null); const l = await localGet(m.payload.id); if (c && (!l || c.updated > l.updated)) await localPut(c); }
            emit("direct:changed", { id: m.payload.id, current: m.payload.id === st.convId && !st.busy });
          })();
          return;
        }
        emit(m.channel, m.payload);
      }
    };
    ws.onclose = (e) => {
      ws = null;
      if (e.code === 4401) {
        for (const p of pending.values()) p.reject(new Error("This phone isn't paired with the server anymore."));
        pending.clear();
        LS.removeItem(tokenKey()); remoteState = "unpaired"; emit("remote:state", remoteState); return;
      }
      // Brief drop (switching networks etc.): resend unanswered calls once we're back.
      queue = [...pending.values()].map((p) => p.msg);
      if (sleeping) { remoteState = "connecting"; return; } // put to sleep in the background: reconnect when shown
      remoteState = wsReady ? "connecting" : "error";
      emit("remote:state", remoteState);
      setTimeout(connectRemote, wsReady ? 2000 : 8000);
    };
  }
  // Battery: tell the server which chat is on screen, and close the connection after a minute in the background
  // (the Android notification service keeps watching for approvals meanwhile).
  let focus = null, sleeping = false, hideTimer = null;
  const sendFocus = () => { if (ws && ws.readyState === 1 && focus) ws.send(JSON.stringify({ t: "focus", ...focus })); };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => { if (document.hidden && ws && ws.readyState === 1) { sleeping = true; ws.close(); } }, 60000);
    } else {
      clearTimeout(hideTimer);
      if (sleeping) { sleeping = false; if (!ws) connectRemote(); }
    }
  });
  function remoteCall(name, args) {
    return new Promise((resolve, reject) => {
      if (remoteState !== "on" && remoteState !== "connecting") return reject(new Error("Connect to your server for this (Models & connections → Server)."));
      const id = seq++;
      const msg = JSON.stringify({ t: "call", id, name, args });
      pending.set(id, { resolve, reject, msg });
      if (ws && ws.readyState === 1) ws.send(msg); else queue.push(msg);
      // Most calls answer in seconds; some legitimately take minutes (summarizing a long chat on a local model,
      // downloads, measuring a model, importing). Give those time instead of reporting "didn't answer".
      const slow = (name === "pi" && /^(compact|bash|export_html|fork|clone)$/.test(args?.cmd?.type || "")) || /^(nodeHfDownload|nodeImport|nodeLoad|nodePull|nodeAddModels|ccStart|askClaude)$/.test(name);
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error("Your server didn't answer.")); } }, slow ? 20 * 60e3 : 60000);
    });
  }
  const isRemoteAgent = (id) => id && id !== PHONE;

  // ------------------------------------------------------------ the bridge
  window.bridge = {
    desktop: false,
    app: true,
    focus(f) { focus = f; sendFocus(); },
    async call(name, args = {}) {
      switch (name) {
        case "info": {
          let r = null;
          if (remoteState === "on" || remoteState === "connecting") { try { r = await Promise.race([remoteCall("info"), new Promise((_, rej) => setTimeout(() => rej(new Error("slow")), 5000))]); } catch {} }
          const active = LS.getItem("pistudio.activeAgent") || PHONE;
          const agents = [status(), ...(r?.agents || [])];
          return { ...(r || {}), piVersion: r?.piVersion || "app", home: r?.home || "", recentWorkspaces: r?.recentWorkspaces || [], agents, activeAgent: agents.some((a) => a.id === active) ? active : PHONE, limits: { ...(r?.limits || {}), ...phoneLimits }, health: r?.health || {}, appMode: true, server: { url: server(), state: remoteState, hostname: r?.hostname } };
        }
        case "pi": return isRemoteAgent(args.agentId) ? remoteCall(name, args) : phoneCmd(args.cmd);
        case "sessions": return isRemoteAgent(args.agentId) ? remoteCall(name, args) : phoneSessions();
        case "recents": {
          const mine = (await directChats()).map((c) => ({ kind: "phone", key: `ph:${c.id}`, path: c.id, title: c.title, mtime: c.updated, provider: c.provider, model: c.model, device: c.device }));
          let theirs = [];
          if (remoteState === "on") { try { theirs = await remoteCall("recents", args); } catch {} }
          return [...mine, ...theirs].sort((a, b) => b.mtime - a.mtime);
        }
        case "deleteSession": return String(args.file).startsWith("phone:") ? (await delConv(args.file), true) : remoteCall(name, args);
        case "setActiveAgent": LS.setItem("pistudio.activeAgent", args.agentId); return isRemoteAgent(args.agentId) ? remoteCall(name, args).catch(() => true) : true;
        case "restartAgent": case "uiRespond": return isRemoteAgent(args.agentId) ? remoteCall(name, args) : true;
        case "stopRoundtable": return isRemoteAgent(args.agentId) ? remoteCall(name, args) : true;
        // phone-only
        case "phoneKeys": return Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => [id, { ...p, set: !!keys()[id] }]));
        case "setPhoneKey": { const k = keys(); if (args.key) k[args.provider] = args.key.trim(); else delete k[args.provider]; setKeys(k); modelCache = null; const ms = await listModels(true); if (args.key && !ms.some((m) => m.provider === args.provider)) throw new Error("That key didn't work (no models came back). Check it and try again."); return true; }
        case "serverInfo": return { url: server(), urls: serverUrls(), state: remoteState, push: LS.getItem("pistudio.push") !== "off", canPush: !!window.PiStudioApp.setPushConfig };
        case "setPush": { LS.setItem("pistudio.push", args.on ? "on" : "off"); const tk = LS.getItem(tokenKey()); if (window.PiStudioApp.setPushConfig) window.PiStudioApp.setPushConfig(JSON.stringify(serverUrls()), tk || "", !!args.on && !!tk); return true; }
        case "serverConnect": {
          let url = String(args.url || "").trim().replace(/\/+$/, "");
          if (!/^https?:\/\//.test(url)) url = "https://" + url;
          const ping = await fetch(url + "/api/ping").then((r) => r.json()).catch(() => null);
          if (!ping || ping.app !== "pi-studio") throw new Error(`No Pi Studio server answered at ${url}. Is Tailscale on?`);
          const r = await fetch(url + "/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: args.code, deviceName: args.deviceName || (PLATFORM === "desktop" ? "Desktop app" : PLATFORM === "ios" ? "iPhone (app)" : "Android phone (app)") }) });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(j.error || "Pairing failed");
          window.PiStudioApp.saveServer(url);
          LS.setItem(`pistudio.token:${url}`, j.token);
          // Remember all of the server's addresses (e.g. home network + Tailscale), this one first.
          LS.setItem("pistudio.serverUrls", JSON.stringify([...new Set([...(ping.urls || []).filter((u) => u !== url), url].sort((a, b) => (a.startsWith("http://") ? -1 : 0) - (b.startsWith("http://") ? -1 : 0)))]));
          ws?.close(); wsReady = false; connectRemote();
          return true;
        }
        case "serverDisconnect": if (window.PiStudioApp.setPushConfig) window.PiStudioApp.setPushConfig("[]", "", false); LS.removeItem(tokenKey()); LS.removeItem("pistudio.serverUrls"); window.PiStudioApp.saveServer(""); ws?.close(); remoteState = "off"; return true;
        case "openExternal": window.PiStudioApp.openExternal(args.url); return true;
        default: return remoteCall(name, args);
      }
    },
    on(ch, fn) {
      if (!listeners.has(ch)) listeners.set(ch, new Set());
      listeners.get(ch).add(fn);
      return () => listeners.get(ch).delete(fn);
    },
    serverUrl: () => server(),
    remoteState: () => remoteState,
  };
  connectRemote();
  // Pairing links ("pistudio://pair?c=123456&u=<address>&u=…", from scanning a pairing QR): try each address.
  async function pairFromLink(link) {
    let u; try { u = new URL(link); } catch { return; }
    const code = (u.searchParams.get("c") || "").replace(/\D/g, "");
    const urls = u.searchParams.getAll("u").filter((x) => /^https?:\/\//.test(x));
    const say = (m, kind) => (window.toast ? window.toast(m, kind) : console.log(m));
    if (code.length !== 6 || !urls.length) return say("That pairing link is incomplete — make a new code on your other device.", "error");
    say("Pairing…", "info");
    let last = null;
    for (const url of urls) {
      try { await window.bridge.call("serverConnect", { url, code }); return say(`Paired with ${new URL(url).host}.`, "info"); }
      catch (e) { last = e; if (/wrong|expired|Too many/i.test(e.message)) break; }
    }
    say(`Couldn't pair: ${last?.message || "no address answered"}. Is this phone on the same network (or Tailscale)?`, "error");
  }
  const pendingLinks = [];
  window.__piDeepLink = (link) => { if (document.readyState === "complete" && window.toast) pairFromLink(link); else pendingLinks.push(link); };
  window.addEventListener("load", () => setTimeout(() => { for (const l of pendingLinks.splice(0)) pairFromLink(l); }, 800));
})();
