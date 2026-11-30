package com.smartsos.app;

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
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.media.AudioManager;
import android.media.ToneGenerator;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.VibrationEffect;
import android.os.Vibrator;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public class LocationService extends Service implements SensorEventListener {
    public static final String ACTION_CANCEL_CRASH = "com.smartsos.app.ACTION_CANCEL_CRASH";
    private static final String CHANNEL_ID = "sos_bg_location_channel";
    private static final String SOS_ALERT_CHANNEL_ID = "sos_emergency_channel";
    private static final int NOTIFICATION_ID = 2001;
    private static final int CRASH_NOTIFICATION_ID = 2099;

    // মাঝামাঝি থ্রেশহোল্ড: হালকা নাড়াচাড়ায় ট্রিগার হবে না, ডেমোর ঝাঁকুনিতে কাজ করবে
    private static final double CRASH_G_THRESHOLD = 4.8;

    private LocationManager locationManager;
    private LocationListener locationListener;
    private SensorManager sensorManager;
    private Sensor accelerometer;
    private PowerManager.WakeLock partialWakeLock;

    private boolean sensorActive = false;
    private boolean crashCountdownRunning = false;
    private int secondsLeft = 20;
    private long lastCrashTriggerTime = 0L;

    private double lastLat = 23.8103;
    private double lastLng = 90.4125;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private Runnable countdownRunnable;
    private ToneGenerator toneGenerator;

    @Override
    public void onCreate() {
        super.onCreate();
        createServiceChannel();
        sensorManager = (SensorManager) getSystemService(Context.SENSOR_SERVICE);
        if (sensorManager != null) {
            accelerometer = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        }
        try {
            toneGenerator = new ToneGenerator(AudioManager.STREAM_ALARM, 100);
        } catch (Exception ignored) {}
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_CANCEL_CRASH.equals(intent.getAction())) {
            cancelNativeCrashCountdown();
            return START_STICKY;
        }

        SharedPreferences prefs = getSharedPreferences("SmartSOSPrefs", MODE_PRIVATE);
        String userId = prefs.getString("userId", null);
        boolean rideModeEnabled = prefs.getBoolean("rideModeEnabled", false);

        if ((userId == null || userId.isEmpty()) && !rideModeEnabled) {
            stopSelf();
            return START_NOT_STICKY;
        }

        Intent notificationIntent = new Intent(this, MainActivity.class);
        PendingIntent pendingIntent = PendingIntent.getActivity(
            this, 0, notificationIntent,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );

        String statusMsg = rideModeEnabled
            ? "Auto Crash Detection & 1km radar active (Works when screen locked)."
            : "1km emergency radar & live location active. Logout to stop.";

        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Smart SOS Active")
            .setContentText(statusMsg)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }

        if (userId != null && !userId.isEmpty()) {
            startNativeLocationUpdates();
        }

        if (rideModeEnabled) {
            startCrashSensor();
        } else {
            stopCrashSensor();
        }

        return START_STICKY;
    }

    private void startCrashSensor() {
        if (sensorActive || sensorManager == null || accelerometer == null) return;
        sensorManager.registerListener(this, accelerometer, SensorManager.SENSOR_DELAY_GAME);
        sensorActive = true;

        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null && (partialWakeLock == null || !partialWakeLock.isHeld())) {
                partialWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SmartSOS::CrashSensorLock");
                partialWakeLock.acquire();
            }
        } catch (Exception ignored) {}
    }

    private void stopCrashSensor() {
        if (sensorActive && sensorManager != null) {
            sensorManager.unregisterListener(this);
            sensorActive = false;
        }
        try {
            if (partialWakeLock != null && partialWakeLock.isHeld()) {
                partialWakeLock.release();
            }
        } catch (Exception ignored) {}
    }

    @Override
    public void onSensorChanged(SensorEvent event) {
        if (event.sensor.getType() != Sensor.TYPE_ACCELEROMETER) return;
        if (crashCountdownRunning) return;

        float x = event.values[0];
        float y = event.values[1];
        float z = event.values[2];

        double totalG = Math.sqrt(x * x + y * y + z * z) / 9.81;

        if (totalG >= CRASH_G_THRESHOLD) {
            long now = System.currentTimeMillis();
            if (now - lastCrashTriggerTime > 25000L) {
                lastCrashTriggerTime = now;
                startNativeCrashCountdown();
            }
        }
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {}

    private void startNativeCrashCountdown() {
        if (crashCountdownRunning) return;
        crashCountdownRunning = true;
        secondsLeft = 20;

        // স্ক্রিন অফ থাকলে জাগিয়ে তোলা
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                PowerManager.WakeLock screenLock = pm.newWakeLock(
                    PowerManager.FULL_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP | PowerManager.ON_AFTER_RELEASE,
                    "SmartSOS::CrashScreenWake"
                );
                screenLock.acquire(22000L);
            }
        } catch (Exception ignored) {}

        // অ্যাপ ওপেন করার চেষ্টা
        try {
            Intent alertIntent = new Intent(this, MainActivity.class);
            alertIntent.addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK
                | Intent.FLAG_ACTIVITY_SINGLE_TOP
                | Intent.FLAG_ACTIVITY_CLEAR_TOP
            );
            alertIntent.putExtra("crash_detected", true);
            startActivity(alertIntent);
        } catch (Exception ignored) {}

        countdownRunnable = new Runnable() {
            @Override
            public void run() {
                if (!crashCountdownRunning) return;

                if (secondsLeft <= 0) {
                    crashCountdownRunning = false;
                    showCrashNotification("Auto SOS Sent!", "Emergency alert & live GPS sent to rescue teams!", false);
                    sendAutoSosToServer();
                    return;
                }

                pulseAlarmAndVibration();
                showCrashNotification(
                    "Accident Detected! (" + secondsLeft + "s)",
                    "Sending Auto SOS in " + secondsLeft + " seconds. Tap 'I'm Okay' to cancel.",
                    true
                );

                secondsLeft--;
                handler.postDelayed(this, 1000L);
            }
        };

        handler.post(countdownRunnable);
    }

    public void cancelNativeCrashCountdown() {
        crashCountdownRunning = false;
        if (countdownRunnable != null) {
            handler.removeCallbacks(countdownRunnable);
        }
        try {
            Vibrator vibrator = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
            if (vibrator != null) vibrator.cancel();
        } catch (Exception ignored) {}

        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) {
            manager.cancel(CRASH_NOTIFICATION_ID);
        }
    }

    private void pulseAlarmAndVibration() {
        try {
            Vibrator vibrator = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
            if (vibrator != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    vibrator.vibrate(VibrationEffect.createOneShot(400, VibrationEffect.DEFAULT_AMPLITUDE));
                } else {
                    vibrator.vibrate(400);
                }
            }
        } catch (Exception ignored) {}

        try {
            if (toneGenerator != null) {
                toneGenerator.startTone(ToneGenerator.TONE_CDMA_ALERT_CALL_GUARD, 350);
            }
        } catch (Exception ignored) {}
    }

    private void showCrashNotification(String title, String body, boolean showCancelButton) {
        Intent alertIntent = new Intent(this, MainActivity.class);
        alertIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        alertIntent.putExtra("crash_detected", true);

        PendingIntent fullScreenPendingIntent = PendingIntent.getActivity(
            this, 2099, alertIntent,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, SOS_ALERT_CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOnlyAlertOnce(true)
            .setOngoing(showCancelButton)
            .setFullScreenIntent(fullScreenPendingIntent, true)
            .setContentIntent(fullScreenPendingIntent);

        if (showCancelButton) {
            Intent cancelIntent = new Intent(this, LocationService.class);
            cancelIntent.setAction(ACTION_CANCEL_CRASH);
            PendingIntent cancelPendingIntent = PendingIntent.getService(
                this, 2100, cancelIntent,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
            );
            builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, "I'm Okay (Cancel)", cancelPendingIntent);
        }

        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) {
            manager.notify(CRASH_NOTIFICATION_ID, builder.build());
        }
    }

    private void sendAutoSosToServer() {
        SharedPreferences prefs = getSharedPreferences("SmartSOSPrefs", MODE_PRIVATE);
        final String userId = prefs.getString("userId", null);
        final String backendUrl = prefs.getString("backendUrl", "https://smart-sos-system.onrender.com");

        if (userId == null || userId.isEmpty()) return;

        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(backendUrl + "/api/sos/auto-trigger");
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
                conn.setDoOutput(true);
                conn.setConnectTimeout(12000);
                conn.setReadTimeout(12000);

                String jsonPayload = "{\"userId\":\"" + userId + "\",\"lat\":" + lastLat + ",\"lng\":" + lastLng + ",\"service\":\"All Emergency (Auto Crash)\"}";
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(jsonPayload.getBytes(StandardCharsets.UTF_8));
                }
                conn.getResponseCode();
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();
    }

    private void startNativeLocationUpdates() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED
            && ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            return;
        }

        if (locationManager == null) {
            locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        }

        if (locationListener != null) {
            try {
                locationManager.removeUpdates(locationListener);
            } catch (Exception ignored) {}
        }

        locationListener = new LocationListener() {
            @Override
            public void onLocationChanged(@NonNull Location location) {
                lastLat = location.getLatitude();
                lastLng = location.getLongitude();
                sendLocationToServer(lastLat, lastLng);
            }

            @Override
            public void onStatusChanged(String provider, int status, Bundle extras) {}

            @Override
            public void onProviderEnabled(@NonNull String provider) {}

            @Override
            public void onProviderDisabled(@NonNull String provider) {}
        };

        try {
            Location lastGps = locationManager.getLastKnownLocation(LocationManager.GPS_PROVIDER);
            Location lastNet = locationManager.getLastKnownLocation(LocationManager.NETWORK_PROVIDER);
            Location best = lastGps != null ? lastGps : lastNet;
            if (best != null) {
                lastLat = best.getLatitude();
                lastLng = best.getLongitude();
                sendLocationToServer(lastLat, lastLng);
            }

            if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                locationManager.requestLocationUpdates(
                    LocationManager.GPS_PROVIDER, 25000L, 10f, locationListener, Looper.getMainLooper()
                );
            }
            if (locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                locationManager.requestLocationUpdates(
                    LocationManager.NETWORK_PROVIDER, 25000L, 10f, locationListener, Looper.getMainLooper()
                );
            }
        } catch (SecurityException ignored) {}
    }

    private void sendLocationToServer(final double lat, final double lng) {
        SharedPreferences prefs = getSharedPreferences("SmartSOSPrefs", MODE_PRIVATE);
        final String userId = prefs.getString("userId", null);
        final String backendUrl = prefs.getString("backendUrl", "https://smart-sos-system.onrender.com");

        if (userId == null || userId.isEmpty()) return;

        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(backendUrl + "/api/user/device-sync");
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
                conn.setDoOutput(true);
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(10000);

                String jsonPayload = "{\"userId\":\"" + userId + "\",\"lat\":" + lat + ",\"lng\":" + lng + "}";
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(jsonPayload.getBytes(StandardCharsets.UTF_8));
                }
                conn.getResponseCode();
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();
    }

    private void createServiceChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Background Protection Service",
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Keeps emergency radius & crash detection active");
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        cancelNativeCrashCountdown();
        stopCrashSensor();
        if (toneGenerator != null) {
            toneGenerator.release();
        }
        if (locationManager != null && locationListener != null) {
            try {
                locationManager.removeUpdates(locationListener);
            } catch (Exception ignored) {}
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}