import { App as CapacitorApp } from '@capacitor/app';
import type { PermissionState, PluginListenerHandle } from '@capacitor/core';
import { LocalNotifications, type LocalNotificationSchema } from '@capacitor/local-notifications';
import { Preferences } from '@capacitor/preferences';
import { StatusBar, Style } from '@capacitor/status-bar';
import { createAlerter } from '../renderer/sound';
import type { Alerter } from '../renderer/sound';
import { decideDue, effectiveDue, notificationOccurrences, rescheduleFrom } from '../shared/schedule';
import { normalizeSettings } from '../shared/settings';
import type { AnkoApi } from '../shared/anko-api';
import { resolveQuietWindow } from '../shared/time';
import type {
  AppInfo,
  AppState,
  CompletionStats,
  LastReminder,
  OverlayPayload,
  ReminderGlyph,
  ReminderItem,
  Settings,
} from '../shared/types';

const SETTINGS_KEY = 'anko-settings';
const STATS_KEY = 'anko-stats';
const DUE_KEY = 'anko-due';
const TICK_MS = 1000;
const MAX_RECENT = 20;
/** 单个通知只排到 24 小时以内，更远的由回到前台时的 tick 兜底 */
const MAX_NOTIFY_AHEAD_MS = 24 * 60 * 60_000;
/** 每个提醒项一次排多少个未来时刻，回前台后整组重排，保证后台期间连续提醒 */
const MAX_NOTIFY_OCCURRENCES = 12;
const NOTIFY_CHANNEL_ID = 'anko-reminders';

const GLYPH_VALUES: ReminderGlyph[] = ['water', 'eye', 'stand', 'stretch', 'snack', 'breathe', 'custom'];

function toGlyph(value: unknown): ReminderGlyph {
  return GLYPH_VALUES.includes(value as ReminderGlyph) ? (value as ReminderGlyph) : 'custom';
}

export function isAndroidPlatform(): boolean {
  return window.Capacitor?.isNativePlatform() === true;
}

interface DueSnapshot {
  dueMap: Record<string, number>;
  pausedUntil: number | null;
}

/** 提醒项 id 到稳定通知 id 的映射，保证同一提醒项的通知可被取消与更新 */
function notificationIdFor(itemId: string): number {
  let hash = 0;
  for (const ch of itemId) {
    hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  }
  return (hash % 900_000) + 1000;
}

function emptyStats(): CompletionStats {
  return { total: 0, byItem: {}, recent: [] };
}

function normalizeStats(raw: unknown): CompletionStats {
  if (typeof raw !== 'object' || raw === null) {
    return emptyStats();
  }
  const record = raw as Record<string, unknown>;
  const total = typeof record.total === 'number' && record.total >= 0 ? Math.round(record.total) : 0;
  const byItem: CompletionStats['byItem'] = {};
  if (typeof record.byItem === 'object' && record.byItem !== null) {
    for (const [id, entry] of Object.entries(record.byItem as Record<string, unknown>)) {
      if (typeof entry === 'object' && entry !== null) {
        const value = entry as Record<string, unknown>;
        byItem[id] = {
          name: typeof value.name === 'string' ? value.name : '提醒',
          glyph: toGlyph(value.glyph),
          count: typeof value.count === 'number' ? Math.max(0, Math.round(value.count)) : 0,
        };
      }
    }
  }
  const recent: CompletionStats['recent'] = Array.isArray(record.recent)
    ? record.recent
        .filter((entry): entry is { name: string; glyph: string; at: number } => {
          if (typeof entry !== 'object' || entry === null) {
            return false;
          }
          const value = entry as Record<string, unknown>;
          return typeof value.name === 'string' && typeof value.at === 'number';
        })
        .map((entry) => ({ name: entry.name, glyph: toGlyph(entry.glyph), at: entry.at }))
        .slice(0, MAX_RECENT)
    : [];
  return { total, byItem, recent };
}

/**
 * Android 桥接：在 WebView 内实现与 Electron preload 相同形状的安叩能力。
 * 调度逻辑与主进程 Scheduler 一致；应用退到后台时由系统本地通知接管提醒，
 * 回到前台时取消对应通知并改在应用内弹窗。
 */
export function installAndroidBridge(): void {
  let settings: Settings | null = null;
  let stats = emptyStats();
  let dueMap = new Map<string, number>();
  let pausedUntil: number | null = null;
  let quietUntil: number | null = null;
  /** 进入免打扰的时刻，null 表示不在免打扰中 */
  let quietFrozeAt: number | null = null;
  let activeQueue: ReminderItem[] = [];
  let previewedItemIds: string[] = [];
  let forcedStops = 0;
  let lastReminder: LastReminder | null = null;
  let activityRemaining: number | null = null;
  let tickTimer: number | null = null;
  let ready = false;
  let bootstrapPromise: Promise<void> | null = null;
  let appStateListener: PluginListenerHandle | null = null;
  let notificationListener: PluginListenerHandle | null = null;
  /** 安卓 13+ 的通知授权状态，未授权时主页显示开启指引 */
  let notificationPermission: PermissionState | 'unknown' = 'unknown';

  const alerter: Alerter = createAlerter();
  const stateListeners = new Set<(state: AppState) => void>();
  const payloadListeners = new Set<(payload: OverlayPayload | null) => void>();

  const persistDue = (): void => {
    const snapshot: DueSnapshot = {
      dueMap: Object.fromEntries(dueMap),
      pausedUntil,
    };
    void Preferences.set({ key: DUE_KEY, value: JSON.stringify(snapshot) });
  };

  const persistStats = (): void => {
    void Preferences.set({ key: STATS_KEY, value: JSON.stringify(stats) });
  };

  const refreshQuietWindow = (now: number): void => {
    if (settings === null) {
      quietUntil = null;
      quietFrozeAt = null;
      return;
    }
    const window = resolveQuietWindow(new Date(now), settings.quietRanges);
    if (window.active && window.end !== null) {
      if (quietFrozeAt === null) {
        quietFrozeAt = now;
      }
      quietUntil = window.end;
      return;
    }
    if (quietFrozeAt !== null) {
      quietFrozeAt = null;
      for (const item of settings.items) {
        if (!item.enabled) {
          continue;
        }
        dueMap.set(item.id, now + item.intervalMinutes * 60_000);
      }
      persistDue();
    }
    quietUntil = null;
  };

  /** 与主进程 applySettings 相同：间隔未变且尚未到期的提醒项保留原触发时间，免打扰中从冻结点重新计时 */
  const applySettings = (next: Settings): void => {
    const now = Date.now();
    const previous = settings;
    const base = quietFrozeAt ?? now;
    const kept = new Map<string, number>();
    for (const item of next.items) {
      if (!item.enabled) {
        continue;
      }
      const old = dueMap.get(item.id);
      const oldItem = previous?.items.find((candidate) => candidate.id === item.id);
      // 免打扰中按有效时间比较：时段内所有到期时间都平移到时段结束加一个间隔
      if (old !== undefined && oldItem !== undefined && oldItem.intervalMinutes === item.intervalMinutes && effectiveDue(old, quietUntil, oldItem.intervalMinutes * 60_000) > now) {
        kept.set(item.id, old);
      } else {
        kept.set(item.id, rescheduleFrom(item.intervalMinutes, base));
      }
    }
    settings = next;
    dueMap = kept;
    refreshQuietWindow(now);
    persistDue();
  };

  const buildPayload = (items: ReminderItem[]): OverlayPayload => {
    return {
      items,
      strong: items.some((entry) => entry.strength === 'strong'),
      dismissSeconds: (settings?.normalDismissSeconds ?? 12) + (items.length - 1) * 5,
      snoozeMinutes: settings?.snoozeMinutes ?? 5,
      soundEnabled: settings?.soundEnabled ?? true,
      autoStart: settings?.autoStart ?? false,
      queueLength: 0,
      petType: settings?.petType ?? 'sprout',
      totalDurationSeconds: items.reduce((sum, entry) => sum + entry.durationSeconds, 0),
    };
  };

  const emitPayload = (payload: OverlayPayload | null): void => {
    for (const listener of payloadListeners) {
      listener(payload);
    }
  };

  const recordCompletion = (item: ReminderItem): void => {
    stats = {
      total: stats.total + 1,
      byItem: {
        ...stats.byItem,
        [item.id]: {
          name: item.name,
          glyph: item.glyph,
          count: (stats.byItem[item.id]?.count ?? 0) + 1,
        },
      },
      recent: [{ name: item.name, glyph: item.glyph, at: Date.now() }, ...stats.recent].slice(0, MAX_RECENT),
    };
    persistStats();
  };

  const presentBatch = (items: ReminderItem[]): void => {
    const lead = items[0];
    if (lead === undefined) {
      return;
    }
    lastReminder = { name: lead.name, glyph: lead.glyph, at: Date.now() };
    const payload = buildPayload(items);
    activeQueue = items.slice();
    emitPayload(payload);
    if (payload.soundEnabled) {
      if (payload.strong) {
        alerter.start();
      } else {
        alerter.beepOnce();
      }
    }
    if (payload.strong && typeof navigator.vibrate === 'function') {
      // 强提醒叠加一段短震动，锁屏外也能感知
      navigator.vibrate([180, 90, 180]);
    }
    emitState();
  };

  /**
   * 结束当前提醒组，与主进程 handleOverlayAction 相同：
   * complete 逐条记入统计，仅预览弹层从当前时间重排间隔；force 逐条计强制停止；snooze 逐条延后；dismiss 不动调度。
   */
  const clearActive = (reason: 'complete' | 'dismiss' | 'snooze' | 'force'): void => {
    const items = activeQueue;
    if (items.length === 0 || settings === null) {
      return;
    }
    const now = Date.now();
    const previews = previewedItemIds;
    previewedItemIds = [];
    const quietBase = quietFrozeAt ?? now;
    if (reason === 'complete') {
      for (const item of items) {
        recordCompletion(item);
        if (previews.includes(item.id)) {
          dueMap.set(item.id, rescheduleFrom(item.intervalMinutes, quietBase));
        }
      }
    } else if (reason === 'force') {
      forcedStops += items.length;
    } else if (reason === 'snooze') {
      for (const item of items) {
        dueMap.set(item.id, quietBase + settings.snoozeMinutes * 60_000);
      }
    }
    persistDue();
    activeQueue = [];
    alerter.stop();
    activityRemaining = null;
    emitPayload(null);
    emitState();
    if (isBackground()) {
      void schedulePendingNotifications();
    }
  };

  const getState = (): AppState => {
    const now = Date.now();
    const frozen = quietFrozeAt !== null && quietUntil !== null;
    const nextDue: Record<string, number> = {};
    for (const item of settings?.items ?? []) {
      const due = dueMap.get(item.id);
      if (due === undefined) {
        continue;
      }
      nextDue[item.id] = frozen ? effectiveDue(due, quietUntil, item.intervalMinutes * 60_000) : due;
    }
    const active = activeQueue[0];
    const nextReminder = (() => {
      let earliest: ReminderItem | null = null;
      let earliestDue = Number.POSITIVE_INFINITY;
      let batchCount = 0;
      for (const item of settings?.items ?? []) {
        if (!item.enabled) {
          continue;
        }
        const due = nextDue[item.id];
        if (due === undefined) {
          continue;
        }
        if (due < earliestDue) {
          earliest = item;
          earliestDue = due;
          batchCount = 1;
        } else if (due === earliestDue) {
          batchCount += 1;
        }
      }
      if (earliest === null || earliestDue === Number.POSITIVE_INFINITY) {
        return null;
      }
      return {
        id: earliest.id,
        name: earliest.name,
        glyph: earliest.glyph,
        strength: earliest.strength,
        due: earliestDue,
        intervalMinutes: earliest.intervalMinutes,
        batchCount,
      };
    })();
    return {
      scheduler: {
        now,
        pausedUntil,
        nextDue,
        quietUntil,
        activeReminderIds: activeQueue.map((item) => item.id),
        screenLocked: false,
        fullscreenActive: false,
      },
      forcedStops,
      lastReminder,
      nextReminder,
      activeReminder: active === undefined ? null : { name: active.name, glyph: active.glyph },
      activeActivity: activityRemaining === null ? null : { glyph: active?.glyph ?? 'custom', remainingSeconds: activityRemaining },
      stats,
      petType: settings?.petType ?? 'sprout',
      overlayOffset: null,
      notice:
        notificationPermission === 'denied' ||
        notificationPermission === 'prompt' ||
        notificationPermission === 'prompt-with-rationale'
          ? '通知权限未开启：退到后台后安叩无法弹出提醒。请允许安叩发送通知；若没有弹出授权窗口，请到手机「设置 → 应用 → 安叩 → 通知」中开启。'
          : null,
    };
  };

  const emitState = (): void => {
    const state = getState();
    for (const listener of stateListeners) {
      listener(state);
    }
  };

  const isBackground = (): boolean => {
    return document.visibilityState === 'hidden';
  };

  /** 把每个启用提醒项的未来到期时间排成系统通知：应用退到后台后，使用其它应用时也能连续提醒 */
  const schedulePendingNotifications = async (): Promise<void> => {
    if (settings === null) {
      return;
    }
    const now = Date.now();
    // 旧的待触发通知基于旧排期，先整组撤掉再按当前到期时间重排
    await LocalNotifications.cancelAll();
    const notifications: LocalNotificationSchema[] = [];
    for (const item of settings.items) {
      if (!item.enabled) {
        continue;
      }
      const due = dueMap.get(item.id);
      if (due === undefined) {
        continue;
      }
      const times = notificationOccurrences({
        dueAt: due,
        intervalMinutes: item.intervalMinutes,
        now,
        quietRanges: settings.quietRanges,
        maxAheadMs: MAX_NOTIFY_AHEAD_MS,
        maxOccurrences: MAX_NOTIFY_OCCURRENCES,
      });
      times.forEach((time, index) => {
        notifications.push({
          id: notificationIdFor(item.id) + index,
          title: `安叩 · ${item.name}`,
          body: item.message,
          schedule: { at: new Date(time) },
        });
      });
    }
    if (notifications.length > 0) {
      await LocalNotifications.schedule({ notifications });
    }
  };

  /** 高重要级通知通道：后台弹出气泡并带提示音与震动；升级安装的旧默认通道删除后重建 */
  const ensureNotificationChannel = async (): Promise<void> => {
    const { channels } = await LocalNotifications.listChannels();
    const existing = channels.find((channel) => channel.id === NOTIFY_CHANNEL_ID);
    if (existing !== undefined && (existing.importance ?? 3) < 4) {
      await LocalNotifications.deleteChannel({ id: NOTIFY_CHANNEL_ID });
    }
    await LocalNotifications.createChannel({
      id: NOTIFY_CHANNEL_ID,
      name: '安叩提醒',
      description: '到点提醒喝水、护眼、起身活动',
      importance: 4,
      vibration: true,
    });
  };

  /** 检查通知权限（安卓 13+），尚未请求过时弹出系统授权窗口 */
  const refreshNotificationPermission = async (): Promise<void> => {
    const status = await LocalNotifications.checkPermissions();
    if (status.display === 'prompt' || status.display === 'prompt-with-rationale') {
      await LocalNotifications.requestPermissions();
      notificationPermission = (await LocalNotifications.checkPermissions()).display;
      return;
    }
    notificationPermission = status.display;
  };

  /** 回到前台：撤销全部系统通知，免打扰结束后把到期的提醒合并成一组在应用内弹出 */
  const syncAfterResume = async (): Promise<void> => {
    if (settings === null) {
      return;
    }
    await LocalNotifications.cancelAll();
    const now = Date.now();
    refreshQuietWindow(now);
    const dueItems: ReminderItem[] = [];
    if (quietFrozeAt === null) {
      for (const item of settings.items) {
        if (!item.enabled) {
          continue;
        }
        const due = dueMap.get(item.id);
        if (due === undefined || due > now) {
          continue;
        }
        // 推进到下一轮，处理后不再立刻重复弹出
        dueMap.set(item.id, due + item.intervalMinutes * 60_000);
        dueItems.push(item);
      }
    }
    if (dueItems.length > 0 && activeQueue.length === 0) {
      presentBatch(dueItems);
    }
    persistDue();
    emitState();
  };

  const tick = (): void => {
    if (settings === null) {
      return;
    }
    const now = Date.now();
    refreshQuietWindow(now);
    if (pausedUntil !== null && now >= pausedUntil) {
      pausedUntil = null;
    }
    const paused = pausedUntil !== null && pausedUntil > now;
    // 免打扰中停止计时，不触发、不推进任何提醒项
    if (!paused && quietFrozeAt === null && activeQueue.length === 0) {
      const batch: ReminderItem[] = [];
      for (const item of settings.items) {
        if (!item.enabled) {
          continue;
        }
        const dueAt = dueMap.get(item.id);
        if (dueAt === undefined) {
          continue;
        }
        const decision = decideDue({
          dueAt,
          intervalMinutes: item.intervalMinutes,
          now,
        });
        dueMap.set(item.id, decision.nextDue);
        if (decision.fire) {
          batch.push(item);
        }
      }
      if (batch.length > 0) {
        presentBatch(batch);
        persistDue();
      }
    } else if (!paused && dueMap.size > 0) {
      // 免打扰中或有提醒进行时只推进免打扰窗口，不抢占当前提醒
    }
    emitState();
  };

  const startTick = (): void => {
    if (tickTimer !== null) {
      return;
    }
    tickTimer = window.setInterval(tick, TICK_MS);
    tick();
  };

  /** 应用内提示音需要一次用户交互解锁 WebView 的音频，首次触摸时预热 */
  const armAudioUnlock = (): void => {
    const unlock = (): void => {
      alerter.beepOnce();
      alerter.stop();
      window.removeEventListener('touchstart', unlock);
    };
    window.addEventListener('touchstart', unlock, { once: true });
  };

  const bootstrap = async (): Promise<void> => {
    const [settingsRaw, statsRaw, dueRaw] = await Promise.all([
      Preferences.get({ key: SETTINGS_KEY }),
      Preferences.get({ key: STATS_KEY }),
      Preferences.get({ key: DUE_KEY }),
    ]);
    const nextSettings = normalizeSettings(settingsRaw.value ? JSON.parse(settingsRaw.value) : null);
    stats = normalizeStats(statsRaw.value ? JSON.parse(statsRaw.value) : null);
    if (typeof dueRaw.value === 'string') {
      try {
        const snapshot = JSON.parse(dueRaw.value) as DueSnapshot;
        if (typeof snapshot === 'object' && snapshot !== null) {
          dueMap = new Map(Object.entries(snapshot.dueMap ?? {}).filter(([, due]) => typeof due === 'number'));
          pausedUntil = typeof snapshot.pausedUntil === 'number' ? snapshot.pausedUntil : null;
        }
      } catch {
        // 本地快照损坏时按新设置重新计时
      }
    }
    applySettings(nextSettings);
    ready = true;
    startTick();
    armAudioUnlock();
    await ensureNotificationChannel();
    await refreshNotificationPermission();
    // 状态栏跟随应用浅色背景，图标用深色
    void StatusBar.setStyle({ style: Style.Light }).then(() =>
      StatusBar.setBackgroundColor({ color: '#f2f5f4' }),
    );
    appStateListener = await CapacitorApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive) {
        void refreshNotificationPermission();
        void syncAfterResume();
      } else {
        void schedulePendingNotifications();
      }
    });
    notificationListener = await LocalNotifications.addListener('localNotificationActionPerformed', async () => {
      // 从通知进入应用需要一点时间完成切换，稍后再同步到期提醒
      await new Promise((resolve) => window.setTimeout(resolve, 300));
      void syncAfterResume();
    });
  };

  const api: AnkoApi = {
    platform: 'android',
    getSettings: async (): Promise<Settings> => {
      if (bootstrapPromise !== null) {
        await bootstrapPromise;
      }
      if (settings === null) {
        return normalizeSettings(null);
      }
      return settings;
    },
    saveSettings: async (next: Settings): Promise<Settings> => {
      const normalized = normalizeSettings(next);
      await Preferences.set({ key: SETTINGS_KEY, value: JSON.stringify(normalized) });
      applySettings(normalized);
      if (isBackground()) {
        await schedulePendingNotifications();
      }
      emitState();
      return normalized;
    },
    resetSettings: async (): Promise<Settings> => {
      const normalized = normalizeSettings(null);
      await Preferences.set({ key: SETTINGS_KEY, value: JSON.stringify(normalized) });
      applySettings(normalized);
      emitState();
      return normalized;
    },
    getState: async (): Promise<AppState> => {
      if (bootstrapPromise !== null) {
        await bootstrapPromise;
      }
      return getState();
    },
    getAppInfo: async (): Promise<AppInfo> => ({
      version: '1.0.0',
      settingsDir: '手机本地存储',
      platform: 'android',
    }),
    showMainWindow: async (): Promise<void> => undefined,
    previewReminder: async (): Promise<void> => {
      if (!ready || settings === null || activeQueue.length > 0) {
        return;
      }
      let earliest: ReminderItem[] = [];
      let earliestDue = Number.POSITIVE_INFINITY;
      for (const item of settings.items) {
        if (!item.enabled) {
          continue;
        }
        const due = dueMap.get(item.id);
        if (due === undefined) {
          continue;
        }
        if (due < earliestDue) {
          earliestDue = due;
          earliest = [item];
        } else if (due === earliestDue) {
          earliest.push(item);
        }
      }
      if (earliest.length > 0) {
        previewedItemIds = earliest.map((item) => item.id);
        presentBatch(earliest);
      }
    },
    previewItem: async (itemId: string): Promise<void> => {
      if (!ready || settings === null || activeQueue.length > 0) {
        return;
      }
      const item = settings.items.find((candidate) => candidate.id === itemId && candidate.enabled);
      if (item !== undefined) {
        previewedItemIds = [item.id];
        presentBatch([item]);
      }
    },
    pause: async (minutes: number): Promise<void> => {
      pausedUntil = Date.now() + minutes * 60_000;
      persistDue();
      if (isBackground()) {
        await schedulePendingNotifications();
      }
      emitState();
    },
    resume: async (): Promise<void> => {
      pausedUntil = null;
      persistDue();
      emitState();
    },
    setAutoLaunch: async (): Promise<void> => undefined,
    getOverlayPayload: async (): Promise<OverlayPayload | null> => {
      return activeQueue.length > 0 ? buildPayload(activeQueue) : null;
    },
    sendOverlayAction: (action): void => {
      if (activeQueue.length === 0) {
        return;
      }
      if (action === 'complete') {
        clearActive('complete');
      } else if (action === 'dismiss') {
        clearActive('dismiss');
      } else if (action === 'snooze') {
        clearActive('snooze');
      } else {
        clearActive('force');
      }
    },
    sendOverlayActivity: (remainingSeconds: number): void => {
      const next = remainingSeconds > 0 ? remainingSeconds : null;
      if (activityRemaining !== null && next === null) {
        const current = activeQueue[0];
        if (current !== undefined && settings?.soundEnabled) {
          alerter.ding();
        }
      }
      activityRemaining = next;
      emitState();
    },
    sendOverlayDrag: (): void => undefined,
    sendPetDrag: (): void => undefined,
    togglePetPanel: async (): Promise<void> => undefined,
    closePetPanel: async (): Promise<void> => undefined,
    resetPetPosition: async (): Promise<void> => undefined,
    resetOverlayPosition: async (): Promise<void> => undefined,
    snoozeNext: async (): Promise<void> => {
      let earliestId: string | null = null;
      let earliest = Number.POSITIVE_INFINITY;
      for (const [id, due] of dueMap) {
        if (due < earliest) {
          earliest = due;
          earliestId = id;
        }
      }
      if (earliestId !== null) {
        const base = quietFrozeAt ?? Date.now();
        dueMap.set(earliestId, base + (settings?.snoozeMinutes ?? 5) * 60_000);
        persistDue();
        if (isBackground()) {
          await schedulePendingNotifications();
        }
        emitState();
      }
    },
    resetTimers: async (): Promise<void> => {
      const base = quietFrozeAt ?? Date.now();
      for (const item of settings?.items ?? []) {
        if (item.enabled) {
          dueMap.set(item.id, rescheduleFrom(item.intervalMinutes, base));
        }
      }
      persistDue();
      if (isBackground()) {
        await schedulePendingNotifications();
      }
      emitState();
    },
    quit: async (): Promise<void> => undefined,
    onState: (handler): void => {
      stateListeners.add(handler);
    },
    onPetMotion: (): void => undefined,
    onPetDock: (): void => undefined,
    onOverlayPayload: (handler): void => {
      payloadListeners.add(handler);
    },
    onOverlaySuppressed: (): void => undefined,
  };

  window.anko = api;
  bootstrapPromise = bootstrap();
}
