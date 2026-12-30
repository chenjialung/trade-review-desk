/**
 * 复盘台界面整改回归：
 * 1) 默认首屏直接是实盘，且在行情准备期间就显示实盘骨架，不复用/初始化复盘；
 * 2) 实盘普通状态按 Esc 不切走；只有明确按钮实盘 ⇄ 复盘；
 * 3) 复盘移除说明性文字，保留操作标签与数据；
 * 4) 复盘同步实盘浅色纯白、白蓝图表 UI、极简图例、黑白 K 线与每 4 根计数。
 *
 * 运行：node scripts/test-live-primary-ui.mjs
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
const realErrors = () => errors.filter((e) => !/favicon|ERR_ABORTED|Failed to load resource|net::ERR|ERR_FAILED/i.test(e));

async function lightContext(mono = '0') {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  await ctx.addInitScript(({ mono }) => {
    try {
      localStorage.setItem('trade-review-desk:ui:theme', 'light');
      localStorage.setItem('trade-review-desk:live:ui:monochrome-v1', mono);
    } catch { /* about:blank */ }
    const trace = { appSeen: null, liveSeen: null, samples: [] };
    window.__bootTrace = trace;
    const record = () => {
      const html = document.documentElement;
      const app = document.getElementById('app');
      const overlay = document.getElementById('live-overlay');
      if (app && !trace.appSeen) {
        trace.appSeen = {
          at: Math.round(performance.now()), view: html?.dataset.view, theme: html?.dataset.theme,
          display: getComputedStyle(app).display, overlay: !!overlay,
        };
      }
      if (overlay && !trace.liveSeen) {
        trace.liveSeen = {
          at: Math.round(performance.now()), view: html?.dataset.view,
          reviewChartInitialized: !!window.__reviewDesk?.chart,
          liveStateReady: !!window.__liveDesk,
          liveChartReady: !!window.__liveDesk?.chart,
        };
      }
      if (trace.samples.length < 40) {
        trace.samples.push({
          at: Math.round(performance.now()), view: html?.dataset.view,
          appDisplay: app ? getComputedStyle(app).display : 'none-yet',
          appVisible: !!app && app.getClientRects().length > 0,
          liveVisible: !!overlay,
        });
      }
    };
    new MutationObserver(record).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-view', 'data-theme'] });
    document.addEventListener('DOMContentLoaded', record);
  }, { mono });
  return ctx;
}

function wire(page, tag) {
  page.on('pageerror', (e) => errors.push(`[${tag} pageerror] ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${tag} console.error] ${m.text()}`); });
}

async function liveSnapshot(page) {
  return page.evaluate(() => {
    const overlay = document.querySelector('#live-overlay');
    const cs = (el, prop) => el ? getComputedStyle(el)[prop] : null;
    const chart = window.__liveDesk?.chart;
    const styles = {};
    if (chart) {
      for (const k of ['background.color', 'panes.background', 'grid.horizontal.color', 'series.candlestick.upColor', 'series.candlestick.downColor', 'series.candlestick.wickUpColor']) {
        try { styles[k] = chart.getStyleValue(k); } catch { styles[k] = 'ERR'; }
      }
    }
    return {
      view: document.documentElement.dataset.view,
      theme: document.documentElement.dataset.theme,
      appDisplay: cs(document.querySelector('#app'), 'display'),
      overlayBg: cs(overlay, 'backgroundColor'),
      sidebarBg: cs(overlay?.querySelector('.live-side'), 'backgroundColor'),
      barBg: cs(overlay?.querySelector('.live-chartbar'), 'backgroundColor'),
      toolsBg: cs(overlay?.querySelector('.live-tools'), 'backgroundColor'),
      wrapBg: cs(overlay?.querySelector('.live-chart-wrap'), 'backgroundColor'),
      tcwBg: cs(overlay?.querySelector('.tcw-root'), 'backgroundColor'),
      tcwAccent: overlay?.querySelector('.tcw-root') ? getComputedStyle(overlay.querySelector('.tcw-root')).getPropertyValue('--tcw-accent').trim() : null,
      font: cs(document.body, 'fontFamily'),
      styles,
    };
  });
}

async function reviewSnapshot(page) {
  return page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const cs = (s, prop) => q(s) ? getComputedStyle(q(s))[prop] : null;
    const root = q('#app .tcw-root');
    const rootCs = root ? getComputedStyle(root) : null;
    const chart = window.__reviewDesk?.chart;
    const styles = {};
    if (chart) {
      for (const k of ['background.color', 'panes.background', 'grid.horizontal.color', 'grid.vertical.color', 'panes.separatorColor', 'axis.price.lineColor', 'axis.time.lineColor', 'series.candlestick.upColor', 'series.candlestick.downColor', 'series.candlestick.wickUpColor', 'series.candlestick.wickDownColor', 'volume.upColor', 'lastPrice.upColor']) {
        try { styles[k] = chart.getStyleValue(k); } catch { styles[k] = 'ERR'; }
      }
    }
    return {
      view: document.documentElement.dataset.view,
      theme: document.documentElement.dataset.theme,
      appDisplay: cs('#app', 'display'),
      bodyBg: cs('body', 'backgroundColor'),
      topbarBg: cs('.topbar', 'backgroundColor'),
      drawbarBg: cs('#drawbar', 'backgroundColor'),
      chartAreaBg: cs('.chart-area', 'backgroundColor'),
      toolbarBg: cs('.chart-toolbar', 'backgroundColor'),
      stageBg: cs('.chart-stage', 'backgroundColor'),
      statusBg: cs('.statusbar', 'backgroundColor'),
      tcwBg: cs('#app .tcw-root', 'backgroundColor'),
      dockBg: cs('#app .tcw-dock-rail', 'backgroundColor'),
      tcwVars: rootCs ? {
        bg: rootCs.getPropertyValue('--tcw-bg').trim(),
        surface: rootCs.getPropertyValue('--tcw-bg-surface').trim(),
        border: rootCs.getPropertyValue('--tcw-border').trim(),
        text: rootCs.getPropertyValue('--tcw-text').trim(),
        accent: rootCs.getPropertyValue('--tcw-accent').trim(),
      } : null,
      font: cs('body', 'fontFamily'),
      chartStyles: styles,
      mono: document.documentElement.classList.contains('review-mono'),
      geistReady: !!chart,
      chartData: chart?.getData().length || 0,
      legendText: q('#chart-mini-legend')?.innerText || '',
      legendBg: cs('#chart-mini-legend', 'backgroundColor'),
      nativeLegendCount: document.querySelectorAll('#chart-host .tcw-legend, #chart-host [data-tcw-part="legend"]').length,
      liveOverlay: !!q('#live-overlay'),
    };
  });
}

try {
  // ── A. 主流程：首屏实盘、Esc 不退回、按钮切换、复盘视觉与文案 ──
  const ctx = await lightContext('0');
  const page = await ctx.newPage();
  wire(page, 'main');
  let prepareHits = 0;
  await page.route('**/api/live/prepare', async (route) => {
    prepareHits += 1;
    if (prepareHits === 1) await new Promise((r) => setTimeout(r, 2200));
    await route.continue();
  });
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  const overlayAt = Date.now();
  await page.waitForSelector('#live-overlay', { state: 'attached', timeout: 5000 });
  const skeletonMs = Date.now() - overlayAt;
  const duringPrepare = await page.evaluate(() => ({
    view: document.documentElement.dataset.view,
    overlay: !!document.getElementById('live-overlay'),
    sideTitle: document.querySelector('.live-brand-title')?.textContent || '',
    reviewChart: !!window.__reviewDesk?.chart,
    liveChart: !!window.__liveDesk?.chart,
    loadingText: document.getElementById('live-loading-text')?.textContent || '',
    appDisplay: getComputedStyle(document.getElementById('app')).display,
    trace: window.__bootTrace,
  }));
  check('01_默认根地址进入实盘：界面先出现、复盘从未初始化、无复盘可见',
    duringPrepare.view === 'live' && duringPrepare.overlay && duringPrepare.sideTitle === '实时看盘'
      && duringPrepare.reviewChart === false && duringPrepare.appDisplay === 'none'
      && duringPrepare.trace?.appSeen?.display === 'none'
      && duringPrepare.trace?.liveSeen?.reviewChartInitialized === false,
    { screenshotMs: skeletonMs, duringPrepare });

  // 行情源准备期间实盘骨架已经出现：此时图表可能还在等 prepare（被测试延迟 2.2 秒），但主界面已经是实盘。
  check('02_准备行情时不挡首屏：实盘骨架先于行情准备完成显示', skeletonMs < 2000 && duringPrepare.loadingText.includes('准备'),
    { skeletonMs, loadingText: duringPrepare.loadingText, prepareHits });

  await page.waitForFunction(() => window.__liveDesk?.chart, null, { timeout: 90000 });
  await page.waitForTimeout(2000);
  const live = await liveSnapshot(page);
  const liveOk = live.theme === 'light' && live.overlayBg === 'rgb(255, 255, 255)' && [live.sidebarBg, live.barBg, live.toolsBg, live.wrapBg, live.tcwBg].every((v) => v === 'rgb(255, 255, 255)') && live.tcwAccent === '#2563eb';
  check('03_实盘浅色基准正常：纯白表面、白蓝 accent、加载完成后仍是唯一可见主界面', liveOk && live.view === 'live' && live.appDisplay === 'none' && !(await page.evaluate(() => !!window.__reviewDesk.chart)), live);
  await page.screenshot({ path: path.join(ART, 'ui-fix-live-primary.png') });

  await page.keyboard.press('Escape');
  await page.waitForTimeout(800);
  const afterEsc = await page.evaluate(() => ({
    view: document.documentElement.dataset.view,
    overlay: !!document.getElementById('live-overlay'),
    liveChart: !!window.__liveDesk?.chart,
    reviewChart: !!window.__reviewDesk?.chart,
    activeTag: document.activeElement?.tagName || '',
  }));
  check('04_实盘普通状态按 Esc 不退出、不切复盘、不初始化复盘', afterEsc.view === 'live' && afterEsc.overlay && afterEsc.liveChart && !afterEsc.reviewChart, afterEsc);

  const switchButton = page.locator('#live-close');
  const switchInfo = await switchButton.evaluate((el) => ({ text: el.innerText.trim(), title: el.title, aria: el.getAttribute('aria-label'), visible: !!el.getClientRects().length }));
  check('05_实盘提供明确的「复盘」切换按钮（不是关闭 X）', switchInfo.visible && switchInfo.text === '复盘' && switchInfo.aria === '切换到历史复盘', switchInfo);
  await switchButton.click();
  await page.waitForFunction(() => !document.getElementById('live-overlay'), null, { timeout: 30000 });
  await page.waitForFunction(() => window.__reviewDesk?.chart, null, { timeout: 30000 });
  await page.waitForTimeout(1600);
  const review = await reviewSnapshot(page);
  const whiteSurfaces = ['bodyBg', 'topbarBg', 'drawbarBg', 'chartAreaBg', 'toolbarBg', 'stageBg', 'statusBg', 'tcwBg', 'dockBg'];
  const nonWhite = whiteSurfaces.filter((k) => review[k] !== 'rgb(255, 255, 255)');
  const liveFont = live.font.replace(/\s+/g, ' ');
  const reviewFont = review.font.replace(/\s+/g, ' ');
  check('06_按钮切到复盘：实盘覆盖层撤掉，复盘此时才初始化并可见', review.view === 'review' && review.appDisplay === 'flex' && !review.liveOverlay && review.geistReady, { view: review.view, appDisplay: review.appDisplay, liveOverlay: review.liveOverlay });
  check('07_复盘浅色表面全部纯白（对标实盘）：顶栏/画线栏/工具条/图表库底/图表坞/状态条', nonWhite.length === 0 && review.tcwVars?.surface === '#ffffff' && review.tcwVars?.bg === '#ffffff', { nonWhite, whiteSurfaces, tcwBg: review.tcwBg, dockBg: review.dockBg, tcwVars: review.tcwVars });
  check('08_复盘图表库 UI 与实盘同一白蓝配色、同一字体', review.tcwVars?.border === '#dbe8f8' && review.tcwVars?.text === '#17365c' && review.tcwVars?.accent === '#2563eb' && reviewFont === liveFont, { reviewVars: review.tcwVars, liveAccent: live.tcwAccent, reviewFont, liveFont });
  check('09_复盘纯白画布保留原 K 线配色、网格/轴线为淡冷灰', review.chartStyles['background.color'] === '#ffffff' && review.chartStyles['panes.background'] === '#ffffff' && review.chartStyles['grid.horizontal.color'] === '#edf1f6' && review.chartStyles['axis.price.lineColor'] === '#dfe6ef' && review.chartStyles['series.candlestick.upColor'] === '#1f7a5c' && review.chartStyles['series.candlestick.downColor'] === '#b8423f', review.chartStyles);
  check('10_复盘移除库自带 OHLCV 长图例，改用同款极简图例', review.nativeLegendCount === 0 && review.legendText.includes('币安黄金') && review.legendText.length <= 24, { nativeLegendCount: review.nativeLegendCount, legendText: review.legendText, legendBg: review.legendBg });
  await page.screenshot({ path: path.join(ART, 'ui-fix-review-light-empty.png') });

  // 有数据时检查极简图例数值与说明文字清理。
  await page.click('.inst-btn[data-symbol="XAUUSD"]');
  await page.click('#btn-empty-demo');
  await page.waitForFunction(() => window.__reviewDesk?.datasets?.has('XAUUSD') && window.__reviewDesk.chart?.getData().length > 100 && window.__reviewDesk.getState().symbol === 'XAUUSD', null, { timeout: 30000 });
  await page.waitForTimeout(1300);
  const populated = await page.evaluate(() => ({
    legend: document.getElementById('chart-mini-legend')?.innerText || '',
    legendClass: document.getElementById('chart-mini-chg')?.className || '',
    statusText: document.getElementById('status-info')?.innerText || '',
    hiddenLegend: [...document.querySelectorAll('#chart-host .tcw-legend, #chart-host [data-tcw-part="legend"]')].filter((el) => el.getClientRects().length > 0).length,
  }));
  check('11_有行情后极简图例显示品种名 + 涨跌幅，底部数据正常', /^黄金\s*[+−-]?\d/.test(populated.legend.replace(/\n/g, ' ')) && ['up', 'down', 'flat'].includes(populated.legendClass) && populated.statusText.includes('画线') && populated.hiddenLegend === 0, populated);

  const forbidden = [
    '本地历史复盘 · 不连实盘', '画线与布局自动保存在本机', '十字光标 · 滚轮缩放', '滚轮缩放 · 拖拽平移',
    '点一下切换显示', '以后新增品种会自动出现在这里', '演示数据为模拟行情', '这个品种的行情来自币安',
    '这个品种的行情来自本机 MT5', '必需列：', '按住 Shift 点击 =', '删除数据不会删除该品种的画线',
    '先在图表上点一根 K 线', '底部回放条播放', '点击折叠/展开', '操作说明', '快捷画布', '提示：填写了风险金额',
  ];
  const cleanCheck = async (label) => {
    const text = await page.evaluate(() => document.body.innerText);
    const hit = forbidden.filter((x) => text.includes(x));
    check(label, hit.length === 0, { leftover: hit });
  };
  await cleanCheck('12_复盘主界面无底部/工具/空状态/回放等解释性文案');
  const removedDom = await page.evaluate(() => ({
    chartHint: !!document.getElementById('chart-hint'), statusLeft: !!document.querySelector('.status-left'),
    emptyDesc: !!document.getElementById('empty-desc'), emptyFoot: !!document.querySelector('.empty-foot'),
    symHint: !!document.querySelector('.sym-pop-hint'), symFootNote: !!document.querySelector('.sym-pop-foot-note'),
  }));
  check('13_复盘说明性节点已从 DOM 移除', Object.values(removedDom).every((v) => v === false), removedDom);
  await page.screenshot({ path: path.join(ART, 'ui-fix-review-light-data.png') });

  await page.click('#btn-symbols');
  await page.waitForTimeout(250);
  const popoverText = await page.evaluate(() => document.getElementById('symbols-popover')?.innerText || '');
  check('14_品种弹层只保留功能列表与按钮，无解释性提示', popoverText.includes('顶部显示的品种') && popoverText.includes('全部显示') && !popoverText.includes('点一下') && !popoverText.includes('以后新增'), { sample: popoverText.slice(0, 160) });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  await page.click('#btn-import');
  await page.waitForSelector('.modal', { state: 'visible', timeout: 5000 });
  const modalInfo = await page.evaluate(() => {
    const m = document.querySelector('.modal');
    return {
      text: m?.innerText || '',
      helpers: m ? m.querySelectorAll('.import-help, .foot-note, .section-title small').length : -1,
      hasClose: !!m?.querySelector('.modal-foot [data-close]'),
    };
  });
  check('15_数据管理弹窗去掉列格式/Shift/清理等长说明，保留表格与按钮', modalInfo.helpers === 0 && modalInfo.hasClose && !modalInfo.text.includes('必需列') && !modalInfo.text.includes('按住 Shift') && !modalInfo.text.includes('删除数据不会'), { helpers: modalInfo.helpers, hasClose: modalInfo.hasClose });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  // 交易日志里同样清掉静态说明，但保留表单字段和按钮。
  await page.click('#btn-journal');
  await page.waitForSelector('.j-shell', { state: 'visible', timeout: 8000 });
  await page.waitForTimeout(500);
  const journalText = await page.evaluate(() => document.querySelector('.j-shell')?.innerText || '');
  check('16_交易日志去掉副标题/统计口径/存储说明等解释段落，保留记录入口', journalText.includes('记第一笔交易') && journalText.includes('交易日志与复盘笔记') && !journalText.includes('统计口径') && !journalText.includes('交易日志保存在本机') && !journalText.includes('SQLite') && !journalText.includes('自动统计胜率'), { sample: journalText.slice(0, 160) });
  await page.click('.j-shell .j-close');
  await page.waitForTimeout(300);

  // 从复盘通过明确按钮回到实盘。
  await page.click('#btn-live');
  await page.waitForFunction(() => !!window.__liveDesk?.chart, null, { timeout: 60000 });
  await page.waitForTimeout(700);
  const backLive = await page.evaluate(() => ({ view: document.documentElement.dataset.view, overlay: !!document.getElementById('live-overlay'), appDisplay: getComputedStyle(document.getElementById('app')).display, chart: !!window.__liveDesk?.chart }));
  check('17_复盘顶栏「实时看盘」按钮可回到实盘，复盘隐藏、实盘接管', backLive.view === 'live' && backLive.overlay && backLive.appDisplay === 'none' && backLive.chart, backLive);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  check('18_再次回到实盘后 Esc 仍不会切走', await page.evaluate(() => !!document.getElementById('live-overlay') && document.documentElement.dataset.view === 'live'));
  await ctx.close();

  // ── B. 实盘开启黑白 K 线时，复盘同步同一白底空心蜡烛风格 ──
  const mctx = await lightContext('1');
  const mp = await mctx.newPage();
  wire(mp, 'mono');
  await mp.goto(BASE, { waitUntil: 'domcontentloaded' });
  await mp.waitForFunction(() => window.__liveDesk?.chart, null, { timeout: 90000 });
  await mp.waitForTimeout(1500);
  const mlive = await liveSnapshot(mp);
  await mp.click('#live-close');
  await mp.waitForFunction(() => !document.getElementById('live-overlay'), null, { timeout: 30000 });
  await mp.waitForFunction(() => window.__reviewDesk?.chart, null, { timeout: 30000 });
  await mp.waitForTimeout(1000);
  const mreview = await reviewSnapshot(mp);
  check('19_实盘切换黑白 K 线后，复盘自动同步白底空心阳线/墨黑阴线（不再各自一套）',
    mlive.styles['background.color'] === '#ffffff' && mlive.styles['series.candlestick.upColor'] === '#ffffff' && mlive.styles['series.candlestick.downColor'] === '#131722'
      && mreview.mono && mreview.chartStyles['background.color'] === '#ffffff' && mreview.chartStyles['series.candlestick.upColor'] === '#ffffff' && mreview.chartStyles['series.candlestick.downColor'] === '#131722' && mreview.chartStyles['series.candlestick.wickUpColor'] === '#000000',
    { live: mlive.styles, review: mreview.chartStyles, monoClass: mreview.mono });
  await mp.screenshot({ path: path.join(ART, 'ui-fix-review-mono.png') });
  await mctx.close();

  // ── C. 深色主题保持原样；?view=review 仍可直达复盘而不启动实盘 ──
  const dctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await dctx.addInitScript(() => {
    try { localStorage.setItem('trade-review-desk:ui:theme', 'dark'); localStorage.setItem('trade-review-desk:live:ui:monochrome-v1', '0'); } catch { /* ignore */ }
  });
  const dp = await dctx.newPage();
  wire(dp, 'dark-review');
  await dp.goto(BASE + '?view=review', { waitUntil: 'domcontentloaded' });
  await dp.waitForFunction(() => window.__reviewDesk?.chart, null, { timeout: 30000 });
  await dp.waitForTimeout(1200);
  const dark = await reviewSnapshot(dp);
  check('20_深色复盘不受纯白同步影响，?view=review 直达不创建实盘覆盖层',
    dark.theme === 'dark' && dark.bodyBg !== 'rgb(255, 255, 255)' && dark.tcwBg !== 'rgb(255, 255, 255)' && dark.chartStyles['background.color'] !== '#ffffff' && dark.chartStyles['series.candlestick.upColor'] !== '#ffffff' && !dark.liveOverlay,
    { theme: dark.theme, bodyBg: dark.bodyBg, tcwBg: dark.tcwBg, chartBg: dark.chartStyles['background.color'], up: dark.chartStyles['series.candlestick.upColor'], liveOverlay: dark.liveOverlay });
  await dp.screenshot({ path: path.join(ART, 'ui-fix-review-dark-unchanged.png') });
  await dctx.close();

  check('21_全程无页面脚本错误', realErrors().length === 0, realErrors().slice(0, 8));
} catch (error) {
  check('TEST_CRASH', false, String(error?.stack || error));
} finally {
  await browser.close();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed`);
  fs.writeFileSync(path.join(ART, 'test-live-primary-ui-result.json'), JSON.stringify({ at: new Date().toISOString(), passed, total: results.length, results }, null, 2));
  process.exit(passed === results.length ? 0 : 1);
}
