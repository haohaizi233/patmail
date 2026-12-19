"""Windows UI Automation backend (pywinauto, UIA flavor).

One automation stack only: this is the single place allowed to talk to
UIAutomation COM. Business code sees :class:`AutomationBackend` primitives and
never platform details. All control access is by accessibility properties
(name / control type / automation id) — never by screen coordinates.
"""

from __future__ import annotations

import subprocess
import time
from typing import Any

from patmail_desktop.infrastructure.browser_automation.capabilities import ElementInfo

MAX_ELEMENTS = 4000
MAX_DEPTH = 40


class UiaBackend:
    def __init__(self) -> None:
        self._elements: dict[int, dict[str, Any]] = {}
        self._walks = 0
        self._resolution_failures = 0
        self._launches: list[subprocess.Popen[bytes]] = []

    # ------------------------------------------------------------- primitives
    def launch(self, executable: str, arguments: list[str]) -> int:
        process = subprocess.Popen([executable, *arguments])  # noqa: S603 - fixed executable, no shell
        self._launches.append(process)
        return process.pid

    def terminate_launches(self) -> None:
        """Probe-only cleanup: never used against a user's daily browser."""
        for process in self._launches:
            if process.poll() is None:
                process.terminate()
        self._launches.clear()

    def window_titles(self) -> list[tuple[int, str, int]]:
        """Top-level window discovery via raw Win32 ``EnumWindows``.

        UIA-based desktop enumeration misses freshly created system dialogs
        such as Chrome's folder picker (hosted by ``chrome.mojom.UtilWin``);
        Win32 window discovery sees them the moment they exist. Element
        access remains UIA-only.
        """
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        wnd_enum_proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        user32.EnumWindows.argtypes = [wnd_enum_proc, wintypes.LPARAM]
        user32.EnumWindows.restype = wintypes.BOOL
        user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        user32.IsWindowVisible.argtypes = [wintypes.HWND]
        buffer = ctypes.create_unicode_buffer(512)
        result: list[tuple[int, str, int]] = []

        def callback(handle: int, _lparam: int) -> bool:
            if not user32.IsWindowVisible(handle):
                return True
            user32.GetWindowTextW(handle, buffer, 512)
            title = buffer.value
            if title:
                identifier = wintypes.DWORD()
                user32.GetWindowThreadProcessId(handle, ctypes.byref(identifier))
                result.append((int(handle), title, int(identifier.value)))
            return True

        user32.EnumWindows(wnd_enum_proc(callback), 0)
        return result

    def elements(self, window_id: int) -> list[ElementInfo]:
        from pywinauto import Desktop

        try:
            window = Desktop(backend="uia").window(handle=window_id)
            root = window.wrapper_object()
        except Exception:
            # Transient UIA races (window still materializing) resolve as an
            # empty tree; the caller's bounded wait retries.
            self._resolution_failures += 1
            return []
        collected: list[ElementInfo] = []
        handles: dict[str, Any] = {}
        queue: list[tuple[Any, int, str]] = [(root, 0, "")]
        seen = 0
        while queue and seen < MAX_ELEMENTS:
            node, depth, parent_key = queue.pop(0)
            seen += 1
            try:
                info = node.element_info
                key = f"{seen}:{info.control_type}:{info.automation_id or info.name}"
                collected.append(
                    ElementInfo(
                        key=key,
                        name=str(info.name or ""),
                        control_type=str(info.control_type or ""),
                        automation_id=str(info.automation_id or ""),
                        enabled=bool(getattr(info, "enabled", True)),
                        toggle_state=_toggle_state(node),
                        value=_value(node),
                        depth=depth,
                        parent_key=parent_key,
                    )
                )
                handles[key] = node
                if depth < MAX_DEPTH:
                    queue.extend((child, depth + 1, key) for child in node.children())
            except Exception:
                continue
        self._elements[window_id] = handles
        self._walks += 1
        return collected

    def invoke(self, window_id: int, key: str) -> None:
        node = self._node(window_id, key)
        if not node.is_visible() or not node.is_enabled():
            raise RuntimeError("UIA control is no longer visible and enabled")
        try:
            node.iface_invoke.Invoke()
        except Exception:
            # Last resort: a synthesized click at the control's own UIA
            # bounding rect — never hardcoded screen coordinates.
            node.click_input()

    def activate(self, window_id: int, key: str) -> None:
        """Focus the located control and send Space (see capability contract).

        Measured on Chrome 156: UIA Invoke on the remove-confirmation dialog
        buttons returns success without doing anything, while SetFocus +
        Space drives them reliably. Keys are only sent after the focus call
        succeeded, so a control that cannot be focused is never typed at.
        """
        node = self._node(window_id, key)
        if not node.is_visible() or not node.is_enabled():
            raise RuntimeError("UIA control is no longer visible and enabled")
        node.set_focus()
        time.sleep(0.2)
        node.type_keys("{SPACE}", set_foreground=False)

    def toggle(self, window_id: int, key: str, value: bool) -> None:
        node = self._node(window_id, key)
        state = _toggle_state(node)
        if state is value:
            return
        try:
            node.toggle()
        except Exception:
            node.iface_toggle.Toggle()

    def set_value(self, window_id: int, key: str, value: str) -> None:
        node = self._node(window_id, key)
        try:
            node.set_edit_text(value)
        except Exception:
            node.iface_value.SetValue(value)

    def submit(self, window_id: int, key: str) -> None:
        """Commit the value of an edit control (Enter on the omnibox)."""
        node = self._node(window_id, key)
        node.type_keys("{ENTER}", set_foreground=True)

    def process_running(self, pid: int) -> bool:
        return _process_running(pid)

    def process_info(self, pid: int) -> dict[str, str]:
        """Best-effort identity of a window-owning process.

        Returns keys ``exe`` and ``commandLine`` when readable. An empty dict
        means "unknown" and must never be treated as the caller's own process.
        """
        return _process_info(pid)

    def diagnostics(self) -> dict[str, Any]:
        return {
            "backend": "pywinauto-uia",
            "walks": self._walks,
            "trackedWindows": len(self._elements),
            "resolutionFailures": self._resolution_failures,
        }

    # ------------------------------------------------------------------ utils
    def _node(self, window_id: int, key: str) -> Any:
        handles = self._elements.get(window_id)
        if not handles or key not in handles:
            raise KeyError(f"stale element reference {key} for window {window_id}")
        return handles[key]


def _process_running(pid: int) -> bool:
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = ctypes.c_void_p
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return False
    try:
        code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return False
        return code.value == 259  # STILL_ACTIVE
    finally:
        kernel32.CloseHandle(handle)


def _process_info(pid: int) -> dict[str, str]:
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    ntdll = ctypes.WinDLL("ntdll", use_last_error=True)
    kernel32.OpenProcess.restype = ctypes.c_void_p
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.QueryFullProcessImageNameW.argtypes = [
        wintypes.HANDLE,
        wintypes.DWORD,
        wintypes.LPWSTR,
        ctypes.POINTER(wintypes.DWORD),
    ]
    ntdll.NtQueryInformationProcess.restype = ctypes.c_long
    ntdll.NtQueryInformationProcess.argtypes = [
        wintypes.HANDLE,
        ctypes.c_ulong,
        ctypes.c_void_p,
        ctypes.c_ulong,
        ctypes.POINTER(ctypes.c_ulong),
    ]

    handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return {}
    try:
        info: dict[str, str] = {}
        size = wintypes.DWORD(32768)
        buffer = ctypes.create_unicode_buffer(size.value)
        if kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
            info["exe"] = buffer.value

        class _UnicodeString(ctypes.Structure):
            _fields_ = [
                ("Length", ctypes.c_ushort),
                ("MaximumLength", ctypes.c_ushort),
                ("Buffer", ctypes.c_void_p),
            ]

        needed = ctypes.c_ulong()
        ntdll.NtQueryInformationProcess(
            handle, 60, None, 0, ctypes.byref(needed)
        )  # ProcessCommandLineInformation
        if needed.value:
            raw = ctypes.create_string_buffer(needed.value)
            status = ntdll.NtQueryInformationProcess(handle, 60, raw, needed.value, ctypes.byref(needed))
            if status == 0:
                string = ctypes.cast(raw, ctypes.POINTER(_UnicodeString)).contents
                if string.Buffer and string.Length:
                    info["commandLine"] = ctypes.wstring_at(string.Buffer, string.Length // 2)
        return info
    finally:
        kernel32.CloseHandle(handle)


def _toggle_state(node: Any) -> bool | None:
    """UIA ToggleState: 0 = off, 1 = on, 2 = indeterminate (reported as None)."""
    try:
        state = int(node.iface_toggle.CurrentToggleState)
    except Exception:
        return None
    if state in (0, 1):
        return state == 1
    return None


def _value(node: Any) -> str | None:
    try:
        return str(node.iface_value.CurrentValue)
    except Exception:
        return None
