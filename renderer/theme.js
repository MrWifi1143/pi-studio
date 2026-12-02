// Colour schemes: a preset plus your own edits, applied as CSS variables before the page draws (no flash).
// Saved on this device. The editor lives in extras.js.
// Small stand-ins for browser features older phones lack (iOS 15's WebKit, older Android WebViews). Loaded first.
(function () {
  if (window.AbortSignal && !AbortSignal.timeout) AbortSignal.timeout = (ms) => { const c = new AbortController(); setTimeout(() => c.abort(new DOMException("The operation timed out.", "TimeoutError")), ms); return c.signal; };
  if (window.HTMLFormElement && !HTMLFormElement.prototype.requestSubmit) HTMLFormElement.prototype.requestSubmit = function () { const b = document.createElement("button"); b.type = "submit"; b.hidden = true; this.appendChild(b); b.click(); b.remove(); };
})();
(function () {
  const KEY = "pistudio.theme";
  // Every preset lists the same tokens so switching between them never leaves an old colour behind.
  const SANS = '"Inter", "SF Pro Text", "Segoe UI", system-ui, -apple-system, sans-serif';
  const MONO = '"Share Tech Mono", "JetBrains Mono", "Fira Code", "Cascadia Code", ui-monospace, Menlo, monospace';
  const P = (name, v, fx = "") => ({ name, fx, vars: { "--font": fx === "crt" ? MONO : SANS, ...v } });
  const PRESETS = {
    moonlit: P("Moonlit", {
      "--bg-0": "#060b13", "--bg-app": "#08101b", "--bg-side": "#0a1421", "--bg-elev": "#0f1c2d", "--bg-elev-2": "#13243a", "--bg-active": "#17304b",
      "--bg-pop": "#0d1a2b", "--bg-code": "#060d17", "--track": "#12233a", "--icon-bg": "#0c2238", "--border": "#172a41", "--border-2": "#22405f",
      "--text": "#e0e6ee", "--text-2": "#b8c6d6", "--muted": "#7a8ea6", "--faint": "#4f6580",
      "--accent": "#4eb7dd", "--electric": "#38bdff", "--electric-2": "#7fd6ff", "--link": "#9ccbfb", "--moon": "#b2e7f5", "--source": "#2f6ea2", "--accent-deep": "#114a73",
      "--on-accent": "#04121d", "--ok": "#5fd39a", "--amber": "#f0b44c", "--danger": "#ff8f86",
    }),
    graphite: P("Graphite", {
      "--bg-0": "#0b0c0e", "--bg-app": "#111316", "--bg-side": "#15171b", "--bg-elev": "#1b1e23", "--bg-elev-2": "#22262c", "--bg-active": "#2b3038",
      "--bg-pop": "#1a1d22", "--bg-code": "#0c0d10", "--track": "#262a31", "--icon-bg": "#252a32", "--border": "#23272e", "--border-2": "#343a44",
      "--text": "#e6e8eb", "--text-2": "#c0c5cc", "--muted": "#8a919b", "--faint": "#5d636c",
      "--accent": "#8ab4f8", "--electric": "#8ab4f8", "--electric-2": "#b5cffb", "--link": "#a8c7fa", "--moon": "#d6e4fd", "--source": "#4a6fa5", "--accent-deep": "#2b4c7e",
      "--on-accent": "#0b1220", "--ok": "#81c995", "--amber": "#fdd663", "--danger": "#f28b82",
    }),
    forest: P("Forest", {
      "--bg-0": "#070d0a", "--bg-app": "#0a120e", "--bg-side": "#0d1712", "--bg-elev": "#122019", "--bg-elev-2": "#172a20", "--bg-active": "#1d3628",
      "--bg-pop": "#101d16", "--bg-code": "#08100c", "--track": "#183022", "--icon-bg": "#163020", "--border": "#1a2e22", "--border-2": "#28473a",
      "--text": "#e2ece5", "--text-2": "#bccfc2", "--muted": "#7f9a88", "--faint": "#53705d",
      "--accent": "#5fd39a", "--electric": "#4fe0a0", "--electric-2": "#93f0c4", "--link": "#9fe0bd", "--moon": "#c9f5dd", "--source": "#2f8a5e", "--accent-deep": "#125236",
      "--on-accent": "#04150c", "--ok": "#7ee2a8", "--amber": "#e8c25a", "--danger": "#ff8f86",
    }),
    ember: P("Ember", {
      "--bg-0": "#0f0a08", "--bg-app": "#140d0a", "--bg-side": "#19110d", "--bg-elev": "#221712", "--bg-elev-2": "#2b1d16", "--bg-active": "#3a261b",
      "--bg-pop": "#1f1511", "--bg-code": "#100a08", "--track": "#2e2018", "--icon-bg": "#33221a", "--border": "#2c1f18", "--border-2": "#4a3226",
      "--text": "#f0e6e0", "--text-2": "#d6c3b8", "--muted": "#a38b7e", "--faint": "#735e53",
      "--accent": "#f0965a", "--electric": "#ff9d5c", "--electric-2": "#ffc29a", "--link": "#ffbf93", "--moon": "#ffe1cc", "--source": "#b45a2a", "--accent-deep": "#6e3214",
      "--on-accent": "#1a0b03", "--ok": "#8fd69a", "--amber": "#f5c45a", "--danger": "#ff8a7a",
    }),
    amethyst: P("Amethyst", {
      "--bg-0": "#0b0811", "--bg-app": "#100b18", "--bg-side": "#140f1f", "--bg-elev": "#1b1529", "--bg-elev-2": "#231b35", "--bg-active": "#2e2346",
      "--bg-pop": "#191326", "--bg-code": "#0c0912", "--track": "#251d38", "--icon-bg": "#271e3d", "--border": "#231b33", "--border-2": "#3a2d55",
      "--text": "#ebe5f5", "--text-2": "#cbc0de", "--muted": "#9384ad", "--faint": "#645680",
      "--accent": "#b48cff", "--electric": "#c09bff", "--electric-2": "#dac3ff", "--link": "#cdb3ff", "--moon": "#eadcff", "--source": "#6b4bb0", "--accent-deep": "#3d2470",
      "--on-accent": "#140a24", "--ok": "#7fdcab", "--amber": "#f0c36a", "--danger": "#ff8fa3",
    }),
    // Pip-Boy screens: monospace text, a phosphor glow and faint scanlines (the "crt" effect in styles.css).
    pipboyNV: P("Pip-Boy · New Vegas", {
      "--bg-0": "#070401", "--bg-app": "#0d0803", "--bg-side": "#120b04", "--bg-elev": "#1b1106", "--bg-elev-2": "#241708", "--bg-active": "#33200b",
      "--bg-pop": "#170e05", "--bg-code": "#0a0602", "--track": "#2a1a08", "--icon-bg": "#2c1c09", "--border": "#2c1c0a", "--border-2": "#5a3a12",
      "--text": "#ffc46b", "--text-2": "#e0a24a", "--muted": "#a87532", "--faint": "#6e4c20",
      "--accent": "#ffb642", "--electric": "#ffb000", "--electric-2": "#ffd58a", "--link": "#ffcf7a", "--moon": "#ffe6b8", "--source": "#b77a1f", "--accent-deep": "#5c3a0a",
      "--on-accent": "#1a0f00", "--ok": "#d8e858", "--amber": "#ffd24a", "--danger": "#ff6a3d",
    }, "crt"),
    pipboyFO3: P("Pip-Boy · Fallout 3", {
      "--bg-0": "#020703", "--bg-app": "#041008", "--bg-side": "#06140a", "--bg-elev": "#0a1d0f", "--bg-elev-2": "#0e2814", "--bg-active": "#12381b",
      "--bg-pop": "#08190d", "--bg-code": "#030b05", "--track": "#0c2412", "--icon-bg": "#0d2a14", "--border": "#0f3018", "--border-2": "#1a5a2a",
      "--text": "#8effa6", "--text-2": "#5fd67c", "--muted": "#3f9a57", "--faint": "#2a6a3b",
      "--accent": "#2bff6a", "--electric": "#1aff80", "--electric-2": "#9dffc0", "--link": "#7dffb0", "--moon": "#c8ffd6", "--source": "#1f8a45", "--accent-deep": "#0d4a22",
      "--on-accent": "#02140a", "--ok": "#2bff6a", "--amber": "#d6ff4a", "--danger": "#ff6a4a",
    }, "crt"),
  };
  const RGB = [["--electric", "--electric-rgb"], ["--accent", "--accent-rgb"], ["--amber", "--amber-rgb"], ["--danger", "--danger-rgb"]];
  const hexRgb = (h) => { const m = /^#?([0-9a-f]{6})$/i.exec(String(h).trim()); if (!m) return null; const n = parseInt(m[1], 16); return `${n >> 16}, ${(n >> 8) & 255}, ${n & 255}`; };
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch { return null; } };
  const varsOf = (t) => ({ ...(PRESETS[t?.preset] || PRESETS.moonlit).vars, ...(t?.vars || {}) });
  function apply(t) {
    const root = document.documentElement, vars = varsOf(t);
    for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
    for (const [hex, rgb] of RGB) { const c = hexRgb(vars[hex]); if (c) root.style.setProperty(rgb, c); }
    const fx = (PRESETS[t?.preset] || PRESETS.moonlit).fx || "";
    if (fx) root.dataset.fx = fx; else delete root.dataset.fx;
    const bar = vars["--bg-app"];
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", bar);
    try { window.PiStudioApp?.setBarColor?.(bar); } catch {}
    window.dispatchEvent(new CustomEvent("pistudio:theme"));
  }
  const current = () => load() || { preset: "moonlit", vars: {} };
  window.PiTheme = { PRESETS, KEY, load, current, varsOf, apply, save(t) { localStorage.setItem(KEY, JSON.stringify(t)); apply(t); } };
  apply(current());
})();
