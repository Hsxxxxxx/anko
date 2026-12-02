import { BrowserWindow, screen } from 'electron';
import path from 'node:path';
import type { OverlayAction, OverlayPayload, OverlayPosition, ReminderItem, Settings } from '../shared/types';
import { clampOverlayPosition, resolveOverlayPosition } from '../shared/position';

export interface OverlayHooks {
  getSettings(): Settings;
  onComplete(items: ReminderItem[]): void;
  onSnooze(itemIds: string[], minutes: number): void;
  onForceStop(itemIds: string[]): void;
  onDismiss(): void;
  /** 用户拖动弹窗后的偏移量，null 表示拖回原位 */
  onDragged(offset: { dx: number; dy: number } | null): void;
}

const CARD_WIDTH = 380;
const CARD_HEIGHT = 230;
const CARD_ITEM_ROW = 46;
/** 合并卡片的整组记录提示行占位高度 */
const CARD_BATCH_HINT = 20;
const STRONG_WIDTH = 420;
const STRONG_HEIGHT = 330;
const STRONG_ITEM_ROW = 54;

/** 提醒弹窗的来源：真实到期可以合并进正在展示的到期组，预览不行 */
export type PresentKind = 'due' | 'preview';

/**
 * 提醒弹窗。
 * 强提醒是置顶的白色小窗，无法用关闭按钮或 Alt+F4 关掉，
 * 只能通过界面上的操作结束；普通提醒是右下角的小卡片，到点自动消失。
 * 同一时刻到期的多个提醒项合并为一组展示，一次操作结束整组。
 */
export class ReminderOverlay {
  private win: BrowserWindow | null = null;
  private batch: ReminderItem[] = [];
  private batchKind: PresentKind | null = null;
  private payload: OverlayPayload | null = null;
  private queue: { items: ReminderItem[]; kind: PresentKind }[] = [];
  // 只允许这一扇窗口走 close 流程，按窗口区分避免延迟触发的 closed 误伤新窗口
  private closeAllowedWin: BrowserWindow | null = null;
  private mode: 'strong' | 'normal' | null = null;
  private quitting = false;
  private hooks: OverlayHooks;
  // 弹窗落在有全屏应用的显示器上时被收起，提醒状态保留
  private suppressed = false;
  // 弹窗按设置算出的基准位置，用户拖动后的偏移量单独记录
  private anchor: { x: number; y: number } | null = null;
  private dragStart: { x: number; y: number; winX: number; winY: number } | null = null;

  constructor(hooks: OverlayHooks) {
    this.hooks = hooks;
  }

  /** 应用退出时不再重建强提醒窗口 */
  setQuitting(): void {
    this.quitting = true;
  }

  /** 当前是否有正在展示的强提醒 */
  get hasActiveStrongReminder(): boolean {
    return this.win !== null && this.batch.some((candidate) => candidate.strength === 'strong');
  }

  /** 当前展示的提醒项 id，合并提醒时包含整组 */
  get activeReminderIds(): string[] {
    return this.batch.map((candidate) => candidate.id);
  }

  /** 当前正在展示的提醒组里排第一的提醒项 */
  get activeItem(): ReminderItem | null {
    return this.batch[0] ?? null;
  }

  /** 正在展示的弹窗窗口，供外部判断它落在哪个显示器上 */
  get window(): BrowserWindow | null {
    return this.win;
  }

  /** 弹窗是否因全屏应用被收起 */
  isSuppressed(): boolean {
    return this.suppressed;
  }

  /** 全屏应用开始时收起弹窗（保留提醒状态与队列），结束后恢复展示 */
  setSuppressed(suppressed: boolean): void {
    if (suppressed === this.suppressed) {
      return;
    }
    this.suppressed = suppressed;
    if (this.win === null || this.win.isDestroyed()) {
      return;
    }
    if (suppressed) {
      console.log(`[overlay] suppressed by fullscreen current=${this.activeItem?.id ?? 'null'}`);
      this.win.webContents.send('overlay:suppressed', true);
      this.win.hide();
    } else if (this.batch.length > 0) {
      console.log(`[overlay] restored after fullscreen current=${this.activeItem?.id ?? 'null'}`);
      this.win.webContents.send('overlay:suppressed', false);
      this.applyFocus();
    }
  }

  presentGroup(items: ReminderItem[], kind: PresentKind): void {
    if (items.length === 0) {
      return;
    }
    // 真实到期的提醒并入正在展示的到期组，同一时刻的提醒不排队逐条弹
    if (kind === 'due' && this.batchKind === 'due' && this.batch.length > 0) {
      this.batch.push(...items);
      console.log(`[overlay] merge ${items.length} into batch of ${this.batch.length}`);
      const strong = this.batch.some((candidate) => candidate.strength === 'strong');
      if (this.mode !== null && this.mode !== (strong ? 'strong' : 'normal')) {
        this.recreateWindow(strong, this.hooks.getSettings().overlayPosition);
        return;
      }
      this.refreshPayload();
      this.win?.webContents.send('overlay:payload', this.payload);
      this.applyFocus();
      return;
    }
    this.queue.push({ items, kind });
    const lead = items[0];
    console.log(
      `[overlay] present ${lead?.id ?? ''}(${lead?.strength ?? ''}) kind=${kind} group=${items.length} win=${this.win !== null} queue=${this.queue.length}`,
    );
    if (this.win === null) {
      this.presentNext();
    }
  }

  getPayload(): OverlayPayload | null {
    return this.payload;
  }

  /** 把正在展示的提醒重新拉到前台，被全屏收起时不拉起以免打扰 */
  presentForceFocus(): void {
    if (this.suppressed) {
      return;
    }
    this.applyFocus();
  }

  handleAction(action: OverlayAction): void {
    if (this.batch.length === 0) {
      return;
    }
    const items = this.batch.slice();
    console.log(`[overlay] action ${action} batch=${items.map((candidate) => candidate.id).join(',')}`);
    // 先收尾当前组再走钩子，钩子里的状态广播才能读到已清空的展示状态
    this.finishCurrent();
    if (action === 'snooze') {
      this.hooks.onSnooze(items.map((candidate) => candidate.id), this.hooks.getSettings().snoozeMinutes);
    } else if (action === 'force-confirmed') {
      this.hooks.onForceStop(items.map((candidate) => candidate.id));
    } else if (action === 'complete') {
      this.hooks.onComplete(items);
    } else {
      this.hooks.onDismiss();
    }
  }

  private presentNext(): void {
    const entry = this.queue.shift();
    if (entry === undefined) {
      this.batch = [];
      this.batchKind = null;
      this.payload = null;
      this.closeWindow();
      return;
    }
    this.batch = entry.items.slice();
    this.batchKind = entry.kind;
    const strong = this.batch.some((candidate) => candidate.strength === 'strong');
    this.refreshPayload();

    if (this.win === null) {
      console.log(`[overlay] create ${strong ? 'strong' : 'normal'}`);
      this.createWindow(strong, this.hooks.getSettings().overlayPosition);
      return;
    }
    if (this.mode !== (strong ? 'strong' : 'normal')) {
      console.log(`[overlay] recreate ${this.mode} -> ${strong ? 'strong' : 'normal'}`);
      this.recreateWindow(strong, this.hooks.getSettings().overlayPosition);
      return;
    }
    console.log(`[overlay] push payload to existing ${this.mode} window`);
    this.win.webContents.send('overlay:payload', this.payload);
    this.applyFocus();
  }

  /** 按当前组重建载荷：强弱取组内最强，时长合计，多条普通提醒多留阅读时间 */
  private refreshPayload(): void {
    const settings = this.hooks.getSettings();
    const count = this.batch.length;
    this.payload = {
      items: this.batch.slice(),
      strong: this.batch.some((candidate) => candidate.strength === 'strong'),
      dismissSeconds: settings.normalDismissSeconds + (count - 1) * 5,
      snoozeMinutes: settings.snoozeMinutes,
      soundEnabled: settings.soundEnabled,
      autoStart: settings.autoStart,
      queueLength: this.queue.length,
      petType: settings.petType,
      totalDurationSeconds: this.batch.reduce((sum, candidate) => sum + candidate.durationSeconds, 0),
    };
  }

  /** 合并提醒时窗口随行数增高，封顶在可用工作区高度 */
  private windowSize(strong: boolean, area: { height: number }): { width: number; height: number } {
    const count = Math.max(1, this.batch.length);
    if (strong) {
      return {
        width: STRONG_WIDTH,
        height: Math.min(STRONG_HEIGHT + (count - 1) * STRONG_ITEM_ROW, area.height - 32),
      };
    }
    return {
      width: CARD_WIDTH,
      height: Math.min(
        CARD_HEIGHT + (count - 1) * CARD_ITEM_ROW + (count > 1 ? CARD_BATCH_HINT : 0),
        area.height - 32,
      ),
    };
  }

  /** 强弱模式不同的提醒需要换一扇窗口，普通卡片与强提醒小窗的样式不同 */
  private recreateWindow(strong: boolean, position: OverlayPosition): void {
    const previous = this.win;
    this.win = null;
    if (previous !== null) {
      previous.destroy();
    }
    this.createWindow(strong, position);
  }

  private createWindow(strong: boolean, position: OverlayPosition): void {
    this.mode = strong ? 'strong' : 'normal';
    // 弹窗跟随鼠标所在的显示器，多屏时不出现在用户看不到的主屏上
    const target = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const { width, height } = this.windowSize(strong, target.workArea);
    const win = new BrowserWindow({
      width,
      height,
      show: false,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    this.win = win;

    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

    win.on('close', (event) => {
      if (this.closeAllowedWin !== win) {
        event.preventDefault();
      }
    });

    win.webContents.on('before-input-event', (event, input) => {
      const blocked =
        input.key === 'F4' ||
        input.key === 'Escape' ||
        (input.control && (input.key === 'w' || input.key === 'q'));
      if (blocked) {
        event.preventDefault();
      }
    });

    win.on('closed', () => {
      console.log(
        `[overlay] closed approved=${this.closeAllowedWin === win} tracked=${this.win === win} current=${this.activeItem?.id ?? 'null'} queue=${this.queue.length}`,
      );
      if (this.quitting) {
        return;
      }
      // 主进程主动关闭的窗口，安静收尾
      if (this.closeAllowedWin === win) {
        this.closeAllowedWin = null;
        return;
      }
      // 这扇窗口已被新窗口取代，延迟送达的 closed 不再触碰当前状态
      if (this.win !== win) {
        return;
      }
      this.win = null;
      this.mode = null;
      // 渲染进程或异常销毁了窗口，强提醒不允许就此消失，立即重建一扇。
      if (this.batch.some((candidate) => candidate.strength === 'strong')) {
        this.createWindow(true, this.hooks.getSettings().overlayPosition);
        return;
      }
      if (this.queue.length > 0) {
        this.presentNext();
      }
    });

    void win.loadFile(path.join(__dirname, '../renderer/overlay.html'));
    win.once('ready-to-show', () => {
      const area = target.workArea;
      const anchor = resolveOverlayPosition(area, width, height, strong, position);
      this.anchor = anchor;
      const offset = this.hooks.getSettings().overlayOffset;
      const x = anchor.x + (offset?.dx ?? 0);
      const y = anchor.y + (offset?.dy ?? 0);
      win.setBounds({ x, y, width, height });
      console.log(`[overlay] bounds ${this.mode} x=${x} y=${y} area=${area.x},${area.y},${area.width},${area.height}`);
      if (this.suppressed) {
        win.webContents.send('overlay:suppressed', true);
        win.hide();
        return;
      }
      this.applyFocus();
    });
  }

  /** 渲染进程的拖拽事件：按住标题区拖动弹窗，松开后记住偏移量 */
  handleDrag(phase: 'start' | 'move' | 'end', x: number, y: number): void {
    if (this.win === null || this.win.isDestroyed()) {
      return;
    }
    if (phase === 'start') {
      const bounds = this.win.getBounds();
      this.dragStart = { x, y, winX: bounds.x, winY: bounds.y };
      return;
    }
    if (this.dragStart === null) {
      return;
    }
    if (phase === 'move') {
      const area = screen.getDisplayNearestPoint(this.win.getBounds()).workArea;
      const moved = clampOverlayPosition(
        this.dragStart.winX + (x - this.dragStart.x),
        this.dragStart.winY + (y - this.dragStart.y),
        area,
      );
      this.win.setPosition(moved.x, moved.y);
      return;
    }
    const bounds = this.win.getBounds();
    const anchor = this.anchor;
    this.dragStart = null;
    if (anchor === null) {
      return;
    }
    const dx = bounds.x - anchor.x;
    const dy = bounds.y - anchor.y;
    this.hooks.onDragged(dx === 0 && dy === 0 ? null : { dx, dy });
  }

  /** 弹窗回到配置的位置，取消拖动留下的偏移 */
  resetPosition(): void {
    if (this.win === null || this.win.isDestroyed() || this.anchor === null) {
      return;
    }
    this.win.setPosition(this.anchor.x, this.anchor.y);
    console.log(`[overlay] reset position x=${this.anchor.x} y=${this.anchor.y}`);
  }

  private applyFocus(): void {
    if (this.win === null) {
      return;
    }
    this.win.setAlwaysOnTop(true, 'screen-saver');
    this.win.show();
    this.win.focus();
  }

  private finishCurrent(): void {
    this.batch = [];
    this.batchKind = null;
    this.payload = null;
    if (this.queue.length > 0) {
      this.presentNext();
    } else {
      this.closeWindow();
    }
  }

  /** 屏幕锁定等场景：收掉正在展示的提醒与队列，不记完成，解锁后由调度器重新计时 */
  closeAll(): void {
    if (this.win === null && this.queue.length === 0) {
      return;
    }
    console.log(`[overlay] closeAll current=${this.activeItem?.id ?? 'null'} queue=${this.queue.length}`);
    this.batch = [];
    this.batchKind = null;
    this.payload = null;
    this.queue = [];
    this.closeWindow();
  }

  private closeWindow(): void {
    if (this.win === null) {
      return;
    }
    console.log('[overlay] closeWindow');
    this.closeAllowedWin = this.win;
    this.win.close();
    this.win = null;
    this.mode = null;
    this.anchor = null;
    this.suppressed = false;
  }
}
