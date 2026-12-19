from pathlib import Path

from patmail_desktop.domain.errors import ErrorCode, error_info
from patmail_desktop.infrastructure.browser_automation.capabilities import (
    ElementInfo,
    OperationStatus,
)
from patmail_desktop.infrastructure.browser_automation.chrome import ChromeUiAutomator
from patmail_desktop.infrastructure.chrome_env import ChromeInstallation, ChromePolicy
from patmail_desktop.infrastructure.chrome_profiles import ChromeProfile
from patmail_desktop.infrastructure.extension_state import ExtensionSnapshot

WINDOW = 4242
DIALOG = 4343
STALE_DIALOG = 4344
DIALOG_PID = 2002
STALE_PID = 7777
BROWSER_PID = 1001

CHROME_EXE = "C:/Program Files/Google/Chrome/Application/chrome.exe"
DEFAULT_USER_DATA = "C:/Users/staff/AppData/Local/Google/Chrome/User Data"
OWNED_COMMAND_LINE = f'"{CHROME_EXE}" --user-data-dir="{DEFAULT_USER_DATA}"'
# Chromium also quotes the *whole* switch argument when the value has spaces.
OWNED_COMMAND_LINE_QUOTED_ARG = f'"{CHROME_EXE}" "--user-data-dir={DEFAULT_USER_DATA}"'
# The folder dialog is hosted by a separate chrome.mojom.UtilWin utility
# process whose command line carries the target --user-data-dir.
OWNED_PROCESS_INFO = {"exe": CHROME_EXE, "commandLine": OWNED_COMMAND_LINE}
FOREIGN_PROCESS_INFO = {"exe": "C:/Program Files/360/360se.exe", "commandLine": "360se.exe"}
FOLDER_DIALOG_ELEMENTS = [
    ElementInfo("folder-edit", "文件夹:", "Edit", depth=1),
    ElementInfo("folder-confirm", "选择文件夹", "Button", depth=1),
]
REMOVE_DIALOG_ELEMENTS = [
    ElementInfo("dlg-remove", "移除", "Button", depth=6),
    ElementInfo("dlg-cancel", "取消", "Button", depth=6),
]
# chrome://extensions flattens every extension card into ordered siblings
# under this one container (measured on Chrome 156) — card-scoped controls
# are located by segmenting on the name text nodes below it.
CARD_PARENT = "40:Group:viewManager"


class FakeBackend:
    """Scripted UIA double — test-only, never shipped."""

    def __init__(
        self,
        elements_by_window=None,
        windows=None,
        dialog_window=None,
        dialog_elements=None,
        dialog_process_info=OWNED_PROCESS_INFO,
        remove_dialog_window=None,
        remove_dialog_elements=None,
        remove_dialog_process_info=OWNED_PROCESS_INFO,
        remove_trigger="",
    ):
        self.elements_by_window = elements_by_window or {}
        self.windows = windows if windows is not None else [(WINDOW, "扩展程序 - Google Chrome", BROWSER_PID)]
        self.actions: list[tuple[str, int, str, object]] = []
        self.launched: list[list[str]] = []
        self.toggle_state = True
        self.processes: dict[int, dict[str, str]] = {}
        self.running: dict[int, bool] = {}
        self.dialog_window = dialog_window or (DIALOG, "选择文件夹", DIALOG_PID)
        self.dialog_elements = FOLDER_DIALOG_ELEMENTS if dialog_elements is None else dialog_elements
        self.dialog_process_info = dialog_process_info
        self.remove_dialog_window = remove_dialog_window
        self.remove_dialog_elements = (
            REMOVE_DIALOG_ELEMENTS if remove_dialog_elements is None else remove_dialog_elements
        )
        self.remove_dialog_process_info = remove_dialog_process_info
        self.remove_trigger = remove_trigger

    def launch(self, executable, arguments):
        self.launched.append([executable, *arguments])
        return BROWSER_PID

    def window_titles(self):
        return list(self.windows)

    def elements(self, window_id):
        return list(self.elements_by_window.get(window_id, []))

    def invoke(self, window_id, key):
        self.actions.append(("invoke", window_id, key, None))
        if key == "cancel":
            self.windows = [w for w in self.windows if w[0] != window_id]
            return
        if key == "load-unpacked":
            self.windows = list(self.windows) + [self.dialog_window]
            self.elements_by_window[self.dialog_window[0]] = list(self.dialog_elements)
            if self.dialog_process_info is not None:
                self.processes[self.dialog_window[2]] = dict(self.dialog_process_info)
        if self.remove_dialog_window is not None and key == self.remove_trigger:
            dialog = self.remove_dialog_window
            self.windows = list(self.windows) + [dialog]
            self.elements_by_window[dialog[0]] = list(self.remove_dialog_elements)
            if self.remove_dialog_process_info is not None:
                self.processes[dialog[2]] = dict(self.remove_dialog_process_info)

    def activate(self, window_id, key):
        self.actions.append(("activate", window_id, key, None))

    def toggle(self, window_id, key, value):
        self.actions.append(("toggle", window_id, key, value))
        self.toggle_state = value

    def set_value(self, window_id, key, value):
        self.actions.append(("set_value", window_id, key, value))

    def submit(self, window_id, key):
        self.actions.append(("submit", window_id, key, None))

    def process_running(self, pid):
        return self.running.get(pid, True)

    def process_info(self, pid):
        return dict(self.processes.get(pid, {}))

    def diagnostics(self):
        return {"backend": "fake"}


def installation() -> ChromeInstallation:
    return ChromeInstallation(
        exe_path=Path("C:/Program Files/Google/Chrome/Application/chrome.exe"),
        version="131.0.6778.86",
        arch="x64",
        channel="stable",
        user_data_dir=Path("C:/Users/staff/AppData/Local/Google/Chrome/User Data"),
        policy=ChromePolicy(),
        running=False,
        source="registry",
    )


def profile() -> ChromeProfile:
    return ChromeProfile(
        directory_name="Profile 1",
        path=Path("C:/Users/staff/AppData/Local/Google/Chrome/User Data/Profile 1"),
        display_name="工作",
        last_used="",
        is_default=False,
    )


def snapshot(
    pinned: bool = True,
    enabled: bool = True,
    version: str = "2.0.0",
    name: str = "PatMail",
) -> ExtensionSnapshot:
    return ExtensionSnapshot(
        extension_id="a" * 32,
        name=name,
        version=version,
        enabled=enabled,
        pinned=pinned,
        path="C:/Users/staff/AppData/Local/Patmail/extension/current",
    )


def automator(backend, state_reader, timeout=0.01) -> ChromeUiAutomator:
    return ChromeUiAutomator(
        installation(),
        profile(),
        backend,
        state_reader=state_reader,
        timeout=timeout,
        poll_interval=0.001,
    )


def test_developer_mode_toggle_is_idempotent():
    backend = FakeBackend(
        elements_by_window={
            WINDOW: [ElementInfo("dev", "开发者模式", "CheckBox", toggle_state=True, depth=2)]
        }
    )
    tool = automator(backend, lambda *_: None)
    tool.open_extensions_page()
    first = tool.enable_developer_mode()
    assert first.status is OperationStatus.SKIPPED
    assert first.evidence == {"enabled": True, "changed": False}
    assert [action[0] for action in backend.actions] == []


def test_developer_mode_is_enabled_once_when_off():
    backend = FakeBackend(
        elements_by_window={
            WINDOW: [ElementInfo("dev", "开发者模式", "CheckBox", toggle_state=False, depth=2)]
        }
    )

    def state(_profile_dir, _extension_id):
        return None

    tool = automator(backend, state)

    def flip(_window_id, _key, _value):
        backend.elements_by_window[WINDOW] = [
            ElementInfo("dev", "开发者模式", "CheckBox", toggle_state=True, depth=2)
        ]

    backend.toggle = flip  # type: ignore[method-assign]
    tool.open_extensions_page()
    result = tool.enable_developer_mode()
    assert result.status is OperationStatus.SUCCESS
    assert result.evidence == {"enabled": True, "changed": True}


def test_selector_missing_reports_capability_insufficiency():
    backend = FakeBackend(elements_by_window={WINDOW: []})
    tool = automator(backend, lambda *_: None)
    tool.open_extensions_page()
    result = tool.inspect_developer_mode()
    assert result.status is OperationStatus.UNSUPPORTED
    assert result.error is ErrorCode.UI_SELECTOR_NOT_FOUND
    assert result.needs_user_confirmation is True
    assert result.retryable is True


def test_load_unpacked_uses_the_folder_dialog_and_verifies_readback(tmp_path):
    root = tmp_path / "current"
    root.mkdir()
    (root / "manifest.json").write_text('{"manifest_version": 3}', encoding="utf-8")
    backend = FakeBackend(
        elements_by_window={WINDOW: [ElementInfo("load-unpacked", "加载已解压的扩展程序", "Button", depth=2)]}
    )
    seen: list[str] = []
    tool = automator(backend, lambda *_: seen.append("read") or snapshot())
    tool.open_extensions_page()
    result = tool.load_unpacked_extension(root)
    assert result.ok and result.evidence["selectedPath"] == str(root)
    assert result.evidence["match"] == "owned-process", "the dialog host is provably ours"
    kinds = [action[0] for action in backend.actions]
    assert kinds == ["invoke", "set_value", "invoke"]
    verified = tool.verify_extension("a" * 32, "2.0.0")
    assert verified.ok
    assert seen, "installation must be confirmed by re-reading extension state"


def test_closed_dialog_is_not_success_when_profile_reports_nothing(tmp_path):
    root = tmp_path / "current"
    root.mkdir()
    (root / "manifest.json").write_text('{"manifest_version": 3}', encoding="utf-8")
    backend = FakeBackend(
        elements_by_window={WINDOW: [ElementInfo("load-unpacked", "加载已解压的扩展程序", "Button", depth=2)]}
    )
    tool = automator(backend, lambda *_: None)
    tool.open_extensions_page()
    assert tool.load_unpacked_extension(root).ok
    verified = tool.verify_extension("a" * 32, "2.0.0")
    assert verified.status is OperationStatus.FAILED
    assert verified.error is ErrorCode.EXTENSION_INSTALL_FAILED
    assert error_info(verified.error).user_message == "扩展安装没有完成。"


def test_pin_is_skipped_when_already_pinned_and_flagged_when_unconfirmed():
    backend = FakeBackend(
        elements_by_window={
            WINDOW: [
                ElementInfo("menu", "扩展程序", "Button", depth=1),
                ElementInfo("entry", "PatMail", "ListItem", depth=3, parent_key="menu-row"),
                ElementInfo("pin", "固定", "Button", depth=3, parent_key="menu-row"),
            ]
        }
    )
    tool = automator(backend, lambda *_: snapshot(pinned=True))
    tool.open_extensions_page()
    assert tool.pin_extension("a" * 32).status is OperationStatus.SKIPPED

    tool_uncertain = automator(backend, lambda *_: snapshot(pinned=False), timeout=0.005)
    tool_uncertain.open_extensions_page()
    result = tool_uncertain.pin_extension("a" * 32)
    assert result.status is OperationStatus.NEEDS_USER_CONFIRMATION
    assert result.error is ErrorCode.EXTENSION_PIN_FAILED
    assert result.evidence == {"pinned": "unconfirmed"}
    assert "拼图" in error_info(result.error).next_step


def test_enable_extension_requires_readback_confirmation():
    backend = FakeBackend(
        elements_by_window={
            WINDOW: [
                ElementInfo(
                    "50:Text:name",
                    "PatMail",
                    "Text",
                    automation_id="name",
                    depth=4,
                    parent_key=CARD_PARENT,
                ),
                ElementInfo(
                    "t",
                    "启用",
                    "CheckBox",
                    automation_id="enableToggle",
                    toggle_state=False,
                    depth=4,
                    parent_key=CARD_PARENT,
                ),
            ]
        }
    )
    states = {"enabled": False}

    def reader(_profile_dir, _extension_id):
        return snapshot(pinned=False, enabled=states["enabled"])

    tool = automator(backend, reader)
    tool.open_extensions_page()
    result = tool.enable_extension("a" * 32)
    assert result.status is OperationStatus.NEEDS_USER_CONFIRMATION
    assert result.error is ErrorCode.EXTENSION_ENABLE_FAILED
    assert backend.actions == [("toggle", WINDOW, "t", True)], (
        "the attributable toggle is clicked, but success still requires the state read-back to confirm"
    )
    states["enabled"] = True
    assert tool.enable_extension("a" * 32).status is OperationStatus.SKIPPED


def test_results_carry_structured_diagnostics():
    backend = FakeBackend(elements_by_window={WINDOW: []})
    tool = automator(backend, lambda *_: snapshot(pinned=False), timeout=0.005)
    tool.open_extensions_page()
    described = tool.pin_extension("a" * 32).describe()
    assert described["operation"] == "pin_extension"
    assert described["status"] == "NEEDS_USER_CONFIRMATION"
    assert described["error"] == "EXTENSION_PIN_FAILED"
    assert described["profile"] == "Profile 1"
    assert described["retryable"] is True
    assert isinstance(described["elapsedMs"], int)


def test_extensions_page_opens_through_the_omnibox_when_url_is_dropped():
    backend = FakeBackend(
        windows=[(WINDOW, "新标签页 - Google Chrome", BROWSER_PID)],
        elements_by_window={WINDOW: [ElementInfo("omni", "地址和搜索栏", "Edit", depth=2)]},
    )
    navigated = []

    def submit(_window_id, _key):
        navigated.append(True)
        backend.windows = [(WINDOW, "扩展程序 - Google Chrome", BROWSER_PID)]

    backend.submit = submit  # type: ignore[method-assign]
    tool = automator(backend, lambda *_: None)
    result = tool.open_extensions_page()
    assert result.ok
    assert result.evidence["method"] == "omnibox"
    assert navigated
    assert ("set_value", WINDOW, "omni", "chrome://extensions/") in backend.actions


def test_page_open_failure_offers_a_manual_step():
    backend = FakeBackend(
        windows=[(WINDOW, "新标签页 - Google Chrome", BROWSER_PID)],
        elements_by_window={WINDOW: []},
    )
    tool = automator(backend, lambda *_: None, timeout=0.005)
    result = tool.open_extensions_page()
    assert result.status is OperationStatus.NEEDS_USER_CONFIRMATION
    assert result.error is ErrorCode.USER_CONFIRMATION_REQUIRED
    assert "继续检测" in error_info(result.error).next_step


def test_other_chromium_browsers_are_never_targeted():
    backend = FakeBackend(
        windows=[(WINDOW, "扩展程序 - 360企业安全浏览器 13.3", BROWSER_PID)],
    )
    tool = automator(backend, lambda *_: None, timeout=0.005)
    result = tool.open_extensions_page()
    assert result.status is OperationStatus.FAILED
    assert result.error is ErrorCode.UI_AUTOMATION_UNAVAILABLE


class LateWindowBackend(FakeBackend):
    """Adds one window only after N enumerations (slow Chrome startup)."""

    def __init__(self, delayed, appears_after, **kwargs):
        super().__init__(**kwargs)
        self.delayed = delayed
        self.appears_after = appears_after
        self.calls = 0

    def window_titles(self):
        self.calls += 1
        if self.calls >= self.appears_after and self.delayed not in self.windows:
            self.windows = list(self.windows) + [self.delayed]
        return super().window_titles()


def test_launched_instance_never_borrows_a_foreign_window():
    """While our Chrome is still starting, the employee's daily browser window
    must not be picked even though its title carries the brand tokens."""
    foreign = (555, "新标签页 - Google Chrome", 77)
    backend = LateWindowBackend(
        (WINDOW, "扩展程序 - Google Chrome", BROWSER_PID),
        appears_after=3,
        windows=[foreign],
    )
    backend.running = {BROWSER_PID: True}
    backend.processes = {77: {"exe": CHROME_EXE, "commandLine": "chrome.exe --user-data-dir=C:/Other"}}
    tool = automator(backend, lambda *_: None, timeout=0.5)
    result = tool.launch_browser()
    assert result.ok
    assert result.evidence["match"] == "launched-process"
    assert result.evidence["windowId"] == WINDOW
    assert backend.actions == [], "no foreign window may ever be driven"


def test_companion_windows_are_never_browser_candidates():
    """A companion window of the launched process (Chrome's ``Default IME``
    window appears before the real window) exposes no omnibox — it must never
    be selected as the addressable browser."""
    backend = FakeBackend(
        windows=[
            (700, "Default IME", BROWSER_PID),
            (WINDOW, "扩展程序 - Google Chrome", BROWSER_PID),
        ]
    )
    backend.running = {BROWSER_PID: True}
    tool = automator(backend, lambda *_: None, timeout=0.5)
    result = tool.launch_browser()
    assert result.ok
    assert result.evidence["match"] == "launched-process"
    assert result.evidence["windowId"] == WINDOW
    assert backend.actions == [], "the companion window must never be driven"


def test_a_companion_window_alone_is_never_driven():
    backend = FakeBackend(windows=[(701, "Default IME", BROWSER_PID)])
    backend.running = {BROWSER_PID: True}
    tool = automator(backend, lambda *_: None, timeout=0.05)
    result = tool.launch_browser()
    assert result.status is OperationStatus.FAILED
    assert result.error is ErrorCode.UI_AUTOMATION_UNAVAILABLE
    assert backend.actions == []


def test_handoff_matches_only_the_window_of_the_target_user_data_dir():
    """When Chrome hands the request to a running instance, the window still
    has to be *proven* to serve our user data dir before it is driven."""
    backend = FakeBackend(
        windows=[
            (501, "扩展程序 - 360企业安全浏览器 13.3", 77),
            (502, "新标签页 - Google Chrome", 88),
            (503, "扩展程序 - Google Chrome", 99),
        ]
    )
    backend.running = {BROWSER_PID: False}  # our launch process handed off and exited
    backend.processes = {
        77: {"exe": "C:/Program Files/360/360se.exe", "commandLine": "360se.exe"},
        88: {"exe": CHROME_EXE, "commandLine": "chrome.exe --user-data-dir=C:/Other"},
        99: {"exe": CHROME_EXE, "commandLine": f'"{CHROME_EXE}"'},
    }
    tool = automator(backend, lambda *_: None, timeout=0.5)
    tool._launch_pid = BROWSER_PID
    result = tool.open_extensions_page()
    assert result.ok
    assert result.evidence["match"] == "owned-process"
    assert result.evidence["windowId"] == 503


def test_handoff_falls_back_to_brand_only_when_probing_is_unavailable():
    backend = FakeBackend(
        windows=[
            (551, "新标签页 - Google Chrome", 77),
            (552, "扩展程序 - Google Chrome", 88),
        ]
    )
    backend.running = {BROWSER_PID: False}
    tool = automator(backend, lambda *_: None, timeout=0.5)
    tool._launch_pid = BROWSER_PID
    tool._windows_before_launch = frozenset({551})
    result = tool.open_extensions_page()
    assert result.ok
    assert result.evidence["match"] == "brand-title"
    assert result.evidence["windowId"] == 552, "only windows opened after our launch qualify"


def ext_root(tmp_path) -> Path:
    root = tmp_path / "current"
    root.mkdir()
    (root / "manifest.json").write_text('{"manifest_version": 3}', encoding="utf-8")
    return root


LOAD_UNPACKED_BUTTON = ElementInfo("load-unpacked", "加载已解压的扩展程序", "Button", depth=2)


def test_stale_folder_dialog_is_dismissed_before_clicking(tmp_path):
    root = ext_root(tmp_path)
    backend = FakeBackend(
        windows=[
            (WINDOW, "扩展程序 - Google Chrome", BROWSER_PID),
            (DIALOG, "选择扩展程序目录。", STALE_PID),
        ],
        elements_by_window={
            WINDOW: [LOAD_UNPACKED_BUTTON],
            DIALOG: [ElementInfo("cancel", "取消", "Button", depth=1)],
        },
    )
    backend.processes[STALE_PID] = dict(OWNED_PROCESS_INFO)
    tool = automator(backend, lambda *_: snapshot(), timeout=0.5)
    tool.open_extensions_page()
    result = tool.load_unpacked_extension(root)
    assert result.ok
    kinds = [action[0] for action in backend.actions]
    assert kinds == ["invoke", "invoke", "set_value", "invoke"]
    assert backend.actions[0] == ("invoke", DIALOG, "cancel", None), "stale dialog is cancelled first"
    assert backend.actions[1] == ("invoke", WINDOW, "load-unpacked", None)


def test_unremovable_stale_dialog_stops_with_precise_guidance(tmp_path):
    root = ext_root(tmp_path)
    backend = FakeBackend(
        windows=[
            (WINDOW, "扩展程序 - Google Chrome", BROWSER_PID),
            (DIALOG, "选择扩展程序目录。", STALE_PID),
        ],
        elements_by_window={
            WINDOW: [LOAD_UNPACKED_BUTTON],
            DIALOG: [],
        },
    )
    backend.processes[STALE_PID] = dict(OWNED_PROCESS_INFO)
    tool = automator(backend, lambda *_: snapshot(), timeout=0.02)
    tool.open_extensions_page()
    result = tool.load_unpacked_extension(root)
    assert result.status is OperationStatus.NEEDS_USER_CONFIRMATION
    assert result.error is ErrorCode.USER_CONFIRMATION_REQUIRED
    assert result.evidence == {
        "blockedDialogs": [{"title": "选择扩展程序目录。", "attribution": "ours", "windowId": DIALOG}]
    }
    kinds = [action[0] for action in backend.actions]
    assert kinds == [], "the click must not proceed through an unproven dialog state"


def test_unattributed_stale_dialog_blocks_the_click_but_is_never_driven(tmp_path):
    """A same-titled dialog whose host cannot be attributed is never driven —
    cancelling someone else's picker is not ours to do — but it blocks the
    click: proceeding through a dialog state we cannot attribute would leave
    the fresh click unprovable."""
    root = ext_root(tmp_path)
    backend = FakeBackend(
        windows=[
            (WINDOW, "扩展程序 - Google Chrome", BROWSER_PID),
            (DIALOG, "选择扩展程序目录。", STALE_PID),
        ],
        elements_by_window={
            WINDOW: [LOAD_UNPACKED_BUTTON],
            DIALOG: [ElementInfo("cancel", "取消", "Button", depth=1)],
        },
    )
    tool = automator(backend, lambda *_: snapshot(), timeout=0.02)
    tool.open_extensions_page()
    result = tool.load_unpacked_extension(root)
    assert result.status is OperationStatus.NEEDS_USER_CONFIRMATION
    assert result.evidence == {
        "blockedDialogs": [{"title": "选择扩展程序目录。", "attribution": "unknown", "windowId": DIALOG}]
    }
    assert [action[0] for action in backend.actions] == [], "an unattributed dialog is never driven"


def test_foreign_stale_dialog_is_never_touched_and_never_blocks(tmp_path):
    root = ext_root(tmp_path)
    backend = FakeBackend(
        windows=[
            (WINDOW, "扩展程序 - Google Chrome", BROWSER_PID),
            (STALE_DIALOG, "选择扩展程序目录。", STALE_PID),
        ],
        elements_by_window={
            WINDOW: [LOAD_UNPACKED_BUTTON],
            STALE_DIALOG: [ElementInfo("cancel", "取消", "Button", depth=1)],
        },
    )
    backend.processes[STALE_PID] = dict(FOREIGN_PROCESS_INFO)
    tool = automator(backend, lambda *_: snapshot(), timeout=0.5)
    tool.open_extensions_page()
    result = tool.load_unpacked_extension(root)
    assert result.ok
    assert result.evidence["match"] == "owned-process"
    assert all(action[1] != STALE_DIALOG for action in backend.actions), (
        "another application's dialog is never driven"
    )


def test_generic_title_dialog_without_ownership_is_never_driven(tmp_path):
    """ "选择文件夹" could be any application's picker; without a proof of
    ownership the generic title is never trusted, not even degraded."""
    root = ext_root(tmp_path)
    backend = FakeBackend(
        elements_by_window={WINDOW: [LOAD_UNPACKED_BUTTON]},
        dialog_window=(DIALOG, "选择文件夹", DIALOG_PID),
        dialog_process_info=None,
    )
    tool = automator(backend, lambda *_: snapshot(), timeout=0.02)
    tool.open_extensions_page()
    result = tool.load_unpacked_extension(root)
    assert result.status is OperationStatus.NEEDS_USER_CONFIRMATION
    assert result.evidence == {
        "dialogCandidates": [{"title": "选择文件夹", "attribution": "unknown", "windowId": DIALOG}]
    }
    assert [action[0] for action in backend.actions] == ["invoke"], "the dialog is never driven"


def test_self_describing_title_degrades_only_when_probing_is_unavailable(tmp_path):
    """When process probing yields *nothing at all*, a self-describing title
    plus the expected layout is the only acceptable fallback (and it is
    recorded as a degraded tier)."""
    root = ext_root(tmp_path)
    backend = FakeBackend(
        elements_by_window={WINDOW: [LOAD_UNPACKED_BUTTON]},
        dialog_window=(DIALOG, "选择扩展程序目录。", DIALOG_PID),
        dialog_process_info=None,
    )
    tool = automator(backend, lambda *_: snapshot(), timeout=0.5)
    tool.open_extensions_page()
    result = tool.load_unpacked_extension(root)
    assert result.ok
    assert result.evidence["selectedPath"] == str(root)
    assert result.evidence["match"] == "title-structure"


def test_partial_process_evidence_never_degrades_to_title_trust(tmp_path):
    """Probing that works but is inconclusive (no command line) must not be
    overruled by even a self-describing title — the fallback is reserved for
    probing being *entirely* unavailable."""
    root = ext_root(tmp_path)
    backend = FakeBackend(
        elements_by_window={WINDOW: [LOAD_UNPACKED_BUTTON]},
        dialog_window=(DIALOG, "选择扩展程序目录。", DIALOG_PID),
        dialog_process_info={"exe": CHROME_EXE},
    )
    tool = automator(backend, lambda *_: snapshot(), timeout=0.02)
    tool.open_extensions_page()
    result = tool.load_unpacked_extension(root)
    assert result.status is OperationStatus.NEEDS_USER_CONFIRMATION
    assert result.evidence == {
        "dialogCandidates": [{"title": "选择扩展程序目录。", "attribution": "unknown", "windowId": DIALOG}]
    }
    assert [action[0] for action in backend.actions] == ["invoke"], "the dialog is never driven"


class LateLayoutBackend(FakeBackend):
    """The folder dialog exposes its control tree only after a few polls
    (Chrome is still building it) — the wait loop must poll again."""

    def __init__(self, layout_after, **kwargs):
        super().__init__(**kwargs)
        self.layout_after = layout_after
        self.dialog_polls = 0

    def elements(self, window_id):
        if window_id == self.dialog_window[0]:
            self.dialog_polls += 1
            if self.dialog_polls <= self.layout_after:
                return []
        return super().elements(window_id)


def test_dialog_layout_is_polled_again_while_the_control_tree_builds(tmp_path):
    root = ext_root(tmp_path)
    backend = LateLayoutBackend(3, elements_by_window={WINDOW: [LOAD_UNPACKED_BUTTON]})
    tool = automator(backend, lambda *_: snapshot(), timeout=0.5)
    tool.open_extensions_page()
    result = tool.load_unpacked_extension(root)
    assert result.ok
    assert result.evidence["match"] == "owned-process"
    assert backend.dialog_polls > 1, "the layout gate must poll again instead of giving up"
    assert [action[0] for action in backend.actions] == ["invoke", "set_value", "invoke"]


def test_foreign_fresh_dialog_is_never_driven(tmp_path):
    root = ext_root(tmp_path)
    backend = FakeBackend(
        elements_by_window={WINDOW: [LOAD_UNPACKED_BUTTON]},
        dialog_process_info=FOREIGN_PROCESS_INFO,
    )
    tool = automator(backend, lambda *_: snapshot(), timeout=0.02)
    tool.open_extensions_page()
    result = tool.load_unpacked_extension(root)
    assert result.status is OperationStatus.NEEDS_USER_CONFIRMATION
    assert result.evidence == {
        "dialogCandidates": [{"title": "选择文件夹", "attribution": "foreign", "windowId": DIALOG}]
    }
    assert [action[0] for action in backend.actions] == ["invoke"], "the dialog is never driven"


def test_our_dialog_without_the_expected_layout_is_never_driven(tmp_path):
    root = ext_root(tmp_path)
    backend = FakeBackend(
        elements_by_window={WINDOW: [LOAD_UNPACKED_BUTTON]},
        dialog_elements=[],
    )
    tool = automator(backend, lambda *_: snapshot(), timeout=0.02)
    tool.open_extensions_page()
    result = tool.load_unpacked_extension(root)
    assert result.status is OperationStatus.NEEDS_USER_CONFIRMATION
    assert result.evidence == {
        "dialogCandidates": [{"title": "选择文件夹", "attribution": "ours", "windowId": DIALOG}]
    }
    assert [action[0] for action in backend.actions] == ["invoke"], "the dialog is never driven"


def test_owned_window_choice_never_prefers_a_folder_dialog():
    """A helper window of our own instance (the folder dialog) must never be
    driven as the browser, even though its title contains the page token."""
    backend = FakeBackend(
        windows=[
            (701, "选择扩展程序目录。", 77),
            (702, "新标签页 - Google Chrome", 88),
        ]
    )
    backend.running = {BROWSER_PID: False}
    backend.processes = {
        77: {"exe": CHROME_EXE, "commandLine": OWNED_COMMAND_LINE_QUOTED_ARG},
        88: {"exe": CHROME_EXE, "commandLine": OWNED_COMMAND_LINE_QUOTED_ARG},
    }
    tool = automator(backend, lambda *_: None, timeout=0.2)
    tool._launch_pid = BROWSER_PID
    result = tool.open_extensions_page()
    assert result.status is OperationStatus.NEEDS_USER_CONFIRMATION
    assert result.evidence["windowId"] == 702
    assert result.evidence["windowTitle"] == "新标签页 - Google Chrome"


def test_owned_window_choice_prefers_the_extensions_page_window():
    backend = FakeBackend(
        windows=[
            (601, "选择文件夹", 77),
            (602, "扩展程序 - Google Chrome", 88),
        ]
    )
    backend.running = {BROWSER_PID: False}
    backend.processes = {
        77: {"exe": CHROME_EXE, "commandLine": OWNED_COMMAND_LINE},
        88: {"exe": CHROME_EXE, "commandLine": OWNED_COMMAND_LINE},
    }
    tool = automator(backend, lambda *_: None, timeout=0.2)
    tool._launch_pid = BROWSER_PID
    result = tool.open_extensions_page()
    assert result.ok
    assert result.evidence["match"] == "owned-process"
    assert result.evidence["windowId"] == 602
    assert result.evidence["method"] == "already-open"


def test_state_readback_waits_for_chromes_async_write():
    """Chrome persists the extension record asynchronously after Load
    unpacked; the proof must wait for it instead of declaring absence."""
    backend = FakeBackend(
        elements_by_window={WINDOW: [ElementInfo("t", "启用", "CheckBox", toggle_state=False, depth=4)]}
    )
    calls: list[int] = []

    def reader(_profile_dir, _extension_id):
        calls.append(len(calls))
        return snapshot(pinned=False, enabled=True) if len(calls) > 3 else None

    tool = automator(backend, reader, timeout=0.5)
    tool.open_extensions_page()
    result = tool.enable_extension("a" * 32)
    assert result.status is OperationStatus.SKIPPED
    assert len(calls) > 3, "the readback must poll until the record lands"
    verified = tool.verify_extension("a" * 32, "2.0.0")
    assert verified.ok


# ------------------------------------------------------------ remove_extension

REMOVE_DIALOG = 4545
ALPHA_REMOVE = "60:Button:removeButton"
BETA_REMOVE = "68:Button:removeButton"


def card_tree(extra=()) -> list[ElementInfo]:
    """Two extension cards flattened as ordered siblings under one container —
    the shape measured on real Chrome 156 (see verification notes)."""
    return [
        ElementInfo(
            "56:Text:name",
            "PatMail Probe Alpha",
            "Text",
            automation_id="name",
            depth=9,
            parent_key=CARD_PARENT,
        ),
        ElementInfo(
            "58:Text:id",
            "ID：aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "Text",
            depth=9,
            parent_key=CARD_PARENT,
        ),
        ElementInfo(
            ALPHA_REMOVE,
            "移除",
            "Button",
            automation_id="removeButton",
            depth=9,
            parent_key=CARD_PARENT,
        ),
        ElementInfo(
            "64:Text:name",
            "PatMail Probe Beta",
            "Text",
            automation_id="name",
            depth=9,
            parent_key=CARD_PARENT,
        ),
        ElementInfo(
            "66:Text:id",
            "ID：bcgaacobgnnalbcaenlnbdliijjfnece",
            "Text",
            depth=9,
            parent_key=CARD_PARENT,
        ),
        ElementInfo(
            BETA_REMOVE,
            "移除",
            "Button",
            automation_id="removeButton",
            depth=9,
            parent_key=CARD_PARENT,
        ),
        *extra,
    ]


def test_remove_targets_only_the_card_of_the_target_extension():
    """The first Remove button on the page may belong to another extension —
    only the button inside *our* card may ever be clicked."""
    backend = FakeBackend(
        elements_by_window={WINDOW: card_tree()},
        remove_dialog_window=(REMOVE_DIALOG, "要删除“PatMail Probe Alpha”吗？", DIALOG_PID),
        remove_trigger=ALPHA_REMOVE,
    )

    def reader(_profile_dir, _extension_id):
        confirmed = any(action[1] == REMOVE_DIALOG for action in backend.actions)
        return None if confirmed else snapshot(name="PatMail Probe Alpha")

    tool = automator(backend, reader, timeout=0.2)
    tool.open_extensions_page()
    result = tool.remove_extension("a" * 32)
    assert result.ok
    assert result.evidence == {
        "removed": True,
        "changed": True,
        "confirm": "confirmed",
        "match": "owned-process",
        "dialog": REMOVE_DIALOG,
    }
    assert backend.actions[0] == ("invoke", WINDOW, ALPHA_REMOVE, None)
    assert backend.actions[1] == ("activate", REMOVE_DIALOG, "dlg-remove", None), (
        "the confirmation button is keyboard-activated: UIA Invoke silently "
        "no-ops on this dialog (measured on Chrome 156)"
    )
    assert all(action[2] != BETA_REMOVE for action in backend.actions), (
        "the neighboring extension's Remove button must never be clicked"
    )


def test_unactivatable_confirmation_leaves_the_removal_unproven():
    backend = FakeBackend(
        elements_by_window={WINDOW: card_tree()},
        remove_dialog_window=(REMOVE_DIALOG, "要删除“PatMail Probe Alpha”吗？", DIALOG_PID),
        remove_trigger=ALPHA_REMOVE,
    )

    def explode(_window_id, _key):
        raise RuntimeError("focus refused")

    backend.activate = explode  # type: ignore[method-assign]
    tool = automator(backend, lambda *_: snapshot(name="PatMail Probe Alpha"), timeout=0.02)
    tool.open_extensions_page()
    result = tool.remove_extension("a" * 32)
    assert result.status is OperationStatus.FAILED
    assert result.error is ErrorCode.INSTALL_STATE_INCONSISTENT
    assert result.evidence["confirm"] == "activate-failed"
    assert result.evidence["error"] == "focus refused"


def test_remove_matches_the_card_by_extension_id_when_the_name_is_unfamiliar():
    backend = FakeBackend(elements_by_window={WINDOW: card_tree()})
    tool = automator(backend, lambda *_: snapshot(name="Renamed Later"), timeout=0.02)
    tool.open_extensions_page()
    result = tool.remove_extension("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    assert backend.actions and backend.actions[0][2] == ALPHA_REMOVE, (
        "the card carrying this extension id is the only valid target"
    )
    assert result.status is OperationStatus.FAILED
    assert result.error is ErrorCode.INSTALL_STATE_INCONSISTENT


def test_remove_refuses_when_two_cards_could_be_ours():
    duplicated = card_tree(
        extra=[
            ElementInfo(
                "70:Text:name",
                "PatMail Probe Alpha",
                "Text",
                automation_id="name",
                depth=9,
                parent_key=CARD_PARENT,
            ),
            ElementInfo(
                "72:Button:removeButton",
                "移除",
                "Button",
                automation_id="removeButton",
                depth=9,
                parent_key=CARD_PARENT,
            ),
        ]
    )
    backend = FakeBackend(elements_by_window={WINDOW: duplicated})
    tool = automator(backend, lambda *_: snapshot(name="PatMail Probe Alpha"), timeout=0.02)
    tool.open_extensions_page()
    result = tool.remove_extension("a" * 32)
    assert result.status is OperationStatus.NEEDS_USER_CONFIRMATION
    assert result.error is ErrorCode.UI_SELECTOR_NOT_FOUND
    assert "cardCandidates" in result.evidence
    assert backend.actions == [], "an unproven card is never clicked"


def test_remove_confirmation_for_another_extension_is_never_driven():
    """A dialog that asks about a *different* extension is a second safety net:
    even our own dialog is only confirmed when the title names our extension."""
    backend = FakeBackend(
        elements_by_window={WINDOW: card_tree()},
        remove_dialog_window=(REMOVE_DIALOG, "要删除“Unrelated Thing”吗？", DIALOG_PID),
        remove_trigger=ALPHA_REMOVE,
    )
    tool = automator(backend, lambda *_: snapshot(name="PatMail Probe Alpha"), timeout=0.02)
    tool.open_extensions_page()
    result = tool.remove_extension("a" * 32)
    assert result.status is OperationStatus.FAILED
    assert result.error is ErrorCode.INSTALL_STATE_INCONSISTENT
    assert all(action[1] != REMOVE_DIALOG for action in backend.actions)
    assert result.evidence["removeDialogs"] == [
        {
            "title": "要删除“Unrelated Thing”吗？",
            "attribution": "ours",
            "windowId": REMOVE_DIALOG,
        }
    ]


def test_foreign_remove_confirmation_is_never_driven():
    backend = FakeBackend(
        elements_by_window={WINDOW: card_tree()},
        remove_dialog_window=(REMOVE_DIALOG, "要删除“PatMail Probe Alpha”吗？", DIALOG_PID),
        remove_dialog_process_info=FOREIGN_PROCESS_INFO,
        remove_trigger=ALPHA_REMOVE,
    )
    tool = automator(backend, lambda *_: snapshot(name="PatMail Probe Alpha"), timeout=0.02)
    tool.open_extensions_page()
    result = tool.remove_extension("a" * 32)
    assert result.status is OperationStatus.FAILED
    assert result.error is ErrorCode.INSTALL_STATE_INCONSISTENT
    assert all(action[1] != REMOVE_DIALOG for action in backend.actions)
    assert result.evidence["removeDialogs"][0]["attribution"] == "foreign"


def test_remove_without_a_confirmation_dialog_is_proven_by_readback():
    backend = FakeBackend(elements_by_window={WINDOW: card_tree()})

    def reader(_profile_dir, _extension_id):
        clicked = any(action[2] == ALPHA_REMOVE for action in backend.actions)
        return None if clicked else snapshot(name="PatMail Probe Alpha")

    tool = automator(backend, reader, timeout=0.02)
    tool.open_extensions_page()
    result = tool.remove_extension("a" * 32)
    assert result.ok
    assert result.evidence == {
        "removed": True,
        "changed": True,
        "confirm": "no-drivable-dialog",
    }
    assert backend.actions == [("invoke", WINDOW, ALPHA_REMOVE, None)]


# ------------------------------------- enable_extension card attribution

ALPHA_TOGGLE = "60:CheckBox:enableToggle"
BETA_TOGGLE = "68:CheckBox:enableToggle"


def enable_tree(extra=()) -> list[ElementInfo]:
    """Two extension cards flattened as ordered siblings, each carrying its
    own enable toggle — the same shape as the remove fixtures."""
    return [
        ElementInfo(
            "56:Text:name",
            "PatMail Probe Alpha",
            "Text",
            automation_id="name",
            depth=9,
            parent_key=CARD_PARENT,
        ),
        ElementInfo(
            "58:Text:id",
            "ID：aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "Text",
            depth=9,
            parent_key=CARD_PARENT,
        ),
        ElementInfo(
            ALPHA_TOGGLE,
            "启用",
            "CheckBox",
            automation_id="enableToggle",
            toggle_state=False,
            depth=9,
            parent_key=CARD_PARENT,
        ),
        ElementInfo(
            "64:Text:name",
            "PatMail Probe Beta",
            "Text",
            automation_id="name",
            depth=9,
            parent_key=CARD_PARENT,
        ),
        ElementInfo(
            "66:Text:id",
            "ID：bcgaacobgnnalbcaenlnbdliijjfnece",
            "Text",
            depth=9,
            parent_key=CARD_PARENT,
        ),
        ElementInfo(
            BETA_TOGGLE,
            "启用",
            "CheckBox",
            automation_id="enableToggle",
            toggle_state=False,
            depth=9,
            parent_key=CARD_PARENT,
        ),
        *extra,
    ]


def test_enable_targets_only_the_card_of_the_target_extension():
    """The first enable toggle on the page may belong to another extension —
    only the toggle inside *our* card may ever be flipped."""
    backend = FakeBackend(elements_by_window={WINDOW: enable_tree()})

    def reader(_profile_dir, _extension_id):
        toggled = any(action[2] == ALPHA_TOGGLE for action in backend.actions)
        return snapshot(name="PatMail Probe Alpha", enabled=toggled)

    tool = automator(backend, reader, timeout=0.2)
    tool.open_extensions_page()
    result = tool.enable_extension("a" * 32)
    assert result.ok
    assert result.evidence == {"enabled": True, "changed": True}
    assert backend.actions == [("toggle", WINDOW, ALPHA_TOGGLE, True)], (
        "only the target card's enable toggle may be flipped"
    )
    assert all(action[2] != BETA_TOGGLE for action in backend.actions), (
        "the neighboring extension's enable toggle must never be touched"
    )


def test_enable_refuses_when_two_cards_could_be_ours():
    duplicated = enable_tree(
        extra=[
            ElementInfo(
                "70:Text:name",
                "PatMail Probe Alpha",
                "Text",
                automation_id="name",
                depth=9,
                parent_key=CARD_PARENT,
            ),
            ElementInfo(
                "72:CheckBox:enableToggle",
                "启用",
                "CheckBox",
                automation_id="enableToggle",
                toggle_state=False,
                depth=9,
                parent_key=CARD_PARENT,
            ),
        ]
    )
    backend = FakeBackend(elements_by_window={WINDOW: duplicated})
    tool = automator(backend, lambda *_: snapshot(name="PatMail Probe Alpha", enabled=False), timeout=0.02)
    tool.open_extensions_page()
    result = tool.enable_extension("a" * 32)
    assert result.status is OperationStatus.NEEDS_USER_CONFIRMATION
    assert result.error is ErrorCode.EXTENSION_ENABLE_FAILED
    assert "cardCandidates" in result.evidence
    assert backend.actions == [], "an unproven card is never toggled"


def test_nested_breadth_first_card_uses_the_actual_parent_not_global_order():
    tree = [
        ElementInfo("doc", "Extensions", "Document"),
        ElementInfo("other-card", "", "Group", parent_key="doc"),
        ElementInfo("our-card", "", "Group", parent_key="doc"),
        ElementInfo("other-name", "Other", "Text", "name", parent_key="other-card"),
        ElementInfo("our-heading", "PatMail", "Heading", "extensionName", parent_key="our-card"),
        ElementInfo("other-controls", "", "Group", parent_key="other-card"),
        ElementInfo("our-controls", "", "Group", parent_key="our-card"),
        ElementInfo("other-remove", "Remove", "Button", "removeButton", parent_key="other-controls"),
        ElementInfo("our-remove", "Remove", "Button", "removeButton", parent_key="our-controls"),
    ]
    backend = FakeBackend(elements_by_window={WINDOW: tree})
    tool = automator(backend, lambda *_: snapshot(), timeout=0.02)
    tool.open_extensions_page()
    tool.remove_extension("a" * 32)
    assert ("invoke", WINDOW, "our-remove", None) in backend.actions
    assert not any(action[2] == "other-remove" for action in backend.actions)


def test_details_url_fallback_proves_identity_before_remove():
    extension_id = "a" * 32
    url = f"chrome://extensions/?id={extension_id}"
    backend = FakeBackend(
        elements_by_window={
            WINDOW: [ElementInfo("omni", "Address bar", "Edit", value="chrome://extensions/")]
        }
    )

    def submit(window_id, _key):
        backend.elements_by_window[window_id] = [
            ElementInfo("omni", "Address bar", "Edit", value=url),
            ElementInfo("heading", "PatMail", "Heading"),
            ElementInfo("detail-remove", "Remove extension", "Button"),
        ]

    backend.submit = submit
    tool = automator(
        backend,
        lambda *_: None if any(a[2] == "detail-remove" for a in backend.actions) else snapshot(),
        timeout=0.03,
    )
    tool.open_extensions_page()
    result = tool.remove_extension(extension_id)
    assert result.ok
    assert ("set_value", WINDOW, "omni", url) in backend.actions
    assert ("invoke", WINDOW, "detail-remove", None) in backend.actions


def test_details_fallback_never_clicks_if_url_does_not_match():
    backend = FakeBackend(
        elements_by_window={
            WINDOW: [ElementInfo("omni", "Address bar", "Edit", value="chrome://extensions/?id=" + "b" * 32)]
        }
    )
    tool = automator(backend, lambda *_: snapshot(), timeout=0.01)
    tool.open_extensions_page()
    result = tool.remove_extension("a" * 32)
    assert not result.ok
    assert all(action[0] not in ("invoke", "activate") for action in backend.actions)


def test_inline_remove_dialog_and_similarly_named_foreign_dialog():
    backend = FakeBackend(elements_by_window={WINDOW: card_tree()})
    original = backend.invoke

    def invoke(window_id, key):
        original(window_id, key)
        if key == ALPHA_REMOVE:
            backend.elements_by_window[window_id] += [
                ElementInfo("modal", 'Remove "PatMail Probe Alpha"?', "Dialog"),
                ElementInfo("modal-confirm", "Remove", "Button", parent_key="modal"),
                ElementInfo("modal-cancel", "Cancel", "Button", parent_key="modal"),
            ]

    backend.invoke = invoke
    tool = automator(
        backend,
        lambda *_: (
            None
            if any(a[2] == "modal-confirm" for a in backend.actions)
            else snapshot(name="PatMail Probe Alpha")
        ),
        timeout=0.03,
    )
    tool.open_extensions_page()
    result = tool.remove_extension("a" * 32)
    assert result.ok
    assert ("activate", WINDOW, "modal-confirm", None) in backend.actions


def test_pin_targets_only_the_named_row():
    backend = FakeBackend(
        elements_by_window={
            WINDOW: [
                ElementInfo("toolbar", "Extensions", "Button"),
                ElementInfo("other-row", "", "Group"),
                ElementInfo("our-row", "", "Group"),
                ElementInfo("other", "Other", "Text", parent_key="other-row"),
                ElementInfo("ours", "PatMail", "Text", parent_key="our-row"),
                ElementInfo("other-pin", "Pin", "Button", parent_key="other-row"),
                ElementInfo("our-pin", "Pin", "Button", parent_key="our-row"),
            ]
        }
    )
    tool = automator(backend, lambda *_: snapshot(pinned=False), timeout=0.01)
    tool.open_extensions_page()
    tool.pin_extension("a" * 32)
    assert ("invoke", WINDOW, "our-pin", None) in backend.actions
    assert all(a[2] != "other-pin" for a in backend.actions)


def test_dedicated_details_failure_returns_to_list_with_fresh_budget():
    extension_id = "a" * 32
    url = f"chrome://extensions/?id={extension_id}"
    backend = FakeBackend(
        elements_by_window={
            WINDOW: [
                ElementInfo("omni", "Address bar", "Edit", value=url),
                ElementInfo("heading", "PatMail Probe Alpha", "Heading"),
            ]
        }
    )

    def submit(window_id, _key):
        address = backend.actions[-1][3]
        assert address == "chrome://extensions/"
        backend.elements_by_window[window_id] = [
            ElementInfo("omni", "Address bar", "Edit", value=address),
            *card_tree(),
        ]

    backend.submit = submit
    tool = automator(
        backend,
        lambda *_: (
            None
            if any(a[2] == ALPHA_REMOVE for a in backend.actions)
            else snapshot(name="PatMail Probe Alpha")
        ),
        timeout=0.02,
    )
    assert tool.launch_browser(url).ok
    assert tool.remove_extension(extension_id).ok
    assert ("set_value", WINDOW, "omni", "chrome://extensions/") in backend.actions
    assert ("invoke", WINDOW, ALPHA_REMOVE, None) in backend.actions
