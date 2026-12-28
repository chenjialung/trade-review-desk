/**
 * 实时看盘品种栏的小图标：
 * - 虚拟币（币安永续）：用币安交易所图标包（下载到 public/crypto-icons，与币安 App 一致、离线可用）；
 * - 外汇 / 贵金属 / 原油 / 指数 / 币安 TradFi：用 TradingView 原版 logoid。
 *
 * 图标 URL 的 logoid 直接查自 TradingView 官方品种搜索接口
 * `symbol-search.tradingview.com/symbol_search/?text=<SYMBOL>&hl=1&lang=en&domain=production`
 * 的 `logo.logoid` / `logoid` 字段，再拼上 `https://s3-symbol-logo.tradingview.com/<logoid>.svg`。
 * 例：XAUUSD → metal/gold、XAGUSD → metal/silver、XTIUSD → crude-oil、
 * NGAS → natural-gas、US500 → indices/s-and-p-500、EURUSD → country/EU、
 * BTCUSDT → crypto/XTVCBTC。
 *
 * 对目录里几万个 TV 品种也能按规则推导；没有对应 logoid 时返回 null，
 * 由界面显示一个按品种类别配色的字母徽章，不出现裂图。
 */

const TV_LOGO_BASE = 'https://s3-symbol-logo.tradingview.com/';
import { TV_STOCK_LOGOIDS } from './tv-stock-logoids';

/** 币安交易所图标包（本地已下载到 public/crypto-icons，与币安 App 一致，离线可用） */
const BINANCE_ICON_BASE = '/crypto-icons/';

/** 币安 USDⓈ-M 在交易永续里、图标包里也有的基础资产（小写） */
const BINANCE_LOCAL_ICONS: ReadonlySet<string> = new Set(
  ('1inch,aave,ach,ada,agld,algo,alice,alpine,ankr,ape,api3,apt,ar,ark,arpa,asr,astr,atom,auction,ava,avax,axs,' +
  'band,bat,bch,bel,bico,bnb,bnt,btc,c98,cake,celo,celr,cfx,chr,chz,ckb,comp,coti,crv,ctk,ctr,ctsi,cvc,cvx,' +
  'dash,dexe,dia,doge,dot,dusk,dydx,egld,enj,ens,etc,eth,ethw,fet,fida,fil,flow,flux,gala,gas,glm,gmt,grt,gtc,' +
  'hbar,hive,hot,icp,ilv,imx,inj,iost,iota,iotx,jasmy,joe,jst,kava,knc,ksm,ldo,link,lit,lpt,lsk,ltc,magic,mana,' +
  'mask,mina,mtl,near,neo,nmr,og,ogn,one,ong,ont,op,paxg,people,pha,polyx,powr,prom,pundix,qnt,qtum,rare,rif,' +
  'rlc,rose,rsr,rune,rvn,sand,santos,sfp,skl,sky,slp,snx,sol,spell,ssv,steem,stx,sun,super,sushi,t,theta,tlm,' +
  'trb,trx,twt,uma,uni,usdc,ustc,vet,vtho,waxp,woo,xlm,xmr,xrp,xtz,xvg,xvs,yfi,ygg,zec,zen,zil,zrx').split(','),
);

/** 从 TV 搜索接口实查得到的精确 logoid（相对 s3-symbol-logo.tradingview.com/，不含 .svg） */
const EXACT_LOGOIDS: Record<string, string> = {
  // 贵金属 / 大宗（TV 直接给 metal/* 与 crude-oil / natural-gas，不再借用代币标）
  XAUUSD: 'metal/gold',
  XAUUSDT: 'metal/gold',
  XAUTUSDT: 'crypto/XTVCXAUT',
  PAXGUSDT: 'crypto/XTVCPAXG',
  XAUT: 'crypto/XTVCXAUT',
  PAXG: 'crypto/XTVCPAXG',
  GOLD: 'metal/gold',
  XAU: 'metal/gold',
  XAGUSD: 'metal/silver',
  XAGUSDT: 'metal/silver',
  XAG: 'metal/silver',
  SILVER: 'metal/silver',
  XPTUSD: 'metal/platinum',
  XPDUSD: 'metal/palladium',
  XPT: 'metal/platinum',
  XPD: 'metal/palladium',
  COPPER: 'metal/copper',
  XTIUSD: 'crude-oil',
  USOIL: 'crude-oil',
  USOILUSDT: 'crude-oil',
  CL: 'crude-oil',
  XBRUSD: 'crude-oil',
  UKOIL: 'crude-oil',
  BZ: 'crude-oil',
  OIL: 'crude-oil',
  NGAS: 'natural-gas',
  NGASUSDT: 'natural-gas',
  // 指数（TV 真实 logoid）
  US500: 'indices/s-and-p-500',
  SPX: 'indices/s-and-p-500',
  US500USD: 'indices/s-and-p-500',
  US30: 'indices/dow-30',
  DJI: 'indices/dow-30',
  USTEC: 'indices/nasdaq-100',
  US100: 'indices/nasdaq-100',
  NAS100: 'indices/nasdaq-100',
  NDX: 'indices/nasdaq-100',
  GER40: 'indices/dax',
  DE40: 'indices/dax',
  DAX: 'indices/dax',
  UK100: 'indices/uk-100',
  FTSE: 'indices/uk-100',
  JP225: 'indices/nikkei-225',
  NI225: 'indices/nikkei-225',
  HK50: 'country/HK',
  HSI: 'country/HK',
  DXY: 'indices/u-s-dollar-index',
  USDX: 'indices/u-s-dollar-index',
  // 常见币安 TradFi 永续（TV 上对应标的）
  BTCUSD: 'crypto/XTVCBTC',
  ETHUSD: 'crypto/XTVCETH',
  SOLUSD: 'crypto/XTVCSOL',
  XRPUSD: 'crypto/XTVCXRP',
  DOGEUSD: 'crypto/XTVCDOGE',
  BNBUSD: 'crypto/XTVCBNB',
};

/** 已知 TV 加密货币 logoid 基础资产集合（未收录的币种不生成可能 403 的 URL） */
const KNOWN_CRYPTO = new Set([
  'BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC', 'DOT', 'TRX',
  'SUI', 'BCH', 'PAXG', 'XAUT', 'USDT', 'USDC', 'WBTC', 'WETH',
  'TON', 'ATOM', 'NEAR', 'APT', 'ARB', 'OP', 'INJ', 'FIL', 'ICP', 'ETC', 'UNI', 'AAVE',
  'PEPE', 'SHIB', 'WIF', 'BONK', 'FLOKI', 'RUNE', 'ALGO', 'XLM', 'XMR', 'ZEC', 'HBAR',
  'VET', 'IMX', 'GRT', 'SAND', 'MANA', 'AXS', 'GALA', 'FLOW', 'EGLD', 'THETA', 'FTM',
  'CRV', 'MKR', 'SNX', 'LDO', 'STX', 'KAS', 'TIA', 'SEI', 'TAO', 'RNDR', 'FET', 'WLD',
  'JUP', 'PYTH', 'ONDO', 'ENA', 'POPCAT', 'MOG', 'ORDI', 'BLUR', 'PENDLE',
]);

/** 已知 TV 货币国旗 logoid（TV 外汇用 country/<基础货币>.svg，不是 currency/*） */
const KNOWN_COUNTRY_CCY: Record<string, string> = {
  EUR: 'country/EU', USD: 'country/US', GBP: 'country/GB', JPY: 'country/JP',
  AUD: 'country/AU', CAD: 'country/CA', CHF: 'country/CH', NZD: 'country/NZ',
  CNH: 'country/CN', CNY: 'country/CN', HKD: 'country/HK', SGD: 'country/SG',
  SEK: 'country/SE', NOK: 'country/NO', DKK: 'country/DK', PLN: 'country/PL',
  TRY: 'country/TR', ZAR: 'country/ZA', MXN: 'country/MX', BRL: 'country/BR',
  INR: 'country/IN', KRW: 'country/KR', TWD: 'country/TW', THB: 'country/TH',
  MYR: 'country/MY', IDR: 'country/ID', PHP: 'country/PH', RUB: 'country/RU',
  ILS: 'country/IL', AED: 'country/AE', SAR: 'country/SA', CZK: 'country/CZ',
  HUF: 'country/HU',
};

const KNOWN_INDICES: Record<string, string> = {
  US500: 'indices/s-and-p-500',
  SPX: 'indices/s-and-p-500',
  US30: 'indices/dow-30',
  DJI: 'indices/dow-30',
  USTEC: 'indices/nasdaq-100',
  US100: 'indices/nasdaq-100',
  NAS100: 'indices/nasdaq-100',
  NDX: 'indices/nasdaq-100',
  GER40: 'indices/dax',
  DE40: 'indices/dax',
  DAX: 'indices/dax',
  UK100: 'indices/uk-100',
  FTSE: 'indices/uk-100',
  JP225: 'indices/nikkei-225',
  NI225: 'indices/nikkei-225',
  HK50: 'country/HK',
  HSI: 'country/HK',
  DXY: 'indices/u-s-dollar-index',
  USDX: 'indices/u-s-dollar-index',
};

/** 特殊字母徽章（没有可用图标时显示，仍像 TV 的圆形小标识） */
export interface SymbolBadge {
  /** 图标 URL；没有对应 TV 图标时为 null */
  url: string | null;
  /** 兜底徽章文字 */
  letter: string;
  /** 兜底徽章配色，按品种类别区分 */
  tint: 'gold' | 'silver' | 'oil' | 'fx' | 'index' | 'crypto';
}

function tintFor(code: string, group: string): SymbolBadge['tint'] {
  if (/^(XAU|GOLD|PAXG|XAUT)/.test(code)) return 'gold';
  if (/^(XAG|SILVER)/.test(code)) return 'silver';
  if (/^(XTI|USOIL|XBR|UKOIL|CL|BZ|NGAS|OIL)/.test(code)) return 'oil';
  if (group === 'index') return 'index';
  if (group === 'crypto' || group === 'mt5crypto') return 'crypto';
  return 'fx';
}

function badgeLetter(code: string): string {
  const clean = code.replace(/^(XTVC|MT5|BINANCE:)/i, '').toUpperCase();
  return clean.slice(0, 1) || '?';
}

/**
 * 取品种的 TradingView 原版小图标。
 * @param code 品种代码，如 XAUUSD / EURUSD / BTCUSDT / US500
 * @param group 分组（fx / commodity / index / mt5crypto / tradfi / crypto）
 */
export function symbolBadgeFor(code: string, group = ''): SymbolBadge {
  const upper = String(code || '').toUpperCase();
  const base = String(upper || '').replace(/[^A-Z0-9]/g, '');
  const tint = tintFor(base, group);
  const letter = badgeLetter(base);
  // 虚拟币（币安永续）：优先用币安交易所图标包里的本地 SVG，和币安 App 一致、离线也能显示
  const binanceLocal = (asset: string): string | null => {
    const low = asset.toLowerCase();
    return BINANCE_LOCAL_ICONS.has(low) ? `${BINANCE_ICON_BASE}${low}.svg` : null;
  };
  if (group === 'crypto' || group === 'mt5crypto') {
    const local = binanceLocal(base);
    if (local) return { url: local, letter, tint: 'crypto' };
    const match = base.match(/^(.+?)(USDT|USDC|FDUSD|TUSD|BUSD)$/);
    if (match) {
      const localBase = binanceLocal(match[1]);
      if (localBase) return { url: localBase, letter, tint: 'crypto' };
    }
  }

  const exact = EXACT_LOGOIDS[base];
  if (exact) return { url: TV_LOGO_BASE + exact + '.svg', letter, tint };

  // 币安 TradFi 股票 / ETF：TV 官方 symbol-search 返回的根目录 logo.logoid（如 nvidia / apple / proshares）
  if (group === 'tradfi') {
    const stockLogoid = TV_STOCK_LOGOIDS[base.replace(/USDT$/, '')];
    if (stockLogoid) return { url: TV_LOGO_BASE + stockLogoid + '.svg', letter, tint: 'index' };
  }

  // 币安 / MT5 加密：<BASE>USDT / <BASE>USD / <BASE>USDC / <BASE>BTC 等，取基础资产
  const cryptoMatch = base.match(/^(.+?)(USDT|USDC|FDUSD|TUSD|BUSD|USD|BTC|ETH|EUR)$/);
  if (cryptoMatch && (group === 'crypto' || group === 'tradfi' || group === 'mt5crypto' || KNOWN_CRYPTO.has(cryptoMatch[1]))) {
    const asset = cryptoMatch[1];
    if (group === 'crypto' || group === 'mt5crypto') {
      const local = binanceLocal(asset);
      if (local) return { url: local, letter, tint: 'crypto' };
    }
    if (KNOWN_CRYPTO.has(asset)) return { url: `${TV_LOGO_BASE}crypto/XTVC${asset}.svg`, letter, tint: 'crypto' };
  }
  // 纯币种代码，如 BTC / ETH / SOL
  if (KNOWN_CRYPTO.has(base)) {
    const local = group === 'crypto' || group === 'mt5crypto' ? binanceLocal(base) : null;
    return { url: local || `${TV_LOGO_BASE}crypto/XTVC${base}.svg`, letter, tint: 'crypto' };
  }

  // 外汇直盘/交叉盘：只交易有美元的品种，美元那侧一律不显示，图标放「另一个币种」的国旗。
  // EURUSD → EU、USDJPY → JP、USDCHF → CH；交叉盘没有美元时仍按基础货币取。
  if (base.length === 6 && KNOWN_COUNTRY_CCY[base.slice(0, 3)] && KNOWN_COUNTRY_CCY[base.slice(3)]) {
    const first = base.slice(0, 3);
    const second = base.slice(3);
    const other = first === 'USD' ? second : second === 'USD' ? first : first;
    return { url: `${TV_LOGO_BASE}${KNOWN_COUNTRY_CCY[other]}.svg`, letter, tint: 'fx' };
  }
  if (KNOWN_COUNTRY_CCY[base]) return { url: `${TV_LOGO_BASE}${KNOWN_COUNTRY_CCY[base]}.svg`, letter, tint: 'fx' };

  // 指数代码规则映射（含 MT5 常见后缀）
  for (const [prefix, logoid] of Object.entries(KNOWN_INDICES)) {
    if (base === prefix || base.startsWith(prefix)) {
      return { url: TV_LOGO_BASE + logoid + '.svg', letter, tint: 'index' };
    }
  }
  return { url: null, letter, tint };
}
