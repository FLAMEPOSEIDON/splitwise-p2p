package com.splitwise.p2p;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.*;

public class DatabaseHelper extends SQLiteOpenHelper {
    public static final String DATABASE_NAME = "splitwise_p2p.db";
    public static final int DATABASE_VERSION = 2;
    private static volatile DatabaseHelper sInstance;
    private static volatile boolean sActivityBackfilled = false;
    private static volatile Boolean sHasActiveRetentions = null;
    private static volatile boolean sTablesEnsured = false;
    private static volatile boolean sGroupColsEnsured = false;
    private static volatile boolean sActivityTableEnsured = false;
    private static volatile boolean sActivityE2eeCleaned = false;
    private final java.util.concurrent.atomic.AtomicLong localMutationSeq = new java.util.concurrent.atomic.AtomicLong(1L);
    private static final ThreadLocal<SimpleDateFormat> TL_ISO_SDF = new ThreadLocal<SimpleDateFormat>() {
        @Override
        protected SimpleDateFormat initialValue() {
            SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
            sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
            return sdf;
        }
    };
    private static final ThreadLocal<SimpleDateFormat> TL_DATE_SDF = new ThreadLocal<SimpleDateFormat>() {
        @Override
        protected SimpleDateFormat initialValue() {
            return new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        }
    };
    private volatile String cloudUrl = "";
    private volatile String cloudAnonKey = "";
    private volatile DeviceIdentity cloudIdentity = null;

    public long getLocalMutationSeq() {
        return localMutationSeq.get();
    }

    public void noteLocalMutation() {
        localMutationSeq.incrementAndGet();
    }

    public static DatabaseHelper getInstance(Context context) {
        if (sInstance == null) {
            synchronized (DatabaseHelper.class) {
                if (sInstance == null) {
                    sInstance = new DatabaseHelper(context.getApplicationContext());
                }
            }
        }
        return sInstance;
    }

    public DatabaseHelper(Context context) {
        super(context, DATABASE_NAME, null, DATABASE_VERSION);
    }

    public void setCloudCryptoContext(String url, String anonKey, DeviceIdentity identity) {
        setCloudCryptoContext(url, anonKey, identity, true);
    }

    public void setCloudCryptoContext(String url, String anonKey, DeviceIdentity identity, boolean healNow) {
        String cleanUrl = url != null ? url.trim() : "";
        String cleanKey = anonKey != null ? anonKey.trim() : "";
        boolean changed = !cleanKey.isEmpty()
                && (!cleanUrl.equals(this.cloudUrl) || !cleanKey.equals(this.cloudAnonKey) || this.cloudIdentity != identity);
        this.cloudUrl = cleanUrl;
        this.cloudAnonKey = cleanKey;
        this.cloudIdentity = identity;
        if (changed && healNow) {
            healEncryptedRecords();
        }
    }

    public static boolean isEncryptedOrPlaceholder(String s) {
        return s != null && (MessageCrypto.isEncrypted(s) || "[Encrypted message]".equals(s));
    }

    private String tryDecryptExpenseText(String groupId, String expId, String creatorDevId, String text) {
        if (!MessageCrypto.isEncrypted(text)) return text;
        String key = this.cloudAnonKey;
        if (key == null || key.isEmpty()) return text;
        String safeDev = creatorDevId != null ? creatorDevId : "";
        String safeExpId = "exp:" + (expId != null ? expId : "");
        String dec = MessageCrypto.decryptText(this.cloudUrl, key, groupId, safeExpId, safeDev, text);
        if (!"[Encrypted message]".equals(dec)) return dec;
        for (String alt : new String[]{"", "null"}) {
            if (alt.equals(safeDev)) continue;
            String fallback = MessageCrypto.decryptText(this.cloudUrl, key, groupId, safeExpId, alt, text);
            if (!"[Encrypted message]".equals(fallback)) return fallback;
        }
        return text;
    }

    private String tryDecryptMessageText(String convId, String msgId, String senderDevId, String text) {
        if (!MessageCrypto.isEncrypted(text)) return text;
        String key = this.cloudAnonKey;
        if (key == null || key.isEmpty()) return text;
        String safeDev = senderDevId != null ? senderDevId : "";
        if (text.startsWith(MessageCrypto.PREFIX_V2) && convId != null && convId.startsWith("dm_") && cloudIdentity != null) {
            String[] parts = convId.substring(3).split("_");
            for (String p : parts) {
                if (p != null && !p.isEmpty()) {
                    String candidate = getTrustedPeerPublicKey(p);
                    if (candidate != null && !candidate.isEmpty()) {
                        String testDec = MessageCrypto.decryptTextWithIdentity(this.cloudUrl, key, convId, msgId, safeDev, text, cloudIdentity, candidate);
                        if (!"[Encrypted message]".equals(testDec)) return testDec;
                    }
                }
            }
        }
        String dec = MessageCrypto.decryptTextWithIdentity(this.cloudUrl, key, convId, msgId, safeDev, text, cloudIdentity, null);
        if (!"[Encrypted message]".equals(dec)) return dec;
        for (String alt : new String[]{"", "null"}) {
            if (alt.equals(safeDev)) continue;
            String fallback = MessageCrypto.decryptTextWithIdentity(this.cloudUrl, key, convId, msgId, alt, text, cloudIdentity, null);
            if (!"[Encrypted message]".equals(fallback)) return fallback;
        }
        return text;
    }

    public int healEncryptedRecords() {
        String key = this.cloudAnonKey;
        if (key == null || key.isEmpty()) return 0;
        SQLiteDatabase readDb = getReadableDatabase();
        ensureChatAndInviteTables(readDb);
        ensureActivityTable(readDb);

        boolean hasEncExp = false;
        boolean hasEncMsg = false;
        try (Cursor c = readDb.rawQuery("SELECT 1 FROM expenses WHERE description LIKE 'e2ee:%' LIMIT 1", null)) {
            hasEncExp = c.moveToFirst();
        } catch (Exception ignored) {}
        try (Cursor c = readDb.rawQuery("SELECT 1 FROM messages WHERE text LIKE 'e2ee:%' LIMIT 1", null)) {
            hasEncMsg = c.moveToFirst();
        } catch (Exception ignored) {}

        if (!hasEncExp && !hasEncMsg && sActivityE2eeCleaned) {
            return 0;
        }

        SQLiteDatabase db = getWritableDatabase();
        int healed = 0;
        db.beginTransaction();
        try {
            if (hasEncExp) {
                try (Cursor c = db.rawQuery("SELECT id, group_id, description, created_by_device FROM expenses WHERE description LIKE 'e2ee:%'", null)) {
                    while (c.moveToNext()) {
                        String id = c.getString(0);
                        String gid = c.getString(1);
                        String rawDesc = c.getString(2);
                        String dev = c.getString(3);
                        String plain = tryDecryptExpenseText(gid, id, dev, rawDesc);
                        if (plain != null && !MessageCrypto.isEncrypted(plain) && !"[Encrypted message]".equals(plain)) {
                            ContentValues cv = new ContentValues();
                            cv.put("description", plain);
                            db.update("expenses", cv, "id = ?", new String[]{id});
                            healed++;
                        }
                    }
                }
            }
            if (hasEncMsg) {
                try (Cursor c = db.rawQuery("SELECT id, group_id, text, sender_device_id FROM messages WHERE text LIKE 'e2ee:%'", null)) {
                    while (c.moveToNext()) {
                        String id = c.getString(0);
                        String gid = c.getString(1);
                        String rawText = c.getString(2);
                        String dev = c.getString(3);
                        String plain = tryDecryptMessageText(gid, id, dev, rawText);
                        if (plain != null && !MessageCrypto.isEncrypted(plain) && !"[Encrypted message]".equals(plain)) {
                            ContentValues cv = new ContentValues();
                            cv.put("text", plain);
                            db.update("messages", cv, "id = ?", new String[]{id});
                            healed++;
                        }
                    }
                }
            }
            int removedAct = 0;
            if (!sActivityE2eeCleaned || healed > 0) {
                removedAct = db.delete("activity_log", "title LIKE '%e2ee:%' OR subtitle LIKE '%e2ee:%' OR title LIKE '%[Encrypted message]%' OR subtitle LIKE '%[Encrypted message]%'", null);
                sActivityE2eeCleaned = true;
            }
            if (healed > 0 || removedAct > 0) {
                sActivityBackfilled = false;
            }
            db.setTransactionSuccessful();
        } catch (Exception ignored) {
        } finally {
            db.endTransaction();
        }
        return healed;
    }

    public int countUnreadableRecords() {
        SQLiteDatabase db = getReadableDatabase();
        int count = 0;
        try (Cursor c = db.rawQuery("SELECT COUNT(*) FROM expenses WHERE description LIKE 'e2ee:%' OR description = '[Encrypted message]'", null)) {
            if (c.moveToFirst()) count += c.getInt(0);
        } catch (Exception ignored) {}
        try (Cursor c = db.rawQuery("SELECT COUNT(*) FROM messages WHERE text LIKE 'e2ee:%' OR text = '[Encrypted message]'", null)) {
            if (c.moveToFirst()) count += c.getInt(0);
        } catch (Exception ignored) {}
        return count;
    }

    public int resetCheckpointsForUnreadableRecords(String cpPull, String cpMsgPull, String dmBucketId, String zeroHlc) {
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        int resetCount = 0;
        try {
            try (Cursor c = db.rawQuery("SELECT DISTINCT group_id FROM expenses WHERE description LIKE 'e2ee:%' OR description = '[Encrypted message]'", null)) {
                while (c.moveToNext()) {
                    updateCheckpoint(c.getString(0), cpPull, zeroHlc);
                    resetCount++;
                }
            }
            try (Cursor c = db.rawQuery("SELECT DISTINCT group_id FROM messages WHERE text LIKE 'e2ee:%' OR text = '[Encrypted message]'", null)) {
                boolean dmReset = false;
                while (c.moveToNext()) {
                    String gid = c.getString(0);
                    if (gid != null && gid.startsWith("dm_")) {
                        if (!dmReset) {
                            updateCheckpoint(dmBucketId, cpMsgPull, zeroHlc);
                            dmReset = true;
                            resetCount++;
                        }
                    } else if (gid != null && !gid.isEmpty()) {
                        updateCheckpoint(gid, cpMsgPull, zeroHlc);
                        resetCount++;
                    }
                }
            }
        } catch (Exception ignored) {}
        return resetCount;
    }

    public int resetAllCloudPushCheckpoints(String cpPush, String cpMsgPush, String dmBucketId, String zeroHlc) {
        SQLiteDatabase db = getWritableDatabase();
        int resetCount = 0;
        try {
            try (Cursor c = db.rawQuery("SELECT id FROM groups", null)) {
                while (c.moveToNext()) {
                    String gid = c.getString(0);
                    if (gid == null || gid.isEmpty()) continue;
                    updateCheckpoint(gid, cpPush, zeroHlc);
                    updateCheckpoint(gid, cpMsgPush, zeroHlc);
                    resetCount++;
                }
            }
            if (dmBucketId != null && !dmBucketId.isEmpty()) {
                updateCheckpoint(dmBucketId, cpMsgPush, zeroHlc);
                resetCount++;
            }
        } catch (Exception ignored) {}
        return resetCount;
    }

    @Override
    public void onConfigure(SQLiteDatabase db) {
        super.onConfigure(db);
        try {
            db.enableWriteAheadLogging();
        } catch (Exception ignored) {}
    }

    @Override
    public void onOpen(SQLiteDatabase db) {
        super.onOpen(db);
        ensurePerformanceIndexes(db);
    }

    public void ensurePerformanceIndexes(SQLiteDatabase db) {
        try {
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_members_group ON members(group_id);");
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_expenses_group_del ON expenses(group_id, deleted, hlc);");
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_expenses_updated_hlc ON expenses(group_id, updated_hlc);");
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_messages_group_ts ON messages(group_id, timestamp);");
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_messages_group_hlc ON messages(group_id, hlc);");
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_activity_group_ts ON activity_log(group_id, timestamp);");
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_activity_type_ts ON activity_log(type, timestamp);");
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_recurring_group_due ON recurring_expenses(group_id, next_due_date);");
        } catch (Exception ignored) {}
    }

    public Map<String, String> getGroupSyncDigests() {
        Map<String, String> expMax = new HashMap<>();
        Map<String, String> msgMax = new HashMap<>();
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor c = db.rawQuery("SELECT group_id, MAX(updated_hlc) FROM expenses GROUP BY group_id", null)) {
            while (c.moveToNext()) {
                String gid = c.getString(0);
                String hlc = c.getString(1);
                if (gid != null) expMax.put(gid, hlc != null ? hlc : "");
            }
        } catch (Exception ignored) {}
        try (Cursor c = db.rawQuery("SELECT group_id, MAX(hlc) FROM messages GROUP BY group_id", null)) {
            while (c.moveToNext()) {
                String gid = c.getString(0);
                String hlc = c.getString(1);
                if (gid != null) msgMax.put(gid, hlc != null ? hlc : "");
            }
        } catch (Exception ignored) {}
        Map<String, String> out = new HashMap<>();
        for (Map.Entry<String, String> e : expMax.entrySet()) {
            out.put(e.getKey(), e.getValue() + "|" + msgMax.getOrDefault(e.getKey(), ""));
        }
        for (Map.Entry<String, String> e : msgMax.entrySet()) {
            if (!out.containsKey(e.getKey())) {
                out.put(e.getKey(), "|" + e.getValue());
            }
        }
        return out;
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE IF NOT EXISTS groups (" +
                "id TEXT PRIMARY KEY, " +
                "name TEXT NOT NULL, " +
                "created_by TEXT NOT NULL, " +
                "created_at TEXT NOT NULL);");

        db.execSQL("CREATE TABLE IF NOT EXISTS members (" +
                "id TEXT PRIMARY KEY, " +
                "group_id TEXT NOT NULL, " +
                "name TEXT NOT NULL, " +
                "device_id TEXT NOT NULL, " +
                "joined_at TEXT NOT NULL, " +
                "UNIQUE (group_id, device_id));");

        db.execSQL("CREATE TABLE IF NOT EXISTS expenses (" +
                "id TEXT PRIMARY KEY, " +
                "group_id TEXT NOT NULL, " +
                "description TEXT NOT NULL, " +
                "amount REAL NOT NULL, " +
                "paid_by TEXT NOT NULL, " +
                "split_between TEXT NOT NULL, " +
                "category TEXT DEFAULT 'General', " +
                "date TEXT, " +
                "created_by_device TEXT NOT NULL, " +
                "hlc TEXT NOT NULL, " +
                "deleted INTEGER NOT NULL DEFAULT 0, " +
                "updated_hlc TEXT NOT NULL);");

        db.execSQL("CREATE TABLE IF NOT EXISTS sync_state (" +
                "group_id TEXT NOT NULL, " +
                "peer_device_id TEXT NOT NULL, " +
                "last_seen_hlc TEXT NOT NULL, " +
                "PRIMARY KEY (group_id, peer_device_id));");

        db.execSQL("CREATE TABLE IF NOT EXISTS activity_log (" +
                "id TEXT PRIMARY KEY, " +
                "group_id TEXT NOT NULL, " +
                "type TEXT NOT NULL, " +
                "icon TEXT, " +
                "title TEXT NOT NULL, " +
                "subtitle TEXT NOT NULL, " +
                "amount TEXT, " +
                "raw_amount REAL, " +
                "timestamp TEXT NOT NULL, " +
                "date TEXT);");

        ensureChatAndInviteTables(db);
    }

    public void ensureChatAndInviteTables(SQLiteDatabase db) {
        if (sTablesEnsured) return;
        try {
            if (db.isReadOnly()) return;
            db.execSQL("CREATE TABLE IF NOT EXISTS messages (" +
                    "id TEXT PRIMARY KEY, " +
                    "group_id TEXT NOT NULL, " +
                    "sender_device_id TEXT NOT NULL, " +
                    "sender_name TEXT NOT NULL, " +
                    "text TEXT NOT NULL, " +
                    "timestamp TEXT NOT NULL, " +
                    "hlc TEXT NOT NULL);");
            db.execSQL("CREATE TABLE IF NOT EXISTS group_invites (" +
                    "group_id TEXT PRIMARY KEY, " +
                    "group_name TEXT NOT NULL, " +
                    "inviter_name TEXT NOT NULL, " +
                    "inviter_device_id TEXT NOT NULL, " +
                    "received_at TEXT NOT NULL, " +
                    "status TEXT DEFAULT 'PENDING');");
            db.execSQL("CREATE TABLE IF NOT EXISTS chat_clear_state (" +
                    "group_id TEXT PRIMARY KEY, " +
                    "cleared_at TEXT NOT NULL);");
            db.execSQL("CREATE TABLE IF NOT EXISTS cloud_peers (" +
                    "device_id TEXT PRIMARY KEY, " +
                    "name TEXT NOT NULL, " +
                    "is_online INTEGER NOT NULL DEFAULT 0, " +
                    "last_seen_at TEXT NOT NULL);");
            db.execSQL("CREATE TABLE IF NOT EXISTS chat_retention (" +
                    "group_id TEXT PRIMARY KEY, " +
                    "ttl_seconds INTEGER NOT NULL DEFAULT 0, " +
                    "updated_at TEXT NOT NULL);");
            db.execSQL("CREATE TABLE IF NOT EXISTS group_archives (" +
                    "group_id TEXT PRIMARY KEY, " +
                    "archived_at TEXT NOT NULL);");
            db.execSQL("CREATE TABLE IF NOT EXISTS group_meta (" +
                    "group_id TEXT PRIMARY KEY, " +
                    "group_type TEXT NOT NULL DEFAULT 'other', " +
                    "icon TEXT NOT NULL DEFAULT '', " +
                    "trip_start TEXT NOT NULL DEFAULT '', " +
                    "trip_end TEXT NOT NULL DEFAULT '', " +
                    "updated_at TEXT NOT NULL);");
            db.execSQL("CREATE TABLE IF NOT EXISTS recurring_expenses (" +
                    "id TEXT PRIMARY KEY, " +
                    "group_id TEXT NOT NULL, " +
                    "description TEXT NOT NULL, " +
                    "amount REAL NOT NULL, " +
                    "paid_by TEXT NOT NULL, " +
                    "split_between TEXT NOT NULL, " +
                    "category TEXT NOT NULL, " +
                    "frequency TEXT NOT NULL, " +
                    "next_due_date TEXT NOT NULL, " +
                    "created_at TEXT NOT NULL);");
            db.execSQL("CREATE TABLE IF NOT EXISTS trusted_peers (" +
                    "device_id TEXT PRIMARY KEY, " +
                    "public_key TEXT NOT NULL, " +
                    "first_seen_at TEXT NOT NULL, " +
                    "last_seen_at TEXT NOT NULL);");
            db.execSQL("CREATE TABLE IF NOT EXISTS member_removals (" +
                    "id TEXT PRIMARY KEY, " +
                    "group_id TEXT NOT NULL, " +
                    "member_id TEXT NOT NULL, " +
                    "device_id TEXT NOT NULL, " +
                    "name TEXT NOT NULL DEFAULT '', " +
                    "removed_by TEXT NOT NULL, " +
                    "removed_at TEXT NOT NULL);");
            sTablesEnsured = true;
        } catch (Exception ignored) {}
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        sTablesEnsured = false;
        sGroupColsEnsured = false;
        sActivityTableEnsured = false;
        try {
            db.execSQL("ALTER TABLE expenses ADD COLUMN category TEXT DEFAULT 'General';");
        } catch (Exception ignored) {}
        try {
            db.execSQL("ALTER TABLE expenses ADD COLUMN date TEXT;");
        } catch (Exception ignored) {}
        ensureGroupColumns(db);
        ensureActivityTable(db);
        ensureChatAndInviteTables(db);
        ensurePerformanceIndexes(db);
    }

    public void ensureGroupColumns(SQLiteDatabase db) {
        if (sGroupColsEnsured) return;
        try {
            if (db.isReadOnly()) return;
            db.execSQL("ALTER TABLE groups ADD COLUMN updated_hlc TEXT;");
            sGroupColsEnsured = true;
        } catch (Exception ignored) {
            sGroupColsEnsured = true;
        }
    }

    public void ensureActivityTable(SQLiteDatabase db) {
        if (sActivityTableEnsured) return;
        try {
            if (db.isReadOnly()) return;
            db.execSQL("CREATE TABLE IF NOT EXISTS activity_log (" +
                    "id TEXT PRIMARY KEY, " +
                    "group_id TEXT NOT NULL, " +
                    "type TEXT NOT NULL, " +
                    "icon TEXT, " +
                    "title TEXT NOT NULL, " +
                    "subtitle TEXT NOT NULL, " +
                    "amount TEXT, " +
                    "raw_amount REAL, " +
                    "timestamp TEXT NOT NULL, " +
                    "date TEXT);");
            sActivityTableEnsured = true;
        } catch (Exception ignored) {}
    }

    public void logActivity(String groupId, String type, String icon, String title, String subtitle, String amountStr, double rawAmount, String timestamp, String date) {
        try {
            SQLiteDatabase db = getWritableDatabase();
            ensureActivityTable(db);
            ContentValues cv = new ContentValues();
            cv.put("id", "act_" + UUID.randomUUID().toString());
            cv.put("group_id", groupId != null ? groupId : "");
            cv.put("type", type != null ? type : "EXPENSE_ADDED");
            cv.put("icon", icon != null ? icon : "📜");
            cv.put("title", title != null ? title : "");
            cv.put("subtitle", subtitle != null ? subtitle : "");
            cv.put("amount", amountStr);
            cv.put("raw_amount", rawAmount);
            cv.put("timestamp", timestamp != null ? timestamp : nowIso());
            cv.put("date", date != null ? date : todayDate());
            db.insert("activity_log", null, cv);
        } catch (Exception ignored) {}
    }

    public String getMemberName(String memberId) {
        if (memberId == null) return "Someone";
        SQLiteDatabase db = getReadableDatabase();
        String name = "Someone";
        try (Cursor c = db.rawQuery("SELECT name FROM members WHERE id = ?", new String[]{memberId})) {
            if (c.moveToFirst()) {
                return c.getString(0);
            }
        } catch (Exception ignored) {}
        try (Cursor rc = db.rawQuery("SELECT name FROM member_removals WHERE member_id = ? LIMIT 1", new String[]{memberId})) {
            if (rc.moveToFirst()) {
                String n = rc.getString(0);
                if (n != null && !n.trim().isEmpty()) return n.trim() + " (left)";
            }
        } catch (Exception ignored) {}
        return name;
    }

    public String formatPayerNames(String paidBy) {
        return formatPayerNamesFromMap(paidBy, null);
    }

    private String formatPayerNamesFromMap(String paidBy, Map<String, String> memberMap) {
        if (paidBy == null || paidBy.isEmpty()) return "Someone";
        if (paidBy.startsWith("[")) {
            try {
                JSONArray arr = new JSONArray(paidBy);
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject p = arr.getJSONObject(i);
                    String mId = p.getString("memberId");
                    double amt = p.optDouble("amount", 0.0);
                    String name = (memberMap != null && memberMap.containsKey(mId)) ? memberMap.get(mId) : getMemberName(mId);
                    if (sb.length() > 0) sb.append(", ");
                    sb.append(name).append(" (₹").append(String.format(Locale.US, "%.2f", amt)).append(")");
                }
                return sb.toString();
            } catch (Exception ignored) {}
        }
        return (memberMap != null && memberMap.containsKey(paidBy)) ? memberMap.get(paidBy) : getMemberName(paidBy);
    }

    public static String getDirectChatId(String dev1, String dev2) {
        if (dev1 == null) dev1 = "";
        if (dev2 == null) dev2 = "";
        return dev1.compareTo(dev2) < 0 ? "dm_" + dev1 + "_" + dev2 : "dm_" + dev2 + "_" + dev1;
    }

    public String getGroupName(String groupId) {
        if (groupId == null) return "Unknown Group";
        if (groupId.startsWith("dm_")) return "Direct Chat";
        SQLiteDatabase db = getReadableDatabase();
        String name = "Unknown Group";
        try (Cursor c = db.rawQuery("SELECT name FROM groups WHERE id = ?", new String[]{groupId})) {
            if (c.moveToFirst()) {
                name = c.getString(0);
            }
        } catch (Exception ignored) {}
        return name;
    }

    public String getCategoryIcon(String cat) {
        if (cat == null) return "🧾";
        if ("Swiggy / Zomato".equalsIgnoreCase(cat)) return "🛵";
        if ("Zepto / Blinkit".equalsIgnoreCase(cat)) return "⚡";
        if ("Groceries".equalsIgnoreCase(cat)) return "🛒";
        if ("Dining out".equalsIgnoreCase(cat)) return "🍽️";
        if ("Drinks / Chai".equalsIgnoreCase(cat) || "Drinks / Coffee".equalsIgnoreCase(cat)) return "☕";
        if ("Rent".equalsIgnoreCase(cat)) return "🏠";
        if ("Bills".equalsIgnoreCase(cat) || "Utilities".equalsIgnoreCase(cat)) return "💡";
        if ("Electricity".equalsIgnoreCase(cat)) return "⚡";
        if ("Water".equalsIgnoreCase(cat)) return "💧";
        if ("Gas".equalsIgnoreCase(cat)) return "🔥";
        if ("Wi-Fi".equalsIgnoreCase(cat) || "Internet / Wi-Fi".equalsIgnoreCase(cat)) return "📶";
        if ("Maid / Cook".equalsIgnoreCase(cat)) return "👩‍🍳";
        if ("Household".equalsIgnoreCase(cat) || "Household supplies".equalsIgnoreCase(cat)) return "🧻";
        if ("Cleaning".equalsIgnoreCase(cat)) return "🧹";
        if ("Maintenance / Repair".equalsIgnoreCase(cat)) return "🔧";
        if ("Subscriptions".equalsIgnoreCase(cat)) return "📱";
        if ("Cab / Auto".equalsIgnoreCase(cat) || "Transportation".equalsIgnoreCase(cat)) return "🚕";
        if ("Fuel".equalsIgnoreCase(cat)) return "⛽";
        if ("Stay / Hotel".equalsIgnoreCase(cat) || "Hotel / Stay".equalsIgnoreCase(cat)) return "🏨";
        if ("Travel".equalsIgnoreCase(cat) || "Flights / Train".equalsIgnoreCase(cat)) return "✈️";
        if ("Shopping".equalsIgnoreCase(cat)) return "🛍️";
        if ("Entertainment".equalsIgnoreCase(cat)) return "🎬";
        if ("Medical".equalsIgnoreCase(cat)) return "🏥";
        if ("Gifts".equalsIgnoreCase(cat)) return "🎁";
        if ("Payment".equalsIgnoreCase(cat)) return "🤝";
        return "🧾";
    }

    private String parseHlcTimestamp(String hlc) {
        if (hlc == null || hlc.isEmpty()) return nowIso();
        try {
            String[] parts = hlc.split("-");
            long ms = Long.parseLong(parts[0]);
            if (ms > 0) {
                return TL_ISO_SDF.get().format(new Date(ms));
            }
        } catch (Exception ignored) {}
        return nowIso();
    }

    private String nowIso() {
        return TL_ISO_SDF.get().format(new Date());
    }

    private String todayDate() {
        return TL_DATE_SDF.get().format(new Date());
    }

    // --- Groups ---

    public JSONObject createGroup(String name, String deviceId, String memberName) {
        SQLiteDatabase db = getWritableDatabase();
        ensureGroupColumns(db);
        String groupId = UUID.randomUUID().toString();
        String now = nowIso();
        String hlc = String.format(Locale.US, "%015d-0000-%s", System.currentTimeMillis(), (deviceId != null ? deviceId : "0000"));

        ContentValues cv = new ContentValues();
        cv.put("id", groupId);
        cv.put("name", name);
        cv.put("created_by", deviceId);
        cv.put("created_at", now);
        cv.put("updated_hlc", hlc);
        db.insert("groups", null, cv);

        addMember(groupId, memberName, deviceId);
        noteLocalMutation();

        try {
            JSONObject obj = new JSONObject();
            obj.put("id", groupId);
            obj.put("name", name);
            obj.put("created_by", deviceId);
            obj.put("created_at", now);
            obj.put("updated_hlc", hlc);
            return obj;
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    public JSONObject createGroupWithMembers(String name, String deviceId, String memberName, JSONArray initialMembers) {
        JSONObject obj = createGroup(name, deviceId, memberName);
        if (initialMembers != null) {
            String groupId = obj.optString("id");
            for (int i = 0; i < initialMembers.length(); i++) {
                try {
                    JSONObject m = initialMembers.getJSONObject(i);
                    String mName = m.getString("name");
                    String mDevId = m.optString("deviceId", "").trim();
                    addMember(groupId, mName, mDevId.isEmpty() ? null : mDevId);
                } catch (Exception ignored) {}
            }
        }
        return obj;
    }

    public void addMember(String groupId, String name, String deviceId) {
        upsertMember(UUID.randomUUID().toString(), groupId, name, deviceId, nowIso());
    }

    public void upsertMember(String id, String groupId, String name, String deviceId, String joinedAt) {
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        String trimmedName = (name != null && !name.trim().isEmpty()) ? name.trim() : "Unknown";
        String devId = (deviceId != null && !deviceId.trim().isEmpty()) ? deviceId.trim() : "dev_" + UUID.randomUUID().toString().substring(0, 8);
        String jAt = joinedAt != null ? joinedAt : nowIso();

        if (isMemberRemoved(groupId, id, devId)) {
            return;
        }

        Cursor c = db.rawQuery("SELECT id FROM members WHERE group_id = ? AND device_id = ?",
                new String[]{groupId, devId});
        if (c.moveToFirst()) {
            String existingId = c.getString(0);
            c.close();
            ContentValues cv = new ContentValues();
            cv.put("name", trimmedName);
            db.update("members", cv, "id = ?", new String[]{existingId});
            return;
        }
        c.close();

        ContentValues cv = new ContentValues();
        cv.put("id", id != null ? id : UUID.randomUUID().toString());
        cv.put("group_id", groupId);
        cv.put("name", trimmedName);
        cv.put("device_id", devId);
        cv.put("joined_at", jAt);
        db.insertWithOnConflict("members", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
    }

    public boolean isMemberRemoved(String groupId, String memberId, String deviceId) {
        if (groupId == null || groupId.isEmpty()) return false;
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        if (memberId != null && !memberId.isEmpty()) {
            try (Cursor c = db.rawQuery("SELECT 1 FROM member_removals WHERE group_id = ? AND member_id = ? LIMIT 1", new String[]{groupId, memberId})) {
                if (c.moveToFirst()) return true;
            } catch (Exception ignored) {}
        }
        if (deviceId != null && !deviceId.isEmpty()) {
            try (Cursor c = db.rawQuery("SELECT 1 FROM member_removals WHERE group_id = ? AND device_id = ? LIMIT 1", new String[]{groupId, deviceId})) {
                if (c.moveToFirst()) return true;
            } catch (Exception ignored) {}
        }
        return false;
    }

    public void clearMemberRemoval(String groupId, String deviceId) {
        if (groupId == null || groupId.isEmpty() || deviceId == null || deviceId.isEmpty()) return;
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        try {
            db.delete("member_removals", "group_id = ? AND device_id = ?", new String[]{groupId, deviceId});
        } catch (Exception ignored) {}
    }

    public JSONArray listFormerMembers(String groupId) {
        JSONArray arr = new JSONArray();
        if (groupId == null || groupId.isEmpty()) return arr;
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        try (Cursor c = db.rawQuery(
                "SELECT id, group_id, member_id, device_id, name, removed_by, removed_at FROM member_removals WHERE group_id = ? ORDER BY removed_at DESC",
                new String[]{groupId})) {
            while (c.moveToNext()) {
                JSONObject o = new JSONObject();
                o.put("id", c.getString(0));
                o.put("group_id", c.getString(1));
                o.put("member_id", c.getString(2));
                o.put("device_id", c.getString(3));
                o.put("name", c.getString(4));
                o.put("removed_by", c.getString(5));
                o.put("removed_at", c.getString(6));
                arr.put(o);
            }
        } catch (Exception ignored) {}
        return arr;
    }

    private JSONObject recordMemberRemoval(String groupId, String memberId, String deviceId, String name, String removedBy, String removedAt) {
        JSONObject o = new JSONObject();
        try {
            SQLiteDatabase db = getWritableDatabase();
            ensureChatAndInviteTables(db);
            String ts = (removedAt != null && !removedAt.isEmpty()) ? removedAt : nowIso();
            String safeMem = memberId != null ? memberId : "";
            String safeDev = deviceId != null ? deviceId : "";
            String safeName = (name != null && !name.trim().isEmpty()) ? name.trim() : "Member";
            String safeBy = removedBy != null ? removedBy : "";
            String remId = "rem_" + groupId + "_" + (!safeMem.isEmpty() ? safeMem : safeDev);

            ContentValues cv = new ContentValues();
            cv.put("id", remId);
            cv.put("group_id", groupId);
            cv.put("member_id", safeMem);
            cv.put("device_id", safeDev);
            cv.put("name", safeName);
            cv.put("removed_by", safeBy);
            cv.put("removed_at", ts);
            db.insertWithOnConflict("member_removals", null, cv, SQLiteDatabase.CONFLICT_REPLACE);

            o.put("id", remId);
            o.put("group_id", groupId);
            o.put("member_id", safeMem);
            o.put("device_id", safeDev);
            o.put("name", safeName);
            o.put("removed_by", safeBy);
            o.put("removed_at", ts);
        } catch (Exception ignored) {}
        return o;
    }

    public JSONObject removeMemberFromGroup(String groupId, String targetMemberId, String actorDeviceId) {
        JSONObject out = new JSONObject();
        try {
            if (groupId == null || groupId.isEmpty() || targetMemberId == null || targetMemberId.isEmpty()) {
                out.put("success", false);
                out.put("error", "Missing group or member ID");
                return out;
            }
            JSONObject group = getGroup(groupId);
            if (group == null) {
                out.put("success", false);
                out.put("error", "Group not found");
                return out;
            }
            SQLiteDatabase db = getWritableDatabase();
            ensureChatAndInviteTables(db);
            String memName = null;
            String memDevId = null;
            try (Cursor c = db.rawQuery("SELECT name, device_id FROM members WHERE id = ? AND group_id = ?", new String[]{targetMemberId, groupId})) {
                if (c.moveToFirst()) {
                    memName = c.getString(0);
                    memDevId = c.getString(1);
                }
            }
            if (memDevId == null) {
                out.put("success", false);
                out.put("error", "Member not found");
                return out;
            }

            String createdBy = group.optString("created_by", "");
            boolean isSelfLeave = actorDeviceId != null && !actorDeviceId.isEmpty() && actorDeviceId.equals(memDevId);
            boolean isOwner = actorDeviceId != null && !actorDeviceId.isEmpty() && !createdBy.isEmpty() && createdBy.equals(actorDeviceId);
            if (!isSelfLeave && !isOwner) {
                out.put("success", false);
                out.put("error", "Only the group owner can remove other members");
                return out;
            }

            String removedAt = nowIso();
            JSONObject removal = recordMemberRemoval(groupId, targetMemberId, memDevId, memName, actorDeviceId, removedAt);
            db.delete("members", "id = ? AND group_id = ?", new String[]{targetMemberId, groupId});
            noteLocalMutation();

            String actType = isSelfLeave ? "MEMBER_LEFT" : "MEMBER_REMOVED";
            String actTitle = isSelfLeave ? (memName + " left the group") : (memName + " was removed");
            logActivity(groupId, actType, "🚪", actTitle, "from \"" + group.optString("name", "Group") + "\"", null, 0, removedAt, todayDate());

            out.put("success", true);
            out.put("groupId", groupId);
            out.put("memberId", targetMemberId);
            out.put("deviceId", memDevId);
            out.put("name", memName);
            out.put("removedBy", actorDeviceId != null ? actorDeviceId : "");
            out.put("removedAt", removedAt);
            out.put("selfLeft", isSelfLeave);
            out.put("removal", removal);
        } catch (Exception e) {
            try {
                out.put("success", false);
                out.put("error", e.getMessage() != null ? e.getMessage() : "Error removing member");
            } catch (Exception ignored) {}
        }
        return out;
    }

    public boolean applyRemoteMemberRemoval(String groupId, String memberId, String deviceId, String name, String removedBy, String removedAt, String myDeviceId) {
        if (groupId == null || groupId.isEmpty()) return false;
        if ((memberId == null || memberId.isEmpty()) && (deviceId == null || deviceId.isEmpty())) return false;
        JSONObject group = getGroup(groupId);
        if (group == null) return false;

        String createdBy = group.optString("created_by", "");
        boolean isSelfLeave = removedBy != null && !removedBy.isEmpty() && removedBy.equals(deviceId);
        boolean isOwnerAction = removedBy != null && !removedBy.isEmpty() && !createdBy.isEmpty() && removedBy.equals(createdBy);
        if (!isSelfLeave && !isOwnerAction) return false;

        if (myDeviceId != null && !myDeviceId.isEmpty() && myDeviceId.equals(deviceId)) {
            markGroupLeftLocally(groupId, group.optString("name", "Group"));
            return true;
        }

        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        String foundId = null;
        String foundName = null;
        String foundDev = null;
        if (memberId != null && !memberId.isEmpty()) {
            try (Cursor c = db.rawQuery("SELECT id, name, device_id FROM members WHERE id = ? AND group_id = ?", new String[]{memberId, groupId})) {
                if (c.moveToFirst()) {
                    foundId = c.getString(0);
                    foundName = c.getString(1);
                    foundDev = c.getString(2);
                }
            }
        } else {
            try (Cursor c = db.rawQuery("SELECT id, name, device_id FROM members WHERE group_id = ? AND device_id = ?", new String[]{groupId, deviceId})) {
                if (c.moveToFirst()) {
                    foundId = c.getString(0);
                    foundName = c.getString(1);
                    foundDev = c.getString(2);
                }
            }
        }
        if (foundId == null && isMemberRemoved(groupId, memberId, deviceId)) {
            return false;
        }

        String finalMemId = foundId != null ? foundId : (memberId != null ? memberId : "");
        String finalDevId = foundDev != null ? foundDev : (deviceId != null ? deviceId : "");
        String finalName = foundName != null ? foundName : ((name != null && !name.isEmpty()) ? name : "Member");
        String ts = (removedAt != null && !removedAt.isEmpty()) ? removedAt : nowIso();

        recordMemberRemoval(groupId, finalMemId, finalDevId, finalName, removedBy, ts);
        if (foundId != null) {
            db.delete("members", "id = ? AND group_id = ?", new String[]{foundId, groupId});
        } else if (!finalDevId.isEmpty()) {
            db.delete("members", "group_id = ? AND device_id = ?", new String[]{groupId, finalDevId});
        }
        String actType = isSelfLeave ? "MEMBER_LEFT" : "MEMBER_REMOVED";
        String actTitle = isSelfLeave ? (finalName + " left the group") : (finalName + " was removed");
        logActivity(groupId, actType, "🚪", actTitle, "from \"" + group.optString("name", "Group") + "\"", null, 0, ts, todayDate());
        noteLocalMutation();
        return true;
    }

    public void markGroupLeftLocally(String groupId, String groupName) {
        if (groupId == null || groupId.trim().isEmpty()) return;
        String gName = (groupName != null && !groupName.trim().isEmpty()) ? groupName.trim() : getGroupName(groupId);
        deleteGroup(groupId, true);
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        try {
            ContentValues cv = new ContentValues();
            cv.put("group_id", groupId);
            cv.put("group_name", gName);
            cv.put("inviter_name", "");
            cv.put("inviter_device_id", "");
            cv.put("received_at", nowIso());
            cv.put("status", "LEFT");
            db.insertWithOnConflict("group_invites", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
        } catch (Exception ignored) {}
        logActivity("", "GROUP_LEFT", "🚪", "Left group", "You left \"" + gName + "\"", null, 0, nowIso(), todayDate());
        noteLocalMutation();
    }

    public JSONObject leaveGroup(String groupId, String myDeviceId) {
        JSONObject out = new JSONObject();
        try {
            if (groupId == null || groupId.trim().isEmpty()) {
                out.put("success", false);
                out.put("error", "Missing group ID");
                return out;
            }
            JSONObject group = getGroup(groupId);
            if (group == null) {
                out.put("success", false);
                out.put("error", "Group not found");
                return out;
            }
            String gName = group.optString("name", "Group");
            String memberId = "";
            String memberName = "Member";
            SQLiteDatabase db = getReadableDatabase();
            if (myDeviceId != null && !myDeviceId.isEmpty()) {
                try (Cursor c = db.rawQuery("SELECT id, name FROM members WHERE group_id = ? AND device_id = ?", new String[]{groupId, myDeviceId})) {
                    if (c.moveToFirst()) {
                        memberId = c.getString(0);
                        memberName = c.getString(1);
                    }
                } catch (Exception ignored) {}
            }
            String removedAt = nowIso();
            JSONObject removal = new JSONObject();
            removal.put("id", "rem_" + groupId + "_" + (!memberId.isEmpty() ? memberId : myDeviceId));
            removal.put("group_id", groupId);
            removal.put("member_id", memberId);
            removal.put("device_id", myDeviceId != null ? myDeviceId : "");
            removal.put("name", memberName);
            removal.put("removed_by", myDeviceId != null ? myDeviceId : "");
            removal.put("removed_at", removedAt);

            markGroupLeftLocally(groupId, gName);

            out.put("success", true);
            out.put("groupId", groupId);
            out.put("groupName", gName);
            out.put("memberId", memberId);
            out.put("deviceId", myDeviceId != null ? myDeviceId : "");
            out.put("name", memberName);
            out.put("removedBy", myDeviceId != null ? myDeviceId : "");
            out.put("removedAt", removedAt);
            out.put("selfLeft", true);
            out.put("removal", removal);
        } catch (Exception e) {
            try {
                out.put("success", false);
                out.put("error", e.getMessage() != null ? e.getMessage() : "Error leaving group");
            } catch (Exception ignored) {}
        }
        return out;
    }

    public void updateMemberNameForDevice(String deviceId, String newName) {
        if (deviceId == null || newName == null || newName.trim().isEmpty()) return;
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("name", newName.trim());
        db.update("members", cv, "device_id = ?", new String[]{deviceId});
    }

    public JSONObject claimMemberSlot(HlcClock clock, String groupId, String targetMemberId, String myDeviceId, String myName) {
        JSONObject result = new JSONObject();
        if (groupId == null || targetMemberId == null || myDeviceId == null) {
            try { result.put("success", false); } catch (Exception ignored) {}
            return result;
        }
        SQLiteDatabase db = getWritableDatabase();
        String trimmedName = (myName != null && !myName.trim().isEmpty()) ? myName.trim() : "Me";
        String oldSelfId = null;

        db.beginTransaction();
        try {
            // Find if myDeviceId already has a different member row in this group
            try (Cursor c = db.rawQuery("SELECT id FROM members WHERE group_id = ? AND device_id = ?",
                    new String[]{groupId, myDeviceId})) {
                if (c.moveToFirst()) {
                    oldSelfId = c.getString(0);
                }
            }

            if (oldSelfId != null && !oldSelfId.equals(targetMemberId)) {
                // Migrate any expenses pointing to oldSelfId over to targetMemberId before removing oldSelfId
                try (Cursor eCur = db.rawQuery("SELECT id, paid_by, split_between FROM expenses WHERE group_id = ?", new String[]{groupId})) {
                    while (eCur.moveToNext()) {
                        String expId = eCur.getString(0);
                        String paidBy = eCur.getString(1);
                        String splitStr = eCur.getString(2);
                        boolean changed = false;

                        if (paidBy != null && paidBy.equals(oldSelfId)) {
                            paidBy = targetMemberId;
                            changed = true;
                        } else if (paidBy != null && paidBy.contains(oldSelfId)) {
                            paidBy = paidBy.replace("\"" + oldSelfId + "\"", "\"" + targetMemberId + "\"");
                            changed = true;
                        }

                        if (splitStr != null && splitStr.contains(oldSelfId)) {
                            splitStr = splitStr.replace("\"" + oldSelfId + "\"", "\"" + targetMemberId + "\"");
                            changed = true;
                        }

                        if (changed) {
                            ContentValues eCv = new ContentValues();
                            eCv.put("paid_by", paidBy);
                            eCv.put("split_between", splitStr);
                            if (clock != null) eCv.put("updated_hlc", clock.tick());
                            db.update("expenses", eCv, "id = ?", new String[]{expId});
                        }
                    }
                }
                db.delete("members", "id = ?", new String[]{oldSelfId});
            }

            ContentValues mCv = new ContentValues();
            mCv.put("device_id", myDeviceId);
            if (!trimmedName.isEmpty()) mCv.put("name", trimmedName);
            db.update("members", mCv, "id = ? AND group_id = ?", new String[]{targetMemberId, groupId});

            db.setTransactionSuccessful();
            result.put("success", true);
            result.put("claimedMemberId", targetMemberId);
            if (oldSelfId != null && !oldSelfId.equals(targetMemberId)) {
                result.put("removedMemberId", oldSelfId);
            }
        } catch (Exception e) {
            try {
                result.put("success", false);
                result.put("error", e.getMessage());
            } catch (Exception ignored) {}
        } finally {
            db.endTransaction();
        }
        return result;
    }

    public JSONObject getOrCreateMember(String groupId, String name, String deviceId) {
        SQLiteDatabase db = getWritableDatabase();
        Cursor c = db.rawQuery("SELECT * FROM members WHERE group_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?))",
                new String[]{groupId, name});
        JSONObject obj = null;
        try {
            if (c.moveToFirst()) {
                obj = new JSONObject();
                obj.put("id", c.getString(c.getColumnIndexOrThrow("id")));
                obj.put("group_id", c.getString(c.getColumnIndexOrThrow("group_id")));
                obj.put("name", c.getString(c.getColumnIndexOrThrow("name")));
                obj.put("device_id", c.getString(c.getColumnIndexOrThrow("device_id")));
            }
        } catch (Exception ignored) {
        } finally {
            c.close();
        }

        if (obj != null) return obj;

        String id = UUID.randomUUID().toString();
        String devId = deviceId != null ? deviceId : "dev_" + UUID.randomUUID().toString().substring(0, 8);
        ContentValues cv = new ContentValues();
        cv.put("id", id);
        cv.put("group_id", groupId);
        cv.put("name", name.trim());
        cv.put("device_id", devId);
        cv.put("joined_at", nowIso());
        db.insertWithOnConflict("members", null, cv, SQLiteDatabase.CONFLICT_IGNORE);

        try {
            obj = new JSONObject();
            obj.put("id", id);
            obj.put("group_id", groupId);
            obj.put("name", name.trim());
            obj.put("device_id", devId);
            return obj;
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    public void joinGroup(String groupId, String groupName, String deviceId, String yourName) {
        clearMemberRemoval(groupId, deviceId);
        SQLiteDatabase db = getWritableDatabase();
        Cursor c = db.rawQuery("SELECT id, name FROM groups WHERE id = ?", new String[]{groupId});
        boolean exists = c.moveToFirst();
        String currentName = exists ? c.getString(1) : null;
        c.close();

        String actualName = (groupName != null && !groupName.trim().isEmpty() && !groupName.trim().equalsIgnoreCase("(syncing...)"))
                ? groupName.trim() : (exists && currentName != null ? currentName : "(syncing...)");

        if (!exists) {
            ContentValues cv = new ContentValues();
            cv.put("id", groupId);
            cv.put("name", actualName);
            cv.put("created_by", deviceId);
            cv.put("created_at", nowIso());
            db.insert("groups", null, cv);
        } else if (currentName != null && currentName.trim().equalsIgnoreCase("(syncing...)") && !actualName.equalsIgnoreCase("(syncing...)")) {
            ContentValues cv = new ContentValues();
            cv.put("name", actualName);
            db.update("groups", cv, "id = ?", new String[]{groupId});
        }
        addMember(groupId, yourName, deviceId);
    }

    public void joinGroupStub(String groupId, String deviceId, String yourName) {
        joinGroup(groupId, "", deviceId, yourName);
    }

    public JSONObject renameGroup(HlcClock clock, String groupId, String newName) {
        if (groupId == null || newName == null || newName.trim().isEmpty()) return new JSONObject();
        String trimmedName = newName.trim();
        String hlc = clock != null ? clock.tick() : String.format(Locale.US, "%015d-0000-0000", System.currentTimeMillis());
        SQLiteDatabase db = getWritableDatabase();
        ensureGroupColumns(db);

        String oldName = getGroupName(groupId);
        ContentValues cv = new ContentValues();
        cv.put("name", trimmedName);
        cv.put("updated_hlc", hlc);
        db.update("groups", cv, "id = ?", new String[]{groupId});
        noteLocalMutation();

        logActivity(groupId, "GROUP_RENAMED", "✏️", "Group renamed", "Renamed from \"" + oldName + "\" to \"" + trimmedName + "\"", null, 0, nowIso(), todayDate());

        JSONObject obj = new JSONObject();
        try {
            obj.put("id", groupId);
            obj.put("name", trimmedName);
            obj.put("updated_hlc", hlc);
            obj.put("success", true);
        } catch (Exception ignored) {}
        return obj;
    }

    public String getGroupUpdatedHlc(String groupId) {
        if (groupId == null) return "000000000000000-0000-0000";
        SQLiteDatabase db = getReadableDatabase();
        ensureGroupColumns(db);
        try (Cursor c = db.rawQuery("SELECT updated_hlc FROM groups WHERE id = ?", new String[]{groupId})) {
            if (c.moveToFirst()) {
                String hlc = c.getString(0);
                if (hlc != null && !hlc.isEmpty()) return hlc;
            }
        } catch (Exception ignored) {}
        return "000000000000000-0000-0000";
    }

    public void updateGroupInfo(String groupId, String name, String createdBy, String createdAt) {
        upsertGroupInfo(groupId, name, createdBy, createdAt, null);
    }

    public void upsertGroupInfo(String groupId, String name, String createdBy, String createdAt) {
        upsertGroupInfo(groupId, name, createdBy, createdAt, null);
    }

    public void upsertGroupInfo(String groupId, String name, String createdBy, String createdAt, String updatedHlc) {
        if (groupId == null || groupId.trim().isEmpty()) return;
        SQLiteDatabase db = getWritableDatabase();
        ensureGroupColumns(db);
        Cursor c = db.rawQuery("SELECT name, created_by, created_at, updated_hlc FROM groups WHERE id = ?", new String[]{groupId});
        boolean exists = c.moveToFirst();
        String currentName = exists ? c.getString(0) : null;
        String currentCreatedBy = exists ? c.getString(1) : null;
        String currentCreatedAt = exists ? c.getString(2) : null;
        String currentHlc = exists ? c.getString(3) : null;
        c.close();

        boolean isIncomingValid = name != null && !name.trim().isEmpty() && !name.trim().equalsIgnoreCase("(syncing...)");
        boolean isCurrentValid = exists && currentName != null && !currentName.trim().isEmpty() && !currentName.trim().equalsIgnoreCase("(syncing...)");

        String finalName;
        String safeIncomingHlc = updatedHlc != null ? updatedHlc.trim() : "";
        String safeCurrentHlc = currentHlc != null ? currentHlc.trim() : "";
        String finalHlc;
        if (!safeIncomingHlc.isEmpty() && !safeCurrentHlc.isEmpty()) {
            finalHlc = HlcClock.compare(safeIncomingHlc, safeCurrentHlc) > 0 ? safeIncomingHlc : safeCurrentHlc;
        } else if (!safeIncomingHlc.isEmpty()) {
            finalHlc = safeIncomingHlc;
        } else {
            finalHlc = safeCurrentHlc;
        }

        if (isIncomingValid && !isCurrentValid) {
            finalName = name.trim();
        } else if (!isIncomingValid && isCurrentValid) {
            finalName = currentName.trim();
        } else if (isIncomingValid && isCurrentValid) {
            if (!safeIncomingHlc.isEmpty() && !safeCurrentHlc.isEmpty()) {
                if (HlcClock.compare(safeIncomingHlc, safeCurrentHlc) > 0) {
                    finalName = name.trim();
                } else {
                    finalName = currentName.trim();
                }
            } else {
                finalName = name.trim();
            }
        } else {
            finalName = "(syncing...)";
        }

        String finalCreatedBy = (createdBy != null && !createdBy.isEmpty()) ? createdBy : (currentCreatedBy != null ? currentCreatedBy : "");
        String finalCreatedAt = (createdAt != null && !createdAt.isEmpty()) ? createdAt : (currentCreatedAt != null ? currentCreatedAt : nowIso());

        ContentValues cv = new ContentValues();
        cv.put("id", groupId);
        cv.put("name", finalName);
        cv.put("created_by", finalCreatedBy);
        cv.put("created_at", finalCreatedAt);
        cv.put("updated_hlc", finalHlc);
        if (exists) {
            db.update("groups", cv, "id = ?", new String[]{groupId});
        } else {
            db.insert("groups", null, cv);
        }
    }

    public void deleteGroup(String groupId) {
        deleteGroup(groupId, false);
    }

    public void deleteGroup(String groupId, boolean skipActivityLog) {
        if (groupId == null || groupId.trim().isEmpty()) return;
        SQLiteDatabase db = getWritableDatabase();
        String groupName = getGroupName(groupId);
        db.delete("expenses", "group_id = ?", new String[]{groupId});
        db.delete("members", "group_id = ?", new String[]{groupId});
        try { db.delete("member_removals", "group_id = ?", new String[]{groupId}); } catch (Exception ignored) {}
        db.delete("sync_state", "group_id = ?", new String[]{groupId});
        db.delete("activity_log", "group_id = ?", new String[]{groupId});
        try { db.delete("messages", "group_id = ?", new String[]{groupId}); } catch (Exception ignored) {}
        try { db.delete("group_invites", "group_id = ?", new String[]{groupId}); } catch (Exception ignored) {}
        try { db.delete("chat_clear_state", "group_id = ?", new String[]{groupId}); } catch (Exception ignored) {}
        try { db.delete("chat_retention", "group_id = ?", new String[]{groupId}); } catch (Exception ignored) {}
        try { db.delete("group_archives", "group_id = ?", new String[]{groupId}); } catch (Exception ignored) {}
        try { db.delete("group_meta", "group_id = ?", new String[]{groupId}); } catch (Exception ignored) {}
        try { db.delete("recurring_expenses", "group_id = ?", new String[]{groupId}); } catch (Exception ignored) {}
        db.delete("groups", "id = ?", new String[]{groupId});
        if (!skipActivityLog) {
            logActivity("", "GROUP_DELETED", "🗑️", "Group deleted", "\"" + groupName + "\" and all its data were deleted", null, 0, nowIso(), todayDate());
        }
    }

    public Set<String> getArchivedGroupIds(SQLiteDatabase db) {
        ensureChatAndInviteTables(db);
        Set<String> archived = new HashSet<>();
        try (Cursor c = db.rawQuery("SELECT group_id FROM group_archives", null)) {
            while (c.moveToNext()) {
                archived.add(c.getString(0));
            }
        } catch (Exception ignored) {}
        return archived;
    }

    public void setGroupArchived(String groupId, boolean archived) {
        if (groupId == null || groupId.trim().isEmpty()) return;
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        if (archived) {
            ContentValues cv = new ContentValues();
            cv.put("group_id", groupId);
            cv.put("archived_at", nowIso());
            db.insertWithOnConflict("group_archives", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
        } else {
            db.delete("group_archives", "group_id = ?", new String[]{groupId});
        }
    }

    private String sanitizeGroupType(String raw) {
        if (raw == null) return "other";
        String t = raw.trim().toLowerCase(Locale.US);
        if ("trip".equals(t) || "home".equals(t) || "couple".equals(t) || "other".equals(t)) {
            return t;
        }
        return "other";
    }

    public void setGroupMeta(String groupId, String groupType, String icon, String tripStart, String tripEnd) {
        setGroupMetaInternal(null, groupId, groupType, icon, tripStart, tripEnd, true);
    }

    public void setGroupMeta(HlcClock clock, String groupId, String groupType, String icon, String tripStart, String tripEnd) {
        setGroupMetaInternal(clock, groupId, groupType, icon, tripStart, tripEnd, true);
    }

    public boolean hasGroupMetaRow(String groupId) {
        if (groupId == null || groupId.trim().isEmpty()) return false;
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        try (Cursor c = db.rawQuery("SELECT 1 FROM group_meta WHERE group_id = ? LIMIT 1", new String[]{groupId.trim()})) {
            return c.moveToFirst();
        } catch (Exception ignored) {}
        return false;
    }

    public boolean upsertGroupMetaFromRemote(String groupId, String groupType, String icon, String tripStart, String tripEnd) {
        return upsertGroupMetaFromRemote(groupId, groupType, icon, tripStart, tripEnd, "", null);
    }

    public boolean upsertGroupMetaFromRemote(String groupId, String groupType, String icon, String tripStart, String tripEnd, String remoteUpdatedHlc, String localUpdatedHlcBeforeUpdate) {
        if (groupId == null || groupId.trim().isEmpty()) return false;
        String gid = groupId.trim();
        String cleanType = sanitizeGroupType(groupType);
        String cleanIcon = (icon != null && !"null".equalsIgnoreCase(icon.trim())) ? icon.trim() : "";
        if (cleanIcon.length() > 16) cleanIcon = cleanIcon.substring(0, 16);
        String cleanStart = ("trip".equals(cleanType) && tripStart != null && !"null".equalsIgnoreCase(tripStart.trim())) ? tripStart.trim() : "";
        String cleanEnd = ("trip".equals(cleanType) && tripEnd != null && !"null".equalsIgnoreCase(tripEnd.trim())) ? tripEnd.trim() : "";

        String safeRemoteHlc = remoteUpdatedHlc != null ? remoteUpdatedHlc.trim() : "";
        String safeLocalHlc = localUpdatedHlcBeforeUpdate != null ? localUpdatedHlcBeforeUpdate.trim() : getGroupUpdatedHlc(gid);
        boolean remoteIsNewer = !safeRemoteHlc.isEmpty() && (safeLocalHlc.isEmpty() || HlcClock.compare(safeRemoteHlc, safeLocalHlc) > 0);
        boolean remoteHasCustomMeta = !"other".equals(cleanType) || !cleanIcon.isEmpty() || !cleanStart.isEmpty() || !cleanEnd.isEmpty();
        boolean hasLocalRow = hasGroupMetaRow(gid);

        // Last-write-wins protection: never let stale/default remote rows overwrite newer local edits.
        if (!remoteIsNewer) {
            if (hasLocalRow || !remoteHasCustomMeta) {
                return false;
            }
        }

        JSONObject cur = getGroupMeta(gid);
        boolean changed = !hasLocalRow
                || !cleanType.equals(cur.optString("group_type", "other"))
                || !cleanIcon.equals(cur.optString("icon", ""))
                || !cleanStart.equals(cur.optString("trip_start", ""))
                || !cleanEnd.equals(cur.optString("trip_end", ""));
        if (changed) {
            setGroupMetaInternal(null, gid, cleanType, cleanIcon, cleanStart, cleanEnd, false);
        }
        return changed;
    }

    private void setGroupMetaInternal(HlcClock clock, String groupId, String groupType, String icon, String tripStart, String tripEnd, boolean isLocalChange) {
        if (groupId == null || groupId.trim().isEmpty()) return;
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        String cleanType = sanitizeGroupType(groupType);
        String cleanIcon = (icon != null && !"null".equalsIgnoreCase(icon.trim())) ? icon.trim() : "";
        if (cleanIcon.length() > 16) cleanIcon = cleanIcon.substring(0, 16);
        String cleanStart = ("trip".equals(cleanType) && tripStart != null && !"null".equalsIgnoreCase(tripStart.trim())) ? tripStart.trim() : "";
        String cleanEnd = ("trip".equals(cleanType) && tripEnd != null && !"null".equalsIgnoreCase(tripEnd.trim())) ? tripEnd.trim() : "";
        ContentValues cv = new ContentValues();
        cv.put("group_id", groupId.trim());
        cv.put("group_type", cleanType);
        cv.put("icon", cleanIcon);
        cv.put("trip_start", cleanStart);
        cv.put("trip_end", cleanEnd);
        cv.put("updated_at", nowIso());
        db.insertWithOnConflict("group_meta", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
        if (isLocalChange) {
            try {
                String nextHlc;
                if (clock != null) {
                    nextHlc = clock.tick();
                } else {
                    String curHlc = getGroupUpdatedHlc(groupId.trim());
                    long nowMs = System.currentTimeMillis();
                    nextHlc = String.format(Locale.US, "%015d-0000-meta", nowMs);
                    if (!curHlc.isEmpty() && HlcClock.compare(nextHlc, curHlc) <= 0) {
                        int dash = curHlc.indexOf('-');
                        if (dash > 0) {
                            long curMs = Long.parseLong(curHlc.substring(0, dash));
                            nextHlc = String.format(Locale.US, "%015d-0001-meta", Math.max(nowMs, curMs + 1));
                        }
                    }
                }
                ContentValues gcv = new ContentValues();
                gcv.put("updated_hlc", nextHlc);
                db.update("groups", gcv, "id = ?", new String[]{groupId.trim()});
            } catch (Exception ignored) {}
            noteLocalMutation();
        }
    }

    public int repairUnpaddedHlcCheckpoints(String zeroHlc) {
        int fixed = 0;
        SQLiteDatabase db = getWritableDatabase();
        try {
            // Reset any sync_state checkpoint whose numeric timestamp prefix is shorter than 15 digits
            List<String[]> badCheckpoints = new ArrayList<>();
            try (Cursor c = db.rawQuery("SELECT group_id, peer_device_id, last_seen_hlc FROM sync_state", null)) {
                while (c.moveToNext()) {
                    String hlc = c.getString(2);
                    if (hlc != null && hlc.contains("-")) {
                        int dash = hlc.indexOf('-');
                        if (dash > 0 && dash < 15) {
                            badCheckpoints.add(new String[]{c.getString(0), c.getString(1)});
                        }
                    }
                }
            }
            for (String[] pair : badCheckpoints) {
                updateCheckpoint(pair[0], pair[1], zeroHlc);
                fixed++;
            }
            // Pad any unpadded groups.updated_hlc so PostgREST string comparisons also order correctly
            List<String[]> badGroups = new ArrayList<>();
            try (Cursor gc = db.rawQuery("SELECT id, updated_hlc FROM groups", null)) {
                while (gc.moveToNext()) {
                    String hlc = gc.getString(1);
                    if (hlc != null && hlc.contains("-")) {
                        int dash = hlc.indexOf('-');
                        if (dash > 0 && dash < 15) {
                            String prefix = hlc.substring(0, dash);
                            if (prefix.matches("\\d+")) {
                                String padded = String.format(Locale.US, "%015d%s", Long.parseLong(prefix), hlc.substring(dash));
                                badGroups.add(new String[]{gc.getString(0), padded});
                            }
                        }
                    }
                }
            }
            for (String[] pair : badGroups) {
                ContentValues cv = new ContentValues();
                cv.put("updated_hlc", pair[1]);
                db.update("groups", cv, "id = ?", new String[]{pair[0]});
                fixed++;
            }
        } catch (Exception ignored) {}
        return fixed;
    }

    public JSONObject getGroupMeta(String groupId) {
        JSONObject meta = new JSONObject();
        try {
            meta.put("group_type", "other");
            meta.put("icon", "");
            meta.put("trip_start", "");
            meta.put("trip_end", "");
            if (groupId == null || groupId.trim().isEmpty()) return meta;
            SQLiteDatabase db = getReadableDatabase();
            ensureChatAndInviteTables(db);
            try (Cursor c = db.rawQuery(
                    "SELECT group_type, icon, trip_start, trip_end FROM group_meta WHERE group_id = ?",
                    new String[]{groupId.trim()})) {
                if (c.moveToFirst()) {
                    meta.put("group_type", sanitizeGroupType(c.getString(0)));
                    meta.put("icon", c.isNull(1) ? "" : c.getString(1));
                    meta.put("trip_start", c.isNull(2) ? "" : c.getString(2));
                    meta.put("trip_end", c.isNull(3) ? "" : c.getString(3));
                }
            }
        } catch (Exception ignored) {}
        return meta;
    }

    private Map<String, JSONObject> getAllGroupMetaMap(SQLiteDatabase db) {
        Map<String, JSONObject> map = new HashMap<>();
        ensureChatAndInviteTables(db);
        try (Cursor c = db.rawQuery("SELECT group_id, group_type, icon, trip_start, trip_end FROM group_meta", null)) {
            while (c.moveToNext()) {
                try {
                    JSONObject meta = new JSONObject();
                    String gid = c.getString(0);
                    meta.put("group_type", sanitizeGroupType(c.getString(1)));
                    meta.put("icon", c.isNull(2) ? "" : c.getString(2));
                    meta.put("trip_start", c.isNull(3) ? "" : c.getString(3));
                    meta.put("trip_end", c.isNull(4) ? "" : c.getString(4));
                    map.put(gid, meta);
                } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {}
        return map;
    }

    public JSONArray listGroupIdsAndMeta() {
        SQLiteDatabase db = getReadableDatabase();
        ensureGroupColumns(db);
        JSONArray arr = new JSONArray();
        try (Cursor c = db.rawQuery("SELECT id, name, created_by, created_at, updated_hlc FROM groups ORDER BY created_at DESC", null)) {
            while (c.moveToNext()) {
                JSONObject g = new JSONObject();
                g.put("id", c.getString(0));
                g.put("name", c.getString(1));
                g.put("created_by", c.getString(2));
                g.put("created_at", c.getString(3));
                g.put("updated_hlc", c.isNull(4) ? "" : c.getString(4));
                arr.put(g);
            }
        } catch (Exception ignored) {}
        return arr;
    }

    public JSONArray listGroups(String myDeviceId) {
        SQLiteDatabase db = getReadableDatabase();
        ensureGroupColumns(db);
        Set<String> archivedIds = getArchivedGroupIds(db);
        Map<String, JSONObject> metaByGroup = getAllGroupMetaMap(db);

        Map<String, JSONArray> membersByGroup = new HashMap<>();
        Map<String, Map<String, Double>> balancesByGroup = new HashMap<>();
        try (Cursor mc = db.rawQuery("SELECT id, group_id, name, device_id, joined_at FROM members ORDER BY joined_at ASC", null)) {
            while (mc.moveToNext()) {
                try {
                    String gid = mc.getString(1);
                    JSONObject m = new JSONObject();
                    String memId = mc.getString(0);
                    m.put("id", memId);
                    m.put("group_id", gid);
                    m.put("name", mc.getString(2));
                    m.put("device_id", mc.getString(3));
                    m.put("joined_at", mc.getString(4));
                    membersByGroup.computeIfAbsent(gid, k -> new JSONArray()).put(m);
                    balancesByGroup.computeIfAbsent(gid, k -> new HashMap<>()).put(memId, 0.0);
                } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {}

        Map<String, Integer> countByGroup = new HashMap<>();
        Map<String, Double> totalByGroup = new HashMap<>();
        try (Cursor ec = db.rawQuery("SELECT group_id, amount, paid_by, split_between FROM expenses WHERE deleted = 0", null)) {
            while (ec.moveToNext()) {
                try {
                    String gid = ec.getString(0);
                    double amt = ec.getDouble(1);
                    String paidBy = ec.getString(2);
                    String splitStr = ec.getString(3);
                    countByGroup.put(gid, countByGroup.getOrDefault(gid, 0) + 1);
                    totalByGroup.put(gid, totalByGroup.getOrDefault(gid, 0.0) + amt);

                    JSONObject lightweightExp = null;
                    if (!paidBy.startsWith("[") && !splitStr.contains("{")) {
                        // Fast path: single-payer equal split avoids JSONObject + 2 HashMaps per expense
                        String trimmedSplit = splitStr.trim();
                        if (trimmedSplit.startsWith("[") && trimmedSplit.endsWith("]")) {
                            String inner = trimmedSplit.substring(1, trimmedSplit.length() - 1).trim();
                            if (!inner.isEmpty()) {
                                String[] rawParts = inner.split(",");
                                int validCount = 0;
                                for (String raw : rawParts) {
                                    String memId = raw.trim();
                                    if (memId.startsWith("\"") && memId.endsWith("\"") && memId.length() >= 2) {
                                        memId = memId.substring(1, memId.length() - 1);
                                    }
                                    if (!memId.isEmpty()) validCount++;
                                }
                                if (validCount > 0) {
                                    Map<String, Double> grpBal = balancesByGroup.computeIfAbsent(gid, k -> new HashMap<>());
                                    grpBal.put(paidBy, grpBal.getOrDefault(paidBy, 0.0) + amt);
                                    double each = amt / validCount;
                                    for (String raw : rawParts) {
                                        String memId = raw.trim();
                                        if (memId.startsWith("\"") && memId.endsWith("\"") && memId.length() >= 2) {
                                            memId = memId.substring(1, memId.length() - 1);
                                        }
                                        if (!memId.isEmpty()) {
                                            grpBal.put(memId, grpBal.getOrDefault(memId, 0.0) - each);
                                        }
                                    }
                                    continue;
                                }
                            }
                        }
                    }

                    lightweightExp = new JSONObject();
                    lightweightExp.put("amount", amt);
                    lightweightExp.put("paid_by", paidBy);
                    lightweightExp.put("split_between", new JSONArray(splitStr));

                    Map<String, Double> paidMap = new HashMap<>();
                    Map<String, Double> shareMap = new HashMap<>();
                    if (populateExpenseMaps(lightweightExp, paidMap, shareMap)) {
                        Map<String, Double> grpBal = balancesByGroup.computeIfAbsent(gid, k -> new HashMap<>());
                        for (Map.Entry<String, Double> e : paidMap.entrySet()) {
                            grpBal.put(e.getKey(), grpBal.getOrDefault(e.getKey(), 0.0) + e.getValue());
                        }
                        for (Map.Entry<String, Double> e : shareMap.entrySet()) {
                            grpBal.put(e.getKey(), grpBal.getOrDefault(e.getKey(), 0.0) - e.getValue());
                        }
                    }
                } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {}

        JSONArray arr = new JSONArray();
        Cursor c = db.rawQuery("SELECT * FROM groups ORDER BY created_at DESC", null);
        try {
            while (c.moveToNext()) {
                JSONObject g = new JSONObject();
                String gid = c.getString(c.getColumnIndexOrThrow("id"));
                g.put("id", gid);
                g.put("name", c.getString(c.getColumnIndexOrThrow("name")));
                g.put("created_by", c.getString(c.getColumnIndexOrThrow("created_by")));
                g.put("created_at", c.getString(c.getColumnIndexOrThrow("created_at")));
                g.put("archived", archivedIds.contains(gid));
                JSONObject meta = metaByGroup.get(gid);
                g.put("group_type", meta != null ? meta.optString("group_type", "other") : "other");
                g.put("icon", meta != null ? meta.optString("icon", "") : "");
                g.put("trip_start", meta != null ? meta.optString("trip_start", "") : "");
                g.put("trip_end", meta != null ? meta.optString("trip_end", "") : "");
                int idxHlc = c.getColumnIndex("updated_hlc");
                if (idxHlc >= 0) {
                    g.put("updated_hlc", c.getString(idxHlc));
                }

                JSONArray members = membersByGroup.get(gid);
                if (members == null) members = new JSONArray();
                g.put("members", members);

                int expCount = countByGroup.getOrDefault(gid, 0);
                double roundedTotal = Math.round(totalByGroup.getOrDefault(gid, 0.0) * 100.0) / 100.0;
                g.put("expenseCount", expCount);
                g.put("totalAmount", roundedTotal);
                g.put("totalSpend", roundedTotal);

                Map<String, Double> balances = balancesByGroup.get(gid);
                JSONObject bObj = new JSONObject();
                if (balances != null) {
                    for (Map.Entry<String, Double> entry : balances.entrySet()) {
                        bObj.put(entry.getKey(), Math.round(entry.getValue() * 100.0) / 100.0);
                    }
                }
                g.put("balances", bObj);

                arr.put(g);
            }
        } catch (Exception ignored) {
        } finally {
            c.close();
        }
        return arr;
    }

    public JSONObject getGroup(String groupId) {
        SQLiteDatabase db = getReadableDatabase();
        ensureGroupColumns(db);
        Cursor c = db.rawQuery("SELECT * FROM groups WHERE id = ?", new String[]{groupId});
        JSONObject obj = null;
        try {
            if (c.moveToFirst()) {
                obj = new JSONObject();
                obj.put("id", c.getString(c.getColumnIndexOrThrow("id")));
                obj.put("name", c.getString(c.getColumnIndexOrThrow("name")));
                obj.put("created_by", c.getString(c.getColumnIndexOrThrow("created_by")));
                obj.put("created_at", c.getString(c.getColumnIndexOrThrow("created_at")));
                int idxHlc = c.getColumnIndex("updated_hlc");
                if (idxHlc >= 0) {
                    obj.put("updated_hlc", c.getString(idxHlc));
                }
                JSONObject meta = getGroupMeta(groupId);
                obj.put("group_type", meta.optString("group_type", "other"));
                obj.put("icon", meta.optString("icon", ""));
                obj.put("trip_start", meta.optString("trip_start", ""));
                obj.put("trip_end", meta.optString("trip_end", ""));
            }
        } catch (Exception ignored) {
        } finally {
            c.close();
        }
        return obj;
    }

    public JSONArray getRecentSyncLogs() {
        SQLiteDatabase db = getReadableDatabase();
        ensureActivityTable(db);
        JSONArray arr = new JSONArray();
        try (Cursor c = db.rawQuery("SELECT * FROM activity_log ORDER BY timestamp DESC LIMIT 60", null)) {
            while (c.moveToNext()) {
                JSONObject obj = new JSONObject();
                obj.put("id", c.getString(c.getColumnIndexOrThrow("id")));
                obj.put("type", c.getString(c.getColumnIndexOrThrow("type")));
                obj.put("icon", c.getString(c.getColumnIndexOrThrow("icon")));
                obj.put("title", c.getString(c.getColumnIndexOrThrow("title")));
                obj.put("subtitle", c.getString(c.getColumnIndexOrThrow("subtitle")));
                obj.put("timestamp", c.getString(c.getColumnIndexOrThrow("timestamp")));
                arr.put(obj);
            }
        } catch (Exception ignored) {}
        return arr;
    }

    public JSONArray listMembers(String groupId) {
        SQLiteDatabase db = getReadableDatabase();
        JSONArray arr = new JSONArray();
        Cursor c = db.rawQuery("SELECT * FROM members WHERE group_id = ? ORDER BY joined_at ASC", new String[]{groupId});
        try {
            while (c.moveToNext()) {
                JSONObject m = new JSONObject();
                m.put("id", c.getString(c.getColumnIndexOrThrow("id")));
                m.put("group_id", c.getString(c.getColumnIndexOrThrow("group_id")));
                m.put("name", c.getString(c.getColumnIndexOrThrow("name")));
                m.put("device_id", c.getString(c.getColumnIndexOrThrow("device_id")));
                m.put("joined_at", c.getString(c.getColumnIndexOrThrow("joined_at")));
                arr.put(m);
            }
        } catch (Exception ignored) {
        } finally {
            c.close();
        }
        return arr;
    }

    // --- Expenses ---

    public JSONObject addExpense(HlcClock clock, String groupId, String desc, double amount, String paidBy, JSONArray splitBetween, String category, String date, String deviceId) {
        SQLiteDatabase db = getWritableDatabase();
        String id = UUID.randomUUID().toString();
        String hlc = clock.tick();
        String expDate = date != null && !date.isEmpty() ? date : todayDate();
        String cat = category != null && !category.isEmpty() ? category : "General";

        ContentValues cv = new ContentValues();
        cv.put("id", id);
        cv.put("group_id", groupId);
        cv.put("description", desc);
        cv.put("amount", amount);
        cv.put("paid_by", paidBy);
        cv.put("split_between", splitBetween.toString());
        cv.put("category", cat);
        cv.put("date", expDate);
        cv.put("created_by_device", deviceId);
        cv.put("hlc", hlc);
        cv.put("deleted", 0);
        cv.put("updated_hlc", hlc);
        db.insert("expenses", null, cv);
        noteLocalMutation();

        // Record initial addition in activity log
        String payerName = formatPayerNames(paidBy);
        String gName = getGroupName(groupId);
        String icon = getCategoryIcon(cat);
        String amtStr = "₹" + String.format(Locale.US, "%.2f", amount);
        boolean isPay = cat.equalsIgnoreCase("Payment") || desc.toLowerCase().startsWith("payment");
        if (isPay) {
            logActivity(groupId, "PAYMENT_RECORDED", "🤝", payerName + " recorded payment", "\"" + desc + "\" (" + amtStr + ") in " + gName, amtStr, amount, nowIso(), expDate);
        } else {
            logActivity(groupId, "EXPENSE_ADDED", icon, payerName + " added \"" + desc + "\"", "in " + gName + " • " + cat, amtStr, amount, nowIso(), expDate);
        }

        try {
            JSONObject exp = new JSONObject();
            exp.put("id", id);
            exp.put("group_id", groupId);
            exp.put("description", desc);
            exp.put("amount", amount);
            exp.put("paid_by", paidBy);
            exp.put("split_between", splitBetween);
            exp.put("category", cat);
            exp.put("date", expDate);
            exp.put("created_by_device", deviceId);
            exp.put("hlc", hlc);
            return exp;
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    public void deleteExpense(HlcClock clock, String expenseId) {
        SQLiteDatabase db = getWritableDatabase();
        String hlc = clock.tick();

        Cursor c = db.rawQuery("SELECT group_id, description, amount, paid_by FROM expenses WHERE id = ?", new String[]{expenseId});
        if (c.moveToFirst()) {
            String gid = c.getString(0);
            String desc = c.getString(1);
            double amt = c.getDouble(2);
            String payer = formatPayerNames(c.getString(3));
            String gName = getGroupName(gid);
            logActivity(gid, "EXPENSE_DELETED", "🗑️", payer + " deleted an expense", "\"" + desc + "\" (₹" + String.format(Locale.US, "%.2f", amt) + ") in " + gName, null, 0, nowIso(), todayDate());
        }
        c.close();

        ContentValues cv = new ContentValues();
        cv.put("deleted", 1);
        cv.put("updated_hlc", hlc);
        db.update("expenses", cv, "id = ?", new String[]{expenseId});
        noteLocalMutation();
    }

    public JSONObject updateExpense(HlcClock clock, String expenseId, String desc, double amount, String paidBy, JSONArray splitBetween, String category, String date, String deviceId) {
        SQLiteDatabase db = getWritableDatabase();
        String hlc = clock.tick();
        String expDate = date != null && !date.isEmpty() ? date : todayDate();
        String cat = category != null && !category.isEmpty() ? category : "General";

        // 1. Fetch previous state before modifying
        String oldGid = "";
        String oldDesc = desc;
        double oldAmt = amount;
        Cursor oldCur = db.rawQuery("SELECT group_id, description, amount, paid_by FROM expenses WHERE id = ?", new String[]{expenseId});
        if (oldCur.moveToFirst()) {
            oldGid = oldCur.getString(0);
            oldDesc = oldCur.getString(1);
            oldAmt = oldCur.getDouble(2);
        }
        oldCur.close();

        // 2. Perform database update
        ContentValues cv = new ContentValues();
        cv.put("description", desc);
        cv.put("amount", amount);
        cv.put("paid_by", paidBy);
        cv.put("split_between", splitBetween.toString());
        cv.put("category", cat);
        cv.put("date", expDate);
        cv.put("updated_hlc", hlc);
        db.update("expenses", cv, "id = ?", new String[]{expenseId});
        noteLocalMutation();

        // 3. Log the change to Activity Feed history (e.g. "Changed amount from ₹100.00 to ₹150.00")
        String payerName = formatPayerNames(paidBy);
        String gName = getGroupName(oldGid);
        String changeDetails;
        if (Math.abs(oldAmt - amount) > 0.001 && !oldDesc.equals(desc)) {
            changeDetails = "Changed \"" + oldDesc + "\" to \"" + desc + "\" & amount from ₹" + String.format(Locale.US, "%.2f", oldAmt) + " to ₹" + String.format(Locale.US, "%.2f", amount);
        } else if (Math.abs(oldAmt - amount) > 0.001) {
            changeDetails = "Changed amount from ₹" + String.format(Locale.US, "%.2f", oldAmt) + " to ₹" + String.format(Locale.US, "%.2f", amount);
        } else if (!oldDesc.equals(desc)) {
            changeDetails = "Changed name from \"" + oldDesc + "\" to \"" + desc + "\"";
        } else {
            changeDetails = "Updated expense details";
        }
        String amtStr = "₹" + String.format(Locale.US, "%.2f", amount);
        logActivity(oldGid, "EXPENSE_UPDATED", "✏️", payerName + " updated \"" + desc + "\"", changeDetails + " in " + gName, amtStr, amount, nowIso(), expDate);

        try {
            JSONObject exp = new JSONObject();
            exp.put("id", expenseId);
            exp.put("description", desc);
            exp.put("amount", amount);
            exp.put("paid_by", paidBy);
            exp.put("split_between", splitBetween);
            exp.put("category", cat);
            exp.put("date", expDate);
            exp.put("updated_hlc", hlc);
            return exp;
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    public JSONArray listExpenses(String groupId, boolean includeDeleted) {
        SQLiteDatabase db = getReadableDatabase();
        JSONArray arr = new JSONArray();
        String q = includeDeleted
                ? "SELECT * FROM expenses WHERE group_id = ? ORDER BY date DESC, hlc DESC"
                : "SELECT * FROM expenses WHERE group_id = ? AND deleted = 0 ORDER BY date DESC, hlc DESC";
        try (Cursor c = db.rawQuery(q, new String[]{groupId})) {
            int idxId = c.getColumnIndexOrThrow("id");
            int idxGid = c.getColumnIndexOrThrow("group_id");
            int idxDesc = c.getColumnIndexOrThrow("description");
            int idxAmt = c.getColumnIndexOrThrow("amount");
            int idxPaid = c.getColumnIndexOrThrow("paid_by");
            int idxSplit = c.getColumnIndexOrThrow("split_between");
            int idxCat = c.getColumnIndex("category");
            int idxDate = c.getColumnIndex("date");
            int idxDev = c.getColumnIndexOrThrow("created_by_device");
            int idxHlc = c.getColumnIndexOrThrow("hlc");
            int idxDel = c.getColumnIndexOrThrow("deleted");
            int idxUpdHlc = c.getColumnIndexOrThrow("updated_hlc");
            String fallbackToday = null;
            while (c.moveToNext()) {
                JSONObject e = new JSONObject();
                String expId = c.getString(idxId);
                String expGid = c.getString(idxGid);
                String rawDesc = c.getString(idxDesc);
                String creatorDev = c.getString(idxDev);
                String resolvedDesc = MessageCrypto.isEncrypted(rawDesc)
                        ? tryDecryptExpenseText(expGid, expId, creatorDev, rawDesc)
                        : rawDesc;
                if (resolvedDesc != null && !resolvedDesc.equals(rawDesc) && !isEncryptedOrPlaceholder(resolvedDesc)) {
                    try {
                        ContentValues hcv = new ContentValues();
                        hcv.put("description", resolvedDesc);
                        getWritableDatabase().update("expenses", hcv, "id = ?", new String[]{expId});
                    } catch (Exception ignored) {}
                }
                e.put("id", expId);
                e.put("group_id", expGid);
                e.put("description", MessageCrypto.isEncrypted(resolvedDesc) ? "[Encrypted message]" : resolvedDesc);
                e.put("amount", c.getDouble(idxAmt));
                e.put("paid_by", c.getString(idxPaid));
                e.put("split_between", new JSONArray(c.getString(idxSplit)));
                e.put("category", idxCat != -1 && !c.isNull(idxCat) ? c.getString(idxCat) : "General");
                if (idxDate != -1 && !c.isNull(idxDate)) {
                    e.put("date", c.getString(idxDate));
                } else {
                    if (fallbackToday == null) fallbackToday = todayDate();
                    e.put("date", fallbackToday);
                }
                e.put("created_by_device", creatorDev);
                e.put("hlc", c.getString(idxHlc));
                e.put("deleted", c.getInt(idxDel) == 1);
                e.put("updated_hlc", c.getString(idxUpdHlc));
                arr.put(e);
            }
        } catch (Exception ignored) {}
        return arr;
    }

    private boolean populateExpenseMaps(JSONObject exp, Map<String, Double> paidMap, Map<String, Double> shareMap) {
        try {
            double amount = exp.getDouble("amount");
            String paidBy = exp.getString("paid_by");
            JSONArray split = exp.getJSONArray("split_between");
            if (split.length() == 0) return false;

            if (paidBy.startsWith("[")) {
                try {
                    JSONArray payersArr = new JSONArray(paidBy);
                    for (int p = 0; p < payersArr.length(); p++) {
                        JSONObject payerObj = payersArr.getJSONObject(p);
                        String pId = payerObj.getString("memberId");
                        double pAmt = payerObj.getDouble("amount");
                        paidMap.put(pId, paidMap.getOrDefault(pId, 0.0) + pAmt);
                    }
                } catch (Exception e) {
                    paidMap.put(paidBy, paidMap.getOrDefault(paidBy, 0.0) + amount);
                }
            } else {
                paidMap.put(paidBy, paidMap.getOrDefault(paidBy, 0.0) + amount);
            }

            boolean hasCustomShares = false;
            for (int j = 0; j < split.length(); j++) {
                if (split.optJSONObject(j) != null) {
                    hasCustomShares = true;
                    break;
                }
            }

            if (hasCustomShares) {
                for (int j = 0; j < split.length(); j++) {
                    JSONObject item = split.optJSONObject(j);
                    if (item != null) {
                        String memId = item.getString("memberId");
                        double share = item.getDouble("share");
                        shareMap.put(memId, shareMap.getOrDefault(memId, 0.0) + share);
                    } else {
                        String memId = split.getString(j);
                        double share = amount / split.length();
                        shareMap.put(memId, shareMap.getOrDefault(memId, 0.0) + share);
                    }
                }
            } else {
                double share = amount / split.length();
                for (int j = 0; j < split.length(); j++) {
                    String memId = split.getString(j);
                    shareMap.put(memId, shareMap.getOrDefault(memId, 0.0) + share);
                }
            }
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    public Map<String, Double> computeBalances(String groupId) {
        return computeBalancesFromArrays(listMembers(groupId), listExpenses(groupId, false));
    }

    public Map<String, Double> computeBalancesFromArrays(JSONArray members, JSONArray expenses) {
        Map<String, Double> balances = new HashMap<>();
        if (members != null) {
            for (int i = 0; i < members.length(); i++) {
                try {
                    balances.put(members.getJSONObject(i).getString("id"), 0.0);
                } catch (Exception ignored) {}
            }
        }

        if (expenses != null) {
            Map<String, Double> paidMap = new HashMap<>();
            Map<String, Double> shareMap = new HashMap<>();
            for (int i = 0; i < expenses.length(); i++) {
                try {
                    paidMap.clear();
                    shareMap.clear();
                    if (!populateExpenseMaps(expenses.getJSONObject(i), paidMap, shareMap)) continue;
                    for (Map.Entry<String, Double> e : paidMap.entrySet()) {
                        balances.put(e.getKey(), balances.getOrDefault(e.getKey(), 0.0) + e.getValue());
                    }
                    for (Map.Entry<String, Double> e : shareMap.entrySet()) {
                        balances.put(e.getKey(), balances.getOrDefault(e.getKey(), 0.0) - e.getValue());
                    }
                } catch (Exception ignored) {}
            }
        }

        for (Map.Entry<String, Double> entry : balances.entrySet()) {
            entry.setValue(Math.round(entry.getValue() * 100.0) / 100.0);
        }
        return balances;
    }

    /**
     * Splitwise-style direct pairwise debts: nets mutual debts between each pair (A <-> B)
     * directly from participating expenses without pooling unrelated members together.
     */
    public JSONArray computePairwiseDebts(String groupId) {
        return computePairwiseDebtsFromExpenses(listExpenses(groupId, false));
    }

    public JSONArray computePairwiseDebtsFromExpenses(JSONArray expenses) {
        // Key is "idA\0idB" with idA < idB; positive value means idA owes idB.
        Map<String, Double> pairNet = new HashMap<>();
        Map<String, Double> paidMap = new HashMap<>();
        Map<String, Double> shareMap = new HashMap<>();
        java.util.Set<String> involved = new java.util.HashSet<>();
        List<String> credIds = new ArrayList<>();
        List<Double> credAmts = new ArrayList<>();
        List<String> debtIds = new ArrayList<>();
        List<Double> debtAmts = new ArrayList<>();

        for (int i = 0; i < (expenses != null ? expenses.length() : 0); i++) {
            try {
                paidMap.clear();
                shareMap.clear();
                if (!populateExpenseMaps(expenses.getJSONObject(i), paidMap, shareMap)) continue;

                involved.clear();
                involved.addAll(paidMap.keySet());
                involved.addAll(shareMap.keySet());

                credIds.clear();
                credAmts.clear();
                debtIds.clear();
                debtAmts.clear();
                double totalCred = 0.0;

                for (String memId : involved) {
                    double net = paidMap.getOrDefault(memId, 0.0) - shareMap.getOrDefault(memId, 0.0);
                    if (net > 0.0001) {
                        credIds.add(memId);
                        credAmts.add(net);
                        totalCred += net;
                    } else if (net < -0.0001) {
                        debtIds.add(memId);
                        debtAmts.add(-net);
                    }
                }

                if (totalCred <= 0.0001) continue;

                for (int d = 0; d < debtIds.size(); d++) {
                    String fromId = debtIds.get(d);
                    double oweAmt = debtAmts.get(d);
                    for (int c = 0; c < credIds.size(); c++) {
                        String toId = credIds.get(c);
                        if (fromId.equals(toId)) continue;
                        double edgeAmt = oweAmt * (credAmts.get(c) / totalCred);
                        if (fromId.compareTo(toId) < 0) {
                            String key = fromId + "\0" + toId;
                            pairNet.put(key, pairNet.getOrDefault(key, 0.0) + edgeAmt);
                        } else {
                            String key = toId + "\0" + fromId;
                            pairNet.put(key, pairNet.getOrDefault(key, 0.0) - edgeAmt);
                        }
                    }
                }
            } catch (Exception ignored) {}
        }

        List<JSONObject> list = new ArrayList<>();
        for (Map.Entry<String, Double> entry : pairNet.entrySet()) {
            double val = entry.getValue();
            double rounded = Math.round(Math.abs(val) * 100.0) / 100.0;
            if (rounded < 0.01) continue;
            String[] parts = entry.getKey().split("\0", 2);
            if (parts.length < 2) continue;
            try {
                JSONObject obj = new JSONObject();
                obj.put("from", val > 0 ? parts[0] : parts[1]);
                obj.put("to", val > 0 ? parts[1] : parts[0]);
                obj.put("amount", rounded);
                list.add(obj);
            } catch (Exception ignored) {}
        }

        list.sort((a, b) -> Double.compare(b.optDouble("amount", 0), a.optDouble("amount", 0)));
        JSONArray out = new JSONArray();
        for (JSONObject o : list) out.put(o);
        return out;
    }

    public JSONArray simplifyDebts(String groupId) {
        return simplifyDebtsFromBalances(computeBalances(groupId));
    }

    public JSONArray simplifyDebtsFromBalances(Map<String, Double> balances) {
        class Debtor { String id; double amount; Debtor(String id, double a) { this.id = id; this.amount = a; } }
        class Creditor { String id; double amount; Creditor(String id, double a) { this.id = id; this.amount = a; } }

        List<Creditor> creditors = new ArrayList<>();
        List<Debtor> debtors = new ArrayList<>();

        for (Map.Entry<String, Double> entry : balances.entrySet()) {
            if (entry.getValue() > 0.01) {
                creditors.add(new Creditor(entry.getKey(), entry.getValue()));
            } else if (entry.getValue() < -0.01) {
                debtors.add(new Debtor(entry.getKey(), -entry.getValue()));
            }
        }

        creditors.sort((a, b) -> Double.compare(b.amount, a.amount));
        debtors.sort((a, b) -> Double.compare(b.amount, a.amount));

        JSONArray settlements = new JSONArray();
        int i = 0, j = 0;
        while (i < debtors.size() && j < creditors.size()) {
            Debtor d = debtors.get(i);
            Creditor c = creditors.get(j);
            double settled = Math.round(Math.min(d.amount, c.amount) * 100.0) / 100.0;

            if (settled >= 0.01) {
                try {
                    JSONObject s = new JSONObject();
                    s.put("from", d.id);
                    s.put("to", c.id);
                    s.put("amount", settled);
                    settlements.put(s);
                } catch (Exception ignored) {}
            }

            d.amount = Math.round((d.amount - settled) * 100.0) / 100.0;
            c.amount = Math.round((c.amount - settled) * 100.0) / 100.0;

            if (d.amount < 0.01) i++;
            if (c.amount < 0.01) j++;
        }
        return settlements;
    }

    public JSONObject settleDebt(HlcClock clock, String groupId, String payerId, String receiverId, double amount, String deviceId) {
        JSONArray split = new JSONArray();
        split.put(receiverId);
        String payerName = getMemberName(payerId);
        String receiverName = getMemberName(receiverId);
        String desc = "Payment: " + payerName + " paid " + receiverName;
        return addExpense(clock, groupId, desc, amount, payerId, split, "Payment", todayDate(), deviceId);
    }

    // --- CSV Import & Export ---

    private List<String> parseCsvLine(String text) {
        List<String> result = new ArrayList<>();
        StringBuilder cur = new StringBuilder();
        boolean inQuotes = false;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c == '"') {
                if (inQuotes && i + 1 < text.length() && text.charAt(i + 1) == '"') {
                    cur.append('"');
                    i++;
                } else {
                    inQuotes = !inQuotes;
                }
            } else if (c == ',' && !inQuotes) {
                result.add(cur.toString().trim());
                cur = new StringBuilder();
            } else {
                cur.append(c);
            }
        }
        result.add(cur.toString().trim());
        return result;
    }

    public JSONObject importSplitwiseCsv(HlcClock clock, String csvContent, String groupId, String groupName, String deviceId) {
        JSONObject res = new JSONObject();
        try {
            String[] lines = csvContent.split("\\r?\\n");
            if (lines.length < 2) {
                res.put("error", "CSV is empty or missing headers");
                return res;
            }

            List<String> header = parseCsvLine(lines[0]);
            if (header.size() < 6) {
                res.put("error", "Invalid Splitwise CSV header (expected >= 6 columns)");
                return res;
            }

            List<String> memberNames = new ArrayList<>();
            for (int i = 5; i < header.size(); i++) {
                memberNames.add(header.get(i).trim());
            }

            String targetGroupId = groupId;
            if (targetGroupId == null || targetGroupId.isEmpty()) {
                JSONObject g = createGroup(groupName != null ? groupName : "Flat Expenses", deviceId, memberNames.get(0));
                targetGroupId = g.getString("id");
            }

            Map<String, JSONObject> memberMap = new HashMap<>();
            for (String name : memberNames) {
                memberMap.put(name, getOrCreateMember(targetGroupId, name, deviceId));
            }

            SQLiteDatabase db = getWritableDatabase();
            int count = 0;
            db.beginTransaction();
            try {
                for (int i = 1; i < lines.length; i++) {
                    String line = lines[i].trim();
                    if (line.isEmpty()) continue;
                    List<String> row = parseCsvLine(line);
                    if (row.size() < 6) continue;

                    String date = row.get(0);
                    String desc = row.get(1);
                    String cat = row.get(2).isEmpty() ? "General" : row.get(2);
                    String costStr = row.get(3);
                    double cost;
                    try {
                        cost = Double.parseDouble(costStr);
                    } catch (Exception e) {
                        continue;
                    }

                    if (desc.toLowerCase().contains("total balance") || cost <= 0) continue;

                    Map<String, Double> memberVals = new HashMap<>();
                    for (int m = 0; m < memberNames.size(); m++) {
                        double v = 0.0;
                        if (5 + m < row.size()) {
                            try { v = Double.parseDouble(row.get(5 + m)); } catch (Exception ignored) {}
                        }
                        memberVals.put(memberNames.get(m), v);
                    }

                    if ("payment".equalsIgnoreCase(cat) || desc.toLowerCase().contains(" paid ")) {
                        String payer = null, receiver = null;
                        for (Map.Entry<String, Double> e : memberVals.entrySet()) {
                            if (e.getValue() > 0) payer = e.getKey();
                            if (e.getValue() < 0) receiver = e.getKey();
                        }
                        if (payer != null && receiver != null && memberMap.containsKey(payer) && memberMap.containsKey(receiver)) {
                            JSONArray split = new JSONArray();
                            split.put(memberMap.get(receiver).getString("id"));
                            addExpense(clock, targetGroupId, desc, cost, memberMap.get(payer).getString("id"), split, "Payment", date, deviceId);
                            count++;
                            continue;
                        }
                    }

                    List<String> positivePayers = new ArrayList<>();
                    List<Map.Entry<String, Double>> negativeMembers = new ArrayList<>();
                    for (Map.Entry<String, Double> e : memberVals.entrySet()) {
                        if (e.getValue() > 0.001) positivePayers.add(e.getKey());
                        else if (e.getValue() < -0.001) negativeMembers.add(e);
                    }

                    if (positivePayers.size() == 1) {
                        String payer = positivePayers.get(0);
                        JSONObject payerObj = memberMap.get(payer);
                        if (payerObj == null) continue;

                        JSONArray splitArr = new JSONArray();
                        for (Map.Entry<String, Double> neg : negativeMembers) {
                            JSONObject splitItem = new JSONObject();
                            splitItem.put("memberId", memberMap.get(neg.getKey()).getString("id"));
                            splitItem.put("share", -neg.getValue());
                            splitArr.put(splitItem);
                        }
                        double payerShare = cost;
                        for (Map.Entry<String, Double> neg : negativeMembers) {
                            payerShare -= (-neg.getValue());
                        }
                        if (payerShare > 0.001) {
                            JSONObject payerSplit = new JSONObject();
                            payerSplit.put("memberId", payerObj.getString("id"));
                            payerSplit.put("share", Math.round(payerShare * 100.0) / 100.0);
                            splitArr.put(payerSplit);
                        }

                        addExpense(clock, targetGroupId, desc, cost, payerObj.getString("id"), splitArr, cat, date, deviceId);
                        count++;
                    } else if (positivePayers.size() > 1) {
                        for (String payer : positivePayers) {
                            JSONObject payerObj = memberMap.get(payer);
                            if (payerObj == null) continue;
                            double val = memberVals.get(payer);
                            double totalShare = cost / memberNames.size();
                            double paidAmt = Math.round((val + totalShare) * 100.0) / 100.0;

                            JSONArray splitArr = new JSONArray();
                            for (String n : memberNames) {
                                splitArr.put(memberMap.get(n).getString("id"));
                            }
                            addExpense(clock, targetGroupId, desc + " (" + payer + ")", paidAmt, payerObj.getString("id"), splitArr, cat, date, deviceId);
                            count++;
                        }
                    }
                }
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }

            sActivityBackfilled = false;
            res.put("success", true);
            res.put("groupId", targetGroupId);
            res.put("importedCount", count);
        } catch (Exception e) {
            try { res.put("error", e.getMessage()); } catch (Exception ignored) {}
        }
        return res;
    }

    public String exportSplitwiseCsv(String groupId) {
        StringBuilder sb = new StringBuilder();
        JSONArray members = listMembers(groupId);
        JSONArray expenses = listExpenses(groupId, false);
        Map<String, Double> balances = computeBalances(groupId);

        sb.append("Date,Description,Category,Cost,Currency");
        for (int i = 0; i < members.length(); i++) {
            try { sb.append(",").append(members.getJSONObject(i).getString("name")); } catch (Exception ignored) {}
        }
        sb.append("\n");

        for (int i = expenses.length() - 1; i >= 0; i--) {
            try {
                JSONObject exp = expenses.getJSONObject(i);
                sb.append(exp.optString("date", todayDate())).append(",");
                sb.append("\"").append(exp.getString("description").replace("\"", "\"\"")).append("\",");
                sb.append(exp.optString("category", "General")).append(",");
                sb.append(String.format(Locale.US, "%.2f", exp.getDouble("amount"))).append(",");
                sb.append("INR");

                String paidBy = exp.getString("paid_by");
                JSONArray split = exp.getJSONArray("split_between");
                double amt = exp.getDouble("amount");

                for (int m = 0; m < members.length(); m++) {
                    String memId = members.getJSONObject(m).getString("id");
                    double val = 0.0;
                    if (paidBy.startsWith("[")) {
                        try {
                            JSONArray payersArr = new JSONArray(paidBy);
                            for (int p = 0; p < payersArr.length(); p++) {
                                JSONObject payerObj = payersArr.getJSONObject(p);
                                if (payerObj.getString("memberId").equals(memId)) {
                                    val += payerObj.getDouble("amount");
                                }
                            }
                        } catch (Exception ignored) {}
                    } else if (paidBy.equals(memId)) {
                        val += amt;
                    }

                    for (int s = 0; s < split.length(); s++) {
                        JSONObject obj = split.optJSONObject(s);
                        if (obj != null && obj.getString("memberId").equals(memId)) {
                            val -= obj.getDouble("share");
                        } else if (memId.equals(split.optString(s))) {
                            val -= amt / split.length();
                        }
                    }
                    sb.append(",").append(String.format(Locale.US, "%.2f", val));
                }
                sb.append("\n");
            } catch (Exception ignored) {}
        }

        sb.append("Total balance, , , ,INR");
        for (int i = 0; i < members.length(); i++) {
            try {
                String memId = members.getJSONObject(i).getString("id");
                sb.append(",").append(String.format(Locale.US, "%.2f", balances.getOrDefault(memId, 0.0)));
            } catch (Exception ignored) {}
        }
        sb.append("\n");
        return sb.toString();
    }

    // --- Sync Operations ---

    public String getLastSeenHlc(String groupId, String peerDeviceId) {
        SQLiteDatabase db = getReadableDatabase();
        String res = "000000000000000-0000-0000";
        try (Cursor c = db.rawQuery("SELECT last_seen_hlc FROM sync_state WHERE group_id = ? AND peer_device_id = ?",
                new String[]{groupId, peerDeviceId})) {
            if (c.moveToFirst()) {
                res = c.getString(c.getColumnIndexOrThrow("last_seen_hlc"));
            }
        } catch (Exception ignored) {}
        return res;
    }

    public void updateCheckpoint(String groupId, String peerDeviceId, String hlc) {
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("group_id", groupId);
        cv.put("peer_device_id", peerDeviceId);
        cv.put("last_seen_hlc", hlc);
        db.insertWithOnConflict("sync_state", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
    }

    public int mergeExpensesBatch(HlcClock clock, String groupId, JSONArray expenses) {
        SQLiteDatabase db = getWritableDatabase();
        int merged = 0;
        boolean healedAny = false;
        db.beginTransaction();
        try {
            for (int i = 0; i < expenses.length(); i++) {
                try {
                    JSONObject incoming = expenses.getJSONObject(i);
                    String expId = incoming.getString("id");
                    String incomingHlc = incoming.getString("updated_hlc");

                    clock.update(incomingHlc);

                    boolean exists = false;
                    String localHlc = null;
                    String localDesc = null;
                    try (Cursor c = db.rawQuery("SELECT updated_hlc, description FROM expenses WHERE id = ?", new String[]{expId})) {
                        if (c.moveToFirst()) {
                            exists = true;
                            localHlc = c.getString(0);
                            localDesc = c.getString(1);
                        }
                    }

                    String creatorDev = incoming.optString("created_by_device", "");
                    String rawDesc = incoming.getString("description");
                    String resolvedDesc = MessageCrypto.isEncrypted(rawDesc)
                            ? tryDecryptExpenseText(groupId, expId, creatorDev, rawDesc)
                            : rawDesc;

                    boolean isDeleted = (incoming.optInt("deleted", 0) == 1) || incoming.optBoolean("deleted", false);
                    if (!exists) {
                        ContentValues cv = new ContentValues();
                        cv.put("id", expId);
                        cv.put("group_id", groupId);
                        cv.put("description", resolvedDesc);
                        cv.put("amount", incoming.getDouble("amount"));
                        cv.put("paid_by", incoming.getString("paid_by"));
                        cv.put("split_between", incoming.get("split_between").toString());
                        cv.put("category", incoming.optString("category", "General"));
                        cv.put("date", incoming.optString("date", todayDate()));
                        cv.put("created_by_device", creatorDev);
                        cv.put("hlc", incoming.getString("hlc"));
                        cv.put("deleted", isDeleted ? 1 : 0);
                        cv.put("updated_hlc", incomingHlc);
                        db.insert("expenses", null, cv);
                        merged++;
                    } else {
                        boolean localBad = isEncryptedOrPlaceholder(localDesc);
                        boolean incomingBad = isEncryptedOrPlaceholder(resolvedDesc);
                        int cmp = (localHlc != null) ? HlcClock.compare(incomingHlc, localHlc) : 1;
                        if (cmp > 0 || (localBad && !incomingBad)) {
                            ContentValues cv = new ContentValues();
                            if (!incomingBad || localBad) {
                                cv.put("description", resolvedDesc);
                            }
                            cv.put("amount", incoming.getDouble("amount"));
                            cv.put("paid_by", incoming.getString("paid_by"));
                            cv.put("split_between", incoming.get("split_between").toString());
                            cv.put("category", incoming.optString("category", "General"));
                            cv.put("date", incoming.optString("date", todayDate()));
                            cv.put("deleted", isDeleted ? 1 : 0);
                            cv.put("updated_hlc", cmp > 0 ? incomingHlc : localHlc);
                            db.update("expenses", cv, "id = ?", new String[]{expId});
                            if (localBad && !incomingBad) {
                                sActivityBackfilled = false;
                                healedAny = true;
                            }
                            merged++;
                        }
                    }
                } catch (Exception ignored) {}
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        if (healedAny && groupId != null && !groupId.isEmpty()) {
            // Ensure healed plaintext from local P2P is pushed up to Supabase Cloud
            updateCheckpoint(groupId, "__supabase_push__", "000000000000000-0000-0000");
        }
        if (merged > 0) {
            noteLocalMutation();
        }
        return merged;
    }

    public int mergeExpense(HlcClock clock, String groupId, JSONObject incoming) {
        try {
            String expId = incoming.getString("id");
            String incomingHlc = incoming.getString("updated_hlc");

            clock.update(incomingHlc);

            SQLiteDatabase db = getWritableDatabase();
            boolean exists = false;
            String localHlc = null;
            String localDesc = null;
            try (Cursor c = db.rawQuery("SELECT updated_hlc, description FROM expenses WHERE id = ?", new String[]{expId})) {
                if (c.moveToFirst()) {
                    exists = true;
                    localHlc = c.getString(0);
                    localDesc = c.getString(1);
                }
            }

            String creatorDev = incoming.optString("created_by_device", "");
            String rawDesc = incoming.getString("description");
            String resolvedDesc = MessageCrypto.isEncrypted(rawDesc)
                    ? tryDecryptExpenseText(groupId, expId, creatorDev, rawDesc)
                    : rawDesc;

            if (!exists) {
                ContentValues cv = new ContentValues();
                cv.put("id", expId);
                cv.put("group_id", groupId);
                cv.put("description", resolvedDesc);
                cv.put("amount", incoming.getDouble("amount"));
                cv.put("paid_by", incoming.getString("paid_by"));
                cv.put("split_between", incoming.get("split_between").toString());
                cv.put("category", incoming.optString("category", "General"));
                cv.put("date", incoming.optString("date", todayDate()));
                cv.put("created_by_device", creatorDev);
                cv.put("hlc", incoming.getString("hlc"));
                cv.put("deleted", incoming.optBoolean("deleted", false) ? 1 : 0);
                cv.put("updated_hlc", incomingHlc);
                db.insert("expenses", null, cv);
                return 1;
            }

            boolean localBad = isEncryptedOrPlaceholder(localDesc);
            boolean incomingBad = isEncryptedOrPlaceholder(resolvedDesc);
            int cmp = (localHlc != null) ? HlcClock.compare(incomingHlc, localHlc) : 1;
            if (cmp > 0 || (localBad && !incomingBad)) {
                ContentValues cv = new ContentValues();
                if (!incomingBad || localBad) {
                    cv.put("description", resolvedDesc);
                }
                cv.put("amount", incoming.getDouble("amount"));
                cv.put("paid_by", incoming.getString("paid_by"));
                cv.put("split_between", incoming.get("split_between").toString());
                cv.put("category", incoming.optString("category", "General"));
                cv.put("date", incoming.optString("date", todayDate()));
                cv.put("deleted", incoming.optBoolean("deleted", false) ? 1 : 0);
                cv.put("updated_hlc", cmp > 0 ? incomingHlc : localHlc);
                db.update("expenses", cv, "id = ?", new String[]{expId});
                if (localBad && !incomingBad) {
                    sActivityBackfilled = false;
                }
                return 1;
            }
        } catch (Exception ignored) {}
        return 0;
    }

    public JSONArray getActivityFeed(String targetGroupId) {
        SQLiteDatabase db = getWritableDatabase();
        ensureActivityTable(db);
        JSONArray activities = new JSONArray();

        // 1. Group Map
        Map<String, String> groupMap = new HashMap<>();
        Cursor gCur = db.rawQuery("SELECT id, name FROM groups", null);
        try {
            while (gCur.moveToNext()) {
                groupMap.put(gCur.getString(0), gCur.getString(1));
            }
        } finally {
            gCur.close();
        }

        // 2. Member Map
        Map<String, String> memberMap = new HashMap<>();
        Cursor mCur = db.rawQuery("SELECT id, name FROM members", null);
        try {
            while (mCur.moveToNext()) {
                memberMap.put(mCur.getString(0), mCur.getString(1));
            }
        } finally {
            mCur.close();
        }

        // 3. Auto-backfill existing expenses into activity_log once per process cleanly in a single transaction
        if (!sActivityBackfilled) {
            sActivityBackfilled = true;
            try {
                Map<String, List<String>> existingByGroup = new HashMap<>();
                try (Cursor exCur = db.rawQuery("SELECT group_id, title FROM activity_log", null)) {
                    while (exCur.moveToNext()) {
                        String ag = exCur.getString(0);
                        String at = exCur.getString(1);
                        if (ag != null && at != null) {
                            existingByGroup.computeIfAbsent(ag, k -> new ArrayList<>()).add(at);
                        }
                    }
                }
                List<ContentValues> toInsert = new ArrayList<>();
                try (Cursor bCur = db.rawQuery("SELECT id, group_id, description, amount, paid_by, category, date, hlc, deleted FROM expenses", null)) {
                    while (bCur.moveToNext()) {
                        String eGid = bCur.getString(1);
                        String eDesc = bCur.getString(2);
                        boolean alreadyLogged = false;
                        List<String> titles = existingByGroup.get(eGid);
                        if (titles != null) {
                            for (String t : titles) {
                                if (t.contains(eDesc)) {
                                    alreadyLogged = true;
                                    break;
                                }
                            }
                        }
                        if (alreadyLogged) continue;

                        double eAmt = bCur.getDouble(3);
                        String rawPaid = bCur.getString(4);
                        String ePayer = formatPayerNamesFromMap(rawPaid, memberMap);
                        String eCat = bCur.getString(5);
                        String eDate = bCur.getString(6);
                        String eHlc = bCur.getString(7);
                        int isDel = bCur.getInt(8);
                        String ts = parseHlcTimestamp(eHlc);
                        String amtStr = "₹" + String.format(Locale.US, "%.2f", eAmt);
                        String gName = groupMap.getOrDefault(eGid, "Unknown Group");

                        boolean isPay = (eCat != null && eCat.equalsIgnoreCase("Payment")) || eDesc.toLowerCase().startsWith("payment:");
                        ContentValues acv = new ContentValues();
                        acv.put("id", "act_" + UUID.randomUUID().toString());
                        acv.put("group_id", eGid);
                        if (isDel == 1) {
                            acv.put("type", "EXPENSE_DELETED");
                            acv.put("icon", "🗑️");
                            acv.put("title", ePayer + " deleted an expense");
                            acv.put("subtitle", "\"" + eDesc + "\" (" + amtStr + ") in " + gName);
                            acv.putNull("amount");
                            acv.put("raw_amount", 0.0);
                        } else if (isPay) {
                            acv.put("type", "PAYMENT_RECORDED");
                            acv.put("icon", "🤝");
                            acv.put("title", ePayer + " recorded payment");
                            acv.put("subtitle", "\"" + eDesc + "\" (" + amtStr + ") in " + gName);
                            acv.put("amount", amtStr);
                            acv.put("raw_amount", eAmt);
                        } else {
                            acv.put("type", "EXPENSE_ADDED");
                            acv.put("icon", getCategoryIcon(eCat));
                            acv.put("title", ePayer + " added \"" + eDesc + "\"");
                            acv.put("subtitle", "in " + gName + " • " + (eCat != null ? eCat : "General"));
                            acv.put("amount", amtStr);
                            acv.put("raw_amount", eAmt);
                        }
                        acv.put("timestamp", ts);
                        acv.put("date", eDate != null ? eDate : todayDate());
                        toInsert.add(acv);
                    }
                }
                if (!toInsert.isEmpty()) {
                    db.beginTransaction();
                    try {
                        for (ContentValues acv : toInsert) {
                            db.insert("activity_log", null, acv);
                        }
                        db.setTransactionSuccessful();
                    } finally {
                        db.endTransaction();
                    }
                }
            } catch (Exception ignored) {}
        }

        List<JSONObject> list = new ArrayList<>();

        // 4. Query from activity_log table (exclude chat messages from ledger activity feed)
        String actSql = (targetGroupId != null && !targetGroupId.isEmpty())
                ? "SELECT * FROM activity_log WHERE group_id = ? AND type != 'CHAT_MESSAGE' ORDER BY timestamp DESC LIMIT 200"
                : "SELECT * FROM activity_log WHERE type != 'CHAT_MESSAGE' ORDER BY timestamp DESC LIMIT 250";
        String[] actArgs = (targetGroupId != null && !targetGroupId.isEmpty()) ? new String[]{targetGroupId} : null;

        Cursor aCur = db.rawQuery(actSql, actArgs);
        try {
            while (aCur.moveToNext()) {
                try {
                    JSONObject act = new JSONObject();
                    String gid = aCur.getString(aCur.getColumnIndexOrThrow("group_id"));
                    act.put("id", aCur.getString(aCur.getColumnIndexOrThrow("id")));
                    act.put("type", aCur.getString(aCur.getColumnIndexOrThrow("type")));
                    act.put("icon", aCur.getString(aCur.getColumnIndexOrThrow("icon")));
                    act.put("title", aCur.getString(aCur.getColumnIndexOrThrow("title")));
                    act.put("subtitle", aCur.getString(aCur.getColumnIndexOrThrow("subtitle")));
                    String amt = aCur.getString(aCur.getColumnIndexOrThrow("amount"));
                    act.put("amount", (amt != null && !amt.isEmpty()) ? amt : JSONObject.NULL);
                    act.put("rawAmount", aCur.getDouble(aCur.getColumnIndexOrThrow("raw_amount")));
                    act.put("timestamp", aCur.getString(aCur.getColumnIndexOrThrow("timestamp")));
                    act.put("date", aCur.getString(aCur.getColumnIndexOrThrow("date")));
                    act.put("groupId", gid);
                    act.put("groupName", groupMap.getOrDefault(gid, "Unknown Group"));
                    list.add(act);
                } catch (Exception ignored) {}
            }
        } finally {
            aCur.close();
        }

        // 5. Member joins
        String mSql = (targetGroupId != null && !targetGroupId.isEmpty())
                ? "SELECT * FROM members WHERE group_id = ? ORDER BY joined_at DESC LIMIT 20"
                : "SELECT * FROM members ORDER BY joined_at DESC LIMIT 30";
        String[] mArgs = (targetGroupId != null && !targetGroupId.isEmpty())
                ? new String[]{targetGroupId} : null;
        Cursor mJoinCur = db.rawQuery(mSql, mArgs);
        try {
            while (mJoinCur.moveToNext()) {
                try {
                    String gid = mJoinCur.getString(mJoinCur.getColumnIndexOrThrow("group_id"));
                    String gName = groupMap.getOrDefault(gid, "Unknown Group");
                    String name = mJoinCur.getString(mJoinCur.getColumnIndexOrThrow("name"));
                    String joinedAt = mJoinCur.getString(mJoinCur.getColumnIndexOrThrow("joined_at"));
                    String id = mJoinCur.getString(mJoinCur.getColumnIndexOrThrow("id"));

                    JSONObject act = new JSONObject();
                    act.put("id", "mem_" + id);
                    act.put("type", "MEMBER_JOINED");
                    act.put("icon", "👤");
                    act.put("title", name + " joined the group");
                    act.put("subtitle", "in " + gName);
                    act.put("amount", JSONObject.NULL);
                    act.put("rawAmount", 0);
                    act.put("groupId", gid);
                    act.put("groupName", gName);
                    act.put("timestamp", joinedAt);
                    act.put("date", joinedAt != null && joinedAt.contains("T") ? joinedAt.split("T")[0] : null);
                    list.add(act);
                } catch (Exception ignored) {}
            }
        } finally {
            mJoinCur.close();
        }

        // 6. Group creations
        String gSql = (targetGroupId != null && !targetGroupId.isEmpty())
                ? "SELECT * FROM groups WHERE id = ?"
                : "SELECT * FROM groups ORDER BY created_at DESC LIMIT 20";
        String[] gArgs = (targetGroupId != null && !targetGroupId.isEmpty())
                ? new String[]{targetGroupId} : null;
        Cursor gCreateCur = db.rawQuery(gSql, gArgs);
        try {
            while (gCreateCur.moveToNext()) {
                try {
                    String gid = gCreateCur.getString(gCreateCur.getColumnIndexOrThrow("id"));
                    String gName = gCreateCur.getString(gCreateCur.getColumnIndexOrThrow("name"));
                    String createdAt = gCreateCur.getString(gCreateCur.getColumnIndexOrThrow("created_at"));

                    JSONObject act = new JSONObject();
                    act.put("id", "grp_" + gid);
                    act.put("type", "GROUP_CREATED");
                    act.put("icon", "👥");
                    act.put("title", "Group \"" + gName + "\" created");
                    act.put("subtitle", "Ready for offline mesh expense splitting");
                    act.put("amount", JSONObject.NULL);
                    act.put("rawAmount", 0);
                    act.put("groupId", gid);
                    act.put("groupName", gName);
                    act.put("timestamp", createdAt);
                    act.put("date", createdAt != null && createdAt.contains("T") ? createdAt.split("T")[0] : null);
                    list.add(act);
                } catch (Exception ignored) {}
            }
        } finally {
            gCreateCur.close();
        }

        // Sort descending by timestamp
        Collections.sort(list, (a, b) -> {
            String tA = a.optString("timestamp", "");
            String tB = b.optString("timestamp", "");
            return tB.compareTo(tA);
        });

        for (int i = 0; i < Math.min(100, list.size()); i++) {
            activities.put(list.get(i));
        }

        return activities;
    }

    // --- Chat Messages & Group Invites ---

    public JSONObject addMessage(HlcClock clock, String groupId, String senderDeviceId, String senderName, String text) {
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        String id = UUID.randomUUID().toString();
        String hlc = clock.tick();
        String ts = nowIso();

        ContentValues cv = new ContentValues();
        cv.put("id", id);
        cv.put("group_id", groupId);
        cv.put("sender_device_id", senderDeviceId);
        cv.put("sender_name", senderName);
        cv.put("text", text);
        cv.put("timestamp", ts);
        cv.put("hlc", hlc);
        db.insert("messages", null, cv);
        noteLocalMutation();

        try {
            JSONObject obj = new JSONObject();
            obj.put("id", id);
            obj.put("group_id", groupId);
            obj.put("sender_device_id", senderDeviceId);
            obj.put("sender_name", senderName);
            obj.put("text", text);
            obj.put("timestamp", ts);
            obj.put("hlc", hlc);
            return obj;
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    public void clearChatLocally(String groupId) {
        if (groupId == null || groupId.isEmpty()) return;
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        String now = nowIso();
        ContentValues cv = new ContentValues();
        cv.put("group_id", groupId);
        cv.put("cleared_at", now);
        db.insertWithOnConflict("chat_clear_state", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
        db.delete("messages", "group_id = ? AND timestamp <= ?", new String[]{groupId, now});
    }

    public String getChatClearedAt(SQLiteDatabase db, String groupId) {
        if (groupId == null || groupId.isEmpty()) return null;
        String clearedAt = null;
        try (Cursor c = db.rawQuery("SELECT cleared_at FROM chat_clear_state WHERE group_id = ?", new String[]{groupId})) {
            if (c.moveToFirst()) {
                clearedAt = c.getString(0);
            }
        } catch (Exception ignored) {}
        return clearedAt;
    }

    public static boolean isDirectConversationParticipant(String convId, String myDeviceId) {
        if (convId == null || !convId.startsWith("dm_") || myDeviceId == null || myDeviceId.isEmpty()) {
            return false;
        }
        if (convId.startsWith("dm_" + myDeviceId + "_")) {
            return convId.length() > ("dm_" + myDeviceId + "_").length();
        }
        String suffix = "_" + myDeviceId;
        return convId.endsWith(suffix) && convId.length() > ("dm_".length() + suffix.length());
    }

    public static String extractOtherDmParticipant(String convId, String myDeviceId) {
        if (!isDirectConversationParticipant(convId, myDeviceId)) return null;
        String prefix = "dm_" + myDeviceId + "_";
        if (convId.startsWith(prefix)) {
            return convId.substring(prefix.length());
        }
        String suffix = "_" + myDeviceId;
        return convId.substring(3, convId.length() - suffix.length());
    }

    public synchronized boolean pinOrVerifyPeerPublicKey(String remoteDeviceId, String publicKeyBase64) {
        if (remoteDeviceId == null || remoteDeviceId.trim().isEmpty()
                || publicKeyBase64 == null || publicKeyBase64.trim().isEmpty()) {
            return false;
        }
        if (DeviceIdentity.parseP256PublicKey(publicKeyBase64) == null) {
            return false;
        }
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        String now = nowIso();
        try (Cursor c = db.rawQuery(
                "SELECT public_key FROM trusted_peers WHERE device_id = ?",
                new String[]{remoteDeviceId.trim()})) {
            if (c.moveToFirst()) {
                String existing = c.getString(0);
                if (!publicKeyBase64.trim().equals(existing)) {
                    return false;
                }
                ContentValues cv = new ContentValues();
                cv.put("last_seen_at", now);
                db.update("trusted_peers", cv, "device_id = ?", new String[]{remoteDeviceId.trim()});
                return true;
            }
        } catch (Exception e) {
            return false;
        }
        ContentValues cv = new ContentValues();
        cv.put("device_id", remoteDeviceId.trim());
        cv.put("public_key", publicKeyBase64.trim());
        cv.put("first_seen_at", now);
        cv.put("last_seen_at", now);
        db.insertWithOnConflict("trusted_peers", null, cv, SQLiteDatabase.CONFLICT_IGNORE);
        return true;
    }

    public String getTrustedPeerPublicKey(String remoteDeviceId) {
        if (remoteDeviceId == null || remoteDeviceId.trim().isEmpty()) return null;
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        try (Cursor c = db.rawQuery(
                "SELECT public_key FROM trusted_peers WHERE device_id = ?",
                new String[]{remoteDeviceId.trim()})) {
            if (c.moveToFirst()) {
                return c.getString(0);
            }
        } catch (Exception ignored) {}
        return null;
    }

    public boolean isDeviceMemberOfGroup(String groupId, String myDeviceId) {
        if (groupId == null || groupId.isEmpty() || myDeviceId == null || myDeviceId.isEmpty()) {
            return false;
        }
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor c = db.rawQuery(
                "SELECT 1 FROM members WHERE group_id = ? AND device_id = ? LIMIT 1",
                new String[]{groupId, myDeviceId})) {
            return c.moveToFirst();
        } catch (Exception e) {
            return false;
        }
    }

    public Set<String> getGroupMemberDeviceIds(String groupId) {
        Set<String> ids = new HashSet<>();
        if (groupId == null || groupId.isEmpty()) return ids;
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor c = db.rawQuery(
                "SELECT DISTINCT device_id FROM members WHERE group_id = ?",
                new String[]{groupId})) {
            while (c.moveToNext()) {
                String d = c.getString(0);
                if (d != null && !d.isEmpty()) ids.add(d);
            }
        } catch (Exception ignored) {}
        return ids;
    }

    public boolean isDeviceAuthorizedForConversation(String convId, String myDeviceId) {
        if (convId == null || convId.isEmpty() || myDeviceId == null || myDeviceId.isEmpty()) {
            return false;
        }
        if (convId.startsWith("dm_")) {
            return isDirectConversationParticipant(convId, myDeviceId);
        }
        return isDeviceMemberOfGroup(convId, myDeviceId);
    }

    public int cleanupForeignDmMessages(String myDeviceId) {
        if (myDeviceId == null || myDeviceId.isEmpty()) return 0;
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        int removed = 0;
        try (Cursor c = db.rawQuery("SELECT DISTINCT group_id FROM messages WHERE group_id LIKE 'dm_%'", null)) {
            while (c.moveToNext()) {
                String convId = c.getString(0);
                if (!isDirectConversationParticipant(convId, myDeviceId)) {
                    removed += db.delete("messages", "group_id = ?", new String[]{convId});
                }
            }
        } catch (Exception ignored) {}
        return removed;
    }

    public List<String> listDmConversationIds() {
        List<String> ids = new ArrayList<>();
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        try (Cursor c = db.rawQuery("SELECT DISTINCT group_id FROM messages WHERE group_id LIKE 'dm_%'", null)) {
            while (c.moveToNext()) {
                ids.add(c.getString(0));
            }
        } catch (Exception ignored) {}
        return ids;
    }

    public String isoMinusSeconds(int ttlSeconds) {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date(System.currentTimeMillis() - (ttlSeconds * 1000L)));
    }

    public int getChatRetentionSeconds(String groupId) {
        if (groupId == null || groupId.isEmpty()) return 0;
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        try (Cursor c = db.rawQuery("SELECT ttl_seconds FROM chat_retention WHERE group_id = ?", new String[]{groupId})) {
            if (c.moveToFirst()) {
                return Math.max(0, c.getInt(0));
            }
        } catch (Exception ignored) {}
        return 0;
    }

    public Map<String, Integer> getAllChatRetentions() {
        Map<String, Integer> map = new LinkedHashMap<>();
        if (Boolean.FALSE.equals(sHasActiveRetentions)) {
            return map;
        }
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        try (Cursor c = db.rawQuery("SELECT group_id, ttl_seconds FROM chat_retention WHERE ttl_seconds > 0", null)) {
            while (c.moveToNext()) {
                String gid = c.getString(0);
                int ttl = c.getInt(1);
                if (gid != null && !gid.isEmpty() && ttl > 0) {
                    map.put(gid, ttl);
                }
            }
        } catch (Exception ignored) {}
        sHasActiveRetentions = !map.isEmpty();
        return map;
    }

    public int setChatRetentionSeconds(String groupId, int ttlSeconds) {
        if (groupId == null || groupId.isEmpty()) return 0;
        int cleanTtl = Math.max(0, ttlSeconds);
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        if (cleanTtl == 0) {
            db.delete("chat_retention", "group_id = ?", new String[]{groupId});
            sHasActiveRetentions = null;
            return 0;
        }
        ContentValues cv = new ContentValues();
        cv.put("group_id", groupId);
        cv.put("ttl_seconds", cleanTtl);
        cv.put("updated_at", nowIso());
        db.insertWithOnConflict("chat_retention", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
        sHasActiveRetentions = true;
        String cutoff = isoMinusSeconds(cleanTtl);
        return db.delete("messages", "group_id = ? AND timestamp < ?", new String[]{groupId, cutoff});
    }

    private static final int DEFAULT_CHAT_TTL_SECONDS = 2592000; // 30 days default so DB never fills up

    public int purgeExpiredMessages() {
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        int deleted = 0;
        if (!Boolean.FALSE.equals(sHasActiveRetentions)) {
            Map<String, Integer> retentions = getAllChatRetentions();
            for (Map.Entry<String, Integer> entry : retentions.entrySet()) {
                String cutoff = isoMinusSeconds(entry.getValue());
                deleted += db.delete("messages", "group_id = ? AND timestamp < ?", new String[]{entry.getKey(), cutoff});
            }
        }
        String defaultCutoff = isoMinusSeconds(DEFAULT_CHAT_TTL_SECONDS);
        deleted += db.delete("messages", "timestamp < ?", new String[]{defaultCutoff});
        return deleted;
    }

    public JSONObject getChatSummaries() {
        JSONObject out = new JSONObject();
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        purgeExpiredMessages();

        java.util.Set<String> activeGroupIds = new java.util.HashSet<>();
        try (Cursor gc = db.rawQuery("SELECT id FROM groups", null)) {
            while (gc.moveToNext()) {
                String gId = gc.getString(0);
                if (gId != null) activeGroupIds.add(gId);
            }
        } catch (Exception ignored) {}

        Map<String, String> clearedMap = new HashMap<>();
        try (Cursor cc = db.rawQuery("SELECT group_id, cleared_at FROM chat_clear_state", null)) {
            while (cc.moveToNext()) {
                clearedMap.put(cc.getString(0), cc.getString(1));
            }
        } catch (Exception ignored) {}

        // 1. Fast SQLite GROUP BY for counts and latest timestamps
        try (Cursor agg = db.rawQuery("SELECT group_id, COUNT(*), MAX(timestamp) FROM messages GROUP BY group_id", null)) {
            while (agg.moveToNext()) {
                String gid = agg.getString(0);
                if (gid == null || gid.isEmpty()) continue;
                if (!gid.startsWith("dm_") && !activeGroupIds.contains(gid)) continue;
                int totalCnt = agg.getInt(1);
                String maxTs = agg.getString(2);
                String clearedAt = clearedMap.get(gid);
                if (clearedAt != null && maxTs != null && maxTs.compareTo(clearedAt) <= 0) continue;
                JSONObject summary = new JSONObject();
                if (clearedAt != null) {
                    try (Cursor fCnt = db.rawQuery("SELECT COUNT(*) FROM messages WHERE group_id = ? AND timestamp > ?", new String[]{gid, clearedAt})) {
                        totalCnt = fCnt.moveToFirst() ? fCnt.getInt(0) : 0;
                    }
                }
                if (totalCnt <= 0) continue;
                summary.put("count", totalCnt);
                summary.put("lastTimestamp", maxTs);
                out.put(gid, summary);
            }
        } catch (Exception ignored) {}

        // 2. Bounded recent tail (up to 30 recent items per active conversation) in reverse order
        Map<String, LinkedList<JSONArray>> tails = new HashMap<>();
        int targetConvCount = out.length();
        int completedConvCount = 0;
        if (targetConvCount > 0) {
            try (Cursor c = db.rawQuery("SELECT group_id, timestamp, sender_device_id FROM messages ORDER BY timestamp DESC", null)) {
                while (c.moveToNext()) {
                    String gid = c.getString(0);
                    if (gid == null || gid.isEmpty()) continue;
                    JSONObject summary = out.optJSONObject(gid);
                    if (summary == null) continue;
                    LinkedList<JSONArray> tailList = tails.get(gid);
                    if (tailList != null && tailList.size() >= 30) continue;

                    String ts = c.getString(1);
                    String clearedAt = clearedMap.get(gid);
                    if (clearedAt != null && ts.compareTo(clearedAt) <= 0) continue;

                    String sender = c.getString(2);
                    if (!summary.has("lastSenderId")) {
                        summary.put("lastSenderId", sender);
                    }
                    if (tailList == null) {
                        tailList = new LinkedList<>();
                        tails.put(gid, tailList);
                    }
                    JSONArray item = new JSONArray();
                    item.put(ts);
                    item.put(sender != null ? sender : "");
                    tailList.addFirst(item);
                    if (tailList.size() >= 30) {
                        completedConvCount++;
                        if (completedConvCount >= targetConvCount) break;
                    }
                }
                for (Map.Entry<String, LinkedList<JSONArray>> entry : tails.entrySet()) {
                    JSONObject summary = out.optJSONObject(entry.getKey());
                    if (summary != null) {
                        JSONArray tailArr = new JSONArray();
                        for (JSONArray pair : entry.getValue()) tailArr.put(pair);
                        summary.put("tail", tailArr);
                    }
                }
            } catch (Exception ignored) {}
        }
        return out;
    }

    public JSONArray listMessages(String groupId) {
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        if (!Boolean.FALSE.equals(sHasActiveRetentions)) {
            int ttl = getChatRetentionSeconds(groupId);
            if (ttl > 0) {
                String cutoff = isoMinusSeconds(ttl);
                db.delete("messages", "group_id = ? AND timestamp < ?", new String[]{groupId, cutoff});
            }
        }
        JSONArray arr = new JSONArray();
        String clearedAt = getChatClearedAt(db, groupId);
        String sql = (clearedAt != null)
                ? "SELECT * FROM messages WHERE group_id = ? AND timestamp > ? ORDER BY timestamp ASC"
                : "SELECT * FROM messages WHERE group_id = ? ORDER BY timestamp ASC";
        String[] args = (clearedAt != null) ? new String[]{groupId, clearedAt} : new String[]{groupId};
        try (Cursor c = db.rawQuery(sql, args)) {
            int idxId = c.getColumnIndexOrThrow("id");
            int idxGid = c.getColumnIndexOrThrow("group_id");
            int idxSenderDev = c.getColumnIndexOrThrow("sender_device_id");
            int idxSenderName = c.getColumnIndexOrThrow("sender_name");
            int idxText = c.getColumnIndexOrThrow("text");
            int idxTs = c.getColumnIndexOrThrow("timestamp");
            int idxHlc = c.getColumnIndexOrThrow("hlc");
            while (c.moveToNext()) {
                JSONObject m = new JSONObject();
                String msgId = c.getString(idxId);
                String msgGid = c.getString(idxGid);
                String senderDev = c.getString(idxSenderDev);
                String rawText = c.getString(idxText);
                String resolvedText = MessageCrypto.isEncrypted(rawText)
                        ? tryDecryptMessageText(msgGid, msgId, senderDev, rawText)
                        : rawText;
                if (resolvedText != null && !resolvedText.equals(rawText) && !isEncryptedOrPlaceholder(resolvedText)) {
                    try {
                        ContentValues mcv = new ContentValues();
                        mcv.put("text", resolvedText);
                        db.update("messages", mcv, "id = ?", new String[]{msgId});
                    } catch (Exception ignored) {}
                }
                m.put("id", msgId);
                m.put("group_id", msgGid);
                m.put("sender_device_id", senderDev);
                m.put("sender_name", c.getString(idxSenderName));
                m.put("text", MessageCrypto.isEncrypted(resolvedText) ? "[Encrypted message]" : resolvedText);
                m.put("timestamp", c.getString(idxTs));
                m.put("hlc", c.getString(idxHlc));
                arr.put(m);
            }
        } catch (Exception ignored) {}
        return arr;
    }

    public int mergeMessagesBatch(HlcClock clock, String groupId, JSONArray messagesArr) {
        if (messagesArr == null || messagesArr.length() == 0) return 0;
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        String clearedAt = getChatClearedAt(db, groupId);
        int ttl = getChatRetentionSeconds(groupId);
        String retentionCutoff = (ttl > 0) ? isoMinusSeconds(ttl) : null;
        int merged = 0;
        boolean healedAny = false;
        db.beginTransaction();
        try {
            for (int i = 0; i < messagesArr.length(); i++) {
                try {
                    JSONObject m = messagesArr.getJSONObject(i);
                    String id = m.getString("id");
                    String hlc = m.getString("hlc");
                    String ts = m.optString("timestamp", nowIso());

                    clock.update(hlc);

                    if (clearedAt != null && ts.compareTo(clearedAt) <= 0) {
                        continue;
                    }
                    if (retentionCutoff != null && ts.compareTo(retentionCutoff) < 0) {
                        continue;
                    }

                    String senderDev = m.optString("sender_device_id", "");
                    String rawText = m.getString("text");
                    String resolvedText = MessageCrypto.isEncrypted(rawText)
                            ? tryDecryptMessageText(groupId, id, senderDev, rawText)
                            : rawText;

                    boolean exists = false;
                    String localText = null;
                    try (Cursor c = db.rawQuery("SELECT text FROM messages WHERE id = ?", new String[]{id})) {
                        if (c.moveToFirst()) {
                            exists = true;
                            localText = c.getString(0);
                        }
                    }

                    if (!exists) {
                        ContentValues cv = new ContentValues();
                        cv.put("id", id);
                        cv.put("group_id", groupId);
                        cv.put("sender_device_id", senderDev);
                        cv.put("sender_name", m.getString("sender_name"));
                        cv.put("text", resolvedText);
                        cv.put("timestamp", ts);
                        cv.put("hlc", hlc);
                        db.insert("messages", null, cv);
                        merged++;
                    } else if (isEncryptedOrPlaceholder(localText) && !isEncryptedOrPlaceholder(resolvedText)) {
                        ContentValues cv = new ContentValues();
                        cv.put("text", resolvedText);
                        db.update("messages", cv, "id = ?", new String[]{id});
                        healedAny = true;
                        merged++;
                    }
                } catch (Exception ignored) {}
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        if (healedAny && groupId != null && !groupId.isEmpty()) {
            String bucket = groupId.startsWith("dm_") ? "__dms__" : groupId;
            updateCheckpoint(bucket, "__supabase_msg_push__", "000000000000000-0000-0000");
        }
        if (merged > 0) {
            noteLocalMutation();
        }
        return merged;
    }

    public void addPendingInvite(String groupId, String groupName, String inviterName, String inviterDeviceId) {
        if (groupId == null || groupId.trim().isEmpty()) return;
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        // Never show an invite for a group this device has already joined
        try (Cursor c = db.rawQuery("SELECT 1 FROM groups WHERE id = ? LIMIT 1", new String[]{groupId})) {
            if (c.moveToFirst()) return;
        } catch (Exception ignored) {}
        ContentValues cv = new ContentValues();
        cv.put("group_id", groupId);
        cv.put("group_name", (groupName != null && !groupName.trim().isEmpty()) ? groupName.trim() : "Group");
        cv.put("inviter_name", (inviterName != null && !inviterName.trim().isEmpty()) ? inviterName.trim() : "A friend");
        cv.put("inviter_device_id", inviterDeviceId != null ? inviterDeviceId : "");
        cv.put("received_at", nowIso());
        cv.put("status", "PENDING");
        db.insertWithOnConflict("group_invites", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
    }

    public boolean hasInviteRecord(String groupId) {
        if (groupId == null || groupId.trim().isEmpty()) return false;
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        try (Cursor c = db.rawQuery("SELECT 1 FROM group_invites WHERE group_id = ? LIMIT 1", new String[]{groupId})) {
            return c.moveToFirst();
        } catch (Exception e) {
            return false;
        }
    }

    public String getCloudPeerName(String peerDeviceId) {
        if (peerDeviceId == null || peerDeviceId.trim().isEmpty()) return "";
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        try (Cursor c = db.rawQuery("SELECT name FROM cloud_peers WHERE device_id = ? LIMIT 1", new String[]{peerDeviceId.trim()})) {
            if (c.moveToFirst()) {
                String n = c.getString(0);
                if (n != null && !n.trim().isEmpty()) return n.trim();
            }
        } catch (Exception ignored) {}
        return "";
    }

    public JSONArray listPendingInvites() {
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        JSONArray arr = new JSONArray();
        Cursor c = db.rawQuery("SELECT * FROM group_invites WHERE status = 'PENDING' ORDER BY received_at DESC", null);
        try {
            while (c.moveToNext()) {
                JSONObject inv = new JSONObject();
                inv.put("groupId", c.getString(c.getColumnIndexOrThrow("group_id")));
                inv.put("groupName", c.getString(c.getColumnIndexOrThrow("group_name")));
                inv.put("inviterName", c.getString(c.getColumnIndexOrThrow("inviter_name")));
                inv.put("inviterDeviceId", c.getString(c.getColumnIndexOrThrow("inviter_device_id")));
                inv.put("receivedAt", c.getString(c.getColumnIndexOrThrow("received_at")));
                arr.put(inv);
            }
        } catch (Exception ignored) {
        } finally {
            c.close();
        }
        return arr;
    }

    public void dismissInvite(String groupId) {
        if (groupId == null || groupId.trim().isEmpty()) return;
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        boolean joined = false;
        try (Cursor c = db.rawQuery("SELECT 1 FROM groups WHERE id = ? LIMIT 1", new String[]{groupId})) {
            joined = c.moveToFirst();
        } catch (Exception ignored) {}
        if (joined) {
            db.delete("group_invites", "group_id = ?", new String[]{groupId});
        } else {
            ContentValues cv = new ContentValues();
            cv.put("status", "DISMISSED");
            db.update("group_invites", cv, "group_id = ?", new String[]{groupId});
        }
    }

    public int upsertCloudPeersBatch(JSONArray peers) {
        if (peers == null || peers.length() == 0) return 0;
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        int count = 0;
        db.beginTransaction();
        try {
            for (int i = 0; i < peers.length(); i++) {
                try {
                    JSONObject p = peers.getJSONObject(i);
                    String devId = p.optString("device_id", "").trim();
                    if (devId.isEmpty()) continue;
                    String name = p.optString("device_name", p.optString("name", "Cloud Peer")).trim();
                    if (name.isEmpty()) name = "Cloud Peer";
                    boolean isOnline = p.optBoolean("is_online", false);
                    if (!isOnline && p.optInt("is_online", 0) == 1) {
                        isOnline = true;
                    }
                    String lastSeenAt = p.optString("last_seen_at", nowIso());

                    ContentValues cv = new ContentValues();
                    cv.put("device_id", devId);
                    cv.put("name", name);
                    cv.put("is_online", isOnline ? 1 : 0);
                    cv.put("last_seen_at", lastSeenAt);
                    db.insertWithOnConflict("cloud_peers", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                    count++;
                } catch (Exception ignored) {}
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        return count;
    }

    public JSONArray listCloudPeers() {
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        JSONArray arr = new JSONArray();
        Cursor c = db.rawQuery("SELECT device_id, name, is_online, last_seen_at FROM cloud_peers ORDER BY last_seen_at DESC", null);
        try {
            while (c.moveToNext()) {
                JSONObject obj = new JSONObject();
                obj.put("device_id", c.getString(c.getColumnIndexOrThrow("device_id")));
                obj.put("name", c.getString(c.getColumnIndexOrThrow("name")));
                obj.put("is_online", c.getInt(c.getColumnIndexOrThrow("is_online")) == 1);
                obj.put("last_seen_at", c.getString(c.getColumnIndexOrThrow("last_seen_at")));
                arr.put(obj);
            }
        } catch (Exception ignored) {
        } finally {
            c.close();
        }
        return arr;
    }

    // --- Recurring Bills ---

    public JSONObject addRecurringExpense(String groupId, String desc, double amount, String paidBy, JSONArray splitBetween, String category, String frequency, String firstDueDate) {
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        String id = "rec_" + UUID.randomUUID().toString();
        String freq = "WEEKLY".equalsIgnoreCase(frequency) ? "WEEKLY" : "MONTHLY";
        String due = (firstDueDate != null && !firstDueDate.trim().isEmpty()) ? firstDueDate.trim() : todayDate();
        String cat = (category != null && !category.trim().isEmpty()) ? category.trim() : "General";

        ContentValues cv = new ContentValues();
        cv.put("id", id);
        cv.put("group_id", groupId);
        cv.put("description", desc);
        cv.put("amount", amount);
        cv.put("paid_by", paidBy);
        cv.put("split_between", splitBetween.toString());
        cv.put("category", cat);
        cv.put("frequency", freq);
        cv.put("next_due_date", computeNextDueDate(due, freq));
        cv.put("created_at", nowIso());
        db.insertWithOnConflict("recurring_expenses", null, cv, SQLiteDatabase.CONFLICT_REPLACE);

        JSONObject obj = new JSONObject();
        try {
            obj.put("id", id);
            obj.put("group_id", groupId);
            obj.put("description", desc);
            obj.put("amount", amount);
            obj.put("frequency", freq);
            obj.put("next_due_date", cv.getAsString("next_due_date"));
        } catch (Exception ignored) {}
        return obj;
    }

    public JSONArray listRecurringExpenses(String groupId) {
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        JSONArray arr = new JSONArray();
        try (Cursor c = db.rawQuery("SELECT * FROM recurring_expenses WHERE group_id = ? ORDER BY next_due_date ASC", new String[]{groupId})) {
            while (c.moveToNext()) {
                JSONObject obj = new JSONObject();
                obj.put("id", c.getString(c.getColumnIndexOrThrow("id")));
                obj.put("group_id", c.getString(c.getColumnIndexOrThrow("group_id")));
                obj.put("description", c.getString(c.getColumnIndexOrThrow("description")));
                obj.put("amount", c.getDouble(c.getColumnIndexOrThrow("amount")));
                obj.put("paid_by", c.getString(c.getColumnIndexOrThrow("paid_by")));
                obj.put("split_between", new JSONArray(c.getString(c.getColumnIndexOrThrow("split_between"))));
                obj.put("category", c.getString(c.getColumnIndexOrThrow("category")));
                obj.put("frequency", c.getString(c.getColumnIndexOrThrow("frequency")));
                obj.put("next_due_date", c.getString(c.getColumnIndexOrThrow("next_due_date")));
                arr.put(obj);
            }
        } catch (Exception ignored) {}
        return arr;
    }

    public void deleteRecurringExpense(String recId) {
        if (recId == null || recId.trim().isEmpty()) return;
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        db.delete("recurring_expenses", "id = ?", new String[]{recId});
    }

    public int processDueRecurringExpenses(HlcClock clock, String myDeviceId) {
        SQLiteDatabase db = getWritableDatabase();
        ensureChatAndInviteTables(db);
        String today = todayDate();
        int generated = 0;
        try (Cursor c = db.rawQuery("SELECT * FROM recurring_expenses WHERE next_due_date <= ?", new String[]{today})) {
            while (c.moveToNext()) {
                try {
                    String recId = c.getString(c.getColumnIndexOrThrow("id"));
                    String gid = c.getString(c.getColumnIndexOrThrow("group_id"));
                    String desc = c.getString(c.getColumnIndexOrThrow("description"));
                    double amt = c.getDouble(c.getColumnIndexOrThrow("amount"));
                    String paidBy = c.getString(c.getColumnIndexOrThrow("paid_by"));
                    JSONArray split = new JSONArray(c.getString(c.getColumnIndexOrThrow("split_between")));
                    String cat = c.getString(c.getColumnIndexOrThrow("category"));
                    String freq = c.getString(c.getColumnIndexOrThrow("frequency"));
                    String dueDate = c.getString(c.getColumnIndexOrThrow("next_due_date"));

                    addExpense(clock, gid, desc, amt, paidBy, split, cat, dueDate, myDeviceId);
                    generated++;

                    String nextDue = computeNextDueDate(dueDate, freq);
                    // Catch up if device was offline for multiple periods, capped to avoid infinite loops
                    int guard = 0;
                    while (nextDue.compareTo(today) <= 0 && guard < 12) {
                        nextDue = computeNextDueDate(nextDue, freq);
                        guard++;
                    }
                    ContentValues cv = new ContentValues();
                    cv.put("next_due_date", nextDue);
                    db.update("recurring_expenses", cv, "id = ?", new String[]{recId});
                } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {}
        return generated;
    }

    private String computeNextDueDate(String ymd, String freq) {
        try {
            SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
            Date parsed = sdf.parse(ymd);
            Calendar cal = Calendar.getInstance();
            cal.setTime(parsed != null ? parsed : new Date());
            if ("WEEKLY".equalsIgnoreCase(freq)) {
                cal.add(Calendar.DAY_OF_MONTH, 7);
            } else {
                cal.add(Calendar.MONTH, 1);
            }
            return sdf.format(cal.getTime());
        } catch (Exception e) {
            return todayDate();
        }
    }

    // --- Full Local Backup & Restore JSON ---

    public JSONObject exportFullBackupJson(String myDeviceId) {
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        JSONObject backup = new JSONObject();
        try {
            backup.put("app", "SettleMint");
            backup.put("version", 2);
            backup.put("exported_at", nowIso());
            backup.put("device_id", myDeviceId);

            JSONArray groupsArr = new JSONArray();
            try (Cursor gc = db.rawQuery("SELECT id, name, created_by, created_at, updated_hlc FROM groups", null)) {
                while (gc.moveToNext()) {
                    JSONObject g = new JSONObject();
                    g.put("id", gc.getString(0));
                    g.put("name", gc.getString(1));
                    g.put("created_by", gc.getString(2));
                    g.put("created_at", gc.getString(3));
                    g.put("updated_hlc", gc.isNull(4) ? "" : gc.getString(4));
                    groupsArr.put(g);
                }
            }
            backup.put("groups", groupsArr);

            JSONArray membersArr = new JSONArray();
            try (Cursor mc = db.rawQuery("SELECT id, group_id, name, device_id, joined_at FROM members", null)) {
                while (mc.moveToNext()) {
                    JSONObject m = new JSONObject();
                    m.put("id", mc.getString(0));
                    m.put("group_id", mc.getString(1));
                    m.put("name", mc.getString(2));
                    m.put("device_id", mc.getString(3));
                    m.put("joined_at", mc.getString(4));
                    membersArr.put(m);
                }
            }
            backup.put("members", membersArr);

            JSONArray expensesArr = new JSONArray();
            try (Cursor ec = db.rawQuery("SELECT id, group_id, description, amount, paid_by, split_between, category, date, created_by_device, hlc, deleted, updated_hlc FROM expenses", null)) {
                while (ec.moveToNext()) {
                    JSONObject e = new JSONObject();
                    e.put("id", ec.getString(0));
                    e.put("group_id", ec.getString(1));
                    e.put("description", ec.getString(2));
                    e.put("amount", ec.getDouble(3));
                    e.put("paid_by", ec.getString(4));
                    e.put("split_between", ec.getString(5));
                    e.put("category", ec.getString(6));
                    e.put("date", ec.getString(7));
                    e.put("created_by_device", ec.getString(8));
                    e.put("hlc", ec.getString(9));
                    e.put("deleted", ec.getInt(10) == 1);
                    e.put("updated_hlc", ec.isNull(11) ? ec.getString(9) : ec.getString(11));
                    expensesArr.put(e);
                }
            }
            backup.put("expenses", expensesArr);

            JSONArray msgsArr = new JSONArray();
            try (Cursor msgc = db.rawQuery("SELECT id, group_id, sender_device_id, sender_name, text, timestamp, hlc FROM messages", null)) {
                while (msgc.moveToNext()) {
                    JSONObject m = new JSONObject();
                    m.put("id", msgc.getString(0));
                    m.put("group_id", msgc.getString(1));
                    m.put("sender_device_id", msgc.getString(2));
                    m.put("sender_name", msgc.getString(3));
                    m.put("text", msgc.getString(4));
                    m.put("timestamp", msgc.getString(5));
                    m.put("hlc", msgc.getString(6));
                    msgsArr.put(m);
                }
            }
            backup.put("messages", msgsArr);

            JSONObject retentionObj = new JSONObject();
            for (Map.Entry<String, Integer> entry : getAllChatRetentions().entrySet()) {
                retentionObj.put(entry.getKey(), entry.getValue());
            }
            backup.put("chat_retention", retentionObj);

            JSONArray archivedArr = new JSONArray();
            for (String agid : getArchivedGroupIds(db)) {
                archivedArr.put(agid);
            }
            backup.put("archived_groups", archivedArr);

            JSONArray metaArr = new JSONArray();
            for (Map.Entry<String, JSONObject> entry : getAllGroupMetaMap(db).entrySet()) {
                JSONObject src = entry.getValue();
                JSONObject mo = new JSONObject();
                mo.put("group_id", entry.getKey());
                mo.put("group_type", src.optString("group_type", "other"));
                mo.put("icon", src.optString("icon", ""));
                mo.put("trip_start", src.optString("trip_start", ""));
                mo.put("trip_end", src.optString("trip_end", ""));
                metaArr.put(mo);
            }
            backup.put("group_meta", metaArr);
        } catch (Exception ignored) {}
        return backup;
    }

    public JSONObject importFullBackupJson(HlcClock clock, String rawJson) {
        JSONObject res = new JSONObject();
        int groupsImported = 0;
        int expensesMerged = 0;
        int messagesMerged = 0;
        try {
            JSONObject backup = new JSONObject(rawJson);
            JSONArray groupsArr = backup.optJSONArray("groups");
            if (groupsArr != null) {
                for (int i = 0; i < groupsArr.length(); i++) {
                    JSONObject g = groupsArr.getJSONObject(i);
                    upsertGroupInfo(g.getString("id"), g.getString("name"), g.optString("created_by", ""), g.optString("created_at", nowIso()), g.optString("updated_hlc", ""));
                    groupsImported++;
                }
            }
            JSONArray membersArr = backup.optJSONArray("members");
            if (membersArr != null) {
                for (int i = 0; i < membersArr.length(); i++) {
                    JSONObject m = membersArr.getJSONObject(i);
                    upsertMember(m.getString("id"), m.getString("group_id"), m.getString("name"), m.getString("device_id"), m.optString("joined_at", nowIso()));
                }
            }
            JSONArray expensesArr = backup.optJSONArray("expenses");
            if (expensesArr != null) {
                Map<String, JSONArray> byG = new HashMap<>();
                for (int i = 0; i < expensesArr.length(); i++) {
                    JSONObject e = expensesArr.getJSONObject(i);
                    String gid = e.getString("group_id");
                    if (!byG.containsKey(gid)) byG.put(gid, new JSONArray());
                    byG.get(gid).put(e);
                }
                for (Map.Entry<String, JSONArray> en : byG.entrySet()) {
                    expensesMerged += mergeExpensesBatch(clock, en.getKey(), en.getValue());
                }
            }
            JSONObject retObj = backup.optJSONObject("chat_retention");
            if (retObj != null) {
                Iterator<String> keys = retObj.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    setChatRetentionSeconds(k, retObj.optInt(k, 0));
                }
            }
            JSONArray msgsArr = backup.optJSONArray("messages");
            if (msgsArr != null) {
                Map<String, JSONArray> byG = new HashMap<>();
                for (int i = 0; i < msgsArr.length(); i++) {
                    JSONObject m = msgsArr.getJSONObject(i);
                    String gid = m.getString("group_id");
                    if (!byG.containsKey(gid)) byG.put(gid, new JSONArray());
                    byG.get(gid).put(m);
                }
                for (Map.Entry<String, JSONArray> en : byG.entrySet()) {
                    messagesMerged += mergeMessagesBatch(clock, en.getKey(), en.getValue());
                }
            }
            JSONArray archArr = backup.optJSONArray("archived_groups");
            if (archArr != null) {
                for (int i = 0; i < archArr.length(); i++) {
                    setGroupArchived(archArr.optString(i, ""), true);
                }
            }
            JSONArray metaArr = backup.optJSONArray("group_meta");
            if (metaArr != null) {
                for (int i = 0; i < metaArr.length(); i++) {
                    JSONObject mo = metaArr.getJSONObject(i);
                    setGroupMeta(
                            mo.optString("group_id", ""),
                            mo.optString("group_type", "other"),
                            mo.optString("icon", ""),
                            mo.optString("trip_start", ""),
                            mo.optString("trip_end", "")
                    );
                }
            }
            sActivityBackfilled = false;
            res.put("success", true);
            res.put("groups", groupsImported);
            res.put("expenses", expensesMerged);
            res.put("messages", messagesMerged);
        } catch (Exception e) {
            try {
                res.put("success", false);
                res.put("error", e.getMessage() != null ? e.getMessage() : "Invalid backup JSON");
            } catch (Exception ignored) {}
        }
        return res;
    }

    // --- Recent Incoming Events for WhatsApp-Style Notifications ---

    public JSONArray listRecentIncomingMessagesForNotif(String myDeviceId, int limit) {
        JSONArray arr = new JSONArray();
        if (myDeviceId == null || myDeviceId.isEmpty()) return arr;
        SQLiteDatabase db = getReadableDatabase();
        ensureChatAndInviteTables(db);
        String sql = "SELECT m.id, m.group_id, m.sender_device_id, m.sender_name, m.text, m.timestamp, g.name AS group_name " +
                "FROM messages m LEFT JOIN groups g ON m.group_id = g.id " +
                "WHERE m.sender_device_id != ? " +
                "ORDER BY m.timestamp DESC LIMIT ?";
        try (Cursor c = db.rawQuery(sql, new String[]{myDeviceId, String.valueOf(Math.max(10, limit * 3))})) {
            while (c.moveToNext()) {
                String gid = c.getString(1);
                if (!isDeviceAuthorizedForConversation(gid, myDeviceId)) {
                    continue;
                }
                String msgId = c.getString(0);
                String senderDev = c.getString(2);
                String rawText = c.getString(4);
                String resolvedText = MessageCrypto.isEncrypted(rawText)
                        ? tryDecryptMessageText(gid, msgId, senderDev, rawText)
                        : rawText;
                if (isEncryptedOrPlaceholder(resolvedText)) {
                    continue;
                }
                JSONObject obj = new JSONObject();
                obj.put("id", msgId);
                obj.put("group_id", gid);
                obj.put("sender_device_id", senderDev);
                obj.put("sender_name", c.getString(3));
                obj.put("text", resolvedText);
                obj.put("timestamp", c.getString(5));
                obj.put("group_name", c.isNull(6) ? "" : c.getString(6));
                arr.put(obj);
                if (arr.length() >= Math.max(1, limit)) break;
            }
        } catch (Exception ignored) {}
        return arr;
    }

    public JSONArray listRecentIncomingExpensesForNotif(String myDeviceId, int limit) {
        JSONArray arr = new JSONArray();
        if (myDeviceId == null || myDeviceId.isEmpty()) return arr;
        SQLiteDatabase db = getReadableDatabase();
        ensureGroupColumns(db);
        String sql = "SELECT e.id, e.group_id, e.description, e.amount, e.paid_by, e.category, e.updated_hlc, g.name AS group_name, e.created_by_device " +
                "FROM expenses e LEFT JOIN groups g ON e.group_id = g.id " +
                "WHERE e.deleted = 0 AND e.created_by_device != ? " +
                "ORDER BY e.updated_hlc DESC LIMIT ?";
        try (Cursor c = db.rawQuery(sql, new String[]{myDeviceId, String.valueOf(Math.max(10, limit * 3))})) {
            while (c.moveToNext()) {
                String gid = c.getString(1);
                if (!isDeviceMemberOfGroup(gid, myDeviceId)) {
                    continue;
                }
                String expId = c.getString(0);
                String rawDesc = c.getString(2);
                String creatorDev = c.isNull(8) ? "" : c.getString(8);
                String resolvedDesc = MessageCrypto.isEncrypted(rawDesc)
                        ? tryDecryptExpenseText(gid, expId, creatorDev, rawDesc)
                        : rawDesc;
                if (isEncryptedOrPlaceholder(resolvedDesc)) {
                    continue;
                }
                JSONObject obj = new JSONObject();
                obj.put("id", expId);
                obj.put("group_id", gid);
                obj.put("description", resolvedDesc);
                obj.put("amount", c.getDouble(3));
                obj.put("paid_by", c.getString(4));
                obj.put("category", c.isNull(5) ? "General" : c.getString(5));
                obj.put("updated_hlc", c.isNull(6) ? "" : c.getString(6));
                obj.put("group_name", c.isNull(7) ? "" : c.getString(7));
                obj.put("payer_display", formatPayerNames(c.getString(4)));
                arr.put(obj);
                if (arr.length() >= Math.max(1, limit)) break;
            }
        } catch (Exception ignored) {}
        return arr;
    }
}
