#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""币安「涨幅」按 MT5 口径（相对昨日收盘价的当日涨跌）计算 —— 单元测试（不联网）。

运行：python scripts/test-binance-daily-change.py

覆盖：
  - 券商交易日界（冬令时 UTC+2 / 夏令时 UTC+3）与日期键
  - 从 1 小时 K 线取「交易日界前最后一根」的收盘价作为昨收（含休市/缺数据/异常值）
  - 涨跌幅 = (最新价 - 昨收) / 昨收 × 100，四舍五入 2 位（含涨/跌/平/无效价）
  - 并发补拉、当天缓存不重复拉、跨日自动重拉、失败冷却重试、超时等待不阻塞、落盘缓存读写与过期
"""
from __future__ import annotations

import datetime as dt
import json
import os
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ["BINANCE_DAY_REF_CACHE"] = "0"  # 不读写真实 userdata 缓存

import live_worker as lw  # noqa: E402

RESULTS: list[tuple[str, bool, object]] = []


def check(name: str, ok: bool, detail: object = None) -> None:
    RESULTS.append((name, bool(ok), detail))
    print(("PASS  " if ok else "FAIL  ") + name + ("" if detail is None else "  " + json.dumps(detail, ensure_ascii=False, default=str)))


def ms(year: int, month: int, day: int, hour: int = 0, minute: int = 0, second: int = 0) -> int:
    return int(dt.datetime(year, month, day, hour, minute, second, tzinfo=dt.timezone.utc).timestamp() * 1000)


def ts(year: int, month: int, day: int, hour: int = 0, minute: int = 0) -> float:
    return dt.datetime(year, month, day, hour, minute, tzinfo=dt.timezone.utc).timestamp()


def hour_rows(start_ms: int, count: int, base_close: float = 100.0) -> list[list[float]]:
    """构造 count 根连续 1 小时 K 线：[openTime, open, high, low, close]，收盘价按根递增。"""
    out = []
    for i in range(count):
        c = base_close + i
        out.append([start_ms + i * 3600_000, c - 0.5, c + 0.5, c - 1.0, c, 1000.0])
    return out


def main() -> int:
    # ── 1. 交易日界：冬令时 UTC+2，券商零点 = 前一天 22:00 UTC ──
    now_winter = ts(2026, 12, 23, 9, 0)
    off_w = lw.broker_day_offset_hours(now_winter)
    check("01_冬季偏移为 +2（欧洲冬令时）", off_w == 2, {"offset": off_w})
    check("02_冬季交易日界 = 2026-12-22 22:00 UTC（北京时间 12-23 06:00）", lw.broker_day_start_ms(now_winter, 2) == ms(2026, 12, 22, 22, 0), lw.broker_day_start_ms(now_winter, 2))
    check("03_日期键为券商当地日期 2026-12-23", lw.broker_day_key(now_winter, 2) == "2026-12-23", lw.broker_day_key(now_winter, 2))
    check("04_北京时间 05:59 仍属于前一交易日（12-22）", lw.broker_day_key(ts(2026, 12, 22, 21, 59), 2) == "2026-12-22", lw.broker_day_key(ts(2026, 12, 22, 21, 59), 2))
    check("05_北京时间 06:00 整进入新交易日（12-23）", lw.broker_day_key(ts(2026, 12, 22, 22, 0), 2) == "2026-12-23", lw.broker_day_key(ts(2026, 12, 22, 22, 0), 2))

    # ── 2. 夏令时 UTC+3：券商零点 = 前一天 21:00 UTC ──
    now_summer = ts(2026, 7, 1, 10, 0)
    off_s = lw.broker_day_offset_hours(now_summer)
    check("06_夏季偏移为 +3（欧洲夏令时）", off_s == 3, {"offset": off_s})
    check("07_夏季交易日界 = 2026-06-30 21:00 UTC（北京时间 07-01 05:00）", lw.broker_day_start_ms(now_summer, 3) == ms(2026, 7, 1, 0, 0) - 3 * 3600_000, lw.broker_day_start_ms(now_summer, 3))
    check("08_夏季日期键为 2026-07-01", lw.broker_day_key(now_summer, 3) == "2026-07-01", lw.broker_day_key(now_summer, 3))

    # ── 3. 昨收 = 交易日界前最后一根 1h K 线的收盘价 ──
    cutoff = lw.broker_day_start_ms(now_winter, 2)  # 12-22 22:00 UTC
    rows = hour_rows(cutoff - 24 * 3600_000, 27, base_close=100.0)  # 界前 24 根 + 界后 3 根（今天）
    # 界前最后一根是第 23 根（openTime = cutoff-1h），close = 100 + 23 = 123
    ref = lw.binance_broker_day_ref(rows, cutoff)
    check("09_取界前最后一根 1h K 线收盘价（忽略界后的今天 K 线）", ref == 123.0, {"ref": ref})
    check("10_界前没有多余 K 线也取最后一根（回看 30 小时时界前 27 根）", lw.binance_broker_day_ref(rows[:24], cutoff) == 123.0)
    check("11_恰好从界前 1 小时开始的 K 线计入（openTime < cutoff）", lw.binance_broker_day_ref(rows[23:], cutoff) == 123.0, lw.binance_broker_day_ref(rows[23:], cutoff))
    check("12_从界时刻（=cutoff）开始的 K 线不计入", lw.binance_broker_day_ref(rows[24:], cutoff) is None, lw.binance_broker_day_ref(rows[24:], cutoff))

    # ── 4. 休市（TradFi 股票周末）：界后今天没有 K 线，界前最后一根就是最近收盘 ──
    friday_rows = hour_rows(ms(2026, 12, 18, 14, 0), 6, base_close=200.0)  # 全是界前
    ref_closed = lw.binance_broker_day_ref(friday_rows, cutoff)
    check("13_休市无今日 K 线：取最近一根收盘价（涨幅将约 0，同 MT5）", ref_closed == 205.0, {"ref": ref_closed})

    # ── 5. 异常输入 ──
    check("14_空/非列表/缺字段返回 None", lw.binance_broker_day_ref([], cutoff) is None and lw.binance_broker_day_ref(None, cutoff) is None and lw.binance_broker_day_ref([["x"]], cutoff) is None and lw.binance_broker_day_ref([[cutoff - 1000, 1, 1, 1, "bad"]], cutoff) is None)
    bad_rows = hour_rows(cutoff - 4 * 3600_000, 4)
    bad_rows[-1][4] = 0
    check("15_昨收价为 0 视为无效", lw.binance_broker_day_ref(bad_rows, cutoff) is None)

    # ── 6. 涨跌幅公式与四舍五入（同 MT5：round(x, 2)）──
    val = lw.binance_change_pct(47333.8, 45026.7)
    check("16_上涨：(47333.8-45026.7)/45026.7*100 = +5.12%", val == round((47333.8 - 45026.7) / 45026.7 * 100.0, 2) == 5.12, {"val": val})
    val2 = lw.binance_change_pct(47249.9, 48027.6)
    check("17_下跌为负值并保留 2 位：-1.62%", val2 == round((47249.9 - 48027.6) / 48027.6 * 100.0, 2) == -1.62, {"val": val2})
    check("18_平盘：现价 = 昨收 → 0.0", lw.binance_change_pct(3610.0, 3610.0) == 0.0)
    check("19_无昨收/现价无效返回 None", lw.binance_change_pct(100.0, None) is None and lw.binance_change_pct(None, 100.0) is None and lw.binance_change_pct(0, 100.0) is None and lw.binance_change_pct(100.0, 0) is None)

    # ── 7. 并发补拉 / 缓存 / 跨日 / 失败重试 / 有界等待（假 _fetch_day_ref，不联网）──
    src = lw.BinanceSource()
    offset = lw.broker_day_offset_hours()
    today = lw.broker_day_key(time.time(), offset)
    calls: list[str] = []

    def fake_fetch(sym: str):
        calls.append(sym)
        time.sleep(0.05)
        if sym == "BADUSDT":
            raise RuntimeError("boom")
        return (today, {"AAAUSDT": 100.0, "BBBUSDT": 50.0, "CCCUSDT": 10.0}.get(sym, 20.0))

    src._fetch_day_ref = fake_fetch  # type: ignore[method-assign]
    t0 = time.time()
    src._ensure_day_refs(["AAAUSDT", "BBBUSDT", "CCCUSDT"], 3.0)
    dt1 = time.time() - t0
    check("20_三个品种并发补拉完成并全部缓存", len(src._day_ref) == 3 and set(src._day_ref) == {"AAAUSDT", "BBBUSDT", "CCCUSDT"} and sorted(calls) == ["AAAUSDT", "BBBUSDT", "CCCUSDT"], {"calls": sorted(calls), "sec": round(dt1, 3)})
    check("21_并发：3 个 0.05s 的任务总耗时明显小于串行", dt1 < 0.5, round(dt1, 3))
    check("22_当天再调用不重复请求", (src._ensure_day_refs(["AAAUSDT", "BBBUSDT", "CCCUSDT"], 3.0), len(calls) == 3)[1], {"calls": len(calls)})
    check("23_按昨收算涨幅：AAA 110/100 → +10.0%，BBB 45/50 → -10.0%", src._daily_change_for("AAAUSDT", 110.0) == 10.0 and src._daily_change_for("BBBUSDT", 45.0) == -10.0, [src._daily_change_for("AAAUSDT", 110.0), src._daily_change_for("BBBUSDT", 45.0)])
    check("24_没有参考价的品种返回 None（界面显示 —）", src._daily_change_for("UNKNOWNUSDT", 100.0) is None)

    # 跨日：缓存日期不是今天 → 不拿旧参考价算；ensure 时自动重拉
    src._day_ref["AAAUSDT"] = ("2000-01-01", 999.0)
    stale = src._daily_change_for("AAAUSDT", 110.0)
    calls_before = len(calls)
    src._ensure_day_refs(["AAAUSDT"], 3.0)
    check("25_跨日后旧参考价作废（返回 None），并自动按当天重新拉取", stale is None and len(calls) == calls_before + 1 and src._day_ref["AAAUSDT"][0] == today and src._day_ref["AAAUSDT"][1] == 100.0, {"stale": stale, "calls": len(calls)})

    # 失败：记录冷却，冷却期内不重打；冷却过后再试
    src._ensure_day_refs(["BADUSDT"], 2.0)
    fail_calls = len(calls)
    src._ensure_day_refs(["BADUSDT"], 2.0)
    check("26_拉取失败不抛异常、记入冷却，冷却期内不重复请求", "BADUSDT" in src._day_ref_fail and len(calls) == fail_calls and src._daily_change_for("BADUSDT", 100.0) is None, {"callsDelta": len(calls) - fail_calls})
    src._day_ref_fail["BADUSDT"] = time.time() - lw.BINANCE_DAY_REF_RETRY_SECONDS - 1
    src._ensure_day_refs(["BADUSDT"], 2.0)
    check("27_冷却过后自动重试", len(calls) == fail_calls + 1, {"callsDelta": len(calls) - fail_calls})

    # 有界等待：慢任务超过等待时间就先返回，不把 quotes/catalog 卡住；后台完成后下次自动收下
    src2 = lw.BinanceSource()

    def slow_fetch(sym: str):
        time.sleep(0.9)
        return (today, 77.0)

    src2._fetch_day_ref = slow_fetch  # type: ignore[method-assign]
    t0 = time.time()
    src2._ensure_day_refs(["SLOWUSDT"], 0.15)
    waited = time.time() - t0
    check("28_等待有上限：慢任务不会卡住调用方（0.15s 上限内返回）", waited < 0.6 and "SLOWUSDT" not in src2._day_ref and "SLOWUSDT" in src2._day_ref_futures, {"waited": round(waited, 3)})
    t0 = time.time()
    src2._ensure_day_refs(["SLOWUSDT"], 0.15)
    waited2 = time.time() - t0
    check("29_仍在后台拉取的品种不重复等、不重复请求", waited2 < 0.1 and len(src2._day_ref_futures) == 1, {"waited": round(waited2, 3)})
    time.sleep(1.0)
    src2._ensure_day_refs(["SLOWUSDT"], 0.5)
    check("30_后台完成后自动收进缓存", src2._day_ref.get("SLOWUSDT") == (today, 77.0) and not src2._day_ref_futures, src2._day_ref.get("SLOWUSDT"))

    # ── 8. 落盘缓存（临时目录）──
    with tempfile.TemporaryDirectory() as tmpdir:
        cache_file = os.path.join(tmpdir, "sub", "live-binance-day-ref.json")
        old_path_fn = lw.binance_day_ref_cache_path
        lw.binance_day_ref_cache_path = lambda: cache_file  # type: ignore[assignment]
        old_flag = lw.BINANCE_DAY_REF_CACHE
        lw.BINANCE_DAY_REF_CACHE = True
        try:
            a = lw.BinanceSource()
            a._fetch_day_ref = lambda sym: (today, 321.0)  # type: ignore[method-assign]
            a._ensure_day_refs(["AAAUSDT", "BBBUSDT"], 2.0)
            saved = json.load(open(cache_file, "r", encoding="utf-8"))
            check("31_当天参考价写入落盘缓存（自动建目录）", saved.get("day") == today and saved.get("refs") == {"AAAUSDT": 321.0, "BBBUSDT": 321.0}, saved)

            # 新 worker（模拟关掉实时看盘再打开）：直接读盘，不再发请求
            b = lw.BinanceSource()
            fetched: list[str] = []

            def boom(sym: str):
                fetched.append(sym)
                raise AssertionError("should not fetch when disk cache is valid")

            b._fetch_day_ref = boom  # type: ignore[method-assign]
            b._ensure_day_refs(["AAAUSDT", "BBBUSDT"], 2.0)
            check("32_新 worker 命中当天落盘缓存：0 次网络请求，涨幅直接可算", not fetched and b._daily_change_for("AAAUSDT", 353.1) == 10.0, {"fetched": fetched, "chg": b._daily_change_for("AAAUSDT", 353.1)})

            # 过期（隔天）的落盘缓存不得使用
            with open(cache_file, "w", encoding="utf-8") as fh:
                json.dump({"day": "2000-01-01", "refs": {"AAAUSDT": 999.0}}, fh)
            c = lw.BinanceSource()
            c._fetch_day_ref = lambda sym: (today, 42.0)  # type: ignore[method-assign]
            c._ensure_day_refs(["AAAUSDT"], 2.0)
            check("33_隔天的落盘缓存被忽略并重新拉取", c._day_ref.get("AAAUSDT") == (today, 42.0) and c._daily_change_for("AAAUSDT", 46.2) == 10.0, c._day_ref.get("AAAUSDT"))

            # 损坏的缓存文件不影响使用
            with open(cache_file, "w", encoding="utf-8") as fh:
                fh.write("{not json")
            d = lw.BinanceSource()
            d._fetch_day_ref = lambda sym: (today, 8.0)  # type: ignore[method-assign]
            d._ensure_day_refs(["AAAUSDT"], 2.0)
            check("34_缓存文件损坏时静默重建", d._day_ref.get("AAAUSDT") == (today, 8.0), d._day_ref.get("AAAUSDT"))
        finally:
            lw.binance_day_ref_cache_path = old_path_fn  # type: ignore[assignment]
            lw.BINANCE_DAY_REF_CACHE = old_flag

    failed = [r for r in RESULTS if not r[1]]
    print("\n%d/%d passed" % (len(RESULTS) - len(failed), len(RESULTS)))
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
