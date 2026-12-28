/**
 * 实时看盘「全部品种」的白名单与分类规则（纯函数，无 DOM 依赖）。
 *
 * 2026-12-21 晚按用户要求精简：
 * - MT5 目录只保留：
 *   1) 和美元有关的外汇（代码含 USD，包括 EURUSD/USDJPY 等主要直盘与 USDCNH 等美元交叉盘）；
 *   2) 指数只要 US500；
 *   3) 大宗只要黄金 XAUUSD、白银 XAGUSD、原油（WTI XTIUSD、布伦特 XBRUSD）。
 *   其它 MT5 品种（欧元/英镑/其他交叉盘、其他指数、铂金/钯金/天然气/农产品/期货 CFD、加密 CFD）一律不要。
 * - 币安目录只分两类：
 *   1) 虚拟币（普通加密永续，不再按主流币/公链/DeFi/Meme/AI 等主题细分）；
 *   2) 传统品种（币安 TradFi 永续：股票、ETF、指数类、贵金属、能源金属等，全部保留）。
 *   虚拟币只要 24 小时成交额（USDT 计价）低于 50,000,000 的就不收录；传统品种不受此门槛限制。
 *
 * 目录过滤在后端 live_worker.py 已做一遍（从源头不返回被剔除的品种）；
 * 这里保留同样的规则用于前端兜底（例如后端 worker 刚更新时旧进程仍可能短暂返回旧目录）。
 */

export type LiveSymbolSource = 'mt5' | 'binance';
export type LiveSymbolGroup = 'fx' | 'commodity' | 'index' | 'mt5crypto' | 'tradfi' | 'crypto';

export interface ClassifiableLiveSymbol {
  source: LiveSymbolSource;
  symbol: string;
  group: LiveSymbolGroup;
}

export interface FilterableLiveSymbol extends ClassifiableLiveSymbol {
  quoteVolume?: number | null;
}

export interface LiveCategoryDef {
  key: string;
  label: string;
}

/** 币安加密永续的最低 24h 成交额（USDT 计价）。与后端 live_worker.py 的 BINANCE_CRYPTO_MIN_QUOTE_VOLUME 保持一致。 */
export const BINANCE_CRYPTO_MIN_QUOTE_VOLUME = 50_000_000;

/** MT5 大宗里只保留的三个品种组：黄金、白银（金/银）和原油（WTI / 布伦特）。 */
export const MT5_ALLOWED_COMMODITIES: ReadonlySet<string> = new Set(['XAUUSD', 'XAGUSD', 'XTIUSD', 'XBRUSD']);
/** MT5 指数只保留 US500。 */
export const MT5_ALLOWED_INDICES: ReadonlySet<string> = new Set(['US500']);

/** 「全部品种」的展示顺序（从上到下）。当前正常数据下前 6 个分类有品种，`other` 仅作未知兜底。 */
export const LIVE_CATEGORIES: readonly LiveCategoryDef[] = [
  { key: 'fx:usd', label: '外汇 · 美元相关' },
  { key: 'cmd:metal', label: '贵金属 · MT5' },
  { key: 'cmd:oil', label: '原油 · MT5' },
  { key: 'idx:us', label: '指数 · MT5' },
  { key: 'bc:crypto', label: '虚拟币 · 币安永续' },
  { key: 'bt:tradfi', label: '传统品种 · 币安 TradFi' },
  { key: 'other', label: '其他' },
];

const LABELS: Record<string, string> = Object.fromEntries(LIVE_CATEGORIES.map((item) => [item.key, item.label]));

/** 分类键 → 中文显示名；未知键回退到「其他」。 */
export function liveCategoryLabel(key: string): string {
  return LABELS[key] ?? '其他';
}

/** 该品种是否允许出现在实时看盘目录里。规则与后端 live_worker.py 的白名单一致。 */
export function isLiveSymbolAllowed(meta: FilterableLiveSymbol): boolean {
  const symbol = String(meta.symbol || '').toUpperCase();
  if (meta.source === 'mt5') {
    if (meta.group === 'fx') return symbol.includes('USD');
    if (meta.group === 'commodity') return MT5_ALLOWED_COMMODITIES.has(symbol);
    if (meta.group === 'index') return MT5_ALLOWED_INDICES.has(symbol);
    return false;
  }
  if (meta.source === 'binance') {
    if (meta.group === 'tradfi') return true;
    if (meta.group === 'crypto') {
      const volume = meta.quoteVolume;
      // 后端已按 50M 过滤；这里再兜底一次。成交量未知（null/undefined，ticker 拉取失败时的兜底目录）不误杀。
      if (volume == null) return true;
      return Number.isFinite(volume) && volume >= BINANCE_CRYPTO_MIN_QUOTE_VOLUME;
    }
  }
  return false;
}

/** 给一个允许出现在目录里的品种算出分类键（返回值在 LIVE_CATEGORIES 里）。 */
export function classifyLiveSymbol(meta: ClassifiableLiveSymbol): string {
  const symbol = String(meta.symbol || '').toUpperCase();
  if (meta.source === 'binance') return meta.group === 'tradfi' ? 'bt:tradfi' : 'bc:crypto';
  if (meta.source === 'mt5') {
    if (meta.group === 'fx') return 'fx:usd';
    if (meta.group === 'commodity') return symbol === 'XTIUSD' || symbol === 'XBRUSD' ? 'cmd:oil' : 'cmd:metal';
    if (meta.group === 'index') return 'idx:us';
  }
  return 'other';
}
