// MT5 实时行情时区偏移回归（端到端，默认 http://127.0.0.1:4173/）
// 复现根因：实时 worker 缓存了错误的服务器偏移（少减 1 小时），/api/live/last 的新 K 线比 /api/live/bars
// 快 1 小时，图表把相同 OHLC 当成新 K 线追加 → 重复两根、15m 倒计时变成 1 小时多。
import { chromium } from 'playwright-core';

const BASE = process.env.REVIEW_DESK_URL || 'http://127.0.0.1:4173/';
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`);
}
const getJson = async (path, opts) => {
  const res = await fetch(BASE.replace(/\/$/, '') + path, opts);
  const json = await res.json();
  if (!res.ok || json.ok === false) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
};

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: 'Asia/Shanghai' });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });

try {
  // 1) 后端：重新拉起实时 worker，/api/live/last 与历史 /api/live/bars 的最新 K 线时间必须一致
  await getJson('/api/live/release', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  await page.waitForTimeout(350);
  const api = {};
  for (const sym of ['XAUUSD', 'EURUSD', 'US500']) {
    const [last, bars] = await Promise.all([
      getJson(`/api/live/last?source=mt5&symbol=${sym}&tf=15m`),
      getJson(`/api/live/bars?source=mt5&symbol=${sym}&tf=15m&limit=4`),
    ]);
    const lastBar = last.bars[last.bars.length - 1];
    const histBar = bars.bars[bars.bars.length - 1];
    const now = Date.now();
    api[sym] = {
      lastTime: new Date(lastBar.time).toISOString(), histTime: new Date(histBar.time).toISOString(),
      sameMinuteWindow: Math.abs(lastBar.time - histBar.time) <= 15 * 60_000 + 5_000,
      lastBarAheadOfNowMin: Math.round((lastBar.time - now) / 60_000),
      countdownSec: Math.round((lastBar.time + 15 * 60_000 - now) / 1000),
      offsetHours: bars.offsetHours,
    };
  }
  check('1_实时last与历史bars的最新K线时间对齐', Object.values(api).every((x) => x.sameMinuteWindow && x.countdownSec <= 15 * 60 + 30 && x.lastBarAheadOfNowMin <= 1 && x.offsetHours >= 1 && x.offsetHours <= 4), api);

  // 2) 浏览器：打开实时看盘 MT5 15m，确认没有重复 K 线、倒计时正常
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 30000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await page.waitForTimeout(2600);
  const readChart = () => page.evaluate(() => {
    const d = window.__liveDesk.chart.getData();
    const times = d.map((b) => Number(b.time));
    const last = d[d.length - 1];
    const texts = [];
    return {
      state: window.__liveDesk.getState(), count: d.length,
      duplicateCount: times.length - new Set(times).size,
      strictlyIncreasing: times.every((t, i) => i === 0 || t > times[i - 1]),
      lastTime: last.time, lastIso: new Date(last.time).toISOString(),
      countdownSec: Math.round((last.time + 15 * 60_000 - Date.now()) / 1000),
      conn: document.getElementById('live-conn')?.textContent,
      price: document.getElementById('live-price')?.textContent,
    };
  });
  const clean = await readChart();
  check('2_实时看盘MT5十五分钟图无重复K线且倒计时不超过15分钟', clean.state.activeId === 'mt5:XAUUSD' && clean.state.timeframe === '15m' && clean.count <= 602 && clean.duplicateCount === 0 && clean.strictlyIncreasing && clean.countdownSec <= 15 * 60 + 30 && clean.countdownSec >= -900, clean);

  // 3) 前端防呆：模拟旧 worker 把 poll 的 K 线整体推后 1 小时，图表必须丢弃而不是追加重复 K 线
  await page.route('**/api/live/last?*', async (route) => {
    try {
      const response = await route.fetch();
      const json = await response.json();
      if (Array.isArray(json.bars)) json.bars = json.bars.map((b) => ({ ...b, time: Number(b.time) + 3600_000 }));
      await route.fulfill({ response, json });
    } catch {
      try { await route.fulfill({ status: 502, body: '{}' }); } catch { /* ignore */ }
    }
  });
  await page.waitForTimeout(2600);
  const guarded = await readChart();
  check('3_前端丢弃被推后一小时的未来K线不产生重复与错误倒计时', guarded.duplicateCount === 0 && guarded.strictlyIncreasing && guarded.count <= clean.count + 1 && guarded.countdownSec <= 15 * 60 + 30 && Math.abs(guarded.lastTime - clean.lastTime) <= 15 * 60_000, { clean: { count: clean.count, lastIso: clean.lastIso, countdownSec: clean.countdownSec }, guarded });

  // 4) 撤掉模拟后自动恢复正常轮询
  await page.unroute('**/api/live/last?*');
  await page.waitForTimeout(1800);
  const restored = await readChart();
  check('4_撤掉异常模拟后实时轮询恢复', restored.duplicateCount === 0 && restored.strictlyIncreasing && restored.countdownSec <= 15 * 60 + 30 && restored.conn?.includes('实时'), restored);

  check('5_全程无页面异常或控制台错误', errors.length === 0, errors.slice(0, 5));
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
