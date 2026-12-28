/**
 * 实时看盘：US500 只保留美盘时段（纽约 09:30–16:00，自动夏令时）——端到端测试。
 * 运行：node scripts/test-live-us500-session.mjs  （默认 http://127.0.0.1:4173/，需要本机 MT5 登录运行）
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

const HOUR_MS = 3600 * 1000;
function nthSundayUtc(year, month, nth, hourUtc) {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const firstDow = first.getUTCDay();
  const day = 1 + ((7 - firstDow) % 7) + (nth - 1) * 7;
  return Date.UTC(year, month - 1, day, hourUtc);
}
function newYorkOffsetMs(utcMs) {
  const year = new Date(utcMs).getUTCFullYear();
  const dstStart = nthSundayUtc(year, 3, 2, 7);
  const dstEnd = nthSundayUtc(year, 11, 1, 6);
  return utcMs >= dstStart && utcMs < dstEnd ? -4 * HOUR_MS : -5 * HOUR_MS;
}
function isUsSessionTime(utcMs) {
  const local = new Date(utcMs + newYorkOffsetMs(utcMs));
  const dow = local.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  return minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}
function nyTimeText(utcMs) {
  const d = new Date(utcMs + newYorkOffsetMs(utcMs));
  return `${d.toISOString().slice(0, 10)} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} NY`;
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
const liveReqs = [];
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
page.on('request', (r) => { const u = r.url(); if (u.includes('/api/live/')) liveReqs.push({ u, at: Date.now() }); });
const ev = (fn, arg) => page.evaluate(fn, arg);
const wait = (ms) => page.waitForTimeout(ms);
const openLive = async () => {
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(300);
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 50, null, { timeout: 30000 });
  await wait(500);
};
const chartInfo = () => ev(() => ({
  activeId: window.__liveDesk.getState().activeId,
  tf: window.__liveDesk.getState().timeframe,
  count: window.__liveDesk.chart.getData().length,
  bars: window.__liveDesk.chart.getData().map((b) => ({ time: Number(b.time), open: Number(b.open), high: Number(b.high), low: Number(b.low), close: Number(b.close) })),
  badgeHidden: document.getElementById('live-session-tag')?.classList.contains('live-hidden'),
  badgeText: document.getElementById('live-session-tag')?.textContent || '',
  conn: document.getElementById('live-conn')?.textContent || '',
  price: document.getElementById('live-price')?.textContent || '',
}));
const sessionStats = (bars) => {
  const outside = bars.filter((b) => !isUsSessionTime(b.time));
  const gaps = bars.slice(1).map((b, i) => b.time - bars[i].time);
  return {
    n: bars.length, outside: outside.length,
    badExamples: outside.slice(0, 3).map((b) => nyTimeText(b.time)),
    first: bars.length ? nyTimeText(bars[0].time) : null, last: bars.length ? nyTimeText(bars[bars.length - 1].time) : null,
    maxGapHours: gaps.length ? +(Math.max(...gaps) / HOUR_MS).toFixed(2) : null,
    minGapMin: gaps.length ? +(Math.min(...gaps) / 60000).toFixed(1) : null,
  };
};

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await openLive();

  /* ───── 切到 MT5 US500 ───── */
  await page.fill('#live-search', 'US500'); await wait(350);
  await page.click('#live-list [data-live-action="open"][data-id="mt5:US500"]');
  await page.waitForFunction(() => window.__liveDesk?.getState().activeId === 'mt5:US500' && window.__liveDesk.chart.getData().length > 50, null, { timeout: 40000 });
  await wait(900);
  const us15 = await chartInfo();
  const s15 = sessionStats(us15.bars);
  check('1_US500 实时图加载成功且显示「仅美盘」标签', us15.activeId === 'mt5:US500' && us15.tf === '15m' && s15.n > 200 && us15.badgeHidden === false && us15.badgeText === '仅美盘', { tf: us15.tf, badge: us15.badgeText, badgeHidden: us15.badgeHidden, conn: us15.conn, price: us15.price, ...s15 });
  check('2_15m 所有 K 线都落在纽约 09:30–16:00（无周末/夜盘）', s15.outside === 0 && s15.maxGapHours !== null && s15.maxGapHours >= 12, s15);
  const reqBars = liveReqs.find((r) => r.u.includes('/api/live/bars') && r.u.includes('US500'));
  check('3_历史请求按 8000 根原始 K 线拉取再筛选', !!reqBars && reqBars.u.includes('limit=8000'), reqBars ? reqBars.u.split('/api/')[1] : null);

  /* ───── 1H ───── */
  await page.click('#live-overlay [data-live-tf="1h"]');
  await page.waitForFunction(() => window.__liveDesk.getState().timeframe === '1h' && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await wait(700);
  const us1h = await chartInfo(); const s1h = sessionStats(us1h.bars);
  check('4_切 1H 后仍只显示美盘 K 线', us1h.tf === '1h' && s1h.n > 200 && s1h.outside === 0, s1h);

  /* ───── 1m ───── */
  await page.click('#live-overlay [data-live-tf="1m"]');
  await page.waitForFunction(() => window.__liveDesk.getState().timeframe === '1m' && window.__liveDesk.chart.getData().length > 50, null, { timeout: 45000 });
  await wait(900);
  const us1m = await chartInfo(); const s1m = sessionStats(us1m.bars);
  check('5_切 1m 后仍只显示美盘 K 线，且非美盘时段也有足够历史（不只当前这一小段）', us1m.tf === '1m' && s1m.n > 100 && s1m.outside === 0 && (s1m.maxGapHours ?? 0) >= 12, s1m);

  /* ───── 实时更新（当前北京时间约 23 点 = 纽约上午，美股开盘中）───── */
  const before = await ev(() => { const d = window.__liveDesk.chart.getData(); const b = d[d.length - 1]; return { lastTime: Number(b.time), close: Number(b.close), high: Number(b.high), low: Number(b.low), price: document.getElementById('live-price')?.textContent || '' }; });
  const reqStart = liveReqs.length;
  await wait(4500);
  const after = await ev(() => { const d = window.__liveDesk.chart.getData(); const b = d[d.length - 1]; return { lastTime: Number(b.time), close: Number(b.close), high: Number(b.high), low: Number(b.low), price: document.getElementById('live-price')?.textContent || '', count: d.length, conn: document.getElementById('live-conn')?.textContent || '' }; });
  const lastReqs = liveReqs.slice(reqStart).filter((r) => r.u.includes('/api/live/last') && r.u.includes('US500')).length;
  const inSessionNow = isUsSessionTime(Date.now());
  const changed = before.close !== after.close || before.high !== after.high || before.low !== after.low || before.lastTime !== after.lastTime || before.price !== after.price;
  check('6_美盘时段内实时更新正常（非美盘不新增 K 线，但报价仍可更新）', lastReqs >= 4 && after.conn.includes('实时') && (!inSessionNow || (isUsSessionTime(after.lastTime) && changed)), { inSessionNow, lastReqs, before, after, changed });

  /* ───── 其他品种不受影响 ───── */
  await page.fill('#live-search', 'XAUUSD'); await wait(350);
  await page.click('#live-list [data-live-action="open"][data-id="mt5:XAUUSD"]');
  await page.waitForFunction(() => window.__liveDesk.getState().activeId === 'mt5:XAUUSD' && window.__liveDesk.chart.getData().length > 50, null, { timeout: 30000 });
  await wait(700);
  const gold = await chartInfo();
  const outsideGold = gold.bars.filter((b) => !isUsSessionTime(b.time)).length;
  check('7_切回 XAUUSD：不显示「仅美盘」标签，仍按原样显示全时段 K 线', gold.activeId === 'mt5:XAUUSD' && gold.badgeHidden === true && outsideGold > 0, { count: gold.count, outsideUsSession: outsideGold, badgeHidden: gold.badgeHidden });

  check('8_全程无页面异常/意外控制台错误', errors.length === 0, errors.slice(0, 5));
  await page.screenshot({ path: path.join(ART, 'live-us500-session.png') });
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
  try { await page.screenshot({ path: path.join(ART, 'live-us500-session-failed.png') }); } catch { /* ignore */ }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
