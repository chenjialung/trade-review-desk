/**
 * 实时看盘：切换品种加载很慢时（备用接口/MT5 慢），旧品种的画线不能被存到新品种名下 —— 端到端回归测试。
 * 运行：node scripts/test-live-drawing-switch-isolation.mjs
 *
 * 背景：2026-12-22 备用接口上线后，切品种可能要等 1~6 秒；期间图表库清理/换数据会触发 drawing 事件，
 * 旧代码用 activeId（已切成新品种）作为存储键，把旧品种的 2 条画线写进新品种名下，切过去就“自带画线”。
 * 修复：saveDrawingsNow 改用 chartOwnerId（图表里实际装载的品种，加载期间为空不写盘）。
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.REVIEW_DESK_URL || 'http://127.0.0.1:4173/';
const ART = path.resolve('artifacts'); fs.mkdirSync(ART, { recursive: true });
const results = [];
function check(name, ok, detail) { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`); }

const A = 'binance:BTCUSDT'; const B = 'binance:ETHUSDT';
const key = (id) => `trade-review-desk:live:drawings-v1:${id}`;
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
let delayB = 0;
await context.route('**/api/live/bars*', async (route) => {
  if (delayB > 0 && route.request().url().includes('symbol=ETHUSDT')) await new Promise((r) => setTimeout(r, delayB));
  await route.continue();
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
/** page.evaluate 只接受一个参数：把多个参数打包成数组传进去 */
const ev = (fn, ...args) => page.evaluate(fn, args);
const wait = (ms) => page.waitForTimeout(ms);
/** 只在该工具未激活时才点按钮（避免把已激活的工具点成关闭） */
async function ensureTool(name) {
  const active = await ev(() => document.querySelector('#live-overlay .live-tool-btn.active')?.dataset.liveTool || '');
  if (active !== name) { await page.click(`#live-overlay [data-live-tool="${name}"]`); await wait(150); }
  return ev(() => document.querySelector('#live-overlay .live-tool-btn.active')?.dataset.liveTool || '');
}

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(300); await page.click('#btn-live'); await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 20, null, { timeout: 30000 });
  await wait(500);

  // 切到 BTC
  await page.locator(`#live-list .live-row[data-row-id="${A}"] .live-row-main`).click();
  await page.waitForFunction((id) => window.__liveDesk.getState().activeId === id && window.__liveDesk.chart.getData().length > 100, A, { timeout: 30000 });
  await page.waitForFunction(() => (document.getElementById('live-conn')?.textContent || '').includes('实时'), null, { timeout: 12000 }).catch(() => undefined);
  await wait(600);
  const before = await ev(() => ({ activeId: window.__liveDesk.getState().activeId, drawings: window.__liveDesk.chart.getDrawings().length, conn: document.getElementById('live-conn')?.textContent || '' }));

  // 在 BTC 上画两条线
  const plot = await ev(() => { const r = document.querySelector('#live-overlay .tcw-chart-container')?.getBoundingClientRect() || document.querySelector('#live-chart-host')?.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const pt = (fx, fy) => [Math.round(plot.x + plot.w * fx), Math.round(plot.y + plot.h * fy)];
  await page.click('#live-overlay [data-live-tool="trendLine"]'); await wait(150);
  await page.mouse.click(...pt(0.30, 0.68)); await wait(220); await page.mouse.click(...pt(0.58, 0.36)); await wait(450);
  await page.click('#live-overlay [data-live-tool="horizontalLine"]'); await wait(150);
  await page.mouse.click(...pt(0.5, 0.48)); await wait(600);
  const drawn = await ev((k) => ({ drawings: window.__liveDesk.chart.getDrawings().map((d) => d.type), storedA: JSON.parse(localStorage.getItem(k) || '[]').length }), key(A));
  check('1_BTC 上画了趋势线 + 水平线并已保存', before.activeId === A && drawn.drawings.length === 2 && drawn.storedA === 2, { before, drawn });

  // 模拟切换加载很慢：ETH 的 K 线接口延迟 2.2 秒，然后点 ETH 行
  delayB = 2200;
  const t0 = Date.now();
  await page.locator(`#live-list .live-row[data-row-id="${B}"] .live-row-main`).click();
  await page.waitForFunction((id) => window.__liveDesk.getState().activeId === id, B, { timeout: 10000 });
  await wait(3600); // 等 ETH 的 K 线（被人为延迟 2.2 秒）真正加载完；也覆盖以前 300ms 防抖存盘的窗口
  const after = await ev(([kA, kB]) => ({
    activeId: window.__liveDesk.getState().activeId, header: document.getElementById('live-title')?.textContent,
    drawings: window.__liveDesk.chart.getDrawings().length,
    storedA: JSON.parse(localStorage.getItem(kA) || '[]').length,
    storedB: JSON.parse(localStorage.getItem(kB) || '[]').length,
  }), key(A), key(B));
  check('2_慢切换到 ETH 后：图上没有带入 BTC 的画线，ETH 名下没有存画线，BTC 的 2 条画线原样保留',
    after.activeId === B && after.drawings === 0 && after.storedB === 0 && after.storedA === 2,
    { elapsedMs: Date.now() - t0, after });
  delayB = 0;

  // 在 ETH 上画 1 条水平线（验证新画线存到 ETH 名下，不覆盖 BTC）
  const ethTool = await ensureTool('horizontalLine');
  await page.mouse.click(...pt(0.5, 0.55));
  // 保存是 300ms 防抖写盘；刚切换完图表可能还在渲染，等存储里真的出现 ETH 的 1 条画线再断言（最多 8 秒）
  await page.waitForFunction((kB) => JSON.parse(localStorage.getItem(kB) || '[]').length === 1, key(B), { timeout: 8000 });
  const ethDrawn = await ev(([kA, kB]) => ({ drawings: window.__liveDesk.chart.getDrawings().length, storedA: JSON.parse(localStorage.getItem(kA) || '[]').length, storedB: JSON.parse(localStorage.getItem(kB) || '[]').length, owner: window.__liveDesk.getState().chartDrawingsOwner, types: window.__liveDesk.chart.getDrawings().map((d) => d.type) }), key(A), key(B));
  check('3_在 ETH 新画 1 条线只写到 ETH 名下，BTC 仍是 2 条', ethTool === 'horizontalLine' && ethDrawn.drawings === 1 && ethDrawn.storedA === 2 && ethDrawn.storedB === 1, { ethTool, ...ethDrawn });

  // 切回 BTC：恢复自己的 2 条画线，ETH 保留 1 条
  await page.locator(`#live-list .live-row[data-row-id="${A}"] .live-row-main`).click();
  await page.waitForFunction((id) => window.__liveDesk.getState().activeId === id, A, { timeout: 10000 });
  await wait(1500);
  const back = await ev(([kA, kB]) => ({ activeId: window.__liveDesk.getState().activeId, drawings: window.__liveDesk.chart.getDrawings().map((d) => d.type), storedA: JSON.parse(localStorage.getItem(kA) || '[]').length, storedB: JSON.parse(localStorage.getItem(kB) || '[]').length }), key(A), key(B));
  check('4_切回 BTC：恢复自己的 2 条画线，ETH 名下的 1 条不受影响', back.activeId === A && back.drawings.length === 2 && back.drawings.includes('trendLine') && back.drawings.includes('horizontalLine') && back.storedA === 2 && back.storedB === 1, back);

  check('5_全程无页面异常/意外控制台错误', errors.filter((e) => !/Failed to load resource/.test(e)).length === 0, errors.slice(0, 4));
  await page.screenshot({ path: path.join(ART, 'live-drawing-switch-isolation.png') });
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
  try { await page.screenshot({ path: path.join(ART, 'live-drawing-switch-isolation-failed.png') }); } catch { /* ignore */ }
} finally { await browser.close(); }

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
