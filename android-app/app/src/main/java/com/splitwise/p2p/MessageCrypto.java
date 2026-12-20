package com.splitwise.p2p;

import android.util.Base64;
import android.util.Log;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Locale;

import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Authenticated AES-256-GCM encryption for chat messages and expense descriptions
 * uploaded to Supabase.
 *
 * Supports two ciphertext versions:
 *  - e2ee:v2:<iv_b64>:<ct_b64> — Per-pair ECDH P-256 E2EE for paired 1-on-1 DMs
 *    (even other peers with the same Supabase anonKey cannot decrypt these).
 *  - e2ee:v1:<iv_b64>:<ct_b64> — HKDF-SHA256 key derived from Supabase project config
 *    and conversation ID (for group chats, expenses, and unpaired remote DMs).
 *
 * Binds (group_id, record id, creator/sender device_id) as AES-GCM AAD so ciphertexts
 * cannot be transplanted across conversations or spoofed under another sender.
 */
public final class MessageCrypto {
    private static final String TAG = "MessageCrypto";
    public static final String PREFIX_V1 = "e2ee:v1:";
    public static final String PREFIX_V2 = "e2ee:v2:";
    private static final byte[] HKDF_SALT_V1 = "splitwise-p2p:e2ee:v1".getBytes(StandardCharsets.UTF_8);
    private static final byte[] HKDF_SALT_V2 = "splitwise-p2p:ecdh-dm:v2".getBytes(StandardCharsets.UTF_8);
    private static final int GCM_TAG_BITS = 128;
    private static final int IV_BYTES = 12;
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();

    private MessageCrypto() {}

    public static boolean isEncrypted(String text) {
        return text != null && (text.startsWith(PREFIX_V1) || text.startsWith(PREFIX_V2));
    }

    public static String encryptText(
            String supabaseUrl,
            String anonKey,
            String convId,
            String msgId,
            String senderDeviceId,
            String plaintext
    ) throws Exception {
        return encryptTextWithIdentity(supabaseUrl, anonKey, convId, msgId, senderDeviceId, plaintext, null, null);
    }

    public static String encryptTextWithIdentity(
            String supabaseUrl,
            String anonKey,
            String convId,
            String msgId,
            String senderDeviceId,
            String plaintext,
            DeviceIdentity identity,
            String peerPublicKeyB64
    ) throws Exception {
        if (plaintext == null) plaintext = "";
        if (isEncrypted(plaintext)) {
            return plaintext;
        }

        String prefix = PREFIX_V1;
        SecretKeySpec key = null;
        if (convId != null && convId.startsWith("dm_") && identity != null
                && peerPublicKeyB64 != null && !peerPublicKeyB64.trim().isEmpty()) {
            key = deriveEcdhDmKey(identity, peerPublicKeyB64, convId);
            if (key != null) {
                prefix = PREFIX_V2;
            }
        }
        if (key == null) {
            key = deriveConversationKey(supabaseUrl, anonKey, convId);
            prefix = PREFIX_V1;
        }
        if (key == null) {
            throw new IllegalStateException("Cannot derive encryption key without Supabase config and conversation ID");
        }

        byte[] iv = new byte[IV_BYTES];
        SECURE_RANDOM.nextBytes(iv);

        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
        cipher.updateAAD(buildAad(convId, msgId, senderDeviceId));

        byte[] ciphertext = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
        return prefix
                + Base64.encodeToString(iv, Base64.NO_WRAP)
                + ":"
                + Base64.encodeToString(ciphertext, Base64.NO_WRAP);
    }

    public static String decryptText(
            String supabaseUrl,
            String anonKey,
            String convId,
            String msgId,
            String senderDeviceId,
            String storedText
    ) {
        return decryptTextWithIdentity(supabaseUrl, anonKey, convId, msgId, senderDeviceId, storedText, null, null);
    }

    public static String decryptTextWithIdentity(
            String supabaseUrl,
            String anonKey,
            String convId,
            String msgId,
            String senderDeviceId,
            String storedText,
            DeviceIdentity identity,
            String peerPublicKeyB64
    ) {
        if (storedText == null) return "";
        if (!isEncrypted(storedText)) {
            return storedText;
        }
        final boolean isV2 = storedText.startsWith(PREFIX_V2);
        final String prefix = isV2 ? PREFIX_V2 : PREFIX_V1;
        try {
            String payload = storedText.substring(prefix.length());
            int sep = payload.indexOf(':');
            if (sep <= 0 || sep >= payload.length() - 1) {
                return "[Encrypted message]";
            }
            byte[] iv = Base64.decode(payload.substring(0, sep), Base64.NO_WRAP);
            byte[] ciphertext = Base64.decode(payload.substring(sep + 1), Base64.NO_WRAP);
            if (iv.length != IV_BYTES || ciphertext.length <= 16) {
                return "[Encrypted message]";
            }

            SecretKeySpec key = isV2
                    ? deriveEcdhDmKey(identity, peerPublicKeyB64, convId)
                    : deriveConversationKey(supabaseUrl, anonKey, convId);
            if (key == null) {
                return "[Encrypted message]";
            }

            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
            cipher.updateAAD(buildAad(convId, msgId, senderDeviceId));

            byte[] plainBytes = cipher.doFinal(ciphertext);
            return new String(plainBytes, StandardCharsets.UTF_8);
        } catch (Exception e) {
            Log.w(TAG, "Failed to decrypt record " + msgId + ": " + e.getMessage());
            return "[Encrypted message]";
        }
    }

    private static String optSafeString(JSONObject obj, String key, String fallback) {
        if (obj == null || obj.isNull(key)) return fallback;
        String val = obj.optString(key, fallback);
        return val != null ? val : fallback;
    }

    public static JSONObject encryptMessageForCloud(
            JSONObject src,
            String fallbackConvId,
            String supabaseUrl,
            String anonKey,
            DeviceIdentity identity,
            String peerPublicKeyB64
    ) throws Exception {
        JSONObject copy = new JSONObject(src.toString());
        String convId = optSafeString(copy, "group_id", fallbackConvId);
        if (convId == null || convId.isEmpty()) convId = fallbackConvId;
        String msgId = optSafeString(copy, "id", "");
        String senderDevId = optSafeString(copy, "sender_device_id", "");
        String plain = optSafeString(copy, "text", "");
        copy.put("text", encryptTextWithIdentity(supabaseUrl, anonKey, convId, msgId, senderDevId, plain, identity, peerPublicKeyB64));
        return copy;
    }

    private static String decryptFieldWithFallbacks(
            String supabaseUrl,
            String anonKey,
            String convId,
            String msgId,
            String senderDeviceId,
            String rawValue,
            DeviceIdentity identity,
            String peerPublicKeyB64
    ) {
        if (!isEncrypted(rawValue)) return rawValue;
        String safeSender = senderDeviceId != null ? senderDeviceId : "";
        String dec = decryptTextWithIdentity(supabaseUrl, anonKey, convId, msgId, safeSender, rawValue, identity, peerPublicKeyB64);
        if (!"[Encrypted message]".equals(dec)) return dec;
        // Fallback for rows encrypted with empty or literal "null" sender AAD by older clients
        for (String altSender : new String[]{"", "null"}) {
            if (altSender.equals(safeSender)) continue;
            String alt = decryptTextWithIdentity(supabaseUrl, anonKey, convId, msgId, altSender, rawValue, identity, peerPublicKeyB64);
            if (!"[Encrypted message]".equals(alt)) return alt;
        }
        // Preserve raw ciphertext so later key/peer sync or healEncryptedRecords() can still recover it
        return rawValue;
    }

    public static JSONObject decryptMessageFromCloud(
            JSONObject src,
            String fallbackConvId,
            String supabaseUrl,
            String anonKey,
            DeviceIdentity identity,
            String peerPublicKeyB64
    ) {
        try {
            JSONObject copy = new JSONObject(src.toString());
            String convId = optSafeString(copy, "group_id", fallbackConvId);
            if (convId == null || convId.isEmpty()) convId = fallbackConvId;
            String msgId = optSafeString(copy, "id", "");
            String senderDevId = optSafeString(copy, "sender_device_id", "");
            String rawText = optSafeString(copy, "text", "");
            copy.put("text", decryptFieldWithFallbacks(supabaseUrl, anonKey, convId, msgId, senderDevId, rawText, identity, peerPublicKeyB64));
            return copy;
        } catch (Exception e) {
            return src;
        }
    }

    public static JSONObject encryptExpenseForCloud(
            JSONObject row,
            String groupId,
            String supabaseUrl,
            String anonKey
    ) throws Exception {
        JSONObject copy = new JSONObject(row.toString());
        String expId = optSafeString(copy, "id", "");
        String creatorDev = optSafeString(copy, "created_by_device", "");
        String desc = optSafeString(copy, "description", "");
        copy.put("description", encryptText(supabaseUrl, anonKey, groupId, "exp:" + expId, creatorDev, desc));
        return copy;
    }

    public static JSONObject decryptExpenseFromCloud(
            JSONObject row,
            String groupId,
            String supabaseUrl,
            String anonKey
    ) {
        try {
            JSONObject copy = new JSONObject(row.toString());
            String expId = optSafeString(copy, "id", "");
            String creatorDev = optSafeString(copy, "created_by_device", "");
            String rawDesc = optSafeString(copy, "description", "");
            copy.put("description", decryptFieldWithFallbacks(supabaseUrl, anonKey, groupId, "exp:" + expId, creatorDev, rawDesc, null, null));
            return copy;
        } catch (Exception e) {
            return row;
        }
    }

    private static SecretKeySpec deriveEcdhDmKey(DeviceIdentity identity, String peerPublicKeyB64, String convId) {
        if (identity == null || peerPublicKeyB64 == null || peerPublicKeyB64.trim().isEmpty()
                || convId == null || convId.trim().isEmpty()) {
            return null;
        }
        try {
            byte[] shared = identity.deriveEcdhSharedSecret(peerPublicKeyB64);
            byte[] prk = hmacSha256(HKDF_SALT_V2, shared);
            byte[] info = ("dm:" + convId.trim() + "\u0001").getBytes(StandardCharsets.UTF_8);
            byte[] okm = hmacSha256(prk, info);
            return new SecretKeySpec(okm, "AES");
        } catch (Exception e) {
            return null;
        }
    }

    public static String getConfigFingerprint(String supabaseUrl, String anonKey) {
        String normUrl = normalizeUrl(supabaseUrl);
        String cleanKey = normalizeKey(anonKey);
        if (cleanKey.isEmpty()) return "";
        try {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest((normUrl + "\0" + cleanKey).getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(6);
            for (int i = 0; i < 3; i++) {
                sb.append(String.format(Locale.US, "%02X", digest[i]));
            }
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }

    private static SecretKeySpec deriveConversationKey(String supabaseUrl, String anonKey, String convId) {
        String normUrl = normalizeUrl(supabaseUrl);
        String cleanKey = normalizeKey(anonKey);
        String cleanConv = convId != null ? convId.trim() : "";
        if (cleanKey.isEmpty() || cleanConv.isEmpty()) {
            return null;
        }
        try {
            byte[] ikm = (normUrl + "\0" + cleanKey).getBytes(StandardCharsets.UTF_8);
            byte[] prk = hmacSha256(HKDF_SALT_V1, ikm);
            byte[] info = ("conv:" + cleanConv + "\u0001").getBytes(StandardCharsets.UTF_8);
            byte[] okm = hmacSha256(prk, info);
            return new SecretKeySpec(okm, "AES");
        } catch (Exception e) {
            Log.e(TAG, "Key derivation failed", e);
            return null;
        }
    }

    private static byte[] hmacSha256(byte[] key, byte[] data) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        return mac.doFinal(data);
    }

    private static byte[] buildAad(String convId, String msgId, String senderDeviceId) {
        String safeConv = convId != null ? convId : "";
        String safeId = msgId != null ? msgId : "";
        String safeSender = senderDeviceId != null ? senderDeviceId : "";
        return (safeConv + "\0" + safeId + "\0" + safeSender).getBytes(StandardCharsets.UTF_8);
    }

    private static String normalizeKey(String raw) {
        if (raw == null) return "";
        return raw.replaceAll("\\s+", "");
    }

    private static String normalizeUrl(String raw) {
        if (raw == null) return "";
        String u = raw.replaceAll("\\s+", "").toLowerCase(Locale.US);
        while (u.endsWith("/")) u = u.substring(0, u.length() - 1);
        if (u.endsWith("/rest/v1")) u = u.substring(0, u.length() - "/rest/v1".length());
        return u;
    }
}
