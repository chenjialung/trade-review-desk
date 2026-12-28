<p align="center">
  <img src="assets/icon-256.png" width="112" alt="复盘台图标" />
</p>

<h1 align="center">复盘台 · Trade Review Desk</h1>

<p align="center">本机运行、只读行情、认真复盘 —— 一个给个人交易者用的桌面看盘与复盘工作台。</p>

<p align="center"><sub>Windows 桌面应用 · MT5 + 币安 · 实时看盘 / 历史回放 / 交易日志 / 价格提醒</sub></p>

## 这是什么

**复盘台**是一个跑在自己电脑上的交易复盘 / 实时看盘工具，不是网页托管服务，也不是自动交易机器人：

- 行情只读：MT5 只读历史 K 线与成交；币安只读公开行情，以及（可选）只读账户持仓 / 挂单。**不做任何下单、改单、平仓操作。**
- 数据本地：K 线缓存、画线、自选、交易日志、复盘笔记、提醒配置、窗口状态全部保存在本机 `userdata/`，不上传云端。
- 桌面 + 浏览器双形态：本地打包后可双击 `复盘台.exe`（原生 WebView2 窗口），也可以 `node server.mjs` 后用浏览器访问 `http://127.0.0.1:4173/`。
- 开箱即看：仓库保留已构建的前端 `dist/` 与完整 Windows 启动器源码；克隆后即可运行浏览器形态，也可以按下方步骤重新打包桌面 exe。

## 功能一览

### 实时看盘
- **MT5 + 币安** 两个行情源：MT5 外汇 / 黄金 / 白银 / 原油 / 指数（按本机 MT5 目录），币安 USDⓈ-M 永续合约（小时 / 日线涨跌幅、24h 成交额、品种图标）。
- 多品种自选列表：默认分「当前关注 · 波段交易区」「待观察区」两组，支持**拖动品种排序、跨分组拖动、拖动分组标题调整分组顺序**、隐藏/展开分组，状态持久保存。
- 图表功能：1m / 5m / 15m / 30m / 1H / 4H / 1D 周期切换，EMA20，均线极简图例（品种名 + 涨幅%），US500 只显示美股常规交易时段（纽约 09:30–16:00，自动夏令时）。
- 画线工具：趋势线、水平线、平行通道、矩形、斐波那契回撤/扩展、多头/空头仓位、文本、画笔、测量等；支持选中后按 `Delete` 删除、`Ctrl+Z` / `Ctrl+Y` 撤销重做、右键改样式。
- 图表样式：深色主题 / 浅色纯白主题；黑白 K 线模式（TradingView 风格空心白蜡烛 + 细黑描边 + 墨黑阴线）；右键菜单可切换成交量、EMA20、黑白 K 线、品种栏、工具条等。
- 价格提醒：按品种 + 方向 + 目标价设置，支持桌面通知 / 提示音，可选微信推送（Server酱 Turbo / PushPlus，需自行配置，不随仓库附带）。

### 币安实盘只读层（可选）
- 在实时看盘的「币安实盘」里填入**只读** API Key 后，可在图上画出币安 USDⓈ-M 永续的持仓线与挂单线。
- 只调用持仓 / 挂单查询接口；密钥仅保存在本机 `userdata/binance-private.json`，不进入代码仓库或任何对话框、日志。

### 历史复盘
- 本地 K 线库（IndexedDB）+ 多品种历史复盘图表：EMA20、时段标记、交易记录叠加（入场/出场箭头与持仓区间）、K 线逐根回放、回放进度记忆。
- 画线默认模板：调整过的线型 / 颜色 / 斐波那契级别会记住，下次新画同类工具沿用。
- 支持从 MT5 更新历史数据，也支持 CSV 导入 / 合并。

### 交易日志与复盘笔记
- 顶部「交易日志」：SQLite 本地存储，记录每笔交易的品种、方向、入场/出场、止损、止盈、仓位、盈亏、R 倍数、策略/形态、截图、笔记。
- 自动统计：已平仓笔数、胜率、盈亏比、Profit Factor、期望值、平均 R、最大回撤、最长连亏、当前连胜/连亏，并按品种 / 策略 / 星期分组。
- 支持导出复盘报告 Markdown、JSON 备份导出/导入；内置 `journal-core`（纯 TypeScript 统计内核，零运行时依赖）。

### 桌面体验
- 打包后的 `复盘台.exe` 默认直接进入实时看盘（`?view=live`）。
- 记住上次关闭时的窗口位置、大小、是否最大化；窗口标题栏固定白底深蓝字。
- WebView2 后台不降频（最小化 / 遮挡时行情仍刷新）。
- 桌面图标与网页 favicon：白底圆角方块 + 三根由浅到深的蓝色 K 线（`#93c5fd → #3b82f6 → #1d4ed8`），极简白蓝。

## 数据与隐私（重要）

**本仓库只包含已清理的程序源码、通用脚本、静态资源、构建产物和说明文档；不包含个人数据、账户信息、API 密钥或本机运行配置。**

以下内容仅保存在本机（或本机私有备份中），不会进入仓库，请勿提交或分享：

| 路径 | 内容 |
| --- | --- |
| `userdata/` | 全部本机数据：交易日志数据库 `交易复盘.db`、`webview/`（画线、自选、主题等 localStorage）、`binance-private.json`（只读 API Key / Secret）、`alerts.json` / `alert-channels.json`、窗口状态、日志、复盘图 |
| `backup/`、`backups/`、`build-exe/`、`node_modules/`、`__pycache__/` | 本地备份、构建中间产物与依赖缓存（可重新生成） |
| `docs/`、`artifacts/`、`_research/`、个人报告 | 本机开发记录、测试截图与研究资料 |

- 公开树已移除开发者本机路径、私人代理启动脚本与真实界面截图（截图会暴露自选品种和界面布局）；`live_launcher.mjs` 仅保留兼容占位。公开版不会自动启动或重启任何代理程序，请自行准备 MT5 终端与网络环境，其余看盘、复盘、日志、提醒功能不受影响。
- 运行后的一切数据都在你自己的电脑上；删除 `userdata/` 即恢复出厂空状态（**不可恢复，先备份**）。
- 项目目前仅做行情查看、记录、统计和提醒，不构成投资建议，也不提供任何交易执行功能。

## 技术栈

| 层 | 技术 |
| --- | --- |
| 前端 | TypeScript + Vite 7、原生 DOM（无框架）、[TradeCanvas](https://github.com/bonguynvan/tradecanvas) `@tradecanvas/chart` 3.16.0 |
| 本地服务 | Node.js ≥ 22（ESM、内置 `node:sqlite`、`node:http`） |
| 桌面窗口 | Python 3.12 + pywebview / Microsoft Edge WebView2；PyInstaller 单文件打包 |
| 行情桥接 | Python：`MetaTrader5`、标准库 `urllib`（币安公开行情 / 只读私有接口，自动读取系统代理）；`Pillow`（图标生成）、可选 RapidOCR（截图识别） |
| 交易日志内核 | 本仓库 `journal-core/`（纯 TypeScript，`review-journal-core`，零运行时依赖） |
| 测试 | Playwright（系统 Chrome headless）端到端脚本，位于 `scripts/test-*.mjs` |

## 目录结构

```text
交易复盘/
├─ launcher.py                 # 桌面启动器（WebView2 窗口、窗口记忆、白色标题栏、自动拉起本地服务）
├─ server.mjs                  # 本地 HTTP 服务：静态页面 + /api/*（行情、交易日志 SQLite、提醒）
├─ live_service.mjs            # 实时行情 worker 管理（MT5 / 币安两个 Python worker）
├─ live_worker.py              # MT5 / 币安实时 K 线与报价
├─ live_launcher.mjs           # 「一键就绪」兼容占位（公开版不含本机代理启动配置）
├─ mt5_bridge.py / mt5_deals.py# 历史 K 线 / 历史成交（只读）
├─ binance_bridge.py           # 币安公开行情 K 线（只读，自动识别系统代理）
├─ binance_private.mjs / binance_private_worker.py # 币安只读实盘（持仓 / 挂单查询）
├─ alert_service.mjs / alert_notify.py # 价格警报引擎与桌面通知
├─ ocr_bridge.py               # 可选：币安成交截图本地 OCR（RapidOCR）
├─ src/                        # 前端源码（main.ts、live/live-panel.ts、pure-white-chart.ts …）
├─ src/live/monochrome-candle-outline.ts # 黑白空心蜡烛描边插件
├─ journal-core/               # 本地交易日志统计内核（review-journal-core）
├─ scripts/                    # 图标生成、E2E 测试、开发辅助脚本
├─ assets/ public/             # 应用图标、favicon、币安品种图标（public/crypto-icons）
├─ dist/                       # 已构建前端（可 npm run build 重新生成）
├─ index.html / package.json / tsconfig.json / vite.config.ts
└─ requirements.txt            # Python 依赖清单（复盘台.exe 为本地打包产物，不随源码仓库追踪）
```

> `userdata/`、`backup/` 等私有目录不在仓库内；首次运行会自动创建。

## 快速开始（Windows 10/11）

### 环境要求
- **Node.js 22 或更高**（推荐 22 LTS / 24+；本项目用到了内置 `node:sqlite`；桌面版仍需本机可用的 Node.js）
- **Python 3.12 64 位**（运行 Python 桥接与桌面启动器源码；直接运行打包好的 `复盘台.exe` 不需要另装 Python，但仍需要 Node.js）
- **Microsoft Edge WebView2 Runtime**（Win11 通常已自带；Win10 可从微软官网安装）
- 可选：本机 MT5 终端（用于 MT5 品种与成交同步）；能访问币安公开接口的网络（或本机代理，Python `urllib` 会自动读取系统代理）

### 安装与运行（源码方式）

```powershell
git clone <你的仓库地址> trade-review-desk
cd trade-review-desk

# 1) 前端依赖与构建
npm install
npm run build

# 2) Python 依赖（建议在虚拟环境里安装）
python -m pip install -r requirements.txt

# 3) 启动桌面窗口（会复用/启动本地服务 127.0.0.1:4173）
python launcher.py
```

也可以只启动本地服务后用浏览器：

```powershell
node server.mjs            # http://127.0.0.1:4173/
```

- 浏览器根地址 `http://127.0.0.1:4173/` 打开历史复盘页；`http://127.0.0.1:4173/?view=live` 自动进入实时看盘。
- 桌面 exe 启动固定使用 `?view=live`，打开即是实时看盘。

### 可选配置（按需）

| 目的 | 做法 |
| --- | --- |
| 本机 MT5 路径不同 | 设置环境变量 `MT5_TERMINAL_PATH=C:\你的路径\terminal64.exe`（Python 桥接使用）；也可按需修改 `mt5_bridge.py` / `mt5_deals.py` 的候选路径 |
| Python 不在 PATH | 设置环境变量 `PYTHON_PATH=C:\...\python.exe` |
| 改本地端口 / 仅本机访问 | `server.mjs` 支持 `HOST`、`PORT`；桌面版默认固定 `127.0.0.1:4173` |
| 数据目录搬家 | `REVIEW_DB_PATH`（交易日志数据库路径）、`REVIEW_CHARTS_DIR`（复盘图目录） |
| 币安实盘只读层 | 启动后在实时看盘顶栏点「币安实盘」，按弹层提示填入**只读** API Key / Secret（仅保存在本机 `userdata/binance-private.json`，不会上传） |
| 微信推送（可选） | 在价格警报的推送配置里选择 Server酱 Turbo 或 PushPlus 并填写自己的 SendKey / Token；不配置则只使用本地桌面提醒 / 提示音 |

### 重新打包桌面 exe

```powershell
python scripts/make_icons.py
python -m PyInstaller --noconfirm --clean --onefile --windowed --name "复盘台" `
  --icon "$PWD\assets\icon.ico" --distpath "$PWD\build-exe\dist" `
  --workpath "$PWD\build-exe\work" --specpath "$PWD\build-exe" `
  --collect-all webview --collect-all clr_loader --collect-all pythonnet `
  --hidden-import webview.platforms.edgechromium --hidden-import webview.platforms.winforms `
  "$PWD\launcher.py"
Copy-Item "build-exe\dist\复盘台.exe" ".\复盘台.exe" -Force
```

> 本仓库的 `launcher.py` 里为 Windows 标题栏白色做了 DWM 设置，并依赖 `pywebview` 的 WinForms/EdgeChromium 后端；`pywebview` 升级后若后台参数或标题栏行为变化，请重新检查 `launcher.py` 的 `apply_white_title_bar` 与 `install_webview_restore_guard`。

## 测试

测试脚本需要本地服务已在 `http://127.0.0.1:4173/` 运行（部分实时看盘用测试需要 MT5 终端和网络；只涉及前端样式的可以离线运行，连接状态会显示连接中/重连中但不影响断言）：

```powershell
$env:REVIEW_DESK_URL = "http://127.0.0.1:4173/"

node scripts/test-light-pure-white.mjs       # 浅色纯白背景 + K 线原色 + 黑白模式 + 深色不受影响
node scripts/test-symbol-icons-mono.mjs      # 品种图标、黑白空心蜡烛与描边插件
node scripts/test-live-minimal-text.mjs      # 极简界面文字 / 图标显示
node scripts/test-drawing-undo-redo.mjs      # 画线撤销重做
node scripts/test-delete-selected-drawings.mjs # 选中画线 Delete 删除
node scripts/test-live-mode.mjs              # 实时看盘端到端主流程
```

## 备份与恢复

**私有数据（自己备份，不要上传）：**

1. 关闭复盘台，让它把 localStorage / 回放进度落盘。
2. 备份 `userdata/` 整个文件夹（至少备份 `交易复盘.db`、`binance-private.json`、`alerts*.json`；`webview/` 里是画线、自选、主题等所有界面设置）。
3. 恢复时把 `userdata/` 放回项目根目录即可；数据库和策略配置立即可用。

**程序源码：** 从 GitHub 重新克隆，或解压本地备份 zip，执行 `npm install && npm run build`；已有 `dist/` 与 `复盘台.exe` 时可直接运行。

**自动化参考：** 仓库里的 [`scripts/backup_local.py`](scripts/backup_local.py) 可按时间戳生成本机完整快照、ZIP 与 SHA-256 清单；它只读写本机目录，不会上传任何内容。

## 已知限制

- 仅支持 **Windows**（MT5 桥接与 WebView2 桌面版都是 Windows 专属）；行情来源依赖本机 MT5 终端或网络访问币安，断网/券商维护/休市时相应品种不可用。
- 公开版不附带作者本机的一键启动代理脚本；「实时看盘」仍可直接打开，但需先自行启动 MT5 / 网络代理。
- 只读工具：不下单、不改单、不平仓、不接管账户；币安实盘层仅根据持仓/挂单画线，需自行使用**只读** API Key。
- 多用户 / 多显示器高 DPI 边界情况未做完整覆盖；窗口位置会在显示器变化时自动回退到主屏。
- 交易日志统计口径以 `journal-core` 文档和源码为准；历史数据与实时数据来自不同源时可能存在秒级/微小差异。
- 本项目为个人自用工具，按现状提供，不附带任何明示或暗示担保；行情数据与第三方服务请遵守各自条款。

---

**如果这个项目帮到了你**：欢迎点一个 Star，或把它当作自己交易复盘的起点继续改造。
