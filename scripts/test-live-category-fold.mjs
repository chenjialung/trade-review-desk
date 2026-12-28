/**
 * 实时看盘「全部品种」白名单 + 精简分类 + 折叠 —— 端到端测试。
 * 运行：node scripts/test-live-category-fold.mjs   （默认 http://127.0.0.1:4173/，可用 REVIEW_DESK_URL 覆盖）
 *
 * 规则（2026-12-21 晚）：
 *  - MT5：外汇只要和美元有关的（含 USD）；指数只要 US500；大宗只要 黄金 XAUUSD / 白银 XAGUSD / 原油 XTIUSD、XBRUSD；其他都不要。
 *  - 币安：只分「虚拟币」（加密永续，不再按主题细分）和「传统品种」（TradFi 永续：股票/ETF/贵金属/能源金属等）。
 *  - 币安虚拟币：24h 成交额（USDT 计价）低于 50,000,000 的不收录；传统品种不受此门槛限制。
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import {
  BINANCE_CRYPTO_MIN_QUOTE_VOLUME,
  LIVE_CATEGORIES,
  MT5_ALLOWED_COMMODITIES,
  MT5_ALLOWED_INDICES,
  classifyLiveSymbol,
  isLiveSymbolAllowed,
  liveCategoryLabel,
} from '../src/live/live-categories.ts';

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
const buildSections = (catalog) => {
  const buckets = new Map();
  for (const meta of catalog.symbols || []) {
    const key = classifyLiveSymbol(meta);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(meta);
  }
  return LIVE_CATEGORIES.filter((def) => (buckets.get(def.key) || []).length > 0).map((def) => ({ key: def.key, label: def.label, count: buckets.get(def.key).length, ids: buckets.get(def.key).map((m) => m.id) }));
};

/* ───────── 1. 后端目录白名单 + 纯函数规则 ───────── */
let api = null;
try {
  api = await fetchCatalog();
  const all = api.symbols || [];
  const mt5 = all.filter((s) => s.source === 'mt5');
  const mt5Ids = mt5.map((s) => `mt5:${s.symbol}`);
  const expectedMt5 = [
    // 美元相关外汇 21 个（直盘 + 美元交叉盘）
    'EURUSD', 'USDJPY', 'GBPUSD', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD', 'USDAED', 'USDCNH', 'USDCZK', 'USDDKK',
    'USDHKD', 'USDHUF', 'USDMXN', 'USDNOK', 'USDPLN', 'USDSEK', 'USDSGD', 'USDTHB', 'USDTRY', 'USDZAR',
    // 黄金、白银、原油（WTI + 布伦特）
    'XAUUSD', 'XAGUSD', 'XTIUSD', 'XBRUSD',
    // 指数只要 US500
    'US500',
  ];
  check('1_MT5 目录只剩 26 个：21 个美元相关外汇 + 黄金/白银/原油(WTI、布伦特) + US500，不重不漏', mt5.length === 26 && sameSet(mt5.map((s) => s.symbol), expectedMt5) && new Set(mt5Ids).size === 26 && mt5.every((s) => ['fx', 'commodity', 'index'].includes(s.group)), { mt5: mt5.length, symbols: mt5.map((s) => s.symbol) });

  const excludedMentions = ['EURGBP', 'GBPJPY', 'EURJPY', 'AUDJPY', 'GBPAUD', 'EURJPY', 'XPTUSD', 'XPDUSD', 'XAUAUD', 'XAUUSD-24_7', 'XNGUSD', 'WTI_G7', 'BRENT_H7', 'Cocoa_H7', 'Wheat_H7', 'US30', 'USTEC', 'US2000', 'GER40', 'UK100', 'JP225', 'VIX_F7', 'DXY_H7', 'BTCUSD', 'ETHUSD', 'SOLUSD', '1000xPEPE', 'AVXUSD', 'DOGUSD'];
  const mt5Set = new Set(mt5.map((s) => s.symbol));
  const leaked = [...new Set(excludedMentions)].filter((s) => mt5Set.has(s));
  check('2_MT5 已剔除：非美元交叉盘、其他指数、铂金/钯金/黄金交叉盘/黄金 24_7/天然气/农产品/期货 CFD、全部 MT5 加密 CFD', leaked.length === 0 && !mt5.some((s) => s.group === 'mt5crypto') && mt5.every((s) => s.group !== 'fx' || s.symbol.includes('USD')) && mt5.every((s) => s.group !== 'commodity' || ['XAUUSD', 'XAGUSD', 'XTIUSD', 'XBRUSD'].includes(s.symbol)) && mt5.every((s) => s.group !== 'index' || s.symbol === 'US500'), { leaked });

  const bn = all.filter((s) => s.source === 'binance');
  const bnCrypto = bn.filter((s) => s.group === 'crypto');
  const bnTradfi = bn.filter((s) => s.group === 'tradfi');
  const badVol = bnCrypto.filter((s) => !(typeof s.quoteVolume === 'number' && Number.isFinite(s.quoteVolume) && s.quoteVolume >= 50_000_000));
  check('3_币安虚拟币：目录里每个加密永续的 24h 成交额都 ≥ 50,000,000 USDT（USDT 计价），且带成交量/快照时间', bnCrypto.length >= 20 && badVol.length === 0 && bnCrypto.every((s) => typeof s.volume === 'number' && Number.isFinite(s.volume) && typeof s.volumeAt === 'number' && s.volumeAt > 0), { crypto: bnCrypto.length, minVolM: Number((Math.min(...bnCrypto.map((s) => s.quoteVolume)) / 1e6).toFixed(2)), maxVolB: Number((Math.max(...bnCrypto.map((s) => s.quoteVolume)) / 1e9).toFixed(2)), bad: badVol.map((s) => `${s.symbol}:${s.quoteVolume}`) });

  const bnSet = new Set(bn.map((s) => s.symbol));
  const cryptoMustHave = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'ZECUSDT', 'XRPUSDT', 'DOGEUSDT', 'BNBUSDT', 'LINKUSDT', 'HYPEUSDT', 'SUIUSDT', 'ADAUSDT', 'UNIUSDT', 'TAOUSDT', 'WLDUSDT'];
  const cryptoMustDrop = ['PAXGUSDT', 'XAUTUSDT', 'APTUSDT', 'DOTUSDT', 'FARTCOINUSDT', 'WIFUSDT'];
  const cryptoMissing = cryptoMustHave.filter((s) => !bnCrypto.some((x) => x.symbol === s));
  const lowLeaked = cryptoMustDrop.filter((s) => bnSet.has(s));
  check('4_币安虚拟币门槛抽样：高成交额主流币保留；低于 50M 的 PAXG/XAUT/APT/DOT/FARTCOIN/WIF 等已不收录', cryptoMissing.length === 0 && lowLeaked.length === 0, { cryptoMissing, lowLeaked, top5: bn.slice(0, 5).map((s) => `${s.symbol}:${(s.quoteVolume / 1e9).toFixed(2)}B`) });

  const lowTradfi = bnTradfi.filter((s) => typeof s.quoteVolume === 'number' && s.quoteVolume < 50_000_000);
  const tradfiMustHave = ['XAUUSDT', 'XAGUSDT', 'NVDAUSDT', 'SOXLUSDT', 'QQQUSDT', 'SPYUSDT'];
  const tradfiMissing = tradfiMustHave.filter((s) => !bnTradfi.some((x) => x.symbol === s));
  check('5_币安传统品种（TradFi 永续：股票/ETF/贵金属/能源金属等）全部保留，不设 50M 成交额门槛（其中大量低于 50M 仍保留）', bnTradfi.length >= 60 && lowTradfi.length >= 10 && tradfiMissing.length === 0 && bnCrypto.length + bnTradfi.length === bn.length, { tradfi: bnTradfi.length, below50M: lowTradfi.length, sampleLow: lowTradfi.slice(0, 6).map((s) => `${s.symbol}:${(s.quoteVolume / 1e6).toFixed(1)}M`), tradfiMissing });

  const trimmed = [...bn].sort((a, b) => (b.quoteVolume ?? 0) - (a.quoteVolume ?? 0));
  check('6_币安后端目录（过滤后）仍整体按 24h 成交额从高到低；两类守恒且无重复', isNonIncreasing(trimmed.map((s) => s.quoteVolume ?? 0)) && new Set(bn.map((s) => s.id)).size === bn.length && !api.errors?.binance && !api.errors?.mt5, { binance: bn.length, errors: api.errors || {} });

  /* ───── 前端纯函数兜底规则（即使旧 worker 返回未过滤目录，界面也只显示白名单） ───── */
  const rules = {
    threshold: BINANCE_CRYPTO_MIN_QUOTE_VOLUME === 50_000_000 && MT5_ALLOWED_COMMODITIES.size === 4 && MT5_ALLOWED_INDICES.size === 1,
    allow: [
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'EURUSD', group: 'fx' }),
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'USDCNH', group: 'fx' }),
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'XAUUSD', group: 'commodity' }),
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'XAGUSD', group: 'commodity' }),
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'XTIUSD', group: 'commodity' }),
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'XBRUSD', group: 'commodity' }),
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'US500', group: 'index' }),
      isLiveSymbolAllowed({ source: 'binance', symbol: 'NEWCOINUSDT', group: 'crypto', quoteVolume: 50_000_000 }),
      isLiveSymbolAllowed({ source: 'binance', symbol: 'NEWSTOCKUSDT', group: 'tradfi', quoteVolume: 1_000_000 }),
    ],
    deny: [
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'EURGBP', group: 'fx' }),
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'GBPJPY', group: 'fx' }),
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'XPTUSD', group: 'commodity' }),
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'XAUUSD-24_7', group: 'commodity' }),
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'XNGUSD', group: 'commodity' }),
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'USTEC', group: 'index' }),
      isLiveSymbolAllowed({ source: 'mt5', symbol: 'BTCUSD', group: 'mt5crypto' }),
      isLiveSymbolAllowed({ source: 'binance', symbol: 'NEWCOINUSDT', group: 'crypto', quoteVolume: 49_999_999.99 }),
      isLiveSymbolAllowed({ source: 'binance', symbol: 'OLDCOINUSDT', group: 'crypto', quoteVolume: 12_000_000 }),
    ],
    unknownVolumeAllowed: isLiveSymbolAllowed({ source: 'binance', symbol: 'TICKERFAILUSDT', group: 'crypto', quoteVolume: null }),
    allApiAllowed: all.every((s) => isLiveSymbolAllowed(s)),
    allApiNotOther: all.every((s) => classifyLiveSymbol(s) !== 'other'),
  };
  const classify = {
    'mt5:EURUSD': classifyLiveSymbol({ source: 'mt5', symbol: 'EURUSD', group: 'fx' }),
    'mt5:USDCNH': classifyLiveSymbol({ source: 'mt5', symbol: 'USDCNH', group: 'fx' }),
    'mt5:XAUUSD': classifyLiveSymbol({ source: 'mt5', symbol: 'XAUUSD', group: 'commodity' }),
    'mt5:XAGUSD': classifyLiveSymbol({ source: 'mt5', symbol: 'XAGUSD', group: 'commodity' }),
    'mt5:XTIUSD': classifyLiveSymbol({ source: 'mt5', symbol: 'XTIUSD', group: 'commodity' }),
    'mt5:XBRUSD': classifyLiveSymbol({ source: 'mt5', symbol: 'XBRUSD', group: 'commodity' }),
    'mt5:US500': classifyLiveSymbol({ source: 'mt5', symbol: 'US500', group: 'index' }),
    'binance:BTCUSDT': classifyLiveSymbol({ source: 'binance', symbol: 'BTCUSDT', group: 'crypto' }),
    'binance:DOGEUSDT': classifyLiveSymbol({ source: 'binance', symbol: 'DOGEUSDT', group: 'crypto' }),
    'binance:1000PEPEUSDT': classifyLiveSymbol({ source: 'binance', symbol: '1000PEPEUSDT', group: 'crypto' }),
    'binance:XAUUSDT': classifyLiveSymbol({ source: 'binance', symbol: 'XAUUSDT', group: 'tradfi' }),
    'binance:NVDAUSDT': classifyLiveSymbol({ source: 'binance', symbol: 'NVDAUSDT', group: 'tradfi' }),
  };
  const classifyOk = classify['mt5:EURUSD'] === 'fx:usd' && classify['mt5:USDCNH'] === 'fx:usd' && classify['mt5:XAUUSD'] === 'cmd:metal' && classify['mt5:XAGUSD'] === 'cmd:metal' && classify['mt5:XTIUSD'] === 'cmd:oil' && classify['mt5:XBRUSD'] === 'cmd:oil' && classify['mt5:US500'] === 'idx:us' && classify['binance:BTCUSDT'] === 'bc:crypto' && classify['binance:DOGEUSDT'] === 'bc:crypto' && classify['binance:1000PEPEUSDT'] === 'bc:crypto' && classify['binance:XAUUSDT'] === 'bt:tradfi' && classify['binance:NVDAUSDT'] === 'bt:tradfi';
  check('7_前端兜底规则：允许/拒绝清单、50M 边界（等于收录、差 0.01 不收录）、ticker 未知不误杀、所有在后端目录里的品种都允许且不属于「其他」', rules.threshold && rules.allow.every(Boolean) && rules.deny.every((v) => v === false) && rules.unknownVolumeAllowed && rules.allApiAllowed && rules.allApiNotOther && classifyOk && liveCategoryLabel('no:such:key') === '其他', { rules, classify });

  api.__sections = buildSections(api);
  check('8_精简后的分类：只有 6 个非空分类（外汇美元相关/贵金属/原油/指数/虚拟币/传统品种），顺序与名称固定，虚拟币不再细分主题', JSON.stringify(api.__sections.map((s) => s.label)) === JSON.stringify(['外汇 · 美元相关', '贵金属 · MT5', '原油 · MT5', '指数 · MT5', '虚拟币 · 币安永续', '传统品种 · 币安 TradFi']) && JSON.stringify(api.__sections.map((s) => s.count)) === JSON.stringify([21, 2, 2, 1, bnCrypto.length, bnTradfi.length]) && api.__sections.reduce((n, s) => n + s.count, 0) === all.length && LIVE_CATEGORIES.length === 7, { sections: api.__sections.map((s) => `${s.label}:${s.count}`), total: all.length });
} catch (error) {
  check('规则测试准备', false, String(error?.stack || error));
}

/* ───────── 2. 浏览器界面 ───────── */
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
let catalogReqs = 0;
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('[console.error] ' + m.text()); });
page.on('request', (r) => { if (r.url().includes('/api/live/catalog')) catalogReqs += 1; });
const ev = (fn, arg) => page.evaluate(fn, arg);
const wait = (ms) => page.waitForTimeout(ms);
const HEAD_NAMES = ['外汇 · 美元相关', '贵金属 · MT5', '原油 · MT5', '指数 · MT5', '虚拟币 · 币安永续', '传统品种 · 币安 TradFi'];
const HEAD_KEYS = ['fx:usd', 'cmd:metal', 'cmd:oil', 'idx:us', 'bc:crypto', 'bt:tradfi'];
let uiSections = [];

const openLive = async () => {
  await page.waitForFunction(() => window.__reviewDesk && window.__reviewDesk.chart, null, { timeout: 25000 });
  await wait(300);
  await page.click('#btn-live');
  await page.waitForSelector('#live-overlay', { timeout: 10000 });
  await page.waitForFunction(() => window.__liveDesk && window.__liveDesk.chart && window.__liveDesk.chart.getData().length > 100, null, { timeout: 30000 });
  await wait(600);
};

/** 读取「全部品种」列表：分类标题（按钮）与其后紧跟的品种行。 */
const readGroups = () => ev(() => {
  const list = document.getElementById('live-list');
  const groups = [];
  let cur = null;
  for (const el of list.children) {
    if (el.classList.contains('live-group-head')) {
      cur = {
        key: el.dataset.liveGroup,
        label: el.querySelector('.live-group-name')?.textContent || '',
        count: Number(el.querySelector('.live-group-count')?.textContent || 0),
        expanded: el.getAttribute('aria-expanded'),
        tag: el.tagName,
        type: el.getAttribute('type'),
        caret: !!el.querySelector('.live-group-caret svg'),
        rows: [],
      };
      groups.push(cur);
    } else if (el.classList.contains('live-row') && cur) {
      cur.rows.push({
        id: el.dataset.rowId,
        code: el.querySelector('.live-row-code')?.textContent || '',
        sub: el.querySelector('.live-row-sub')?.textContent || '',
        vol: el.querySelector('.live-row-vol')?.textContent || '',
        title: el.querySelector('.live-row-vol')?.title || '',
        star: !!el.querySelector('.live-star'),
        move: !!el.querySelector('.live-move'),
      });
    }
  }
  const expandBtn = document.getElementById('live-cat-expand');
  const collapseBtn = document.getElementById('live-cat-collapse');
  return {
    groups,
    rowCount: document.querySelectorAll('#live-list .live-row').length,
    headCount: document.querySelectorAll('#live-list .live-group-head').length,
    scrollTop: list.scrollTop,
    scrollH: list.scrollHeight,
    clientH: list.clientHeight,
    overflowX: list.scrollWidth - list.clientWidth,
    foldbarHidden: document.getElementById('live-foldbar')?.classList.contains('live-hidden'),
    foldbar: { expandDisabled: !!expandBtn?.disabled, collapseDisabled: !!collapseBtn?.disabled },
    stored: (() => { try { return JSON.parse(localStorage.getItem('trade-review-desk:live:ui:collapsed-groups-v1') || 'null'); } catch { return 'parse-error'; } })(),
    activeId: window.__liveDesk.getState().activeId,
    focusedGroup: document.activeElement?.dataset?.liveGroup || null,
    emptyText: document.querySelector('#live-list .live-list-empty')?.textContent || '',
  };
});
const collapsedKeys = (g) => g.groups.filter((x) => x.expanded === 'false').map((x) => x.key);
const headSel = (key) => `#live-list .live-group-head[data-live-group="${key}"]`;

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await openLive();

  // 自选页签：默认 18 个自选都在新白名单内
  const pinned0 = await readGroups();
  const pinnedIds = await ev(() => [...document.querySelectorAll('#live-list .live-row')].map((r) => r.dataset.rowId));
  const pinnedAllAllowed = pinnedIds.every((id) => id.startsWith('mt5:') ? ['mt5:XAUUSD', 'mt5:EURUSD', 'mt5:GBPUSD', 'mt5:USDJPY', 'mt5:AUDUSD', 'mt5:USDCAD', 'mt5:USDCHF', 'mt5:NZDUSD', 'mt5:XAGUSD', 'mt5:XTIUSD', 'mt5:US500'].includes(id) : ['binance:XAUUSDT', 'binance:BTCUSDT', 'binance:ETHUSDT', 'binance:SOLUSDT', 'binance:BNBUSDT', 'binance:XRPUSDT', 'binance:DOGEUSDT'].includes(id));
  check('9_自选页签默认 18 个（已被白名单收敛，不含 USTEC 等被剔除品种），不显示折叠栏/分类标题', pinned0.foldbarHidden === true && pinned0.headCount === 0 && pinned0.rowCount === 18 && pinnedIds[0] === 'mt5:XAUUSD' && pinnedIds.includes('mt5:XTIUSD') && !pinnedIds.includes('mt5:USTEC') && pinnedAllAllowed && pinned0.stored === null, { rows: pinned0.rowCount, first3: pinnedIds.slice(0, 3) });

  await page.click('#live-tab-all');
  await wait(700);
  // 界面打开后再取一次后端目录作为期望（成交额实时变动，避免用旧快照）
  uiSections = buildSections(await fetchCatalog());
  let g = await readGroups();

  const domShapeOk = g.groups.length === 6 && g.groups.every((item, i) => item.key === HEAD_KEYS[i] && item.label === HEAD_NAMES[i] && item.count === uiSections[i]?.count && item.expanded === 'true' && item.tag === 'BUTTON' && item.type === 'button' && item.caret && item.rows.length === item.count) && g.rowCount === uiSections.reduce((n, s) => n + s.count, 0) && g.headCount === 6;
  check('10_全部品种只渲染 6 个分类标题（按钮 + 箭头 + 数量），顺序/名称/数量与规则一致；默认全部展开、虚拟币只有一组', domShapeOk && JSON.stringify(collapsedKeys(g)) === '[]' && g.foldbarHidden === false && g.foldbar.expandDisabled === true && g.foldbar.collapseDisabled === false, { heads: g.groups.map((x) => `${x.label}(${x.count})`), rows: g.rowCount, foldbar: g.foldbar });

  const setMismatch = g.groups.filter((item) => !sameSet(item.rows.map((r) => r.id), uiSections.find((s) => s.key === item.key)?.ids || [])).map((item) => item.key);
  const mt5OrderBad = g.groups.filter((item) => item.key.startsWith('fx:') || item.key.startsWith('cmd:') || item.key.startsWith('idx:')).filter((item) => item.rows.map((r) => r.id).join('|') !== (uiSections.find((s) => s.key === item.key)?.ids || []).join('|')).map((item) => item.key);
  const binGroups = g.groups.filter((item) => item.key === 'bc:crypto' || item.key === 'bt:tradfi');
  const binVolBad = binGroups.map((item) => ({ key: item.key, shown: item.rows.map((r) => parseAbbrev(r.vol)), fmtOk: item.rows.every((r) => /^24h额 [\d.]+[BMK]?$/.test(r.vol) && r.title.startsWith('币安 24 小时成交额') && r.sub === '' && r.star && !r.move) })).filter((x) => !x.fmtOk || x.shown.some((v) => v == null) || !isNonIncreasing(x.shown));
  const mt5RowsOk = g.groups.filter((item) => !item.key.startsWith('bc:') && !item.key.startsWith('bt:')).every((item) => item.rows.every((r) => r.vol === '' && r.sub.startsWith('MT5 · ') && r.star && !r.move));
  const cryptoShown = binGroups.find((x) => x.key === 'bc:crypto')?.rows || [];
  const tradfiShown = binGroups.find((x) => x.key === 'bt:tradfi')?.rows || [];
  const cryptoShownLow = cryptoShown.filter((r) => parseAbbrev(r.vol) < 50_000_000);
  const tradfiShownLow = tradfiShown.filter((r) => parseAbbrev(r.vol) < 50_000_000);
  check('11_行归属正确：MT5 保持目录原顺序；币安两类内部按显示 24h 成交额降序；虚拟币每一行显示成交额都 ≥ 50M；传统品种含低于 50M 的股票/ETF 行', setMismatch.length === 0 && mt5OrderBad.length === 0 && binVolBad.length === 0 && mt5RowsOk && cryptoShownLow.length === 0 && cryptoShown.length >= 20 && tradfiShownLow.length >= 5 && cryptoShown[0]?.code === 'BTC/USDT' && tradfiShown[0]?.code === 'SOXL/USDT' && g.groups.find((x) => x.key === 'fx:usd')?.rows[0]?.code === 'EUR/USD' && g.groups.find((x) => x.key === 'cmd:metal')?.rows.map((r) => r.code).join(',') === 'XAUUSD,XAGUSD' && g.groups.find((x) => x.key === 'cmd:oil')?.rows.map((r) => r.code).join(',') === 'XTIUSD,XBRUSD' && g.groups.find((x) => x.key === 'idx:us')?.rows.map((r) => r.code).join(',') === 'US500', { setMismatch, mt5OrderBad, binVolBad, cryptoShown: cryptoShown.length, tradfiShown: tradfiShown.length, tradfiBelow50M: tradfiShownLow.length, topCrypto: cryptoShown.slice(0, 5).map((r) => `${r.code} ${r.vol}`), topTradfi: tradfiShown.slice(0, 3).map((r) => `${r.code} ${r.vol}`) });
  const totalRows = g.rowCount;
  await page.screenshot({ path: path.join(ART, 'live-categories-expanded.png') });

  /* ───── 分类折叠交互 ───── */
  const cryptoCount = uiSections.find((s) => s.key === 'bc:crypto')?.count || 0;
  await page.locator(headSel('bc:crypto')).click();
  await wait(350);
  g = await readGroups();
  const collapsedCrypto = g.groups.find((x) => x.key === 'bc:crypto');
  check('12_点击「虚拟币 · 币安永续」收起：该组行全部隐藏（数量徽标不变）、其它分类不受影响、写入 localStorage、焦点留在标题上', collapsedCrypto?.expanded === 'false' && collapsedCrypto?.rows.length === 0 && collapsedCrypto?.count === cryptoCount && g.rowCount === totalRows - cryptoCount && g.headCount === 6 && g.groups.filter((x) => x.key !== 'bc:crypto').every((x) => x.expanded === 'true' && x.rows.length === x.count) && JSON.stringify(g.stored) === JSON.stringify(['bc:crypto']) && g.focusedGroup === 'bc:crypto' && g.foldbar.expandDisabled === false, { cryptoCount, rows: g.rowCount, stored: g.stored, focused: g.focusedGroup });

  await wait(1700);
  const afterPoll = await readGroups();
  check('13_报价轮询（约 1.7 秒）期间收起的分类不会复活', afterPoll.rowCount === g.rowCount && afterPoll.groups.find((x) => x.key === 'bc:crypto')?.expanded === 'false' && !afterPoll.groups.some((x) => x.key === 'bc:crypto' && x.rows.length > 0), { rows: afterPoll.rowCount, stored: afterPoll.stored });

  await page.locator(headSel('bc:crypto')).click();
  await wait(350);
  g = await readGroups();
  check('14_再次点击展开：虚拟币行全部回来（集合与顺序正常）、localStorage 清空、展开全部按钮置灰', g.groups.find((x) => x.key === 'bc:crypto')?.expanded === 'true' && sameSet(g.groups.find((x) => x.key === 'bc:crypto')?.rows.map((r) => r.id) || [], uiSections.find((s) => s.key === 'bc:crypto')?.ids || []) && g.rowCount === totalRows && JSON.stringify(g.stored) === '[]' && g.foldbar.expandDisabled === true, { rows: g.rowCount, stored: g.stored });

  // 键盘：Enter 切换，← 收起，→ 展开（在 2 行的「原油 · MT5」上测）
  await page.locator(headSel('cmd:oil')).focus();
  await page.keyboard.press('Enter'); await wait(300);
  const kb1 = await readGroups();
  await page.keyboard.press('Enter'); await wait(300);
  const kb2 = await readGroups();
  await page.keyboard.press('ArrowLeft'); await wait(300);
  const kb3 = await readGroups();
  await page.keyboard.press('ArrowRight'); await wait(300);
  const kb4 = await readGroups();
  check('15_键盘操作分类标题：Enter 收起/展开、← 收起、→ 展开，焦点始终留在标题', kb1.groups.find((x) => x.key === 'cmd:oil')?.expanded === 'false' && kb1.rowCount === totalRows - 2 && kb1.focusedGroup === 'cmd:oil' && kb2.groups.find((x) => x.key === 'cmd:oil')?.expanded === 'true' && kb2.rowCount === totalRows && kb3.groups.find((x) => x.key === 'cmd:oil')?.expanded === 'false' && kb3.rowCount === totalRows - 2 && kb4.groups.find((x) => x.key === 'cmd:oil')?.expanded === 'true' && kb4.rowCount === totalRows && kb4.focusedGroup === 'cmd:oil', { states: [kb1.rowCount, kb2.rowCount, kb3.rowCount, kb4.rowCount], focus: [kb1.focusedGroup, kb2.focusedGroup, kb3.focusedGroup, kb4.focusedGroup] });

  // 搜索：被剔除的品种搜不到；搜索无视折叠；清空恢复折叠
  await page.fill('#live-search', 'GBPJPY'); await wait(450);
  const searchExcluded1 = await readGroups();
  await page.fill('#live-search', 'EURGBP'); await wait(450);
  const searchExcluded2 = await readGroups();
  await page.fill('#live-search', 'XAU'); await wait(500);
  const searchXauIds = await ev(() => [...document.querySelectorAll('#live-list .live-row')].map((r) => r.dataset.rowId));
  await page.click('#live-search-clear'); await wait(400);
  await page.locator(headSel('bc:crypto')).click(); await wait(250);
  await page.fill('#live-search', 'BTC'); await wait(500);
  const search = await readGroups();
  const searchBtc = await ev(() => [...document.querySelectorAll('#live-list .live-row')].map((r) => r.dataset.rowId));
  await page.click('#live-search-clear'); await wait(450);
  const afterClear = await readGroups();
  check('16_搜索：已剔除的 GBPJPY/EURGBP 搜不到；「XAU」只剩 XAUUSD(MT5) 与 XAUUSDT/TradFi 等；搜索时无视虚拟币已收起仍显示 BTC，折叠栏隐藏；清空后恢复原折叠', searchExcluded1.rowCount === 0 && searchExcluded1.emptyText.includes('没有找到') && searchExcluded2.rowCount === 0 && searchExcluded2.emptyText.includes('没有找到') && searchXauIds.includes('mt5:XAUUSD') && searchXauIds.includes('binance:XAUUSDT') && !searchXauIds.some((id) => id.includes('PAXG') || id.includes('XAUT') || id.startsWith('mt5:XAUAUD')) && searchBtc.includes('binance:BTCUSDT') && search.headCount === 0 && search.foldbarHidden === true && search.groups.length === 0 && afterClear.foldbarHidden === false && collapsedKeys(afterClear).join(',') === 'bc:crypto' && afterClear.rowCount === totalRows - cryptoCount, { excluded: [searchExcluded1.rowCount, searchExcluded2.rowCount], xau: searchXauIds, searchRows: searchBtc.length, searchHasBtc: searchBtc.includes('binance:BTCUSDT'), restoredCollapsed: collapsedKeys(afterClear), restoredRows: afterClear.rowCount });
  await page.click('#live-cat-expand'); await wait(350);
  g = await readGroups();
  check('17_「展开全部」恢复 6 个分类全部展开并置灰自己', collapsedKeys(g).length === 0 && g.rowCount === totalRows && g.foldbar.expandDisabled === true && g.foldbar.collapseDisabled === false && JSON.stringify(g.stored) === '[]', { rows: g.rowCount, foldbar: g.foldbar });

  /* ───── 全部收起 / 只展开一个 / 25 秒刷新 ───── */
  await page.click('#live-cat-collapse'); await wait(450);
  g = await readGroups();
  check('18_「收起全部」后只剩 6 个分类标题与数量（0 行），回到顶部，所有分类键写入 localStorage', g.rowCount === 0 && g.groups.length === 6 && g.groups.every((x) => x.expanded === 'false' && x.rows.length === 0 && x.count > 0) && g.scrollTop === 0 && Array.isArray(g.stored) && sameSet(g.stored, HEAD_KEYS) && g.foldbar.collapseDisabled === true && g.foldbar.expandDisabled === false && g.overflowX <= 1, { heads: g.groups.map((x) => `${x.label}:${x.count}`), rows: g.rowCount, stored: g.stored });
  await page.screenshot({ path: path.join(ART, 'live-categories-collapsed.png') });

  await page.locator(headSel('cmd:oil')).click(); await wait(350);
  g = await readGroups();
  check('19_全部收起后只展开「原油 · MT5」：只显示 XTIUSD、XBRUSD 两行，其余 5 类仍收起', collapsedKeys(g).join(',') === HEAD_KEYS.filter((k) => k !== 'cmd:oil').join(',') && g.groups.find((x) => x.key === 'cmd:oil')?.rows.map((r) => r.id).join('|') === 'mt5:XTIUSD|mt5:XBRUSD' && g.rowCount === 2, { rows: g.groups.find((x) => x.key === 'cmd:oil')?.rows.map((r) => r.code), collapsed: collapsedKeys(g) });
  await page.screenshot({ path: path.join(ART, 'live-categories-one-open.png') });

  const beforeRefresh = catalogReqs;
  let refreshed = false;
  for (let i = 0; i < 36 && !refreshed; i += 1) { await wait(1000); refreshed = catalogReqs > beforeRefresh; }
  await wait(600);
  const afterRefresh = await readGroups();
  check('20_约 25 秒自动重拉目录（刷新成交额/重排）后折叠状态仍保持：仅原油展开、2 行、6 个分类标题', refreshed && collapsedKeys(afterRefresh).join(',') === HEAD_KEYS.filter((k) => k !== 'cmd:oil').join(',') && afterRefresh.rowCount === 2 && afterRefresh.groups.find((x) => x.key === 'cmd:oil')?.rows.map((r) => r.id).join('|') === 'mt5:XTIUSD|mt5:XBRUSD' && afterRefresh.groups.length === 6, { refreshed, catalogRequests: catalogReqs, rows: afterRefresh.rowCount, collapsed: collapsedKeys(afterRefresh) });

  /* ───── 窄窗 & 浅色 ───── */
  await page.setViewportSize({ width: 1100, height: 700 }); await wait(500);
  const narrow = await ev(() => {
    const list = document.getElementById('live-list');
    const lr = list.getBoundingClientRect();
    const heads = [...document.querySelectorAll('#live-list .live-group-head')];
    const clipped = heads.filter((h) => { const r = h.getBoundingClientRect(); const c = h.querySelector('.live-group-count').getBoundingClientRect(); return r.left < lr.left - 0.5 || r.right > lr.right + 0.5 || c.right > r.right + 0.5; }).map((h) => h.dataset.liveGroup);
    return { overflowX: list.scrollWidth - list.clientWidth, clipped, sideW: Math.round(document.querySelector('.live-side').getBoundingClientRect().width), heads: heads.length };
  });
  await page.screenshot({ path: path.join(ART, 'live-categories-narrow.png') });
  check('21_1100×700 窄窗：6 个分类标题与数量徽标不溢出、不裁切', narrow.overflowX <= 1 && narrow.clipped.length === 0 && narrow.heads === 6, narrow);
  await page.setViewportSize({ width: 1440, height: 900 }); await wait(400);

  /* ───── 键盘 ↑/↓ 只走展开可见行 ───── */
  await page.click('#live-cat-collapse'); await wait(350);
  await page.locator(headSel('bt:tradfi')).click(); await wait(350);
  const tradFiView = await readGroups();
  const btIds = tradFiView.groups.find((x) => x.key === 'bt:tradfi')?.rows.map((r) => r.id) || [];
  const lastBt = btIds[btIds.length - 1];
  await page.locator(`#live-list .live-row[data-row-id="${lastBt}"] .live-row-main`).click();
  await page.waitForFunction((id) => window.__liveDesk.getState().activeId === id && document.getElementById('live-loading')?.classList.contains('live-hidden'), lastBt, { timeout: 30000 });
  await wait(400);
  await ev(() => { try { document.activeElement?.blur?.(); } catch { /* ignore */ } });
  const activeBefore = await ev(() => window.__liveDesk.getState().activeId);
  await page.keyboard.press('ArrowDown'); await wait(900);
  const activeAfterDown = await ev(() => window.__liveDesk.getState().activeId);
  await page.keyboard.press('ArrowUp');
  await page.waitForFunction((id) => window.__liveDesk.getState().activeId === id && document.getElementById('live-loading')?.classList.contains('live-hidden'), btIds[btIds.length - 2], { timeout: 30000 });
  await wait(300);
  const activeAfterUp = await ev(() => window.__liveDesk.getState().activeId);
  const visibleAfterKeys = await readGroups();
  check('22_键盘 ↑/↓ 只按展开可见行切换：只展开「传统品种」时在最后一行按 ↓ 不越界跳到收起的分类，↑ 回到同分类上一行', btIds.length >= 20 && activeBefore === lastBt && activeAfterDown === lastBt && activeAfterUp === btIds[btIds.length - 2] && visibleAfterKeys.rowCount === btIds.length && collapsedKeys(visibleAfterKeys).length === 5, { tradfiRows: btIds.length, lastBt, prev: btIds[btIds.length - 2], activeBefore, activeAfterDown, activeAfterUp });

  await page.click('#live-tab-pinned'); await wait(350);
  const pinned1 = await readGroups();
  await page.click('#live-tab-all'); await wait(400);
  const backAll = await readGroups();
  check('23_切到自选页签隐藏折叠栏与分类；切回全部品种仍保持刚才的折叠状态', pinned1.foldbarHidden === true && pinned1.headCount === 0 && pinned1.rowCount === 18 && backAll.foldbarHidden === false && collapsedKeys(backAll).join(',') === collapsedKeys(visibleAfterKeys).join(',') && backAll.rowCount === btIds.length && backAll.foldbar.collapseDisabled === false, { pinnedRows: pinned1.rowCount, backRows: backAll.rowCount, collapsed: collapsedKeys(backAll).length });

  /* ───── 刷新后记住折叠状态 ───── */
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openLive();
  const reopenedPinned = await readGroups();
  await page.click('#live-tab-all'); await wait(700);
  const reopened = await readGroups();
  const reopenedOpen = reopened.groups.filter((x) => x.expanded === 'true').map((x) => x.key);
  const reopenedTradfi = reopened.groups.find((x) => x.key === 'bt:tradfi')?.rows.map((r) => r.id) || [];
  check('24_刷新并重开实时看盘后折叠状态被记住：仍只有「传统品种 · 币安 TradFi」展开、其余 5 类收起', reopenedPinned.foldbarHidden === true && reopenedOpen.join(',') === 'bt:tradfi' && reopened.groups.length === 6 && reopened.rowCount === reopenedTradfi.length && reopenedTradfi.length >= 20 && Array.isArray(reopened.stored) && sameSet(reopened.stored, HEAD_KEYS.filter((k) => k !== 'bt:tradfi')) && reopenedTradfi.join('|') === btIds.join('|'), { open: reopenedOpen, rows: reopened.rowCount, tradfiRows: reopenedTradfi.length, stored: reopened.stored?.length });

  /* ───── 浅色主题 ───── */
  await page.click('#live-close');
  await page.waitForFunction(() => !document.getElementById('live-overlay') && !window.__liveDesk, null, { timeout: 8000 });
  await wait(300);
  await page.click('#btn-theme'); await wait(500);
  await openLive();
  await page.click('#live-tab-all'); await wait(700);
  const lightState = await readGroups();
  const lightColors = await ev(() => {
    const head = document.querySelector('#live-list .live-group-head[data-live-group="bt:tradfi"]');
    const closed = document.querySelector('#live-list .live-group-head[data-live-group="fx:usd"]');
    const count = closed?.querySelector('.live-group-count');
    const overlay = document.getElementById('live-overlay');
    return { theme: overlay?.dataset.theme, openColor: head ? getComputedStyle(head).color : '', openCaret: head ? getComputedStyle(head.querySelector('.live-group-caret')).transform : '', closedCaret: closed ? getComputedStyle(closed.querySelector('.live-group-caret')).transform : '', countBg: count ? getComputedStyle(count).backgroundColor : '', overlayBg: overlay ? getComputedStyle(overlay).backgroundColor : '' };
  });
  await page.screenshot({ path: path.join(ART, 'live-categories-light.png') });
  check('25_浅色主题下折叠态正常渲染（theme=light、收起箭头旋转、数量徽标有底色、仍保持折叠状态）', lightState.foldbarHidden === false && lightState.groups.length === 6 && collapsedKeys(lightState).length === 5 && lightState.groups.find((x) => x.key === 'bt:tradfi')?.expanded === 'true' && lightColors.theme === 'light' && lightColors.closedCaret !== 'none' && lightColors.closedCaret !== lightColors.openCaret && lightColors.countBg !== 'rgba(0, 0, 0, 0)', lightColors);

  check('26_全程无页面异常/控制台错误', errors.length === 0, { errors: errors.slice(0, 4) });
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
  try { await page.screenshot({ path: path.join(ART, 'live-categories-failed.png') }); } catch { /* ignore */ }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
