/**
 * 实时看盘：MT5 轮询失败时的退避重连 + 状态提示 —— 端到端测试（用 Playwright 路由模拟 /api/live/last 失败，不改真实后端）。
 * 运行：node scripts/test-live-reconnect.mjs   （默认 http://127.0.0.1:4173/，可用 REVIEW_DESK_URL 覆盖）
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.REVIEW_DESK_URL || 'http://127.0.0.1:4173/';
const ART = path.resolve('artifacts');
fs.mkdirSync(ART, { recursive: true });
const TERMINAL_ERR = 'MT5 终端与券商连接已断开，正在等待终端自动重连（XAUUSD 15m 暂无新 K 线）';
const GENERIC_ERR = '测试模拟的普通临时错误';
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`);
}
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const pageErrors = [];
const consoleErrors = [];
let mode = 'pass';
const failTimes = [];
let okLast = 0;
page.on('pageerror', (e) => pageErrors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('response', (res) => { if (res.url().includes('/api/live/last') && res.status() === 200) okLast += 1; });
await page.route(/\/api\/live\/last\?source=mt5/, async (route) => {
  if (mode === 'pass') { await route.continue(); return; }
  failTimes.push(Date.now());
  const message = mode === 'terminal' ? TERMINAL_ERR : GENERIC_ERR;
  await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ ok: false, error: message }) });
});
const ev = (fn, arg) => page.evaluate(fn, arg);
const wait = (ms) => page.waitForTimeout(ms);
const connState = () => ev(() => {
  const conn = document.getElementById('live-conn');
  const chart = window.__liveDesk?.chart;
  return {
    label: conn?.querySelector('span')?.textContent || '',
    cls: conn?.className || '',
    title: conn?.title || '',
    activeId: window.__liveDesk?.getState?.().activeId || '',
    dataLen: (() => { try { return chart?.getData().length || 0; } catch { return 0; } })(),
    loadingHidden: document.getElementById('live-loading')?.classList.contains('live-hidden') || false,
    chartErrorHidden: document.getElementById('live-chart-error')?.classList.contains('live-hidden') || false,
    price: document.getElementById('live-price')?.textContent || '',
  };
});
const waitLabel = (label, timeout = 15000) => page.waitForFunction((text) => document.querySelector('#live-conn span')?.textContent === text, label, { timeout });
const gapsOf = (times) => times.slice(1).map((t, i) => t - times[i]);

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(300);
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await wait(900);
  const initial = await connState();
  check('1_初始状态：MT5 实时图已加载，徽标为「实时 · 只读」', initial.label === '实时 · 只读' && initial.cls.includes('live-conn ok') && initial.activeId === 'mt5:XAUUSD' && initial.dataLen > 100 && initial.loadingHidden, { ...initial, okLast });

  /* ───── 场景 A：终端与券商断开（后端带明确原因） ───── */
  const okBefore = okLast;
  const t0 = Date.now();
  mode = 'terminal';
  await waitLabel('终端重连…', 5000);
  const firstFail = await connState();
  check('2_第一次失败：显示「终端重连…」（不是直接「连接中断」），悬停标题带完整原因，图表数据保留', firstFail.label === '终端重连…' && firstFail.cls.includes('live-conn warn') && firstFail.title.includes('终端与券商连接已断开') && firstFail.dataLen > 100 && firstFail.chartErrorHidden && firstFail.loadingHidden && failTimes.length === 1, { ...firstFail, failTimes: failTimes.length });

  await waitLabel('终端掉线', 15000);
  const downAt = Date.now();
  const down = await connState();
  const elapsed = downAt - t0;
  const gapsA = gapsOf(failTimes.slice());
  await page.screenshot({ path: path.join(ART, 'live-reconnect-terminal-down.png') });
  check('3_持续失败约 6 秒后才显示「终端掉线」（err 状态），标题仍带券商断开原因，图表没有被清空/没有错误遮罩', down.label === '终端掉线' && down.cls.includes('live-conn err') && down.title.includes('终端与券商连接已断开') && down.dataLen > 100 && down.chartErrorHidden && down.loadingHidden && elapsed >= 5500 && elapsed <= 14000, { elapsedMs: elapsed, ...down, failures: failTimes.length, gapsMs: gapsA });

  check('4_失败期间轮询指数退避：间隔约 0.5s → 1s → 2s → 3s 封顶（不再每 0.5 秒连打终端）', gapsA.length >= 4 && gapsA[0] >= 350 && gapsA[0] <= 1100 && gapsA[1] >= 800 && gapsA[1] <= 1800 && gapsA[2] >= 1600 && gapsA[2] <= 3000 && gapsA[3] >= 2300 && gapsA[3] <= 4500 && gapsA.every((g) => g <= 4500), { gapsMs: gapsA });

  // 恢复：模拟故障消失，下一次退避轮询（最多约 3 秒后）应自动成功并回到实时
  mode = 'pass';
  const recover0 = Date.now();
  await waitLabel('实时 · 只读', 12000);
  const recoverMs = Date.now() - recover0;
  await wait(700);
  const recovered = await connState();
  check('5_故障消失后自动恢复：无需手动操作，下一轮轮询成功即回到「实时 · 只读」，标题恢复、接口重新 200', recoverMs <= 6500 && recovered.label === '实时 · 只读' && recovered.cls.includes('live-conn ok') && recovered.title === '实时 · 只读' && okLast > okBefore && recovered.dataLen > 100 && recovered.chartErrorHidden, { recoverMs, okBefore, okNow: okLast, ...recovered });

  /* ───── 场景 B：普通临时错误（不带终端/券商字样）保持原提示 ───── */
  failTimes.length = 0;
  const t1 = Date.now();
  mode = 'generic';
  await waitLabel('重连中…', 5000);
  const genericFirst = await connState();
  await waitLabel('连接中断', 15000);
  const genericElapsed = Date.now() - t1;
  const genericDown = await connState();
  const gapsB = gapsOf(failTimes.slice());
  check('6_普通错误：先显示「重连中…」、持续约 6 秒后显示「连接中断」，标题为原始错误；退避节奏相同', genericFirst.label === '重连中…' && genericFirst.title.includes(GENERIC_ERR) && genericDown.label === '连接中断' && genericDown.cls.includes('live-conn err') && genericDown.title.includes(GENERIC_ERR) && genericElapsed >= 5500 && genericElapsed <= 14000 && gapsB.length >= 4 && gapsB[0] >= 350 && gapsB[1] >= 800 && gapsB[2] >= 1600 && gapsB[3] >= 2300 && gapsB.every((g) => g <= 4500), { genericElapsed, gapsMs: gapsB, first: genericFirst.label, down: genericDown.label });

  mode = 'pass';
  const recover1 = Date.now();
  await waitLabel('实时 · 只读', 12000);
  const recoverMs1 = Date.now() - recover1;
  await wait(700);
  const final = await connState();
  check('7_第二次恢复同样自动回到「实时 · 只读」，行情继续更新', recoverMs1 <= 6500 && final.label === '实时 · 只读' && final.cls.includes('live-conn ok') && final.title === '实时 · 只读' && final.dataLen > 100 && final.chartErrorHidden && final.loadingHidden, { recoverMs1, ...final });

  const unexpectedConsole = consoleErrors.filter((t) => !/Failed to load resource|502|Bad Gateway/i.test(t));
  check('8_全程无页面异常；除模拟的 502 网络日志外无其他控制台错误', pageErrors.length === 0 && unexpectedConsole.length === 0, { pageErrors, consoleErrors: consoleErrors.slice(0, 6) });
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
  try { await page.screenshot({ path: path.join(ART, 'live-reconnect-failed.png') }); } catch { /* ignore */ }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
