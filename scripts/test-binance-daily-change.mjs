/**
 * 币安品种「涨幅」改为和 MT5 同口径：相对昨日收盘价的当日涨跌（不再用币安滚动 24 小时涨跌幅）—— 端到端测试。
 *
 * 运行：node scripts/test-binance-daily-change.mjs   （默认 http://127.0.0.1:4173/，可用 REVIEW_DESK_URL 覆盖）
 *
 * 做法：
 *   1) 先用独立探针（scripts/binance-change-probe.py）直接向币安拉样本品种的原始 1 小时 K 线和 24h ticker；
 *   2) 在测试脚本里自己算「券商交易日界（UTC+2/+3 券商零点）之前最后一根 1h K 线的收盘价」作为昨收，
 *      校验 /api/live/quotes 与 /api/live/catalog 的 changePct 恰好等于 (最新价 − 昨收) / 昨收 × 100（保留两位）；
 *   3) 校验该值与币安滚动 24h 涨跌幅 priceChangePercent 明显不同（证明真的换了口径）；
 *   4) 浏览器打开实时看盘：顶栏涨幅、左上角极简图例、自选行、全部品种里未加自选的币安行都显示当日涨跌；
 *      MT5 品种的涨幅照旧。
 */
import { chromium } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pythonCommand } from '../live_service.mjs';

const BASE = process.env.REVIEW_DESK_URL || 'http://127.0.0.1:4173/';
const ART = path.resolve('artifacts');
fs.mkdirSync(ART, { recursive: true });
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`);
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(pathname, timeoutMs = 45000) {
  // Node 的 fetch（undici）会复用 keep-alive 连接。上面 execFileSync 同步跑探针约 20 秒期间事件循环被占住，
  // 服务端早已回收空闲连接；恢复后第一次 fetch 可能拿到这条死连接，报 TypeError: fetch failed（ECONNRESET）。
  // 只对这种传输层失败换新连接重试（不改任何断言）；HTTP 错误 / 超时 / JSON 解析错误照旧直接抛出。
  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await fetch(new URL(pathname, BASE), { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${pathname.slice(0, 60)}`);
      return await res.json();
    } catch (error) {
      if (!(error instanceof TypeError) || attempt >= 2) throw error;
      await wait(150);
    }
  }
}

/** 券商交易日界（券商服务器当地零点）的 UTC 毫秒时间戳；offsetHours：冬令时 +2 / 夏令时 +3 */
function brokerDayStartMs(nowSec, offsetHours) {
  const local = nowSec + offsetHours * 3600;
  const dayStartLocal = Math.floor(local / 86400) * 86400;
  return (dayStartLocal - offsetHours * 3600) * 1000;
}
/** 独立判断：交易日界之前最后一根 1h K 线的收盘价 = 昨收参考价 */
function refFromProbe(symEntry, probe) {
  const cutoff = brokerDayStartMs(probe.now, probe.offset);
  let ref = null;
  for (const row of symEntry?.klines || []) {
    const [openMs, close] = row;
    if (openMs < cutoff) ref = close;
  }
  return ref;
}
const pctOf = (price, ref) => (price > 0 && ref > 0 ? ((price - ref) / ref) * 100 : null);
const near = (actual, expected, tol) => typeof actual === 'number' && Number.isFinite(actual) && typeof expected === 'number' && Math.abs(actual - expected) <= tol;

const SAMPLE_WANTED = ['BTCUSDT', 'ETHUSDT', 'XAUUSDT', 'SOLUSDT', 'BNBUSDT', 'DOGEUSDT', 'TSLAUSDT', 'PAXGUSDT'];
let browser = null;
try {
  /* ───────── 一、接口层：catalog / quotes 的 changePct 是否为「相对昨收」 ───────── */
  // 让常驻 worker 重新启动，确保跑的是当前 live_worker.py（不影响数据；下次请求自动重启）
  try {
    await fetch(new URL('/api/live/release', BASE), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10000) });
  } catch { /* ignore */ }
  await wait(300);

  const catalogAt = Date.now();
  const catalog = await getJson('/api/live/catalog');
  const all = Array.isArray(catalog.symbols) ? catalog.symbols : [];
  const binance = all.filter((s) => s.source === 'binance');
  const mt5 = all.filter((s) => s.source === 'mt5');
  check('01_行情目录可用且含币安与 MT5 品种', catalog.ok === true && binance.length >= 50 && mt5.length >= 5, { binance: binance.length, mt5: mt5.length, errors: catalog.errors });

  const nums = binance.filter((s) => typeof s.changePct === 'number' && Number.isFinite(s.changePct));
  check('02_目录里每个币安品种都带涨幅数字（没有 —）', binance.length > 0 && nums.length === binance.length, { withPct: nums.length, total: binance.length, missing: binance.filter((s) => typeof s.changePct !== 'number').map((s) => s.symbol).slice(0, 6) });
  check('03_涨幅保留 2 位小数（与 MT5 round(x, 2) 相同）', nums.every((s) => Math.abs(s.changePct * 100 - Math.round(s.changePct * 100)) < 1e-6), { sample: nums.slice(0, 5).map((s) => `${s.symbol}:${s.changePct}`) });
  const pctRange = nums.map((s) => Math.abs(s.changePct));
  check('04_涨幅量级正常（不是百分比/小数混淆）', nums.length > 0 && Math.max(...pctRange) < 100, { maxAbs: Math.round(Math.max(...pctRange) * 100) / 100 });

  const SAMPLE = SAMPLE_WANTED.filter((sym) => binance.some((b) => b.symbol === sym));
  const python = process.env.PYTHON || pythonCommand();
  const probeScript = path.resolve('scripts', 'binance-change-probe.py');
  let probe = null;
  let probeError = null;
  try {
    const raw = execFileSync(python, [probeScript, ...SAMPLE], { encoding: 'utf8', timeout: 150000, maxBuffer: 32 * 1024 * 1024 });
    probe = JSON.parse(raw.trim().split(/\r?\n/).pop());
    if (!probe.ok) probeError = probe.error || 'probe not ok';
  } catch (error) {
    probeError = String(error?.message || error).slice(0, 300);
  }
  if (probe && probe.ok !== true) { probeError = probeError || probe.error || 'probe not ok'; probe = null; }
  check('05_独立探针拉到样本原始 1h K 线与 24h ticker', !!probe && SAMPLE.length >= 5 && SAMPLE.every((s) => Array.isArray(probe.symbols?.[s]?.klines) && probe.symbols[s].klines.length > 0), { error: probeError, symbols: SAMPLE, offset: probe?.offset });

  let refs = {};
  if (probe) {
    for (const sym of SAMPLE) refs[sym] = refFromProbe(probe.symbols[sym], probe);
    check('06_独立算出每个样本的昨收参考价（券商零点前最后一根 1h 收盘）', SAMPLE.every((s) => refs[s] > 0), Object.fromEntries(SAMPLE.map((s) => [s, refs[s]])));
  }

  let quotes1 = [];
  if (probe) {
    const items = ['mt5:XAUUSD', ...SAMPLE.map((s) => `binance:${s}`)];
    const data = await getJson('/api/live/quotes?items=' + encodeURIComponent(items.join(',')));
    quotes1 = data.quotes || [];
    const qmap = new Map(quotes1.map((q) => [q.id, q]));
    const quoteRows = SAMPLE.map((sym) => {
      const q = qmap.get(`binance:${sym}`) || null;
      const expected = q ? pctOf(q.price, refs[sym]) : null;
      return { sym, price: q?.price ?? null, api: q?.changePct ?? null, expected: expected == null ? null : Math.round(expected * 100) / 100, ref: refs[sym] };
    });
    check('07_实时报价 changePct = (最新价 − 昨收) / 昨收 × 100（保留两位）', quoteRows.every((r) => near(r.api, r.expected, 0.011)), quoteRows);

    const catRows = SAMPLE.map((sym) => {
      const c = binance.find((b) => b.symbol === sym);
      const expected = c ? pctOf(c.price, refs[sym]) : null;
      return { sym, price: c?.price ?? null, api: c?.changePct ?? null, expected: expected == null ? null : Math.round(expected * 100) / 100 };
    });
    check('08_目录里的 changePct 也按同一昨收口径计算', catRows.every((r) => near(r.api, r.expected, 0.011)), catRows);

    // 与币安滚动 24h 涨跌幅对比：确认数字确实换成了「当日涨跌」
    const vs = SAMPLE.map((sym) => {
      const t = probe.symbols[sym]?.ticker24 || null;
      const rolling = t ? t.priceChangePercent : null;
      const dailyFromTicker = t ? Math.round(pctOf(t.lastPrice, refs[sym]) * 100) / 100 : null;
      const api = qmap.get(`binance:${sym}`)?.changePct ?? null;
      return { sym, rolling24h: rolling, daily: dailyFromTicker, api, gap: rolling != null && dailyFromTicker != null ? Math.round((dailyFromTicker - rolling) * 100) / 100 : null };
    });
    const differ = vs.filter((v) => v.gap != null && Math.abs(v.gap) > 0.05).length;
    check('09_与币安滚动 24 小时涨跌幅明显不同（多数样本相差 > 0.05 个百分点）', differ >= Math.ceil(vs.length / 2), { differ, of: vs.length, sample: vs.slice(0, 5) });

    const mt5Gold = qmap.get('mt5:XAUUSD');
    const bnGold = qmap.get('binance:XAUUSDT');
    if (mt5Gold && bnGold && typeof mt5Gold.changePct === 'number' && typeof bnGold.changePct === 'number') {
      const diff = Math.abs(mt5Gold.changePct - bnGold.changePct);
      const rollingGold = probe.symbols.XAUUSDT?.ticker24?.priceChangePercent ?? null;
      check('10_同一时刻 MT5 黄金与币安黄金当日涨幅接近（同一交易日界；不再出现滚动 24h 的大偏差）', diff < 1.0, { mt5: mt5Gold.changePct, binance: bnGold.changePct, diff: Math.round(diff * 100) / 100, rolling24hIfOld: rollingGold });
    } else {
      check('10_同一时刻 MT5 黄金与币安黄金当日涨幅接近（同一交易日界）', false, { mt5: mt5Gold?.changePct ?? null, binance: bnGold?.changePct ?? null });
    }
  }

  /* ───────── 二、浏览器界面：顶栏 / 极简图例 / 自选行 / 全部品种行 ───────── */
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
  const ev = (fn, arg) => page.evaluate(fn, arg);

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  // 根地址现在默认直接进入实时看盘（旧版先停在复盘首屏、需要点 #btn-live）；两种入口都兼容。
  await page.waitForFunction(() => !!document.getElementById('live-overlay') || (window.__reviewDesk && window.__reviewDesk.chart), null, { timeout: 30000 });
  if (!(await ev(() => !!document.getElementById('live-overlay')))) {
    await page.click('#btn-live');
    await page.waitForSelector('#live-overlay', { timeout: 15000 });
  }
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 45000 });
  await page.waitForFunction(() => document.querySelectorAll('#live-overlay .live-row').length >= 10, null, { timeout: 20000 });
  await wait(800);

  const view0 = await ev(() => ({
    activeId: window.__liveDesk.getState().activeId,
    pinned: window.__liveDesk.getState().pinned,
    rows: [...document.querySelectorAll('#live-overlay .live-row')].map((r) => ({ id: r.dataset.rowId, chg: r.querySelector('.live-row-chg')?.textContent?.trim() || '', price: r.querySelector('.live-row-price')?.textContent?.trim() || '' })),
    header: document.getElementById('live-change')?.textContent?.trim() || '',
    mini: document.getElementById('live-mini-chg')?.textContent?.trim() || '',
  }));
  const pctRe = /^[+-]?\d+\.\d{2}%$/;
  const bnRows0 = view0.rows.filter((r) => r.id?.startsWith('binance:'));
  check('11_实时看盘自选页：币安品种行全部显示当日涨幅百分比（不是 —）', bnRows0.length >= 3 && bnRows0.every((r) => pctRe.test(r.chg)), { binancePinned: bnRows0.length, rows: bnRows0.slice(0, 8) });
  check('12_面板打开后顶栏与左上角极简图例都有涨幅且文字一致', pctRe.test(view0.header) && view0.mini === view0.header, { header: view0.header, mini: view0.mini, activeId: view0.activeId });

  /** 读界面上的百分比文字，并与接口最新报价对照，直到两者对上（报价每 1.4 秒轮询一次） */
  async function converge(selector, id) {
    let last = null;
    for (let i = 0; i < 14; i += 1) {
      const text = await ev((sel) => document.querySelector(sel)?.textContent?.trim() || '', selector);
      let api = null;
      try {
        const data = await getJson('/api/live/quotes?items=' + encodeURIComponent(id), 15000);
        const q = (data.quotes || []).find((x) => x.id === id) || null;
        api = q ? { price: q.price, changePct: q.changePct } : null;
      } catch { api = null; }
      const num = Number(text.replace('%', ''));
      last = { text, num, api };
      if (api && pctRe.test(text) && near(num, api.changePct, 0.005)) return { ...last, converged: true };
      await wait(280);
    }
    return { ...last, converged: false };
  }

  // 切到币安 BTC/USDT（自选里的币安品种）
  const hasBtc = view0.rows.some((r) => r.id === 'binance:BTCUSDT');
  if (hasBtc) {
    await page.locator('#live-overlay .live-row[data-row-id="binance:BTCUSDT"] .live-row-main').click();
    await page.waitForFunction(() => window.__liveDesk.getState().activeId === 'binance:BTCUSDT' && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
    await wait(600);
    const head = await converge('#live-change', 'binance:BTCUSDT');
    const mini = await ev(() => document.getElementById('live-mini-chg')?.textContent?.trim() || '');
    const expected = head.converged && probe ? pctOf(head.api.price, refs.BTCUSDT) : null;
    const rolling = probe?.symbols.BTCUSDT?.ticker24?.priceChangePercent ?? null;
    const sanity = expected == null ? false : near(head.num, expected, 0.06);
    const notRolling = rolling == null || expected == null || Math.abs(expected - rolling) <= 0.3 || Math.abs(head.num - rolling) > Math.abs(head.num - expected);
    check('13_BTC 顶栏涨幅与接口一致，且等于按昨收算出的当日涨跌', head.converged && sanity, { text: head.text, api: head.api?.changePct, price: head.api?.price, expectedDaily: expected == null ? null : Math.round(expected * 100) / 100, ref: refs.BTCUSDT });
    check('14_BTC 顶栏显示的是当日涨跌而不是币安滚动 24h 涨跌幅', notRolling && head.converged, { shown: head.num, daily: expected == null ? null : Math.round(expected * 100) / 100, rolling24h: rolling });
    check('15_BTC 左上角极简图例涨幅与顶栏一致', mini === head.text && pctRe.test(mini), { mini, header: head.text });

    const row = await converge('#live-overlay .live-row[data-row-id="binance:BTCUSDT"] .live-row-chg', 'binance:BTCUSDT');
    check('16_BTC 自选行涨幅与顶栏一致（同一个当日涨跌口径）', row.converged && row.text === head.text, { row: row.text, header: head.text });
  } else {
    check('13_BTC 顶栏涨幅与接口一致，且等于按昨收算出的当日涨跌', false, { error: 'BTCUSDT row not found in pinned list' });
    check('14_BTC 顶栏显示的是当日涨跌而不是币安滚动 24h 涨跌幅', false, {});
    check('15_BTC 左上角极简图例涨幅与顶栏一致', false, {});
    check('16_BTC 自选行涨幅与顶栏一致（同一个当日涨跌口径）', false, {});
  }

  // MT5 品种照旧：切回 XAUUSD，顶栏与自选行涨幅都能和接口对上
  const hasXau = await ev(() => !!document.querySelector('#live-overlay .live-row[data-row-id="mt5:XAUUSD"]'));
  if (hasXau) {
    await page.locator('#live-overlay .live-row[data-row-id="mt5:XAUUSD"] .live-row-main').click();
    await page.waitForFunction(() => window.__liveDesk.getState().activeId === 'mt5:XAUUSD' && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
    await wait(600);
    const mt5Head = await converge('#live-change', 'mt5:XAUUSD');
    check('17_MT5 品种（XAUUSD）涨幅行为不变：顶栏与接口一致', mt5Head.converged, { text: mt5Head.text, api: mt5Head.api?.changePct });
  } else {
    check('17_MT5 品种（XAUUSD）涨幅行为不变：顶栏与接口一致', false, { error: 'XAUUSD row not found' });
  }

  await page.screenshot({ path: path.join(ART, 'binance-daily-change-pinned.png') });

  // 全部品种：未加自选的币安行（只靠目录 meta 显示）也要是当日涨跌，且行内「价格 + 涨幅」自洽
  await page.click('#live-tab-all');
  await page.waitForFunction(() => document.querySelectorAll('#live-overlay .live-row').length >= 50, null, { timeout: 15000 });
  await wait(900);
  const allRows = await ev(() => [...document.querySelectorAll('#live-overlay .live-row')].map((r) => ({
    id: r.dataset.rowId,
    chg: r.querySelector('.live-row-chg')?.textContent?.trim() || '',
    price: r.querySelector('.live-row-price')?.textContent?.trim() || '',
  })));
  const bnAll = allRows.filter((r) => r.id?.startsWith('binance:'));
  check('18_全部品种里币安行数量完整且全部显示当日涨幅百分比（无 —）', bnAll.length >= 50 && bnAll.every((r) => pctRe.test(r.chg)), { rows: bnAll.length, bad: bnAll.filter((r) => !pctRe.test(r.chg)).slice(0, 5) });

  const pinnedIds = new Set(view0.pinned || []);
  const unpinnedSample = SAMPLE.map((s) => `binance:${s}`).filter((id) => !pinnedIds.has(id) && id !== 'binance:BTCUSDT' && allRows.some((r) => r.id === id));
  let unpinnedOk = false;
  let unpinnedDetail = { candidates: unpinnedSample };
  if (unpinnedSample.length > 0 && probe) {
    const id = unpinnedSample[0];
    const sym = id.slice('binance:'.length);
    const row = allRows.find((r) => r.id === id);
    const priceNum = Number(row.price.replace(/,/g, ''));
    const chgNum = Number(row.chg.replace('%', ''));
    const expected = pctOf(priceNum, refs[sym]);
    const rolling = probe.symbols[sym]?.ticker24?.priceChangePercent ?? null;
    const expDaily = expected == null ? null : Math.round(expected * 100) / 100;
    const formulaOk = expDaily != null && near(chgNum, expDaily, 0.011);
    const notRolling = rolling == null || expDaily == null || Math.abs(expDaily - rolling) <= 0.3 || Math.abs(chgNum - rolling) > Math.abs(chgNum - expDaily);
    unpinnedOk = formulaOk && notRolling;
    unpinnedDetail = { id, price: priceNum, shown: chgNum, expectedDaily: expDaily, ref: refs[sym], rolling24h: rolling, formulaOk, notRolling };
  }
  check('19_全部品种里未加自选的币安行：行内价格 + 涨幅符合「相对昨收」公式，且不是滚动 24h 值', unpinnedOk, unpinnedDetail);

  await page.screenshot({ path: path.join(ART, 'binance-daily-change-all.png') });

  const scriptErrors = errors.filter((e) => !/Failed to load resource.*(502|Bad Gateway)/i.test(e));
  check('20_全程无页面脚本异常/控制台错误（忽略上游行情接口偶发 502）', scriptErrors.length === 0, { errors: scriptErrors.slice(0, 4), upstream502: errors.length - scriptErrors.length });
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error).slice(0, 900));
  try { if (browser) { const pages = browser.contexts().flatMap((c) => c.pages()); if (pages[0]) await pages[0].screenshot({ path: path.join(ART, 'binance-daily-change-failed.png') }); } } catch { /* ignore */ }
} finally {
  try { if (browser) await browser.close(); } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
