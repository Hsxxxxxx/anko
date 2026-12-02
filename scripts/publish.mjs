// 一键发布：推送 main 分支，并把 release/ 下的构建产物同步到 v1.0.0 Release（同名资产替换，哈希一致跳过）
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';

const REPO = 'Hsxxxxxx/anko';
const TAG = 'v1.0.0';
const PROXY_PORT = 31181;
// release/ 下本地文件名与 Release 资产名一致，按内容哈希同步
const ASSET_MAP = [
  { local: 'anko-1.0.0-android.apk', asset: 'anko-1.0.0-android.apk' },
  { local: 'anko-1.0.0-setup.exe', asset: 'anko-1.0.0-setup.exe' },
  { local: 'anko.exe', asset: 'anko.exe' },
  { local: 'anko-1.0.0-win-x64.zip', asset: 'anko-1.0.0-win-x64.zip' },
];

const root = resolve(import.meta.dirname, '..');

function git(args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  if (output.length > 0) {
    console.log(output);
  }
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} 退出码 ${result.status}`);
  }
  return result.stdout ?? '';
}

function proxyAvailable() {
  return new Promise((done) => {
    const socket = createConnection({ host: '127.0.0.1', port: PROXY_PORT, timeout: 800 });
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      done(false);
    });
    socket.once('error', () => {
      socket.destroy();
      done(false);
    });
  });
}

let token = '';

async function api(method, url, body) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'anko-publish',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/octet-stream';
  }
  const response = await fetch(url, { method, headers, body });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`${method} ${url} 返回 HTTP ${response.status}：${text}`.trim());
  }
  if (response.status === 204) {
    return null;
  }
  return response.json();
}

// Node 的全局 fetch 只在 --use-env-proxy 下才走环境变量代理，代理存活时带代理参数重新执行自身
if (process.env.HTTP_PROXY === undefined && (await proxyAvailable())) {
  const child = spawnSync(process.execPath, ['--use-env-proxy', '--use-system-ca', process.argv[1]], {
    stdio: 'inherit',
    env: {
      ...process.env,
      HTTP_PROXY: `http://127.0.0.1:${PROXY_PORT}`,
      HTTPS_PROXY: `http://127.0.0.1:${PROXY_PORT}`,
    },
  });
  process.exit(child.status ?? 1);
}

// 1) 推送 main 分支；本机代理存活时走代理
const useProxy = await proxyAvailable();
const proxyArgs = useProxy
  ? ['-c', `http.proxy=http://127.0.0.1:${PROXY_PORT}`, '-c', `https.proxy=http://127.0.0.1:${PROXY_PORT}`]
  : [];
console.log('== 推送 git ==');
git([...proxyArgs, '-c', 'credential.helper=wincred', 'push', 'origin', 'main']);
console.log('推送完成');

// 2) 从凭据库取 GitHub token
const cred = spawnSync('git', ['credential', 'fill'], {
  input: 'protocol=https\nhost=github.com\n\n',
  encoding: 'utf8',
});
token = (cred.stdout ?? '')
  .split('\n')
  .map((line) => line.trim())
  .find((line) => line.startsWith('password='))
  ?.slice('password='.length);
if (!token) {
  throw new Error('凭据库取不到 GitHub token');
}

// 3) 找 v1.0.0 Release
const releases = await api('GET', `https://api.github.com/repos/${REPO}/releases?per_page=30`);
const release = releases.find((entry) => entry.tag_name === TAG);
if (!release) {
  throw new Error(`找不到 ${TAG} Release`);
}

// 4) 同步本地产物：本地缺失跳过（只构建过部分平台时），内容哈希一致跳过，否则删除后重传
const releaseDir = join(root, 'release');
for (const { local, asset: assetName } of ASSET_MAP) {
  const localPath = join(releaseDir, local);
  if (!existsSync(localPath)) {
    console.log(`跳过 ${assetName}（本地没有 ${local}）`);
    continue;
  }
  const bytes = readFileSync(localPath);
  const existing = release.assets.find((entry) => entry.name === assetName);
  // 相同大小的构建产物哈希可能不同（内容变了、体积没变），按内容哈希判定
  const localHash = createHash('sha256').update(bytes).digest('hex');
  if (existing?.digest === `sha256:${localHash}`) {
    console.log(`跳过 ${assetName}（哈希一致）`);
    continue;
  }
  if (existing) {
    await api('DELETE', `https://api.github.com/repos/${REPO}/releases/assets/${existing.id}`);
    console.log(`已删除旧资产 ${assetName}`);
  }
  await api(
    'POST',
    `https://uploads.github.com/repos/${REPO}/releases/${release.id}/assets?name=${encodeURIComponent(assetName)}`,
    bytes,
  );
  console.log(`已上传 ${assetName}（${bytes.length} 字节）`);
}

// 5) 输出最终资产列表
const finalRelease = await api('GET', `https://api.github.com/repos/${REPO}/releases/${release.id}`);
for (const asset of finalRelease.assets) {
  console.log(`资产 ${asset.name} ${asset.size} 字节，${asset.download_count} 次下载`);
}
console.log('发布完成');
