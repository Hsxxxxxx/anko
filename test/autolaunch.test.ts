import assert from 'node:assert/strict';
import test from 'node:test';
import { isUnderDirectory, resolveLoginTarget } from '../src/shared/autolaunch';

test('目录包含判断按完整段比较，前缀相似不误判', () => {
  assert.equal(isUnderDirectory('C:\\temp', 'C:\\temp\\anko\\anko.exe'), true);
  assert.equal(isUnderDirectory('C:\\temp', 'C:\\temp2\\anko.exe'), false);
  assert.equal(isUnderDirectory('C:\\temp', 'C:\\temp'), true);
  assert.equal(isUnderDirectory('C:\\Users', 'C:\\Users\\z5683\\a.exe'), true);
  assert.equal(isUnderDirectory('C:\\users', 'C:\\Users\\a.exe'), true);
});

test('绿色版：父进程是临时目录外的 anko.exe 时返回启动器路径', () => {
  const result = resolveLoginTarget({
    tmpdir: 'C:\\Users\\z5683\\AppData\\Local\\Temp',
    execPath: 'C:\\Users\\z5683\\AppData\\Local\\Temp\\abc\\anko.exe',
    parentPath: 'G:\\anko\\anko.exe',
  });
  assert.equal(result, 'G:\\anko\\anko.exe');
});

test('安装版：可执行文件不在临时目录时返回 null', () => {
  const result = resolveLoginTarget({
    tmpdir: 'C:\\Users\\z5683\\AppData\\Local\\Temp',
    execPath: 'C:\\Program Files\\anko\\anko.exe',
    parentPath: 'G:\\anko\\anko.exe',
  });
  assert.equal(result, null);
});

test('父进程查不到或不是 anko.exe 时退回可执行文件自身', () => {
  const base = {
    tmpdir: 'C:\\Users\\z5683\\AppData\\Local\\Temp',
    execPath: 'C:\\Users\\z5683\\AppData\\Local\\Temp\\abc\\anko.exe',
  };
  assert.equal(resolveLoginTarget({ ...base, parentPath: null }), null);
  assert.equal(
    resolveLoginTarget({ ...base, parentPath: 'C:\\Windows\\explorer.exe' }),
    null,
  );
});

test('父进程也在临时目录内时不采用，避免把临时目录里的副本登记为自启', () => {
  const result = resolveLoginTarget({
    tmpdir: 'C:\\Users\\z5683\\AppData\\Local\\Temp',
    execPath: 'C:\\Users\\z5683\\AppData\\Local\\Temp\\abc\\anko.exe',
    parentPath: 'C:\\Users\\z5683\\AppData\\Local\\Temp\\other\\anko.exe',
  });
  assert.equal(result, null);
});
