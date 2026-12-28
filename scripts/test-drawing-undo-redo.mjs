/**
 * 画线撤销 / 重做（Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z）端到端测试 —— 复盘台主图 + 实时看盘。
 * 运行：node scripts/test-drawing-undo-redo.mjs   （默认 http://127.0.0.1:4173/，可用 REVIEW_DESK_URL 覆盖）
 *
 * 覆盖：
 *   主图：画两条线 → 一次 Ctrl+Z 只撤一条（修复「一次撤两步」）→ 撤到空后不再撤指标（EMA/时段标记还在）→ Ctrl+Y / Ctrl+Shift+Z 重做
 *        拖动后撤销回原位；「清空」整批撤销；撤销后自动保存，刷新页面仍在
 *   实时看盘：画线进行中 Ctrl+Z 撤掉刚放下的锚点；画完撤销 / 重做；改颜色撤销 / 重做；拖动撤销 / 重做；
 *        搜索框里 Ctrl+Z 走文字撤销不动画线；切换品种后历史重置、不会误撤旧图；画线自动本地保存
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

const LIVE_DRAW_PREFIX = 'trade-review-desk:live:drawings-v1:';
const MAIN_LAYOUT_KEY = 'trade-review-desk:layout:XAUUSDT';

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
const wait = (ms) => page.waitForTimeout(ms);
const ev = (fn, arg) => page.evaluate(fn, arg);

const mainState = () => ev(() => {
  const c = window.__reviewDesk.chart;
  return {
    n: c.getDrawings().length,
    types: c.getDrawings().map((d) => d.type),
    first: c.getDrawings().map((d) => (d.anchors?.[0] ? Math.round(d.anchors[0].price * 100) / 100 : null)),
    ind: c.getActiveIndicators().map((i) => i.id + ':' + i.visible),
    toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent),
  };
});
const liveState = () => ev(() => {
  const d = window.__liveDesk;
  const c = d.chart;
  const id = d.getState().activeId;
  return {
    id,
    n: c.getDrawings().length,
    types: c.getDrawings().map((x) => x.type),
    first: c.getDrawings().map((x) => (x.anchors?.[0] ? Math.round(x.anchors[0].price * 100) / 100 : null)),
    colors: c.getDrawings().map((x) => x.style?.color || ''),
    ind: c.getActiveIndicators().map((i) => i.id + ':' + i.visible),
    tool: c.getDrawingTool?.() ?? null,
    stored: localStorage.getItem('trade-review-desk:live:drawings-v1:' + id) || '',
    overlay: !!document.getElementById('live-overlay'),
  };
});
/** 画一条两点的 trendLine（实时看盘与主图都用同一个函数，按当前图表容器坐标点击） */
async function drawTrend(containerSel, toolSel, a, b) {
  const plot = await ev((sel) => {
    const el = document.querySelector(sel);
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  }, containerSel);
  const pt = (fx, fy) => [Math.round(plot.x + plot.w * fx), Math.round(plot.y + plot.h * fy)];
  await page.click(toolSel);
  await wait(220);
  await page.mouse.click(...pt(a[0], a[1]));
  await wait(260);
  await page.mouse.click(...pt(b[0], b[1]));
  await wait(680);
  return { pt, plot };
}

try {
  /* ══════════════ 一、复盘台主图 ══════════════ */
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(500);
  await page.click('#btn-empty-demo');
  await page.waitForFunction(() => window.__reviewDesk.datasets.size > 0, null, { timeout: 20000 });
  await wait(1300);
  await ev(() => localStorage.removeItem('trade-review-desk:layout:XAUUSDT'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await page.waitForFunction(() => window.__reviewDesk.datasets.size > 0, null, { timeout: 20000 });
  await wait(1300);

  let s = await mainState();
  check('1_主图基线：无画线，EMA 与时段标记都在', s.n === 0 && s.ind.includes('ema:true') && s.ind.includes('sessionMarks:true'), s);

  const lineA = await drawTrend('.tcw-chart-container', '.tool-btn[data-tool="trendLine"]', [0.35, 0.70], [0.62, 0.38]);
  await page.click('.tool-btn[data-tool="horizontalLine"]'); await wait(220);
  await page.mouse.click(...lineA.pt(0.5, 0.5)); await wait(680);
  s = await mainState();
  check('2_主图画出 trendLine + horizontalLine 两条', s.n === 2 && s.types[0] === 'trendLine' && s.types[1] === 'horizontalLine', s);

  await page.keyboard.press('Control+z'); await wait(520);
  s = await mainState();
  check('3_主图按一次 Ctrl+Z 只撤最后一步（horizontalLine 消失，trendLine 保留）', s.n === 1 && s.types[0] === 'trendLine', s);

  await page.keyboard.press('Control+z'); await wait(520);
  s = await mainState();
  check('4_再按 Ctrl+Z：画线撤空', s.n === 0, s);

  await page.keyboard.press('Control+z'); await wait(520);
  s = await mainState();
  check('5_撤空后再按 Ctrl+Z：提示没有可撤销，EMA / 时段标记不被撤掉', s.n === 0 && s.ind.includes('ema:true') && s.ind.includes('sessionMarks:true') && s.toasts.some((t) => t.includes('没有可撤销')), s);

  await page.keyboard.press('Control+y'); await wait(520);
  s = await mainState();
  const afterFirstRedo = s;
  check('6_Ctrl+Y 重做第一步：trendLine 回来', s.n === 1 && s.types[0] === 'trendLine', s);

  await page.keyboard.press('Control+y'); await wait(520);
  s = await mainState();
  check('7_再按 Ctrl+Y：horizontalLine 也回来', s.n === 2 && s.types[1] === 'horizontalLine', s);

  // 拖动 trendLine 的中段
  const mid = lineA.pt(0.485, 0.54);
  const beforeDragPrice = s.first[0];
  await page.mouse.move(...mid); await wait(220);
  await page.mouse.down(); await wait(140);
  await page.mouse.move(mid[0] + 60, mid[1] + 30, { steps: 8 }); await wait(140);
  await page.mouse.up(); await wait(650);
  s = await mainState();
  const draggedPrice = s.first[0];
  check('8_主图拖动 trendLine：位置改变、仍在图元列表', s.n === 2 && draggedPrice !== beforeDragPrice, { beforeDragPrice, draggedPrice });

  await page.keyboard.press('Control+z'); await wait(560);
  s = await mainState();
  check('9_拖动后 Ctrl+Z：回到拖动前的位置，线没有被整条撤掉', s.n === 2 && s.first[0] === beforeDragPrice, { expect: beforeDragPrice, got: s.first[0], n: s.n });

  await page.keyboard.press('Control+Shift+z'); await wait(560);
  s = await mainState();
  check('10_Ctrl+Shift+Z 重做拖动：位置回到拖动后', s.n === 2 && s.first[0] === draggedPrice, { expect: draggedPrice, got: s.first[0] });
  await page.keyboard.press('Control+z'); await wait(560);

  // 整个清除 → 撤销恢复
  page.once('dialog', (d) => d.accept());
  await page.click('#btn-clear'); await wait(650);
  s = await mainState();
  const cleared = s;
  await page.keyboard.press('Control+z'); await wait(650);
  s = await mainState();
  check('11_「清空画线」后 Ctrl+Z 整批恢复两条线', cleared.n === 0 && s.n === 2 && s.types.join(',') === 'trendLine,horizontalLine', { cleared: cleared.n, restored: s.n, types: s.types });

  await wait(900);
  const storedMain = await ev((k) => {
    const raw = localStorage.getItem(k) || '';
    let n = -1;
    try {
      const obj = JSON.parse(raw);
      const walk = (node) => {
        if (Array.isArray(node)) { if (node.some((x) => x && typeof x === 'object' && x.type && x.anchors)) return node.length; return node.reduce((a, x) => a + walk(x), 0); }
        if (node && typeof node === 'object') return Object.values(node).reduce((a, x) => a + walk(x), 0);
        return 0;
      };
      n = walk(obj);
    } catch { n = -1; }
    return { len: raw.length, drawings: n };
  }, MAIN_LAYOUT_KEY);
  check('12_撤销后的画线已写入本地布局', storedMain.len > 0 && storedMain.drawings === 2, storedMain);

  await page.screenshot({ path: path.join(ART, 'undo-redo-main-restored.png') });

  // 刷新页面：仓位仍在
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart && window.__reviewDesk.datasets.size > 0, null, { timeout: 25000 });
  let restoredAfterReload = false;
  try {
    await page.waitForFunction(() => window.__reviewDesk.chart.getDrawings().length === 2, null, { timeout: 12000 });
    restoredAfterReload = true;
  } catch { restoredAfterReload = false; }
  s = await mainState();
  check('13_刷新页面后仍保留撤销恢复的两条画线', restoredAfterReload && s.n === 2 && s.types.join(',') === 'trendLine,horizontalLine', s);

  /* ══════════════ 二、实时看盘 ══════════════ */
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 15000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await wait(1100);
  // 清掉上一次可能残留的实时画线（独立 storage key）
  await ev((p) => { for (const k of Object.keys(localStorage)) if (k.startsWith(p)) localStorage.removeItem(k); }, LIVE_DRAW_PREFIX);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(400);
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 15000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await wait(1100);

  const LIVE_PLOT = '#live-overlay .tcw-chart-container';
  const livePlot = await ev((sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, LIVE_PLOT);
  const lpt = (fx, fy) => [Math.round(livePlot.x + livePlot.w * fx), Math.round(livePlot.y + livePlot.h * fy)];

  s = await liveState();
  // 2026-12-22 晚：图表底部的快捷键提示条已按需求移除，面板仍然正常打开、EMA 在、无画线
  check('14_实时看盘基线：无画线、EMA 在、面板已打开且底部提示条不再显示', s.n === 0 && s.ind.includes('ema:true') && s.overlay === true && (await ev(() => !document.getElementById('live-hint'))), { n: s.n, ind: s.ind, overlay: s.overlay });

  // 画线进行中：只点第一个锚点后 Ctrl+Z
  await page.click('#live-overlay [data-live-tool="trendLine"]'); await wait(220);
  await page.mouse.click(...lpt(0.30, 0.65)); await wait(320);
  const draftBefore = await ev(() => { const dm = window.__liveDesk.chart.drawingManager; return { state: dm?.state, anchors: dm?.creator?.current?.anchors?.length ?? null }; });
  await page.keyboard.press('Control+z'); await wait(420);
  const draftAfter = await ev(() => { const dm = window.__liveDesk.chart.drawingManager; return { state: dm?.state, hasCurrent: !!dm?.creator?.current, n: window.__liveDesk.chart.getDrawings().length }; });
  s = await liveState();
  check('15_实时图画线进行中按 Ctrl+Z：撤掉刚放下的锚点（不撤已完成的画线、面板保留）', draftBefore.state === 'creating' && draftBefore.anchors === 1 && draftAfter.state === 'creating' && !draftAfter.hasCurrent && draftAfter.n === 0 && s.overlay && s.tool === 'trendLine', { draftBefore, draftAfter, overlay: s.overlay });
  await page.keyboard.press('Escape'); await wait(260);

  // 正式画一条
  const liveLine = await drawTrend(LIVE_PLOT, '#live-overlay [data-live-tool="trendLine"]', [0.30, 0.65], [0.50, 0.40]);
  await wait(500);
  s = await liveState();
  const drawnPrice = s.first[0];
  check('16_实时图画好一条 trendLine 并本地保存', s.n === 1 && s.types[0] === 'trendLine' && s.stored.length > 0, { n: s.n, first: s.first, storedLen: s.stored.length });
  await page.screenshot({ path: path.join(ART, 'undo-redo-live-drawn.png') });

  await page.keyboard.press('Control+z'); await wait(520);
  s = await liveState();
  check('17_实时图按 Ctrl+Z：画线撤回，本地保存同步清除', s.n === 0 && s.stored === '', { n: s.n, storedLen: s.stored.length });

  await page.keyboard.press('Control+z'); await wait(520);
  s = await liveState();
  check('18_实时图撤空后再按 Ctrl+Z：EMA 不被撤掉、画线仍为 0', s.n === 0 && s.ind.includes('ema:true'), { n: s.n, ind: s.ind });

  await page.keyboard.press('Control+y'); await wait(520);
  s = await liveState();
  check('19_实时图 Ctrl+Y：画线重做回来且重新保存', s.n === 1 && s.first[0] === drawnPrice && s.stored.length > 0, { n: s.n, first: s.first, storedLen: s.stored.length });

  // 改样式（颜色）→ 撤销 / 重做
  await ev(() => { const c = window.__liveDesk.chart; const d = c.getDrawings()[0]; c.updateDrawing(d.id, { style: { ...d.style, color: '#ff8800' } }); });
  await wait(560);
  s = await liveState();
  check('20_实时图改线颜色为 #ff8800', s.colors[0] === '#ff8800', s.colors);

  await page.keyboard.press('Control+z'); await wait(560);
  s = await liveState();
  check('21_改样式后 Ctrl+Z：颜色恢复原样 #4c8dff', s.n === 1 && s.colors[0] === '#4c8dff', { n: s.n, colors: s.colors });

  await page.keyboard.press('Control+y'); await wait(560);
  s = await liveState();
  check('22_Ctrl+Y 重做样式修改：颜色回到 #ff8800', s.n === 1 && s.colors[0] === '#ff8800', { n: s.n, colors: s.colors });

  // 拖动 → 撤销 / 重做
  const liveMid = lpt(0.40, 0.525);
  const beforeDrag = (await liveState()).first[0];
  await page.mouse.move(...liveMid); await wait(220);
  await page.mouse.down(); await wait(140);
  await page.mouse.move(liveMid[0] + 70, liveMid[1] + 35, { steps: 8 }); await wait(140);
  await page.mouse.up(); await wait(680);
  s = await liveState();
  const liveDragged = s.first[0];
  check('23_实时图拖动 trendLine：位置改变、仍是一条', s.n === 1 && liveDragged !== beforeDrag, { beforeDrag, liveDragged });

  await page.keyboard.press('Control+z'); await wait(560);
  s = await liveState();
  check('24_实时图拖动后 Ctrl+Z：回到拖动前位置，线没有被整条撤掉', s.n === 1 && s.first[0] === beforeDrag, { expect: beforeDrag, got: s.first[0], n: s.n });

  await page.keyboard.press('Control+Shift+z'); await wait(560);
  s = await liveState();
  check('25_实时图 Ctrl+Shift+Z 重做拖动：回到拖动后位置', s.n === 1 && s.first[0] === liveDragged, { expect: liveDragged, got: s.first[0] });

  await wait(500);
  await page.screenshot({ path: path.join(ART, 'undo-redo-live-redone.png') });

  // 搜索框里 Ctrl+Z：走浏览器文字撤销，不动画线
  await page.click('#live-search'); await wait(200);
  await page.keyboard.type('btc'); await wait(350);
  const beforeInputUndo = await liveState();
  await page.keyboard.press('Control+z'); await wait(420);
  const afterInputUndo = await ev(() => ({ search: document.getElementById('live-search')?.value ?? null, n: window.__liveDesk.chart.getDrawings().length }));
  s = await liveState();
  check('26_搜索框聚焦时按 Ctrl+Z：只撤输入框文字，画线保持 1 条', beforeInputUndo.n === 1 && afterInputUndo.search === '' && afterInputUndo.n === 1 && s.n === 1, { before: beforeInputUndo.n, ...afterInputUndo });
  await ev(() => document.getElementById('live-search')?.blur()); await wait(300);
  const linePriceBeforeSwitch = s.first[0];

  // 切换品种：历史重置，不会误撤旧图
  await page.locator('#live-overlay .live-row[data-row-id="binance:BTCUSDT"] .live-row-main').click();
  await page.waitForFunction(() => window.__liveDesk.getState().activeId === 'binance:BTCUSDT' && window.__liveDesk.chart.getData().length > 500, null, { timeout: 30000 });
  await wait(900);
  const btcBefore = await liveState();
  await page.keyboard.press('Control+z'); await wait(520);
  const btcAfter = await liveState();
  check('27_切到 BTC 后历史已重置：按 Ctrl+Z 不会误撤、BTC 仍 0 条', btcBefore.id === 'binance:BTCUSDT' && btcBefore.n === 0 && btcAfter.n === 0 && btcAfter.ind.includes('ema:true'), { before: btcBefore.n, after: btcAfter.n, ind: btcAfter.ind });

  // 切回 XAU：原画线仍在，位置正确，且仍可继续撤销
  await page.locator('#live-overlay .live-row[data-row-id="mt5:XAUUSD"] .live-row-main').click();
  await page.waitForFunction(() => window.__liveDesk.getState().activeId === 'mt5:XAUUSD' && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await wait(900);
  s = await liveState();
  check('28_切回 XAU：画线仍是 1 条且位置与离开时一致（保存未丢）', s.id === 'mt5:XAUUSD' && s.n === 1 && s.first[0] === linePriceBeforeSwitch, { expect: linePriceBeforeSwitch, got: s.first[0], n: s.n });

  // 切回来后的历史以当前画线为起点：再按 Ctrl+Z 不应把切走之前的旧步骤翻出来
  await page.keyboard.press('Control+z'); await wait(520);
  s = await liveState();
  check('29_切回 XAU 后旧步骤不会复活：Ctrl+Z 后仍是离开时的 1 条、位置不变', s.n === 1 && s.first[0] === linePriceBeforeSwitch, { expect: linePriceBeforeSwitch, got: s.first[0], n: s.n });

  // 切回后的新画线仍然可以撤销，且只撤新画的这条
  await drawTrend(LIVE_PLOT, '#live-overlay [data-live-tool="trendLine"]', [0.56, 0.62], [0.74, 0.46]);
  let twoDrawn = false;
  try {
    await page.waitForFunction(() => window.__liveDesk.chart.getDrawings().length === 2, null, { timeout: 4000 });
    twoDrawn = true;
  } catch { twoDrawn = false; }
  if (!twoDrawn) {
    // 偶发：切换品种后第一次工具点击被加载遮罩吃掉，重试一次
    await drawTrend(LIVE_PLOT, '#live-overlay [data-live-tool="trendLine"]', [0.56, 0.62], [0.74, 0.46]);
    try { await page.waitForFunction(() => window.__liveDesk.chart.getDrawings().length === 2, null, { timeout: 4000 }); twoDrawn = true; } catch { twoDrawn = false; }
  }
  const twoLines = await liveState();
  await page.keyboard.press('Control+z'); await wait(560);
  s = await liveState();
  check('29b_切回后新画的线可 Ctrl+Z 撤回，只撤新线、原来那条保留', twoDrawn && twoLines.n === 2 && s.n === 1 && s.first[0] === linePriceBeforeSwitch, { twoDrawn, two: twoLines.n, after: s.n, first: s.first[0] });

  await page.screenshot({ path: path.join(ART, 'undo-redo-live-after-switch.png') });
  // 实时接口偶发 502 属于上游波动（只在网络请求层报 Failed to load resource），不计入页面脚本错误
  const scriptErrors = errors.filter((e) => !/Failed to load resource.*(502|Bad Gateway)/i.test(e));
  check('30_全程无页面异常/控制台错误（忽略上游实时接口的偶发 502）', scriptErrors.length === 0, { errors: scriptErrors.slice(0, 4), upstream502: errors.length - scriptErrors.length });
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
  try { await page.screenshot({ path: path.join(ART, 'undo-redo-failed.png') }); } catch { /* ignore */ }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
