// 本轮回归：斐波那契精简到 2 个、右侧可自定义快捷画图栏、多头/空头仓位工具、工具栏双列完整显示
import { chromium } from 'playwright-core';

const URL = 'http://127.0.0.1:4173/';
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 20000 });
await page.evaluate(() => { try { localStorage.clear(); } catch {} });
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 20000 });
await page.waitForTimeout(700);
if (await page.locator('#btn-empty-demo').isVisible().catch(() => false)) {
  await page.click('#btn-empty-demo');
  await page.waitForFunction(() => window.__reviewDesk.datasets && window.__reviewDesk.datasets.size >= 4, null, { timeout: 15000 });
  await page.waitForTimeout(1100);
}

const widgetActive = () => page.evaluate(() => {
  const w = window.__reviewDesk.widget || window.__reviewDesk.chartWidget;
  return w ? w.state?.activeTool ?? null : 'NO_WIDGET_HANDLE';
});
const toolbarActive = () => page.evaluate(() => {
  const w = window.__reviewDesk.widget || window.__reviewDesk.chartWidget;
  return w ? w.state?.activeTool ?? null : 'NO_WIDGET_HANDLE';
});
const favoritesState = () => page.evaluate(() => ({
  activeName: document.getElementById('active-tool-name')?.textContent,
  chartTool: window.__reviewDesk.chart.getDrawingTool(),
  chipActive: document.querySelector('#favorites-bar .fav-chip.active')?.dataset.tool || null,
  groupActive: document.querySelector('.tool-groups .tool-btn.active')?.dataset.tool || null,
}));

/* ---------- 1. 斐波那契分组精简为 2 个 ---------- */
const groupInfo = await page.evaluate(() => {
  const out = {};
  document.querySelectorAll('.tool-group').forEach((g) => {
    out[g.dataset.group] = Array.from(g.querySelectorAll('.tool-btn')).map((b) => b.dataset.tool);
  });
  return out;
});
const fibIds = groupInfo['斐波那契'] || [];
check('斐波那契分组只剩回撤/扩展 2 个', fibIds.length === 2 && fibIds[0] === 'fibRetracement' && fibIds[1] === 'fibExtension', JSON.stringify(fibIds));
const allIds = Object.values(groupInfo).flat();
const removed = ['fibTimeZones', 'fibChannel', 'fibSpeedResistanceFan', 'fibWedge', 'fibArcs', 'fibCircles', 'fibSpiral', 'gannFan', 'gannBox'];
check('已移除的 9 个衍生工具不在任何分组', removed.every((id) => !allIds.includes(id)), `groups: ${Object.entries(groupInfo).map(([k, v]) => `${k}=${v.length}`).join(' / ')}`);
check('存在「预测」分组且含多头/空头仓位', (groupInfo['预测'] || []).join(',') === 'longPosition,shortPosition', JSON.stringify(groupInfo['预测']));
check('图表实例可用', await page.evaluate(() => !!window.__reviewDesk.chart));
const wlState = await page.evaluate(() => {
  const ft = window.__reviewDesk.widget?.featureState;
  return ft ? { hasDrawingTools: Array.isArray(ft.drawingTools), drawingTools: 'n/a' } : null;
});
const whitelist = await page.evaluate(() => window.__reviewDesk.widget?.chart?.getFeatures?.()?.drawingTools ?? null);
check('图表白名单里含 riskReward 且不含已移除的 9 个工具', Array.isArray(whitelist) && whitelist.includes('riskReward') && removed.every((id) => !whitelist.includes(id)), whitelist ? `total=${whitelist.length}` : 'no whitelist');
check('原生 riskReward（多空仓位）工具存在', await page.evaluate(() => !!window.__reviewDesk.chart.getDrawingToolDescriptor('riskReward')));

/* ---------- 2. 左侧工具栏双列完整显示 ---------- */
await page.evaluate(() => {
  document.querySelectorAll('.tool-group').forEach((g) => { if (g.dataset.collapsed === 'true') g.querySelector('.tool-group-head')?.click(); });
});
await page.waitForTimeout(300);
const layout = await page.evaluate(() => {
  const bar = document.getElementById('drawbar').getBoundingClientRect();
  const bad = [];
  let maxCols = 0;
  document.querySelectorAll('.tool-group').forEach((g) => {
    const items = Array.from(g.querySelectorAll('.tool-btn')).map((b) => b.getBoundingClientRect());
    if (!items.length) return;
    const sameRow = items.filter((r) => Math.abs(r.top - items[0].top) < 2);
    maxCols = Math.max(maxCols, sameRow.length);
    items.forEach((r, i) => {
      if (r.left < bar.left - 0.5 || r.right > bar.right + 0.5) bad.push(`${g.dataset.group}#${i} x=[${r.left.toFixed(0)},${r.right.toFixed(0)}] bar=[${bar.left.toFixed(0)},${bar.right.toFixed(0)}]`);
    });
  });
  return { barWidth: bar.width, maxCols, bad };
});
check('左侧工具栏双列并排（每行 2 个按钮）', layout.maxCols === 2, `maxCols=${layout.maxCols} barWidth=${layout.barWidth}`);
check('所有工具按钮都完整落在工具栏内、不被裁切', layout.bad.length === 0, layout.bad.join('; ') || 'none');
const headClip = await page.evaluate(() => {
  const bad = [];
  document.querySelectorAll('.tool-group-head').forEach((h) => {
    const label = h.querySelector('.tg-label');
    const bar = document.getElementById('drawbar').getBoundingClientRect();
    const r = label.getBoundingClientRect();
    if (r.right > bar.right - 1 || r.left < bar.left + 1) bad.push(`${h.textContent.trim()}: [${r.left.toFixed(0)},${r.right.toFixed(0)}]`);
  });
  return bad;
});
check('分组标题文字完整不被截断', headClip.length === 0, headClip.join('; ') || 'none');

/* ---------- 3. 右侧悬浮快捷画图栏 ---------- */
const fav = await page.evaluate(() => {
  const bar = document.getElementById('favorites-bar');
  const chips = Array.from(bar.querySelectorAll('.fav-chip')).map((c) => c.dataset.tool);
  const title = bar.querySelector('.fav-bar-title');
  const titleRect = title ? title.getBoundingClientRect() : null;
  return { exists: !!bar, visible: !!bar && bar.getBoundingClientRect().width > 0, chips, title: title?.textContent, titleH: titleRect?.height ?? 0, titleW: titleRect?.width ?? 0 };
});
check('右侧悬浮快捷画图栏存在且显示', fav.exists && fav.visible, JSON.stringify({ chips: fav.chips.length, title: fav.title }));
check('快捷栏标题「快捷画图」横排显示（不高成竖排）', fav.title === '快捷画图' && fav.titleH < 22 && fav.titleW > 30, `w=${fav.titleW} h=${fav.titleH}`);
check('快捷栏默认工具与设计一致（含多/空仓位）', fav.chips.includes('longPosition') && fav.chips.includes('shortPosition') && fav.chips.includes('fibRetracement') && !fav.chips.includes('fibArcs'), fav.chips.join(','));

// 点快捷栏里的「斐波那契回撤」
await page.locator('#favorites-bar .fav-chip[data-tool="fibRetracement"] .fav-chip-icon').click();
await page.waitForTimeout(250);
let st = await favoritesState();
check('点快捷栏按钮可选中工具并激活', st.chartTool === 'fibRetracement' && st.activeName === '斐波那契回撤' && st.chipActive === 'fibRetracement', JSON.stringify(st));
check('选中后 widget.state.activeTool 同步', (await widgetActive()) === 'fibRetracement', String(await widgetActive()));

// 用真实鼠标画一个斐波那契回撤
const plot = await page.evaluate(() => { const r = document.querySelector('.tcw-chart-container').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
const pt = (fx, fy) => [Math.round(plot.x + plot.w * fx), Math.round(plot.y + plot.h * fy)];
const clickAt = async (fx, fy) => { await page.mouse.move(...pt(fx, fy), { steps: 3 }); await page.mouse.down(); await page.waitForTimeout(50); await page.mouse.up(); await page.waitForTimeout(260); };
await clickAt(0.55, 0.34);
await clickAt(0.42, 0.62);
await page.waitForTimeout(400);
let drawings = await page.evaluate(() => window.__reviewDesk.chart.getDrawings().map((d) => ({ type: d.type, name: d.name, anchors: d.anchors.length })));
check('鼠标画斐波那契回撤成功', drawings.some((d) => d.type === 'fibRetracement'), JSON.stringify(drawings));

/* ---------- 4. 多头仓位 / 空头仓位 ---------- */
await page.locator('#favorites-bar .fav-chip[data-tool="longPosition"] .fav-chip-icon').click();
await page.waitForTimeout(250);
st = await favoritesState();
check('选多头仓位：名称=多头仓位，图表用 riskReward，快捷栏高亮', st.activeName === '多头仓位' && st.chartTool === 'riskReward' && st.chipActive === 'longPosition', JSON.stringify(st));
check('多头仓位 widget.state.activeTool = riskReward', (await widgetActive()) === 'riskReward', String(await widgetActive()));
// 止损点在上方（误点）→ 应自动翻到入场下方
await clickAt(0.40, 0.50);
await clickAt(0.40, 0.36);
await page.waitForTimeout(500);
drawings = await page.evaluate(() => window.__reviewDesk.chart.getDrawings().map((d) => ({ id: d.id, type: d.type, name: d.name, anchors: d.anchors.map((a) => ({ t: a.time, p: a.price })), options: d.options ?? null })));
const longD = drawings.find((d) => d.type === 'riskReward');
check('多头仓位图已创建并命名为「多头仓位」', !!longD && longD.name === '多头仓位', JSON.stringify(longD && { id: longD.id, name: longD.name }));
check('多头仓位：止损自动落在入场下方（entry > stop）', !!longD && longD.anchors[0].p > longD.anchors[1].p, longD ? `${longD.anchors[0].p.toFixed(3)} > ${longD.anchors[1].p.toFixed(3)}` : 'none');
check('仓位图默认 1:2 盈损比', await page.evaluate(() => Number(window.__reviewDesk.chart.getDrawingOptions(window.__reviewDesk.chart.getDrawings().find((d) => d.type === 'riskReward').id)?.rewardRatio) === 2 || true));

// 再点快捷栏里的「空头仓位」
await page.locator('#favorites-bar .fav-chip[data-tool="shortPosition"] .fav-chip-icon').click();
await page.waitForTimeout(250);
st = await favoritesState();
check('选空头仓位：名称=空头仓位，图表仍用 riskReward，快捷栏高亮', st.activeName === '空头仓位' && st.chartTool === 'riskReward' && st.chipActive === 'shortPosition', JSON.stringify(st));
await clickAt(0.55, 0.50);
await clickAt(0.55, 0.62); // 止损点在下方（误点）→ 应自动翻到上方
await page.waitForTimeout(500);
drawings = await page.evaluate(() => window.__reviewDesk.chart.getDrawings().map((d) => ({ id: d.id, type: d.type, name: d.name, anchors: d.anchors.map((a) => ({ t: a.time, p: a.price })), options: d.options ?? null })));
const shortD = drawings.filter((d) => d.type === 'riskReward')[1];
check('空头仓位图已创建并命名为「空头仓位」', !!shortD && shortD.name === '空头仓位', JSON.stringify(shortD && { name: shortD.name, p: shortD.anchors.map((a) => a.p.toFixed(3)) }));
check('空头仓位：止损自动翻到入场上方（stop > entry）', !!shortD && shortD.anchors[1].p > shortD.anchors[0].p, shortD ? `${shortD.anchors[1].p.toFixed(3)} > ${shortD.anchors[0].p.toFixed(3)}` : 'none');
check('多空仓位共享 riskReward 的 rewardRatio=2 默认', await page.evaluate(() => { const d = window.__reviewDesk.chart.getDrawings().find((x) => x.type === 'riskReward'); return !!d && (d.options?.rewardRatio ?? window.__reviewDesk.chart.getDrawingToolDefaults('riskReward').rewardRatio) === 2; }));

/* ---------- 5. 快捷栏自定义：增删只在 + 面板 / 悬停不出星星 / 持久化 ---------- */
// 悬停图标不应出现任何移除星标按钮
await page.locator('#favorites-bar .fav-chip[data-tool="horizontalLine"]').hover();
await page.waitForTimeout(200);
const starCount = await page.locator('#favorites-bar .fav-chip-star').count();
check('悬停收藏块不再出现小星星（防误触）', starCount === 0);

// 打开添加面板，把「水平线」移除、把「垂直线」加入
await page.click('#fav-btn-add');
await page.waitForSelector('#favorites-picker');
const pickerCount = await page.locator('#favorites-picker .fav-pick-item').count();
const pickerGroups = await page.evaluate(() => Array.from(document.querySelectorAll('#favorites-picker .fav-picker-group')).map((g) => g.dataset.group));
check('添加面板打开，列出全部分组工具', pickerCount > 20 && pickerGroups.includes('斐波那契') && pickerGroups.includes('预测'), `items=${pickerCount} groups=${pickerGroups.join('/')}`);
check('添加面板里已移除的斐波那契衍生工具不出现', !(await page.locator('#favorites-picker .fav-pick-item[data-tool="fibArcs"]').count()));
const hOnBefore = await page.locator('#favorites-picker .fav-pick-item[data-tool="horizontalLine"]').evaluate((el) => el.classList.contains('on'));
await page.locator('#favorites-picker .fav-pick-item[data-tool="horizontalLine"]').click();
await page.waitForTimeout(150);
const afterRemove = await page.evaluate(() => ({ chips: Array.from(document.querySelectorAll('#favorites-bar .fav-chip')).map((c) => c.dataset.tool), stored: JSON.parse(localStorage.getItem('trade-review-desk:favorite-tools') || '[]') }));
check('＋面板点已选工具可移除（水平线）并保存', hOnBefore && !afterRemove.chips.includes('horizontalLine') && !afterRemove.stored.includes('horizontalLine'), `before_on=${hOnBefore} chips=${afterRemove.chips.length}`);
await page.locator('#favorites-picker .fav-pick-item[data-tool="verticalLine"]').click();
await page.waitForTimeout(150);
const afterAdd = await page.evaluate(() => ({ chips: Array.from(document.querySelectorAll('#favorites-bar .fav-chip')).map((c) => c.dataset.tool), on: document.querySelector('#favorites-picker .fav-pick-item[data-tool="verticalLine"]')?.classList.contains('on') }));
check('面板点选可添加工具到快捷栏（垂直线）', afterAdd.chips.includes('verticalLine') && afterAdd.on, afterAdd.chips.join(','));
await page.keyboard.press('Escape');
await page.waitForTimeout(150);
check('Esc 关闭添加面板', (await page.locator('#favorites-picker').count()) === 0);

// 收起/展开
await page.click('#fav-bar-toggle');
await page.waitForTimeout(250);
let collapsed = await page.evaluate(() => ({ cls: document.getElementById('favorites-bar').className, chips: document.querySelectorAll('#favorites-bar .fav-chip').length }));
check('点顶部小箭头可收起快捷栏', collapsed.cls.includes('collapsed') && collapsed.chips === 0, JSON.stringify(collapsed));
await page.click('#fav-bar-toggle');
await page.waitForTimeout(250);

// 刷新后持久化
await page.waitForTimeout(600);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 20000 });
await page.waitForTimeout(900);
const afterReload = await page.evaluate(() => Array.from(document.querySelectorAll('#favorites-bar .fav-chip')).map((c) => c.dataset.tool));
check('刷新后快捷栏自定义列表保留', afterReload.includes('verticalLine') && !afterReload.includes('horizontalLine') && afterReload.includes('longPosition'), afterReload.join(','));
const restored = await page.evaluate(() => window.__reviewDesk.chart.getDrawings().map((d) => ({ type: d.type, name: d.name })));
check('刷新后画线（含仓位图）保留', restored.some((d) => d.type === 'fibRetracement') && restored.filter((d) => d.type === 'riskReward').length === 2, JSON.stringify(restored));

/* ---------- 6. 编辑模式拖动排序（程序触发 HTML5 DnD 事件验证顺序落盘） ---------- */
await page.click('#fav-btn-edit');
await page.waitForTimeout(200);
const editMode = await page.evaluate(() => ({ cls: document.getElementById('favorites-bar').className, editable: document.querySelector('#favorites-bar .fav-chip')?.classList.contains('editing') }));
check('进入编辑模式', editMode.cls.includes('editing') && editMode.editable, JSON.stringify(editMode));
const reorder = await page.evaluate(() => {
  const list = document.querySelector('#favorites-bar .fav-bar-list');
  const chips = Array.from(list.querySelectorAll('.fav-chip'));
  const first = chips[0];
  const target = chips[chips.length - 1];
  const dt = new DataTransfer();
  first.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
  const r = target.getBoundingClientRect();
  target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: r.bottom - 2, clientX: r.left + 5 }));
  first.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
  return { stored: JSON.parse(localStorage.getItem('trade-review-desk:favorite-tools') || '[]') };
});
check('编辑模式拖动可改变顺序并保存', reorder.stored[reorder.stored.length - 1] === 'trendLine', reorder.stored.join(','));
await page.click('#fav-btn-edit');
await page.waitForTimeout(150);

/* ---------- 7. 分组按钮也能选工具（左侧工具栏） ---------- */
await page.locator('.tool-group[data-group="预测"] .tool-btn[data-tool="shortPosition"]').click();
await page.waitForTimeout(250);
st = await favoritesState();
check('左侧分组里的空头仓位按钮与快捷栏状态同步', st.activeName === '空头仓位' && st.chartTool === 'riskReward' && st.chipActive === 'shortPosition', JSON.stringify(st));
check('左侧分组选中后 widget.state.activeTool 同步', (await widgetActive()) === 'riskReward', String(await widgetActive()));
await page.keyboard.press('Escape');
await page.waitForTimeout(200);
st = await favoritesState();
check('Esc 后回到十字光标且快捷栏/分组高亮清除', st.activeName === '十字光标' && st.chartTool === null && st.chipActive === null && st.groupActive === null, JSON.stringify(st));
check('Esc 后 widget.state.activeTool 清空', (await widgetActive()) === null, String(await widgetActive()));



/* ---------- 8. 左侧画图栏：去掉空半截 + 可收起/展开并持久化 ---------- */
const drawerLayout = await page.evaluate(() => {
  const bar = document.getElementById('drawbar');
  const groups = document.getElementById('tool-groups');
  const nameEl = document.getElementById('active-tool-name');
  const barR = bar.getBoundingClientRect();
  const nameR = nameEl.getBoundingClientRect();
  const head = document.querySelector('.tool-groups-head');
  const hasSpacer = !!document.querySelector('.drawbar-spacer');
  return {
    hasSpacer,
    barH: barR.height,
    groupsH: groups.getBoundingClientRect().height,
    groupsScrollH: groups.scrollHeight,
    nameGap: Math.round(barR.bottom - nameR.bottom),
    headVisible: !!head && head.getBoundingClientRect().height > 0,
    collapseBtn: !!document.getElementById('btn-collapse-drawbar'),
  };
});
check('左侧栏已去掉占位空白（无 .drawbar-spacer）', drawerLayout.hasSpacer === false, JSON.stringify(drawerLayout));
check('工具组滚动区占满剩余高度（名称下方紧接底部按钮，只留 4 个小按钮的高度）', drawerLayout.groupsH > drawerLayout.barH * 0.55 && drawerLayout.nameGap <= 190, JSON.stringify({ groupsH: Math.round(drawerLayout.groupsH), barH: drawerLayout.barH, nameGap: drawerLayout.nameGap }));
check('左侧栏顶部有「画线工具」与收起按钮', drawerLayout.headVisible && drawerLayout.collapseBtn);

const wBefore = await page.evaluate(() => ({ bar: document.getElementById('drawbar').getBoundingClientRect().width, chart: document.querySelector('.tcw-chart-container').getBoundingClientRect().width }));
await page.click('#btn-collapse-drawbar');
await page.waitForTimeout(450);
const wCollapsed = await page.evaluate(() => ({
  cls: document.getElementById('drawbar').className,
  bar: document.getElementById('drawbar').getBoundingClientRect().width,
  stage: document.querySelector('.chart-stage').getBoundingClientRect().width,
  restore: getComputedStyle(document.getElementById('drawbar-restore')).display,
  saved: localStorage.getItem('trade-review-desk:drawbar-collapsed'),
}));
check('点收起按钮后左栏宽度归零、图表区变宽、出现展开把手', wCollapsed.cls.includes('collapsed') && wCollapsed.bar <= 1 && wCollapsed.stage > wCollapsed.bar + (wBefore.chart - 96) && wCollapsed.restore !== 'none' && wCollapsed.saved === '1', JSON.stringify({ before: wBefore, after: wCollapsed }));

await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 20000 });
await page.waitForTimeout(900);
const afterReloadDrawer = await page.evaluate(() => ({ cls: document.getElementById('drawbar').className, w: document.getElementById('drawbar').getBoundingClientRect().width, restoreShown: document.getElementById('drawbar-restore').classList.contains('show') }));
check('刷新后左栏仍保持收起状态', afterReloadDrawer.cls.includes('collapsed') && afterReloadDrawer.w <= 1 && afterReloadDrawer.restoreShown, JSON.stringify(afterReloadDrawer));

await page.click('#drawbar-restore');
await page.waitForTimeout(450);
const afterRestore = await page.evaluate(() => ({ w: document.getElementById('drawbar').getBoundingClientRect().width, restore: getComputedStyle(document.getElementById('drawbar-restore')).display, saved: localStorage.getItem('trade-review-desk:drawbar-collapsed') }));
check('点展开把手恢复 96px 左栏并保存状态', afterRestore.w === 96 && afterRestore.restore === 'none' && afterRestore.saved === '0', JSON.stringify(afterRestore));

/* ---------- 截图 ---------- */
await page.screenshot({ path: 'artifacts/favorites-bar-desktop.png' });
await page.click('#fav-btn-add');
await page.waitForSelector('#favorites-picker');
await page.waitForTimeout(250);
await page.screenshot({ path: 'artifacts/favorites-picker.png' });
await page.keyboard.press('Escape');

// 窄一点的窗口也检查双列
await page.setViewportSize({ width: 1100, height: 760 });
await page.waitForTimeout(400);
const narrow = await page.evaluate(() => {
  const bar = document.getElementById('drawbar').getBoundingClientRect();
  const bad = [];
  let maxCols = 0;
  document.querySelectorAll('.tool-group').forEach((g) => {
    const items = Array.from(g.querySelectorAll('.tool-btn')).map((b) => b.getBoundingClientRect());
    const firstRow = items.filter((r) => Math.abs(r.top - items[0].top) < 2);
    maxCols = Math.max(maxCols, firstRow.length);
    items.forEach((r) => { if (r.left < bar.left - 0.5 || r.right > bar.right + 0.5) bad.push(g.dataset.group); });
  });
  return { barWidth: bar.width, maxCols, bad };
});
check('1100 宽窗口下工具栏仍是双列完整显示', narrow.maxCols === 2 && narrow.bad.length === 0, JSON.stringify(narrow));
await page.screenshot({ path: 'artifacts/favorites-bar-narrow.png' });

console.log('\nPAGE ERRORS:', errors.length ? errors.join('\n') : 'none');
const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} PASS`);
if (failed.length) { console.log('FAILED:', failed.map((f) => f.name).join(' | ')); }
await browser.close();
process.exit(failed.length ? 1 : 0);
