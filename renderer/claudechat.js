/* Pi Studio — Claude Code as a real chat (not a terminal): live replies, tool activity, and
   approval cards for every permission prompt, plus permission modes and Stop.
   Runs on the PC that owns the session through the Pi Studio agent. Uses helpers from app.js / computers.js. */
"use strict";

// Antigravity (agy) permission modes.
const GEM_MODES = [
  ["default", "Ask before acting", "Ask before running commands or editing files"],
  ["acceptEdits", "Accept edits", "File edits go ahead; commands still ask"],
  ["yolo", "Bypass all", "Runs anything without asking — be careful"],
  ["plan", "Plan only", "Read-only: plans but changes nothing"],
];
const ccToolName = (kind) => (kind === "gemini" ? "Antigravity (Gemini)" : "Claude Code");
const CC_MODES = [
  ["default", "Ask before acting", "Claude asks before running commands or editing files"],
  ["auto", "Auto", "Claude decides what's safe; asks for risky things"],
  ["acceptEdits", "Accept edits", "File edits go through; commands still ask"],
  ["plan", "Plan only", "Claude plans and asks you to approve before changing anything"],
  ["dontAsk", "Don't ask", "Anything not already allowed is refused, no prompts"],
  ["bypassPermissions", "Bypass all", "Everything runs without asking — be careful"],
];
const S_CC = { open: null, statuses: new Map() };
// Claude Code's model list as a tree: Default, then a family per model line (newest version first).
const CC_FAMILIES = ["Fable", "Opus", "Sonnet", "Haiku"];
function modelTree(models) {
  const seen = new Set(), top = [], families = new Map();
  const ver = (md) => parseFloat((String(md.displayName || "").match(/(\d+(?:\.\d+)?)/) || [])[1] || "0");
  for (const md of models) {
    const id = md.resolvedModel || md.value;
    if (md.value === "default") { top.push(md); continue; }
    if (seen.has(id)) continue; // "opus" and the newest Opus are the same model
    seen.add(id);
    const fam = CC_FAMILIES.find((f) => new RegExp(`^${f}\\b`, "i").test(md.displayName || ""));
    if (!fam) { top.push(md); continue; }
    if (!families.has(fam)) families.set(fam, []);
    families.get(fam).push(md);
  }
  for (const list of families.values()) list.sort((a, b) => ver(b) - ver(a));
  return { top, families: new Map(CC_FAMILIES.filter((f) => families.has(f)).map((f) => [f, families.get(f)])) };
}
// For chats that lost Claude Code's list: the last full one seen, else the list as of Dec 2026.
function ccModelsFallback() {
  try { const l = JSON.parse(localStorage.getItem("pistudio.ccModels")); if (Array.isArray(l) && l.length) return l; } catch {}
  const M = (value, displayName, description) => ({ value, displayName, resolvedModel: value === "default" ? undefined : value, description });
  return [
    M("default", "Default (recommended)", "Claude Code's recommended model"),
    M("claude-fable-5-2", "Fable 5.2", "For your toughest challenges"), M("claude-fable-5-1", "Fable 5.1", ""), M("claude-fable-5", "Fable 5", ""),
    M("claude-opus-5-5", "Opus 5.5", "For complex work and everyday tasks"), M("claude-opus-5", "Opus 5", ""), M("claude-opus-4-8", "Opus 4.8", ""), M("claude-opus-4-7", "Opus 4.7", ""), M("claude-opus-4-6", "Opus 4.6", ""),
    M("claude-sonnet-5-5", "Sonnet 5.5", "Most efficient for simpler tasks"), M("claude-sonnet-5", "Sonnet 5", ""), M("claude-sonnet-4-6", "Sonnet 4.6", ""),
    M("claude-haiku-5-5", "Haiku 5.5", "Fastest for quick answers"), M("claude-haiku-4-5-20251001", "Haiku 4.5", ""),
  ];
} // key -> status summary

// ---------------------------------------------------------------- global: approvals everywhere
window.bridge.on("cc:status", (st) => {
  S_CC.statuses.set(st.key, st);
  renderCcBanner();
  if (typeof renderSessions === "function" && S.recents) {
    const it = S.recents.find((r) => r.ccKey === st.key || (r.kind === "claude-code" && r.id && r.id === st.sessionId && r.nodeId === st.nodeId));
    if (it) { Object.assign(it, { ccKey: st.key, busy: st.busy, pending: st.exited ? 0 : st.pending?.length || 0, live: !st.exited }); renderSessions(); }
    else if (!st.exited) refreshSessions();
  }
});
window.bridge.on("cc:needs", (st) => {
  if (S_CC.open === st.key) return;
  const r = st.request || {};
  const what = r.tool_name === "AskUserQuestion" ? "has a question for you" : r.tool_name === "ExitPlanMode" ? "wants you to approve a plan" : `wants to use ${r.display_name || r.tool_name}`;
  notify(`${ccToolName(st.kind)} on ${st.nodeName}`, `${what}${r.description ? ": " + r.description : r.input?.command ? ": " + r.input.command : ""}`);
});
function notify(title, body) {
  try {
    if (window.PiStudioApp?.isWatching && window.PiStudioApp.isWatching()) return; // the background service handles it
    if (window.PiStudioApp?.notify) return window.PiStudioApp.notify(title, body);
    if ("Notification" in window) {
      if (Notification.permission === "granted") new Notification(title, { body });
      else if (Notification.permission !== "denied") Notification.requestPermission();
    }
  } catch {}
}
function renderCcBanner() {
  const waiting = [...S_CC.statuses.values()].filter((s) => !s.exited && s.pending?.length && s.key !== S_CC.open);
  if (!waiting.length) return banner("ccwait", null);
  const s = waiting[0];
  const n = waiting.reduce((a, x) => a + x.pending.length, 0);
  banner("ccwait", `${ccToolName(s.kind)} on ${s.nodeName} is waiting for your approval${n > 1 ? ` (${n})` : ""}`, "warn", [["Review", () => openClaudeChat({ ccKey: s.key, nodeId: s.nodeId, nodeName: s.nodeName, id: s.sessionId, cwd: s.cwd, title: ccToolName(s.kind), cwdExists: true, agentKind: s.kind })]]);
}
(async () => { try { for (const st of (await call("ccList")) || []) S_CC.statuses.set(st.key, st); renderCcBanner(); } catch {} })();

// ---------------------------------------------------------------- the chat
async function openClaudeChat(item) {
  closeDrawers();
  let key = item.ccKey || null;
  const node = { id: item.nodeId, name: item.nodeName };
  // A chat that looks "live elsewhere" may just be running here already (e.g. right after a restart).
  if (!key && item.id && item.live) {
    const run = ((await call("ccList").catch(() => [])) || []).find((c) => c.sessionId === item.id);
    if (run) { key = run.key; item = { ...item, ccKey: run.key }; }
  }
  let status = key ? S_CC.statuses.get(key) || {} : {};
  // Claude Code or Gemini CLI: same view, different names, modes and a few menus.
  const GEM = item.agentKind === "gemini" || status.kind === "gemini";
  if (GEM) item.agentKind = "gemini";
  const AI = GEM ? "Gemini" : "Claude", TOOL = GEM ? "Gemini CLI" : "Claude Code", MODES = GEM ? GEM_MODES : CC_MODES;
  // The session whose history is shown: this one, or the one a fork/rewind copies from.
  let histId = GEM ? null : item.id || item.forkFrom || null; // Gemini replays its own history when it resumes
  const forkView = ({ at = null, cutTs = null, draft = "" } = {}) => openClaudeChat({
    kind: "claude-code", nodeId: node.id, nodeName: node.name, cwd: item.cwd, cwdExists: true,
    forkFrom: histId, forkAt: at, forkCutTs: cutTs, draft,
    title: `${at ? "Edit of" : "Fork of"} ${String(item.title || "chat").replace(/^(Fork|Edit) of /, "")}`,
  });
  // Shown in the main chat area (like any other chat), not a popup.
  exitCcView();
  const box = $("#ccview");
  box.replaceChildren();
  const close = () => exitCcView();
  enterCcView(item);
  {
    S_CC.open = key;
    renderCcBanner();
    const head = h("div", "cv-head");
    const tagEl = h("button", "ai-tag cc-model", AI);
    tagEl.style.setProperty("--c", GEM ? "#6d9cff" : "#e08a5f");
    const stateEl = h("span", "cc-state");
    const modeBtn = h("button", "pill cc-mode");
    const folder = h("div", "cc-folder"); folder.append(svg(FICON.dir), h("span", null, `${item.cwd || "?"} · ${node.name}`));
    // Context meter: how full the conversation is (like "17% used · 171K / 1M").
    const ctxEl = h("button", "cc-ctx hidden");
    const ctxBar = h("span", "cc-ctxbar"); const ctxFill = h("i"); ctxBar.append(ctxFill);
    const ctxText = h("span");
    ctxEl.append(ctxBar, ctxText);
    const ctx = { used: 0, window: 0 };
    // Known sizes until a reply reports the real one (Opus 5.5 runs with a 1M window in Claude Code).
    const guessWindow = (model) => (/\[1m\]|-1m|opus-5-5/.test(model || "") ? 1000000 : 0);
    const renderCtx = () => {
      if (!ctx.used) return ctxEl.classList.add("hidden");
      ctxEl.classList.remove("hidden");
      const pct = ctx.window ? Math.round((ctx.used / ctx.window) * 100) : null;
      ctxText.textContent = pct != null ? `Context ${pct}% · ${fmtNum(ctx.used)} / ${fmtNum(ctx.window)}` : `Context ${fmtNum(ctx.used)} tokens`;
      ctxFill.style.width = pct != null ? Math.min(100, pct) + "%" : "0";
      ctxEl.classList.toggle("warn", pct != null && pct >= 80);
      paintPanel();
    };
    ctxEl.onclick = () => toast(ctx.window && ctx.used / ctx.window >= 0.6 ? "The conversation is getting full. Type /compact to summarize it and free up space." : "How much of the model's context this conversation uses. Type /compact when it gets full.", "info");
    const setUsage = (used, model) => { if (used) ctx.used = used; if (!ctx.window) ctx.window = guessWindow(model); renderCtx(); };
    // Right panel: this chat's own context, tokens, cost and counts (instead of the Pi agent's).
    const pst = { tk: [0, 0, 0, 0], seen: new Set(), cost: null, ver: "" };
    const addTokens = (id, tk) => { if (!tk || (id && pst.seen.has(id))) return; if (id) pst.seen.add(id); tk.forEach((n, i) => (pst.tk[i] += n || 0)); };
    let panelQueued = false;
    const paintPanel = () => {
      if (panelQueued) return; panelQueued = true;
      requestAnimationFrame(() => {
        panelQueued = false;
        if (S_CC.paintPanel !== paintPanel) return;
        const pct = ctx.window ? (ctx.used / ctx.window) * 100 : null;
        $("#ctx-pct").textContent = pct != null ? `${Math.round(pct)}% used` : ctx.used ? "Context" : "—";
        $("#ctx-tokens").textContent = ctx.used ? (ctx.window ? `${fmtNum(ctx.used)} / ${fmtNum(ctx.window)}` : `${fmtNum(ctx.used)} tokens`) : "";
        $("#ctx-fill").style.width = pct != null ? Math.min(100, pct) + "%" : "0";
        $("#ctx-fill").classList.toggle("hot", pct > 80);
        ["#tk-input", "#tk-output", "#tk-cread", "#tk-cwrite"].forEach((sel, i) => ($(sel).textContent = fmtNum(pst.tk[i])));
        $("#tk-cost").textContent = pst.cost != null ? `$${pst.cost.toFixed(pst.cost < 1 ? 4 : 2)}` : "—";
        $("#st-user").textContent = inner.querySelectorAll(".msg-user").length;
        $("#st-assist").textContent = inner.querySelectorAll(":scope > .md").length;
        $("#st-tools").textContent = tools.size;
        $("#env-version").previousElementSibling.textContent = "Claude Code";
        $("#env-version").textContent = pst.ver || "—";
      });
    };
    S_CC.paintPanel = paintPanel;
    S_CC.compact = () => { ta.value = "/compact"; sendMsg(); };
    head.append(folder, stateEl, ctxEl);
    const body = h("div", "cv-body"), inner = h("div", "inner");
    body.append(inner);
    // composer
    const ccMeta = { commands: [], models: [] };
    const atts = [];
    const attRow = h("div", "attachments hidden cc-atts");
    const files = []; // non-picture attachments, uploaded into the chat's folder on its computer
    const renderAtts = () => {
      attRow.replaceChildren();
      atts.forEach((a, i) => { const d = h("div", "att"); const im = h("img"); im.src = `data:${a.mimeType};base64,${a.data}`; const xb = h("button", null, "×"); xb.onclick = () => { atts.splice(i, 1); renderAtts(); }; d.append(im, xb); attRow.append(d); });
      files.forEach((f, i) => attRow.append(fileChip(f, () => { files.splice(i, 1); renderAtts(); })));
      attRow.classList.toggle("hidden", !atts.length && !files.length);
    };
    const addFile = async (file) => {
      if (isPicture(file)) { const im = await imageForAI(file); if (im) { atts.push(im); renderAtts(); } return; }
      const f = { name: file.name, size: file.size, progress: 0 };
      files.push(f);
      renderAtts();
      uploadAttachment(file, { nodeId: node.id, cwd: status.cwd || item.cwd }, (p) => { f.progress = p; renderAtts(); })
        .then((r) => { Object.assign(f, r); renderAtts(); })
        .catch((e) => { f.error = e.message; renderAtts(); toast(`${file.name}: ${e.message}`, "error"); });
    };
    const foot = h("div", "cc-composer");
    const ta = h("textarea"); ta.rows = 1;
    ta.dataset.fullHint = `Message ${TOOL}… (/ for commands)`; ta.dataset.shortHint = `Message ${TOOL}…`; // swapped by fitHints() as the screen changes
    ta.placeholder = matchMedia("(max-width: 760px)").matches ? ta.dataset.shortHint : ta.dataset.fullHint;
    const attB = h("button", "icon-btn"); attB.title = "Attach files or pictures"; attB.append(svg('<path d="M10 4v12M4 10h12"/>'));
    attB.onclick = () => pickImageFiles(addFile, true);
    const emojiB = emojiButton(ta);
    ta.addEventListener("paste", (e) => { for (const it of e.clipboardData.items) if (it.kind === "file") { e.preventDefault(); addFile(it.getAsFile()); } });
    box.addEventListener("dragover", (e) => e.preventDefault());
    box.addEventListener("drop", (e) => { e.preventDefault(); for (const f of e.dataTransfer.files) addFile(f); });
    // "/" autocomplete from Claude Code's own command and skill list.
    const slash = h("div", "popover slash-menu hidden cc-slash");
    let slashSel = 0, slashItems = [];
    const builtins = [["login", `Sign in to Claude on ${node.name || "this computer"}`], ["permissions", "Allow, ask or deny tools — for this project or everywhere"], ["compact", "Summarize the conversation to free up context"], ["clear", "Start fresh (clears the conversation)"], ["cost", "Show token usage and cost"], ["exit", "End this chat (stays in Recents)"]];
    const drawSlash = () => {
      const m = ta.value.match(/^\/(\S*)$/);
      if (!m) return slash.classList.add("hidden");
      const q = m[1].toLowerCase();
      const all = [...builtins.map(([n, d]) => ({ name: n, description: d })), ...ccMeta.commands];
      slashItems = all.filter((c) => c.name.toLowerCase().includes(q)).slice(0, 40);
      if (!slashItems.length) return slash.classList.add("hidden");
      slashSel = Math.min(slashSel, slashItems.length - 1);
      slash.replaceChildren(...slashItems.map((c, i) => { const b = h("button", "menu-item" + (i === slashSel ? " sel" : "")); b.append(h("span", "n", "/" + c.name), h("span", "d", (c.description || "").replace(/\s*\((user|project|plugin[^)]*)\)$/, ""))); b.onmousedown = (e) => { e.preventDefault(); ta.value = `/${c.name} `; slash.classList.add("hidden"); ta.focus(); }; return b; }));
      slash.classList.remove("hidden");
    };
    // "@" autocomplete: files and folders in the project, like Claude Code's @-mentions.
    const atBox = h("div", "popover slash-menu hidden cc-slash cc-at");
    let atSel = 0, atItems = [], atTok = null, atTimer = null, atSeq = 0;
    const atToken = () => {
      const upto = ta.value.slice(0, ta.selectionStart);
      const m = upto.match(/(^|\s)@([^\s@]*)$/);
      return m ? { q: m[2], start: upto.length - m[2].length - 1, end: ta.selectionStart } : null;
    };
    const atPick = (f) => {
      if (!atTok) return;
      const ins = `@${f}${f.endsWith("/") ? "" : " "}`;
      ta.value = ta.value.slice(0, atTok.start) + ins + ta.value.slice(atTok.end);
      const pos = atTok.start + ins.length;
      ta.setSelectionRange(pos, pos); ta.focus();
      atBox.classList.add("hidden");
      ta.dispatchEvent(new Event("input"));
    };
    const drawAt = () => {
      atBox.replaceChildren(...atItems.map((f, i) => {
        const b = h("button", "menu-item" + (i === atSel ? " sel" : ""));
        const dir = f.endsWith("/");
        const base = f.replace(/\/$/, "").split("/").pop();
        b.append(h("span", "n", (dir ? "📁 " : "") + base + (dir ? "/" : "")), h("span", "d", f.includes("/") ? f.replace(/\/$/, "").split("/").slice(0, -1).join("/") : ""));
        b.onmousedown = (e) => { e.preventDefault(); atPick(f); };
        return b;
      }));
      atBox.classList.toggle("hidden", !atItems.length);
    };
    const lookAt = () => {
      atTok = atToken();
      if (!atTok || !item.cwd) { atBox.classList.add("hidden"); return; }
      clearTimeout(atTimer);
      atTimer = setTimeout(async () => {
        const my = ++atSeq;
        const r = await call("node", { id: node.id, path: `/fs/project?path=${encodeURIComponent(item.cwd)}&q=${encodeURIComponent(atTok.q)}` }).catch(() => null);
        if (my !== atSeq || !atToken()) return;
        atItems = r?.files || []; atSel = 0; drawAt();
      }, 120);
    };
    const stopB = h("button", "send-btn stop hidden"); stopB.title = "Stop"; stopB.append(svg('<rect x="5.5" y="5.5" width="9" height="9" rx="1.5"/>'));
    const sendB = h("button", "send-btn"); sendB.title = "Send"; sendB.append(svg('<path d="M10 16V4M5 9l5-5 5 5"/>'));
    const more = h("button", "icon-btn"); more.append(svg(FICON.dots));
    foot.append(more, attB, emojiB, ta, voiceButton(ta), stopB, sendB, slash, atBox);
    const metaRow = h("div", "composer-meta cc-meta");
    metaRow.append(modeBtn, h("div", "meta-spacer"), tagEl);
    const compWrap = h("div", "cc-compwrap");
    compWrap.append(attRow, foot, metaRow);
    box.append(head, body, compWrap);
    ta.addEventListener("input", () => { slashSel = 0; drawSlash(); lookAt(); });
    ta.addEventListener("click", lookAt);
    ta.addEventListener("blur", () => setTimeout(() => atBox.classList.add("hidden"), 150));
    ta.addEventListener("keydown", (e) => {
      if (atBox.classList.contains("hidden") || !atItems.length) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); atSel = (atSel + (e.key === "ArrowDown" ? 1 : -1) + atItems.length) % atItems.length; drawAt(); }
      else if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) { e.preventDefault(); e.stopImmediatePropagation(); atPick(atItems[atSel]); }
      else if (e.key === "Escape") atBox.classList.add("hidden");
    }, true);
    ta.addEventListener("keydown", (e) => {
      if (slash.classList.contains("hidden")) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); slashSel = (slashSel + (e.key === "ArrowDown" ? 1 : -1) + slashItems.length) % slashItems.length; drawSlash(); }
      else if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) { e.preventDefault(); e.stopImmediatePropagation(); ta.value = `/${slashItems[slashSel].name} `; slash.classList.add("hidden"); }
      else if (e.key === "Escape") slash.classList.add("hidden");
    }, true);
    // Tap the model tag to switch Claude Code's model.
    tagEl.style.cursor = "pointer";
    tagEl.title = "Change model";
    // Model, effort and fast mode, shown together on the tag ("Claude · opus-5-5 · high · ⚡").
    const cur = { model: "", effort: "", fast: false, fastWhy: "", wantFast: false };
    const FAST_WHY = { extra_usage_disabled: "Fast mode is billed as extra usage on your plan, and extra usage is turned off for your account (claude.ai → Settings → Usage).", free: "Fast mode isn't included on the free plan.", model_not_allowed: "This model doesn't have fast mode — try Opus.", not_first_party: "Fast mode only works with Anthropic's own API.", disabled_by_env: "Fast mode is turned off on that computer.", preference: "Fast mode is turned off in your Claude Code settings.", network_error: "Couldn't check fast mode availability (network error)." };
    const fastState = (ev) => {
      if (!ev.fast_mode_state) return;
      cur.fast = ev.fast_mode_state === "on"; cur.fastWhy = ev.fast_mode_disabled_reason || "";
      if (cur.wantFast && !cur.fast && FAST_WHY[cur.fastWhy]) { toast(FAST_WHY[cur.fastWhy], "warn"); cur.wantFast = false; }
      if (cur.fast) cur.wantFast = false;
      paintTag();
    };
    const paintTag = () => { tagEl.textContent = [AI, cur.model.replace(/^(claude|gemini)-/, "") || null, cur.effort || null].filter(Boolean).join(" · ") + (cur.fast ? " ⚡" : ""); };
    const setCurModel = (m) => { if (m) { cur.model = m; paintTag(); } };
    const curInfo = () => ccMeta.models.find((md) => md.resolvedModel === cur.model || md.value === cur.model || `claude-${md.value}` === cur.model);
    const applySettings = async (settings, done) => {
      const r = await call("ccControl", { key, subtype: "apply_flag_settings", settings }).catch((e) => ({ error: e.message }));
      if (r?.error) return toast(r.error, "error");
      done(); paintTag();
    };
    tagEl.onclick = () => {
      if (!key || status.exited) return toast("Send a message first — models load when the chat starts.", "info");
      // A chat that lost Claude Code's list (long chats, before that was fixed): use the last full list seen.
      if (!ccMeta.models.length && !GEM) ccMeta.models = ccModelsFallback();
      if (!ccMeta.models.length) return toast("Model list not loaded yet.", "info");
      floatingMenu(tagEl, (m) => {
        const pick = (md) => menuItem(md.displayName || md.value, async () => { await safe(call, "ccControl", { key, subtype: "set_model", model: md.value }); setCurModel(md.resolvedModel || md.value); }, { desc: md.description || "", check: !!curInfo() && (curInfo().resolvedModel || curInfo().value) === (md.resolvedModel || md.value) });
        const tree = GEM ? null : modelTree(ccMeta.models);
        // Fit the menu back above the model button after its contents change.
        const place = () => { const r = tagEl.getBoundingClientRect(), mr = m.getBoundingClientRect(); m.style.top = Math.max(10, r.top - mr.height - 6) + "px"; m.style.left = Math.max(10, Math.min(r.left, innerWidth - mr.width - 10)) + "px"; };
        const draw = (fam) => {
          m.replaceChildren();
          if (fam) { // one family's versions, newest first
            const back = menuItem("← Back", () => {}, { desc: "All models" });
            back.onclick = (e) => { e.stopPropagation(); draw(null); };
            m.append(back, h("div", "menu-group", `${fam} versions`));
            for (const md of tree.families.get(fam)) m.append(pick(md));
            return place();
          }
          m.append(h("div", "menu-group", `${TOOL} model`));
          if (!tree) { for (const md of ccMeta.models) m.append(pick(md)); }
          else {
            for (const md of tree.top) m.append(pick(md));
            for (const [fam, list] of tree.families) {
              const curFam = curInfo() && list.some((x) => (x.resolvedModel || x.value) === (curInfo().resolvedModel || curInfo().value));
              const it = menuItem(`${fam} ›`, () => {}, { desc: `${list[0].displayName}${list.length > 1 ? ` · ${list.length} versions` : ""}`, check: curFam });
              it.onclick = (e) => { e.stopPropagation(); draw(fam); };
              m.append(it);
            }
          }
          extras();
          place();
        };
        const extras = () => {
        const info = curInfo();
        if (GEM) return; // Gemini: model only (no effort / fast mode)
        const levels = info ? (info.supportsEffort ? info.supportedEffortLevels || [] : []) : [...new Set(ccMeta.models.flatMap((md) => md.supportedEffortLevels || []))];
        if (levels.length) {
          m.append(h("div", "menu-group", "Effort — how hard Claude thinks"));
          const desc = { low: "Fastest, for simple tasks", medium: "Balanced", high: "Thorough (usual default)", xhigh: "Extra thorough", max: "Everything it's got — this chat only" };
          for (const lv of levels) m.append(menuItem(lv[0].toUpperCase() + lv.slice(1), () => applySettings({ effortLevel: lv }, () => (cur.effort = lv)), { desc: desc[lv] || "", check: cur.effort === lv }));
          if (cur.effort) m.append(menuItem("Model default", () => applySettings({ effortLevel: null }, () => (cur.effort = "")), { desc: "Go back to the model's usual effort" }));
        }
        if (!info || info.supportsFastMode) {
          m.append(h("div", "menu-group", "Speed"));
          const blocked = !cur.fast && FAST_WHY[cur.fastWhy] && cur.fastWhy !== "sdk_opt_in_required";
          m.append(menuItem(cur.fast ? "Fast mode: on ⚡" : blocked ? "Fast mode: unavailable" : "Fast mode: off", () => {
            if (blocked) return toast(FAST_WHY[cur.fastWhy], "warn");
            applySettings({ fastMode: !cur.fast }, () => { cur.wantFast = !cur.fast; if (!cur.wantFast) cur.fast = false; toast(cur.wantFast ? "Fast mode requested — it applies from your next message." : "Fast mode off.", "info"); });
          }, { desc: blocked ? FAST_WHY[cur.fastWhy] : "Faster replies; uses your usage limits faster" }));
        }
        };
        draw(null);
      });
    };

    let stick = true;
    body.addEventListener("scroll", () => { stick = body.scrollHeight - body.scrollTop - body.clientHeight < 140; });
    const scroll = () => { if (stick) body.scrollTop = body.scrollHeight; };
    const tools = new Map(), cards = new Map();
    let preview = null; // live typing preview
    // "Claude is working…" — tap to watch the thinking live.
    const typing = h("div", "working hidden");
    const tHead = h("button", "work-head"); const tText = h("span", null, `${AI} is working…`);
    tHead.append(h("span", "orb"), tText, svg(ICON.caret, "caret"));
    const tPanel = h("div", "work-panel hidden"); const tNow = h("div", "work-now"); const tThink = h("div", "work-think");
    tPanel.append(tNow, tThink);
    typing.append(tHead, tPanel);
    const act = { phase: "waiting", detail: "", thinking: "", started: Date.now(), open: false };
    const renderAct = () => {
      const secs = Math.round((Date.now() - act.started) / 1000);
      const label = { waiting: `${AI} is working…`, thinking: "Thinking…", writing: "Writing…", tool: act.detail ? `Running ${act.detail}…` : "Using a tool…" }[act.phase];
      const tok = act.tokens ? ` · ↓ ${fmtNum(act.tokens)} tokens` : "";
      tText.textContent = flavorOn() && act.phase !== "tool" ? `${flavorWord(act.started)}… (${fmtSecs(secs)}${tok})` : `${label} ${fmtSecs(secs)}${tok}`;
      typing.classList.toggle("open", act.open);
      tPanel.classList.toggle("hidden", !act.open);
      if (!act.open) return;
      tNow.textContent = act.phase === "tool" ? `Running ${act.detail}` : act.phase === "writing" ? "Writing the reply" : act.phase === "thinking" ? "Thinking" : "Working";
      tThink.textContent = act.thinking ? act.thinking.slice(-6000) : "No thinking shared for this step yet.";
      tThink.scrollTop = tThink.scrollHeight;
    };
    tHead.onclick = () => { act.open = !act.open; renderAct(); };

    // ---- subagents and background tasks ("3 agents working · 1 background task")
    const bg = new Map(); // tool_use id -> { kind: "agent"|"task", label, type, started, ended, ok, last, steps, card }
    const taskIds = new Map(); // Claude Code task_id -> tool_use id
    const bgBar = h("div", "cc-bgbar hidden");
    const bgHead = h("button", "cc-bghead"); const bgText = h("span"); const bgSpin = h("span", "cc-bgspin");
    bgHead.append(bgSpin, bgText, svg(ICON.caret, "caret"));
    const bgList = h("div", "cc-bglist hidden");
    bgBar.append(bgHead, bgList);
    let bgOpen = false;
    bgHead.onclick = () => { bgOpen = !bgOpen; renderBg(); };
    const dur = (a, b) => { const s = Math.max(0, Math.round(((b || Date.now()) - a) / 1000)); return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`; };
    function renderBg() {
      const all = [...bg.values()];
      const runA = all.filter((x) => x.kind === "agent" && !x.ended).length, runT = all.filter((x) => x.kind === "task" && !x.ended).length;
      bgBar.classList.toggle("hidden", !all.length);
      if (!all.length) return;
      const parts = [];
      if (runA) parts.push(`${runA} agent${runA > 1 ? "s" : ""} working`);
      if (runT) parts.push(`${runT} background task${runT > 1 ? "s" : ""}`);
      bgText.textContent = parts.length ? parts.join(" · ") : `${all.length} agent${all.length > 1 ? "s" : ""} & task${all.length > 1 ? "s" : ""} — all finished`;
      bgSpin.classList.toggle("on", !!(runA || runT));
      bgBar.classList.toggle("open", bgOpen);
      bgList.classList.toggle("hidden", !bgOpen);
      if (bgOpen) {
        bgList.replaceChildren(...all.sort((a, b) => (!!a.ended - !!b.ended) || b.started - a.started).map((x) => {
          const r = h("div", "cc-bgitem" + (x.ended ? (x.ok === false ? " err" : " done") : ""));
          r.append(h("span", "dot"), h("div", "t", x.label), h("div", "m", [x.kind === "agent" ? x.type || "agent" : "background command", x.ended ? `${x.ok === false ? "failed" : "done"} in ${dur(x.started, x.ended)}` : `running ${dur(x.started)}`, x.steps ? `${x.steps} step${x.steps > 1 ? "s" : ""}` : null].filter(Boolean).join(" · ")));
          if (x.last && !x.ended) r.append(h("div", "l", x.last));
          r.onclick = () => x.card?.scrollIntoView({ behavior: "smooth", block: "center" });
          return r;
        }));
      }
      for (const x of all) if (x.card) x.card.querySelector(".ag-state").textContent = x.ended ? `${x.ok === false ? "Failed" : "Done"} · ${dur(x.started, x.ended)}` : `Working · ${dur(x.started)}${x.last ? " · " + x.last : ""}`;
      for (const x of all) if (x.card) x.card.classList.toggle("running", !x.ended);
    }
    const bgTimer = setInterval(() => { if ([...bg.values()].some((x) => !x.ended)) renderBg(); }, 1000);
    compWrap.prepend(bgBar);
    compWrap.prepend($("#banners")); // updates, approvals elsewhere, connection problems — visible here too
    function trackUse(id, name, i, ts) {
      if (/^(Task|Agent)$/.test(name)) { bg.set(id, { kind: "agent", label: i.description || (i.prompt || "").slice(0, 80) || "Subagent", type: i.subagent_type, started: ts || Date.now(), steps: 0 }); renderBg(); return true; }
      if (name === "Bash" && i.run_in_background) { bg.set(id, { kind: "task", label: i.description || String(i.command || "").slice(0, 80), started: ts || Date.now() }); renderBg(); }
      return false;
    }
    function trackDone(id, isError, ts) {
      const x = bg.get(id);
      if (!x || x.ended || x.kind === "task") return; // background tasks finish via their notice, not the "started" result
      x.ended = ts || Date.now(); x.ok = !isError; renderBg();
    }
    function trackNotice(text, ts) {
      const tid = (text.match(/<tool-use-id>([^<]+)<\/tool-use-id>/) || [])[1];
      const st = (text.match(/<status>([^<]+)<\/status>/) || [])[1];
      const x = tid && bg.get(tid);
      if (x && !x.ended) { x.ended = ts || Date.now(); x.ok = !/fail|error|killed/i.test(st || "") && !/exit code [1-9]/.test(text); renderBg(); }
    }
    const actTimer = setInterval(() => { if (!typing.classList.contains("hidden")) renderAct(); }, 1000);

    // ---- rendering helpers
    let wEl = null;
    const queued = new Set();
    const clearQueued = () => { for (const q of queued) q.remove(); queued.clear(); };
    const markQueued = (w) => {
      const q = h("div", "q-tag");
      const now = h("button", "q-now", "Send now");
      now.title = "Stop what Claude is doing so it reads this right away";
      now.onclick = async () => { now.disabled = true; now.textContent = "Interrupting…"; await safe(call, "ccControl", { key, subtype: "interrupt" }); };
      q.append(h("span", null, "Queued — Claude will read this at its next step"), now);
      w.querySelector("div")?.append(q);
      queued.add(q);
    };
    const addUser = (text, images = [], entry = null) => {
      wEl = null;
      const peer = parsePeer(text);
      if (peer) { inner.insertBefore(peerBubble(peer), typing.isConnected ? typing : null); return; }
      const w = h("div", "msg-user");
      const col = h("div", "ucol"); // width limit lives here; the bubble inside fills it (see .ucol in styles.css)
      if (images.length) { const row = h("div", "imgs"); for (const src of images) row.append(imgThumb(src, "")); col.append(row); }
      if (text) col.append(h("div", "bubble", text));
      // "Edit from here": a new copy of the chat that goes back to just before this message (the original stays).
      if (entry?.before && histId) {
        const acts = h("div", "msg-acts");
        const rw = h("button", "msg-act", "↶ Edit from here");
        rw.title = "Go back to this message, change it and continue — in a copy, so this chat stays as it was";
        rw.onclick = () => forkView({ at: entry.before, cutTs: entry.ts, draft: entry.text });
        const cp = h("button", "msg-act", "Copy");
        cp.onclick = () => { navigator.clipboard.writeText(entry.text || ""); toast("Copied.", "info"); };
        acts.append(cp, rw); col.append(acts);
      }
      wEl = w;
      w.append(col); inner.insertBefore(w, typing.isConnected ? typing : null);
    };
    // Consecutive image-only entries (pasted images) join the next user bubble.
    let pendingImgs = [];
    const addText = (text) => { const d = h("div", "md"); renderMd(d, text); inner.append(d); };
    const addThinking = (text) => { const d = h("details", "thinking"); const sm = h("summary"); sm.append(h("span", null, "Thought process"), svg(ICON.caret, "caret")); d.append(sm, h("div", "body", text)); inner.append(d); };
    const addTool = (id, name, input, ts) => {
      const i = input || {};
      if (trackUse(id, name, i, ts)) {
        // Subagents get a card instead of a plain tool row.
        const card = h("details", "ag-card running");
        const sm = h("summary");
        sm.append(h("span", "ag-ic"), h("span", "ag-t", i.description || "Subagent"), h("span", "ag-type", i.subagent_type || "agent"), h("span", "ag-state", "Working…"));
        card.append(sm, h("div", "lbl", "Asked to"), h("pre", null, String(i.prompt || "").slice(0, 4000)));
        bg.get(id).card = card;
        tools.set(id, card);
        inner.insertBefore(card, typing.isConnected ? typing : null);
        renderBg();
        return;
      }
      // Messaging another chat: a little conversation card (Claude → chat, then its reply).
      if (name === "mcp__pistudio__message_chat") {
        const card = h("div", "peer-convo running");
        const out = h("div", "peer-msg mine"); out.style.setProperty("--c", "#e08a5f");
        const oh = h("div", "peer-h"); oh.append(h("i"), h("b", null, "Claude"), h("span", null, `→ ${i.chat || "chat"}`));
        const om = h("div", "md"); renderMd(om, String(i.message || ""));
        out.append(oh, om);
        card.append(out, h("div", "peer-wait", `Waiting for “${i.chat || "chat"}” to reply…`));
        tools.set(id, card); inner.insertBefore(card, typing.isConnected ? typing : null);
        return;
      }
      if (name === "mcp__pistudio__list_chats") {
        const d = h("details", "cv-tool"); const sm = h("summary"); sm.append(h("b", null, "Chats"), document.createTextNode(" looked up the chats it can message")); d.append(sm);
        tools.set(id, d); inner.insertBefore(d, typing.isConnected ? typing : null);
        return;
      }
      // A file Claude handed over: a card with a Download button.
      if (name === "mcp__pistudio__send_file" && i.path) {
        const card = sentFileCard(i.path, i.note, () => downloadChatFile({ nodeId: node.id, cwd: status.cwd || item.cwd }, i.path));
        tools.set(id, card); inner.insertBefore(card, typing.isConnected ? typing : null);
        return;
      }
      // Claude's to-do list shows as a checklist.
      if (name === "TodoWrite" && Array.isArray(i.todos)) {
        const box = h("div", "cc-todos");
        box.append(h("div", "cc-todos-h", "To-do list"));
        for (const t of i.todos) { const r = h("div", "cc-todo " + (t.status || "")); r.append(h("span", "box", t.status === "completed" ? "✓" : t.status === "in_progress" ? "▸" : ""), h("span", null, t.status === "in_progress" ? t.activeForm || t.content : t.content)); box.append(r); }
        tools.set(id, box); inner.insertBefore(box, typing.isConnected ? typing : null);
        return;
      }
      const d = h("details", "cv-tool");
      const brief = String(i.command || i.file_path || i.path || i.pattern || i.url || i.query || i.description || "").split("\n")[0].slice(0, 140);
      const sm = h("summary"); sm.append(h("b", null, name), document.createTextNode(" " + brief));
      if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(name) && (i.file_path || i.notebook_path)) sm.append(dlButton(() => downloadChatFile({ nodeId: node.id, cwd: status.cwd || item.cwd }, i.file_path || i.notebook_path)));
      d.append(sm);
      if (name === "Bash") d.append(h("pre", null, "$ " + (i.command || "")));
      else if ((name === "Edit" || name === "MultiEdit") && i.file_path) {
        const pre = h("pre", "diff");
        for (const e of name === "MultiEdit" ? i.edits || [] : [i]) {
          for (const l of String(e.old_string ?? "").split("\n").slice(0, 60)) pre.append(h("span", "del", "- " + l));
          for (const l of String(e.new_string ?? "").split("\n").slice(0, 60)) pre.append(h("span", "add", "+ " + l));
        }
        d.append(pre);
        d.open = !narrow(); // edits are worth seeing
      } else if (name === "Write" && i.file_path) d.append(h("pre", null, String(i.content || "").slice(0, 4000)));
      else d.append(h("pre", null, JSON.stringify(i, null, 1).slice(0, 4000)));
      tools.set(id, d); inner.insertBefore(d, typing.isConnected ? typing : null);
    };
    const addResult = (id, text, err, images = [], ts) => {
      trackDone(id, err, ts);
      const d = tools.get(id);
      if (d?.classList.contains("sent-file")) { if (err) { d.classList.add("error"); const sub = d.querySelector(".sf-sub"); if (sub) sub.textContent = text || "File not found"; } return; }
      if (d?.classList.contains("ag-card")) { if (text) { d.append(h("div", "lbl", "Reported back")); const md = h("div", "md"); renderMd(md, text.slice(0, 20000)); d.append(md); } return; }
      if (d?.classList.contains("peer-convo")) {
        d.classList.remove("running"); d.querySelector(".peer-wait")?.remove();
        const m = String(text || "").match(/^Reply from "([\s\S]*?)" \(([^)]*)\):\n\n([\s\S]*)$/);
        if (err || !m) { d.append(h("div", "peer-err", text || "No reply.")); return; }
        const body = m[3].replace(/\n\n\(\d+ other chats? also matched[^)]*\)$/, "");
        d.append(peerBubble({ kind: "chat", name: m[1], label: m[2], color: peerColor("chat", m[2]), body }));
        return;
      }
      if (!d || d.classList.contains("cc-todos")) return;
      if (text) d.append(h("pre", null, text));
      else if (!images.length) d.append(h("pre", null, "(no output)"));
      if (images.length) { const g = h("div", "thumbs"); for (const src of images) g.append(imgThumb(src)); d.append(g); d.open = true; }
      if (err) d.classList.add("err");
    };
    const clearPreview = () => { preview?.el.remove(); preview = null; };

    function renderEvent(ev, live) {
      switch (ev.type) {
        case "user": {
          const content = ev.message?.content;
          if (ev.parent_tool_use_id && bg.get(ev.parent_tool_use_id)) break; // a subagent's own tool results
          const toSrc = (x) => (x?.type === "image" && x.source?.data ? `data:${x.source.media_type || "image/png"};base64,${x.source.data}` : null);
          if (ev.pi_local) {
            const wasBusy = live && status.busy;
            addUser(textOf(content), (Array.isArray(content) ? content : []).map(toSrc).filter(Boolean));
            if (wasBusy && wEl) markQueued(wEl);
            break;
          }
          if (live && Array.isArray(content) && content.some((b) => b.type === "tool_result")) clearQueued(); // delivered with the next step
          if (Array.isArray(content)) { const imgs = content.filter((b) => b.type === "image").map(toSrc).filter(Boolean); if (imgs.length) addUser("", imgs); }
          if (Array.isArray(content)) for (const b of content) {
            if (b.type === "tool_result") { const parts = Array.isArray(b.content) ? b.content : []; addResult(b.tool_use_id, typeof b.content === "string" ? b.content : parts.filter((x) => x.type === "text").map((x) => x.text).join("\n"), b.is_error, parts.map(toSrc).filter(Boolean), ev.pi_ts); }
            else if (b.type === "text" && /^\s*<task-notification>/.test(b.text)) { trackNotice(b.text); const sm = (b.text.match(/<summary>([\s\S]*?)<\/summary>/) || [])[1]; inner.insertBefore(h("div", "divider", (sm || "Background task update").replace(/^Background command "([^"]+)"/, "Background task: $1")), typing.isConnected ? typing : null); }
          }
          break;
        }
        case "pi_settings": {
          const st = ev.settings || {};
          if ("effortLevel" in st) cur.effort = st.effortLevel || "";
          if ("fastMode" in st && !st.fastMode) cur.fast = false;
          paintTag();
          break;
        }
        case "control_response": {
          const r = ev.response?.response;
          if (r?.commands) ccMeta.commands = r.commands;
          if (r?.models) { ccMeta.models = r.models; if (!GEM && r.models.length > 4) try { localStorage.setItem("pistudio.ccModels", JSON.stringify(r.models)); } catch {} }
          break;
        }
        case "assistant":
          // A subagent's own steps: count them on its card instead of filling the main chat.
          if (ev.parent_tool_use_id && bg.get(ev.parent_tool_use_id)) {
            const x = bg.get(ev.parent_tool_use_id);
            for (const b of ev.message?.content || []) {
              if (b.type === "tool_use") { x.steps = (x.steps || 0) + 1; const bi = b.input || {}; x.last = `${b.name}${bi.command ? ": " + String(bi.command).split("\n")[0].slice(0, 50) : bi.file_path ? " " + baseName(bi.file_path) : bi.pattern ? " " + bi.pattern : ""}`; }
              else if (b.type === "text" && b.text.trim()) x.last = b.text.trim().split("\n")[0].slice(0, 80);
            }
            renderBg();
            break;
          }
          clearPreview();
          { const u = ev.message?.usage; if (u) addTokens(ev.message.id, [u.input_tokens || 0, u.output_tokens || 0, u.cache_read_input_tokens || 0, u.cache_creation_input_tokens || 0]); if (u) setUsage((u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0), ev.message.model); }
          for (const b of ev.message?.content || []) {
            if (b.type === "text" && b.text.trim()) addText(b.text);
            else if (b.type === "thinking" && b.thinking) addThinking(b.thinking);
            else if (b.type === "tool_use") { addTool(b.id, b.name, b.input, ev.pi_ts); act.phase = "tool"; act.detail = `${b.name}${b.input?.command ? ": " + String(b.input.command).split("\n")[0].slice(0, 50) : b.input?.file_path ? " " + baseName(b.input.file_path) : ""}`; }
          }
          if (ev.message?.model) setCurModel(ev.message.model);
          break;
        case "stream_event": {
          if (!live) break;
          const e = ev.event || {};
          if (e.type === "message_start") act.tokBase = act.tokens || 0;
          if (e.type === "message_delta" && e.usage?.output_tokens) act.tokens = (act.tokBase || 0) + e.usage.output_tokens;
          if (e.type === "content_block_start" && (e.content_block?.type === "text" || e.content_block?.type === "thinking")) {
            clearPreview();
            preview = { el: h("div", e.content_block.type === "text" ? "md cc-preview" : "thinking-live"), text: "", kind: e.content_block.type };
            inner.insertBefore(preview.el, typing);
          } else if (e.type === "content_block_delta" && preview) {
            preview.text += e.delta?.text || e.delta?.thinking || "";
            if (e.delta?.thinking) { act.thinking = (act.thinking + e.delta.thinking).slice(-12000); act.phase = "thinking"; }
            else if (e.delta?.text) act.phase = "writing";
            if (act.open) renderAct();
            if (preview.kind === "text") renderMd(preview.el, preview.text); else preview.el.textContent = "Thinking… " + preview.text.slice(-240);
          }
          break;
        }
        case "control_request": if (ev.request?.subtype === "can_use_tool") addCard(ev.request_id, ev.request); break;
        case "pi_answered": resolveCard(ev.request_id, ev.decision); break;
        case "control_cancel_request": resolveCard(ev.request_id, "cancelled"); break;
        case "result": {
          clearPreview(); clearQueued();
          if (ev.total_cost_usd != null) pst.cost = ev.total_cost_usd;
          paintPanel();
          fastState(ev);
          { const w = Math.max(0, ...Object.values(ev.modelUsage || {}).map((m) => m.contextWindow || 0)); if (w) { ctx.window = w; renderCtx(); } }
          const secsTaken = ev.duration_ms ? Math.round(ev.duration_ms / 1000) : null;
          const bits = flavorOn() && ev.subtype === "success" && secsTaken != null
            ? [`✻ ${pick(FLAVOR_PAST)} for ${fmtSecs(secsTaken)}`, ev.usage?.output_tokens ? `${fmtNum(ev.usage.output_tokens)} tokens` : null, ev.total_cost_usd ? `$${ev.total_cost_usd.toFixed(4)}` : null].filter(Boolean)
            : [ev.subtype === "success" ? "Done" : "Stopped", secsTaken != null ? `${secsTaken}s` : null, ev.total_cost_usd ? `$${ev.total_cost_usd.toFixed(4)}` : null].filter(Boolean);
          inner.append(h("div", "divider", bits.join(" · ")));
          if (ev.is_error && ev.result) inner.append(h("div", "note error", ev.result));
          break;
        }
        case "rate_limit_event": {
          const i = ev.rate_limit_info || {};
          if (i.utilization >= 0.75) inner.append(h("div", "note warn", `You've used ${Math.round(i.utilization * 100)}% of your ${i.rateLimitType === "five_hour" ? "5-hour" : "weekly"} Claude limit${i.resetsAt ? " · " + fmtReset(i.resetsAt * 1000) : ""}`));
          break;
        }
        case "pi_error": inner.append(h("div", "note error", ev.message)); break;
        case "system": {
          if (ev.subtype === "init" && ev.model) setCurModel(ev.model);
          if (ev.subtype === "init") { fastState(ev); if (ev.claude_code_version) { pst.ver = ev.claude_code_version; paintPanel(); } }
          // Claude Code's structured task events: subagents and background commands.
          if (ev.subtype === "task_started" && ev.tool_use_id && !(ev.task_type === "local_bash" && ev.is_backgrounded === false && !bg.has(ev.tool_use_id))) {
            taskIds.set(ev.task_id, ev.tool_use_id);
            const x = bg.get(ev.tool_use_id) || { kind: ev.task_type === "local_bash" ? "task" : "agent", started: ev.pi_ts || Date.now() };
            if (ev.pi_ts) x.started = Math.min(x.started || ev.pi_ts, ev.pi_ts);
            x.kind = ev.task_type === "local_bash" ? "task" : "agent";
            x.label = ev.description || x.label; x.type = ev.subagent_type || x.type;
            bg.set(ev.tool_use_id, x); renderBg();
          } else if (ev.subtype === "task_progress") {
            const x = bg.get(ev.tool_use_id || taskIds.get(ev.task_id));
            if (x) { x.last = ev.description; if (ev.usage?.tool_uses != null) x.steps = ev.usage.tool_uses; renderBg(); }
          } else if (ev.subtype === "task_updated" && ev.patch?.status && ev.patch.status !== "running") {
            const x = bg.get(taskIds.get(ev.task_id));
            if (x && !x.ended) { x.ended = ev.patch.end_time || Date.now(); x.ok = ev.patch.status === "completed"; renderBg(); }
          } else if (ev.subtype === "task_notification") {
            const x = bg.get(ev.tool_use_id || taskIds.get(ev.task_id));
            if (x && !x.ended) { x.ended = ev.pi_ts || Date.now(); x.ok = ev.status === "completed"; renderBg(); }
          }
          break;
        }
      }
      if (inner.lastChild !== typing) inner.append(typing);
    }

    // ---- approval cards
    function preview_(r) {
      const i = r.input || {}, wrap = h("div", "ap-body");
      const name = r.tool_name;
      if (name === "Bash") wrap.append(h("pre", "ap-code", "$ " + (i.command || "")));
      else if (name === "Edit" || name === "MultiEdit") {
        wrap.append(h("div", "ap-path", i.file_path || ""));
        const pre = h("pre", "diff ap-code");
        for (const e of name === "MultiEdit" ? i.edits || [] : [i]) {
          for (const l of String(e.old_string ?? "").split("\n").slice(0, 40)) pre.append(h("span", "del", "- " + l));
          for (const l of String(e.new_string ?? "").split("\n").slice(0, 40)) pre.append(h("span", "add", "+ " + l));
        }
        wrap.append(pre);
      } else if (name === "Write") { wrap.append(h("div", "ap-path", i.file_path || ""), h("pre", "ap-code", String(i.content || "").slice(0, 3000))); }
      else if (name === "WebFetch" || name === "WebSearch") wrap.append(h("pre", "ap-code", i.url || i.query || JSON.stringify(i)));
      else wrap.append(h("pre", "ap-code", JSON.stringify(i, null, 1).slice(0, 3000)));
      return wrap;
    }
    const ruleText = (sugs) => (sugs || []).map((s) => s.type === "addRules" ? (s.rules || []).map((r) => `${r.toolName}${r.ruleContent ? `(${r.ruleContent})` : ""}`).join(", ") : s.type === "addDirectories" ? `files in ${(s.directories || []).map((d) => baseName(d)).join(", ")}` : s.type === "setMode" ? `switch to ${s.mode}` : "").filter(Boolean).join(" · ");
    function addCard(rid, r) {
      if (cards.has(rid)) return;
      const card = h("div", "ap-card");
      const answer = async (decision, extra = {}) => {
        card.classList.add("busy");
        const ok = await safe(call, "ccPermission", { key, requestId: rid, decision, ...extra });
        if (ok) window.PiStudioApp?.haptic?.(decision === "deny" ? "warning" : "success");
        if (!ok) card.classList.remove("busy");
      };
      if (r.tool_name === "AskUserQuestion") {
        card.classList.add("q");
        card.append(h("div", "ap-title", `${AI} has a question`));
        const answers = {};
        const qs = r.input?.questions || [];
        for (const q of qs) {
          const qb = h("div", "ap-q");
          qb.append(h("div", "ap-qt", q.question));
          const opts = h("div", "ap-opts");
          const picked = new Set();
          for (const o of q.options || []) {
            const b = h("button", "ap-opt");
            b.append(h("b", null, o.label), o.description ? h("span", null, o.description) : "");
            b.onclick = () => {
              if (q.multiSelect) { picked.has(o.label) ? picked.delete(o.label) : picked.add(o.label); b.classList.toggle("on"); }
              else { picked.clear(); picked.add(o.label); $$(".ap-opt", opts).forEach((x) => x.classList.toggle("on", x === b)); }
              answers[q.question] = [...picked].join(", ");
            };
            opts.append(b);
          }
          const other = h("input", "ap-other"); other.placeholder = "Or type your own answer";
          other.oninput = () => { answers[q.question] = other.value; };
          qb.append(opts, other);
          card.append(qb);
        }
        const acts = h("div", "ap-acts");
        const send = h("button", "small-btn primary", "Send answers");
        send.onclick = () => { if (qs.some((q) => !answers[q.question])) return toast("Answer each question first.", "warning"); answer("allow", { updatedInput: { ...r.input, answers } }); };
        const skip = h("button", "small-btn", "Skip");
        skip.onclick = () => answer("deny", { message: "The user skipped the question." });
        acts.append(skip, send);
        card.append(acts);
      } else if (r.tool_name === "ExitPlanMode") {
        card.classList.add("plan");
        card.append(h("div", "ap-title", "Claude's plan — approve to start making changes"));
        const md = h("div", "md ap-plan"); renderMd(md, r.input?.plan || ""); card.append(md);
        const fb = h("input", "ap-other"); fb.placeholder = "Changes you want (optional)";
        const acts = h("div", "ap-acts");
        const keep = h("button", "small-btn", "Keep planning");
        keep.onclick = () => answer("deny", { message: fb.value || "The user wants to keep planning." });
        const go = h("button", "small-btn primary", "Approve plan");
        go.onclick = () => answer("allow");
        acts.append(keep, go);
        card.append(fb, acts);
      } else {
        card.append(h("div", "ap-title", `${AI} wants to ${GEM && r.description ? r.description.replace(/^./, (x) => x.toLowerCase()) : `use ${r.display_name || r.tool_name}`}`));
        if (r.description || r.title) card.append(h("div", "ap-desc", r.title || r.description));
        if (r.decision_reason) card.append(h("div", "ap-why", r.decision_reason));
        card.append(preview_(r));
        const deny = h("input", "ap-other hidden"); deny.placeholder = "Tell Claude what to do instead (optional)";
        const acts = h("div", "ap-acts");
        const no = h("button", "small-btn danger", "Deny");
        no.onclick = () => { if (deny.classList.contains("hidden")) { deny.classList.remove("hidden"); deny.focus(); no.textContent = "Deny & send"; return; } answer("deny", { message: deny.value || "The user denied this." }); };
        const yes = h("button", "small-btn primary", "Allow");
        yes.onclick = () => answer("allow");
        acts.append(no);
        const rules = ruleText(r.permission_suggestions);
        if (rules && !r.suppress_always_allow_rule) {
          const always = h("button", "small-btn", "Always allow");
          always.title = `Don't ask again for: ${rules}`;
          always.onclick = () => answer("always");
          acts.append(always);
        }
        acts.append(yes);
        card.append(deny, acts);
        if (rules && !r.suppress_always_allow_rule) card.append(h("div", "ap-rule", `“Always allow” remembers: ${rules}`));
      }
      cards.set(rid, card);
      inner.insertBefore(card, typing);
      stick = true; scroll();
    }
    function resolveCard(rid, decision) {
      const c = cards.get(rid);
      if (!c || c.classList.contains("done")) return;
      c.classList.add("done");
      c.querySelectorAll("button, input").forEach((b) => (b.disabled = true));
      c.append(h("div", "ap-done", decision === "deny" ? "Denied" : decision === "always" ? "Allowed (and remembered)" : decision === "cancelled" ? "No longer needed" : "Allowed"));
    }
    function applyStatus(st) {
      status = st || status;
      const pend = status.pending?.length || 0;
      const working = status.busy && !pend;
      stateEl.className = "cc-state" + (pend ? " wait" : working ? " busy" : "");
      stateEl.textContent = !key ? "Not running — send a message to continue" : status.exited ? "Ended" : pend ? `Waiting for you (${pend})` : working ? "Working…" : "Idle";
      if (working && typing.classList.contains("hidden")) { act.started = Date.now(); act.thinking = ""; act.phase = "waiting"; act.tokens = 0; act.tokBase = 0; }
      typing.classList.toggle("hidden", !working);
      stopB.classList.toggle("hidden", !status.busy);
      const m = MODES.find((x) => x[0] === (status.mode || "default"));
      modeBtn.textContent = m ? m[1] : status.mode || "Ask before acting";
      modeBtn.classList.toggle("danger", status.mode === "bypassPermissions");
      for (const p of status.pending || []) addCard(p.request_id, p);
      if (item.forkFrom && status.sessionId && status.sessionId !== item.forkFrom) { item.id = histId = status.sessionId; item.forkFrom = item.forkAt = item.forkCutTs = null; }
    }

    // ---- actions
    async function ensureRunning() {
      if (key && !status.exited) return true;
      if (item.live && !item.ccKey && !(await confirmModal("This session is open somewhere else", "Continuing here runs it in a second place too, and the two copies will drift apart. Continue anyway?"))) return false;
      const fork = !!item.forkFrom;
      const r = await safe(call, "ccStart", { id: node.id, sessionId: item.id || item.forkFrom || undefined, cwd: item.cwd, mode: status.mode || undefined, fork, at: fork ? item.forkAt || undefined : undefined, kind: GEM ? "gemini" : undefined });
      if (!r) return false;
      key = r.key; S_CC.open = key; pushFocus(); status = { busy: false, pending: [] }; watching = false;
      applyStatus();
      return true;
    }
    async function sendMsg() {
      let text = ta.value.trim();
      if (files.some((f) => !f.path && !f.error)) return toast("Wait for the files to finish uploading.", "warning");
      const sent = files.filter((f) => f.path);
      text = (text + attachNote(sent)).trim();
      if (!text && !atts.length) return;
      // /permissions: the terminal's screen for allow / ask / deny rules, as a Pi Studio screen.
      if (/^\/permissions\s*$/i.test(text)) { ta.value = ""; return openPermissions(node, status.cwd || item.cwd, AI); }
      // /login: Claude Code's sign-in, in a terminal on this chat's computer (the terminal's own /login can't run here).
      if (/^\/login\s*$/i.test(text)) { ta.value = ""; toast(`Opening Claude's sign-in on ${node.name || "the computer"} — open the link it shows, sign in, then paste the code back.`, "info"); return startTerminal(node, "claude-login", null, status.cwd || item.cwd); }
      // /exit or /quit ends the chat (like the terminal). It stays in Recents to read or continue later.
      if (/^\/(exit|quit)\s*$/i.test(text)) {
        ta.value = "";
        if (key && !status.exited) { await safe(call, "ccStop", { key }); toast(`${TOOL} chat ended — it's in Recents if you want to continue it later.`, "info"); }
        return close(null);
      }
      if (!(await ensureRunning())) return;
      const images = atts.splice(0);
      files.splice(0);
      renderAtts();
      ta.value = "";
      ta.style.height = "auto";
      stick = true;
      window.PiStudioApp?.haptic?.("light");
      await safe(call, "ccSend", { key, text, images });
    }
    sendB.onclick = sendMsg;
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !narrow()) { e.preventDefault(); sendMsg(); } });
    ta.addEventListener("input", () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 160) + "px"; });
    stopB.onclick = () => key && call("ccControl", { key, subtype: "interrupt" });
    modeBtn.onclick = () => floatingMenu(modeBtn, (m) => {
      m.append(h("div", "menu-group", "Permission mode"));
      for (const [id, label, desc] of MODES) m.append(menuItem(label, async () => {
        if ((id === "bypassPermissions" || id === "yolo") && !(await confirmModal("Bypass all permissions?", `${AI} will run any command and edit any file without asking.`))) return;
        status.mode = id;
        if (key && !status.exited) await safe(call, "ccControl", { key, subtype: "set_permission_mode", mode: id });
        applyStatus();
      }, { check: (status.mode || "default") === id, desc }));
    });
    const sid = () => item.id || status.sessionId || null;
    const chatMenu = () => GEM ? [
      menuItem("Find in chat", openFind),
      menuItem("Open folder", () => { close(null); C.tab = "files"; C.path = item.cwd; C.pathNode = node.id; C.cur = node.id; openComputers(); }),
      ...(sid() ? [menuItem("Copy session ID", () => navigator.clipboard.writeText(sid()))] : []),
      ...(key && !status.exited ? [h("div", "menu-sep"), menuItem(`End this ${TOOL} chat`, () => call("ccStop", { key }))] : []),
    ] : [
      ...(sid() ? [menuItem("Rename…", async () => {
        const n = await promptModal("Rename chat", "Shows in Recents here and in Claude Code's /resume list.", { value: item.title || "" });
        if (!n?.trim()) return;
        if (await safe(call, "node", { id: node.id, method: "POST", path: "/claude/rename", body: { id: sid(), title: n.trim() } })) {
          item.title = n.trim(); $("#session-title").textContent = item.title; refreshSessions(); toast("Renamed.", "info");
        }
      })] : []),
      menuItem("Find in chat", openFind),
      ...(histId ? [menuItem("Fork into a new chat", () => forkView(), { desc: "A copy you can take somewhere else — this one stays as it is" })] : []),
      menuItem("Open in terminal instead", () => { close(null); startTerminal(node, item.id ? "claude-resume" : "claude-new", item.id, item.cwd); }),
      menuItem("Open folder", () => { close(null); C.tab = "files"; C.path = item.cwd; C.pathNode = node.id; C.cur = node.id; openComputers(); }),
      ...(sid() ? [menuItem("Copy session ID", () => navigator.clipboard.writeText(sid()))] : []),
      ...(key && !status.exited ? [h("div", "menu-sep"), menuItem(`End this ${TOOL} chat`, () => call("ccStop", { key }))] : []),
      ...(sid() && !(key && !status.exited) && !watching ? [h("div", "menu-sep"), menuItem("Delete chat…", async () => {
        if (!(await confirmModal("Delete this chat?", `It's moved to ~/.claude/pi-studio-trash on ${node.name}, so you can still get it back from there.`))) return;
        if (await safe(call, "node", { id: node.id, method: "POST", path: "/claude/delete", body: { id: sid() } })) { close(null); refreshSessions(); toast("Chat deleted (moved to the trash folder).", "info"); }
      })] : []),
    ];
    S_CC.menu = (anchor) => floatingMenu(anchor, (m) => m.append(...chatMenu()));
    more.onclick = () => floatingMenu(more, (m) => m.append(...chatMenu()), { above: true });

    let gemLoading = false; // while a saved Gemini chat resumes, its history is drawn once from the snapshot
    const offE = window.bridge.on("cc:event", ({ key: k, ev }) => { if (k === key && !gemLoading) { renderEvent(ev, true); scroll(); } });
    const offS = window.bridge.on("cc:status", (st) => { if (st.key === key) applyStatus(st); });
    box._cleanup = () => { offE(); offS(); clearInterval(actTimer); clearInterval(bgTimer); S_CC.open = null; renderCcBanner(); };

    // Sessions open somewhere else (e.g. in the Claude app) are shown live, read from the session file.
    let watching = !!(item.live && !item.ccKey);
    if (watching) ta.placeholder = "Open somewhere else — watching live. Type to continue it here instead…";
    const renderEntries = (entries, cut = Infinity) => {
      for (const e of entries) {
        if (e.ts && e.ts >= cut) continue;
        if (e.role === "usage") { addTokens(e.msg, e.tk); setUsage(e.used, e.model); continue; }
        if (e.role === "image") { if (e.src) pendingImgs.push(e.src); else inner.append(h("div", "hint", "(an image too large to show here)")); continue; }
        if (pendingImgs.length && e.role !== "user") { addUser("", pendingImgs); pendingImgs = []; }
        if (e.role === "user") {
          const own = e.images || [];
          addUser(e.text, [...pendingImgs, ...own.filter((x) => x.src).map((x) => x.src)], e);
          if (own.some((x) => x.omitted)) inner.insertBefore(h("div", "hint", "(an image too large to show here)"), typing.isConnected ? typing : null);
          pendingImgs = [];
        }
        else if (e.role === "assistant") addText(e.text); else if (e.role === "thinking") addThinking(e.text);
        else if (e.role === "tool_use") { let i = {}; try { i = JSON.parse(e.input); } catch {} addTool(e.id, e.name, i, e.ts); }
        else if (e.role === "tool_result") addResult(e.id, e.text, e.error, (e.images || []).filter((x) => x.src).map((x) => x.src), e.ts);
        else if (e.role === "note") { if (e.raw) trackNotice(e.raw, e.ts); inner.append(h("div", "divider", e.text)); }
      }
      if (pendingImgs.length) { addUser("", pendingImgs); pendingImgs = []; }
      if (inner.lastChild !== typing) inner.append(typing);
    };
    const token = S_CC.viewToken;
    // ---- load: history from the session file, then live events
    (async () => {
      let started = 0, events = [];
      if (key) { const a = await safe(call, "ccAttach", { key }); if (a) { events = a.events; status = a.status; started = a.status.started || 0; } }
      if (histId) {
        const r = await call("node", { id: node.id, path: `/claude/transcript?id=${histId}&turns=30` }).catch(() => null);
        if (r) {
          const liveFrom = events.find((e) => e.pi_ts)?.pi_ts;
          renderEntries(r.entries, item.forkCutTs || (key ? liveFrom || started || Infinity : Infinity)); // later messages come from the live chat itself
          // "Load earlier messages": fetch the part of the session before what's shown and put it on top.
          let start = r.start;
          if (start > 0) {
            const more = h("button", "small-btn cv-more", "Load earlier messages");
            more.onclick = async () => {
              more.textContent = "Loading…"; more.disabled = true;
              const p = await call("node", { id: node.id, path: `/claude/transcript?id=${histId}&before=${start}&turns=25` }).catch(() => null);
              if (!p) { more.textContent = "Load earlier messages"; more.disabled = false; return; }
              const before = new Set(inner.children);
              const hBefore = body.scrollHeight, topBefore = body.scrollTop;
              const keepUsed = ctx.used;
              renderEntries(p.entries.filter((e) => e.role !== "usage"));
              ctx.used = keepUsed;
              const added = [...inner.children].filter((n) => !before.has(n) && n !== typing);
              for (const n of added.reverse()) more.after(n);
              body.scrollTop = topBefore + (body.scrollHeight - hBefore);
              start = p.start;
              more.textContent = "Load earlier messages"; more.disabled = false;
              if (start <= 0) more.remove();
            };
            inner.prepend(more);
            // Scrolling up to the top loads more by itself.
            const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting) && !more.disabled && more.isConnected) more.click(); }, { root: body, rootMargin: "300px 0px 0px 0px" });
            setTimeout(() => more.isConnected && io.observe(more), 1500); // after the first scroll to the bottom
          }
          // Follow a session that's running elsewhere.
          let end = r.end;
          (async () => {
            while (watching && S_CC.viewToken === token) {
              await new Promise((res) => setTimeout(res, 2500));
              if (!watching || S_CC.viewToken !== token) break;
              const n = await call("node", { id: node.id, path: `/claude/transcript?id=${item.id}&from=${end}` }).catch(() => null);
              if (!n) continue;
              stateEl.textContent = Date.now() - n.mtime < 3 * 60e3 ? "● Live in another app — watching" : "Not running — send a message to continue";
              stateEl.className = "cc-state" + (Date.now() - n.mtime < 3 * 60e3 ? " busy" : "");
              if (n.end > end) { end = n.end; renderEntries(n.entries); scroll(); }
            }
          })();
        }
      }
      if (item.forkFrom && !key) {
        inner.append(h("div", "divider", item.forkAt ? "Rewound to here — edit your message and send. The original chat stays as it was." : "Forked — send a message to continue in this copy. The original stays as it was."));
        if (item.draft) { ta.value = item.draft; ta.dispatchEvent(new Event("input")); }
      }
      if (GEM && item.id && !key) {
        const hint = h("div", "hint", "Opening this Gemini chat…"); inner.append(hint);
        gemLoading = true;
        if (await ensureRunning()) {
          // Gemini replays the conversation while it resumes; it's ready once it reports its session.
          for (let i = 0; i < 120 && !S_CC.statuses.get(key)?.sessionId; i++) await new Promise((r) => setTimeout(r, 250));
          const a = await safe(call, "ccAttach", { key });
          if (a) { events = a.events; status = a.status; }
        }
        gemLoading = false; hint.remove();
      }
      if (events.length && !GEM) inner.append(h("div", "divider", "Continued in Pi Studio"));
      for (const ev of events) renderEvent(ev, false);
      inner.append(typing);
      applyStatus(status);
      if (watching) { stateEl.textContent = "● Live in another app — watching"; stateEl.className = "cc-state busy"; }
      body.scrollTop = body.scrollHeight;
      if (!narrow()) ta.focus();
    })();
  }
}

// ---- main-view plumbing
function enterCcView(item) {
  S_CC.viewToken = (S_CC.viewToken || 0) + 1;
  S_CC.view = item;
  setTimeout(pushFocus, 0);
  $("#scroller").classList.add("hidden");
  $("#composer-wrap").classList.add("hidden");
  $("#ccview").classList.remove("hidden");
  const tool = ccToolName(item.agentKind);
  $("#session-title").textContent = item.title || tool;
  document.title = `${item.title || tool} — ${tool} on ${item.nodeName} — Pi Studio`;
  $("#env-folder").textContent = item.cwd || ""; $("#env-folder").title = item.cwd || "";
  $("#env-model").textContent = `${tool} · ${item.nodeName}`;
  if (typeof renderSessions === "function") renderSessions();
}
function exitCcView() {
  const bn = $("#banners");
  if (bn && bn.parentElement?.id !== "composer-wrap") $("#composer-wrap").prepend(bn);
  $(".find-bar")?.querySelector("button:last-child")?.click();
  const v = $("#ccview");
  if (v.classList.contains("hidden")) return;
  S_CC.viewToken = (S_CC.viewToken || 0) + 1;
  v._cleanup?.(); v._cleanup = null;
  v.replaceChildren();
  v.classList.add("hidden");
  $("#scroller").classList.remove("hidden");
  $("#composer-wrap").classList.remove("hidden");
  S_CC.view = null; S_CC.menu = null;
  pushFocus(); S_CC.paintPanel = null; S_CC.compact = null;
  $("#env-version").previousElementSibling.textContent = "Pi";
  if (S.info?.piVersion) $("#env-version").textContent = S.info.piVersion;
  if (typeof refreshStats === "function") refreshStats();
  if (typeof refreshTitle === "function") { refreshTitle(); applyModelUI(); const a = S.agents.get(S.agentId); $("#env-folder").textContent = tilde(a?.workspace); }
  if (typeof renderSessions === "function") renderSessions();
}
