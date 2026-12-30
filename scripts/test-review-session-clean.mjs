/**
 * 复盘画布纯白 + 时段标注口径回归：
 * 1) 复盘不再启用图表库的「非交易时段压暗」底色（旧灰色竖带来源）；
 * 2) 「美盘」按美股常规时段纽约 09:30–16:00 标注：
 *    冬令时北京 22:30–次日 05:00，夏令时北京 21:30–次日 04:00；
 * 3) 图表实际绘制出的开盘标签是「美盘 22:30」，不再是 21:00。
 *
 * 运行：node scripts/test-review-session-clean.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { wallToUtc } from '@tradecanvas/chart';
import { SESSIONS } from '../src/session-indicator.ts';

const BASE = process.env.REVIEW_DESK_URL || 'http://127.0.0.1:4173/';
const ART = path.resolve('artifacts');
fs.mkdirSync(ART, { recursive: true });
const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
    console.log(`PASS  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`);
  } catch (error) {
    results.push({ name, ok: false, detail: String(error?.message || error) });
    console.log(`FAIL  ${name}  ${String(error?.message || error)}`);
  }
}

/* ── 纯时间口径断言 ── */
const HOUR = 3600_000;
const ny = SESSIONS.find((s) => s.id === 'newyork');
const beijing = (utcMs) => new Date(utcMs + 8 * HOUR).toISOString().slice(0, 16).replace('T', ' ');
function nySessionOn(dateUtc, offsetHours = 0) {
  // dateUtc: 该纽约日历日的日期（UTC 零点写下墙钟日期）
  const dayWall = Date.parse(`${dateUtc}T00:00:00Z`);
  const start = wallToUtc(dayWall + ny.startHour * HOUR, ny.zone);
  const end = wallToUtc(dayWall + ny.endHour * HOUR, ny.zone);
  return { start: beijing(start), end: beijing(end), hours: (end - start) / HOUR, offsetHours };
}

await check('01_美盘定义＝纽约 09:30–16:00（美股常规时段）', () => {
  assert.equal(ny.zone, 'America/New_York');
  assert.equal(ny.startHour, 9.5);
  assert.equal(ny.endHour, 16);
  return { zone: ny.zone, startHour: ny.startHour, endHour: ny.endHour };
});
await check('02_冬令时美盘＝北京 22:30 → 次日 05:00（6.5 小时）', () => {
  const s = nySessionOn('2026-12-16');
  assert.equal(s.start, '2026-12-16 22:30');
  assert.equal(s.end, '2026-12-17 05:00');
  assert.equal(s.hours, 6.5);
  return { start: s.start, end: s.end, hours: s.hours };
});
await check('03_夏令时美盘自动提前一小时＝北京 21:30 → 次日 04:00（6.5 小时）', () => {
  const s = nySessionOn('2026-07-15');
  assert.equal(s.start, '2026-07-15 21:30');
  assert.equal(s.end, '2026-07-16 04:00');
  assert.equal(s.hours, 6.5);
  return { start: s.start, end: s.end, hours: s.hours };
});
await check('04_冬令时切换日前后仍按纽约当地 09:30 开盘（11/1 已回到冬令时）', () => {
  const before = nySessionOn('2026-10-30'); // 夏令时最后一个周五
  const after = nySessionOn('2026-11-02');  // 冬令时
  assert.equal(before.start, '2026-10-30 21:30');
  assert.equal(after.start, '2026-11-02 22:30');
  return { before: before.start, after: after.start };
});

/* ── 浏览器端到端 ── */
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors = [];
try {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  await ctx.addInitScript(() => {
    try {
      localStorage.setItem('trade-review-desk:ui:theme', 'light');
      localStorage.setItem('trade-review-desk:live:ui:monochrome-v1', '0');
      localStorage.setItem('trade-review-desk:ui:session-marks', '1');
    } catch { /* ignore */ }
    // 记录图表指标画出的时段文字，用于确认实际渲染值（不改变任何绘制）。
    window.__sessionTextSeen = [];
    const record = (text) => {
      if (typeof text === 'string' && /盘 \d\d:\d\d/.test(text)) window.__sessionTextSeen.push(text);
    };
    const proto = window.CanvasRenderingContext2D?.prototype;
    if (proto) {
      const orig = proto.fillText;
      proto.fillText = function (text, ...rest) { record(text); return orig.call(this, text, ...rest); };
    }
    if (typeof OffscreenCanvasRenderingContext2D !== 'undefined') {
      const p2 = OffscreenCanvasRenderingContext2D.prototype;
      const o2 = p2.fillText;
      p2.fillText = function (text, ...rest) { record(text); return o2.call(this, text, ...rest); };
    }
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource|net::ERR/i.test(m.text())) errors.push(m.text()); });
  await page.goto(BASE + '?view=review', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk?.chart, null, { timeout: 30000 });
  await page.waitForTimeout(400);
  await page.click('#btn-empty-demo');
  await page.waitForFunction(() => window.__reviewDesk?.datasets?.has('XAUUSD') && window.__reviewDesk.chart?.getData().length > 100, null, { timeout: 30000 });
  await page.waitForTimeout(1800);

  const live = await page.evaluate(() => {
    const c = window.__reviewDesk.chart;
    const texts = window.__sessionTextSeen || [];
    return {
      shadingVisible: c.isSessionShadingVisible(),
      sessionLabels: [...new Set(texts)],
      usLabels: [...new Set(texts.filter((x) => x.startsWith('美盘')))],
      indicators: c.getActiveIndicators().map((x) => ({ id: x.id, visible: x.visible !== false })),
      theme: document.documentElement.dataset.theme,
      view: document.documentElement.dataset.view,
      canvasBg: c.getStyleValue('background.color'),
    };
  });
  await check('05_复盘浅色画布关闭非交易时段压暗底色（灰色竖带不再出现）', () => {
    assert.equal(live.theme, 'light');
    assert.equal(live.shadingVisible, false);
    assert.equal(live.canvasBg, '#ffffff');
    return { shadingVisible: live.shadingVisible, canvasBg: live.canvasBg, theme: live.theme };
  });
  await check('06_画布实际渲染「美盘 22:30」，不再出现旧的「美盘 21:00」', () => {
    assert.deepEqual(live.usLabels, ['美盘 22:30']);
    assert.ok(!live.sessionLabels.some((x) => x.startsWith('美盘 21:')), `不应出现旧美盘时间: ${live.sessionLabels.join(',')}`);
    return { sessionLabels: live.sessionLabels };
  });
  await check('07_时段指标仍开启且只保留 EMA + 时段标记', () => {
    assert.deepEqual(live.indicators.map((x) => `${x.id}:${x.visible}`), ['ema:true', 'sessionMarks:true']);
    return live.indicators;
  });
  await page.screenshot({ path: path.join(ART, 'review-session-clean.png') });
  await ctx.close();

  /* ── 关键回归：老用户 localStorage 的全局设置 / 品种布局里仍存着 sessionShadingVisible:true ── */
  const legacyCtx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  await legacyCtx.addInitScript(() => {
    try {
      localStorage.setItem('trade-review-desk:ui:theme', 'light');
      localStorage.setItem('trade-review-desk:live:ui:monochrome-v1', '0');
      localStorage.setItem('trade-review-desk:ui:session-marks', '1');
      if (location.search.includes('legacy=1')) {
        // 模拟升级前存档：全局设置 & 当前品种布局都把压暗开关存成了 true。
        localStorage.setItem('trade-review-desk:chart-settings', JSON.stringify({ v: 1, settings: { sessionShadingVisible: true } }));
        const raw = localStorage.getItem('trade-review-desk:layout:XAUUSDT');
        if (raw) {
          const layout = JSON.parse(raw);
          layout.settings = { ...(layout.settings || {}), sessionShadingVisible: true };
          localStorage.setItem('trade-review-desk:layout:XAUUSDT', JSON.stringify(layout));
        }
      }
      window.__sessionTextSeen = [];
      const record = (text) => { if (typeof text === 'string' && /盘 \d\d:\d\d/.test(text)) window.__sessionTextSeen.push(text); };
      const proto = window.CanvasRenderingContext2D?.prototype;
      if (proto) {
        const orig = proto.fillText;
        proto.fillText = function (text, ...rest) { record(text); return orig.call(this, text, ...rest); };
      }
      if (typeof OffscreenCanvasRenderingContext2D !== 'undefined') {
        const p2 = OffscreenCanvasRenderingContext2D.prototype;
        const o2 = p2.fillText;
        p2.fillText = function (text, ...rest) { record(text); return o2.call(this, text, ...rest); };
      }
    } catch { /* ignore */ }
  });
  const lp = await legacyCtx.newPage();
  lp.on('pageerror', (e) => errors.push(e.message));
  await lp.goto(BASE + '?view=review', { waitUntil: 'domcontentloaded' });
  await lp.waitForFunction(() => window.__reviewDesk?.chart, null, { timeout: 30000 });
  await lp.click('#btn-empty-demo');
  await lp.waitForFunction(() => window.__reviewDesk?.datasets?.size >= 4, null, { timeout: 30000 });
  await lp.waitForTimeout(1300);
  // 存档里确实有开着的压暗开关，再模拟「重开软件」让应用恢复这份布局。
  const seeded = await lp.evaluate(() => {
    localStorage.setItem('trade-review-desk:chart-settings', JSON.stringify({ v: 1, settings: { sessionShadingVisible: true } }));
    const raw = localStorage.getItem('trade-review-desk:layout:XAUUSDT');
    const layout = JSON.parse(raw);
    layout.settings = { ...(layout.settings || {}), sessionShadingVisible: true };
    localStorage.setItem('trade-review-desk:layout:XAUUSDT', JSON.stringify(layout));
    return { seededLayoutShading: layout.settings.sessionShadingVisible, seedUrl: location.href + '&legacy=1' };
  });
  await lp.goto(seeded.seedUrl, { waitUntil: 'domcontentloaded' });
  await lp.waitForFunction(() => window.__reviewDesk?.chart && window.__reviewDesk.datasets?.size >= 4, null, { timeout: 30000 });
  await lp.waitForTimeout(2400);
  const migrated = await lp.evaluate(() => {
    const c = window.__reviewDesk.chart;
    let layoutShading = null;
    let globalShading = null;
    try { layoutShading = JSON.parse(localStorage.getItem('trade-review-desk:layout:XAUUSDT') || 'null')?.settings?.sessionShadingVisible; } catch { /* ignore */ }
    try { globalShading = JSON.parse(localStorage.getItem('trade-review-desk:chart-settings') || 'null')?.settings?.sessionShadingVisible; } catch { /* ignore */ }
    return {
      shadingVisible: c.isSessionShadingVisible(),
      layoutShading,
      globalShading,
      texts: [...new Set(window.__sessionTextSeen || [])],
      dataBars: c.getData().length,
    };
  });
  await check('08_旧存档/旧全局设置里的压暗开关会被清掉，不会恢复灰带（真实用户场景）', async () => {
    assert.equal(seeded.seededLayoutShading, true);
    assert.ok(migrated.dataBars > 100, '旧布局与行情应正常恢复');
    assert.equal(migrated.shadingVisible, false);
    assert.notEqual(migrated.layoutShading, true);
    assert.notEqual(migrated.globalShading, true);
    // 再按普通入口重开一次（不再注入旧值），确认清理后的存档不会让灰带复发。
    await lp.goto(BASE + '?view=review&reopened=1', { waitUntil: 'domcontentloaded' });
    await lp.waitForFunction(() => window.__reviewDesk?.chart && window.__reviewDesk.datasets?.size >= 4, null, { timeout: 30000 });
    await lp.waitForTimeout(2200);
    const reopened = await lp.evaluate(() => {
      let layoutShading; let globalShading;
      try { layoutShading = JSON.parse(localStorage.getItem('trade-review-desk:layout:XAUUSDT') || 'null')?.settings?.sessionShadingVisible; } catch { /* ignore */ }
      try { globalShading = JSON.parse(localStorage.getItem('trade-review-desk:chart-settings') || 'null')?.settings?.sessionShadingVisible; } catch { /* ignore */ }
      return { shadingVisible: window.__reviewDesk.chart.isSessionShadingVisible(), layoutShading, globalShading };
    });
    assert.equal(reopened.shadingVisible, false);
    assert.notEqual(reopened.layoutShading, true);
    assert.notEqual(reopened.globalShading, true);
    return { firstOpen: migrated, reopened };
  });
  await check('09_恢复旧布局后美盘仍按 22:30 标注', () => {
    assert.ok(migrated.texts.includes('美盘 22:30'), migrated.texts.join(','));
    assert.ok(!migrated.texts.some((x) => x.startsWith('美盘 21:')), migrated.texts.join(','));
    return migrated.texts;
  });
  await lp.screenshot({ path: path.join(ART, 'review-session-clean-legacy-layout.png') });
  await legacyCtx.close();
  await check('10_无页面脚本错误', () => { assert.deepEqual(errors, []); });
} catch (error) {
  await check('TEST_CRASH', () => { throw error; });
} finally {
  await browser.close();
}

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} passed`);
fs.writeFileSync(path.join(ART, 'test-review-session-clean-result.json'), JSON.stringify({ at: new Date().toISOString(), passed, total: results.length, results }, null, 2));
process.exit(passed === results.length ? 0 : 1);
