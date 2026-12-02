package com.splitwise.p2p;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;

import androidx.core.app.RemoteInput;

/**
 * Handles WhatsApp-style inline notification actions (Quick Reply & Mark as Read)
 * without opening the full app UI.
 */
public class NotificationActionReceiver extends BroadcastReceiver {
    public static final String ACTION_REPLY = "com.splitwise.p2p.action.NOTIF_REPLY";
    public static final String ACTION_MARK_READ = "com.splitwise.p2p.action.NOTIF_MARK_READ";
    public static final String KEY_TEXT_REPLY = "key_text_reply";

    private static final String PREFS_NAME = "SplitwiseP2P_Prefs";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        String convId = intent.getStringExtra("convId");
        if (convId == null || convId.isEmpty()) return;

        if (ACTION_MARK_READ.equals(action)) {
            WhatsAppNotificationHelper.markConversationReadAndDismiss(context, convId);
            return;
        }

        if (ACTION_REPLY.equals(action)) {
            Bundle remoteInput = RemoteInput.getResultsFromIntent(intent);
            if (remoteInput == null) return;
            CharSequence seq = remoteInput.getCharSequence(KEY_TEXT_REPLY);
            String replyText = seq != null ? seq.toString().trim() : "";
            if (replyText.isEmpty()) return;

            final PendingResult pendingResult = goAsync();
            new Thread(() -> {
                try {
                    SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
                    String myDeviceId = prefs.getString("deviceId", "local");
                    String myDeviceName = prefs.getString("deviceName", "Me");
                    DatabaseHelper dbHelper = DatabaseHelper.getInstance(context);
                    if (!dbHelper.isDeviceAuthorizedForConversation(convId, myDeviceId)) {
                        return;
                    }
                    HlcClock clock = new HlcClock(myDeviceId);

                    dbHelper.addMessage(clock, convId, myDeviceId, myDeviceName, replyText);
                    WhatsAppNotificationHelper.appendSelfReplyAndUpdate(context, convId, "You", replyText);

                    SupabaseSyncService cloudSync = new SupabaseSyncService(context, myDeviceId, myDeviceName, clock, dbHelper, null);
                    if (cloudSync.isEnabled()) {
                        cloudSync.syncNowBlocking();
                    }
                    cloudSync.shutdown();
                } catch (Exception ignored) {
                } finally {
                    pendingResult.finish();
                }
            }, "notif-inline-reply").start();
        }
    }
}
