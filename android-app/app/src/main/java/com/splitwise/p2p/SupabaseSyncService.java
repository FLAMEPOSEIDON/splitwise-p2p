package com.splitwise.p2p;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * SupabaseSyncService — Optional Cloud Bridge for Remote Members.
 *
 * Local-first design:
 *  - Local SQLite + Wi-Fi Mesh + Nearby Quick Share remain primary and unaffected when disabled.
 *  - When enabled with a Supabase Project URL + Anon Key, performs incremental HLC delta sync
 *    (pull-then-push) over HTTPS REST API for joined groups and 1-on-1 DMs.
 *  - Also supports fetching remote group metadata/members before joining and claiming offline
 *    placeholder member slots.
 */
public class SupabaseSyncService {
    private static final String TAG = "SupabaseSyncService";
    private static final String PREFS_NAME = "SplitwiseP2P_Prefs";
    private static final String PREF_SUPABASE_CONFIG = "supabase_config";

    private static final String CP_PUSH = "__supabase_push__";
    private static final String CP_PULL = "__supabase_pull__";
    private static final String CP_GROUP_PUSH = "__supabase_group_push__";
    private static final String CP_MSG_PUSH = "__supabase_msg_push__";
    private static final String CP_MSG_PULL = "__supabase_msg_pull__";
    private static final String DM_BUCKET_ID = "__dms__";
    private static final String ZERO_HLC = "000000000000000-0000-0000";
    private static final String PREF_CLOUD_E2EE_REPAIR = "cloud_e2ee_repair_v1_4_1";

    public interface OnCloudSyncListener {
        void onCloudDataMerged(int count);
        void onCloudStatusChanged();
    }

    private final Context context;
    private final String deviceId;
    private volatile String deviceName;
    private final HlcClock hlcClock;
    private final DatabaseHelper db;
    private final DeviceIdentity identity;
    private final OnCloudSyncListener listener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private final ExecutorService syncExecutor = Executors.newSingleThreadExecutor();
    private ScheduledExecutorService poller;
    private ConnectivityManager.NetworkCallback networkCallback;

    private final AtomicBoolean isSyncing = new AtomicBoolean(false);
    private final AtomicBoolean pendingSync = new AtomicBoolean(false);
    private volatile boolean isForeground = false;

    // Config state
    private volatile boolean enabled = false;
    private volatile String supabaseUrl = "";
    private volatile String anonKey = "";
    private volatile String lastSyncTime = "";
    private volatile String lastError = "";
    private volatile boolean connected = false;
    private volatile boolean configuredViaQr = false;
    private volatile long lastCloudPurgeMs = 0L;
    private volatile long lastPresencePushMs = 0L;
    private volatile long lastSyncedMutationSeq = -1L;
    private volatile int lastUnreadableCount = 0;
    private volatile boolean checkedUnreadableCheckpoints = false;
    private volatile boolean repairedUnpaddedHlc = false;
    private volatile boolean cloudSupportsGroupMeta = true;
    private volatile long cloudGroupMetaRetryAfterMs = 0L;
    private volatile boolean cloudSupportsMemberRemovals = true;
    private volatile long cloudMemberRemovalsRetryAfterMs = 0L;

    private static String optNonNullString(JSONObject obj, String key, String fallback) {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return fallback;
        String val = obj.optString(key, fallback);
        return (val == null || "null".equalsIgnoreCase(val.trim())) ? fallback : val;
    }

    public SupabaseSyncService(Context context, String deviceId, HlcClock hlcClock, DatabaseHelper db, OnCloudSyncListener listener) {
        this(context, deviceId, "Android Peer", hlcClock, db, listener);
    }

    public SupabaseSyncService(Context context, String deviceId, String deviceName, HlcClock hlcClock, DatabaseHelper db, OnCloudSyncListener listener) {
        this.context = context.getApplicationContext();
        this.deviceId = deviceId;
        this.deviceName = (deviceName != null && !deviceName.trim().isEmpty()) ? deviceName.trim() : "Android Peer";
        this.hlcClock = hlcClock;
        this.db = db;
        this.identity = DeviceIdentity.getInstance(this.context);
        this.listener = listener;
        loadConfig();
        registerNetworkCallback();
    }

    public void setDeviceName(String name) {
        if (name == null || name.trim().isEmpty()) return;
        this.deviceName = name.trim();
        if (isEnabled()) {
            pushPresenceAsync(isForeground);
        }
    }

    public synchronized void loadConfig() {
        try {
            String raw = SecurePrefs.getSecret(context, PREF_SUPABASE_CONFIG);
            if (raw != null && !raw.isEmpty()) {
                JSONObject obj = new JSONObject(raw);
                this.enabled = obj.optBoolean("enabled", false);
                this.supabaseUrl = normalizeUrl(obj.optString("url", ""));
                this.anonKey = obj.optString("anonKey", "").replaceAll("\\s+", "");
                this.lastSyncTime = obj.optString("lastSyncTime", "");
                this.lastError = obj.optString("lastError", "");
                this.connected = obj.optBoolean("connected", false);
                this.configuredViaQr = obj.optBoolean("configuredViaQr", false);
                if (this.enabled && !this.supabaseUrl.isEmpty() && !this.anonKey.isEmpty()) {
                    db.setCloudCryptoContext(this.supabaseUrl, this.anonKey, this.identity, false);
                }
                this.lastUnreadableCount = db.countUnreadableRecords();
            }
        } catch (Exception ignored) {}
    }

    private synchronized void persistConfig() {
        try {
            JSONObject obj = new JSONObject();
            obj.put("enabled", enabled);
            obj.put("url", supabaseUrl);
            obj.put("anonKey", anonKey);
            obj.put("lastSyncTime", lastSyncTime);
            obj.put("lastError", lastError);
            obj.put("connected", connected);
            obj.put("configuredViaQr", configuredViaQr);
            SecurePrefs.putSecret(context, PREF_SUPABASE_CONFIG, obj.toString());
        } catch (Exception ignored) {}
    }

    public JSONObject getStatus() {
        JSONObject obj = new JSONObject();
        try {
            obj.put("enabled", enabled);
            obj.put("mode", enabled ? "dual" : "local");
            obj.put("provider", "supabase");
            obj.put("url", supabaseUrl);
            obj.put("anonKey", anonKey);
            obj.put("configured", !supabaseUrl.isEmpty() && !anonKey.isEmpty());
            obj.put("connected", connected && enabled);
            obj.put("syncing", isSyncing.get());
            obj.put("backgroundSyncEnabled", isBackgroundSyncEnabled());
            obj.put("lastSyncTime", lastSyncTime.isEmpty() ? JSONObject.NULL : lastSyncTime);
            obj.put("lastError", lastError.isEmpty() ? JSONObject.NULL : lastError);
            obj.put("keyFingerprint", MessageCrypto.getConfigFingerprint(supabaseUrl, anonKey));
            obj.put("unreadableCount", lastUnreadableCount);
            obj.put("configuredViaQr", configuredViaQr);
        } catch (Exception ignored) {}
        return obj;
    }

    public JSONObject saveAndTestConfig(boolean enable, String rawUrl, String rawAnonKey) {
        return saveAndTestConfig(enable, rawUrl, rawAnonKey, false);
    }

    public JSONObject saveAndTestConfig(boolean enable, String rawUrl, String rawAnonKey, boolean viaQr) {
        JSONObject res = new JSONObject();
        String normUrl = normalizeUrl(rawUrl);
        String cleanKey = rawAnonKey != null ? rawAnonKey.replaceAll("\\s+", "") : "";

        if (!enable) {
            this.enabled = false;
            this.connected = false;
            this.configuredViaQr = false;
            this.lastError = "";
            persistConfig();
            stopPolling();
            notifyStatusChanged();
            try {
                res.put("success", true);
                res.put("message", "Cloud sync disabled. Running in 100% Local Mode.");
            } catch (Exception ignored) {}
            return res;
        }

        if (normUrl.isEmpty() || !normUrl.startsWith("https://") || cleanKey.isEmpty()) {
            try {
                res.put("success", false);
                res.put("error", "Valid HTTPS Supabase Project URL (https://...) and Anon Key are required.");
            } catch (Exception ignored) {}
            return res;
        }

        this.enabled = true;
        this.supabaseUrl = normUrl;
        this.anonKey = cleanKey;
        this.configuredViaQr = viaQr;
        this.lastError = "";
        this.checkedUnreadableCheckpoints = false;
        db.setCloudCryptoContext(this.supabaseUrl, this.anonKey, this.identity);
        this.lastUnreadableCount = db.countUnreadableRecords();

        try {
            testEndpoint(normUrl, cleanKey);
            this.connected = true;
            this.lastError = "";
            persistConfig();
            startPolling();
            notifyStatusChanged();

            // Perform immediate sync in background
            scheduleSync();

            res.put("success", true);
            res.put("connected", true);
            res.put("message", "Connected to Supabase Cloud Sync!");
        } catch (Exception e) {
            this.connected = false;
            this.lastError = e.getMessage() != null ? e.getMessage() : "Connection failed";
            persistConfig();
            notifyStatusChanged();
            try {
                res.put("success", false);
                res.put("connected", false);
                res.put("error", this.lastError);
            } catch (Exception ignored) {}
        }
        return res;
    }

    public boolean isEnabled() {
        return enabled && !supabaseUrl.isEmpty() && !anonKey.isEmpty();
    }

    public boolean isBackgroundSyncEnabled() {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .getBoolean("background_sync_enabled", false);
    }

    public void setBackgroundSyncEnabled(boolean enable) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean("background_sync_enabled", enable)
                .apply();
        if (!enable && !isForeground && isEnabled()) {
            pushPresenceAsync(false);
        } else if (enable && isEnabled()) {
            pushPresenceAsync(true);
        }
        notifyStatusChanged();
    }

    public void onAppResume() {
        isForeground = true;
        if (isEnabled()) {
            startPolling();
            pushPresenceAsync(true);
            scheduleSync();
        }
    }

    public void onAppPause() {
        isForeground = false;
        stopPolling();
        if (isEnabled() && !isBackgroundSyncEnabled()) {
            pushPresenceAsync(false);
        }
    }

    public int syncBackgroundBlocking() {
        if (!isEnabled() || !isNetworkAvailable()) return 0;
        if (isSyncing.get()) return 0;
        try {
            // 1. Minimal 1-request presence heartbeat (~95 bytes)
            try {
                pushPresenceDirect(supabaseUrl, isForeground || isBackgroundSyncEnabled());
            } catch (Exception ignored) {}

            // 2. Fast delta probe (only up to 5 latest HLCs across all groups/DMs)
            boolean hasChanges = false;
            JSONArray localGroups = db.listGroupIdsAndMeta();
            List<String> groupIds = new ArrayList<>();
            for (int i = 0; i < localGroups.length(); i++) {
                String gid = localGroups.getJSONObject(i).optString("id", "");
                if (!gid.isEmpty()) groupIds.add(gid);
            }

            if (!groupIds.isEmpty()) {
                String inClause = buildInFilter(groupIds);
                String expProbeUrl = supabaseUrl + "/rest/v1/expenses?group_id=in." + urlEnc(inClause)
                        + "&order=updated_hlc.desc&limit=5&select=group_id,updated_hlc";
                String expResp = httpRequest("GET", expProbeUrl, null, null);
                JSONArray expArr = new JSONArray(expResp);
                for (int i = 0; i < expArr.length(); i++) {
                    JSONObject row = expArr.getJSONObject(i);
                    String gid = row.optString("group_id", "");
                    String hlc = row.optString("updated_hlc", "");
                    if (!gid.isEmpty() && !hlc.isEmpty()
                            && HlcClock.compare(hlc, db.getLastSeenHlc(gid, CP_PULL)) > 0) {
                        hasChanges = true;
                        break;
                    }
                }
            }

            if (!hasChanges) {
                String dmFilter = "group_id.like." + "dm_" + deviceId + "_*" + ",group_id.like." + "dm_*_" + deviceId;
                String msgOrFilter = groupIds.isEmpty()
                        ? "(" + dmFilter + ")"
                        : "(group_id.in." + buildInFilter(groupIds) + "," + dmFilter + ")";
                String msgProbeUrl = supabaseUrl + "/rest/v1/messages?or=" + urlEnc(msgOrFilter)
                        + "&order=hlc.desc&limit=5&select=group_id,hlc";
                String msgResp = httpRequest("GET", msgProbeUrl, null, null);
                JSONArray msgArr = new JSONArray(msgResp);
                for (int i = 0; i < msgArr.length(); i++) {
                    JSONObject row = msgArr.getJSONObject(i);
                    String gid = row.optString("group_id", "");
                    String hlc = row.optString("hlc", "");
                    if (gid.isEmpty() || hlc.isEmpty()) continue;
                    String checkpointBucket = gid.startsWith("dm_") ? DM_BUCKET_ID : gid;
                    if (HlcClock.compare(hlc, db.getLastSeenHlc(checkpointBucket, CP_MSG_PULL)) > 0) {
                        hasChanges = true;
                        break;
                    }
                }
            }

            if (hasChanges) {
                return runSyncInternal();
            }

            // 3. Lightweight check for new group invites where my device_id was added on Supabase
            int newInvites = discoverCloudGroupInvites(new HashSet<>(groupIds));
            if (newInvites > 0) {
                if (listener != null) {
                    final int invCount = newInvites;
                    mainHandler.post(() -> listener.onCloudDataMerged(invCount));
                }
                return newInvites;
            }

            this.connected = true;
            this.lastError = "";
            this.lastSyncTime = nowIso();
            persistConfig();
        } catch (Exception e) {
            Log.d(TAG, "Background light probe error: " + e.getMessage());
        }
        return 0;
    }

    public void pushPresenceAsync(final boolean isOnline) {
        if (!isEnabled() || !isNetworkAvailable()) return;
        final String url = this.supabaseUrl;
        if (url.isEmpty() || this.anonKey.isEmpty()) return;
        Thread t = new Thread(() -> {
            try {
                pushPresenceDirect(url, isOnline);
            } catch (Exception e) {
                Log.d(TAG, "Presence update skipped: " + e.getMessage());
            }
        }, "cloud-presence-push");
        t.setDaemon(true);
        t.start();
    }

    private void pushPresenceDirect(String baseUrl, boolean isOnline) throws Exception {
        JSONObject row = new JSONObject();
        row.put("device_id", deviceId);
        String name = (deviceName != null && !deviceName.trim().isEmpty()) ? deviceName.trim() : "Android Peer";
        row.put("device_name", name);
        row.put("is_online", isOnline);
        row.put("last_seen_at", nowIso());
        JSONArray arr = new JSONArray();
        arr.put(row);

        Map<String, String> headers = new HashMap<>();
        headers.put("Prefer", "resolution=merge-duplicates,return=minimal");
        httpRequest("POST", baseUrl + "/rest/v1/cloud_presence?on_conflict=device_id", arr.toString(), headers);
        lastPresencePushMs = System.currentTimeMillis();
    }

    private void syncCloudPresenceInternal() {
        // Best-effort so deployments without cloud_presence table still sync groups/messages normally
        try {
            if ((System.currentTimeMillis() - lastPresencePushMs) >= 20_000L) {
                pushPresenceDirect(supabaseUrl, isForeground || isBackgroundSyncEnabled());
            }
            String pullUrl = supabaseUrl + "/rest/v1/cloud_presence?select=device_id,device_name,is_online,last_seen_at&order=last_seen_at.desc&limit=100";
            String resp = httpRequest("GET", pullUrl, null, null);
            if (resp != null && !resp.isEmpty()) {
                JSONArray remotePresence = new JSONArray(resp);
                db.upsertCloudPeersBatch(remotePresence);
            }
        } catch (Exception e) {
            Log.d(TAG, "Cloud presence sync unavailable: " + e.getMessage());
        }
    }

    private void purgeCloudExpiredMessages() {
        try {
            db.purgeExpiredMessages();
            long now = System.currentTimeMillis();
            if ((now - lastCloudPurgeMs) < 900_000L) {
                return;
            }
            lastCloudPurgeMs = now;
            Map<String, Integer> retentions = db.getAllChatRetentions();
            for (Map.Entry<String, Integer> entry : retentions.entrySet()) {
                String gid = entry.getKey();
                int ttl = entry.getValue();
                if (gid == null || gid.isEmpty() || ttl <= 0) continue;
                String cutoffIso = db.isoMinusSeconds(ttl);
                String delUrl = supabaseUrl + "/rest/v1/messages?group_id=eq." + urlEnc(gid)
                        + "&timestamp=lt." + urlEnc(cutoffIso);
                try {
                    httpRequest("DELETE", delUrl, null, null);
                } catch (Exception ex) {
                    Log.d(TAG, "Cloud expired chat cleanup deferred for " + gid + ": " + ex.getMessage());
                }
            }
            // Always prune cloud messages older than 30 days so the free DB never fills up
            String defaultCutoffIso = db.isoMinusSeconds(2592000);
            try {
                httpRequest("DELETE", supabaseUrl + "/rest/v1/messages?timestamp=lt." + urlEnc(defaultCutoffIso), null, null);
            } catch (Exception ex) {
                Log.d(TAG, "Global 30-day cloud chat cleanup deferred: " + ex.getMessage());
            }
        } catch (Exception e) {
            Log.d(TAG, "Cloud retention purge skipped: " + e.getMessage());
        }
    }

    public void purgeConversationCloudAsync(final String groupId, final int ttlSeconds) {
        if (groupId == null || groupId.isEmpty() || ttlSeconds <= 0) return;
        if (!isEnabled() || !isNetworkAvailable()) return;
        syncExecutor.execute(() -> {
            try {
                String cutoffIso = db.isoMinusSeconds(ttlSeconds);
                String delUrl = supabaseUrl + "/rest/v1/messages?group_id=eq." + urlEnc(groupId)
                        + "&timestamp=lt." + urlEnc(cutoffIso);
                httpRequest("DELETE", delUrl, null, null);
            } catch (Exception e) {
                Log.d(TAG, "Cloud chat auto-delete skipped: " + e.getMessage());
            }
        });
    }

    public void clearChatEverywhereAsync(final String groupId) {
        if (groupId == null || groupId.isEmpty()) return;
        if (!isEnabled() || !isNetworkAvailable()) return;
        syncExecutor.execute(() -> {
            try {
                String delUrl = supabaseUrl + "/rest/v1/messages?group_id=eq." + urlEnc(groupId);
                httpRequest("DELETE", delUrl, null, null);
            } catch (Exception e) {
                Log.d(TAG, "Cloud chat clear skipped: " + e.getMessage());
            }
        });
    }

    public void shutdown() {
        stopPolling();
        if (networkCallback != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm != null) cm.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {}
        }
        syncExecutor.shutdownNow();
    }

    private void registerNetworkCallback() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm == null) return;
                NetworkRequest req = new NetworkRequest.Builder()
                        .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                        .build();
                networkCallback = new ConnectivityManager.NetworkCallback() {
                    @Override
                    public void onAvailable(Network network) {
                        if (isEnabled() && isForeground) {
                            scheduleSync();
                        }
                    }
                };
                cm.registerNetworkCallback(req, networkCallback);
            } catch (Exception ignored) {}
        }
    }

    private synchronized void startPolling() {
        if (poller != null && !poller.isShutdown()) return;
        if (!isEnabled() || !isForeground) return;
        poller = Executors.newSingleThreadScheduledExecutor();
        poller.scheduleWithFixedDelay(() -> {
            if (isEnabled() && isForeground && isNetworkAvailable()) {
                runSyncInternal();
            }
        }, 25, 25, TimeUnit.SECONDS);
    }

    private synchronized void stopPolling() {
        if (poller != null) {
            poller.shutdownNow();
            poller = null;
        }
    }

    public void scheduleSync() {
        if (!isEnabled()) return;
        if (isSyncing.get()) {
            pendingSync.set(true);
            return;
        }
        syncExecutor.execute(this::runSyncInternal);
    }

    public JSONObject syncNowBlocking() {
        JSONObject out = new JSONObject();
        if (!isEnabled()) {
            try {
                out.put("success", false);
                out.put("error", "Supabase Cloud Sync is not enabled");
            } catch (Exception ignored) {}
            return out;
        }
        if (!isNetworkAvailable()) {
            try {
                out.put("success", false);
                out.put("error", "Device is currently offline. Changes remain queued locally.");
            } catch (Exception ignored) {}
            return out;
        }
        int merged = runSyncInternal();
        try {
            out.put("success", lastError == null || lastError.isEmpty());
            out.put("synced", merged);
            out.put("lastSyncTime", lastSyncTime);
            if (lastError != null && !lastError.isEmpty()) out.put("error", lastError);
        } catch (Exception ignored) {}
        return out;
    }

    private int runSyncInternal() {
        if (!isEnabled() || !isNetworkAvailable()) return 0;
        if (!isSyncing.compareAndSet(false, true)) {
            pendingSync.set(true);
            return 0;
        }

        int totalMerged = 0;
        try {
            db.setCloudCryptoContext(supabaseUrl, anonKey, identity);
            totalMerged += db.healEncryptedRecords();
            if (!checkedUnreadableCheckpoints) {
                checkedUnreadableCheckpoints = true;
                db.resetCheckpointsForUnreadableRecords(CP_PULL, CP_MSG_PULL, DM_BUCKET_ID, ZERO_HLC);
            }
            if (!repairedUnpaddedHlc) {
                repairedUnpaddedHlc = true;
                db.repairUnpaddedHlcCheckpoints(ZERO_HLC);
            }
            SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            boolean needsRepairMigration = !prefs.getBoolean(PREF_CLOUD_E2EE_REPAIR, false);
            if (needsRepairMigration) {
                db.resetAllCloudPushCheckpoints(CP_PUSH, CP_MSG_PUSH, DM_BUCKET_ID, ZERO_HLC);
            }
            long syncSeqAtStart = db.getLocalMutationSeq();

            // 0. Purge expired disappearing chats locally & in Supabase before pulling
            purgeCloudExpiredMessages();

            // 1. Gather local groups (lightweight query — avoids loading all expenses twice)
            JSONArray localGroups = db.listGroupIdsAndMeta();
            List<String> groupIds = new ArrayList<>();
            Map<String, JSONObject> localGroupMap = new HashMap<>();
            for (int i = 0; i < localGroups.length(); i++) {
                JSONObject g = localGroups.getJSONObject(i);
                String gid = g.getString("id");
                groupIds.add(gid);
                localGroupMap.put(gid, g);
            }

            // =========================================================================
            // PHASE 1: PULL REMOTE -> LOCAL FIRST (preserves remote renames & claims!)
            // =========================================================================
            if (!groupIds.isEmpty()) {
                String inClause = buildInFilter(groupIds);

                // 1a. Pull groups metadata
                String gResp = httpRequest("GET", supabaseUrl + "/rest/v1/groups?id=in." + urlEnc(inClause) + "&select=*", null, null);
                JSONArray remoteGroups = new JSONArray(gResp);
                for (int i = 0; i < remoteGroups.length(); i++) {
                    JSONObject rg = remoteGroups.getJSONObject(i);
                    String gid = optNonNullString(rg, "id", "");
                    String gName = optNonNullString(rg, "name", "");
                    String remoteUpdatedHlc = optNonNullString(rg, "updated_hlc", "");
                    String localUpdatedHlc = db.getGroupUpdatedHlc(gid);
                    if (!remoteUpdatedHlc.isEmpty()) hlcClock.update(remoteUpdatedHlc);
                    String oldName = db.getGroupName(gid);
                    db.upsertGroupInfo(gid, gName, optNonNullString(rg, "created_by", ""), optNonNullString(rg, "created_at", ""), remoteUpdatedHlc);
                    if (rg.has("group_type") || rg.has("icon") || rg.has("trip_start") || rg.has("trip_end")) {
                        if (db.upsertGroupMetaFromRemote(
                                gid,
                                optNonNullString(rg, "group_type", "other"),
                                optNonNullString(rg, "icon", ""),
                                optNonNullString(rg, "trip_start", ""),
                                optNonNullString(rg, "trip_end", ""),
                                remoteUpdatedHlc,
                                localUpdatedHlc
                        )) {
                            totalMerged++;
                        }
                    }
                    if (!gName.isEmpty() && !gName.equals(oldName) && !remoteUpdatedHlc.isEmpty() && HlcClock.compare(remoteUpdatedHlc, localUpdatedHlc) > 0) {
                        totalMerged++;
                    }
                }

                // 1b. Pull member_removals (optional table, graceful fallback with 60s retry)
                Map<String, Set<String>> removedSetByGroup = new HashMap<>();
                boolean tryRemPull = cloudSupportsMemberRemovals || System.currentTimeMillis() >= cloudMemberRemovalsRetryAfterMs;
                if (tryRemPull) {
                    try {
                        String remResp = httpRequest("GET", supabaseUrl + "/rest/v1/member_removals?group_id=in." + urlEnc(inClause) + "&select=*", null, null);
                        cloudSupportsMemberRemovals = true;
                        cloudMemberRemovalsRetryAfterMs = 0L;
                        JSONArray remArr = new JSONArray(remResp);
                        for (int i = 0; i < remArr.length(); i++) {
                            JSONObject rem = remArr.getJSONObject(i);
                            String rGid = rem.optString("group_id", "");
                            String rMemId = rem.optString("member_id", "");
                            String rDevId = rem.optString("device_id", "");
                            String rName = rem.optString("name", "Member");
                            String rBy = rem.optString("removed_by", "");
                            String rAt = rem.optString("removed_at", "");
                            if (db.applyRemoteMemberRemoval(rGid, rMemId, rDevId, rName, rBy, rAt, deviceId)) {
                                totalMerged++;
                            }
                            if (!rGid.isEmpty() && !rDevId.isEmpty()) {
                                removedSetByGroup.computeIfAbsent(rGid, k -> new HashSet<>()).add(rDevId);
                            }
                        }
                    } catch (Exception remErr) {
                        String rMsg = String.valueOf(remErr.getMessage());
                        if (rMsg.contains("PGRST205") || rMsg.contains("does not exist") || rMsg.contains("HTTP 404") || rMsg.contains("missing")) {
                            cloudSupportsMemberRemovals = false;
                            cloudMemberRemovalsRetryAfterMs = System.currentTimeMillis() + 60_000L;
                        }
                    }
                }

                // 1c. Pull members
                String mResp = httpRequest("GET", supabaseUrl + "/rest/v1/members?group_id=in." + urlEnc(inClause) + "&select=*", null, null);
                JSONArray remoteMembers = new JSONArray(mResp);
                for (int i = 0; i < remoteMembers.length(); i++) {
                    JSONObject rm = remoteMembers.getJSONObject(i);
                    String rmGid = rm.getString("group_id");
                    String rmDev = rm.getString("device_id");
                    if (db.getGroup(rmGid) == null) continue;
                    Set<String> remSet = removedSetByGroup.get(rmGid);
                    if (remSet != null && remSet.contains(rmDev)) continue;
                    db.upsertMember(
                            rm.optString("id", null),
                            rmGid,
                            rm.getString("name"),
                            rmDev,
                            rm.optString("joined_at", null)
                    );
                }

                // Prune any groups this device left or was removed from during pull
                List<String> remainingGids = new ArrayList<>();
                for (String gid : groupIds) {
                    if (db.getGroup(gid) != null) remainingGids.add(gid);
                }
                groupIds = remainingGids;

                // 1c/1d. Batch-probe which groups actually have remote changes before per-group delta pulls
                Set<String> expChangedGroups = probeChangedGroups(groupIds, "expenses", "updated_hlc", CP_PULL);
                Set<String> msgChangedGroups = probeChangedGroups(groupIds, "messages", "hlc", CP_MSG_PULL);

                for (String gid : groupIds) {
                    try {
                    if (expChangedGroups == null || expChangedGroups.contains(gid)) {
                        String pullHlc = db.getLastSeenHlc(gid, CP_PULL);
                        boolean more = true;
                        String maxPulledHlc = pullHlc;

                        while (more) {
                            String expUrl = supabaseUrl + "/rest/v1/expenses?group_id=eq." + urlEnc(gid)
                                    + "&updated_hlc=gt." + urlEnc(maxPulledHlc)
                                    + "&order=updated_hlc.asc&limit=500&select=*";
                            String expResp = httpRequest("GET", expUrl, null, null);
                            JSONArray expArr = new JSONArray(expResp);
                            if (expArr.length() == 0) {
                                more = false;
                                break;
                            }

                            // Normalize & decrypt fields so DatabaseHelper.mergeExpensesBatch handles them cleanly
                            JSONArray decryptedExpArr = new JSONArray();
                            for (int i = 0; i < expArr.length(); i++) {
                                JSONObject e = expArr.getJSONObject(i);
                                boolean isDel = (e.optInt("deleted", 0) == 1) || e.optBoolean("deleted", false);
                                e.put("deleted", isDel);
                                String uHlc = e.optString("updated_hlc", "");
                                if (HlcClock.compare(uHlc, maxPulledHlc) > 0) {
                                    maxPulledHlc = uHlc;
                                }
                                decryptedExpArr.put(MessageCrypto.decryptExpenseFromCloud(e, gid, supabaseUrl, anonKey));
                            }

                            totalMerged += db.mergeExpensesBatch(hlcClock, gid, decryptedExpArr);
                            db.updateCheckpoint(gid, CP_PULL, maxPulledHlc);

                            if (expArr.length() < 500) {
                                more = false;
                            }
                        }
                    }

                    // 1d. Pull incremental messages per group
                    if (msgChangedGroups == null || msgChangedGroups.contains(gid)) {
                        String msgPullHlc = db.getLastSeenHlc(gid, CP_MSG_PULL);
                        boolean moreMsgs = true;
                        String maxMsgHlc = msgPullHlc;

                        while (moreMsgs) {
                            String msgUrl = supabaseUrl + "/rest/v1/messages?group_id=eq." + urlEnc(gid)
                                    + "&hlc=gt." + urlEnc(maxMsgHlc)
                                    + "&order=hlc.asc&limit=500&select=*";
                            String msgResp = httpRequest("GET", msgUrl, null, null);
                            JSONArray msgArr = new JSONArray(msgResp);
                            if (msgArr.length() == 0) {
                                moreMsgs = false;
                                break;
                            }
                            JSONArray decryptedMsgs = new JSONArray();
                            for (int i = 0; i < msgArr.length(); i++) {
                                JSONObject rawMsg = msgArr.getJSONObject(i);
                                String h = rawMsg.optString("hlc", "");
                                if (HlcClock.compare(h, maxMsgHlc) > 0) maxMsgHlc = h;
                                decryptedMsgs.put(MessageCrypto.decryptMessageFromCloud(rawMsg, gid, supabaseUrl, anonKey, identity, null));
                            }
                            totalMerged += db.mergeMessagesBatch(hlcClock, gid, decryptedMsgs);
                            db.updateCheckpoint(gid, CP_MSG_PULL, maxMsgHlc);

                            if (msgArr.length() < 500) {
                                moreMsgs = false;
                            }
                        }
                    }
                    } catch (Exception grpPullErr) {
                        Log.w(TAG, "Cloud pull skipped for group " + gid + ": " + grpPullErr.getMessage());
                    }
                }
            }

            // 1e. Pull Direct Messages (DMs involving this deviceId)
            String dmPullHlc = db.getLastSeenHlc(DM_BUCKET_ID, CP_MSG_PULL);
            boolean moreDms = true;
            String maxDmHlc = dmPullHlc;
            while (moreDms) {
                String orFilter = "(group_id.like." + "dm_" + deviceId + "_*" + ",group_id.like." + "dm_*_" + deviceId + ")";
                String dmUrl = supabaseUrl + "/rest/v1/messages?or=" + urlEnc(orFilter)
                        + "&hlc=gt." + urlEnc(maxDmHlc)
                        + "&order=hlc.asc&limit=500&select=*";
                String dmResp = httpRequest("GET", dmUrl, null, null);
                JSONArray dmArr = new JSONArray(dmResp);
                if (dmArr.length() == 0) {
                    moreDms = false;
                    break;
                }
                Map<String, JSONArray> byConv = new HashMap<>();
                for (int i = 0; i < dmArr.length(); i++) {
                    JSONObject m = dmArr.getJSONObject(i);
                    String convId = m.optString("group_id", "");
                    String h = m.optString("hlc", "");
                    if (HlcClock.compare(h, maxDmHlc) > 0) maxDmHlc = h;
                    if (!convId.isEmpty() && DatabaseHelper.isDirectConversationParticipant(convId, deviceId)) {
                        String peerPub = getDmPeerPublicKey(convId);
                        byConv.computeIfAbsent(convId, k -> new JSONArray())
                                .put(MessageCrypto.decryptMessageFromCloud(m, convId, supabaseUrl, anonKey, identity, peerPub));
                    }
                }
                for (Map.Entry<String, JSONArray> entry : byConv.entrySet()) {
                    totalMerged += db.mergeMessagesBatch(hlcClock, entry.getKey(), entry.getValue());
                }
                db.updateCheckpoint(DM_BUCKET_ID, CP_MSG_PULL, maxDmHlc);
                if (dmArr.length() < 500) moreDms = false;
            }

            // 1f. Discover cloud group invites where my device_id was added on Supabase
            totalMerged += discoverCloudGroupInvites(new HashSet<>(groupIds));

            // =========================================================================
            // PHASE 2: PUSH LOCAL DELTAS -> SUPABASE (skipped cleanly when idle)
            // =========================================================================
            long prePushSeq = db.getLocalMutationSeq();
            if (needsRepairMigration || prePushSeq != lastSyncedMutationSeq || totalMerged > 0) {
                for (String gid : groupIds) {
                    try {
                String pushHlc = db.getLastSeenHlc(gid, CP_PUSH);
                String groupPushHlc = db.getLastSeenHlc(gid, CP_GROUP_PUSH);
                JSONObject gInfo = db.getGroup(gid);

                // 2a. Upsert group info + meta if new, renamed, or customized
                if (gInfo != null) {
                    String gUpdatedHlc = gInfo.optString("updated_hlc", "");
                    if (ZERO_HLC.equals(groupPushHlc) || (!gUpdatedHlc.isEmpty() && HlcClock.compare(gUpdatedHlc, groupPushHlc) > 0)) {
                        JSONObject gRow = new JSONObject();
                        gRow.put("id", gInfo.getString("id"));
                        gRow.put("name", gInfo.getString("name"));
                        gRow.put("created_by", gInfo.optString("created_by", deviceId));
                        gRow.put("created_at", gInfo.optString("created_at", nowIso()));
                        gRow.put("updated_hlc", gUpdatedHlc);
                        boolean tryGroupMeta = cloudSupportsGroupMeta || System.currentTimeMillis() >= cloudGroupMetaRetryAfterMs;
                        if (tryGroupMeta) {
                            gRow.put("group_type", gInfo.optString("group_type", "other"));
                            gRow.put("icon", gInfo.optString("icon", ""));
                            gRow.put("trip_start", gInfo.optString("trip_start", ""));
                            gRow.put("trip_end", gInfo.optString("trip_end", ""));
                        }

                        Map<String, String> h = new HashMap<>();
                        h.put("Prefer", "resolution=merge-duplicates,return=minimal");
                        try {
                            JSONArray gBatch = new JSONArray();
                            gBatch.put(gRow);
                            httpRequest("POST", supabaseUrl + "/rest/v1/groups?on_conflict=id", gBatch.toString(), h);
                            if (tryGroupMeta) {
                                cloudSupportsGroupMeta = true;
                                cloudGroupMetaRetryAfterMs = 0L;
                            }
                        } catch (Exception metaErr) {
                            String errMsg = String.valueOf(metaErr.getMessage());
                            if (tryGroupMeta && (errMsg.contains("PGRST204") || errMsg.contains("column") || errMsg.contains("HTTP 400"))) {
                                // Fallback gracefully until user runs the ALTER TABLE migration in supabase_schema.sql
                                cloudSupportsGroupMeta = false;
                                cloudGroupMetaRetryAfterMs = System.currentTimeMillis() + 60_000L;
                                gRow.remove("group_type");
                                gRow.remove("icon");
                                gRow.remove("trip_start");
                                gRow.remove("trip_end");
                                JSONArray fallbackBatch = new JSONArray();
                                fallbackBatch.put(gRow);
                                httpRequest("POST", supabaseUrl + "/rest/v1/groups?on_conflict=id", fallbackBatch.toString(), h);
                            } else {
                                throw metaErr;
                            }
                        }
                        if (!gUpdatedHlc.isEmpty()) {
                            db.updateCheckpoint(gid, CP_GROUP_PUSH, gUpdatedHlc);
                        } else {
                            db.updateCheckpoint(gid, CP_GROUP_PUSH, hlcClock.tick());
                        }
                    }
                }

                // 2b. Upsert members safely
                // Push self with merge-duplicates (so name updates sync), others with ignore-duplicates
                JSONArray localMembers = db.listMembers(gid);
                JSONArray selfMembers = new JSONArray();
                JSONArray otherMembers = new JSONArray();
                for (int i = 0; i < localMembers.length(); i++) {
                    JSONObject m = localMembers.getJSONObject(i);
                    JSONObject mRow = new JSONObject();
                    mRow.put("id", m.getString("id"));
                    mRow.put("group_id", m.getString("group_id"));
                    mRow.put("name", m.getString("name"));
                    mRow.put("device_id", m.getString("device_id"));
                    mRow.put("joined_at", m.optString("joined_at", nowIso()));
                    if (deviceId.equals(m.optString("device_id"))) {
                        selfMembers.put(mRow);
                    } else {
                        otherMembers.put(mRow);
                    }
                }
                if (otherMembers.length() > 0) {
                    // Omit on_conflict so Postgres ON CONFLICT DO NOTHING skips both PK(id) and UNIQUE(group_id, device_id) races
                    Map<String, String> hIgnore = new HashMap<>();
                    hIgnore.put("Prefer", "resolution=ignore-duplicates,return=minimal");
                    httpRequest("POST", supabaseUrl + "/rest/v1/members", otherMembers.toString(), hIgnore);
                }
                if (selfMembers.length() > 0) {
                    Map<String, String> hMerge = new HashMap<>();
                    hMerge.put("Prefer", "resolution=merge-duplicates,return=minimal");
                    httpRequest("POST", supabaseUrl + "/rest/v1/members?on_conflict=group_id,device_id", selfMembers.toString(), hMerge);
                }

                // 2c. Push incremental expenses
                JSONArray allLocalExp = db.listExpenses(gid, true);
                List<JSONObject> toPushExp = new ArrayList<>();
                String maxPushedHlc = pushHlc;
                for (int i = 0; i < allLocalExp.length(); i++) {
                    JSONObject exp = allLocalExp.getJSONObject(i);
                    String uHlc = exp.optString("updated_hlc", exp.optString("hlc", ""));
                    String rawDesc = exp.optString("description", "");
                    if (DatabaseHelper.isEncryptedOrPlaceholder(rawDesc)) {
                        if (HlcClock.compare(uHlc, maxPushedHlc) > 0) maxPushedHlc = uHlc;
                        continue;
                    }
                    if (ZERO_HLC.equals(pushHlc) || HlcClock.compare(uHlc, pushHlc) > 0) {
                        JSONObject row = new JSONObject();
                        row.put("id", exp.getString("id"));
                        row.put("group_id", gid);
                        row.put("description", rawDesc);
                        row.put("amount", exp.getDouble("amount"));
                        row.put("paid_by", exp.getString("paid_by"));
                        row.put("split_between", exp.get("split_between").toString());
                        row.put("category", exp.optString("category", "General"));
                        row.put("date", exp.optString("date", ""));
                        row.put("created_by_device", exp.optString("created_by_device", deviceId));
                        row.put("hlc", exp.optString("hlc", uHlc));
                        row.put("deleted", exp.optBoolean("deleted", false) ? 1 : 0);
                        row.put("updated_hlc", uHlc);
                        toPushExp.add(MessageCrypto.encryptExpenseForCloud(row, gid, supabaseUrl, anonKey));
                        if (HlcClock.compare(uHlc, maxPushedHlc) > 0) maxPushedHlc = uHlc;
                    }
                }

                if (!toPushExp.isEmpty()) {
                    pushInBatches(supabaseUrl + "/rest/v1/expenses?on_conflict=id", toPushExp, "resolution=merge-duplicates,return=minimal");
                    db.updateCheckpoint(gid, CP_PUSH, maxPushedHlc);
                }

                // 2d. Push incremental messages
                String msgPushHlc = db.getLastSeenHlc(gid, CP_MSG_PUSH);
                JSONArray localMsgs = db.listMessages(gid);
                List<JSONObject> toPushMsgs = new ArrayList<>();
                String maxPushedMsgHlc = msgPushHlc;
                for (int i = 0; i < localMsgs.length(); i++) {
                    JSONObject m = localMsgs.getJSONObject(i);
                    String h = m.optString("hlc", "");
                    String rawMsgText = m.optString("text", "");
                    if (DatabaseHelper.isEncryptedOrPlaceholder(rawMsgText)) {
                        if (HlcClock.compare(h, maxPushedMsgHlc) > 0) maxPushedMsgHlc = h;
                        continue;
                    }
                    if (ZERO_HLC.equals(msgPushHlc) || HlcClock.compare(h, msgPushHlc) > 0) {
                        toPushMsgs.add(MessageCrypto.encryptMessageForCloud(m, gid, supabaseUrl, anonKey, identity, null));
                        if (HlcClock.compare(h, maxPushedMsgHlc) > 0) maxPushedMsgHlc = h;
                    }
                }
                if (!toPushMsgs.isEmpty()) {
                    pushInBatches(supabaseUrl + "/rest/v1/messages?on_conflict=id", toPushMsgs, "resolution=merge-duplicates,return=minimal");
                    db.updateCheckpoint(gid, CP_MSG_PUSH, maxPushedMsgHlc);
                }
                    } catch (Exception grpPushErr) {
                        Log.w(TAG, "Cloud push skipped for group " + gid + ": " + grpPushErr.getMessage());
                    }
                }

            // 2e. Push Direct Messages (use v1 project/conv E2EE so DMs remain readable across reinstalls and web/cloud-only peers)
            String dmPushHlc = db.getLastSeenHlc(DM_BUCKET_ID, CP_MSG_PUSH);
            List<String> dmIds = db.listDmConversationIds();
            List<JSONObject> toPushDms = new ArrayList<>();
            String maxPushedDmHlc = dmPushHlc;
            for (String dmId : dmIds) {
                if (!DatabaseHelper.isDirectConversationParticipant(dmId, deviceId)) continue;
                JSONArray dmMsgs = db.listMessages(dmId);
                for (int i = 0; i < dmMsgs.length(); i++) {
                    JSONObject m = dmMsgs.getJSONObject(i);
                    String h = m.optString("hlc", "");
                    String rawDmText = m.optString("text", "");
                    if (DatabaseHelper.isEncryptedOrPlaceholder(rawDmText)) {
                        if (HlcClock.compare(h, maxPushedDmHlc) > 0) maxPushedDmHlc = h;
                        continue;
                    }
                    if (ZERO_HLC.equals(dmPushHlc) || HlcClock.compare(h, dmPushHlc) > 0) {
                        toPushDms.add(MessageCrypto.encryptMessageForCloud(m, dmId, supabaseUrl, anonKey, identity, null));
                        if (HlcClock.compare(h, maxPushedDmHlc) > 0) maxPushedDmHlc = h;
                    }
                }
            }
            if (!toPushDms.isEmpty()) {
                pushInBatches(supabaseUrl + "/rest/v1/messages?on_conflict=id", toPushDms, "resolution=merge-duplicates,return=minimal");
                db.updateCheckpoint(DM_BUCKET_ID, CP_MSG_PUSH, maxPushedDmHlc);
            }
            if (needsRepairMigration) {
                prefs.edit().putBoolean(PREF_CLOUD_E2EE_REPAIR, true).apply();
            }
            }
            lastSyncedMutationSeq = db.getLocalMutationSeq();
            lastUnreadableCount = db.countUnreadableRecords();

            // 3. Sync live cloud presence (online status + remote peer discovery)
            syncCloudPresenceInternal();

            this.connected = true;
            this.lastError = "";
            this.lastSyncTime = nowIso();
            persistConfig();

            if (totalMerged > 0 && listener != null) {
                final int count = totalMerged;
                mainHandler.post(() -> listener.onCloudDataMerged(count));
            }
            notifyStatusChanged();

        } catch (Exception e) {
            Log.e(TAG, "Supabase sync failed: " + e.getMessage());
            this.lastError = e.getMessage() != null ? e.getMessage() : "Sync error";
            this.connected = false;
            persistConfig();
            notifyStatusChanged();
        } finally {
            isSyncing.set(false);
            if (pendingSync.compareAndSet(true, false) && isEnabled()) {
                syncExecutor.execute(this::runSyncInternal);
            }
        }
        return totalMerged;
    }

    /**
     * Fetches remote group metadata & members from Supabase before joining so users see
     * the real group name and can claim an existing offline placeholder member slot.
     */
    public JSONObject fetchRemoteGroupPreview(String groupId) {
        JSONObject res = new JSONObject();
        if (!isEnabled()) {
            try {
                res.put("found", false);
                res.put("error", "Cloud sync is not enabled");
            } catch (Exception ignored) {}
            return res;
        }
        try {
            String gResp = httpRequest("GET", supabaseUrl + "/rest/v1/groups?id=eq." + urlEnc(groupId) + "&select=*", null, null);
            JSONArray gArr = new JSONArray(gResp);
            if (gArr.length() == 0) {
                res.put("found", false);
                res.put("error", "Group not found in cloud yet (ask creator to enable Cloud Sync first)");
                return res;
            }
            JSONObject grp = gArr.getJSONObject(0);
            String mResp = httpRequest("GET", supabaseUrl + "/rest/v1/members?group_id=eq." + urlEnc(groupId) + "&order=joined_at.asc&select=*", null, null);
            JSONArray mArr = new JSONArray(mResp);

            res.put("found", true);
            res.put("group", grp);
            res.put("members", mArr);
        } catch (Exception e) {
            try {
                res.put("found", false);
                res.put("error", e.getMessage());
            } catch (Exception ignored) {}
        }
        return res;
    }

    /**
     * Joins a group remotely, fetching cloud metadata/members first to avoid "(syncing...)"
     * and optionally claiming an existing offline placeholder member slot.
     */
    public JSONObject joinRemoteGroup(String groupId, String fallbackName, String yourName, String claimMemberId) {
        JSONObject out = new JSONObject();
        try {
            if (isEnabled() && isNetworkAvailable()) {
                JSONObject preview = fetchRemoteGroupPreview(groupId);
                if (preview.optBoolean("found", false)) {
                    JSONObject g = preview.optJSONObject("group");
                    if (g != null) {
                        String gId = optNonNullString(g, "id", groupId);
                        String remoteUpdatedHlc = optNonNullString(g, "updated_hlc", "");
                        String localUpdatedHlc = db.getGroupUpdatedHlc(gId);
                        if (!remoteUpdatedHlc.isEmpty()) hlcClock.update(remoteUpdatedHlc);
                        db.upsertGroupInfo(
                                gId,
                                optNonNullString(g, "name", fallbackName),
                                optNonNullString(g, "created_by", ""),
                                optNonNullString(g, "created_at", nowIso()),
                                remoteUpdatedHlc
                        );
                        if (g.has("group_type") || g.has("icon") || g.has("trip_start") || g.has("trip_end")) {
                            db.upsertGroupMetaFromRemote(
                                    gId,
                                    optNonNullString(g, "group_type", "other"),
                                    optNonNullString(g, "icon", ""),
                                    optNonNullString(g, "trip_start", ""),
                                    optNonNullString(g, "trip_end", ""),
                                    remoteUpdatedHlc,
                                    localUpdatedHlc
                            );
                        }
                    }
                    JSONArray mArr = preview.optJSONArray("members");
                    if (mArr != null) {
                        for (int i = 0; i < mArr.length(); i++) {
                            JSONObject rm = mArr.getJSONObject(i);
                            db.upsertMember(
                                    rm.optString("id", null),
                                    rm.optString("group_id", groupId),
                                    rm.optString("name", "Member"),
                                    rm.optString("device_id", ""),
                                    rm.optString("joined_at", nowIso())
                            );
                        }
                    }
                }
            }

            if (claimMemberId != null && !claimMemberId.trim().isEmpty()) {
                // Ensure group exists locally even if remote preview didn't exist yet
                if (db.getGroup(groupId) == null) {
                    db.joinGroup(groupId, fallbackName, deviceId, yourName);
                }
                claimMemberOnCloudAndLocal(groupId, claimMemberId.trim(), yourName);
            } else {
                db.joinGroup(groupId, fallbackName, deviceId, yourName);
            }

            if (isEnabled() && isNetworkAvailable()) {
                runSyncInternal();
            }
            out.put("success", true);
        } catch (Exception e) {
            try {
                out.put("success", false);
                out.put("error", e.getMessage());
            } catch (Exception ignored) {}
        }
        return out;
    }

    /**
     * Claims an existing member slot on Supabase (and locally), removing any redundant local stub row.
     */
    private void pushMemberRemovalCloud(JSONObject removal) {
        if (!isEnabled() || !isNetworkAvailable() || removal == null) return;
        String gid = removal.optString("group_id", "");
        if (gid.isEmpty()) return;
        String memId = removal.optString("member_id", "");
        String devId = removal.optString("device_id", "");
        if (!memId.isEmpty()) {
            try {
                httpRequest("DELETE", supabaseUrl + "/rest/v1/members?id=eq." + urlEnc(memId), null, null);
            } catch (Exception ignored) {}
        }
        if (!devId.isEmpty()) {
            try {
                httpRequest("DELETE", supabaseUrl + "/rest/v1/members?group_id=eq." + urlEnc(gid) + "&device_id=eq." + urlEnc(devId), null, null);
            } catch (Exception ignored) {}
        }
        try {
            JSONArray batch = new JSONArray();
            batch.put(removal);
            Map<String, String> h = new HashMap<>();
            h.put("Prefer", "resolution=merge-duplicates,return=minimal");
            httpRequest("POST", supabaseUrl + "/rest/v1/member_removals?on_conflict=id", batch.toString(), h);
            cloudSupportsMemberRemovals = true;
            cloudMemberRemovalsRetryAfterMs = 0L;
        } catch (Exception remErr) {
            String rMsg = String.valueOf(remErr.getMessage());
            if (rMsg.contains("PGRST205") || rMsg.contains("does not exist") || rMsg.contains("HTTP 404") || rMsg.contains("missing")) {
                cloudSupportsMemberRemovals = false;
                cloudMemberRemovalsRetryAfterMs = System.currentTimeMillis() + 60_000L;
            }
        }
    }

    public JSONObject removeMemberFromCloudAndLocal(String groupId, String targetMemberId) {
        JSONObject localRes = db.removeMemberFromGroup(groupId, targetMemberId, deviceId);
        if (!localRes.optBoolean("success", false)) {
            return localRes;
        }
        JSONObject removal = localRes.optJSONObject("removal");
        if (isEnabled() && isNetworkAvailable() && removal != null) {
            syncExecutor.execute(() -> {
                pushMemberRemovalCloud(removal);
                runSyncInternal();
            });
        }
        return localRes;
    }

    public JSONObject leaveGroupOnCloudAndLocal(String groupId) {
        JSONObject localRes = db.leaveGroup(groupId, deviceId);
        if (!localRes.optBoolean("success", false)) {
            return localRes;
        }
        JSONObject removal = localRes.optJSONObject("removal");
        if (isEnabled() && isNetworkAvailable() && removal != null) {
            syncExecutor.execute(() -> {
                pushMemberRemovalCloud(removal);
                runSyncInternal();
            });
        }
        return localRes;
    }

    public JSONObject claimMemberOnCloudAndLocal(String groupId, String targetMemberId, String myName) {
        JSONObject localRes = db.claimMemberSlot(hlcClock, groupId, targetMemberId, deviceId, myName);
        if (!localRes.optBoolean("success", false)) {
            return localRes;
        }
        if (isEnabled() && isNetworkAvailable()) {
            try {
                String removedId = localRes.optString("removedMemberId", "");
                if (!removedId.isEmpty()) {
                    httpRequest("DELETE", supabaseUrl + "/rest/v1/members?id=eq." + urlEnc(removedId), null, null);
                }
                JSONArray members = db.listMembers(groupId);
                JSONObject claimedRow = null;
                for (int i = 0; i < members.length(); i++) {
                    JSONObject m = members.getJSONObject(i);
                    if (targetMemberId.equals(m.optString("id"))) {
                        claimedRow = m;
                        break;
                    }
                }
                if (claimedRow != null) {
                    JSONArray batch = new JSONArray();
                    batch.put(claimedRow);
                    Map<String, String> h = new HashMap<>();
                    h.put("Prefer", "resolution=merge-duplicates,return=minimal");
                    httpRequest("POST", supabaseUrl + "/rest/v1/members?on_conflict=id", batch.toString(), h);
                }
                scheduleSync();
            } catch (Exception e) {
                Log.w(TAG, "Cloud claim update deferred: " + e.getMessage());
            }
        }
        return localRes;
    }

    private void pushInBatches(String endpoint, List<JSONObject> rows, String preferHeader) throws Exception {
        final int batchSize = 150;
        Map<String, String> headers = new HashMap<>();
        headers.put("Prefer", preferHeader);
        for (int i = 0; i < rows.size(); i += batchSize) {
            int end = Math.min(i + batchSize, rows.size());
            JSONArray chunk = new JSONArray();
            for (int j = i; j < end; j++) {
                chunk.put(rows.get(j));
            }
            httpRequest("POST", endpoint, chunk.toString(), headers);
        }
    }

    private void applyAuthHeaders(HttpURLConnection conn, String key) {
        conn.setRequestProperty("apikey", key);
        // Only send Bearer token when key is a JWT (eyJ...); newer sb_publishable_... keys use apikey only
        if (key != null && key.startsWith("eyJ")) {
            conn.setRequestProperty("Authorization", "Bearer " + key);
        }
    }

    private void testEndpoint(String baseUrl, String key) throws Exception {
        HttpURLConnection conn = null;
        try {
            URL u = new URL(baseUrl + "/rest/v1/groups?select=id&limit=1");
            conn = (HttpURLConnection) u.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(8000);
            applyAuthHeaders(conn, key);
            conn.setRequestProperty("Accept", "application/json");
            int code = conn.getResponseCode();
            if (code >= 200 && code < 300) {
                return;
            }
            String errBody = readStream(conn.getErrorStream());
            String detail = extractPgError(errBody);
            if (code == 404 || errBody.contains("PGRST205") || errBody.contains("does not exist")) {
                throw new Exception("Supabase tables missing! Please run supabase_schema.sql in your Supabase SQL Editor.");
            }
            if (code == 401 || code == 403) {
                throw new Exception("Supabase access denied (" + code + "): " + detail);
            }
            throw new Exception("HTTP " + code + (detail.isEmpty() ? "" : (": " + detail)));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String httpRequest(String method, String fullUrl, String body, Map<String, String> extraHeaders) throws Exception {
        HttpURLConnection conn = null;
        try {
            URL u = new URL(fullUrl);
            conn = (HttpURLConnection) u.openConnection();
            if ("PATCH".equalsIgnoreCase(method)) {
                conn.setRequestMethod("POST");
                conn.setRequestProperty("X-HTTP-Method-Override", "PATCH");
            } else {
                conn.setRequestMethod(method);
            }
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(15000);
            applyAuthHeaders(conn, anonKey);
            conn.setRequestProperty("Accept", "application/json");
            if (extraHeaders != null) {
                for (Map.Entry<String, String> entry : extraHeaders.entrySet()) {
                    conn.setRequestProperty(entry.getKey(), entry.getValue());
                }
            }
            if (body != null) {
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(body.getBytes(StandardCharsets.UTF_8));
                }
            }
            int code = conn.getResponseCode();
            if (code >= 200 && code < 300) {
                return readStream(conn.getInputStream());
            }
            String err = readStream(conn.getErrorStream());
            throw new Exception("HTTP " + code + ": " + extractPgError(err));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String extractPgError(String raw) {
        if (raw == null || raw.isEmpty()) return "Unknown error";
        try {
            JSONObject obj = new JSONObject(raw);
            if (obj.has("message")) return obj.getString("message");
            if (obj.has("hint")) return obj.getString("hint");
        } catch (Exception ignored) {}
        return raw.length() > 160 ? raw.substring(0, 160) : raw;
    }

    private String readStream(InputStream is) {
        if (is == null) return "";
        try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) {
                sb.append(line);
            }
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }

    private boolean isNetworkAvailable() {
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Network nw = cm.getActiveNetwork();
                if (nw == null) return false;
                NetworkCapabilities actNw = cm.getNetworkCapabilities(nw);
                return actNw != null && (
                        actNw.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                        actNw.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ||
                        actNw.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ||
                        actNw.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
                );
            } else {
                android.net.NetworkInfo info = cm.getActiveNetworkInfo();
                return info != null && info.isConnected();
            }
        } catch (Exception e) {
            return true;
        }
    }

    private void notifyStatusChanged() {
        if (listener != null) {
            mainHandler.post(listener::onCloudStatusChanged);
        }
    }

    private String normalizeUrl(String raw) {
        if (raw == null) return "";
        String u = raw.replaceAll("\\s+", "");
        while (u.endsWith("/")) u = u.substring(0, u.length() - 1);
        if (u.endsWith("/rest/v1")) u = u.substring(0, u.length() - "/rest/v1".length());
        return u;
    }

    private String urlEnc(String s) {
        try {
            return URLEncoder.encode(s != null ? s : "", "UTF-8");
        } catch (Exception e) {
            return s;
        }
    }

    private Set<String> probeChangedGroups(List<String> groupIds, String table, String hlcCol, String checkpointKey) {
        if (groupIds == null || groupIds.size() <= 1) return null;
        try {
            Set<String> changed = new HashSet<>();
            for (int start = 0; start < groupIds.size(); start += 12) {
                int end = Math.min(start + 12, groupIds.size());
                StringBuilder orClause = new StringBuilder("(");
                for (int i = start; i < end; i++) {
                    String gid = groupIds.get(i);
                    if (gid == null || !gid.matches("[a-zA-Z0-9_-]+")) return null;
                    String hlc = db.getLastSeenHlc(gid, checkpointKey);
                    if (hlc == null || !hlc.matches("[a-zA-Z0-9_-]+")) return null;
                    if (i > start) orClause.append(",");
                    orClause.append("and(group_id.eq.").append(gid).append(",").append(hlcCol).append(".gt.").append(hlc).append(")");
                }
                orClause.append(")");
                String probeUrl = supabaseUrl + "/rest/v1/" + table + "?or=" + urlEnc(orClause.toString()) + "&select=group_id";
                String resp = httpRequest("GET", probeUrl, null, null);
                JSONArray arr = new JSONArray(resp);
                for (int i = 0; i < arr.length(); i++) {
                    String cg = arr.getJSONObject(i).optString("group_id", "");
                    if (!cg.isEmpty()) changed.add(cg);
                }
            }
            return changed;
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * Checks Supabase members table for any groups where this device_id was already added
     * by another peer, turning them into local pending invites (zero schema changes required).
     */
    private int discoverCloudGroupInvites(Set<String> localGroupIds) {
        if (!isEnabled() || deviceId == null || deviceId.trim().isEmpty()) return 0;
        int added = 0;
        try {
            String myMembersUrl = supabaseUrl + "/rest/v1/members?device_id=eq." + urlEnc(deviceId) + "&select=group_id";
            String resp = httpRequest("GET", myMembersUrl, null, null);
            JSONArray rows = new JSONArray(resp);
            List<String> newGroupIds = new ArrayList<>();
            Set<String> seenNew = new HashSet<>();
            for (int i = 0; i < rows.length(); i++) {
                String gid = rows.getJSONObject(i).optString("group_id", "").trim();
                if (gid.isEmpty() || localGroupIds.contains(gid) || seenNew.contains(gid)) continue;
                if (db.hasInviteRecord(gid)) continue;
                seenNew.add(gid);
                newGroupIds.add(gid);
            }
            if (newGroupIds.isEmpty()) return 0;

            String gIn = buildInFilter(newGroupIds);
            String gResp = httpRequest("GET", supabaseUrl + "/rest/v1/groups?id=in." + urlEnc(gIn) + "&select=id,name,created_by", null, null);
            JSONArray gRows = new JSONArray(gResp);

            Map<String, String> inviterNames = new HashMap<>();
            List<String> missingCreatorIds = new ArrayList<>();
            for (int i = 0; i < gRows.length(); i++) {
                String creator = gRows.getJSONObject(i).optString("created_by", "").trim();
                if (creator.isEmpty() || creator.equals(deviceId) || inviterNames.containsKey(creator)) continue;
                String cachedName = db.getCloudPeerName(creator);
                if (!cachedName.isEmpty()) {
                    inviterNames.put(creator, cachedName);
                } else {
                    missingCreatorIds.add(creator);
                }
            }
            if (!missingCreatorIds.isEmpty()) {
                try {
                    String pIn = buildInFilter(missingCreatorIds);
                    String pResp = httpRequest("GET", supabaseUrl + "/rest/v1/cloud_presence?device_id=in." + urlEnc(pIn) + "&select=device_id,device_name", null, null);
                    JSONArray pRows = new JSONArray(pResp);
                    for (int i = 0; i < pRows.length(); i++) {
                        JSONObject p = pRows.getJSONObject(i);
                        String pid = p.optString("device_id", "").trim();
                        String pname = p.optString("device_name", "").trim();
                        if (!pid.isEmpty() && !pname.isEmpty()) inviterNames.put(pid, pname);
                    }
                } catch (Exception ignored) {}
            }

            for (int i = 0; i < gRows.length(); i++) {
                JSONObject g = gRows.getJSONObject(i);
                String gid = g.optString("id", "").trim();
                String gName = g.optString("name", "").trim();
                String creator = g.optString("created_by", "").trim();
                if (gid.isEmpty() || gName.isEmpty() || gName.equalsIgnoreCase("(syncing...)")) continue;
                if (localGroupIds.contains(gid) || db.hasInviteRecord(gid)) continue;
                String invName = inviterNames.getOrDefault(creator, "A friend");
                db.addPendingInvite(gid, gName, invName, creator);
                added++;
            }
        } catch (Exception e) {
            Log.d(TAG, "Cloud invite discovery skipped: " + e.getMessage());
        }
        return added;
    }

    private String buildInFilter(List<String> ids) {
        StringBuilder sb = new StringBuilder("(");
        for (int i = 0; i < ids.size(); i++) {
            if (i > 0) sb.append(",");
            sb.append(ids.get(i));
        }
        sb.append(")");
        return sb.toString();
    }

    private String getDmPeerPublicKey(String convId) {
        String peerDevId = DatabaseHelper.extractOtherDmParticipant(convId, deviceId);
        return (peerDevId != null && !peerDevId.isEmpty()) ? db.getTrustedPeerPublicKey(peerDevId) : null;
    }

    private String nowIso() {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date());
    }
}
