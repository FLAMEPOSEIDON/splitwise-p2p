package com.splitwise.p2p;

import android.content.Context;
import android.util.Base64;
import android.util.Log;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.X509EncodedKeySpec;

import javax.crypto.KeyAgreement;

/**
 * Per-device P-256 EC cryptographic identity used for:
 *  - Mutual ECDSA authentication on Wi-Fi P2P & Nearby handshakes (anti-spoofing)
 *  - ECDH shared-secret agreement for direct 1-on-1 E2EE cloud messages (e2ee:v2)
 *
 * The private key is encrypted at rest via AndroidKeyStore-backed SecurePrefs.
 */
public final class DeviceIdentity {
    private static final String TAG = "DeviceIdentity";
    private static final String PREF_IDENTITY_KEYPAIR = "device_ec_identity_v1";
    private static volatile DeviceIdentity sInstance;

    private final PrivateKey privateKey;
    private final PublicKey publicKey;
    private final String publicKeyBase64;

    private DeviceIdentity(PrivateKey privateKey, PublicKey publicKey) {
        this.privateKey = privateKey;
        this.publicKey = publicKey;
        this.publicKeyBase64 = Base64.encodeToString(publicKey.getEncoded(), Base64.NO_WRAP);
    }

    public static DeviceIdentity getInstance(Context context) {
        if (sInstance == null) {
            synchronized (DeviceIdentity.class) {
                if (sInstance == null) {
                    sInstance = loadOrCreate(context.getApplicationContext());
                }
            }
        }
        return sInstance;
    }

    private static DeviceIdentity loadOrCreate(Context context) {
        try {
            String raw = SecurePrefs.getSecret(context, PREF_IDENTITY_KEYPAIR);
            if (raw != null && !raw.isEmpty()) {
                JSONObject obj = new JSONObject(raw);
                byte[] privBytes = Base64.decode(obj.getString("priv"), Base64.NO_WRAP);
                byte[] pubBytes = Base64.decode(obj.getString("pub"), Base64.NO_WRAP);
                KeyFactory kf = KeyFactory.getInstance("EC");
                PrivateKey priv = kf.generatePrivate(new PKCS8EncodedKeySpec(privBytes));
                PublicKey pub = kf.generatePublic(new X509EncodedKeySpec(pubBytes));
                if (isValidP256PublicKey(pub)) {
                    return new DeviceIdentity(priv, pub);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Recreating EC identity after load failure: " + e.getMessage());
        }

        try {
            KeyPairGenerator kpg = KeyPairGenerator.getInstance("EC");
            kpg.initialize(new ECGenParameterSpec("secp256r1"));
            KeyPair kp = kpg.generateKeyPair();
            JSONObject obj = new JSONObject();
            obj.put("priv", Base64.encodeToString(kp.getPrivate().getEncoded(), Base64.NO_WRAP));
            obj.put("pub", Base64.encodeToString(kp.getPublic().getEncoded(), Base64.NO_WRAP));
            SecurePrefs.putSecret(context, PREF_IDENTITY_KEYPAIR, obj.toString());
            return new DeviceIdentity(kp.getPrivate(), kp.getPublic());
        } catch (Exception e) {
            throw new IllegalStateException("Failed to initialize EC device identity", e);
        }
    }

    public String getPublicKeyBase64() {
        return publicKeyBase64;
    }

    public byte[] sign(byte[] data) throws Exception {
        Signature sig = Signature.getInstance("SHA256withECDSA");
        sig.initSign(privateKey);
        sig.update(data);
        return sig.sign();
    }

    public String signBase64(byte[] data) throws Exception {
        return Base64.encodeToString(sign(data), Base64.NO_WRAP);
    }

    public byte[] deriveEcdhSharedSecret(String peerPubKeyBase64) throws Exception {
        PublicKey peerPub = parseP256PublicKey(peerPubKeyBase64);
        if (peerPub == null) {
            throw new IllegalArgumentException("Invalid peer P-256 public key");
        }
        KeyAgreement ka = KeyAgreement.getInstance("ECDH");
        ka.init(privateKey);
        ka.doPhase(peerPub, true);
        return ka.generateSecret();
    }

    public static boolean verifySignature(String peerPubKeyBase64, byte[] data, String sigBase64) {
        if (peerPubKeyBase64 == null || sigBase64 == null || data == null) return false;
        try {
            PublicKey pub = parseP256PublicKey(peerPubKeyBase64);
            if (pub == null) return false;
            byte[] sigBytes = Base64.decode(sigBase64, Base64.NO_WRAP);
            Signature sig = Signature.getInstance("SHA256withECDSA");
            sig.initVerify(pub);
            sig.update(data);
            return sig.verify(sigBytes);
        } catch (Exception e) {
            return false;
        }
    }

    public static PublicKey parseP256PublicKey(String pubBase64) {
        if (pubBase64 == null || pubBase64.trim().isEmpty()) return null;
        try {
            byte[] bytes = Base64.decode(pubBase64.trim(), Base64.NO_WRAP);
            KeyFactory kf = KeyFactory.getInstance("EC");
            PublicKey pub = kf.generatePublic(new X509EncodedKeySpec(bytes));
            return isValidP256PublicKey(pub) ? pub : null;
        } catch (Exception e) {
            return null;
        }
    }

    public static boolean isValidP256PublicKey(PublicKey pub) {
        if (!(pub instanceof ECPublicKey)) return false;
        ECPublicKey ec = (ECPublicKey) pub;
        return ec.getParams() != null
                && ec.getParams().getCurve() != null
                && ec.getParams().getCurve().getField().getFieldSize() == 256;
    }

    public static String computeFingerprint(String pubKeyBase64) {
        if (pubKeyBase64 == null || pubKeyBase64.isEmpty()) return "";
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(pubKeyBase64.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < 6; i++) {
                if (i > 0) sb.append(":");
                sb.append(String.format(java.util.Locale.US, "%02X", digest[i] & 0xFF));
            }
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }
}
