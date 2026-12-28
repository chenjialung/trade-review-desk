#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""只读：用本地离线 OCR（RapidOCR）识别币安“成交/历史成交”截图，打印 JSON 给 server.mjs。

识别结果只是“待确认草稿”：本脚本不做任何入库判断，由前端让用户核对后
再调用 /api/journal/import-rows 落库。图片全程留在本机，不上传任何服务器。

用法：
    python ocr_bridge.py <图片路径>
"""
from __future__ import annotations

import json
import re
import sys
from typing import Any

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

_OCR = None
NUM = r"[-+]?[\d,]*\.?\d+"
FIELD = [("profit", "已实现盈亏"), ("qty", "已平仓量"), ("entry", "开仓价格"),
         ("exit", "平仓均价"), ("roe", "收益率")]


def emit(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))


def ocr_items(path: str) -> list[dict[str, Any]]:
    global _OCR
    if _OCR is None:
        from rapidocr_onnxruntime import RapidOCR  # type: ignore
        _OCR = RapidOCR()
    result, _ = _OCR(path)
    items = []
    for box, txt, score in (result or []):
        xs = [p[0] for p in box]
        ys = [p[1] for p in box]
        items.append({"x": min(xs), "y": min(ys), "x2": max(xs), "y2": max(ys), "t": str(txt).strip(), "s": score})
    return items


def cluster_rows(items: list[dict[str, Any]], tol: float = 9.0) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for it in sorted(items, key=lambda i: (i["y"], i["x"])):
        for r in rows:
            if abs(r["y"] - it["y"]) <= tol:
                r["items"].append(it)
                r["y"] = (r["y"] * (len(r["items"]) - 1) + it["y"]) / len(r["items"])
                break
        else:
            rows.append({"y": it["y"], "items": [it]})
    for r in rows:
        r["items"].sort(key=lambda i: i["x"])
        r["text"] = " ".join(i["t"] for i in r["items"])
    rows.sort(key=lambda r: r["y"])
    return rows


def pnum(text: str | None) -> float | None:
    if text is None:
        return None
    cleaned = str(text).replace(",", "").replace(" ", "")
    m = re.search(NUM, cleaned)
    return float(m.group()) if m else None


def parse_cards(path: str) -> tuple[list[dict[str, Any]], list[str], str]:
    items = ocr_items(path)
    rows = cluster_rows(items)
    out: list[dict[str, Any]] = []
    skipped: list[str] = []
    for i, r in enumerate(rows):
        if "已实现盈亏" not in r["text"].replace(" ", ""):
            continue
        labels: dict[str, dict[str, Any]] = {}
        for it in r["items"]:
            t = it["t"].replace(" ", "")
            for key, kw in FIELD:
                if kw in t:
                    labels[key] = it
        vrow = None
        for j in range(i + 1, min(i + 3, len(rows))):
            if rows[j]["y"] - r["y"] < 55:
                vrow = rows[j]
                break
        if vrow is None:
            continue
        vals: dict[str, str] = {}
        for key, lab in labels.items():
            best, best_dist = None, 1e9
            for it in vrow["items"]:
                dist = abs((it["x"] + it["x2"]) / 2 - (lab["x"] + lab["x2"]) / 2)
                if dist < best_dist:
                    best, best_dist = it, dist
            if best is not None and best_dist < 260:
                vals[key] = best["t"]
        head = None
        for j in range(max(0, i - 3), i):
            if "USDT" in rows[j]["text"].replace(" ", "") or "USDⓈ" in rows[j]["text"]:
                head = rows[j]
        if head is None:
            continue
        htext = head["text"].replace(" ", "")
        m = re.search(r"([A-Z0-9]{2,12}?)USDT", htext)
        if not m:
            continue
        symbol = m.group(1) + "USDT"
        side = "short" if "做空" in htext else ("long" if "做多" in htext else "")
        times = re.findall(r"(\d{1,2}/\d{1,2}/\d{4})(\d{1,2}:\d{2}:\d{2})", htext)

        def fmt(pair: tuple[str, str]) -> str:
            date_part, clock = pair
            mm, dd, yy = date_part.split("/")
            return "%s-%02d-%02d %s" % (yy, int(mm), int(dd), clock)

        open_time = fmt(times[0]) if times else ""
        close_time = fmt(times[1]) if len(times) > 1 else ""
        profit = pnum(vals.get("profit"))
        qty = pnum(vals.get("qty"))
        entry = pnum(vals.get("entry"))
        exitp = pnum(vals.get("exit"))
        if not close_time or entry is None:
            skipped.append(symbol)
            continue
        out.append({
            "platform": "币安",
            "symbol": symbol,
            "side": side,
            "qty": qty,
            "entry_price": entry,
            "exit_price": exitp,
            "sl": None,
            "tp": None,
            "open_time": open_time,
            "close_time": close_time,
            "profit": profit,
            "commission": None,
            "swap": None,
            "net": profit,
            "risk_per_price": qty,
            "source": "币安截图",
            "ext_id": "BN:%s:%s:%s:%s" % (symbol, entry, exitp, open_time),
        })
    full_text = "\n".join(r["text"] for r in rows)
    return out, skipped, full_text


def main() -> int:
    if len(sys.argv) < 2:
        emit({"ok": False, "msg": "缺少图片路径"})
        return 1
    path = sys.argv[1]
    try:
        rows, skipped, text = parse_cards(path)
    except ImportError as exc:
        emit({"ok": False, "msg": "未安装 OCR 依赖（pip install rapidocr-onnxruntime）：%s" % exc})
        return 1
    except Exception as exc:
        emit({"ok": False, "msg": "识别失败：%s" % exc})
        return 1
    emit({"ok": True, "rows": rows, "skipped": skipped, "text": text})
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as exc:
        emit({"ok": False, "msg": "未预期异常：%s" % exc})
        raise SystemExit(1)