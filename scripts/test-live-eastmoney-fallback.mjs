/**
 * MT5 品种备用数据源（东方财富）后端测试：
 * - MT5 完全不可用（模拟 requestRaw mt5 全部抛错）→ catalog 返回 25 个 mt5:XXX（provider=eastmoney）+ 币安正常；
 * - bars / last / quotes 走东方财富且时间/OHLC/价格正常；US500 1m/15m 时间落在美盘；
 * - MT5 quotes 部分报错时用东财补齐；不支持的 USDAED 不会伪造数据。
 * 运行：node scripts/test-live-eastmoney-fallback.mjs
 */
import assert from 'node:assert/strict';
import { LiveService } from '../live_service.mjs';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail === undefined ? '' : JSON.stringify(detail)}`);
}
function isUsSessionTime(utcMs) {
  const HOUR = 3600000;
  const year = new Date(utcMs).getUTCFullYear();
  const nthSunday = (y, m, n, h) => { const f = new Date(Date.UTC(y, m - 1, 1)); const day = 1 + ((7 - f.getUTCDay()) % 7) + (n - 1) * 7; return Date.UTC(y, m - 1, day, h); };
  const dst = utcMs >= nthSunday(year, 3, 2, 7) && utcMs < nthSunday(year, 11, 1, 6);
  const local = new Date(utcMs + (dst ? -4 : -5) * HOUR);
  const dow = local.getUTCDay(); if (dow === 0 || dow === 6) return false;
  const mins = local.getUTCHours() * 60 + local.getUTCMinutes();
  return mins >= 570 && mins < 960;
}

const svc = new LiveService({ idleMs: 120000, diagnosticsFile: null });
const realRaw = svc.requestRaw.bind(svc);
try {
  /* 1. 模拟 MT5 全部不可用 → catalog 自动备用 */
  svc.requestRaw = async (source, cmd, payload, timeoutMs) => {
    if (source === 'mt5') throw new Error('模拟：MT5 终端未连接（没有手机热点）');
    return realRaw(source, cmd, payload, timeoutMs);
  };
  const cat = await svc.catalog();
  const mt5 = (cat.symbols || []).filter((s) => s.source === 'mt5');
  const binance = (cat.symbols || []).filter((s) => s.source === 'binance');
  check('1_MT5 不可用时 catalog 自动改用东方财富：25 个 mt5:XXX（id/分组不变）+ 币安正常',
    cat.ok && cat.fallback?.mt5 === 'eastmoney' && !cat.errors?.mt5 && mt5.length === 25 && mt5.every((s) => s.provider === 'eastmoney' && s.id === `mt5:${s.symbol}`) && binance.length > 50 && !cat.errors?.binance,
    { total: cat.symbols.length, mt5: mt5.length, binance: binance.length, fallback: cat.fallback, errors: cat.errors, sample: mt5.slice(0, 3).map((s) => [s.id, s.group, s.digits, s.price, s.provider]) });
  const ids = new Set(mt5.map((s) => s.symbol));
  check('2_覆盖清单：外汇 20 个（含 USDCNH）+ 黄金/白银/WTI/布伦特 + US500；缺 USDAED 时明确不包含它',
    ['EURUSD', 'USDJPY', 'GBPUSD', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD', 'USDCNH', 'USDMXN', 'USDZAR', 'XAUUSD', 'XAGUSD', 'XTIUSD', 'XBRUSD', 'US500'].every((s) => ids.has(s)) && !ids.has('USDAED'),
    { missing: ['EURUSD', 'USDJPY', 'GBPUSD', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD', 'USDCNH', 'USDMXN', 'USDZAR', 'XAUUSD', 'XAGUSD', 'XTIUSD', 'XBRUSD', 'US500'].filter((s) => !ids.has(s)), hasUSDAED: ids.has('USDAED') });

  /* 2. bars：XAUUSD 15m / EURUSD 1h / 4h / 1d / US500 1m & 15m */
  const xau = await svc.bars('mt5', { symbol: 'XAUUSD', tf: '15m', limit: 100 });
  const xb = xau.bars || [];
  const FB = ['eastmoney', 'yahoo'];
  check('3_备用 K 线：XAUUSD 15m 返回 provider=备用接口、时间升序、OHLC 正常',
    FB.includes(xau.provider) && xb.length >= 50 && xb.every((b, i) => b.open > 0 && b.high >= Math.max(b.open, b.close) && b.low <= Math.min(b.open, b.close) && (i === 0 || b.time > xb[i - 1].time)) && xb.every((b) => b.time % 900000 === 0),
    { provider: xau.provider, n: xb.length, first: xb[0] && new Date(xb[0].time).toISOString(), last: xb[xb.length - 1] && new Date(xb[xb.length - 1].time).toISOString(), lastClose: xb[xb.length - 1]?.close });

  const eur1h = await svc.bars('mt5', { symbol: 'EURUSD', tf: '1h', limit: 60 });
  const eur4h = await svc.bars('mt5', { symbol: 'EURUSD', tf: '4h', limit: 60 });
  const eur1d = await svc.bars('mt5', { symbol: 'EURUSD', tf: '1d', limit: 60 });
  const hourlyOk = (d, ms) => (d.bars || []).length >= 10 && d.bars.every((b) => b.time % ms === 0 && b.close > 0.5 && b.close < 2);
  check('4_备用 K 线：1h / 4h / 1d 均正常（EURUSD；1h/4h 对齐整点）',
    FB.includes(eur1h.provider) && hourlyOk(eur1h, 3600000) && FB.includes(eur4h.provider) && hourlyOk(eur4h, 14400000) && FB.includes(eur1d.provider) && (eur1d.bars || []).length >= 20 && eur1d.bars.every((b) => b.close > 0.5 && b.close < 2),
    { h1: eur1h.bars?.length, h4: eur4h.bars?.length, d1: eur1d.bars?.length, h1Last: eur1h.bars?.at(-1), d1Last: eur1d.bars?.at(-1) });

  const us1m = await svc.bars('mt5', { symbol: 'US500', tf: '1m', limit: 8000 });
  const us15 = await svc.bars('mt5', { symbol: 'US500', tf: '15m', limit: 8000 });
  const in1m = (us1m.bars || []).filter((b) => isUsSessionTime(b.time));
  const in15 = (us15.bars || []).filter((b) => isUsSessionTime(b.time));
  check('5_备用 US500：1m / 15m 可用，且前端美盘过滤后仍有足够的美股常规时段 K 线（纽约 09:30–16:00）',
    FB.includes(us1m.provider) && FB.includes(us15.provider) && in1m.length >= 100 && in15.length >= 100 && in1m.every((b) => isUsSessionTime(b.time)),
    { provider1m: us1m.provider, provider15: us15.provider, n1m: us1m.bars?.length, in1m: in1m.length, n15: us15.bars?.length, in15: in15.length, last1mClose: in1m.at(-1)?.close, last1m: in1m.at(-1) && new Date(in1m.at(-1).time).toISOString() });

  /* 3. last & quotes */
  const last = await svc.request('mt5', 'last', { symbol: 'EURUSD', tf: '15m', limit: 2 });
  check('6_备用实时 last：EURUSD 15m 返回最近两根',
    FB.includes(last.provider) && Array.isArray(last.bars) && last.bars.length >= 1 && last.bars.length <= 2 && last.bars.every((b) => b.close > 0.5 && b.close < 2),
    { provider: last.provider, bars: last.bars?.map((b) => ({ t: new Date(b.time).toISOString(), c: b.close })) });

  const q = await svc.quotes(['mt5:XAUUSD', 'mt5:EURUSD', 'mt5:US500', 'mt5:XTIUSD', 'binance:BTCUSDT']);
  const qm = new Map((q.quotes || []).map((r) => [r.id, r]));
  check('7_备用批量报价：黄金/欧元/美500/原油都有价格，币安报价不受影响',
    q.ok && ['mt5:XAUUSD', 'mt5:EURUSD', 'mt5:US500', 'mt5:XTIUSD', 'binance:BTCUSDT'].every((id) => Number(qm.get(id)?.price) > 0) && !q.errors?.mt5 && !q.errors?.binance,
    { quotes: ['mt5:XAUUSD', 'mt5:EURUSD', 'mt5:US500', 'mt5:XTIUSD', 'binance:BTCUSDT'].map((id) => [id, qm.get(id)?.price, qm.get(id)?.changePct]), errors: q.errors });

  /* 4. MT5 quotes 部分报错（返回 error 行）→ 东财补齐 */
  svc.mt5FallbackUntil = 0;
  svc.requestRaw = async (source, cmd, payload, timeoutMs) => {
    if (source === 'mt5' && cmd === 'quotes') {
      return (payload.symbols || []).map((sym) => ({ id: `mt5:${sym}`, symbol: sym, price: null, error: '模拟 MT5 未连接' }));
    }
    return realRaw(source, cmd, payload, timeoutMs);
  };
  const q2 = await svc.quotes(['mt5:XAUUSD', 'mt5:GBPUSD']);
  const qm2 = new Map((q2.quotes || []).map((r) => [r.id, r]));
  check('8_MT5 quotes 返回带 error 的品种时，用东方财富补齐价格并清掉 error',
    Number(qm2.get('mt5:XAUUSD')?.price) > 0 && !qm2.get('mt5:XAUUSD')?.error && Number(qm2.get('mt5:GBPUSD')?.price) > 0 && svc.mt5FallbackUntil > Date.now(),
    { xau: qm2.get('mt5:XAUUSD'), gbp: qm2.get('mt5:GBPUSD'), cooldownSet: svc.mt5FallbackUntil > Date.now() });

  /* 5. MT5 一次性 K 线进程失败 → 自动回落东财（把 python 指向不存在路径，让 MT5 一次性进程必失败） */
  svc.mt5FallbackUntil = 0;
  svc.requestRaw = realRaw;
  const savedPython = svc.python;
  svc.python = 'Z:\\no-such-python.exe';
  let barsFallback;
  try {
    barsFallback = await svc.bars('mt5', { symbol: 'XAGUSD', tf: '15m', limit: 50 });
  } finally { svc.python = savedPython; }
  check('9_MT5 bars 进程失败时自动回落备用接口（XAGUSD 15m）',
    FB.includes(barsFallback?.provider) && (barsFallback.bars || []).length >= 20 && svc.mt5FallbackUntil > Date.now(),
    { provider: barsFallback?.provider, n: barsFallback?.bars?.length, lastClose: barsFallback?.bars?.at(-1)?.close, cooldownSet: svc.mt5FallbackUntil > Date.now() });

  /* 6. 两个备用接口都没有映射的品种（USDFOO）在 MT5 不可用时应报错而不是伪造数据 */
  svc.mt5FallbackUntil = 0;
  svc.requestRaw = async (source, cmd, payload, timeoutMs) => {
    if (source === 'mt5') throw new Error('模拟：MT5 不可用');
    return realRaw(source, cmd, payload, timeoutMs);
  };
  const unsupported = await svc.quotes(['mt5:USDFOO']);
  check('10_备用接口未映射的品种（USDFOO）：MT5 不可用时如实报错（quotes 里带 errors.mt5），不伪造数据',
    (unsupported.quotes || []).length === 0 && /模拟：MT5 不可用/.test(unsupported.errors?.mt5 || ''),
    { quotes: unsupported.quotes, errors: unsupported.errors });

  /* 7. 东财整体不可用（例如被限流）时：catalog 用 Yahoo 的 26 个品种兜底（含 USDAED） */
  svc.mt5FallbackUntil = 0;
  svc.requestRaw = async (source, cmd, payload, timeoutMs) => {
    if (source === 'mt5') throw new Error('模拟：MT5 不可用');
    if (source === 'eastmoney' && cmd === 'catalog') throw new Error('模拟：东财被限流');
    return realRaw(source, cmd, payload, timeoutMs);
  };
  const catY = await svc.catalog();
  const mt5Y = (catY.symbols || []).filter((s) => s.source === 'mt5');
  check('11_东财目录也不可用时：catalog 自动回落到 Yahoo（26 个 mt5:XXX，含 USDAED）',
    catY.ok && catY.fallback?.mt5 === 'yahoo' && mt5Y.length === 26 && mt5Y.every((s) => s.provider === 'yahoo' && s.id === `mt5:${s.symbol}`) && mt5Y.some((s) => s.symbol === 'USDAED'),
    { fallback: catY.fallback, mt5: mt5Y.length, hasUSDAED: mt5Y.some((s) => s.symbol === 'USDAED'), sample: mt5Y.slice(-4).map((s) => [s.id, s.provider]) });
  const usdAed = await svc.bars('mt5', { symbol: 'USDAED', tf: '15m', limit: 50 });
  check('12_Yahoo 备用下 USDAED 也能取到 K 线（MT5 之外的补全）',
    usdAed.provider === 'yahoo' && (usdAed.bars || []).length >= 20 && usdAed.bars.every((b) => b.close > 3 && b.close < 4),
    { provider: usdAed.provider, n: usdAed.bars?.length, lastClose: usdAed.bars?.at(-1)?.close });
} catch (error) {
  check('测试脚本执行完成', false, String(error?.stack || error));
} finally {
  try { svc.stop(); } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
