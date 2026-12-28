/**
 * 画线工具默认模板记忆 + 实时看盘品种栏默认右侧/可切换 —— 端到端测试。
 * 运行：node scripts/test-drawing-defaults-and-side.mjs  （默认 http://127.0.0.1:4173/）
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
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
const ev = (fn, arg) => page.evaluate(fn, arg);
const wait = (ms) => page.waitForTimeout(ms);
const KEY = 'trade-review-desk:drawing-defaults-v1';
const openLive = async () => {
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(300);
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await wait(700);
};

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await openLive();

  /* ───── 一、品种栏默认在右侧 + 可切换 + 拖拽/记忆 ───── */
  const side0 = await ev(() => {
    const side = document.querySelector('#live-overlay .live-side').getBoundingClientRect();
    const host = document.querySelector('#live-chart-host').getBoundingClientRect();
    const root = document.getElementById('live-overlay');
    return {
      cls: root.className, sideX: Math.round(side.x), sideW: Math.round(side.width), hostX: Math.round(host.x), hostW: Math.round(host.width),
      swap: !!document.getElementById('live-side-swap'), title: document.getElementById('live-toggle-side')?.title,
      savedRight: localStorage.getItem('trade-review-desk:live:ui:side-right-v1'),
    };
  });
  check('1_实时看盘默认把品种栏放右侧', /live-side-right/.test(side0.cls) && side0.sideX + side0.sideW === 1440 && side0.hostX < side0.sideX && side0.sideW === 292 && side0.hostW > 1000 && side0.swap === true && side0.title.includes('右侧') && side0.savedRight === null, side0);

  // 右侧时，分隔条往左拖变宽
  const rb = await page.locator('#live-side-resizer').boundingBox();
  const rx = rb.x + rb.width / 2; const ry = rb.y + Math.min(rb.height / 2, 300);
  await page.mouse.move(rx, ry); await page.mouse.down(); await page.mouse.move(rx - 60, ry, { steps: 8 }); await page.mouse.up(); await wait(350);
  const sideDrag = await ev(() => ({ w: Math.round(document.querySelector('#live-overlay .live-side').getBoundingClientRect().width), hostX: Math.round(document.querySelector('#live-chart-host').getBoundingClientRect().x), saved: localStorage.getItem('trade-review-desk:live:ui:side-width-v1') }));
  check('2_右侧品种栏向左拖分隔条变宽并同步图表', sideDrag.w === 352 && sideDrag.saved === '352' && sideDrag.hostX === 76, sideDrag);
  await page.locator('#live-side-resizer').dblclick(); await wait(350);
  const sideReset = await ev(() => Math.round(document.querySelector('#live-overlay .live-side').getBoundingClientRect().width));
  check('3_双击分隔条恢复默认宽度 292', sideReset === 292, sideReset);

  // ⇄ 切到左侧再切回右侧
  await page.click('#live-side-swap'); await wait(350);
  const sideLeft = await ev(() => { const s = document.querySelector('#live-overlay .live-side').getBoundingClientRect(); const h = document.querySelector('#live-chart-host').getBoundingClientRect(); return { cls: document.getElementById('live-overlay').className, sideX: Math.round(s.x), sideW: Math.round(s.width), hostX: Math.round(h.x), saved: localStorage.getItem('trade-review-desk:live:ui:side-right-v1'), title: document.getElementById('live-toggle-side')?.title }; });
  check('4_点品种栏上的 ⇄ 可切到左侧并记忆', /live-side-left/.test(sideLeft.cls) && sideLeft.sideX === 0 && sideLeft.hostX === sideLeft.sideW + 76 && sideLeft.saved === '0' && sideLeft.title.includes('左侧'), sideLeft);
  await page.click('#live-side-swap'); await wait(350);
  const sideBack = await ev(() => { const s = document.querySelector('#live-overlay .live-side').getBoundingClientRect(); return { cls: document.getElementById('live-overlay').className, sideX: Math.round(s.x), saved: localStorage.getItem('trade-review-desk:live:ui:side-right-v1') }; });
  check('5_再点一次切回右侧并记忆', /live-side-right/.test(sideBack.cls) && sideBack.sideX === 1440 - 292 && sideBack.saved === '1', sideBack);

  /* ───── 二、画线样式记忆（实时看盘） ───── */
  const plot = await ev(() => { const r = document.querySelector('#live-overlay .tcw-chart-container')?.getBoundingClientRect() || document.querySelector('#live-chart-host')?.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const pt = (fx, fy) => [Math.round(plot.x + plot.w * fx), Math.round(plot.y + plot.h * fy)];
  const drawWith = async (tool, a, b) => {
    await page.click(`#live-overlay [data-live-tool="${tool}"]`);
    await wait(160);
    await page.mouse.click(...pt(...a)); await wait(200);
    await page.mouse.click(...pt(...b)); await wait(520);
  };

  await drawWith('trendLine', [0.28, 0.70], [0.50, 0.40]);
  const first = await ev(() => { const c = window.__liveDesk.chart; const list = c.getDrawings(); const d = [...list].reverse().find((x) => x.type === 'trendLine'); return { id: d?.id, style: d?.style, active: c.getDrawingStyle(), count: list.length }; });
  check('6_新画的趋势线初始使用库默认样式', first.id && first.style.color === '#4c8dff' && first.style.lineWidth === 1 && first.style.lineStyle === 'solid', first.style);

  // 模拟用户在设置弹窗里改样式：updateDrawing（弹窗 onChange 走的就是它）
  const edited = await ev(({ id }) => { const c = window.__liveDesk.chart; const d = c.getDrawings().find((x) => x.id === id); c.updateDrawing(id, { style: { ...d.style, color: '#ff8800', lineWidth: 3, lineStyle: 'dashed', fillColor: '#123456', fillOpacity: 0.33 } }); return c.getDrawings().find((x) => x.id === id).style; }, { id: first.id });
  await wait(500);
  const stored1 = await ev((key) => JSON.parse(localStorage.getItem(key) || '{}'), KEY);
  check('7_改样式后自动记成该工具默认模板并落盘', edited.color === '#ff8800' && stored1.trendLine?.style?.color === '#ff8800' && stored1.trendLine?.style?.lineWidth === 3 && stored1.trendLine?.style?.lineStyle === 'dashed' && stored1.trendLine?.style?.fillColor === '#123456', stored1.trendLine?.style);

  await drawWith('horizontalLine', [0.55, 0.55], [0.55, 0.55]);
  const hline = await ev(() => { const c = window.__liveDesk.chart; const d = [...c.getDrawings()].reverse().find((x) => x.type === 'horizontalLine'); return d ? { color: d.style.color, lineWidth: d.style.lineWidth, lineStyle: d.style.lineStyle } : null; });
  check('8_其他工具不受影响：水平线仍是默认蓝色 1px 实线', hline && hline.color === '#4c8dff' && hline.lineWidth === 1 && hline.lineStyle === 'solid', hline);

  // 再选趋势线：activeStyle 应已是上次修改的模板
  await page.click('#live-overlay [data-live-tool="trendLine"]'); await wait(220);
  const activeAfter = await ev(() => window.__liveDesk.chart.getDrawingStyle());
  check('9_再次选择趋势线时自动套用上次修改的模板', activeAfter.color === '#ff8800' && activeAfter.lineWidth === 3 && activeAfter.lineStyle === 'dashed' && activeAfter.fillColor === '#123456', activeAfter);
  await page.mouse.click(...pt(0.60, 0.72)); await wait(200);
  await page.mouse.click(...pt(0.82, 0.45)); await wait(550);
  const second = await ev(() => { const c = window.__liveDesk.chart; const list = c.getDrawings().filter((x) => x.type === 'trendLine'); const d = list[list.length - 1]; return { id: d?.id, style: d?.style, count: list.length }; });
  check('10_新画出的第二条趋势线直接沿用修改后的样式', second.count === 2 && second.style.color === '#ff8800' && second.style.lineWidth === 3 && second.style.lineStyle === 'dashed' && second.style.fillColor === '#123456', second.style);

  // 再改一次 → 应更新为最新模板
  await ev(({ id }) => { const c = window.__liveDesk.chart; const d = c.getDrawings().find((x) => x.id === id); c.updateDrawing(id, { style: { ...d.style, color: '#22cc88', lineWidth: 2, lineStyle: 'solid' } }); }, { id: second.id });
  await wait(500);
  const stored2 = await ev((key) => JSON.parse(localStorage.getItem(key) || '{}'), KEY);
  check('11_再次修改后模板更新为最新一次', stored2.trendLine?.style?.color === '#22cc88' && stored2.trendLine?.style?.lineWidth === 2 && stored2.trendLine?.style?.lineStyle === 'solid', stored2.trendLine?.style);

  /* ───── 三、工具选项（斐波那契级别颜色/显隐）也记成默认 ───── */
  const fibEdit = await ev(() => {
    const c = window.__liveDesk.chart; const data = c.getData(); const last = data[data.length - 1]; const t0 = data[Math.max(0, data.length - 30)].time;
    const id = c.addDrawing({ type: 'fibRetracement', anchors: [{ time: t0, price: last.low * 0.99 }, { time: last.time, price: last.high * 1.01 }] });
    const opts = c.getDrawingOptions(id);
    const levels = (opts.levels || []).map((lv, i) => (i === 3 ? { ...lv, color: '#ff00aa', visible: false } : lv));
    const ok = c.updateDrawing(id, { options: { ...opts, levels } });
    const after = c.getDrawingOptions(id);
    return { id, ok, levelsBefore: (opts.levels || []).length, third: after.levels?.[3] };
  });
  await wait(550);
  const fibNew = await ev(() => {
    const c = window.__liveDesk.chart; const data = c.getData(); const last = data[data.length - 1]; const t0 = data[Math.max(0, data.length - 20)].time;
    const id = c.addDrawing({ type: 'fibRetracement', anchors: [{ time: t0, price: last.low * 0.98 }, { time: last.time, price: last.high * 1.02 }] });
    const o = c.getDrawingOptions(id);
    return { third: o.levels?.[3], levels: (o.levels || []).length };
  });
  const stored3 = await ev((key) => JSON.parse(localStorage.getItem(key) || '{}'), KEY);
  check('12_斐波那契级别颜色/显隐修改后也自动成为默认模板', fibEdit.ok && fibEdit.third?.color === '#ff00aa' && fibEdit.third?.visible === false && fibNew.third?.color === '#ff00aa' && fibNew.third?.visible === false && stored3.fibRetracement?.options?.levels?.[3]?.color === '#ff00aa', { third: fibEdit.third, newThird: fibNew.third });

  /* ───── 四、复盘台与实时看盘共用同一套模板 ───── */
  const mainStyle = await ev(() => { const c = window.__reviewDesk.chart; c.setDrawingTool('trendLine'); const s = c.getDrawingStyle(); c.setDrawingTool(null); return { color: s.color, lineWidth: s.lineWidth, lineStyle: s.lineStyle }; });
  check('13_复盘台主图选择趋势线时同样套用这份模板（两处共用）', mainStyle.color === '#22cc88' && mainStyle.lineWidth === 2 && mainStyle.lineStyle === 'solid', mainStyle);

  /* ───── 五、刷新重开仍保留 ───── */
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openLive();
  const sideReload = await ev(() => { const s = document.querySelector('#live-overlay .live-side').getBoundingClientRect(); return { cls: document.getElementById('live-overlay').className, sideX: Math.round(s.x), w: Math.round(s.width) }; });
  check('14_刷新重开后品种栏仍在右侧', /live-side-right/.test(sideReload.cls) && sideReload.sideX === 1440 - sideReload.w, sideReload);
  await page.click('#live-overlay [data-live-tool="trendLine"]'); await wait(250);
  const styleReload = await ev(() => window.__liveDesk.chart.getDrawingStyle());
  check('15_刷新重开后趋势线模板仍在（颜色/线宽/线型）', styleReload.color === '#22cc88' && styleReload.lineWidth === 2 && styleReload.lineStyle === 'solid', { color: styleReload.color, lineWidth: styleReload.lineWidth, lineStyle: styleReload.lineStyle });
  const storedReload = await ev((key) => JSON.parse(localStorage.getItem(key) || '{}'), KEY);
  check('16_刷新后模板库仍包含趋势线与斐波那契', storedReload.trendLine?.style?.color === '#22cc88' && storedReload.fibRetracement?.options?.levels?.[3]?.color === '#ff00aa', Object.keys(storedReload));

  check('17_全程无页面异常/控制台错误', errors.length === 0, errors.slice(0, 5));
  await page.screenshot({ path: path.join(ART, 'drawing-defaults-and-side.png') });
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
  try { await page.screenshot({ path: path.join(ART, 'drawing-defaults-and-side-failed.png') }); } catch { /* ignore */ }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
