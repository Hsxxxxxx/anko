import type { ReminderItem, SchedulerState, Settings } from '../shared/types';
import { decideDue, effectiveDue, rescheduleFrom } from '../shared/schedule';
import { resolveQuietWindow } from '../shared/time';

const TICK_INTERVAL_MS = 1000;

/**
 * 负责按间隔触发提醒。
 * 免打扰时段内全部提醒项停止计时，时段结束后重新计一个完整间隔；
 * 同一时刻到期的提醒项合并成一组触发。
 */
export class Scheduler {
  private settings: Settings | null = null;
  private dueMap = new Map<string, number>();
  private pausedUntil: number | null = null;
  private quietUntil: number | null = null;
  /** 进入免打扰的时刻，null 表示不在免打扰中 */
  private quietFrozeAt: number | null = null;
  private screenLocked = false;
  private fullscreen = false;
  private timer: NodeJS.Timeout | null = null;
  /** 一组提醒到期时回调，同一时刻到期的提醒项合并为一组 */
  onDue: ((batch: ReminderItem[]) => void) | null = null;
  /** 每次时钟推进后回调，用于把最新状态推给界面 */
  onState: ((state: SchedulerState) => void) | null = null;

  start(): void {
    if (this.timer !== null) {
      return;
    }
    this.timer = setInterval(() => this.tick(), TICK_INTERVAL_MS);
    this.tick();
  }

  stop(): void {
    if (this.timer === null) {
      return;
    }
    clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * 应用新设置。间隔没变且尚未到期的提醒项保留原来的触发时间，
   * 其余情况从当前时间重新计时（免打扰中从冻结点重新计时）。
   */
  applySettings(settings: Settings): void {
    const now = Date.now();
    const previousSettings = this.settings;
    const previousDue = this.dueMap;
    const base = this.quietFrozeAt ?? now;
    const next = new Map<string, number>();

    for (const item of settings.items) {
      if (!item.enabled) {
        continue;
      }
      const old = previousDue.get(item.id);
      const oldItem = previousSettings?.items.find((candidate) => candidate.id === item.id);
      // 免打扰中按有效时间比较：时段内所有到期时间都平移到时段结束加一个间隔
      if (old !== undefined && oldItem !== undefined && oldItem.intervalMinutes === item.intervalMinutes && effectiveDue(old, this.quietUntil, oldItem.intervalMinutes * 60_000) > now) {
        next.set(item.id, old);
      } else {
        next.set(item.id, rescheduleFrom(item.intervalMinutes, base));
      }
    }

    this.settings = settings;
    this.dueMap = next;
    this.refreshQuietWindow(now);
  }

  /** 延后某个提醒项；免打扰中延后到时段结束后同样分钟数 */
  snooze(itemId: string, minutes: number): void {
    const base = this.quietFrozeAt ?? Date.now();
    this.dueMap.set(itemId, base + minutes * 60_000);
    this.emitState();
  }

  /** 把某个提醒项记为已完成，间隔从当前时间重新起算（免打扰中从冻结点起算） */
  completeItem(itemId: string): void {
    this.completeItems([itemId]);
  }

  /** 同一时刻完成的提醒组共用一个基准时间，重排后仍保持同一时刻到期 */
  completeItems(itemIds: string[]): void {
    if (itemIds.length === 0 || this.settings === null) {
      return;
    }
    const base = this.quietFrozeAt ?? Date.now();
    for (const itemId of itemIds) {
      const item = this.settings.items.find((candidate) => candidate.id === itemId && candidate.enabled);
      if (item === undefined) {
        continue;
      }
      this.dueMap.set(itemId, rescheduleFrom(item.intervalMinutes, base));
    }
    this.emitState();
  }

  /** 延后当前最早到期的提醒项 */
  snoozeNext(minutes: number): void {
    let earliestId: string | null = null;
    let earliest = Number.POSITIVE_INFINITY;
    for (const [id, due] of this.dueMap) {
      if (due < earliest) {
        earliest = due;
        earliestId = id;
      }
    }
    if (earliestId !== null) {
      this.snooze(earliestId, minutes);
    }
  }

  /** 所有提醒项从当前时间重新起算（免打扰中从冻结点起算） */
  resetTimers(): void {
    const base = this.quietFrozeAt ?? Date.now();
    for (const item of this.settings?.items ?? []) {
      if (item.enabled) {
        this.dueMap.set(item.id, rescheduleFrom(item.intervalMinutes, base));
      }
    }
    this.emitState();
  }

  /** 暂停全部提醒 */
  pause(minutes: number): void {
    this.pausedUntil = Date.now() + minutes * 60_000;
    this.emitState();
  }

  /** 取消暂停 */
  resume(): void {
    this.pausedUntil = null;
    this.emitState();
  }

  isPaused(): boolean {
    return this.pausedUntil !== null && this.pausedUntil > Date.now();
  }

  isScreenLocked(): boolean {
    return this.screenLocked;
  }

  isFullscreenActive(): boolean {
    return this.fullscreen;
  }

  /**
   * 屏幕锁定期间冻结调度：不触发、不推进任何提醒项。
   * 解锁时全部提醒项从解锁时刻重新计一个完整间隔，避免积压的提醒集中弹出。
   */
  setScreenLocked(locked: boolean): void {
    if (this.screenLocked === locked) {
      return;
    }
    this.screenLocked = locked;
    if (!locked) {
      this.resetTimers();
    }
    this.emitState();
  }

  /**
   * 鼠标所在显示器有全屏应用（游戏、放映）时冻结调度：不触发、不推进，
   * 结束后全部提醒项从当前时刻重新计一个完整间隔，避免积压的提醒集中弹出。
   */
  setFullscreen(active: boolean): void {
    if (this.fullscreen === active) {
      return;
    }
    this.fullscreen = active;
    if (!active) {
      this.resetTimers();
    }
    this.emitState();
  }

  /** 是否处于免打扰时段（倒计时冻结中） */
  isQuiet(): boolean {
    return this.quietFrozeAt !== null;
  }

  getState(): SchedulerState {
    const now = Date.now();
    const quiet = this.quietFrozeAt !== null && this.quietUntil !== null;
    const nextDue: Record<string, number> = {};
    for (const item of this.settings?.items ?? []) {
      const due = this.dueMap.get(item.id);
      if (due === undefined) {
        continue;
      }
      // 免打扰中报告重启后的触发时间（时段结束加一个完整间隔），界面对它的剩余量在时段内保持静止
      nextDue[item.id] = quiet ? effectiveDue(due, this.quietUntil, item.intervalMinutes * 60_000) : due;
    }
    return {
      now,
      pausedUntil: this.pausedUntil,
      nextDue,
      quietUntil: this.quietUntil,
      activeReminderIds: [],
      screenLocked: this.screenLocked,
      fullscreenActive: this.fullscreen,
    };
  }

  /**
   * 进入免打扰时停止全部提醒项的计时，离开时全部重新计一个完整间隔，
   * 时段内流逝的时间不计入提醒间隔。
   */
  private refreshQuietWindow(now: number): void {
    if (this.settings === null) {
      this.quietUntil = null;
      this.quietFrozeAt = null;
      return;
    }
    const window = resolveQuietWindow(new Date(now), this.settings.quietRanges);
    if (window.active && window.end !== null) {
      if (this.quietFrozeAt === null) {
        this.quietFrozeAt = now;
      }
      this.quietUntil = window.end;
      return;
    }
    if (this.quietFrozeAt !== null) {
      this.quietFrozeAt = null;
      for (const item of this.settings.items) {
        if (!item.enabled) {
          continue;
        }
        this.dueMap.set(item.id, now + item.intervalMinutes * 60_000);
      }
    }
    this.quietUntil = null;
  }

  private tick(): void {
    if (this.settings === null) {
      return;
    }
    const now = Date.now();
    this.refreshQuietWindow(now);

    if (this.pausedUntil !== null && now >= this.pausedUntil) {
      this.pausedUntil = null;
    }
    const frozen =
      this.quietFrozeAt !== null || this.isPaused() || this.screenLocked || this.fullscreen;
    if (frozen) {
      this.emitState();
      return;
    }
    const batch: ReminderItem[] = [];
    for (const item of this.settings.items) {
      if (!item.enabled) {
        continue;
      }
      const dueAt = this.dueMap.get(item.id);
      if (dueAt === undefined) {
        continue;
      }
      const decision = decideDue({
        dueAt,
        intervalMinutes: item.intervalMinutes,
        now,
      });
      this.dueMap.set(item.id, decision.nextDue);
      if (decision.fire) {
        batch.push(item);
      }
    }
    if (batch.length > 0 && this.onDue) {
      this.onDue(batch);
    }
    this.emitState();
  }

  private emitState(): void {
    if (this.onState) {
      this.onState(this.getState());
    }
  }
}
