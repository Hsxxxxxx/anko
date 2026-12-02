import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MARKER = 'icon-stage-0.png';

/** 单文件绿色版自解压到系统临时目录；启动器在搬移阶段停滞时会留下缺文件的目录，从它的暂存目录补全 */
export function repairPortableFiles(): void {
  if (!app.isPackaged) {
    return;
  }
  const appDir = path.dirname(process.resourcesPath);
  if (!isUnder(appDir, os.tmpdir())) {
    return;
  }
  if (fs.existsSync(path.join(process.resourcesPath, MARKER))) {
    return;
  }
  for (const entry of fs.readdirSync(os.tmpdir())) {
    if (!/^ns[A-Za-z0-9]{5}\.tmp$/.test(entry)) {
      continue;
    }
    const stageDir = path.join(os.tmpdir(), entry, '7z-out');
    if (!fs.existsSync(path.join(stageDir, 'resources', 'app.asar'))) {
      continue;
    }
    if (!fs.existsSync(path.join(stageDir, 'resources', MARKER))) {
      continue;
    }
    copyMissingFiles(stageDir, appDir);
    return;
  }
}

function isUnder(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** 只补缺失文件；补全属于尽力而为，写不进去的文件跳过，应用按现有文件继续运行 */
function copyMissingFiles(sourceDir: string, targetDir: string): void {
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(targetPath, { recursive: true });
      copyMissingFiles(sourcePath, targetPath);
    } else if (entry.isFile() && !fs.existsSync(targetPath)) {
      try {
        fs.copyFileSync(sourcePath, targetPath);
      } catch (error) {
        if (!isWriteDenied(error)) {
          throw error;
        }
      }
    }
  }
}

function isWriteDenied(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && (error.code === 'EBUSY' || error.code === 'EPERM' || error.code === 'EACCES');
}
