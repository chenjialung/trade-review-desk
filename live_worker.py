#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""只读实时行情 worker（由 server.mjs 的 live_service.mjs 按需启动）。

一个进程只负责一个数据源：
    python live_worker.py --source mt5
    python live_worker.py --source binance

通过 stdin/stdout 的 JSON 行协议通信，不监听端口、不写数据库、不提供任何下单/改单/平仓能力。
MT5 只做 symbols_get / symbol_select / symbol_info_tick / copy_rates_from_pos；
币安只访问公开的 fapi 行情接口（ticker、K 线），不需要 API Key。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import threading
import time
import urllib.parse
from concurrent.futures import Future, ThreadPoolExecutor, wait as futures_wait
from typing import Any

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stdin.reconfigure(encoding="utf-8")
except Exception:
    pass

SYMBOL_RE = re.compile(r"^[A-Za-z0-9._#/-]{1,40}$")

MT5_TIMEFRAMES: dict[str, Any] | None = None
BINANCE_INTERVALS = {
    "1m": "1m", "3m": "3m", "5m": "5m", "15m": "15m", "30m": "30m",
    "1H": "1h", "2H": "2h", "4H": "4h", "6H": "6h", "8H": "8h", "12H": "12h",
    "1D": "1d", "3D": "3d", "1W": "1w", "1M": "1M",
    "1h": "1h", "2h": "2h", "4h": "4h", "6h": "6h", "8h": "8h", "12h": "12h",
    "1d": "1d", "3d": "3d", "1w": "1w",
}
MT5_TF_SECONDS = {
    "1m": 60, "5m": 300, "15m": 900, "30m": 1800,
    "1H": 3600, "2H": 7200, "4H": 14400, "6H": 21600, "8H": 28800, "12H": 43200,
    "1D": 86400, "1W": 604800, "1M": 2592000,
    "1h": 3600, "2h": 7200, "4h": 14400, "6h": 21600, "8h": 28800, "12h": 43200,
    "1d": 86400, "1w": 604800,
}
OFFSET_REFRESH_SECONDS = 15.0

# 主流外汇/贵金属排前面，其余按名称排后面，方便自选与搜索。
MT5_PRIORITY = [
    "EURUSD", "USDJPY", "GBPUSD", "AUDUSD", "USDCAD", "USDCHF", "NZDUSD",
    "EURGBP", "EURJPY", "GBPJPY", "AUDJPY", "CADJPY", "CHFJPY", "NZDJPY",
    "EURAUD", "EURCAD", "EURCHF", "EURNZD", "GBPAUD", "GBPCAD", "GBPCHF", "GBPNZD",
    "AUDCAD", "AUDCHF", "AUDNZD", "CADCHF", "CADNZD", "CHFNZD",
    "XAUUSD", "XAGUSD", "XPTUSD", "XPDUSD", "USOIL", "UKOIL", "XTIUSD", "XBRUSD", "NGAS",
    "US500", "US30", "USTEC", "US100", "NAS100", "GER40", "UK100", "JP225", "HK50",
]

# 币安 USDⓈ-M 里除了普通永续（PERPETUAL），还有一类 TRADIFI_PERPETUAL：
# 黄金 XAUUSDT、白银 XAGUSDT、铂金/钯金、原油 CLUSDT/BZUSDT、铜、以及股票/ETF 永续。
# 它们同样走 fapi 接口；之前目录只收 PERPETUAL，导致在实时看盘里根本搜不到 XAUUSDT。
BINANCE_ALWAYS = {
    "XAUUSDT": -9, "XAGUSDT": -8, "XPTUSDT": -7, "XPDUSDT": -6,
    "PAXGUSDT": -5, "XAUTUSDT": -4, "CLUSDT": -3, "BZUSDT": -2, "COPPERUSDT": -1,
}
BINANCE_TRADFI_EXTRA_MAX = 80  # 贵金属/能源之外，按成交额最多再收 80 个 TradFi（股票/ETF 等）

# ── 实时看盘目录白名单（2026-12-21 晚按用户要求精简）────────────────────────────
# MT5：外汇只留和美元有关的货币对；指数只要 US500；大宗只要黄金、白银、原油（WTI XTIUSD / 布伦特 XBRUSD）。
# 其余 MT5 品种（欧元/英镑/其它交叉盘、其它指数、铂金/钯金/天然气/农产品/期货 CFD、加密 CFD 等）一律不进目录。
MT5_ALLOWED_COMMODITIES = {"XAUUSD", "XAGUSD", "XTIUSD", "XBRUSD"}
MT5_ALLOWED_INDICES = {"US500"}

# 币安：加密永续（PERPETUAL）只保留 24h 成交额 >= 50,000,000 USDT 的币种；
# TradFi 永续（股票/ETF/贵金属/能源金属等）不受这个门槛限制，全部保留。
BINANCE_CRYPTO_MIN_QUOTE_VOLUME = 50_000_000.0

# ── 币安品种的「涨幅」：与 MT5 同口径，相对昨日收盘价的当日涨跌 ────────────────────
# 以前涨幅直接取币安 /fapi/v1/ticker/24hr 的 priceChangePercent —— 那是滚动 24 小时涨跌幅
# （基准是 24 小时前那一刻），和 MT5 的「相对昨收」经常差好几个百分点，看着很割裂。
# 现在：涨幅% = (最新价 − 昨收参考价) / 昨收参考价 × 100，四舍五入保留两位；
# 昨收参考价 = 券商交易日界（券商当地零点）之前最后一根 1 小时 K 线的收盘价。
# 交易日界与 MT5 的券商时区一致（mt5_bridge.eu_dst_offset_at 规则）：
#   冬令时 UTC+2 → 北京时间 06:00 换日；夏令时 UTC+3 → 北京时间 05:00 换日。
# 24 小时成交额、成交量、按成交额排序仍用 24hr ticker，不受影响。
BINANCE_DAY_OFFSET_ENV = "BINANCE_DAY_OFFSET_HOURS"
BINANCE_DAY_REF_RETRY_SECONDS = 30.0   # 某个品种补拉失败后的冷却时间，过后自动重试
BINANCE_DAY_REF_WORKERS = 10           # 补拉昨收的线程池大小（只拉轻量 1h K 线，权重低）
BINANCE_DAY_REF_WAIT_CATALOG = 24.0    # catalog 首次补齐最多等这么久（Node 侧 catalog 超时 30 秒）
BINANCE_DAY_REF_WAIT_QUOTES = 1.2      # quotes 只等一小会儿，慢的留后台下次轮询自动用上
BINANCE_DAY_REF_KLINE_LIMIT = 30       # 先拉最近 30 根 1h（覆盖 30 小时，权重 1，最省）
BINANCE_DAY_REF_KLINE_LIMIT_EXTENDED = 168  # 30 小时内找不到界前 K 线（休市/刚开盘）再回看 7 天
BINANCE_DAY_REF_CACHE = str(os.environ.get("BINANCE_DAY_REF_CACHE", "1")).strip().lower() not in ("0", "false", "no", "off", "")


def binance_day_ref_cache_path() -> str:
    """昨收参考价的落盘缓存：userdata/live-binance-day-ref.json（只存当天，隔天自动作废）。"""
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "userdata", "live-binance-day-ref.json")


def _last_sunday(year: int, month: int) -> dt.datetime:
    d = dt.datetime(year, month, 28)
    while (d + dt.timedelta(days=1)).month == month:
        d += dt.timedelta(days=1)
    while d.weekday() != 6:
        d -= dt.timedelta(days=1)
    return d


def _eu_dst_offset_at(local_naive: dt.datetime) -> int:
    """欧洲夏令时规则（与 mt5_bridge.eu_dst_offset_at 相同）：夏令时 +3，其余 +2。"""
    year = local_naive.year
    start = _last_sunday(year, 3).replace(hour=1)
    end = _last_sunday(year, 10).replace(hour=1)
    return 3 if start <= local_naive < end else 2


def broker_day_offset_hours(now: float | None = None) -> int:
    """券商服务器时区相对 UTC 的偏移小时数：冬令时 +2，夏令时 +3（不初始化 MT5）。

    可用环境变量 BINANCE_DAY_OFFSET_HOURS（0–14 的整数）覆盖，便于测试或换了券商。
    """
    override = str(os.environ.get(BINANCE_DAY_OFFSET_ENV, "") or "").strip()
    if override:
        try:
            hours = int(override)
            if 0 <= hours <= 14:
                return hours
        except Exception:
            pass
    ts = time.time() if now is None else float(now)
    utc_naive = dt.datetime.fromtimestamp(ts, dt.timezone.utc).replace(tzinfo=None)
    try:
        import mt5_bridge as bridge  # 只复用 DST 规则，不连接 MT5
        return int(bridge.eu_dst_offset_at(utc_naive))
    except Exception:
        return _eu_dst_offset_at(utc_naive)


def broker_day_start_ms(now: float, offset_hours: int | None = None) -> int:
    """券商当地零点（交易日界）对应的 UTC 毫秒时间戳。"""
    offset = broker_day_offset_hours(now) if offset_hours is None else int(offset_hours)
    local = int(now) + offset * 3600
    day_start_local = local - (local % 86400)
    return (day_start_local - offset * 3600) * 1000


def broker_day_key(now: float, offset_hours: int | None = None) -> str:
    """券商当地日期 YYYY-MM-DD：昨收缓存的「当天」键（跨日自动作废）。"""
    offset = broker_day_offset_hours(now) if offset_hours is None else int(offset_hours)
    local = int(now) + offset * 3600
    return dt.datetime.fromtimestamp(local, dt.timezone.utc).strftime("%Y-%m-%d")


def _is_positive_finite(value: Any) -> bool:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return False
    return number > 0 and number == number and number not in (float("inf"), float("-inf"))


def binance_broker_day_ref(rows: Any, cutoff_ms: int) -> float | None:
    """从币安 1 小时 K 线里取「交易日界（不含）之前最后一根」的收盘价作为昨收参考价。

    rows 为 /fapi/v1/klines 的返回：每行 [openTime(ms), open, high, low, close, ...]。
    只认 openTime < cutoff 的 K 线；休市（TradFi 股票周末/节假日）或今天还没开盘时，
    最后一根自然就是最近一次交易的收盘价（涨幅约 0，与 MT5 一致）。
    找不到界前 K 线、或那一根的收盘价无效时返回 None —— 宁可空着显示 —，也不拿滚动 24h 冒充。
    """
    if not isinstance(rows, (list, tuple)) or not rows:
        return None
    best_open: int | None = None
    best_close: float | None = None
    for row in rows:
        try:
            if isinstance(row, dict):
                raw_open = row.get("openTime", row.get("time"))
                raw_close = row.get("close")
            elif isinstance(row, (list, tuple)) and len(row) >= 5:
                raw_open = row[0]
                raw_close = row[4]
            else:
                continue
            open_ms = int(raw_open)
        except Exception:
            continue
        if open_ms >= cutoff_ms:
            continue
        if best_open is not None and open_ms <= best_open:
            continue
        # 以 openTime 最大的那根界前 K 线为准；若它收盘价无效，直接判 None，不往前找替代值。
        best_open = open_ms
        best_close = float(raw_close) if _is_positive_finite(raw_close) else None
    return best_close


def binance_change_pct(price: Any, ref: Any) -> float | None:
    """当日涨跌幅（%）= (最新价 − 昨收) / 昨收 × 100，四舍五入两位；任一价格无效返回 None。"""
    if not _is_positive_finite(price) or not _is_positive_finite(ref):
        return None
    p = float(price)
    r = float(ref)
    pct = round((p - r) / r * 100.0, 2)
    return 0.0 if pct == 0 else pct


def mt5_symbol_allowed(name: str, group: str) -> bool:
    """MT5 目录白名单：外汇只要和美元有关的；指数只要 US500；大宗只要黄金/白银/原油。"""
    symbol = str(name or "").upper()
    if group == "fx":
        return "USD" in symbol
    if group == "commodity":
        return symbol in MT5_ALLOWED_COMMODITIES
    if group == "index":
        return symbol in MT5_ALLOWED_INDICES
    return False


def binance_symbol_allowed(group: str, quote_volume: float | None, volume_known: bool = True) -> bool:
    """币安目录过滤：TradFi 永续全部保留；加密永续只保留 24h 成交额 >= 50M USDT 的。

    quote_volume 来自币安 /fapi/v1/ticker/24hr 的 24 小时滚动成交额（USDT 计价）。
    volume_known=False 表示整份 24h ticker 拉取失败：此时不做误杀（保留原有品种），下一轮刷新再判断。
    """
    if group == "tradfi":
        return True
    if group != "crypto":
        return False
    if not volume_known:
        return True
    return quote_volume is not None and quote_volume >= BINANCE_CRYPTO_MIN_QUOTE_VOLUME


def emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def log(message: str) -> None:
    try:
        sys.stderr.write(f"[live:{message}]\n")
        sys.stderr.flush()
    except Exception:
        pass


def as_float(value: Any, default: float = 0.0) -> float:
    try:
        f = float(value)
        return f if f == f and f not in (float("inf"), float("-inf")) else default
    except Exception:
        return default


class Mt5Source:
    """只读 MetaTrader 5 行情。"""

    def __init__(self) -> None:
        import MetaTrader5 as mt5  # type: ignore
        import mt5_bridge as bridge  # 复用已有的时区/DST 规则，不在导入时执行主流程

        self.mt5 = mt5
        self.bridge = bridge
        self.initialized = False
        self.offset_hours = 2
        self.use_dst_rule = True
        self._catalog: list[dict[str, Any]] | None = None
        self._catalog_at = 0.0
        self._ref_cache: dict[str, tuple[float, float]] = {}
        self._selected: set[str] = set()
        self._clock_at = 0.0

    def ensure(self) -> None:
        if self.initialized:
            return
        if not self.mt5.initialize():
            raise RuntimeError(f"MT5 初始化失败：{self.mt5.last_error()}")
        self.initialized = True
        try:
            self.offset_hours = int(self.bridge.server_offset_hours(self.mt5))
        except Exception:
            self.offset_hours = self.bridge.eu_dst_offset()
        # 和复盘台一致：券商跟随欧洲夏令时切换时逐根换算，否则沿用当前固定偏移
        self.use_dst_rule = self.offset_hours == self.bridge.eu_dst_offset()
        self._clock_at = time.time()

    def close(self) -> None:
        if self.initialized:
            try:
                self.mt5.shutdown()
            except Exception:
                pass
            self.initialized = False

    def _utc_ms(self, server_seconds: int) -> int:
        if self.use_dst_rule:
            naive = dt.datetime.fromtimestamp(server_seconds, dt.timezone.utc).replace(tzinfo=None)
            offset = self.bridge.eu_dst_offset_at(naive)
        else:
            offset = self.offset_hours
        return int(server_seconds - offset * 3600) * 1000

    def _refresh_offset(self, force: bool = False) -> None:
        """长时间运行的实时 worker 定期复核服务器时区偏移。

        以前只在 worker 启动时取一次；如果那时某个报价恰好陈旧一小时，会把偏移误判为 +1
        并一直沿用，导致最新 K 线整体比历史 K 线快一小时（图上出现重复的两根、倒计时多一小时）。
        """
        now = time.time()
        if not force and now - self._clock_at < OFFSET_REFRESH_SECONDS:
            return
        self._clock_at = now
        try:
            off = int(self.bridge.server_offset_hours(self.mt5))
        except Exception:
            return
        if 1 <= off <= 4:
            follows_dst = off == self.bridge.eu_dst_offset()
            if off != self.offset_hours or follows_dst != self.use_dst_rule:
                self.offset_hours = off
                self.use_dst_rule = follows_dst
                self._ref_cache.clear()

    def _calibrate_offset_from_rates(self, rates: Any, tf: str, now: float) -> None:
        """用最新一根 K 线的原始服务器时间兜底校验偏移（对 1 小时及以内的周期可唯一判定）。"""
        tf_sec = MT5_TF_SECONDS.get(tf)
        if not tf_sec or tf_sec > 3600 or rates is None or len(rates) == 0:
            return
        try:
            raw_last = int(rates[-1]["time"])
        except Exception:
            return
        dst_off = self.bridge.eu_dst_offset()
        tried: list[int] = []
        for off in (self.offset_hours, dst_off, 1, 2, 3, 4):
            if off in tried:
                continue
            tried.append(off)
            # 正在走的这根 K 线，起点应落在 [now - 周期, now]（留 2 分钟容差），偏一小时会落到未来或过期。
            age = now - (raw_last - off * 3600)
            if -120 <= age < tf_sec + 120:
                follows_dst = off == dst_off
                if off != self.offset_hours or follows_dst != self.use_dst_rule:
                    self.offset_hours = off
                    self.use_dst_rule = follows_dst
                    self._ref_cache.clear()
                return

    def _rate_to_bar(self, row: Any) -> dict[str, Any] | None:
        try:
            ts = int(row["time"])
            o = as_float(row["open"]); h = as_float(row["high"]); l = as_float(row["low"]); c = as_float(row["close"])
            if not (o > 0 and h > 0 and l > 0 and c > 0):
                return None
            if h < max(o, c, l) or l > min(o, c, h):
                return None
            names = row.dtype.names or ()
            vol = as_float(row["tick_volume"]) if "tick_volume" in names else 0.0
            return {"time": self._utc_ms(ts), "open": o, "high": h, "low": l, "close": c, "volume": vol}
        except Exception:
            return None

    def _select(self, symbol: str, force: bool = False) -> Any:
        self.ensure()
        if not SYMBOL_RE.match(symbol):
            raise ValueError("品种代码不合法")
        # 已经选过的品种不再每 0.5 秒重复调 symbol_select / symbol_info：
        # 少一半以上跨进程 IPC，用户操作 MT5 时更不容易互相卡到。
        if symbol in self._selected and not force:
            return None
        if not self.mt5.symbol_select(symbol, True):
            raise RuntimeError(f"MT5 无法选择品种 {symbol}：{self.mt5.last_error()}")
        self._selected.add(symbol)
        info = self.mt5.symbol_info(symbol)
        if info is None:
            raise RuntimeError(f"MT5 找不到品种 {symbol}")
        return info

    def _timeframe(self, tf: str) -> Any:
        mapping = self.timeframe_map()
        const = mapping.get(tf)
        if const is None:
            raise ValueError(f"不支持的周期：{tf}")
        return const

    def timeframe_map(self) -> dict[str, Any]:
        self.ensure()
        m = self.mt5
        return {
            "1m": m.TIMEFRAME_M1, "5m": m.TIMEFRAME_M5, "15m": m.TIMEFRAME_M15, "30m": m.TIMEFRAME_M30,
            "1H": m.TIMEFRAME_H1, "2H": m.TIMEFRAME_H2, "4H": m.TIMEFRAME_H4, "6H": m.TIMEFRAME_H6,
            "8H": m.TIMEFRAME_H8, "12H": m.TIMEFRAME_H12, "1D": m.TIMEFRAME_D1, "1W": m.TIMEFRAME_W1,
            "1M": m.TIMEFRAME_MN1,
            "1h": m.TIMEFRAME_H1, "2h": m.TIMEFRAME_H2, "4h": m.TIMEFRAME_H4, "6h": m.TIMEFRAME_H6,
            "8h": m.TIMEFRAME_H8, "12h": m.TIMEFRAME_H12, "1d": m.TIMEFRAME_D1, "1w": m.TIMEFRAME_W1,
        }

    def catalog(self) -> list[dict[str, Any]]:
        self.ensure()
        now = time.time()
        if self._catalog is not None and now - self._catalog_at < 600:
            return self._catalog
        syms = self.mt5.symbols_get()
        if not syms:
            raise RuntimeError(f"MT5 无法读取品种列表：{self.mt5.last_error()}")
        order = {name: i for i, name in enumerate(MT5_PRIORITY)}
        rows: list[tuple[int, str, dict[str, Any]]] = []
        for info in syms:
            name = str(getattr(info, "name", "") or "")
            if not name or not SYMBOL_RE.match(name):
                continue
            path = str(getattr(info, "path", "") or "")
            root = path.split("\\")[0].strip().lower()
            group = {
                "forex": "fx", "commodities": "commodity", "indices": "index", "crypto": "mt5crypto",
            }.get(root)
            if not group:
                continue
            if not mt5_symbol_allowed(name, group):
                continue
            try:
                if int(getattr(info, "trade_mode", 1) or 0) == 0:
                    continue
            except Exception:
                pass
            tick = None
            try:
                tick = self.mt5.symbol_info_tick(name)
            except Exception:
                pass
            price = None
            if tick is not None:
                last = as_float(getattr(tick, "last", 0)); bid = as_float(getattr(tick, "bid", 0)); ask = as_float(getattr(tick, "ask", 0))
                if last > 0:
                    price = last
                elif bid > 0 and ask > 0:
                    price = (bid + ask) / 2
                elif bid > 0:
                    price = bid
            rows.append((
                order.get(name, 10_000),
                name,
                {
                    "id": f"mt5:{name}", "source": "mt5", "symbol": name,
                    "display": name, "group": group,
                    "digits": int(getattr(info, "digits", 0) or 0),
                    "description": str(getattr(info, "description", "") or ""),
                    "price": price,
                },
            ))
        group_order = {"fx": 0, "commodity": 1, "index": 2, "mt5crypto": 3}
        rows.sort(key=lambda r: (group_order.get(r[2]["group"], 9), r[0], r[1]))
        self._catalog = [r[2] for r in rows]
        self._catalog_at = now
        return self._catalog

    def _terminal_connected(self) -> bool | None:
        """MT5 终端此刻是否连着券商。None 表示查不到（按未知处理，不影响原有重试）。"""
        try:
            info = self.mt5.terminal_info()
            if info is None:
                return None
            return bool(getattr(info, "connected", True))
        except Exception:
            return None

    def _bars(self, symbol: str, tf: str, limit: int) -> list[dict[str, Any]]:
        limit = max(2, min(10000, int(limit)))
        const = self._timeframe(tf)
        rates = None
        last_err = None
        terminal_down = False
        for attempt in range(3):
            try:
                self._select(symbol, force=(attempt > 0))
            except Exception as exc:
                last_err = str(exc)
                if self._terminal_connected() is False:
                    terminal_down = True
                    break
                time.sleep(0.15 * (attempt + 1))
                continue
            rates = self.mt5.copy_rates_from_pos(symbol, const, 0, limit)
            if rates is not None and len(rates) > 0:
                break
            last_err = self.mt5.last_error()
            # 终端里可能把品种取消选中了：下次重试强制重新选择
            self._selected.discard(symbol)
            # 终端自己与券商断开时，继续连打 copy_rates_from_pos 只会增加终端负担；
            # 立即把明确原因交给上层（前端会退避等待，终端重连后下一次轮询自动恢复）。
            if self._terminal_connected() is False:
                terminal_down = True
                break
            time.sleep(0.15 * (attempt + 1))
        if rates is None or len(rates) == 0:
            if terminal_down or self._terminal_connected() is False:
                raise RuntimeError(f"MT5 终端与券商连接已断开，正在等待终端自动重连（{symbol} {tf} 暂无新 K 线）")
            raise RuntimeError(f"{symbol} {tf} 暂无 K 线：{last_err or self.mt5.last_error()}")
        self._refresh_offset()
        self._calibrate_offset_from_rates(rates, tf, time.time())
        bars: list[dict[str, Any]] = []
        prev = None
        for row in rates:
            bar = self._rate_to_bar(row)
            if bar is None:
                continue
            if prev is not None and bar["time"] <= prev:
                continue
            bars.append(bar)
            prev = bar["time"]
        if not bars:
            raise RuntimeError(f"{symbol} {tf} 返回的 K 线无效")
        return bars

    def bars(self, args: dict[str, Any]) -> dict[str, Any]:
        symbol = str(args.get("symbol", "")).upper()
        tf = str(args.get("tf", "15m"))
        limit = int(args.get("limit") or 1500)
        bars = self._bars(symbol, tf, limit)
        return {"symbol": symbol, "tf": tf, "bars": bars, "offsetHours": self.offset_hours}

    def last(self, args: dict[str, Any]) -> dict[str, Any]:
        symbol = str(args.get("symbol", "")).upper()
        tf = str(args.get("tf", "15m"))
        bars = self._bars(symbol, tf, 2)
        return {"symbol": symbol, "tf": tf, "bars": bars}

    def _reference_price(self, symbol: str, now: float) -> float | None:
        cached = self._ref_cache.get(symbol)
        if cached and now - cached[0] < 300:
            return cached[1]
        try:
            rates = self.mt5.copy_rates_from_pos(symbol, self.mt5.TIMEFRAME_D1, 0, 2)
            if rates is None or len(rates) == 0:
                return None
            last_t = int(rates[-1]["time"])
            last_day = dt.datetime.fromtimestamp(last_t, dt.timezone.utc).date()
            today = dt.datetime.fromtimestamp(now + self.offset_hours * 3600, dt.timezone.utc).date()
            ref = 0.0
            if last_day == today:
                if len(rates) >= 2:
                    ref = as_float(rates[-2]["close"])
                else:
                    ref = as_float(rates[-1]["open"])
            else:
                ref = as_float(rates[-1]["close"])
            if ref > 0:
                self._ref_cache[symbol] = (now, ref)
                return ref
        except Exception:
            pass
        return None

    def quotes(self, args: dict[str, Any]) -> list[dict[str, Any]]:
        self.ensure()
        self._refresh_offset()
        symbols = args.get("symbols") or []
        if not isinstance(symbols, list):
            return []
        now = time.time()
        out: list[dict[str, Any]] = []
        for raw in symbols[:120]:
            symbol = str(raw).upper()
            if not SYMBOL_RE.match(symbol):
                continue
            item: dict[str, Any] = {"id": f"mt5:{symbol}", "symbol": symbol, "price": None, "changePct": None}
            try:
                tick = self.mt5.symbol_info_tick(symbol)
                if tick is None and symbol not in self._selected:
                    try:
                        if self.mt5.symbol_select(symbol, True):
                            self._selected.add(symbol)
                    except Exception:
                        pass
                # 终端刚初始化 / 刚选中品种时，第一次取 tick 偶尔为空，稍等重试。
                for _ in range(4):
                    if tick is not None:
                        break
                    time.sleep(0.06)
                    tick = self.mt5.symbol_info_tick(symbol)
                if tick is not None:
                    last = as_float(getattr(tick, "last", 0)); bid = as_float(getattr(tick, "bid", 0)); ask = as_float(getattr(tick, "ask", 0))
                    price = last if last > 0 else ((bid + ask) / 2 if bid > 0 and ask > 0 else (bid or ask))
                    ts = int(getattr(tick, "time", 0) or 0)
                    if price > 0:
                        ts_ms = self._utc_ms(ts) if ts > 0 else None
                        item.update({"price": price, "bid": bid or None, "ask": ask or None, "ts": ts_ms})
                        ref = self._reference_price(symbol, now)
                        if ref and ref > 0:
                            item["changePct"] = round((price - ref) / ref * 100.0, 2)
            except Exception as exc:
                item["error"] = str(exc)
            out.append(item)
        return out


class BinanceSource:
    """只读币安 USDⓈ-M 永续公开行情。REST 轮询由前端节流，worker 内再对全量报价做缓存。"""

    def __init__(self) -> None:
        import binance_bridge as bb  # 复用系统代理探测与 BASE
        import urllib.request

        self.bb = bb
        self.urllib = urllib.request
        self.proxy = bb.detect_proxy()
        self.opener = bb.build_opener(self.proxy)
        self._catalog: list[dict[str, Any]] | None = None
        self._catalog_at = 0.0
        self._prices: dict[str, float] = {}
        self._prices_at = 0.0
        self._tickers: dict[str, dict[str, Any]] = {}
        self._tickers_at = 0.0
        self._meta: dict[str, dict[str, Any]] = {}
        # 昨收参考价（与 MT5 同口径的当日涨跌）：
        #   _day_ref[sym] = (交易日日期键 YYYY-MM-DD, 昨收参考价)
        #   _day_ref_fail[sym] = 上次补拉失败的时刻（冷却 BINANCE_DAY_REF_RETRY_SECONDS 秒）
        #   _day_ref_futures[sym] = 后台补拉中的 Future（线程池并发，不卡住行情主循环）
        self._day_ref: dict[str, tuple[str, float]] = {}
        self._day_ref_fail: dict[str, float] = {}
        self._day_ref_futures: dict[str, Future] = {}
        self._day_ref_pool: ThreadPoolExecutor | None = None
        self._day_ref_disk_loaded = False
        self._day_ref_tls = threading.local()

    def _get(self, path: str, timeout: float = 10.0) -> Any:
        req = self.urllib.Request(
            f"{self.bb.BASE}{path}",
            headers={"User-Agent": "trade-review-desk-live/1.0", "Accept": "application/json"},
        )
        with self.opener.open(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _load_meta(self, force: bool = False) -> None:
        if self._meta and not force:
            return
        info = self._get("/fapi/v1/exchangeInfo", timeout=15.0)
        meta: dict[str, dict[str, Any]] = {}
        for s in info.get("symbols", []):
            if s.get("contractType") not in ("PERPETUAL", "TRADIFI_PERPETUAL") or s.get("quoteAsset") != "USDT" or s.get("status") != "TRADING":
                continue
            meta[str(s.get("symbol", "")).upper()] = {
                "base": str(s.get("baseAsset", "")), "digits": int(s.get("pricePrecision", 2) or 2),
                "contractType": str(s.get("contractType", "PERPETUAL")),
            }
        if not meta:
            raise RuntimeError("币安 exchangeInfo 没有可用永续合约")
        self._meta = meta

    def _load_tickers(self, force: bool = False) -> None:
        now = time.time()
        if self._tickers and not force and now - self._tickers_at < 25:
            return
        data = self._get("/fapi/v1/ticker/24hr", timeout=10.0)
        if not isinstance(data, list):
            raise RuntimeError("币安 24hr ticker 返回格式异常")
        tickers: dict[str, dict[str, Any]] = {}
        for item in data:
            sym = str(item.get("symbol", "")).upper()
            if sym:
                tickers[sym] = item
        if tickers:
            self._tickers = tickers
            self._tickers_at = now

    def _load_prices(self, force: bool = False) -> None:
        now = time.time()
        if self._prices and not force and now - self._prices_at < 0.8:
            return
        data = self._get("/fapi/v1/ticker/price", timeout=8.0)
        if not isinstance(data, list):
            raise RuntimeError("币安价格接口返回格式异常")
        prices: dict[str, float] = {}
        for item in data:
            sym = str(item.get("symbol", "")).upper()
            p = as_float(item.get("price"), -1.0)
            if sym and p > 0:
                prices[sym] = p
        if prices:
            self._prices = prices
            self._prices_at = now

    # ── 昨收参考价：并发补拉 / 当天缓存 / 失败冷却 / 落盘缓存 ──────────────────────

    def _thread_session(self) -> Any:
        """每个补拉线程一条 requests.Session（keep-alive 复用 TLS，走与行情相同的代理）。
        没装 requests 时返回 None，退回 urllib。"""
        local = self._day_ref_tls
        session = getattr(local, "session", None)
        if session is None:
            session = False
            try:
                import requests  # type: ignore

                s = requests.Session()
                s.headers.update({"User-Agent": "trade-review-desk-live/1.0", "Accept": "application/json"})
                if self.proxy:
                    s.proxies.update({"http": self.proxy, "https": self.proxy})
                session = s
            except Exception:
                session = False
            local.session = session
        return session or None

    def _fetch_day_ref_json(self, path: str, timeout: float = 10.0) -> Any:
        session = self._thread_session()
        if session is not None:
            resp = session.get(f"{self.bb.BASE}{path}", timeout=timeout)
            if resp.status_code != 200:
                raise RuntimeError(f"币安 K 线接口 HTTP {resp.status_code}")
            return resp.json()
        opener = self.bb.build_opener(self.proxy)
        req = self.urllib.Request(
            f"{self.bb.BASE}{path}",
            headers={"User-Agent": "trade-review-desk-live/1.0", "Accept": "application/json"},
        )
        with opener.open(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _fetch_day_ref(self, symbol: str) -> tuple[str, float]:
        """拉单个品种的昨收参考价，返回 (交易日日期键, 昨收价)；失败抛异常，由调用方记冷却。

        先拉最近 30 根 1h K 线（权重 1）；30 小时内找不到交易日前最后一根
        （TradFi 股票/ETF 永续周末、节假日休市或今天刚开盘）再回看 7 天（168 根）。
        """
        sym = self._check_symbol(symbol)
        now = time.time()
        offset = broker_day_offset_hours(now)
        cutoff = broker_day_start_ms(now, offset)
        ref: float | None = None
        for limit in (BINANCE_DAY_REF_KLINE_LIMIT, BINANCE_DAY_REF_KLINE_LIMIT_EXTENDED):
            path = f"/fapi/v1/klines?symbol={urllib.parse.quote(sym)}&interval=1h&limit={limit}"
            rows = self._fetch_day_ref_json(path, timeout=10.0)
            if not isinstance(rows, list):
                raise RuntimeError(f"{sym} 1h K 线返回格式异常")
            ref = binance_broker_day_ref(rows, cutoff)
            if ref is not None and ref > 0:
                break
        if ref is None or ref <= 0:
            raise RuntimeError(f"{sym} 找不到交易日前最后一根 1h K 线的收盘价")
        return broker_day_key(now, offset), float(ref)

    def _day_ref_executor(self) -> ThreadPoolExecutor:
        pool = self._day_ref_pool
        if pool is None:
            pool = ThreadPoolExecutor(max_workers=BINANCE_DAY_REF_WORKERS, thread_name_prefix="binance-dayref")
            self._day_ref_pool = pool
        return pool

    def _load_day_ref_cache(self, today: str) -> None:
        """读当天的落盘缓存（同一天重开面板/重启 worker 不用再逐品种拉 K 线）。
        文件不存在、隔天、格式损坏都静默忽略，下次补拉时重建。"""
        if not BINANCE_DAY_REF_CACHE:
            return
        try:
            with open(binance_day_ref_cache_path(), "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if not isinstance(data, dict) or data.get("day") != today:
                return
            refs = data.get("refs")
            if not isinstance(refs, dict):
                return
            for raw_sym, raw_ref in refs.items():
                sym = str(raw_sym).upper()
                if not SYMBOL_RE.match(sym) or not _is_positive_finite(raw_ref):
                    continue
                existing = self._day_ref.get(sym)
                if existing is not None and existing[0] == today:
                    continue
                self._day_ref[sym] = (today, float(raw_ref))
        except Exception:
            return

    def _save_day_ref_cache(self, today: str) -> None:
        """把当天已拿到的参考价写盘（与盘上同一天的旧内容合并后原子替换）。失败不影响行情。"""
        if not BINANCE_DAY_REF_CACHE:
            return
        try:
            path = binance_day_ref_cache_path()
            merged: dict[str, float] = {}
            try:
                with open(path, "r", encoding="utf-8") as fh:
                    old = json.load(fh)
                if isinstance(old, dict) and old.get("day") == today and isinstance(old.get("refs"), dict):
                    for raw_sym, raw_ref in old["refs"].items():
                        if _is_positive_finite(raw_ref):
                            merged[str(raw_sym).upper()] = float(raw_ref)
            except Exception:
                pass
            for sym, (day, ref) in list(self._day_ref.items()):
                if day == today and _is_positive_finite(ref):
                    merged[sym] = float(ref)
            if not merged:
                return
            folder = os.path.dirname(path)
            if folder:
                os.makedirs(folder, exist_ok=True)
            tmp = f"{path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump({"day": today, "refs": merged}, fh, ensure_ascii=False, separators=(",", ":"))
            os.replace(tmp, path)
        except Exception:
            pass

    def _reap_day_refs(self, today: str) -> bool:
        """收割已完成的后台补拉：成功记入当天缓存，失败记冷却。返回是否有新参考价入账。"""
        added = False
        for sym in list(self._day_ref_futures.keys()):
            fut = self._day_ref_futures.get(sym)
            if fut is None or not fut.done():
                continue
            self._day_ref_futures.pop(sym, None)
            try:
                day, ref = fut.result()
            except Exception:
                self._day_ref_fail[sym] = time.time()
                continue
            if day != today or not _is_positive_finite(ref):
                # 拉取途中跨日或拿到的参考价无效：这次不算，留给冷却后的下一次 ensure 重拉
                self._day_ref_fail[sym] = time.time()
                continue
            self._day_ref_fail.pop(sym, None)
            self._day_ref[sym] = (str(day), float(ref))
            added = True
        return added

    def _ensure_day_refs(self, symbols: list[str], wait_seconds: float = 1.0) -> None:
        """确保这些品种当天的昨收参考价已就绪。

        当天已缓存的直接跳过；缺的提交线程池并发补拉。新提交的任务最多等 wait_seconds 秒
        （到点没完的留在后台，下次调用自动收割，不阻塞行情）；已在后台拉的不重复提交、也不再等。
        失败的品种冷却 BINANCE_DAY_REF_RETRY_SECONDS 秒后自动重试。跨日（或券商偏移变化）
        后旧参考价自动作废并重拉；有新入账时写盘。
        """
        now = time.time()
        today = broker_day_key(now, broker_day_offset_hours(now))
        if not self._day_ref_disk_loaded:
            self._day_ref_disk_loaded = True
            self._load_day_ref_cache(today)
        self._reap_day_refs(today)

        need: list[str] = []
        seen: set[str] = set()
        for raw in symbols or []:
            sym = str(raw).upper()
            if sym in seen or not SYMBOL_RE.match(sym):
                continue
            seen.add(sym)
            cached = self._day_ref.get(sym)
            if cached is not None and cached[0] == today:
                continue
            if sym in self._day_ref_futures:
                continue
            fail_at = self._day_ref_fail.get(sym)
            if fail_at is not None and now - fail_at < BINANCE_DAY_REF_RETRY_SECONDS:
                continue
            need.append(sym)

        fresh: list[Future] = []
        for sym in need:
            try:
                fut = self._day_ref_executor().submit(self._fetch_day_ref, sym)
            except Exception:
                self._day_ref_fail[sym] = time.time()
                continue
            self._day_ref_futures[sym] = fut
            fresh.append(fut)

        if fresh and wait_seconds > 0:
            deadline = time.monotonic() + float(wait_seconds)
            pending = set(fresh)
            while pending:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                done, pending = futures_wait(pending, timeout=remaining)
                if not done:
                    break

        if self._reap_day_refs(today):
            self._save_day_ref_cache(today)

    def _daily_change_for(self, symbol: str, price: Any) -> float | None:
        """按当天的昨收参考价算当日涨跌。参考价缺失/过期（跨日）或价格无效时返回 None（界面显示 —）。"""
        entry = self._day_ref.get(str(symbol).upper())
        if entry is None:
            return None
        now = time.time()
        today = broker_day_key(now, broker_day_offset_hours(now))
        if entry[0] != today:
            return None
        return binance_change_pct(price, entry[1])

    def catalog(self) -> list[dict[str, Any]]:
        self._load_meta()
        try:
            self._load_tickers(force=True)
        except Exception as exc:
            log(f"binance ticker in catalog: {exc}")
        order = {name: i for i, name in enumerate(MT5_PRIORITY)}
        order.update({"BTCUSDT": 0, "ETHUSDT": 1, "SOLUSDT": 2, "BNBUSDT": 3, "XRPUSDT": 4, "DOGEUSDT": 5})
        order.update(BINANCE_ALWAYS)
        rows: list[tuple[float, str, dict[str, Any]]] = []
        volume_at = int(self._tickers_at * 1000) if self._tickers_at else None
        volume_known = bool(self._tickers)
        for sym, meta in self._meta.items():
            tk = self._tickers.get(sym) or {}
            vol = max(0.0, as_float(tk.get("quoteVolume"), 0.0))
            base_vol = max(0.0, as_float(tk.get("volume"), 0.0))
            price = as_float(tk.get("lastPrice"), -1.0)
            # 不用 ticker 的 priceChangePercent（滚动 24h）：涨幅在最终入选名单确定后按「相对昨收」统一算。
            is_tradfi = meta.get("contractType") == "TRADIFI_PERPETUAL"
            group = "tradfi" if is_tradfi else "crypto"
            if not binance_symbol_allowed(group, vol if tk else None, volume_known):
                continue
            rows.append((
                -vol if vol > 0 else 1e18,
                sym,
                {
                    "id": f"binance:{sym}", "source": "binance", "symbol": sym,
                    "display": f"{meta['base']}/USDT", "group": group, "digits": meta["digits"],
                    "description": f"币安 TradFi 永续 · {meta['base']}/USDT" if is_tradfi else f"币安永续 · {meta['base']}/USDT",
                    "price": price if price > 0 else None,
                    "changePct": None,
                    # 24h 成交额（USDT，跨品种可比）与 24h 基础资产成交量；界面按成交额降序并显示缩写。
                    "quoteVolume": vol if tk else None,
                    "volume": base_vol if tk else None,
                    "volumeAt": volume_at,
                    "priority": order.get(sym, 1000),
                },
            ))
        rows.sort(key=lambda r: (r[2]["priority"], r[0]))
        result: list[dict[str, Any]] = []
        extra_tradfi = 0
        for _, _, item in rows:
            priority = int(item.get("priority", 1000))
            if priority >= 1000:
                # 普通品种（含非优先的 TradFi）合计最多 220 个；TradFi 里股票/ETF 再多收 80 个
                if len(result) >= 220:
                    break
                if item.get("group") == "tradfi":
                    extra_tradfi += 1
                    if extra_tradfi > BINANCE_TRADFI_EXTRA_MAX:
                        continue
            item.pop("priority", None)
            result.append(item)
        # 入选规则（保证常用品种与自选不丢）只决定「收录哪些」；展示顺序统一按 24 小时成交额
        # 从高到低（普通永续 + TradFi 永续放在同一排序里），没有成交额的排最后。
        result.sort(key=lambda item: (-(item.get("quoteVolume") or 0.0), item["symbol"]))
        # 涨幅：与 MT5 同口径 —— 相对昨日收盘参考价的当日涨跌（不再用币安的滚动 24h 涨跌幅）。
        # 只给最终入选目录的品种补昨收参考价：当天已缓存/落盘命中的直接算，缺的并发补拉（有界等待）。
        self._ensure_day_refs([item["symbol"] for item in result], BINANCE_DAY_REF_WAIT_CATALOG)
        for item in result:
            item["changePct"] = self._daily_change_for(item["symbol"], item.get("price"))
        self._catalog = result
        self._catalog_at = time.time()
        return result

    def _check_symbol(self, symbol: str) -> str:
        sym = symbol.upper()
        if not SYMBOL_RE.match(sym):
            raise ValueError("品种代码不合法")
        return sym

    def bars(self, args: dict[str, Any]) -> dict[str, Any]:
        symbol = self._check_symbol(str(args.get("symbol", "")))
        tf = str(args.get("tf", "15m"))
        interval = BINANCE_INTERVALS.get(tf)
        if not interval:
            raise ValueError(f"不支持的周期：{tf}")
        limit = max(2, min(1500, int(args.get("limit") or 1500)))
        rows = self._get(f"/fapi/v1/klines?symbol={symbol}&interval={interval}&limit={limit}", timeout=10.0)
        if not isinstance(rows, list):
            raise RuntimeError("币安 K 线返回格式异常")
        bars: list[dict[str, Any]] = []
        for r in rows:
            if not isinstance(r, list) or len(r) < 6:
                continue
            bar = {
                "time": int(r[0]), "open": as_float(r[1]), "high": as_float(r[2]),
                "low": as_float(r[3]), "close": as_float(r[4]), "volume": as_float(r[5]),
            }
            if bar["open"] > 0 and bar["close"] > 0:
                bars.append(bar)
        if not bars:
            raise RuntimeError(f"{symbol} {tf} 没有返回 K 线")
        return {"symbol": symbol, "tf": tf, "bars": bars}

    def last(self, args: dict[str, Any]) -> dict[str, Any]:
        symbol = self._check_symbol(str(args.get("symbol", "")))
        tf = str(args.get("tf", "15m"))
        interval = BINANCE_INTERVALS.get(tf)
        if not interval:
            raise ValueError(f"不支持的周期：{tf}")
        rows = self._get(f"/fapi/v1/klines?symbol={symbol}&interval={interval}&limit=2", timeout=8.0)
        bars: list[dict[str, Any]] = []
        for r in (rows if isinstance(rows, list) else []):
            if isinstance(r, list) and len(r) >= 6:
                bars.append({
                    "time": int(r[0]), "open": as_float(r[1]), "high": as_float(r[2]),
                    "low": as_float(r[3]), "close": as_float(r[4]), "volume": as_float(r[5]),
                })
        if not bars:
            raise RuntimeError(f"{symbol} {tf} 没有返回最新 K 线")
        return {"symbol": symbol, "tf": tf, "bars": bars}

    def quotes(self, args: dict[str, Any]) -> list[dict[str, Any]]:
        symbols = args.get("symbols") or []
        if not isinstance(symbols, list):
            return []
        try:
            self._load_prices()
        except Exception as exc:
            log(f"binance prices: {exc}")
        try:
            self._load_tickers()
        except Exception as exc:
            log(f"binance tickers: {exc}")
        out: list[dict[str, Any]] = []
        rows: list[dict[str, Any]] = []
        for raw in symbols[:200]:
            sym = str(raw).upper()
            if not SYMBOL_RE.match(sym):
                continue
            price = self._prices.get(sym)
            tk = self._tickers.get(sym) or {}
            if price is None:
                lp = as_float(tk.get("lastPrice"), -1.0)
                price = lp if lp > 0 else None
            # 涨幅不用 ticker 的 priceChangePercent（滚动 24h），下面按「相对昨收」算。
            item: dict[str, Any] = {"id": f"binance:{sym}", "symbol": sym, "price": price, "changePct": None,
                        "ts": int(self._prices_at * 1000) if self._prices_at else int(time.time() * 1000)}
            # 带上 24h 成交额/成交量，让自选列表里的成交额随报价轮询一起更新；ticker 缺失时不下发（界面保留旧值）。
            if tk:
                item["quoteVolume"] = as_float(tk.get("quoteVolume"), 0.0)
                item["volume"] = as_float(tk.get("volume"), 0.0)
                item["volumeAt"] = int(self._tickers_at * 1000) if self._tickers_at else None
            rows.append(item)
        # 涨幅口径：相对昨日收盘参考价（与 MT5 一致）。缺参考价的（首次打开、刚换日）并发补拉并
        # 只等一小会儿；慢的留在后台，1.4 秒后的下一次报价轮询会自动用上。
        self._ensure_day_refs([item["symbol"] for item in rows], BINANCE_DAY_REF_WAIT_QUOTES)
        for item in rows:
            item["changePct"] = self._daily_change_for(item["symbol"], item.get("price"))
            out.append(item)
        return out



def main() -> int:
    parser = argparse.ArgumentParser(description="只读实时行情 worker")
    parser.add_argument("--source", required=True, choices=["mt5", "binance"])
    parser.add_argument("--bars-symbol", default="", help="只拉一次历史 K 线后退出（MT5 冷门品种首次下载可能较慢，单独进程不阻塞实时报价）")
    parser.add_argument("--bars-tf", default="15m")
    parser.add_argument("--bars-limit", type=int, default=1500)
    args = parser.parse_args()

    source: Any = None
    init_error: str | None = None
    try:
        source = Mt5Source() if args.source == "mt5" else BinanceSource()
    except Exception as exc:
        init_error = f"{type(exc).__name__}: {exc}"
        log(f"{args.source} init failed: {init_error}")

    if args.bars_symbol:
        try:
            if init_error is not None or source is None:
                raise RuntimeError(init_error or "行情源不可用")
            data = source.bars({"symbol": args.bars_symbol.upper(), "tf": args.bars_tf, "limit": args.bars_limit})
            emit({"id": 1, "ok": True, "data": data})
        except Exception as exc:
            emit({"id": 1, "ok": False, "error": f"{type(exc).__name__}: {exc}"})
        finally:
            if isinstance(source, Mt5Source):
                source.close()
        return 0

    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            req_id = None
            try:
                request = json.loads(line)
                if not isinstance(request, dict):
                    raise ValueError("bad request")
                req_id = request.get("id")
                cmd = str(request.get("cmd", ""))
                if init_error is not None or source is None:
                    raise RuntimeError(init_error or "行情源不可用")
                if cmd == "ping":
                    data: Any = {"pong": True, "source": args.source}
                elif cmd == "catalog":
                    data = source.catalog()
                elif cmd == "bars":
                    data = source.bars(request)
                elif cmd == "last":
                    data = source.last(request)
                elif cmd == "quotes":
                    data = source.quotes(request)
                else:
                    raise ValueError(f"未知命令：{cmd}")
                emit({"id": req_id, "ok": True, "data": data})
            except Exception as exc:
                emit({"id": req_id, "ok": False, "error": f"{type(exc).__name__}: {exc}"})
    except KeyboardInterrupt:
        pass
    finally:
        if source is not None and isinstance(source, Mt5Source):
            source.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
