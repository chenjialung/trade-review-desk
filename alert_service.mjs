/**
 * 复盘台 · 价格警报服务（只读行情 → 提醒，不下单）
 *
 * - 规则保存在本机 userdata/alerts.json，由 Node 后端常驻轮询，不依赖实时看盘面板是否打开。
 * - 触发语义是「穿越」：上破规则只有价格从目标价下方走到 ≥ 目标价才提醒；下破同理。
 *   只提醒一次的规则触发后自动停用；重复提醒的规则要等价格回到目标价另一侧后重新待命。
 * - 行情陈旧（MT5 休市/断线、币安断线）不触发；恢复后的第一笔新鲜报价只重建基准，不补发旧警报。
 * - 提醒出口：Windows 原生右下角通知 + 提示音（alert_notify.py），以及微信推送
 *   （Server酱 Turbo 或 PushPlus 推送加，推送到个人微信的服务号消息）。
 * - 推送密钥只保存在本机 userdata/alert-channels.json，接口只返回打码值。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pythonCommand } from './live_service.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const NOTIFY_SCRIPT = path.join(ROOT, 'alert_notify.py');
const VALID_SOURCES = new Set(['mt5', 'binance']);
const SYMBOL_ID_RE = /^(mt5|binance):([A-Za-z0-9._#/-]{1,40})$/;
const PUSH_PROVIDERS = new Set(['serverchan', 'pushplus']);
const MAX_RULES = 100;
const MAX_EVENTS = 40;
const STALE_MS = { mt5: 90_000, binance: 30_000 };

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatTime(ms) {
  const d = new Date(Number.isFinite(ms) ? ms : Date.now());
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function clampDigits(value, fallback = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(8, Math.floor(n)));
}

function formatPrice(value, digits) {
  const d = clampDigits(digits, 2);
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d, useGrouping: false });
}

function clipText(value, max) {
  return String(value == null ? '' : value).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
}

function maskToken(token) {
  if (!token) return '';
  const tail = token.length >= 4 ? token.slice(-4) : '';
  return `****${tail}`;
}

function sanitizeError(message, secret) {
  let text = String(message || '未知错误');
  if (secret) text = text.split(secret).join('[token]');
  text = text.replace(/key=[^&\s"']+/gi, 'key=***');
  return text.slice(0, 300);
}

export class AlertError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'AlertError';
    this.status = status;
  }
}

export class AlertService {
  constructor({
    liveService,
    userDataDir = path.join(ROOT, 'userdata'),
    configPath = null,
    channelsPath = null,
    notifierScript = NOTIFY_SCRIPT,
    python = null,
    fetchImpl = globalThis.fetch,
    pollMs = 1000,
    now = () => Date.now(),
    pushBases = null,
    logger = console,
  } = {}) {
    if (!liveService) throw new Error('AlertService 需要 liveService');
    this.live = liveService;
    this.configPath = configPath || path.join(userDataDir, 'alerts.json');
    this.channelsPath = channelsPath || path.join(userDataDir, 'alert-channels.json');
    this.notifierScript = notifierScript;
    this.python = python;
    this.fetchImpl = fetchImpl;
    this.pollMs = Math.max(200, Number(pollMs) || 1000);
    this.now = now;
    this.pushBases = {
      serverchan: String(pushBases?.serverchan || process.env.ALERT_SERVERCHAN_BASE || 'https://sctapi.ftqq.com').replace(/\/+$/, ''),
      pushplus: String(pushBases?.pushplus || process.env.ALERT_PUSHPLUS_BASE || 'https://www.pushplus.plus').replace(/\/+$/, ''),
    };
    this.logger = logger;
    this.rules = [];
    this.events = [];
    this.channels = { wechat: { provider: 'serverchan', token: '' } };
    this.runtime = new Map();
    this.engine = { lastPollAt: 0, lastSuccessAt: 0, lastError: '', storageError: '' };
    this.timer = null;
    this.inFlight = false;
    this.stopped = false;
    this.children = new Set();
    this.load();
  }

  /* ───────────── 持久化 ───────────── */

  load() {
    try {
      if (fs.existsSync(this.configPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
        const rules = Array.isArray(parsed?.rules) ? parsed.rules : [];
        this.rules = [];
        for (const raw of rules) {
          try { this.rules.push(this.normalizeRule(raw)); } catch { /* 跳过损坏的规则 */ }
        }
        this.events = Array.isArray(parsed?.events) ? parsed.events.slice(0, MAX_EVENTS) : [];
      }
    } catch (error) {
      this.engine.storageError = `读取警报规则失败：${error?.message || error}`;
      this.rules = [];
      this.events = [];
    }
    try {
      if (fs.existsSync(this.channelsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.channelsPath, 'utf8'));
        const provider = String(parsed?.wechat?.provider || '').trim();
        const token = String(parsed?.wechat?.token || '').trim();
        if (PUSH_PROVIDERS.has(provider) && token && this.validatePushConfig(provider, token)) {
          this.channels.wechat = { provider, token };
        }
      }
    } catch (error) {
      this.logger.warn?.(`[alerts] 读取推送配置失败：${error?.message || error}`);
    }
  }

  writePrivate(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch { /* Windows 忽略 */ }
  }

  persist() {
    try {
      this.writePrivate(this.configPath, { version: 1, rules: this.rules, events: this.events });
      this.engine.storageError = '';
    } catch (error) {
      this.engine.storageError = `保存警报失败：${error?.message || error}`;
      this.logger.error?.(`[alerts] ${this.engine.storageError}`);
    }
  }

  persistChannels() {
    this.writePrivate(this.channelsPath, { version: 2, wechat: { provider: this.channels.wechat.provider, token: this.channels.wechat.token } });
  }

  /* ───────────── 规则校验 ───────────── */

  normalizeSymbolId(raw) {
    const text = String(raw || '').trim();
    const match = SYMBOL_ID_RE.exec(text);
    if (!match) throw new AlertError('品种格式不正确（应为 mt5:XAUUSD 或 binance:BTCUSDT）');
    const source = match[1].toLowerCase();
    if (!VALID_SOURCES.has(source)) throw new AlertError('不支持的行情来源');
    return { symbolId: `${source}:${match[2].toUpperCase()}`, source, symbol: match[2].toUpperCase() };
  }

  normalizeRule(raw, { keepId = true } = {}) {
    if (!raw || typeof raw !== 'object') throw new AlertError('规则内容不正确');
    const { symbolId, source, symbol } = this.normalizeSymbolId(raw.symbolId);
    const direction = raw.direction === 'below' ? 'below' : raw.direction === 'above' ? 'above' : null;
    if (!direction) throw new AlertError('请选择「向上突破」或「向下跌破」');
    const price = Number(raw.price);
    if (!Number.isFinite(price) || price <= 0) throw new AlertError('目标价必须是大于 0 的数字');
    const ts = this.now();
    return {
      id: keepId && typeof raw.id === 'string' && /^al_[A-Za-z0-9_]+$/.test(raw.id) ? raw.id : `al_${ts.toString(36)}_${randomBytes(3).toString('hex')}`,
      symbolId, source, symbol,
      display: clipText(raw.display || symbol, 40) || symbol,
      digits: clampDigits(raw.digits, 2),
      direction,
      price,
      note: clipText(raw.note, 80),
      once: raw.once !== false,
      desktop: raw.desktop !== false,
      push: raw.push !== false,
      enabled: raw.enabled !== false,
      triggerCount: Number.isFinite(Number(raw.triggerCount)) ? Math.max(0, Math.floor(Number(raw.triggerCount))) : 0,
      triggeredAt: Number.isFinite(Number(raw.triggeredAt)) ? Number(raw.triggeredAt) : null,
      createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : ts,
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : ts,
    };
  }

  resetRuntime(id) {
    this.runtime.delete(id);
  }

  publicRule(rule) {
    const rt = this.runtime.get(rule.id);
    let state = rt?.state || (rule.enabled ? 'pending' : 'disabled');
    if (rt?.state === 'triggered') state = 'triggered';
    else if (!rule.enabled) state = 'disabled';
    return {
      ...rule,
      state,
      lastPrice: rt?.lastPrice ?? null,
      lastQuoteAt: rt?.lastQuoteAt ?? null,
      lastError: rt?.lastError || '',
      armed: !!rt?.armed,
    };
  }

  /* ───────────── 对外状态与 CRUD ───────────── */

  status() {
    return {
      ok: true,
      rules: this.rules.map((rule) => this.publicRule(rule)),
      events: this.events,
      engine: {
        pollMs: this.pollMs,
        lastPollAt: this.engine.lastPollAt || null,
        lastSuccessAt: this.engine.lastSuccessAt || null,
        lastError: this.engine.lastError || '',
        storageError: this.engine.storageError || '',
        activeSources: [...this.activeSources()],
      },
      channels: this.channelStatus().channels,
      serverNow: this.now(),
    };
  }

  addRule(input) {
    if (this.rules.length >= MAX_RULES) throw new AlertError(`最多保存 ${MAX_RULES} 条警报，请先删除不用的`);
    const rule = this.normalizeRule({ ...input, id: '', createdAt: undefined, updatedAt: undefined, triggeredAt: null, triggerCount: 0 });
    this.rules.unshift(rule);
    this.resetRuntime(rule.id);
    this.persist();
    return this.publicRule(rule);
  }

  updateRule(input) {
    const id = String(input?.id || '');
    const rule = this.rules.find((item) => item.id === id);
    if (!rule) throw new AlertError('找不到这条警报', 404);
    const before = { symbolId: rule.symbolId, direction: rule.direction, price: rule.price };
    const merged = this.normalizeRule({ ...rule, ...input, id: rule.id, createdAt: rule.createdAt });
    merged.updatedAt = this.now();
    Object.assign(rule, merged);
    if (before.symbolId !== rule.symbolId || before.direction !== rule.direction || before.price !== rule.price) {
      this.resetRuntime(rule.id);
    }
    this.persist();
    return this.publicRule(rule);
  }

  toggleRule(id, enabled) {
    const rule = this.rules.find((item) => item.id === id);
    if (!rule) throw new AlertError('找不到这条警报', 404);
    rule.enabled = !!enabled;
    rule.updatedAt = this.now();
    this.resetRuntime(rule.id);
    if (!rule.enabled) this.runtime.set(rule.id, { state: 'disabled' });
    this.persist();
    return this.publicRule(rule);
  }

  deleteRule(id) {
    const index = this.rules.findIndex((item) => item.id === id);
    if (index < 0) throw new AlertError('找不到这条警报', 404);
    this.rules.splice(index, 1);
    this.resetRuntime(id);
    this.persist();
    return { ok: true, id };
  }

  /* ───────────── 推送通道配置 ───────────── */

  validatePushConfig(provider, token) {
    const p = String(provider || '').trim().toLowerCase();
    if (!PUSH_PROVIDERS.has(p)) throw new AlertError('请选择微信推送服务（Server酱 Turbo 或 PushPlus）');
    const t = String(token || '').trim();
    if (!t) throw new AlertError('请粘贴推送密钥（SendKey / Token）');
    if (/\s/.test(t)) throw new AlertError('推送密钥里不能有空格或换行，请重新复制完整的密钥');
    if (p === 'serverchan') {
      if (!/^SCT[A-Za-z0-9_-]{8,}$/.test(t)) throw new AlertError('Server酱 SendKey 应以 SCT 开头，请到 sct.ftqq.com 的 SendKey 页面复制完整密钥');
    } else if (!/^[A-Za-z0-9_-]{16,80}$/.test(t)) {
      throw new AlertError('PushPlus Token 格式不正确（应为 32 位左右的字母数字），请到 pushplus.plus 控制台复制');
    }
    return { provider: p, token: t };
  }

  configureChannels(input) {
    if (!input || typeof input !== 'object') throw new AlertError('请求内容不正确');
    const { provider, token } = this.validatePushConfig(input.provider, input.token);
    this.channels.wechat = { provider, token };
    this.persistChannels();
    return this.channelStatus();
  }

  clearChannels() {
    this.channels.wechat = { provider: 'serverchan', token: '' };
    this.persistChannels();
    return this.channelStatus();
  }

  channelStatus() {
    const { provider, token } = this.channels.wechat;
    return {
      ok: true,
      channels: {
        desktop: { available: process.platform === 'win32' && process.env.ALERT_NOTIFY_DISABLED !== '1' },
        wechat: {
          configured: !!token,
          provider: token ? provider : '',
          providerLabel: token ? (provider === 'serverchan' ? 'Server酱 Turbo' : 'PushPlus 推送加') : '',
          masked: maskToken(token),
        },
      },
    };
  }

  /* ───────────── 轮询与触发 ───────────── */

  activeSources() {
    const sources = new Set();
    for (const rule of this.rules) if (rule.enabled) sources.add(rule.source);
    return sources;
  }

  start() {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), this.pollMs);
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    for (const child of this.children) {
      try { child.kill(); } catch { /* ignore */ }
    }
    this.children.clear();
  }

  async tick() {
    if (this.stopped || this.inFlight) return;
    const enabled = this.rules.filter((rule) => rule.enabled);
    if (enabled.length === 0) return;
    this.inFlight = true;
    try {
      const ids = [...new Set(enabled.map((rule) => rule.symbolId))];
      const data = await this.live.quotes(ids);
      const now = this.now();
      const quotes = new Map((Array.isArray(data?.quotes) ? data.quotes : []).map((quote) => [quote.id, quote]));
      const errors = data?.errors && typeof data.errors === 'object' ? data.errors : {};
      for (const rule of enabled) {
        if (!rule.enabled) continue; // 本轮前面触发的规则可能已自动停用
        this.evaluate(rule, quotes.get(rule.symbolId), errors[rule.source], now);
      }
      this.engine.lastPollAt = now;
      this.engine.lastSuccessAt = now;
      this.engine.lastError = Object.keys(errors).length ? Object.entries(errors).map(([k, v]) => `${k}: ${v}`).join('；').slice(0, 300) : '';
    } catch (error) {
      this.engine.lastError = error?.message || String(error);
      const now = this.now();
      for (const rule of enabled) {
        const rt = this.runtime.get(rule.id) || { initialized: false, armed: false };
        rt.state = 'error';
        rt.needRebase = true;
        rt.lastError = this.engine.lastError;
        rt.lastEvalAt = now;
        this.runtime.set(rule.id, rt);
      }
    } finally {
      this.inFlight = false;
    }
  }

  evaluate(rule, quote, sourceError, now) {
    let rt = this.runtime.get(rule.id);
    if (!rt) { rt = { initialized: false, armed: false, state: 'pending' }; this.runtime.set(rule.id, rt); }
    rt.lastEvalAt = now;
    const fail = (state, message) => {
      rt.state = state;
      rt.lastError = message || '';
      rt.needRebase = true; // 断线/陈旧恢复后第一笔只重建基准，不拿跳空后的价格补发
    };
    if (sourceError) { fail('error', String(sourceError)); return; }
    if (!quote) { fail('error', '行情源未返回该品种报价'); return; }
    const price = Number(quote.price);
    if (!Number.isFinite(price) || price <= 0) { fail('error', '暂无有效报价'); return; }
    const ts = Number(quote.ts);
    const staleMs = STALE_MS[rule.source] || 60_000;
    if (!Number.isFinite(ts) || ts <= 0) { fail('stale', '报价没有时间戳，无法确认是否最新'); return; }
    const age = now - ts;
    if (age > staleMs || age < -10_000) {
      fail('stale', age > staleMs ? '行情陈旧（休市或无新价）' : '报价时间异常');
      return;
    }

    rt.lastPrice = price;
    rt.lastQuoteAt = ts;
    rt.lastError = '';
    const isAbove = rule.direction === 'above';
    const condition = isAbove ? price >= rule.price : price <= rule.price;
    const originSide = isAbove ? price < rule.price : price > rule.price;

    if (!rt.initialized || rt.needRebase) {
      // 第一笔新鲜报价（或断线恢复后的第一笔）只建立基准：已经在目标另一侧就标成「已越过」，不补发。
      rt.initialized = true;
      rt.needRebase = false;
      rt.armed = !condition;
      rt.state = rt.armed ? 'armed' : 'already';
      return;
    }
    if (rt.armed && condition) {
      this.trigger(rule, quote, now);
      return;
    }
    if (!rt.armed && originSide) {
      rt.armed = true;
      rt.state = 'armed';
    }
  }

  trigger(rule, quote, now) {
    const rt = this.runtime.get(rule.id) || {};
    rt.lastPrice = Number(quote.price);
    rt.lastQuoteAt = Number(quote.ts) || now;
    rt.armed = false;
    rt.initialized = true;
    rt.needRebase = false;
    rt.lastError = '';
    rt.state = 'triggered';
    this.runtime.set(rule.id, rt);

    const digits = clampDigits(rule.digits, 2);
    const action = rule.direction === 'above' ? '上破' : '下破';
    const priceText = formatPrice(quote.price, digits);
    const targetText = formatPrice(rule.price, digits);
    const timeText = formatTime(now);
    const message = `${rule.display} ${action} ${targetText}｜现价 ${priceText}｜${timeText}${rule.note ? `｜${rule.note}` : ''}`;
    rule.triggeredAt = now;
    rule.triggerCount = (Number(rule.triggerCount) || 0) + 1;
    rule.updatedAt = now;
    if (rule.once) rule.enabled = false; // 只提醒一次：自动停用，状态保留为「已触发」

    const event = {
      id: `ev_${now.toString(36)}_${randomBytes(3).toString('hex')}`,
      ruleId: rule.id,
      symbolId: rule.symbolId,
      symbol: rule.symbol,
      display: rule.display,
      direction: rule.direction,
      target: rule.price,
      price: Number(quote.price),
      digits,
      note: rule.note,
      ts: Number(quote.ts) || now,
      triggeredAt: now,
      message,
      desktop: rule.desktop,
      push: rule.push,
      channels: {
        desktop: { status: rule.desktop ? 'pending' : 'off' },
        wechat: { status: rule.push ? (this.channels.wechat.token ? 'pending' : 'skipped') : 'off', ...(rule.push && !this.channels.wechat.token ? { error: '未配置微信推送' } : {}) },
      },
    };
    this.events.unshift(event);
    if (this.events.length > MAX_EVENTS) this.events.length = MAX_EVENTS;
    this.persist();
    void this.deliver(event);
  }

  async deliver(event) {
    const jobs = [];
    if (event.desktop) {
      jobs.push((async () => {
        try {
          const title = `复盘台 · ${event.display} ${event.direction === 'above' ? '上破' : '下破'} ${formatPrice(event.target, event.digits)}`;
          const result = await this.notifyDesktop({ title, message: event.message, sound: true });
          event.channels.desktop = result.ok ? { status: 'sent', ...(result.skipped ? { skipped: true } : {}) } : { status: 'error', error: result.error || '桌面通知失败' };
        } catch (error) {
          event.channels.desktop = { status: 'error', error: sanitizeError(error?.message || error) };
        }
        this.persist();
      })());
    }
    if (event.push) {
      jobs.push((async () => {
        if (!this.channels.wechat.token) {
          event.channels.wechat = { status: 'skipped', error: '未配置微信推送' };
        } else {
          try {
            await this.sendWechat(this.buildWechatMessage(event));
            event.channels.wechat = { status: 'sent' };
          } catch (error) {
            event.channels.wechat = { status: 'error', error: sanitizeError(error?.message || error, this.channels.wechat.token) };
          }
        }
        this.persist();
      })());
    }
    // 桌面通知助手如果卡住，不应拖慢手机推送；两条出口并行发送。
    if (jobs.length > 0) await Promise.allSettled(jobs);
  }

  buildWechatMessage(event) {
    const action = event.direction === 'above' ? '向上突破' : '向下跌破';
    const lines = [
      '【复盘台 · 价格警报】',
      `${event.display} ${action} ${formatPrice(event.target, event.digits)}`,
      `触发价：${formatPrice(event.price, event.digits)}`,
      `时间：${formatTime(event.triggeredAt)}`,
    ];
    if (event.note) lines.push(`备注：${event.note}`);
    lines.push('（只读行情提醒，不会自动下单）');
    return {
      title: clipText(`${event.display} ${event.direction === 'above' ? '上破' : '下破'} ${formatPrice(event.target, event.digits)}`, 32),
      content: lines.join('\n'),
    };
  }

  /* ───────────── 桌面通知 ───────────── */

  notifyDesktop({ title, message, sound = true, durationMs = 6500 }) {
    if (process.env.ALERT_NOTIFY_DISABLED === '1') return Promise.resolve({ ok: true, skipped: true });
    if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: '桌面通知目前仅支持 Windows' });
    return new Promise((resolve) => {
      let settled = false;
      let stderr = '';
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      let child;
      try {
        child = spawn(this.python || pythonCommand(), [this.notifierScript], {
          cwd: ROOT,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        resolve({ ok: false, error: `无法启动桌面通知助手：${error?.message || error}` });
        return;
      }
      this.children.add(child);
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        finish({ ok: false, error: '桌面通知助手响应超时' });
      }, 10_000);
      timer.unref?.();
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-400); });
      child.stdin?.on('error', () => { /* 子进程提前退出时忽略 EPIPE */ });
      const lines = readline.createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object') finish(parsed);
        } catch { /* 忽略非 JSON 行 */ }
      });
      child.on('error', (error) => finish({ ok: false, error: `桌面通知助手启动失败：${error?.message || error}` }));
      child.on('exit', (code) => {
        this.children.delete(child);
        if (!settled) finish({ ok: false, error: `桌面通知助手退出（code=${code}）${stderr ? `：${stderr.trim()}` : ''}` });
      });
      try {
        child.stdin.write(JSON.stringify({ title, message, sound, duration_ms: durationMs }));
        child.stdin.end();
      } catch (error) {
        finish({ ok: false, error: `写入通知参数失败：${error?.message || error}` });
      }
    });
  }

  async testDesktop() {
    const result = await this.notifyDesktop({
      title: '复盘台 · 桌面提醒测试',
      message: `右下角通知与提示音正常｜${formatTime(this.now())}`,
      sound: true,
    });
    return { ok: !!result.ok, ...(result.error ? { error: result.error } : {}), ...(result.skipped ? { skipped: true } : {}) };
  }

  /* ───────────── 微信推送（Server酱 Turbo / PushPlus 推送加） ───────────── */

  async sendWechat({ title, content }) {
    const { provider, token } = this.channels.wechat;
    if (!token || !PUSH_PROVIDERS.has(provider)) throw new AlertError('尚未配置微信推送');
    if (typeof this.fetchImpl !== 'function') throw new Error('当前运行环境不支持 HTTPS 请求');
    const label = provider === 'serverchan' ? 'Server酱' : 'PushPlus';
    const base = this.pushBases[provider];
    const safeTitle = clipText(title || '复盘台通知', 32) || '复盘台通知';
    const text = String(content || '').slice(0, 1800);
    let url;
    let options;
    if (provider === 'serverchan') {
      // Server酱 Turbo：POST https://sctapi.ftqq.com/{SendKey}.send，表单参数 title / desp
      url = `${base}/${encodeURIComponent(token)}.send`;
      options = {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body: new URLSearchParams({ title: safeTitle, desp: text }).toString(),
      };
    } else {
      // PushPlus 推送加：POST https://www.pushplus.plus/send，JSON 参数 token / title / content / template
      url = `${base}/send`;
      options = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, title: safeTitle, content: text, template: 'txt' }),
      };
    }
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await this.fetchImpl(url, { ...options, signal: AbortSignal.timeout(8000) });
        const raw = await response.text();
        let data = null;
        try { data = JSON.parse(raw); } catch { data = null; }
        if (!response.ok) {
          const error = new Error(`${label}接口 HTTP ${response.status}`);
          error.retryable = response.status >= 500 || response.status === 429;
          throw error;
        }
        if (!data || typeof data !== 'object') throw new Error(`${label}接口返回格式异常`);
        if (provider === 'serverchan') {
          if (Number(data.code) !== 0) throw new Error(`Server酱返回 code=${data.code} ${data.message || data.msg || ''}`.trim());
        } else if (Number(data.code) !== 200) {
          throw new Error(`PushPlus返回 code=${data.code} ${data.msg || data.message || ''}`.trim());
        }
        return { ok: true };
      } catch (error) {
        lastError = error;
        // 只对网络异常 / 5xx / 429 重试一次；密钥错误、未实名、额度用尽等业务错误重试无意义。
        const retryable = error?.retryable === true || ['TypeError', 'AbortError', 'TimeoutError'].includes(error?.name) || /fetch failed|network|timeout|socket/i.test(String(error?.message || ''));
        if (attempt === 0 && retryable) {
          await new Promise((resolve) => setTimeout(resolve, 700));
          continue;
        }
        break;
      }
    }
    throw new Error(sanitizeError(lastError?.message || lastError, token));
  }

  async testWechat() {
    try {
      await this.sendWechat({
        title: '复盘台推送测试',
        content: `【复盘台 · 推送测试】\n时间：${formatTime(this.now())}\n微信能收到这条消息，说明手机警报推送已打通。`,
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: sanitizeError(error?.message || error, this.channels.wechat.token) };
    }
  }
}
