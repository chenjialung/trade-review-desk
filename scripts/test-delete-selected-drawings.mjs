/**
 * 选中画线按 Delete 删除 + 桌面版默认打开实时看盘（?view=live）端到端测试。
 * 运行：node scripts/test-delete-selected-drawings.mjs   （默认 http://127.0.0.1:4173/，可用 REVIEW_DESK_URL 覆盖）
 *
 * 覆盖：
 *   主图：点中趋势线选中 → Delete 只删选中的那条 → 已保存到本地布局 → Ctrl+Z 恢复 → Ctrl+Y 再删 → 刷新后仍只剩一条
 *        输入框聚焦时 Delete 不误删画线；再点回图表 Delete 正常删除
 *   实时看盘：以 ?view=live 打开自动进入实时看盘（无需点按钮）→ 画两条线 → 点中其中一条按 Delete 只删它 → 本地画线存档同步
 *            Ctrl+Z 恢复 / Ctrl+Y 重做；搜索框聚焦时 Delete 不误删；Blur 后 Delete 生效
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
    selected: c.getSelectedDrawingIds ? c.getSelectedDrawingIds() : [],
    toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent),
  };
});
const storedMainCount = () => ev((k) => {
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

/** 可在任意图表容器里画一条两点 trendLine */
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
  check('01_主图基线：无画线', s.n === 0, s);
  const autoOpened = await ev(() => !!document.getElementById('live-overlay'));
  check('02_普通地址（不带 view=live）仍打开历史复盘页、不自动弹实时看盘', autoOpened === false, { autoOpened });

  const lineA = await drawTrend('.tcw-chart-container', '.tool-btn[data-tool="trendLine"]', [0.35, 0.70], [0.62, 0.38]);
  await page.click('.tool-btn[data-tool="horizontalLine"]'); await wait(220);
  await page.mouse.click(...lineA.pt(0.5, 0.5)); await wait(700);
  s = await mainState();
  check('03_主图画出 trendLine + horizontalLine 两条', s.n === 2 && s.types[0] === 'trendLine' && s.types[1] === 'horizontalLine', s);

  // 点中趋势线中段：选中
  const mid = lineA.pt(0.485, 0.54);
  await page.mouse.click(...mid); await wait(500);
  s = await mainState();
  check('04_点击趋势线后它被选中（有选中 id）', s.selected.length === 1 && s.n === 2, s);

  // 输入框聚焦时按 Delete 不应删掉选中图形
  await ev(() => { const i = document.createElement('input'); i.id = '__delete-guard-input'; i.style.cssText = 'position:fixed;left:10px;top:10px;z-index:99999'; document.body.appendChild(i); i.focus(); });
  await page.keyboard.press('Delete'); await wait(500);
  s = await mainState();
  check('05_输入框聚焦时按 Delete 不误删画线', s.n === 2, s);
  await ev(() => document.getElementById('__delete-guard-input')?.remove());

  // 重新点选趋势线，Delete 删除
  const selNow = await ev(() => window.__reviewDesk.chart.getSelectedDrawingIds?.() || []);
  if (selNow.length === 0) { await page.mouse.click(...mid); await wait(400); }
  await page.keyboard.press('Delete'); await wait(700);
  s = await mainState();
  check('06_选中趋势线按 Delete：只删掉选中的 trendLine，horizontalLine 保留', s.n === 1 && s.types.join(',') === 'horizontalLine', s);

  await wait(700);
  let stored = await storedMainCount();
  check('07_Delete 后本地布局已保存为 1 条画线', stored.drawings === 1, stored);

  await page.keyboard.press('Control+z'); await wait(750);
  s = await mainState();
  check('08_Delete 后 Ctrl+Z：整批恢复 trendLine', s.n === 2 && s.types.join(',') === 'trendLine,horizontalLine', s);

  await page.keyboard.press('Control+y'); await wait(750);
  s = await mainState();
  check('09_Ctrl+Y 重做删除：又只剩 horizontalLine', s.n === 1 && s.types.join(',') === 'horizontalLine', s);

  await wait(900);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart && window.__reviewDesk.datasets.size > 0, null, { timeout: 25000 });
  let restored = false;
  try { await page.waitForFunction(() => window.__reviewDesk.chart.getDrawings().length === 1, null, { timeout: 12000 }); restored = true; } catch { restored = false; }
  s = await mainState();
  check('10_刷新页面后：只剩 1 条 horizontalLine（删除已持久化）', restored && s.n === 1 && s.types.join(',') === 'horizontalLine', s);
  await page.screenshot({ path: path.join(ART, 'delete-selected-main.png') });

  /* ══════════════ 二、实时看盘：默认以 ?view=live 打开 + Delete ══════════════ */
  const livePage = await context.newPage();
  livePage.on('pageerror', (e) => errors.push('[live pageerror] ' + e.message));
  livePage.on('console', (m) => { if (m.type() === 'error') errors.push('[live console.error] ' + m.text()); });
  await livePage.goto(BASE + '?view=live', { waitUntil: 'domcontentloaded' });
  await livePage.waitForFunction(() => !!document.getElementById('live-overlay'), null, { timeout: 20000 });
  await livePage.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart, null, { timeout: 40000 });
  await livePage.waitForTimeout(2500);

  const liveId = await livePage.evaluate(() => window.__liveDesk.getState().activeId);
  // 干净起步：清掉这个浏览器上下文里该品种的旧画线，然后重开实时看盘
  await livePage.evaluate((id) => localStorage.removeItem('trade-review-desk:live:drawings-v1:' + id), liveId);
  await livePage.click('#live-close');
  await livePage.waitForFunction(() => !document.getElementById('live-overlay'), null, { timeout: 8000 });
  await livePage.reload({ waitUntil: 'domcontentloaded' });
  await livePage.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart, null, { timeout: 40000 });
  await livePage.waitForTimeout(2500);

  const autoLive = await livePage.evaluate(() => ({ overlay: !!document.getElementById('live-overlay'), active: !!window.__liveDesk?.chart, activeId: window.__liveDesk?.getState().activeId, btnBusy: document.getElementById('btn-live')?.dataset.busy, btnText: document.querySelector('#btn-live span')?.textContent }));
  check('11_以 ?view=live 打开页面：自动进入实时看盘（无需点击按钮）且按钮状态复位', autoLive.overlay && autoLive.active && autoLive.btnBusy === '0' && autoLive.btnText === '实时看盘', autoLive);

  const liveSel = '#live-overlay .tcw-chart-container';
  const lPlot = await livePage.evaluate((sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, liveSel);
  const lpt = (fx, fy) => [Math.round(lPlot.x + lPlot.w * fx), Math.round(lPlot.y + lPlot.h * fy)];
  await livePage.click('#live-overlay [data-live-tool="trendLine"]'); await livePage.waitForTimeout(200);
  await livePage.mouse.click(...lpt(0.30, 0.68)); await livePage.waitForTimeout(240);
  await livePage.mouse.click(...lpt(0.58, 0.36)); await livePage.waitForTimeout(650);
  await livePage.click('#live-overlay [data-live-tool="horizontalLine"]'); await livePage.waitForTimeout(200);
  await livePage.mouse.click(...lpt(0.5, 0.46)); await livePage.waitForTimeout(750);

  const liveState = () => livePage.evaluate((prefix) => {
    const c = window.__liveDesk.chart; const id = window.__liveDesk.getState().activeId;
    let stored = []; try { stored = JSON.parse(localStorage.getItem(prefix + id) || '[]'); } catch { stored = []; }
    return { n: c.getDrawings().length, types: c.getDrawings().map((d) => d.type), selected: c.getSelectedDrawingIds ? c.getSelectedDrawingIds() : [], stored: stored.length, storedTypes: stored.map((d) => d.type), stateDrawings: window.__liveDesk.getState().drawings };
  }, LIVE_DRAW_PREFIX);

  let ls = await liveState();
  check('12_实时图画出 trendLine + horizontalLine 并自动保存', ls.n === 2 && ls.types.join(',') === 'trendLine,horizontalLine' && ls.stored === 2, ls);

  // 点中趋势线中段选中
  await livePage.mouse.click(...lpt(0.44, 0.52)); await livePage.waitForTimeout(550);
  ls = await liveState();
  check('13_实时图点击趋势线后被选中', ls.selected.length === 1 && ls.n === 2, ls);

  // 搜索框聚焦时 Delete 不应删画线
  await livePage.focus('#live-search'); await livePage.waitForTimeout(200);
  await livePage.keyboard.press('Delete'); await livePage.waitForTimeout(500);
  ls = await liveState();
  check('14_实时看盘搜索框聚焦时 Delete 不误删画线', ls.n === 2, ls);
  await livePage.evaluate(() => document.getElementById('live-search')?.blur()); await livePage.waitForTimeout(250);

  if ((await liveState()).selected.length === 0) { await livePage.mouse.click(...lpt(0.44, 0.52)); await livePage.waitForTimeout(500); }
  await livePage.keyboard.press('Delete'); await livePage.waitForTimeout(750);
  ls = await liveState();
  check('15_实时图选中趋势线按 Delete：只删 trendLine，horizontalLine 保留', ls.n === 1 && ls.types.join(',') === 'horizontalLine', ls);
  await livePage.waitForTimeout(900);
  ls = await liveState();
  check('16_实时图删除后本地画线存档同步为 1 条 horizontalLine', ls.stored === 1 && ls.storedTypes.join(',') === 'horizontalLine' && ls.stateDrawings === 1, ls);

  await livePage.keyboard.press('Control+z'); await livePage.waitForTimeout(800);
  ls = await liveState();
  check('17_实时图 Delete 后 Ctrl+Z：整批恢复两条画线', ls.n === 2 && ls.types.join(',') === 'trendLine,horizontalLine', ls);

  await livePage.keyboard.press('Control+y'); await livePage.waitForTimeout(800);
  ls = await liveState();
  check('18_实时图 Ctrl+Y 重做删除：又只剩 horizontalLine', ls.n === 1 && ls.types.join(',') === 'horizontalLine', ls);

  await livePage.waitForTimeout(800);
  await livePage.reload({ waitUntil: 'domcontentloaded' });
  await livePage.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart, null, { timeout: 40000 });
  await livePage.waitForTimeout(2500);
  ls = await liveState();
  check('19_实时看盘刷新重开：仍只剩 1 条 horizontalLine（删除已持久化）', ls.n === 1 && ls.types.join(',') === 'horizontalLine', ls);
  await livePage.screenshot({ path: path.join(ART, 'delete-selected-live.png') });

  const realErrors = errors.filter((e) => !/favicon|ERR_ABORTED|Failed to load resource/i.test(e));
  check('20_页面无脚本异常', realErrors.length === 0, realErrors.slice(0, 5));
} catch (error) {
  check('TEST_CRASH', false, String(error && error.stack || error));
} finally {
  await browser.close();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed`);
  fs.writeFileSync(path.join(ART, 'test-delete-selected-drawings-result.json'), JSON.stringify({ at: new Date().toISOString(), passed, total: results.length, results }, null, 2));
  process.exit(passed === results.length ? 0 : 1);
}
