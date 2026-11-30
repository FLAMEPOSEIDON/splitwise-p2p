package com.splitwise.p2p;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.app.Person;
import androidx.core.app.RemoteInput;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.drawable.IconCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.*;

/**
 * WhatsAppNotificationHelper — Calm, stacked WhatsApp-style Android notifications.
 *
 * Features:
 *  - Groups alerts cleanly per conversation (MessagingStyle) with circular initial avatars.
 *  - Deduplicates seen message & expense IDs so sync bursts/ticks never spam duplicates.
 *  - Rate-limits sound/vibration to >= 8s between bursts (setSilent(true) on rapid updates).
 *  - Bundles multiple conversations under a single summary group (InboxStyle + GROUP_ALERT_CHILDREN).
 *  - Supports inline Quick Reply (RemoteInput) & Mark as Read directly from the notification shade.
 */
public final class WhatsAppNotificationHelper {
    private static final String PREFS_NOTIF = "SettleMint_NotifState";
    private static final String KEY_BASELINE_MS = "notif_baseline_ms";
    private static final String KEY_SEEN_IDS = "notif_seen_ids";
    private static final String KEY_STACKS = "notif_stacks_json";
    private static final String KEY_LAST_CHIME_MS = "notif_last_chime_ms";
    private static final String KEY_ACTIVE_IDS = "notif_active_ids";

    public static final String CHANNEL_MESSAGES = "settlemint_updates";
    private static final String GROUP_KEY_ALERTS = "com.splitwise.p2p.WHATSAPP_ALERTS";
    private static final int NOTIF_ID_SUMMARY = 2000;
    private static final long CHIME_COOLDOWN_MS = 8000L;
    private static final int MAX_STACK_PER_CONV = 6;
    private static final int MAX_SEEN_IDS = 200;

    private WhatsAppNotificationHelper() {}

    public static void ensureBaselineInitialized(Context context) {
        if (context == null) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NOTIF, Context.MODE_PRIVATE);
        if (prefs.getLong(KEY_BASELINE_MS, 0L) == 0L) {
            prefs.edit().putLong(KEY_BASELINE_MS, System.currentTimeMillis()).apply();
        }
    }

    public static void clearAllAlertsAndStacks(Context context) {
        if (context == null) return;
        try {
            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            SharedPreferences prefs = context.getSharedPreferences(PREFS_NOTIF, Context.MODE_PRIVATE);
            if (nm != null) {
                nm.cancel(NOTIF_ID_SUMMARY);
                Set<String> active = prefs.getStringSet(KEY_ACTIVE_IDS, null);
                if (active != null) {
                    for (String idStr : active) {
                        try {
                            nm.cancel(Integer.parseInt(idStr));
                        } catch (Exception ignored) {}
                    }
                }
            }
            prefs.edit()
                    .putLong(KEY_BASELINE_MS, System.currentTimeMillis())
                    .remove(KEY_STACKS)
                    .remove(KEY_ACTIVE_IDS)
                    .apply();
        } catch (Exception ignored) {}
    }

    public static void markConversationReadAndDismiss(Context context, String convId) {
        if (context == null || convId == null || convId.isEmpty()) return;
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_NOTIF, Context.MODE_PRIVATE);
            JSONObject stacks = loadStacks(prefs);
            stacks.remove(convId);
            saveStacks(prefs, stacks);

            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.cancel(getConvNotifId(convId));
                if (stacks.length() == 0) {
                    nm.cancel(NOTIF_ID_SUMMARY);
                } else {
                    renderAllStackedNotifications(context, prefs, stacks, true);
                }
            }
        } catch (Exception ignored) {}
    }

    public static void appendSelfReplyAndUpdate(Context context, String convId, String myName, String replyText) {
        if (context == null || convId == null || replyText == null) return;
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_NOTIF, Context.MODE_PRIVATE);
            JSONObject stacks = loadStacks(prefs);
            JSONObject convObj = stacks.optJSONObject(convId);
            if (convObj != null) {
                JSONArray items = convObj.optJSONArray("items");
                if (items == null) items = new JSONArray();
                JSONObject item = new JSONObject();
                item.put("sender", myName != null && !myName.isEmpty() ? myName : "You");
                item.put("senderId", "__me__");
                item.put("text", replyText);
                item.put("ts", System.currentTimeMillis());
                items.put(item);
                while (items.length() > MAX_STACK_PER_CONV) {
                    items.remove(0);
                }
                convObj.put("items", items);
                stacks.put(convId, convObj);
                saveStacks(prefs, stacks);
                renderAllStackedNotifications(context, prefs, stacks, true);
            }
        } catch (Exception ignored) {}
    }

    public static synchronized void notifyNewIncomingItems(Context context, DatabaseHelper dbHelper, String myDeviceId, String myDeviceName) {
        if (context == null || dbHelper == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                return;
            }

            SharedPreferences prefs = context.getSharedPreferences(PREFS_NOTIF, Context.MODE_PRIVATE);
            long baselineMs = prefs.getLong(KEY_BASELINE_MS, 0L);
            if (baselineMs == 0L) {
                prefs.edit().putLong(KEY_BASELINE_MS, System.currentTimeMillis()).apply();
                return;
            }

            List<String> seenList = loadSeenIds(prefs);
            Set<String> seenSet = new HashSet<>(seenList);
            JSONObject stacks = loadStacks(prefs);
            boolean addedAny = false;

            // 1. Collect unseen incoming chat messages (oldest-first)
            JSONArray msgs = dbHelper.listRecentIncomingMessagesForNotif(myDeviceId, 15);
            for (int i = msgs.length() - 1; i >= 0; i--) {
                JSONObject m = msgs.getJSONObject(i);
                String id = "msg_" + m.optString("id", "");
                if (id.equals("msg_") || seenSet.contains(id)) continue;

                long tsMs = parseIsoMillis(m.optString("timestamp", ""));
                if (tsMs > 0 && tsMs <= baselineMs) continue;

                String convId = m.optString("group_id", "");
                String senderName = m.optString("sender_name", "Friend");
                String senderDev = m.optString("sender_device_id", "");
                String text = m.optString("text", "");
                String groupName = m.optString("group_name", "");
                if (convId.isEmpty() || text.isEmpty()) continue;

                boolean isDm = convId.startsWith("dm_");
                String convTitle = isDm ? senderName : (!groupName.isEmpty() ? groupName : "Group Chat");
                addItemToStack(stacks, convId, convTitle, isDm ? "DIRECT" : "GROUP_CHAT", senderName, senderDev, text, tsMs > 0 ? tsMs : System.currentTimeMillis());

                seenSet.add(id);
                seenList.add(id);
                addedAny = true;
            }

            // 2. Collect unseen incoming expenses / settlements (oldest-first)
            JSONArray exps = dbHelper.listRecentIncomingExpensesForNotif(myDeviceId, 10);
            for (int i = exps.length() - 1; i >= 0; i--) {
                JSONObject e = exps.getJSONObject(i);
                String rawId = e.optString("id", "");
                String uHlc = e.optString("updated_hlc", "");
                String eventId = "exp_" + rawId + "_" + uHlc;
                if (rawId.isEmpty() || seenSet.contains(eventId)) continue;

                long hlcMs = parseHlcMillis(uHlc);
                if (hlcMs > 0 && hlcMs <= baselineMs) continue;

                String gid = e.optString("group_id", "");
                String gName = e.optString("group_name", "");
                String desc = e.optString("description", "Expense");
                double amt = e.optDouble("amount", 0.0);
                String cat = e.optString("category", "General");
                String payerDisplay = e.optString("payer_display", "Someone");
                if (gid.isEmpty()) continue;

                boolean isPay = "Payment".equalsIgnoreCase(cat) || desc.toLowerCase(Locale.US).startsWith("payment:");
                String formattedAmt = String.format(Locale.US, "₹%.2f", amt);
                String lineText = isPay
                        ? ("🤝 " + desc + " (" + formattedAmt + ")")
                        : ("🧾 " + desc + " • " + formattedAmt);
                String convTitle = !gName.isEmpty() ? gName : "Group Ledger";

                addItemToStack(stacks, gid, convTitle, "GROUP_EXPENSE", payerDisplay, gid, lineText, hlcMs > 0 ? hlcMs : System.currentTimeMillis());

                seenSet.add(eventId);
                seenList.add(eventId);
                addedAny = true;
            }

            if (!addedAny) {
                return;
            }

            while (seenList.size() > MAX_SEEN_IDS) {
                seenList.remove(0);
            }
            saveSeenIds(prefs, seenList);
            saveStacks(prefs, stacks);

            long now = System.currentTimeMillis();
            long lastChime = prefs.getLong(KEY_LAST_CHIME_MS, 0L);
            boolean shouldBeSilent = (now - lastChime) < CHIME_COOLDOWN_MS;
            if (!shouldBeSilent) {
                prefs.edit().putLong(KEY_LAST_CHIME_MS, now).apply();
            }

            renderAllStackedNotifications(context, prefs, stacks, shouldBeSilent);
        } catch (Exception ignored) {}
    }

    private static void addItemToStack(JSONObject stacks, String convId, String convTitle, String convType,
                                       String senderName, String senderId, String text, long tsMillis) throws Exception {
        JSONObject convObj = stacks.optJSONObject(convId);
        if (convObj == null) {
            convObj = new JSONObject();
            convObj.put("items", new JSONArray());
        }
        convObj.put("title", convTitle);
        convObj.put("type", convType);

        JSONArray items = convObj.optJSONArray("items");
        if (items == null) items = new JSONArray();
        JSONObject row = new JSONObject();
        row.put("sender", senderName);
        row.put("senderId", senderId);
        row.put("text", text);
        row.put("ts", tsMillis);
        items.put(row);
        while (items.length() > MAX_STACK_PER_CONV) {
            items.remove(0);
        }
        convObj.put("items", items);
        stacks.put(convId, convObj);
    }

    private static void renderAllStackedNotifications(Context context, SharedPreferences prefs, JSONObject stacks, boolean silent) {
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        ensureMessagesChannel(nm);

        Person mePerson = new Person.Builder().setName("You").setKey("__me__").build();
        NotificationCompat.InboxStyle summaryInbox = new NotificationCompat.InboxStyle();
        Set<String> activeIds = new HashSet<>();
        int totalMessages = 0;

        int immFlag = PendingIntent.FLAG_UPDATE_CURRENT
                | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
        int mutFlag = PendingIntent.FLAG_UPDATE_CURRENT
                | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0);

        Iterator<String> keys = stacks.keys();
        while (keys.hasNext()) {
            String convId = keys.next();
            JSONObject convObj = stacks.optJSONObject(convId);
            if (convObj == null) continue;
            JSONArray items = convObj.optJSONArray("items");
            if (items == null || items.length() == 0) continue;

            String convTitle = convObj.optString("title", "SettleMint");
            String convType = convObj.optString("type", "GROUP_CHAT");
            boolean isDm = "DIRECT".equals(convType) || convId.startsWith("dm_");
            boolean isChat = isDm || "GROUP_CHAT".equals(convType);

            NotificationCompat.MessagingStyle style = new NotificationCompat.MessagingStyle(mePerson);
            style.setGroupConversation(!isDm);
            if (!isDm) {
                style.setConversationTitle(convTitle);
            }

            long latestTs = 0L;
            String lastSenderName = convTitle;
            String lastText = "";
            for (int i = 0; i < items.length(); i++) {
                JSONObject row = items.optJSONObject(i);
                if (row == null) continue;
                String sName = row.optString("sender", "Friend");
                String sId = row.optString("senderId", sName);
                String txt = row.optString("text", "");
                long ts = row.optLong("ts", System.currentTimeMillis());
                if (ts > latestTs) latestTs = ts;
                lastSenderName = sName;
                lastText = txt;

                Person senderPerson = "__me__".equals(sId)
                        ? mePerson
                        : new Person.Builder()
                        .setName(sName)
                        .setKey(sId)
                        .setIcon(IconCompat.createWithBitmap(createAvatarBitmap(sName, isDm ? 0xFF06B6D4 : 0xFF10B981)))
                        .build();
                style.addMessage(txt, ts, senderPerson);
                totalMessages++;
            }

            summaryInbox.addLine(isDm ? (lastSenderName + ": " + lastText) : (convTitle + " • " + lastSenderName + ": " + lastText));

            int notifId = getConvNotifId(convId);
            activeIds.add(String.valueOf(notifId));

            Intent openIntent = new Intent(context, MainActivity.class);
            openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            openIntent.putExtra("openConvId", convId);
            openIntent.putExtra("openConvType", convType);
            PendingIntent openPi = PendingIntent.getActivity(context, notifId, openIntent, immFlag);

            Intent readIntent = new Intent(context, NotificationActionReceiver.class);
            readIntent.setAction(NotificationActionReceiver.ACTION_MARK_READ);
            readIntent.putExtra("convId", convId);
            PendingIntent readPi = PendingIntent.getBroadcast(context, notifId + 20000, readIntent, immFlag);

            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_MESSAGES)
                    .setSmallIcon(R.drawable.ic_launcher)
                    .setLargeIcon(createAvatarBitmap(convTitle, isDm ? 0xFF06B6D4 : 0xFF10B981))
                    .setColor(0xFF10B981)
                    .setStyle(style)
                    .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                    .setWhen(latestTs > 0 ? latestTs : System.currentTimeMillis())
                    .setShowWhen(true)
                    .setAutoCancel(true)
                    .setSilent(silent)
                    .setOnlyAlertOnce(silent)
                    .setGroup(GROUP_KEY_ALERTS)
                    .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
                    .setContentIntent(openPi)
                    .setPriority(NotificationCompat.PRIORITY_HIGH);

            if (isChat) {
                RemoteInput remoteInput = new RemoteInput.Builder(NotificationActionReceiver.KEY_TEXT_REPLY)
                        .setLabel("Reply to " + convTitle + "...")
                        .build();
                Intent replyIntent = new Intent(context, NotificationActionReceiver.class);
                replyIntent.setAction(NotificationActionReceiver.ACTION_REPLY);
                replyIntent.putExtra("convId", convId);
                PendingIntent replyPi = PendingIntent.getBroadcast(context, notifId + 40000, replyIntent, mutFlag);
                NotificationCompat.Action replyAction = new NotificationCompat.Action.Builder(0, "Reply", replyPi)
                        .addRemoteInput(remoteInput)
                        .setAllowGeneratedReplies(true)
                        .build();
                builder.addAction(replyAction);
            }
            builder.addAction(0, "Mark as read", readPi);

            nm.notify(notifId, builder.build());
        }

        prefs.edit().putStringSet(KEY_ACTIVE_IDS, activeIds).apply();

        if (!activeIds.isEmpty()) {
            Intent openSummaryIntent = new Intent(context, MainActivity.class);
            openSummaryIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent summaryPi = PendingIntent.getActivity(context, NOTIF_ID_SUMMARY, openSummaryIntent, immFlag);

            summaryInbox.setBigContentTitle("SettleMint")
                    .setSummaryText(totalMessages + " new update" + (totalMessages == 1 ? "" : "s") + " across " + activeIds.size() + " chat" + (activeIds.size() == 1 ? "" : "s"));

            Notification summaryNotif = new NotificationCompat.Builder(context, CHANNEL_MESSAGES)
                    .setSmallIcon(R.drawable.ic_launcher)
                    .setColor(0xFF10B981)
                    .setContentTitle("SettleMint")
                    .setContentText(totalMessages + " new update" + (totalMessages == 1 ? "" : "s"))
                    .setStyle(summaryInbox)
                    .setGroup(GROUP_KEY_ALERTS)
                    .setGroupSummary(true)
                    .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
                    .setSilent(true)
                    .setAutoCancel(true)
                    .setContentIntent(summaryPi)
                    .build();
            nm.notify(NOTIF_ID_SUMMARY, summaryNotif);
        }
    }

    private static void ensureMessagesChannel(NotificationManager nm) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_MESSAGES,
                    "Chats & Expense Alerts",
                    NotificationManager.IMPORTANCE_HIGH
            );
            ch.enableLights(true);
            ch.setLightColor(0xFF10B981);
            ch.enableVibration(true);
            nm.createNotificationChannel(ch);
        }
    }

    private static int getConvNotifId(String convId) {
        return 2100 + Math.abs(convId.hashCode() % 10000);
    }

    private static Bitmap createAvatarBitmap(String label, int bgColor) {
        int size = 96;
        Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bmp);
        Paint circlePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        circlePaint.setColor(bgColor);
        canvas.drawCircle(size / 2f, size / 2f, size / 2f, circlePaint);

        String ch = "?";
        if (label != null && !label.trim().isEmpty()) {
            ch = label.trim().substring(0, 1).toUpperCase(Locale.US);
        }
        Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        textPaint.setColor(0xFFFFFFFF);
        textPaint.setTextSize(42f);
        textPaint.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
        textPaint.setTextAlign(Paint.Align.CENTER);
        Paint.FontMetrics fm = textPaint.getFontMetrics();
        float y = size / 2f - (fm.ascent + fm.descent) / 2f;
        canvas.drawText(ch, size / 2f, y, textPaint);
        return bmp;
    }

    private static List<String> loadSeenIds(SharedPreferences prefs) {
        List<String> list = new ArrayList<>();
        try {
            JSONArray arr = new JSONArray(prefs.getString(KEY_SEEN_IDS, "[]"));
            for (int i = 0; i < arr.length(); i++) {
                list.add(arr.optString(i));
            }
        } catch (Exception ignored) {}
        return list;
    }

    private static void saveSeenIds(SharedPreferences prefs, List<String> ids) {
        JSONArray arr = new JSONArray();
        for (String id : ids) arr.put(id);
        prefs.edit().putString(KEY_SEEN_IDS, arr.toString()).apply();
    }

    private static JSONObject loadStacks(SharedPreferences prefs) {
        try {
            return new JSONObject(prefs.getString(KEY_STACKS, "{}"));
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private static void saveStacks(SharedPreferences prefs, JSONObject obj) {
        prefs.edit().putString(KEY_STACKS, obj.toString()).apply();
    }

    private static long parseIsoMillis(String iso) {
        if (iso == null || iso.trim().isEmpty()) return 0L;
        try {
            String s = iso.trim();
            int dotIdx = s.indexOf('.');
            if (dotIdx > 0) {
                int tzIdx = s.indexOf('Z', dotIdx);
                if (tzIdx < 0) tzIdx = s.indexOf('+', dotIdx);
                if (tzIdx < 0) tzIdx = s.indexOf('-', dotIdx);
                s = tzIdx > 0 ? (s.substring(0, dotIdx) + s.substring(tzIdx)) : s.substring(0, dotIdx);
            }
            if (s.endsWith("Z")) s = s.substring(0, s.length() - 1);
            if (s.length() > 19) s = s.substring(0, 19);
            SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US);
            sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
            Date d = sdf.parse(s);
            return d != null ? d.getTime() : 0L;
        } catch (Exception e) {
            return 0L;
        }
    }

    private static long parseHlcMillis(String hlc) {
        if (hlc == null || hlc.isEmpty()) return 0L;
        try {
            int dash = hlc.indexOf('-');
            String msStr = dash > 0 ? hlc.substring(0, dash) : hlc;
            return Long.parseLong(msStr);
        } catch (Exception e) {
            return 0L;
        }
    }
}
