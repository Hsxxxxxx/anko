import type { ClockRange } from './time';
import { resolveQuietWindow } from './time';

export interface DueDecision {
  /** 是否应该立刻弹提醒 */
  fire: boolean;
  /** 下次触发的时间戳 */
  nextDue: number;
}

/**
 * 判断某个提醒项此刻是否该弹窗，并给出下一次触发时间。
 * 免打扰期间的冻结由调度器负责，这里只管间隔节奏。
 */
export function decideDue(params: {
  dueAt: number;
  intervalMinutes: number;
  now: number;
}): DueDecision {
  const { dueAt, intervalMinutes, now } = params;
  if (now < dueAt) {
    return { fire: false, nextDue: dueAt };
  }
  return { fire: true, nextDue: dueAt + intervalMinutes * 60_000 };
}

/**
 * 免打扰时段内的实际触发时间：时段内倒计时静止，
 * 时段结束后从完整间隔重新开始计时。
 */
export function effectiveDue(dueAt: number, quietUntil: number | null, intervalMs: number): number {
  if (quietUntil === null) {
    return dueAt;
  }
  return quietUntil + intervalMs;
}

/** 新的间隔生效后，从当前时间重新计算下一次触发 */
export function rescheduleFrom(intervalMinutes: number, now: number): number {
  return now + intervalMinutes * 60_000;
}

/** 把刻度条切成 count 段，返回每段是否已经走完 */
export function tickProgress(remainingMs: number, totalMs: number, count: number): boolean[] {
  const safeCount = Math.max(1, Math.min(count, 60));
  if (totalMs <= 0) {
    return new Array<boolean>(safeCount).fill(true);
  }
  const elapsedRatio = Math.min(1, Math.max(0, 1 - remainingMs / totalMs));
  const filled = elapsedRatio * safeCount;
  return Array.from({ length: safeCount }, (_, index) => filled > index);
}

/** 落在免打扰时段内的时刻平移到时段结束加一个完整间隔，与调度器的重启语义一致 */
function shiftOutOfQuiet(time: number, quietRanges: ClockRange[], intervalMs: number): number {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const window = resolveQuietWindow(new Date(time), quietRanges);
    if (!window.active || window.end === null) {
      return time;
    }
    time = window.end + intervalMs;
  }
  return time;
}

/**
 * 为系统通知生成未来的触发时刻：从当前到期时间起按间隔逐个外推，
 * 落在免打扰时段内的时刻平移到时段结束加一个间隔，超出视野或条数上限即停止。
 */
export function notificationOccurrences(params: {
  dueAt: number;
  intervalMinutes: number;
  now: number;
  quietRanges: ClockRange[];
  maxAheadMs: number;
  maxOccurrences: number;
}): number[] {
  const { dueAt, intervalMinutes, now, quietRanges, maxAheadMs, maxOccurrences } = params;
  if (intervalMinutes <= 0 || maxOccurrences <= 0) {
    return [];
  }
  const step = intervalMinutes * 60_000;
  const out: number[] = [];
  let time = shiftOutOfQuiet(dueAt <= now ? now : dueAt, quietRanges, step);
  while (out.length < maxOccurrences) {
    if (time - now > maxAheadMs) {
      break;
    }
    out.push(time);
    time = shiftOutOfQuiet(time + step, quietRanges, step);
  }
  return out;
}
