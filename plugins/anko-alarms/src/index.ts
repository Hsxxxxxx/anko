import { registerPlugin } from '@capacitor/core';

export interface AnkoAlarm {
  /** 通知编号，同一编号互相替换 */
  id: number;
  /** 触发时刻（毫秒时间戳） */
  atMs: number;
  title: string;
  body: string;
}

export interface AnkoAlarmsPlugin {
  /** 整组安排精确闹钟；系统禁止精确闹钟时拒绝 */
  scheduleAlarms(options: { alarms: AnkoAlarm[] }): Promise<void>;
  /** 撤销全部已安排的闹钟并移除对应通知 */
  cancelAll(): Promise<void>;
  canExactAlarms(): Promise<{ canExact: boolean }>;
}

export const AnkoAlarms = registerPlugin<AnkoAlarmsPlugin>('AnkoAlarms');
