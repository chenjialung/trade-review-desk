/**
 * 实时看盘「全部品种」：币安虚拟币 50M 成交额门槛 + 传统品种全保留 + 成交额降序显示 —— 端到端测试。
 * 运行：node scripts/test-binance-volume-sort.mjs   （默认 http://127.0.0.1:4173/，可用 REVIEW_DESK_URL 覆盖）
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
/** "24h额 9.10B" -> 9.1e9；"24h额 856M" -> 8.56e8；"—" -> null */
function parseAbbrev(text) {
  const m = String(text || '').trim().replace(/^24h额\s*/, '').match(/^([\d.]+)\s*([BMK]?)$/i);
  if (!m) return null;
  const n = Number(m[1]);
  const mul = { B: 1e9, M: 1e6, K: 1e3, '': 1 }[m[2].toUpperCase()];
  return Number.isFinite(n) ? n * mul : null;
}
function isNonIncreasing(nums) {
  for (let i = 1; i < nums.length; i += 1) if (nums[i] > nums[i - 1] + 1e-9) return false;
  return true;
}
const sameSet = (a, b) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');
const fetchCatalog = async () => {
  const res = await fetch(new URL('/api/live/catalog', BASE));
  return res.json();
};

/* ───────── 1. 后端目录接口：白名单 + 50M 门槛 ───────── */
let api = null;
try {
  api = await fetchCatalog();
  const all = api.symbols || [];
  const mt5 = all.filter((s) => s.source === 'mt5');
  const binance = all.filter((s) => s.source === 'binance');
  const crypto = binance.filter((s) => s.group === 'crypto');
  const tradfi = binance.filter((s) => s.group === 'tradfi');
  const vols = binance.map((s) => s.quoteVolume);
  const numeric = vols.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  check('1_目录可访问：MT5=26（美元外汇 21 + 金/银/原油 4 + US500）+ 币安=虚拟币 + 传统品种，无错误', api.ok === true && mt5.length === 26 && crypto.length + tradfi.length === binance.length && crypto.length >= 20 && tradfi.length >= 60 && Object.keys(api.errors || {}).length === 0, { total: all.length, mt5: mt5.length, crypto: crypto.length, tradfi: tradfi.length, errors: api.errors });
  check('2_每个币安合约都带 24h 成交额(quoteVolume)/成交量(volume)/快照时间', numeric && binance.every((s) => typeof s.volume === 'number' && Number.isFinite(s.volume) && typeof s.volumeAt === 'number' && s.volumeAt > 0), { sample: binance[0] && { id: binance[0].id, quoteVolume: binance[0].quoteVolume, volume: binance[0].volume, volumeAt: binance[0].volumeAt } });
  check('3_后端目录顺序：过滤后的币安合约仍整体按 24h 成交额从高到低（不因分组/优先级打乱）', numeric && isNonIncreasing(vols) && binance[0].symbol === 'BTCUSDT' && binance[1].symbol === 'ETHUSDT', { top6: binance.slice(0, 6).map((s) => `${s.symbol}:${(s.quoteVolume / 1e9).toFixed(2)}B`) });

  const cryptoLow = crypto.filter((s) => !(s.quoteVolume >= 50_000_000));
  const dropped = ['PAXGUSDT', 'XAUTUSDT', 'APTUSDT', 'DOTUSDT', 'FARTCOINUSDT', 'WIFUSDT', '1000SHIBUSDT'];
  const bnSet = new Set(binance.map((s) => s.symbol));
  const leaked = dropped.filter((s) => bnSet.has(s));
  const mustHaveCrypto = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'ZECUSDT', 'XRPUSDT', 'DOGEUSDT', 'BNBUSDT', 'LINKUSDT', 'HYPEUSDT', 'SUIUSDT', 'ADAUSDT', 'UNIUSDT', 'TAOUSDT', 'WLDUSDT'];
  const missingCrypto = mustHaveCrypto.filter((s) => !crypto.some((x) => x.symbol === s));
  check('4_币安虚拟币（加密永续）：每一个 24h 成交额都 ≥ 50M USDT；高成交额主流币保留；PAXG/XAUT/APT/DOT/山寨等低于门槛的已剔除', cryptoLow.length === 0 && leaked.length === 0 && missingCrypto.length === 0, { crypto: crypto.length, minVolM: Number((Math.min(...crypto.map((s) => s.quoteVolume)) / 1e6).toFixed(2)), leaked, missingCrypto });

  const lowTradfi = tradfi.filter((s) => s.quoteVolume < 50_000_000);
  const mustHaveTradfi = ['XAUUSDT', 'XAGUSDT', 'XPTUSDT', 'XPDUSDT', 'CLUSDT', 'BZUSDT', 'COPPERUSDT', 'NVDAUSDT', 'SOXLUSDT', 'QQQUSDT', 'SPYUSDT'];
  const missingTradfi = mustHaveTradfi.filter((s) => !tradfi.some((x) => x.symbol === s));
  check('5_币安传统品种（TradFi 永续）不设成交额门槛：金银/原油/股票/ETF 全保留，其中大量低于 50M 的也在', lowTradfi.length >= 10 && missingTradfi.length === 0, { tradfi: tradfi.length, below50M: lowTradfi.length, sampleLow: lowTradfi.slice(0, 6).map((s) => `${s.symbol}:${(s.quoteVolume / 1e6).toFixed(1)}M`), missingTradfi });
} catch (error) {
  check('测试脚本执行完成（目录接口部分）', false, String(error?.stack || error));
}

/* ───────── 2. 浏览器界面 ───────── */
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
const reqs = { catalog: [], quotes: [] };
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
page.on('request', (r) => {
  const u = r.url();
  if (u.includes('/api/live/catalog')) reqs.catalog.push(Date.now());
  if (u.includes('/api/live/quotes')) reqs.quotes.push(Date.now());
});
const ev = (fn, arg) => page.evaluate(fn, arg);
const wait = (ms) => page.waitForTimeout(ms);

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(300);
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await wait(1200);

  // 自选页签：新默认 18 个，顺序保持，币安行显示成交额
  const pinned = await ev(() => [...document.querySelectorAll('#live-list .live-row')].map((r) => ({
    id: r.dataset.rowId, code: r.querySelector('.live-row-code')?.textContent, sub: r.querySelector('.live-row-sub')?.textContent || '', vol: r.querySelector('.live-row-vol')?.textContent || '', title: r.querySelector('.live-row-vol')?.title || '',
  })));
  const pinnedBinance = pinned.filter((r) => r.id.startsWith('binance:'));
  check('6_自选页签保持手动顺序；默认 18 个（MT5 11 个含原油 XTIUSD、无 USTEC；币安 7 个）；币安行显示「24h额」并带成交量明细', pinned.length === 18 && pinned[0].id === 'mt5:XAUUSD' && pinned[1].id === 'mt5:EURUSD' && pinnedBinance.length === 7 && pinnedBinance.every((r) => /^24h额 \d/.test(r.vol) && r.title.includes('24h 成交量')) && pinned.filter((r) => r.id.startsWith('mt5:')).every((r) => r.vol === '' && r.sub.startsWith('MT5 · ')) && pinned.some((r) => r.id === 'mt5:XTIUSD') && !pinned.some((r) => r.id === 'mt5:USTEC'), { first4: pinned.slice(0, 4).map((r) => `${r.id} | ${r.sub}${r.vol}`), binancePinned: pinnedBinance.map((r) => `${r.code}: ${r.vol}`) });

  await page.click('#live-tab-all');
  await wait(700);
  // 界面打开后再取一次后端目录作为期望（成交额实时变动）
  const uiApi = await fetchCatalog();
  const uiBinance = (uiApi.symbols || []).filter((s) => s.source === 'binance');
  const uiCrypto = uiBinance.filter((s) => s.group === 'crypto');
  const uiTradfi = uiBinance.filter((s) => s.group === 'tradfi');
  const all = await ev(() => {
    const groups = [];
    let cur = null;
    for (const el of document.getElementById('live-list').children) {
      if (el.classList.contains('live-group-head')) {
        cur = { key: el.dataset.liveGroup, name: el.querySelector('.live-group-name')?.textContent || '', count: Number(el.querySelector('.live-group-count')?.textContent || 0), expanded: el.getAttribute('aria-expanded'), rows: [] };
        groups.push(cur);
      } else if (el.classList.contains('live-row') && cur) cur.rows.push({
        id: el.dataset.rowId, code: el.querySelector('.live-row-code')?.textContent, sub: el.querySelector('.live-row-sub')?.textContent || '', vol: el.querySelector('.live-row-vol')?.textContent || '', title: el.querySelector('.live-row-vol')?.title || '', star: !!el.querySelector('.live-star'), move: !!el.querySelector('.live-move'),
      });
    }
    const list = document.getElementById('live-list');
    return { groups, rows: document.querySelectorAll('#live-list .live-row').length, scrollH: list.scrollHeight, clientH: list.clientHeight, overflowX: list.scrollWidth - list.clientWidth };
  });
  const expectedNames = ['外汇 · 美元相关', '贵金属 · MT5', '原油 · MT5', '指数 · MT5', '虚拟币 · 币安永续', '传统品种 · 币安 TradFi'];
  const mt5Counts = all.groups.slice(0, 4).map((g) => g.rows.length);
  const totalUi = (uiApi.symbols || []).length;
  check('7_全部品种只分 6 类且默认全展开：外汇美元相关 21 / 贵金属 2 / 原油 2 / 指数 1 / 虚拟币 1 组（不再细分主题）/ 传统品种 1 组', all.groups.map((g) => g.name).join('|') === expectedNames.join('|') && all.groups.every((g) => g.expanded === 'true') && JSON.stringify(mt5Counts) === JSON.stringify([21, 2, 2, 1]) && all.groups[4]?.count === uiCrypto.length && all.groups[5]?.count === uiTradfi.length && all.rows === totalUi, { heads: all.groups.map((g) => `${g.name}:${g.rows.length}`), rows: all.rows, total: totalUi });

  const binGroups = all.groups.filter((g) => g.key === 'bc:crypto' || g.key === 'bt:tradfi');
  const binRows = binGroups.flatMap((g) => g.rows);
  const perGroupVolume = binGroups.map((g) => {
    const shown = g.rows.map((r) => parseAbbrev(r.vol.replace(/^24h额\s*/, '')));
    return { name: g.name, count: g.rows.length, ok: shown.every((v) => v != null) && isNonIncreasing(shown) };
  });
  const fmtOk = binRows.every((r) => /^24h额 [\d.]+[BMK]?$/.test(r.vol) && r.title.startsWith('币安 24 小时成交额'));
  const shownIds = binRows.map((r) => r.id);
  const expectedIds = uiBinance.map((s) => s.id);
  const shownCrypto = binGroups.find((g) => g.key === 'bc:crypto')?.rows || [];
  const shownTradfi = binGroups.find((g) => g.key === 'bt:tradfi')?.rows || [];
  const cryptoShownMin = Math.min(...shownCrypto.map((r) => parseAbbrev(r.vol)).filter((v) => v != null));
  const tradfiShownLow = shownTradfi.filter((r) => parseAbbrev(r.vol) < 50_000_000);
  check('8_币安两类各自按显示 24h 成交额从高到低：虚拟币组 BTC/ETH 居前且每行 ≥ 50M，传统品种组 SOXL 居前且含低于 50M 的股票/ETF', perGroupVolume.every((g) => g.ok) && fmtOk && shownCrypto[0]?.code === 'BTC/USDT' && shownCrypto[1]?.code === 'ETH/USDT' && shownCrypto.length === uiCrypto.length && cryptoShownMin >= 50_000_000 && shownTradfi[0]?.code === 'SOXL/USDT' && shownTradfi.length === uiTradfi.length && tradfiShownLow.length >= 10 && shownIds.length === expectedIds.length && sameSet(shownIds, expectedIds), { perGroup: perGroupVolume, topCrypto: shownCrypto.slice(0, 6).map((r) => `${r.code} ${r.vol}`), minCrypto: `${(cryptoShownMin / 1e6).toFixed(1)}M`, topTradfi: shownTradfi.slice(0, 4).map((r) => `${r.code} ${r.vol}`), tradfiBelow50M: tradfiShownLow.length });
  check('9_币安每个品种行都显示缩写成交额、无旧副标题、无自选排序箭头；虚拟币与传统品种 ID 与后端目录一一对应', fmtOk && binRows.every((r) => r.sub === '' && r.star && !r.move) && sameSet(shownIds, expectedIds), { count: binRows.length, groups: binGroups.map((g) => `${g.name}:${g.rows.length}`) });

  const mt5Groups = all.groups.slice(0, 4);
  const mt5Rows = mt5Groups.flatMap((g) => g.rows);
  const mt5Ids = mt5Rows.map((r) => r.id);
  const mt5Forbidden = ['mt5:EURGBP', 'mt5:GBPJPY', 'mt5:USTEC', 'mt5:US30', 'mt5:XPTUSD', 'mt5:XPDUSD', 'mt5:XNGUSD', 'mt5:XAUAUD', 'mt5:XAUUSD-24_7', 'mt5:USOIL', 'mt5:BTCUSD', 'mt5:ETHUSD'].filter((id) => mt5Ids.includes(id));
  check('10_MT5 只显示白名单 26 个：外汇首行 EUR/USD、贵金属仅 XAUUSD/XAGUSD、原油 XTIUSD/XBRUSD、指数仅 US500；保持原顺序与「MT5 · 名称」副标题、无成交额、无被剔除品种', mt5Rows.length === 26 && mt5Rows.every((r) => r.vol === '' && r.sub.startsWith('MT5 · ') && r.star && !r.move) && mt5Groups.find((g) => g.key === 'fx:usd')?.rows[0]?.code === 'EUR/USD' && mt5Groups.find((g) => g.key === 'cmd:metal')?.rows.map((r) => r.code).join(',') === 'XAUUSD,XAGUSD' && mt5Groups.find((g) => g.key === 'cmd:oil')?.rows.map((r) => r.code).join(',') === 'XTIUSD,XBRUSD' && mt5Groups.find((g) => g.key === 'idx:us')?.rows.map((r) => r.code).join(',') === 'US500' && mt5Forbidden.length === 0, { fxFirst: mt5Groups.find((g) => g.key === 'fx:usd')?.rows.slice(0, 3).map((r) => r.code), metal: mt5Groups.find((g) => g.key === 'cmd:metal')?.rows.map((r) => r.code), oil: mt5Groups.find((g) => g.key === 'cmd:oil')?.rows.map((r) => r.code), index: mt5Groups.find((g) => g.key === 'idx:us')?.rows.map((r) => r.code), mt5Forbidden });
  check('11_全部品种列表无横向溢出、仍可纵向滚动', all.overflowX <= 1 && all.scrollH > all.clientH, { overflowX: all.overflowX, scrollH: all.scrollH, clientH: all.clientH });

  // 滚到虚拟币分组截图
  await ev(() => { const t = document.querySelector('#live-list .live-group-head[data-live-group="bc:crypto"]'); t?.scrollIntoView({ block: 'start' }); });
  await wait(400);
  const visibleTop = await ev(() => {
    const list = document.getElementById('live-list');
    const lr = list.getBoundingClientRect();
    return [...document.querySelectorAll('#live-list .live-row')].filter((r) => { const b = r.getBoundingClientRect(); return b.top >= lr.top && b.bottom <= lr.bottom; }).map((r) => r.querySelector('.live-row-code')?.textContent);
  });
  await page.screenshot({ path: path.join(ART, 'binance-volume-sort-all.png') });
  check('12_滚动到「虚拟币 · 币安永续」后可见行均为成交额排序靠前的币种（BTC/ETH 在最前）', visibleTop.length >= 6 && visibleTop[0] === 'BTC/USDT' && visibleTop.includes('ETH/USDT'), { visibleTop });

  // 搜索 USDT：币安结果按成交额降序，数量与目录一致
  await page.fill('#live-search', 'USDT');
  await wait(500);
  const searchAll = await ev(() => [...document.querySelectorAll('#live-list .live-row')].map((r) => ({ id: r.dataset.rowId, code: r.querySelector('.live-row-code')?.textContent, vol: r.querySelector('.live-row-vol')?.textContent || '' })));
  const search = searchAll.filter((r) => r.id.startsWith('binance:'));
  const searchVols = search.map((r) => parseAbbrev(r.vol.replace(/^24h额\s*/, '')));
  check('13_搜索「USDT」得到的币安结果同样按成交额从高到低、全部带成交额，数量与过滤后的币安目录一致（不再包含被剔除的低量币）', search.length === uiBinance.length && searchVols.every((v) => v != null) && isNonIncreasing(searchVols) && !search.some((r) => ['binance:PAXGUSDT', 'binance:XAUTUSDT', 'binance:APTUSDT', 'binance:DOTUSDT'].includes(r.id)), { count: search.length, mt5Matched: searchAll.filter((r) => !r.id.startsWith('binance:')).map((r) => r.code), top5: search.slice(0, 5).map((r) => `${r.code} ${r.vol}`) });
  await page.click('#live-search-clear');
  await wait(400);

  // 键盘 ↓：先点开 BTC，再按 ↓ 到当前列表的下一行 ETH
  await page.locator('#live-list .live-row[data-row-id="binance:BTCUSDT"] .live-row-main').click();
  await page.waitForFunction(() => window.__liveDesk.getState().activeId === 'binance:BTCUSDT' && window.__liveDesk.chart.getData().length > 500, null, { timeout: 30000 });
  await wait(500);
  await ev(() => { try { document.activeElement?.blur?.(); } catch { /* ignore */ } });
  const nextId = await ev(() => { const rows = [...document.querySelectorAll('#live-list .live-row')]; const i = rows.findIndex((r) => r.dataset.rowId === 'binance:BTCUSDT'); return rows[i + 1]?.dataset.rowId || ''; });
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction((id) => window.__liveDesk.getState().activeId === id && document.getElementById('live-loading')?.classList.contains('live-hidden'), nextId, { timeout: 30000 });
  await wait(300);
  const keyNav = await ev(() => ({ activeId: window.__liveDesk.getState().activeId, header: document.getElementById('live-title')?.textContent }));
  check('14_全部品种里键盘↓按成交额排序后的下一行切换（BTC → ETH）', nextId === 'binance:ETHUSDT' && keyNav.activeId === 'binance:ETHUSDT' && keyNav.header === 'ETH/USDT', { nextId, ...keyNav });

  // 报价轮询接口带成交额字段
  const quoteReq = reqs.quotes.length;
  await wait(1800);
  const lastQuoteUrl = await ev(async () => {
    const ids = ['binance:BTCUSDT', 'binance:ETHUSDT'];
    const r = await fetch('/api/live/quotes?items=' + encodeURIComponent(ids.join(',')), { cache: 'no-store' });
    return r.json();
  });
  const qItems = (lastQuoteUrl.quotes || []).filter((q) => q.id.startsWith('binance:'));
  check('15_报价轮询接口为币安品种带回最新 quoteVolume/volume（供自选行更新）', qItems.length === 2 && qItems.every((q) => typeof q.quoteVolume === 'number' && q.quoteVolume > 0 && typeof q.volume === 'number' && q.volume > 0 && typeof q.volumeAt === 'number'), { quotes: qItems.map((q) => ({ id: q.id, quoteVolume: q.quoteVolume, volume: q.volume })), polls: reqs.quotes.length - quoteReq });

  // 成交额定时刷新：等下一轮（25 秒）目录刷新，各币安分类内部仍为降序
  await page.click('#live-tab-all');
  await wait(500);
  const catBefore = reqs.catalog.length;
  await page.waitForFunction((n) => true, catBefore);
  let refreshed = false;
  for (let i = 0; i < 34 && !refreshed; i += 1) {
    await wait(1000);
    refreshed = reqs.catalog.length > catBefore;
  }
  await wait(600);
  const afterRefresh = await ev(() => {
    const groups = [];
    let cur = null;
    for (const el of document.getElementById('live-list').children) {
      if (el.classList.contains('live-group-head')) {
        const key = el.dataset.liveGroup;
        cur = key === 'bc:crypto' || key === 'bt:tradfi' ? { key, vols: [] } : null;
        if (cur) groups.push(cur);
      } else if (el.classList.contains('live-row') && cur) cur.vols.push(el.querySelector('.live-row-vol')?.textContent || '');
    }
    return groups;
  });
  const perAfter = afterRefresh.map((g) => ({ key: g.key, n: g.vols.length, shown: g.vols.map((t) => parseAbbrev(t.replace(/^24h额\s*/, ''))) }));
  const totalAfter = perAfter.reduce((sum, g) => sum + g.n, 0);
  check('16_打开面板约 25 秒后自动重拉目录刷新成交额：虚拟币/传统品种两组仍按成交额降序、总数量不变', refreshed && totalAfter === uiBinance.length && perAfter.length === 2 && perAfter.every((g) => g.n > 0 && g.shown.every((v) => v != null) && isNonIncreasing(g.shown)), { catalogRequests: reqs.catalog.length, refreshed, total: totalAfter, perGroup: perAfter.map((g) => `${g.key}:${g.n}`), top3: afterRefresh[0]?.vols.slice(0, 3) });

  check('17_全程无页面异常/控制台错误', errors.length === 0, { errors: errors.slice(0, 4) });
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
  try { await page.screenshot({ path: path.join(ART, 'binance-volume-sort-failed.png') }); } catch { /* ignore */ }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
