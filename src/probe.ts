import { ManualFeed } from '@tradecanvas/chart';
import type { OHLCBar } from '@tradecanvas/chart';
import { ChartWidget } from '@tradecanvas/chart/widget';
import { registerWidgetLocales } from '@tradecanvas/chart/widget/locales';

registerWidgetLocales();

function makeBars(n: number): OHLCBar[] {
  const out: OHLCBar[] = [];
  let price = 2650;
  let t = Date.UTC(2026, 11, 1, 0, 0, 0);
  let seed = 42;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  for (let i = 0; i < n; i++) {
    const drift = (rnd() - 0.48) * 1.8;
    const open = price;
    const close = Math.max(1, open + drift);
    const high = Math.max(open, close) + rnd() * 0.9;
    const low = Math.min(open, close) - rnd() * 0.9;
    out.push({ time: t, open, high, low, close, volume: Math.round(100 + rnd() * 900) });
    price = close;
    t += 5 * 60_000;
    if (new Date(t).getUTCDay() === 6) t += 2 * 86400_000;
  }
  return out;
}

const manual = new ManualFeed();
manual.setBars('XAUUSD', '5m', makeBars(1500));
manual.setBars('EURUSD', '5m', makeBars(800));
const host = document.getElementById('probe-host')!;
const widget = new ChartWidget(host, {
  symbol: 'XAUUSD',
  timeframe: '5m',
  locale: 'zh',
  theme: 'dark',
  symbols: ['XAUUSD', 'WTI', 'EURUSD', 'USDJPY'],
  timeframes: ['5m', '15m', '30m', '1h', '4h', '1d'],
  feed: manual,
  persistLayouts: { keyPrefix: 'probe-layout:', debounceMs: 300 },
  features: {
    toolbar: false,
    statusBar: false,
    symbolInfo: false,
    navigation: false,
    alerts: false,
    objectTree: false,
    layouts: false,
    compare: false,
    dragDropImport: false,
    intervalTyping: false,
    symbolTyping: false,
    hotkeySheet: false,
    replay: true,
    sidebar: true,
  },
  chartOptions: { timeZone: 'UTC' },
  onReady: (chart) => {
    chart.addIndicator('ema', { period: 20 });
    chart.setDrawingStyle({ color: '#f5c542', lineWidth: 2 });
    (window as any).__probe = { widget, chart };
  },
});

(window as any).__probeWidget = widget;
