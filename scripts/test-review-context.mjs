// 只读上下文发布者生命周期回归：使用临时数据库/配置与随机回环端口。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'review-context-test-'));
let child = null;

async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function waitForExit(proc, timeoutMs = 5000) {
  if (proc.exitCode != null) return;
  await Promise.race([
    new Promise((resolve) => proc.once('exit', resolve)),
    new Promise((_, reject) => setTimeout(() => reject(new Error('测试服务退出超时')), timeoutMs)),
  ]);
}

try {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(root, 'server.mjs')], {
    cwd: root,
    env: {
      ...process.env,
      HOST: '127.0.0.1', PORT: String(port),
      REVIEW_DB_PATH: path.join(tmp, 'test.db'),
      REVIEW_CHARTS_DIR: path.join(tmp, 'charts'),
      ALERT_CONFIG_PATH: path.join(tmp, 'alerts.json'),
      ALERT_CHANNELS_PATH: path.join(tmp, 'channels.json'),
    },
    stdio: 'ignore',
  });
  let healthy = false;
  for (let i = 0; i < 80; i += 1) {
    if (child.exitCode != null) throw new Error(`测试服务提前退出: ${child.exitCode}`);
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) { healthy = true; break; }
    } catch { /* wait */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(healthy, '测试服务未就绪');

  const post = async (route, body) => {
    const res = await fetch(base + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const get = async () => (await (await fetch(base + '/api/review-context')).json());
  const context = (ownerId, symbol) => ({
    ownerId, activeId: `mt5:${symbol}`, symbol, timeframe: '15m', capturedAt: Date.now(),
    bars: [{ time: 1700000000000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 1 }],
    drawings: [], chartImageDataUrl: '',
  });

  assert.equal((await post('/api/review-context/publish', context('owner-a', 'XAUUSD'))).status, 200);
  assert.equal((await get()).context.ownerId, 'owner-a');
  assert.equal((await post('/api/review-context/publish', context('owner-b', 'EURUSD'))).status, 200);
  await post('/api/review-context/clear', { ownerId: 'owner-a' });
  assert.equal((await get()).context.ownerId, 'owner-b', '旧面板 clear 不得误清新面板');

  await post('/api/review-context/clear', { ownerId: 'owner-b' });
  assert.equal((await get()).available, false);
  const late = await post('/api/review-context/publish', context('owner-a', 'XAUUSD'));
  assert.equal(late.status, 409, '已关闭 owner 的晚到 publish 必须被拒绝');
  assert.equal((await get()).available, false, '旧上下文不得复活');

  assert.equal((await post('/api/review-context/publish', context('owner-c', 'US500'))).status, 200);
  assert.equal((await get()).context.ownerId, 'owner-c');
  await post('/api/review-context/clear', { ownerId: 'owner-c' });
  console.log('REVIEW_CONTEXT_PASS: owner 隔离、关闭 tombstone、晚到发布拒绝均正确');
} finally {
  if (child) {
    child.kill();
    try { await waitForExit(child); } catch { /* ignore cleanup timeout */ }
  }
  await fs.rm(tmp, { recursive: true, force: true });
}
