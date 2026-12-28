import type {
  BarsRequest,
  BarsSubscription,
  DataFeed,
  FeedSubscriber,
  OHLCBar,
  SymbolInfo,
  TimeFrame,
} from '@tradecanvas/chart';
import {
  INSTRUMENT_MAP,
  TIMEFRAMES,
  isInstrumentId,
  isTimeframeId,
  type InstrumentId,
} from './config';
import { aggregateBars, lowerBoundByTime } from './resample';
import type { StoredDataset } from './store';

/**
 * 本地历史数据源：把 IndexedDB 里的 1 分钟源数据按需聚合后提供给 TradeCanvas。
 * 没有实时推送；subscribeBars 返回空订阅清理函数即可。
 */
export class LocalHistoryFeed implements DataFeed {
  readonly name = 'local-history';
  readonly supportedTimeframes: readonly TimeFrame[] = TIMEFRAMES.map((item) => item.id as TimeFrame);

  private cache = new Map<string, OHLCBar[]>();

  constructor(private readonly getDataset: (symbol: InstrumentId) => StoredDataset | undefined) {}

  /** 数据集变化（导入、MT5 更新、删除）后清掉聚合缓存。 */
  invalidate(symbol?: InstrumentId): void {
    if (!symbol) {
      this.cache.clear();
      return;
    }
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${symbol}:`)) this.cache.delete(key);
    }
  }

  getAggregated(symbol: InstrumentId, timeframe: string): OHLCBar[] {
    if (!isTimeframeId(timeframe)) return [];
    const dataset = this.getDataset(symbol);
    if (!dataset || dataset.bars.length === 0) return [];
    const timeframeDef = TIMEFRAMES.find((item) => item.id === timeframe);
    if (!timeframeDef) return [];
    // 源周期大于目标周期，或不能整除时，不生成图表。
    if (timeframeDef.seconds < dataset.sourceIntervalSec) return [];
    if (timeframeDef.seconds % dataset.sourceIntervalSec !== 0) return [];

    const key = `${symbol}:${timeframe}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    const result = timeframeDef.seconds === dataset.sourceIntervalSec
      ? dataset.bars.slice()
      : aggregateBars(dataset.bars, timeframeDef.seconds);
    this.cache.set(key, result);
    return result;
  }

  async getBars(request: BarsRequest): Promise<OHLCBar[]> {
    if (!isInstrumentId(request.symbol)) return [];
    const timeframe = String(request.timeframe);
    const all = this.getAggregated(request.symbol, timeframe);
    if (all.length === 0) return [];
    const countBack = Math.max(1, Math.floor(request.countBack || 500));

    if (request.before != null) {
      const end = lowerBoundByTime(all, request.before);
      if (end <= 0) return [];
      const start = Math.max(0, end - countBack);
      return all.slice(start, end);
    }
    const start = Math.max(0, all.length - countBack);
    return all.slice(start);
  }

  subscribeBars(_request: BarsSubscription, _subscriber: FeedSubscriber): () => void {
    return () => undefined;
  }

  async resolveSymbol(symbol: string): Promise<SymbolInfo | null> {
    if (!isInstrumentId(symbol)) return null;
    const def = INSTRUMENT_MAP[symbol];
    const dataset = this.getDataset(symbol);
    const digits = dataset?.digits ?? def.digits;
    const precision = dataset ? Math.max(def.pricePrecision, digits) : def.pricePrecision;
    return {
      symbol,
      description: def.subtitle,
      exchange: def.exchange,
      type: def.type,
      pricePrecision: precision,
      minTick: digits >= def.digits ? 10 ** -digits : def.minTick,
      timeZone: 'Asia/Shanghai',
      currency: 'USD',
    };
  }
}
