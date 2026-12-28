# 下载「币安交易所图标包」(binance-icons) 的 SVG 到本地 public/crypto-icons。
# 只取当前币安 USDⓈ-M 永续在交易的基础资产与图标包交集，缺失的留空由界面走字母徽章兜底。
$ErrorActionPreference = 'SilentlyContinue'
$h = @{ 'User-Agent' = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36' }
$root = Split-Path -Parent $PSScriptRoot
$dir = Join-Path $root 'public\crypto-icons'
New-Item -ItemType Directory -Force -Path $dir | Out-Null

$info = (Invoke-WebRequest -Uri 'https://fapi.binance.com/fapi/v1/exchangeInfo' -Headers $h -UseBasicParsing -TimeoutSec 25).Content | ConvertFrom-Json
$bases = @($info.symbols | Where-Object { $_.contractType -eq 'PERPETUAL' -and $_.status -eq 'TRADING' } | ForEach-Object { $_.baseAsset.ToLower() } | Sort-Object -Unique)
"币安永续基础资产: $($bases.Count)"

$manifest = (Invoke-WebRequest -Uri 'https://cdn.jsdelivr.net/gh/vadimmalykhin/binance-icons/manifest.json' -UseBasicParsing -TimeoutSec 20).Content | ConvertFrom-Json
$available = @($manifest.crypto | ForEach-Object { $_.symbol.ToLower() })
"图标包可用: $($available.Count)"

$want = @($bases | Where-Object { $available -contains $_ })
"交集待下载: $($want.Count)"

$wc = New-Object System.Net.WebClient
$ok = 0; $fail = 0
foreach ($sym in $want) {
    $url = "https://cdn.jsdelivr.net/gh/vadimmalykhin/binance-icons/crypto/$sym.svg"
    $dest = Join-Path $dir "$sym.svg"
    try {
        $wc.DownloadFile($url, $dest)
        if ((Get-Item $dest).Length -gt 0) { $ok++ } else { $fail++ }
    } catch { $fail++ }
}
$wc.Dispose()
"下载成功: $ok, 失败: $fail"
$files = @(Get-ChildItem $dir -Filter *.svg)
"本地图标总数: $($files.Count), 体积: $([math]::Round((($files | Measure-Object -Property Length -Sum).Sum)/1KB,1)) KB"
