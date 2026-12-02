package dev.pistudio.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Keeps listening to the Pi Studio server while the app is closed, so Claude Code approvals (and "Claude
 * finished") still reach you as notifications — with Allow / Deny right on the notification.
 * Uses a long-poll on /api/notify (no extra libraries).
 */
public class NotifyService extends Service {
    static final String PREFS = "pistudio";
    static volatile boolean appVisible = false;
    private volatile boolean running = false;
    private Thread worker;

    static void sync(Context ctx) {
        SharedPreferences p = ctx.getSharedPreferences(PREFS, MODE_PRIVATE);
        Intent i = new Intent(ctx, NotifyService.class);
        if (p.getBoolean("push_on", false) && p.getString("push_token", null) != null) {
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i); else ctx.startService(i);
        } else ctx.stopService(i);
    }

    static void channels(Context ctx) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        NotificationChannel a = new NotificationChannel("approvals", "Claude Code approvals", NotificationManager.IMPORTANCE_HIGH);
        a.setDescription("When Claude Code is waiting for you to approve something");
        nm.createNotificationChannel(a);
        NotificationChannel d = new NotificationChannel("finished", "Claude finished", NotificationManager.IMPORTANCE_DEFAULT);
        d.setDescription("When a Claude Code chat finishes its work");
        nm.createNotificationChannel(d);
        NotificationChannel w = new NotificationChannel("watch", "Watching for approvals", NotificationManager.IMPORTANCE_MIN);
        w.setDescription("Keeps Pi Studio connected in the background");
        w.setShowBadge(false);
        nm.createNotificationChannel(w);
    }

    private Notification.Builder builder(String channel) {
        return Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, channel) : new Notification.Builder(this);
    }

    private PendingIntent openApp() {
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        return PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        channels(this);
        Notification ongoing = builder("watch")
            .setSmallIcon(R.drawable.ic_launcher_monochrome)
            .setContentTitle("Pi Studio")
            .setContentText("Watching for Claude Code approvals")
            .setContentIntent(openApp())
            .setOngoing(true)
            .build();
        if (Build.VERSION.SDK_INT >= 29) startForeground(1, ongoing, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        else startForeground(1, ongoing);
        if (!running) {
            running = true;
            worker = new Thread(this::loop, "pistudio-notify");
            worker.start();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        if (worker != null) worker.interrupt();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    private void loop() {
        long since = -1;
        String boot = "";
        int urlIndex = 0;
        while (running) {
            SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
            String token = p.getString("push_token", null);
            JSONArray urls;
            try { urls = new JSONArray(p.getString("push_urls", "[]")); } catch (Exception e) { urls = new JSONArray(); }
            if (token == null || urls.length() == 0) { sleep(15000); continue; }
            String base = urls.optString(urlIndex % urls.length());
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(base + "/api/notify?since=" + since + "&boot=" + boot).openConnection();
                c.setRequestProperty("Authorization", "Bearer " + token);
                c.setConnectTimeout(6000);
                c.setReadTimeout(60000);
                int code = c.getResponseCode();
                if (code == 401) { sleep(60000); continue; }
                if (code != 200) throw new Exception("HTTP " + code);
                StringBuilder sb = new StringBuilder();
                try (BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream()))) { String l; while ((l = r.readLine()) != null) sb.append(l); }
                JSONObject j = new JSONObject(sb.toString());
                boot = j.optString("boot");
                since = j.optLong("cursor");
                JSONArray evs = j.optJSONArray("events");
                for (int i = 0; evs != null && i < evs.length(); i++) handle(evs.getJSONObject(i), base, token);
            } catch (Exception e) {
                urlIndex++; // try the server's other address (home network ↔ Tailscale)
                sleep(8000);
            }
        }
    }

    private void handle(JSONObject e, String base, String token) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        String type = e.optString("type");
        String rid = e.optString("requestId");
        int nid = rid.isEmpty() ? (int) (System.currentTimeMillis() % 100000) : 1000 + Math.abs(rid.hashCode() % 100000);
        if ("resolved".equals(type)) { nm.cancel(nid); return; }
        if (appVisible) return; // the app itself shows a banner while it's open
        String sub = e.optString("node") + " · " + e.optString("folder");
        if ("approval".equals(type)) {
            Notification.Builder b = builder("approvals")
                .setSmallIcon(R.drawable.ic_launcher_monochrome)
                .setContentTitle(e.optString("title"))
                .setContentText(e.optString("body"))
                .setSubText(sub)
                .setStyle(new Notification.BigTextStyle().bigText(e.optString("body")))
                .setContentIntent(openApp())
                .setColor(0xFF4EB7DD)
                .setAutoCancel(true);
            if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_HIGH);
            if (!e.optBoolean("question")) {
                b.addAction(new Notification.Action.Builder(null, "Deny", action(base, token, e, "deny", nid)).build());
                b.addAction(new Notification.Action.Builder(null, "Allow", action(base, token, e, "allow", nid)).build());
            }
            nm.notify(nid, b.build());
        } else if ("done".equals(type)) {
            nm.notify(nid, builder("finished")
                .setSmallIcon(R.drawable.ic_launcher_monochrome)
                .setContentTitle(e.optString("title"))
                .setContentText(e.optString("body"))
                .setSubText(e.optString("node"))
                .setContentIntent(openApp())
                .setAutoCancel(true)
                .build());
        }
    }

    private PendingIntent action(String base, String token, JSONObject e, String decision, int nid) {
        Intent i = new Intent(this, ActionReceiver.class)
            .putExtra("base", base).putExtra("token", token)
            .putExtra("key", e.optString("key")).putExtra("requestId", e.optString("requestId"))
            .putExtra("decision", decision).putExtra("nid", nid);
        return PendingIntent.getBroadcast(this, nid * 2 + ("allow".equals(decision) ? 1 : 0), i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static void sleep(long ms) { try { Thread.sleep(ms); } catch (InterruptedException ignored) {} }
}
