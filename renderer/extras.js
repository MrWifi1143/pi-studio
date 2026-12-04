// Emoji picker and colour scheme editor (loaded after app.js; uses its h(), modal(), floatingMenu(), toast()).

// ================================================================= emoji picker
const EMOJI_RECENT_KEY = "pistudio.emoji.recent";
let emojiGroups = null; // [{ name, items: [{ e, n }] }]
function emojiData() {
  if (!emojiGroups) emojiGroups = (window.EMOJI_DATA || []).map(([name, s]) => ({ name, items: s.split("|").map((x) => { const [e, n] = x.split("\u0001"); return { e, n }; }) }));
  return emojiGroups;
}
const emojiRecent = () => { try { return JSON.parse(localStorage.getItem(EMOJI_RECENT_KEY)) || []; } catch { return []; } };
function insertAtCursor(ta, text) {
  const s = ta.selectionStart ?? ta.value.length, e = ta.selectionEnd ?? ta.value.length;
  ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
  ta.selectionStart = ta.selectionEnd = s + text.length;
  ta.dispatchEvent(new Event("input", { bubbles: true }));
}
// Opens above the message box; picking an emoji inserts it where the cursor is and keeps the picker open.
function openEmojiPicker(anchor, ta) {
  const groups = emojiData();
  if (!groups.length) return toast("Emoji list didn't load.", "error");
  const m = floatingMenu(anchor, (m) => m.classList.add("emoji-picker"), { above: true });
  const search = h("input", "emoji-search");
  search.placeholder = "Search emoji";
  const tabs = h("div", "emoji-tabs"), grid = h("div", "emoji-grid");
  m.append(search, tabs, grid);
  const pick = (e) => {
    insertAtCursor(ta, e);
    const r = [e, ...emojiRecent().filter((x) => x !== e)].slice(0, 32);
    try { localStorage.setItem(EMOJI_RECENT_KEY, JSON.stringify(r)); } catch {}
  };
  const cell = (it) => { const b = h("button", "emoji-cell", it.e); b.title = it.n; b.onclick = () => pick(it.e); return b; };
  const showGroup = (name) => {
    grid.replaceChildren();
    $$(".emoji-tab", tabs).forEach((t) => t.classList.toggle("on", t.dataset.g === name));
    if (name === "Recent") {
      const r = emojiRecent();
      if (!r.length) return grid.append(h("div", "emoji-empty", "Emoji you use show up here."));
      for (const e of r) grid.append(cell({ e, n: "" }));
      return;
    }
    const g = groups.find((x) => x.name === name);
    for (const it of g?.items || []) grid.append(cell(it));
    grid.scrollTop = 0;
  };
  const tab = (name, icon) => { const t = h("button", "emoji-tab", icon); t.dataset.g = name; t.title = name; t.onclick = () => { search.value = ""; showGroup(name); }; tabs.append(t); };
  tab("Recent", "🕘");
  for (const g of groups) tab(g.name, g.items[0]?.e || "•");
  search.oninput = () => {
    const q = search.value.trim().toLowerCase();
    if (!q) return showGroup(emojiRecent().length ? "Recent" : groups[0].name);
    grid.replaceChildren();
    $$(".emoji-tab", tabs).forEach((t) => t.classList.remove("on"));
    const words = q.split(/\s+/);
    let n = 0;
    for (const g of groups) for (const it of g.items) if (words.every((w) => it.n.includes(w)) && n++ < 240) grid.append(cell(it));
    if (!n) grid.append(h("div", "emoji-empty", "No emoji match."));
  };
  showGroup(emojiRecent().length ? "Recent" : groups[0].name);
  // Reposition now that it has its real size (it was measured empty).
  const r = anchor.getBoundingClientRect(), mr = m.getBoundingClientRect();
  m.style.left = Math.max(10, Math.min(r.left, window.innerWidth - mr.width - 10)) + "px";
  m.style.top = Math.max(10, r.top - mr.height - 6) + "px";
  if (!matchMedia("(pointer: coarse)").matches) search.focus(); // on touch screens, don't pop the keyboard over the grid
}
function emojiButton(ta) {
  const b = h("button", "icon-btn emoji-btn");
  b.title = "Emoji";
  b.append(svg('<circle cx="10" cy="10" r="7"/><path d="M7.2 11.6c.7 1 1.7 1.6 2.8 1.6s2.1-.6 2.8-1.6"/><path d="M7.6 8h.01M12.4 8h.01"/>'));
  b.onclick = (e) => { e.preventDefault(); openEmojiPicker(b, ta); };
  return b;
}
// The Pi chat composer (Claude Code chats add theirs in claudechat.js).
$("#btn-attach").after(emojiButton($("#input")));

// ================================================================= colour scheme editor
const THEME_GROUPS = [
  ["Backgrounds", [["--bg-0", "Behind everything"], ["--bg-app", "Chat"], ["--bg-side", "Sidebars"], ["--bg-elev", "Cards & message box"], ["--bg-elev-2", "Hover"], ["--bg-active", "Selected"], ["--bg-pop", "Menus & dialogs"], ["--bg-code", "Code & terminal"], ["--icon-bg", "Icon tiles"], ["--track", "Empty progress bars"]]],
  ["Lines", [["--border", "Borders"], ["--border-2", "Strong borders"]]],
  ["Text", [["--text", "Text"], ["--text-2", "Secondary text"], ["--muted", "Muted"], ["--faint", "Faint"]]],
  ["Accents", [["--accent", "Accent"], ["--electric", "Glow & highlights"], ["--link", "Links"], ["--on-accent", "Text on accent buttons"], ["--ok", "Success"], ["--amber", "Warning"], ["--danger", "Danger"]]],
];
const hexToHsl = (hex) => {
  const n = parseInt(hex.slice(1), 16), r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  if (!d) return [0, 0, Math.round(l * 100)];
  const s = d / (1 - Math.abs(2 * l - 1));
  const hh = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [Math.round((hh * 60 + 360) % 360), Math.round(s * 100), Math.round(l * 100)];
};
const hslToHex = (hh, s, l) => {
  s /= 100; l /= 100;
  const k = (n) => (n + hh / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
  return "#" + [f(0), f(8), f(4)].map((x) => x.toString(16).padStart(2, "0")).join("");
};
const normHex = (v) => { v = String(v || "").trim().replace(/^#?/, "#"); if (/^#[0-9a-f]{3}$/i.test(v)) v = "#" + [...v.slice(1)].map((c) => c + c).join(""); return /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : null; };

const MY_THEMES_KEY = "pistudio.themes.mine", MY_COLORS_KEY = "pistudio.colors.saved";
const myThemes = () => { try { return JSON.parse(localStorage.getItem(MY_THEMES_KEY)) || []; } catch { return []; } };
const saveMyThemes = (list) => { try { localStorage.setItem(MY_THEMES_KEY, JSON.stringify(list)); } catch {} };
const myColors = () => { try { return JSON.parse(localStorage.getItem(MY_COLORS_KEY)) || []; } catch { return []; } };
const saveMyColors = (list) => { try { localStorage.setItem(MY_COLORS_KEY, JSON.stringify(list.slice(0, 24))); } catch {} };

function openThemeEditor() {
  const saved = PiTheme.current();
  let work = { preset: saved.preset || "moonlit", vars: { ...(saved.vars || {}) } };
  const preview = () => PiTheme.apply(work);
  return modal((box, close) => {
    box.classList.add("theme-modal");
    box.append(h("h3", null, "Colour scheme"), h("p", null, "Pick a starting point, then change any colour. Changes show live; Save keeps them on this device."));
    const presets = h("div", "theme-presets");
    const rows = h("div", "theme-rows");
    box.append(presets, rows);
    const drawPresets = () => {
      presets.replaceChildren();
      for (const [id, p] of Object.entries(PiTheme.PRESETS)) {
        const b = h("button", "theme-preset" + (work.preset === id ? " on" : ""));
        const sw = h("span", "theme-swatches");
        for (const k of ["--bg-app", "--bg-elev", "--accent", "--text"]) { const s = h("i"); s.style.background = p.vars[k]; sw.append(s); }
        const isOn = work.preset === id && !work.custom;
        b.classList.toggle("on", isOn);
        b.append(sw, h("span", null, p.name + (isOn && Object.keys(work.vars).length ? " (edited)" : "")));
        b.onclick = () => { work = { preset: id, vars: {} }; preview(); drawPresets(); drawRows(); };
        presets.append(b);
      }
      // Your own saved schemes.
      for (const ct of myThemes()) {
        const on = work.custom === ct.name;
        const b = h("button", "theme-preset mine" + (on ? " on" : ""));
        const sw = h("span", "theme-swatches"), v = PiTheme.varsOf(ct);
        for (const k of ["--bg-app", "--bg-elev", "--accent", "--text"]) { const x = h("i"); x.style.background = v[k]; sw.append(x); }
        const del = h("span", "theme-del", "×"); del.title = "Delete this theme";
        del.onclick = async (e) => { e.stopPropagation(); if (!(await confirmModal(`Delete "${ct.name}"?`, "Only this saved theme is removed."))) return; saveMyThemes(myThemes().filter((x) => x.name !== ct.name)); if (work.custom === ct.name) delete work.custom; drawPresets(); };
        b.append(sw, h("span", null, ct.name), del);
        b.onclick = () => { work = { preset: ct.preset, vars: { ...ct.vars }, custom: ct.name }; preview(); drawPresets(); drawRows(); };
        presets.append(b);
      }
      const add = h("button", "theme-preset add");
      add.append(h("span", "theme-plus", "+"), h("span", null, "Save as my theme"));
      add.onclick = async () => {
        const name = (await promptModal("Name this theme", "It's saved on this device next to the built-in ones.", { value: work.custom || "" }))?.trim();
        if (!name) return;
        saveMyThemes([...myThemes().filter((x) => x.name !== name), { name: name.slice(0, 40), preset: work.preset, vars: { ...work.vars } }]);
        work.custom = name.slice(0, 40);
        drawPresets();
        toast(`Saved "${work.custom}".`, "info");
      };
      presets.append(add);
    };
    let openKey = null;
    const drawRows = () => {
      rows.replaceChildren();
      const vals = PiTheme.varsOf(work);
      for (const [group, items] of THEME_GROUPS) {
        rows.append(h("div", "theme-group", group));
        for (const [key, label] of items) {
          const row = h("div", "theme-row" + (openKey === key ? " open" : ""));
          const head = h("button", "theme-row-head");
          const sw = h("span", "theme-sw"); sw.style.background = vals[key];
          head.append(sw, h("span", "theme-label", label), h("span", "theme-hex", vals[key] + (work.vars[key] ? " •" : "")));
          head.onclick = () => { openKey = openKey === key ? null : key; drawRows(); };
          row.append(head);
          if (openKey === key) row.append(colorEditor(vals[key], (hex) => {
            work.vars[key] = hex;
            sw.style.background = hex;
            head.querySelector(".theme-hex").textContent = hex + " •";
            preview();
          }, () => { delete work.vars[key]; preview(); drawRows(); drawPresets(); }));
          rows.append(row);
        }
      }
    };
    drawPresets(); drawRows();
    const share = h("button", "btn", "Share / load…");
    share.onclick = async () => {
      const code = JSON.stringify(work);
      const v = await promptModal("Theme code", "Copy this code to use the same colours on another device, or paste a code here to load it.", { value: code });
      if (!v || v === code) return;
      try { const t = JSON.parse(v); if (!t || typeof t !== "object") throw 0; work = { preset: PiTheme.PRESETS[t.preset] ? t.preset : "moonlit", vars: Object.fromEntries(Object.entries(t.vars || {}).filter(([k, x]) => /^--[a-z0-9-]+$/.test(k) && normHex(x)).map(([k, x]) => [k, normHex(x)])) }; preview(); drawPresets(); drawRows(); }
      catch { toast("That isn't a theme code.", "error"); }
    };
    const a = h("div", "actions");
    const cancel = h("button", "btn", "Cancel"), save = h("button", "primary-btn", "Save");
    cancel.onclick = () => close(null);
    save.onclick = () => {
      if (work.custom) saveMyThemes(myThemes().map((x) => (x.name === work.custom ? { ...x, preset: work.preset, vars: { ...work.vars } } : x)));
      PiTheme.save(work); close(true); toast("Colour scheme saved on this device.", "info");
    };
    a.append(share, h("span", "spacer"), cancel, save);
    box.append(a);
    box._cleanup = () => PiTheme.apply(PiTheme.current()); // closing without saving puts the saved colours back
  });
}
// Hue / saturation / lightness sliders + hex box (the phone's WebView has no built-in colour picker).
function colorEditor(hex, onChange, onReset) {
  const wrap = h("div", "theme-editor");
  let [hh, s, l] = hexToHsl(hex);
  const hexIn = h("input", "theme-hexin"); hexIn.value = hex; hexIn.spellcheck = false;
  const mk = (label, max, get, set, cls) => {
    const r = h("label", "theme-slider " + cls);
    const inp = h("input"); inp.type = "range"; inp.min = 0; inp.max = max; inp.value = get();
    inp.oninput = () => { set(+inp.value); emit(); };
    r.append(h("span", null, label), inp);
    return { r, inp };
  };
  const H = mk("Hue", 359, () => hh, (v) => (hh = v), "hue"), S = mk("Saturation", 100, () => s, (v) => (s = v), "sat"), L = mk("Lightness", 100, () => l, (v) => (l = v), "lig");
  const paint = () => {
    S.inp.style.background = `linear-gradient(90deg, ${hslToHex(hh, 0, l)}, ${hslToHex(hh, 100, l)})`;
    L.inp.style.background = `linear-gradient(90deg, #000, ${hslToHex(hh, s, 50)}, #fff)`;
  };
  const emit = () => { const x = hslToHex(hh, s, l); hexIn.value = x; paint(); onChange(x); };
  hexIn.onchange = () => { const x = normHex(hexIn.value); if (!x) { hexIn.value = hslToHex(hh, s, l); return; } [hh, s, l] = hexToHsl(x); H.inp.value = hh; S.inp.value = s; L.inp.value = l; paint(); onChange(x); };
  const setHex = (x) => { [hh, s, l] = hexToHsl(x); H.inp.value = hh; S.inp.value = s; L.inp.value = l; hexIn.value = x; paint(); onChange(x); };
  const reset = h("button", "small-btn", "Reset");
  reset.onclick = onReset;
  const bottom = h("div", "theme-editor-bottom"); bottom.append(hexIn);
  // Pick any colour on screen (PC app; Chromium's EyeDropper — phones don't have it).
  if (window.EyeDropper) {
    const drop = h("button", "small-btn", "Pick from screen");
    drop.onclick = async () => { try { const r = await new EyeDropper().open(); const x = normHex(r.sRGBHex); if (x) setHex(x); } catch {} };
    bottom.append(drop);
  }
  bottom.append(reset);
  // Your saved colours: tap one to use it, + saves the current colour, × removes one.
  const pal = h("div", "theme-palette");
  const drawPal = () => {
    pal.replaceChildren(h("span", "theme-pal-label", "My colours"));
    for (const c of myColors()) {
      const b = h("button", "theme-pal-sw"); b.style.background = c; b.title = c;
      b.onclick = () => setHex(c);
      const x = h("span", "theme-pal-x", "×"); x.title = "Remove";
      x.onclick = (e) => { e.stopPropagation(); saveMyColors(myColors().filter((y) => y !== c)); drawPal(); };
      b.append(x);
      pal.append(b);
    }
    const add = h("button", "theme-pal-add", "+"); add.title = "Save this colour";
    add.onclick = () => { const c = normHex(hexIn.value); if (!c) return; saveMyColors([c, ...myColors().filter((y) => y !== c)]); drawPal(); };
    pal.append(add);
  };
  drawPal();
  wrap.append(H.r, S.r, L.r, bottom, pal);
  paint();
  return wrap;
}
$("#btn-theme")?.addEventListener("click", () => openThemeEditor());

// ================================================================= Notes (Obsidian vault)
// A folder of Markdown notes on one of your computers. Chats get notes tools; this view reads, searches and edits.
const noteLinkMd = (text) => String(text || "").replace(/\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|([^\]\n]+))?\]\]/g, (_m, t, alias) => `[${(alias || t).replace(/[\[\]]/g, "")}](#note:${encodeURIComponent(t.trim())})`);
async function openNotes() {
  let cfg = await safe(call, "notesGet");
  return modal((box, close) => {
    box.classList.add("notes-modal");
    const head = h("div", "notes-head"), body = h("div", "notes-body");
    box.append(head, body);
    const title = (t, sub) => { head.replaceChildren(h("h3", null, t)); if (sub) head.append(h("div", "notes-sub", sub)); };

    // ---- first-time setup (or changing the vault)
    const setup = async () => {
      title("Notes", "Pick a folder of Markdown notes to use as your vault. Obsidian can open the same folder.");
      body.replaceChildren();
      const nodes = ((await safe(call, "nodes")) || []).filter((n) => n.online !== false);
      if (!nodes.length) return body.append(h("div", "note warn", "Connect a computer first (Computers → Add)."));
      const sel = h("select");
      for (const n of nodes) sel.append(new Option(n.name, n.id));
      if (cfg) sel.value = cfg.nodeId;
      let folder = cfg?.path || "~/Notes";
      const folderBtn = h("button", "small-btn wide", folder);
      folderBtn.onclick = async () => { const d = await pickNodePath(sel.value, { mode: "folder", start: folder.startsWith("~") ? null : folder, title: "Choose your notes folder" }); if (d) { folder = d; folderBtn.textContent = d; } };
      const row = (label, el) => { const r = h("div", "notes-setup-row"); r.append(h("span", null, label), el); return r; };
      body.append(row("Computer", sel), row("Folder", folderBtn), h("div", "hint", "If the folder doesn't exist yet it's created. Chats get tools to search, read and write these notes; on this computer you can also open the folder in Obsidian (Open folder as vault)."));
      const a = h("div", "actions");
      if (cfg) { const off = h("button", "btn", "Turn off notes"); off.onclick = async () => { await safe(call, "notesSetup", {}); cfg = null; toast("Notes turned off.", "info"); close(null); }; a.append(off, h("span", "spacer")); }
      const save = h("button", "primary-btn", cfg ? "Save" : "Use this folder");
      save.onclick = async () => { const r = await safe(call, "notesSetup", { nodeId: sel.value, path: folder }); if (!r) return; cfg = r; toast(`Notes: ${r.notes} note${r.notes === 1 ? "" : "s"} in ${r.path} on ${r.nodeName}.`, "info"); list(); };
      a.append(save);
      body.append(a);
    };

    // ---- list: recent notes, or search results
    let q = "";
    const list = async () => {
      title("Notes", `${cfg.nodeName} · ${cfg.path}`);
      const gear = h("button", "icon-btn notes-gear"); gear.title = "Change vault"; gear.append(svg('<circle cx="10" cy="10" r="2.6"/><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4"/>'));
      gear.onclick = setup;
      head.append(gear);
      body.replaceChildren();
      const bar = h("div", "notes-bar");
      const search = h("input", "notes-search"); search.placeholder = "Search notes"; search.value = q;
      const add = h("button", "small-btn", "New note");
      add.onclick = async () => {
        const t = (await promptModal("New note", "A title (add a folder with /, e.g. Ideas/Robot story).", {}))?.trim();
        if (!t) return;
        const r = await safe(call, "notes", { op: "write", note: t, content: `# ${t.split("/").pop()}\n`, mode: "create" });
        if (r) openNote(r.note, true);
      };
      bar.append(search, add);
      const items = h("div", "notes-list");
      body.append(bar, items);
      const fill = async () => {
        items.replaceChildren(h("div", "muted small fx-msg", "Loading…"));
        const r = q ? await safe(call, "notes", { op: "search", query: q }) : await safe(call, "notes", { op: "recent", limit: 100 });
        items.replaceChildren();
        const rows = q ? r?.results || [] : r?.notes || [];
        if (!rows.length) items.append(h("div", "muted small fx-msg", q ? "No notes match." : "No notes yet. Make one with New note, or ask a chat to write one."));
        for (const n of rows) {
          const b = h("button", "notes-item");
          b.append(h("span", "notes-item-t", n.title), h("span", "notes-item-s", n.snippet || (n.note.includes("/") ? n.note.slice(0, n.note.lastIndexOf("/")) : "") || new Date(n.mtime).toLocaleDateString()));
          b.onclick = () => openNote(n.note);
          items.append(b);
        }
      };
      let t = null;
      search.oninput = () => { clearTimeout(t); t = setTimeout(() => { q = search.value.trim(); fill(); }, 250); };
      fill();
      if (!matchMedia("(pointer: coarse)").matches) search.focus();
    };

    // ---- one note: read (links clickable), edit, use in a chat
    const openNote = async (note, edit) => {
      const r = await safe(call, "notes", { op: "read", note });
      if (!r) return;
      title(r.title, r.note.includes("/") ? r.note.slice(0, r.note.lastIndexOf("/")) : "");
      body.replaceChildren();
      const bar = h("div", "notes-bar");
      const back = h("button", "small-btn", "← All notes"); back.onclick = list;
      const editB = h("button", "small-btn", "Edit");
      const use = h("button", "small-btn", "Use in chat");
      use.title = "Put a reference to this note in your message; the chat reads it with its notes tools";
      use.onclick = () => {
        const ta = document.querySelector(".cc-composer textarea") || $("#input"); // an open Claude Code chat, else the Pi chat
        insertAtCursor(ta, `${ta.value && !/\s$/.test(ta.value) ? " " : ""}[[${r.note}]] `);
        close(null); ta.focus();
      };
      bar.append(back, h("span", "spacer"), editB, use);
      const view = h("div", "md notes-md");
      const showRead = () => {
        renderMd(view, noteLinkMd(r.content));
        for (const a of view.querySelectorAll('a[href^="#note:"]')) a.onclick = (e) => { e.preventDefault(); openNote(decodeURIComponent(a.getAttribute("href").slice(6))); };
        view.replaceChildren(...view.childNodes);
      };
      const back2 = h("div", "notes-backlinks");
      if (r.backlinks.length) { back2.append(h("div", "notes-sub", "Linked from")); for (const bl of r.backlinks) { const b = h("button", "notes-chip", bl.split("/").pop()); b.onclick = () => openNote(bl); back2.append(b); } }
      body.append(bar, view, back2);
      const startEdit = () => {
        const ta = h("textarea", "notes-edit"); ta.value = r.content; ta.spellcheck = true;
        const save = h("button", "primary-btn", "Save"), cancel = h("button", "btn", "Cancel");
        const acts = h("div", "actions"); acts.append(cancel, save);
        view.replaceWith(ta); back2.replaceWith(acts); editB.disabled = true;
        cancel.onclick = () => openNote(r.note);
        save.onclick = async () => { if (await safe(call, "notes", { op: "write", note: r.note, content: ta.value, mode: "replace" })) openNote(r.note); };
        ta.focus();
      };
      editB.onclick = startEdit;
      showRead();
      if (edit) startEdit();
    };

    cfg ? list() : setup();
  });
}
// Sidebar entry (only when a server is connected — notes live on one of its computers).
(() => {
  const b = h("button", "nav-item"); b.id = "nav-notes";
  b.append(svg('<path d="M5 3h7l3 3v11H5z"/><path d="M12 3v3h3M7.5 9.5h5M7.5 12h5M7.5 14.5h3"/>'), document.createTextNode("Notes"));
  b.onclick = () => openNotes();
  $("#nav-computers").after(b);
  const sync = () => b.classList.toggle("hidden", $("#nav-computers").classList.contains("hidden"));
  new MutationObserver(sync).observe($("#nav-computers"), { attributes: true, attributeFilter: ["class"] });
  sync();
})();

// Message-box hints that fit the screen, updated live when it changes (rotating a phone, resizing a window).
const NARROW = matchMedia("(max-width: 760px)");
function fitHints() {
  const inp = $("#input");
  if (inp) {
    inp.dataset.fullHint ||= inp.placeholder;
    inp.placeholder = NARROW.matches ? "Ask Pi anything" : inp.dataset.fullHint;
  }
  for (const ta of document.querySelectorAll(".cc-composer textarea[data-full-hint]")) ta.placeholder = NARROW.matches ? ta.dataset.shortHint : ta.dataset.fullHint;
}
NARROW.addEventListener?.("change", fitHints);
fitHints();

// ================================================================= iPhone updates
// The iPhone app can't install itself; TrollStore, AltStore or SideStore can, from the release on GitHub.
const IOS_RELEASES = "https://api.github.com/repos/MrWifi1143/pi-studio/releases/latest";
const verCmp = (a, b) => { const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
function openIosUpdate(version, url) {
  const app = window.PiStudioApp;
  const pick = (label, desc, go) => { const b = h("button", "update-opt"); b.append(h("b", null, label), h("span", null, desc)); b.onclick = go; return b; };
  return modal((box, close) => {
    box.append(h("h3", null, `Update to Pi Studio ${version}`), h("p", null, "Pick the app you installed Pi Studio with. Your chats and pairing stay as they are."));
    const remember = (k) => { try { localStorage.setItem("pistudio.ios.installer", k); } catch {} };
    const last = (() => { try { return localStorage.getItem("pistudio.ios.installer"); } catch { return null; } })();
    const opts = [
      ["trollstore", "TrollStore", "Needs TrollStore → Settings → URL Scheme turned on.", () => app.openApp(`apple-magnifier://install?url=${encodeURIComponent(url)}`)],
      ["altstore", "AltStore", "Opens AltStore to install it.", () => app.openApp(`altstore://install?url=${encodeURIComponent(url)}`)],
      ["sidestore", "SideStore", "Opens SideStore to install it.", () => app.openApp(`sidestore://install?url=${encodeURIComponent(url)}`)],
      ["file", "Download the file", "Then Share → your installer.", () => app.download(url)],
    ].sort((a, b) => (a[0] === last ? -1 : b[0] === last ? 1 : 0));
    for (const [k, label, desc, go] of opts) box.append(pick(label, desc, () => { remember(k); go(); close(true); }));
    const a = h("div", "actions"); const c = h("button", "btn", "Not now"); c.onclick = () => close(null); a.append(c); box.append(a);
  });
}
(() => {
  const app = window.PiStudioApp;
  if (app?.platform?.() !== "ios" || !app.appVersion || !app.openApp) return;
  let last = 0;
  const check = async () => {
    if (Date.now() - last < 30 * 60e3) return;
    last = Date.now();
    const r = await fetch(IOS_RELEASES, { headers: { accept: "application/vnd.github+json" } }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    const ipa = r?.assets?.find((a) => /\.ipa$/i.test(a.name));
    const v = String(r?.tag_name || "").replace(/^v/, "");
    if (!ipa || !v || verCmp(v, app.appVersion()) <= 0) return;
    let skip = null; try { skip = localStorage.getItem("pistudio.ios.skip"); } catch {}
    if (skip === v) return;
    banner("update", `Pi Studio ${v} is available for iPhone`, "", [
      ["Update", () => openIosUpdate(v, ipa.browser_download_url)],
      ["Later", () => { try { localStorage.setItem("pistudio.ios.skip", v); } catch {} banner("update", ""); }],
    ]);
  };
  setTimeout(check, 6000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) check(); });
})();

// ================================================================= swipe gestures (phones)
// Swipe in from the left edge for the sidebar, from the right edge for the side panel; swipe back to close.
(() => {
  const app = $("#app");
  let sx = 0, sy = 0, t0 = 0, mode = null;
  document.addEventListener("touchstart", (e) => {
    mode = null;
    if (!NARROW.matches || e.touches.length !== 1 || document.querySelector(".modal-back")) return;
    const t = e.touches[0];
    sx = t.clientX; sy = t.clientY; t0 = Date.now();
    if (app.classList.contains("side-open")) mode = "close-side";
    else if (app.classList.contains("panel-open")) mode = "close-panel";
    else if (sx < 36) mode = "open-side";
    else if (sx > innerWidth - 36) mode = "open-panel";
  }, { passive: true });
  document.addEventListener("touchend", (e) => {
    if (!mode) return;
    const t = e.changedTouches[0], dx = t.clientX - sx, dy = t.clientY - sy;
    const swipe = Date.now() - t0 < 700 && Math.abs(dx) > 60 && Math.abs(dy) < Math.abs(dx) * 0.7;
    if (swipe) {
      if (mode === "open-side" && dx > 0) { app.classList.remove("panel-open"); app.classList.add("side-open"); }
      else if (mode === "open-panel" && dx < 0) { app.classList.remove("side-open"); app.classList.add("panel-open"); }
      else if ((mode === "close-side" && dx < 0) || (mode === "close-panel" && dx > 0)) closeDrawers();
    }
    mode = null;
  }, { passive: true });
})();

// ================================================================= home-screen shortcuts (iPhone: long-press the icon)
window.__piShortcut = (action) => {
  if (action === "new") return newSession();
  if (action === "voice") {
    document.querySelector(".cc-composer")?.closest(".modal-back") && closeAllModals?.(); // back to the main chat
    const mic = document.querySelector("#composer .mic-btn");
    $("#input").focus();
    mic?.click();
  }
};

// ================================================================= ⚙ Settings (sidebar top bar)
$("#btn-settings").onclick = () => floatingMenu($("#btn-settings"), (m) => {
  m.classList.add("settings-menu");
  const add = (navId, label, desc, fn) => {
    const el = navId && document.getElementById(navId);
    if (el?.classList.contains("hidden")) return; // not available for this chat
    m.append(menuItem(label, fn, { desc }));
  };
  add("nav-connections", "Models & connections", "Sign-ins, API keys, local models, server", () => $("#nav-connections").click());
  add(null, "Colour scheme", "Themes, your own colours", () => openThemeEditor());
  add("nav-commands", "Skills & commands", "What you can type after /", () => $("#nav-commands").click());
  add("nav-fork", "Fork from a message", "A new chat from an earlier point", () => $("#nav-fork").click());
});

// ================================================================= /permissions (Claude Code chats)
// Claude Code's allow / ask / deny rules and extra folders, in its three settings files on the chat's computer.
const PERM_SCOPES = [["local", "This project (just you)", ".claude/settings.local.json — not shared"], ["project", "This project (shared)", ".claude/settings.json — committed with the project"], ["user", "All projects", "~/.claude/settings.json"]];
const PERM_KINDS = [
  ["allow", "Allow", "Runs without asking.", ["Bash(npm run test:*)", "Bash(git status)", "Edit", "WebFetch(domain:github.com)", "mcp__pistudio"]],
  ["ask", "Ask", "Always asks first, even in Auto or Accept-edits mode.", ["Bash(git push:*)", "Bash(rm:*)"]],
  ["deny", "Deny", "Never allowed.", ["Read(./.env)", "Read(./secrets/**)", "Bash(curl:*)"]],
  ["additionalDirectories", "Extra folders", "Folders outside the project it may work in.", ["~/Documents/notes", "../shared-lib"]],
];
async function openPermissions(node, cwd, who = "Claude") {
  const nodeId = node?.id || node;
  const get = () => call("node", { id: nodeId, path: `/claude/permissions?cwd=${encodeURIComponent(cwd || "")}` });
  let data;
  try { data = await get(); } catch (e) { return toast(`Couldn't read the permission rules: ${e.message}`, "error"); }
  let scope = "local";
  return modal((box, close) => {
    box.classList.add("perm-modal");
    box.append(h("h3", null, "Permissions"), h("p", null, `What ${who} may do without asking, must ask about, or may never do. Rules apply to new requests; a running chat picks them up at its next step (or restart it if not).`));
    const tabs = h("div", "perm-tabs"), body = h("div", "perm-body");
    box.append(tabs, body);
    const save = async (patch) => {
      const cur = data[scope];
      try { data = await call("node", { id: nodeId, path: "/claude/permissions", method: "POST", body: { cwd, scope, allow: cur.allow, ask: cur.ask, deny: cur.deny, additionalDirectories: cur.additionalDirectories, ...patch } }); draw(); }
      catch (e) { toast(e.message, "error"); }
    };
    const draw = () => {
      tabs.replaceChildren();
      for (const [id, label] of PERM_SCOPES) {
        if (!data[id]) continue;
        const n = ["allow", "ask", "deny"].reduce((t, k) => t + data[id][k].length, 0);
        const b = h("button", "perm-tab" + (scope === id ? " on" : ""), label + (n ? ` · ${n}` : ""));
        b.onclick = () => { scope = id; draw(); };
        tabs.append(b);
      }
      body.replaceChildren();
      const cur = data[scope], meta = PERM_SCOPES.find((x) => x[0] === scope);
      body.append(h("div", "perm-file", `${meta[2]}${cur.exists ? "" : " (created when you add a rule)"}`));
      if (cur.error) body.append(h("div", "note warn", cur.error));
      if (cur.defaultMode) body.append(h("div", "hint", `Default permission mode set here: ${cur.defaultMode}`));
      for (const [k, label, desc, examples] of PERM_KINDS) {
        const sec = h("div", "perm-sec");
        sec.append(h("div", "perm-h", label), h("div", "hint", desc));
        const list = h("div", "perm-list");
        if (!cur[k].length) list.append(h("div", "perm-empty", "None"));
        for (const rule of cur[k]) {
          const row = h("div", "perm-rule");
          const x = h("button", "perm-x", "×"); x.title = "Remove";
          x.onclick = () => save({ [k]: cur[k].filter((r) => r !== rule) });
          row.append(h("code", null, rule), x);
          list.append(row);
        }
        const add = h("div", "perm-add");
        const inp = h("input"); inp.placeholder = k === "additionalDirectories" ? "Folder path" : "Rule, e.g. " + examples[0]; inp.spellcheck = false; inp.autocapitalize = "off";
        const go = h("button", "small-btn", "Add");
        const doAdd = () => { const v = inp.value.trim(); if (!v) return; if (cur[k].includes(v)) return toast("That rule is already there.", "info"); save({ [k]: [...cur[k], v] }); };
        go.onclick = doAdd; inp.onkeydown = (e) => { if (e.key === "Enter") doAdd(); };
        if (cur.error) { inp.disabled = true; go.disabled = true; }
        add.append(inp, go);
        const ex = h("div", "perm-examples");
        for (const e of examples) { const c = h("button", "perm-chip", e); c.onclick = () => { inp.value = e; inp.focus(); }; ex.append(c); }
        sec.append(list, add, ex);
        body.append(sec);
      }
      body.append(h("div", "hint", "Rule format: a tool name (Edit, Read, WebFetch, Bash…), optionally with what it applies to in brackets — Bash(npm run test:*) matches commands starting with \"npm run test\", Read(./docs/**) matches files under docs. mcp__server allows a whole MCP server."));
    };
    draw();
    const a = h("div", "actions"); const done = h("button", "primary-btn", "Done"); done.onclick = () => close(true); a.append(done); box.append(a);
  });
}
