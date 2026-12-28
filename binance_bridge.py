#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""只读：从币安 USDⓈ-M 合约公开接口拉取 K 线，打印 JSON 给 server.mjs。

为什么用 Python 而不是 Node 自带 fetch：本机走系统代理（注册表里的 ProxyServer），
Node 的 fetch 不读系统代理会连接超时，Python 的 urllib 会自动读取。

不做任何入库判断：周末过滤、合并都由 server.mjs / 前端处理。
接口：GET /fapi/v1/klines（公开行情，无需 API Key）。

用法：
    python binance_bridge.py --symbols XAUUSDT,CLUSDT --interval 15m --from 1700000000000 --to 1800000000000
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from typing import Any

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

BASE = os.environ.get("BINANCE_BASE", "https://fapi.binance.com").rstrip("/")
LIMIT = 1500
# 1 分钟 K 线一年约 52.5 万根 ≈ 350 页；留足余量，同时防止异常时无限翻页
MAX_PAGES = 800
# 每页之间的小间隔，避免触发币安频率限制（2400 权重/分钟）
PAGE_SLEEP = 0.12
MAX_RETRIES = 5


def emit(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))


def detect_proxy() -> str:
    """返回要用的 HTTP(S) 代理地址（没有则空串）。

    顺序：--proxy 参数 > 环境变量 BINANCE_PROXY / HTTPS_PROXY > Windows 系统代理（注册表）。
    之所以要自己读注册表：Node 的 fetch 不走系统代理，Python 在某些环境下也读不到，
    而这台机器的币安行情必须走代理。
    """
    for key in ("BINANCE_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"):
        value = os.environ.get(key)
        if value:
            return value.strip()
    if sys.platform == "win32":
        try:
            import winreg  # type: ignore

            with winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            ) as key:
                enabled = int(winreg.QueryValueEx(key, "ProxyEnable")[0] or 0)
                server = str(winreg.QueryValueEx(key, "ProxyServer")[0] or "")
            if enabled and server:
# 可能是 "127.0.0.1:7890" 这样的单地址，或 "http=...;https=..." 这样的分协议配置
                if ";" in server or "=" in server:
                    parts = dict(
                        piece.split("=", 1) for piece in server.split(";") if "=" in piece
                    )
                    server = parts.get("https") or parts.get("http") or ""
                if server:
                    return server if server.startswith("http") else f"http://{server}"
        except Exception:
            pass
    return ""


def build_opener(proxy: str) -> urllib.request.OpenerDirector:
    if proxy:
        return urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": proxy, "https": proxy})
        )
    return urllib.request.build_opener()


def get_json(opener: urllib.request.OpenerDirector, url: str, timeout: float = 25.0) -> Any:
    request = urllib.request.Request(
        url,
        headers={"User-Agent": "trade-review-desk/1.0", "Accept": "application/json"},
    )
    last_error: Exception | None = None
    for attempt in range(MAX_RETRIES):
        try:
            with opener.open(request, timeout=timeout) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            last_error = exc
            # 429/418 = 被限流；5xx = 网关/服务端临时错误。两类都按 Retry-After（若有）或指数退避重试。
            # 一次全量拉取要翻 200~350 页，偶尔一页 502 不应该让整个品种作废。
            if exc.code in (429, 418) or 500 <= exc.code < 600:
                if attempt >= MAX_RETRIES - 1:
                    raise
                retry_after = 0.0
                try:
                    retry_after = float(exc.headers.get("Retry-After") or 0)
                except (TypeError, ValueError):
                    retry_after = 0.0
                time.sleep(min(60.0, max(retry_after, 1.5 * (attempt + 1))))
                continue
            raise
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_error = exc
            if attempt >= MAX_RETRIES - 1:
                raise
            time.sleep(1.0 * (attempt + 1))
    raise last_error if last_error else RuntimeError("请求失败")


def fetch_klines(opener: urllib.request.OpenerDirector, symbol: str, interval: str, start: int, end: int) -> list[list[float]]:
    bars: list[list[float]] = []
    cursor = start
    for page in range(MAX_PAGES):
        url = (
            f"{BASE}/fapi/v1/klines?symbol={symbol}&interval={interval}"
            f"&limit={LIMIT}&startTime={cursor}&endTime={end}"
        )
        rows = get_json(opener, url)
        if not isinstance(rows, list) or not rows:
            break
        last_open = cursor
        for row in rows:
            try:
                open_ms = int(row[0])
                last_open = open_ms
                bars.append([
                    open_ms,
                    float(row[1]),
                    float(row[2]),
                    float(row[3]),
                    float(row[4]),
                    float(row[5] or 0),
                ])
            except (TypeError, ValueError, IndexError):
                continue
        if len(rows) < LIMIT:
            break
        if last_open + 1 <= cursor:
            break
        cursor = last_open + 1
        if cursor >= end:
            break
        if PAGE_SLEEP > 0:
            time.sleep(PAGE_SLEEP)
    return bars


def main() -> int:
    parser = argparse.ArgumentParser(description="只读：拉取币安合约 K 线")
    parser.add_argument("--symbols", default="XAUUSDT,CLUSDT")
    parser.add_argument("--interval", default="15m")
    parser.add_argument("--from", dest="start", type=int, default=0)
    parser.add_argument("--to", dest="end", type=int, default=0)
    parser.add_argument("--from-map", dest="from_map", default="{}")
    parser.add_argument("--proxy", dest="proxy", default="")
    args = parser.parse_args()

    symbols = [s.strip().upper() for s in args.symbols.split(",") if s.strip()]
    try:
        from_map = json.loads(args.from_map or "{}")
        if not isinstance(from_map, dict):
            from_map = {}
    except Exception:
        from_map = {}

    proxy = args.proxy.strip() or detect_proxy()
    opener = build_opener(proxy)

    data: dict[str, Any] = {}
    errors: dict[str, str] = {}
    for symbol in symbols:
        start = int(from_map.get(symbol) or args.start or 0)
        if start <= 0:
            errors[symbol] = "缺少起始时间"
            continue
        try:
            bars = fetch_klines(opener, symbol, args.interval, start, args.end)
            data[symbol] = {
                "symbol": symbol,
                "interval": args.interval,
                "count": len(bars),
                "firstTime": bars[0][0] if bars else None,
                "lastTime": bars[-1][0] if bars else None,
                "bars": bars,
            }
        except urllib.error.HTTPError as exc:
            errors[symbol] = f"币安接口返回 HTTP {exc.code}"
        except Exception as exc:
            errors[symbol] = f"请求失败：{exc}"

    emit({"ok": bool(data), "data": data, "errors": errors, "proxy": proxy})
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as exc:
        emit({"ok": False, "data": {}, "errors": {"_": f"未预期异常：{exc}"}})
        raise SystemExit(1)
