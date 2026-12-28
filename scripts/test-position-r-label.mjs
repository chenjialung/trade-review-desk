// 多头/空头仓位精简标注回归：默认只保留紧凑 R:R；旧画线迁移；手动开启完整标签仍可用；复盘台 + 实时看盘共用。
// 运行：node scripts/test-position-r-label.mjs （默认 http://127.0.0.1:4173/）
import { chromium } from 'playwright-core';

const BASE = process.env.REVIEW_DESK_URL || 'http://127.0.0.1:4173/';
const PLUGIN_ID = 'trade-review-desk-risk-reward-r-label';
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
const bootReview = async () => {
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(900);
};
const spyCanvas = async (which, action) => ev(async ({ which, action }) => {
  const c = which === 'live' ? window.__liveDesk?.chart : window.__reviewDesk?.chart;
  if (!c) return { rr: [], native: [], error: 'no chart' };
  if (action?.type === 'ratio') {
    const d = c.getDrawings().find((x) => x.type === 'riskReward');
    if (d) c.updateDrawing(d.id, { options: { ...(d.options || {}), rewardRatio: action.value } });
  }
  if (action?.type === 'showLabels') {
    const d = c.getDrawings().find((x) => x.type === 'riskReward');
    if (d) c.updateDrawing(d.id, { options: { ...(d.options || {}), showLabels: action.value } });
  }
  const texts = [];
  const proto = CanvasRenderingContext2D.prototype;
  const orig = proto.fillText;
  proto.fillText = function (text, ...args) { texts.push(String(text)); return orig.call(this, text, ...args); };
  try {
    c.scrollBy?.(1);
    c.requestRender();
    await new Promise((r) => setTimeout(r, 700));
  } finally { proto.fillText = orig; }
  const unique = [...new Set(texts)];
  return {
    rr: unique.filter((t) => /^R:R /.test(t)).sort(),
    native: unique.filter((t) => /^(Long|Short) ·|^Target |^Stop |· Qty |Target hit|Stop hit|^Closed ·|^Open ·/.test(t)),
    allRiskTexts: unique.filter((t) => /R:R|Qty|Target|Stop|Closed|Open|Long|Short/.test(t)),
  };
}, { which, action: action ?? null });

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await bootReview();
  await ev(() => { try { localStorage.clear(); } catch { /* ignore */ } });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await bootReview();
  if (await page.locator('#btn-empty-demo').isVisible().catch(() => false)) {
    await page.click('#btn-empty-demo');
    await page.waitForFunction(() => window.__reviewDesk.datasets && window.__reviewDesk.datasets.size >= 4, null, { timeout: 15000 });
    await wait(1300);
  }

  // 1) 复盘台：默认只显示紧凑 R:R，插件已注册
  const reviewDefault = await ev((pluginId) => {
    const c = window.__reviewDesk.chart;
    return {
      defaults: c.getDrawingToolDefaults('riskReward'),
      overlays: c.plugins.getOverlays().map((o) => ({ id: o.descriptor.id, layer: o.descriptor.layer })),
      pluginReady: c.plugins.getOverlays().some((o) => o.descriptor.id === pluginId),
    };
  }, PLUGIN_ID);
  check('1_复盘台仓位工具默认关闭原生长标签且注册 R:R 插件', reviewDefault.defaults.rewardRatio === 2 && reviewDefault.defaults.showLabels === false && reviewDefault.pluginReady && reviewDefault.overlays.some((o) => o.id === PLUGIN_ID && o.layer === 'overlay'), reviewDefault);

  // 2) 用真实工具按钮画出多头、空头仓位
  const plot = await ev(() => { const r = document.querySelector('#chart-host .tcw-chart-container')?.getBoundingClientRect(); return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null; });
  const pt = (fx, fy) => [Math.round(plot.x + plot.w * fx), Math.round(plot.y + plot.h * fy)];
  const pick = async (tool) => {
    const chip = page.locator(`#favorites-bar .fav-chip[data-tool="${tool}"] .fav-chip-icon`);
    if (await chip.count()) await chip.click();
    else await ev((t) => document.querySelector(`.tool-btn[data-tool="${t}"]`)?.click(), tool);
    await wait(220);
  };
  await pick('longPosition');
  const toolLong = await ev(() => window.__reviewDesk.chart.getDrawingTool());
  await page.mouse.click(...pt(0.25, 0.40)); await wait(200);
  await page.mouse.click(...pt(0.47, 0.58)); await wait(550);
  await pick('shortPosition');
  const toolShort = await ev(() => window.__reviewDesk.chart.getDrawingTool());
  await page.mouse.click(...pt(0.60, 0.42)); await wait(200);
  await page.mouse.click(...pt(0.80, 0.27)); await wait(650);
  const reviewDrawings = await ev(() => {
    const c = window.__reviewDesk.chart;
    return c.getDrawings().filter((d) => d.type === 'riskReward').map((d) => ({ id: d.id, name: d.name, options: d.options, resolved: c.getDrawingOptions(d.id), anchors: d.anchors.map((a) => ({ time: a.time, price: a.price })) }));
  });
  check('2_复盘中新画多头/空头仓位默认只保留R标签', toolLong === 'riskReward' && toolShort === 'riskReward' && reviewDrawings.length === 2 && reviewDrawings[0].name === '多头仓位' && reviewDrawings[1].name === '空头仓位' && reviewDrawings.every((d) => d.options?.showLabels === false && d.resolved?.showLabels === false && d.resolved?.rewardRatio === 2) && reviewDrawings[0].anchors[0].price > reviewDrawings[0].anchors[1].price && reviewDrawings[1].anchors[0].price < reviewDrawings[1].anchors[1].price, { toolLong, toolShort, reviewDrawings });

  // 3) 真实画布绘制文字：默认只画出两条 R:R 2，没有 Long/Qty/Target/Stop/Outcome 长文字
  const spyDefault = await spyCanvas('review');
  check('3_实际画布只绘制紧凑的R:R标签', JSON.stringify(spyDefault.rr) === JSON.stringify(['R:R 2']) && spyDefault.native.length === 0, spyDefault);

  // 4) 拖动/修改盈亏比后标签跟着变
  const spyRatio = await spyCanvas('review', { type: 'ratio', value: 3 });
  check('4_盈亏比变化后R:R标签跟着更新', JSON.stringify(spyRatio.rr) === JSON.stringify(['R:R 2', 'R:R 3']) && spyRatio.native.length === 0, spyRatio);

  // 5) 在设置里手动重新打开「显示标签」→ 原生完整标签出现；关掉 → 又只剩 R:R
  const spyFull = await spyCanvas('review', { type: 'showLabels', value: true });
  check('5_手动开启显示标签可恢复完整原生标签', spyFull.native.some((t) => t.startsWith('Long ·') && t.includes('Qty') && t.includes('R:R')) && spyFull.native.some((t) => t.startsWith('Target ')) && spyFull.native.some((t) => t.startsWith('Stop ')) && spyFull.rr.length === 1 && spyFull.rr[0] === 'R:R 2', spyFull);
  const spyBack = await spyCanvas('review', { type: 'showLabels', value: false });
  check('6_再次关闭完整标签后恢复仅R:R', JSON.stringify(spyBack.rr) === JSON.stringify(['R:R 2', 'R:R 3']) && spyBack.native.length === 0, spyBack);

  // 7) 浅色 / 深色主题下插件都画同一枚紧凑标签
  const themes = await ev((pluginId) => {
    const c = window.__reviewDesk.chart;
    const plugin = c.plugins.getOverlays().find((o) => o.descriptor.id === pluginId);
    const data = c.getData();
    const out = {};
    for (const name of ['dark', 'light']) {
      const fills = []; const texts = [];
      const ctx = new Proxy({}, {
        get(_t, p) {
          if (p === 'measureText') return (s) => ({ width: String(s).length * 6.5 });
          if (p === 'fillText') return (s) => texts.push(String(s));
          if (['roundRect', 'beginPath', 'fill', 'stroke', 'save', 'restore', 'setLineDash'].includes(String(p))) return () => {};
          return undefined;
        },
        set(_t, p, v) { if (p === 'fillStyle') fills.push(String(v)); return true; },
      });
      plugin.render(ctx, {
        viewport: { ...c.viewport.getState(), data },
        data,
        theme: { name, background: name === 'light' ? '#ffffff' : '#0b0f17', text: name === 'light' ? '#1b2433' : '#e7ecf5', lineColor: '#4c8dff', font: { family: 'sans-serif', sizeSmall: 11 } },
      });
      out[name] = { fills, texts };
    }
    return out;
  }, PLUGIN_ID);
  check('7_深浅主题下R:R小标签配色适配', themes.dark.texts.includes('R:R 2') && themes.dark.fills.some((f) => f.includes('13, 19, 30')) && themes.light.texts.includes('R:R 2') && themes.light.fills.some((f) => f.includes('255, 255, 255')), themes);

  // 8) 旧版复盘布局：showLabels=true 的仓位在重新加载时自动迁移并写回
  await wait(800);
  const legacyReview = await ev(() => {
    const prefix = 'trade-review-desk:layout:';
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      const raw = localStorage.getItem(key) || '';
      if (!raw.includes('riskReward')) continue;
      const layout = JSON.parse(raw);
      let count = 0;
      const walk = (o) => {
        if (!o || typeof o !== 'object') return;
        if (Array.isArray(o)) { o.forEach(walk); return; }
        if (o.type === 'riskReward') { o.options = { ...(o.options || {}), showLabels: true }; count += 1; }
        for (const v of Object.values(o)) walk(v);
      };
      walk(layout);
      localStorage.setItem(key, JSON.stringify(layout));
      const symbol = key.slice(prefix.length);
      localStorage.removeItem('trade-review-desk:risk-reward-r-only-v1:review:' + symbol);
      return { key, symbol, count };
    }
    return null;
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await bootReview();
  await wait(600);
  const migratedReview = await ev((legacy) => {
    const c = window.__reviewDesk.chart;
    const raw = JSON.parse(localStorage.getItem(legacy?.key || '') || '{}');
    const stored = [];
    const walk = (o) => {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) { o.forEach(walk); return; }
      if (o.type === 'riskReward') stored.push(o.options);
      for (const v of Object.values(o)) walk(v);
    };
    walk(raw);
    return {
      chart: c.getDrawings().filter((d) => d.type === 'riskReward').map((d) => ({ name: d.name, options: d.options })),
      stored,
      marker: legacy ? localStorage.getItem('trade-review-desk:risk-reward-r-only-v1:review:' + legacy.symbol) : null,
    };
  }, legacyReview);
  const spyMigrated = await spyCanvas('review');
  check('8_旧版复盘仓位存档自动迁移为仅R:R并写回', !!legacyReview && migratedReview.chart.length === 2 && migratedReview.chart.every((d) => d.options?.showLabels === false) && migratedReview.stored.length === 2 && migratedReview.stored.every((o) => o?.showLabels === false) && migratedReview.marker === '1' && spyMigrated.rr.includes('R:R 2') && spyMigrated.rr.includes('R:R 3') && spyMigrated.native.length === 0, { legacyReview, migratedReview, spyMigrated });

  // 9) 实时看盘：同一插件，默认关闭长标签；新画仓位只显示 R:R
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 30000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await wait(1100);
  const liveInit = await ev((pluginId) => {
    const c = window.__liveDesk.chart;
    return { defaults: c.getDrawingToolDefaults('riskReward'), pluginReady: c.plugins.getOverlays().some((o) => o.descriptor.id === pluginId), activeId: window.__liveDesk.getState().activeId };
  }, PLUGIN_ID);
  const addedLive = await ev(() => {
    const c = window.__liveDesk.chart;
    const data = c.getData(); const last = data[data.length - 1]; const t0 = data[Math.max(0, data.length - 20)].time;
    const id = c.addDrawing({ type: 'riskReward', anchors: [{ time: t0, price: last.close * 0.995 }, { time: last.time, price: last.close * 0.985 }], options: { rewardRatio: 2 } });
    return { id, opts: c.getDrawingOptions(id) };
  });
  await wait(550);
  const spyLive = await spyCanvas('live');
  check('9_实时看盘新默认只绘制R:R且关闭原生标签', liveInit.defaults.showLabels === false && liveInit.pluginReady && addedLive.opts.showLabels === false && spyLive.rr.includes('R:R 2') && spyLive.native.length === 0, { liveInit, addedLive, spyLive });

  // 10) 旧版实时看盘画线（showLabels=true）关闭重开后自动迁移并回写
  await ev(({ id }) => {
    const c = window.__liveDesk.chart;
    const d = c.getDrawings().find((x) => x.id === id);
    if (d) c.updateDrawing(id, { options: { ...(d.options || {}), showLabels: true } });
  }, { id: addedLive.id });
  await wait(850);
  await ev(({ activeId }) => { localStorage.removeItem('trade-review-desk:risk-reward-r-only-v1:live:' + activeId); }, { activeId: liveInit.activeId });
  const savedLiveBefore = await ev((activeId) => { const raw = JSON.parse(localStorage.getItem('trade-review-desk:live:drawings-v1:' + activeId) || '[]'); return raw.map((d) => ({ type: d.type, options: d.options })); }, liveInit.activeId);
  await page.click('#live-close');
  await page.waitForFunction(() => !document.getElementById('live-overlay'), null, { timeout: 8000 });
  await wait(400);
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 30000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await wait(1300);
  const migratedLive = await ev((activeId) => {
    const c = window.__liveDesk.chart;
    const raw = JSON.parse(localStorage.getItem('trade-review-desk:live:drawings-v1:' + activeId) || '[]');
    return {
      chart: c.getDrawings().filter((d) => d.type === 'riskReward').map((d) => d.options),
      stored: raw.filter((d) => d.type === 'riskReward').map((d) => d.options),
      marker: localStorage.getItem('trade-review-desk:risk-reward-r-only-v1:live:' + activeId),
    };
  }, liveInit.activeId);
  const spyLiveMigrated = await spyCanvas('live');
  check('10_旧版实时看盘仓位画线关闭重开后迁移为仅R:R并写回', savedLiveBefore.some((d) => d.options?.showLabels === true) && migratedLive.chart.length === 1 && migratedLive.chart.every((o) => o?.showLabels === false) && migratedLive.stored.length === 1 && migratedLive.stored.every((o) => o?.showLabels === false) && migratedLive.marker === '1' && spyLiveMigrated.rr.includes('R:R 2') && spyLiveMigrated.native.length === 0, { savedLiveBefore, migratedLive, spyLiveMigrated });

  // 11) 手动设置 showLabels=true 的实时仓位仍可显示完整标签
  const spyLiveFull = await spyCanvas('live', { type: 'showLabels', value: true });
  const spyLiveBack = await spyCanvas('live', { type: 'showLabels', value: false });
  check('11_实时看盘手动开关完整标签均可用', spyLiveFull.native.some((t) => t.includes('Qty')) && spyLiveFull.native.some((t) => t.startsWith('Target ')) && spyLiveBack.native.length === 0 && spyLiveBack.rr.includes('R:R 2'), { spyLiveFull, spyLiveBack });

  check('12_全程无页面异常或控制台错误', errors.length === 0, errors.slice(0, 5));
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n==== ${results.length - failed.length}/${results.length} passed ====`);
if (failed.length) {
  console.log('FAILED:', failed.map((f) => f.name).join(', '));
  process.exitCode = 1;
}
