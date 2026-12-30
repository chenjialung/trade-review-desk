/**
 * 交易时段标记（东京盘 / 伦敦盘 / 美盘）
 *
 * 用 TradeCanvas 的「自定义指标」实现：它画的东西不是用户的画线——
 * 选不中、拖不动、不会存进布局，只随指标开关显示/隐藏，也不会挡住鼠标。
 * 只画可见区间里的时段边界，所以放大到一年也不会卡。
 */
import { barIndexToX, wallToUtc, type IndicatorPlugin } from '@tradecanvas/chart';

export const SESSION_INDICATOR_ID = 'sessionMarks';

interface SessionDef {
  id: string;
  name: string;
  /** 交易所所在时区（夏令时自动跟随） */
  zone: string;
  /** 当地开盘时间（小时，24 小时制） */
  startHour: number;
  /** 当地收盘时间（小时，24 小时制） */
  endHour: number;
  color: string;
}

/**
 * 各盘的当地时间。改这里就能调整时段定义：
 * 东京盘 09:00–18:00（东京时间，无夏令时）
 * 伦敦盘 08:00–17:00（伦敦时间）
 * 美盘   09:30–16:00（纽约时间，美股常规交易时段；自动跟随夏令时）
 * 图表上显示的是换算成北京时间后的开盘时刻：
 * 美盘冬令时 22:30–次日 05:00，夏令时 21:30–次日 04:00。
 */
export const SESSIONS: readonly SessionDef[] = [
  { id: 'tokyo', name: '东京盘', zone: 'Asia/Tokyo', startHour: 9, endHour: 18, color: '#5aa9ff' },
  { id: 'london', name: '伦敦盘', zone: 'Europe/London', startHour: 8, endHour: 17, color: '#f0b90b' },
  { id: 'newyork', name: '美盘', zone: 'America/New_York', startHour: 9.5, endHour: 16, color: '#ff6b6b' },
];

interface Boundary {
  time: number;
  session: SessionDef;
  /** true = 收盘线（画得更淡、不带文字） */
  isEnd: boolean;
}

const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
const BEIJING_OFFSET_MS = 8 * HOUR_MS;

/** 某个时区里，某一瞬间的「当地零点」写成的墙钟毫秒（当作 UTC 来看） */
function localMidnightWall(ms: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return Date.UTC(get('year'), get('month') - 1, get('day'));
}

/** 缓存：每个时区每一天的开/收盘瞬间 */
const spanCache = new Map<string, { start: number; end: number }>();

function sessionSpan(session: SessionDef, dayWall: number): { start: number; end: number } {
  const key = `${session.id}:${dayWall}`;
  const hit = spanCache.get(key);
  if (hit) return hit;
  const span = {
    start: wallToUtc(dayWall + session.startHour * HOUR_MS, session.zone),
    end: wallToUtc(dayWall + session.endHour * HOUR_MS, session.zone),
  };
  if (spanCache.size > 4000) spanCache.clear();
  spanCache.set(key, span);
  return span;
}

/** [fromMs, toMs] 之间的所有时段边界，按时间排序 */
function boundariesBetween(fromMs: number, toMs: number): Boundary[] {
  const out: Boundary[] = [];
  for (const session of SESSIONS) {
    let dayWall = localMidnightWall(fromMs - 2 * DAY_MS, session.zone);
    const limit = toMs + 2 * DAY_MS;
    while (dayWall <= limit) {
      const span = sessionSpan(session, dayWall);
      if (span.start >= fromMs && span.start <= toMs) out.push({ time: span.start, session, isEnd: false });
      if (span.end >= fromMs && span.end <= toMs) out.push({ time: span.end, session, isEnd: true });
      dayWall += DAY_MS;
    }
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

/** 第一个时间 >= t 的下标；没有则 -1 */
function indexAtOrAfter(bars: ReadonlyArray<{ time: number }>, t: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid]!.time >= t) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

function withAlpha(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function beijingClock(ms: number): string {
  const d = new Date(ms + BEIJING_OFFSET_MS);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

interface RectLike { x: number; y: number; width: number; height: number }

function overlaps(a: RectLike, b: RectLike): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function isLightColor(color: string | undefined): boolean {
  if (!color) return false;
  const clean = color.trim();
  let r = 0;
  let g = 0;
  let b = 0;
  if (clean.startsWith('#')) {
    const hex = clean.slice(1);
    if (hex.length >= 6) {
      r = parseInt(hex.slice(0, 2), 16);
      g = parseInt(hex.slice(2, 4), 16);
      b = parseInt(hex.slice(4, 6), 16);
    } else if (hex.length >= 3) {
      r = parseInt(hex[0]! + hex[0]!, 16);
      g = parseInt(hex[1]! + hex[1]!, 16);
      b = parseInt(hex[2]! + hex[2]!, 16);
    }
  } else {
    const m = clean.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
    if (m) {
      r = Number(m[1]);
      g = Number(m[2]);
      b = Number(m[3]);
    }
  }
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return false;
  return 0.299 * r + 0.587 * g + 0.114 * b > 150;
}

export function createSessionIndicatorPlugin(): IndicatorPlugin {
  // 白色主题下用更深的蓝 / 棕 / 红，保证在浅色背景上看得清
  const lightColors: Record<string, string> = { tokyo: '#2563eb', london: '#b45309', newyork: '#dc2626' };

  const plugin: IndicatorPlugin = {
    descriptor: {
      id: SESSION_INDICATOR_ID,
      name: '交易时段标记',
      shortName: '时段',
      placement: 'overlay',
      defaultConfig: {},
      category: 'other',
      defaultStyle: { colors: SESSIONS.map((s) => s.color), lineWidths: [1], opacity: 1 },
    },

    calculate(data) {
      // 指标本身没有数值要画；把 K 线时间留给 render 用
      return { values: new Map(), meta: { bars: data } };
    },

    render(ctx, output, viewport, _style, context) {
      const bars = (output.meta?.bars as { time: number }[] | undefined) ?? viewport.data;
      if (!bars || bars.length === 0) return;
      const rect = viewport.chartRect;
      if (rect.width <= 0 || rect.height <= 0) return;

      const from = Math.max(0, Math.floor(viewport.visibleRange.from));
      const to = Math.min(bars.length - 1, Math.ceil(viewport.visibleRange.to));
      if (to <= from) return;
      // 日线（或更长）不画盘中时段线：一根 K 线就是一天，画出来只会满屏重复标签
      const avgStep = (bars[to]!.time - bars[from]!.time) / (to - from);
      if (Number.isFinite(avgStep) && avgStep >= 12 * HOUR_MS) return;

      const firstTime = bars[from]!.time;
      const lastTime = bars[to]!.time;
      const boundaries = boundariesBetween(firstTime - DAY_MS, lastTime + DAY_MS);
      if (boundaries.length === 0) return;

      const keepOut = context?.keepOut ?? [];
      const fontFamily = '"Segoe UI", "Microsoft YaHei", system-ui, sans-serif';
      const lightBg = isLightColor(context?.theme?.background);

      ctx.save();
      ctx.beginPath();
      ctx.rect(rect.x, rect.y, rect.width, rect.height);
      ctx.clip();

      let lastLineX = Number.NEGATIVE_INFINITY;
      let lastLabelRight = Number.NEGATIVE_INFINITY;

      for (const b of boundaries) {
        const index = indexAtOrAfter(bars, b.time);
        if (index < 0) continue;
        const x = barIndexToX(index, viewport);
        if (!Number.isFinite(x) || x < rect.x - 1 || x > rect.x + rect.width + 1) continue;
        if (Math.abs(x - lastLineX) < 1.5) continue;
        lastLineX = x;

        const px = Math.round(x) + 0.5;
        const sessionColor = lightBg ? (lightColors[b.session.id] ?? b.session.color) : b.session.color;
        ctx.setLineDash(b.isEnd ? [2, 4] : [4, 4]);
        ctx.lineWidth = 1;
        ctx.strokeStyle = withAlpha(sessionColor, b.isEnd ? (lightBg ? 0.18 : 0.16) : (lightBg ? 0.5 : 0.38));
        ctx.beginPath();
        ctx.moveTo(px, rect.y);
        ctx.lineTo(px, rect.y + rect.height);
        ctx.stroke();

        if (b.isEnd) continue;

        // 开盘线右侧写「盘名 + 北京时间」，太挤就只留线不写字
        const label = `${b.session.name} ${beijingClock(b.time)}`;
        ctx.setLineDash([]);
        ctx.font = `600 11px ${fontFamily}`;
        const textWidth = ctx.measureText(label).width;
        const textX = px + 4;
        if (textX < lastLabelRight + 8) continue;
        const candidates = [rect.y + 18, rect.y + 36];
        let placed: RectLike | null = null;
        for (const y of candidates) {
          const box: RectLike = { x: textX, y: y - 12, width: textWidth, height: 15 };
          if (keepOut.some((k) => overlaps(box, k))) continue;
          placed = box;
          break;
        }
        if (!placed) continue;
        ctx.fillStyle = withAlpha(sessionColor, lightBg ? 0.95 : 0.85);
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(label, textX, placed.y + 12);
        lastLabelRight = textX + textWidth;
      }

      ctx.restore();
    },
  };
  return plugin;
}
