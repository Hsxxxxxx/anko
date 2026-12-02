import assert from 'node:assert/strict';
import test from 'node:test';
import { decideDue, effectiveDue, notificationOccurrences, rescheduleFrom, tickProgress } from '../src/shared/schedule';

test('未到时间时保持等待', () => {
  const now = 1_000_000;
  const decision = decideDue({ dueAt: now + 5_000, intervalMinutes: 30, now });
  assert.equal(decision.fire, false);
  assert.equal(decision.nextDue, now + 5_000);
});

test('到时间时触发并按原节奏安排下一次', () => {
  const now = 1_000_000;
  const dueAt = now - 1_000;
  const decision = decideDue({ dueAt, intervalMinutes: 30, now });
  assert.equal(decision.fire, true);
  assert.equal(decision.nextDue, dueAt + 30 * 60_000);
});

test('非免打扰时有效触发时间就是到期时间', () => {
  assert.equal(effectiveDue(1_000_000, null, 600_000), 1_000_000);
});

test('免打扰中有效触发时间从时段结束重新计一个完整间隔', () => {
  const quietUntil = 10_000_000;
  // 与原到期时间无关，时段结束后一律从完整间隔重新计时
  assert.equal(effectiveDue(quietUntil - 600_000, quietUntil, 600_000), quietUntil + 600_000);
  assert.equal(effectiveDue(quietUntil - 1_000, quietUntil, 1_800_000), quietUntil + 1_800_000);
});

test('重新排期从当前时间开始', () => {
  assert.equal(rescheduleFrom(15, 1_000_000), 1_000_000 + 900_000);
});

test('刻度条按剩余时间推进', () => {
  const total = 100_000;
  assert.deepEqual(tickProgress(total, total, 4), [false, false, false, false]);
  assert.deepEqual(tickProgress(0, total, 4), [true, true, true, true]);
  assert.deepEqual(tickProgress(total / 2, total, 4), [true, true, false, false]);
});

test('通知时刻从到期时间起按间隔外推，受视野与条数限制', () => {
  const now = 1_000_000_000;
  const times = notificationOccurrences({
    dueAt: now + 10 * 60_000,
    intervalMinutes: 15,
    now,
    quietRanges: [],
    maxAheadMs: 2 * 60 * 60_000,
    maxOccurrences: 12,
  });
  assert.deepEqual(
    times,
    [10, 25, 40, 55, 70, 85, 100, 115].map((minutes) => now + minutes * 60_000),
  );
});

test('已到期的提醒立即排一次，后续按间隔外推', () => {
  const now = 1_000_000_000;
  const times = notificationOccurrences({
    dueAt: now - 5 * 60_000,
    intervalMinutes: 15,
    now,
    quietRanges: [],
    maxAheadMs: 2 * 60 * 60_000,
    maxOccurrences: 12,
  });
  assert.deepEqual(times, [0, 15, 30, 45, 60, 75, 90, 105, 120].map((minutes) => now + minutes * 60_000));
});

test('免打扰时段内的通知时刻平移到时段结束加一个间隔', () => {
  const at = (day: number, hour: number, minute: number) => new Date(2026, 10, day, hour, minute).getTime();
  const quiet = [{ start: '22:00', end: '08:00' }];
  const times = notificationOccurrences({
    dueAt: at(2, 20, 0),
    intervalMinutes: 120,
    now: at(2, 19, 0),
    quietRanges: quiet,
    maxAheadMs: 24 * 60 * 60_000,
    maxOccurrences: 4,
  });
  assert.deepEqual(times, [at(2, 20, 0), at(3, 10, 0), at(3, 12, 0), at(3, 14, 0)]);
});

test('免打扰已经开始时首个通知时刻取时段结束加一个间隔', () => {
  const at = (day: number, hour: number, minute: number) => new Date(2026, 10, day, hour, minute).getTime();
  const quiet = [{ start: '22:00', end: '08:00' }];
  const times = notificationOccurrences({
    dueAt: at(2, 23, 0),
    intervalMinutes: 30,
    now: at(2, 22, 30),
    quietRanges: quiet,
    maxAheadMs: 24 * 60 * 60_000,
    maxOccurrences: 3,
  });
  assert.deepEqual(times, [at(3, 8, 30), at(3, 9, 0), at(3, 9, 30)]);
});

test('间隔非法时不生成通知时刻', () => {
  const now = 1_000_000_000;
  assert.deepEqual(
    notificationOccurrences({
      dueAt: now,
      intervalMinutes: 0,
      now,
      quietRanges: [],
      maxAheadMs: 60 * 60_000,
      maxOccurrences: 4,
    }),
    [],
  );
});
