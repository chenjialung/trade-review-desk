/**
 * 实时看盘自选：分组标题上下拖动排序 + 持久化 —— 端到端测试。
 * 运行：node scripts/test-live-pin-group-order.mjs
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.REVIEW_DESK_URL || 'http://127.0.0.1:4173/';
const ORDER_KEY = 'trade-review-desk:live:ui:pin-group-order-v1';
fs.mkdirSync(path.resolve('artifacts'), { recursive: true });
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`);
};

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });

const wait = (ms) => page.waitForTimeout(ms);
const snapshot = () => page.evaluate((key) => ({
  domOrder: [...document.querySelectorAll('#live-list .live-pin-group')].map((el) => el.dataset.pinGroup),
  stateOrder: window.__liveDesk?.getState().pinGroupOrder,
  storedOrder: JSON.parse(localStorage.getItem(key) || 'null'),
  handles: document.querySelectorAll('[data-pin-group-drag-handle]').length,
}), ORDER_KEY);

const openLive = async () => {
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(300);
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 20, null, { timeout: 30000 });
  await wait(400);
};

async function dragGroupKey(fromKey, toKey) {
  const handle = page.locator(`#live-list [data-pin-group-drag-handle="${fromKey}"]`);
  await handle.scrollIntoViewIfNeeded();
  await wait(120);
  const hb = await handle.boundingBox();
  if (!hb) throw new Error('no handle box for ' + fromKey);
  const target = page.locator(`#live-list .live-pin-group-head[data-pin-group="${toKey}"]`);
  const tb = await target.boundingBox();
  if (!tb) throw new Error('no head box for ' + toKey);
  const sx = hb.x + hb.width / 2, sy = hb.y + hb.height / 2;
  const tx = tb.x + tb.width / 2, ty = tb.y + tb.height / 2;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx, sy - 6, { steps: 3 });
  await page.mouse.move(tx, ty, { steps: 12 });
  await wait(120);
  await page.mouse.up();
  await wait(250);
}

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await openLive();
  let s = await snapshot();
  check('1_分组标题带 ⋮⋮ 拖动柄，默认顺序 当前关注 → 待观察',
    s.handles === 2 && s.domOrder.join(',') === 'focus,watch' && s.stateOrder.join(',') === 'focus,watch', s);

  // 收起「当前关注」让两个分组标题相邻，再把「待观察区」拖到它上方
  await page.click('#live-list .live-pin-group-head[data-pin-group="focus"]');
  await wait(200);
  await dragGroupKey('watch', 'focus');
  s = await snapshot();
  check('2_把「待观察区」拖到「当前关注」上方：DOM/状态/存储同步更新',
    s.domOrder.join(',') === 'watch,focus' && s.stateOrder.join(',') === 'watch,focus'
    && s.storedOrder.join(',') === 'watch,focus' && s.handles === 2, s);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await openLive();
  s = await snapshot();
  check('3_刷新重开后分组上下顺序仍保留',
    s.domOrder.join(',') === 'watch,focus' && s.stateOrder.join(',') === 'watch,focus', s);

  // 重置隐藏状态，保证第 4 步检查的是「点击后隐藏」而非「隐藏后再隐藏」
  await page.evaluate(() => {
    localStorage.removeItem('trade-review-desk:live:ui:pin-hidden-groups-v1');
    document.querySelector('#live-list').scrollTop = 0;
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openLive();
  await page.evaluate(() => { document.querySelector('#live-list').scrollTop = 0; });
  await wait(150);

  // 拖动柄不误触标题隐藏/展开：点标题的非拖动柄区域（标签文字）应正常收起
  await page.evaluate(() => { const list = document.querySelector('#live-list'); if (list) list.scrollTop = 0; });
  await wait(150);
  const focusHead = page.locator('#live-list .live-pin-group-head[data-pin-group="focus"]');
  const labelBox = await focusHead.locator('.live-pin-label').boundingBox();
  if (!labelBox) throw new Error('no label box');
  await page.mouse.click(labelBox.x + labelBox.width / 2, labelBox.y + labelBox.height / 2);
  await wait(200);
  const hidden = await page.evaluate(() => window.__liveDesk.getState().hiddenPinGroups);
  check('4_点击标题仍可隐藏/展开（拖动柄不误触）', hidden.includes('focus'), { hidden });

  // 展开当前关注、收起待观察区，再把「当前关注」拖到「待观察区」下方，恢复默认顺序
  await dragGroupKey('focus', 'watch');
  s = await snapshot();
  check('5_拖回默认顺序（当前关注 → 待观察）',
    s.domOrder.join(',') === 'focus,watch' && s.storedOrder.join(',') === 'focus,watch', s);
  check('6_全程无页面异常/意外控制台错误', errors.filter((e) => !/Failed to load resource/.test(e)).length === 0, errors.slice(0, 5));
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
