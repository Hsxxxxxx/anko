package com.anko.alarms;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/**
 * 到点发布闹钟类通知：屏幕亮着时经全屏意图把安叩提醒窗口直接弹到当前应用之上，
 * 灭屏时落到锁屏与通知栏；点击通知同样回到提醒窗口。
 */
public class AnkoAlarmReceiver extends BroadcastReceiver {

    public static final String EXTRA_ID = "anko:id";
    public static final String EXTRA_TITLE = "anko:title";
    public static final String EXTRA_BODY = "anko:body";

    @Override
    public void onReceive(Context context, Intent intent) {
        int id = intent.getIntExtra(EXTRA_ID, 0);
        String title = intent.getStringExtra(EXTRA_TITLE);
        String body = intent.getStringExtra(EXTRA_BODY);
        if (title == null || body == null) {
            return;
        }
        AnkoAlarmsPlugin.ensureChannel(context);

        // 用类名字符串定位应用主界面，避免插件模块反向依赖应用模块
        Intent launch = new Intent()
                .setClassName(context, context.getPackageName() + ".MainActivity")
                .putExtra("anko:overlay", true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent content = PendingIntent.getActivity(context, id, launch, flags);

        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder = new Notification.Builder(context, AnkoAlarmsPlugin.CHANNEL_ID);
        } else {
            @SuppressWarnings("deprecation")
            Notification.Builder legacy = new Notification.Builder(context);
            builder = legacy;
        }
        Notification notification = builder
                .setSmallIcon(R.drawable.ic_notify)
                .setContentTitle(title)
                .setContentText(body)
                .setCategory(Notification.CATEGORY_ALARM)
                .setContentIntent(content)
                .setFullScreenIntent(content, true)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setWhen(System.currentTimeMillis())
                .build();

        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        manager.notify(id, notification);
    }
}
