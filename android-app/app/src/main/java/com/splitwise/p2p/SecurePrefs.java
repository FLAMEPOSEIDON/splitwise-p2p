package com.splitwise.p2p;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Keystore-backed encrypted SharedPreferences wrapper for sensitive secrets
 * (Supabase config/keys, GitHub token, and device EC private key material).
 */
public final class SecurePrefs {
    private static final String TAG = "SecurePrefs";
    private static final String PREFS_NAME = "SplitwiseP2P_Prefs";
    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String KEY_ALIAS = "splitwise_prefs_master_v1";
    private static final String PREFIX = "enc_ks_v1:";
    private static final int GCM_TAG_BITS = 128;

    private SecurePrefs() {}

    public static synchronized void putSecret(Context context, String prefKey, String plaintext) {
        if (context == null || prefKey == null) return;
        SharedPreferences prefs = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        if (plaintext == null || plaintext.isEmpty()) {
            prefs.edit().remove(prefKey).apply();
            return;
        }
        try {
            SecretKey masterKey = getOrCreateMasterKey();
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, masterKey);
            byte[] iv = cipher.getIV();
            byte[] ct = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
            String encoded = PREFIX
                    + Base64.encodeToString(iv, Base64.NO_WRAP)
                    + ":"
                    + Base64.encodeToString(ct, Base64.NO_WRAP);
            prefs.edit().putString(prefKey, encoded).apply();
        } catch (Exception e) {
            Log.e(TAG, "Failed encrypting secret " + prefKey, e);
        }
    }

    public static synchronized String getSecret(Context context, String prefKey) {
        if (context == null || prefKey == null) return null;
        SharedPreferences prefs = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String stored = prefs.getString(prefKey, null);
        if (stored == null || stored.isEmpty()) return stored;

        if (!stored.startsWith(PREFIX)) {
            // Migrate legacy plaintext value seamlessly into Keystore-encrypted form
            putSecret(context, prefKey, stored);
            return stored;
        }

        try {
            String rest = stored.substring(PREFIX.length());
            int sep = rest.indexOf(':');
            if (sep <= 0 || sep >= rest.length() - 1) return null;
            byte[] iv = Base64.decode(rest.substring(0, sep), Base64.NO_WRAP);
            byte[] ct = Base64.decode(rest.substring(sep + 1), Base64.NO_WRAP);
            SecretKey masterKey = getOrCreateMasterKey();
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, masterKey, new GCMParameterSpec(GCM_TAG_BITS, iv));
            byte[] plain = cipher.doFinal(ct);
            return new String(plain, StandardCharsets.UTF_8);
        } catch (Exception e) {
            Log.w(TAG, "Failed decrypting secret " + prefKey + ": " + e.getMessage());
            return null;
        }
    }

    private static SecretKey getOrCreateMasterKey() throws Exception {
        KeyStore ks = KeyStore.getInstance(KEYSTORE_PROVIDER);
        ks.load(null);
        if (ks.containsAlias(KEY_ALIAS)) {
            KeyStore.Entry entry = ks.getEntry(KEY_ALIAS, null);
            if (entry instanceof KeyStore.SecretKeyEntry) {
                return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
            }
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER);
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build();
        kg.init(spec);
        return kg.generateKey();
    }
}
