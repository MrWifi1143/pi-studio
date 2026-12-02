package dev.pistudio.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Start watching for approvals again after the phone restarts. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context ctx, Intent in) {
        if (Intent.ACTION_BOOT_COMPLETED.equals(in.getAction())) NotifyService.sync(ctx);
    }
}
