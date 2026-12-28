/**
 * 实时看盘的按需行情服务。
 *
 * 设计目标：主复盘台不打开「实时看盘」时不启动任何额外进程；打开后也只启动
 * 当前用到的数据源 worker（MT5 / 币安各一个 Python 常驻进程），关闭面板或空闲后回收。
 * 所有接口只读行情，不提供也不调用任何下单、改单、平仓能力。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(ROOT, 'live_worker.py');
const DIAG_LOG_FILE = path.join(ROOT, 'userdata', 'live-diagnostics.log');
const DIAG_LOG_MAX_BYTES = 512 * 1024;
const VALID_SOURCES = new Set(['mt5', 'binance']);
const SYMBOL_RE = /^[A-Za-z0-9._#/-]{1,40}$/;
const TF_RE = /^[0-9]+[mHDWM]$|^[0-9]+[a-z]$/;

export function pythonCommand() {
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

export class WorkerHandle {
  constructor(source, python, { workerScript = WORKER, stuckKillMs = Number(process.env.LIVE_STUCK_KILL_MS || 20_000), log = null } = {}) {
    this.source = source;
    this.python = python;
    this.workerScript = workerScript;
    this.stuckKillMs = Number.isFinite(stuckKillMs) && stuckKillMs > 0 ? stuckKillMs : 20_000;
    this.child = null;
    this.pending = new Map();
    this.seq = 0;
    this.stderrTail = [];
    this.restarts = 0;
    this.lastReplyAt = 0;
    this.watchdog = null;
    this.log = typeof log === 'function' ? log : null;
    this.errorLogAt = new Map();
  }

  writeDiag(line) {
    try { this.log?.(line); } catch { /* 诊断日志失败不能影响行情 */ }
  }

  /** 同一个 worker 错误 15 秒内最多记一次，避免券商断线时每 0.5 秒刷屏。 */
  logRequestError(cmd, message) {
    if (!this.log) return;
    const now = Date.now();
    const key = `${cmd}|${message}`;
    if (now - (this.errorLogAt.get(key) || 0) < 15_000) return;
    this.errorLogAt.set(key, now);
    if (this.errorLogAt.size > 64) {
      for (const [k, at] of this.errorLogAt) if (now - at > 60_000) this.errorLogAt.delete(k);
    }
    this.writeDiag(`request error cmd=${cmd}: ${String(message).replace(/\s+/g, ' ').slice(0, 300)}`);
  }

  ensure() {
    if (this.child && this.child.exitCode === null && !this.child.killed) return;
    this.start();
  }

  start() {
    this.stderrTail = [];
    this.lastReplyAt = 0;
    const child = spawn(this.python, [this.workerScript, '--source', this.source], {
      cwd: ROOT,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.restarts += 1;
    this.writeDiag(`worker started pid=${child.pid ?? '?'} restarts=${this.restarts}`);
    child.stdin.on('error', (error) => {
      if (error?.code !== 'EPIPE') this.stderrTail.push(`stdin: ${error.message}`);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (line.trim()) {
          this.stderrTail.push(line.trim());
          this.writeDiag(`worker stderr: ${line.trim().slice(0, 500)}`);
        }
      }
      if (this.stderrTail.length > 8) this.stderrTail = this.stderrTail.slice(-8);
    });
    const lines = readline.createInterface({ input: child.stdout });
    lines.on('line', (line) => this.onLine(line));
    child.on('error', (error) => this.onExit(child, `无法启动实时行情 worker（${this.python}）：${error?.message || error}`));
    child.on('exit', (code, signal) => {
      if (code === 0 || signal) return this.onExit(child, null, false);
      this.onExit(child, `实时行情 worker 意外退出（${this.source}, code=${code}）`);
    });
  }

  onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg == null || typeof msg !== 'object') return;
    // 只要 worker 还有任何一行回复（包括迟到的回复），就说明它还活着
    this.lastReplyAt = Date.now();
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok) entry.resolve(msg.data);
    else {
      const message = msg.error || `${this.source} 行情请求失败`;
      this.logRequestError(entry.cmd || '?', message);
      entry.reject(new Error(message));
    }
  }

  onExit(child, message, rejectAll = true) {
    if (this.child !== child) return;
    this.child = null;
    if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
    const stderrTail = this.stderrTail.slice(-3).join(' | ');
    const detail = message || stderrTail || `${this.source} 行情 worker 已退出`;
    this.writeDiag(`worker exited: ${detail}`);
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(detail));
    }
    this.pending.clear();
  }

  request(cmd, payload = {}, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      try {
        this.ensure();
      } catch (error) {
        reject(error);
        return;
      }
      const child = this.child;
      if (!child || !child.stdin.writable) {
        reject(new Error(`${this.source} 行情 worker 未就绪`));
        return;
      }
      const id = ++this.seq;
      const sentAt = Date.now();
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.writeDiag(`request timeout cmd=${cmd} timeoutMs=${timeoutMs} pending=${this.pending.size}`);
        reject(new Error(`${this.source} ${cmd} 请求超时`));
        // 不再一超时就立刻杀 worker：MT5 终端在用户拖动/交易时可能短暂卡顿几秒，
        // 立刻杀掉重拉会让排队中的图表请求一起失败，前端就会显示"连接中断"。
        // 这里先让 worker 继续把当前命令做完；只有从该请求发出起 20 秒内
        // 没有任何回复（包括后续排队请求的回复），才认定它真的卡死并回收。
        this.watchStuck(sentAt);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, cmd });
      try {
        child.stdin.write(`${JSON.stringify({ id, cmd, ...payload })}\n`);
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
    if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
    if (child) {
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    }
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${this.source} 行情 worker 已停止`));
    }
    this.pending.clear();
  }

  watchStuck(sentAt) {
    if (this.watchdog) return;
    const child = this.child;
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      if (!child || this.child !== child) return;
      if (this.lastReplyAt >= sentAt) return;
      this.writeDiag(`worker stuck: no reply for ${Date.now() - sentAt}ms, killing pid=${child.pid ?? '?'}`);
      try { this.kill(); } catch { /* ignore */ }
    }, this.stuckKillMs);
    this.watchdog.unref?.();
  }
}

/** MT5 首次下载某个冷门品种/周期的 K 线可能阻塞几十秒：用一次性进程，不占用实时报价 worker。 */
function runBarsOnce(python, source, { symbol, tf, limit }, timeoutMs = 60_000, onSpawn) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(python, [
        WORKER, '--source', source,
        '--bars-symbol', symbol, '--bars-tf', tf, '--bars-limit', String(limit),
      ], {
        cwd: ROOT,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      reject(new Error(`无法启动 K 线进程：${error?.message || error}`));
      return;
    }
    try { onSpawn?.(child); } catch { /* ignore */ }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(new Error(`${symbol} ${tf} 首次下载历史 K 线超时（${Math.round(timeoutMs / 1000)} 秒），请稍后重试或先在 MT5 打开该品种`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish(new Error(`无法启动 K 线进程（${python}）：${error?.message || error}`)));
    child.on('close', (code) => {
      let msg = null;
      for (const line of stdout.split(/\r?\n/).reverse()) {
        if (!line.trim()) continue;
        try { msg = JSON.parse(line); break; } catch { /* keep looking */ }
      }
      if (msg?.ok) finish(null, msg.data);
      else finish(new Error(msg?.error || stderr.trim().split(/\r?\n/).slice(-2).join(' | ') || `K 线进程退出（code=${code}）`));
    });
  });
}

export class LiveService {
  constructor({ idleMs, diagnosticsFile } = {}) {
    const parsed = Number(idleMs ?? process.env.LIVE_IDLE_MS ?? 90_000);
    this.idleMs = Number.isFinite(parsed) && parsed > 0 ? parsed : 90_000;
    this.python = pythonCommand();
    // 实时行情诊断日志（worker 启动/退出、请求超时、卡死回收、错误回复）；设为 null 可关闭
    this.diagLogFile = diagnosticsFile === undefined ? (process.env.LIVE_DIAG_LOG || DIAG_LOG_FILE) : diagnosticsFile;
    this.workers = new Map();
    this.lastUsed = new Map();
    this.oneShots = new Set();
    this.barsInflight = new Map();
    this.mt5BarsChain = Promise.resolve();
    this.barsCache = new Map();
    this.barsCacheTtlMs = 12_000;
    this.barsCacheLimit = 24;
    this.sweepTimer = setInterval(() => this.sweep(), Math.min(15_000, Math.max(1000, Math.floor(this.idleMs / 2))));
    this.sweepTimer.unref?.();
  }

  /** 追加一行诊断日志到 userdata/live-diagnostics.log（超过 512KB 轮转为 .old）；失败静默，不影响行情。 */
  diag(line) {
    if (!this.diagLogFile) return;
    try {
      fs.mkdirSync(path.dirname(this.diagLogFile), { recursive: true });
      try {
        if (fs.statSync(this.diagLogFile).size > DIAG_LOG_MAX_BYTES) {
          const old = `${this.diagLogFile}.old`;
          try { fs.rmSync(old, { force: true }); } catch { /* ignore */ }
          try { fs.renameSync(this.diagLogFile, old); } catch { try { fs.truncateSync(this.diagLogFile, 0); } catch { /* ignore */ } }
        }
      } catch { /* 文件还不存在 */ }
      fs.appendFileSync(this.diagLogFile, `${new Date().toISOString()} ${String(line).replace(/[\r\n]+/g, ' ')}\n`, 'utf8');
    } catch { /* 诊断日志失败不影响行情 */ }
  }

  worker(source) {
    if (!VALID_SOURCES.has(source)) throw new Error(`不支持的行情源：${source}`);
    let handle = this.workers.get(source);
    if (!handle) {
      handle = new WorkerHandle(source, this.python, { log: (line) => this.diag(`[${source}] ${line}`) });
      this.workers.set(source, handle);
    }
    this.lastUsed.set(source, Date.now());
    return handle;
  }

  async request(source, cmd, payload = {}, timeoutMs = 15_000) {
    const handle = this.worker(source);
    return handle.request(cmd, payload, timeoutMs);
  }

  /** 历史 K 线：MT5 用一次性进程（冷启动可能慢），成功后短缓存，切回刚看过的品种几乎瞬时。 */
  async bars(source, { symbol, tf, limit }) {
    this.worker(source); // 校验 source & 刷新活跃时间
    const key = `${source}:${symbol}:${tf}:${limit}`;
    const cached = this.barsCache.get(key);
    if (cached && Date.now() - cached.at < this.barsCacheTtlMs) return cached.data;
    const inflight = this.barsInflight.get(key);
    if (inflight) return inflight;
    const task = (async () => {
      let data;
      try {
        if (source === 'mt5') {
          // MT5 的 K 线用一次性进程拉取；同一时刻只允许一个，避免快速切品种/周期时
          // 同时开好几个 Python 进程去挤 MT5 终端（终端会卡、图表也跟着断）。
          const run = () => runBarsOnce(this.python, 'mt5', { symbol, tf, limit }, 60_000, (child) => {
            this.oneShots.add(child);
            child.once('close', () => this.oneShots.delete(child));
          });
          const chained = this.mt5BarsChain.then(run, run);
          this.mt5BarsChain = chained.then(() => undefined, () => undefined);
          data = await chained;
        } else {
          data = await this.request('binance', 'bars', { symbol, tf, limit }, 20_000);
        }
      } catch (error) {
        this.diag(`[${source}] bars failed ${symbol} ${tf}: ${error?.message || error}`);
        throw error;
      }
      this.barsCache.delete(key);
      this.barsCache.set(key, { at: Date.now(), data });
      while (this.barsCache.size > this.barsCacheLimit) {
        const oldest = this.barsCache.keys().next().value;
        if (oldest == null) break;
        this.barsCache.delete(oldest);
      }
      return data;
    })().finally(() => {
      if (this.barsInflight.get(key) === task) this.barsInflight.delete(key);
    });
    this.barsInflight.set(key, task);
    return task;
  }

  async catalog() {
    const wanted = [
      ['mt5', () => this.request('mt5', 'catalog', {}, 25_000)],
      ['binance', () => this.request('binance', 'catalog', {}, 30_000)],
    ];
    const settled = await Promise.allSettled(wanted.map(([, run]) => run()));
    const symbols = [];
    const errors = {};
    settled.forEach((result, index) => {
      const source = wanted[index][0];
      if (result.status === 'fulfilled' && Array.isArray(result.value)) symbols.push(...result.value);
      else errors[source] = result.status === 'rejected' ? (result.reason?.message || String(result.reason)) : '行情源返回异常';
    });
    return { ok: symbols.length > 0, symbols, errors, generatedAt: Date.now() };
  }

  async quotes(items) {
    const groups = new Map();
    for (const raw of Array.isArray(items) ? items : []) {
      const id = String(raw || '');
      const idx = id.indexOf(':');
      if (idx <= 0) continue;
      const source = id.slice(0, idx);
      const symbol = id.slice(idx + 1).toUpperCase();
      if (!VALID_SOURCES.has(source) || !SYMBOL_RE.test(symbol)) continue;
      if (!groups.has(source)) groups.set(source, []);
      const list = groups.get(source);
      if (list.length < 120 && !list.includes(symbol)) list.push(symbol);
    }
    const errors = {};
    const quotes = [];
    await Promise.all([...groups.entries()].map(async ([source, symbols]) => {
      try {
        const rows = await this.request(source, 'quotes', { symbols }, 15_000);
        if (Array.isArray(rows)) quotes.push(...rows);
      } catch (error) {
        errors[source] = error?.message || String(error);
      }
    }));
    return { ok: quotes.length > 0 || Object.keys(groups).length === 0, quotes, errors };
  }

  sweep() {
    const now = Date.now();
    for (const [source, handle] of this.workers) {
      const last = this.lastUsed.get(source) || 0;
      if (handle.pending.size === 0 && now - last > this.idleMs) handle.kill();
    }
  }

  /**
   * 回收行情 worker。传入 keepSources（如 ['mt5']）时保留这些来源的常驻 worker：
   * 关闭实时看盘面板不应打断仍在监控中的价格警报。
   */
  release(keepSources = null) {
    const keep = keepSources ? new Set(keepSources) : null;
    for (const [source, handle] of [...this.workers]) {
      if (keep && keep.has(source)) continue;
      handle.kill();
      this.workers.delete(source);
    }
    for (const child of this.oneShots) {
      try { child.kill(); } catch { /* ignore */ }
    }
    this.oneShots.clear();
    this.barsInflight.clear();
    this.mt5BarsChain = Promise.resolve();
    for (const source of [...this.lastUsed.keys()]) {
      if (!keep || !keep.has(source)) this.lastUsed.delete(source);
    }
    this.barsCache.clear();
  }

  stop() {
    clearInterval(this.sweepTimer);
    this.release();
  }
}

export function validateLiveQuery(searchParams) {
  const source = String(searchParams.get('source') || '').toLowerCase();
  const symbol = String(searchParams.get('symbol') || '').toUpperCase();
  const tf = String(searchParams.get('tf') || '15m');
  const rawLimit = Number(searchParams.get('limit') || 1500);
  // 上限放到 10000：实时看盘 US500 只保留美盘 K 线，需要先多取原始 K 线再筛（其他品种前端仍按 600/1500 请求）
  const limit = Math.max(2, Math.min(10000, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 1500));
  if (!VALID_SOURCES.has(source)) return { error: '不支持的行情源' };
  if (!SYMBOL_RE.test(symbol)) return { error: '品种代码不合法' };
  if (!TF_RE.test(tf)) return { error: '周期不合法' };
  return { source, symbol, tf, limit };
}
