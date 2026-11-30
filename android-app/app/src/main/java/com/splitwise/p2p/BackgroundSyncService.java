package com.splitwise.p2p;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * BackgroundSyncService — Battery-optimized foreground dataSync service keeping
 * SettleMint reachable ("Online") in Supabase Cloud and delivering background alerts
 * for new chats and expenses when MainActivity is minimized or closed.
 *
 * Uses adaptive intervals + 3-request lightweight HLC probing (no full pulls unless changed):
 *  - Screen ON: 60s cadence (inside 150s cloud freshness window)
 *  - Screen OFF: 110s cadence (cuts screen-off wakeups by >4x while staying Online)
 *  - Android Battery Saver ON: 240s low-power cadence
 */
public class BackgroundSyncService extends Service {
    private static final String TAG = "BackgroundSyncService";
    private static final String PREFS_NAME = "SplitwiseP2P_Prefs";
    private static final String PREF_DEVICE_ID = "deviceId";
    private static final String PREF_DEVICE_NAME = "deviceName";

    public static final String ACTION_START = "com.splitwise.p2p.action.START_BG_SYNC";
    public static final String ACTION_STOP = "com.splitwise.p2p.action.STOP_BG_SYNC";

    private static final String CHANNEL_BG_SERVICE = "settlemint_bg_service";
    private static final String CHANNEL_UPDATES = "settlemint_updates";
    private static final int NOTIF_ID_SERVICE = 1901;
    private static final int NOTIF_ID_ALERT = 2001;

    private static final long DELAY_SCREEN_ON_SEC = 60L;
    private static final long DELAY_SCREEN_OFF_SEC = 110L;
    private static final long DELAY_POWER_SAVE_SEC = 240L;

    private ScheduledExecutorService scheduler;
    private volatile boolean stopped = false;
    private DatabaseHelper dbHelper;
    private HlcClock hlcClock;
    private SupabaseSyncService cloudSync;

    public static void startIfForeground(Context context) {
        if (context == null) return;
        try {
            Intent intent = new Intent(context, BackgroundSyncService.class);
            intent.setAction(ACTION_START);
            ContextCompat.startForegroundService(context, intent);
        } catch (Exception e) {
            Log.d(TAG, "Unable to start BackgroundSyncService: " + e.getMessage());
        }
    }

    public static void stop(Context context) {
        if (context == null) return;
        try {
            Intent intent = new Intent(context, BackgroundSyncService.class);
            context.stopService(intent);
        } catch (Exception ignored) {}
    }

    public static void showAlertNotification(Context context, String title, String body) {
        if (context == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                return;
            }
            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationChannel ch = new NotificationChannel(
                        CHANNEL_UPDATES,
                        "SettleMint Updates",
                        NotificationManager.IMPORTANCE_DEFAULT
                );
                nm.createNotificationChannel(ch);
            }
            Intent tapIntent = new Intent(context, MainActivity.class);
            tapIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            int piFlags = PendingIntent.FLAG_UPDATE_CURRENT
                    | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
            PendingIntent pi = PendingIntent.getActivity(context, 1, tapIntent, piFlags);

            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_UPDATES)
                    .setSmallIcon(R.drawable.ic_launcher)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setAutoCancel(true)
                    .setContentIntent(pi)
                    .setPriority(NotificationCompat.PRIORITY_DEFAULT);
            nm.notify(NOTIF_ID_ALERT, builder.build());
        } catch (Exception ignored) {}
    }

    @Override
    public void onCreate() {
        super.onCreate();
        ensureChannels();
        initSyncComponents();
    }

    private void initSyncComponents() {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        String devId = prefs.getString(PREF_DEVICE_ID, "local");
        String devName = prefs.getString(PREF_DEVICE_NAME, "Android Peer");
        dbHelper = DatabaseHelper.getInstance(this);
        hlcClock = new HlcClock(devId);
        cloudSync = new SupabaseSyncService(this, devId, devName, hlcClock, dbHelper, null);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopped = true;
            if (cloudSync == null) initSyncComponents();
            if (cloudSync != null) {
                cloudSync.setBackgroundSyncEnabled(false);
            }
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }

        stopped = false;
        if (cloudSync == null) {
            initSyncComponents();
        }
        cloudSync.loadConfig();

        if (!cloudSync.isEnabled() || !cloudSync.isBackgroundSyncEnabled()) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }

        Notification notif = buildServiceNotification();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIF_ID_SERVICE, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIF_ID_SERVICE, notif);
            }
        } catch (Exception e) {
            Log.w(TAG, "startForeground failed: " + e.getMessage());
            stopSelf();
            return START_NOT_STICKY;
        }

        startAdaptiveLoop();
        return START_STICKY;
    }

    private synchronized void startAdaptiveLoop() {
        if (scheduler != null && !scheduler.isShutdown()) return;
        scheduler = Executors.newSingleThreadScheduledExecutor();
        scheduleNextTick(30L);
    }

    private void scheduleNextTick(long delaySeconds) {
        if (stopped || scheduler == null || scheduler.isShutdown()) return;
        scheduler.schedule(this::runBackgroundTick, delaySeconds, TimeUnit.SECONDS);
    }

    private long computeAdaptiveDelaySeconds() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP && pm.isPowerSaveMode()) {
                    return DELAY_POWER_SAVE_SEC;
                }
                if (!pm.isInteractive()) {
                    return DELAY_SCREEN_OFF_SEC;
                }
            }
        } catch (Exception ignored) {}
        return DELAY_SCREEN_ON_SEC;
    }

    private void runBackgroundTick() {
        try {
            if (stopped) return;
            if (!MainActivity.isAnyForeground) {
                if (cloudSync == null) initSyncComponents();
                cloudSync.loadConfig();
                SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                String latestName = prefs.getString(PREF_DEVICE_NAME, null);
                if (latestName != null && !latestName.trim().isEmpty()) {
                    cloudSync.setDeviceName(latestName.trim());
                }

                if (!cloudSync.isEnabled() || !cloudSync.isBackgroundSyncEnabled()) {
                    stopped = true;
                    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
                    stopSelf();
                    return;
                }

                int merged = cloudSync.syncBackgroundBlocking();
                if (merged > 0 && !MainActivity.isAnyForeground) {
                    showAlertNotification(this, "SettleMint • New Sync Update", merged + " new cloud update(s) received");
                }
            }
        } catch (Exception e) {
            Log.d(TAG, "Background tick error: " + e.getMessage());
        }
        scheduleNextTick(computeAdaptiveDelaySeconds());
    }

    private void ensureChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            NotificationChannel bgCh = new NotificationChannel(
                    CHANNEL_BG_SERVICE,
                    "Background Cloud Sync",
                    NotificationManager.IMPORTANCE_MIN
            );
            bgCh.setShowBadge(false);
            bgCh.setSound(null, null);
            nm.createNotificationChannel(bgCh);

            NotificationChannel alertCh = new NotificationChannel(
                    CHANNEL_UPDATES,
                    "SettleMint Updates",
                    NotificationManager.IMPORTANCE_DEFAULT
            );
            nm.createNotificationChannel(alertCh);
        }
    }

    private Notification buildServiceNotification() {
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT
                | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(this, 10, openIntent, piFlags);

        Intent stopIntent = new Intent(this, BackgroundSyncService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 11, stopIntent, piFlags);

        return new NotificationCompat.Builder(this, CHANNEL_BG_SERVICE)
                .setSmallIcon(R.drawable.ic_launcher)
                .setContentTitle("SettleMint • Always-Online Active")
                .setContentText("Receiving chats & expense alerts in background")
                .setOngoing(true)
                .setSilent(true)
                .setContentIntent(openPi)
                .addAction(0, "Pause", stopPi)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .build();
    }

    @Override
    public void onDestroy() {
        stopped = true;
        super.onDestroy();
        if (scheduler != null) {
            scheduler.shutdownNow();
            scheduler = null;
        }
        if (cloudSync != null) {
            cloudSync.shutdown();
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
