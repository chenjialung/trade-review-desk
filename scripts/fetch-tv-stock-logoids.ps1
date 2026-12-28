# 查询 TradingView 官方 symbol-search 接口，为币安 TradFi 股票/ETF 品种取 logo.logoid，
# 生成 src/live/tv-stock-logoids.ts。只做只读查询，不改动其它文件。
$ErrorActionPreference = 'Continue'
$h = @{
  'User-Agent' = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  'Origin' = 'https://www.tradingview.com'
  'Referer' = 'https://www.tradingview.com/'
}
$root = Split-Path -Parent $PSScriptRoot
$catalog = (Invoke-WebRequest -Uri 'http://127.0.0.1:4173/api/live/catalog' -UseBasicParsing -TimeoutSec 25).Content | ConvertFrom-Json
$tradfi = @($catalog.symbols | Where-Object { $_.source -eq 'binance' -and $_.group -eq 'tradfi' })

$map = @{}
foreach ($item in $tradfi) {
  $sym = [string]$item.symbol
  $base = $sym -replace 'USDT$', ''
  if ($base -eq 'XAU' -or $base -eq 'XAG' -or $base -eq 'XPT' -or $base -eq 'XPD' -or $base -eq 'COPPER' -or $base -eq 'NATGAS' -or $base -eq 'CL' -or $base -eq 'BZ') { continue }
  $url = "https://symbol-search.tradingview.com/symbol_search/?text=$base&hl=1&lang=en&domain=production"
  try {
    $j = (Invoke-WebRequest -Uri $url -Headers $h -UseBasicParsing -TimeoutSec 10).Content | ConvertFrom-Json
    $exact = @($j | Where-Object { ($_.symbol -replace '<[^>]+>', '').ToUpper() -eq $base -and $_.logo -and $_.logo.logoid })
    if ($exact.Count -eq 0) { $exact = @($j | Where-Object { $_.logo -and $_.logo.logoid -and $_.exchange -in @('NASDAQ','NYSE','AMEX') }) }
    if ($exact.Count -gt 0) {
      $logoid = [string]$exact[0].logo.logoid
      if ($logoid -and $logoid -notmatch '/') { $map[$base] = $logoid }
    }
  } catch { }
}
"查询到股票/ETF logoid: $($map.Count) / $($tradfi.Count)"
$keys = @($map.Keys | Sort-Object)
$lines = @()
$lines += '/**'
$lines += ' * 从 TradingView 官方 symbol-search 接口取到的股票/ETF logo.logoid（根目录 s3-symbol-logo.tradingview.com/<logoid>.svg）。'
$lines += ' * 由 scripts/fetch-tv-stock-logoids.ps1 按当前币安 TradFi 目录生成；只收无斜杠的股票/ETF 图标，'
$lines += ' * 外汇国旗/金属/指数/加密货币由 src/live/symbol-logos.ts 的通用规则处理。'
$lines += ' */'
$lines += 'export const TV_STOCK_LOGOIDS: Readonly<Record<string, string>> = {'
foreach ($k in $keys) { $lines += "  $k`: '$($map[$k])'," }
$lines += '};'
$dest = Join-Path $root 'src\live\tv-stock-logoids.ts'
[System.IO.File]::WriteAllLines($dest, $lines, (New-Object System.Text.UTF8Encoding($false)))
"已写入: $dest"
