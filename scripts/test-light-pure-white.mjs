/**
 * 浅色主题：背景纯白（不要米色）+ K 线保持原色 端到端测试。
 * 运行：node scripts/test-light-pure-white.mjs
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

const EXPECT_WHITE = { 'background.color': '#ffffff', 'panes.background': '#ffffff', 'grid.horizontal.color': '#edf1f6', 'grid.vertical.color': '#edf1f6', 'panes.separatorColor': '#e6ecf3', 'axis.price.lineColor': '#dfe6ef', 'axis.time.lineColor': '#dfe6ef' };
// TradeCanvas 自带浅色主题的原始 K 线 / 成交量 / 最新价配色（必须保持不变）
const EXPECT_ORIGINAL = { 'series.candlestick.upColor': '#1f7a5c', 'series.candlestick.downColor': '#b8423f', 'series.candlestick.wickUpColor': '#1f7a5c', 'series.candlestick.wickDownColor': '#b8423f', 'volume.upColor': 'rgba(27, 29, 33, 0.13)', 'volume.downColor': 'rgba(27, 29, 33, 0.08)', 'lastPrice.upColor': '#1f7a5c', 'lastPrice.downColor': '#b8423f', 'axis.price.textColor': '#4a4e57', 'axis.time.textColor': '#4a4e57', 'legend.textColor': '#1b1d21', 'legend.labelColor': '#6b6f76' };
const KEYS = [...new Set([...Object.keys(EXPECT_WHITE), ...Object.keys(EXPECT_ORIGINAL)])];

try {
  const ctx = await browser.newContext({ viewport: { width: 1536, height: 820 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push('[live pageerror] ' + e.message));
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => { localStorage.setItem('trade-review-desk:ui:theme', 'light'); localStorage.setItem('trade-review-desk:live:ui:monochrome-v1', '0'); });
  await page.goto(BASE + '?view=live', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart, null, { timeout: 40000 });
  await page.waitForTimeout(2500);
  const snap = () => page.evaluate((keys) => {
    const q = (s) => document.querySelector(s); const cs = (s, p) => q(s) ? getComputedStyle(q(s))[p] : null;
    const c = window.__liveDesk.chart; const styles = {}; for (const k of keys) { try { styles[k] = c.getStyleValue(k); } catch { styles[k] = 'ERR'; } }
    return { theme: q('#live-overlay')?.dataset.theme, bg: cs('#live-overlay', 'backgroundColor'), bodyBg: cs('body', 'backgroundColor'), sidebar: cs('.live-side', 'backgroundColor'), bar: cs('.live-chartbar', 'backgroundColor'), tools: cs('.live-tools', 'backgroundColor'), wrap: cs('.live-chart-wrap', 'backgroundColor'), tcw: cs('#live-overlay .tcw-root', 'backgroundColor'), styles };
  }, KEYS);
  let s = await snap();
  check('01_浅色实时看盘：整页背景纯白（不再灰蓝/米色）', s.theme === 'light' && s.bg === 'rgb(255, 255, 255)' && s.bodyBg === 'rgb(255, 255, 255)', { theme: s.theme, bg: s.bg, bodyBg: s.bodyBg });
  check('02_浅色各区域表面纯白：顶栏/品种栏/工具条/图表容器/图表库根节点', [s.sidebar, s.bar, s.tools, s.wrap, s.tcw].every((v) => v === 'rgb(255, 255, 255)'), { sidebar: s.sidebar, bar: s.bar, tools: s.tools, wrap: s.wrap, tcw: s.tcw });
  const wrongWhite = Object.entries(EXPECT_WHITE).filter(([k, v]) => s.styles[k] !== v);
  check('03_画布背景纯白 #ffffff，网格/分隔线/轴线为很淡的中性冷灰（没有米色 #fbfaf6）', wrongWhite.length === 0, { wrongWhite, bg: s.styles['background.color'], grid: s.styles['grid.horizontal.color'] });
  const wrongK = Object.entries(EXPECT_ORIGINAL).filter(([k, v]) => s.styles[k] !== v);
  check('04_K线颜色没有被改：涨绿 #1f7a5c / 跌红 #b8423f，影线、成交量、最新价、坐标轴文字、图例都保持库自带原色', wrongK.length === 0, { wrongK, up: s.styles['series.candlestick.upColor'], down: s.styles['series.candlestick.downColor'], wickUp: s.styles['series.candlestick.wickUpColor'], wickDown: s.styles['series.candlestick.wickDownColor'] });
  await page.screenshot({ path: path.join(ART, 'light-pure-white-live.png') });

  // 黑白模式仍正常；退出黑白后回到「纯白底 + 原来的绿红 K 线」
  const box = await page.locator('#live-chart-host').boundingBox();
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.45, { button: 'right' }); await page.waitForTimeout(300);
  const label1 = await page.evaluate(() => window.__liveDesk.chart.getStyleValue('series.candlestick.upColor') === '#ffffff' ? '恢复彩色 K 线' : '切换黑白 K 线');
  await page.locator('.tcw-context-menu [role=menuitem], .tcw-context-menu [role=menuitemcheckbox]').filter({ hasText: label1 }).first().click(); await page.waitForTimeout(600);
  let mono = await snap();
  check('05_黑白 K 线模式保留：纯白底 + 白阳线黑描边 + 墨黑阴线', mono.styles['background.color'] === '#ffffff' && mono.styles['series.candlestick.upColor'] === '#ffffff' && mono.styles['series.candlestick.downColor'] === '#131722' && mono.styles['series.candlestick.wickUpColor'] === '#000000', { up: mono.styles['series.candlestick.upColor'], down: mono.styles['series.candlestick.downColor'], bg: mono.styles['background.color'] });
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.45, { button: 'right' }); await page.waitForTimeout(300);
  await page.locator('.tcw-context-menu [role=menuitem], .tcw-context-menu [role=menuitemcheckbox]').filter({ hasText: '恢复彩色 K 线' }).first().click(); await page.waitForTimeout(600);
  s = await snap();
  check('06_从黑白切回彩色：纯白背景保留，K 线恢复原绿红配色（不是蓝蜡烛）', Object.entries(EXPECT_WHITE).every(([k, v]) => s.styles[k] === v) && Object.entries(EXPECT_ORIGINAL).every(([k, v]) => s.styles[k] === v), { bg: s.styles['background.color'], up: s.styles['series.candlestick.upColor'], down: s.styles['series.candlestick.downColor'], volumeUp: s.styles['volume.upColor'], lastUp: s.styles['lastPrice.upColor'] });

  // 浅色历史复盘主图：同样纯白背景 + 原 K 线颜色
  await page.goto(BASE + '?view=review', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 30000 });
  await page.waitForTimeout(1600);
  const ms = await page.evaluate((keys) => { const q = (s) => document.querySelector(s); const c = window.__reviewDesk.chart; const styles = {}; for (const k of keys) { try { styles[k] = c.getStyleValue(k); } catch { styles[k] = 'ERR'; } } const cs = (s, p) => q(s) ? getComputedStyle(q(s))[p] : null; return { theme: document.documentElement.getAttribute('data-theme'), bodyBg: cs('body', 'backgroundColor'), topbar: cs('.topbar', 'backgroundColor'), styles }; }, KEYS);
  const mw = Object.entries(EXPECT_WHITE).filter(([k, v]) => ms.styles[k] !== v); const mk = Object.entries(EXPECT_ORIGINAL).filter(([k, v]) => ms.styles[k] !== v);
  check('07_浅色历史复盘页：页面/顶栏纯白，画布纯白，K 线仍是原来的绿红', ms.theme === 'light' && ms.bodyBg === 'rgb(255, 255, 255)' && mw.length === 0 && mk.length === 0, { theme: ms.theme, bodyBg: ms.bodyBg, topbar: ms.topbar, wrongWhite: mw, wrongK: mk });
  await page.screenshot({ path: path.join(ART, 'light-pure-white-review.png') });

  // 深色主题不受影响
  const ctxDark = await browser.newContext({ viewport: { width: 1536, height: 820 } });
  const dp = await ctxDark.newPage();
  dp.on('pageerror', (e) => errors.push('[dark pageerror] ' + e.message));
  await dp.goto(BASE + '?view=live', { waitUntil: 'domcontentloaded' });
  await dp.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart, null, { timeout: 40000 });
  await dp.waitForTimeout(2200);
  const ds = await dp.evaluate((keys) => { const c = window.__liveDesk.chart; const styles = {}; for (const k of keys) { try { styles[k] = c.getStyleValue(k); } catch { styles[k] = 'ERR'; } } const q = (s) => document.querySelector(s); return { theme: q('#live-overlay')?.dataset.theme, bg: getComputedStyle(q('#live-overlay')).backgroundColor, cbg: styles['background.color'], up: styles['series.candlestick.upColor'], down: styles['series.candlestick.downColor'] }; }, KEYS);
  check('08_深色主题保持原样（不被白底/纯白覆盖）', ds.theme === 'dark' && ds.bg !== 'rgb(255, 255, 255)' && ds.cbg !== '#ffffff' && ds.up !== '#1f7a5c', ds);
  await dp.screenshot({ path: path.join(ART, 'light-pure-white-dark-unchanged.png') });

  const realErrors = errors.filter((e) => !/favicon|ERR_ABORTED|Failed to load resource|net::ERR/i.test(e));
  check('09_全程无页面脚本错误', realErrors.length === 0, realErrors.slice(0, 5));
} catch (e) {
  check('TEST_CRASH', false, String(e && e.stack || e));
} finally {
  await browser.close();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed`);
  fs.writeFileSync(path.join(ART, 'test-light-pure-white-result.json'), JSON.stringify({ at: new Date().toISOString(), passed, total: results.length, results }, null, 2));
  process.exit(passed === results.length ? 0 : 1);
}
