#!/usr/bin/env bash
# Builds android/dist/PiStudio.apk without Gradle: aapt2 → javac → d8 → zipalign → apksigner.
set -euo pipefail
cd "$(dirname "$0")"
SDK=.sdk
BT=$SDK/build-tools/35.0.0
JAR=$SDK/platforms/android-35/android.jar
[ -x "$BT/aapt2" ] || { echo "Android build tools missing in android/.sdk (see README)"; exit 1; }
rm -rf build && mkdir -p build/classes build/dex build/gen dist

# Bundle the interface into the app (so it opens instantly and works without a server).
UI=assets/ui
rm -rf "$UI" && mkdir -p "$UI/vendor"
cp ../renderer/*.js ../renderer/*.css ../renderer/*.png ../renderer/*.webmanifest "$UI/"
cp ../node_modules/marked/lib/marked.umd.js ../node_modules/dompurify/dist/purify.min.js \
   ../node_modules/@xterm/xterm/lib/xterm.js ../node_modules/@xterm/xterm/css/xterm.css \
   ../node_modules/@xterm/addon-web-links/lib/addon-web-links.js ../node_modules/qrcode-generator/dist/qrcode.js "$UI/vendor/"
# Point vendor paths at the bundled copies and drop the desktop CSP (file:// pages can't use 'self').
sed -E -e 's#\.\./node_modules/[^"]*/([^/"]+\.(js|css))#vendor/\1#g' -e '/Content-Security-Policy/,/\/>/d' ../renderer/index.html > "$UI/index.html"

"$BT/aapt2" compile --dir res -o build/res.zip
"$BT/aapt2" link -o build/base.apk -I "$JAR" --manifest AndroidManifest.xml -A assets build/res.zip \
  --java build/gen --min-sdk-version 24 --target-sdk-version 34 --version-code "${VERSION_CODE:-$(( ($(date +%s) - 1735689600) / 60 ))}" --version-name "${VERSION_NAME:-1.0-dev}" --auto-add-overlay

javac -nowarn -Xlint:-options -source 11 -target 11 -classpath "$JAR" -d build/classes \
  $(find src build/gen -name '*.java')
"$BT/d8" --min-api 24 --lib "$JAR" --output build/dex $(find build/classes -name '*.class')

cp build/base.apk build/unsigned.apk
(cd build/dex && zip -q ../unsigned.apk classes.dex)
"$BT/zipalign" -f -p 4 build/unsigned.apk build/aligned.apk

# A local signing key, made once. Keep android/pistudio.keystore to install updates over old versions.
[ -f pistudio.keystore ] || keytool -genkeypair -keystore pistudio.keystore -alias pistudio -keyalg RSA -keysize 2048 \
  -validity 10000 -storepass pistudio -keypass pistudio -dname "CN=Pi Studio" >/dev/null 2>&1
"$BT/apksigner" sign --ks pistudio.keystore --ks-key-alias pistudio --ks-pass pass:pistudio --key-pass pass:pistudio \
  --out dist/PiStudio.apk build/aligned.apk
"$BT/apksigner" verify dist/PiStudio.apk
ls -la dist/PiStudio.apk
cp dist/PiStudio.apk PiStudio.apk
echo "Built android/PiStudio.apk"
