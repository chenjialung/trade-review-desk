#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""MT5 实时服务器时区偏移回归（不需要登录 MT5，纯逻辑 + 可选真实报价）。

覆盖：
1. 某个品种报价恰好陈旧 1 小时时，server_offset_hours 不再被它带偏（多品种投票）。
2. 实时 worker 启动时若错误缓存了偏移，_calibrate_offset_from_rates 能立刻用 15m/1H 原始 K 线纠正。
3. _utc_ms 用 DST 规则换算后，最新 K 线时间不会落到未来。
"""
from __future__ import annotations

import datetime as dt
import sys
import time
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import mt5_bridge as bridge  # noqa: E402
import live_worker as lw  # noqa: E402

results: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: object = "") -> None:
    results.append((name, bool(ok), str(detail)))
    print(("PASS  " if ok else "FAIL  ") + name + (f"  {detail}" if detail != "" else ""))


class FakeMT5:
    def __init__(self, ticks: dict[str, float]) -> None:
        self.ticks = ticks

    def symbol_info_tick(self, symbol: str):
        ts = self.ticks.get(symbol)
        return types.SimpleNamespace(time=int(ts)) if ts is not None else None


def main() -> None:
    now = time.time()
    dst = bridge.eu_dst_offset()
    stale = dst - 1 if dst > 1 else dst + 1

    # 1) EURUSD 报价落后 1 小时，US500 / XAUUSD 新鲜 → 应按多数票返回正确偏移
    fake = FakeMT5({
        "EURUSD": now + stale * 3600,
        "US500": now + dst * 3600,
        "XAUUSD": now + dst * 3600,
    })
    off = bridge.server_offset_hours(fake)
    check("1_陈旧报价不再把偏移带偏一小时", off == dst, f"got={off} expected={dst}")

    # 2) 全部品种都新鲜 → 返回正确偏移
    fresh_fake = FakeMT5({s: now + dst * 3600 for s in ("EURUSD", "US500", "XAUUSD", "GBPUSD", "USDJPY")})
    off_fresh = bridge.server_offset_hours(fresh_fake)
    check("2_全部报价新鲜时返回当前偏移", off_fresh == dst, f"got={off_fresh} expected={dst}")

    # 3) worker 缓存了错误偏移（少一小时）→ 用 15m 原始 K 线立即纠正
    for tf, tf_sec in (("15m", 900), ("1H", 3600)):
        raw_last = int((now + dst * 3600) // tf_sec * tf_sec)
        src = lw.Mt5Source()
        src.offset_hours = stale
        src.use_dst_rule = False
        src._calibrate_offset_from_rates([{"time": raw_last - tf_sec}, {"time": raw_last}], tf, now)
        converted = src._utc_ms(raw_last)
        age = now - converted / 1000.0
        check(
            f"3_{tf}_错误缓存偏移可被最新K线纠正",
            src.offset_hours == dst and -120 <= age < tf_sec + 120,
            f"offset={src.offset_hours} expected={dst} age={age:.1f}s tf={tf_sec}s",
        )

    # 4) 已经是正确偏移时不乱改
    raw_last = int((now + dst * 3600) // 900 * 900)
    src = lw.Mt5Source()
    src.offset_hours = dst
    src.use_dst_rule = True
    src._calibrate_offset_from_rates([{"time": raw_last - 900}, {"time": raw_last}], "15m", now)
    check("4_正确偏移保持不变", src.offset_hours == dst and src.use_dst_rule, f"offset={src.offset_hours} dst_rule={src.use_dst_rule}")

    # 5) DST 规则换算后的最新 K 线起点在合理窗口（不落在未来）
    raw_now = int(now + dst * 3600)
    converted_now = src._utc_ms(raw_now) / 1000.0
    check("5_换算后时间不落到未来", abs(converted_now - now) <= 3, f"diff={converted_now - now:.2f}s")

    failed = [r for r in results if not r[1]]
    print(f"\n==== {len(results) - len(failed)}/{len(results)} passed ====")
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
