import type { OHLCBar } from '@tradecanvas/chart';
import { INSTRUMENTS, type InstrumentDef } from './config';
import type { StoredDataset } from './store';

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sessionFactor(hourUtc: number): number {
  // 亚洲盘偏安静，伦敦/纽约盘更活跃；仅用于让演示行情看起来自然。
  if (hourUtc < 6) return 0.55;
  if (hourUtc < 8) return 0.8;
  if (hourUtc < 12) return 1.15;
  if (hourUtc < 16) return 1.3;
  if (hourUtc < 21) return 1.2;
  return 0.75;
}

/**
 * 生成确定性的演示行情（1 分钟 K 线）。
 * 这是【模拟数据】，只用于体验画图与回放，不代表任何真实市场行情。
 */
export function generateDemoBars(def: InstrumentDef): OHLCBar[] {
  const rng = mulberry32(def.demo.seed * 7919 + 12345);
  const gaussian = () => {
    const u = Math.max(rng(), 1e-9);
    const v = Math.max(rng(), 1e-9);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const round = (value: number) => {
    const factor = 10 ** def.digits;
    return Math.round(value * factor) / factor;
  };

  const bars: OHLCBar[] = [];
  let price = def.demo.startPrice;
  let driftPerMinute = 0;
  let volatilityRegime = 1;

  for (let day = Date.UTC(2026, 11, 3); day <= Date.UTC(2026, 11, 18); day += 86_400_000) {
    const weekday = new Date(day).getUTCDay();
    if (weekday === 0 || weekday === 6) continue; // 周末休市，不造数据
    for (let minute = 0; minute < 1440; minute++) {
      const time = day + minute * 60_000;
      const hour = Math.floor(minute / 60);
      if (minute % 360 === 0) {
        // 每 6 小时换一次趋势倾向，形成一些可画的波段结构。
        driftPerMinute = (rng() - 0.5) * def.demo.volPerMinute * 0.42;
        volatilityRegime = 0.75 + rng() * 0.65;
      }
      if (rng() < 0.0015) volatilityRegime = Math.min(2.6, volatilityRegime * (1.25 + rng() * 0.6));

      const session = sessionFactor(hour) * volatilityRegime;
      const sigma = def.demo.volPerMinute * session;
      const shock = rng() < 0.0035 ? gaussian() * 2.4 : 0;
      const returnValue = driftPerMinute + sigma * (gaussian() + shock);

      const open = round(price);
      let close = round(open * Math.exp(returnValue));
      if (close <= 0) close = round(open * 0.999);
      const bodyHigh = Math.max(open, close);
      const bodyLow = Math.min(open, close);
      const wickScale = def.demo.wick * session;
      let high = round(bodyHigh + Math.abs(gaussian()) * wickScale * 0.75);
      let low = round(bodyLow - Math.abs(gaussian()) * wickScale * 0.75);
      if (high < bodyHigh) high = bodyHigh;
      if (low > bodyLow) low = bodyLow;
      if (low <= 0) low = round(Math.max(def.minTick, bodyLow * 0.5));
      const volume = Math.max(1, Math.round(def.demo.volumeBase * session * (0.45 + rng() * 1.25)));
      bars.push({ time, open, high, low, close, volume });
      price = close;
    }
  }
  return bars;
}

export function buildDemoDatasets(): StoredDataset[] {
  const now = Date.now();
  return INSTRUMENTS.map((def) => ({
    symbol: def.id,
    sourceIntervalSec: 60,
    bars: generateDemoBars(def),
    importedAt: now,
    fileName: '内置演示数据（模拟生成）',
    isDemo: true,
    digits: def.digits,
  }));
}
