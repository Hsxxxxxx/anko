import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { app } from 'electron';
import { isUnderDirectory, resolveLoginTarget } from '../shared/autolaunch';

const VALUE_NAME = 'com.anko.app';

function discoverParentPath(): string | null {
  const output = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${process.ppid}").ExecutablePath`,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 8000 },
  ).stdout;
  const parent = output?.trim();
  return parent === undefined || parent === '' ? null : parent;
}

/**
 * Windows 自启直接写 HKCU 的 Run 键：Electron 的 setLoginItemSettings 在已存在条目时
 * 改路径会静默跳过，留死路径。读-比-写保证条目始终指向当前目标，写后回读校验。
 */
function applyRunEntry(wanted: string): void {
  const script = [
    `$k = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'`,
    `$v = (Get-ItemProperty $k -Name '${VALUE_NAME}' -ErrorAction SilentlyContinue).'${VALUE_NAME}'`,
    'if ($v -ne $env:AnkoAutoLaunchTarget) {',
    `  if ($env:AnkoAutoLaunchTarget -eq '') { Remove-ItemProperty $k -Name '${VALUE_NAME}' -ErrorAction SilentlyContinue }`,
    `  else { Set-ItemProperty $k -Name '${VALUE_NAME}' -Value $env:AnkoAutoLaunchTarget }`,
    `  $v = (Get-ItemProperty $k -Name '${VALUE_NAME}' -ErrorAction SilentlyContinue).'${VALUE_NAME}'`,
    '}',
    '$v',
  ].join('\r\n');
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
    env: { ...process.env, AnkoAutoLaunchTarget: wanted },
  });
  const actual = (result.stdout ?? '').trim();
  if (actual !== wanted) {
    console.error(
      `开机自启注册失败：期望 ${wanted === '' ? '（移除）' : wanted}，实际 ${actual === '' ? '（空）' : actual}`,
    );
  }
}

export function applyAutoLaunch(enabled: boolean): void {
  // 开发模式下登记的是 electron 可执行文件，开机自启没有意义
  if (!app.isPackaged) {
    return;
  }
  if (process.platform !== 'win32') {
    app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath });
    return;
  }
  if (!enabled) {
    applyRunEntry('');
    return;
  }
  const tmpdir = os.tmpdir();
  const target =
    (isUnderDirectory(tmpdir, process.execPath)
      ? resolveLoginTarget({
          tmpdir,
          execPath: process.execPath,
          parentPath: discoverParentPath(),
        })
      : null) ?? process.execPath;
  applyRunEntry(`"${target}"`);
}
