@echo off
chcp 65001 >nul
title 复盘台 - 本地交易复盘
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [错误] 没有找到 Node.js，请先安装 Node.js 22 或更高版本。
  echo.
  pause
  exit /b 1
)

if not exist "dist\index.html" (
  echo  第一次启动：正在构建界面，请稍候...
  call npm run build
  if errorlevel 1 (
    echo.
    echo  [错误] 构建失败，请把上面的报错发给助手。
    pause
    exit /b 1
  )
)

echo.
echo  正在启动复盘台...
echo  （这个黑色窗口就是本地服务，用的时候别关；关闭窗口即停止服务）
echo.
node server.mjs --open
if errorlevel 1 pause
