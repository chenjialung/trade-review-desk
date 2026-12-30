#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""币安 USDⓈ-M 永续「只读实盘」查询 worker（由 binance_private.mjs 按需启动）。

职责只有一个：把 Node 侧已经签好名的 GET 查询经代理发出去，把币安原始 JSON 原样交回。
- 只允许白名单里的查询路径（持仓 / 挂单 / 账户 / 余额，以及公开的服务器时间接口 /fapi/v1/time）；
- 本文件没有任何下单、撤单、改单、平仓、划转代码，也不接触 API Secret（签名在 Node 侧完成）；
- API Key 只在内存里用于 X-MBX-APIKEY 请求头，不写日志、不落盘。

协议：stdin/stdout JSON 行。
    {"id":1,"cmd":"snapshot","apiKey":"...","requests":[{"path":"/fapi/v3/positionRisk","query":"symbol=XAUUSDT&recvWindow=5000&timestamp=...&signature=..."}]}
"""
from __future__ import annotations

import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stdin.reconfigure(encoding="utf-8")
except Exception:
    pass

import binance_bridge as bb  # 复用 BASE 与代理探测

# 只读白名单：任何不在其中的路径都会被拒绝。
ALLOWED_PATHS = {
    "/fapi/v3/positionRisk",
    "/fapi/v1/openOrders",
    "/fapi/v3/account",
    "/fapi/v3/balance",
    # 公开时间接口：只用于对齐签名时间戳，不涉及账户数据。
    "/fapi/v1/time",
}


def emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def _is_local_base(base: str) -> bool:
    try:
        host = (urllib.parse.urlparse(base).hostname or "").lower()
    except Exception:
        return False
    return host in ("127.0.0.1", "localhost", "::1")


class PrivateSource:
    def __init__(self) -> None:
        self.base = bb.BASE.rstrip("/")
        # 本机回环地址（自动化测试用的 mock 服务）不走代理；其余按系统/环境变量代理访问。
        self.proxy = "" if _is_local_base(self.base) else bb.detect_proxy()
        self.opener = bb.build_opener(self.proxy)

    def get(self, path: str, query: str, api_key: str, timeout: float = 10.0) -> dict[str, Any]:
        if path not in ALLOWED_PATHS:
            return {"ok": False, "status": 0, "code": None, "msg": "不允许的查询路径"}
        if not isinstance(query, str):
            query = ""
        if path != "/fapi/v1/time" and not query:
            return {"ok": False, "status": 0, "code": None, "msg": "缺少查询参数"}
        url = f"{self.base}{path}" + (f"?{query}" if query else "")
        headers = {
            "User-Agent": "trade-review-desk-private/1.0",
            "Accept": "application/json",
        }
        if api_key:
            headers["X-MBX-APIKEY"] = api_key
        req = urllib.request.Request(
            url,
            method="GET",
            headers=headers,
        )
        try:
            with self.opener.open(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", "replace")
                return {"ok": True, "status": int(getattr(resp, "status", 200) or 200), "data": json.loads(raw)}
        except urllib.error.HTTPError as exc:
            body = ""
            try:
                body = exc.read().decode("utf-8", "replace")
            except Exception:
                pass
            code: Any = None
            msg = ""
            try:
                parsed = json.loads(body)
                if isinstance(parsed, dict):
                    code = parsed.get("code")
                    msg = str(parsed.get("msg") or "")
            except Exception:
                msg = body[:200]
            return {"ok": False, "status": int(exc.code or 0), "code": code, "msg": msg}
        except Exception as exc:  # URLError / timeout / 代理失败 / JSON 解析失败
            return {"ok": False, "status": 0, "code": None, "msg": f"{type(exc).__name__}: {exc}"}

    def server_time(self) -> dict[str, Any]:
        """用公开的 /fapi/v1/time 对时，返回币安毫秒时间与请求前后的本机毫秒时间。

        Node 侧据此计算「币安时间 - 本机时间」的偏移量并用于签名时间戳，
        这样本机系统时钟快/慢几秒也不会触发 -1021。
        """
        t0 = int(time.time() * 1000)
        result = self.get("/fapi/v1/time", "", "", timeout=8.0)
        t1 = int(time.time() * 1000)
        if not result.get("ok"):
            return {
                "ok": False,
                "status": result.get("status", 0),
                "code": result.get("code"),
                "msg": result.get("msg") or "币安时间接口不可用",
                "t0": t0,
                "t1": t1,
            }
        data = result.get("data")
        try:
            server_ms = int(data["serverTime"]) if isinstance(data, dict) else None
        except (KeyError, TypeError, ValueError):
            server_ms = None
        if server_ms is None or server_ms <= 0:
            return {
                "ok": False,
                "status": result.get("status", 0),
                "code": None,
                "msg": "币安时间接口返回格式异常",
                "t0": t0,
                "t1": t1,
            }
        return {"ok": True, "serverTime": server_ms, "t0": t0, "t1": t1}

    def snapshot(self, args: dict[str, Any]) -> dict[str, Any]:
        api_key = str(args.get("apiKey") or "").strip()
        if not api_key:
            raise ValueError("缺少 API Key")
        requests = args.get("requests") or []
        if not isinstance(requests, list):
            raise ValueError("requests 格式不正确")
        results: list[dict[str, Any]] = []
        for item in requests[:6]:
            if not isinstance(item, dict):
                continue
            path = str(item.get("path") or "")
            query = str(item.get("query") or "")
            result = self.get(path, query, api_key)
            result["path"] = path
            results.append(result)
        return {"results": results, "proxy": self.proxy, "at": int(time.time() * 1000)}


def main() -> int:
    source = PrivateSource()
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
            if cmd == "ping":
                data: Any = {"pong": True, "source": "binance-private"}
            elif cmd == "time":
                data = source.server_time()
            elif cmd == "snapshot":
                data = source.snapshot(request)
            else:
                raise ValueError(f"未知命令：{cmd}")
            emit({"id": req_id, "ok": True, "data": data})
        except Exception as exc:
            emit({"id": req_id, "ok": False, "error": f"{type(exc).__name__}: {exc}"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
