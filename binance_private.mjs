/**
 * 币安 USDⓈ-M 永续「只读实盘」服务（第一步：只画线，不下单）。
 *
 * 能力边界：
 *  - 只调用三个查询接口：/fapi/v3/positionRisk（持仓）、/fapi/v1/openOrders（当前挂单）、/fapi/v3/account（账户摘要）；
 *    外加公开的 /fapi/v1/time 仅用于对齐签名时间戳（防止本机时钟快/慢几秒就报 -1021 时间偏差）。
 *  - 本文件没有任何下单、撤单、改单、平仓、划转请求；也不导入交易类接口。
 *  - API Key / Secret 只保存在本机 userdata/binance-private.json（以及本进程内存）；
 *    状态接口只返回打码后的 Key，任何接口都不回传 Secret。
 *  - 签名在本进程用 HMAC-SHA256 完成，Python worker 只负责经代理发出已签名的 GET。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(ROOT, 'binance_private_worker.py');
const SYMBOL_RE = /^[A-Z0-9]{3,24}$/;
// 币安允许 recvWindow 最大 60000ms。查询请求经代理发出、三条串行，留足余量避免代理一卡就 -1021。
const RECV_WINDOW = 15000;
/**
 * 币安对签名时间戳的容忍窗口是 ±(recvWindow + 1000ms)。正常时偏移只有几百毫秒，
 * 但本机系统时钟偶尔会慢/快一两秒（NTP 未同步、虚拟机时钟漂移），或者代理抖动让请求晚到，
 * 这时 -1021「时间偏差过大」就会冒出来。所以：
 *  - 先取一次币安服务器时间（/fapi/v1/time），算出「币安时间 - 本机时间」的偏移；
 *  - 签名时间戳统一用 Date.now() + offset，并且每 TTL 重新对时一次（兼顾本机时钟被改的情况）；
 *  - 万一还是收到 -1021，就立刻重新对时并重试一次。
 */
const CLOCK_TTL_MS = 30_000;
const CLOCK_FETCH_TIMEOUT_MS = 9_000;

export class PrivateError extends Error {
  constructor(message, { status = 502, code = null } = {}) {
    super(message);
    this.name = 'PrivateError';
    this.status = status;
    this.code = code;
  }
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

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 币安支持两类 API Key：
 *  - 系统生成（HMAC 对称）：API Key + Secret，签名 = hex(HMAC-SHA256(secret, query))
 *  - 自生成（非对称）：API Key + 自己生成的私钥（Ed25519 或 RSA），
 *    签名 = base64(sign(privateKey, query))，URL 编码后作为 signature 参数
 * 这里按 secret 的实际格式自动识别：能解析成 Ed25519/RSA 私钥就走非对称，否则走 HMAC。
 */
const asymmetricKeyCache = new Map();

function loadAsymmetricPrivateKey(secret) {
  const raw = String(secret || '');
  if (!raw || raw.length < 40) return null;
  if (asymmetricKeyCache.has(raw)) return asymmetricKeyCache.get(raw);
  let result = null;
  try {
    let text = raw.trim().replace(/\\n/g, '\n').replace(/\r/g, '');
    if (!text.includes('-----BEGIN')) {
      // 有些地方会把 PEM 再包一层 base64；尝试解出来
      try {
        const decoded = Buffer.from(text.replace(/\s+/g, ''), 'base64').toString('utf8');
        if (decoded.includes('-----BEGIN')) text = decoded;
      } catch { /* ignore */ }
    }
    let key;
    if (text.includes('-----BEGIN')) key = crypto.createPrivateKey({ key: text });
    else key = crypto.createPrivateKey({ key: Buffer.from(text.replace(/\s+/g, ''), 'base64'), format: 'der', type: 'pkcs8' });
    const type = key.asymmetricKeyType;
    if (type === 'ed25519' || type === 'rsa') result = { key, type };
  } catch { result = null; }
  if (asymmetricKeyCache.size > 8) asymmetricKeyCache.clear();
  asymmetricKeyCache.set(raw, result);
  return result;
}

/** 返回 'ed25519' | 'rsa' | 'hmac' | null（格式不合法）。 */
export function classifySecret(secret) {
  const raw = String(secret || '').trim();
  if (!raw) return null;
  const asymmetric = loadAsymmetricPrivateKey(raw);
  if (asymmetric) return asymmetric.type;
  if (/^[A-Za-z0-9+/=_-]{8,200}$/.test(raw)) return 'hmac';
  return null;
}

/** 生成币安要求的 query + 签名（HMAC-SHA256 或 Ed25519/RSA）。参数顺序按传入顺序编码。 */
export function buildSignedQuery(apiSecret, params) {
  const pairs = [];
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null || value === '') continue;
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  const query = pairs.join('&');
  const asymmetric = loadAsymmetricPrivateKey(apiSecret);
  if (asymmetric) {
    let signature;
    if (asymmetric.type === 'ed25519') signature = crypto.sign(null, Buffer.from(query, 'utf8'), asymmetric.key);
    else signature = crypto.sign('sha256', Buffer.from(query, 'utf8'), asymmetric.key); // RSA PKCS#1 v1.5 + SHA-256
    return `${query}&signature=${encodeURIComponent(signature.toString('base64'))}`;
  }
  const signature = crypto.createHmac('sha256', apiSecret).update(query).digest('hex');
  return `${query}&signature=${signature}`;
}

/** 把币安 HTTP/业务错误码翻译成能直接看懂的提示。 */
export function describeBinanceFailure(result) {
  const code = result?.code ?? null;
  const status = Number(result?.status || 0);
  const table = {
    '-1003': '请求过于频繁，被币安限流（稍后会自动恢复）',
    '-1021': '本机时间与币安服务器时间偏差过大（已自动对时重试仍未通过），请稍后重试或校准系统时间',
    '-1022': '签名校验失败：API Secret / 私钥不正确（或私钥与这个 API Key 不配对）',
    '-2013': '订单不存在',
    '-2014': 'API Key 格式不正确',
    '-2015': 'API Key 无效、没有该账户的合约读取权限，或本机出口 IP 不在白名单',
    '-2019': '账户可用保证金不足（只读查询不应触发，请检查密钥权限）',
    '-4046': '无需变更保证金模式',
  };
  let message = table[String(code)] || String(result?.msg || '').trim() || '币安接口返回错误';
  if (status === 429 || status === 418) message = '请求过于频繁，被币安限流（稍后会自动恢复）';
  else if (status >= 500) message = `币安服务暂时不可用（HTTP ${status}）`;
  else if (status === 451) message = '当前网络出口被币安限制访问（HTTP 451），请更换节点';
  else if (!status) message = `连接币安失败：${message}（请检查代理 / 网络是否能访问币安合约接口）`;
  return { code, status, message };
}

/** 币安持仓 → TradeCanvas TradingPosition（附带只读展示用的 meta）。 */
export function normalizePositions(raw, symbol, digits = 2) {
  const out = [];
  const want = String(symbol || '').toUpperCase();
  for (const p of Array.isArray(raw) ? raw : []) {
    if (!p || String(p.symbol || '').toUpperCase() !== want) continue;
    const amt = num(p.positionAmt);
    if (!Number.isFinite(amt) || Math.abs(amt) < 1e-12) continue;
    const positionSide = String(p.positionSide || 'BOTH').toUpperCase();
    const side = positionSide === 'SHORT' ? 'sell' : positionSide === 'LONG' ? 'buy' : amt > 0 ? 'buy' : 'sell';
    const quantity = Math.abs(amt);
    const entryPrice = num(p.entryPrice);
    const markPrice = num(p.markPrice, entryPrice);
    const leverage = num(p.leverage);
    const marginType = String(p.marginType || 'CROSSED').toUpperCase();
    const notional = Math.abs(num(p.notional, quantity * markPrice));
    const isolatedWallet = num(p.isolatedWallet);
    const initialMargin = marginType === 'ISOLATED'
      ? (isolatedWallet > 0 ? isolatedWallet : (leverage > 0 ? notional / leverage : 0))
      : (leverage > 0 ? notional / leverage : 0);
    const unrealizedPnl = num(p.unRealizedProfit);
    const roe = initialMargin > 0 ? (unrealizedPnl / initialMargin) * 100 : null;
    out.push({
      id: `binance:${want}:${positionSide}`,
      symbol: `binance:${want}`,
      side,
      entryPrice,
      quantity,
      markPrice,
      meta: {
        exchange: 'binance',
        exchangeSymbol: want,
        positionSide,
        leverage,
        marginType,
        liquidationPrice: num(p.liquidationPrice),
        breakEvenPrice: num(p.breakEvenPrice),
        initialMargin,
        isolatedWallet,
        notional,
        unrealizedPnl,
        roe,
        updateTime: num(p.updateTime),
        digits,
      },
    });
  }
  return out;
}

/** 币安当前挂单 → TradeCanvas TradingOrder。无法在图上按固定价位画出的类型（如追踪止损）只计数不画。 */
export function normalizeOrders(raw, symbol, positions = [], digits = 2) {
  const orders = [];
  const skipped = [];
  const want = String(symbol || '').toUpperCase();
  for (const o of Array.isArray(raw) ? raw : []) {
    if (!o || String(o.symbol || '').toUpperCase() !== want) continue;
    const type = String(o.type || '').toUpperCase();
    const side = String(o.side || '').toUpperCase() === 'BUY' ? 'buy' : 'sell';
    const reduceOnly = o.reduceOnly === true || o.closePosition === true;
    let chartType = '';
    let price = 0;
    let stopPrice;
    let label = '';
    if (type === 'LIMIT' || type === 'LIMIT_MAKER') {
      chartType = 'limit';
      price = num(o.price);
      label = reduceOnly ? 'TP' : 'LIMIT';
    } else if (type === 'STOP_MARKET' || type === 'STOP') {
      const trigger = num(o.stopPrice);
      const limit = num(o.price);
      if (type === 'STOP' && limit > 0 && limit !== trigger) {
        chartType = 'stopLimit';
        price = limit;
        stopPrice = trigger;
      } else {
        chartType = 'stop';
        price = trigger;
      }
      label = reduceOnly ? 'SL' : 'STOP';
    } else if (type === 'TAKE_PROFIT_MARKET' || type === 'TAKE_PROFIT') {
      const trigger = num(o.stopPrice);
      const limit = num(o.price);
      if (type === 'TAKE_PROFIT' && limit > 0 && limit !== trigger) {
        chartType = 'stopLimit';
        price = limit;
        stopPrice = trigger;
      } else {
        chartType = 'stop';
        price = trigger;
      }
      label = 'TP';
    } else {
      // TRAILING_STOP_MARKET 等没有固定触发价，画不成一条固定的线
      skipped.push({ orderId: o.orderId ?? null, type, reason: 'unsupported-type' });
      continue;
    }
    if (!(price > 0) || !Number.isFinite(price)) {
      skipped.push({ orderId: o.orderId ?? null, type, reason: 'no-price' });
      continue;
    }
    let quantity = num(o.origQty);
    if (o.closePosition === true && !(quantity > 0)) {
      const pos = positions.find((item) => item.side !== side) || positions[0];
      quantity = pos ? pos.quantity : 0;
    }
    const executed = num(o.executedQty);
    const item = {
      id: `binance-order:${o.orderId}`,
      symbol: `binance:${want}`,
      side,
      type: chartType,
      price,
      quantity,
      label,
      draggable: false,
      meta: {
        exchange: 'binance',
        exchangeSymbol: want,
        orderId: o.orderId,
        clientOrderId: o.clientOrderId || '',
        origType: type,
        origQty: num(o.origQty),
        executedQty: executed,
        reduceOnly: o.reduceOnly === true,
        closePosition: o.closePosition === true,
        positionSide: o.positionSide || '',
        timeInForce: o.timeInForce || '',
        workingType: o.workingType || '',
        priceProtect: o.priceProtect === true,
        updateTime: num(o.updateTime),
        digits,
      },
    };
    if (executed > 0) item.filledQuantity = executed;
    if (stopPrice !== undefined) item.stopPrice = stopPrice;
    orders.push(item);
  }
  return { orders, skipped };
}

export function normalizeAccount(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    totalWalletBalance: num(raw.totalWalletBalance),
    totalUnrealizedProfit: num(raw.totalUnrealizedProfit),
    totalMarginBalance: num(raw.totalMarginBalance),
    totalInitialMargin: num(raw.totalInitialMargin),
    totalMaintMargin: num(raw.totalMaintMargin),
    availableBalance: num(raw.availableBalance),
  };
}

class PrivateWorker {
  constructor(python) {
    this.python = python;
    this.child = null;
    this.pending = new Map();
    this.seq = 0;
    this.stderrTail = [];
  }

  ensure() {
    if (this.child && this.child.exitCode === null && !this.child.killed) return;
    this.start();
  }

  start() {
    this.stderrTail = [];
    const child = spawn(this.python, [WORKER], {
      cwd: ROOT,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    child.stdin.on('error', (error) => {
      if (error?.code !== 'EPIPE') this.stderrTail.push(`stdin: ${error.message}`);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (line.trim()) this.stderrTail.push(line.trim());
      }
      if (this.stderrTail.length > 6) this.stderrTail = this.stderrTail.slice(-6);
    });
    const lines = readline.createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      const entry = this.pending.get(msg?.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.data);
      else entry.reject(new Error(msg.error || '币安实盘查询 worker 返回错误'));
    });
    child.on('error', (error) => this.onExit(child, `无法启动币安实盘查询 worker：${error?.message || error}`));
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.onExit(child, `币安实盘查询 worker 意外退出（code=${code}）`);
    });
  }

  onExit(child, message) {
    if (this.child !== child) return;
    this.child = null;
    const detail = message || this.stderrTail.slice(-2).join(' | ') || '币安实盘查询 worker 已退出';
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(detail));
    }
    this.pending.clear();
  }

  request(payload, timeoutMs = 12_000) {
    return new Promise((resolve, reject) => {
      try { this.ensure(); } catch (error) { reject(error); return; }
      const child = this.child;
      if (!child || !child.stdin.writable) { reject(new Error('币安实盘查询 worker 未就绪')); return; }
      const id = ++this.seq;
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error('币安实盘查询超时'));
        try { this.kill(); } catch { /* ignore */ }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  kill() {
    const child = this.child;
    this.child = null;
    if (child) {
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    }
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('币安实盘查询 worker 已停止'));
    }
    this.pending.clear();
  }
}

export class BinancePrivateService {
  constructor({ userDataDir, idleMs, python } = {}) {
    const dir = userDataDir || path.join(ROOT, 'userdata');
    this.configPath = process.env.BINANCE_PRIVATE_CONFIG
      ? path.resolve(process.env.BINANCE_PRIVATE_CONFIG)
      : path.join(dir, 'binance-private.json');
    const parsedIdle = Number(idleMs ?? process.env.BINANCE_PRIVATE_IDLE_MS ?? 90_000);
    this.idleMs = Number.isFinite(parsedIdle) && parsedIdle > 0 ? parsedIdle : 90_000;
    this.python = python || pythonCommand();
    this.worker = null;
    this.lastUsed = 0;
    this.creds = this.loadCreds();
    this.cache = new Map();
    this.inflight = new Map();
    /** 币安时间 - 本机时间（毫秒）；null 表示尚未对时。 */
    this.clockOffset = null;
    this.clockSyncedAt = 0;
    /** 最近一次 -1021 重试次数（诊断用）。 */
    this.clockRetries = 0;
    this.sweepTimer = setInterval(() => this.sweep(), Math.min(15_000, Math.max(1000, Math.floor(this.idleMs / 2))));
    this.sweepTimer.unref?.();
  }

  loadCreds() {
    try {
      if (!fs.existsSync(this.configPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      if (parsed && typeof parsed.apiKey === 'string' && typeof parsed.apiSecret === 'string'
        && parsed.apiKey.trim() && parsed.apiSecret.trim()) {
        return { apiKey: parsed.apiKey.trim(), apiSecret: parsed.apiSecret.trim() };
      }
    } catch { /* 读取失败当作未配置 */ }
    return null;
  }

  /**
   * 取一次币安服务器时间并更新时钟偏移。用请求前后本机时间的中间值估算单程时延，
   * 只接受往返耗时合理的样本，避免把一次卡顿的请求当成时钟偏差。
   */
  async syncClock(force = false) {
    const now = Date.now();
    if (!force && this.clockOffset !== null && now - this.clockSyncedAt < CLOCK_TTL_MS) {
      return this.clockOffset;
    }
    if (!this.worker) this.worker = new PrivateWorker(this.python);
    let data;
    try {
      data = await this.worker.request({ cmd: 'time' }, CLOCK_FETCH_TIMEOUT_MS);
    } catch (error) {
      throw new PrivateError(`获取币安服务器时间失败：${error?.message || error}`, { status: 502 });
    }
    const serverTime = Number(data?.serverTime);
    const t0 = Number(data?.t0);
    const t1 = Number(data?.t1);
    if (!data?.ok || !Number.isFinite(serverTime) || !Number.isFinite(t0) || !Number.isFinite(t1)) {
      const info = data ? describeBinanceFailure({ code: data.code ?? null, status: data.status ?? 0, msg: data.msg }) : null;
      throw new PrivateError(`获取币安服务器时间失败：${info?.message || '币安服务器时间接口暂不可用'}`, { status: 502, code: data?.code ?? null });
    }
    const rtt = Math.max(0, t1 - t0);
    if (rtt > 10_000) {
      // 往返超过 10 秒的样本没有参考价值：沿用旧偏移；没有旧偏移就报错，不拿一个垃圾样本去签名
      if (this.clockOffset !== null) return this.clockOffset;
      throw new PrivateError('获取币安服务器时间超时（往返超过 10 秒），请检查代理 / 网络后重试', { status: 502 });
    }
    const offset = Math.round(serverTime - (t0 + t1) / 2);
    // 只读查询的签名时间戳以币安服务器时间为准：本机时钟慢/快多少都不影响请求通过，
    // 不需要用户改 Windows 时间或管理员权限。
    this.clockOffset = offset;
    this.clockSyncedAt = Date.now();
    return offset;
  }

  /** 给签名用的时间戳：本机时间 + 当前偏移。 */
  signedTimestamp() {
    return Date.now() + (this.clockOffset ?? 0);
  }

  /** 对时信息（仅诊断用，不含任何密钥）。 */
  clockInfo() {
    return {
      offsetMs: this.clockOffset,
      syncedAt: this.clockSyncedAt || null,
      ttlMs: CLOCK_TTL_MS,
    };
  }

  persist() {
    if (!this.creds) return;
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    const tmp = `${this.configPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ apiKey: this.creds.apiKey, apiSecret: this.creds.apiSecret, savedAt: new Date().toISOString() }, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.configPath);
    try { fs.chmodSync(this.configPath, 0o600); } catch { /* Windows 上忽略 */ }
  }

  maskKey(key) {
    const s = String(key || '');
    if (!s) return '';
    if (s.length <= 10) return `${s.slice(0, 2)}…${s.slice(-2)}`;
    return `${s.slice(0, 6)}…${s.slice(-4)}`;
  }

  status() {
    return {
      ok: true,
      configured: !!this.creds,
      apiKey: this.creds ? this.maskKey(this.creds.apiKey) : '',
      keyType: this.creds ? classifySecret(this.creds.apiSecret) : null,
      readOnly: true,
      clock: this.clockInfo(),
    };
  }

  async configure(payload) {
    const apiKey = String(payload?.apiKey ?? '').trim();
    const apiSecret = String(payload?.apiSecret ?? '').trim();
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(apiKey)) throw new PrivateError('API Key 格式不正确：这里应填币安创建成功后给出的那串 API Key（字母数字），不是公钥/私钥文件的内容', { status: 400 });
    const keyType = classifySecret(apiSecret);
    if (!keyType) {
      const looksPublic = /-----BEGIN (?:RSA )?PUBLIC KEY-----/.test(apiSecret);
      const message = looksPublic
        ? '你填的是公钥（-----BEGIN PUBLIC KEY-----）。公钥只用于在币安创建「自生成 API Key」时上传给币安；本软件这里要填的是私钥文件 binance-…-private.pem 的整段内容（-----BEGIN PRIVATE KEY----- … -----END PRIVATE KEY-----）'
        : '密钥格式不正确：系统生成请填 API Secret；自生成请粘贴 Ed25519 / RSA 私钥 PEM 整段（含 -----BEGIN PRIVATE KEY----- 与 -----END PRIVATE KEY-----）';
      throw new PrivateError(message, { status: 400 });
    }
    const creds = { apiKey, apiSecret };
    // 先用这组密钥做一次只读校验（账户 + 持仓 + 挂单），通过才保存。
    const results = await this.requestRaw(creds, 'XAUUSDT');
    const problems = results.filter((r) => !r.ok);
    if (problems.length > 0) {
      const first = describeBinanceFailure(problems[0]);
      const authProblem = [401, 403].includes(problems[0].status) || ['-1022', '-2014', '-2015'].includes(String(problems[0].code));
      // 密钥 / 签名 / 权限类问题统一给一句可操作的提示；其余如实返回
      const message = authProblem
        ? '密钥校验未通过：请确认 API Key 与 Secret/私钥正确（自生成 Key 要填与它配对的私钥 PEM），且该 Key 已开通合约权限、满足币安的 IP 限制要求'
        : first.message;
      throw new PrivateError(message, { status: authProblem ? 401 : 502, code: first.code });
    }
    this.creds = creds;
    this.persist();
    this.cache.clear();
    return this.status();
  }

  clear() {
    this.creds = null;
    this.cache.clear();
    this.inflight.clear();
    try { fs.rmSync(this.configPath, { force: true }); } catch { /* ignore */ }
    this.release();
    return this.status();
  }

  buildSnapshotRequests(creds, symbol, ts) {
    return [
      { path: '/fapi/v3/positionRisk', query: buildSignedQuery(creds.apiSecret, { symbol, recvWindow: RECV_WINDOW, timestamp: ts }) },
      { path: '/fapi/v1/openOrders', query: buildSignedQuery(creds.apiSecret, { symbol, recvWindow: RECV_WINDOW, timestamp: ts }) },
      { path: '/fapi/v3/account', query: buildSignedQuery(creds.apiSecret, { recvWindow: RECV_WINDOW, timestamp: ts }) },
    ];
  }

  async requestRaw(creds, symbol) {
    if (!this.worker) this.worker = new PrivateWorker(this.python);
    // 签名时间戳 = 本机时间 + 币安时钟偏移。首次/过期才去对时；对时失败不阻止请求（退回当前偏移或本机时间），
    // 只有币安真的返回 -1021 时才再次强制对时重试。
    try {
      await this.syncClock(false);
    } catch {
      // 时间接口偶发失败：继续用当前偏移（可能是旧值或 0），让真正的查询去暴露问题
    }
    this.lastUsed = Date.now();
    let data;
    try {
      data = await this.worker.request({ cmd: 'snapshot', apiKey: creds.apiKey, requests: this.buildSnapshotRequests(creds, symbol, this.signedTimestamp()) }, 15_000);
    } catch (error) {
      throw new PrivateError(error?.message || '币安实盘查询失败', { status: 502 });
    }
    let results = Array.isArray(data?.results) ? data.results : [];
    const timedOut = results.filter((r) => !r.ok && String(r.code) === '-1021');
    if (timedOut.length > 0) {
      // 说明偏移估算过期（本机时钟刚被改过）或样本有误：强制重新对时，再签一次。
      let offset;
      try {
        offset = await this.syncClock(true);
      } catch (error) {
        if (error instanceof PrivateError) throw error;
        throw new PrivateError('本机时间与币安服务器时间偏差过大，自动对时失败，请校准系统时间后重试', { status: 502, code: -1021 });
      }
      this.clockRetries += 1;
      this.lastUsed = Date.now();
      try {
        data = await this.worker.request({ cmd: 'snapshot', apiKey: creds.apiKey, requests: this.buildSnapshotRequests(creds, symbol, Date.now() + offset) }, 15_000);
      } catch (error) {
        throw new PrivateError(error?.message || '币安实盘查询失败', { status: 502 });
      }
      results = Array.isArray(data?.results) ? data.results : [];
    }
    return results;
  }

  async snapshot(symbolRaw) {
    if (!this.creds) throw new PrivateError('尚未配置币安实盘 API Key', { status: 400 });
    const symbol = String(symbolRaw || '').trim().toUpperCase();
    if (!SYMBOL_RE.test(symbol)) throw new PrivateError('品种代码不合法', { status: 400 });
    const cached = this.cache.get(symbol);
    if (cached && Date.now() - cached.at < 300) return cached.data;
    if (this.inflight.has(symbol)) return this.inflight.get(symbol);
    // 对时请求（/fapi/v1/time）与快照请求合并到同一个在途任务里，避免前端每秒轮询时重复对时。
    const task = this.doSnapshot(symbol).finally(() => this.inflight.delete(symbol));
    this.inflight.set(symbol, task);
    return task;
  }

  async doSnapshot(symbol) {
    const creds = this.creds;
    if (!creds) throw new PrivateError('尚未配置币安实盘 API Key', { status: 400 });
    const results = await this.requestRaw(creds, symbol);
    const byPath = new Map(results.map((r) => [r.path, r]));
    const posR = byPath.get('/fapi/v3/positionRisk');
    const ordR = byPath.get('/fapi/v1/openOrders');
    const accR = byPath.get('/fapi/v3/account');
    for (const [name, r] of [['持仓', posR], ['挂单', ordR]]) {
      if (!r) throw new PrivateError(`币安没有返回${name}数据`, { status: 502 });
      if (!r.ok) {
        const info = describeBinanceFailure(r);
        throw new PrivateError(info.message, { status: r.status === 401 || r.status === 403 ? r.status : 502, code: info.code });
      }
    }
    const positions = normalizePositions(posR.data, symbol);
    const { orders, skipped } = normalizeOrders(ordR.data, symbol, positions);
    let account = null;
    const warnings = [];
    if (accR?.ok) account = normalizeAccount(accR.data);
    else if (accR) warnings.push(`账户摘要暂不可用：${describeBinanceFailure(accR).message}`);
    const data = {
      ok: true,
      symbol,
      positions,
      orders,
      skippedCount: skipped.length,
      skipped,
      account,
      warnings,
      updatedAt: Date.now(),
    };
    this.cache.set(symbol, { at: Date.now(), data });
    return data;
  }

  sweep() {
    if (!this.worker) return;
    if (this.worker.pending.size === 0 && this.lastUsed && Date.now() - this.lastUsed > this.idleMs) {
      this.worker.kill();
      this.worker = null;
    }
  }

  release() {
    if (this.worker) {
      this.worker.kill();
      this.worker = null;
    }
    this.lastUsed = 0;
    // worker 重启后缓存的时间戳偏移不再可信，下次请求重新对时。
    this.clockOffset = null;
    this.clockSyncedAt = 0;
  }

  stop() {
    clearInterval(this.sweepTimer);
    this.release();
  }
}
