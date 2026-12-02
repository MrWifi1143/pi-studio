#!/usr/bin/env bash
# Build and publish Pi Studio: the phone app (APK), the PC app (AppImage) and the server.
# Apps that are connected to the server then show "Update available" and install it with one tap.
#   scripts/release.sh "what changed"        (notes are optional)
# Set PI_STUDIO_SERVER to your server's ssh host (an entry in ~/.ssh/config with key login); default "server".
# The repo is expected at ~/pi-studio on the server.
set -euo pipefail
cd "$(dirname "$0")/.."
NOTES="${1:-}"
SERVER="${PI_STUDIO_SERVER:-server}"
BUILD=$(( ($(date +%s) - 1735689600) / 60 ))   # minutes since 2025 — always increasing
REL=pi-studio/deploy/server/data/studio/releases
echo "== Pi Studio build $BUILD"

echo "window.PI_BUILD = $BUILD; // written by scripts/release.sh" > renderer/build.js
VERSION_CODE=$BUILD VERSION_NAME="1.0.$BUILD" android/build.sh > /dev/null
echo "   phone app built"
npx electron-builder --linux AppImage > /tmp/pistudio-electron-builder.log 2>&1 || { tail -20 /tmp/pistudio-electron-builder.log; exit 1; }
echo "   PC app built"

# Server first (code + UI), then the builds, then announce them — last, so no app sees a build that isn't there yet.
rsync -a main.js server.js renderer studio-ext "$SERVER":pi-studio/
rsync -a node-agent/ "$SERVER":pi-studio/node-agent/
rsync -a deploy/server/docker-compose.yml "$SERVER":pi-studio/deploy/server/docker-compose.yml
ssh -o BatchMode=yes "$SERVER" "cd ~/pi-studio/deploy/server && docker compose up -d --build --no-deps pi-studio" > /dev/null 2>&1
echo "   server updated"
ssh -o BatchMode=yes "$SERVER" "mkdir -p ~/$REL"
rsync -a android/dist/PiStudio.apk "$SERVER:$REL/PiStudio-$BUILD.apk"
rsync -a dist-desktop/PiStudio-1.0.0.AppImage "$SERVER:$REL/PiStudio-$BUILD.AppImage"
python3 -c 'import json,sys; b=int(sys.argv[1]); n=sys.argv[2]; print(json.dumps({"build": b, "android": {"build": b, "file": f"PiStudio-{b}.apk", "notes": n}, "desktop": {"build": b, "file": f"PiStudio-{b}.AppImage", "notes": n}}))' "$BUILD" "$NOTES" \
  | ssh -o BatchMode=yes "$SERVER" "cat > ~/$REL/latest.json.tmp && mv ~/$REL/latest.json.tmp ~/$REL/latest.json"
# Keep the three newest builds of each.
ssh -o BatchMode=yes "$SERVER" "cd ~/$REL && ls -t PiStudio-*.apk | tail -n +4 | xargs -r rm -f && ls -t PiStudio-*.AppImage | tail -n +4 | xargs -r rm -f"
echo "== Published build $BUILD — apps will offer the update"
