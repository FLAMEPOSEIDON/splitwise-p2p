package com.splitwise.p2p;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Log;
import android.view.HapticFeedbackConstants;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import android.provider.Settings;

import androidx.core.app.NotificationCompat;
import androidx.core.content.FileProvider;

import java.net.HttpURLConnection;
import java.net.URL;

import com.google.mlkit.vision.codescanner.GmsBarcodeScanner;
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions;
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning;
import com.google.mlkit.vision.barcode.common.Barcode;
import com.google.zxing.BarcodeFormat;
import com.google.zxing.EncodeHintType;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.qrcode.QRCodeWriter;
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.FileReader;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.UUID;

public class MainActivity extends Activity implements P2pSyncService.OnSyncListener, NearbySyncService.OnNearbySyncListener, SupabaseSyncService.OnCloudSyncListener {
    private static final String TAG = "MainActivity";
    private static final String PREFS_NAME = "SplitwiseP2P_Prefs";
    private static final String PREF_DEVICE_ID = "deviceId";
    private static final String PREF_DEVICE_NAME = "deviceName";
    private static final String PREF_NAME_CONFIGURED = "nameConfigured";
    private static final int PERMISSION_REQ_CODE = 1001;
    private static final int FILECHOOSER_RESULTCODE = 2001;
    private static final int BRIDGE_VERSION = 2;

    public static volatile boolean isAnyForeground = false;

    private String deviceId;
    private volatile String deviceName;
    private volatile boolean isAppInForeground = false;

    private HlcClock hlcClock;
    private DatabaseHelper dbHelper;
    private P2pSyncService syncService;
    private NearbySyncService nearbySyncService;
    private SupabaseSyncService supabaseSyncService;

    private WifiManager.MulticastLock multicastLock;
    private WebView webView;
    private GmsBarcodeScanner barcodeScanner;
    private ValueCallback<Uri[]> uploadMessage;
    private volatile boolean webViewReady = false;
    private volatile boolean hasOtaFiles = false;
    private String pendingNotifConvId = null;
    private String pendingNotifConvType = null;
    private String pendingDeepLink = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        captureNotificationIntent(getIntent());
        WhatsAppNotificationHelper.ensureBaselineInitialized(this);

        // 1. Acquire Wi-Fi Multicast Lock
        WifiManager wifi = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        if (wifi != null) {
            multicastLock = wifi.createMulticastLock("SplitwiseP2PMulticastLock");
            multicastLock.setReferenceCounted(true);
            try { multicastLock.acquire(); } catch (Exception ignored) {}
        }

        // 2. Identity
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        deviceId = prefs.getString(PREF_DEVICE_ID, null);
        deviceName = prefs.getString(PREF_DEVICE_NAME, null);

        if (deviceId == null) {
            deviceId = UUID.randomUUID().toString().replace("-", "").substring(0, 16);
            deviceName = "Android User " + deviceId.substring(0, 4);
            prefs.edit()
                    .putString(PREF_DEVICE_ID, deviceId)
                    .putString(PREF_DEVICE_NAME, deviceName)
                    .apply();
        }

        // 3. Database & Sync services (lightweight constructors; heavy crypto/DB/NSD runs async)
        hlcClock = new HlcClock(deviceId);
        dbHelper = DatabaseHelper.getInstance(this);
        syncService = new P2pSyncService(this, deviceId, deviceName, hlcClock, dbHelper, this);
        nearbySyncService = new NearbySyncService(this, deviceId, deviceName, hlcClock, dbHelper, this);
        supabaseSyncService = new SupabaseSyncService(this, deviceId, deviceName, hlcClock, dbHelper, this);

        File otaDirCheck = new File(getFilesDir(), "ota_www");
        hasOtaFiles = otaDirCheck.exists() && otaDirCheck.isDirectory();

        // 4. Configure Fullscreen WebView immediately so UI paints without blocking
        initWebView();

        // 5. Permissions & Google Code Scanner
        checkAndRequestPermissions();
        GmsBarcodeScannerOptions options = new GmsBarcodeScannerOptions.Builder()
                .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
                .enableAutoZoom()
                .build();
        barcodeScanner = GmsBarcodeScanning.getClient(this, options);

        // 6. Background startup warmup (Keystore identity, DB maintenance, NSD/TCP server, ota cleanup)
        new Thread(() -> {
            try {
                DeviceIdentity.getInstance(MainActivity.this);
                dbHelper.cleanupForeignDmMessages(deviceId);
                dbHelper.healEncryptedRecords();
                syncService.start();
                File otaDir = new File(getFilesDir(), "ota_www");
                if (otaDir.exists()) {
                    File[] files = otaDir.listFiles();
                    if (files != null) {
                        for (File f : files) f.delete();
                    }
                    otaDir.delete();
                }
                hasOtaFiles = false;
            } catch (Exception ignored) {}
        }, "startup-warmup").start();
    }

    private void initWebView() {
        webViewReady = false;
        webView = new WebView(this);
        webView.setBackgroundColor(0xFF0F172A);
        webView.setOverScrollMode(android.view.View.OVER_SCROLL_NEVER);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            settings.setOffscreenPreRaster(true);
        }

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> {
                    try {
                        Uri origin = request.getOrigin();
                        boolean trustedOrigin = (origin == null || "file".equalsIgnoreCase(origin.getScheme()));
                        if (!trustedOrigin) {
                            request.deny();
                            return;
                        }
                        List<String> allowed = new ArrayList<>();
                        for (String res : request.getResources()) {
                            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)
                                    || PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) {
                                allowed.add(res);
                            }
                        }
                        if (!allowed.isEmpty()) {
                            request.grant(allowed.toArray(new String[0]));
                        } else {
                            request.deny();
                        }
                    } catch (Exception ignored) {}
                });
            }

            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback, FileChooserParams fileChooserParams) {
                if (uploadMessage != null) {
                    uploadMessage.onReceiveValue(null);
                    uploadMessage = null;
                }
                uploadMessage = filePathCallback;

                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                String[] mimeTypes = {"text/csv", "text/comma-separated-values", "application/csv", "text/plain", "*/*"};
                intent.putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes);

                try {
                    startActivityForResult(Intent.createChooser(intent, "Select Splitwise CSV File"), FILECHOOSER_RESULTCODE);
                } catch (Exception e) {
                    uploadMessage = null;
                    return false;
                }
                return true;
            }
        });
        webView.setWebViewClient(new WebViewClient() {
            private boolean handleExternalUrl(String url) {
                if (url == null) return true;
                if (url.startsWith("file:") || url.startsWith("http://127.0.0.1") || url.startsWith("http://localhost")) {
                    return false;
                }
                try {
                    Uri uri = Uri.parse(url);
                    String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.US) : "";
                    String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.US) : "";
                    if ("splitwise".equals(scheme)) {
                        processIncomingInviteLink(url);
                        return true;
                    }
                    if (("https".equals(scheme) || "http".equals(scheme)) && !host.isEmpty()) {
                        Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(intent);
                    }
                } catch (Exception e) {
                    Log.w(TAG, "Failed to open external link: " + e.getMessage());
                }
                return true;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (request != null && request.getUrl() != null) {
                    return handleExternalUrl(request.getUrl().toString());
                }
                return true;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleExternalUrl(url);
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (request != null && request.getUrl() != null) {
                    WebResourceResponse ota = getOtaResource(request.getUrl().toString());
                    if (ota != null) return ota;
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, String url) {
                if (url != null) {
                    WebResourceResponse ota = getOtaResource(url);
                    if (ota != null) return ota;
                }
                return super.shouldInterceptRequest(view, url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                webViewReady = true;
                dispatchPendingNotificationOpen();
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                Log.w(TAG, "WebView render process gone (didCrash="
                        + (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && detail != null ? detail.didCrash() : "unknown")
                        + "); recreating WebView");
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    if (view != null) {
                        ViewGroup parent = (ViewGroup) view.getParent();
                        if (parent != null) parent.removeView(view);
                        try { view.destroy(); } catch (Exception ignored) {}
                    }
                    webView = null;
                    webViewReady = false;
                    initWebView();
                });
                return true;
            }
        });

        // Attach Android Native Bridge to JavaScript
        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");

        loadAppContent();
    }

    private void loadAppContent() {
        Log.d(TAG, "Loading app content from: file:///android_asset/www/index.html");
        webView.loadUrl("file:///android_asset/www/index.html");
    }

    private String getMimeType(String filename) {
        if (filename.endsWith(".html")) return "text/html";
        if (filename.endsWith(".js")) return "application/javascript";
        if (filename.endsWith(".css")) return "text/css";
        if (filename.endsWith(".svg")) return "image/svg+xml";
        if (filename.endsWith(".json")) return "application/json";
        if (filename.endsWith(".png")) return "image/png";
        return "text/plain";
    }

    private WebResourceResponse getOtaResource(String url) {
        if (url == null) return null;
        if (!hasOtaFiles && url.startsWith("file:///android_asset/")) {
            return null;
        }
        String filename = null;
        if (url.startsWith("file:///android_asset/www/")) {
            filename = url.substring("file:///android_asset/www/".length());
        } else if (url.contains("/ota_www/")) {
            filename = url.substring(url.indexOf("/ota_www/") + "/ota_www/".length());
        } else if (url.startsWith("file:///")) {
            // Safety fallback for any root-relative files (e.g. file:///styles.css, file:///app.js)
            String stripped = url.substring("file:///".length());
            if (stripped.startsWith("icons/")) {
                filename = stripped;
            } else if (!stripped.contains("/")) {
                filename = stripped;
            }
        }
        if (filename == null || filename.isEmpty()) return null;
        if (filename.contains("?")) filename = filename.substring(0, filename.indexOf("?"));
        if (filename.contains("#")) filename = filename.substring(0, filename.indexOf("#"));

        // 1. Check if newer OTA version exists in internal files directory
        File otaFile = new File(new File(getFilesDir(), "ota_www"), filename);
        if (otaFile.exists() && otaFile.isFile() && otaFile.length() > 0) {
            try {
                java.util.Map<String, String> headers = new java.util.HashMap<>();
                headers.put("Access-Control-Allow-Origin", "*");
                headers.put("Cache-Control", "no-cache, no-store, must-revalidate");
                headers.put("Pragma", "no-cache");
                return new WebResourceResponse(getMimeType(filename), "UTF-8", 200, "OK", headers, new FileInputStream(otaFile));
            } catch (Exception ignored) {}
        }

        // 2. Fallback to bundled asset if requested via root-relative path (e.g. file:///styles.css)
        if (url.startsWith("file:///") && !url.startsWith("file:///android_asset/")) {
            try {
                InputStream is = getAssets().open("www/" + filename);
                java.util.Map<String, String> headers = new java.util.HashMap<>();
                headers.put("Access-Control-Allow-Origin", "*");
                return new WebResourceResponse(getMimeType(filename), "UTF-8", 200, "OK", headers, is);
            } catch (Exception ignored) {}
        }

        return null;
    }

    private void checkAndRequestPermissions() {
        List<String> perms = new ArrayList<>();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // Android 12+ (API 31+)
            if (checkSelfPermission(Manifest.permission.BLUETOOTH_SCAN) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.BLUETOOTH_SCAN);
            }
            if (checkSelfPermission(Manifest.permission.BLUETOOTH_ADVERTISE) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.BLUETOOTH_ADVERTISE);
            }
            if (checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.BLUETOOTH_CONNECT);
            }
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            // Android 13+ (API 33+)
            if (checkSelfPermission(Manifest.permission.NEARBY_WIFI_DEVICES) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.NEARBY_WIFI_DEVICES);
            }
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.POST_NOTIFICATIONS);
            }
        }

        // Location is needed for BLE discovery on Android <= 11
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.R) {
            if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.ACCESS_FINE_LOCATION);
            }
        }

        if (!perms.isEmpty()) {
            requestPermissions(perms.toArray(new String[0]), PERMISSION_REQ_CODE);
        } else {
            nearbySyncService.start();
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == PERMISSION_REQ_CODE) {
            if (nearbySyncService != null) {
                nearbySyncService.start();
            }
            syncBackgroundServiceState();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == FILECHOOSER_RESULTCODE) {
            if (uploadMessage == null) return;
            Uri[] results = null;
            if (resultCode == Activity.RESULT_OK && data != null) {
                String dataString = data.getDataString();
                ClipData clipData = data.getClipData();
                if (clipData != null) {
                    results = new Uri[clipData.getItemCount()];
                    for (int i = 0; i < clipData.getItemCount(); i++) {
                        results[i] = clipData.getItemAt(i).getUri();
                    }
                } else if (dataString != null) {
                    results = new Uri[]{Uri.parse(dataString)};
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            uploadMessage.onReceiveValue(results);
            uploadMessage = null;
        }
    }

    public static String getLocalIpAddress() {
        try {
            List<NetworkInterface> interfaces = Collections.list(NetworkInterface.getNetworkInterfaces());
            for (NetworkInterface intf : interfaces) {
                if (intf.isLoopback() || !intf.isUp()) continue;
                List<InetAddress> addrs = Collections.list(intf.getInetAddresses());
                for (InetAddress addr : addrs) {
                    if (!addr.isLoopbackAddress() && addr instanceof Inet4Address) {
                        return addr.getHostAddress();
                    }
                }
            }
        } catch (Exception ignored) {}
        return "127.0.0.1";
    }

    // --- Sync Callbacks ---

    @Override
    public void onPeerFound(String name, String host, int port) {
        notifyWebView("PEER_FOUND");
    }

    @Override
    public void onPeerLost(String name) {
        notifyWebView("PEER_LOST");
    }

    @Override
    public void onPeerFound(String endpointId, String name) {
        notifyWebView("NEARBY_PEER_FOUND");
    }

    @Override
    public void onPeerConnected(String endpointId, String name) {
        notifyWebView("NEARBY_PEER_CONNECTED");
    }

    @Override
    public void onPeerDisconnected(String endpointId) {
        notifyWebView("NEARBY_PEER_DISCONNECTED");
    }

    @Override
    public void onDataMerged(int count) {
        if (count <= 0) return;
        notifyWebView("DATA_MERGED");
        if (!isAppInForeground) {
            BackgroundSyncService.showAlertNotification(this, "SettleMint Synced", count + " new update(s) received from nearby peer");
        }
        if (supabaseSyncService != null && supabaseSyncService.isEnabled()) {
            // Bridge offline mesh changes & healed plaintext up to Supabase when online
            supabaseSyncService.scheduleSync();
        }
    }

    @Override
    public void onCloudDataMerged(int count) {
        if (count <= 0) return;
        notifyWebView("DATA_MERGED");
        if (!isAppInForeground) {
            BackgroundSyncService.showAlertNotification(this, "SettleMint Cloud Update", count + " new update(s) synced");
        }
    }

    private void syncBackgroundServiceState() {
        if (supabaseSyncService != null && supabaseSyncService.isEnabled()) {
            BackgroundSyncJobService.schedulePeriodicSync(this);
            if (supabaseSyncService.isBackgroundSyncEnabled()) {
                BackgroundSyncService.startIfForeground(this);
            } else {
                BackgroundSyncService.stop(this);
            }
        } else {
            BackgroundSyncService.stop(this);
            BackgroundSyncJobService.cancelPeriodicSync(this);
        }
    }

    @Override
    public void onCloudStatusChanged() {
        notifyWebView("CLOUD_STATUS_CHANGED");
    }

    private void broadcastAllSyncs() {
        if (syncService != null) syncService.broadcastSync();
        if (nearbySyncService != null) nearbySyncService.broadcastSync();
        if (supabaseSyncService != null && supabaseSyncService.isEnabled()) supabaseSyncService.scheduleSync();
    }

    private void notifyWebView(String event) {
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript("if (window.onSyncUpdate) window.onSyncUpdate(" + JSONObject.quote(event) + ");", null);
            }
        });
    }

    private long lastBackPressTime = 0;

    @Override
    public void onBackPressed() {
        if (webView != null) {
            webView.evaluateJavascript("if (typeof window.handleAndroidBack === 'function') { window.handleAndroidBack(); } else { 'unhandled'; }", value -> {
                if ("\"handled\"".equals(value) || "true".equals(value)) {
                    return; // Handled internally (modal closed or moved back to groups list)
                }
                long now = System.currentTimeMillis();
                if (now - lastBackPressTime < 2000) {
                    finish();
                } else {
                    lastBackPressTime = now;
                    Toast.makeText(MainActivity.this, "Press back again to exit", Toast.LENGTH_SHORT).show();
                }
            });
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        captureNotificationIntent(intent);
        dispatchPendingNotificationOpen();
    }

    private void captureNotificationIntent(Intent intent) {
        if (intent == null) return;
        String dataStr = intent.getDataString();
        if (dataStr != null && dataStr.startsWith("splitwise://")) {
            pendingDeepLink = dataStr;
        }
        String cid = intent.getStringExtra("openConvId");
        String ctype = intent.getStringExtra("openConvType");
        if (cid != null && !cid.isEmpty()) {
            pendingNotifConvId = cid;
            pendingNotifConvType = ctype != null ? ctype : "GROUP";
        }
    }

    private void dispatchPendingNotificationOpen() {
        if (!webViewReady || webView == null) return;
        if (pendingDeepLink != null && !pendingDeepLink.isEmpty()) {
            final String link = pendingDeepLink;
            pendingDeepLink = null;
            processIncomingInviteLink(link);
        }
        if (pendingNotifConvId == null || pendingNotifConvId.isEmpty()) return;
        final String cid = pendingNotifConvId;
        final String ctype = pendingNotifConvType != null ? pendingNotifConvType : "GROUP";
        pendingNotifConvId = null;
        pendingNotifConvType = null;
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript(
                        "if (window.openFromNotification) window.openFromNotification("
                                + JSONObject.quote(cid) + ", " + JSONObject.quote(ctype) + ");",
                        null
                );
            }
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        isAppInForeground = true;
        isAnyForeground = true;
        WhatsAppNotificationHelper.clearAllAlertsAndStacks(this);
        if (webView == null) {
            initWebView();
        } else {
            webView.onResume();
            webView.resumeTimers();
            if (webViewReady) {
                webView.post(() -> {
                    if (webView != null && webViewReady) {
                        webView.evaluateJavascript(
                            "(function(){return Boolean(document.body && document.body.children && document.body.children.length > 0);})()",
                            val -> {
                                if ("false".equals(val)) {
                                    Log.w(TAG, "WebView DOM empty on resume; reloading app content");
                                    loadAppContent();
                                }
                            }
                        );
                    }
                });
            }
        }
        if (multicastLock != null && !multicastLock.isHeld()) {
            try { multicastLock.acquire(); } catch (Exception ignored) {}
        }
        new Thread(() -> {
            try {
                dbHelper.purgeExpiredMessages();
                int generated = dbHelper.processDueRecurringExpenses(hlcClock, deviceId);
                if (syncService != null) syncService.broadcastSync();
                if (nearbySyncService != null) nearbySyncService.broadcastSync();
                if (generated > 0) {
                    notifyWebView("DATA_MERGED");
                }
            } catch (Exception ignored) {}
        }, "resume-maintenance").start();
        if (supabaseSyncService != null) supabaseSyncService.onAppResume();
        syncBackgroundServiceState();
        dispatchPendingNotificationOpen();
    }

    @Override
    protected void onPause() {
        super.onPause();
        isAppInForeground = false;
        isAnyForeground = false;
        if (webView != null) {
            webView.onPause();
        }
        if (supabaseSyncService != null) supabaseSyncService.onAppPause();
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        isAppInForeground = false;
        isAnyForeground = false;
        if (webView != null) {
            ViewGroup parent = (ViewGroup) webView.getParent();
            if (parent != null) parent.removeView(webView);
            webView.destroy();
            webView = null;
        }
        if (syncService != null) syncService.stop();
        if (nearbySyncService != null) nearbySyncService.stop();
        if (supabaseSyncService != null) supabaseSyncService.shutdown();
        if (multicastLock != null && multicastLock.isHeld()) {
            multicastLock.release();
        }
    }

    private String expandSupabaseUrlParam(String rawU) {
        if (rawU == null) return "";
        String u = rawU.trim();
        if (u.isEmpty()) return "";
        if (!u.startsWith("http://") && !u.startsWith("https://") && !u.contains(".")) {
            return "https://" + u + ".supabase.co";
        }
        if (!u.startsWith("http://") && !u.startsWith("https://")) {
            return "https://" + u;
        }
        return u;
    }

    private boolean isSafeCloudHttpsUrl(String url) {
        if (url == null || url.trim().isEmpty()) return false;
        try {
            URL u = new URL(url.trim());
            if (!"https".equalsIgnoreCase(u.getProtocol())) return false;
            String host = u.getHost();
            if (host == null || host.trim().isEmpty()) return false;
            String h = host.toLowerCase(Locale.US);
            if (h.equals("localhost") || h.startsWith("127.") || h.startsWith("10.")
                    || h.startsWith("192.168.") || h.startsWith("169.254.")
                    || h.equals("::1") || h.matches("^172\\.(1[6-9]|2[0-9]|3[0-1])\\..*")) {
                return false;
            }
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private void processIncomingInviteLink(final String raw) {
        if (raw == null || raw.trim().isEmpty()) return;
        new Thread(() -> {
            try {
                String groupId = null;
                String groupName = null;
                String ip = null;
                int port = P2pSyncService.SYNC_PORT;
                String sbUrl = null;
                String sbKey = null;
                boolean isExplicitCloudQr = false;

                if (raw.startsWith("splitwise://join") || raw.startsWith("splitwise://cloud") || raw.startsWith("splitwise://c?") || raw.startsWith("splitwise://c/")) {
                    android.net.Uri uri = android.net.Uri.parse(raw);
                    isExplicitCloudQr = raw.startsWith("splitwise://cloud") || raw.startsWith("splitwise://c?") || raw.startsWith("splitwise://c/");
                    groupId = uri.getQueryParameter("gid");
                    groupName = uri.getQueryParameter("name");
                    ip = uri.getQueryParameter("ip");
                    sbUrl = uri.getQueryParameter("sbUrl");
                    if (sbUrl == null || sbUrl.isEmpty()) sbUrl = uri.getQueryParameter("u");
                    sbUrl = expandSupabaseUrlParam(sbUrl);
                    sbKey = uri.getQueryParameter("sbKey");
                    if (sbKey == null || sbKey.isEmpty()) sbKey = uri.getQueryParameter("k");
                    String pStr = uri.getQueryParameter("port");
                    if (pStr != null) {
                        try { port = Integer.parseInt(pStr); } catch (Exception ignored) {}
                    }
                } else if (raw.startsWith("{")) {
                    JSONObject obj = new JSONObject(raw);
                    groupId = obj.optString("gid", obj.optString("groupId", null));
                    groupName = obj.optString("name", obj.optString("groupName", null));
                    ip = obj.optString("ip", obj.optString("host", null));
                    sbUrl = expandSupabaseUrlParam(obj.optString("sbUrl", obj.optString("u", "")));
                    sbKey = obj.optString("sbKey", obj.optString("k", ""));
                    port = obj.optInt("port", P2pSyncService.SYNC_PORT);
                } else {
                    groupId = raw.trim();
                }

                if (port <= 0 || port > 65535) {
                    port = P2pSyncService.SYNC_PORT;
                }

                boolean cloudConfiguredJustNow = false;
                boolean cloudSuccess = false;
                String cloudErr = "";
                if (sbUrl != null && !sbUrl.isEmpty() && sbKey != null && !sbKey.isEmpty()
                        && isSafeCloudHttpsUrl(sbUrl)
                        && supabaseSyncService != null
                        && (isExplicitCloudQr || !supabaseSyncService.isEnabled())) {
                    JSONObject cfgRes = supabaseSyncService.saveAndTestConfig(true, sbUrl, sbKey, true);
                    cloudConfiguredJustNow = true;
                    cloudSuccess = cfgRes.optBoolean("success", false) || cfgRes.optBoolean("connected", false);
                    cloudErr = cfgRes.optString("error", "");
                }

                if (groupId != null && !groupId.isEmpty()) {
                    if (supabaseSyncService != null && supabaseSyncService.isEnabled()) {
                        supabaseSyncService.joinRemoteGroup(groupId, groupName, deviceName, null);
                    } else {
                        dbHelper.joinGroup(groupId, groupName, deviceId, deviceName);
                    }
                    if (ip != null && !ip.isEmpty() && syncService != null) {
                        syncService.connectToPeer(ip, port);
                    }
                    broadcastAllSyncs();
                    final String finalGid = groupId;
                    runOnUiThread(() -> {
                        if (webView != null) {
                            webView.evaluateJavascript("if (window.onGroupJoinedViaQr) window.onGroupJoinedViaQr(" + JSONObject.quote(finalGid) + ");", null);
                        }
                        Toast.makeText(MainActivity.this, "Group joined & syncing!", Toast.LENGTH_SHORT).show();
                    });
                } else if (cloudConfiguredJustNow) {
                    if (cloudSuccess) broadcastAllSyncs();
                    final boolean finalSuccess = cloudSuccess;
                    final String finalErr = cloudErr;
                    runOnUiThread(() -> {
                        if (webView != null) {
                            webView.evaluateJavascript("if (window.onCloudConfigJoinedViaQr) window.onCloudConfigJoinedViaQr(" + finalSuccess + ", " + JSONObject.quote(finalErr) + ");", null);
                        }
                        Toast.makeText(MainActivity.this,
                                finalSuccess ? "☁️ Cloud Sync connected!" : ("Cloud config error: " + finalErr),
                                Toast.LENGTH_LONG).show();
                    });
                }
            } catch (Exception e) {
                Log.e(TAG, "Error handling invite/QR link", e);
            }
        }).start();
    }

    // --- JavaScript Native Bridge ---

    public class AndroidBridge {
        @JavascriptInterface
        public String getDeviceInfo() {
            try {
                JSONObject obj = new JSONObject();
                obj.put("deviceId", deviceId);
                obj.put("deviceName", deviceName);
                obj.put("nameConfigured", getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getBoolean(PREF_NAME_CONFIGURED, false));
                obj.put("ip", getLocalIpAddress());
                obj.put("port", P2pSyncService.SYNC_PORT);
                obj.put("isNativeApp", true);
                String verName = "1.4.0";
                try {
                    verName = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
                } catch (Exception ignored) {}
                obj.put("appVersion", verName);
                return obj.toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void setDeviceName(String newName) {
            if (newName == null || newName.trim().isEmpty()) return;
            String cleaned = newName.trim();
            deviceName = cleaned;
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putString(PREF_DEVICE_NAME, cleaned)
                    .putBoolean(PREF_NAME_CONFIGURED, true)
                    .apply();

            dbHelper.updateMemberNameForDevice(deviceId, cleaned);
            if (syncService != null) {
                syncService.updateDeviceName(cleaned);
            }
            if (nearbySyncService != null) {
                nearbySyncService.updateDeviceName(cleaned);
            }
            if (supabaseSyncService != null) {
                supabaseSyncService.setDeviceName(cleaned);
            }
            broadcastAllSyncs();
        }

        @JavascriptInterface
        public String getGroups() {
            return dbHelper.listGroups(deviceId).toString();
        }

        @JavascriptInterface
        public String createGroup(String name, String userName) {
            JSONObject g = dbHelper.createGroup(name, deviceId, userName);
            broadcastAllSyncs();
            return g.toString();
        }

        @JavascriptInterface
        public String createGroupWithMembers(String name, String userName, String initialMembersJson) {
            try {
                JSONArray initialMembers = (initialMembersJson != null && !initialMembersJson.trim().isEmpty())
                        ? new JSONArray(initialMembersJson) : new JSONArray();
                JSONObject g = dbHelper.createGroupWithMembers(name, deviceId, userName, initialMembers);
                broadcastAllSyncs();
                return g.toString();
            } catch (Exception e) {
                return createGroup(name, userName);
            }
        }

        @JavascriptInterface
        public String joinGroup(String groupId, String userName) {
            return joinGroupWithName(groupId, "", userName);
        }

        @JavascriptInterface
        public String joinGroupWithName(String groupId, String groupName, String userName) {
            if (supabaseSyncService != null && supabaseSyncService.isEnabled()) {
                JSONObject res = supabaseSyncService.joinRemoteGroup(groupId, groupName, userName, null);
                broadcastAllSyncs();
                return res.toString();
            }
            dbHelper.joinGroup(groupId, groupName, deviceId, userName);
            broadcastAllSyncs();
            return "{\"success\": true}";
        }

        @JavascriptInterface
        public void syncNow() {
            broadcastAllSyncs();
            notifyWebView("DATA_MERGED");
        }

        @JavascriptInterface
        public String getInstalledCommit() {
            return getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getString("splitwise_installed_commit", "");
        }

        @JavascriptInterface
        public void setInstalledCommit(String sha) {
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putString("splitwise_installed_commit", sha != null ? sha.trim() : "")
                    .apply();
        }

        @JavascriptInterface
        public String renameGroup(String groupId, String newName) {
            try {
                if (groupId == null || newName == null || newName.trim().isEmpty()) {
                    return "{\"success\": false, \"error\": \"Name cannot be empty\"}";
                }
                JSONObject res = dbHelper.renameGroup(hlcClock, groupId, newName.trim());
                JSONObject packet = new JSONObject();
                packet.put("type", "GROUP_RENAME");
                packet.put("deviceId", deviceId);
                packet.put("groupId", groupId);
                packet.put("name", newName.trim());
                packet.put("updated_hlc", res.optString("updated_hlc", hlcClock.tick()));

                if (syncService != null) {
                    syncService.broadcastGroupRename(packet);
                }
                if (nearbySyncService != null) {
                    nearbySyncService.broadcastGroupRename(packet);
                }
                broadcastAllSyncs();
                notifyWebView("DATA_MERGED");
                return res.toString();
            } catch (Exception e) {
                JSONObject err = new JSONObject();
                try {
                    err.put("success", false);
                    err.put("error", e.getMessage() != null ? e.getMessage() : "Error renaming group");
                } catch (Exception ignored) {}
                return err.toString();
            }
        }

        @JavascriptInterface
        public String getAppLogs() {
            return dbHelper.getRecentSyncLogs().toString();
        }

        @JavascriptInterface
        public void deleteGroup(String groupId) {
            dbHelper.deleteGroup(groupId);
            broadcastAllSyncs();
        }

        @JavascriptInterface
        public String leaveGroup(String groupId) {
            try {
                JSONObject res = (supabaseSyncService != null)
                        ? supabaseSyncService.leaveGroupOnCloudAndLocal(groupId)
                        : dbHelper.leaveGroup(groupId, deviceId);
                if (res.optBoolean("success", false)) {
                    JSONObject packet = new JSONObject();
                    packet.put("type", "MEMBER_REMOVED");
                    packet.put("groupId", groupId);
                    packet.put("memberId", res.optString("memberId", ""));
                    packet.put("deviceId", res.optString("deviceId", deviceId));
                    packet.put("name", res.optString("name", deviceName));
                    packet.put("removedBy", deviceId);
                    packet.put("removedAt", res.optString("removedAt", ""));
                    if (syncService != null) syncService.broadcastMemberRemoved(packet);
                    if (nearbySyncService != null) nearbySyncService.broadcastMemberRemoved(packet);
                    broadcastAllSyncs();
                    notifyWebView("DATA_MERGED");
                }
                return res.toString();
            } catch (Exception e) {
                return "{\"success\":false,\"error\":\"Error leaving group\"}";
            }
        }

        @JavascriptInterface
        public String removeMemberFromGroup(String groupId, String memberId) {
            try {
                JSONObject res = (supabaseSyncService != null)
                        ? supabaseSyncService.removeMemberFromCloudAndLocal(groupId, memberId)
                        : dbHelper.removeMemberFromGroup(groupId, memberId, deviceId);
                if (res.optBoolean("success", false)) {
                    JSONObject packet = new JSONObject();
                    packet.put("type", "MEMBER_REMOVED");
                    packet.put("groupId", groupId);
                    packet.put("memberId", res.optString("memberId", memberId));
                    packet.put("deviceId", res.optString("deviceId", ""));
                    packet.put("name", res.optString("name", "Member"));
                    packet.put("removedBy", deviceId);
                    packet.put("removedAt", res.optString("removedAt", ""));
                    if (syncService != null) syncService.broadcastMemberRemoved(packet);
                    if (nearbySyncService != null) nearbySyncService.broadcastMemberRemoved(packet);
                    broadcastAllSyncs();
                    notifyWebView("DATA_MERGED");
                }
                return res.toString();
            } catch (Exception e) {
                return "{\"success\":false,\"error\":\"Error removing member\"}";
            }
        }

        @JavascriptInterface
        public String getGroupDetail(String groupId) {
            try {
                JSONObject res = new JSONObject();
                JSONArray members = dbHelper.listMembers(groupId);
                JSONArray formerMembers = dbHelper.listFormerMembers(groupId);
                JSONArray expenses = dbHelper.listExpenses(groupId, false);
                res.put("group", dbHelper.getGroup(groupId));
                res.put("members", members);
                res.put("formerMembers", formerMembers);
                res.put("expenses", expenses);

                JSONObject bObj = new JSONObject();
                java.util.Map<String, Double> balances = dbHelper.computeBalancesFromArrays(members, expenses);
                for (java.util.Map.Entry<String, Double> entry : balances.entrySet()) {
                    bObj.put(entry.getKey(), entry.getValue());
                }
                res.put("balances", bObj);
                res.put("settlements", dbHelper.computePairwiseDebtsFromExpenses(expenses));
                res.put("simplifiedSettlements", dbHelper.simplifyDebtsFromBalances(balances));

                return res.toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public String addExpense(String groupId, String desc, double amount, String paidBy, String splitBetweenJson, String category, String date) {
            try {
                if (amount <= 0 || groupId == null || groupId.trim().isEmpty()) return "{}";
                JSONArray split = new JSONArray(splitBetweenJson);
                JSONObject exp = dbHelper.addExpense(hlcClock, groupId, desc, amount, paidBy, split, category, date, deviceId);
                broadcastAllSyncs();
                return exp.toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public String updateExpense(String groupId, String expenseId, String desc, double amount, String paidBy, String splitBetweenJson, String category, String date) {
            try {
                if (amount <= 0 || expenseId == null || expenseId.trim().isEmpty()) return "{}";
                JSONArray split = new JSONArray(splitBetweenJson);
                JSONObject exp = dbHelper.updateExpense(hlcClock, expenseId, desc, amount, paidBy, split, category, date, deviceId);
                broadcastAllSyncs();
                return exp.toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void deleteExpense(String groupId, String expenseId) {
            dbHelper.deleteExpense(hlcClock, expenseId);
            broadcastAllSyncs();
        }

        @JavascriptInterface
        public String settleDebt(String groupId, String payerId, String receiverId, double amount) {
            if (amount <= 0) return "{}";
            JSONObject s = dbHelper.settleDebt(hlcClock, groupId, payerId, receiverId, amount, deviceId);
            broadcastAllSyncs();
            return s.toString();
        }

        @JavascriptInterface
        public String getPeers() {
            Map<String, JSONObject> peerMap = new LinkedHashMap<>();

            // 1. Wi-Fi Mesh Peers
            if (syncService != null) {
                for (P2pSyncService.PeerInfo p : syncService.getDiscoveredPeers()) {
                    try {
                        JSONObject obj = new JSONObject();
                        String dName = (p.name != null && !p.name.trim().isEmpty()) ? p.name.trim() : "Nearby Peer";
                        String devId = (p.deviceId != null) ? p.deviceId.trim() : "";
                        obj.put("name", dName);
                        obj.put("host", p.host != null ? p.host : "");
                        obj.put("port", p.port);
                        obj.put("deviceId", devId);
                        obj.put("type", "Local Wi-Fi Mesh");
                        obj.put("isWifi", true);
                        obj.put("connected", true);

                        String key = !devId.isEmpty() ? ("dev:" + devId) : ("name:" + dName.toLowerCase(Locale.ROOT));
                        peerMap.put(key, obj);
                    } catch (Exception ignored) {}
                }
            }

            // 2. Quick Share (Nearby Connections) Peers
            if (nearbySyncService != null) {
                for (JSONObject np : nearbySyncService.getNearbyPeers()) {
                    try {
                        String devId = np.optString("deviceId", "").trim();
                        String name = np.optString("name", "Nearby Peer").trim();
                        String key = !devId.isEmpty() ? ("dev:" + devId) : ("name:" + name.toLowerCase(Locale.ROOT));

                        JSONObject existing = peerMap.get(key);
                        if (existing == null && !name.isEmpty()) {
                            // Secondary check: match by case-insensitive name if deviceId key didn't hit
                            for (JSONObject candidate : peerMap.values()) {
                                if (candidate.optString("name", "").equalsIgnoreCase(name)) {
                                    existing = candidate;
                                    break;
                                }
                            }
                        }

                        if (existing != null) {
                            // Merge into a single Dual Mesh peer!
                            existing.put("type", "Dual Mesh (Wi-Fi + BLE)");
                            existing.put("isDual", true);
                            existing.put("isNearby", true);
                            existing.put("connected", true);
                            if (existing.optString("deviceId", "").isEmpty() && !devId.isEmpty()) {
                                existing.put("deviceId", devId);
                            }
                            if (np.has("id")) {
                                existing.put("nearbyEndpointId", np.getString("id"));
                            }
                        } else {
                            // Pure Nearby peer
                            np.put("isNearby", true);
                            peerMap.put(key, np);
                        }
                    } catch (Exception ignored) {}
                }
            }

            // 3. Cloud Presence Peers (Supabase — remote users with Cloud Sync enabled)
            if (supabaseSyncService != null && supabaseSyncService.isEnabled()) {
                JSONArray cloudPeers = dbHelper.listCloudPeers();
                long nowMs = System.currentTimeMillis();
                for (int i = 0; i < cloudPeers.length(); i++) {
                    try {
                        JSONObject cp = cloudPeers.getJSONObject(i);
                        String devId = cp.optString("device_id", "").trim();
                        if (devId.isEmpty() || devId.equals(deviceId)) continue;
                        String name = cp.optString("name", "Cloud Peer").trim();
                        if (name.isEmpty()) name = "Cloud Peer";
                        boolean rawOnline = cp.optBoolean("is_online", false);
                        String lastSeenAt = cp.optString("last_seen_at", "");
                        long seenMs = parseIsoMillis(lastSeenAt);
                        boolean isCloudOnline = rawOnline && seenMs > 0 && (nowMs - seenMs) <= 150000L;

                        String key = "dev:" + devId;
                        JSONObject existing = peerMap.get(key);
                        if (existing == null) {
                            for (JSONObject candidate : peerMap.values()) {
                                if (candidate.optString("name", "").equalsIgnoreCase(name)) {
                                    existing = candidate;
                                    break;
                                }
                            }
                        }

                        if (existing != null) {
                            existing.put("isCloud", true);
                            existing.put("isCloudOnline", isCloudOnline);
                            existing.put("lastSeenAt", lastSeenAt);
                            if (existing.optString("deviceId", "").isEmpty()) {
                                existing.put("deviceId", devId);
                            }
                        } else {
                            JSONObject obj = new JSONObject();
                            obj.put("deviceId", devId);
                            obj.put("name", name);
                            obj.put("isCloud", true);
                            obj.put("isCloudOnline", isCloudOnline);
                            obj.put("lastSeenAt", lastSeenAt);
                            obj.put("connected", isCloudOnline);
                            obj.put("type", isCloudOnline ? "Cloud Online" : "Cloud Offline");
                            peerMap.put(key, obj);
                        }
                    } catch (Exception ignored) {}
                }
            }

            JSONArray arr = new JSONArray();
            for (JSONObject p : peerMap.values()) {
                arr.put(p);
            }
            return arr.toString();
        }

        private long parseIsoMillis(String iso) {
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

        @JavascriptInterface
        public String getMessages(String groupId) {
            return dbHelper.listMessages(groupId).toString();
        }

        @JavascriptInterface
        public String sendMessage(String groupId, String text) {
            try {
                JSONObject msg = dbHelper.addMessage(hlcClock, groupId, deviceId, deviceName, text);
                if (syncService != null) {
                    syncService.broadcastChatMessage(groupId, msg);
                }
                if (nearbySyncService != null) {
                    nearbySyncService.broadcastChatMessage(groupId, msg);
                }
                broadcastAllSyncs();
                return msg.toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void clearChat(String groupId) {
            dbHelper.clearChatLocally(groupId);
            notifyWebView("DATA_MERGED");
        }

        @JavascriptInterface
        public String getPendingInvites() {
            return dbHelper.listPendingInvites().toString();
        }

        @JavascriptInterface
        public void dismissInvite(String groupId) {
            dbHelper.dismissInvite(groupId);
        }

        @JavascriptInterface
        public void sendGroupInvite(String groupId, String groupName, String targetDeviceId) {
            if (syncService != null) {
                syncService.sendGroupInvite(groupId, groupName, targetDeviceId);
            }
            if (nearbySyncService != null) {
                nearbySyncService.sendGroupInvite(groupId, groupName, targetDeviceId);
            }
        }

        @JavascriptInterface
        public void connectPeer(String host, int port) {
            syncService.connectToPeer(host, port);
        }

        // 1-Tap QR Scanner via Google Code Scanner
        @JavascriptInterface
        public void scanQrCode() {
            runOnUiThread(() -> {
                if (barcodeScanner == null) {
                    Toast.makeText(MainActivity.this, "Scanner initializing...", Toast.LENGTH_SHORT).show();
                    return;
                }
                barcodeScanner.startScan()
                        .addOnSuccessListener(barcode -> {
                            String raw = barcode.getRawValue();
                            if (raw != null) {
                                handleScannedCode(raw);
                            }
                        })
                        .addOnFailureListener(e -> {
                            Log.e(TAG, "QR scan cancelled or failed: " + e.getMessage());
                            Toast.makeText(MainActivity.this, "Scan cancelled", Toast.LENGTH_SHORT).show();
                        });
            });
        }

        @JavascriptInterface
        public String generateQrSvg(String text) {
            if (text == null || text.isEmpty()) return "";
            try {
                Map<EncodeHintType, Object> hints = new HashMap<>();
                hints.put(EncodeHintType.CHARACTER_SET, "UTF-8");
                hints.put(EncodeHintType.ERROR_CORRECTION, ErrorCorrectionLevel.M);
                hints.put(EncodeHintType.MARGIN, 2);

                BitMatrix matrix = new QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0, hints);
                int w = matrix.getWidth();
                int h = matrix.getHeight();
                int cell = 8;
                int totalW = w * cell;
                int totalH = h * cell;

                StringBuilder sb = new StringBuilder();
                sb.append("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 ")
                        .append(totalW).append(" ").append(totalH)
                        .append("\" width=\"100%\" height=\"100%\">");
                sb.append("<rect width=\"100%\" height=\"100%\" fill=\"#ffffff\" rx=\"12\"/>");
                for (int y = 0; y < h; y++) {
                    for (int x = 0; x < w; x++) {
                        if (matrix.get(x, y)) {
                            sb.append("<rect x=\"").append(x * cell)
                                    .append("\" y=\"").append(y * cell)
                                    .append("\" width=\"").append(cell)
                                    .append("\" height=\"").append(cell)
                                    .append("\" fill=\"#0f172a\"/>");
                        }
                    }
                }
                sb.append("</svg>");
                return sb.toString();
            } catch (Exception e) {
                Log.w(TAG, "ZXing QR SVG error: " + e.getMessage());
                return "";
            }
        }

        private void handleScannedCode(String raw) {
            processIncomingInviteLink(raw);
        }

        // CSV Import & Export
        @JavascriptInterface
        public String importCsv(String csvContent, String groupId, String groupName) {
            JSONObject res = dbHelper.importSplitwiseCsv(hlcClock, csvContent, groupId, groupName, deviceId);
            broadcastAllSyncs();
            return res.toString();
        }

        @JavascriptInterface
        public String importLocalExportCsv() {
            try {
                File[] candidates = new File[] {
                    new File("/data/data/com.termux/files/home/downloads/export.csv"),
                    new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "export.csv"),
                    new File(getExternalFilesDir(null), "export.csv")
                };

                File found = null;
                for (File f : candidates) {
                    if (f.exists() && f.canRead()) {
                        found = f;
                        break;
                    }
                }

                if (found == null) {
                    return "{\"success\": false, \"error\": \"export.csv not found in Downloads folder\"}";
                }

                StringBuilder sb = new StringBuilder();
                try (BufferedReader reader = new BufferedReader(new FileReader(found))) {
                    String line;
                    while ((line = reader.readLine()) != null) {
                        sb.append(line).append("\n");
                    }
                }

                JSONObject res = dbHelper.importSplitwiseCsv(hlcClock, sb.toString(), null, "Flat Expenses", deviceId);
                broadcastAllSyncs();
                return res.toString();
            } catch (Exception e) {
                JSONObject err = new JSONObject();
                try {
                    err.put("success", false);
                    err.put("error", e.getMessage() != null ? e.getMessage() : "Error renaming group");
                } catch (Exception ignored) {}
                return err.toString();
            }
        }

        @JavascriptInterface
        public String exportCsv(String groupId) {
            return dbHelper.exportSplitwiseCsv(groupId);
        }

        @JavascriptInterface
        public String getActivityFeed(String groupId) {
            return dbHelper.getActivityFeed(groupId).toString();
        }

        // --- Supabase Online Cloud Sync Bridge ---

        @JavascriptInterface
        public String getSupabaseConfig() {
            return supabaseSyncService != null ? supabaseSyncService.getStatus().toString() : "{\"enabled\":false}";
        }

        @JavascriptInterface
        public String saveSupabaseConfig(boolean enabled, String url, String anonKey) {
            if (supabaseSyncService == null) {
                return "{\"success\":false,\"error\":\"Cloud service not initialized\"}";
            }
            JSONObject res = supabaseSyncService.saveAndTestConfig(enabled, url, anonKey);
            syncBackgroundServiceState();
            return res.toString();
        }

        @JavascriptInterface
        public String setBackgroundSyncEnabled(boolean enabled) {
            if (supabaseSyncService != null) {
                supabaseSyncService.setBackgroundSyncEnabled(enabled);
                syncBackgroundServiceState();
                return "{\"success\":true,\"backgroundSyncEnabled\":" + enabled + "}";
            }
            return "{\"success\":false}";
        }

        @JavascriptInterface
        public String syncSupabaseNow() {
            return supabaseSyncService != null
                    ? supabaseSyncService.syncNowBlocking().toString()
                    : "{\"success\":false,\"error\":\"Cloud service not initialized\"}";
        }

        @JavascriptInterface
        public String previewRemoteGroup(String groupId) {
            return supabaseSyncService != null
                    ? supabaseSyncService.fetchRemoteGroupPreview(groupId).toString()
                    : "{\"found\":false,\"error\":\"Cloud service not initialized\"}";
        }

        @JavascriptInterface
        public String joinGroupRemote(String groupId, String groupName, String userName, String claimMemberId) {
            if (supabaseSyncService != null) {
                JSONObject res = supabaseSyncService.joinRemoteGroup(groupId, groupName, userName, claimMemberId);
                broadcastAllSyncs();
                return res.toString();
            }
            dbHelper.joinGroup(groupId, groupName, deviceId, userName);
            broadcastAllSyncs();
            return "{\"success\":true}";
        }

        @JavascriptInterface
        public String claimMemberSlot(String groupId, String targetMemberId, String myName) {
            if (supabaseSyncService != null) {
                JSONObject res = supabaseSyncService.claimMemberOnCloudAndLocal(groupId, targetMemberId, myName);
                notifyWebView("DATA_MERGED");
                return res.toString();
            }
            JSONObject res = dbHelper.claimMemberSlot(hlcClock, groupId, targetMemberId, deviceId, myName);
            notifyWebView("DATA_MERGED");
            return res.toString();
        }

        @JavascriptInterface
        public String getMongoConfig() {
            return getSupabaseConfig();
        }

        @JavascriptInterface
        public void saveMongoConfig(String json) {
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putString("mongo_config", json)
                    .apply();
        }

        @JavascriptInterface
        public int getBridgeVersion() {
            return BRIDGE_VERSION;
        }

        @JavascriptInterface
        public void triggerHaptic() {
            runOnUiThread(() -> {
                if (webView != null) {
                    webView.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP);
                }
            });
        }

        @JavascriptInterface
        public int getChatRetention(String groupId) {
            return dbHelper.getChatRetentionSeconds(groupId);
        }

        @JavascriptInterface
        public String setChatRetention(String groupId, int ttlSeconds) {
            int purged = dbHelper.setChatRetentionSeconds(groupId, ttlSeconds);
            if (supabaseSyncService != null && supabaseSyncService.isEnabled() && ttlSeconds > 0) {
                supabaseSyncService.purgeConversationCloudAsync(groupId, ttlSeconds);
            }
            notifyWebView("DATA_MERGED");
            try {
                JSONObject res = new JSONObject();
                res.put("success", true);
                res.put("ttlSeconds", Math.max(0, ttlSeconds));
                res.put("purged", purged);
                return res.toString();
            } catch (Exception e) {
                return "{\"success\":true}";
            }
        }

        @JavascriptInterface
        public void clearChatEverywhere(String groupId) {
            dbHelper.clearChatLocally(groupId);
            if (supabaseSyncService != null && supabaseSyncService.isEnabled()) {
                supabaseSyncService.clearChatEverywhereAsync(groupId);
            }
            notifyWebView("DATA_MERGED");
        }

        @JavascriptInterface
        public String getChatSummaries() {
            return dbHelper.getChatSummaries().toString();
        }

        @JavascriptInterface
        public String setGroupArchived(String groupId, boolean archived) {
            dbHelper.setGroupArchived(groupId, archived);
            notifyWebView("DATA_MERGED");
            return "{\"success\":true,\"archived\":" + archived + "}";
        }

        @JavascriptInterface
        public String setGroupMeta(String groupId, String groupType, String icon, String tripStart, String tripEnd) {
            dbHelper.setGroupMeta(hlcClock, groupId, groupType, icon, tripStart, tripEnd);
            broadcastAllSyncs();
            try {
                JSONObject res = dbHelper.getGroupMeta(groupId);
                res.put("success", true);
                return res.toString();
            } catch (Exception e) {
                return "{\"success\":true}";
            }
        }

        @JavascriptInterface
        public String addRecurringExpense(String groupId, String desc, double amount, String paidBy, String splitJson, String category, String frequency, String firstDueDate) {
            try {
                JSONArray splitArr = new JSONArray(splitJson);
                JSONObject rec = dbHelper.addRecurringExpense(groupId, desc, amount, paidBy, splitArr, category, frequency, firstDueDate);
                return rec.toString();
            } catch (Exception e) {
                JSONObject err = new JSONObject();
                try {
                    err.put("error", e.getMessage() != null ? e.getMessage() : "Error adding recurring expense");
                } catch (Exception ignored) {}
                return err.toString();
            }
        }

        @JavascriptInterface
        public String listRecurringExpenses(String groupId) {
            return dbHelper.listRecurringExpenses(groupId).toString();
        }

        @JavascriptInterface
        public void deleteRecurringExpense(String recId) {
            dbHelper.deleteRecurringExpense(recId);
        }

        @JavascriptInterface
        public String exportFullBackup() {
            return dbHelper.exportFullBackupJson(deviceId).toString();
        }

        @JavascriptInterface
        public String saveExportFile(String filename, String mimeType, String content) {
            JSONObject res = new JSONObject();
            try {
                String safeName = (filename != null ? filename.trim() : "")
                        .replaceAll("[^a-zA-Z0-9._-]", "_");
                if (safeName.isEmpty() || safeName.startsWith(".")) {
                    safeName = "settlemint_export.txt";
                }
                String safeMime = (mimeType != null && !mimeType.trim().isEmpty())
                        ? mimeType.split(";")[0].trim()
                        : "application/octet-stream";
                byte[] bytes = (content != null ? content : "").getBytes(StandardCharsets.UTF_8);

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    values.put(MediaStore.Downloads.IS_PENDING, 1);

                    Uri itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (itemUri == null) {
                        throw new Exception("Could not create file in Downloads");
                    }
                    try (OutputStream os = resolver.openOutputStream(itemUri)) {
                        if (os == null) throw new Exception("Could not open output stream");
                        os.write(bytes);
                        os.flush();
                    } catch (Exception writeErr) {
                        try { resolver.delete(itemUri, null, null); } catch (Exception ignored) {}
                        throw writeErr;
                    }
                    ContentValues done = new ContentValues();
                    done.put(MediaStore.Downloads.IS_PENDING, 0);
                    resolver.update(itemUri, done, null, null);

                    res.put("success", true);
                    res.put("filename", safeName);
                    res.put("path", "Downloads/" + safeName);
                    return res.toString();
                } else {
                    File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (dir == null) dir = getFilesDir();
                    if (!dir.exists()) dir.mkdirs();
                    File outFile = new File(dir, safeName);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(bytes);
                        fos.flush();
                    }
                    res.put("success", true);
                    res.put("filename", safeName);
                    res.put("path", outFile.getAbsolutePath());
                    return res.toString();
                }
            } catch (Exception e) {
                try {
                    res.put("success", false);
                    res.put("error", e.getMessage() != null ? e.getMessage() : "Failed to save file");
                } catch (Exception ignored) {}
                return res.toString();
            }
        }

        @JavascriptInterface
        public String importFullBackup(String rawJson) {
            JSONObject res = dbHelper.importFullBackupJson(hlcClock, rawJson);
            if (res.optBoolean("success", false)) {
                broadcastAllSyncs();
                notifyWebView("DATA_MERGED");
            }
            return res.toString();
        }

        @JavascriptInterface
        public String getAppVersion() {
            try {
                android.content.pm.PackageInfo pInfo = getPackageManager().getPackageInfo(getPackageName(), 0);
                return pInfo.versionName;
            } catch (Exception e) {
                return "1.4.1";
            }
        }

        private boolean isAllowedApkUpdateHost(String host) {
            if (host == null) return false;
            String h = host.toLowerCase(Locale.US);
            return h.equals("github.com")
                    || h.equals("api.github.com")
                    || h.equals("objects.githubusercontent.com")
                    || h.equals("release-assets.githubusercontent.com")
                    || h.equals("github-releases.githubusercontent.com");
        }

        private InputStream openStreamWithRedirects(String initialUrl) throws Exception {
            String currentUrl = initialUrl;
            for (int i = 0; i < 6; i++) {
                URL u = new URL(currentUrl);
                if (!"https".equalsIgnoreCase(u.getProtocol()) || !isAllowedApkUpdateHost(u.getHost())) {
                    throw new SecurityException("Blocked untrusted update URL host: " + u.getHost());
                }
                HttpURLConnection conn = (HttpURLConnection) u.openConnection();
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(90000);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("User-Agent", "SplitwiseP2P-Android");
                String host = u.getHost().toLowerCase(Locale.US);
                conn.setRequestProperty("Accept", "api.github.com".equals(host) ? "application/vnd.github.v3.raw" : "*/*");
                if ("api.github.com".equals(host) || "github.com".equals(host)) {
                    String pat = SecurePrefs.getSecret(MainActivity.this, "github_pat");
                    if (pat != null && !pat.trim().isEmpty()) {
                        conn.setRequestProperty("Authorization", "Bearer " + pat.trim());
                    }
                }
                int code = conn.getResponseCode();
                if (code == HttpURLConnection.HTTP_MOVED_PERM || code == HttpURLConnection.HTTP_MOVED_TEMP
                        || code == 303 || code == 307 || code == 308) {
                    String loc = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (loc != null && !loc.isEmpty()) {
                        currentUrl = new URL(u, loc).toString();
                        continue;
                    }
                }
                if (code >= 200 && code < 300) {
                    return conn.getInputStream();
                }
                conn.disconnect();
                throw new Exception("HTTP " + code + " from " + currentUrl);
            }
            throw new Exception("Too many redirects for " + initialUrl);
        }

        @SuppressWarnings("deprecation")
        private boolean verifyApkMatchesInstalledApp(File apkFile) {
            try {
                PackageManager pm = getPackageManager();
                String path = apkFile.getAbsolutePath();
                int flags = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
                        ? PackageManager.GET_SIGNING_CERTIFICATES
                        : PackageManager.GET_SIGNATURES;
                android.content.pm.PackageInfo archiveInfo = pm.getPackageArchiveInfo(path, flags);
                android.content.pm.PackageInfo selfInfo = pm.getPackageInfo(getPackageName(), flags);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                        && (archiveInfo == null || archiveInfo.signingInfo == null)) {
                    archiveInfo = pm.getPackageArchiveInfo(path, PackageManager.GET_SIGNATURES);
                }
                if (archiveInfo == null || !getPackageName().equals(archiveInfo.packageName)) {
                    return false;
                }
                Set<String> selfDigests = getCertSha256Set(selfInfo);
                Set<String> apkDigests = getCertSha256Set(archiveInfo);
                if (selfDigests.isEmpty() || apkDigests.isEmpty()) return false;
                for (String d : apkDigests) {
                    if (selfDigests.contains(d)) return true;
                }
                return false;
            } catch (Exception e) {
                Log.w(TAG, "APK signature check failed: " + e.getMessage());
                return false;
            }
        }

        @SuppressWarnings("deprecation")
        private Set<String> getCertSha256Set(android.content.pm.PackageInfo pInfo) {
            Set<String> digests = new java.util.HashSet<>();
            try {
                android.content.pm.Signature[] sigs = null;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && pInfo.signingInfo != null) {
                    sigs = pInfo.signingInfo.hasMultipleSigners()
                            ? pInfo.signingInfo.getApkContentsSigners()
                            : pInfo.signingInfo.getSigningCertificateHistory();
                }
                if ((sigs == null || sigs.length == 0) && pInfo.signatures != null) {
                    sigs = pInfo.signatures;
                }
                if (sigs != null) {
                    java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
                    for (android.content.pm.Signature s : sigs) {
                        byte[] h = md.digest(s.toByteArray());
                        StringBuilder sb = new StringBuilder();
                        for (byte b : h) sb.append(String.format(Locale.US, "%02x", b));
                        digests.add(sb.toString());
                    }
                }
            } catch (Exception ignored) {}
            return digests;
        }

        @JavascriptInterface
        public void setGitHubToken(String token) {
            SecurePrefs.putSecret(MainActivity.this, "github_pat", token != null ? token.trim() : "");
        }

        @JavascriptInterface
        public String getGitHubToken() {
            String tok = SecurePrefs.getSecret(MainActivity.this, "github_pat");
            return tok != null ? tok : "";
        }

        @JavascriptInterface
        public void performOtaUpdate(String commitSha) {
            installApkUpdate("https://github.com/FLAMEPOSEIDON/splitwise-p2p/releases/latest/download/SplitwiseP2P.apk");
        }

        @JavascriptInterface
        public void installApkUpdate(String downloadUrl) {
            new Thread(() -> {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, "⬇️ Downloading APK update directly inside app...", Toast.LENGTH_SHORT).show());
                try {
                    String url = (downloadUrl != null && !downloadUrl.trim().isEmpty())
                            ? downloadUrl.trim()
                            : "https://github.com/FLAMEPOSEIDON/splitwise-p2p/releases/latest/download/SplitwiseP2P.apk";

                    File destDir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (destDir == null) destDir = getFilesDir();
                    File apkFile = new File(destDir, "SplitwiseP2P-update.apk");
                    if (apkFile.exists()) apkFile.delete();

                    try (InputStream in = openStreamWithRedirects(url);
                         FileOutputStream out = new FileOutputStream(apkFile)) {
                        byte[] buffer = new byte[16384];
                        int read;
                        while ((read = in.read(buffer)) != -1) {
                            out.write(buffer, 0, read);
                        }
                    }

                    if (!apkFile.exists() || apkFile.length() < 100000) {
                        throw new Exception("Downloaded APK is too small or incomplete");
                    }
                    if (!verifyApkMatchesInstalledApp(apkFile)) {
                        apkFile.delete();
                        throw new SecurityException("APK package or signing certificate mismatch");
                    }

                    runOnUiThread(() -> {
                        try {
                            Toast.makeText(MainActivity.this, "📦 Download complete! Launching installer...", Toast.LENGTH_SHORT).show();

                            // Android 8+ Check unknown sources permission
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                                if (!getPackageManager().canRequestPackageInstalls()) {
                                    Toast.makeText(MainActivity.this, "Please allow Splitwise P2P to install updates, then tap install", Toast.LENGTH_LONG).show();
                                    Intent manageIntent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                                    manageIntent.setData(Uri.parse("package:" + getPackageName()));
                                    manageIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                    startActivity(manageIntent);
                                }
                            }

                            Uri apkUri = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".fileprovider", apkFile);
                            Intent intent = new Intent(Intent.ACTION_VIEW);
                            intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
                            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(intent);
                        } catch (Exception ex) {
                            Log.e(TAG, "Failed to launch package installer", ex);
                            Toast.makeText(MainActivity.this, "Installer error: " + ex.getMessage(), Toast.LENGTH_LONG).show();
                        }
                    });
                } catch (Exception e) {
                    Log.e(TAG, "Direct APK download failed: " + e.getMessage(), e);
                    runOnUiThread(() -> {
                        Toast.makeText(MainActivity.this, "In-app download error: " + e.getMessage(), Toast.LENGTH_LONG).show();
                    });
                }
            }).start();
        }
    }
}
