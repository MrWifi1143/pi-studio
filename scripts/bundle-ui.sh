#!/usr/bin/env bash
# Packs the app's interface (renderer/ + the few libraries it uses) into a folder that the phone apps load from
# disk, so they open instantly and work without a server. One interface for Android, iPhone, PC and web.
#   scripts/bundle-ui.sh <dest-folder>
set -euo pipefail
cd "$(dirname "$0")/.."
UI="${1:?usage: scripts/bundle-ui.sh <dest-folder>}"
rm -rf "$UI" && mkdir -p "$UI/vendor"
cp renderer/*.js renderer/*.css renderer/*.png renderer/*.webmanifest "$UI/"
cp node_modules/marked/lib/marked.umd.js node_modules/dompurify/dist/purify.min.js \
   node_modules/@xterm/xterm/lib/xterm.js node_modules/@xterm/xterm/css/xterm.css \
   node_modules/@xterm/addon-web-links/lib/addon-web-links.js node_modules/qrcode-generator/dist/qrcode.js "$UI/vendor/"
# Point library paths at the bundled copies and drop the desktop CSP (file:// pages can't use 'self').
sed -E -e 's#\.\./node_modules/[^"]*/([^/"]+\.(js|css))#vendor/\1#g' -e '/Content-Security-Policy/,/\/>/d' renderer/index.html > "$UI/index.html"
