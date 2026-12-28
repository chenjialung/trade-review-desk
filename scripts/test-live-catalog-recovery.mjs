/**
 * 实时看盘：MT5 目录暂时取不到时，自选不被删、后台自动重试并合并回 MT5 品种 —— 端到端测试。
 * 运行：node scripts/test-live-catalog-recovery.mjs （默认 http://127.0.0.1:4173/）
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.REVIEW_DESK_URL || 'http://127.0.0.1:4173/';
const ART = path.resolve('artifacts');
fs.mkdirSync(ART, { recursive: true });
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`);
}

// 先取一次真实目录，作为夹具：把 MT5 部分暂时拿掉模拟"MT5 这次没返回"
const real = await (await fetch(BASE.replace(/\/$/, '') + '/api/live/catalog')).json();
const mt5 = (real.symbols || []).filter((s) => s.source === 'mt5');
const binance = (real.symbols || []).filter((s) => s.source === 'binance');
console.log(`fixture: mt5=${mt5.length} binance=${binance.length} realErrors=${JSON.stringify(real.errors || {})}`);

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
let catalogCalls = 0;
await context.route('**/api/live/catalog', async (route) => {
  catalogCalls += 1;
  if (catalogCalls === 1) {
    // 第一次：MT5 失败，只返回币安
    return route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ ok: true, symbols: binance, errors: { mt5: 'mt5 catalog 请求超时' }, generatedAt: Date.now() }) });
  }
  return route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ ok: true, symbols: [...mt5, ...binance], errors: {}, generatedAt: Date.now() }) });
});
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
const ev = (fn, arg) => page.evaluate(fn, arg);
const wait = (ms) => page.waitForTimeout(ms);
const snap = () => ev(() => ({
  state: window.__liveDesk.getState(),
  stored: JSON.parse(localStorage.getItem('trade-review-desk:live:pinned-v1') || 'null'),
  dom: [...document.querySelectorAll('#live-list .live-row')].map((r) => r.dataset.rowId),
  status: document.getElementById('live-source-status')?.textContent || '',
  allCount: document.getElementById('live-all-count')?.textContent || '',
  pinnedCount: document.getElementById('live-pinned-count')?.textContent || '',
}));

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(300);
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 20, null, { timeout: 30000 });
  await wait(600);
  const first = await snap();
  const mt5Stored = first.state.pinned.filter((id) => id.startsWith('mt5:'));
  check('1_第一次目录缺少 MT5：列表暂时只有币安，但自选里的 MT5 记录仍在', catalogCalls === 1 && first.dom.length > 0 && first.dom.every((id) => id.startsWith('binance:')), { status: first.status, rows: first.dom.length, catalogCalls });
  check('2_MT5 暂时缺失时不会把它名下的自选从本地删掉', mt5Stored.length >= 8 && first.stored.includes('mt5:XAUUSD') && first.stored.includes('mt5:US500'), { mt5PinnedKept: mt5Stored.length, storedTop: first.stored.slice(0, 5) });

  // 等后台自动重试（4 秒后第一次重试）
  await page.waitForFunction(() => [...document.querySelectorAll('#live-list .live-row')].some((r) => r.dataset.rowId === 'mt5:XAUUSD'), null, { timeout: 12000 });
  await wait(600);
  const recovered = await snap();
  check('3_后台自动重试后 MT5 品种自动回到自选列表（无需重开面板）', catalogCalls >= 2 && recovered.dom.includes('mt5:XAUUSD') && recovered.dom.includes('mt5:US500') && recovered.dom.some((id) => id.startsWith('binance:')) && recovered.status.includes('已载入 MT5 ' + mt5.length + ' 个') && !recovered.status.includes('MT5：'), { catalogCalls, rows: recovered.dom.length, status: recovered.status, pinnedCount: recovered.pinnedCount, allCount: recovered.allCount });
  check('4_恢复后本地自选仍完整保留全部 MT5 自选', recovered.stored.includes('mt5:XAUUSD') && recovered.stored.includes('mt5:US500') && recovered.state.pinned.filter((id) => id.startsWith('mt5:')).length === mt5Stored.length, { mt5Pinned: recovered.state.pinned.filter((id) => id.startsWith('mt5:')).length });

  // 点回 MT5 品种能正常打开
  await page.click('#live-list .live-row[data-row-id="mt5:XAUUSD"] [data-live-action="open"]');
  await page.waitForFunction(() => window.__liveDesk.getState().activeId === 'mt5:XAUUSD' && window.__liveDesk.chart.getData().length > 20, null, { timeout: 30000 });
  await page.waitForFunction(() => (document.getElementById('live-conn')?.textContent || '').includes('实时'), null, { timeout: 12000 }).catch(() => undefined);
  await wait(500);
  const opened = await ev(() => ({ activeId: window.__liveDesk.getState().activeId, count: window.__liveDesk.chart.getData().length, conn: document.getElementById('live-conn')?.textContent || '', price: document.getElementById('live-price')?.textContent || '' }));
  check('5_恢复后点击自选里的 MT5 品种可正常加载 K 线', opened.activeId === 'mt5:XAUUSD' && opened.count > 50 && opened.conn.includes('实时'), opened);

  // 旧版本已经把 MT5 自选从本地删掉的情况：本地只剩币安自选，重开后应自动补回默认 MT5 自选
  await ev(() => localStorage.setItem('trade-review-desk:live:pinned-v1', JSON.stringify(['binance:BTCUSDT', 'binance:ETHUSDT'])));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(300); await page.click('#btn-live'); await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 20, null, { timeout: 30000 });
  await wait(600);
  const healed = await snap();
  check('6_旧版本已丢失的 MT5 自选会自动补回（币安自选保留在后）', healed.state.pinned.includes('mt5:XAUUSD') && healed.state.pinned.includes('mt5:US500') && healed.state.pinned.includes('binance:BTCUSDT') && healed.state.pinned.indexOf('mt5:XAUUSD') < healed.state.pinned.indexOf('binance:BTCUSDT') && healed.dom.some((id) => id === 'mt5:XAUUSD'), { pinned: healed.state.pinned, rows: healed.dom.length });

  check('7_全程无页面异常/意外控制台错误', errors.filter((e) => !/Failed to load resource/.test(e)).length === 0, errors.slice(0, 4));
  await page.screenshot({ path: path.join(ART, 'live-catalog-recovery.png') });
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
  try { await page.screenshot({ path: path.join(ART, 'live-catalog-recovery-failed.png') }); } catch { /* ignore */ }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
