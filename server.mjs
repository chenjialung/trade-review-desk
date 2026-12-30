#!/usr/bin/env node
/**
 * 复盘台本地服务器：
 *  - 托管 dist/ 下的静态页面（127.0.0.1，仅本机可访问）
 *  - POST /api/mt5/update：从本机 MT5 拉取品种（XAUUSD/WTI/EURUSD/USDJPY/US500）的 1 分钟 K 线（只读）
 *  - POST /api/binance/update：从币安 USDⓈ-M 合约拉取 K 线（默认 1 分钟，公开行情，无需密钥），并按 MT5 作息（服务器时间的周末 + 每日休市）剔除休市时段
 *  - 交易日志：SQLite（userdata/交易复盘.db），接口 /api/journal/*
 *  - POST /api/mt5/deals：同步 MT5 历史成交（自动记账）
 *  - POST /api/ocr：识别币安成交截图（本地离线 OCR，先返回待确认行）
 * 不提供任何下单、改单、平仓接口。
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { LiveService, validateLiveQuery } from './live_service.mjs';
import { prepareLiveEnvironment } from './live_launcher.mjs';
import { BinancePrivateService, PrivateError } from './binance_private.mjs';
import { AlertService, AlertError } from './alert_service.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(ROOT, 'dist');
const USERDATA = path.join(ROOT, 'userdata');
const DB_PATH = process.env.REVIEW_DB_PATH ? path.resolve(process.env.REVIEW_DB_PATH) : path.join(USERDATA, '交易复盘.db');
/** 交易日志的复盘图原件（同一天 + 同一品种共用一张）；可用 REVIEW_CHARTS_DIR 指向测试目录 */
const CHARTS_DIR = process.env.REVIEW_CHARTS_DIR ? path.resolve(process.env.REVIEW_CHARTS_DIR) : path.join(USERDATA, '复盘图');
const BRIDGE = path.join(ROOT, 'mt5_bridge.py');
const DEALS_BRIDGE = path.join(ROOT, 'mt5_deals.py');
const OCR_BRIDGE = path.join(ROOT, 'ocr_bridge.py');
const BINANCE_BRIDGE = path.join(ROOT, 'binance_bridge.py');
const liveService = new LiveService();
const binancePrivate = new BinancePrivateService({ userDataDir: USERDATA });
const alertService = new AlertService({
  liveService,
  userDataDir: USERDATA,
  configPath: process.env.ALERT_CONFIG_PATH ? path.resolve(process.env.ALERT_CONFIG_PATH) : undefined,
  channelsPath: process.env.ALERT_CHANNELS_PATH ? path.resolve(process.env.ALERT_CHANNELS_PATH) : undefined,
});
const HOST = process.env.HOST || '127.0.0.1';
if (!['127.0.0.1', 'localhost', '::1'].includes(String(HOST).toLowerCase())) {
  throw new Error(`复盘台只允许监听回环地址，拒绝 HOST=${HOST}`);
}
const PORT = Number(process.env.PORT || 4173);
const OPEN_BROWSER = process.argv.includes('--open');
const ALLOWED_SYMBOLS = new Set(['XAUUSD', 'WTI', 'EURUSD', 'USDJPY', 'US500']);
const BINANCE_SYMBOLS = new Set(['XAUUSDT', 'CLUSDT']);
const BINANCE_BASE = process.env.BINANCE_BASE || 'https://fapi.binance.com';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};

let updateInFlight = null;
let dealsInFlight = null;
/** 实时看盘前端发布的当前图表上下文（只在本机进程内存，供讲盘陪审团/自动化读取，不写磁盘）。 */
let reviewContextSnapshot = null;
const reviewContextClosedOwners = new Set();

function isLoopbackAddress(address) {
  const value = String(address || '').toLowerCase();
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1';
}

/* ───────────────────────── 数据库 ───────────────────────── */

fs.mkdirSync(USERDATA, { recursive: true });
fs.mkdirSync(CHARTS_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA busy_timeout = 8000');

db.exec(`
CREATE TABLE IF NOT EXISTS trades(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ext_id TEXT UNIQUE,
  platform TEXT, symbol TEXT, side TEXT, qty REAL,
  entry_price REAL, exit_price REAL, sl REAL, tp REAL,
  open_time TEXT, close_time TEXT,
  profit REAL, commission REAL, swap REAL, net REAL,
  risk_per_price REAL, risk_money REAL, r REAL,
  setup TEXT, note TEXT, source TEXT,
  created_at TEXT, updated_at TEXT,
  suspect INTEGER DEFAULT 0,
  sl_src TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_open ON trades(open_time);
CREATE TABLE IF NOT EXISTS notes(
  id TEXT PRIMARY KEY,
  date TEXT, symbol TEXT, title TEXT, content TEXT,
  tags TEXT, linked TEXT,
  created_at INTEGER, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS review_charts(
  ckey TEXT PRIMARY KEY,
  date TEXT, symbol TEXT, mime TEXT, file TEXT, updated_at TEXT
);
`);

// 增量列（旧库兼容）
for (const col of [
  'tags TEXT DEFAULT ""',
  'emotion TEXT DEFAULT ""',
  'planned_rr REAL',
  'exit_reason TEXT DEFAULT ""',
  'compliant TEXT DEFAULT ""',
  'mode TEXT DEFAULT "实盘"',
  'screenshots TEXT DEFAULT ""',
  'tp_src TEXT DEFAULT ""',
]) {
  try { db.exec(`ALTER TABLE trades ADD COLUMN ${col}`); } catch { /* 已存在 */ }
}

const BJ_OFFSET = 8 * 3600 * 1000;

function pad(n) { return String(n).padStart(2, '0'); }

function nowStr() {
  const d = new Date(Date.now() + BJ_OFFSET);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** 库里的北京时间字符串 → epoch ms（真 UTC） */
function bjToMs(value) {
  if (value == null || value === '') return null;
  const s = String(value).trim().replace(' ', 'T');
  const ms = Date.parse(`${s.length <= 10 ? `${s}T00:00:00` : s}+08:00`);
  return Number.isFinite(ms) ? ms : null;
}

/** epoch ms → 北京时间字符串 */
function msToBj(ms, withSeconds = true) {
  if (ms == null || !Number.isFinite(ms)) return null;
  const d = new Date(ms + BJ_OFFSET);
  const base = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return withSeconds ? `${base}:${pad(d.getUTCSeconds())}` : base;
}

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

function jsonArray(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

/** 用净盈亏 / 风险金额得到 R */
function calcR(net, entry, sl, riskPerPrice) {
  if (net == null || entry == null || sl == null) return [null, null];
  const d = Math.abs(entry - sl);
  if (!(d > 0)) return [null, null];
  const rpp = riskPerPrice;
  if (!rpp) return [null, null];
  const risk = d * rpp;
  if (!(risk > 0)) return [null, null];
  return [risk, net / risk];
}

function rowToTrade(row) {
  const tags = jsonArray(row.tags);
  const shots = jsonArray(row.screenshots);
  const suspect = Number(row.suspect) === 1;
  const trade = {
    id: String(row.ext_id),
    symbol: String(row.symbol || ''),
    direction: row.side === 'short' ? 'short' : 'long',
    entryTime: bjToMs(row.open_time) ?? 0,
    createdAt: bjToMs(row.created_at) ?? Date.now(),
    updatedAt: bjToMs(row.updated_at) ?? Date.now(),
    platform: row.platform || '',
    source: row.source || '',
    fee: row.commission ?? null,
    swap: row.swap ?? null,
    grossPnl: row.profit ?? null,
    riskPerPrice: row.risk_per_price ?? null,
    exitReason: row.exit_reason || '',
    compliant: row.compliant || '',
    mode: row.mode || '实盘',
    suspect,
    slSrc: row.sl_src || '',
  };
  const exitTime = bjToMs(row.close_time);
  if (exitTime != null) trade.exitTime = exitTime;
  if (row.entry_price != null) trade.entryPrice = Number(row.entry_price);
  if (row.exit_price != null) trade.exitPrice = Number(row.exit_price);
  if (row.sl != null && Number(row.sl) !== 0) trade.stopPrice = Number(row.sl);
  if (row.tp != null && Number(row.tp) !== 0) trade.targetPrice = Number(row.tp);
  if (row.qty != null) trade.quantity = Number(row.qty);
  if (row.net != null) trade.pnl = Number(row.net);
  if (row.risk_money != null) trade.riskAmount = Number(row.risk_money);
  // 可疑 R（|R|>8，多半是止损识别错了）不参与 R 统计
  if (row.r != null && !suspect) trade.rMultiple = Number(row.r);
  if (row.planned_rr != null) trade.plannedRR = Number(row.planned_rr);
  if (row.setup) trade.setup = String(row.setup);
  if (tags.length > 0) trade.tags = tags;
  if (row.emotion) trade.emotion = String(row.emotion);
  if (shots.length > 0) trade.screenshots = shots;
  if (row.note) trade.notes = String(row.note);
  return trade;
}

function noteToRow(note) {
  return {
    id: String(note.id),
    date: String(note.date || ''),
    symbol: note.symbol ? String(note.symbol) : null,
    title: String(note.title || ''),
    content: String(note.contentMarkdown || ''),
    tags: JSON.stringify(note.tags ?? []),
    linked: JSON.stringify(note.linkedTradeIds ?? []),
    created_at: Number(note.createdAt) || Date.now(),
    updated_at: Number(note.updatedAt) || Date.now(),
  };
}

function rowToNote(row) {
  const note = {
    id: String(row.id),
    date: String(row.date || ''),
    title: String(row.title || ''),
    contentMarkdown: String(row.content || ''),
    createdAt: Number(row.created_at) || Date.now(),
    updatedAt: Number(row.updated_at) || Date.now(),
  };
  const tags = jsonArray(row.tags);
  const linked = jsonArray(row.linked);
  if (row.symbol) note.symbol = String(row.symbol);
  if (tags.length > 0) note.tags = tags;
  if (linked.length > 0) note.linkedTradeIds = linked;
  return note;
}

const getTradeStmt = db.prepare('SELECT * FROM trades WHERE ext_id = ?');
const listTradesStmt = db.prepare('SELECT * FROM trades ORDER BY COALESCE(close_time, open_time) DESC, id DESC');
const deleteTradeStmt = db.prepare('DELETE FROM trades WHERE ext_id = ?');
const listNotesStmt = db.prepare('SELECT * FROM notes ORDER BY updated_at DESC');
const getNoteStmt = db.prepare('SELECT * FROM notes WHERE id = ?');
const deleteNoteStmt = db.prepare('DELETE FROM notes WHERE id = ?');
const listChartsStmt = db.prepare('SELECT ckey, date, symbol, mime, file, updated_at FROM review_charts ORDER BY date DESC, symbol ASC');
const getChartStmt = db.prepare('SELECT * FROM review_charts WHERE ckey = ?');
const upsertChartStmt = db.prepare(`INSERT INTO review_charts(ckey, date, symbol, mime, file, updated_at)
  VALUES(?,?,?,?,?,?)
  ON CONFLICT(ckey) DO UPDATE SET date=excluded.date, symbol=excluded.symbol, mime=excluded.mime, file=excluded.file, updated_at=excluded.updated_at`);
const deleteChartStmt = db.prepare('DELETE FROM review_charts WHERE ckey = ?');

const CHART_MIME_EXT = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
]);
const CHART_MAX_BYTES = 20 * 1024 * 1024;

/** 复盘图键：`YYYY-MM-DD|SYMBOL`（按开仓日期 + 品种共用） */
function parseChartKey(rawKey) {
  const key = String(rawKey || '').trim();
  const sep = key.indexOf('|');
  if (sep <= 0) return null;
  const date = key.slice(0, sep);
  const symbol = key.slice(sep + 1).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !symbol || symbol.length > 64) return null;
  return { key, date, symbol };
}

function chartMeta(row) {
  return {
    key: String(row.ckey),
    date: String(row.date || ''),
    symbol: String(row.symbol || ''),
    updatedAt: String(row.updated_at || ''),
  };
}

function chartFilePath(file) {
  const base = path.basename(String(file || ''));
  return base ? path.join(CHARTS_DIR, base) : null;
}

function removeChartFile(file) {
  const p = chartFilePath(file);
  if (!p) return;
  try { fs.unlinkSync(p); } catch { /* 文件不存在也无妨 */ }
}

function saveChartFromDataUrl(rawKey, image) {
  const info = parseChartKey(rawKey);
  if (!info) throw new Error('复盘图键格式不正确（应为 YYYY-MM-DD|品种）');
  const text = String(image || '');
  const match = /^data:(image\/(?:png|jpe?g|webp|gif));base64,([\s\S]+)$/i.exec(text);
  if (!match) throw new Error('图片数据格式不支持（仅支持 PNG / JPG / WebP / GIF）');
  let mime = match[1].toLowerCase();
  if (mime === 'image/jpg') mime = 'image/jpeg';
  const ext = CHART_MIME_EXT.get(mime);
  if (!ext) throw new Error('图片类型不支持（仅支持 PNG / JPG / WebP / GIF）');
  const bytes = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (!bytes.length) throw new Error('图片内容为空');
  if (bytes.length > CHART_MAX_BYTES) throw new Error('图片超过 20 MB，请压缩或裁剪后再上传');
  const fileName = `${randomBytes(10).toString('hex')}${ext}`;
  const fullPath = path.join(CHARTS_DIR, fileName);
  fs.mkdirSync(CHARTS_DIR, { recursive: true });
  fs.writeFileSync(fullPath, bytes);
  const old = getChartStmt.get(info.key);
  const ts = nowStr();
  upsertChartStmt.run(info.key, info.date, info.symbol, mime, fileName, ts);
  if (old?.file && old.file !== fileName) removeChartFile(old.file);
  return { ...info, mime, file: fileName, updatedAt: ts, bytes: bytes.length };
}

function clearAllCharts() {
  const rows = listChartsStmt.all();
  db.exec('DELETE FROM review_charts');
  for (const row of rows) removeChartFile(row.file);
}

function upsertTrade(t) {
  const extId = String(t.id || '').trim();
  if (!extId) throw new Error('缺少交易 id');
  const old = getTradeStmt.get(extId) ?? null;
  const ts = nowStr();
  const entry = num(t.entryPrice);
  if (entry == null) throw new Error('缺少入场价');
  const sl = num(t.stopPrice);
  const net = num(t.pnl);
  const qty = num(t.quantity);
  const platform = old?.platform || t.platform || '手工';
  const source = old?.source || t.source || '复盘台';
  let rpp = num(t.riskPerPrice) ?? (old ? num(old.risk_per_price) : null);
  if (!rpp && (platform === '手工' || platform === '币安' || platform === '复盘台')) rpp = qty;
  let risk = null;
  let r = null;
  const manualRisk = num(t.riskAmount);
  if (manualRisk != null && manualRisk > 0) {
    risk = manualRisk;
    if (net != null) r = net / manualRisk;
  } else {
    [risk, r] = calcR(net, entry, sl, rpp);
  }
  if (r == null && num(t.rMultiple) != null) r = num(t.rMultiple);
  const suspect = r != null && Math.abs(r) > 8 ? 1 : 0;
  const slChanged = !old || (num(old.sl) ?? null) !== sl;
  const slSrc = sl == null ? '' : (old?.sl_src === 'manual' || slChanged ? 'manual' : (old?.sl_src || 'auto'));
  const tp = num(t.targetPrice);
  const tpChanged = !old || (num(old.tp) ?? null) !== tp;
  const tpSrc = tp == null ? '' : (old?.tp_src === 'manual' || tpChanged ? 'manual' : (old?.tp_src || 'auto'));

  const values = {
    ext_id: extId,
    platform,
    symbol: String(t.symbol || ''),
    side: t.direction === 'short' ? 'short' : 'long',
    qty,
    entry_price: entry,
    exit_price: num(t.exitPrice),
    sl,
    tp,
    tp_src: tpSrc,
    open_time: msToBj(num(t.entryTime) ?? Date.now()),
    close_time: num(t.exitTime) != null ? msToBj(num(t.exitTime)) : null,
    profit: num(t.grossPnl) ?? (old ? num(old.profit) : null),
    commission: num(t.fee) ?? (old ? num(old.commission) : null),
    swap: num(t.swap) ?? (old ? num(old.swap) : null),
    net,
    risk_per_price: rpp,
    risk_money: risk,
    r,
    setup: t.setup ? String(t.setup) : '',
    note: t.notes ? String(t.notes) : '',
    source,
    tags: JSON.stringify(t.tags ?? []),
    emotion: t.emotion ? String(t.emotion) : '',
    planned_rr: num(t.plannedRR),
    exit_reason: t.exitReason ? String(t.exitReason) : '',
    compliant: t.compliant ? String(t.compliant) : '',
    mode: t.mode ? String(t.mode) : '实盘',
    screenshots: JSON.stringify(t.screenshots ?? []),
    suspect,
    sl_src: slSrc,
    created_at: old?.created_at || ts,
    updated_at: ts,
  };

  if (old) {
    db.prepare(`UPDATE trades SET platform=?, symbol=?, side=?, qty=?, entry_price=?, exit_price=?, sl=?, tp=?,
      open_time=?, close_time=?, profit=?, commission=?, swap=?, net=?, risk_per_price=?, risk_money=?, r=?,
      setup=?, note=?, source=?, tags=?, emotion=?, planned_rr=?, exit_reason=?, compliant=?, mode=?, screenshots=?,
      suspect=?, sl_src=?, tp_src=?, updated_at=? WHERE ext_id=?`).run(
      values.platform, values.symbol, values.side, values.qty, values.entry_price, values.exit_price, values.sl, values.tp,
      values.open_time, values.close_time, values.profit, values.commission, values.swap, values.net,
      values.risk_per_price, values.risk_money, values.r,
      values.setup, values.note, values.source, values.tags, values.emotion, values.planned_rr,
      values.exit_reason, values.compliant, values.mode, values.screenshots,
      values.suspect, values.sl_src, values.tp_src, values.updated_at, extId,
    );
  } else {
    db.prepare(`INSERT INTO trades(ext_id, platform, symbol, side, qty, entry_price, exit_price, sl, tp,
      open_time, close_time, profit, commission, swap, net, risk_per_price, risk_money, r,
      setup, note, source, tags, emotion, planned_rr, exit_reason, compliant, mode, screenshots,
      suspect, sl_src, tp_src, created_at, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      values.ext_id, values.platform, values.symbol, values.side, values.qty, values.entry_price, values.exit_price,
      values.sl, values.tp, values.open_time, values.close_time, values.profit, values.commission, values.swap,
      values.net, values.risk_per_price, values.risk_money, values.r,
      values.setup, values.note, values.source, values.tags, values.emotion, values.planned_rr,
      values.exit_reason, values.compliant, values.mode, values.screenshots,
      values.suspect, values.sl_src, values.tp_src, values.created_at, values.updated_at,
    );
  }
  return rowToTrade(getTradeStmt.get(extId));
}

/** 同步/识别得到的行：只覆盖行情与金额字段，手填过的止损、备注、策略、合规等一律保留 */
function upsertSyncedRow(t) {
  const extId = String(t.ext_id || '').trim();
  if (!extId) throw new Error('缺少 ext_id');
  const old = getTradeStmt.get(extId) ?? null;
  const ts = nowStr();
  const entry = num(t.entry_price);
  if (entry == null) throw new Error('缺少入场价');
  const slAuto = num(t.sl);
  const manual = old?.sl_src === 'manual' || (old && Number(old.sl) > 0 && !slAuto);
  const sl = manual ? num(old.sl) : (slAuto ?? (old ? num(old.sl) : null));
  const slSrc = manual ? 'manual' : (sl ? 'auto' : '');
  // 止盈与止损同样保护：手工填过（tp_src='manual'）或旧库自带止盈的，不被同步结果覆盖
  const oldTp = old ? num(old.tp) : null;
  const tpAuto = num(t.tp);
  const tpManual = old?.tp_src === 'manual' || (oldTp != null && oldTp > 0 && old?.tp_src !== 'auto');
  const tp = tpManual ? oldTp : (tpAuto ?? oldTp);
  const tpSrc = tp == null ? '' : (tpManual ? 'manual' : (tpAuto != null ? 'auto' : (old?.tp_src || '')));
  const net = num(t.net);
  const rpp = num(t.risk_per_price) ?? (old ? num(old.risk_per_price) : null);
  const [risk, r] = calcR(net, entry, sl, rpp);
  const suspect = r != null && Math.abs(r) > 8 ? 1 : 0;

  if (old) {
    db.prepare(`UPDATE trades SET qty=?, entry_price=?, exit_price=?, tp=?, tp_src=?, open_time=?, close_time=?,
      profit=?, commission=?, swap=?, net=?, sl=?, risk_per_price=?, risk_money=?, r=?, suspect=?, sl_src=?, updated_at=?
      WHERE ext_id=?`).run(
      num(t.qty), entry, num(t.exit_price), tp, tpSrc, t.open_time || old.open_time, t.close_time || old.close_time,
      num(t.profit), num(t.commission), num(t.swap), net, sl, rpp, risk, r, suspect, slSrc, ts, extId,
    );
    return { id: old.id, isNew: false };
  }
  const info = db.prepare(`INSERT INTO trades(ext_id, platform, symbol, side, qty, entry_price, exit_price, sl, tp,
      open_time, close_time, profit, commission, swap, net, risk_per_price, risk_money, r,
      setup, note, source, tags, emotion, exit_reason, compliant, mode, screenshots,
      suspect, sl_src, tp_src, created_at, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    extId, t.platform || 'MT5', String(t.symbol || ''), t.side === 'short' ? 'short' : 'long', num(t.qty),
    entry, num(t.exit_price), sl, tp, t.open_time || null, t.close_time || null,
    num(t.profit), num(t.commission), num(t.swap), net, rpp, risk, r,
    t.setup || '', t.note || '', t.source || '', '[]', '', '', '', '实盘', '[]',
    suspect, slSrc, tpSrc, ts, ts,
  );
  return { id: Number(info.lastInsertRowid), isNew: true };
}

function upsertNote(note) {
  const row = noteToRow(note);
  const old = getNoteStmt.get(row.id);
  if (old) {
    db.prepare('UPDATE notes SET date=?, symbol=?, title=?, content=?, tags=?, linked=?, created_at=?, updated_at=? WHERE id=?')
      .run(row.date, row.symbol, row.title, row.content, row.tags, row.linked, row.created_at, row.updated_at, row.id);
  } else {
    db.prepare('INSERT INTO notes(id, date, symbol, title, content, tags, linked, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(row.id, row.date, row.symbol, row.title, row.content, row.tags, row.linked, row.created_at, row.updated_at);
  }
  return rowToNote(getNoteStmt.get(row.id));
}

/* ───────────────────────── HTTP 帮助 ───────────────────────── */

function openBrowser(url) {
  try {
    let child;
    if (process.platform === 'win32') {
      child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.unref();
  } catch {
    // 打开浏览器失败不影响服务本身。
  }
}

function sendJson(req, res, statusCode, payload) {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  let body = raw;
  if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    body = gzipSync(raw, { level: 4 });
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(statusCode, headers);
  res.end(body);
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  return raw ? JSON.parse(raw) : {};
}

/**
 * 只允许本机页面对 /api/* 发起写请求：
 *  - 必须带 application/json 的 Content-Type（跨站网页想带这个头会先触发 CORS 预检，而本服务不响应预检，预检会失败）；
 *  - 如果带 Origin / Referer，其来源必须是本服务的本机地址。
 * 这样别的网站就无法用 text/plain 之类“简单请求”偷偷 POST 到 127.0.0.1 修改或清空交易日志。
 */
function isTrustedApiWrite(req) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/json')) return false;
  const allowed = new Set([
    `http://127.0.0.1:${PORT}`,
    `http://localhost:${PORT}`,
    `http://[::1]:${PORT}`,
  ]);
  const origin = req.headers.origin;
  if (origin) return allowed.has(String(origin));
  const referer = req.headers.referer;
  if (referer) {
    try { return allowed.has(new URL(String(referer)).origin); } catch { return false; }
  }
  return true;
}

function pythonCommand() {
  if (process.env.PYTHON_PATH) return process.env.PYTHON_PATH;
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const candidates = ['Python313', 'Python312', 'Python311', 'Python310']
      .map((name) => path.join(localAppData, 'Programs', 'Python', name, 'python.exe'));
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return 'python';
  }
  return 'python3';
}

/** 运行一个只读 Python 桥接脚本并解析它打印的 JSON */
function runPython(script, args, { timeoutMs = 120_000, maxBytes = 160 * 1024 * 1024, hint = '' } = {}) {
  return new Promise((resolve, reject) => {
    const python = pythonCommand();
    let child;
    try {
      child = spawn(python, [script, ...args], {
        cwd: ROOT,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(new Error(`无法启动 Python（${python}）：${error?.message || error}`));
      return;
    }
    const out = [];
    const err = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(() => reject(new Error(`桥接脚本超时（${Math.round(timeoutMs / 1000)} 秒）。${hint}`)));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      outLen += chunk.length;
      if (outLen > maxBytes) {
        try { child.kill(); } catch { /* ignore */ }
        finish(() => reject(new Error('桥接脚本返回的数据过大。')));
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (errLen < 32 * 1024) err.push(chunk);
      errLen += chunk.length;
    });
    child.on('error', (error) => {
      const text = error?.code === 'ENOENT'
        ? `找不到 Python 解释器（${python}）。请确认已安装 Python 并加入 PATH，或设置环境变量 PYTHON_PATH。`
        : `启动桥接脚本失败：${error?.message || error}`;
      finish(() => reject(new Error(text)));
    });
    child.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8').trim();
      const stderr = Buffer.concat(err).toString('utf8').trim();
      let payload = null;
      if (stdout) {
        try {
          payload = JSON.parse(stdout);
        } catch {
          const lines = stdout.split(/\r?\n/).filter(Boolean);
          for (let i = lines.length - 1; i >= 0; i--) {
            try { payload = JSON.parse(lines[i]); break; } catch { /* keep trying */ }
          }
        }
      }
      if (payload && typeof payload === 'object') {
        finish(() => resolve(payload));
        return;
      }
      const detail = stderr.split(/\r?\n/).slice(-4).join(' ').slice(0, 500);
      finish(() => reject(new Error(`桥接脚本没有返回有效数据（退出码 ${code}）。${detail || hint}`)));
    });
  });
}

/* ───────────────────────── K 线接口 ───────────────────────── */

async function handleMt5Update(req, res) {
  if (req.method !== 'POST') {
    sendJson(req, res, 405, { ok: false, error: '请使用 POST 请求。' });
    return;
  }
  if (updateInFlight) {
    sendJson(req, res, 409, { ok: false, error: 'MT5 数据正在更新中，请稍候…' });
    return;
  }
  let options;
  try {
    options = await readJson(req);
  } catch {
    sendJson(req, res, 400, { ok: false, error: '请求格式不正确。' });
    return;
  }
  const requestedBars = Number.isFinite(Number(options.bars)) ? Number(options.bars) : Number(process.env.MT5_BARS || 60000);
  const bars = Math.max(100, Math.min(200000, Math.round(requestedBars)));
  // 增量更新：前端可按品种给出要拉的根数（缺口分钟数 + 少量重叠），没给就全用 bars
  const barsMap = {};
  if (options.barsMap && typeof options.barsMap === 'object') {
    for (const [key, value] of Object.entries(options.barsMap)) {
      const n = Math.round(Number(value));
      if (Number.isFinite(n) && n > 0) barsMap[String(key).toUpperCase()] = Math.max(100, Math.min(200000, n));
    }
  }
  let symbols = Array.isArray(options.symbols) ? options.symbols.map((s) => String(s).toUpperCase()) : [...ALLOWED_SYMBOLS];
  symbols = [...new Set(symbols.filter((s) => ALLOWED_SYMBOLS.has(s)))];
  if (symbols.length === 0) {
    sendJson(req, res, 400, { ok: false, error: '没有可更新的品种。' });
    return;
  }

  // 长历史日线（US500 / XAUUSD / WTI；外汇不取）：前端只在数据集里还没有多年日线时请求
  const longDaily = Array.isArray(options.longDaily)
    ? [...new Set(options.longDaily.map((s) => String(s).toUpperCase()).filter((s) => ['US500', 'XAUUSD', 'WTI'].includes(s) && ALLOWED_SYMBOLS.has(s)))]
    : [];
  const bridgeArgs = ['--bars', String(bars), '--bars-map', JSON.stringify(barsMap), '--symbols', symbols.join(',')];
  if (longDaily.length > 0) bridgeArgs.push('--long-daily-symbols', longDaily.join(','));
  updateInFlight = runPython(BRIDGE, bridgeArgs, {
    hint: '请确认已安装 MetaTrader5 Python 包：pip install MetaTrader5',
  });
  try {
    const payload = await updateInFlight;
    sendJson(req, res, 200, payload);
  } catch (error) {
    sendJson(req, res, 500, { ok: false, error: error?.message || String(error) });
  } finally {
    updateInFlight = null;
  }
}

/** 北京时间的周六 / 周日 */
function isBeijingWeekend(ms) {
  const day = Math.floor((ms + BJ_OFFSET) / 86400000);
  const dow = ((day % 7) + 7 + 4) % 7; // 1970-01-01 是周四
  return dow === 0 || dow === 6;
}

/** 某年某月最后一个周日 00:00（按 UTC 计）的毫秒时间戳。month 为 0-11。 */
function lastSundayUtc(year, month) {
  const d = new Date(Date.UTC(year, month + 1, 0));
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d.getTime();
}

/**
 * MT5 服务器时区相对 UTC 的小时数（IC Markets：夏令时 +3，其余 +2）。
 * 与前端 src/store.ts 的 mt5ServerOffsetMs 用同一条规则。
 */
function mt5ServerOffsetHours(utcMs) {
  const year = new Date(utcMs).getUTCFullYear();
  const start = lastSundayUtc(year, 2) + 3_600_000; // 3 月最后一个周日 01:00
  const end = lastSundayUtc(year, 9) + 3_600_000; // 10 月最后一个周日 01:00
  return utcMs >= start && utcMs < end ? 3 : 2;
}

/**
 * 按 MT5 的交易周判断休市：MT5 服务器时间的周六、周日没有 K 线。
 * 币安是 24 小时交易，所以这里把币安 K 线对齐到 MT5 的作息——
 * 换算成北京时间约为：夏令时周六 05:00 → 周一 05:00，冬令时周六 06:00 → 周一 06:00。
 */
function isMt5Weekend(utcMs) {
  const serverMs = utcMs + mt5ServerOffsetHours(utcMs) * 3_600_000;
  const day = Math.floor(serverMs / 86_400_000);
  const dow = ((day % 7) + 7 + 4) % 7; // 1970-01-01 是周四
  return dow === 0 || dow === 6;
}

/**
 * 各币安品种对应的 MT5 作息（分钟数按 MT5 服务器时间，从当天 00:00 起算）。
 * 黄金取 IC Markets 官方交易时间：每日 01:02 开盘、23:57 收盘，周五 23:57 收盘后
 * 一直到周一 01:02 都没有 K 线（本地 MT5 导出样本里周五最后一根也确实是 23:56）。
 * 原油暂未核实官方时段，先只剔除周末。
 * 想改口径只改这张表即可；把 dailyBreak 设为 false 就不剔除每日休市那一段。
 */
const MT5_SESSIONS = {
  XAUUSDT: { openMin: 1 * 60 + 2, closeMin: 23 * 60 + 57, dailyBreak: true },
  CLUSDT: { openMin: 0, closeMin: 24 * 60, dailyBreak: false },
};

/** 按 MT5 作息判断这一根（按 K 线开盘时间）是否休市。 */
function isMt5Closed(utcMs, symbol) {
  const rule = MT5_SESSIONS[symbol];
  if (!rule) return isMt5Weekend(utcMs);
  const serverMs = utcMs + mt5ServerOffsetHours(utcMs) * 3_600_000;
  const day = Math.floor(serverMs / 86_400_000);
  const dow = ((day % 7) + 7 + 4) % 7; // 0=周日 … 5=周五 6=周六
  const minute = Math.floor((serverMs % 86_400_000) / 60_000);
  if (dow === 0 || dow === 6) return true; // 周六、周日整段休市
  if (dow === 5 && minute >= rule.closeMin) return true; // 周五收盘之后
  if (dow === 1 && minute < rule.openMin) return true; // 周一开盘之前
  if (rule.dailyBreak && (minute >= rule.closeMin || minute < rule.openMin)) return true; // 每日休市
  return false;
}

async function handleBinanceUpdate(req, res) {
  if (req.method !== 'POST') {
    sendJson(req, res, 405, { ok: false, error: '请使用 POST 请求。' });
    return;
  }
  let options;
  try {
    options = await readJson(req);
  } catch {
    sendJson(req, res, 400, { ok: false, error: '请求格式不正确。' });
    return;
  }
  let symbols = Array.isArray(options.symbols) ? options.symbols.map((s) => String(s).toUpperCase()) : [...BINANCE_SYMBOLS];
  symbols = [...new Set(symbols.filter((s) => BINANCE_SYMBOLS.has(s)))];
  if (symbols.length === 0) {
    sendJson(req, res, 400, { ok: false, error: '没有可更新的品种。' });
    return;
  }
  const interval = String(options.interval || '15m');
  const now = Date.now();
  const defaultFrom = now - 365 * 24 * 3600 * 1000;
  const from = Number.isFinite(Number(options.from)) && Number(options.from) > 0 ? Number(options.from) : defaultFrom;
  const fromMap = options.fromMap && typeof options.fromMap === 'object' ? options.fromMap : {};

  const data = {};
  const errors = {};
  let payload;
  try {
    payload = await runPython(BINANCE_BRIDGE, [
      '--symbols', symbols.join(','),
      '--interval', interval,
      '--from', String(from),
      '--to', String(now),
      '--from-map', JSON.stringify(fromMap ?? {}),
    ], { timeoutMs: 900_000, hint: '币安行情需要联网；失败时请检查网络或系统代理设置。1 分钟 K 线首次全量拉取约需 2–3 分钟。' });
  } catch (error) {
    sendJson(req, res, 500, {
      ok: false,
      data: {},
      errors: { _: error?.message || String(error) },
      weekendFiltered: true,
      generatedAt: now,
    });
    return;
  }

  Object.assign(errors, payload.errors ?? {});
  for (const symbol of symbols) {
    const item = payload.data?.[symbol];
    if (!item || !Array.isArray(item.bars)) continue;
    // 计划不做周末：按 MT5 的作息（服务器时间的周末 + 黄金每日休市）把币安 K 线剔除
    const bars = item.bars
      .filter((row) => Array.isArray(row) && Number.isFinite(Number(row[0])) && !isMt5Closed(Number(row[0]), symbol))
      .map((row) => [Number(row[0]), Number(row[1]), Number(row[2]), Number(row[3]), Number(row[4]), Number(row[5] ?? 0)]);
    data[symbol] = {
      symbol,
      interval,
      count: bars.length,
      firstTime: bars[0]?.[0] ?? null,
      lastTime: bars[bars.length - 1]?.[0] ?? null,
      bars,
    };
  }
  sendJson(req, res, 200, { ok: Object.keys(data).length > 0, data, errors, weekendFiltered: true, weekendRule: 'mt5-server', generatedAt: now });
}

/* ───────────────────────── 交易日志接口 ───────────────────────── */

async function handleJournal(req, res, pathname) {
  const method = req.method;
  const reqUrl = new URL(req.url || '/', 'http://localhost');
  if (pathname === '/api/journal/trades' && method === 'GET') {
    sendJson(req, res, 200, { ok: true, trades: listTradesStmt.all().map(rowToTrade) });
    return;
  }
  if (pathname === '/api/journal/trades/clear' && method === 'POST') {
    db.exec('DELETE FROM trades');
    clearAllCharts();
    sendJson(req, res, 200, { ok: true });
    return;
  }
  if (pathname === '/api/journal/charts' && method === 'GET') {
    const charts = [];
    for (const row of listChartsStmt.all()) {
      const p = chartFilePath(row.file);
      if (p && fs.existsSync(p)) charts.push(chartMeta(row));
    }
    sendJson(req, res, 200, { ok: true, charts });
    return;
  }
  if (pathname === '/api/journal/chart-image' && method === 'GET') {
    const info = parseChartKey(reqUrl.searchParams.get('key'));
    if (!info) {
      sendJson(req, res, 400, { ok: false, error: '复盘图键格式不正确' });
      return;
    }
    const row = getChartStmt.get(info.key);
    const p = row ? chartFilePath(row.file) : null;
    if (!row || !p || !fs.existsSync(p)) {
      sendJson(req, res, 404, { ok: false, error: '没有这张复盘图' });
      return;
    }
    const buf = fs.readFileSync(p);
    res.writeHead(200, {
      'Content-Type': CHART_MIME_EXT.has(row.mime) ? row.mime : 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
    });
    res.end(buf);
    return;
  }
  if (pathname === '/api/journal/chart' && method === 'POST') {
    try {
      const body = await readJson(req);
      const saved = saveChartFromDataUrl(body.key, body.image);
      sendJson(req, res, 200, { ok: true, key: saved.key, updatedAt: saved.updatedAt });
    } catch (error) {
      sendJson(req, res, 400, { ok: false, error: error?.message || String(error) });
    }
    return;
  }
  if (pathname === '/api/journal/chart/delete' && method === 'POST') {
    const body = await readJson(req);
    const info = parseChartKey(body.key);
    if (!info) {
      sendJson(req, res, 400, { ok: false, error: '复盘图键格式不正确' });
      return;
    }
    const old = getChartStmt.get(info.key);
    deleteChartStmt.run(info.key);
    if (old?.file) removeChartFile(old.file);
    sendJson(req, res, 200, { ok: true });
    return;
  }
  if (pathname === '/api/journal/charts/import' && method === 'POST') {
    const body = await readJson(req);
    if (body.replace) clearAllCharts();
    const charts = Array.isArray(body.charts) ? body.charts : [];
    let imported = 0;
    const errors = [];
    for (const chart of charts) {
      try {
        saveChartFromDataUrl(chart?.key, chart?.image);
        imported++;
      } catch (error) {
        errors.push(error?.message || String(error));
      }
    }
    sendJson(req, res, 200, { ok: true, imported, errors });
    return;
  }
  if (pathname === '/api/journal/trade' && method === 'POST') {
    const body = await readJson(req);
    const trade = upsertTrade(body.trade ?? body);
    sendJson(req, res, 200, { ok: true, trade });
    return;
  }
  if (pathname === '/api/journal/trade/delete' && method === 'POST') {
    const body = await readJson(req);
    deleteTradeStmt.run(String(body.id ?? ''));
    sendJson(req, res, 200, { ok: true });
    return;
  }
  if (pathname === '/api/journal/import' && method === 'POST') {
    const body = await readJson(req);
    const trades = Array.isArray(body.trades) ? body.trades : [];
    const notes = Array.isArray(body.notes) ? body.notes : [];
    if (body.replace) {
      db.exec('DELETE FROM trades');
      db.exec('DELETE FROM notes');
    }
    let imported = 0;
    for (const t of trades) {
      try { upsertTrade(t); imported++; } catch { /* 跳过坏数据 */ }
    }
    for (const n of notes) {
      try { upsertNote(n); } catch { /* 跳过坏数据 */ }
    }
    sendJson(req, res, 200, { ok: true, imported, notes: notes.length });
    return;
  }
  if (pathname === '/api/journal/import-rows' && method === 'POST') {
    const body = await readJson(req);
    const rows = Array.isArray(body.rows) ? body.rows : [];
    let added = 0;
    let updated = 0;
    for (const row of rows) {
      try {
        const result = upsertSyncedRow(row);
        if (result.isNew) added++; else updated++;
      } catch { /* 跳过坏数据 */ }
    }
    sendJson(req, res, 200, { ok: true, added, updated });
    return;
  }
  if (pathname === '/api/journal/notes' && method === 'GET') {
    sendJson(req, res, 200, { ok: true, notes: listNotesStmt.all().map(rowToNote) });
    return;
  }
  if (pathname === '/api/journal/notes/clear' && method === 'POST') {
    db.exec('DELETE FROM notes');
    sendJson(req, res, 200, { ok: true });
    return;
  }
  if (pathname === '/api/journal/note' && method === 'POST') {
    const body = await readJson(req);
    const note = upsertNote(body.note ?? body);
    sendJson(req, res, 200, { ok: true, note });
    return;
  }
  if (pathname === '/api/journal/note/delete' && method === 'POST') {
    const body = await readJson(req);
    deleteNoteStmt.run(String(body.id ?? ''));
    sendJson(req, res, 200, { ok: true });
    return;
  }
  sendJson(req, res, 404, { ok: false, error: 'Not Found' });
}

/* ───────────────────────── 自动记账：MT5 成交 / 币安截图 ───────────────────────── */

async function handleMt5Deals(req, res) {
  if (req.method !== 'POST') {
    sendJson(req, res, 405, { ok: false, error: '请使用 POST 请求。' });
    return;
  }
  if (dealsInFlight) {
    sendJson(req, res, 409, { ok: false, error: '正在同步 MT5 成交，请稍候…' });
    return;
  }
  let body;
  try {
    body = await readJson(req);
  } catch {
    sendJson(req, res, 400, { ok: false, error: '请求格式不正确。' });
    return;
  }
  const days = Math.max(1, Math.min(365, Number(body.days) || 30));
  dealsInFlight = runPython(DEALS_BRIDGE, ['--days', String(days)], {
    timeoutMs: 180_000,
    hint: '请确认 MT5 已启动并登录，且已安装 MetaTrader5 Python 包。',
  });
  try {
    const payload = await dealsInFlight;
    if (!payload.ok) {
      sendJson(req, res, 200, payload);
      return;
    }
    const rows = Array.isArray(payload.rows) ? payload.rows : [];
    let added = 0;
    let updated = 0;
    for (const row of rows) {
      try {
        const result = upsertSyncedRow(row);
        if (result.isNew) added++; else updated++;
      } catch { /* 跳过坏数据 */ }
    }
    sendJson(req, res, 200, {
      ok: true,
      scanned: rows.length,
      added,
      updated,
      account: payload.account || '',
      server: payload.server || '',
      days,
    });
  } catch (error) {
    sendJson(req, res, 500, { ok: false, msg: error?.message || String(error) });
  } finally {
    dealsInFlight = null;
  }
}

async function handleOcr(req, res) {
  if (req.method !== 'POST') {
    sendJson(req, res, 405, { ok: false, error: '请使用 POST 请求。' });
    return;
  }
  let body;
  try {
    body = await readJson(req);
  } catch {
    sendJson(req, res, 400, { ok: false, error: '请求格式不正确。' });
    return;
  }
  const raw = String(body.image || '');
  const mime = /data:(image\/[a-zA-Z0-9.+-]+);base64/.exec(raw)?.[1] ?? 'image/png';
  const ext = mime.includes('jpeg') || mime.includes('jpg') ? '.jpg' : mime.includes('webp') ? '.webp' : '.png';
  const data = raw.includes(',') ? raw.split(',')[1] : raw;
  if (!data) {
    sendJson(req, res, 400, { ok: false, msg: '缺少图片数据。' });
    return;
  }
  const tmp = path.join(USERDATA, `ocr-${Date.now()}${ext}`);
  try {
    await fsp.writeFile(tmp, Buffer.from(data, 'base64'));
    const payload = await runPython(OCR_BRIDGE, [tmp], {
      timeoutMs: 180_000,
      hint: '请确认已安装 rapidocr-onnxruntime：pip install rapidocr-onnxruntime',
    });
    sendJson(req, res, 200, payload);
  } catch (error) {
    sendJson(req, res, 500, { ok: false, msg: error?.message || String(error) });
  } finally {
    fsp.rm(tmp, { force: true }).catch(() => undefined);
  }
}

/* ───────────────────────── 静态文件 ───────────────────────── */

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }
  let relative;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400); res.end('Bad Request'); return;
  }
  if (relative === '/' || relative === '') relative = '/index.html';
  const target = path.normalize(path.join(DIST, relative));
  if (!target.startsWith(DIST + path.sep) && target !== DIST) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  let filePath = target;
  let data;
  try {
    const stat = await fsp.stat(filePath);
    if (stat.isDirectory()) filePath = path.join(filePath, 'index.html');
    data = await fsp.readFile(filePath);
  } catch {
    if (!path.extname(relative)) {
      try {
        filePath = path.join(DIST, 'index.html');
        data = await fsp.readFile(filePath);
      } catch {
        res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>复盘台还没有构建</h1><p>请先在项目目录运行 <code>npm install</code> 和 <code>npm run build</code>，再启动。</p>');
        return;
      }
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
  }
  const ext = path.extname(filePath).toLowerCase();
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
  };
  headers['Content-Length'] = data.length;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') res.end();
  else res.end(data);
}

/* ───────────────────────── 交易复盘工具（桌面独立小工具，内嵌到复盘台） ───────────────────────── */

const REVIEW_TOOL_PORT = 8770;
const REVIEW_TOOL_URL = `http://127.0.0.1:${REVIEW_TOOL_PORT}/`;

function findReviewToolDir() {
  const candidates = [
    process.env.REVIEW_TOOL_DIR,
    path.join(os.homedir(), 'Desktop', '学习', '交易复盘工具'),
    path.join(os.homedir(), 'Desktop', '交易复盘工具'),
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'app.py'))) return dir;
    } catch { /* ignore */ }
  }
  return null;
}

function listReviewToolPythons() {
  const out = [];
  if (process.env.REVIEW_TOOL_PYTHON) out.push(process.env.REVIEW_TOOL_PYTHON);
  const local = process.env.LOCALAPPDATA || '';
  if (local) {
    for (const ver of ['Python312', 'Python311', 'Python313', 'Python310']) {
      for (const exe of ['pythonw.exe', 'python.exe']) {
        const p = path.join(local, 'Programs', 'Python', ver, exe);
        try {
          if (fs.existsSync(p) && !out.includes(p)) out.push(p);
        } catch { /* ignore */ }
      }
    }
  }
  for (const name of ['pythonw', 'python']) {
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function probeReviewTool(timeoutMs = 900) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: REVIEW_TOOL_PORT, path: '/api/list', timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function spawnReviewTool(python, dir) {
  return new Promise((resolve) => {
    let settled = false;
    let child;
    try {
      child = spawn(python, ['app.py'], {
        cwd: dir,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', REVIEW_TOOL_NO_BROWSER: '1' },
      });
    } catch (error) {
      resolve(error);
      return;
    }
    child.once('error', (error) => {
      if (!settled) { settled = true; resolve(error); }
    });
    child.once('spawn', () => {
      child.unref();
      if (!settled) { settled = true; resolve(null); }
    });
  });
}

async function handleReviewToolStatus(req, res) {
  const running = await probeReviewTool();
  sendJson(req, res, 200, { ok: true, running, url: REVIEW_TOOL_URL });
}

async function handleReviewToolStart(req, res) {
  if (req.method !== 'POST') {
    sendJson(req, res, 405, { ok: false, error: '请使用 POST 请求。' });
    return;
  }
  if (await probeReviewTool()) {
    sendJson(req, res, 200, { ok: true, running: true, url: REVIEW_TOOL_URL });
    return;
  }
  const dir = findReviewToolDir();
  if (!dir) {
    sendJson(req, res, 500, { ok: false, running: false, error: '找不到交易复盘工具目录（app.py）。' });
    return;
  }
  let lastError = '';
  for (const python of listReviewToolPythons()) {
    const err = await spawnReviewTool(python, dir);
    if (err) {
      lastError = `${python}: ${err.message}`;
      continue;
    }
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      if (await probeReviewTool(500)) {
        sendJson(req, res, 200, { ok: true, running: true, url: REVIEW_TOOL_URL });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    lastError = `${python}: 启动超时（端口 ${REVIEW_TOOL_PORT} 无响应）`;
  }
  sendJson(req, res, 500, { ok: false, running: false, error: `交易复盘工具启动失败：${lastError || '未知错误'}` });
}

/** 实时看盘：只读行情接口。worker 按需启动、空闲回收，不触碰交易日志数据库。 */
/**
 * 币安实盘「只读层」（第一步）：只保存密钥、查询持仓 / 挂单 / 账户摘要，供实时看盘画持仓线与挂单线。
 * 没有任何下单、撤单、改单、平仓接口。
 */
async function handleBinancePrivate(req, res, pathname, searchParams) {
  try {
    if (pathname === '/api/binance/private/status') {
      if (req.method !== 'GET') { sendJson(req, res, 405, { ok: false, error: '请使用 GET 请求。' }); return; }
      sendJson(req, res, 200, binancePrivate.status());
      return;
    }
    if (pathname === '/api/binance/private/config') {
      if (req.method !== 'POST') { sendJson(req, res, 405, { ok: false, error: '请使用 POST 请求。' }); return; }
      let body;
      try { body = await readJson(req); } catch { sendJson(req, res, 400, { ok: false, error: '请求体不是合法 JSON。' }); return; }
      const payload = await binancePrivate.configure(body);
      sendJson(req, res, 200, payload);
      return;
    }
    if (pathname === '/api/binance/private/clear') {
      if (req.method !== 'POST') { sendJson(req, res, 405, { ok: false, error: '请使用 POST 请求。' }); return; }
      await readJson(req).catch(() => null);
      sendJson(req, res, 200, binancePrivate.clear());
      return;
    }
    if (pathname === '/api/binance/private/snapshot') {
      if (req.method !== 'GET') { sendJson(req, res, 405, { ok: false, error: '请使用 GET 请求。' }); return; }
      const symbol = String(searchParams.get('symbol') || '').trim().toUpperCase();
      const payload = await binancePrivate.snapshot(symbol);
      sendJson(req, res, 200, payload);
      return;
    }
    sendJson(req, res, 404, { ok: false, error: 'Not Found' });
  } catch (error) {
    const status = error instanceof PrivateError ? error.status : 500;
    sendJson(req, res, status >= 400 && status < 600 ? status : 502, { ok: false, error: error?.message || String(error), code: error?.code ?? null });
  }
}

async function handleLiveRequest(req, res, pathname, searchParams) {
  if (pathname === '/api/live/prepare') {
    if (req.method !== 'POST') {
      sendJson(req, res, 405, { ok: false, error: '请使用 POST 请求。' });
      return;
    }
    await readJson(req).catch(() => null);
    try {
      const payload = await prepareLiveEnvironment();
      sendJson(req, res, 200, payload);
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || String(error) });
    }
    return;
  }
  if (pathname === '/api/live/release') {
    if (req.method !== 'POST') {
      sendJson(req, res, 405, { ok: false, error: '请使用 POST 请求。' });
      return;
    }
    await readJson(req).catch(() => null);
    // 关闭实时看盘只回收没有警报在用的 worker；仍有启用的警报时让对应行情源继续常驻。
    liveService.release(alertService.activeSources());
    binancePrivate.release();
    sendJson(req, res, 200, { ok: true });
    return;
  }
  if (req.method !== 'GET') {
    sendJson(req, res, 405, { ok: false, error: '只读行情接口仅支持 GET。' });
    return;
  }
  if (pathname === '/api/live/catalog') {
    const payload = await liveService.catalog();
    sendJson(req, res, 200, payload);
    return;
  }
  if (pathname === '/api/live/quotes') {
    const items = String(searchParams.get('items') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200);
    const payload = await liveService.quotes(items);
    sendJson(req, res, 200, payload);
    return;
  }
  if (pathname === '/api/live/bars' || pathname === '/api/live/last') {
    const query = validateLiveQuery(searchParams);
    if (query.error) {
      sendJson(req, res, 400, { ok: false, error: query.error });
      return;
    }
    const cmd = pathname === '/api/live/bars' ? 'bars' : 'last';
    try {
      const data = cmd === 'bars'
        ? await liveService.bars(query.source, { symbol: query.symbol, tf: query.tf, limit: query.limit })
        : await liveService.request(query.source, 'last', { symbol: query.symbol, tf: query.tf, limit: 2 }, 12_000);
      sendJson(req, res, 200, { ok: true, ...data });
    } catch (error) {
      sendJson(req, res, 502, { ok: false, error: error?.message || String(error) });
    }
    return;
  }
  sendJson(req, res, 404, { ok: false, error: 'Not Found' });
}

/**
 * 价格警报：规则、触发记录、桌面通知测试、微信推送（Server酱 / PushPlus）配置与测试。
 * 只发提醒，不下单；写接口已经过本机来源校验（见 isTrustedApiWrite）。
 */
async function handleAlerts(req, res, pathname) {
  try {
    if (pathname === '/api/alerts/status') {
      if (req.method !== 'GET') { sendJson(req, res, 405, { ok: false, error: '请使用 GET 请求。' }); return; }
      sendJson(req, res, 200, alertService.status());
      return;
    }
    if (req.method !== 'POST') { sendJson(req, res, 405, { ok: false, error: '请使用 POST 请求。' }); return; }
    let body;
    try { body = await readJson(req); } catch { sendJson(req, res, 400, { ok: false, error: '请求体不是合法 JSON。' }); return; }
    if (pathname === '/api/alerts/rules') {
      const rule = alertService.addRule(body);
      sendJson(req, res, 200, { ok: true, rule });
      return;
    }
    if (pathname === '/api/alerts/rules/update') {
      const rule = alertService.updateRule(body);
      sendJson(req, res, 200, { ok: true, rule });
      return;
    }
    if (pathname === '/api/alerts/rules/toggle') {
      const rule = alertService.toggleRule(String(body?.id || ''), !!body?.enabled);
      sendJson(req, res, 200, { ok: true, rule });
      return;
    }
    if (pathname === '/api/alerts/rules/delete') {
      sendJson(req, res, 200, alertService.deleteRule(String(body?.id || '')));
      return;
    }
    if (pathname === '/api/alerts/channels') {
      sendJson(req, res, 200, alertService.configureChannels(body));
      return;
    }
    if (pathname === '/api/alerts/channels/clear') {
      sendJson(req, res, 200, alertService.clearChannels());
      return;
    }
    if (pathname === '/api/alerts/test/desktop') {
      sendJson(req, res, 200, await alertService.testDesktop());
      return;
    }
    if (pathname === '/api/alerts/test/wechat') {
      sendJson(req, res, 200, await alertService.testWechat());
      return;
    }
    sendJson(req, res, 404, { ok: false, error: 'Not Found' });
  } catch (error) {
    const status = error instanceof AlertError ? error.status : 500;
    sendJson(req, res, status >= 400 && status < 600 ? status : 500, { ok: false, error: error?.message || String(error) });
  }
}

async function handleReviewContext(req, res, pathname) {
  if (pathname === '/api/review-context') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(req, res, 405, { ok: false, error: '请使用 GET 请求。' });
      return;
    }
    if (!reviewContextSnapshot) {
      sendJson(req, res, 200, { ok: true, available: false, context: null });
      return;
    }
    sendJson(req, res, 200, {
      ok: true,
      available: true,
      ageMs: Math.max(0, Date.now() - Number(reviewContextSnapshot.receivedAt || 0)),
      context: reviewContextSnapshot,
    });
    return;
  }
  if (req.method !== 'POST') {
    sendJson(req, res, 405, { ok: false, error: '请使用 POST 请求。' });
    return;
  }
  let body;
  try { body = await readJson(req); } catch { sendJson(req, res, 400, { ok: false, error: '请求体不是合法 JSON。' }); return; }
  if (pathname === '/api/review-context/clear') {
    const ownerId = typeof body?.ownerId === 'string' ? body.ownerId.slice(0, 128) : '';
    if (ownerId) {
      reviewContextClosedOwners.add(ownerId);
      // 有界 tombstone：阻止已关闭面板的晚到 publish 复活旧快照。
      while (reviewContextClosedOwners.size > 64) {
        reviewContextClosedOwners.delete(reviewContextClosedOwners.values().next().value);
      }
    }
    if (!ownerId || reviewContextSnapshot?.ownerId === ownerId) reviewContextSnapshot = null;
    sendJson(req, res, 200, { ok: true });
    return;
  }
  if (pathname === '/api/review-context/publish') {
    if (!body || typeof body !== 'object' || !body.activeId || !body.timeframe || !Array.isArray(body.bars)) {
      sendJson(req, res, 400, { ok: false, error: '图表上下文缺少 activeId / timeframe / bars。' });
      return;
    }
    const ownerId = typeof body.ownerId === 'string' ? body.ownerId.slice(0, 128) : '';
    if (ownerId && reviewContextClosedOwners.has(ownerId)) {
      sendJson(req, res, 409, { ok: false, error: '该图表发布者已经关闭。' });
      return;
    }
    // 只保留可序列化图表快照；截图 dataURL 若过大则丢弃，不影响结构化数据。
    const image = typeof body.chartImageDataUrl === 'string' && body.chartImageDataUrl.startsWith('data:image/png;base64,')
      ? body.chartImageDataUrl : '';
    const context = { ...body, ownerId: ownerId || body.ownerId, chartImageDataUrl: image, receivedAt: Date.now() };
    const structureBytes = Buffer.byteLength(JSON.stringify({ ...context, chartImageDataUrl: '' }), 'utf8');
    if (structureBytes + Buffer.byteLength(image, 'utf8') > 36 * 1024 * 1024) {
      context.chartImageDataUrl = '';
    }
    reviewContextSnapshot = context;
    sendJson(req, res, 200, {
      ok: true,
      activeId: context.activeId,
      timeframe: context.timeframe,
      bars: context.bars.length,
      drawings: Array.isArray(context.drawings) ? context.drawings.length : 0,
      hasImage: !!context.chartImageDataUrl,
    });
    return;
  }
  sendJson(req, res, 404, { ok: false, error: 'Not Found' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const pathname = url.pathname;
    if (pathname.startsWith('/api/') && !isLoopbackAddress(req.socket.remoteAddress)) {
      sendJson(req, res, 403, { ok: false, error: 'Forbidden：复盘台 API 仅接受回环连接。' });
      return;
    }
    if (pathname.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD') {
      if (!isTrustedApiWrite(req)) {
        sendJson(req, res, 403, { ok: false, error: 'Forbidden：写接口只接受本机页面的 JSON 请求。' });
        return;
      }
    }
    if (pathname === '/api/mt5/update') {
      await handleMt5Update(req, res);
      return;
    }
    if (pathname === '/api/binance/update') {
      await handleBinanceUpdate(req, res);
      return;
    }
    if (pathname === '/api/mt5/deals') {
      await handleMt5Deals(req, res);
      return;
    }
    if (pathname === '/api/ocr') {
      await handleOcr(req, res);
      return;
    }
    if (pathname === '/api/review-context' || pathname.startsWith('/api/review-context/')) {
      await handleReviewContext(req, res, pathname);
      return;
    }
    if (pathname.startsWith('/api/live/')) {
      await handleLiveRequest(req, res, pathname, url.searchParams);
      return;
    }
    if (pathname.startsWith('/api/alerts/')) {
      await handleAlerts(req, res, pathname);
      return;
    }
    if (pathname.startsWith('/api/binance/private/')) {
      await handleBinancePrivate(req, res, pathname, url.searchParams);
      return;
    }
    if (pathname.startsWith('/api/journal/')) {
      await handleJournal(req, res, pathname);
      return;
    }
    if (pathname === '/api/review-tool/status') {
      await handleReviewToolStatus(req, res);
      return;
    }
    if (pathname === '/api/review-tool/start') {
      await handleReviewToolStart(req, res);
      return;
    }
    if (pathname === '/api/health') {
      sendJson(req, res, 200, { ok: true, service: 'trade-review-desk', readOnly: true, version: 2, db: path.basename(DB_PATH) });
      return;
    }
    if (pathname.startsWith('/api/')) {
      sendJson(req, res, 404, { ok: false, error: 'Not Found' });
      return;
    }
    await serveStatic(req, res, pathname);
  } catch (error) {
    if (!res.headersSent) sendJson(req, res, 500, { ok: false, error: error?.message || String(error) });
    else try { res.end(); } catch { /* ignore */ }
  }
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用：可能复盘台已经启动。直接打开 http://${HOST}:${PORT}/ 即可。`);
    if (OPEN_BROWSER) openBrowser(`http://${HOST}:${PORT}/`);
    process.exit(OPEN_BROWSER ? 0 : 1);
  }
  console.error('服务器错误：', error);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  alertService.start();
  const url = `http://${HOST}:${PORT}/`;
  console.log('');
  console.log('  复盘台已启动');
  console.log(`  ${url}`);
  console.log(`  交易日志数据库：${DB_PATH}`);
  console.log('  数据仅保存在本机；MT5 接口只读取历史 K 线与成交，不会下单。');
  console.log('  关闭这个窗口或按 Ctrl+C 可停止服务。');
  console.log('');
  if (OPEN_BROWSER) openBrowser(url);
});

process.on('exit', () => { alertService.stop(); liveService.stop(); binancePrivate.stop(); });
