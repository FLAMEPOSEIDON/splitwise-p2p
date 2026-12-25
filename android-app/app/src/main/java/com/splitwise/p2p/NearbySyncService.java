package com.splitwise.p2p;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import com.google.android.gms.nearby.Nearby;
import com.google.android.gms.nearby.connection.AdvertisingOptions;
import com.google.android.gms.nearby.connection.ConnectionInfo;
import com.google.android.gms.nearby.connection.ConnectionLifecycleCallback;
import com.google.android.gms.nearby.connection.ConnectionResolution;
import com.google.android.gms.nearby.connection.ConnectionsClient;
import com.google.android.gms.nearby.connection.ConnectionsStatusCodes;
import com.google.android.gms.nearby.connection.DiscoveredEndpointInfo;
import com.google.android.gms.nearby.connection.DiscoveryOptions;
import com.google.android.gms.nearby.connection.EndpointDiscoveryCallback;
import com.google.android.gms.nearby.connection.Payload;
import com.google.android.gms.nearby.connection.PayloadCallback;
import com.google.android.gms.nearby.connection.PayloadTransferUpdate;
import com.google.android.gms.nearby.connection.Strategy;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * NearbySyncService — Offline P2P Mesh Sync using Google Nearby Connections (Quick Share engine).
 * Uses Bluetooth Low Energy (BLE) for automatic zero-router peer discovery
 * and high-speed Wi-Fi Direct / Local Hotspot for payload transfer.
 */
public class NearbySyncService {
    private static final String TAG = "NearbySyncService";
    public static final String SERVICE_ID = "com.splitwise.p2p";
    public static final Strategy STRATEGY = Strategy.P2P_CLUSTER;

    public interface OnNearbySyncListener {
        void onPeerFound(String endpointId, String name);
        void onPeerConnected(String endpointId, String name);
        void onPeerDisconnected(String endpointId);
        void onDataMerged(int count);
    }

    private final Context context;
    private final String deviceId;
    private String deviceName;
    private final HlcClock hlcClock;
    private final DatabaseHelper db;
    private final DeviceIdentity identity;
    private final OnNearbySyncListener listener;
    private final Handler mainHandler;
    private final ConnectionsClient connectionsClient;

    private final Map<String, String> discoveredEndpoints = new ConcurrentHashMap<>();
    private final Map<String, String> connectedEndpoints = new ConcurrentHashMap<>();
    private final Map<String, String> endpointToDeviceId = new ConcurrentHashMap<>();
    private final Map<String, Set<String>> endpointToSharedGroups = new ConcurrentHashMap<>();
    private final Map<String, Boolean> endpointAuthenticated = new ConcurrentHashMap<>();
    private final Map<String, Long> endpointLastMutationSeq = new ConcurrentHashMap<>();
    private final Map<String, String> endpointLastRemoteDigest = new ConcurrentHashMap<>();
    private final Set<String> pendingConnections = Collections.synchronizedSet(new HashSet<>());

    private volatile boolean isRunning = false;

    public NearbySyncService(Context context, String deviceId, String deviceName, HlcClock clock, DatabaseHelper db, OnNearbySyncListener listener) {
        this.context = context.getApplicationContext();
        this.deviceId = deviceId;
        this.deviceName = deviceName;
        this.hlcClock = clock;
        this.db = db;
        this.identity = DeviceIdentity.getInstance(this.context);
        this.listener = listener;
        this.mainHandler = new Handler(Looper.getMainLooper());
        this.connectionsClient = Nearby.getConnectionsClient(this.context);
    }

    private final Runnable heartbeatRunnable = new Runnable() {
        @Override
        public void run() {
            if (isRunning) {
                if (!connectedEndpoints.isEmpty()) {
                    broadcastSync();
                }
                mainHandler.postDelayed(this, 15000);
            }
        }
    };

    public synchronized void start() {
        if (isRunning) return;
        isRunning = true;
        startAdvertising();
        startDiscovery();
        mainHandler.postDelayed(heartbeatRunnable, 15000);
    }

    public synchronized void stop() {
        isRunning = false;
        mainHandler.removeCallbacks(heartbeatRunnable);
        try {
            connectionsClient.stopAdvertising();
            connectionsClient.stopDiscovery();
            connectionsClient.stopAllEndpoints();
        } catch (Exception e) {
            Log.e(TAG, "Error stopping Nearby Connections", e);
        }
        discoveredEndpoints.clear();
        connectedEndpoints.clear();
        endpointToDeviceId.clear();
        endpointToSharedGroups.clear();
        endpointAuthenticated.clear();
        endpointLastMutationSeq.clear();
        endpointLastRemoteDigest.clear();
        pendingConnections.clear();
    }

    public synchronized void updateDeviceName(String newName) {
        if (newName == null || newName.trim().isEmpty()) return;
        this.deviceName = newName.trim();
        if (isRunning) {
            try {
                connectionsClient.stopAdvertising();
            } catch (Exception ignored) {}
            startAdvertising();
            broadcastSync();
        }
    }

    public List<JSONObject> getNearbyPeers() {
        List<JSONObject> peers = new ArrayList<>();
        for (Map.Entry<String, String> entry : connectedEndpoints.entrySet()) {
            try {
                JSONObject obj = new JSONObject();
                obj.put("id", entry.getKey());
                obj.put("name", entry.getValue());
                obj.put("deviceId", endpointToDeviceId.getOrDefault(entry.getKey(), ""));
                obj.put("type", "Quick Share (BLE/Wi-Fi Direct)");
                obj.put("connected", true);
                peers.add(obj);
            } catch (Exception ignored) {}
        }
        for (Map.Entry<String, String> entry : discoveredEndpoints.entrySet()) {
            if (!connectedEndpoints.containsKey(entry.getKey())) {
                try {
                    JSONObject obj = new JSONObject();
                    obj.put("id", entry.getKey());
                    obj.put("name", entry.getValue());
                    obj.put("deviceId", endpointToDeviceId.getOrDefault(entry.getKey(), ""));
                    obj.put("type", "Quick Share (Nearby)");
                    obj.put("connected", false);
                    peers.add(obj);
                } catch (Exception ignored) {}
            }
        }
        return peers;
    }

    // --- 1. Advertising ---

    private void startAdvertising() {
        String endpointName = deviceName + "#" + deviceId;
        AdvertisingOptions options = new AdvertisingOptions.Builder()
                .setStrategy(STRATEGY)
                .build();

        connectionsClient.startAdvertising(endpointName, SERVICE_ID, connectionLifecycleCallback, options)
                .addOnSuccessListener(unused -> Log.d(TAG, "Nearby advertising started as " + endpointName))
                .addOnFailureListener(e -> Log.e(TAG, "Nearby advertising failed: " + e.getMessage()));
    }

    // --- 2. Discovery ---

    private void startDiscovery() {
        DiscoveryOptions options = new DiscoveryOptions.Builder()
                .setStrategy(STRATEGY)
                .build();

        connectionsClient.startDiscovery(SERVICE_ID, endpointDiscoveryCallback, options)
                .addOnSuccessListener(unused -> Log.d(TAG, "Nearby discovery started"))
                .addOnFailureListener(e -> Log.e(TAG, "Nearby discovery failed: " + e.getMessage()));
    }

    private final EndpointDiscoveryCallback endpointDiscoveryCallback = new EndpointDiscoveryCallback() {
        @Override
        public void onEndpointFound(String endpointId, DiscoveredEndpointInfo info) {
            String remoteName = info.getEndpointName();
            Log.d(TAG, "Discovered nearby endpoint: " + endpointId + " (" + remoteName + ")");

            // Avoid self connection if endpoint contains our deviceId
            if (remoteName != null && remoteName.contains("#" + deviceId)) {
                return;
            }

            String cleanName = remoteName != null && remoteName.contains("#") ? remoteName.split("#")[0] : remoteName;
            String devId = (remoteName != null && remoteName.contains("#")) ? remoteName.split("#")[1] : "";
            if (!devId.isEmpty()) endpointToDeviceId.put(endpointId, devId);
            discoveredEndpoints.put(endpointId, cleanName);
            mainHandler.post(() -> listener.onPeerFound(endpointId, cleanName));

            // Deterministic initiator election to prevent simultaneous connection collision:
            // When both devices discover each other at the same moment, having both call requestConnection
            // causes Nearby Connections to reject/collide or wait for a 20-30s timeout.
            // The device with the lexicographically higher deviceId initiates the request;
            // the other device waits and auto-accepts in onConnectionInitiated.
            boolean isInitiator = devId.isEmpty() || deviceId.compareTo(devId) > 0;
            if (isInitiator && !connectedEndpoints.containsKey(endpointId) && !pendingConnections.contains(endpointId)) {
                pendingConnections.add(endpointId);
                connectionsClient.requestConnection(deviceName + "#" + deviceId, endpointId, connectionLifecycleCallback)
                        .addOnFailureListener(e -> {
                            Log.e(TAG, "Failed requesting connection to " + endpointId, e);
                            pendingConnections.remove(endpointId);
                        });
            }
        }

        @Override
        public void onEndpointLost(String endpointId) {
            Log.d(TAG, "Lost nearby endpoint: " + endpointId);
            discoveredEndpoints.remove(endpointId);
            pendingConnections.remove(endpointId);
            mainHandler.post(() -> listener.onPeerDisconnected(endpointId));
        }
    };

    // --- 3. Connection Lifecycle ---

    private final ConnectionLifecycleCallback connectionLifecycleCallback = new ConnectionLifecycleCallback() {
        @Override
        public void onConnectionInitiated(String endpointId, ConnectionInfo connectionInfo) {
            String remoteName = connectionInfo.getEndpointName();
            String cleanName = remoteName != null && remoteName.contains("#") ? remoteName.split("#")[0] : remoteName;
            String devId = (remoteName != null && remoteName.contains("#")) ? remoteName.split("#")[1] : "";
            if (!devId.isEmpty()) endpointToDeviceId.put(endpointId, devId);
            discoveredEndpoints.put(endpointId, cleanName);

            Log.d(TAG, "Nearby connection initiated with " + cleanName + " (" + endpointId + "). Auto-accepting...");
            // Hands-free P2P sync: automatically accept connection
            connectionsClient.acceptConnection(endpointId, payloadCallback);
        }

        @Override
        public void onConnectionResult(String endpointId, ConnectionResolution resolution) {
            pendingConnections.remove(endpointId);
            if (resolution.getStatus().getStatusCode() == ConnectionsStatusCodes.STATUS_OK) {
                String name = discoveredEndpoints.getOrDefault(endpointId, "Nearby Peer");
                connectedEndpoints.put(endpointId, name);
                Log.d(TAG, "Nearby connection SUCCESS with " + name + " (" + endpointId + ")");
                mainHandler.post(() -> listener.onPeerConnected(endpointId, name));

                // Exchange HELLO to start bidirectional group sync
                sendHello(endpointId);
            } else {
                Log.w(TAG, "Nearby connection failed with " + endpointId + ": " + resolution.getStatus().getStatusMessage());
            }
        }

        @Override
        public void onDisconnected(String endpointId) {
            Log.d(TAG, "Nearby disconnected from " + endpointId);
            connectedEndpoints.remove(endpointId);
            endpointToDeviceId.remove(endpointId);
            endpointToSharedGroups.remove(endpointId);
            endpointAuthenticated.remove(endpointId);
            endpointLastMutationSeq.remove(endpointId);
            endpointLastRemoteDigest.remove(endpointId);
            pendingConnections.remove(endpointId);
            mainHandler.post(() -> listener.onPeerDisconnected(endpointId));
        }
    };

    // --- 4. Payload & Sync Protocol (HELLO -> SYNC_REQUEST -> SYNC_DATA) ---

    private final PayloadCallback payloadCallback = new PayloadCallback() {
        @Override
        public void onPayloadReceived(String endpointId, Payload payload) {
            if (payload.getType() == Payload.Type.BYTES && payload.asBytes() != null) {
                String jsonStr = new String(payload.asBytes(), StandardCharsets.UTF_8);
                handleNearbyMessage(endpointId, jsonStr);
            }
        }

        @Override
        public void onPayloadTransferUpdate(String endpointId, PayloadTransferUpdate update) {}
    };

    private List<String> getAuthorizedGroupsForEndpoint(String endpointId, String peerDevId) {
        List<String> authorized = new ArrayList<>();
        if (peerDevId == null || peerDevId.isEmpty()) return authorized;
        try {
            Set<String> negotiated = endpointToSharedGroups.get(endpointId);
            JSONArray myGroups = db.listGroupIdsAndMeta();
            for (int i = 0; i < myGroups.length(); i++) {
                String gid = myGroups.getJSONObject(i).getString("id");
                boolean isNeg = (negotiated != null && negotiated.contains(gid));
                boolean isMem = db.getGroupMemberDeviceIds(gid).contains(peerDevId);
                if (isNeg || isMem) {
                    authorized.add(gid);
                }
            }
        } catch (Exception ignored) {}
        return authorized;
    }

    public void broadcastSync() {
        long curSeq = db.getLocalMutationSeq();
        for (String endpointId : connectedEndpoints.keySet()) {
            sendHello(endpointId);
            if (!Boolean.TRUE.equals(endpointAuthenticated.get(endpointId))) {
                continue;
            }
            String peerDevId = endpointToDeviceId.get(endpointId);
            if (peerDevId == null || peerDevId.isEmpty()) continue;

            Long lastSeq = endpointLastMutationSeq.get(endpointId);
            if (lastSeq != null && lastSeq == curSeq) {
                continue;
            }

            List<String> gids = getAuthorizedGroupsForEndpoint(endpointId, peerDevId);
            if (!gids.isEmpty()) {
                sendSyncDataForGroups(endpointId, gids);
            }

            try {
                String dmChatId = DatabaseHelper.getDirectChatId(deviceId, peerDevId);
                JSONArray dmMsgs = db.listMessages(dmChatId);
                if (dmMsgs.length() > 0) {
                    JSONObject dmHeader = new JSONObject();
                    dmHeader.put("type", "SYNC_DATA_HEADER");
                    dmHeader.put("deviceId", deviceId);
                    dmHeader.put("groupId", dmChatId);
                    dmHeader.put("messages", dmMsgs);
                    sendPayload(endpointId, dmHeader);
                }
            } catch (Exception ignored) {}
            endpointLastMutationSeq.put(endpointId, curSeq);
        }
    }

    public void broadcastChatMessage(String groupId, JSONObject msg) {
        if (groupId == null || groupId.isEmpty()) return;
        try {
            JSONObject payload = new JSONObject();
            payload.put("type", "INSTANT_CHAT");
            payload.put("deviceId", deviceId);
            payload.put("groupId", groupId);
            payload.put("message", msg);

            boolean isDm = groupId.startsWith("dm_");
            Set<String> groupMemberDevIds = isDm ? null : db.getGroupMemberDeviceIds(groupId);

            for (String endpointId : connectedEndpoints.keySet()) {
                if (!Boolean.TRUE.equals(endpointAuthenticated.get(endpointId))) continue;
                String peerDevId = endpointToDeviceId.get(endpointId);
                if (peerDevId == null || peerDevId.isEmpty() || peerDevId.equals(deviceId)) continue;
                if (isDm) {
                    if (!DatabaseHelper.getDirectChatId(deviceId, peerDevId).equals(groupId)) continue;
                } else {
                    Set<String> negotiated = endpointToSharedGroups.get(endpointId);
                    boolean inShared = negotiated != null && negotiated.contains(groupId);
                    boolean inMembers = groupMemberDevIds != null && groupMemberDevIds.contains(peerDevId);
                    if (!inShared && !inMembers) continue;
                }
                sendPayload(endpointId, payload);
            }
        } catch (Exception e) {
            Log.e(TAG, "Error broadcasting instant chat nearby", e);
        }
    }

    public void broadcastGroupRename(JSONObject packet) {
        if (packet == null) return;
        String groupId = packet.optString("groupId", "");
        if (groupId.isEmpty()) return;
        Set<String> groupMemberDevIds = db.getGroupMemberDeviceIds(groupId);
        for (String endpointId : connectedEndpoints.keySet()) {
            if (!Boolean.TRUE.equals(endpointAuthenticated.get(endpointId))) continue;
            String peerDevId = endpointToDeviceId.get(endpointId);
            if (peerDevId == null || peerDevId.isEmpty()) continue;
            Set<String> negotiated = endpointToSharedGroups.get(endpointId);
            if (groupMemberDevIds.contains(peerDevId) || (negotiated != null && negotiated.contains(groupId))) {
                sendPayload(endpointId, packet);
            }
        }
    }

    public void broadcastMemberRemoved(JSONObject packet) {
        if (packet == null) return;
        String groupId = packet.optString("groupId", "");
        String targetDevId = packet.optString("deviceId", "");
        if (groupId.isEmpty()) return;
        Set<String> groupMemberDevIds = db.getGroupMemberDeviceIds(groupId);
        for (String endpointId : connectedEndpoints.keySet()) {
            if (!Boolean.TRUE.equals(endpointAuthenticated.get(endpointId))) continue;
            String peerDevId = endpointToDeviceId.get(endpointId);
            if (peerDevId == null || peerDevId.isEmpty()) continue;
            Set<String> negotiated = endpointToSharedGroups.get(endpointId);
            boolean isTarget = !targetDevId.isEmpty() && targetDevId.equals(peerDevId);
            if (groupMemberDevIds.contains(peerDevId) || (negotiated != null && negotiated.contains(groupId)) || isTarget) {
                sendPayload(endpointId, packet);
            }
        }
    }

    private void handleMemberRemoved(String endpointId, JSONObject msg) {
        try {
            String remoteDeviceId = endpointToDeviceId.get(endpointId);
            if (remoteDeviceId == null || remoteDeviceId.equals(deviceId)) return;
            String gid = msg.optString("groupId", "");
            if (gid.isEmpty() || db.getGroup(gid) == null) return;
            String targetMemId = msg.optString("memberId", "");
            String targetDevId = msg.optString("deviceId", "");
            String targetName = msg.optString("name", "Member");
            String removedAt = msg.optString("removedAt", "");
            if (db.applyRemoteMemberRemoval(gid, targetMemId, targetDevId, targetName, remoteDeviceId, removedAt, deviceId)) {
                mainHandler.post(() -> listener.onDataMerged(1));
            }
        } catch (Exception e) {
            Log.e(TAG, "Error handling member removed nearby", e);
        }
    }

    private void sendPayload(String endpointId, JSONObject msg) {
        try {
            byte[] bytes = msg.toString().getBytes(StandardCharsets.UTF_8);
            connectionsClient.sendPayload(endpointId, Payload.fromBytes(bytes));
        } catch (Exception e) {
            Log.e(TAG, "Error sending payload to " + endpointId, e);
        }
    }

    private void sendHello(String endpointId) {
        try {
            JSONArray groups = db.listGroupIdsAndMeta();
            JSONArray groupIds = new JSONArray();
            JSONObject groupMeta = new JSONObject();
            String peerDevId = endpointToDeviceId.get(endpointId);
            Set<String> sharedSet = endpointToSharedGroups.get(endpointId);

            for (int i = 0; i < groups.length(); i++) {
                JSONObject g = groups.getJSONObject(i);
                String gid = g.getString("id");
                groupIds.put(gid);

                boolean peerKnown = (peerDevId != null && db.getGroupMemberDeviceIds(gid).contains(peerDevId))
                        || (sharedSet != null && sharedSet.contains(gid));
                if (peerKnown) {
                    String gName = g.optString("name", "");
                    if (!gName.isEmpty() && !gName.equalsIgnoreCase("(syncing...)")) {
                        JSONObject meta = new JSONObject();
                        meta.put("name", gName);
                        meta.put("created_by", g.optString("created_by", ""));
                        meta.put("created_at", g.optString("created_at", ""));
                        meta.put("updated_hlc", g.optString("updated_hlc", ""));
                        groupMeta.put(gid, meta);
                    }
                }
            }

            long ts = System.currentTimeMillis();
            JSONObject hello = new JSONObject();
            hello.put("type", "HELLO");
            hello.put("deviceId", deviceId);
            hello.put("deviceName", deviceName);
            hello.put("idPub", identity.getPublicKeyBase64());
            hello.put("ts", ts);
            hello.put("sig", identity.signBase64(("NB_HELLO|" + deviceId + "|" + ts).getBytes(StandardCharsets.UTF_8)));
            hello.put("groups", groupIds);
            hello.put("groupMeta", groupMeta);
            hello.put("syncDigest", new JSONObject(db.getGroupSyncDigests()));

            sendPayload(endpointId, hello);
        } catch (Exception e) {
            Log.e(TAG, "Error creating HELLO message", e);
        }
    }

    private String canonicalizeSyncDigest(JSONObject digest, JSONArray groups) {
        if (digest == null) return "legacy:" + (groups != null ? groups.toString() : "");
        try {
            List<String> keys = new ArrayList<>();
            Iterator<String> it = digest.keys();
            while (it.hasNext()) keys.add(it.next());
            Collections.sort(keys);
            StringBuilder sb = new StringBuilder();
            for (String k : keys) {
                sb.append(k).append('=').append(digest.optString(k, "")).append(';');
            }
            return sb.toString();
        } catch (Exception e) {
            return String.valueOf(digest);
        }
    }

    private void handleNearbyMessage(String endpointId, String jsonStr) {
        try {
            JSONObject msg = new JSONObject(jsonStr);
            String type = msg.optString("type");

            if ("HELLO".equals(type)) {
                handleHello(endpointId, msg);
                return;
            }
            if (!Boolean.TRUE.equals(endpointAuthenticated.get(endpointId))) {
                Log.w(TAG, "Dropped unauthenticated Nearby packet of type " + type);
                return;
            }

            if ("SYNC_REQUEST".equals(type)) {
                handleSyncRequest(endpointId, msg);
            } else if ("SYNC_DATA".equals(type)) {
                handleSyncData(endpointId, msg);
            } else if ("SYNC_DATA_HEADER".equals(type)) {
                handleSyncHeader(endpointId, msg);
            } else if ("SYNC_DATA_CHUNK".equals(type)) {
                handleSyncChunk(endpointId, msg);
            } else if ("GROUP_INVITE".equals(type)) {
                handleGroupInvite(endpointId, msg);
            } else if ("INSTANT_CHAT".equals(type)) {
                handleInstantChat(endpointId, msg);
            } else if ("GROUP_RENAME".equals(type)) {
                handleGroupRename(endpointId, msg);
            } else if ("MEMBER_REMOVED".equals(type)) {
                handleMemberRemoved(endpointId, msg);
            }
        } catch (Exception e) {
            Log.e(TAG, "Error parsing nearby message", e);
        }
    }

    private void handleGroupRename(String endpointId, JSONObject msg) {
        try {
            String remoteDeviceId = endpointToDeviceId.get(endpointId);
            if (remoteDeviceId == null || remoteDeviceId.equals(deviceId)) return;
            String gid = msg.getString("groupId");
            if (!db.isDeviceMemberOfGroup(gid, deviceId)) return;
            Set<String> negotiated = endpointToSharedGroups.get(endpointId);
            if (!db.isDeviceMemberOfGroup(gid, remoteDeviceId)
                    && (negotiated == null || !negotiated.contains(gid))) {
                return;
            }
            String newName = msg.getString("name");
            String updatedHlc = msg.optString("updated_hlc", "");
            db.upsertGroupInfo(gid, newName, "", "", updatedHlc);
            mainHandler.post(() -> listener.onDataMerged(1));
        } catch (Exception e) {
            Log.e(TAG, "Error handling group rename nearby", e);
        }
    }

    private void handleInstantChat(String endpointId, JSONObject msg) {
        try {
            String remoteDeviceId = endpointToDeviceId.get(endpointId);
            if (remoteDeviceId == null || remoteDeviceId.equals(deviceId)) return;
            String gid = msg.getString("groupId");
            if (!db.isDeviceAuthorizedForConversation(gid, deviceId)) {
                return;
            }
            if (gid.startsWith("dm_")) {
                if (!DatabaseHelper.isDirectConversationParticipant(gid, remoteDeviceId)) return;
            } else {
                Set<String> negotiated = endpointToSharedGroups.get(endpointId);
                if (!db.isDeviceMemberOfGroup(gid, remoteDeviceId)
                        && (negotiated == null || !negotiated.contains(gid))) {
                    return;
                }
            }
            JSONObject chatMsg = msg.getJSONObject("message");
            JSONArray arr = new JSONArray();
            arr.put(chatMsg);
            int count = db.mergeMessagesBatch(hlcClock, gid, arr);
            if (count > 0) {
                mainHandler.post(() -> listener.onDataMerged(count));
            }
        } catch (Exception e) {
            Log.e(TAG, "Error handling instant chat", e);
        }
    }

    private void handleHello(String endpointId, JSONObject msg) {
        try {
            String remoteDeviceId = msg.getString("deviceId");
            if (remoteDeviceId.equals(deviceId) || remoteDeviceId.trim().isEmpty()) return;

            String idPub = msg.optString("idPub", "");
            String sig = msg.optString("sig", "");
            long ts = msg.optLong("ts", 0L);
            if (idPub.isEmpty() || sig.isEmpty() || Math.abs(System.currentTimeMillis() - ts) > 300_000L) {
                Log.w(TAG, "Rejected Nearby HELLO missing valid signature/timestamp from " + remoteDeviceId);
                connectionsClient.disconnectFromEndpoint(endpointId);
                return;
            }
            byte[] signedData = ("NB_HELLO|" + remoteDeviceId + "|" + ts).getBytes(StandardCharsets.UTF_8);
            if (!DeviceIdentity.verifySignature(idPub, signedData, sig) || !db.pinOrVerifyPeerPublicKey(remoteDeviceId, idPub)) {
                Log.w(TAG, "Rejected spoofed Nearby identity for " + remoteDeviceId);
                connectionsClient.disconnectFromEndpoint(endpointId);
                return;
            }

            endpointToDeviceId.put(endpointId, remoteDeviceId);
            endpointAuthenticated.put(endpointId, Boolean.TRUE);

            String remoteName = msg.optString("deviceName", null);
            if (remoteName != null && !remoteName.trim().isEmpty()) {
                discoveredEndpoints.put(endpointId, remoteName.trim());
                connectedEndpoints.put(endpointId, remoteName.trim());
                db.updateMemberNameForDevice(remoteDeviceId, remoteName.trim());
                mainHandler.post(() -> listener.onPeerConnected(endpointId, remoteName.trim()));
            }

            JSONArray remoteGroups = msg.getJSONArray("groups");
            JSONObject remoteDigestObj = msg.optJSONObject("syncDigest");
            String remoteDigest = canonicalizeSyncDigest(remoteDigestObj, remoteGroups);
            String prevRemoteDigest = endpointLastRemoteDigest.get(endpointId);
            long curSeq = db.getLocalMutationSeq();
            Long prevSeq = endpointLastMutationSeq.get(endpointId);
            if (remoteDigestObj != null && remoteDigest.equals(prevRemoteDigest) && prevSeq != null && prevSeq == curSeq) {
                return;
            }
            endpointLastRemoteDigest.put(endpointId, remoteDigest);

            JSONArray myGroups = db.listGroupIdsAndMeta();
            Set<String> myGroupSet = new HashSet<>();
            for (int i = 0; i < myGroups.length(); i++) {
                myGroupSet.add(myGroups.getJSONObject(i).getString("id"));
            }

            JSONObject groupMeta = msg.optJSONObject("groupMeta");
            if (groupMeta != null) {
                Iterator<String> gKeys = groupMeta.keys();
                boolean anyUpdated = false;
                while (gKeys.hasNext()) {
                    String gid = gKeys.next();
                    if (!myGroupSet.contains(gid)) continue;
                    JSONObject meta = groupMeta.optJSONObject(gid);
                    if (meta != null) {
                        String gName = meta.optString("name", "");
                        if (!gName.isEmpty() && !gName.equalsIgnoreCase("(syncing...)")) {
                            db.upsertGroupInfo(gid, gName, meta.optString("created_by", ""), meta.optString("created_at", ""), meta.optString("updated_hlc", ""));
                            anyUpdated = true;
                        }
                    }
                }
                if (anyUpdated) {
                    mainHandler.post(() -> listener.onDataMerged(1));
                }
            }

            List<String> shared = new ArrayList<>();
            Set<String> sharedSet = ConcurrentHashMap.newKeySet();
            for (int i = 0; i < remoteGroups.length(); i++) {
                String gid = remoteGroups.getString(i);
                if (myGroupSet.contains(gid)) {
                    shared.add(gid);
                    sharedSet.add(gid);
                }
            }
            endpointToSharedGroups.put(endpointId, sharedSet);

            // Sync direct 1-on-1 messages & shared groups when local data changed or on initial connection
            if (prevSeq == null || prevSeq != curSeq || prevRemoteDigest == null) {
                try {
                    String dmChatId = DatabaseHelper.getDirectChatId(deviceId, remoteDeviceId);
                    JSONArray dmMsgs = db.listMessages(dmChatId);
                    if (dmMsgs.length() > 0) {
                        JSONObject dmHeader = new JSONObject();
                        dmHeader.put("type", "SYNC_DATA_HEADER");
                        dmHeader.put("deviceId", deviceId);
                        dmHeader.put("groupId", dmChatId);
                        dmHeader.put("messages", dmMsgs);
                        sendPayload(endpointId, dmHeader);
                    }
                } catch (Exception ignored) {}

                if (!shared.isEmpty()) {
                    sendSyncDataForGroups(endpointId, shared);
                }
                endpointLastMutationSeq.put(endpointId, curSeq);
            }

            if (shared.isEmpty()) return;

            // Request remote peer's latest data for shared groups
            JSONObject req = new JSONObject();
            req.put("type", "SYNC_REQUEST");
            req.put("deviceId", deviceId);
            JSONArray reqGroups = new JSONArray();
            JSONObject checkpoints = new JSONObject();

            for (String gid : shared) {
                reqGroups.put(gid);
                checkpoints.put(gid, db.getLastSeenHlc(gid, remoteDeviceId));
            }
            req.put("groups", reqGroups);
            req.put("checkpoints", checkpoints);

            sendPayload(endpointId, req);
        } catch (Exception e) {
            Log.e(TAG, "Error handling HELLO", e);
        }
    }

    private void sendSyncDataForGroups(String endpointId, List<String> groupIds) {
        try {
            for (String gid : groupIds) {
                JSONObject header = new JSONObject();
                header.put("type", "SYNC_DATA_HEADER");
                header.put("deviceId", deviceId);
                header.put("groupId", gid);
                header.put("info", db.getGroup(gid));
                header.put("members", db.listMembers(gid));
                header.put("formerMembers", db.listFormerMembers(gid));
                header.put("messages", db.listMessages(gid));
                sendPayload(endpointId, header);

                JSONArray allExpenses = db.listExpenses(gid, true);
                sendExpensesInChunks(endpointId, gid, allExpenses);
            }
        } catch (Exception e) {
            Log.e(TAG, "Error sending sync data for groups", e);
        }
    }

    private void sendExpensesInChunks(String endpointId, String gid, JSONArray allExpenses) {
        int chunkSize = 25;
        for (int i = 0; i < allExpenses.length(); i += chunkSize) {
            try {
                JSONArray chunk = new JSONArray();
                for (int j = i; j < Math.min(i + chunkSize, allExpenses.length()); j++) {
                    chunk.put(allExpenses.getJSONObject(j));
                }
                JSONObject chunkPayload = new JSONObject();
                chunkPayload.put("type", "SYNC_DATA_CHUNK");
                chunkPayload.put("deviceId", deviceId);
                chunkPayload.put("groupId", gid);
                chunkPayload.put("expenses", chunk);
                sendPayload(endpointId, chunkPayload);
            } catch (Exception ignored) {}
        }
    }

    private void handleSyncRequest(String endpointId, JSONObject msg) {
        try {
            String remoteDeviceId = endpointToDeviceId.get(endpointId);
            if (remoteDeviceId == null || remoteDeviceId.isEmpty()) return;
            Set<String> sharedSet = endpointToSharedGroups.get(endpointId);
            JSONArray reqGroups = msg.getJSONArray("groups");
            JSONObject checkpoints = msg.getJSONObject("checkpoints");

            for (int i = 0; i < reqGroups.length(); i++) {
                String gid = reqGroups.getString(i);
                if (gid.startsWith("dm_")) {
                    if (!DatabaseHelper.isDirectConversationParticipant(gid, remoteDeviceId)
                            || !DatabaseHelper.isDirectConversationParticipant(gid, deviceId)) {
                        continue;
                    }
                    JSONObject dmHeader = new JSONObject();
                    dmHeader.put("type", "SYNC_DATA_HEADER");
                    dmHeader.put("deviceId", deviceId);
                    dmHeader.put("groupId", gid);
                    dmHeader.put("messages", db.listMessages(gid));
                    sendPayload(endpointId, dmHeader);
                    continue;
                }

                if (!db.isDeviceMemberOfGroup(gid, deviceId)) continue;
                boolean peerAuthorized = (sharedSet != null && sharedSet.contains(gid))
                        || db.isDeviceMemberOfGroup(gid, remoteDeviceId);
                if (!peerAuthorized) continue;

                String since = checkpoints.optString(gid, "000000000000000-0000-0000");

                JSONObject header = new JSONObject();
                header.put("type", "SYNC_DATA_HEADER");
                header.put("deviceId", deviceId);
                header.put("groupId", gid);
                header.put("info", db.getGroup(gid));
                header.put("members", db.listMembers(gid));
                header.put("formerMembers", db.listFormerMembers(gid));
                header.put("messages", db.listMessages(gid));
                sendPayload(endpointId, header);

                JSONArray allExpenses = db.listExpenses(gid, true);
                JSONArray filtered = new JSONArray();
                for (int j = 0; j < allExpenses.length(); j++) {
                    JSONObject exp = allExpenses.getJSONObject(j);
                    if (HlcClock.compare(exp.getString("updated_hlc"), since) > 0) {
                        filtered.put(exp);
                    }
                }
                sendExpensesInChunks(endpointId, gid, filtered);
            }
        } catch (Exception e) {
            Log.e(TAG, "Error handling SYNC_REQUEST", e);
        }
    }

    private void handleSyncHeader(String endpointId, JSONObject msg) {
        try {
            String remoteDeviceId = endpointToDeviceId.get(endpointId);
            if (remoteDeviceId == null || remoteDeviceId.isEmpty()) return;
            String gid = msg.getString("groupId");
            if (gid.startsWith("dm_")) {
                if (!DatabaseHelper.isDirectConversationParticipant(gid, deviceId)
                        || !DatabaseHelper.isDirectConversationParticipant(gid, remoteDeviceId)) {
                    return;
                }
                int merged = 0;
                JSONArray messages = msg.optJSONArray("messages");
                if (messages != null && messages.length() > 0) {
                    merged = db.mergeMessagesBatch(hlcClock, gid, messages);
                }
                final int count = merged;
                if (count > 0) {
                mainHandler.post(() -> listener.onDataMerged(count));
            }
                return;
            }
            if (!db.isDeviceMemberOfGroup(gid, deviceId)) return;

            int merged = 0;
            JSONObject info = msg.optJSONObject("info");
            if (info != null) {
                String remoteUpdatedHlc = info.isNull("updated_hlc") ? "" : info.optString("updated_hlc", "");
                String localUpdatedHlc = db.getGroupUpdatedHlc(gid);
                if (!remoteUpdatedHlc.isEmpty()) hlcClock.update(remoteUpdatedHlc);
                db.upsertGroupInfo(
                        gid,
                        info.isNull("name") ? "" : info.optString("name", ""),
                        info.isNull("created_by") ? "" : info.optString("created_by", ""),
                        info.isNull("created_at") ? "" : info.optString("created_at", ""),
                        remoteUpdatedHlc
                );
                if (info.has("group_type") || info.has("icon") || info.has("trip_start") || info.has("trip_end")) {
                    String gType = info.isNull("group_type") ? "other" : info.optString("group_type", "other");
                    String gIcon = info.isNull("icon") ? "" : info.optString("icon", "");
                    String tStart = info.isNull("trip_start") ? "" : info.optString("trip_start", "");
                    String tEnd = info.isNull("trip_end") ? "" : info.optString("trip_end", "");
                    if (db.upsertGroupMetaFromRemote(gid, gType, gIcon, tStart, tEnd, remoteUpdatedHlc, localUpdatedHlc)) {
                        merged++;
                    }
                }
            }
            JSONArray formerMembers = msg.optJSONArray("formerMembers");
            if (formerMembers != null) {
                for (int i = 0; i < formerMembers.length(); i++) {
                    JSONObject fm = formerMembers.getJSONObject(i);
                    if (db.applyRemoteMemberRemoval(
                            gid,
                            fm.optString("member_id", ""),
                            fm.optString("device_id", ""),
                            fm.optString("name", "Member"),
                            fm.optString("removed_by", ""),
                            fm.optString("removed_at", ""),
                            deviceId
                    )) {
                        merged++;
                    }
                }
            }
            if (db.getGroup(gid) == null) {
                if (merged > 0) {
                    final int cOut = merged;
                    mainHandler.post(() -> listener.onDataMerged(cOut));
                }
                return;
            }
            JSONArray members = msg.optJSONArray("members");
            if (members != null) {
                for (int i = 0; i < members.length(); i++) {
                    JSONObject m = members.getJSONObject(i);
                    db.upsertMember(m.optString("id", null), gid, m.getString("name"), m.getString("device_id"), m.optString("joined_at", null));
                }
            }
            JSONArray messages = msg.optJSONArray("messages");
            if (messages != null && messages.length() > 0) {
                merged += db.mergeMessagesBatch(hlcClock, gid, messages);
            }
            final int count = merged;
            if (count > 0) {
                mainHandler.post(() -> listener.onDataMerged(count));
            }
        } catch (Exception e) {
            Log.e(TAG, "Error handling SYNC_DATA_HEADER", e);
        }
    }

    private void handleSyncChunk(String endpointId, JSONObject msg) {
        try {
            String remoteDeviceId = endpointToDeviceId.get(endpointId);
            if (remoteDeviceId == null || remoteDeviceId.isEmpty()) return;
            String gid = msg.getString("groupId");
            if (gid.startsWith("dm_") || !db.isDeviceMemberOfGroup(gid, deviceId)) return;
            JSONArray expenses = msg.optJSONArray("expenses");
            int merged = 0;
            if (expenses != null && expenses.length() > 0) {
                merged = db.mergeExpensesBatch(hlcClock, gid, expenses);
                db.updateCheckpoint(gid, remoteDeviceId, hlcClock.tick());
            }
            final int count = merged;
            if (count > 0) {
                mainHandler.post(() -> listener.onDataMerged(count));
            }
        } catch (Exception e) {
            Log.e(TAG, "Error handling SYNC_DATA_CHUNK", e);
        }
    }

    private void handleSyncData(String endpointId, JSONObject msg) {
        try {
            String remoteDeviceId = endpointToDeviceId.get(endpointId);
            if (remoteDeviceId == null || remoteDeviceId.isEmpty()) return;
            JSONObject groupsObj = msg.getJSONObject("groups");
            int totalMerged = 0;

            Iterator<String> keys = groupsObj.keys();
            while (keys.hasNext()) {
                String gid = keys.next();
                if (gid.startsWith("dm_")) {
                    if (!DatabaseHelper.isDirectConversationParticipant(gid, deviceId)
                            || !DatabaseHelper.isDirectConversationParticipant(gid, remoteDeviceId)) {
                        continue;
                    }
                    JSONObject gData = groupsObj.getJSONObject(gid);
                    JSONArray messages = gData.optJSONArray("messages");
                    if (messages != null && messages.length() > 0) {
                        totalMerged += db.mergeMessagesBatch(hlcClock, gid, messages);
                    }
                    db.updateCheckpoint(gid, remoteDeviceId, hlcClock.tick());
                    continue;
                }
                if (!db.isDeviceMemberOfGroup(gid, deviceId)) continue;

                JSONObject gData = groupsObj.getJSONObject(gid);

                JSONObject info = gData.optJSONObject("info");
                if (info != null) {
                    String remoteUpdatedHlc = info.isNull("updated_hlc") ? "" : info.optString("updated_hlc", "");
                    String localUpdatedHlc = db.getGroupUpdatedHlc(gid);
                    if (!remoteUpdatedHlc.isEmpty()) hlcClock.update(remoteUpdatedHlc);
                    db.upsertGroupInfo(
                            gid,
                            info.isNull("name") ? "" : info.getString("name"),
                            info.isNull("created_by") ? "" : info.getString("created_by"),
                            info.isNull("created_at") ? "" : info.getString("created_at"),
                            remoteUpdatedHlc
                    );
                    if (info.has("group_type") || info.has("icon") || info.has("trip_start") || info.has("trip_end")) {
                        String gType = info.isNull("group_type") ? "other" : info.optString("group_type", "other");
                        String gIcon = info.isNull("icon") ? "" : info.optString("icon", "");
                        String tStart = info.isNull("trip_start") ? "" : info.optString("trip_start", "");
                        String tEnd = info.isNull("trip_end") ? "" : info.optString("trip_end", "");
                        if (db.upsertGroupMetaFromRemote(gid, gType, gIcon, tStart, tEnd, remoteUpdatedHlc, localUpdatedHlc)) {
                            totalMerged++;
                        }
                    }
                }

                JSONArray formerMembers = gData.optJSONArray("formerMembers");
                if (formerMembers != null) {
                    for (int i = 0; i < formerMembers.length(); i++) {
                        JSONObject fm = formerMembers.getJSONObject(i);
                        if (db.applyRemoteMemberRemoval(
                                gid,
                                fm.optString("member_id", ""),
                                fm.optString("device_id", ""),
                                fm.optString("name", "Member"),
                                fm.optString("removed_by", ""),
                                fm.optString("removed_at", ""),
                                deviceId
                        )) {
                            totalMerged++;
                        }
                    }
                }
                if (db.getGroup(gid) == null) continue;

                JSONArray members = gData.getJSONArray("members");
                for (int i = 0; i < members.length(); i++) {
                    JSONObject m = members.getJSONObject(i);
                    db.upsertMember(m.optString("id", null), gid, m.getString("name"), m.getString("device_id"), m.optString("joined_at", null));
                }

                JSONArray expenses = gData.optJSONArray("expenses");
                if (expenses != null && expenses.length() > 0) {
                    totalMerged += db.mergeExpensesBatch(hlcClock, gid, expenses);
                }

                JSONArray messages = gData.optJSONArray("messages");
                if (messages != null && messages.length() > 0) {
                    totalMerged += db.mergeMessagesBatch(hlcClock, gid, messages);
                }

                db.updateCheckpoint(gid, remoteDeviceId, hlcClock.tick());
            }

            final int count = totalMerged;
            if (count > 0) {
                mainHandler.post(() -> listener.onDataMerged(count));
            }
        } catch (Exception e) {
            Log.e(TAG, "Error handling SYNC_DATA", e);
        }
    }

    private void handleGroupInvite(String endpointId, JSONObject msg) {
        try {
            String remoteDeviceId = endpointToDeviceId.get(endpointId);
            if (remoteDeviceId == null || remoteDeviceId.isEmpty()) return;
            String targetDeviceId = msg.optString("targetDeviceId", "");
            if (!targetDeviceId.isEmpty() && !targetDeviceId.equals(deviceId)) {
                return;
            }
            String gid = msg.getString("groupId");
            String gName = msg.getString("groupName");
            String invName = msg.getString("inviterName");
            db.addPendingInvite(gid, gName, invName, remoteDeviceId);
            mainHandler.post(() -> listener.onDataMerged(1));
        } catch (Exception e) {
            Log.e(TAG, "Error handling GROUP_INVITE", e);
        }
    }

    public void sendGroupInvite(String groupId, String groupName, String targetDeviceId) {
        try {
            JSONObject inv = new JSONObject();
            inv.put("type", "GROUP_INVITE");
            inv.put("groupId", groupId);
            inv.put("groupName", groupName);
            inv.put("inviterName", deviceName);
            inv.put("inviterDeviceId", deviceId);
            inv.put("targetDeviceId", targetDeviceId != null ? targetDeviceId : "");
            for (String endpointId : connectedEndpoints.keySet()) {
                if (!Boolean.TRUE.equals(endpointAuthenticated.get(endpointId))) continue;
                String peerDevId = endpointToDeviceId.get(endpointId);
                if (targetDeviceId != null && !targetDeviceId.trim().isEmpty()
                        && !targetDeviceId.trim().equals(peerDevId)) {
                    continue;
                }
                sendPayload(endpointId, inv);
            }
        } catch (Exception e) {
            Log.e(TAG, "Error sending group invite", e);
        }
    }
}
