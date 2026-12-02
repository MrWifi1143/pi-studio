#!/usr/bin/env bash
# Pi Studio installer for Linux — no server needed.
#   curl -fsSL https://raw.githubusercontent.com/MrWifi1143/pi-studio/main/install.sh | bash
#
# Installs the Pi Studio app (set to run everything on this PC), adds it to your app menu, and installs the
# small Pi Studio agent (files, local models, Claude Code, Notes) as a background service. Run it again to update.
set -euo pipefail
REPO="MrWifi1143/pi-studio"
BIN="$HOME/.local/bin"; APPS="$HOME/.local/share/applications"; ICONS="$HOME/.local/share/icons"
AGENT_DIR="$HOME/.local/share/pi-node"; APP_CFG="$HOME/.config/Pi Studio"
say()  { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m  %s\n' "$*"; }
command -v curl >/dev/null || { echo "Please install curl first."; exit 1; }
[ "$(uname -s)" = Linux ] || { echo "This installer is for Linux."; exit 1; }
[ "$(uname -m)" = x86_64 ] || { echo "The app is built for x86_64 PCs."; exit 1; }

# ---- the latest release
say "Finding the latest Pi Studio release…"
REL=$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest")
TAG=$(printf '%s' "$REL" | grep -m1 '"tag_name"' | sed -E 's/.*"tag_name": *"([^"]+)".*/\1/')
APPIMAGE_URL=$(printf '%s' "$REL" | grep -o '"browser_download_url": *"[^"]*\.AppImage"' | head -1 | sed -E 's/.*"(https[^"]+)"/\1/')
[ -n "$TAG" ] && [ -n "$APPIMAGE_URL" ] || { echo "Couldn't find a release to download."; exit 1; }
RAW="https://raw.githubusercontent.com/$REPO/$TAG"

# ---- the app
say "Downloading the app ($TAG)…"
mkdir -p "$BIN" "$APPS" "$ICONS"
curl -fL --progress-bar "$APPIMAGE_URL" -o "$BIN/PiStudio.AppImage.part"
mv "$BIN/PiStudio.AppImage.part" "$BIN/PiStudio.AppImage"
chmod +x "$BIN/PiStudio.AppImage"
curl -fsSL "$RAW/renderer/icon-512.png" -o "$ICONS/pi-studio.png"
# AppImages need FUSE 2; without it, run the app unpacked (a little slower to start) instead of failing.
EXEC="$BIN/PiStudio.AppImage"
if ! (ldconfig -p 2>/dev/null | grep -q 'libfuse.so.2'); then
  warn "FUSE 2 isn't installed, so the app will unpack itself each time it starts (slower)."
  warn "  To fix: Ubuntu/Debian: sudo apt install libfuse2   ·   Fedora: sudo dnf install fuse-libs   ·   Arch: sudo pacman -S fuse2"
  EXEC="env APPIMAGE_EXTRACT_AND_RUN=1 $BIN/PiStudio.AppImage"
fi
cat > "$APPS/pi-studio.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Pi Studio
Comment=Chat with Claude, ChatGPT and your local models
Exec=$EXEC
Icon=$ICONS/pi-studio.png
Terminal=false
Categories=Development;Utility;
StartupWMClass=Pi Studio
EOF
# Run everything on this PC (no server). Only on a first install — don't override a choice made in the app.
mkdir -p "$APP_CFG"
[ -f "$APP_CFG/client.json" ] || printf '{\n  "mode": "hub"\n}\n' > "$APP_CFG/client.json"

# ---- the PC agent (needs Node.js 18+)
NODE_OK=0
if command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] 2>/dev/null; then NODE_OK=1; fi
if [ "$NODE_OK" = 1 ]; then
  say "Installing the Pi Studio agent…"
  mkdir -p "$AGENT_DIR" "$HOME/.config/pi-node"
  for f in agent.js cchost.js busmcp.js; do curl -fsSL "$RAW/node-agent/$f" -o "$AGENT_DIR/$f"; done
  # Only this PC's app needs to reach it; change "bind" to "0.0.0.0" if you add a server later (see README).
  [ -f "$HOME/.config/pi-node/config.json" ] || printf '{\n  "bind": "127.0.0.1"\n}\n' > "$HOME/.config/pi-node/config.json"
  node "$AGENT_DIR/agent.js" install
  systemctl --user restart pi-node 2>/dev/null || true
else
  warn "Skipped the Pi Studio agent: it needs Node.js 18 or newer."
  warn "  The app works without it; install Node.js and run this again for Computers, Claude Code chats and Notes."
fi

say "Done! Open \"Pi Studio\" from your app menu (or run $BIN/PiStudio.AppImage)."
echo "    First time: connect a model — sign in with Claude, paste an API key, or use Ollama on this PC."
[ "$NODE_OK" = 1 ] && echo "    This PC shows up under Computers automatically (no pairing needed)."
case ":$PATH:" in *":$BIN:"*) ;; *) echo "    (Tip: add $BIN to your PATH to run PiStudio.AppImage from a terminal.)" ;; esac
