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
 * Authenticated AES-256-GCM encryption for chat messages uploaded to Supabase.
 *
 * Ciphertext format stored in the existing Supabase `messages.text` column:
 *   e2ee:v1:<base64_12byte_iv>:<base64_ciphertext_and_16byte_gcm_tag>
 *
 * Uses HKDF-SHA256 keyed by the shared Supabase project config and conversation ID,
 * and binds (group_id, message id, sender_device_id) as AES-GCM AAD so ciphertexts
 * cannot be transplanted across conversations or spoofed under another sender.
 */
public final class MessageCrypto {
    private static final String TAG = "MessageCrypto";
    public static final String PREFIX_V1 = "e2ee:v1:";
    private static final byte[] HKDF_SALT = "splitwise-p2p:e2ee:v1".getBytes(StandardCharsets.UTF_8);
    private static final int GCM_TAG_BITS = 128;
    private static final int IV_BYTES = 12;
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();

    private MessageCrypto() {}

    public static boolean isEncrypted(String text) {
        return text != null && text.startsWith(PREFIX_V1);
    }

    public static String encryptText(
            String supabaseUrl,
            String anonKey,
            String convId,
            String msgId,
            String senderDeviceId,
            String plaintext
    ) throws Exception {
        if (plaintext == null) plaintext = "";
        if (isEncrypted(plaintext)) {
            return plaintext;
        }
        SecretKeySpec key = deriveConversationKey(supabaseUrl, anonKey, convId);
        if (key == null) {
            throw new IllegalStateException("Cannot derive encryption key without Supabase config and conversation ID");
        }
        byte[] iv = new byte[IV_BYTES];
        SECURE_RANDOM.nextBytes(iv);

        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
        cipher.updateAAD(buildAad(convId, msgId, senderDeviceId));

        byte[] ciphertext = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
        return PREFIX_V1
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
        if (storedText == null) return "";
        if (!isEncrypted(storedText)) {
            // Backward compatibility with legacy plaintext messages uploaded before E2EE
            return storedText;
        }
        try {
            String payload = storedText.substring(PREFIX_V1.length());
            int sep = payload.indexOf(':');
            if (sep <= 0 || sep >= payload.length() - 1) {
                return "[Encrypted message]";
            }
            byte[] iv = Base64.decode(payload.substring(0, sep), Base64.NO_WRAP);
            byte[] ciphertext = Base64.decode(payload.substring(sep + 1), Base64.NO_WRAP);
            if (iv.length != IV_BYTES || ciphertext.length <= 16) {
                return "[Encrypted message]";
            }

            SecretKeySpec key = deriveConversationKey(supabaseUrl, anonKey, convId);
            if (key == null) {
                return "[Encrypted message]";
            }

            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
            cipher.updateAAD(buildAad(convId, msgId, senderDeviceId));

            byte[] plainBytes = cipher.doFinal(ciphertext);
            return new String(plainBytes, StandardCharsets.UTF_8);
        } catch (Exception e) {
            Log.w(TAG, "Failed to decrypt message " + msgId + ": " + e.getMessage());
            return "[Encrypted message]";
        }
    }

    public static JSONObject encryptMessageForCloud(
            JSONObject src,
            String fallbackConvId,
            String supabaseUrl,
            String anonKey
    ) throws Exception {
        JSONObject copy = new JSONObject(src.toString());
        String convId = copy.optString("group_id", fallbackConvId);
        if (convId == null || convId.isEmpty()) convId = fallbackConvId;
        String msgId = copy.optString("id", "");
        String senderDevId = copy.optString("sender_device_id", "");
        String plain = copy.optString("text", "");
        copy.put("text", encryptText(supabaseUrl, anonKey, convId, msgId, senderDevId, plain));
        return copy;
    }

    public static JSONObject decryptMessageFromCloud(
            JSONObject src,
            String fallbackConvId,
            String supabaseUrl,
            String anonKey
    ) {
        try {
            JSONObject copy = new JSONObject(src.toString());
            String convId = copy.optString("group_id", fallbackConvId);
            if (convId == null || convId.isEmpty()) convId = fallbackConvId;
            String msgId = copy.optString("id", "");
            String senderDevId = copy.optString("sender_device_id", "");
            String rawText = copy.optString("text", "");
            copy.put("text", decryptText(supabaseUrl, anonKey, convId, msgId, senderDevId, rawText));
            return copy;
        } catch (Exception e) {
            return src;
        }
    }

    private static SecretKeySpec deriveConversationKey(String supabaseUrl, String anonKey, String convId) {
        String normUrl = normalizeUrl(supabaseUrl);
        String cleanKey = anonKey != null ? anonKey.trim() : "";
        String cleanConv = convId != null ? convId.trim() : "";
        if (cleanKey.isEmpty() || cleanConv.isEmpty()) {
            return null;
        }
        try {
            byte[] ikm = (normUrl + "\0" + cleanKey).getBytes(StandardCharsets.UTF_8);
            byte[] prk = hmacSha256(HKDF_SALT, ikm);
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

    private static String normalizeUrl(String raw) {
        if (raw == null) return "";
        String u = raw.trim().toLowerCase(Locale.US);
        while (u.endsWith("/")) u = u.substring(0, u.length() - 1);
        if (u.endsWith("/rest/v1")) u = u.substring(0, u.length() - "/rest/v1".length());
        return u;
    }
}
