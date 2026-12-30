// 复盘台端到端冒烟自测（需要本机 MT5 正在运行 + 本地服务已在 127.0.0.1:4173 启动）
// 用法：npm run serve  (另一个窗口)  →  node scripts/e2e-smoke.mjs
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const BASE = process.env.REVIEW_DESK_URL || 'http://127.0.0.1:4173/';
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const logs = [];
page.on('pageerror', (e) => logs.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') logs.push('[console.error] ' + m.text()); });
const R = {};
const ev = (fn, ...args) => page.evaluate(fn, ...args);
const debugStep = process.env.SMOKE_DEBUG ? (label, data) => console.log('[step]', label, JSON.stringify(data)) : () => {};
const check = (name, ok, detail) => { R[name] = { ok: !!ok, detail }; debugStep(name, { ok: !!ok, detail }); };
try {
  await page.goto(BASE + '?view=review', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 20000 });
  await page.waitForTimeout(800);

  // 1. 一键从 MT5 更新四个品种
  await page.click('#btn-empty-mt5');
  await page.waitForFunction(() => window.__reviewDesk.datasets.get('XAUUSD')?.fileName?.startsWith('MT5'), null, { timeout: 90000 });
  await page.waitForTimeout(1500);
  const mt5 = await ev(() => { const d = window.__reviewDesk; return { sets: [...d.datasets.values()].map((x) => ({ sym: x.symbol, broker: x.brokerSymbol, n: x.bars.length })), bars: d.chart.getData().length, ema: d.chart.getActiveIndicators().map((i) => i.id + ':' + i.params.period) }; });
  check('1_mt5_update_four_symbols', mt5.sets.length === 4 && mt5.sets.every((s) => s.n > 1000 && s.broker), mt5);
  check('2_only_ema20', mt5.ema.length === 1 && mt5.ema[0] === 'ema:20', mt5.ema);

  // 2. 画线：用真实鼠标点画三种工具
  const plot = await ev(() => { const r = document.querySelector('.tcw-chart-container').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const pt = (fx, fy) => [Math.round(plot.x + plot.w * fx), Math.round(plot.y + plot.h * fy)];
  await page.click('.tool-btn[data-tool="trendLine"]'); await page.waitForTimeout(200);
  await page.mouse.click(...pt(0.35, 0.7)); await page.waitForTimeout(250);
  await page.mouse.click(...pt(0.62, 0.38)); await page.waitForTimeout(500);
  await page.click('.tool-btn[data-tool="rectangle"]'); await page.waitForTimeout(200);
  await page.mouse.click(...pt(0.4, 0.5)); await page.waitForTimeout(250);
  await page.mouse.click(...pt(0.55, 0.32)); await page.waitForTimeout(500);
  await page.click('.tool-btn[data-tool="parallelChannel"]'); await page.waitForTimeout(200);
  await page.mouse.click(...pt(0.3, 0.68)); await page.waitForTimeout(250);
  await page.mouse.click(...pt(0.48, 0.52)); await page.waitForTimeout(250);
  await page.mouse.click(...pt(0.3, 0.58)); await page.waitForTimeout(600);
  const draw = await ev(() => window.__reviewDesk.chart.getDrawings().map((x) => x.type));
  check('3_draw_three_tools_by_mouse', draw.includes('trendLine') && draw.includes('rectangle') && draw.includes('parallelChannel'), draw);

  // 3. 切换周期
  await page.click('.tf-btn[data-tf="1h"]'); await page.waitForTimeout(1200);
  const tf = await ev(() => ({ state: window.__reviewDesk.getState().timeframe, bars: window.__reviewDesk.chart.getData().length, drawings: window.__reviewDesk.chart.getDrawings().length }));
  check('4_timeframe_switch_keeps_drawings', tf.state === '1h' && tf.drawings === 3, tf);
  await page.click('.tf-btn[data-tf="15m"]'); await page.waitForTimeout(1000);

  // 4. 切品种再切回
  await page.click('.inst-btn[data-symbol="WTI"]'); await page.waitForTimeout(2200);
  const wti = await ev(() => ({ state: window.__reviewDesk.getState(), drawings: window.__reviewDesk.chart.getDrawings().length, bars: window.__reviewDesk.chart.getData().length }));
  await page.click('.inst-btn[data-symbol="XAUUSD"]'); await page.waitForTimeout(2200);
  const back = await ev(() => ({ state: window.__reviewDesk.getState(), drawings: window.__reviewDesk.chart.getDrawings().map((x) => x.type) }));
  check('5_symbol_switch_isolated_and_restored', wti.state.symbol === 'WTI' && wti.drawings === 0 && back.state.symbol === 'XAUUSD' && back.drawings.length === 3, { wti, back });

  // 5. 刷新后数据与画线还在
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 20000 });
  await page.waitForTimeout(2500);
  const reloaded = await ev(() => ({ sets: window.__reviewDesk.datasets.size, drawings: window.__reviewDesk.chart.getDrawings().map((x) => x.type), ema: window.__reviewDesk.chart.getActiveIndicators().map((i) => i.id) }));
  check('6_reload_persists_data_and_drawings', reloaded.sets === 4 && reloaded.drawings.length === 3 && reloaded.ema.join() === 'ema', reloaded);

  // 6. 回放：点按钮 → 点一根 K 线 → 播放 → 退出
  debugStep('before replay click', await ev(() => ({ state: window.__reviewDesk.chart.getReplayState(), tool: window.__reviewDesk.chart.getDrawingTool(), toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent), bars: window.__reviewDesk.chart.getData().length, datasets: window.__reviewDesk.datasets.size })));
  await page.click('#btn-replay'); await page.waitForTimeout(700);
  debugStep('after replay click', await ev(() => ({ state: window.__reviewDesk.chart.getReplayState(), pressed: document.getElementById('btn-replay').getAttribute('aria-pressed'), picking: !!document.querySelector('.tcw-replay-picking'), active: document.activeElement?.id || document.activeElement?.tagName })));
  // 等底部回放条进入“点击一根K线开始回放”的选点状态
  await page.waitForFunction(() => !!document.querySelector('.tcw-replay-picking'), null, { timeout: 10000 });
  const box = await page.locator('#chart-host').boundingBox();
  await page.mouse.click(box.x + box.width * 0.35, box.y + box.height * 0.5); await page.waitForTimeout(900);
  debugStep('after bar click', await ev(() => ({ state: window.__reviewDesk.chart.getReplayState(), pressed: document.getElementById('btn-replay').getAttribute('aria-pressed'), picking: !!document.querySelector('.tcw-replay-picking'), active: window.__reviewDesk.chart.isReplayActive(), bars: window.__reviewDesk.chart.getData().length })));
  const picked = await ev(() => ({ active: window.__reviewDesk.chart.isReplayActive(), state: window.__reviewDesk.chart.getReplayState(), bars: window.__reviewDesk.chart.getData().length, total: window.__reviewDesk.chart.getReplayProgress().total, pressed: document.getElementById('btn-replay').getAttribute('aria-pressed') }));
  const playBtn = page.locator('.tcw-replay-play');
  if (await playBtn.isVisible().catch(() => false)) { await playBtn.click(); await page.waitForTimeout(1600); }
  const playing = await ev(() => ({ state: window.__reviewDesk.chart.getReplayState(), bars: window.__reviewDesk.chart.getData().length }));
  await page.click('#btn-replay'); await page.waitForTimeout(800);
  const exited = await ev(() => ({ active: window.__reviewDesk.chart.isReplayActive(), bars: window.__reviewDesk.chart.getData().length, drawings: window.__reviewDesk.chart.getDrawings().length }));
  check('7_replay_hides_future_and_plays', picked.active && picked.state === 'paused' && picked.bars < picked.total && playing.state === 'playing' && playing.bars >= picked.bars, { picked, playing });
  check('8_replay_exit_restores_all_and_drawings', !exited.active && exited.bars > picked.bars && exited.drawings === 3, exited);

  // 7. 再次自动更新：更新后画线仍在
  await page.click('#btn-mt5');
  await page.waitForTimeout(600);
  await page.waitForFunction(() => !document.getElementById('btn-mt5').disabled, null, { timeout: 90000 });
  await page.waitForTimeout(1500);
  const again = await ev(() => ({ drawings: window.__reviewDesk.chart.getDrawings().map((x) => x.type), bars: window.__reviewDesk.chart.getData().length }));
  check('9_second_mt5_update_keeps_drawings', again.drawings.length === 3, again);

  await page.screenshot({ path: 'artifacts/e2e-final-state.png' });
} catch (e) {
  R.error = String((e && e.stack) || e).slice(0, 1500);
}
R.logs = logs.slice(0, 15);
const failed = Object.entries(R).filter(([k, v]) => v && typeof v === 'object' && 'ok' in v && !v.ok).map(([k]) => k);
fs.writeFileSync('artifacts/e2e-smoke-result.json', JSON.stringify(R, null, 2));
console.log(failed.length === 0 && !R.error ? 'ALL PASS' : 'FAILED: ' + JSON.stringify({ failed, error: R.error, logs: R.logs }));
await browser.close();
process.exit(failed.length === 0 && !R.error ? 0 : 1);
