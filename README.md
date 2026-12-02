# Pi Studio

A Claude-app-style frontend for the [Pi coding agent](https://pi.dev): chat with Claude, ChatGPT and your own local models, run coding agents on your PCs, and pick everything up from your phone. Made for personal use at home.

## Quick start: no server needed

**On a Linux PC:** paste this into a terminal.

```bash
curl -fsSL https://raw.githubusercontent.com/MrWifi1143/pi-studio/main/install.sh | bash
```

It does four things:
- installs the app;
- adds **Pi Studio** to your app menu;
- sets the app to run everything on this PC;
- installs the small Pi Studio agent, if you have Node.js 18+, which adds Computers, Claude Code chats and Notes.

Run it again any time to update.

Then open **Pi Studio** and connect a model:
- **Claude:** sign in with Claude Pro/Max, or paste an API key.
- **Local models:** use one running on this PC (Ollama, LM Studio, llama.cpp… are found automatically).

That's it: Agents, Roundtable, the security levels, Notes, themes and the rest all run on this one PC. This PC appears under **Computers** by itself, with no pairing.

<details><summary>Installing by hand instead</summary>

1. Download `PiStudio-*.AppImage` from [Releases](../../releases).
2. Make it executable (`chmod +x PiStudio-*.AppImage`) and open it.
3. When it asks for a server, click **Run Pi on this computer instead (no server)**.
4. Optionally, install the PC agent (step 2 under Setup). The app connects to it automatically.
</details>

**On an Android phone:** install `PiStudio-*.apk` from [Releases](../../releases).

**On an iPhone:** install `PiStudio-*.ipa` from [Releases](../../releases) with [AltStore](https://altstore.io) or [SideStore](https://sidestore.io). These sign it with your own (free) Apple ID.
- **Re-sign every 7 days.** Free Apple IDs need the app refreshed in AltStore/SideStore weekly, or it stops opening; it can do this automatically.
- **Developer Mode:** on iOS 16 and later, turn on **Settings → Privacy & Security → Developer Mode** the first time.
- **Notifications only while open:** approval notifications arrive while the app is open. iOS doesn't let sideloaded apps check in the background.

**Using the phone:**
- **Without any computer:** choose **This phone**. Chats go straight to Claude, OpenAI or OpenRouter with API keys saved on the phone.
- **With your PC:** turn on **Models & connections → Remote access** in the PC app, then **pair the phone** (below). You get everything the PC has, at home or (with Tailscale) anywhere.

**Pairing a phone:**
1. On a device that's already set up (the PC app, or a phone that's already paired), open **Models & connections** and press **Pair a device**. It's under **Remote access** in the PC app, or **Server** on a paired phone.
2. A code and a QR code pop up.
3. Point the new phone's **camera** at the QR code, tap the link, and choose **Open in Pi Studio**. It connects by itself.
4. The pop-up on the other device shows **✓ Connected**.

Or type the address and the code in the new phone's **Server** screen. No app on that phone? **Use in this browser** works too; on iPhone, Safari can then **Add to Home Screen**.

The always-on server below is only needed if you want things to keep running while your PC is off.

## What it does

- **One app on phone and PC.** An Android app and a Linux desktop app (AppImage), both talking to a small server that runs in Docker at home.
  - Reachable over your home network, and from anywhere through Tailscale.
  - Pairing is by a 6-digit code, and the apps update themselves when you publish a new build.
- **Any model.**
  - **Cloud:** Claude (Pro/Max sign-in or API key), ChatGPT, OpenRouter, Gemini and more, through Pi.
  - **Local:** models on your PCs, through Ollama or a built-in llama.cpp engine.
  - **In one chat:**
    - `@model` makes a particular model answer;
    - **Roundtable** has several models answer in turn.
- **Agents with folders.** Each agent is its own Pi with its own workspace and sessions.
  - A security level per agent:
    - **Sandboxed** (in the server's container);
    - **Folder only** (one folder on a PC);
    - **Ask before acting**;
    - **Full access**.
  - An internet on/off switch.
- **Chats talk to each other.** Any chat can message any other ("ask the robot-story chat what it decided"), and the exchange shows up in both.
  - A local model that gets stuck can ask Claude for help.
- **Your computers** (a tiny agent on each PC):
  - **Files:** a file browser with preview, upload/download, and copy between PCs.
  - **Models:** GPU/VRAM, Ollama models (download, load, unload), Hugging Face search with a best-size pick for your GPU.
  - **Claude Code:** resume any Claude Code session as a chat, with approvals sent to your phone as notifications.
  - **Terminal**, and system info.
- **Local models done right.**
  - **Context:** real context sizes, measured on your GPU, plus your own override.
  - **Compaction:** tuned so small models don't loop.
  - **Settings:** per-model recommended settings (paste the model card).
  - **llama.cpp engine:** thinking on/off and a thinking limit, 8- or 4-bit KV cache, and optionally pooling a second PC's GPU over the network.
  - **Loop guard:** stops a chat repeating the same command over and over.
- **Notes (Obsidian).**
  - Point Pi Studio at a folder of Markdown notes on one of your PCs.
  - Every chat can search, read and write notes (with `[[links]]` and backlinks).
  - The app has a Notes view, and Obsidian can open the same folder.
- **Files in and out of chats.**
  - **In:** attach any file. Pictures go to the model; other files are saved next to the chat, and the AI opens them with its tools.
  - **Out:** the AI can send you files as Download cards.
- **Polish.**
  - Usage limits and a context meter.
  - Voice input.
  - Find in chat, rename/fork/delete, Queued/Send now.
  - An emoji picker.
  - A colour scheme editor: presets, your own themes, saved colours.

## How the pieces fit

```
 phone app ─┐                         ┌─ PC agent (files, models, Claude Code) ── Ollama / llama.cpp
            ├── server (Docker) ──────┤
 PC app ────┘   Pi, chats, pairing    └─ PC agent on another PC …
```

- **Server:** `main.js` / `server.js`. It runs Pi, keeps chats, and serves the apps and their updates. Docker files are in `deploy/server/`.
- **PC agent:** `node-agent/agent.js`. It's a single file with no dependencies, runs as a systemd user service on port 8766, and its only link is to your server.
  - `cchost.js` hosts Claude Code chats so they keep running with the apps closed.
  - `busmcp.js` gives them Pi Studio's tools.
- **Apps:** `renderer/` is the UI. `android/` wraps it for the phone; `desktop.js` / Electron wraps it for the PC.

## Setup

You need: a Linux box that's always on, for the server (Docker); the PCs you want to use (Linux, Node 18+); and an Android phone. A [Tailscale](https://tailscale.com) account is optional, for access away from home.

### 1. Server

```bash
git clone <this repo> ~/pi-studio && cd ~/pi-studio
npm ci                                  # also needed to build the apps (step 3)
cd deploy/server
cp .env.example .env                    # set LAN_IP to this machine's home address; PROJECTS_DIR, PUID/PGID (run `id`)
mkdir -p data projects && sudo chown -R 1000:1000 data projects
docker compose up -d --build
docker logs pi-studio-tailscale         # first run without TS_AUTHKEY: open the login link it prints
docker logs pi-studio                   # shows the first pairing code
docker exec pi-studio node server.js pair   # a new pairing code any time
```

The server is then on `http://<LAN_IP>:8765` at home and `https://pi-studio.<your-tailnet>.ts.net` through Tailscale. Tailscale runs inside its own container, so it doesn't change the host's network.

To sign in to Claude, use the app (Models & connections). The sign-in terminal runs on the server.

### 2. PC agent (on each PC)

```bash
mkdir -p ~/.local/share/pi-node && cp node-agent/*.js ~/.local/share/pi-node/
node ~/.local/share/pi-node/agent.js install    # systemd user service "pi-node" on port 8766
node ~/.local/share/pi-node/agent.js pair       # prints a pairing code
# then, on the server:
docker exec pi-studio node server.js add-computer <pc-ip> <code> "Gaming PC"
```

- **Network access:** the installer sets the agent to listen on this PC only (`"bind": "127.0.0.1"` in `~/.config/pi-node/config.json`). For a server to reach it, change that to `"0.0.0.0"` and run `systemctl --user restart pi-node`.
- **Firewall:** allow port 8766 from the server only.
- **Fixed address:** give the PC one with a DHCP reservation in the router.
- **Moving networks:** if the PC moves between networks, Computers → ⋯ → **Change address** accepts several addresses (`192.168.1.20, 192.168.1.30`), and the server uses whichever one answers.
- **Agent updates:** copy `node-agent/*.js` again and run `systemctl --user restart pi-node`.

### 3. Apps

```bash
npm ci
android/build.sh            # phone app → android/dist/PiStudio.apk
npm run dist                # PC app → dist-desktop/PiStudio-1.0.0.AppImage
```

- **Android build:** needs a JDK, plus the Android build-tools and platform 35 in `android/.sdk`:
  ```bash
  sdkmanager --sdk_root=android/.sdk "build-tools;35.0.0" "platforms;android-35"
  ```
  - There's no Gradle.
  - The first build creates `android/pistudio.keystore`. **Keep it:** updates only install over builds signed with the same key.
- **Connecting:** install the APK on the phone, open **Models & connections → Server**, enter the server address, and type a pairing code. The PC app works the same way.
- **Publishing updates:** `scripts/release.sh "what changed"` builds both apps, updates the server, and publishes the builds; connected apps then show **Update**.
  - It needs SSH key login to the server, with `PI_STUDIO_SERVER` set to its ssh host (default `server`), and this repo at `~/pi-studio` on the server.

## Local models

- **Ollama:** works out of the box through the PC agent, so Ollama can stay on localhost. In the app go to Computers → the PC → **Models** → **Use in Pi**.
  - Recommended for long contexts: in `sudo systemctl edit ollama` set `Environment="OLLAMA_FLASH_ATTENTION=1"` and `Environment="OLLAMA_KV_CACHE_TYPE=q8_0"`.
- **llama.cpp engine:** gives the thinking controls and is faster.
  - Build llama.cpp with CUDA at `~/.local/src/llama.cpp`:
    ```bash
    cmake -B build -DGGML_CUDA=ON -DGGML_RPC=ON && cmake --build build -j
    ```
  - Then in the model's **⚙ Settings** choose **Engine → llama.cpp**.
  - The engine uses the model files Ollama already downloaded.
- **Pooling a second PC's GPU** (for models too big for one card):
  1. On the second PC, run `ggml-rpc-server -H <its-ip> -p 50052 -c` from the same llama.cpp build.
  2. On the main PC, add `"llamaRpc": "<its-ip>:50052"` to `~/.config/pi-node/config.json` and restart `pi-node`.
  3. Choose **Engine → llama.cpp + Laptop GPU (pooled)**.
  
  A direct Ethernet cable between the two PCs works well. Models that loop back over their own layers (like Inkling) are slow when pooled.

## Notes (Obsidian)

- **Setup:** in the sidebar, open **Notes**, pick a computer and a folder (a new one is created if needed), then **Use this folder**.
- **In chats:** they get `notes_search`, `notes_read`, `notes_write` and `notes_recent`. Claude Code chats ask before writing.
- **Obsidian:** on that PC, choose **Open folder as vault** on the same folder.

## Safety

- **Pairing:** only paired devices can use the server. It stores token hashes, not tokens, and rate-limits pairing.
- **The AI can act on your computers:** agents and Claude Code can run commands. Pick security levels per agent, and only pair devices you trust.
- **Keep secrets out of git:** `deploy/server/.env`, `deploy/server/data/` (sign-ins, settings) and `android/pistudio.keystore`. They're already in `.gitignore`.
