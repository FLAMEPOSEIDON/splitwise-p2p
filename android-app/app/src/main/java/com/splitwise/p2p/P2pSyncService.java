package com.splitwise.p2p;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Queue;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

public class P2pSyncService {
    private static final String TAG = "P2pSyncService";
    public static final String SERVICE_TYPE = "_splitwisep2p._tcp";
    public static final int SYNC_PORT = 47811;
    public static final int UDP_BEACON_PORT = 47812;

    public interface OnSyncListener {
        void onPeerFound(String name, String host, int port);
        void onPeerLost(String name);
        void onDataMerged(int count);
    }

    private final Context context;
    private final String deviceId;
    private volatile String deviceName;
    private final HlcClock hlcClock;
    private final DatabaseHelper db;
    private final DeviceIdentity identity;
    private final OnSyncListener listener;
    private final Handler mainHandler;

    private NsdManager nsdManager;
    private NsdManager.RegistrationListener registrationListener;
    private NsdManager.DiscoveryListener discoveryListener;

    private ServerSocket serverSocket;
    private DatagramSocket udpSocket;
    private final ExecutorService threadPool = Executors.newCachedThreadPool();
    private final Set<String> connectedPeers = Collections.synchronizedSet(new HashSet<>());
    private final Set<String> activePeerHosts = Collections.synchronizedSet(new HashSet<>());
    private final Map<String, PeerInfo> discoveredPeers = new ConcurrentHashMap<>();
    private final Set<P2pSessionCrypto.EncryptedChannel> activeChannels = Collections.synchronizedSet(new HashSet<>());
    private final Map<P2pSessionCrypto.EncryptedChannel, Set<String>> channelToSharedGroups = new ConcurrentHashMap<>();
    private final Map<P2pSessionCrypto.EncryptedChannel, Long> channelLastMutationSeq = new ConcurrentHashMap<>();
    private final Map<P2pSessionCrypto.EncryptedChannel, String> channelLastRemoteDigest = new ConcurrentHashMap<>();
    private final Queue<NsdServiceInfo> resolveQueue = new ConcurrentLinkedQueue<>();
    private final AtomicBoolean isResolving = new AtomicBoolean(false);

    private volatile boolean running = false;

    public static class PeerInfo {
        public String name;
        public String host;
        public int port;
        public String deviceId;

        public PeerInfo(String name, String host, int port, String deviceId) {
            this.name = name;
            this.host = host;
            this.port = port;
            this.deviceId = deviceId;
        }
    }

    public P2pSyncService(Context context, String deviceId, String deviceName, HlcClock clock, DatabaseHelper db, OnSyncListener listener) {
        this.context = context.getApplicationContext();
        this.deviceId = deviceId;
        this.deviceName = deviceName;
        this.hlcClock = clock;
        this.db = db;
        this.identity = DeviceIdentity.getInstance(this.context);
        this.listener = listener;
        this.mainHandler = new Handler(Looper.getMainLooper());
    }

    public void start() {
        running = true;
        startServer();
        startNsd();
        startUdpBeacon();
        startHeartbeat();
    }

    public void stop() {
        running = false;
        stopNsd();
        try {
            if (udpSocket != null) udpSocket.close();
        } catch (Exception ignored) {}
        try {
            if (serverSocket != null) serverSocket.close();
        } catch (Exception ignored) {}
        threadPool.shutdownNow();
    }

    private void startHeartbeat() {
        threadPool.execute(() -> {
            while (running) {
                try {
                    Thread.sleep(15000);
                    if (running) {
                        broadcastSync();
                    }
                } catch (Exception ignored) {}
            }
        });
    }

    private String sanitizeBeaconField(String s, String fallback) {
        if (s == null) return fallback;
        String clean = s.replaceAll("[:\\r\\n\\t]", " ").trim();
        return clean.isEmpty() ? fallback : clean;
    }

    private void startUdpBeacon() {
        // 1. Broadcast presence every 3s on local subnet for discovery
        threadPool.execute(() -> {
            DatagramSocket sender = null;
            try {
                sender = new DatagramSocket();
                sender.setBroadcast(true);
                while (running) {
                    try {
                        String safeName = sanitizeBeaconField(deviceName, "Peer");
                        String safeId = sanitizeBeaconField(deviceId, "");
                        String payload = "SW_BEACON:" + safeId + ":" + safeName + ":" + SYNC_PORT;
                        byte[] data = payload.getBytes(StandardCharsets.UTF_8);
                        DatagramPacket packet = new DatagramPacket(data, data.length,
                                InetAddress.getByName("255.255.255.255"), UDP_BEACON_PORT);
                        sender.send(packet);
                    } catch (Exception ignored) {}
                    Thread.sleep(3000);
                }
            } catch (Exception ignored) {
            } finally {
                if (sender != null) {
                    try { sender.close(); } catch (Exception ignored) {}
                }
            }
        });

        // 2. Listen for UDP beacons on port 47812
        threadPool.execute(() -> {
            try {
                udpSocket = new DatagramSocket(UDP_BEACON_PORT);
                udpSocket.setBroadcast(true);
                byte[] buffer = new byte[1024];
                while (running) {
                    try {
                        DatagramPacket packet = new DatagramPacket(buffer, buffer.length);
                        udpSocket.receive(packet);
                        String str = new String(packet.getData(), 0, packet.getLength(), StandardCharsets.UTF_8);
                        if (str.startsWith("SW_BEACON:")) {
                            String[] parts = str.split(":", 4);
                            if (parts.length >= 4) {
                                String remoteDevId = parts[1].trim();
                                String remoteDevName = parts[2].trim();
                                int remotePort = Integer.parseInt(parts[3].trim());
                                String remoteHost = packet.getAddress() != null ? packet.getAddress().getHostAddress() : null;

                                if (remoteHost != null && remotePort > 0 && remotePort <= 65535
                                        && !remoteDevId.isEmpty() && !remoteDevId.equals(deviceId)) {
                                    String key = "dev:" + remoteDevId;
                                    if (!discoveredPeers.containsKey(key)) {
                                        String safeName = remoteDevName.isEmpty() ? "Nearby Peer" : remoteDevName;
                                        discoveredPeers.put(key, new PeerInfo(safeName, remoteHost, remotePort, remoteDevId));
                                        mainHandler.post(() -> listener.onPeerFound(safeName, remoteHost, remotePort));
                                    }
                                    connectToPeer(remoteHost, remotePort);
                                }
                            }
                        }
                    } catch (Exception ignored) {}
                }
            } catch (Exception ignored) {
            } finally {
                if (udpSocket != null) {
                    try { udpSocket.close(); } catch (Exception ignored) {}
                }
            }
        });
    }

    public List<PeerInfo> getDiscoveredPeers() {
        return new ArrayList<>(discoveredPeers.values());
    }

    // --- 1. Encrypted TCP Server for Mesh Sync ---

    private void startServer() {
        threadPool.execute(() -> {
            try {
                serverSocket = new ServerSocket(SYNC_PORT);
                while (running) {
                    Socket socket = serverSocket.accept();
                    threadPool.execute(() -> handleConnection(socket, false, null));
                }
            } catch (Exception e) {
                if (running) {
                    try { Thread.sleep(3000); } catch (Exception ignored) {}
                    if (running) startServer();
                }
            }
        });
    }

    public void connectToPeer(String host, int port) {
        if (host == null || host.trim().isEmpty() || port <= 0 || port > 65535) return;
        String key = host.trim() + ":" + port;
        if (!activePeerHosts.add(key)) {
            return;
        }
        threadPool.execute(() -> {
            try {
                Socket socket = new Socket();
                socket.connect(new InetSocketAddress(host.trim(), port), 5000);
                handleConnection(socket, true, key);
            } catch (Exception e) {
                activePeerHosts.remove(key);
            }
        });
    }

    private List<String> getAuthorizedGroupsForChannel(P2pSessionCrypto.EncryptedChannel channel) {
        List<String> authorized = new ArrayList<>();
        try {
            Set<String> negotiated = channelToSharedGroups.get(channel);
            JSONArray myGroups = db.listGroupIdsAndMeta();
            for (int i = 0; i < myGroups.length(); i++) {
                String gid = myGroups.getJSONObject(i).getString("id");
                boolean isNeg = (negotiated != null && negotiated.contains(gid));
                boolean isMem = db.getGroupMemberDeviceIds(gid).contains(channel.remoteDeviceId);
                if (isNeg || isMem) {
                    authorized.add(gid);
                }
            }
        } catch (Exception ignored) {}
        return authorized;
    }

    public void broadcastSync() {
        threadPool.execute(() -> {
            long curSeq = db.getLocalMutationSeq();
            List<P2pSessionCrypto.EncryptedChannel> snapshot;
            synchronized (activeChannels) {
                snapshot = new ArrayList<>(activeChannels);
            }
            for (P2pSessionCrypto.EncryptedChannel ch : snapshot) {
                try {
                    sendHello(ch);
                    Long lastSeq = channelLastMutationSeq.get(ch);
                    if (lastSeq == null || lastSeq != curSeq) {
                        List<String> sharedGids = getAuthorizedGroupsForChannel(ch);
                        if (!sharedGids.isEmpty()) {
                            sendSyncDataForGroups(ch, sharedGids);
                        }
                        syncDirectChatWithPeer(ch);
                        channelLastMutationSeq.put(ch, curSeq);
                    }
                } catch (Exception ignored) {}
            }
            for (PeerInfo p : discoveredPeers.values()) {
                if (p.host != null && p.port > 0) {
                    String hostKey = p.host.trim() + ":" + p.port;
                    if (!activePeerHosts.contains(hostKey)) {
                        connectToPeer(p.host, p.port);
                    }
                }
            }
        });
    }

    public void broadcastChatMessage(String groupId, JSONObject msg) {
        if (groupId == null || groupId.isEmpty()) return;
        threadPool.execute(() -> {
            try {
                JSONObject payload = new JSONObject();
                payload.put("type", "INSTANT_CHAT");
                payload.put("deviceId", deviceId);
                payload.put("groupId", groupId);
                payload.put("message", msg);

                boolean isDm = groupId.startsWith("dm_");
                Set<String> groupMemberDevIds = isDm ? null : db.getGroupMemberDeviceIds(groupId);

                List<P2pSessionCrypto.EncryptedChannel> snapshot;
                synchronized (activeChannels) {
                    snapshot = new ArrayList<>(activeChannels);
                }
                for (P2pSessionCrypto.EncryptedChannel ch : snapshot) {
                    try {
                        String remoteDevId = ch.remoteDeviceId;
                        if (remoteDevId == null || remoteDevId.isEmpty() || remoteDevId.equals(deviceId)) continue;
                        if (isDm) {
                            if (!DatabaseHelper.getDirectChatId(deviceId, remoteDevId).equals(groupId)) continue;
                        } else {
                            Set<String> negotiated = channelToSharedGroups.get(ch);
                            boolean inShared = negotiated != null && negotiated.contains(groupId);
                            boolean inMembers = groupMemberDevIds != null && groupMemberDevIds.contains(remoteDevId);
                            if (!inShared && !inMembers) continue;
                        }
                        ch.sendJson(payload);
                    } catch (Exception ignored) {}
                }
            } catch (Exception ignored) {}
        });
    }

    public void broadcastGroupRename(JSONObject packet) {
        if (packet == null) return;
        final String groupId = packet.optString("groupId", "");
        if (groupId.isEmpty()) return;
        threadPool.execute(() -> {
            try {
                Set<String> groupMemberDevIds = db.getGroupMemberDeviceIds(groupId);
                List<P2pSessionCrypto.EncryptedChannel> snapshot;
                synchronized (activeChannels) {
                    snapshot = new ArrayList<>(activeChannels);
                }
                for (P2pSessionCrypto.EncryptedChannel ch : snapshot) {
                    try {
                        Set<String> negotiated = channelToSharedGroups.get(ch);
                        boolean inShared = negotiated != null && negotiated.contains(groupId);
                        boolean inMembers = groupMemberDevIds.contains(ch.remoteDeviceId);
                        if (inShared || inMembers) {
                            ch.sendJson(packet);
                        }
                    } catch (Exception ignored) {}
                }
            } catch (Exception ignored) {}
        });
    }

    public void broadcastMemberRemoved(JSONObject packet) {
        if (packet == null) return;
        final String groupId = packet.optString("groupId", "");
        final String targetDevId = packet.optString("deviceId", "");
        if (groupId.isEmpty()) return;
        threadPool.execute(() -> {
            try {
                Set<String> groupMemberDevIds = db.getGroupMemberDeviceIds(groupId);
                List<P2pSessionCrypto.EncryptedChannel> snapshot;
                synchronized (activeChannels) {
                    snapshot = new ArrayList<>(activeChannels);
                }
                for (P2pSessionCrypto.EncryptedChannel ch : snapshot) {
                    try {
                        Set<String> negotiated = channelToSharedGroups.get(ch);
                        boolean inShared = negotiated != null && negotiated.contains(groupId);
                        boolean inMembers = groupMemberDevIds.contains(ch.remoteDeviceId);
                        boolean isTarget = !targetDevId.isEmpty() && targetDevId.equals(ch.remoteDeviceId);
                        if (inShared || inMembers || isTarget) {
                            ch.sendJson(packet);
                        }
                    } catch (Exception ignored) {}
                }
            } catch (Exception ignored) {}
        });
    }

    private void handleMemberRemoved(P2pSessionCrypto.EncryptedChannel channel, JSONObject msg) {
        try {
            String remoteDeviceId = channel.remoteDeviceId;
            if (remoteDeviceId == null || remoteDeviceId.equals(deviceId)) return;
            String gid = msg.optString("groupId", "");
            if (gid.isEmpty() || db.getGroup(gid) == null) return;
            String targetMemId = msg.optString("memberId", "");
            String targetDevId = msg.optString("deviceId", "");
            String targetName = msg.optString("name", "Member");
            String removedAt = msg.optString("removedAt", "");
            // Verify authenticated sender is actually allowed (must match removedBy)
            if (db.applyRemoteMemberRemoval(gid, targetMemId, targetDevId, targetName, remoteDeviceId, removedAt, deviceId)) {
                mainHandler.post(() -> listener.onDataMerged(1));
            }
        } catch (Exception ignored) {}
    }

    public synchronized void updateDeviceName(String newName) {
        if (newName == null || newName.trim().isEmpty()) return;
        this.deviceName = newName.trim();
        if (running) {
            stopNsd();
            startNsd();
            broadcastSync();
        }
    }

    private void handleConnection(Socket socket, boolean isInitiator, String hostKey) {
        P2pSessionCrypto.EncryptedChannel channel = null;
        try {
            // Mandatory mutually authenticated, forward-secret ECDH + ECDSA handshake
            channel = P2pSessionCrypto.performHandshake(socket, isInitiator, deviceId, identity, db);
            activeChannels.add(channel);
            connectedPeers.add(channel.remoteDeviceId);

            sendHello(channel);

            JSONObject msg;
            while (running && (msg = channel.readJson()) != null) {
                try {
                    String type = msg.optString("type", "");
                    if ("HELLO".equals(type)) {
                        handleHello(channel, msg);
                    } else if ("SYNC_REQUEST".equals(type)) {
                        handleSyncRequest(channel, msg);
                    } else if ("SYNC_DATA".equals(type)) {
                        handleSyncData(channel, msg);
                    } else if ("GROUP_INVITE".equals(type)) {
                        handleGroupInvite(channel, msg);
                    } else if ("INSTANT_CHAT".equals(type)) {
                        handleInstantChat(channel, msg);
                    } else if ("GROUP_RENAME".equals(type)) {
                        handleGroupRename(channel, msg);
                    } else if ("MEMBER_REMOVED".equals(type)) {
                        handleMemberRemoved(channel, msg);
                    }
                } catch (Exception ignored) {}
            }
        } catch (SecurityException se) {
            Log.w(TAG, "Rejected unauthenticated/spoofed LAN peer: " + se.getMessage());
        } catch (Exception ignored) {
        } finally {
            if (hostKey != null) activePeerHosts.remove(hostKey);
            if (channel != null) {
                activeChannels.remove(channel);
                channelToSharedGroups.remove(channel);
                channelLastMutationSeq.remove(channel);
                channelLastRemoteDigest.remove(channel);
            }
            try { socket.close(); } catch (Exception ignored) {}
        }
    }

    private void handleGroupRename(P2pSessionCrypto.EncryptedChannel channel, JSONObject msg) {
        try {
            String remoteDeviceId = channel.remoteDeviceId;
            if (remoteDeviceId.equals(deviceId)) return;
            String gid = msg.getString("groupId");
            if (!db.isDeviceMemberOfGroup(gid, deviceId)) return;
            Set<String> negotiated = channelToSharedGroups.get(channel);
            if (!db.isDeviceMemberOfGroup(gid, remoteDeviceId)
                    && (negotiated == null || !negotiated.contains(gid))) {
                return;
            }
            String newName = msg.getString("name");
            String updatedHlc = msg.optString("updated_hlc", "");
            db.upsertGroupInfo(gid, newName, "", "", updatedHlc);
            mainHandler.post(() -> listener.onDataMerged(1));
        } catch (Exception ignored) {}
    }

    private void handleInstantChat(P2pSessionCrypto.EncryptedChannel channel, JSONObject msg) {
        try {
            String remoteDeviceId = channel.remoteDeviceId;
            if (remoteDeviceId.equals(deviceId)) return;
            String gid = msg.getString("groupId");
            if (!db.isDeviceAuthorizedForConversation(gid, deviceId)) return;
            if (gid.startsWith("dm_")) {
                if (!DatabaseHelper.isDirectConversationParticipant(gid, remoteDeviceId)) return;
            } else {
                Set<String> negotiated = channelToSharedGroups.get(channel);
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
        } catch (Exception ignored) {}
    }

    private void sendHello(P2pSessionCrypto.EncryptedChannel channel) {
        try {
            JSONArray groups = db.listGroupIdsAndMeta();
            JSONArray groupIds = new JSONArray();
            JSONObject groupMeta = new JSONObject();
            Set<String> sharedSet = channelToSharedGroups.get(channel);

            for (int i = 0; i < groups.length(); i++) {
                JSONObject g = groups.getJSONObject(i);
                String gid = g.getString("id");
                groupIds.put(gid);

                // Only include group metadata for groups this authenticated peer also belongs to
                boolean peerKnownMember = db.getGroupMemberDeviceIds(gid).contains(channel.remoteDeviceId)
                        || (sharedSet != null && sharedSet.contains(gid));
                if (peerKnownMember) {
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

            JSONObject hello = new JSONObject();
            hello.put("type", "HELLO");
            hello.put("deviceId", deviceId);
            hello.put("deviceName", deviceName);
            hello.put("groups", groupIds);
            hello.put("groupMeta", groupMeta);
            hello.put("syncDigest", new JSONObject(db.getGroupSyncDigests()));
            channel.sendJson(hello);
        } catch (Exception ignored) {}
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

    private void handleHello(P2pSessionCrypto.EncryptedChannel channel, JSONObject msg) {
        try {
            String remoteDeviceId = channel.remoteDeviceId;
            if (remoteDeviceId.equals(deviceId)) return;

            String remoteName = msg.optString("deviceName", null);
            if (remoteName != null && !remoteName.trim().isEmpty()) {
                db.updateMemberNameForDevice(remoteDeviceId, remoteName.trim());
            }
            for (PeerInfo p : discoveredPeers.values()) {
                if (p.deviceId == null || p.deviceId.equals(remoteDeviceId) || (p.name != null && p.name.contains(remoteDeviceId))) {
                    p.deviceId = remoteDeviceId;
                    if (remoteName != null && !remoteName.trim().isEmpty()) {
                        p.name = remoteName.trim();
                    }
                }
            }

            JSONArray remoteGroups = msg.getJSONArray("groups");
            JSONObject remoteDigestObj = msg.optJSONObject("syncDigest");
            String remoteDigest = canonicalizeSyncDigest(remoteDigestObj, remoteGroups);
            String prevRemoteDigest = channelLastRemoteDigest.get(channel);
            long curSeq = db.getLocalMutationSeq();
            Long prevSeq = channelLastMutationSeq.get(channel);
            if (remoteDigestObj != null && remoteDigest.equals(prevRemoteDigest) && prevSeq != null && prevSeq == curSeq) {
                return;
            }
            channelLastRemoteDigest.put(channel, remoteDigest);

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
            channelToSharedGroups.put(channel, sharedSet);

            // Sync direct 1-on-1 messages strictly for this authenticated peer when data changed or first connect
            if (prevSeq == null || prevSeq != curSeq || prevRemoteDigest == null) {
                syncDirectChatWithPeer(channel);
                if (!shared.isEmpty()) {
                    sendSyncDataForGroups(channel, shared);
                }
                channelLastMutationSeq.put(channel, curSeq);
            }

            if (shared.isEmpty()) return;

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
            channel.sendJson(req);
        } catch (Exception ignored) {}
    }

    private void syncDirectChatWithPeer(P2pSessionCrypto.EncryptedChannel channel) {
        try {
            String dmChatId = DatabaseHelper.getDirectChatId(deviceId, channel.remoteDeviceId);
            JSONArray dmMsgs = db.listMessages(dmChatId);
            if (dmMsgs.length() == 0) return;
            JSONObject dmPayload = new JSONObject();
            dmPayload.put("type", "SYNC_DATA");
            dmPayload.put("deviceId", deviceId);
            JSONObject groupsObj = new JSONObject();
            JSONObject dmData = new JSONObject();
            dmData.put("messages", dmMsgs);
            groupsObj.put(dmChatId, dmData);
            dmPayload.put("groups", groupsObj);
            channel.sendJson(dmPayload);
        } catch (Exception ignored) {}
    }

    private void sendSyncDataForGroups(P2pSessionCrypto.EncryptedChannel channel, List<String> groupIds) {
        try {
            JSONObject payload = new JSONObject();
            payload.put("type", "SYNC_DATA");
            payload.put("deviceId", deviceId);
            JSONObject groupsObj = new JSONObject();

            for (String gid : groupIds) {
                JSONObject gData = new JSONObject();
                gData.put("info", db.getGroup(gid));
                gData.put("members", db.listMembers(gid));
                gData.put("formerMembers", db.listFormerMembers(gid));
                gData.put("expenses", db.listExpenses(gid, true));
                gData.put("messages", db.listMessages(gid));
                groupsObj.put(gid, gData);
            }
            payload.put("groups", groupsObj);
            channel.sendJson(payload);
        } catch (Exception ignored) {}
    }

    private void handleSyncRequest(P2pSessionCrypto.EncryptedChannel channel, JSONObject msg) {
        try {
            String remoteDeviceId = channel.remoteDeviceId;
            JSONArray reqGroups = msg.getJSONArray("groups");
            JSONObject checkpoints = msg.getJSONObject("checkpoints");
            Set<String> sharedSet = channelToSharedGroups.get(channel);

            JSONObject payload = new JSONObject();
            payload.put("type", "SYNC_DATA");
            payload.put("deviceId", deviceId);
            JSONObject groupsObj = new JSONObject();

            for (int i = 0; i < reqGroups.length(); i++) {
                String gid = reqGroups.getString(i);
                if (gid.startsWith("dm_")) {
                    if (!DatabaseHelper.isDirectConversationParticipant(gid, remoteDeviceId)
                            || !DatabaseHelper.isDirectConversationParticipant(gid, deviceId)) {
                        continue;
                    }
                    JSONObject gData = new JSONObject();
                    gData.put("messages", db.listMessages(gid));
                    groupsObj.put(gid, gData);
                    continue;
                }

                if (!db.isDeviceMemberOfGroup(gid, deviceId)) continue;
                boolean peerAuthorized = (sharedSet != null && sharedSet.contains(gid))
                        || db.isDeviceMemberOfGroup(gid, remoteDeviceId);
                if (!peerAuthorized) continue;

                String since = checkpoints.optString(gid, "000000000000000-0000-0000");

                JSONObject gData = new JSONObject();
                gData.put("info", db.getGroup(gid));
                gData.put("members", db.listMembers(gid));
                gData.put("formerMembers", db.listFormerMembers(gid));

                JSONArray allExpenses = db.listExpenses(gid, true);
                JSONArray filtered = new JSONArray();
                for (int j = 0; j < allExpenses.length(); j++) {
                    JSONObject exp = allExpenses.getJSONObject(j);
                    if (HlcClock.compare(exp.getString("updated_hlc"), since) > 0) {
                        filtered.put(exp);
                    }
                }
                gData.put("expenses", filtered);
                gData.put("messages", db.listMessages(gid));
                groupsObj.put(gid, gData);
            }
            if (groupsObj.length() > 0) {
                payload.put("groups", groupsObj);
                channel.sendJson(payload);
            }
        } catch (Exception ignored) {}
    }

    private void handleSyncData(P2pSessionCrypto.EncryptedChannel channel, JSONObject msg) {
        try {
            String remoteDeviceId = channel.remoteDeviceId;
            JSONObject groupsObj = msg.getJSONObject("groups");
            int totalMerged = 0;

            Iterator<String> keys = groupsObj.keys();
            while (keys.hasNext()) {
                String gid = keys.next();
                try {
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

                    JSONArray members = gData.optJSONArray("members");
                    if (members != null) {
                        for (int i = 0; i < members.length(); i++) {
                            JSONObject m = members.getJSONObject(i);
                            db.upsertMember(m.optString("id", null), gid, m.getString("name"), m.getString("device_id"), m.optString("joined_at", null));
                        }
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
                } catch (Exception ignored) {}
            }

            final int count = totalMerged;
            if (count > 0) {
                mainHandler.post(() -> listener.onDataMerged(count));
            }
        } catch (Exception ignored) {}
    }

    private void handleGroupInvite(P2pSessionCrypto.EncryptedChannel channel, JSONObject msg) {
        try {
            String targetDeviceId = msg.optString("targetDeviceId", "");
            if (!targetDeviceId.isEmpty() && !targetDeviceId.equals(deviceId)) {
                return;
            }
            String gid = msg.getString("groupId");
            String gName = msg.getString("groupName");
            String invName = msg.getString("inviterName");
            String invDevId = channel.remoteDeviceId;
            db.addPendingInvite(gid, gName, invName, invDevId);
            mainHandler.post(() -> listener.onDataMerged(1));
        } catch (Exception ignored) {}
    }

    public void sendGroupInvite(String groupId, String groupName, String targetDeviceId) {
        threadPool.execute(() -> {
            try {
                JSONObject inv = new JSONObject();
                inv.put("type", "GROUP_INVITE");
                inv.put("groupId", groupId);
                inv.put("groupName", groupName);
                inv.put("inviterName", deviceName);
                inv.put("inviterDeviceId", deviceId);
                inv.put("targetDeviceId", targetDeviceId != null ? targetDeviceId : "");
                List<P2pSessionCrypto.EncryptedChannel> snapshot;
                synchronized (activeChannels) {
                    snapshot = new ArrayList<>(activeChannels);
                }
                for (P2pSessionCrypto.EncryptedChannel ch : snapshot) {
                    try {
                        if (targetDeviceId != null && !targetDeviceId.trim().isEmpty()
                                && !ch.remoteDeviceId.equals(targetDeviceId.trim())) {
                            continue;
                        }
                        ch.sendJson(inv);
                    } catch (Exception ignored) {}
                }
            } catch (Exception ignored) {}
        });
    }

    // --- 2. Android Network Service Discovery (mDNS) ---

    private void startNsd() {
        nsdManager = (NsdManager) context.getSystemService(Context.NSD_SERVICE);
        if (nsdManager == null) return;

        NsdServiceInfo serviceInfo = new NsdServiceInfo();
        serviceInfo.setServiceName("Splitwise-" + deviceName.replaceAll("[^a-zA-Z0-9]", "") + "-" + deviceId);
        serviceInfo.setServiceType(SERVICE_TYPE);
        serviceInfo.setPort(SYNC_PORT);

        registrationListener = new NsdManager.RegistrationListener() {
            @Override
            public void onServiceRegistered(NsdServiceInfo info) {}
            @Override
            public void onRegistrationFailed(NsdServiceInfo info, int errorCode) {}
            @Override
            public void onServiceUnregistered(NsdServiceInfo info) {}
            @Override
            public void onUnregistrationFailed(NsdServiceInfo info, int errorCode) {}
        };

        try {
            nsdManager.registerService(serviceInfo, NsdManager.PROTOCOL_DNS_SD, registrationListener);
        } catch (Exception ignored) {}

        discoveryListener = new NsdManager.DiscoveryListener() {
            @Override
            public void onDiscoveryStarted(String regType) {}

            @Override
            public void onServiceFound(NsdServiceInfo service) {
                String type = service.getServiceType();
                if (type != null && type.contains("splitwisep2p")) {
                    if (service.getServiceName() != null && service.getServiceName().contains(deviceId)) return;
                    resolveQueue.add(service);
                    processNextResolve();
                }
            }

            @Override
            public void onServiceLost(NsdServiceInfo service) {
                discoveredPeers.remove(service.getServiceName());
                mainHandler.post(() -> listener.onPeerLost(service.getServiceName()));
            }

            @Override
            public void onDiscoveryStopped(String serviceType) {}

            @Override
            public void onStartDiscoveryFailed(String serviceType, int errorCode) {}

            @Override
            public void onStopDiscoveryFailed(String serviceType, int errorCode) {}
        };

        try {
            nsdManager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, discoveryListener);
        } catch (Exception ignored) {}
    }

    private synchronized void processNextResolve() {
        if (!running || isResolving.get() || resolveQueue.isEmpty() || nsdManager == null) return;
        final NsdServiceInfo nextService = resolveQueue.poll();
        if (nextService == null) return;

        isResolving.set(true);
        try {
            nsdManager.resolveService(nextService, new NsdManager.ResolveListener() {
                @Override
                public void onResolveFailed(NsdServiceInfo serviceInfo, int errorCode) {
                    isResolving.set(false);
                    processNextResolve();
                }

                @Override
                public void onServiceResolved(NsdServiceInfo serviceInfo) {
                    try {
                        String host = serviceInfo.getHost().getHostAddress();
                        int port = serviceInfo.getPort();
                        String name = serviceInfo.getServiceName();

                        discoveredPeers.put(name, new PeerInfo(name, host, port, ""));
                        mainHandler.post(() -> listener.onPeerFound(name, host, port));

                        connectToPeer(host, port);
                    } finally {
                        isResolving.set(false);
                        processNextResolve();
                    }
                }
            });
        } catch (Exception e) {
            isResolving.set(false);
            processNextResolve();
        }
    }

    private void stopNsd() {
        if (nsdManager != null) {
            try {
                if (registrationListener != null) nsdManager.unregisterService(registrationListener);
            } catch (Exception ignored) {}
            try {
                if (discoveryListener != null) nsdManager.stopServiceDiscovery(discoveryListener);
            } catch (Exception ignored) {}
        }
    }
}
