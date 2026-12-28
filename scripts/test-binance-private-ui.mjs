/**
 * 币安实盘只读层 —— 前端端到端测试（Playwright，拦截 /api/binance/private/* 返回固定夹具）。
 * 运行：node scripts/test-binance-private-ui.mjs   （默认 REVIEW_DESK_URL=http://127.0.0.1:4173/）
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.REVIEW_DESK_URL || 'http://127.0.0.1:4173/';
const ART = path.resolve('artifacts');
fs.mkdirSync(ART, { recursive: true });
const MOCK_KEY = 'testKey_0123456789abcdef';
const MOCK_SECRET = 'testSecret_0123456789abcdefghijklmnopqrstuvwxyz';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`);
}

function fixtureSnapshot(symbol) {
  const now = Date.now();
  const base = { ok: true, symbol, skippedCount: 0, skipped: [], warnings: [], updatedAt: now };
  const account = { totalWalletBalance: 5200.5, totalUnrealizedProfit: 5.1, totalMarginBalance: 5205.6, totalInitialMargin: 183.01, totalMaintMargin: 9.15, availableBalance: 5017.49 };
  if (symbol !== 'XAUUSDT') return { ...base, positions: [], orders: [], account };
  const meta = { exchange: 'binance', exchangeSymbol: 'XAUUSDT', positionSide: 'BOTH', leverage: 10, marginType: 'ISOLATED', liquidationPrice: 3401.5, breakEvenPrice: 3650.85, initialMargin: 183.01, isolatedWallet: 183.01, notional: 1830.2, unrealizedPnl: 5.1, roe: (5.1 / 183.01) * 100, updateTime: now, digits: 2 };
  return {
    ...base,
    skippedCount: 1,
    skipped: [{ orderId: 9004, type: 'TRAILING_STOP_MARKET', reason: 'unsupported-type' }],
    account,
    positions: [{ id: 'binance:XAUUSDT:BOTH', symbol: 'binance:XAUUSDT', side: 'buy', entryPrice: 3650.2, quantity: 0.5, markPrice: 3660.4, meta }],
    orders: [
      { id: 'binance-order:9001', symbol: 'binance:XAUUSDT', side: 'sell', type: 'limit', price: 3680, quantity: 0.2, label: 'TP', draggable: false, meta: { exchange: 'binance', exchangeSymbol: 'XAUUSDT', orderId: 9001, origType: 'LIMIT', reduceOnly: true, digits: 2 } },
      { id: 'binance-order:9002', symbol: 'binance:XAUUSDT', side: 'sell', type: 'stop', price: 3620, quantity: 0.5, label: 'SL', draggable: false, meta: { exchange: 'binance', exchangeSymbol: 'XAUUSDT', orderId: 9002, origType: 'STOP_MARKET', reduceOnly: true, closePosition: true, digits: 2 } },
      { id: 'binance-order:9003', symbol: 'binance:XAUUSDT', side: 'buy', type: 'limit', price: 3600, quantity: 0.1, label: 'LIMIT', draggable: false, meta: { exchange: 'binance', exchangeSymbol: 'XAUUSDT', orderId: 9003, origType: 'LIMIT', reduceOnly: false, digits: 2 } },
    ],
  };
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const mock = { configured: false, apiKeyMasked: '', failSnapshot: false, snapshotTimes: [], configCalls: [] };

await context.route('**/api/binance/private/**', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const json = (status, body) => route.fulfill({ status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) });
  const p = url.pathname;
  if (p.endsWith('/status')) return json(200, { ok: true, configured: mock.configured, apiKey: mock.apiKeyMasked, readOnly: true });
  if (p.endsWith('/config')) {
    let body = {}; try { body = request.postDataJSON() || {}; } catch { /* ignore */ }
    mock.configCalls.push({ key: body.apiKey, hasSecret: !!body.apiSecret });
    if (body.apiKey === MOCK_KEY && body.apiSecret === MOCK_SECRET) {
      mock.configured = true; mock.apiKeyMasked = 'testKe…cdef';
      return json(200, { ok: true, configured: true, apiKey: mock.apiKeyMasked, readOnly: true });
    }
    return json(401, { ok: false, error: '密钥校验未通过：请确认 API Key / Secret 正确，且该 Key 已开通合约读取权限、本机 IP 在白名单内' });
  }
  if (p.endsWith('/clear')) { mock.configured = false; mock.apiKeyMasked = ''; return json(200, { ok: true, configured: false, apiKey: '', readOnly: true }); }
  if (p.endsWith('/snapshot')) {
    mock.snapshotTimes.push(Date.now());
    if (!mock.configured) return json(400, { ok: false, error: '尚未配置币安实盘 API Key' });
    if (mock.failSnapshot) return json(502, { ok: false, error: '币安服务暂时不可用（HTTP 500）' });
    return json(200, fixtureSnapshot(String(url.searchParams.get('symbol') || '').toUpperCase()));
  }
  return json(404, { ok: false, error: 'mock: not found' });
});

const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  const text = m.text();
  // 测试里故意触发的错误密钥（401）与上游失败（502）会让浏览器记录资源加载失败，这是预期行为
  if (/Failed to load resource.*(401|502)/.test(text)) return;
  errors.push('[console.error] ' + text);
});
const ev = (fn, arg) => page.evaluate(fn, arg);
const wait = (ms) => page.waitForTimeout(ms);
const overlayState = () => ev(() => {
  const chart = window.__liveDesk?.chart;
  const btn = document.getElementById('live-private-btn');
  const card = document.getElementById('live-private-card');
  const panel = document.getElementById('live-private-panel');
  return {
    activeId: window.__liveDesk?.getState().activeId,
    privateState: window.__liveDesk?.privateState,
    privateError: window.__liveDesk?.privateError,
    btnLabel: document.getElementById('live-private-btn-label')?.textContent,
    btnClass: btn?.className,
    cardHidden: card?.classList.contains('live-hidden'),
    cardText: card?.textContent || '',
    panelHidden: panel?.classList.contains('live-hidden'),
    positions: chart ? chart.getPositions().map((p) => ({ id: p.id, symbol: p.symbol, side: p.side, entryPrice: p.entryPrice, quantity: p.quantity, stopLoss: p.stopLoss, takeProfit: p.takeProfit })) : null,
    orders: chart ? chart.getOrders().map((o) => ({ id: o.id, symbol: o.symbol, side: o.side, type: o.type, price: o.price, quantity: o.quantity, label: o.label, draggable: o.draggable })) : null,
    locked: chart ? chart.isTradingLocked() : null,
    account: chart ? chart.getAccount() : 'no-chart',
    adapter: chart ? chart.getExecutionAdapter() : 'no-chart',
  };
});

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(400);
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 50, null, { timeout: 30000 });
  await wait(900);

  const init = await overlayState();
  check('1_实盘按钮存在且初始未配置', init.btnLabel === '币安实盘' && / off\b/.test(init.btnClass || '') && init.cardHidden === true, { btnLabel: init.btnLabel, btnClass: init.btnClass });
  check('2_原生交易层已开启但只读锁定、无账户与执行适配器', init.locked === true && init.account === null && init.adapter === null, { locked: init.locked, account: init.account, adapter: init.adapter });
  check('3_初始图上没有实盘线', init.positions.length === 0 && init.orders.length === 0, { positions: init.positions, orders: init.orders });

  // 打开设置面板：未配置 → 表单
  await page.click('#live-private-btn');
  await wait(250);
  const panel0 = await ev(() => ({ hidden: document.getElementById('live-private-panel')?.classList.contains('live-hidden'), hasForm: !!document.getElementById('live-private-form'), tip: document.querySelector('#live-private-panel .lvp-tip')?.textContent || '' }));
  check('4_点击按钮打开设置面板并显示密钥表单', panel0.hidden === false && panel0.hasForm === true && panel0.tip.includes('Enable Futures'), panel0);

  // 错误密钥 → 报错、不保存
  await page.fill('#live-private-key', MOCK_KEY);
  await page.fill('#live-private-secret', 'wrong-secret-0123456789');
  await page.click('#live-private-form button[type="submit"]');
  await page.waitForFunction(() => (document.querySelector('#live-private-form-error')?.textContent || '').length > 0, null, { timeout: 5000 });
  const badSave = await ev(() => ({ err: document.querySelector('#live-private-form-error')?.textContent || '', btn: document.getElementById('live-private-btn-label')?.textContent, cls: document.getElementById('live-private-btn')?.className, formStill: !!document.getElementById('live-private-form'), secretValue: document.getElementById('live-private-secret')?.value }));
  check('5_错误密钥被拒绝并显示原因，表单保留', badSave.err.includes('密钥校验未通过') && badSave.btn === '币安实盘' && badSave.formStill === true && mock.configured === false, { err: badSave.err, btn: badSave.btn, secretInDom: badSave.secretValue.length > 0 });

  // 正确密钥 → 校验通过
  await page.fill('#live-private-secret', MOCK_SECRET);
  await page.click('#live-private-form button[type="submit"]');
  await page.waitForFunction(() => window.__liveDesk?.privateState && document.querySelector('#live-private-status-text'), null, { timeout: 5000 });
  await wait(350);
  const saved = await ev(() => ({ statusText: document.getElementById('live-private-status-text')?.textContent || '', meta: document.querySelector('#live-private-panel .lvp-meta')?.textContent || '', toggle: !!document.getElementById('live-private-overlay-toggle'), hasForm: !!document.getElementById('live-private-form'), body: document.querySelector('#live-private-panel .lvp-note')?.textContent || '' }));
  check('6_正确密钥保存成功：显示已配置状态、打码 Key、开关与只读说明', mock.configured === true && saved.hasForm === false && saved.toggle === true && saved.meta.includes('testKe…cdef') && saved.meta.includes('已打码') && saved.statusText.includes('MT5') && saved.body.includes('只读'), saved);
  check('7_页面任何地方都不出现明文 Secret / Key', await ev(({ secret, key }) => !document.documentElement.innerHTML.includes(secret) && !JSON.stringify(Object.entries(localStorage)).includes(secret) && !JSON.stringify(Object.entries(localStorage)).includes(key), { secret: MOCK_SECRET, key: MOCK_KEY }), true);

  // 切到币安黄金永续
  await page.fill('#live-search', 'XAUUSDT');
  await wait(350);
  await page.click('#live-list [data-live-action="open"][data-id="binance:XAUUSDT"]');
  await page.waitForFunction(() => window.__liveDesk?.getState().activeId === 'binance:XAUUSDT' && window.__liveDesk?.privateState === 'live', null, { timeout: 20000 });
  await wait(300);
  const live = await overlayState();
  check('8_切到 binance:XAUUSDT 后实盘状态 live、按钮变绿', live.activeId === 'binance:XAUUSDT' && live.privateState === 'live' && live.btnLabel === '实盘 · 只读' && / live\b/.test(live.btnClass || ''), { activeId: live.activeId, state: live.privateState, btnLabel: live.btnLabel });
  check('9_持仓线：开仓价/数量/方向/杠杆来自快照', live.positions.length === 1 && live.positions[0].id === 'binance:XAUUSDT:BOTH' && live.positions[0].symbol === 'binance:XAUUSDT' && live.positions[0].side === 'buy' && live.positions[0].entryPrice === 3650.2 && live.positions[0].quantity === 0.5, live.positions);
  check('10_挂单线：止盈限价 / 止损市价 / 入场限价三条且都不可拖动', live.orders.length === 3 && live.orders.every((o) => o.symbol === 'binance:XAUUSDT' && o.draggable === false) && live.orders.find((o) => o.id === 'binance-order:9001')?.label === 'TP' && live.orders.find((o) => o.id === 'binance-order:9002')?.label === 'SL' && live.orders.find((o) => o.id === 'binance-order:9003')?.price === 3600, live.orders);
  check('11_实盘信息条显示持仓/强平/挂单/账户', live.cardHidden === false && ['多', 'XAUUSDT 0.5', '开仓 3,650.20', '标记 3,660.40', '浮盈 +5.10', '强平 3,401.50', '逐仓 10x', '挂单 3 笔', '另有 1 笔', '可用 5,017.49'].every((s) => live.cardText.includes(s)), { cardText: live.cardText });
  await page.screenshot({ path: path.join(ART, 'binance-private-live.png') });

  // 1 秒轮询
  await wait(2300);
  const times = mock.snapshotTimes.slice();
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  check('12_实盘快照按约 1 秒轮询', times.length >= 3 && gaps.slice(-2).every((g) => g >= 750 && g <= 1500), { count: times.length, gaps });

  // 上游失败 → stale：保留上次线并提示
  mock.failSnapshot = true;
  await page.waitForFunction(() => window.__liveDesk?.privateState === 'stale', null, { timeout: 5000 });
  const stale = await overlayState();
  check('13_查询失败时保留上次快照并标记异常（stale）', stale.privateState === 'stale' && stale.positions.length === 1 && stale.orders.length === 3 && stale.btnLabel === '实盘异常' && stale.cardText.includes('上次快照'), { state: stale.privateState, btn: stale.btnLabel, hasWarn: stale.cardText.includes('上次快照'), err: stale.privateError });
  mock.failSnapshot = false;
  await page.waitForFunction(() => window.__liveDesk?.privateState === 'live', null, { timeout: 5000 });
  const recovered = await overlayState();
  check('14_上游恢复后自动回到 live 并清除提示', recovered.privateState === 'live' && !recovered.cardText.includes('上次快照') && recovered.btnLabel === '实盘 · 只读', { state: recovered.privateState, btn: recovered.btnLabel });

  // 叠加层开关
  await page.click('#live-private-btn'); await wait(250);
  await page.uncheck('#live-private-overlay-toggle'); await wait(350);
  const off = await overlayState();
  check('15_关闭叠加层：图上实盘线清空、按钮显示已隐藏、记忆到 localStorage', off.privateState === 'off' && off.positions.length === 0 && off.orders.length === 0 && off.btnLabel === '实盘已隐藏' && await ev(() => localStorage.getItem('trade-review-desk:live:private-overlay-v1')) === '0', { state: off.privateState, btn: off.btnLabel, pos: off.positions.length, ord: off.orders.length });
  await page.check('#live-private-overlay-toggle'); await wait(500);
  const on = await overlayState();
  check('16_重新打开叠加层：恢复持仓线与挂单线', on.privateState === 'live' && on.positions.length === 1 && on.orders.length === 3 && on.btnLabel === '实盘 · 只读', { state: on.privateState, pos: on.positions.length, ord: on.orders.length });

  // 切到 MT5 品种：不串画
  await page.fill('#live-search', 'EURUSD'); await wait(350);
  await page.click('#live-list [data-live-action="open"][data-id="mt5:EURUSD"]');
  await page.waitForFunction(() => window.__liveDesk?.getState().activeId === 'mt5:EURUSD', null, { timeout: 20000 });
  await wait(700);
  const onMt5 = await overlayState();
  check('17_切到 MT5 品种后实盘线清空、信息条隐藏、不串画', onMt5.positions.length === 0 && onMt5.orders.length === 0 && onMt5.cardHidden === true && onMt5.privateState === 'idle', { state: onMt5.privateState, pos: onMt5.positions.length, ord: onMt5.orders.length, cardHidden: onMt5.cardHidden });

  // 切到币安其他品种（无持仓/挂单）：信息条隐藏但状态 live
  await page.fill('#live-search', 'BTCUSDT'); await wait(350);
  await page.click('#live-list [data-live-action="open"][data-id="binance:BTCUSDT"]');
  await page.waitForFunction(() => window.__liveDesk?.getState().activeId === 'binance:BTCUSDT' && window.__liveDesk?.privateState === 'live', null, { timeout: 20000 });
  await wait(300);
  const btc = await overlayState();
  check('18_币安其他品种空仓：不显示线也不显示空信息条', btc.positions.length === 0 && btc.orders.length === 0 && btc.cardHidden === true && btc.privateState === 'live', { state: btc.privateState, cardHidden: btc.cardHidden });

  // 切回黄金，然后刷新页面验证自动恢复（免再次设置）
  await page.fill('#live-search', 'XAUUSDT'); await wait(350);
  await page.click('#live-list [data-live-action="open"][data-id="binance:XAUUSDT"]');
  await page.waitForFunction(() => window.__liveDesk?.getState().activeId === 'binance:XAUUSDT' && window.__liveDesk?.privateState === 'live', null, { timeout: 20000 });
  await wait(300);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(300);
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk?.getState().activeId === 'binance:XAUUSDT' && window.__liveDesk?.privateState === 'live' && window.__liveDesk.chart.getPositions().length === 1, null, { timeout: 30000 });
  const reloaded = await overlayState();
  check('19_刷新并重新打开实时看盘后自动恢复实盘线与配置（无需重填密钥）', reloaded.privateState === 'live' && reloaded.positions.length === 1 && reloaded.orders.length === 3 && reloaded.btnLabel === '实盘 · 只读', { state: reloaded.privateState, pos: reloaded.positions.length, ord: reloaded.orders.length, btn: reloaded.btnLabel });

  // 清除密钥
  await page.click('#live-private-btn'); await wait(250);
  await page.click('[data-private-action="clear"]');
  await page.waitForFunction(() => window.__liveDesk?.privateState === 'off' && document.getElementById('live-private-form'), null, { timeout: 5000 });
  await wait(250);
  const cleared = await overlayState();
  const clearedDom = await ev(() => ({ hasForm: !!document.getElementById('live-private-form'), inputVal: document.getElementById('live-private-key')?.value ?? null }));
  check('20_断开并清除：回到未配置表单、图上实盘线清空、按钮恢复', cleared.positions.length === 0 && cleared.orders.length === 0 && cleared.btnLabel === '币安实盘' && mock.configured === false && clearedDom.hasForm === true && clearedDom.inputVal === '', { btn: cleared.btnLabel, pos: cleared.positions.length, ord: cleared.orders.length, form: clearedDom.hasForm });

  check('21_全程无页面异常/控制台错误', errors.length === 0, errors.slice(0, 5));
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
  try { await page.screenshot({ path: path.join(ART, 'binance-private-failed.png') }); } catch { /* ignore */ }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
