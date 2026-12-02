/* Pi Studio — one model picker for everything: Claude Code, Claude/ChatGPT/Gemini/… (through the server's Pi or
   directly from this device), and local models on your computers. Picking one switches to the right agent. */
"use strict";

async function openModelPicker() {
  closeMenus();
  closeDrawers();
  await modal(async (box, close) => {
    box.classList.add("wide", "sheet", "mpsheet");
    const mh = h("div", "mh");
    mh.append(h("h3", null, "Choose a model"));
    const x = h("button", "icon-btn", "✕"); x.onclick = () => close(null);
    mh.append(x);
    const search = h("input", "mp-search"); search.placeholder = "Search models";
    const body = h("div", "mbody mp-body");
    body.append(h("div", "muted small", "Gathering your models…"));
    box.append(mh, search, body);

    // ---- gather everything
    const agents = [...S.agents.values()];
    const direct = agents.find((a) => a.phone);
    const server = agents.find((a) => !a.phone && a.id === S.agentId) || agents.find((a) => !a.phone && a.running);
    const getModels = async (a) => {
      if (!a) return [];
      const r = await call("pi", { agentId: a.id, cmd: { type: "get_available_models" } }).catch(() => null);
      return r?.data?.models || [];
    };
    const [dModels, sModels, nodes, cur] = await Promise.all([
      getModels(direct), getModels(server),
      serverOn() ? call("nodes").catch(() => []) : [],
      (async () => realModel(S.state?.model))(),
    ]);
    const localStatus = {};
    await Promise.all((nodes || []).filter((n) => n.online && (n.info?.gpus || []).length).map(async (n) => {
      localStatus[n.id] = await call("node", { id: n.id, path: "/models/status" }).catch(() => null);
    }));

    const entries = []; // { group, name, sub, tag, act, current, search }
    const isLocal = (m) => (aiTag(m.provider, m.id)?.label || "").startsWith("Local") || m.provider.startsWith("pc-");
    const pick = async (agent, m) => {
      close(null);
      if (agent.id !== S.agentId) await selectAgent(agent.id);
      const r = await cmd({ type: "set_model", provider: m.provider, modelId: m.id }, { agentId: agent.id });
      if (r.success) { await loadState(); toast(`Using ${m.name || m.id}${agent.phone ? "" : ` · ${agent.name}`}.`, "info"); }
    };
    const fam = (m) => { const t = aiTag(m.provider, m.id); return t?.label?.startsWith("Local") ? "Local models" : t?.label || m.provider; };
    for (const m of sModels) {
      const local = isLocal(m);
      const pcName = local ? (nodes.find((n) => m.provider === `pc-${n.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`)?.name || m.provider.replace(/^pc-/, "")) : null;
      const loaded = local && Object.values(localStatus).some((st) => st?.running?.some((r) => r.name === m.id));
      const offline = isOffline(m.provider);
      entries.push({
        group: local ? "Local models" : fam(m), name: m.name?.replace(/ \([^)]*\)$/, "") || m.id,
        sub: local ? `${pcName}${loaded ? " · loaded on GPU" : ""}${offline ? " · computer is off" : ""}` : `via ${server.name} on the server${/anthropic/.test(m.provider) ? "" : ` · ${m.provider}`}`,
        tag: aiTag(m.provider, m.id), act: () => pick(server, m), current: cur && S.agentId === server.id && cur.provider === m.provider && cur.id === m.id, dim: offline,
      });
    }
    for (const m of dModels) entries.push({ group: fam(m), name: m.name || m.id, sub: `direct from this ${deviceWord()} · ${m.provider} API key`, tag: aiTag(m.provider, m.id), act: () => pick(direct, m), current: cur && S.agentId === direct.id && cur.provider === m.provider && cur.id === m.id });

    const render = () => {
      body.replaceChildren();
      const q = search.value.trim().toLowerCase();
      // Claude Code: a chat with Claude Code on one of your computers.
      const ccNodes = (nodes || []).filter((n) => n.online);
      if (ccNodes.length && (!q || "claude code".includes(q))) {
        body.append(h("div", "mp-group", "Claude Code"));
        const g = h("div", "mp-grid");
        for (const n of ccNodes) {
          const b = h("button", "mp-item");
          const t = h("span", "ai-tag", "Claude Code"); t.style.setProperty("--c", "#e08a5f");
          b.append(t, h("b", null, `New chat on ${n.name}`), h("span", "mp-sub", "Pick a folder — uses your Claude Code login and permissions"));
          b.onclick = async () => {
            const dir = await pickNodePath(n.id, { mode: "folder", start: n.info?.home, title: `Claude Code on ${n.name} — which folder?` });
            if (!dir) return;
            close(null);
            openClaudeChat({ kind: "claude-code", nodeId: n.id, nodeName: n.name, cwd: dir, cwdExists: true, title: `New chat in ${pbase(dir)}` });
          };
          g.append(b);
        }
        body.append(g);
      }
      // Antigravity: your Google plan in Google's own CLI, in a terminal (Google doesn't allow apps to drive it).
      const agyNodes = (nodes || []).filter((n) => n.online && n.info?.agents?.agy);
      if (agyNodes.length && (!q || "antigravity gemini google agy".includes(q))) {
        body.append(h("div", "mp-group", "Antigravity (Gemini)"));
        const g = h("div", "mp-grid");
        for (const n of agyNodes) {
          const b = h("button", "mp-item");
          const t = h("span", "ai-tag", "Gemini"); t.style.setProperty("--c", "#6d9cff");
          b.append(t, h("b", null, `Terminal on ${n.name}`), h("span", "mp-sub", "Your Google plan, in Google's own Antigravity CLI — pick a folder"));
          b.onclick = async () => {
            const dir = await pickNodePath(n.id, { mode: "folder", start: n.info?.home, title: `Antigravity on ${n.name} — which folder?` });
            if (!dir) return;
            close(null);
            startTerminal(n, "agy", null, dir);
          };
          g.append(b);
        }
        body.append(g);
      }
      // Gemini (Antigravity): a full Pi Studio chat, driven through Google's Antigravity CLI (agy acp), on a PC that has it.
      const gemNodes = (nodes || []).filter((n) => n.online && n.info?.agents?.agy);
      if (gemNodes.length && (!q || "gemini antigravity google agy".includes(q))) {
        body.append(h("div", "mp-group", "Gemini (Antigravity)"));
        const g = h("div", "mp-grid");
        for (const n of gemNodes) {
          const b = h("button", "mp-item");
          const t = h("span", "ai-tag", "Gemini"); t.style.setProperty("--c", "#6d9cff");
          b.append(t, h("b", null, `New chat on ${n.name}`), h("span", "mp-sub", "Pick a folder — a full chat, driven through Google's Antigravity CLI"));
          b.onclick = async () => {
            const dir = await pickNodePath(n.id, { mode: "folder", start: n.info?.home, title: `Gemini on ${n.name} — which folder?` });
            if (!dir) return;
            close(null);
            openClaudeChat({ kind: "claude-code", agentKind: "gemini", nodeId: n.id, nodeName: n.name, cwd: dir, cwdExists: true, title: `New Gemini chat in ${pbase(dir)}` });
          };
          g.append(b);
        }
        body.append(g);
      }
      const order = ["Claude", "ChatGPT", "Gemini", "Grok", "DeepSeek", "Mistral", "Open model", "Local models"];
      const groups = new Map();
      for (const e of entries) {
        if (q && !`${e.name} ${e.sub} ${e.group}`.toLowerCase().includes(q)) continue;
        if (!groups.has(e.group)) groups.set(e.group, []);
        groups.get(e.group).push(e);
      }
      const names = [...groups.keys()].sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
      for (const gname of names) {
        body.append(h("div", "mp-group", gname));
        const g = h("div", "mp-grid");
        for (const e of groups.get(gname)) {
          const b = h("button", "mp-item" + (e.current ? " on" : "") + (e.dim ? " dim" : ""));
          if (e.tag) { const t = h("span", "ai-tag", e.tag.label.startsWith("Local") ? "Local" : e.tag.label); t.style.setProperty("--c", e.tag.color); b.append(t); }
          b.append(h("b", null, e.name), h("span", "mp-sub", e.sub));
          if (e.current) b.append(h("span", "mp-check", "✓ in use"));
          b.onclick = e.act;
          g.append(b);
        }
        body.append(g);
      }
      // Setup: what's missing.
      const setup = h("div", "mp-setup");
      const add = (label, sub, fn) => { const b = h("button", "mp-item add"); b.append(h("b", null, label), h("span", "mp-sub", sub)); b.onclick = () => { close(null); fn(); }; setup.append(b); };
      if (!sModels.some((m) => /anthropic/.test(m.provider)) && serverOn() && server) add("Sign in to Claude on the server", "Use your Pro/Max plan with Pi and its tools", () => openConnections("accounts"));
      if (!dModels.length && direct) add(`Add an API key on this ${deviceWord()}`, "Fast direct chats with Claude, ChatGPT or OpenRouter", () => openConnections("phone"));
      if (!sModels.some(isLocal) && serverOn()) add("Add local models", "From Ollama on your gaming PC", () => openConnections("local"));
      if (appMode() && !serverOn()) add("Connect to your server", "Local models, Claude Code and shared chats", () => openConnections("server"));
      if (setup.children.length && !q) { body.append(h("div", "mp-group", "Add more")); body.append(setup); }
      if (!body.querySelector(".mp-item")) body.append(h("div", "hint", "No models match."));
    };
    search.oninput = render;
    render();
    if (!narrow()) setTimeout(() => search.focus(), 50);
  });
}

// The model button, Ctrl+P and /model all open the picker.
$("#model-btn").onclick = () => openModelPicker();
