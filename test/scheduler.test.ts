import assert from 'node:assert/strict';
import test from 'node:test';
import { Scheduler } from '../src/main/scheduler';
import { normalizeSettings } from '../src/shared/settings';
import type { ReminderItem, Settings } from '../src/shared/types';

const baseItem = {
  id: 'water',
  name: '喝水',
  glyph: 'water',
  message: '喝水',
  intervalMinutes: 1,
  durationSeconds: 1,
  strength: 'strong',
  enabled: true,
  custom: false,
} as const;

const secondItem: ReminderItem = {
  id: 'eye',
  name: '护眼',
  glyph: 'eye',
  message: '看远处',
  intervalMinutes: 1,
  durationSeconds: 5,
  strength: 'normal',
  enabled: true,
  custom: false,
};

function settingsWith(overrides: Partial<Settings> = {}, items: ReminderItem[] = [baseItem]): Settings {
  return normalizeSettings({
    items,
    quietRanges: [],
    ...overrides,
  });
}

const ALWAYS_QUIET = [{ id: 'q', start: '00:00', end: '23:59' }];

test('到达间隔后触发提醒', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const fired: string[][] = [];
  const scheduler = new Scheduler();
  scheduler.onDue = (batch) => fired.push(batch.map((item) => item.id));
  scheduler.applySettings(settingsWith());
  scheduler.start();

  t.mock.timers.tick(60_000);
  assert.deepEqual(fired, [['water']]);
  scheduler.stop();
});

test('同一时刻到期的多个提醒项合并成一组触发', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const fired: string[][] = [];
  const scheduler = new Scheduler();
  scheduler.onDue = (batch) => fired.push(batch.map((item) => item.id));
  scheduler.applySettings(settingsWith({}, [baseItem, secondItem]));
  scheduler.start();

  t.mock.timers.tick(59_000);
  assert.equal(fired.length, 0, '未到时刻不应触发');
  t.mock.timers.tick(1_000);
  const batch = fired[0];
  assert.equal(fired.length, 1, '同一时刻到期只应触发一次');
  assert.ok(batch !== undefined, '触发记录应包含提醒组');
  assert.deepEqual(batch.slice().sort(), ['eye', 'water'], '两个提醒项应在同一组里');
  scheduler.stop();
});

test('免打扰中停止计时，离开免打扰后从冻结的剩余时间继续', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const fired: string[][] = [];
  const scheduler = new Scheduler();
  scheduler.onDue = (batch) => fired.push(batch.map((item) => item.id));
  scheduler.applySettings(settingsWith({ quietRanges: ALWAYS_QUIET }));
  scheduler.start();

  // 冻结时剩余一个完整间隔，免打扰中剩余量保持静止
  t.mock.timers.tick(30_000);
  assert.deepEqual(fired, [], '免打扰中不应触发');
  const first = scheduler.getState();
  const frozenRemaining1 = (first.nextDue['water'] ?? 0) - (first.quietUntil ?? 0);
  t.mock.timers.tick(60_000);
  const second = scheduler.getState();
  const frozenRemaining2 = (second.nextDue['water'] ?? 0) - (second.quietUntil ?? 0);
  assert.equal(frozenRemaining2, frozenRemaining1, '免打扰中剩余量应保持静止');
  assert.ok(frozenRemaining1 > 59_000 && frozenRemaining1 <= 60_000, '冻结的剩余量应约为一个完整间隔');

  // 去掉免打扰时段即恢复：从冻结的剩余时间继续计时
  t.mock.timers.tick(60_000);
  scheduler.applySettings(settingsWith());
  assert.deepEqual(fired, [], '恢复瞬间不应立刻触发');
  const resumed = scheduler.getState();
  const remaining = (resumed.nextDue['water'] ?? 0) - resumed.now;
  assert.ok(remaining > 59_000 && remaining <= 60_000 + 1_000, '恢复后应继续走冻结时的剩余时间');

  t.mock.timers.tick(59_000);
  assert.deepEqual(fired, [], '剩余时间未走完不应触发');
  t.mock.timers.tick(1_000);
  assert.equal(fired.length, 1, '剩余时间走完应触发一次');
  assert.deepEqual(fired[0], ['water']);
  scheduler.stop();
});

test('免打扰开始时未走完的剩余量在恢复后保留', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const fired: string[][] = [];
  const scheduler = new Scheduler();
  scheduler.onDue = (batch) => fired.push(batch.map((item) => item.id));
  scheduler.applySettings(settingsWith());
  scheduler.start();

  // 走到还剩 30 秒时进入免打扰
  t.mock.timers.tick(30_000);
  scheduler.applySettings(settingsWith({ quietRanges: ALWAYS_QUIET }));
  t.mock.timers.tick(45_000);
  assert.deepEqual(fired, [], '免打扰中不应触发');
  const quiet = scheduler.getState();
  const frozenRemaining = (quiet.nextDue['water'] ?? 0) - (quiet.quietUntil ?? 0);
  assert.ok(frozenRemaining >= 29_000 && frozenRemaining <= 30_000, '冻结的剩余量应约为 30 秒');

  // 恢复后 30 秒内不应触发，30 秒后触发
  scheduler.applySettings(settingsWith());
  t.mock.timers.tick(29_000);
  assert.deepEqual(fired, [], '冻结剩余量未走完不应触发');
  t.mock.timers.tick(1_000);
  assert.equal(fired.length, 1, '冻结剩余量走完应触发一次');
  scheduler.stop();
});

test('间隔不变时保留原来的触发时间', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const scheduler = new Scheduler();
  const settings = settingsWith();
  scheduler.applySettings(settings);
  const first = scheduler.getState().nextDue['water'];
  scheduler.applySettings(settings);
  const second = scheduler.getState().nextDue['water'];
  assert.equal(first, second);
  scheduler.stop();
});

test('间隔变化时从当前时间重新计时', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const scheduler = new Scheduler();
  scheduler.applySettings(settingsWith());
  const first = scheduler.getState().nextDue['water'] ?? 0;
  t.mock.timers.tick(30_000);
  scheduler.applySettings(settingsWith({ items: [{ ...baseItem, intervalMinutes: 10 }] }));
  const second = scheduler.getState().nextDue['water'] ?? 0;
  assert.ok(second > first);
  scheduler.stop();
});

test('取消启用的提醒项不再计时', () => {
  const scheduler = new Scheduler();
  scheduler.applySettings(settingsWith());
  assert.ok(scheduler.getState().nextDue['water'] !== undefined);
  scheduler.applySettings(settingsWith({ items: [{ ...baseItem, enabled: false }] }));
  assert.equal(scheduler.getState().nextDue['water'], undefined);
});

test('延后会把触发时间推迟到指定分钟之后', () => {
  const scheduler = new Scheduler();
  scheduler.applySettings(settingsWith());
  const now = Date.now();
  scheduler.snooze('water', 5);
  const after = scheduler.getState().nextDue['water'] ?? 0;
  assert.ok(after >= now + 5 * 60_000 - 1000);
  assert.ok(after <= Date.now() + 5 * 60_000);
});

test('屏幕锁定期间冻结调度，解锁后从解锁时刻重新计一个完整间隔', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const fired: string[][] = [];
  const scheduler = new Scheduler();
  scheduler.onDue = (batch) => fired.push(batch.map((item) => item.id));
  scheduler.applySettings(settingsWith());
  scheduler.start();

  t.mock.timers.tick(30_000);
  scheduler.setScreenLocked(true);
  assert.equal(scheduler.getState().screenLocked, true);
  t.mock.timers.tick(60_000);
  assert.deepEqual(fired, [], '锁定期间不应触发提醒');

  scheduler.setScreenLocked(false);
  const now = Date.now();
  const nextDue = scheduler.getState().nextDue['water'] ?? 0;
  assert.ok(nextDue >= now + 60_000 - 1000 && nextDue <= now + 60_000 + 1000, '解锁后应重新计一个完整间隔');

  t.mock.timers.tick(59_000);
  assert.deepEqual(fired, [], '解锁后一个间隔内不应触发');
  t.mock.timers.tick(1_000);
  assert.deepEqual(fired, [['water']]);
  scheduler.stop();
});

test('重复锁定与解锁保持幂等', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const scheduler = new Scheduler();
  scheduler.applySettings(settingsWith());
  scheduler.setScreenLocked(true);
  t.mock.timers.tick(30_000);
  scheduler.setScreenLocked(true);
  scheduler.setScreenLocked(false);
  const first = scheduler.getState().nextDue['water'] ?? 0;
  const now = Date.now();
  assert.ok(first >= now + 60_000 - 1000 && first <= now + 60_000 + 1000, '解锁后应重新计一个完整间隔');
  scheduler.setScreenLocked(false);
  assert.equal(scheduler.getState().nextDue['water'], first, '重复解锁不应再次重排');
});

test('全屏应用期间冻结调度，退出后从退出时刻重新计一个完整间隔', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const fired: string[][] = [];
  const scheduler = new Scheduler();
  scheduler.onDue = (batch) => fired.push(batch.map((item) => item.id));
  scheduler.applySettings(settingsWith());
  scheduler.start();

  t.mock.timers.tick(30_000);
  scheduler.setFullscreen(true);
  assert.equal(scheduler.getState().fullscreenActive, true);
  t.mock.timers.tick(60_000);
  assert.deepEqual(fired, [], '全屏期间不应触发提醒');

  scheduler.setFullscreen(false);
  const now = Date.now();
  const nextDue = scheduler.getState().nextDue['water'] ?? 0;
  assert.ok(nextDue >= now + 60_000 - 1000 && nextDue <= now + 60_000 + 1000, '退出全屏后应重新计一个完整间隔');

  t.mock.timers.tick(59_000);
  assert.deepEqual(fired, [], '退出全屏后一个间隔内不应触发');
  t.mock.timers.tick(1_000);
  assert.deepEqual(fired, [['water']]);
  scheduler.stop();
});
