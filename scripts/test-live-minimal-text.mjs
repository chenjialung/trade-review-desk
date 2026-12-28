/**
 * 实时看盘界面「减字」端到端测试（2026-12-22 晚）。
 * 运行：node scripts/test-live-minimal-text.mjs   （默认 http://127.0.0.1:4173/）
 *
 * 需求：
 *   1) 左侧品牌区只留「实时看盘」四个字（不再显示「只读 · 不下单」「多品种 · 秒级刷新 · 画线本地保存」）
 *   2) 图表左上角只留「品种名字 + 涨幅%」：库自带的 OHLCV 长图例（品种·周期·来源 O/H/L/C 涨跌额 成交量）关闭，
 *      换成极简图例；不能和 EMA 指标行重叠；切换品种/实时报价时同步更新
 *   3) 图表底部的快捷键提示条整条移除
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
const errors = [];

async function openLive(context, label) {
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`[${label} pageerror] ` + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${label} console.error] ` + m.text()); });
  await page.goto(BASE + '?view=live', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart, null, { timeout: 40000 });
  await page.waitForTimeout(1500);
  return page;
}

const snapshot = (page) => page.evaluate(() => {
  const q = (s) => document.querySelector(s);
  const rect = (s) => { const e = q(s); if (!e) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), bottom: Math.round(r.bottom), right: Math.round(r.right) }; };
  const c = window.__liveDesk.chart;
  const overlay = q('#live-overlay');
  const overlayText = overlay?.innerText || '';
  return {
    theme: overlay?.dataset.theme,
    brandText: (q('#live-overlay .live-brand')?.innerText || '').trim(),
    brandSub: !!q('#live-overlay .live-brand-sub'),
    brandDesc: !!q('#live-overlay .live-side-desc'),
    hintEl: !!q('#live-hint'),
    overlayHasScrollHint: overlayText.includes('滚轮缩放'),
    overlayHasUndoHint: overlayText.includes('Ctrl+Z 撤销'),
    overlayHasDrawCountHint: overlayText.includes('本品种画线'),
    overlayHasReadOnlySub: overlayText.includes('只读 · 不下单'),
    overlayHasDesc: overlayText.includes('多品种 · 秒级刷新') || overlayText.includes('画线本地保存'),
    legendVisible: c.isLegendVisible(),
    legendBottom: c.getLegendBottom(),
    activeId: window.__liveDesk.getState().activeId,
    title: q('#live-title')?.textContent || '',
    bigChange: q('#live-change')?.textContent || '',
    bigChangeClass: q('#live-change')?.className || '',
    bigPrice: q('#live-price')?.textContent || '',
    mini: (() => { const el = q('#live-mini-legend'); if (!el) return null; const cs = getComputedStyle(el); return { text: el.innerText.replace(/\s+/g, ' ').trim(), sym: q('#live-mini-sym')?.textContent || '', chg: q('#live-mini-chg')?.textContent || '', chgClass: q('#live-mini-chg')?.className || '', color: q('#live-mini-chg') ? getComputedStyle(q('#live-mini-chg')).color : '', display: cs.display, visibility: cs.visibility, opacity: cs.opacity, pointerEvents: cs.pointerEvents, rect: rect('#live-mini-legend') }; })(),
    indLegend: { text: (q('#live-overlay .tcw-ind-legend')?.innerText || '').replace(/\s+/g, ' ').trim(), rect: rect('#live-overlay .tcw-ind-legend') },
    wrapRect: rect('#live-overlay .live-chart-wrap'),
    canvasCount: document.querySelectorAll('#live-chart-host canvas').length,
  };
});

/** 等当前品种的涨幅从「—」变成真实百分比（行情刚连上时可能先显示 —） */
async function waitForPct(page, timeout = 25000) {
  try {
    await page.waitForFunction(() => /^[+-]?\d+(\.\d+)?%$/.test((document.getElementById('live-change')?.textContent || '').trim()) && (document.getElementById('live-mini-chg')?.textContent || '').trim() === (document.getElementById('live-change')?.textContent || '').trim(), null, { timeout });
    return true;
  } catch { return false; }
}

try {
  /* ══════════════ 一、深色主题（默认） ══════════════ */
  const ctxDark = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await openLive(ctxDark, 'dark');

  let s = await snapshot(page);
  check('01_左侧品牌区只显示「实时看盘」四个字（无副标题/说明）', s.brandText === '实时看盘' && s.brandSub === false && s.brandDesc === false && s.overlayHasReadOnlySub === false && s.overlayHasDesc === false, { brandText: s.brandText, brandSub: s.brandSub, brandDesc: s.brandDesc });
  check('02_图表底部快捷键提示条已整条移除（DOM 不存在、界面无相关文字）', s.hintEl === false && s.overlayHasScrollHint === false && s.overlayHasUndoHint === false && s.overlayHasDrawCountHint === false, { hintEl: s.hintEl, scrollHint: s.overlayHasScrollHint, undoHint: s.overlayHasUndoHint, drawCountHint: s.overlayHasDrawCountHint });

  let gotPct = await waitForPct(page);
  if (!gotPct) {
    // 个别品种/时段没有涨跌幅时，切到币安 BTC 永续继续验证
    await page.locator('#live-overlay .live-row[data-row-id="binance:BTCUSDT"] .live-row-main').click();
    await page.waitForFunction(() => window.__liveDesk.getState().activeId === 'binance:BTCUSDT' && window.__liveDesk.chart.getData().length > 0, null, { timeout: 30000 });
    gotPct = await waitForPct(page);
  }
  s = await snapshot(page);
  check('03_库自带 OHLCV 长图例已关闭（无 O/H/L/C、成交量长行）', s.legendVisible === false && s.legendBottom === 0, { legendVisible: s.legendVisible, legendBottom: s.legendBottom });
  check('04_图表左上角极简图例可见：只有品种名字 + 涨幅%', !!s.mini && s.mini.display !== 'none' && s.mini.visibility === 'visible' && s.mini.sym === s.title && s.title.length > 0 && /^[+-]?\d+(\.\d+)?%$/.test(s.mini.chg) && s.mini.chg === s.bigChange && s.mini.text === `${s.title} ${s.bigChange}`, { title: s.title, mini: s.mini, bigChange: s.bigChange, bigPrice: s.bigPrice });
  const upOk = s.mini.chg.startsWith('+') && /up/.test(s.mini.chgClass);
  const downOk = s.mini.chg.startsWith('-') && /down/.test(s.mini.chgClass);
  const flatOk = /^0\.00%$/.test(s.mini.chg.replace('+', '')) && /flat/.test(s.mini.chgClass);
  check('05_涨幅颜色随涨跌方向（up 绿 / down 红 / 平盘灰）', upOk || downOk || flatOk, { chg: s.mini.chg, cls: s.mini.chgClass, color: s.mini.color });

  const insideWrap = s.mini && s.wrapRect && s.mini.rect.x >= s.wrapRect.x && s.mini.rect.y >= s.wrapRect.y && s.mini.rect.right <= s.wrapRect.right && s.mini.rect.bottom <= s.wrapRect.bottom;
  const topLeft = s.mini && s.wrapRect && (s.mini.rect.x - s.wrapRect.x) <= 20 && (s.mini.rect.y - s.wrapRect.y) <= 16;
  const noOverlap = s.mini && s.indLegend.rect && (s.mini.rect.bottom <= s.indLegend.rect.y) && s.indLegend.text.startsWith('EMA 20');
  check('06_极简图例位于图表左上角、在绘图区内，且不与 EMA 指标行重叠', !!insideWrap && !!topLeft && !!noOverlap, { mini: s.mini?.rect, indLegend: s.indLegend, wrap: s.wrapRect });
  check('07_极简图例不挡鼠标（pointer-events: none），图表画布正常存在', s.mini?.pointerEvents === 'none' && s.canvasCount > 0, { pointerEvents: s.mini?.pointerEvents, canvases: s.canvasCount });

  // 实时报价持续更新时，极简图例的涨幅与顶栏保持一致
  let consistent = true; let changed = false; const samples = [];
  const firstChg = s.mini.chg; const firstPrice = s.bigPrice;
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(700);
    const t = await snapshot(page);
    samples.push({ title: t.title, chg: t.mini?.chg, big: t.bigChange, price: t.bigPrice });
    if (!t.mini || t.mini.sym !== t.title || t.mini.chg !== t.bigChange) consistent = false;
    if (t.bigPrice !== firstPrice || t.mini.chg !== firstChg) changed = true;
  }
  check('08_实时报价刷新期间：极简图例涨幅/品种始终与顶栏一致（且报价确有变动）', consistent && changed, { firstChg, firstPrice, last: samples[samples.length - 1], consistent, changed });

  // 切换品种：从当前切到币安 BTC（若已是 BTC 则切回 BTC 以外的一个）
  const targetId = s.activeId === 'binance:BTCUSDT' ? 'binance:ETHUSDT' : 'binance:BTCUSDT';
  await page.locator(`#live-overlay .live-row[data-row-id="${targetId}"] .live-row-main`).click();
  await page.waitForFunction((id) => window.__liveDesk.getState().activeId === id && window.__liveDesk.chart.getData().length > 0, targetId, { timeout: 30000 });
  await page.waitForTimeout(600);
  const pctAfterSwitch = await waitForPct(page, 15000);
  s = await snapshot(page);
  const expectTitle = targetId === 'binance:BTCUSDT' ? 'BTC/USDT' : 'ETH/USDT';
  check('09_切换品种后极简图例立即更新为新品种名字与涨幅；长图例仍未出现', pctAfterSwitch && s.activeId === targetId && s.title === expectTitle && s.mini.sym === expectTitle && s.mini.chg === s.bigChange && /^[+-]?\d+(\.\d+)?%$/.test(s.mini.chg) && s.legendVisible === false, { activeId: s.activeId, title: s.title, mini: s.mini?.text, bigChange: s.bigChange });
  await page.screenshot({ path: path.join(ART, 'live-minimal-text-dark.png') });

  // 再次确认整个界面没有「只读 · 不下单」等已删文字（含侧栏标题、提示条）
  const bodyText = await page.evaluate(() => document.getElementById('live-overlay')?.innerText || '');
  check('10_整个实时看盘界面不再出现已删的三处说明文字', !bodyText.includes('只读 · 不下单') && !bodyText.includes('多品种 · 秒级刷新') && !bodyText.includes('滚轮缩放') && !bodyText.includes('Ctrl+Z 撤销 / Ctrl+Y 重做') && !bodyText.includes('画线本地保存'), {});

  /* ══════════════ 二、浅色主题（用户截图时为浅色） ══════════════ */
  const ctxLight = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const lp = await ctxLight.newPage();
  await lp.goto(BASE, { waitUntil: 'domcontentloaded' });
  await lp.evaluate(() => localStorage.setItem('trade-review-desk:ui:theme', 'light'));
  await lp.goto(BASE + '?view=live', { waitUntil: 'domcontentloaded' });
  await lp.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart, null, { timeout: 40000 });
  await lp.waitForTimeout(1500);
  let gotLightPct = await waitForPct(lp);
  if (!gotLightPct) {
    await lp.locator('#live-overlay .live-row[data-row-id="binance:BTCUSDT"] .live-row-main').click();
    await lp.waitForFunction(() => window.__liveDesk.getState().activeId === 'binance:BTCUSDT' && window.__liveDesk.chart.getData().length > 0, null, { timeout: 30000 });
    gotLightPct = await waitForPct(lp, 15000);
  }
  const ls = await snapshot(lp);
  const lightExpected = ls.mini?.chg.startsWith('-') ? 'rgb(217, 63, 75)' : (ls.mini?.chg.startsWith('+') ? 'rgb(15, 157, 122)' : 'rgb(120, 133, 154)');
  check('11_浅色主题下：品牌只留「实时看盘」、提示条不存在、长图例关闭', ls.theme === 'light' && ls.brandText === '实时看盘' && ls.brandSub === false && ls.brandDesc === false && ls.hintEl === false && ls.legendVisible === false, { theme: ls.theme, brand: ls.brandText, hint: ls.hintEl, legendVisible: ls.legendVisible });
  check('12_浅色主题下极简图例：品种名字 + 带方向的涨幅%，颜色为浅色主题涨跌色', gotLightPct && ls.mini.sym === ls.title && ls.mini.chg === ls.bigChange && /^[+-]?\d+(\.\d+)?%$/.test(ls.mini.chg) && ls.mini.color === lightExpected, { mini: ls.mini?.text, color: ls.mini?.color, expected: lightExpected, title: ls.title });
  check('13_浅色主题下极简图例与 EMA 指标行不重叠', ls.mini && ls.indLegend.rect && ls.mini.rect.bottom <= ls.indLegend.rect.y && ls.indLegend.text.startsWith('EMA 20'), { mini: ls.mini?.rect, indLegend: ls.indLegend.rect, indText: ls.indLegend.text });
  await lp.screenshot({ path: path.join(ART, 'live-minimal-text-light.png') });

  const realErrors = errors.filter((e) => !/favicon|ERR_ABORTED|Failed to load resource|net::ERR/i.test(e));
  check('14_深色/浅色两种主题全程无页面脚本异常', realErrors.length === 0, realErrors.slice(0, 5));
} catch (error) {
  check('TEST_CRASH', false, String(error && error.stack || error));
} finally {
  await browser.close();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed`);
  fs.writeFileSync(path.join(ART, 'test-live-minimal-text-result.json'), JSON.stringify({ at: new Date().toISOString(), passed, total: results.length, results }, null, 2));
  process.exit(passed === results.length ? 0 : 1);
}
