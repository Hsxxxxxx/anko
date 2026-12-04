import path from 'node:path';

/** 判断 target 是否位于 base 目录内（含相同路径），大小写不敏感，目录前缀按完整段比较 */
export function isUnderDirectory(base: string, target: string): boolean {
  const b = path.resolve(base).toLowerCase();
  const t = path.resolve(target).toLowerCase();
  return t === b || t.startsWith(b + path.sep);
}

/**
 * 开机自启的目标路径。绿色版的应用本体在系统临时目录下，可能被清理，
 * 优先返回单文件启动器（本进程的父进程）的路径；返回 null 表示用可执行文件自身。
 */
export function resolveLoginTarget(opts: {
  tmpdir: string;
  execPath: string;
  parentPath: string | null;
}): string | null {
  if (!isUnderDirectory(opts.tmpdir, opts.execPath)) {
    return null;
  }
  const parent = opts.parentPath;
  if (parent === null || !/\.exe$/i.test(parent)) {
    return null;
  }
  if (path.basename(parent).toLowerCase() !== 'anko.exe') {
    return null;
  }
  if (isUnderDirectory(opts.tmpdir, parent)) {
    return null;
  }
  return parent;
}
