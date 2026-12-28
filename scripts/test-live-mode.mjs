// 实时看盘端到端自测（临时服务：默认 REVIEW_DESK_URL=http://127.0.0.1:4175/）
// 覆盖：按需加载、目录、MT5/币安切品种、实时轮询、画线保存与恢复、搜索/自选、周期、EMA、关闭回收 UI。
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.REVIEW_DESK_URL || 'http://127.0.0.1:4175/';
const ART = path.resolve('artifacts');
fs.mkdirSync(ART, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
const liveRequests = [];
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
page.on('response', (res) => {
  const url = res.url();
  if (url.includes('/api/live/')) liveRequests.push({ url: url.replace(BASE.replace(/\/$/, ''), ''), status: res.status(), at: Date.now() });
});
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`);
}
const ev = (fn, arg) => page.evaluate(fn, arg);
const rightClickLive = async (p) => {
  const box = await p.locator('#live-chart-host').boundingBox();
  await p.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.45, { button: 'right' });
  await p.waitForTimeout(220);
};
const clickLiveMenu = async (p, text) => {
  await p.locator('.tcw-context-menu [role=menuitem], .tcw-context-menu [role=menuitemcheckbox]').filter({ hasText: text }).first().click();
  await p.waitForTimeout(220);
};
try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await page.waitForTimeout(500);

  const before = await ev(() => ({
    liveScripts: performance.getEntriesByType('resource').filter((r) => r.name.includes('live-panel')).map((r) => r.name),
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    tabsScroll: (() => { const el = document.getElementById('instrument-tabs'); return { sw: el?.scrollWidth, cw: el?.clientWidth }; })(),
    btn: !!document.getElementById('btn-live'),
  }));
  check('1_主界面未预加载实时模块', before.btn && before.liveScripts.length === 0, before);
  check('2_主界面1440宽度无横向溢出', before.overflow <= 1, before);

  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await page.waitForFunction(() => document.querySelectorAll('#live-overlay .live-row').length >= 10, null, { timeout: 15000 });
  await page.waitForTimeout(1800);

  const afterOpen = await ev(() => {
    const chart = window.__liveDesk.chart;
    const state = window.__liveDesk.getState();
    const data = chart.getData();
    const times = data.map((b) => Number(b.time));
    const lastTime = Number(data[data.length - 1]?.time);
    const barIntegrity = {
      duplicateCount: times.length - new Set(times).size,
      strictlyIncreasing: times.every((t, i) => i === 0 || t > times[i - 1]),
      lastTimeIso: Number.isFinite(lastTime) ? new Date(lastTime).toISOString() : null,
      countdownSecFor15m: Number.isFinite(lastTime) ? Math.round((lastTime + 15 * 60_000 - Date.now()) / 1000) : null,
      nowIso: new Date().toISOString(),
    };
    const box = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
    return {
      state, dataLen: data.length, first: data[0]?.time, last: data[data.length - 1], barIntegrity,
      indicators: chart.getActiveIndicators().map((i) => ({ id: i.id, visible: i.visible, period: i.params?.period })),
      header: document.getElementById('live-title')?.textContent, price: document.getElementById('live-price')?.textContent,
      conn: document.getElementById('live-conn')?.textContent,
      overlayBox: box('#live-overlay'), sideBox: box('.live-side'), chartBox: box('#live-chart-host'), toolsBox: box('#live-tools'),
      tools: document.querySelectorAll('#live-overlay .live-tool-btn').length,
      pinnedRows: document.querySelectorAll('#live-overlay .live-row').length,
      liveScripts: performance.getEntriesByType('resource').filter((r) => r.name.includes('live-panel')).map((r) => r.name.split('/').pop()),
    };
  });
  check('3_打开实时看盘并载入MT5默认图', afterOpen.state.activeId === 'mt5:XAUUSD' && afterOpen.dataLen > 500 && afterOpen.header === 'XAUUSD', { state: afterOpen.state, dataLen: afterOpen.dataLen, header: afterOpen.header, price: afterOpen.price, conn: afterOpen.conn });
  check('3a_MT5十五分钟K线不重复且倒计时不超过一个周期', afterOpen.barIntegrity.duplicateCount === 0 && afterOpen.barIntegrity.strictlyIncreasing && Number.isFinite(afterOpen.barIntegrity.countdownSecFor15m) && afterOpen.barIntegrity.countdownSecFor15m <= 16 * 60, afterOpen.barIntegrity);
  check('4_EMA20与工具栏存在', afterOpen.indicators.some((i) => i.id === 'ema' && i.period === 20 && i.visible) && afterOpen.tools === 32, { indicators: afterOpen.indicators, tools: afterOpen.tools });
  check('5_布局尺寸合理', afterOpen.sideBox?.w === 292 && afterOpen.chartBox?.w > 1000 && afterOpen.chartBox?.h > 780 && afterOpen.overlayBox?.w === 1440, { side: afterOpen.sideBox, chart: afterOpen.chartBox, overlay: afterOpen.overlayBox, tools: afterOpen.toolsBox });
  check('6_按需加载了实时chunk', afterOpen.liveScripts.length >= 1, afterOpen.liveScripts);
  await page.screenshot({ path: path.join(ART, 'live-mode-dark.png') });

  // 快捷作图栏 + 左右面板显隐
  const quick = await ev(() => ({ visible: !document.getElementById('live-quickbar')?.classList.contains('live-hidden'), count: document.querySelectorAll('#live-quickbar [data-live-quick-tool]').length, labels: [...document.querySelectorAll('#live-quickbar [data-live-quick-tool]')].slice(0, 4).map((e) => e.dataset.liveQuickTool) }));
  await page.locator('#live-quickbar [data-live-quick-tool="trendLine"]').click();
  await page.waitForTimeout(250);
  const quickTool = await ev(() => ({ chartTool: window.__liveDesk.chart.getDrawingTool(), active: document.querySelector('#live-quickbar [data-live-quick-tool="trendLine"]')?.classList.contains('active'), leftActive: document.querySelector('#live-overlay .live-tools [data-live-tool="trendLine"]')?.classList.contains('active') }));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  const escState = await ev(() => ({ overlay: !!document.getElementById('live-overlay'), tool: window.__liveDesk.chart.getDrawingTool(), active: document.querySelector('#live-overlay .live-tool-btn.active')?.dataset.liveTool }));
  check('6a_快捷作图栏显示并可选中工具且Esc退出画图保留面板', quick.visible && quick.count === 12 && quickTool.chartTool === 'trendLine' && quickTool.active && quickTool.leftActive && escState.overlay && escState.tool === null && escState.active === 'select', { quick, quickTool, escState });

  const widthOpen = await ev(() => document.querySelector('#live-chart-host').getBoundingClientRect().width);
  await rightClickLive(page); await clickLiveMenu(page, '隐藏品种栏'); await page.waitForTimeout(300);
  const sideHidden = await ev(() => ({ sideDisplay: getComputedStyle(document.querySelector('.live-side')).display, chartW: document.querySelector('#live-chart-host').getBoundingClientRect().width, pressed: document.getElementById('live-toggle-side')?.getAttribute('aria-pressed'), saved: localStorage.getItem('trade-review-desk:live:ui:side-hidden-v1') }));
  await rightClickLive(page); await clickLiveMenu(page, '显示品种栏'); await page.waitForTimeout(300);
  await rightClickLive(page); await clickLiveMenu(page, '隐藏画图工具条'); await page.waitForTimeout(300);
  const toolsHidden = await ev(() => ({ toolsDisplay: getComputedStyle(document.querySelector('.live-tools')).display, chartW: document.querySelector('#live-chart-host').getBoundingClientRect().width, pressed: document.getElementById('live-toggle-tools')?.getAttribute('aria-pressed'), saved: localStorage.getItem('trade-review-desk:live:ui:tools-hidden-v1') }));
  await rightClickLive(page); await clickLiveMenu(page, '显示画图工具条'); await page.waitForTimeout(350);
  const widthRestored = await ev(() => document.querySelector('#live-chart-host').getBoundingClientRect().width);
  check('6b_品种栏与工具条可一键隐藏并恢复', sideHidden.sideDisplay === 'none' && sideHidden.chartW > widthOpen + 200 && sideHidden.saved === '1' && toolsHidden.toolsDisplay === 'none' && toolsHidden.chartW > widthOpen + 40 && toolsHidden.saved === '1' && Math.abs(widthRestored - widthOpen) < 2, { widthOpen, widthRestored, sideHidden, toolsHidden });

  // 品种栏宽度：拖动分隔条、范围限制、键盘微调、双击恢复默认，图表画布同步缩放（默认在右侧，向左拖变宽）
  const dragSide = async (dx) => {
    const rb = await page.locator('#live-side-resizer').boundingBox();
    const x = rb.x + rb.width / 2;
    const y = rb.y + Math.min(rb.height / 2, 300);
    const right = await ev(() => document.getElementById('live-overlay')?.classList.contains('live-side-right'));
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + (right ? -dx : dx), y, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(340);
  };
  const sideState = () => ev(() => {
    const box = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), w: Math.round(r.width) }; };
    const resizer = document.getElementById('live-side-resizer');
    const canvas = document.querySelector('#live-chart-host canvas');
    return {
      side: box('.live-side'), host: box('#live-chart-host'),
      right: document.getElementById('live-overlay')?.classList.contains('live-side-right'),
      rootW: Math.round(document.getElementById('live-overlay')?.getBoundingClientRect().width || 0),
      canvasW: canvas ? Math.round(canvas.getBoundingClientRect().width) : 0,
      saved: localStorage.getItem('trade-review-desk:live:ui:side-width-v1'),
      now: resizer?.getAttribute('aria-valuenow'), max: resizer?.getAttribute('aria-valuemax'),
      overlap: Math.round(document.querySelector('.live-brand')?.getBoundingClientRect().right - document.querySelector('#live-close')?.getBoundingClientRect().left),
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  const dragBy = async (selector, dx, dy = 0) => {
    const rb = await page.locator(selector).boundingBox();
    const x = rb.x + rb.width / 2;
    const y = rb.y + Math.min(rb.height / 2, 160);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(360);
  };
  await dragSide(88);
  const sideWide = await sideState();
  const sideAdjacent = sideWide.right ? (sideWide.host.x === 76 && sideWide.side.x + sideWide.side.w === sideWide.rootW) : sideWide.host.x === sideWide.side.x + sideWide.side.w + 76;
  check('6b1_拖动品种栏分隔条可调宽并同步缩放图表（默认右侧）', sideWide.right === true && sideWide.side.w === 380 && sideWide.saved === '380' && sideWide.now === '380' && Math.abs((widthOpen - sideWide.host.w) - 88) <= 1 && Math.abs(sideWide.canvasW - sideWide.host.w) <= 1 && sideAdjacent, { widthOpen, sideWide });
  await dragSide(400);
  const sideMax = await sideState();
  await dragSide(-500);
  const sideMin = await sideState();
  check('6b2_品种栏宽度被限制在220至520之间', sideMax.side.w === 520 && sideMax.saved === '520' && sideMax.now === '520' && sideMin.side.w === 220 && sideMin.saved === '220' && sideMin.now === '220' && sideMin.host.w > sideMax.host.w + 280 && sideMin.overlap < 0 && sideMin.docOverflow <= 1, { sideMax, sideMin });
  await page.locator('#live-side-resizer').dblclick(); await page.waitForTimeout(320);
  const sideReset = await sideState();
  check('6b3_双击分隔条恢复默认宽度', sideReset.side.w === 292 && sideReset.saved === null && sideReset.now === '292', sideReset);
  await page.locator('#live-side-resizer').focus();
  // 在右侧时，分隔条向左（ArrowLeft）才是变宽
  await page.keyboard.press(sideReset.right ? 'ArrowLeft' : 'ArrowRight'); await page.waitForTimeout(260);
  const sideKey = await sideState();
  check('6b4_聚焦分隔条可用方向键微调宽度', sideKey.side.w === 308 && sideKey.saved === '308' && sideKey.now === '308', sideKey);
  await page.locator('#live-side-resizer').dblclick(); await page.waitForTimeout(300);
  await dragSide(88);
  const sideBeforeClose = await sideState();
  check('6b5_关闭前已保存自定义宽度', sideBeforeClose.side.w === 380 && sideBeforeClose.saved === '380' && sideBeforeClose.now === '380', sideBeforeClose);

  // 右侧品种栏里的价格列：可单独拖动调宽、限制范围、键盘微调、双击恢复默认
  const priceColState = () => ev(() => {
    const px = (sel) => { const el = document.querySelector(sel); if (!el) return 0; return Math.round(el.getBoundingClientRect().width); };
    const resizer = document.getElementById('live-price-resizer');
    return {
      colW: px('.live-list-col-price'), mainW: px('.live-row-main'),
      nums: [...document.querySelectorAll('.live-row-nums')].slice(0, 4).map((el) => Math.round(el.getBoundingClientRect().width)),
      headerW: px('.live-list-head'),
      saved: localStorage.getItem('trade-review-desk:live:ui:price-col-width-v1'),
      now: resizer?.getAttribute('aria-valuenow'), max: resizer?.getAttribute('aria-valuemax'),
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  const priceBase = await priceColState();
  check('6b6_价格列默认74宽且所有行对齐', priceBase.colW === 74 && priceBase.saved === null && priceBase.now === '74' && priceBase.max === '180' && priceBase.nums.length >= 3 && priceBase.nums.every((w) => w === 74), priceBase);
  await dragBy('#live-price-resizer', -14);
  const priceWide = await priceColState();
  check('6b7_拖动价格列左边界可加宽并压缩品种名称区', priceWide.colW === 88 && priceWide.saved === '88' && priceWide.now === '88' && priceWide.nums.every((w) => w === 88) && Math.abs((priceBase.mainW - priceWide.mainW) - 14) <= 1, { priceBase, priceWide });
  await dragBy('#live-price-resizer', 300);
  const priceMin = await priceColState();
  await dragBy('#live-price-resizer', -500);
  const priceMax = await priceColState();
  check('6b8_价格列宽度限制在56至可用最大值', priceMin.colW === 56 && priceMin.saved === '56' && priceMin.now === '56' && priceMin.mainW > priceBase.mainW + 15 && priceMax.colW === 180 && priceMax.saved === '180' && priceMax.now === '180' && priceMax.mainW > 45 && Math.abs((priceBase.mainW - priceMax.mainW) - 106) <= 1 && priceMax.docOverflow <= 1, { priceMin, priceMax });
  await page.locator('#live-price-resizer').dblclick(); await page.waitForTimeout(320);
  const priceReset = await priceColState();
  check('6b9_双击价格列把手恢复默认宽度', priceReset.colW === 74 && priceReset.saved === null && priceReset.now === '74' && priceReset.mainW === priceBase.mainW, priceReset);
  await page.locator('#live-price-resizer').focus();
  await page.keyboard.press('ArrowLeft'); await page.waitForTimeout(260);
  const priceKey = await priceColState();
  check('6b10_价格列把手支持方向键微调', priceKey.colW === 90 && priceKey.saved === '90' && priceKey.now === '90' && Math.abs((priceBase.mainW - priceKey.mainW) - 16) <= 1, { priceBase, priceKey });
  await page.locator('#live-price-resizer').dblclick(); await page.waitForTimeout(280);
  await dragBy('#live-price-resizer', -14);
  const priceBeforeClose = await priceColState();
  check('6b11_关闭前记住价格列自定义宽度', priceBeforeClose.colW === 88 && priceBeforeClose.saved === '88' && priceBeforeClose.now === '88', priceBeforeClose);

  // 图表右侧价格轴：独立于品种栏价格列，同样可拖动/键盘微调/恢复自动
  const axisState = () => ev(() => {
    const chart = window.__liveDesk.chart;
    const host = document.getElementById('live-chart-host').getBoundingClientRect();
    const canvas = document.querySelector('#live-chart-host canvas').getBoundingClientRect();
    const resizer = document.getElementById('live-axis-resizer');
    const handle = resizer?.getBoundingClientRect();
    const vp = chart.viewport.getState();
    return {
      internal: Math.round(chart.priceAxisWidth), rectW: Math.round(vp.chartRect.width), hostW: Math.round(host.width), canvasW: Math.round(canvas.width),
      saved: localStorage.getItem('trade-review-desk:live:ui:chart-axis-width-v1'),
      now: resizer?.getAttribute('aria-valuenow'), min: resizer?.getAttribute('aria-valuemin'), max: resizer?.getAttribute('aria-valuemax'),
      cssVar: document.getElementById('live-overlay')?.style.getPropertyValue('--live-axis-width'),
      handleOffset: handle ? Math.round(handle.x + handle.width / 2 - (host.x + host.width - chart.priceAxisWidth)) : null,
      handleHidden: resizer?.classList.contains('live-hidden') || false,
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  const axisBase = await axisState();
  check('6b12_图表右侧价格轴把手上线且默认自动宽度', axisBase.internal === 70 && axisBase.rectW === axisBase.hostW - 70 && axisBase.saved === null && axisBase.now === '70' && axisBase.min === '58' && axisBase.max === '180' && axisBase.handleHidden === false && Math.abs(axisBase.handleOffset) <= 1 && Math.abs(axisBase.canvasW - axisBase.hostW) <= 1, axisBase);
  await dragBy('#live-axis-resizer', -14);
  const axisWide = await axisState();
  check('6b13_拖动图表价格轴边界可加宽并缩小绘图区', axisWide.internal === 84 && axisWide.saved === '84' && axisWide.now === '84' && axisWide.cssVar === '84px' && axisWide.rectW === axisWide.hostW - 84 && Math.abs(axisWide.handleOffset) <= 1, { axisBase, axisWide });
  await dragBy('#live-axis-resizer', 400);
  const axisMin = await axisState();
  await dragBy('#live-axis-resizer', -500);
  const axisMax = await axisState();
  check('6b14_图表价格轴宽度限制在58至180之间', axisMin.internal === 58 && axisMin.saved === '58' && axisMin.now === '58' && axisMin.rectW === axisMin.hostW - 58 && axisMax.internal === 180 && axisMax.saved === '180' && axisMax.now === '180' && axisMax.rectW === axisMax.hostW - 180 && Math.abs(axisMax.handleOffset) <= 1 && axisMax.docOverflow <= 1, { axisMin, axisMax });
  await page.locator('#live-axis-resizer').dblclick(); await page.waitForTimeout(380);
  const axisReset = await axisState();
  check('6b15_双击图表价格轴把手恢复自动宽度', axisReset.internal === 70 && axisReset.saved === null && axisReset.now === '70' && axisReset.rectW === axisReset.hostW - 70 && Math.abs(axisReset.handleOffset) <= 1, axisReset);
  await page.locator('#live-axis-resizer').focus();
  await page.keyboard.press('ArrowLeft'); await page.waitForTimeout(300);
  const axisKey = await axisState();
  check('6b16_图表价格轴把手支持方向键微调', axisKey.internal === 86 && axisKey.saved === '86' && axisKey.now === '86' && axisKey.rectW === axisKey.hostW - 86, axisKey);
  await page.locator('#live-axis-resizer').dblclick(); await page.waitForTimeout(340);
  await dragBy('#live-axis-resizer', 6);
  const axisBeforeClose = await axisState();
  check('6b17_关闭前记住图表价格轴自定义宽度', axisBeforeClose.internal === 64 && axisBeforeClose.saved === '64' && axisBeforeClose.now === '64' && axisBeforeClose.cssVar === '64px', axisBeforeClose);

  await page.click('#live-quickbar-edit'); await page.waitForTimeout(200);
  const pickerOpen = await ev(() => ({ open: !document.getElementById('live-quickpicker')?.classList.contains('live-hidden'), items: document.querySelectorAll('#live-quickpicker [data-live-pick-tool]').length }));
  await page.locator('#live-quickpicker [data-live-pick-tool="triangle"]').click(); await page.waitForTimeout(200);
  const added = await ev(() => ({ count: document.querySelectorAll('#live-quickbar [data-live-quick-tool]').length, hasTri: !!document.querySelector('#live-quickbar [data-live-quick-tool="triangle"]'), stored: JSON.parse(localStorage.getItem('trade-review-desk:favorite-tools') || '[]').includes('triangle') }));
  await page.locator('#live-quickpicker [data-live-pick-tool="triangle"]').click(); await page.waitForTimeout(200);
  const removed = await ev(() => ({ count: document.querySelectorAll('#live-quickbar [data-live-quick-tool]').length, hasTri: !!document.querySelector('#live-quickbar [data-live-quick-tool="triangle"]') }));
  await page.click('#live-quickpicker-close'); await page.waitForTimeout(200);
  check('6c_快捷栏可编辑常用工具并与复盘台共用收藏', pickerOpen.open && pickerOpen.items === 31 && added.count === 13 && added.hasTri && added.stored && removed.count === 12 && !removed.hasTri, { pickerOpen, added, removed });

  await page.click('#live-quickbar-collapse'); await page.waitForTimeout(200);
  const collapsed = await ev(() => ({ barHidden: document.getElementById('live-quickbar')?.classList.contains('live-hidden'), openVisible: !document.getElementById('live-quickbar-open')?.classList.contains('live-hidden'), saved: localStorage.getItem('trade-review-desk:live:ui:quickbar-visible-v1') }));
  await page.click('#live-quickbar-open'); await page.waitForTimeout(200);
  const expanded = await ev(() => ({ barVisible: !document.getElementById('live-quickbar')?.classList.contains('live-hidden'), openHidden: document.getElementById('live-quickbar-open')?.classList.contains('live-hidden'), saved: localStorage.getItem('trade-review-desk:live:ui:quickbar-visible-v1') }));
  check('6d_快捷作图栏可收起与展开', collapsed.barHidden && collapsed.openVisible && collapsed.saved === '0' && expanded.barVisible && expanded.openHidden && expanded.saved === '1', { collapsed, expanded });

  // 快捷画图栏横向 + 自由拖动：默认居中悬浮、工具单行、位置保存、弹层跟随、双击复位
  const quickState = () => ev(() => {
    const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) }; };
    const bar = document.getElementById('live-quickbar');
    const wrap = document.querySelector('.live-chart-wrap');
    const tools = [...document.querySelectorAll('#live-quickbar [data-live-quick-tool]')];
    return {
      bar: box(bar), wrap: box(wrap), grip: box(document.getElementById('live-quickbar-grip')),
      tools: tools.map((el) => box(el)),
      saved: localStorage.getItem('trade-review-desk:live:ui:quickbar-pos-v1'),
      transform: bar ? getComputedStyle(bar).transform : null,
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  const quickBase = await quickState();
  const quickDefaultCenter = Math.abs((quickBase.bar.x - quickBase.wrap.x) - (quickBase.wrap.right - quickBase.bar.right));
  check('6d1_快捷画图栏为横向悬浮且工具单行排列', quickBase.bar.w > 480 && quickBase.bar.h <= 50 && quickBase.bar.w > quickBase.bar.h * 8 && quickBase.tools.length === 12 && new Set(quickBase.tools.map((t) => t.y)).size === 1 && quickBase.tools.slice(1, 4).every((t, i, a) => t.x > (i === 0 ? quickBase.tools[0].x : a[i - 1].x)) && quickDefaultCenter <= 2 && quickBase.saved === null, { quickBase, quickDefaultCenter });
  await dragBy('#live-quickbar-grip', -140, 180);
  const quickMoved = await quickState();
  const quickMovedSaved = JSON.parse(quickMoved.saved || 'null');
  check('6d2_拖动把手可自由移动快捷栏并记住位置', Math.abs((quickMoved.bar.x - quickBase.bar.x) + 140) <= 2 && Math.abs((quickMoved.bar.y - quickBase.bar.y) - 180) <= 2 && quickMoved.bar.w > quickMoved.bar.h * 8 && quickMovedSaved?.x === quickMoved.bar.x - quickMoved.wrap.x && quickMovedSaved?.y === quickMoved.bar.y - quickMoved.wrap.y && quickMoved.transform === 'none' && quickMoved.bar.x >= quickMoved.wrap.x + 7 && quickMoved.bar.right <= quickMoved.wrap.right - 7 && quickMoved.bar.bottom <= quickMoved.wrap.bottom - 7, { quickBase, quickMoved, quickMovedSaved });
  await page.click('#live-quickbar-edit'); await page.waitForTimeout(280);
  const pickerAfterMove = await ev(() => {
    const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) }; };
    return { open: !document.getElementById('live-quickpicker')?.classList.contains('live-hidden'), picker: box(document.getElementById('live-quickpicker')), bar: box(document.getElementById('live-quickbar')), wrap: box(document.querySelector('.live-chart-wrap')) };
  });
  check('6d3_快捷栏移动后工具选择弹层仍贴近并完整显示', pickerAfterMove.open && pickerAfterMove.picker.w === 312 && pickerAfterMove.picker.x >= pickerAfterMove.wrap.x && pickerAfterMove.picker.right <= pickerAfterMove.wrap.right && pickerAfterMove.picker.y >= pickerAfterMove.wrap.y && pickerAfterMove.picker.bottom <= pickerAfterMove.wrap.bottom && (pickerAfterMove.picker.bottom <= pickerAfterMove.bar.y || pickerAfterMove.picker.y >= pickerAfterMove.bar.bottom), pickerAfterMove);
  await page.click('#live-quickpicker-close'); await page.waitForTimeout(220);
  await page.locator('#live-quickbar-grip').dblclick(); await page.waitForTimeout(340);
  const quickReset = await quickState();
  check('6d4_双击快捷栏把手恢复默认位置', Math.abs(quickReset.bar.x - quickBase.bar.x) <= 2 && Math.abs(quickReset.bar.y - quickBase.bar.y) <= 2 && quickReset.saved === null && quickReset.transform !== 'none', { quickBase, quickReset });
  await dragBy('#live-quickbar-grip', 160, 70);
  const quickBeforeClose = await quickState();
  const quickBeforeCloseSaved = JSON.parse(quickBeforeClose.saved || 'null');
  check('6d5_关闭前保存快捷栏自定义位置', Math.abs((quickBeforeClose.bar.x - quickBase.bar.x) - 160) <= 2 && Math.abs((quickBeforeClose.bar.y - quickBase.bar.y) - 70) <= 2 && quickBeforeCloseSaved?.x === quickBeforeClose.bar.x - quickBeforeClose.wrap.x && quickBeforeCloseSaved?.y === quickBeforeClose.bar.y - quickBeforeClose.wrap.y, { quickBase, quickBeforeClose, quickBeforeCloseSaved });
  await page.click('#live-quickbar-collapse'); await page.waitForTimeout(260);
  const collapsedAtCustom = await ev(() => {
    const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
    const wrap = box(document.querySelector('.live-chart-wrap'));
    const open = box(document.getElementById('live-quickbar-open'));
    return { open, wrap, visible: !document.getElementById('live-quickbar-open')?.classList.contains('live-hidden') };
  });
  await page.click('#live-quickbar-open'); await page.waitForTimeout(280);
  const quickExpandedAgain = await quickState();
  check('6d6_收起后的小铅笔留在快捷栏位置再展开不丢位', collapsedAtCustom.visible && collapsedAtCustom.open.w === 34 && Math.abs((collapsedAtCustom.open.x - collapsedAtCustom.wrap.x) - quickBeforeCloseSaved.x) <= 2 && Math.abs((collapsedAtCustom.open.y - collapsedAtCustom.wrap.y) - quickBeforeCloseSaved.y) <= 2 && Math.abs(quickExpandedAgain.bar.x - quickBeforeClose.bar.x) <= 2 && Math.abs(quickExpandedAgain.bar.y - quickBeforeClose.bar.y) <= 2, { collapsedAtCustom, quickBeforeCloseSaved, quickExpandedAgain });

  // 斐波那契：右键 → 设置… → 每个级别单独改颜色/显隐并随画线保存
  const fibPlot = await ev(() => { const r = document.querySelector('#live-overlay .tcw-chart-container')?.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const fibPt = (fx, fy) => [Math.round(fibPlot.x + fibPlot.w * fx), Math.round(fibPlot.y + fibPlot.h * fy)];
  await page.click('#live-quickbar [data-live-quick-tool="fibRetracement"]'); await page.waitForTimeout(150);
  await page.mouse.click(...fibPt(0.35, 0.72)); await page.waitForTimeout(200);
  await page.mouse.click(...fibPt(0.62, 0.32)); await page.waitForTimeout(500);
  await page.mouse.click(...fibPt(0.62, 0.32), { button: 'right' }); await page.waitForTimeout(350);
  await page.locator('.tcw-context-item:visible', { hasText: '设置' }).click(); await page.waitForTimeout(600);
  const fibModal = page.locator('.tcw-drawing-settings:visible');
  const fibModalText = (await fibModal.innerText()).replace(/\s+/g, ' ');
  const fibColor = fibModal.locator('input[type=color][aria-label="级别颜色 2"]');
  const fibColorCount = await fibColor.count();
  if (fibColorCount) {
    await fibColor.evaluate((el) => { el.value = '#ff00aa'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  }
  await fibModal.locator('input[type=checkbox][aria-label="显示此级别 3"]').uncheck();
  await fibModal.getByRole('button', { name: '确定' }).click(); await page.waitForTimeout(700);
  const fibResult = await ev(() => {
    const d = window.__liveDesk.chart.getDrawings().find((x) => x.type === 'fibRetracement');
    const levels = d?.options?.levels || [];
    const stored = JSON.parse(localStorage.getItem('trade-review-desk:live:drawings-v1:mt5:XAUUSD') || '[]').find((x) => x.type === 'fibRetracement');
    return { type: d?.type, color: levels.find((l) => l.value === 0.236)?.color, hidden: levels.find((l) => l.value === 0.382)?.visible === false, storedColor: (stored?.options?.levels || []).find((l) => l.value === 0.236)?.color };
  });
  check('6e_斐波那契每个级别可单独改颜色并保存', fibModalText.includes('级别') && fibColorCount === 1 && fibResult.type === 'fibRetracement' && fibResult.color === '#ff00aa' && fibResult.hidden && fibResult.storedColor === '#ff00aa', { title: fibModalText.slice(0, 140), fibColorCount, fibResult });
  await ev(() => { const c = window.__liveDesk.chart; for (const d of c.getDrawings()) c.removeDrawing(d.id); });
  await page.waitForTimeout(500);

  // 键盘上下键：按当前可见列表（这里为自选）切换上一/下一个品种，输入框聚焦时不抢键
  await ev(() => { try { (document.activeElement)?.blur?.(); } catch { /* ignore */ } });
  const keyState = () => ev(() => ({
    activeId: window.__liveDesk.getState().activeId, header: document.getElementById('live-title')?.textContent,
    activeRow: document.querySelector('#live-overlay .live-row.active')?.dataset.rowId,
    loadingHidden: document.getElementById('live-loading')?.classList.contains('live-hidden'),
  }));
  await page.keyboard.press('ArrowUp'); await page.waitForTimeout(300);
  const keyTop = await keyState();
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => window.__liveDesk?.getState().activeId === 'mt5:EURUSD' && document.getElementById('live-loading')?.classList.contains('live-hidden') && window.__liveDesk.chart?.getData().length > 100, null, { timeout: 30000 });
  await page.waitForTimeout(350);
  const keyDown = await keyState();
  await page.keyboard.press('ArrowUp');
  await page.waitForFunction(() => window.__liveDesk?.getState().activeId === 'mt5:XAUUSD' && document.getElementById('live-loading')?.classList.contains('live-hidden') && window.__liveDesk.chart?.getData().length > 100, null, { timeout: 30000 });
  await page.waitForTimeout(350);
  const keyUp = await keyState();
  check('6f_键盘上下键按自选顺序切换品种', keyTop.activeId === 'mt5:XAUUSD' && keyDown.activeId === 'mt5:EURUSD' && keyDown.header === 'EUR/USD' && keyDown.activeRow === 'mt5:EURUSD' && keyDown.loadingHidden && keyUp.activeId === 'mt5:XAUUSD' && keyUp.header === 'XAUUSD' && keyUp.activeRow === 'mt5:XAUUSD' && keyUp.loadingHidden, { keyTop, keyDown, keyUp });

  // 切到币安 BTCUSDT：验证秒级实时
  await page.locator('#live-overlay .live-row[data-row-id="binance:BTCUSDT"] .live-row-main').click();
  await page.waitForFunction(() => window.__liveDesk.getState().activeId === 'binance:BTCUSDT' && window.__liveDesk.chart.getData().length > 500, null, { timeout: 30000 });
  await page.waitForTimeout(1200);
  const sampleA = await ev(() => {
    const d = window.__liveDesk.chart.getData();
    return { last: d[d.length - 1], price: document.getElementById('live-price')?.textContent, tf: window.__liveDesk.chart.getTimeframe?.() || window.__liveDesk.getState().timeframe, count: d.length, header: document.getElementById('live-title')?.textContent, axisWidth: Math.round(window.__liveDesk.chart.priceAxisWidth) };
  });
  const reqStart = liveRequests.length;
  await page.waitForTimeout(6800);
  const sampleB = await ev(() => {
    const d = window.__liveDesk.chart.getData();
    return { last: d[d.length - 1], price: document.getElementById('live-price')?.textContent, conn: document.getElementById('live-conn')?.textContent, indicators: window.__liveDesk.chart.getActiveIndicators().map((i) => i.id), draws: window.__liveDesk.getState().drawings };
  });
  const newReqs = liveRequests.slice(reqStart);
  const lastReqs = newReqs.filter((r) => r.url.includes('/api/live/last') && r.url.includes('BTCUSDT') && r.status === 200);
  const quoteReqs = newReqs.filter((r) => r.url.includes('/api/live/quotes') && r.status === 200);
  // 几秒内价格恰好没动时，当前 K 线的成交量/逐笔数仍会随实时轮询增加，同样说明秒级更新在工作
  const changed = sampleA.last.close !== sampleB.last.close || sampleA.last.time !== sampleB.last.time || sampleA.price !== sampleB.price || sampleA.last.volume !== sampleB.last.volume || sampleA.last.tickCount !== sampleB.last.tickCount;
  check('7_切换到币安BTC永续并秒级更新且保留图表价格轴宽度', sampleA.header === 'BTC/USDT' && changed && lastReqs.length >= 2 && quoteReqs.length >= 1 && sampleA.axisWidth === 64, { sampleA, sampleB, lastReqCount: lastReqs.length, quoteReqCount: quoteReqs.length, changed });

  // 画线：趋势线 + 水平线
  const plot = await ev(() => { const r = document.querySelector('#live-overlay .tcw-chart-container')?.getBoundingClientRect() || document.querySelector('#live-chart-host')?.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const pt = (fx, fy) => [Math.round(plot.x + plot.w * fx), Math.round(plot.y + plot.h * fy)];
  await page.click('#live-overlay [data-live-tool="trendLine"]');
  await page.waitForTimeout(150);
  await page.mouse.click(...pt(0.30, 0.68));
  await page.waitForTimeout(220);
  await page.mouse.click(...pt(0.58, 0.36));
  await page.waitForTimeout(450);
  await page.click('#live-overlay [data-live-tool="horizontalLine"]');
  await page.waitForTimeout(150);
  await page.mouse.click(...pt(0.5, 0.48));
  await page.waitForTimeout(600);
  const drawn = await ev(() => {
    const chart = window.__liveDesk.chart;
    const list = chart.getDrawings();
    return { types: list.map((d) => d.type), anchors: list[0]?.anchors, stored: JSON.parse(localStorage.getItem('trade-review-desk:live:drawings-v1:binance:BTCUSDT') || '[]').length, activeTool: document.querySelector('#live-overlay .live-tool-btn.active')?.dataset.liveTool };
  });
  check('8_实时图上画线并自动保存', drawn.types.includes('trendLine') && drawn.types.includes('horizontalLine') && drawn.stored === 2 && drawn.anchors?.[0]?.time, drawn);

  // 周期切换保留画线
  await page.click('#live-overlay [data-live-tf="4h"]');
  await page.waitForTimeout(2200);
  const tf4 = await ev(() => ({ tf: window.__liveDesk.chart.getTimeframe?.() || window.__liveDesk.getState().timeframe, types: window.__liveDesk.chart.getDrawings().map((d) => d.type), ema: window.__liveDesk.chart.getActiveIndicators().map((i) => i.id), count: window.__liveDesk.chart.getData().length }));
  check('9_切4H保留画线和EMA', tf4.tf === '4h' && tf4.types.length === 2 && tf4.ema.filter((x) => x === 'ema').length === 1 && tf4.count > 500, tf4);

  // EMA 显隐
  await rightClickLive(page); await clickLiveMenu(page, '隐藏 EMA20');
  await page.waitForTimeout(250);
  const emaOff = await ev(() => ({ pressed: String(window.__liveDesk.chart.getActiveIndicators().some((i) => i.id === 'ema' && i.visible)), ind: window.__liveDesk.chart.getActiveIndicators().map((i) => ({ id: i.id, visible: i.visible })) }));
  await rightClickLive(page); await clickLiveMenu(page, '显示 EMA20');
  await page.waitForTimeout(250);
  const emaOn = await ev(() => ({ pressed: String(window.__liveDesk.chart.getActiveIndicators().some((i) => i.id === 'ema' && i.visible)), ind: window.__liveDesk.chart.getActiveIndicators().map((i) => ({ id: i.id, visible: i.visible })) }));
  check('10_EMA20可显隐', emaOff.pressed === 'false' && emaOn.pressed === 'true' && emaOn.ind.some((i) => i.id === 'ema' && i.visible), { emaOff, emaOn });

  // 搜索 + 全部品种 + 加自选
  await page.fill('#live-search', 'USDTRY');
  await page.waitForTimeout(350);
  const searchActiveBefore = await ev(() => ({ id: window.__liveDesk.getState().activeId, focused: document.activeElement?.id }));
  await page.keyboard.press('ArrowDown'); await page.waitForTimeout(350);
  const searchActiveAfter = await ev(() => ({ id: window.__liveDesk.getState().activeId, focused: document.activeElement?.id }));
  const searchRows = await ev(() => [...document.querySelectorAll('#live-overlay .live-row-code')].slice(0, 8).map((e) => e.textContent));
  await page.locator('#live-overlay .live-row[data-row-id="mt5:USDTRY"] .live-star').click();
  await page.waitForTimeout(350);
  const pinnedNow = await ev(() => window.__liveDesk.getState().pinned);
  await page.click('#live-search-clear');
  await page.click('#live-tab-all');
  await page.waitForTimeout(500);
  const allState = await ev(() => ({ rows: document.querySelectorAll('#live-overlay .live-row').length, groups: [...document.querySelectorAll('#live-overlay .live-group-head')].map((e) => e.querySelector('.live-group-name')?.textContent), tab: document.getElementById('live-tab-all')?.className, scrollH: document.getElementById('live-list')?.scrollHeight, clientH: document.getElementById('live-list')?.clientHeight, foldbar: !document.getElementById('live-foldbar')?.classList.contains('live-hidden') }));
  const allGroupNames = ['外汇 · 美元相关', '贵金属 · MT5', '原油 · MT5', '指数 · MT5', '虚拟币 · 币安永续', '传统品种 · 币安 TradFi'];
  check('11_搜索与全部品种目录（精简后 6 个可折叠分类、默认全展开）且输入框内方向键不切品种', searchRows.includes('USD/TRY') && pinnedNow.includes('mt5:USDTRY') && allState.rows >= 100 && allState.groups.length === 6 && allGroupNames.every((name) => allState.groups.includes(name)) && allState.foldbar === true && allState.scrollH > allState.clientH && searchActiveBefore.focused === 'live-search' && searchActiveAfter.id === searchActiveBefore.id && searchActiveAfter.focused === 'live-search', { searchRows, added: pinnedNow.includes('mt5:USDTRY'), searchActiveBefore, searchActiveAfter, ...allState });

  // 切回自选，打开刚加入自选的 MT5 美元交叉盘（USDTRY）
  await page.click('#live-tab-pinned');
  await page.waitForTimeout(300);
  await page.locator('#live-overlay .live-row[data-row-id="mt5:USDTRY"] .live-row-main').click();
  await page.waitForFunction(() => window.__liveDesk.getState().activeId === 'mt5:USDTRY' && window.__liveDesk.chart.getData().length > 500, null, { timeout: 30000 });
  await page.waitForTimeout(900);
  const mt5Cross = await ev(() => ({ state: window.__liveDesk.getState(), header: document.getElementById('live-title')?.textContent, dataLen: window.__liveDesk.chart.getData().length, drawings: window.__liveDesk.chart.getDrawings().length, price: document.getElementById('live-price')?.textContent, conn: document.getElementById('live-conn')?.textContent }));
  check('12_切换到自选MT5品种正常', mt5Cross.header === 'USD/TRY' && mt5Cross.dataLen > 500 && mt5Cross.drawings === 0, mt5Cross);

  // 切回 BTC：画线恢复
  await page.locator('#live-overlay .live-row[data-row-id="binance:BTCUSDT"] .live-row-main').click();
  await page.waitForFunction(() => window.__liveDesk.getState().activeId === 'binance:BTCUSDT' && window.__liveDesk.chart.getData().length > 500, null, { timeout: 30000 });
  await page.waitForTimeout(700);
  const restored = await ev(() => ({ types: window.__liveDesk.chart.getDrawings().map((d) => d.type), tf: window.__liveDesk.getState().timeframe, price: document.getElementById('live-price')?.textContent }));
  check('13_切回后恢复BTC画线', restored.types.length === 2 && restored.types.includes('trendLine') && restored.tf === '4h', restored);

  // 关闭释放 & 再打开恢复
  await page.click('#live-close');
  await page.waitForFunction(() => !document.getElementById('live-overlay') && !window.__liveDesk, null, { timeout: 8000 });
  const released = await ev(() => ({ overlay: !!document.getElementById('live-overlay'), reviewChart: !!window.__reviewDesk?.chart, bodyChildren: document.body.children.length }));
  await page.waitForTimeout(250);
  const releaseReqs = liveRequests.filter((r) => r.url.includes('/api/live/release'));
  check('14_关闭后销毁面板并释放worker', released.overlay === false && released.reviewChart === true && releaseReqs.length >= 1, { ...released, releaseReqs: releaseReqs.length });

  await page.click('#btn-live');
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await page.waitForTimeout(1100);
  const reopened = await ev(() => {
    const resizer = document.getElementById('live-side-resizer');
    const host = document.getElementById('live-chart-host')?.getBoundingClientRect();
    const canvas = document.querySelector('#live-chart-host canvas')?.getBoundingClientRect();
    const wrap = document.querySelector('.live-chart-wrap')?.getBoundingClientRect();
    const bar = document.getElementById('live-quickbar')?.getBoundingClientRect();
    const priceResizer = document.getElementById('live-price-resizer');
    const axisResizer = document.getElementById('live-axis-resizer');
    const chart = window.__liveDesk.chart;
    const quickSaved = JSON.parse(localStorage.getItem('trade-review-desk:live:ui:quickbar-pos-v1') || 'null');
    return {
      state: window.__liveDesk.getState(), types: window.__liveDesk.chart.getDrawings().map((d) => d.type),
      header: document.getElementById('live-title')?.textContent, tf: window.__liveDesk.getState().timeframe,
      sideW: Math.round(document.querySelector('.live-side')?.getBoundingClientRect().width || 0),
      sideSaved: localStorage.getItem('trade-review-desk:live:ui:side-width-v1'), sideNow: resizer?.getAttribute('aria-valuenow'),
      hostW: Math.round(host?.width || 0), canvasW: Math.round(canvas?.width || 0),
      priceColW: Math.round(document.querySelector('.live-list-col-price')?.getBoundingClientRect().width || 0),
      priceColSaved: localStorage.getItem('trade-review-desk:live:ui:price-col-width-v1'), priceColNow: priceResizer?.getAttribute('aria-valuenow'),
      axisInternal: Math.round(chart.priceAxisWidth), axisRectW: Math.round(chart.viewport.getState().chartRect.width),
      axisSaved: localStorage.getItem('trade-review-desk:live:ui:chart-axis-width-v1'), axisNow: axisResizer?.getAttribute('aria-valuenow'),
      axisCssVar: document.getElementById('live-overlay')?.style.getPropertyValue('--live-axis-width'),
      axisHandleHidden: axisResizer?.classList.contains('live-hidden') || false,
      quickSaved, quickRel: bar && wrap ? { x: Math.round(bar.x - wrap.x), y: Math.round(bar.y - wrap.y) } : null,
      quickW: Math.round(bar?.width || 0), quickH: Math.round(bar?.height || 0),
    };
  });
  check('15_重新打开恢复品种周期画线与各列/快捷栏自定义设置', reopened.state.activeId === 'binance:BTCUSDT' && reopened.header === 'BTC/USDT' && reopened.tf === '4h' && reopened.types.length === 2 && reopened.sideW === 380 && reopened.sideSaved === '380' && reopened.sideNow === '380' && Math.abs(reopened.canvasW - reopened.hostW) <= 1 && reopened.priceColW === 88 && reopened.priceColSaved === '88' && reopened.priceColNow === '88' && reopened.axisInternal === 64 && reopened.axisSaved === '64' && reopened.axisNow === '64' && reopened.axisCssVar === '64px' && reopened.axisRectW === reopened.hostW - 64 && reopened.axisHandleHidden === false && reopened.quickW > reopened.quickH * 8 && reopened.quickSaved?.x === reopened.quickRel?.x && reopened.quickSaved?.y === reopened.quickRel?.y, reopened);

  // 窗口变窄时临时收窄以给图表留空间，窗口恢复后还原用户设定；双击回到默认
  await page.screenshot({ path: path.join(ART, 'live-mode-reopened.png') });
  await dragSide(400);
  await page.setViewportSize({ width: 1000, height: 800 }); await page.waitForTimeout(500);
  const sideSmall = await sideState();
  await page.setViewportSize({ width: 1440, height: 900 }); await page.waitForTimeout(500);
  const sideRestored = await sideState();
  await page.locator('#live-side-resizer').dblclick(); await page.waitForTimeout(300);
  const sideFinal = await sideState();
  await page.setViewportSize({ width: 1000, height: 800 }); await page.waitForTimeout(450);
  const sideDefaultSmall = await sideState();
  await page.setViewportSize({ width: 1440, height: 900 }); await page.waitForTimeout(450);
  const sideDefaultWide = await sideState();
  check('15a_窄窗口自动限制品种栏宽度且恢复窗口后还原用户宽度', sideSmall.side.w === 440 && sideSmall.saved === '520' && sideSmall.max === '440' && Math.abs(sideSmall.canvasW - sideSmall.host.w) <= 1 && sideRestored.side.w === 520 && sideRestored.saved === '520' && sideRestored.max === '520' && sideFinal.side.w === 292 && sideFinal.saved === null && sideDefaultSmall.side.w === 252 && sideDefaultSmall.saved === null && sideDefaultSmall.now === '252' && sideDefaultWide.side.w === 292 && sideDefaultWide.docOverflow <= 1, { sideSmall, sideRestored, sideFinal, sideDefaultSmall, sideDefaultWide });
  await page.locator('#live-quickbar-grip').dblclick(); await page.waitForTimeout(340);
  await page.locator('#live-axis-resizer').dblclick(); await page.waitForTimeout(380);
  await page.locator('#live-price-resizer').dblclick(); await page.waitForTimeout(300);
  const uiDefaults = await ev(() => {
    const box = (el) => { const r = el?.getBoundingClientRect(); return r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) } : null; };
    const wrap = box(document.querySelector('.live-chart-wrap'));
    const bar = box(document.getElementById('live-quickbar'));
    const hostW = Math.round(document.getElementById('live-chart-host')?.getBoundingClientRect().width || 0);
    const axisResizer = document.getElementById('live-axis-resizer');
    const chart = window.__liveDesk.chart;
    return {
      bar, wrap, barGapDiff: bar && wrap ? Math.abs((bar.x - wrap.x) - (wrap.right - bar.right)) : 99,
      quickSaved: localStorage.getItem('trade-review-desk:live:ui:quickbar-pos-v1'),
      priceColW: Math.round(document.querySelector('.live-list-col-price')?.getBoundingClientRect().width || 0),
      priceColSaved: localStorage.getItem('trade-review-desk:live:ui:price-col-width-v1'),
      axisInternal: Math.round(chart.priceAxisWidth), axisRectW: Math.round(chart.viewport.getState().chartRect.width),
      axisNow: axisResizer?.getAttribute('aria-valuenow'), axisSaved: localStorage.getItem('trade-review-desk:live:ui:chart-axis-width-v1'),
      hostW,
    };
  });
  check('15b_快捷栏、价格列与图表价格轴双击把手可恢复默认', uiDefaults.quickSaved === null && uiDefaults.barGapDiff <= 2 && uiDefaults.priceColW === 74 && uiDefaults.priceColSaved === null && uiDefaults.axisSaved === null && uiDefaults.axisNow === String(uiDefaults.axisInternal) && uiDefaults.axisRectW === uiDefaults.hostW - uiDefaults.axisInternal, uiDefaults);
  const layoutOverflow = await ev(() => ({ doc: document.documentElement.scrollWidth - window.innerWidth, bar: (() => { const el = document.querySelector('#live-overlay .live-chartbar'); return { sw: el?.scrollWidth, cw: el?.clientWidth }; })() }));
  check('16_实时面板无页面溢出', layoutOverflow.doc <= 1, layoutOverflow);

  const failedApi = liveRequests.filter((r) => r.status >= 500 || r.status === 404);
  check('17_全程无控制台与接口错误', errors.length === 0 && failedApi.length === 0, { errors, failedApi: failedApi.slice(0, 5) });
} catch (error) {
  check('FATAL', false, error?.stack || String(error));
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n==== ${results.length - failed.length}/${results.length} passed ====`);
if (failed.length) {
  console.log('FAILED:', failed.map((f) => f.name).join(', '));
  process.exitCode = 1;
}
