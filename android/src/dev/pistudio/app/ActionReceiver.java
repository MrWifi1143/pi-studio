package dev.pistudio.app;

import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/** Allow / Deny tapped on an approval notification: answer it on the server without opening the app. */
public class ActionReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context ctx, Intent in) {
        final PendingResult pr = goAsync();
        final int nid = in.getIntExtra("nid", 0);
        final String decision = in.getStringExtra("decision");
        ctx.getSystemService(NotificationManager.class).cancel(nid);
        new Thread(() -> {
            String msg;
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(in.getStringExtra("base") + "/api/approve").openConnection();
                c.setRequestMethod("POST");
                c.setDoOutput(true);
                c.setConnectTimeout(8000);
                c.setReadTimeout(15000);
                c.setRequestProperty("Authorization", "Bearer " + in.getStringExtra("token"));
                c.setRequestProperty("Content-Type", "application/json");
                JSONObject b = new JSONObject();
                b.put("key", in.getStringExtra("key"));
                b.put("requestId", in.getStringExtra("requestId"));
                b.put("decision", decision);
                try (OutputStream o = c.getOutputStream()) { o.write(b.toString().getBytes("UTF-8")); }
                int code = c.getResponseCode();
                msg = code == 200 ? ("deny".equals(decision) ? "Denied" : "Allowed") : code == 409 ? "Already answered" : "Couldn't reach Pi Studio (" + code + ")";
            } catch (Exception e) {
                msg = "Couldn't reach Pi Studio";
            }
            final String m = msg;
            new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> Toast.makeText(ctx, m, Toast.LENGTH_SHORT).show());
            pr.finish();
        }).start();
    }
}
