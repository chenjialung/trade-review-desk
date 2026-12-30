#requires -Version 5.1
<#
  实时看盘「一键就绪」：只确保本机 MT5 已打开。
  不启动、不重启、不改写任何代理设置，也不涉及任何交易操作。
  查找 MT5 的顺序：环境变量 MT5_EXE_PATH → 开始菜单里的 MetaTrader 快捷方式 → 常见安装目录。
  由 server.mjs 的 /api/live/prepare 调用，stdout 只输出一行 JSON。
#>
param(
  [int]$Mt5WaitSec = 18
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
try { $OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}

$steps = New-Object System.Collections.ArrayList
function Add-Step([string]$text) { [void]$steps.Add($text) }

function Resolve-ShortcutTarget([string]$lnkPath) {
  if (-not $lnkPath -or -not (Test-Path -LiteralPath $lnkPath)) { return $null }
  try {
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($lnkPath)
    if ($shortcut.TargetPath) { return [string]$shortcut.TargetPath }
  } catch { }
  return $null
}

function Find-Mt5Exe {
  if ($env:MT5_EXE_PATH -and (Test-Path -LiteralPath $env:MT5_EXE_PATH)) { return $env:MT5_EXE_PATH }

  $common = New-Object System.Collections.ArrayList
  if ($env:ProgramFiles) { [void]$common.Add((Join-Path $env:ProgramFiles 'MetaTrader 5\terminal64.exe')) }
  if (${env:ProgramFiles(x86)}) { [void]$common.Add((Join-Path ${env:ProgramFiles(x86)} 'MetaTrader 5\terminal64.exe')) }
  foreach ($candidate in $common) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }

  $menuRoots = @(
    (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'),
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs')
  )
  foreach ($root in $menuRoots) {
    if (-not $root -or -not (Test-Path -LiteralPath $root)) { continue }
    $links = Get-ChildItem -LiteralPath $root -Recurse -Filter *.lnk -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match 'MetaTrader|MT5' }
    foreach ($lnk in $links) {
      $target = Resolve-ShortcutTarget $lnk.FullName
      if ($target -and (Split-Path -Leaf $target) -eq 'terminal64.exe' -and (Test-Path -LiteralPath $target)) { return $target }
    }
  }
  return $null
}

function Start-Mt5([string]$exePath) {
  $workDir = Split-Path -Parent $exePath
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exePath
  $psi.WorkingDirectory = $workDir
  $psi.UseShellExecute = $true
  [void][System.Diagnostics.Process]::Start($psi)
}

$mt5Ready = $false
$mt5Started = $false
$fatal = $null

try {
  # MT5：没运行则启动；已运行则保持不动
  $mt5Procs = @(Get-Process -Name 'terminal64' -ErrorAction SilentlyContinue)
  $mt5Ready = $mt5Procs.Count -gt 0
  if (-not $mt5Ready) {
    $mt5Exe = Find-Mt5Exe
    if ($mt5Exe) {
      Add-Step 'MT5 未运行，正在打开…'
      try {
        Start-Mt5 $mt5Exe
        $mt5Started = $true
      } catch {
        Add-Step ('打开 MT5 失败：' + $_.Exception.Message)
      }
      $deadline = (Get-Date).AddSeconds($Mt5WaitSec)
      while ((Get-Date) -lt $deadline) {
        if (@(Get-Process -Name 'terminal64' -ErrorAction SilentlyContinue).Count -gt 0) { $mt5Ready = $true; break }
        Start-Sleep -Milliseconds 400
      }
    } else {
      Add-Step '找不到 MT5 程序（terminal64.exe），请设置环境变量 MT5_EXE_PATH 后重试'
    }
  }
} catch {
  $fatal = $_.Exception.Message
}

$result = [ordered]@{
  ok = [bool]($mt5Ready -and -not $fatal)
  mt5 = [ordered]@{
    ready = [bool]$mt5Ready
    started = [bool]$mt5Started
  }
  steps = @($steps)
  error = $fatal
  ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
}
try {
  $json = $result | ConvertTo-Json -Depth 6 -Compress
  [Console]::Out.WriteLine($json)
} catch { }
