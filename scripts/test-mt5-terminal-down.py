# -*- coding: utf-8 -*-
"""fake MT5 单元测试：终端与券商断开时 _bars 快速失败一次并给出明确原因；终端在线但取不到 K 线时保持原 3 次重试。
运行：python scripts/test-mt5-terminal-down.py （不需要真实 MT5）
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import live_worker as lw  # noqa: E402


class FakeMt5:
    def __init__(self, connected: bool) -> None:
        self.connected = connected
        self.copy_calls = 0

    def terminal_info(self):
        return type("Info", (), {"connected": self.connected})()

    def symbol_select(self, *args):
        return True

    def symbol_info(self, *args):
        return object()

    def copy_rates_from_pos(self, *args):
        self.copy_calls += 1
        return None

    def last_error(self):
        return (10004, "fake error")


def make_source(fake: FakeMt5) -> lw.Mt5Source:
    source = object.__new__(lw.Mt5Source)
    source.mt5 = fake
    source.initialized = True
    source._selected = {"XAUUSD"}
    source._timeframe = lambda tf: 15
    source._refresh_offset = lambda: None
    return source


def main() -> int:
    fake = FakeMt5(False)
    try:
        make_source(fake)._bars("XAUUSD", "15m", 2)
        raise AssertionError("expected RuntimeError")
    except RuntimeError as exc:
        message = str(exc)
        assert "MT5 终端与券商连接已断开" in message and "自动重连" in message, message
        assert fake.copy_calls == 1, f"disconnected path should fail fast after 1 copy_rates call, got {fake.copy_calls}"
    print("PASS  终端与券商断开：只尝试 1 次 copy_rates，错误带「终端与券商连接已断开 / 自动重连」")

    fake2 = FakeMt5(True)
    try:
        make_source(fake2)._bars("XAUUSD", "15m", 2)
        raise AssertionError("expected RuntimeError")
    except RuntimeError as exc:
        message = str(exc)
        assert "终端与券商连接已断开" not in message and "暂无 K 线" in message, message
        assert fake2.copy_calls == 3, f"connected path should keep 3 retries, got {fake2.copy_calls}"
    print("PASS  终端在线但暂时取不到 K 线：保持原 3 次重试与普通错误文案")
    print("\n2/2 通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
