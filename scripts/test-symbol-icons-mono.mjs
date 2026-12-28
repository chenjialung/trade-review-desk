// 实时看盘「品种小图标 + 黑白 K 线」专项回归
// REVIEW_DESK_URL 默认 http://127.0.0.1:4173/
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
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
const ev = (fn, arg) => page.evaluate(fn, arg);
const rightClickMono = async (p) => {
  const box = await p.locator('#live-chart-host').boundingBox();
  await p.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.45, { button: 'right' });
  await p.waitForTimeout(200);
  const label = await p.evaluate(() => window.__liveDesk.chart.getStyleValue('series.candlestick.upColor') === '#ffffff' ? '恢复彩色 K 线' : '切换黑白 K 线');
  await p.locator('.tcw-context-menu [role=menuitem], .tcw-context-menu [role=menuitemcheckbox]').filter({ hasText: label }).first().click();
  await p.waitForTimeout(200);
};

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await page.evaluate(() => localStorage.removeItem('trade-review-desk:live:ui:monochrome-v1'));
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 15000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await page.waitForFunction(() => document.querySelectorAll('#live-overlay .live-row').length >= 10, null, { timeout: 15000 });
  await page.waitForTimeout(1200);

  const icons = await ev(() => {
    const rows = [...document.querySelectorAll('#live-overlay .live-row')];
    const withImg = rows.filter((r) => r.querySelector('.live-sym-icon img')).length;
    const fallback = rows.filter((r) => r.querySelector('.live-sym-icon.fallback')).length;
    const loaded = [...document.querySelectorAll('#live-overlay .live-row .live-sym-icon img')].filter((i) => i.complete && i.naturalWidth > 0).length;
    const titleIcon = document.getElementById('live-title-icon');
    const firstRow = rows[0];
    return {
      rows: rows.length, withImg, fallback, loaded,
      titleIconImg: !!titleIcon?.querySelector('img'),
      titleIconClass: titleIcon?.className,
      rowCode: firstRow?.querySelector('.live-row-code')?.textContent,
      iconSize: (() => { const r = firstRow?.querySelector('.live-sym-icon')?.getBoundingClientRect(); return r ? { w: Math.round(r.width), h: Math.round(r.height) } : null; })(),
    };
  });
  check('1_品种行与顶栏都有小图标且尺寸正常', icons.rows >= 10 && icons.withImg >= 8 && icons.iconSize?.w === 20 && icons.iconSize?.h === 20 && icons.titleIconImg, icons);

  // 等 CDN 图标加载完
  await page.waitForTimeout(1500);
  const loaded = await ev(() => {
    const imgs = [...document.querySelectorAll('#live-overlay .live-row .live-sym-icon img')];
    return { total: imgs.length, ok: imgs.filter((i) => i.complete && i.naturalWidth > 0).length, broken: imgs.filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.src) };
  });
  check('2_TV 图标实际加载成功且无裂图', loaded.ok >= 8 && loaded.broken.length === 0, loaded);
  await page.screenshot({ path: path.join(ART, 'live-icons-dark.png') });

  // 黑白 K 线切换
  const before = await ev(() => ({
    pressed: String(window.__liveDesk.chart.getStyleValue('series.candlestick.upColor') === '#ffffff'),
    up: window.__liveDesk.chart.getStyleValue('series.candlestick.upColor'),
    down: window.__liveDesk.chart.getStyleValue('series.candlestick.downColor'),
  }));
  await rightClickMono(page);
  await page.waitForTimeout(250);
  const after = await ev(() => ({
    pressed: String(window.__liveDesk.chart.getStyleValue('series.candlestick.upColor') === '#ffffff'),
    up: window.__liveDesk.chart.getStyleValue('series.candlestick.upColor'),
    down: window.__liveDesk.chart.getStyleValue('series.candlestick.downColor'),
    wickUp: window.__liveDesk.chart.getStyleValue('series.candlestick.wickUpColor'),
    wickDown: window.__liveDesk.chart.getStyleValue('series.candlestick.wickDownColor'),
    legendUp: window.__liveDesk.chart.getStyleValue('legend.upColor'),
    background: window.__liveDesk.chart.getStyleValue('background.color'),
    panesBackground: window.__liveDesk.chart.getStyleValue('panes.background'),
    rootClass: document.getElementById('live-overlay')?.className || '',
    outlinePlugin: window.__liveDesk.chart.plugins.getOverlays().some((p) => p.descriptor.id === 'trade-review-desk:monochrome-candle-outline'),
    saved: localStorage.getItem('trade-review-desk:live:ui:monochrome-v1'),
  }));
  const isGray = (hex) => {
    if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex)) return false;
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    return Math.max(r, g, b) - Math.min(r, g, b) <= 30;
  };
  check('3_切换黑白 K 线后阴阳线/影线/图例全部灰阶', before.pressed === 'false' && after.pressed === 'true' && isGray(after.up) && isGray(after.down) && isGray(after.wickUp) && isGray(after.wickDown) && isGray(after.legendUp) && after.up !== after.down && after.saved === '1', { before, after });
  check('3a_黑白模式背景为纯白且白色阳线配黑描边插件', after.background === '#ffffff' && after.panesBackground === '#ffffff' && after.rootClass.includes('live-mono') && after.up === '#ffffff' && after.down === '#131722' && after.wickUp === '#000000' && after.wickDown === '#131722' && after.outlinePlugin === true, after);

  // 实测描边确实画到画布上：读取描边插件一帧内用设备像素 fillRect 画的边框数量
  const outlineDrawn = await ev(async () => {
    const chart = window.__liveDesk.chart;
    const plugin = chart.plugins.getOverlays().find((p) => p.descriptor.id === 'trade-review-desk:monochrome-candle-outline');
    if (!plugin) return { ok: false, reason: 'plugin missing' };
    const orig = plugin.render.bind(plugin);
    let fills = 0, borderFills = 0;
    plugin.render = (ctx, context) => {
      const f = ctx.fillRect.bind(ctx);
      ctx.fillRect = (...a) => {
        fills++;
        if (ctx.fillStyle === '#000000') borderFills++;
        return f(...a);
      };
      try { orig(ctx, context); } finally { ctx.fillRect = f; }
    };
    chart.requestRender();
    await new Promise((res) => setTimeout(res, 450));
    plugin.render = orig;
    // 每根阳线 1 次白底 + 4 条黑边；至少有几十根阳线
    return { ok: fills > 50 && borderFills >= 40 && borderFills % 4 === 0, fills, borderFills };
  });
  check('3b_白色阳线黑框插件确实按设备像素绘制', outlineDrawn.ok === true, outlineDrawn);
  await page.screenshot({ path: path.join(ART, 'live-mono-dark.png') });

  // 切品种后图标与黑白样式都还在
  const target = await ev(() => {
    const row = [...document.querySelectorAll('#live-overlay .live-row')].find((r) => r.dataset.rowId === 'binance:BTCUSDT');
    return !!row;
  });
  if (target) await page.click('#live-overlay .live-row[data-row-id="binance:BTCUSDT"] .live-row-main');
  else await page.click('#live-overlay .live-row:nth-child(2) .live-row-main');
  await page.waitForTimeout(700);
  const switched = await ev(() => ({
    active: window.__liveDesk.getState().activeId,
    titleIcon: document.getElementById('live-title-icon')?.className,
    titleIconImg: document.getElementById('live-title-icon')?.querySelector('img')?.src || null,
    up: window.__liveDesk.chart.getStyleValue('series.candlestick.upColor'),
    pressed: String(window.__liveDesk.chart.getStyleValue('series.candlestick.upColor') === '#ffffff'),
  }));
  check('4_切品种后顶栏图标与黑白 K 线保持', switched.pressed === 'true' && isGray(switched.up) && !!switched.titleIconImg, switched);

  // 关闭重开保留黑白偏好
  await page.click('#live-close');
  await page.waitForTimeout(400);
  await page.click('#btn-live');
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart, null, { timeout: 25000 });
  await page.waitForTimeout(600);
  const reopened = await ev(() => ({
    pressed: String(window.__liveDesk.chart.getStyleValue('series.candlestick.upColor') === '#ffffff'),
    up: window.__liveDesk.chart.getStyleValue('series.candlestick.upColor'),
    down: window.__liveDesk.chart.getStyleValue('series.candlestick.downColor'),
    background: window.__liveDesk.chart.getStyleValue('background.color'),
  }));
  check('5_关闭重开保留黑白 K 线', reopened.pressed === 'true' && isGray(reopened.up) && isGray(reopened.down) && reopened.background === '#ffffff', reopened);

  // 关闭黑白，恢复彩色
  await rightClickMono(page);
  await page.waitForTimeout(200);
  const restored = await ev(() => ({
    pressed: String(window.__liveDesk.chart.getStyleValue('series.candlestick.upColor') === '#ffffff'),
    up: window.__liveDesk.chart.getStyleValue('series.candlestick.upColor'),
    down: window.__liveDesk.chart.getStyleValue('series.candlestick.downColor'),
    background: window.__liveDesk.chart.getStyleValue('background.color'),
    saved: localStorage.getItem('trade-review-desk:live:ui:monochrome-v1'),
  }));
  check('6_再点一次恢复默认彩色 K 线', restored.pressed === 'false' && restored.saved === '0' && !isGray(restored.up) && !isGray(restored.down) && restored.background !== '#ffffff', restored);
  const appErrors = errors.filter((e) => !/502|Bad Gateway|Failed to load resource/i.test(e));
  check('7_无应用自身控制台与页面错误', appErrors.length === 0, { appErrors, ignoredNetwork: errors.filter((e) => /502|Bad Gateway|Failed to load resource/i.test(e)) });
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
