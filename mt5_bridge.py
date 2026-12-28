#!/usr/bin/env python3
"""Read-only MetaTrader 5 bridge for the local trade review desk.

This script NEVER places, modifies or closes orders. It only selects symbols and
copies historical M1 rates from a locally running MT5 terminal, then prints JSON
to stdout for server.mjs.

Usage:
    python mt5_bridge.py --bars 60000 --symbols XAUUSD,WTI,EURUSD,USDJPY,US500
    python mt5_bridge.py --status
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
import time
from typing import Any
from zoneinfo import ZoneInfo

# Make sure stdout is UTF-8 JSON only.
try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

ALLOWED_WANTED = ("XAUUSD", "WTI", "EURUSD", "USDJPY", "US500")

# Candidate broker symbols per wanted instrument, best first.
# Exact IC Markets Global names this project was verified against:
# XAUUSD, XTIUSD, EURUSD, USDJPY.
CANDIDATES: dict[str, list[str]] = {
    "XAUUSD": [
        "XAUUSD", "XAUUSD.", "XAUUSDm", "XAUUSD.m", "XAUUSDm.", "XAUUSD.raw",
        "XAUUSD_raw", "XAUUSD.s", "XAUUSD.i", "XAUUSDc", "XAUUSD#", "GOLD", "GOLDm",
    ],
    "WTI": [
        "XTIUSD", "XTIUSD.", "XTIUSDm", "XTIUSD.m", "XTIUSD.raw", "XTIUSDm.",
        "USOIL", "USOIL.", "USOILm", "USOIL.m", "WTIUSD", "WTI", "WTI.", "WTIm",
        "USWTI", "CRUDOIL", "WTI_OIL", "XWTI", "OIL", "OIL.", "OILm",
    ],
    "EURUSD": [
        "EURUSD", "EURUSD.", "EURUSDm", "EURUSD.m", "EURUSD.raw", "EURUSDm.",
        "EURUSD_raw", "EURUSD.s", "EURUSD.i", "EURUSDc", "EURUSD#", "EUR/USD",
    ],
    "USDJPY": [
        "USDJPY", "USDJPY.", "USDJPYm", "USDJPY.m", "USDJPY.raw", "USDJPYm.",
        "USDJPY_raw", "USDJPY.s", "USDJPY.i", "USDJPYc", "USDJPY#", "USD/JPY",
    ],
    "US500": [
        "US500", "US500.", "US500m", "US500.m", "US500.raw", "US500m.",
        "US500_raw", "US500.s", "US500.i", "US500c", "US500#", "US500.cash",
        "US500CASH", "SPX500", "SPX500.", "SP500", "SP500.", "USA500", "USA500.",
        "US500CFD", "SPX500USD", "SPX", "US500_INDEX",
    ],
}

# When no candidate matches, fall back to scanning broker descriptions in a
# controlled way. Exclude stock/futures noise as far as possible.
FALLBACK_RULES: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "XAUUSD": (("xauusd", "gold"), ("24_7", "etf", "stock", "index", "cfd of")),
    "WTI": (("crude oil", "wti", "xtiusd", "usoil"), ("brent", "stock", "boil", "oil etf", "gasoline")),
    "EURUSD": (("eurusd", "euro vs us dollar", "euro / us dollar"), ("eurusdt", "etf", "stock")),
    "USDJPY": (("usdjpy", "us dollar vs japanese yen", "us dollar / japanese yen"), ("etf", "stock")),
    "US500": (
        ("us500", "s&p 500", "s&p500", "sp500", "spx500", "u.s. 500", "us 500", "standard & poor", "standard & poors"),
        ("etf", "stock", "micro", "mini", "nasdaq", "dow", "us30", "ustec", "vix", "leveraged", "inverse", "2x", "3x", "400", "600", "200"),
    ),
}


def iso_utc(ts: int) -> str:
    return dt.datetime.fromtimestamp(int(ts), dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# ── US500 只保留美盘（美股常规时段：纽约 09:30–16:00，周一至周五，自动夏令时）──
_NY_TZ = ZoneInfo("America/New_York")
US_SESSION_START_MIN = 9 * 60 + 30
US_SESSION_END_MIN = 16 * 60
US_SESSION_LABEL = "纽约 09:30-16:00"


def is_us_session(ts_utc_sec: int) -> bool:
    local = dt.datetime.fromtimestamp(int(ts_utc_sec), tz=dt.timezone.utc).astimezone(_NY_TZ)
    if local.weekday() >= 5:
        return False
    minutes = local.hour * 60 + local.minute
    return US_SESSION_START_MIN <= minutes < US_SESSION_END_MIN


# ── 多年长历史日线：从 MT5 多取几年 M15，按纽约 17:00 收盘锚点合成日线 ──
# 支持：US500（只留美盘 09:30–16:00）、XAUUSD / WTI（全交易时段；外汇暂不取长历史）。
# 150,000 根 M15 ≈ 6 年（全天交易品种每年约 2.5 万根 M15）；券商有多少历史就给多少。
LONG_DAILY_M15_BARS = 150000
LONG_DAILY_MIN_BARS = 200
LONG_DAILY_ALLOWED = {"US500", "XAUUSD", "WTI"}


def ny_close_bucket_ms(utc_sec: int) -> int:
    """这根 K 线归属的「纽约 17:00 收盘交易日」桶起点（毫秒），与前端 resample.ts 的 nyCloseBucketStart 完全一致。"""
    local = dt.datetime.fromtimestamp(int(utc_sec), tz=dt.timezone.utc).astimezone(_NY_TZ)
    anchor_date = local.date() if (local.hour, local.minute, local.second) >= (17, 0, 0) else local.date() - dt.timedelta(days=1)
    anchor = dt.datetime.combine(anchor_date, dt.time(17, 0), tzinfo=_NY_TZ)
    return int(anchor.timestamp()) * 1000


def fetch_long_daily(mt5: Any, wanted: str, broker_symbol: str, offset_hours: int) -> list[list[float | int]]:
    """拉取几年的 M15（只保留美盘）并合成日线；返回与 bars 相同格式的 [time_ms, o, h, l, c, v] 升序数组。"""
    shift = offset_hours * 3600
    use_dst_rule = offset_hours == eu_dst_offset()
    rates = mt5.copy_rates_from_pos(broker_symbol, mt5.TIMEFRAME_M15, 0, LONG_DAILY_M15_BARS)
    if rates is None or len(rates) == 0:
        raise RuntimeError(f"copy_rates_from_pos({broker_symbol}, M15) failed: {mt5.last_error()}")

    buckets: dict[int, list[float]] = {}
    for r in rates:
        srv_ts = int(r["time"])
        if use_dst_rule:
            srv_naive = dt.datetime.fromtimestamp(srv_ts, dt.timezone.utc).replace(tzinfo=None)
            t = srv_ts - eu_dst_offset_at(srv_naive) * 3600
        else:
            t = srv_ts - shift
        if wanted == "US500" and not is_us_session(t):
            continue
        o = safe_float(r["open"]); h = safe_float(r["high"]); l = safe_float(r["low"]); c = safe_float(r["close"])
        if not (o > 0 and h > 0 and l > 0 and c > 0):
            continue
        if h < max(o, c, l) or l > min(o, c, h):
            continue
        names = r.dtype.names or ()
        vol = float(r["tick_volume"]) if "tick_volume" in names else 0.0
        bucket = ny_close_bucket_ms(t)
        cur = buckets.get(bucket)
        if cur is None:
            buckets[bucket] = [o, h, l, c, vol]
        else:
            if h > cur[1]:
                cur[1] = h
            if l < cur[2]:
                cur[2] = l
            cur[3] = c
            cur[4] += vol

    rows: list[list[float | int]] = [[bucket, *vals] for bucket, vals in sorted(buckets.items())]
    if len(rows) < LONG_DAILY_MIN_BARS:
        raise RuntimeError(f"only {len(rows)} daily bars history returned for {broker_symbol}")
    return rows


def _last_sunday(year: int, month: int) -> dt.datetime:
    d = dt.datetime(year, month, 28)
    while (d + dt.timedelta(days=1)).month == month:
        d += dt.timedelta(days=1)
    while d.weekday() != 6:
        d -= dt.timedelta(days=1)
    return d


def eu_dst_offset_at(local_naive: dt.datetime) -> int:
    """给定“服务器墙上时间”（naive），返回该时刻应减去的偏移小时数：欧洲夏令时 +3，其余 +2。"""
    year = local_naive.year
    start = _last_sunday(year, 3).replace(hour=1)
    end = _last_sunday(year, 10).replace(hour=1)
    return 3 if start <= local_naive < end else 2


def eu_dst_offset() -> int:
    """IC Markets 服务器时区：欧洲夏令时 +3，其余 +2。"""
    now = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None)
    return eu_dst_offset_at(now)


def server_offset_hours(mt5: Any) -> int:
    """MT5 的时间戳是“服务器时间当 UTC”，这里换算成真正的 UTC 需要减去的小时数。

    行情开着时用实时报价推算；休市时报价是旧数据（会推出离谱结果），改用夏令时规则。
    """
    for symbol in ("EURUSD", "US500", "XAUUSD"):
        try:
            tick = mt5.symbol_info_tick(symbol)
            if not tick or not tick.time:
                continue
            if time.time() - tick.time > 600:  # 报价 10 分钟没动 = 休市，不可信
                continue
            srv = dt.datetime.fromtimestamp(tick.time, dt.timezone.utc).replace(tzinfo=None)
            real = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None)
            off = round((srv - real).total_seconds() / 3600.0)
            if 1 <= off <= 4:
                return int(off)
        except Exception:
            pass
    return eu_dst_offset()


def emit(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))


def safe_float(value: Any) -> float:
    return float(value)


def find_terminal_path(explicit: str | None) -> str | None:
    candidates = []
    if explicit:
        candidates.append(explicit)
    env_path = os.environ.get("MT5_TERMINAL_PATH")
    if env_path:
        candidates.append(env_path)
    candidates.extend([
        r"C:\Program Files\MetaTrader 5\terminal64.exe",
    ])
    for candidate in candidates:
        if candidate and os.path.isfile(candidate):
            return candidate
    return None


def resolve_symbol(mt5: Any, wanted: str, all_symbols: dict[str, Any]) -> str | None:
    # 1) explicit candidate list, case-insensitive exact name
    lower_map = {name.lower(): name for name in all_symbols}
    for candidate in CANDIDATES.get(wanted, []):
        actual = lower_map.get(candidate.lower())
        if actual:
            return actual

    # 2) controlled scan of descriptions/names
    keywords, banned = FALLBACK_RULES.get(wanted, ((wanted.lower(),), ()))
    scored: list[tuple[int, str]] = []
    for name, info in all_symbols.items():
        hay = f"{name} {getattr(info, 'description', '')} {getattr(info, 'path', '')}".lower()
        if not any(k in hay for k in keywords):
            continue
        if any(b in hay for b in banned):
            continue
        path = str(getattr(info, "path", "")).lower()
        score = 0
        if path.startswith("forex") or "energies spot" in path or "metals" in path or "commodities" in path or "indices" in path or "index" in path:
            score += 20
        if getattr(info, "visible", False):
            score += 2
        score -= len(name)
        scored.append((score, name))
    if scored:
        scored.sort(reverse=True)
        return scored[0][1]
    return None


def fetch_symbol(mt5: Any, wanted: str, broker_symbol: str, bars: int, offset_hours: int) -> dict[str, Any]:
    if not mt5.symbol_select(broker_symbol, True):
        raise RuntimeError(f"symbol_select({broker_symbol}) failed: {mt5.last_error()}")

    info = mt5.symbol_info(broker_symbol)
    if info is None:
        raise RuntimeError(f"symbol_info({broker_symbol}) returned None: {mt5.last_error()}")

    shift = offset_hours * 3600
    # 历史 K 线跨夏令时时，不能全部用“当前偏移”：按每根 K 线自己的服务器墙上时间判断 +3 / +2。
    # 仅当实时报价推出来的偏移与欧洲 DST 规则一致时（说明券商服务器确实跟随欧洲夏令时）才这样逐根换算；
    # 否则沿用实测的固定偏移，避免把不按欧洲规则走 DST 的券商算错。
    use_dst_rule = offset_hours == eu_dst_offset()

    # US500 只保留美盘（纽约 09:30–16:00）：常规时段每天只有 6.5 小时，约占原始 1m 数据的 28%，先多取一些再过滤，保证过滤后仍够 bars 根
    request_bars = bars
    if wanted == "US500":
        request_bars = min(200000, max(int(bars * 3.6) + 5000, bars + 2000))

    # Warm up: MT5 may serve an older cached chunk right after symbol_select.
    # Ask for a couple of bars first, then wait until the newest bar is fresh.
    rates = None
    last_err = None
    for attempt in range(12):
        rates = mt5.copy_rates_from_pos(broker_symbol, mt5.TIMEFRAME_M1, 0, request_bars)
        if rates is None or len(rates) == 0:
            last_err = mt5.last_error()
            time.sleep(0.25 * (attempt + 1 if attempt < 3 else 3))
            continue
        newest = int(rates[-1]["time"]) - shift
        age = time.time() - newest
        # Fresh enough: weekends can be a little over two days for FX/metals.
        # Anything older than ~6 days usually means the terminal is still fetching history.
        if age <= 6 * 86400:
            break
        time.sleep(0.3)
    if rates is None or len(rates) == 0:
        raise RuntimeError(f"copy_rates_from_pos({broker_symbol}) failed: {last_err or mt5.last_error()}")

    rows: list[list[float | int]] = []
    prev_time = None
    for r in rates:
        srv_ts = int(r["time"])
        if use_dst_rule:
            srv_naive = dt.datetime.fromtimestamp(srv_ts, dt.timezone.utc).replace(tzinfo=None)
            t = srv_ts - eu_dst_offset_at(srv_naive) * 3600  # 服务器墙上时间 → 真 UTC（逐根按夏令时）
        else:
            t = srv_ts - shift
        if wanted == "US500" and not is_us_session(t):
            continue
        if prev_time is not None and t <= prev_time:
            continue
        o = safe_float(r["open"]); h = safe_float(r["high"]); l = safe_float(r["low"]); c = safe_float(r["close"])
        if not (o > 0 and h > 0 and l > 0 and c > 0):
            continue
        if h < max(o, c, l) or l > min(o, c, h):
            continue
        names = r.dtype.names or ()
        vol = float(r["tick_volume"]) if "tick_volume" in names else 0.0
        rows.append([t * 1000, o, h, l, c, vol])
        prev_time = t

    if wanted == "US500" and len(rows) > bars:
        rows = rows[-bars:]

    if len(rows) < 2:
        raise RuntimeError(f"only {len(rows)} valid bars returned for {broker_symbol}" + (f" (US session {US_SESSION_LABEL})" if wanted == "US500" else ""))

    newest_ts = int(rows[-1][0] // 1000)
    age_hours = (time.time() - newest_ts) / 3600.0
    stale = age_hours > 6 * 24
    return {
        "requested": wanted,
        "symbol": broker_symbol,
        "digits": int(getattr(info, "digits", 0) or 0),
        "point": float(getattr(info, "point", 0.0) or 0.0),
        "description": str(getattr(info, "description", "") or ""),
        "count": len(rows),
        "firstTime": rows[0][0],
        "lastTime": rows[-1][0],
        "newestAgeHours": round(age_hours, 2),
        "stale": stale,
        "sessionFiltered": wanted == "US500",
        "sessionLabel": US_SESSION_LABEL if wanted == "US500" else None,
        "bars": rows,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only MT5 history bridge")
    parser.add_argument("--symbols", default="XAUUSD,WTI,EURUSD,USDJPY,US500")
    parser.add_argument("--bars", type=int, default=60000)
    parser.add_argument("--bars-map", dest="bars_map", default="{}",
                        help="按品种指定要拉的 K 线根数（JSON，如 {\"XAUUSD\": 500}），用于增量更新")
    parser.add_argument("--long-daily-symbols", dest="long_daily_symbols", default="",
                        help="额外拉取多年日线历史的品种（逗号分隔，支持 US500, XAUUSD, WTI）")
    parser.add_argument("--terminal", default=None)
    parser.add_argument("--status", action="store_true")
    args = parser.parse_args()

    try:
        bars_map = json.loads(args.bars_map or "{}")
        if not isinstance(bars_map, dict):
            bars_map = {}
    except Exception:
        bars_map = {}

    wanted_symbols = [s.strip().upper() for s in args.symbols.split(",") if s.strip()]
    bad = [s for s in wanted_symbols if s not in ALLOWED_WANTED]
    if bad:
        emit({"ok": False, "error": f"unsupported symbols: {', '.join(bad)}"})
        return 2

    try:
        import MetaTrader5 as mt5  # type: ignore
    except Exception as exc:  # pragma: no cover
        emit({"ok": False, "error": "未安装 MetaTrader5 Python 包：" + str(exc), "code": "NO_PACKAGE"})
        return 3

    terminal_path = find_terminal_path(args.terminal)
    init_kwargs: dict[str, Any] = {"timeout": 15000}
    if terminal_path:
        init_kwargs["path"] = terminal_path
    try:
        initialized = mt5.initialize(**init_kwargs)
    except Exception as exc:
        emit({"ok": False, "error": f"MT5 initialize 异常：{exc}", "code": "INIT_FAILED"})
        return 4
    if not initialized:
        emit({
            "ok": False,
            "error": "连接本机 MT5 失败，请确认 MT5 已启动并登录账户。",
            "code": "INIT_FAILED",
            "last_error": str(mt5.last_error()),
        })
        return 4

    try:
        term = mt5.terminal_info()
        acct = mt5.account_info()
        status_payload = {
            "ok": True,
            "terminal": {
                "name": getattr(term, "name", "") if term else "",
                "company": getattr(term, "company", "") if term else "",
                "connected": bool(getattr(term, "connected", False)) if term else False,
                "build": int(getattr(term, "build", 0) or 0) if term else 0,
            },
            "account": {
                "server": str(getattr(acct, "server", "") or "") if acct else "",
                "currency": str(getattr(acct, "currency", "") or "") if acct else "",
                "leverage": int(getattr(acct, "leverage", 0) or 0) if acct else 0,
            },
            "generatedAt": int(time.time() * 1000),
        }
        if args.status:
            emit(status_payload)
            return 0

        all_list = mt5.symbols_get()
        if all_list is None:
            emit({"ok": False, "error": "无法读取 MT5 品种列表：" + str(mt5.last_error()), "code": "NO_SYMBOLS"})
            return 5
        all_symbols = {s.name: s for s in all_list}

        bars = max(100, min(int(args.bars), 200000))
        offset_hours = server_offset_hours(mt5)
        long_daily_symbols = {s.strip().upper() for s in (args.long_daily_symbols or "").split(",") if s.strip()}
        data: dict[str, Any] = {}
        errors: dict[str, str] = {}
        requested_bars_map: dict[str, int] = {}
        for wanted in wanted_symbols:
            try:
                broker_symbol = resolve_symbol(mt5, wanted, all_symbols)
                if not broker_symbol:
                    raise RuntimeError("没有在 MT5 中找到匹配的品种")
                # 增量更新：前端按“缺口分钟数 + 重叠”给出每个品种要拉的根数，缺省仍用 --bars
                want = int(bars_map.get(wanted) or bars)
                want = max(100, min(want, 200000))
                requested_bars_map[wanted] = want
                item = fetch_symbol(mt5, wanted, broker_symbol, want, offset_hours)
                if wanted in long_daily_symbols and wanted in LONG_DAILY_ALLOWED:
                    try:
                        daily_rows = fetch_long_daily(mt5, wanted, broker_symbol, offset_hours)
                        item["dailyBars"] = daily_rows
                        item["dailyIntervalSec"] = 86400
                        item["dailySourceIntervalSec"] = 900
                        item["dailyFirstTime"] = daily_rows[0][0]
                        item["dailyLastTime"] = daily_rows[-1][0]
                    except Exception as exc:
                        item["dailyError"] = str(exc)
                data[wanted] = item
            except Exception as exc:
                errors[wanted] = str(exc)

        result = dict(status_payload)
        result.update({
            "data": data,
            "errors": errors,
            "requestedBars": bars,
            "requestedBarsMap": requested_bars_map,
            "serverOffsetHours": offset_hours,
            "timeBase": "utc",  # K 线时间戳已换算为真 UTC（毫秒）
        })
        result["ok"] = bool(data)
        emit(result)
        return 0 if data else 6
    finally:
        try:
            mt5.shutdown()
        except Exception:
            pass


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as exc:  # last resort, keep stdout valid JSON
        emit({"ok": False, "error": f"bridge 未预期异常：{exc}"})
        raise SystemExit(1)
