package com.splitwise.p2p;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

/**
 * BackgroundSyncJobService — Silent periodic background sync (~15 min OS cadence)
 * with ZERO permanent notification banner in the notification panel.
 *
 * Wakes up quietly on network connectivity, runs the 3-request lightweight HLC probe,
 * and shows WhatsApp-style notifications only when unseen chats or expenses arrive.
 */
public class BackgroundSyncJobService extends JobService {
    private static final String TAG = "BackgroundSyncJob";
    private static final int JOB_ID = 4782;
    private static final long PERIOD_MILLIS = 15L * 60L * 1000L; // OS minimum 15 min
    private static final String PREFS_NAME = "SplitwiseP2P_Prefs";

    private volatile boolean cancelled = false;

    public static void schedulePeriodicSync(Context context) {
        if (context == null) return;
        try {
            JobScheduler js = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js == null) return;
            for (JobInfo existing : js.getAllPendingJobs()) {
                if (existing.getId() == JOB_ID) {
                    return; // Already scheduled
                }
            }
            ComponentName cn = new ComponentName(context, BackgroundSyncJobService.class);
            JobInfo info = new JobInfo.Builder(JOB_ID, cn)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPeriodic(PERIOD_MILLIS)
                    .setPersisted(true)
                    .build();
            js.schedule(info);
        } catch (Exception e) {
            Log.d(TAG, "Unable to schedule periodic sync job: " + e.getMessage());
        }
    }

    public static void cancelPeriodicSync(Context context) {
        if (context == null) return;
        try {
            JobScheduler js = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js != null) {
                js.cancel(JOB_ID);
            }
        } catch (Exception ignored) {}
    }

    @Override
    public boolean onStartJob(final JobParameters params) {
        cancelled = false;
        if (MainActivity.isAnyForeground) {
            return false; // Foreground poller handles sync while app is open
        }

        Thread t = new Thread(() -> {
            SupabaseSyncService cloudSync = null;
            try {
                if (cancelled || MainActivity.isAnyForeground) {
                    return;
                }
                SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                String devId = prefs.getString("deviceId", "local");
                String devName = prefs.getString("deviceName", "Android Peer");
                DatabaseHelper dbHelper = DatabaseHelper.getInstance(this);
                HlcClock clock = new HlcClock(devId);

                cloudSync = new SupabaseSyncService(this, devId, devName, clock, dbHelper, null);
                if (cloudSync.isEnabled() && !cloudSync.isBackgroundSyncEnabled()) {
                    int merged = cloudSync.syncBackgroundBlocking();
                    if (merged > 0 && !MainActivity.isAnyForeground && !cancelled) {
                        WhatsAppNotificationHelper.notifyNewIncomingItems(this, dbHelper, devId, devName);
                    }
                }
            } catch (Exception e) {
                Log.d(TAG, "Periodic sync job skipped: " + e.getMessage());
            } finally {
                if (cloudSync != null) {
                    cloudSync.shutdown();
                }
                jobFinished(params, false);
            }
        }, "bg-sync-job");
        t.setDaemon(true);
        t.start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        cancelled = true;
        return false;
    }
}
