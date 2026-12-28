/**
 * 实时看盘前端：后端 catalog 标记 fallback.mt5='eastmoney' 时，界面正常显示 MT5 品种并在状态栏注明备用接口。
 * 运行：node scripts/test-live-eastmoney-ui.mjs
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.REVIEW_DESK_URL || 'http://127.0.0.1:4173/';
const ART = path.resolve('artifacts'); fs.mkdirSync(ART, { recursive: true });
const results = [];
function check(name, ok, detail) { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`); }

const real = await (await fetch(BASE.replace(/\/$/, '') + '/api/live/catalog')).json();
// 模拟后端 MT5 失败后的备用目录：25 个 mt5 品种（去掉 USDAED），provider=eastmoney，fallback 标记
const fallbackPayload = {
  ok: true, generatedAt: Date.now(), errors: {}, fallback: { mt5: 'eastmoney' },
  symbols: (real.symbols || []).filter((s) => !(s.source === 'mt5' && s.symbol === 'USDAED')).map((s) => (s.source === 'mt5' ? { ...s, provider: 'eastmoney' } : s)),
};
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
await context.route('**/api/live/catalog', (route) => route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(fallbackPayload) }));
const wait = (ms) => page.waitForTimeout(ms);
try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(300); await page.click('#btn-live'); await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 20, null, { timeout: 30000 });
  await wait(700);
  const s = await page.evaluate(() => ({
    status: document.getElementById('live-source-status')?.textContent || '',
    pinned: [...document.querySelectorAll('#live-list .live-pin-group[data-pin-group="focus"] .live-row')].map((r) => r.dataset.rowId),
    state: window.__liveDesk.getState(),
    conn: document.getElementById('live-conn')?.textContent || '',
    price: document.getElementById('live-price')?.textContent || '',
    count: window.__liveDesk.chart.getData().length,
  }));
  check('1_备用目录下界面正常：状态栏注明「MT5 品种走备用接口（东方财富）」、MT5 25 个、自选 18 个仍在',
    s.status.includes('已载入 MT5 25 个') && s.status.includes('MT5 品种走备用接口（东方财富）') && s.pinned.length === 18 && s.pinned.includes('mt5:XAUUSD') && s.pinned.includes('mt5:US500'),
    { status: s.status, pinned: s.pinned.length, conn: s.conn, price: s.price, count: s.count });
  check('2_当前激活品种（XAUUSD）K 线加载正常，无页面错误', s.count > 50 && s.price !== '—' && errors.filter((e) => !/Failed to load resource/.test(e)).length === 0, { count: s.count, price: s.price, conn: s.conn, errors: errors.slice(0, 3) });
  await page.screenshot({ path: path.join(ART, 'live-eastmoney-fallback-ui.png') });
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
  try { await page.screenshot({ path: path.join(ART, 'live-eastmoney-fallback-ui-failed.png') }); } catch { /* ignore */ }
} finally { await browser.close(); }
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
