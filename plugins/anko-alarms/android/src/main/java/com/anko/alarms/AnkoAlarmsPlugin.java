package com.anko.alarms;

import android.app.AlarmManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.HashSet;
import java.util.Set;

@CapacitorPlugin(name = "AnkoAlarms")
public class AnkoAlarmsPlugin extends Plugin {

    public static final String CHANNEL_ID = "anko-reminders";
    private static final String PREFS = "anko-alarms";
    private static final String KEY_IDS = "alarm-ids";

    @PluginMethod
    public void scheduleAlarms(PluginCall call) {
        try {
            doScheduleAlarms(call);
        } catch (JSONException e) {
            call.reject("闹钟参数解析失败", e);
        }
    }

    private void doScheduleAlarms(PluginCall call) throws JSONException {
        if (!canScheduleExact()) {
            call.reject("系统禁止精确闹钟，无法安排准时提醒");
            return;
        }
        Context context = getContext();
        ensureChannel(context);
        AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        Set<Integer> ids = new HashSet<>();
        JSONArray alarms = call.getArray("alarms");
        if (alarms != null) {
            long now = System.currentTimeMillis();
            for (int i = 0; i < alarms.length(); i++) {
                JSONObject alarm = alarms.getJSONObject(i);
                long atMs = alarm.getLong("atMs");
                // 已到期的时刻由应用内弹窗承接，不排闹钟
                if (atMs <= now) {
                    continue;
                }
                int id = alarm.getInt("id");
                String title = alarm.getString("title");
                String body = alarm.getString("body");
                Intent intent = new Intent(context, AnkoAlarmReceiver.class)
                        .putExtra(AnkoAlarmReceiver.EXTRA_ID, id)
                        .putExtra(AnkoAlarmReceiver.EXTRA_TITLE, title)
                        .putExtra(AnkoAlarmReceiver.EXTRA_BODY, body);
                int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
                PendingIntent pending = PendingIntent.getBroadcast(context, id, intent, flags);
                alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, atMs, pending);
                ids.add(id);
            }
        }
        String joined = "";
        for (Integer id : ids) {
            joined = joined + (joined.isEmpty() ? "" : ",") + id;
        }
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY_IDS, joined).apply();
        call.resolve();
    }

    @PluginMethod
    public void cancelAll(PluginCall call) {
        Context context = getContext();
        String raw = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_IDS, "");
        AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        NotificationManager notifications = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        for (String part : raw.split(",")) {
            if (part.isEmpty()) {
                continue;
            }
            int id = Integer.parseInt(part);
            Intent intent = new Intent(context, AnkoAlarmReceiver.class);
            alarmManager.cancel(PendingIntent.getBroadcast(context, id, intent, PendingIntent.FLAG_NO_CREATE | PendingIntent.FLAG_IMMUTABLE));
            notifications.cancel(id);
        }
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(KEY_IDS).apply();
        call.resolve();
    }

    @PluginMethod
    public void canExactAlarms(PluginCall call) {
        JSObject result = new JSObject();
        result.put("canExact", canScheduleExact());
        call.resolve(result);
    }

    private boolean canScheduleExact() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return true;
        }
        AlarmManager alarmManager = (AlarmManager) getContext().getSystemService(Context.ALARM_SERVICE);
        return alarmManager.canScheduleExactAlarms();
    }

    /** 高重要级通道：后台可弹出、带提示音与震动；安卓 11+ 顺带开放气泡。用户调低过重要级时拉回，否则不改动 */
    static void ensureChannel(Context context) {
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        NotificationChannel channel = manager.getNotificationChannel(CHANNEL_ID);
        if (channel == null) {
            channel = new NotificationChannel(CHANNEL_ID, "安叩提醒", NotificationManager.IMPORTANCE_HIGH);
            channel.setDescription("到点提醒喝水、护眼、起身活动");
        }
        if (channel.getImportance() < NotificationManager.IMPORTANCE_HIGH) {
            channel.setImportance(NotificationManager.IMPORTANCE_HIGH);
        }
        channel.enableVibration(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            channel.setAllowBubbles(true);
        }
        manager.createNotificationChannel(channel);
    }
}
