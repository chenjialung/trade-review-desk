/**
 * 实时看盘自选：拖动排序 + 两个分组（当前关注 · 波段交易区 / 待观察区）+ 分组隐藏/展开 + 持久化 —— 端到端测试。
 * 运行：node scripts/test-live-pin-groups-drag.mjs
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
const GROUPS_KEY = 'trade-review-desk:live:pin-groups-v1';
const HIDDEN_KEY = 'trade-review-desk:live:ui:pin-hidden-groups-v1';
const PINNED_KEY = 'trade-review-desk:live:pinned-v1';

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
const ev = (fn, arg) => page.evaluate(fn, arg);
const wait = (ms) => page.waitForTimeout(ms);

const openLive = async () => {
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(300);
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 20, null, { timeout: 30000 });
  await wait(500);
};
const snap = () => ev(() => {
  const groups = {};
  for (const g of ['focus', 'watch']) {
    const el = document.querySelector(`#live-list .live-pin-group[data-pin-group="${g}"]`);
    groups[g] = {
      label: el?.querySelector('.live-pin-label')?.textContent || '',
      count: el?.querySelector('.live-pin-count')?.textContent || '',
      expanded: el?.querySelector('.live-pin-group-head')?.getAttribute('aria-expanded'),
      toggleText: el?.querySelector('.live-pin-toggle')?.textContent || '',
      rows: [...(el?.querySelectorAll('.live-row') || [])].map((r) => r.dataset.rowId),
      emptyHint: el?.querySelector('.live-pin-empty')?.textContent || '',
    };
  }
  const state = window.__liveDesk.getState();
  return {
    state: { pinned: state.pinned, pinnedGroups: state.pinnedGroups, hiddenPinGroups: state.hiddenPinGroups, activeId: state.activeId },
    groups,
    storedGroups: JSON.parse(localStorage.getItem('trade-review-desk:live:pin-groups-v1') || 'null'),
    storedPinned: JSON.parse(localStorage.getItem('trade-review-desk:live:pinned-v1') || 'null'),
    storedHidden: JSON.parse(localStorage.getItem('trade-review-desk:live:ui:pin-hidden-groups-v1') || 'null'),
    dragHandles: document.querySelectorAll('#live-list .live-drag-handle').length,
    moveButtons: document.querySelectorAll('#live-list .live-move').length,
  };
});

/** 用鼠标按住某行的 ⋮⋮ 拖动到 (x,y) 松开 */
async function dragRowTo(rowId, targetX, targetY) {
  const handle = page.locator(`#live-list .live-row[data-row-id="${rowId}"] .live-drag-handle`);
  await handle.scrollIntoViewIfNeeded();
  await wait(120);
  const hb = await handle.boundingBox();
  if (!hb) throw new Error('no handle bbox for ' + rowId);
  const sx = hb.x + hb.width / 2; const sy = hb.y + hb.height / 2;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await wait(70);
  const steps = 14;
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(sx + (targetX - sx) * i / steps, sy + (targetY - sy) * i / steps);
    await wait(18);
  }
  await wait(140);
  await page.mouse.up();
  await wait(320);
}
async function dragRowToRow(rowId, targetRowId, where = 'before') {
  const target = page.locator(`#live-list .live-row[data-row-id="${targetRowId}"]`);
  const tb = await target.boundingBox();
  if (!tb) throw new Error('no target bbox ' + targetRowId);
  await dragRowTo(rowId, tb.x + tb.width * 0.45, where === 'before' ? tb.y + 5 : tb.y + tb.height - 5);
}
async function dragRowToGroupHead(rowId, group) {
  const head = page.locator(`#live-list .live-pin-group[data-pin-group="${group}"] .live-pin-group-head`);
  await head.scrollIntoViewIfNeeded();
  await wait(120);
  const hb = await head.boundingBox();
  if (!hb) throw new Error('no group head bbox ' + group);
  await dragRowTo(rowId, hb.x + hb.width / 2, hb.y + hb.height / 2);
}
async function scrollListTo(pos) {
  await ev((p) => { const l = document.getElementById('live-list'); if (l) l.scrollTop = p === 'bottom' ? l.scrollHeight : 0; }, pos);
  await wait(180);
}

try {
  // 取一个真实目录里、默认自选之外的币安品种，用来验证「新加自选默认进待观察区」
  const catalog = await (await fetch(BASE.replace(/\/$/, '') + '/api/live/catalog')).json();
  const defaults = ['mt5:XAUUSD', 'mt5:EURUSD', 'mt5:GBPUSD', 'mt5:USDJPY', 'mt5:AUDUSD', 'mt5:USDCAD', 'mt5:USDCHF', 'mt5:NZDUSD', 'mt5:XAGUSD', 'mt5:XTIUSD', 'mt5:US500', 'binance:XAUUSDT', 'binance:BTCUSDT', 'binance:ETHUSDT', 'binance:SOLUSDT', 'binance:BNBUSDT', 'binance:XRPUSDT', 'binance:DOGEUSDT'];
  const candidate = (catalog.symbols || []).find((s) => s.source === 'binance' && !defaults.includes(s.id));
  if (!candidate) throw new Error('no candidate binance symbol for star test');

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await openLive();

  /* ───── 1. 初始：两个分组 + 拖动柄，旧箭头已移除 ───── */
  let s = await snap();
  check('1_自选默认显示两个分组（当前关注 · 波段交易区 / 待观察区），旧版 ▲▼ 已换成 ⋮⋮ 拖动柄',
    s.groups.focus.label === '当前关注 · 波段交易区' && s.groups.watch.label === '待观察区'
    && s.groups.focus.rows.length === 18 && s.groups.watch.rows.length === 0 && s.groups.watch.emptyHint.includes('把品种拖到这里')
    && s.dragHandles === 18 && s.moveButtons === 0 && s.groups.focus.expanded === 'true' && s.groups.watch.expanded === 'true',
    { focus: { label: s.groups.focus.label, n: s.groups.focus.rows.length, count: s.groups.focus.count }, watch: { label: s.groups.watch.label, n: s.groups.watch.rows.length, count: s.groups.watch.count, hint: s.groups.watch.emptyHint }, dragHandles: s.dragHandles, moveButtons: s.moveButtons });

  /* ───── 2. 同组拖动排序：把 GBPUSD 拖到 XAUUSD 前面 ───── */
  await scrollListTo('top');
  await dragRowToRow('mt5:GBPUSD', 'mt5:XAUUSD', 'before');
  s = await snap();
  const focus2 = s.state.pinnedGroups.focus;
  check('2_同组拖动：GBPUSD 拖到 XAUUSD 前，顺序立即生效并持久化',
    focus2[0] === 'mt5:GBPUSD' && focus2[1] === 'mt5:XAUUSD' && focus2[2] === 'mt5:EURUSD'
    && s.groups.focus.rows.slice(0, 3).join(',') === 'mt5:GBPUSD,mt5:XAUUSD,mt5:EURUSD'
    && JSON.stringify(s.storedGroups.focus) === JSON.stringify(focus2) && s.storedPinned[0] === 'mt5:GBPUSD',
    { first3: focus2.slice(0, 3), domFirst3: s.groups.focus.rows.slice(0, 3), storedFirst: s.storedPinned.slice(0, 3) });

  /* ───── 3. 跨组拖动：把最后一行 DOGEUSDT 拖到「待观察区」空区 ───── */
  const doge = 'binance:DOGEUSDT';
  await scrollListTo('bottom');
  await dragRowToGroupHead(doge, 'watch');
  s = await snap();
  check('3_跨组拖动：DOGEUSDT 从当前关注拖入待观察区，两个分组计数/存储同步更新',
    s.state.pinnedGroups.watch.includes(doge) && !s.state.pinnedGroups.focus.includes(doge)
    && s.groups.watch.rows.includes(doge) && !s.groups.focus.rows.includes(doge)
    && s.groups.watch.count === '1' && s.groups.focus.count === '17' && s.groups.watch.emptyHint === ''
    && s.storedGroups.watch.includes(doge) && !s.storedGroups.focus.includes(doge) && s.state.pinned.includes(doge),
    { focusCount: s.groups.focus.count, watchCount: s.groups.watch.count, watch: s.state.pinnedGroups.watch, watchDom: s.groups.watch.rows });

  /* ───── 4. 隐藏/收起当前关注分组；把待观察区的 DOGEUSDT 拖回已隐藏的当前关注区（应自动展开）───── */
  await page.click('#live-list .live-pin-group[data-pin-group="focus"] .live-pin-group-head');
  await wait(250);
  s = await snap();
  const focusHiddenOk = s.groups.focus.expanded === 'false' && s.groups.focus.rows.length === 0 && s.groups.focus.toggleText === '展开'
    && s.state.hiddenPinGroups.includes('focus') && JSON.stringify(s.storedHidden) === JSON.stringify(['focus'])
    && s.groups.watch.rows.includes(doge);
  check('4a_点击分组标题可隐藏该组（只留标题栏，展开按钮变为「展开」，状态持久化）', focusHiddenOk, { focus: { expanded: s.groups.focus.expanded, rows: s.groups.focus.rows.length, toggle: s.groups.focus.toggleText }, hidden: s.state.hiddenPinGroups, storedHidden: s.storedHidden, watchRows: s.groups.watch.rows });

  await scrollListTo('top');
  await dragRowToGroupHead(doge, 'focus');
  s = await snap();
  const focusAfterDrop = s.state.pinnedGroups.focus;
  check('4b_把待观察区的品种拖到已隐藏的当前关注区标题上：自动展开该组并移到末尾',
    s.state.pinnedGroups.watch.length === 0 && focusAfterDrop[focusAfterDrop.length - 1] === doge
    && s.state.hiddenPinGroups.length === 0 && s.groups.focus.expanded === 'true' && s.groups.focus.rows.includes(doge)
    && s.groups.watch.rows.length === 0 && s.groups.watch.emptyHint.includes('把品种拖到这里'),
    { focusLast: focusAfterDrop.slice(-2), focusCount: s.groups.focus.count, watch: s.state.pinnedGroups.watch, hidden: s.state.hiddenPinGroups, watchHint: s.groups.watch.emptyHint });

  /* ───── 5. 隐藏待观察区并刷新重开，验证顺序/隐藏状态都还在 ───── */
  await page.click('#live-list .live-pin-group[data-pin-group="watch"] .live-pin-group-head');
  await wait(250);
  const beforeReload = await snap();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openLive();
  const afterReload = await snap();
  check('5_刷新重开后：同组/跨组拖动后的顺序保留，待观察区的隐藏状态也保留',
    JSON.stringify(afterReload.state.pinnedGroups) === JSON.stringify(beforeReload.state.pinnedGroups)
    && afterReload.state.hiddenPinGroups.includes('watch') && afterReload.groups.watch.expanded === 'false' && afterReload.groups.watch.rows.length === 0
    && afterReload.groups.focus.rows[0] === 'mt5:GBPUSD' && afterReload.groups.focus.rows.includes(doge),
    { focusFirst3: afterReload.groups.focus.rows.slice(0, 3), focusLast: afterReload.groups.focus.rows.slice(-2), hidden: afterReload.state.hiddenPinGroups, watchExpanded: afterReload.groups.watch.expanded });

  /* ───── 6. 在「全部品种」点 ☆ 新加自选 → 默认进待观察区（并自动展开）───── */
  await page.click('#live-tab-all');
  await wait(300);
  await page.fill('#live-search', candidate.symbol);
  await wait(350);
  const starSel = `#live-list [data-live-action="pin"][data-id="${candidate.id}"]`;
  await page.click(starSel);
  await wait(350);
  await page.click('#live-tab-pinned');
  await wait(350);
  s = await snap();
  check('6_在全部品种新加自选：默认进入「待观察区」，若该组之前隐藏会自动展开',
    s.state.pinnedGroups.watch.includes(candidate.id) && s.state.pinnedGroups.focus.includes(candidate.id) === false
    && s.state.hiddenPinGroups.length === 0 && s.groups.watch.expanded === 'true' && s.groups.watch.rows.includes(candidate.id)
    && s.groups.focus.rows.length === 18 && s.state.pinned.includes(candidate.id),
    { added: candidate.id, watch: s.state.pinnedGroups.watch, hidden: s.state.hiddenPinGroups, focusCount: s.groups.focus.rows.length, watchRows: s.groups.watch.rows });

  /* ───── 7. 取消星标：从待观察区移除 ───── */
  await page.click(`#live-list .live-row[data-row-id="${candidate.id}"] [data-live-action="pin"]`);
  await wait(300);
  s = await snap();
  check('7_取消星标：从待观察区移除，当前关注区不受影响',
    !s.state.pinnedGroups.watch.includes(candidate.id) && !s.state.pinned.includes(candidate.id) && s.groups.watch.rows.length === 0 && s.groups.focus.rows.length === 18,
    { watch: s.state.pinnedGroups.watch, focusCount: s.groups.focus.rows.length, watchCount: s.groups.watch.count });

  /* ───── 8. 组内上下拖到相邻位置（向下）───── */
  // 当前 focus 前几行：GBPUSD, XAUUSD, EURUSD, USDJPY... 把 GBPUSD 拖到 EURUSD 之后（放在 EURUSD 下半区）
  await scrollListTo('top');
  await dragRowToRow('mt5:GBPUSD', 'mt5:EURUSD', 'after');
  s = await snap();
  check('8_同组向下拖动：GBPUSD 拖到 EURUSD 之后，顺序正确',
    s.state.pinnedGroups.focus.slice(0, 3).join(',') === 'mt5:XAUUSD,mt5:EURUSD,mt5:GBPUSD',
    { first4: s.state.pinnedGroups.focus.slice(0, 4), domFirst4: s.groups.focus.rows.slice(0, 4) });

  check('9_全程无页面异常/意外控制台错误', errors.filter((e) => !/Failed to load resource/.test(e)).length === 0, errors.slice(0, 5));
  await page.screenshot({ path: path.join(ART, 'live-pin-groups-drag.png') });
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
  try { await page.screenshot({ path: path.join(ART, 'live-pin-groups-drag-failed.png') }); } catch { /* ignore */ }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
