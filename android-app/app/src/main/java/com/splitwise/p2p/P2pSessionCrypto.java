package com.splitwise.p2p;

import android.util.Base64;
import android.util.Log;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.spec.ECGenParameterSpec;

import javax.crypto.Cipher;
import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Mutually authenticated, forward-secret encrypted channel for local Wi-Fi P2P TCP sync.
 *
 * Handshake (Ephemeral P-256 ECDH + Static ECDSA identity signatures + TOFU key pinning):
 *  1. Initiator -> Responder: HS1 (devId, idPub, ephPub, nonceA)
 *  2. Responder verifies TOFU pinning, signs transcript, replies HS2 (devId, idPub, ephPub, nonceB, sigB)
 *  3. Initiator verifies sigB + TOFU pinning, signs transcript, replies HS3 (sigA)
 *  4. Responder verifies sigA + pins devId -> idPub
 *
 * Post-handshake transport:
 *  Length-prefixed binary frames encrypted with AES-256-GCM using directional HKDF keys and
 *  strictly monotonic 64-bit sequence nonces + AAD (prevents sniffing, MITM, spoofing & replay).
 */
public final class P2pSessionCrypto {
    private static final String TAG = "P2pSessionCrypto";
    private static final String PROTO = "SW_E2EE_1";
    private static final int MAX_HANDSHAKE_LINE_BYTES = 16 * 1024;
    private static final int MAX_FRAME_BYTES = 4 * 1024 * 1024;
    private static final int GCM_TAG_BITS = 128;
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();

    private P2pSessionCrypto() {}

    public static final class EncryptedChannel {
        public final String remoteDeviceId;
        public final String remotePublicKey;
        private final SecretKeySpec sendKey;
        private final SecretKeySpec recvKey;
        private final byte sendDir;
        private final byte recvDir;
        private final DataInputStream in;
        private final DataOutputStream out;
        private final Cipher sendCipher;
        private final Cipher recvCipher;
        private long sendSeq = 1L;
        private long recvSeq = 1L;

        EncryptedChannel(
                String remoteDeviceId,
                String remotePublicKey,
                SecretKeySpec sendKey,
                SecretKeySpec recvKey,
                boolean isInitiator,
                BufferedInputStream bis,
                BufferedOutputStream bos
        ) throws Exception {
            this.remoteDeviceId = remoteDeviceId;
            this.remotePublicKey = remotePublicKey;
            this.sendKey = sendKey;
            this.recvKey = recvKey;
            this.sendDir = isInitiator ? (byte) 0x01 : (byte) 0x02;
            this.recvDir = isInitiator ? (byte) 0x02 : (byte) 0x01;
            this.in = new DataInputStream(bis);
            this.out = new DataOutputStream(bos);
            this.sendCipher = Cipher.getInstance("AES/GCM/NoPadding");
            this.recvCipher = Cipher.getInstance("AES/GCM/NoPadding");
        }

        public synchronized void sendJson(JSONObject msg) throws Exception {
            byte[] plain = msg.toString().getBytes(StandardCharsets.UTF_8);
            long seq = sendSeq++;
            byte[] iv = buildIv(sendDir, seq);
            byte[] aad = buildAad(sendDir, seq);

            sendCipher.init(Cipher.ENCRYPT_MODE, sendKey, new GCMParameterSpec(GCM_TAG_BITS, iv));
            sendCipher.updateAAD(aad);
            byte[] ct = sendCipher.doFinal(plain);

            out.writeInt(ct.length);
            out.write(ct);
            out.flush();
        }

        public JSONObject readJson() throws Exception {
            int len;
            try {
                len = in.readInt();
            } catch (EOFException eof) {
                return null;
            }
            if (len <= 16 || len > MAX_FRAME_BYTES) {
                throw new IOException("Invalid encrypted frame size: " + len);
            }
            byte[] ct = new byte[len];
            in.readFully(ct);

            long seq = recvSeq++;
            byte[] iv = buildIv(recvDir, seq);
            byte[] aad = buildAad(recvDir, seq);

            recvCipher.init(Cipher.DECRYPT_MODE, recvKey, new GCMParameterSpec(GCM_TAG_BITS, iv));
            recvCipher.updateAAD(aad);
            byte[] plain = recvCipher.doFinal(ct);
            return new JSONObject(new String(plain, StandardCharsets.UTF_8));
        }

        private static byte[] buildIv(byte dir, long seq) {
            ByteBuffer buf = ByteBuffer.allocate(12);
            buf.put(dir);
            buf.put((byte) 0);
            buf.put((byte) 0);
            buf.put((byte) 0);
            buf.putLong(seq);
            return buf.array();
        }

        private static byte[] buildAad(byte dir, long seq) {
            ByteBuffer buf = ByteBuffer.allocate(12);
            buf.put((byte) 'S');
            buf.put((byte) 'W');
            buf.put((byte) '1');
            buf.put(dir);
            buf.putLong(seq);
            return buf.array();
        }
    }

    public static EncryptedChannel performHandshake(
            Socket socket,
            boolean isInitiator,
            String myDeviceId,
            DeviceIdentity identity,
            DatabaseHelper db
    ) throws Exception {
        socket.setSoTimeout(12000);
        BufferedInputStream bis = new BufferedInputStream(socket.getInputStream());
        BufferedOutputStream bos = new BufferedOutputStream(socket.getOutputStream());

        KeyPair ephKp = generateEphemeralP256();
        String myEphPubB64 = Base64.encodeToString(ephKp.getPublic().getEncoded(), Base64.NO_WRAP);
        byte[] myNonceBytes = new byte[16];
        SECURE_RANDOM.nextBytes(myNonceBytes);
        String myNonceB64 = Base64.encodeToString(myNonceBytes, Base64.NO_WRAP);

        String myIdPubB64 = identity.getPublicKeyBase64();

        if (isInitiator) {
            // 1. Send HS1
            JSONObject hs1 = new JSONObject();
            hs1.put("proto", PROTO);
            hs1.put("step", "HS1");
            hs1.put("devId", myDeviceId);
            hs1.put("idPub", myIdPubB64);
            hs1.put("ephPub", myEphPubB64);
            hs1.put("nonce", myNonceB64);
            writeHandshakeLine(bos, hs1.toString());

            // 2. Read HS2
            String hs2Line = readHandshakeLine(bis);
            JSONObject hs2 = new JSONObject(hs2Line);
            if (!PROTO.equals(hs2.optString("proto")) || !"HS2".equals(hs2.optString("step"))) {
                throw new SecurityException("Unexpected HS2 packet");
            }
            String remoteDevId = hs2.getString("devId");
            String remoteIdPub = hs2.getString("idPub");
            String remoteEphPub = hs2.getString("ephPub");
            String remoteNonce = hs2.getString("nonce");
            String remoteSig = hs2.getString("sig");

            if (remoteDevId.equals(myDeviceId) || remoteDevId.trim().isEmpty()) {
                throw new SecurityException("Invalid remote deviceId in HS2");
            }
            if (DeviceIdentity.parseP256PublicKey(remoteIdPub) == null || DeviceIdentity.parseP256PublicKey(remoteEphPub) == null) {
                throw new SecurityException("Invalid peer EC key in HS2");
            }
            byte[] transcript = buildTranscriptBytes(myDeviceId, myIdPubB64, myEphPubB64, myNonceB64,
                    remoteDevId, remoteIdPub, remoteEphPub, remoteNonce);

            byte[] hs2Data = concatTag("HS2:", transcript);
            if (!DeviceIdentity.verifySignature(remoteIdPub, hs2Data, remoteSig)) {
                throw new SecurityException("HS2 ECDSA signature verification failed");
            }
            if (!db.pinOrVerifyPeerPublicKey(remoteDevId, remoteIdPub)) {
                throw new SecurityException("TOFU public key mismatch for peer " + remoteDevId);
            }

            // 3. Send HS3
            String sigA = identity.signBase64(concatTag("HS3:", transcript));
            JSONObject hs3 = new JSONObject();
            hs3.put("proto", PROTO);
            hs3.put("step", "HS3");
            hs3.put("sig", sigA);
            writeHandshakeLine(bos, hs3.toString());

            // Derive session keys
            byte[] shared = computeEcdh(ephKp, remoteEphPub);
            SecretKeySpec kInitToResp = hkdfKey(shared, myNonceB64, remoteNonce, "c2s");
            SecretKeySpec kRespToInit = hkdfKey(shared, myNonceB64, remoteNonce, "s2c");
            socket.setSoTimeout(0);
            return new EncryptedChannel(remoteDevId, remoteIdPub, kInitToResp, kRespToInit, true, bis, bos);
        } else {
            // 1. Read HS1
            String hs1Line = readHandshakeLine(bis);
            JSONObject hs1 = new JSONObject(hs1Line);
            if (!PROTO.equals(hs1.optString("proto")) || !"HS1".equals(hs1.optString("step"))) {
                throw new SecurityException("Unexpected HS1 packet");
            }
            String remoteDevId = hs1.getString("devId");
            String remoteIdPub = hs1.getString("idPub");
            String remoteEphPub = hs1.getString("ephPub");
            String remoteNonce = hs1.getString("nonce");

            if (remoteDevId.equals(myDeviceId) || remoteDevId.trim().isEmpty()) {
                throw new SecurityException("Invalid remote deviceId in HS1");
            }
            if (DeviceIdentity.parseP256PublicKey(remoteIdPub) == null || DeviceIdentity.parseP256PublicKey(remoteEphPub) == null) {
                throw new SecurityException("Invalid peer EC key in HS1");
            }

            byte[] transcript = buildTranscriptBytes(remoteDevId, remoteIdPub, remoteEphPub, remoteNonce,
                    myDeviceId, myIdPubB64, myEphPubB64, myNonceB64);

            // 2. Send HS2
            String sigB = identity.signBase64(concatTag("HS2:", transcript));
            JSONObject hs2 = new JSONObject();
            hs2.put("proto", PROTO);
            hs2.put("step", "HS2");
            hs2.put("devId", myDeviceId);
            hs2.put("idPub", myIdPubB64);
            hs2.put("ephPub", myEphPubB64);
            hs2.put("nonce", myNonceB64);
            hs2.put("sig", sigB);
            writeHandshakeLine(bos, hs2.toString());

            // 3. Read & verify HS3
            String hs3Line = readHandshakeLine(bis);
            JSONObject hs3 = new JSONObject(hs3Line);
            if (!PROTO.equals(hs3.optString("proto")) || !"HS3".equals(hs3.optString("step"))) {
                throw new SecurityException("Unexpected HS3 packet");
            }
            String sigA = hs3.getString("sig");
            if (!DeviceIdentity.verifySignature(remoteIdPub, concatTag("HS3:", transcript), sigA)) {
                throw new SecurityException("HS3 ECDSA signature verification failed");
            }
            if (!db.pinOrVerifyPeerPublicKey(remoteDevId, remoteIdPub)) {
                throw new SecurityException("TOFU public key mismatch for peer " + remoteDevId);
            }

            byte[] shared = computeEcdh(ephKp, remoteEphPub);
            SecretKeySpec kInitToResp = hkdfKey(shared, remoteNonce, myNonceB64, "c2s");
            SecretKeySpec kRespToInit = hkdfKey(shared, remoteNonce, myNonceB64, "s2c");
            socket.setSoTimeout(0);
            return new EncryptedChannel(remoteDevId, remoteIdPub, kRespToInit, kInitToResp, false, bis, bos);
        }
    }

    private static KeyPair generateEphemeralP256() throws Exception {
        KeyPairGenerator kpg = KeyPairGenerator.getInstance("EC");
        kpg.initialize(new ECGenParameterSpec("secp256r1"));
        return kpg.generateKeyPair();
    }

    private static byte[] computeEcdh(KeyPair myEph, String peerEphPubB64) throws Exception {
        PublicKey peerPub = DeviceIdentity.parseP256PublicKey(peerEphPubB64);
        if (peerPub == null) throw new SecurityException("Invalid ephemeral EC key");
        KeyAgreement ka = KeyAgreement.getInstance("ECDH");
        ka.init(myEph.getPrivate());
        ka.doPhase(peerPub, true);
        return ka.generateSecret();
    }

    private static SecretKeySpec hkdfKey(byte[] shared, String nonceInit, String nonceResp, String label) throws Exception {
        byte[] salt = (nonceInit + "|" + nonceResp).getBytes(StandardCharsets.UTF_8);
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(salt, "HmacSHA256"));
        byte[] prk = mac.doFinal(shared);

        mac.init(new SecretKeySpec(prk, "HmacSHA256"));
        byte[] okm = mac.doFinal((PROTO + ":" + label + "\u0001").getBytes(StandardCharsets.UTF_8));
        return new SecretKeySpec(okm, "AES");
    }

    private static byte[] buildTranscriptBytes(
            String devA, String idPubA, String ephA, String nA,
            String devB, String idPubB, String ephB, String nB
    ) {
        String s = PROTO + "|" + devA + "|" + idPubA + "|" + ephA + "|" + nA
                + "|" + devB + "|" + idPubB + "|" + ephB + "|" + nB;
        return s.getBytes(StandardCharsets.UTF_8);
    }

    private static byte[] concatTag(String prefix, byte[] body) {
        byte[] p = prefix.getBytes(StandardCharsets.UTF_8);
        byte[] out = new byte[p.length + body.length];
        System.arraycopy(p, 0, out, 0, p.length);
        System.arraycopy(body, 0, out, p.length, body.length);
        return out;
    }

    private static void writeHandshakeLine(BufferedOutputStream bos, String json) throws IOException {
        bos.write((json + "\n").getBytes(StandardCharsets.UTF_8));
        bos.flush();
    }

    private static String readHandshakeLine(BufferedInputStream bis) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        int b;
        while ((b = bis.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') {
                baos.write(b);
                if (baos.size() > MAX_HANDSHAKE_LINE_BYTES) {
                    throw new IOException("Handshake line too large");
                }
            }
        }
        if (b == -1 && baos.size() == 0) {
            throw new EOFException("Peer closed before handshake");
        }
        return baos.toString(StandardCharsets.UTF_8.name());
    }
}
