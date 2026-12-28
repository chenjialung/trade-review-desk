/**
 * 实时看盘：自选拖动排序 + 后台（document.hidden）时继续轮询 —— 端到端测试。
 * 运行：node scripts/test-watchlist-reorder-background.mjs  （默认 http://127.0.0.1:4173/）
 * 2026-12-22：自选排序由 ▲▼ 按钮改为按住左侧 ⋮⋮ 拖动（旧箭头已移除），本测试同步更新。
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

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
const liveReqs = [];
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
page.on('request', (r) => { const u = r.url(); if (u.includes('/api/live/last') || u.includes('/api/live/quotes') || u.includes('/api/binance/private/snapshot')) liveReqs.push({ u, at: Date.now() }); });
const ev = (fn, arg) => page.evaluate(fn, arg);
const wait = (ms) => page.waitForTimeout(ms);
const openLive = async () => {
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(300);
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await wait(700);
};
const snapshotOrder = () => ev(() => ({
  state: window.__liveDesk.getState().pinned.slice(),
  stored: JSON.parse(localStorage.getItem('trade-review-desk:live:pinned-v1') || 'null'),
  dom: [...document.querySelectorAll('#live-overlay #live-list .live-row')].map((r) => r.dataset.rowId),
  moves: document.querySelectorAll('#live-overlay #live-list .live-move').length,
  handles: document.querySelectorAll('#live-overlay #live-list .live-drag-handle').length,
}));

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await openLive();

  /* ───── 自选拖动排序（2026-12-22 起 ▲▼ 已换成 ⋮⋮ 拖动）───── */
  const s0 = await snapshotOrder();
  check('1_自选页签每行左侧有 ⋮⋮ 拖动柄，旧 ▲▼ 按钮已移除', s0.dom.length >= 10 && s0.handles === s0.dom.length && s0.moves === 0, { rows: s0.dom.length, handles: s0.handles, moves: s0.moves });

  const firstId = s0.dom[0]; const secondId = s0.dom[1];
  // 把第二行拖到第一行上半区（放到第一行之前）
  const dragSecondBeforeFirst = async () => {
    const handle = page.locator(`#live-list .live-row[data-row-id="${secondId}"] .live-drag-handle`);
    await handle.scrollIntoViewIfNeeded(); await wait(120);
    const hb = await handle.boundingBox();
    const target = page.locator(`#live-list .live-row[data-row-id="${firstId}"]`);
    const tb = await target.boundingBox();
    const sx = hb.x + hb.width / 2; const sy = hb.y + hb.height / 2;
    const tx = tb.x + tb.width * 0.45; const ty = tb.y + 5;
    await page.mouse.move(sx, sy); await page.mouse.down(); await wait(70);
    for (let i = 1; i <= 12; i++) { await page.mouse.move(sx + (tx - sx) * i / 12, sy + (ty - sy) * i / 12); await wait(18); }
    await wait(120); await page.mouse.up(); await wait(320);
  };
  await dragSecondBeforeFirst();
  const s1 = await snapshotOrder();
  check('2_拖动第二行到第一行之前：DOM、内存状态与 localStorage 同步', s1.dom[0] === secondId && s1.dom[1] === firstId && s1.state[0] === secondId && s1.state[1] === firstId && JSON.stringify(s1.stored) === JSON.stringify(s1.state), { top3: s1.dom.slice(0, 3), storedTop3: s1.stored.slice(0, 3) });

  // 切到「全部品种」/搜索时不显示拖动柄
  await page.click('#live-tab-all'); await wait(350);
  const allMoves = await ev(() => document.querySelectorAll('#live-list .live-move, #live-list .live-drag-handle').length);
  await page.fill('#live-search', 'EURUSD'); await wait(350);
  const searchMoves = await ev(() => document.querySelectorAll('#live-list .live-move, #live-list .live-drag-handle').length);
  const searchRows = await ev(() => [...document.querySelectorAll('#live-list .live-row')].length);
  check('3_全部品种与搜索结果里不显示拖动柄/排序箭头', allMoves === 0 && searchMoves === 0 && searchRows >= 1, { allMoves, searchMoves, searchRows });
  await page.click('#live-search-clear'); await page.click('#live-tab-pinned'); await wait(350);

  // 刷新重开保留顺序
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openLive();
  const s5 = await snapshotOrder();
  check('4_刷新并重开实时看盘后拖动后的自选顺序仍保留', JSON.stringify(s5.state) === JSON.stringify(s1.state) && JSON.stringify(s5.dom) === JSON.stringify(s1.dom), { top3: s5.dom.slice(0, 3), storedTop3: s5.stored.slice(0, 3) });

  /* ───── 后台继续轮询：把页面标记为 hidden 后行情请求仍持续 ───── */
  // 记录正常状态下 2 秒的请求数
  await page.bringToFront();
  const n0 = liveReqs.length; await wait(2200); const visibleCount = liveReqs.length - n0;
  // 把 document.hidden / visibilityState 改成 hidden，并派发 visibilitychange（模拟最小化/被遮挡时页面认为自己在后台）
  await ev(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await wait(500);
  const n1 = liveReqs.length;
  await wait(3200);
  const hiddenReqs = liveReqs.slice(n1);
  const hiddenLast = hiddenReqs.filter((r) => r.u.includes('/api/live/last')).length;
  const hiddenQuotes = hiddenReqs.filter((r) => r.u.includes('/api/live/quotes')).length;
  const feedWhileHidden = await ev(() => ({ conn: document.getElementById('live-conn')?.textContent || '', feeds: window.__liveDesk.getState() }));
  check('5_document.hidden 为真时仍持续轮询 K 线与自选报价（约 3.2 秒）', hiddenLast >= 4 && hiddenQuotes >= 2 && /实时|重连/.test(feedWhileHidden.conn) && visibleCount >= 3, { visibleCount, hiddenLast, hiddenQuotes, conn: feedWhileHidden.conn });
  // 恢复可见 → focus/visibilitychange 立刻补一次报价
  await ev(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await wait(600);
  const afterShow = await ev(() => ({ conn: document.getElementById('live-conn')?.textContent || '', price: document.getElementById('live-price')?.textContent || '' }));
  check('6_恢复可见后状态为实时/已连接且价格正常', /实时|重连/.test(afterShow.conn) && afterShow.conn.includes('实时') && afterShow.price !== '—', afterShow);

  const workerCount = await ev(() => fetch('/api/binance/private/status').then((r) => r.ok).catch(() => false));
  check('7_全程无页面异常/控制台错误', errors.length === 0 && workerCount === true, { errors: errors.slice(0, 4), workerCount });
  await page.screenshot({ path: path.join(ART, 'watchlist-reorder-background.png') });
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
  try { await page.screenshot({ path: path.join(ART, 'watchlist-reorder-failed.png') }); } catch { /* ignore */ }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
