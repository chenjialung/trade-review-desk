/**
 * 币安实盘只读层 —— 后端单元/集成测试（本地 mock，不联网、不需要真实密钥）。
 * 运行：node scripts/test-binance-private.mjs
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockBinance, MOCK_KEY, MOCK_SECRET } from './mock-binance-private.mjs';

const mock = await startMockBinance();
process.env.BINANCE_BASE = mock.url;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'binp-'));
const configPath = path.join(tmp, 'binance-private.json');
process.env.BINANCE_PRIVATE_CONFIG = configPath;

const { BinancePrivateService, buildSignedQuery, classifySecret, describeBinanceFailure, normalizeOrders, normalizePositions } = await import('../binance_private.mjs');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  PASS  ${name}`); }
  catch (error) { results.push({ name, ok: false, error }); console.log(`  FAIL  ${name}\n        ${error?.message || error}`); }
}

const service = new BinancePrivateService({ userDataDir: tmp, idleMs: 4000 });

await check('初始状态：未配置', () => {
  const s = service.status();
  assert.equal(s.configured, false);
  assert.equal(s.apiKey, '');
  assert.equal(s.readOnly, true);
});

await check('API Key 格式非法 → 400', async () => {
  await assert.rejects(() => service.configure({ apiKey: 'bad key!', apiSecret: MOCK_SECRET }), (e) => e.status === 400 && /API Key 格式/.test(e.message));
});

await check('Secret 错误 → 校验失败且不保存', async () => {
  await assert.rejects(() => service.configure({ apiKey: MOCK_KEY, apiSecret: 'wrong-secret-0123456789' }), (e) => e.status === 401 && /密钥校验未通过/.test(e.message));
  assert.equal(service.status().configured, false);
  assert.equal(fs.existsSync(configPath), false);
});

await check('Key 不存在 → 校验失败', async () => {
  await assert.rejects(() => service.configure({ apiKey: 'unknownKey_0123456789', apiSecret: MOCK_SECRET }), (e) => /密钥校验未通过/.test(e.message));
});

await check('正确密钥 → 校验通过并保存（状态打码、不含 Secret）', async () => {
  const before = mock.calls.length;
  const s = await service.configure({ apiKey: MOCK_KEY, apiSecret: MOCK_SECRET });
  assert.equal(s.configured, true);
  assert.equal(s.apiKey, 'testKe…cdef');
  assert.ok(!JSON.stringify(s).includes(MOCK_SECRET));
  assert.ok(!JSON.stringify(s).includes(MOCK_KEY));
  assert.equal(fs.existsSync(configPath), true);
  const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(saved.apiKey, MOCK_KEY);
  assert.equal(saved.apiSecret, MOCK_SECRET);
  const added = mock.calls.slice(before);
  assert.equal(added.length, 3);
  assert.deepEqual(added.map((c) => c.path).sort(), ['/fapi/v1/openOrders', '/fapi/v3/account', '/fapi/v3/positionRisk']);
});

let snap;
await check('snapshot：持仓归一化（只保留 XAUUSDT 非零持仓）', async () => {
  const before = mock.calls.length;
  snap = await service.snapshot('xauusdt');
  assert.equal(mock.calls.length - before, 3);
  assert.equal(snap.ok, true);
  assert.equal(snap.symbol, 'XAUUSDT');
  assert.equal(snap.positions.length, 1);
  const p = snap.positions[0];
  assert.equal(p.id, 'binance:XAUUSDT:BOTH');
  assert.equal(p.symbol, 'binance:XAUUSDT');
  assert.equal(p.side, 'buy');
  assert.equal(p.entryPrice, 3650.2);
  assert.equal(p.quantity, 0.5);
  assert.equal(p.markPrice, 3660.4);
  assert.equal(p.meta.leverage, 10);
  assert.equal(p.meta.liquidationPrice, 3401.5);
  assert.equal(p.meta.marginType, 'ISOLATED');
  assert.ok(Math.abs(p.meta.roe - (5.1 / 183.01) * 100) < 1e-9);
  assert.equal(p.stopLoss, undefined);
  assert.equal(p.takeProfit, undefined);
});

await check('snapshot：挂单归一化（TP 限价 / SL 市价止损 / 入场限价；追踪止损不画）', async () => {
  assert.equal(snap.orders.length, 3);
  assert.equal(snap.skippedCount, 1);
  assert.equal(snap.skipped[0].type, 'TRAILING_STOP_MARKET');
  const byId = new Map(snap.orders.map((o) => [o.id, o]));
  const tp = byId.get('binance-order:9001');
  assert.equal(tp.type, 'limit'); assert.equal(tp.price, 3680); assert.equal(tp.label, 'TP'); assert.equal(tp.side, 'sell'); assert.equal(tp.quantity, 0.2); assert.equal(tp.draggable, false);
  const sl = byId.get('binance-order:9002');
  assert.equal(sl.type, 'stop'); assert.equal(sl.price, 3620); assert.equal(sl.label, 'SL'); assert.equal(sl.side, 'sell'); assert.equal(sl.quantity, 0.5);
  const entry = byId.get('binance-order:9003');
  assert.equal(entry.type, 'limit'); assert.equal(entry.price, 3600); assert.equal(entry.label, 'LIMIT'); assert.equal(entry.side, 'buy'); assert.equal(entry.quantity, 0.1);
  for (const o of snap.orders) assert.equal(o.symbol, 'binance:XAUUSDT');
  assert.ok(!byId.has('binance-order:9005'), '其他品种的挂单不应混入');
});

await check('snapshot：账户摘要', () => {
  assert.ok(snap.account);
  assert.equal(snap.account.availableBalance, 5017.49);
  assert.equal(snap.account.totalWalletBalance, 5200.5);
  assert.equal(snap.account.totalUnrealizedProfit, 5.1);
  assert.deepEqual(snap.warnings, []);
});

await check('300ms 内重复请求走缓存，不额外打币安', async () => {
  const before = mock.calls.length;
  const again = await service.snapshot('XAUUSDT');
  assert.equal(again, snap);
  assert.equal(mock.calls.length, before);
});

await check('空仓 / 空挂单也能正常归一化', () => {
  assert.deepEqual(normalizePositions([{ symbol: 'XAUUSDT', positionAmt: '0', entryPrice: '0' }], 'XAUUSDT'), []);
  const { orders, skipped } = normalizeOrders([], 'XAUUSDT', []);
  assert.deepEqual(orders, []);
  assert.deepEqual(skipped, []);
});

await check('双向持仓（HEDGE）：LONG/SHORT 分别成线', () => {
  const rows = normalizePositions([
    { symbol: 'XAUUSDT', positionSide: 'LONG', positionAmt: '0.2', entryPrice: '3650', markPrice: '3660', leverage: '5', marginType: 'cross', unRealizedProfit: '2', notional: '732' },
    { symbol: 'XAUUSDT', positionSide: 'SHORT', positionAmt: '-0.1', entryPrice: '3670', markPrice: '3660', leverage: '5', marginType: 'cross', unRealizedProfit: '1', notional: '366' },
  ], 'XAUUSDT');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.side, r.quantity, r.id]), [['buy', 0.2, 'binance:XAUUSDT:LONG'], ['sell', 0.1, 'binance:XAUUSDT:SHORT']]);
});

await check('签名：用错误 Secret 签名会被币安侧（mock）以 -1022 拒绝并翻译', async () => {
  const wrong = await service.requestRaw({ apiKey: MOCK_KEY, apiSecret: 'another-secret-0123456789' }, 'XAUUSDT');
  assert.equal(wrong.length, 3);
  assert.ok(wrong.every((r) => r.ok === false && r.code === -1022 && r.status === 400));
  assert.match(describeBinanceFailure(wrong[0]).message, /^签名校验失败：API Secret \/ 私钥不正确/);
  const query = buildSignedQuery(MOCK_SECRET, { symbol: 'XAUUSDT', timestamp: 1499827319559, recvWindow: 5000 });
  const expected = (await import('node:crypto')).createHmac('sha256', MOCK_SECRET).update('symbol=XAUUSDT&timestamp=1499827319559&recvWindow=5000').digest('hex');
  assert.equal(query, `symbol=XAUUSDT&timestamp=1499827319559&recvWindow=5000&signature=${expected}`);
});

await check('上游 500 → 友好错误且不破坏已有配置', async () => {
  const bad = await startMockBinance({ failPath: '/fapi/v1/openOrders', failStatus: 500 });
  const prevBase = process.env.BINANCE_BASE;
  process.env.BINANCE_BASE = bad.url;
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'binp2-'));
  const prevCfg = process.env.BINANCE_PRIVATE_CONFIG;
  process.env.BINANCE_PRIVATE_CONFIG = path.join(tmp2, 'binance-private.json');
  const svc2 = new BinancePrivateService({ userDataDir: tmp2, idleMs: 3000 });
  try {
    await assert.rejects(() => svc2.configure({ apiKey: MOCK_KEY, apiSecret: MOCK_SECRET }), (e) => /币安服务暂时不可用/.test(e.message));
  } finally {
    svc2.stop();
    process.env.BINANCE_BASE = prevBase;
    process.env.BINANCE_PRIVATE_CONFIG = prevCfg;
    await bad.close();
  }
});

await check('自生成 Ed25519 Key：私钥 PEM 签名可被公钥验证，配置/快照走通', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.equal(classifySecret(privPem), 'ed25519');
  // 本地验签：签名是对 query 原文的 Ed25519 签名（base64 + URL 编码）
  const signed = buildSignedQuery(privPem, { symbol: 'XAUUSDT', timestamp: 1499827319559, recvWindow: 5000 });
  const cut = signed.lastIndexOf('&signature=');
  const unsigned = signed.slice(0, cut);
  const sigB64 = decodeURIComponent(signed.slice(cut + 11));
  assert.equal(crypto.verify(null, Buffer.from(unsigned, 'utf8'), pubPem, Buffer.from(sigB64, 'base64')), true);
  assert.equal(crypto.verify(null, Buffer.from(unsigned + 'x', 'utf8'), pubPem, Buffer.from(sigB64, 'base64')), false);
  const edMock = await startMockBinance({ apiKey: 'edKey_0123456789abcdef', publicKeyPem: pubPem, keyType: 'ed25519' });
  const prevBase = process.env.BINANCE_BASE; const prevCfg = process.env.BINANCE_PRIVATE_CONFIG;
  const tmpEd = fs.mkdtempSync(path.join(os.tmpdir(), 'binp-ed-'));
  process.env.BINANCE_BASE = edMock.url; process.env.BINANCE_PRIVATE_CONFIG = path.join(tmpEd, 'binance-private.json');
  const svc = new BinancePrivateService({ userDataDir: tmpEd, idleMs: 3000 });
  try {
    const st = await svc.configure({ apiKey: 'edKey_0123456789abcdef', apiSecret: privPem });
    assert.equal(st.configured, true);
    assert.equal(st.keyType, 'ed25519');
    const snap = await svc.snapshot('XAUUSDT');
    assert.equal(snap.positions.length, 1);
    assert.equal(snap.orders.length, 3);
    assert.equal(snap.account.availableBalance, 5017.49);
    // 用不配对的另一把 Ed25519 私钥 → 币安（mock）返回 -1022 → 校验失败且不覆盖原配置
    const otherPriv = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    await assert.rejects(() => svc.configure({ apiKey: 'edKey_0123456789abcdef', apiSecret: otherPriv }), /密钥校验未通过/);
    assert.equal(svc.status().configured, true);
  } finally {
    svc.stop(); process.env.BINANCE_BASE = prevBase; process.env.BINANCE_PRIVATE_CONFIG = prevCfg; await edMock.close();
  }
});

await check('自生成 RSA Key：私钥 PEM（SHA-256）签名可被公钥验证，配置/快照走通', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.equal(classifySecret(privPem), 'rsa');
  const rsaMock = await startMockBinance({ apiKey: 'rsaKey_0123456789abcdef', publicKeyPem: pubPem, keyType: 'rsa' });
  const prevBase = process.env.BINANCE_BASE; const prevCfg = process.env.BINANCE_PRIVATE_CONFIG;
  const tmpRsa = fs.mkdtempSync(path.join(os.tmpdir(), 'binp-rsa-'));
  process.env.BINANCE_BASE = rsaMock.url; process.env.BINANCE_PRIVATE_CONFIG = path.join(tmpRsa, 'binance-private.json');
  const svc = new BinancePrivateService({ userDataDir: tmpRsa, idleMs: 3000 });
  try {
    const st = await svc.configure({ apiKey: 'rsaKey_0123456789abcdef', apiSecret: privPem });
    assert.equal(st.configured, true);
    assert.equal(st.keyType, 'rsa');
    const snap = await svc.snapshot('XAUUSDT');
    assert.equal(snap.positions.length, 1);
    assert.equal(snap.orders.length, 3);
  } finally {
    svc.stop(); process.env.BINANCE_BASE = prevBase; process.env.BINANCE_PRIVATE_CONFIG = prevCfg; await rsaMock.close();
  }
});

await check('本机时钟比币安慢 20 秒：自动对时后快照成功，且不重复打时间接口', async () => {
  const skewed = await startMockBinance({ clockSkewMs: 20_000 });
  const prevBase = process.env.BINANCE_BASE; const prevCfg = process.env.BINANCE_PRIVATE_CONFIG;
  const tmpSkew = fs.mkdtempSync(path.join(os.tmpdir(), 'binp-skew-'));
  process.env.BINANCE_BASE = skewed.url; process.env.BINANCE_PRIVATE_CONFIG = path.join(tmpSkew, 'binance-private.json');
  const svc = new BinancePrivateService({ userDataDir: tmpSkew, idleMs: 3000 });
  try {
    // 配置校验就会走对时：三签请求全部通过
    const st = await svc.configure({ apiKey: MOCK_KEY, apiSecret: MOCK_SECRET });
    assert.equal(st.configured, true);
    assert.equal(skewed.timeCalls.length, 1);
    assert.ok(Math.abs(svc.clockOffset - 20_000) < 1500, `offset=${svc.clockOffset}`);
    const snap = await svc.snapshot('XAUUSDT');
    assert.equal(snap.positions.length, 1);
    // 300ms 缓存过期后再查：TTL 内不再请求 /fapi/v1/time
    await new Promise((r) => setTimeout(r, 350));
    const snap2 = await svc.snapshot('XAUUSDT');
    assert.equal(snap2.orders.length, 3);
    assert.equal(skewed.timeCalls.length, 1);
    // 本机时间仍差 20 秒，但签名时间戳已经按币安时间对齐
    assert.equal(svc.clockRetries, 0);
    assert.ok(svc.signedTimestamp() - Date.now() > 18_000);
  } finally {
    svc.stop(); process.env.BINANCE_BASE = prevBase; process.env.BINANCE_PRIVATE_CONFIG = prevCfg; await skewed.close();
  }
});

await check('本机时钟比币安快 20 秒（时间戳超前）：自动对时后快照成功', async () => {
  const skewed = await startMockBinance({ clockSkewMs: -20_000 });
  const prevBase = process.env.BINANCE_BASE; const prevCfg = process.env.BINANCE_PRIVATE_CONFIG;
  const tmpSkew = fs.mkdtempSync(path.join(os.tmpdir(), 'binp-skew2-'));
  process.env.BINANCE_BASE = skewed.url; process.env.BINANCE_PRIVATE_CONFIG = path.join(tmpSkew, 'binance-private.json');
  const svc = new BinancePrivateService({ userDataDir: tmpSkew, idleMs: 3000 });
  try {
    await svc.configure({ apiKey: MOCK_KEY, apiSecret: MOCK_SECRET });
    assert.ok(Math.abs(svc.clockOffset + 20_000) < 1500, `offset=${svc.clockOffset}`);
    const snap = await svc.snapshot('XAUUSDT');
    assert.equal(snap.positions.length, 1);
    assert.equal(snap.account.availableBalance, 5017.49);
  } finally {
    svc.stop(); process.env.BINANCE_BASE = prevBase; process.env.BINANCE_PRIVATE_CONFIG = prevCfg; await skewed.close();
  }
});

await check('运行中时钟突然被改偏：首次 -1021 后自动重新对时并重试成功', async () => {
  const skewed = await startMockBinance({ clockSkewMs: 20_000 });
  const prevBase = process.env.BINANCE_BASE; const prevCfg = process.env.BINANCE_PRIVATE_CONFIG;
  const tmpSkew = fs.mkdtempSync(path.join(os.tmpdir(), 'binp-skew3-'));
  process.env.BINANCE_BASE = skewed.url; process.env.BINANCE_PRIVATE_CONFIG = path.join(tmpSkew, 'binance-private.json');
  const svc = new BinancePrivateService({ userDataDir: tmpSkew, idleMs: 3000 });
  try {
    await svc.configure({ apiKey: MOCK_KEY, apiSecret: MOCK_SECRET });
    assert.equal(skewed.timeCalls.length, 1);
    // 运行中服务器时间基准突变（等价于本机时钟被改了 40 秒），TTL 内的旧偏移失效
    skewed.clock.skewMs = -20_000;
    const snap = await svc.snapshot('XAUUSDT');
    assert.equal(snap.positions.length, 1);
    assert.equal(snap.orders.length, 3);
    assert.equal(svc.clockRetries, 1, '应触发一次 -1021 重试');
    assert.equal(skewed.timeCalls.length, 2, '应强制重新对时一次');
    assert.ok(Math.abs(svc.clockOffset + 20_000) < 1500, `offset=${svc.clockOffset}`);
  } finally {
    svc.stop(); process.env.BINANCE_BASE = prevBase; process.env.BINANCE_PRIVATE_CONFIG = prevCfg; await skewed.close();
  }
});

await check('时间接口 500 且本机时钟准：退回本机时间继续查询，不因对时失败而卡死', async () => {
  const noTime = await startMockBinance({ clockSkewMs: 0 });
  const prevBase = process.env.BINANCE_BASE; const prevCfg = process.env.BINANCE_PRIVATE_CONFIG;
  const tmpNo = fs.mkdtempSync(path.join(os.tmpdir(), 'binp-notime-'));
  process.env.BINANCE_BASE = noTime.url; process.env.BINANCE_PRIVATE_CONFIG = path.join(tmpNo, 'binance-private.json');
  const svc = new BinancePrivateService({ userDataDir: tmpNo, idleMs: 3000 });
  try {
    await svc.configure({ apiKey: MOCK_KEY, apiSecret: MOCK_SECRET });
    assert.equal(noTime.timeCalls.length, 1);
    // 时间接口之后开始 500：TTL 过期后再查，对时失败但退回本机时间，查询仍然成功
    noTime.clock.failTime = true;
    svc.clockSyncedAt = 0;
    const snap = await svc.snapshot('XAUUSDT');
    assert.equal(snap.positions.length, 1);
    assert.equal(snap.orders.length, 3);
    assert.ok(noTime.timeCalls.length >= 2, '应尝试过对时');
  } finally {
    svc.stop(); process.env.BINANCE_BASE = prevBase; process.env.BINANCE_PRIVATE_CONFIG = prevCfg; await noTime.close();
  }
});

await check('时间接口 500 且本机时钟偏差 20 秒：对时失败后给出可读的服务器时间获取失败提示', async () => {
  const noTime = await startMockBinance({ clockSkewMs: 20_000 });
  const prevBase = process.env.BINANCE_BASE; const prevCfg = process.env.BINANCE_PRIVATE_CONFIG;
  const tmpNo = fs.mkdtempSync(path.join(os.tmpdir(), 'binp-notime2-'));
  process.env.BINANCE_BASE = noTime.url; process.env.BINANCE_PRIVATE_CONFIG = path.join(tmpNo, 'binance-private.json');
  const svc = new BinancePrivateService({ userDataDir: tmpNo, idleMs: 3000 });
  try {
    noTime.clock.failTime = true;
    await assert.rejects(() => svc.configure({ apiKey: MOCK_KEY, apiSecret: MOCK_SECRET }), (e) => /获取币安服务器时间失败/.test(e.message) && /HTTP 500/.test(e.message));
    assert.equal(svc.status().configured, false);
  } finally {
    svc.stop(); process.env.BINANCE_BASE = prevBase; process.env.BINANCE_PRIVATE_CONFIG = prevCfg; await noTime.close();
  }
});

await check('清除密钥：文件删除、状态回到未配置', () => {
  const s = service.clear();
  assert.equal(s.configured, false);
  assert.equal(fs.existsSync(configPath), false);
  assert.equal(service.worker, null);
});

service.stop();
await mock.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
