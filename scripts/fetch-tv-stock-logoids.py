# -*- coding: utf-8 -*-
"""查询 TradingView 官方 symbol-search 接口，为币安 TradFi 股票/ETF 取 logo.logoid，
生成 src/live/tv-stock-logoids.ts。只读查询，不改动其它文件。"""
import json
import re
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Origin': 'https://www.tradingview.com',
    'Referer': 'https://www.tradingview.com/',
}
SKIP = {'XAU', 'XAG', 'XPT', 'XPD', 'COPPER', 'NATGAS', 'CL', 'BZ'}


def get_json(url):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=12) as resp:
        return json.loads(resp.read().decode('utf-8', 'replace'))


catalog = get_json('http://127.0.0.1:4173/api/live/catalog')
tradfi = [s for s in catalog['symbols'] if s.get('source') == 'binance' and s.get('group') == 'tradfi']
mapping = {}
for item in tradfi:
    base = re.sub(r'USDT$', '', item['symbol'])
    if base in SKIP:
        continue
    url = f'https://symbol-search.tradingview.com/symbol_search/?text={base}&hl=1&lang=en&domain=production'
    try:
        rows = get_json(url)
    except Exception:
        continue
    clean = lambda s: re.sub(r'<[^>]+>', '', str(s or '')).upper()
    exact = [r for r in rows if clean(r.get('symbol')) == base and r.get('logo', {}).get('logoid')]
    if not exact:
        exact = [r for r in rows if r.get('logo', {}).get('logoid') and r.get('exchange') in ('NASDAQ', 'NYSE', 'AMEX')]
    if exact:
        logoid = str(exact[0]['logo']['logoid'])
        if logoid and '/' not in logoid:
            mapping[base] = logoid

lines = [
    '/**',
    ' * 从 TradingView 官方 symbol-search 接口取到的股票/ETF logo.logoid',
    ' * （根目录 s3-symbol-logo.tradingview.com/<logoid>.svg）。',
    ' * 由 scripts/fetch-tv-stock-logoids.py 按当前币安 TradFi 目录生成；',
    ' * 只收无斜杠的股票/ETF 图标，外汇/金属/指数/加密货币由 symbol-logos.ts 处理。',
    ' */',
    'export const TV_STOCK_LOGOIDS: Readonly<Record<string, string>> = {',
]
for key in sorted(mapping):
    lines.append(f"  {key}: '{mapping[key]}',")
lines.append('};')
dest = ROOT / 'src' / 'live' / 'tv-stock-logoids.ts'
dest.write_text('\n'.join(lines) + '\n', encoding='utf-8')
print(f'查询到股票/ETF logoid: {len(mapping)} / {len(tradfi)} -> {dest}')
