# -*- coding: utf-8 -*-
"""复盘台桌面启动器（原生窗口）

双击打包后的 复盘台.exe：
  1. 如果本地服务已在 127.0.0.1:4173 运行则直接复用；否则以无窗口方式启动 node server.mjs；
  2. 用 Windows WebView2（pywebview）打开一个没有地址栏/标签页的独立窗口；
  3. 关闭窗口时，自动结束由本次启动的本地服务。

用 Python 直接运行：python launcher.py
"""
from __future__ import annotations

import ctypes
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

APP_NAME = "复盘台"
HOST = "127.0.0.1"
PORT = 4173
# 桌面版打开即进入实时看盘（实盘）页面；历史复盘页仍可从实时看盘里返回，或在浏览器打开根地址访问。
URL = f"http://{HOST}:{PORT}/?view=live"
HEALTH_URL = f"http://{HOST}:{PORT}/api/health"

# 窗口大小与位置：关闭时写入 userdata/window-state.json，下次启动按最后一次的状态恢复。
WINDOW_STATE_FILE = "window-state.json"
DEFAULT_WINDOW_WIDTH = 1440
DEFAULT_WINDOW_HEIGHT = 900
MIN_WINDOW_WIDTH = 1024
MIN_WINDOW_HEIGHT = 660


def app_root() -> Path:
    """打包后 exe 所在目录；源码运行时是脚本所在目录。"""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


ROOT = app_root()
ICON_PATH = ROOT / "assets" / "icon.ico"
USERDATA = ROOT / "userdata"


def message_box(text: str, error: bool = True) -> None:
    try:
        flags = 0x10 if error else 0x40
        ctypes.windll.user32.MessageBoxW(0, text, APP_NAME, flags)
    except Exception:
        print(text, file=sys.stderr)


def health_ok(timeout: float = 1.0) -> bool:
    try:
        with urllib.request.urlopen(HEALTH_URL, timeout=timeout) as resp:
            if resp.status != 200:
                return False
            data = json.loads(resp.read().decode("utf-8", "replace"))
            return bool(data.get("ok")) and data.get("service") == "trade-review-desk"
    except Exception:
        return False


def port_in_use() -> bool:
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.4)
        return sock.connect_ex((HOST, PORT)) == 0


def find_node() -> str | None:
    found = shutil.which("node")
    if found:
        return found
    candidates = [
        Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "nodejs" / "node.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "nodejs" / "node.exe",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return None


def tail(path: Path, limit: int = 900) -> str:
    try:
        data = path.read_bytes()[-limit:]
        return data.decode("utf-8", "replace").strip()
    except Exception:
        return ""


def start_server(log_file) -> subprocess.Popen:
    node = find_node()
    if not node:
        raise RuntimeError("找不到 Node.js。请先安装 Node.js 22 或更高版本。")
    server_js = ROOT / "server.mjs"
    if not server_js.is_file():
        raise RuntimeError(f"找不到 {server_js}。请保持 复盘台.exe 在项目文件夹里，不要单独移动它。")
    if not (ROOT / "dist" / "index.html").is_file():
        raise RuntimeError("找不到已构建的界面文件 dist/index.html。请先在项目目录运行 npm run build。")

    creationflags = 0
    if os.name == "nt":
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    env = os.environ.copy()
    env.setdefault("PYTHONIOENCODING", "utf-8")
    proc = subprocess.Popen(
        [node, str(server_js)],
        cwd=str(ROOT),
        stdin=subprocess.DEVNULL,
        stdout=log_file,
        stderr=subprocess.STDOUT,
        creationflags=creationflags,
        env=env,
        close_fds=True,
    )
    deadline = time.time() + 20
    while time.time() < deadline:
        if proc.poll() is not None:
            detail = tail(USERDATA / "launcher.log")
            raise RuntimeError("本地服务启动失败。\n" + (detail or f"退出码 {proc.returncode}"))
        if health_ok(0.5):
            return proc
        time.sleep(0.18)
    try:
        proc.terminate()
    except Exception:
        pass
    raise RuntimeError("等待本地服务启动超时（20 秒）。\n" + tail(USERDATA / "launcher.log"))


def stop_server(proc: subprocess.Popen | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        proc.terminate()
        try:
            proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            proc.kill()
    except Exception:
        pass


def find_chrome() -> str | None:
    candidates = [
        Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Google" / "Chrome" / "Application" / "chrome.exe",
        Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "Google" / "Chrome" / "Application" / "chrome.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "Google" / "Chrome" / "Application" / "chrome.exe",
        Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
        Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return None


def install_webview_restore_guard(window) -> None:
    """在最小化/恢复时同步 WebView2 的 IsVisible，避免从 Lume Dock 等外部启动器恢复后白屏/黑屏。

    WebView2 官方文档要求宿主在窗口最小化时把 CoreWebView2Controller.IsVisible 设为 False，
    恢复时设回 True；否则部分外部窗口恢复路径（如 Lume Dock 的 Dock 图标）只恢复了外层 WinForms
    窗口，Chromium 合成层没有重新呈现，窗口会停在背景色空白。
    """
    log_path = USERDATA / "launcher.log"

    def note(message: str) -> None:
        try:
            with open(log_path, "a", encoding="utf-8") as fh:
                fh.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}\n")
        except Exception:
            pass

    def on_shown(*_args) -> None:
        try:
            from System import Action
            from System.Reflection import BindingFlags
            import System.Windows.Forms as WinForms
        except Exception as exc:  # pragma: no cover - 非 Windows 或无 pythonnet 时跳过
            note(f"webview-restore-guard: unavailable ({exc!r})")
            return

        def attach() -> None:
            try:
                form = window.native
                browser = getattr(form, "browser", None)
                wv = getattr(browser, "webview", None)
                if form is None or wv is None:
                    return

                field = wv.GetType().GetField(
                    "_coreWebView2Controller",
                    BindingFlags.Instance | BindingFlags.NonPublic,
                )
                if field is None:
                    note("webview-restore-guard: controller field not found")
                    return

                state = {"last": form.WindowState, "resize": None, "restored": None}

                def sync_visibility() -> None:
                    try:
                        controller = field.GetValue(wv)
                        current = form.WindowState
                        if controller is None:
                            state["last"] = current
                            return
                        was_minimized = state["last"] == WinForms.FormWindowState.Minimized
                        is_minimized = current == WinForms.FormWindowState.Minimized
                        if is_minimized and not was_minimized:
                            controller.IsVisible = False
                        elif was_minimized and not is_minimized:
                            # 部分外部恢复路径不会让 WebView2 自动重新呈现；切换一次 IsVisible 强制重建表面。
                            controller.IsVisible = False
                            controller.IsVisible = True
                            try:
                                controller.NotifyParentWindowPositionChanged()
                            except Exception:
                                pass
                            try:
                                wv.Invalidate()
                                wv.Update()
                            except Exception:
                                pass
                            note("webview-restore-guard: restored")
                        state["last"] = current
                    except Exception as exc:
                        note(f"webview-restore-guard: sync failed ({exc!r})")

                def on_resize(_sender, _args) -> None:
                    sync_visibility()

                state["resize"] = on_resize
                form.Resize += on_resize
                sync_visibility()

                def on_restored(*_a) -> None:
                    try:
                        form.Invoke(Action(sync_visibility))
                    except Exception:
                        pass

                state["restored"] = on_restored
                window.events.restored += on_restored
            except Exception as exc:
                note(f"webview-restore-guard: attach failed ({exc!r})")

        try:
            window.native.Invoke(Action(attach))
        except Exception:
            # 已经在 UI 线程或事件对象尚未就绪时直接尝试一次。
            attach()

    window.events.shown += on_shown


def load_window_state() -> dict | None:
    """读取上次关闭时保存的窗口状态；文件不存在、损坏或数值不合理时返回 None（用默认窗口）。"""
    try:
        # utf-8-sig：容忍外部工具（如 Windows PowerShell 5 的 Set-Content -Encoding UTF8）写入的 BOM
        data = json.loads((USERDATA / WINDOW_STATE_FILE).read_text(encoding="utf-8-sig"))
        if not isinstance(data, dict):
            return None

        def as_int(value) -> int | None:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                return None
            try:
                return int(round(value))
            except (ValueError, OverflowError):
                return None

        width = as_int(data.get("width"))
        height = as_int(data.get("height"))
        if width is None or height is None:
            return None
        if not (MIN_WINDOW_WIDTH <= width <= 8192 and MIN_WINDOW_HEIGHT <= height <= 8192):
            return None
        state: dict = {"width": width, "height": height, "maximized": bool(data.get("maximized"))}
        x = as_int(data.get("x"))
        y = as_int(data.get("y"))
        if x is not None and y is not None and abs(x) <= 30000 and abs(y) <= 30000:
            state["x"] = x
            state["y"] = y
        phys = data.get("physical")
        if isinstance(phys, dict):
            px, py, pw, ph = (as_int(phys.get(key)) for key in ("x", "y", "width", "height"))
            if (
                None not in (px, py, pw, ph)
                and 0 < pw <= 65536 and 0 < ph <= 65536
                and abs(px) <= 60000 and abs(py) <= 60000
            ):
                state["physical"] = {"x": px, "y": py, "width": pw, "height": ph}
        return state
    except Exception:
        return None


def fit_window_rect(physical: dict, screens) -> tuple[int, int, int, int] | None:
    """把保存的物理像素矩形套到当前显示器上：屏幕被拔掉/分辨率变小/大部分在屏幕外时返回 None。"""
    try:
        x = int(physical["x"]); y = int(physical["y"])
        w = max(MIN_WINDOW_WIDTH, int(physical["width"]))
        h = max(MIN_WINDOW_HEIGHT, int(physical["height"]))
    except Exception:
        return None
    best = None
    for screen in screens:
        try:
            area = screen.WorkingArea
            left, top, right, bottom = int(area.Left), int(area.Top), int(area.Right), int(area.Bottom)
        except Exception:
            continue
        if right <= left or bottom <= top:
            continue
        ix = max(0, min(x + w, right) - max(x, left))
        iy = max(0, min(y + h, bottom) - max(y, top))
        visible = ix * iy
        if best is None or visible > best[0]:
            best = (visible, ix, iy, left, top, right, bottom)
    if best is None:
        return None
    _, ix, iy, left, top, right, bottom = best
    # 看得见的区域太小，或者标题栏已经完全跑到屏幕上方/下方（鼠标抓不回来）就放弃，回退到默认居中。
    if ix < 160 or iy < 90:
        return None
    if y < top - 16 or y > bottom - 72:
        return None
    w = max(MIN_WINDOW_WIDTH, min(w, right - left))
    h = max(MIN_WINDOW_HEIGHT, min(h, bottom - top))
    x = min(max(x, left), right - w)
    y = min(max(y, top), bottom - h)
    return (x, y, w, h)


def save_window_state(form, maximized: bool, bounds=None) -> None:
    """把窗口的位置/尺寸（普通状态用当前 Bounds；最大化/最小化时用 RestoreBounds 里的普通状态矩形）写入 userdata/window-state.json。"""
    if bounds is None:
        bounds = form.RestoreBounds
    x, y, w, h = int(bounds.X), int(bounds.Y), int(bounds.Width), int(bounds.Height)
    if not (MIN_WINDOW_WIDTH <= w <= 32768 and MIN_WINDOW_HEIGHT <= h <= 32768):
        return
    try:
        scale = float(form._scale) or 1.0  # pywebview: 逻辑像素 -> 该窗口所在显示器的物理像素
    except Exception:
        scale = 1.0
    payload = {
        "x": int(round(x / scale)),
        "y": int(round(y / scale)),
        "width": int(round(w / scale)),
        "height": int(round(h / scale)),
        "maximized": bool(maximized),
        "physical": {"x": x, "y": y, "width": w, "height": h},
        "savedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    target = USERDATA / WINDOW_STATE_FILE
    tmp = USERDATA / (WINDOW_STATE_FILE + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, target)


def apply_white_title_bar(form) -> None:
    """把窗口标题栏固定成白底深蓝字，不跟随系统深色应用主题变灰（Windows 11 显式着色；Windows 10 用浅色标题栏）。"""
    try:
        hwnd = int(form.Handle.ToInt64())
    except Exception:
        return
    try:
        dwm = ctypes.windll.dwmapi.DwmSetWindowAttribute
        dwm.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_void_p, ctypes.c_uint]
        dwm.restype = ctypes.c_long

        def put(attr: int, value: int) -> None:
            try:
                v = ctypes.c_int(value)
                dwm(ctypes.c_void_p(hwnd), attr, ctypes.byref(v), ctypes.sizeof(v))
            except Exception:
                pass

        put(20, 0)            # DWMWA_USE_IMMERSIVE_DARK_MODE = 0（浅色）
        put(38, 1)            # 与 pywebview 浅色分支一致
        put(35, 0x00FFFFFF)   # DWMWA_CAPTION_COLOR：纯白（COLORREF 0x00BBGGRR）
        put(36, 0x00472B14)   # DWMWA_TEXT_COLOR：#142b47 深蓝
        put(34, 0x00F8E8DC)   # DWMWA_BORDER_COLOR：#dce8f8 淡蓝描边
    except Exception:
        pass


def install_window_state_keeper(window, saved: dict | None) -> None:
    """启动时按上次关闭的状态恢复窗口位置/大小/最大化；关闭时保存（含最小化状态下关闭的情况）。"""
    log_path = USERDATA / "launcher.log"
    keeper = {"last_restored_maximized": bool(saved and saved.get("maximized")), "resize": None}

    def note(message: str) -> None:
        try:
            with open(log_path, "a", encoding="utf-8") as fh:
                fh.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}\n")
        except Exception:
            pass

    def on_shown(*_args) -> None:
        try:
            from System import Action
            from System.Drawing import Point, Size
            import System.Windows.Forms as WinForms
        except Exception as exc:  # pragma: no cover - 非 Windows 或无 pythonnet 时跳过
            note(f"window-state: unavailable ({exc!r})")
            return

        def attach() -> None:
            try:
                form = window.native
                if form is None:
                    return

                def on_resize(_sender, _args) -> None:
                    try:
                        if form.WindowState != WinForms.FormWindowState.Minimized:
                            keeper["last_restored_maximized"] = form.WindowState == WinForms.FormWindowState.Maximized
                    except Exception:
                        pass
                    apply_white_title_bar(form)

                keeper["resize"] = on_resize
                form.Resize += on_resize
                apply_white_title_bar(form)

                if not saved:
                    return
                rect = None
                if isinstance(saved.get("physical"), dict):
                    try:
                        rect = fit_window_rect(saved["physical"], WinForms.Screen.AllScreens)
                    except Exception:
                        rect = None
                want_maximized = bool(saved.get("maximized"))
                try:
                    if form.WindowState != WinForms.FormWindowState.Normal:
                        form.WindowState = WinForms.FormWindowState.Normal
                    if rect is not None:
                        form.Location = Point(int(rect[0]), int(rect[1]))
                        form.Size = Size(int(rect[2]), int(rect[3]))
                    else:
                        # 上次的位置已经不在任何显示器上：用默认尺寸在主屏工作区居中，避免窗口打开在屏幕外找不到。
                        area = WinForms.Screen.PrimaryScreen.WorkingArea
                        try:
                            scale = float(form._scale) or 1.0
                        except Exception:
                            scale = 1.0
                        want_w = int(round((saved.get("width") or DEFAULT_WINDOW_WIDTH) * scale))
                        want_h = int(round((saved.get("height") or DEFAULT_WINDOW_HEIGHT) * scale))
                        w = max(MIN_WINDOW_WIDTH, min(want_w, int(area.Width)))
                        h = max(MIN_WINDOW_HEIGHT, min(want_h, int(area.Height)))
                        form.Location = Point(int(area.Left) + (int(area.Width) - w) // 2, int(area.Top) + (int(area.Height) - h) // 2)
                        form.Size = Size(w, h)
                    if want_maximized:
                        form.WindowState = WinForms.FormWindowState.Maximized
                    note(f"window-state: restored {rect or 'centered(default)'} maximized={want_maximized}")
                except Exception as exc:
                    note(f"window-state: restore failed ({exc!r})")
            except Exception as exc:
                note(f"window-state: attach failed ({exc!r})")

        try:
            window.native.Invoke(Action(attach))
        except Exception:
            attach()

    def on_closing(*_args) -> None:
        try:
            import System.Windows.Forms as WinForms
            form = window.native
            if form is None:
                return
            state = form.WindowState
            maximized = state == WinForms.FormWindowState.Maximized or (
                state == WinForms.FormWindowState.Minimized and bool(keeper["last_restored_maximized"])
            )
            # 普通状态直接用当前 Bounds（某些情况下 RestoreBounds 可能还是上一次的旧值）；
            # 最大化 / 最小化时用 RestoreBounds，下次点“还原”就能回到最大化之前的那个大小和位置。
            bounds = form.Bounds if state == WinForms.FormWindowState.Normal else form.RestoreBounds
            save_window_state(form, maximized, bounds)
        except Exception as exc:
            note(f"window-state: save failed ({exc!r})")

    window.events.shown += on_shown
    window.events.closing += on_closing


def run_app_window() -> None:
    try:
        import webview  # type: ignore
    except Exception:
        webview = None

    if webview is not None:
        # 窗口最小化 / 被遮挡 / 切到后台时，WebView2（Chromium）默认会把定时器降频甚至冻结页面，
        # 导致实时看盘停止轮询、行情 worker 被闲置回收，切回来要重新加载。
        # 这里通过 WebView2 的附加启动参数关掉后台节流/遮挡降级/深度休眠节流，让行情在后台照常刷新。
        os.environ.setdefault(
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "--disable-background-timer-throttling --disable-renderer-backgrounding "
            "--disable-backgrounding-occluded-windows "
            "--disable-features=ElasticOverscroll,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling",
        )
        saved_state = load_window_state()
        window_kwargs: dict = {}
        if saved_state:
            window_kwargs["width"] = int(saved_state.get("width") or DEFAULT_WINDOW_WIDTH)
            window_kwargs["height"] = int(saved_state.get("height") or DEFAULT_WINDOW_HEIGHT)
            if "x" in saved_state and "y" in saved_state:
                window_kwargs["x"] = int(saved_state["x"])
                window_kwargs["y"] = int(saved_state["y"])
            window_kwargs["maximized"] = bool(saved_state.get("maximized"))
        app_window = webview.create_window(
            APP_NAME,
            URL,
            width=window_kwargs.pop("width", DEFAULT_WINDOW_WIDTH),
            height=window_kwargs.pop("height", DEFAULT_WINDOW_HEIGHT),
            min_size=(1024, 660),
            resizable=True,
            background_color="#131722",
            text_select=True,
            zoomable=True,
            confirm_close=False,
            **window_kwargs,
        )
        if app_window is not None:
            install_webview_restore_guard(app_window)
            install_window_state_keeper(app_window, saved_state)
        webview.start(
            gui="edgechromium",
            debug=False,
            private_mode=False,
            storage_path=str(USERDATA / "webview"),
            icon=str(ICON_PATH) if ICON_PATH.is_file() else None,
        )
        return

    # 兜底：没有 WebView2 时用 Chrome/Edge 的 --app 模式（无地址栏独立窗口），使用独立用户数据目录以保留数据。
    chrome = find_chrome()
    if not chrome:
        raise RuntimeError("当前系统缺少 WebView2 运行时，也没有找到 Chrome/Edge 浏览器。")
    profile = USERDATA / "chrome-profile"
    profile.mkdir(parents=True, exist_ok=True)
    proc = subprocess.Popen(
        [
            chrome, f"--app={URL}", "--window-size=1440,900", f"--user-data-dir={profile}", "--no-first-run", "--no-default-browser-check",
            "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
            "--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling",
        ],
        cwd=str(ROOT),
    )
    proc.wait()


def main() -> int:
    USERDATA.mkdir(parents=True, exist_ok=True)
    log_path = USERDATA / "launcher.log"
    log_file = open(log_path, "ab", buffering=0)
    server_proc: subprocess.Popen | None = None
    try:
        log_file.write(f"\n--- {time.strftime('%Y-%m-%d %H:%M:%S')} launch ---\n".encode("utf-8"))
        if health_ok(1.0):
            # 已有复盘台本地服务在运行（比如上次的窗口还开着，或备用 .bat 启动的）：直接复用。
            pass
        else:
            if port_in_use():
                raise RuntimeError(f"端口 {PORT} 已被其他程序占用。请关闭占用该端口的程序后再试。")
            server_proc = start_server(log_file)

        run_app_window()
        return 0
    except Exception as exc:
        message_box(f"{APP_NAME}启动失败：\n\n{exc}")
        return 1
    finally:
        stop_server(server_proc)
        try:
            log_file.close()
        except Exception:
            pass


if __name__ == "__main__":
    sys.exit(main())
