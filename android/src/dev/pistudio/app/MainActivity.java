package dev.pistudio.app;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.IntentFilter;
import java.io.File;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import java.util.ArrayList;
import android.app.DownloadManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.os.Build;
import android.os.Environment;
import android.webkit.URLUtil;
import android.widget.Toast;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * Pi Studio for Android: a thin shell around the Pi Studio web UI, like Jellyfin's app.
 * First launch shows a setup page asking for the server address; after that it opens the server directly.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "pistudio";
    private static final String KEY_SERVER = "server";
    private static final String APP_URL = "file:///android_asset/ui/index.html";
    private static final int FILE_REQUEST = 41;

    private WebView web;
    private SpeechRecognizer speech;
    private static final String INSTALL_ACTION = "dev.pistudio.app.INSTALL_RESULT";
    private boolean installReceiverOn = false;

    private final BroadcastReceiver installResult = new BroadcastReceiver() {
        @Override
        public void onReceive(Context ctx, Intent in) {
            int status = in.getIntExtra(android.content.pm.PackageInstaller.EXTRA_STATUS, -999);
            if (status == android.content.pm.PackageInstaller.STATUS_PENDING_USER_ACTION) {
                Intent confirm = in.getParcelableExtra(Intent.EXTRA_INTENT);
                if (confirm != null) { confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); startActivity(confirm); jsEvent("update-ready", ""); }
            } else if (status == android.content.pm.PackageInstaller.STATUS_SUCCESS) {
                jsEvent("update-ready", "");
            } else {
                String msg = in.getStringExtra(android.content.pm.PackageInstaller.EXTRA_STATUS_MESSAGE);
                jsEvent("update-failed", status == android.content.pm.PackageInstaller.STATUS_FAILURE_ABORTED ? "Install cancelled." : (msg != null ? msg : "Install failed (" + status + ")"));
            }
        }
    };

    private void downloadAndInstall(String url) {
        android.content.pm.PackageInstaller pi = getPackageManager().getPackageInstaller();
        int sessionId = -1;
        try {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
            c.setConnectTimeout(10000);
            c.setReadTimeout(60000);
            if (c.getResponseCode() != 200) throw new Exception("server said " + c.getResponseCode());
            long total = c.getContentLengthLong();
            android.content.pm.PackageInstaller.SessionParams params = new android.content.pm.PackageInstaller.SessionParams(android.content.pm.PackageInstaller.SessionParams.MODE_FULL_INSTALL);
            params.setAppPackageName(getPackageName());
            if (total > 0) params.setSize(total);
            sessionId = pi.createSession(params);
            try (android.content.pm.PackageInstaller.Session session = pi.openSession(sessionId)) {
                try (java.io.InputStream inp = c.getInputStream(); java.io.OutputStream out = session.openWrite("PiStudio.apk", 0, total > 0 ? total : -1)) {
                    byte[] buf = new byte[65536];
                    long got = 0, last = 0;
                    for (int n; (n = inp.read(buf)) > 0; ) {
                        out.write(buf, 0, n);
                        got += n;
                        long now = System.currentTimeMillis();
                        if (total > 0 && now - last > 300) { last = now; jsEvent("update-progress", String.valueOf(got * 100 / total)); }
                    }
                    session.fsync(out);
                }
                Intent result = new Intent(INSTALL_ACTION).setPackage(getPackageName());
                int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
                session.commit(PendingIntent.getBroadcast(this, sessionId, result, flags).getIntentSender());
            }
        } catch (Exception e) {
            if (sessionId != -1) try { pi.abandonSession(sessionId); } catch (Exception ignored) {}
            jsEvent("update-failed", e.getMessage());
        }
    }

    // ---- App updates: download the APK from Pi Studio's server, then open Android's installer.
    private void jsEvent(String name, String text) {
        String js = "window.__appEvent&&window.__appEvent(" + org.json.JSONObject.quote(name) + "," + org.json.JSONObject.quote(text == null ? "" : text) + ")";
        runOnUiThread(() -> web.evaluateJavascript(js, null));
    }


    // ---- Dictation: Android's speech recognizer, with live partial results sent to the page.
    private void voiceEvent(String type, String text) {
        String js = "window.__voice&&window.__voice(" + org.json.JSONObject.quote(type) + "," + org.json.JSONObject.quote(text == null ? "" : text) + ")";
        runOnUiThread(() -> web.evaluateJavascript(js, null));
    }

    private void startListening() {
        if (!SpeechRecognizer.isRecognitionAvailable(this)) { voiceEvent("error", "No speech recognizer on this phone (install Google's Speech Services)."); return; }
        if (speech == null) {
            speech = SpeechRecognizer.createSpeechRecognizer(this);
            speech.setRecognitionListener(new RecognitionListener() {
                public void onReadyForSpeech(Bundle b) { voiceEvent("ready", ""); }
                public void onBeginningOfSpeech() {}
                private long lastRms = 0;
                public void onRmsChanged(float v) { long now = System.currentTimeMillis(); if (now - lastRms > 120) { lastRms = now; voiceEvent("level", String.valueOf(v)); } }
                public void onBufferReceived(byte[] b) {}
                public void onEndOfSpeech() {}
                public void onError(int code) { voiceEvent("error", String.valueOf(code)); }
                public void onResults(Bundle b) { ArrayList<String> r = b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION); voiceEvent("final", r != null && !r.isEmpty() ? r.get(0) : ""); }
                public void onPartialResults(Bundle b) { ArrayList<String> r = b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION); if (r != null && !r.isEmpty()) voiceEvent("partial", r.get(0)); }
                public void onEvent(int t, Bundle b) {}
            });
        }
        Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        i.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        i.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 2500L);
        speech.startListening(i);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] res) {
        super.onRequestPermissionsResult(code, perms, res);
        if (code == 9) {
            if (res.length > 0 && res[0] == android.content.pm.PackageManager.PERMISSION_GRANTED) startListening();
            else voiceEvent("error", "denied");
        }
    }
    private ValueCallback<Uri[]> fileCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window w = getWindow();
        w.setStatusBarColor(Color.parseColor("#08101b"));
        w.setNavigationBarColor(Color.parseColor("#08101b"));

        WebView.setWebContentsDebuggingEnabled(true); // personal build: allows chrome://inspect
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel("approvals", "Claude Code approvals", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("When Claude Code is waiting for you to approve something");
            getSystemService(NotificationManager.class).createNotificationChannel(ch);
        }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] { "android.permission.POST_NOTIFICATIONS" }, 7);
        }
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#08101b"));
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(true);
        // An app, not a web page: no pinch or double-tap zoom.
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setUserAgentString(s.getUserAgentString() + " PiStudioApp/1.0");

        web.addJavascriptInterface(new Bridge(), "PiStudioApp");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if ("file".equals(url.getScheme())) return false;
                // The app's interface is built in; any other page opens in the browser.
                try { startActivity(new Intent(Intent.ACTION_VIEW, url)); } catch (Exception ignored) {}
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                try {
                    startActivityForResult(params.createIntent(), FILE_REQUEST);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });

        // Files from the file explorer download into the phone's Downloads folder.
        web.setDownloadListener((url, userAgent, contentDisposition, mimeType, length) -> saveDownload(url, contentDisposition, mimeType));
        loadApp();
        handleLink(getIntent());
        // Android's Back gesture owns the screen edges. Keep a 200dp band down the middle of each side (the most
        // Android allows) for the app's own swipes: in from the left for the sidebar, from the right for the panel.
        // Back still works from the rest of either edge.
        if (Build.VERSION.SDK_INT >= 29) {
            web.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
                float dp = getResources().getDisplayMetrics().density;
                int vw = r - l, vh = b - t, band = (int) (200 * dp), edge = (int) (36 * dp), top = Math.max(0, (vh - band) / 2);
                java.util.List<android.graphics.Rect> rects = new java.util.ArrayList<>();
                rects.add(new android.graphics.Rect(0, top, edge, top + band));
                rects.add(new android.graphics.Rect(vw - edge, top, vw, top + band));
                v.setSystemGestureExclusionRects(rects);
            });
        }
        NotifyService.sync(this); // keep watching for approvals in the background (if turned on)
    }

    @Override
    protected void onResume() { super.onResume(); NotifyService.appVisible = true; }

    @Override
    protected void onPause() { NotifyService.appVisible = false; if (speech != null) speech.cancel(); super.onPause(); }

    // Downloads: fetched by the app itself (Android's download service can't always reach Pi Studio's server, e.g.
    // over Tailscale on mobile data) and saved into Downloads, with a notification that opens the file.
    void saveDownload(String url, String contentDisposition, String mimeType) {
        if (url.startsWith("data:")) { saveDataUrl(url); return; }
        if (Build.VERSION.SDK_INT < 29) { enqueueDownload(url, contentDisposition, mimeType); return; }
        new Thread(() -> {
            android.content.ContentResolver cr = getContentResolver();
            Uri item = null;
            String name = "download";
            try {
                java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(120000);
                if (c.getResponseCode() != 200) throw new Exception("server said " + c.getResponseCode());
                String mime = c.getContentType() != null ? c.getContentType().split(";")[0].trim() : (mimeType != null ? mimeType : "application/octet-stream");
                String last = Uri.parse(url).getLastPathSegment();
                name = last != null && last.contains(".") ? last : URLUtil.guessFileName(url, c.getHeaderField("Content-Disposition"), mime);
                final String shown = name;
                runOnUiThread(() -> Toast.makeText(this, "Downloading " + shown, Toast.LENGTH_SHORT).show());
                android.content.ContentValues v = new android.content.ContentValues();
                v.put(android.provider.MediaStore.Downloads.DISPLAY_NAME, name);
                v.put(android.provider.MediaStore.Downloads.MIME_TYPE, mime);
                v.put(android.provider.MediaStore.Downloads.IS_PENDING, 1);
                item = cr.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (item == null) throw new Exception("couldn't create the file in Downloads");
                try (java.io.InputStream in = c.getInputStream(); java.io.OutputStream out = cr.openOutputStream(item)) {
                    byte[] buf = new byte[65536];
                    for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
                }
                v.clear();
                v.put(android.provider.MediaStore.Downloads.IS_PENDING, 0);
                cr.update(item, v, null, null);
                notifyDownloaded(name, item, mime);
                jsEvent("download-done", name);
            } catch (Exception e) {
                if (item != null) try { cr.delete(item, null, null); } catch (Exception ignored) {}
                final String msg = name + ": " + e.getMessage();
                runOnUiThread(() -> Toast.makeText(this, "Download failed — " + msg, Toast.LENGTH_LONG).show());
                jsEvent("download-failed", msg);
            }
        }).start();
    }

    // A picture that lives inside the page (data: URL, e.g. a chat image): pictures go to the gallery
    // (Pictures/Pi Studio), anything else to Downloads.
    private void saveDataUrl(String url) {
        new Thread(() -> {
            try {
                int comma = url.indexOf(',');
                String head = url.substring(5, comma);
                String mime = head.split(";")[0];
                if (mime.isEmpty()) mime = "application/octet-stream";
                byte[] bytes = head.contains(";base64") ? android.util.Base64.decode(url.substring(comma + 1), android.util.Base64.DEFAULT)
                    : Uri.decode(url.substring(comma + 1)).getBytes("UTF-8");
                String ext = android.webkit.MimeTypeMap.getSingleton().getExtensionFromMimeType(mime);
                String name = "Pi Studio " + new java.text.SimpleDateFormat("yyyy-MM-dd HH.mm.ss", java.util.Locale.US).format(new java.util.Date()) + (ext != null ? "." + ext : "");
                if (Build.VERSION.SDK_INT < 29) throw new Exception("needs Android 10 or newer");
                boolean image = mime.startsWith("image/");
                android.content.ContentValues v = new android.content.ContentValues();
                v.put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, name);
                v.put(android.provider.MediaStore.MediaColumns.MIME_TYPE, mime);
                v.put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, image ? "Pictures/Pi Studio" : "Download");
                Uri where = image ? android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI : android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI;
                Uri item = getContentResolver().insert(where, v);
                if (item == null) throw new Exception("couldn't create the file");
                try (java.io.OutputStream out = getContentResolver().openOutputStream(item)) { out.write(bytes); }
                final String msg = image ? "Saved to your gallery (Pi Studio album)" : "Saved " + name + " to Downloads";
                runOnUiThread(() -> Toast.makeText(this, msg, Toast.LENGTH_SHORT).show());
                notifyDownloaded(name, item, mime);
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(this, "Couldn't save — " + e.getMessage(), Toast.LENGTH_LONG).show());
            }
        }).start();
    }

    private void notifyDownloaded(String name, Uri item, String mime) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(new NotificationChannel("downloads", "Downloads", NotificationManager.IMPORTANCE_DEFAULT));
        Intent open = new Intent(Intent.ACTION_VIEW).setDataAndType(item, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent pi = PendingIntent.getActivity(this, (int) (System.currentTimeMillis() & 0xffffff), Intent.createChooser(open, "Open " + name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, "downloads") : new Notification.Builder(this);
        b.setSmallIcon(android.R.drawable.stat_sys_download_done).setContentTitle(name).setContentText("Saved to Downloads · tap to open").setContentIntent(pi).setAutoCancel(true);
        try { nm.notify((int) (System.currentTimeMillis() & 0xffffff), b.build()); } catch (Exception ignored) {}
    }

    void enqueueDownload(String url, String contentDisposition, String mimeType) {
        runOnUiThread(() -> {
            try {
                String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
                DownloadManager.Request r = new DownloadManager.Request(Uri.parse(url));
                if (mimeType != null) r.setMimeType(mimeType);
                r.setTitle(name);
                r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                r.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
                ((DownloadManager) getSystemService(DOWNLOAD_SERVICE)).enqueue(r);
                Toast.makeText(this, "Downloading " + name, Toast.LENGTH_SHORT).show();
            } catch (Exception e) {
                Toast.makeText(this, "Download failed: " + e.getMessage(), Toast.LENGTH_LONG).show();
            }
        });
    }

    // Pairing link (pistudio://pair?…): hand it to the page, which pairs with the server in it.
    @Override
    protected void onNewIntent(Intent intent) { super.onNewIntent(intent); setIntent(intent); handleLink(intent); }
    private void handleLink(Intent intent) {
        Uri u = intent == null ? null : intent.getData();
        if (u == null || !"pistudio".equals(u.getScheme())) return;
        // Home-screen shortcuts (long-press the icon) use pistudio://shortcut/<action>; pairing links pistudio://pair?…
        boolean shortcut = "shortcut".equals(u.getHost());
        String fn = shortcut ? "__piShortcut" : "__piDeepLink";
        String arg = shortcut ? (u.getLastPathSegment() == null ? "" : u.getLastPathSegment()) : u.toString();
        String js = "window." + fn + "&&window." + fn + "(" + org.json.JSONObject.quote(arg) + ")";
        // The page may still be loading (cold start): try again until the handler exists.
        final int[] tries = {0};
        Runnable r = new Runnable() { public void run() {
            web.evaluateJavascript(shortcut ? "typeof window.__piShortcut==='function'&&!!window.S" : "typeof window.__piDeepLink==='function'", (v) -> {
                if ("true".equals(v)) web.evaluateJavascript(js, null);
                else if (tries[0]++ < 40) web.postDelayed(this, 250);
            });
        } };
        web.post(r);
    }

    private void loadApp() {
        web.loadUrl(APP_URL);
    }

    private static int portOf(Uri u) {
        if (u.getPort() != -1) return u.getPort();
        return "https".equals(u.getScheme()) ? 443 : 80;
    }

    private String getServer() {
        return getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_SERVER, null);
    }

    private void setServer(String url) {
        SharedPreferences.Editor e = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
        if (url == null) e.remove(KEY_SERVER); else e.putString(KEY_SERVER, url);
        e.apply();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_REQUEST && fileCallback != null) {
            // Several picked images arrive as ClipData, which parseResult ignores — read them ourselves.
            Uri[] picked = null;
            if (resultCode == RESULT_OK && data != null && data.getClipData() != null && data.getClipData().getItemCount() > 0) {
                android.content.ClipData cd = data.getClipData();
                picked = new Uri[cd.getItemCount()];
                for (int k = 0; k < cd.getItemCount(); k++) picked[k] = cd.getItemAt(k).getUri();
            } else picked = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
            fileCallback.onReceiveValue(picked);
            fileCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        // Let the app close its open dialog or drawer first.
        web.evaluateJavascript("(window.__piBack && window.__piBack()) ? 1 : 0", (v) -> {
            if (!"1".equals(v)) MainActivity.super.onBackPressed();
        });
    }

    /** Exposed to pages as window.PiStudioApp. */
    private class Bridge {
        @JavascriptInterface
        public void installUpdate(String url) {
            runOnUiThread(() -> {
                if (!installReceiverOn) {
                    IntentFilter f = new IntentFilter(INSTALL_ACTION);
                    if (Build.VERSION.SDK_INT >= 33) registerReceiver(installResult, f, Context.RECEIVER_EXPORTED); else registerReceiver(installResult, f);
                    installReceiverOn = true;
                }
                new Thread(() -> downloadAndInstall(url), "pistudio-update").start();
            });
        }


        /** A JPEG (base64) of the app's screen, for remote debugging. */
        @JavascriptInterface
        public String screenshot() {
            final String[] out = { null };
            final java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
            runOnUiThread(() -> {
                try {
                    int w = web.getWidth(), h = web.getHeight();
                    android.graphics.Bitmap b = android.graphics.Bitmap.createBitmap(w, h, android.graphics.Bitmap.Config.ARGB_8888);
                    web.draw(new android.graphics.Canvas(b));
                    float sc = Math.min(1f, 720f / w);
                    android.graphics.Bitmap s = sc < 1f ? android.graphics.Bitmap.createScaledBitmap(b, Math.round(w * sc), Math.round(h * sc), true) : b;
                    java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                    s.compress(android.graphics.Bitmap.CompressFormat.JPEG, 78, bo);
                    out[0] = android.util.Base64.encodeToString(bo.toByteArray(), android.util.Base64.NO_WRAP);
                } catch (Exception ignored) {
                } finally { done.countDown(); }
            });
            try { done.await(4, java.util.concurrent.TimeUnit.SECONDS); } catch (InterruptedException ignored) {}
            return out[0];
        }

        @JavascriptInterface
        public void startVoice() {
            runOnUiThread(() -> {
                if (checkSelfPermission("android.permission.RECORD_AUDIO") != android.content.pm.PackageManager.PERMISSION_GRANTED)
                    requestPermissions(new String[] { "android.permission.RECORD_AUDIO" }, 9);
                else startListening();
            });
        }

        @JavascriptInterface
        public void stopVoice() { runOnUiThread(() -> { if (speech != null) speech.stopListening(); }); }

        @JavascriptInterface
        public void cancelVoice() { runOnUiThread(() -> { if (speech != null) speech.cancel(); }); }

        @JavascriptInterface
        public void saveServer(String url) {
            String clean = url == null ? "" : url.trim().replaceAll("/+$", "");
            setServer(clean.isEmpty() ? null : clean);
        }

        @JavascriptInterface
        public void notify(String title, String body) {
            Intent open = new Intent(MainActivity.this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pi = PendingIntent.getActivity(MainActivity.this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(MainActivity.this, "approvals") : new Notification.Builder(MainActivity.this);
            b.setSmallIcon(R.drawable.ic_launcher_monochrome).setContentTitle(title).setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body)).setAutoCancel(true).setContentIntent(pi)
                .setColor(0xFF4EB7DD);
            getSystemService(NotificationManager.class).notify((int) (System.currentTimeMillis() % 100000), b.build());
        }

        /** The app tells us the server's addresses + this device's token, so the background service can listen. */
        @JavascriptInterface
        public void setPushConfig(String urlsJson, String token, boolean on) {
            getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                .putString("push_urls", urlsJson).putString("push_token", token).putBoolean("push_on", on).apply();
            runOnUiThread(() -> NotifyService.sync(MainActivity.this));
        }

        @JavascriptInterface
        public boolean isWatching() {
            return getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean("push_on", false);
        }

        @JavascriptInterface
        public void haptic(String kind) { // a light tap on send; confirm / reject when an approval is answered
            runOnUiThread(() -> {
                int c = android.view.HapticFeedbackConstants.KEYBOARD_TAP;
                if (Build.VERSION.SDK_INT >= 30) {
                    if ("success".equals(kind)) c = android.view.HapticFeedbackConstants.CONFIRM;
                    else if ("warning".equals(kind)) c = android.view.HapticFeedbackConstants.REJECT;
                }
                web.performHapticFeedback(c);
            });
        }

        @JavascriptInterface
        public void setBarColor(String hex) { // status and navigation bars follow the colour scheme
            try {
                int c = Color.parseColor(hex);
                runOnUiThread(() -> { getWindow().setStatusBarColor(c); getWindow().setNavigationBarColor(c); });
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public void download(String url) {
            if (url != null && (url.startsWith("https://") || url.startsWith("http://") || url.startsWith("data:"))) saveDownload(url, null, null);
        }

        @JavascriptInterface
        public void openExternal(String url) {
            if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) return;
            runOnUiThread(() -> {
                try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); } catch (Exception ignored) {}
            });
        }

        @JavascriptInterface
        public String getServer() {
            return MainActivity.this.getServer();
        }
    }
}
