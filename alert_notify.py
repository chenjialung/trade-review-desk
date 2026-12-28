# -*- coding: utf-8 -*-
"""复盘台 · 桌面警报通知助手（Windows 原生右下角通知 + 提示音）。

由 alert_service.mjs 通过 stdin 传入一行 JSON 调用：
    {"title": "...", "message": "...", "sound": true, "duration_ms": 6500}

不依赖任何第三方包：用 ctypes 调用 Shell_NotifyIconW 弹出系统通知（Windows 10/11 会以
右下角 Toast 形式显示并进入通知中心），用 winsound 播放随软件附带的提示音。
通知一旦成功交给系统，就立刻在 stdout 输出一行 JSON，之后进程在后台停留到通知展示结束。
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import json
import os
import sys
import time
import winsound

APP_NAME = "复盘台"
ROOT = os.path.dirname(os.path.abspath(__file__))
ICON_PATH = os.path.join(ROOT, "assets", "icon.ico")
SOUND_PATH = os.path.join(ROOT, "assets", "alert-chime.wav")

NIM_ADD = 0x00000000
NIM_MODIFY = 0x00000001
NIM_DELETE = 0x00000002
NIF_MESSAGE = 0x00000001
NIF_ICON = 0x00000002
NIF_TIP = 0x00000004
NIF_INFO = 0x00000010
NIIF_INFO = 0x00000001
NIIF_NOSOUND = 0x00000010
IMAGE_ICON = 1
LR_LOADFROMFILE = 0x00000010
LR_DEFAULTSIZE = 0x00000040
PM_REMOVE = 0x0001
IDI_APPLICATION = 32512
WM_APP = 0x8000


class GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", wt.DWORD),
        ("Data2", wt.WORD),
        ("Data3", wt.WORD),
        ("Data4", ctypes.c_ubyte * 8),
    ]


class NOTIFYICONDATAW(ctypes.Structure):
    _fields_ = [
        ("cbSize", wt.DWORD),
        ("hWnd", wt.HWND),
        ("uID", wt.UINT),
        ("uFlags", wt.UINT),
        ("uCallbackMessage", wt.UINT),
        ("hIcon", wt.HICON),
        ("szTip", wt.WCHAR * 128),
        ("dwState", wt.DWORD),
        ("dwStateMask", wt.DWORD),
        ("szInfo", wt.WCHAR * 256),
        ("uVersion", wt.UINT),
        ("szInfoTitle", wt.WCHAR * 64),
        ("dwInfoFlags", wt.DWORD),
        ("guidItem", GUID),
        ("hBalloonIcon", wt.HICON),
    ]


user32 = ctypes.WinDLL("user32", use_last_error=True)
shell32 = ctypes.WinDLL("shell32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

user32.CreateWindowExW.argtypes = [wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD, ctypes.c_int, ctypes.c_int,
                                   ctypes.c_int, ctypes.c_int, wt.HWND, wt.HMENU, wt.HINSTANCE, wt.LPVOID]
user32.CreateWindowExW.restype = wt.HWND
user32.DestroyWindow.argtypes = [wt.HWND]
user32.DestroyWindow.restype = wt.BOOL
user32.LoadImageW.argtypes = [wt.HINSTANCE, wt.LPCWSTR, wt.UINT, ctypes.c_int, ctypes.c_int, wt.UINT]
user32.LoadImageW.restype = wt.HANDLE
user32.LoadIconW.argtypes = [wt.HINSTANCE, wt.LPCWSTR]
user32.LoadIconW.restype = wt.HICON
user32.DestroyIcon.argtypes = [wt.HICON]
user32.DestroyIcon.restype = wt.BOOL
user32.PeekMessageW.argtypes = [ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT, wt.UINT]
user32.PeekMessageW.restype = wt.BOOL
user32.TranslateMessage.argtypes = [ctypes.POINTER(wt.MSG)]
user32.DispatchMessageW.argtypes = [ctypes.POINTER(wt.MSG)]
user32.DispatchMessageW.restype = ctypes.c_ssize_t
shell32.Shell_NotifyIconW.argtypes = [wt.DWORD, ctypes.POINTER(NOTIFYICONDATAW)]
shell32.Shell_NotifyIconW.restype = wt.BOOL


def emit(payload: dict) -> None:
    try:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


def clip(text: str, limit: int) -> str:
    text = str(text or "").replace("\r", " ").replace("\n", " ").strip()
    if len(text) <= limit:
        return text
    return text[: max(0, limit - 1)] + "…"


def play_sound() -> str:
    try:
        if os.path.isfile(SOUND_PATH):
            winsound.PlaySound(SOUND_PATH, winsound.SND_FILENAME | winsound.SND_ASYNC | winsound.SND_NODEFAULT)
            return "file"
        winsound.PlaySound("SystemExclamation", winsound.SND_ALIAS | winsound.SND_ASYNC)
        return "alias"
    except Exception as exc:  # 没有音频设备等情况不影响通知本身
        return f"error: {exc}"


def main() -> int:
    raw = ""
    try:
        raw = sys.stdin.buffer.read().decode("utf-8", errors="replace").strip()
        payload = json.loads(raw) if raw else {}
    except Exception as exc:
        emit({"ok": False, "error": f"通知参数解析失败：{exc}"})
        return 2

    title = clip(payload.get("title") or f"{APP_NAME} · 价格警报", 60)
    message = clip(payload.get("message") or "", 240)
    want_sound = bool(payload.get("sound", True))
    try:
        duration_ms = int(payload.get("duration_ms") or 6500)
    except Exception:
        duration_ms = 6500
    duration_ms = max(1500, min(20000, duration_ms))

    hwnd = user32.CreateWindowExW(0, "STATIC", "ReviewDeskAlert", 0, 0, 0, 0, 0, None, None, None, None)
    if not hwnd:
        emit({"ok": False, "error": f"无法创建通知窗口（WinError {ctypes.get_last_error()}）"})
        return 3

    hicon = None
    try:
        if os.path.isfile(ICON_PATH):
            hicon = user32.LoadImageW(None, ICON_PATH, IMAGE_ICON, 0, 0, LR_LOADFROMFILE | LR_DEFAULTSIZE)
    except Exception:
        hicon = None
    if not hicon:
        hicon = user32.LoadIconW(None, ctypes.cast(IDI_APPLICATION, wt.LPCWSTR))
    owns_icon = bool(hicon) and os.path.isfile(ICON_PATH)

    nid = NOTIFYICONDATAW()
    nid.cbSize = ctypes.sizeof(NOTIFYICONDATAW)
    nid.hWnd = hwnd
    nid.uID = 1
    nid.uFlags = NIF_ICON | NIF_TIP | NIF_MESSAGE
    nid.uCallbackMessage = WM_APP + 1
    nid.hIcon = hicon or None
    nid.szTip = clip(f"{APP_NAME} · 价格警报", 120)

    added = bool(shell32.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid)))
    if not added:
        err = ctypes.get_last_error()
        emit({"ok": False, "error": f"系统托盘通知初始化失败（WinError {err}）"})
        user32.DestroyWindow(hwnd)
        return 4

    nid.uFlags = NIF_INFO
    nid.szInfoTitle = title
    nid.szInfo = message or "价格警报已触发"
    nid.dwInfoFlags = NIIF_INFO | NIIF_NOSOUND
    shown = bool(shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(nid)))
    err = 0 if shown else ctypes.get_last_error()
    sound_mode = play_sound() if want_sound else "off"
    emit({"ok": shown, "desktop": shown, "sound": sound_mode, "error": None if shown else f"系统通知发送失败（WinError {err}）"})

    # 保持托盘图标与消息循环，通知才会在右下角停留；时间到后清理。
    deadline = time.monotonic() + duration_ms / 1000.0
    msg = wt.MSG()
    while time.monotonic() < deadline:
        while user32.PeekMessageW(ctypes.byref(msg), hwnd, 0, 0, PM_REMOVE):
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))
        time.sleep(0.04)

    shell32.Shell_NotifyIconW(NIM_DELETE, ctypes.byref(nid))
    if hicon:
        try:
            user32.DestroyIcon(hicon)
        except Exception:
            pass
    user32.DestroyWindow(hwnd)
    return 0 if shown else 5


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # 兜底：把异常交给 Node 记录
        emit({"ok": False, "error": f"{type(exc).__name__}: {exc}"})
        sys.exit(1)
