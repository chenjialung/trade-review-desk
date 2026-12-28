#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""只读：把 MT5 最近 N 天的历史成交整理成“每笔持仓一行”，打印 JSON 给 server.mjs。

本脚本绝不下单、不改单、不平仓，只读取 history_deals_get / history_orders_get。
字段口径与旧版《交易复盘工具》一致：时间一律换算成北京时间字符串，盈亏为账户货币。

用法：
    python mt5_deals.py --days 30
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from typing import Any

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass


def emit(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))


def _last_sunday(year: int, month: int) -> datetime:
    d = datetime(year, month, 28)
    while (d + timedelta(days=1)).month == month:
        d += timedelta(days=1)
    while d.weekday() != 6:
        d -= timedelta(days=1)
    return d


def eu_dst_offset_at(local_naive: datetime) -> int:
    """给定“服务器墙上时间”（naive），返回该时刻应减去的偏移小时数：欧洲夏令时 +3，其余 +2。"""
    year = local_naive.year
    start = _last_sunday(year, 3).replace(hour=1)
    end = _last_sunday(year, 10).replace(hour=1)
    return 3 if start <= local_naive < end else 2


def eu_dst_offset() -> int:
    """IC Markets 服务器时区：欧洲夏令时 +3，其余 +2。"""
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    return eu_dst_offset_at(now)


def server_offset_hours(mt5: Any) -> int:
    """服务器时区（小时）。行情开着就用实时报价推算；休市时报价是旧数据，改用夏令时规则。"""
    for symbol in ("EURUSD", "US500", "XAUUSD"):
        try:
            tick = mt5.symbol_info_tick(symbol)
            if not tick or not tick.time:
                continue
            if time.time() - tick.time > 600:  # 报价 10 分钟没动 = 休市，不可信
                continue
            srv = datetime.fromtimestamp(tick.time, timezone.utc).replace(tzinfo=None)
            real = datetime.now(timezone.utc).replace(tzinfo=None)
            off = round((srv - real).total_seconds() / 3600.0)
            if 1 <= off <= 4:
                return int(off)
        except Exception:
            pass
    return eu_dst_offset()


def to_bj(ts: int, off: int) -> datetime:
    """MT5 时间戳（服务器时间当 UTC）→ 北京时间。"""
    return (datetime.fromtimestamp(ts, timezone.utc).replace(tzinfo=None)
            - timedelta(hours=off) + timedelta(hours=8))


def find_terminal() -> str | None:
    for candidate in (
        os.environ.get("MT5_TERMINAL_PATH"),
        r"C:\Program Files\MetaTrader 5\terminal64.exe",
    ):
        if candidate and os.path.isfile(candidate):
            return candidate
    return None


def calc_r(net, entry, sl, risk_per_price):
    if net is None or entry is None or not sl:
        return None, None
    d = abs(entry - sl)
    if d <= 0 or not risk_per_price:
        return None, None
    risk = d * risk_per_price
    if risk <= 0:
        return None, None
    return risk, net / risk


def sync(days: int) -> dict[str, Any]:
    try:
        import MetaTrader5 as mt5  # type: ignore
    except Exception as exc:  # pragma: no cover
        return {"ok": False, "msg": "未安装 MetaTrader5 Python 包：%s" % exc}

    path = find_terminal()
    try:
        ok = mt5.initialize(path=path) if path else mt5.initialize()
    except Exception as exc:
        return {"ok": False, "msg": "MT5 initialize 异常：%s" % exc}
    if not ok:
        err = mt5.last_error()
        mt5.shutdown()
        return {"ok": False, "msg": "连不上 MT5，请先打开并登录 MT5 终端", "detail": str(err)}

    try:
        account = mt5.account_info()
        off = server_offset_hours(mt5)
        # 与 K 线桥接保持一致：只有实测偏移与欧洲 DST 规则吻合时，才按每笔成交自己的时间戳换算夏令时
        use_dst_rule = off == eu_dst_offset()

        def offset_at(ts: int) -> int:
            if not use_dst_rule:
                return off
            return eu_dst_offset_at(datetime.fromtimestamp(ts, timezone.utc).replace(tzinfo=None))

        # MT5 的时间区间按 UTC 解释；用 UTC 的“现在”算窗口，避免本地时区把起点推后 8 小时
        now_utc = datetime.now(timezone.utc).replace(tzinfo=None)
        to = now_utc + timedelta(days=1)
        frm = to - timedelta(days=days + 1)
        deals = mt5.history_deals_get(frm, to) or []
        orders = mt5.history_orders_get(frm, to) or []
        try:
            open_position_ids = {int(p.ticket) for p in (mt5.positions_get() or [])}
        except Exception:
            open_position_ids = set()

        slmap: dict[int, list[float]] = {}
        tpmap: dict[int, float] = {}
        stops = []
        for order in sorted(orders, key=lambda x: x.time_setup):
            pid = order.position_id or 0
            if order.type in (4, 5) and (order.price_open or 0) > 0:
                stops.append(order)
                if pid:
                    slmap.setdefault(pid, []).append(order.price_open)
            if pid and order.tp and pid not in tpmap:
                tpmap[pid] = order.tp
            if pid and order.sl:
                slmap.setdefault(pid, []).append(order.sl)

        groups: dict[int, list[Any]] = {}
        for deal in deals:
            groups.setdefault(deal.position_id, []).append(deal)

        rows = []
        for pid, ds in groups.items():
            ins = [d for d in ds if d.entry == 0]
            outs = [d for d in ds if d.entry != 0]
            if not ins or not outs:
                continue  # 还在持仓中，等平仓后再记
            vol = sum(d.volume for d in ins) or 1e-9
            vout_total = sum(d.volume for d in outs)
            # 部分平仓：仓位还在（positions_get 仍有这个持仓 id），或已平手数小于总入仓手数。
            # 这时记出来的数量/出场价/盈亏都不完整，等全部平掉后再入账（同 ext_id 会被覆盖为最终结果）。
            if pid in open_position_ids or vout_total + 1e-9 < vol:
                continue
            entry = sum(d.price * d.volume for d in ins) / vol
            vout = vout_total or 1e-9
            exitp = sum(d.price * d.volume for d in outs) / vout
            side = "long" if ins[0].type == 0 else "short"
            t0 = min(d.time for d in ins)
            t1 = max(d.time for d in outs)
            try:
                pt = mt5.symbol_info(ins[0].symbol).point or 0.0
            except Exception:
                pt = 0.0
            tol = max(pt * 5, abs(entry) * 1e-5)

            def valid(p: float) -> bool:
                if not p:
                    return False
                return p < entry - tol if side == "long" else p > entry + tol

            cand = [p for p in slmap.get(pid, []) if valid(p)]
            sl = 0.0
            if cand:
                sl = min(cand) if side == "long" else max(cand)
            if not sl:
                for d in ds:
                    m = re.search(r"\[?sl[ =:]([\d.]+)", d.comment or "")
                    if m and valid(float(m.group(1))):
                        sl = float(m.group(1))
                        break
            if not sl:
                for d in outs:
                    if getattr(d, "reason", 0) == 4 and valid(d.price):
                        sl = d.price
                        break
            if not sl:
                c2 = [o.price_open for o in stops if o.symbol == ins[0].symbol
                      and t0 <= o.time_setup <= t1 + 120 and valid(o.price_open)]
                if len(c2) == 1:
                    sl = c2[0]

            tp = tpmap.get(pid, 0) or 0
            if not tp:
                for d in ds:
                    m = re.search(r"\[?tp[ =:]([\d.]+)", d.comment or "")
                    if m:
                        tp = float(m.group(1))
                        break
            if not tp:
                for d in outs:
                    if getattr(d, "reason", 0) == 5:
                        tp = d.price
                        break

            gross = sum(d.profit for d in ds)
            comm = sum(d.commission for d in ds)
            swap = sum(d.swap for d in ds)
            net = gross + comm + swap

            rpp = None
            try:
                probe = 1.0 if abs(entry) > 100 else 0.01
                otype = mt5.ORDER_TYPE_BUY if side == "long" else mt5.ORDER_TYPE_SELL
                money = mt5.order_calc_profit(otype, ins[0].symbol, vol, entry, entry + probe)
                if money:
                    rpp = abs(money) / probe
            except Exception:
                rpp = None

            rows.append({
                "ext_id": "MT5:%s" % pid,
                "platform": "MT5",
                "symbol": ins[0].symbol,
                "side": side,
                "qty": round(vol, 4),
                "entry_price": entry,
                "exit_price": exitp,
                "sl": sl or None,
                "tp": tp or None,
                "open_time": to_bj(t0, offset_at(t0)).strftime("%Y-%m-%d %H:%M:%S"),
                "close_time": to_bj(t1, offset_at(t1)).strftime("%Y-%m-%d %H:%M:%S"),
                "profit": round(gross, 2),
                "commission": round(comm, 4),
                "swap": round(swap, 4),
                "net": round(net, 2),
                "risk_per_price": rpp,
                "source": "MT5",
            })

        return {
            "ok": True,
            "rows": rows,
            "account": str(getattr(account, "login", "")) if account else "",
            "server": str(getattr(account, "server", "")) if account else "",
            "offsetHours": off,
        }
    except Exception as exc:
        return {"ok": False, "msg": "同步出错：%s" % exc}
    finally:
        try:
            mt5.shutdown()
        except Exception:
            pass


def main() -> int:
    parser = argparse.ArgumentParser(description="只读：读取 MT5 历史成交")
    parser.add_argument("--days", type=int, default=30)
    args = parser.parse_args()
    emit(sync(max(1, min(365, args.days))))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as exc:
        emit({"ok": False, "msg": "未预期异常：%s" % exc})
        raise SystemExit(1)
