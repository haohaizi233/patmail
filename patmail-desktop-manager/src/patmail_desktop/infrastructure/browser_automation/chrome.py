"""Chrome extension lifecycle operations through Windows UI Automation.

The automator drives the normal browser UI (chrome://extensions, the toolbar
menu and the standard folder dialog) via the accessibility control tree. It
never touches Secure Preferences, never installs through hidden switches and
never clicks by screen coordinates. Operations are idempotent: each one inspects
the current state before acting, and installation success is proven by reading
the extension state back from the profile — not by the dialog closing.
"""

from __future__ import annotations

import re
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from patmail_desktop.domain.errors import ErrorCode
from patmail_desktop.infrastructure.browser_automation import selectors
from patmail_desktop.infrastructure.browser_automation.capabilities import (
    AutomationBackend,
    ElementInfo,
    OperationResult,
    OperationStatus,
)
from patmail_desktop.infrastructure.chrome_env import ChromeInstallation
from patmail_desktop.infrastructure.chrome_profiles import ChromeProfile
from patmail_desktop.infrastructure.extension_state import ExtensionSnapshot, find_managed

EXTENSIONS_URL = "chrome://extensions/"
PAGE_TITLE_TOKENS = ("扩展程序", "Extensions")
# Chrome 的 Load-unpacked 对话框由独立进程承载（chrome.mojom.UtilWin），标题自描述。
DIALOG_TITLE_TOKENS = (
    "选择扩展程序目录",
    "Select the extension directory",
    "Select extension directory",
    "选择文件夹",
    "Select Folder",
    "浏览文件夹",
    "Browse For Folder",
)
# 只有自描述标题才允许在进程归属不可证时降级信任——通用标题（“选择文件夹”）
# 在繁忙桌面上可能属于任何应用的拾取器，没有归属证明就永不驱动。
DIALOG_SELF_DESCRIBING_TOKENS = (
    "选择扩展程序目录",
    "Select the extension directory",
    "Select extension directory",
)
# Chrome 113+ 在移除扩展前弹出独立顶层确认框（“要删除…吗？” / “Remove …?”）。
REMOVE_DIALOG_TITLE_TOKENS = ("删除", "移除", "Remove", "Delete")
BRAND_TOKENS = {"stable": "Google Chrome", "beta": "Google Chrome", "dev": "Google Chrome"}

StateReader = Callable[[Path, str], ExtensionSnapshot | None]


class ChromeUiAutomator:
    """Capability surface for one browser installation + one profile."""

    def __init__(
        self,
        installation: ChromeInstallation,
        profile: ChromeProfile,
        backend: AutomationBackend,
        *,
        state_reader: StateReader | None = None,
        timeout: float = 15.0,
        poll_interval: float = 0.25,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.installation = installation
        self.profile = profile
        self.backend = backend
        self.timeout = timeout
        self.poll_interval = poll_interval
        self.clock = clock
        self._window_id = 0
        self._window_pid = 0
        self._launch_pid = 0
        self._windows_before_launch: frozenset[int] = frozenset()
        self._state_reader = state_reader or _default_state_reader

    # ------------------------------------------------------------------ shared
    def _elapsed(self, started: float) -> int:
        return max(0, int((self.clock() - started) * 1000))

    def _success(
        self,
        operation: str,
        started: float,
        *,
        status: OperationStatus = OperationStatus.SUCCESS,
        evidence: dict[str, Any] | None = None,
        diagnostics: str = "",
    ) -> OperationResult:
        return OperationResult.success(
            operation,
            status=status,
            browser=str(self.installation.exe_path),
            profile=self.profile.directory_name,
            evidence=evidence,
            diagnostics=diagnostics,
            elapsed_ms=self._elapsed(started),
        )

    def _failure(
        self,
        operation: str,
        started: float,
        error: ErrorCode,
        *,
        diagnostics: str = "",
        evidence: dict[str, Any] | None = None,
    ) -> OperationResult:
        return OperationResult.failure(
            operation,
            error,
            browser=str(self.installation.exe_path),
            profile=self.profile.directory_name,
            diagnostics=diagnostics,
            evidence=evidence,
            elapsed_ms=self._elapsed(started),
        )

    def _needs_user(
        self,
        operation: str,
        started: float,
        error: ErrorCode,
        *,
        diagnostics: str = "",
        evidence: dict[str, Any] | None = None,
    ) -> OperationResult:
        return OperationResult.needs_user(
            operation,
            error,
            browser=str(self.installation.exe_path),
            profile=self.profile.directory_name,
            diagnostics=diagnostics,
            evidence=evidence,
            elapsed_ms=self._elapsed(started),
        )

    def _unsupported(
        self,
        operation: str,
        started: float,
        error: ErrorCode,
        *,
        diagnostics: str = "",
        evidence: dict[str, Any] | None = None,
    ) -> OperationResult:
        return OperationResult.unsupported(
            operation,
            error,
            browser=str(self.installation.exe_path),
            profile=self.profile.directory_name,
            diagnostics=diagnostics,
            evidence=evidence,
            elapsed_ms=self._elapsed(started),
        )

    def _wait_window(
        self,
        tokens: tuple[str, ...],
        started: float,
        *,
        same_process: bool = False,
        exclude: frozenset[int] = frozenset(),
    ) -> tuple[int, int] | None:
        """Locate a window by title tokens, scoped to the targeted browser.

        ``same_process`` restricts matches to the browser process we are already
        talking to. Otherwise a window counts only when it belongs to the process
        we started or is unmistakably a Google Chrome window — other Chromium
        browsers on the desktop are never touched. Windows listed in ``exclude``
        (already open before the action) are ignored so stale dialogs from older
        runs can never be driven. Returns ``(window_id, process_id)``.
        """
        brand = BRAND_TOKENS.get(self.installation.channel, "")
        while self.clock() - started < self.timeout:
            for window_id, title, process_id in self.backend.window_titles():
                if window_id in exclude:
                    continue
                if not any(token.casefold() in title.casefold() for token in tokens):
                    continue
                if same_process:
                    if self._window_pid and process_id == self._window_pid:
                        return window_id, process_id
                    if self._launch_pid and process_id == self._launch_pid:
                        return window_id, process_id
                    continue
                if self._launch_pid and process_id == self._launch_pid:
                    return window_id, process_id
                if brand and brand.casefold() in title.casefold():
                    return window_id, process_id
            time.sleep(self.poll_interval)
        return None

    def _wait_dialog(
        self, started: float, exclude: frozenset[int]
    ) -> tuple[int, int, str] | None:
        """Locate the Load-unpacked folder dialog opened by our click."""
        return self._wait_owned_dialog(
            exclude,
            title_tokens=DIALOG_TITLE_TOKENS,
            layout=(selectors.FOLDER_EDIT, selectors.FOLDER_CONFIRM),
            self_describing_tokens=DIALOG_SELF_DESCRIBING_TOKENS,
            budget=max(0.0, self.timeout - (self.clock() - started)),
        )

    def _wait_owned_dialog(
        self,
        exclude: frozenset[int],
        *,
        title_tokens: tuple[str, ...],
        layout: tuple[selectors.ControlSpec, ...],
        self_describing_tokens: tuple[str, ...] = (),
        name_token: str = "",
        budget: float,
    ) -> tuple[int, int, str] | None:
        """Locate a dialog opened by our click — and prove it.

        Chrome hosts helper dialogs in separate processes (the folder dialog
        in a ``chrome.mojom.UtilWin`` utility, the removal confirmation in the
        browser process), so a title alone is no proof on a busy desktop:
        another application's dialog can carry the same title. Three gates
        must pass together, checked *inside* the wait loop so a dialog that is
        still building its control tree is polled again instead of being
        mistaken for the wrong window:

        1. **freshness** — only windows opened after the click (``exclude``),
           so a stale dialog from an earlier run can never be driven;
        2. **ownership** — the host process must provably serve the targeted
           user data dir (``owned-process``). A process that provably belongs
           to someone else is never driven. When probing is *entirely*
           unavailable, the only acceptable fallback is a self-describing
           title plus the expected layout (``title-structure``); a generic
           title is never trusted without a proof of ownership. Operations
           that pass no ``self_describing_tokens`` (removal) accept no
           fallback at all;
        3. **layout** — the accessibility tree must expose every control in
           ``layout`` (structure-in-loop replaces pick-then-verify). When
           ``name_token`` is given it must appear in the title as well — for
           removal that is a second safety net proving the dialog asks about
           *this* extension.

        Returns ``(window_id, process_id, match_tier)``.
        """
        degraded: tuple[int, int, str] | None = None
        deadline = self.clock() + budget
        while self.clock() < deadline:
            candidates: list[tuple[int, str, int]] = []
            probing_available = False
            for window_id, title, process_id in self.backend.window_titles():
                if window_id in exclude:
                    continue
                if not any(token.casefold() in title.casefold() for token in title_tokens):
                    continue
                if name_token and name_token.casefold() not in title.casefold():
                    continue
                info = self.backend.process_info(process_id)
                if info:
                    probing_available = True
                attribution = self._classify_process(info)
                if attribution == "foreign":
                    continue  # someone else's window: never driven, never closed
                elements = self.backend.elements(window_id)
                if any(selectors.first(spec, elements) is None for spec in layout):
                    continue
                if attribution == "ours":
                    return window_id, process_id, "owned-process"
                candidates.append((window_id, title, process_id))
            if not probing_available:
                for window_id, title, process_id in candidates:
                    if any(
                        token.casefold() in title.casefold()
                        for token in self_describing_tokens
                    ):
                        degraded = (window_id, process_id, "title-structure")
                        break
            if degraded is not None:
                return degraded
            time.sleep(self.poll_interval)
        return None

    def _open_folder_dialogs(self) -> list[tuple[int, str, int]]:
        return [
            (window_id, title, process_id)
            for window_id, title, process_id in self.backend.window_titles()
            if any(token.casefold() in title.casefold() for token in DIALOG_TITLE_TOKENS)
        ]

    def _dismiss_stale_dialogs(self, budget: float = 3.0) -> list[dict[str, object]]:
        """Best-effort close of *our own* folder dialogs left open by earlier runs.

        A dialog left behind by a crashed run makes Chrome reuse it instead of
        opening a fresh one, so a fresh click can never be proven. Only dialogs
        whose host process provably serves the targeted user data dir are
        touched at all, and then strictly through the Cancel button — a no-op.
        A same-titled dialog of another application is left alone: closing it
        would drive a window that is not ours. An *unproven* dialog is never
        driven either, but it blocks the click — proceeding through a dialog
        state we cannot attribute would leave the fresh click unprovable.

        Returns the dialogs that block — our own that could not be closed,
        plus every unproven one — as ``{"title", "attribution", "windowId"}``
        records. A proven-foreign dialog never blocks.
        """
        deadline = self.clock() + budget
        while True:
            ours: list[tuple[int, str]] = []
            unproven: list[dict[str, object]] = []
            for window_id, title, process_id in self._open_folder_dialogs():
                attribution = self._classify_process(self.backend.process_info(process_id))
                if attribution == "ours":
                    ours.append((window_id, title))
                elif attribution == "unknown":
                    unproven.append(
                        {"title": title, "attribution": attribution, "windowId": window_id}
                    )
                # foreign: someone else's dialog — never driven, never blocking
            if not ours:
                return unproven
            if self.clock() >= deadline:
                return unproven + [
                    {"title": title, "attribution": "ours", "windowId": window_id}
                    for window_id, title in ours
                ]
            for dialog, _title in ours:
                cancel = selectors.first(selectors.CANCEL_BUTTON, self.backend.elements(dialog))
                if cancel is None:
                    continue
                try:
                    self.backend.invoke(dialog, cancel.key)
                except Exception:
                    continue
            time.sleep(self.poll_interval)

    def _classify_process(self, info: dict[str, str]) -> str:
        """Attribute a window process: ``ours`` / ``foreign`` / ``unknown``.

        Chrome hands requests over to an already-running instance of the same
        user data dir, so the window process may legitimately differ from the
        process we launched — ownership is proven from the process image path
        plus its ``--user-data-dir`` switch (absence of the switch means the
        default user data dir, which is the common case for a daily browser).
        Anything that cannot be proven stays ``unknown`` and is never treated
        as ours; anything proven to serve a different program or user data dir
        is ``foreign`` and is never driven.
        """
        if not info:
            return "unknown"
        exe = info.get("exe", "")
        if exe:
            try:
                ours = str(Path(self.installation.exe_path).resolve()).casefold()
                if str(Path(exe).resolve()).casefold() != ours:
                    return "foreign"  # a different program (other Chromium, hijack attempts, ...)
            except OSError:
                return "unknown"
        command_line = info.get("commandLine", "")
        if not command_line:
            return "unknown"
        try:
            target = str(Path(self.profile.path.parent).resolve()).casefold()
        except OSError:
            return "unknown"
        # Chromium quotes either the value (…="--user data dir") or the whole
        # switch argument ("--user-data-dir=… with spaces"); both must parse.
        value = None
        for pattern in (
            r'--user-data-dir="([^"]+)"',
            r'"--user-data-dir=([^"]+)"',
            r"--user-data-dir=(\S+)",
        ):
            found = re.search(pattern, command_line)
            if found:
                value = found.group(1)
                break
        if value is not None:
            try:
                resolved = str(Path(value).resolve()).casefold()
            except OSError:
                return "unknown"
            return "ours" if resolved == target else "foreign"
        # No explicit switch: Chromium uses the default user data dir.
        try:
            resolved = str(Path(self.installation.user_data_dir).resolve()).casefold()
        except OSError:
            return "unknown"
        return "ours" if resolved == target else "foreign"

    def _is_browser_window(self, window: tuple[int, str, int]) -> bool:
        """True for an addressable browser window — never a helper window.

        Chrome's top-level browser windows always carry the brand in the
        title (``<page> - <brand>`` or just ``<brand>`` for an empty tab),
        while companion windows of the same process never do — the IME
        window (``Default IME``) and other hidden helpers belong to the
        launched process yet expose no omnibox and must never be driven.
        With no known brand for the channel the title cannot be judged and
        only the dialog filter applies.
        """
        brand = BRAND_TOKENS.get(self.installation.channel, "")
        return not brand or brand.casefold() in window[1].casefold()

    def _is_folder_dialog(self, window: tuple[int, str, int]) -> bool:
        """True for a helper folder dialog — never the addressable browser.

        A main browser window title always carries the "<page> - <brand>"
        suffix, so a bare dialog-titled window is a helper dialog, while a page
        that merely *reads* like one (a tab titled "Select Folder") keeps its
        suffix and stays a browser candidate.
        """
        title = window[1].casefold()
        if not any(token.casefold() in title for token in DIALOG_TITLE_TOKENS):
            return False
        brand = BRAND_TOKENS.get(self.installation.channel, "")
        return not (brand and f" - {brand.casefold()}" in title)

    def _owns_target_process(self, pid: int) -> bool:
        """True only when the window process is *provably* our installation
        serving the targeted user data dir. Unknown is never treated as ours."""
        return self._classify_process(self.backend.process_info(pid)) == "ours"

    def _wait_browser_window(self, started: float) -> tuple[int, int, str] | None:
        """Locate the top-level window of the *targeted* browser instance.

        Ownership tiers, strongest first: ``launched-process`` (the window of
        the process we started), ``owned-process`` (same executable and user
        data dir, proven from the window's process), then the ``profile-title``
        and ``brand-title`` fallbacks for attach mode. While the process we
        started is still alive no weaker tier is ever accepted — another
        Google Chrome window on the desktop (for example the employee's daily
        browser) must never be driven by mistake. A helper folder dialog of
        our own instance is never a candidate at all: it is driven (if ever)
        only through the dedicated dialog protocol.
        """
        brand = BRAND_TOKENS.get(self.installation.channel, "")
        display = self.profile.display_name.strip()
        while self.clock() - started < self.timeout:
            candidates = [
                w
                for w in self.backend.window_titles()
                if w[1] and self._is_browser_window(w) and not self._is_folder_dialog(w)
            ]
            launched = [w for w in candidates if self._launch_pid and w[2] == self._launch_pid]
            if launched:
                return launched[0][0], launched[0][2], "launched-process"
            if self._launch_pid and self.backend.process_running(self._launch_pid):
                # Our instance owns the window; it has simply not appeared yet.
                time.sleep(self.poll_interval)
                continue
            owned = [w for w in candidates if w[1] and self._owns_target_process(w[2])]
            if owned:
                pick = self._prefer_browser_window(owned)
                return pick[0], pick[2], "owned-process"
            named = [
                w
                for w in candidates
                if display
                and display.casefold() in w[1].casefold()
                and brand
                and brand.casefold() in w[1].casefold()
            ]
            branded = [w for w in candidates if brand and brand.casefold() in w[1].casefold()]
            if self._launch_pid:
                # We started a dedicated instance and its process is gone
                # (Chrome handed the request to a running instance). Fall back
                # only to windows opened after our launch, and only when
                # process probing is entirely unavailable — probing that works
                # but proves "not ours" must never be overruled by a title.
                named = [w for w in named if w[0] not in self._windows_before_launch]
                branded = [w for w in branded if w[0] not in self._windows_before_launch]
                probed = [self.backend.process_info(w[2]) for w in candidates if w[1]]
                if any(probed):
                    time.sleep(self.poll_interval)
                    continue
            for group, reason in ((named, "profile-title"), (branded, "brand-title")):
                if group:
                    pick = self._prefer_browser_window(group)
                    return pick[0], pick[2], reason
            time.sleep(self.poll_interval)
        return None

    def _prefer_browser_window(
        self, windows: list[tuple[int, str, int]]
    ) -> tuple[int, str, int]:
        """Prefer the main browser window among *proven* candidates.

        Ownership is decided by the caller; this only orders what is most
        likely the addressable browser window — a window already showing the
        extensions page ranks above a branded main window, which ranks above
        a self-describing helper window (a folder dialog can never win).
        """
        brand = BRAND_TOKENS.get(self.installation.channel, "")

        def score(item: tuple[int, str, int]) -> tuple[bool, bool]:
            title = item[1].casefold()
            is_dialog = self._is_folder_dialog(item)
            page = not is_dialog and any(token.casefold() in title for token in PAGE_TITLE_TOKENS)
            branded = not is_dialog and bool(brand) and brand.casefold() in title
            return (page, branded)

        return max(windows, key=score)

    def _title_of(self, window_id: int) -> str:
        for candidate, title, _pid in self.backend.window_titles():
            if candidate == window_id:
                return title
        return ""

    def _card_control(
        self,
        elements: list[ElementInfo],
        extension_id: str,
        name: str,
        spec: selectors.ControlSpec,
    ) -> tuple[ElementInfo | None, list[dict[str, Any]]]:
        """Locate ``spec`` inside *this extension's* card — or prove nothing.

        On chrome://extensions every card is flattened into one container as
        *ordered siblings* (measured on Chrome 156), so a bare "first match"
        would act on whatever extension happens to be listed first — never
        acceptable for a destructive control. Cards are delimited by the name
        text node of each card (``EXTENSION_NAME_TEXT``); a card is ours when
        its name text equals the extension name or the segment carries our
        extension id. Returns the control only when exactly one of our cards
        holds exactly one match — anything else stays ``None`` and the caller
        refuses to click. The second return value describes the candidate
        cards for diagnostics.
        """
        positions = {element.key: index for index, element in enumerate(elements)}
        delimiters = [e for e in elements if selectors.EXTENSION_NAME_TEXT.matches(e)]
        wanted = name.strip().casefold()
        found: list[ElementInfo] = []
        candidates: list[dict[str, Any]] = []
        for index, anchor in enumerate(delimiters):
            start = positions[anchor.key]
            stop = len(elements)
            for later in delimiters[index + 1 :]:
                if later.parent_key == anchor.parent_key:
                    stop = positions[later.key]
                    break
            parent = anchor.parent_key
            segment = [
                e
                for e in elements[start:stop]
                if e.parent_key == parent or e.key == anchor.key
            ]
            ours = (wanted and anchor.name.strip().casefold() == wanted) or any(
                extension_id.casefold() in e.name.casefold() for e in segment
            )
            matches = [e for e in segment if spec.matches(e)]
            candidates.append(
                {
                    "cardName": anchor.name,
                    "ours": ours,
                    "matches": [e.describe() for e in matches],
                }
            )
            if not ours:
                continue
            if len(matches) != 1:
                return None, candidates  # ambiguous inside one card: never guess
            found.append(matches[0])
        if len(found) != 1:
            return None, candidates  # zero or several matching cards: never guess
        return found[0], candidates

    def _wait_element(
        self,
        spec: selectors.ControlSpec,
        started: float,
        window_id: int | None = None,
        *,
        timeout: float | None = None,
    ) -> ElementInfo | None:
        window = window_id if window_id is not None else self._window_id
        budget = self.timeout if timeout is None else timeout
        while self.clock() - started < budget:
            element = selectors.first(spec, self.backend.elements(window))
            if element is not None:
                return element
            time.sleep(self.poll_interval)
        return None

    def _page_open(self) -> bool:
        return any(token.casefold() in self._title_of(self._window_id).casefold() for token in PAGE_TITLE_TOKENS)

    def open_extensions_page(self, *, started: float | None = None) -> OperationResult:
        """Reach chrome://extensions/ through the normal browser UI.

        Some Chrome builds discard ``chrome://`` URLs handed over on the command
        line. In that case the address bar is driven through UI Automation; if
        even that is unavailable the employee gets an explicit manual step —
        the result is never faked.
        """
        started = started if started is not None else self.clock()
        found = self._wait_browser_window(started)
        if found is None:
            return self._failure(
                "open_extensions_page",
                started,
                ErrorCode.UI_AUTOMATION_UNAVAILABLE,
                diagnostics="no window of the targeted browser appeared",
            )
        self._window_id, self._window_pid, reason = found
        evidence: dict[str, Any] = {"windowId": self._window_id, "match": reason, "url": EXTENSIONS_URL}
        if self._page_open():
            evidence["method"] = "already-open"
            return self._success("open_extensions_page", started, evidence=evidence)

        phase = self.clock()
        omnibox = self._wait_element(selectors.OMNIBOX, phase)
        if omnibox is None:
            evidence["windowTitle"] = self._title_of(self._window_id)
            return self._needs_user(
                "open_extensions_page",
                started,
                ErrorCode.USER_CONFIRMATION_REQUIRED,
                diagnostics="omnibox not exposed in the accessibility tree",
                evidence=evidence,
            )
        try:
            self.backend.set_value(self._window_id, omnibox.key, EXTENSIONS_URL)
            self.backend.submit(self._window_id, omnibox.key)
        except Exception as error:
            return self._failure(
                "open_extensions_page",
                started,
                ErrorCode.UI_AUTOMATION_UNAVAILABLE,
                diagnostics=f"omnibox navigation failed: {error}",
                evidence=evidence,
            )
        evidence["method"] = "omnibox"
        phase = self.clock()
        while self.clock() - phase < self.timeout:
            if self._page_open():
                return self._success("open_extensions_page", started, evidence=evidence)
            time.sleep(self.poll_interval)
        evidence["windowTitle"] = self._title_of(self._window_id)
        return self._needs_user(
            "open_extensions_page",
            started,
            ErrorCode.USER_CONFIRMATION_REQUIRED,
            diagnostics="extensions page did not load after omnibox navigation",
            evidence=evidence,
        )

    def _snapshot(self, extension_id: str) -> ExtensionSnapshot | None:
        return self._state_reader(self.profile.path, extension_id)

    def _readback(
        self,
        extension_id: str,
        predicate: Callable[[ExtensionSnapshot | None], bool],
        budget: float | None = None,
    ) -> ExtensionSnapshot | None:
        """Poll profile state until it *proves* the outcome (or time runs out).

        Chrome writes profile state asynchronously after a click — and a
        brand-new profile may not flush ``Secure Preferences`` for tens of
        seconds — so a single snapshot would race it. The poll never turns
        absence of proof into success; it only gives the proof a window to
        arrive (real runs measured a 5–30s flush delay on a fresh profile).
        """
        if budget is None:
            budget = min(45.0, max(0.05, self.timeout))
        deadline = self.clock() + budget
        while True:
            snapshot = self._snapshot(extension_id)
            if predicate(snapshot):
                return snapshot
            if self.clock() >= deadline:
                return snapshot
            time.sleep(self.poll_interval)

    # ------------------------------------------------------------- capabilities
    def launch_browser(self, url: str = EXTENSIONS_URL) -> OperationResult:
        started = self.clock()
        user_data_dir = self.profile.path.parent
        arguments = [
            f"--user-data-dir={user_data_dir}",
            f"--profile-directory={self.profile.directory_name}",
            "--force-renderer-accessibility",
            "--no-first-run",
            "--no-default-browser-check",
            url,
        ]
        try:
            self._windows_before_launch = frozenset(w[0] for w in self.backend.window_titles())
            self._launch_pid = self.backend.launch(str(self.installation.exe_path), arguments)
        except OSError as error:
            return self._failure(
                "launch_browser", started, ErrorCode.UI_AUTOMATION_UNAVAILABLE, diagnostics=str(error)
            )
        return self.open_extensions_page(started=started)

    def inspect_developer_mode(self) -> OperationResult:
        started = self.clock()
        toggle = self._wait_element(selectors.DEVELOPER_MODE, started)
        if toggle is None:
            return self._unsupported(
                "inspect_developer_mode",
                started,
                ErrorCode.UI_SELECTOR_NOT_FOUND,
                diagnostics="developer-mode control not exposed in the accessibility tree",
            )
        enabled = toggle.toggle_state
        return self._success(
            "inspect_developer_mode",
            started,
            status=OperationStatus.SUCCESS if enabled else OperationStatus.SKIPPED,
            evidence={"enabled": enabled, "element": toggle.describe()},
        )

    def enable_developer_mode(self) -> OperationResult:
        """Idempotent: only toggles when currently off, then re-inspects."""
        started = self.clock()
        state = self.inspect_developer_mode()
        if state.status is OperationStatus.UNSUPPORTED:
            return self._unsupported(
                "enable_developer_mode",
                started,
                ErrorCode.UI_SELECTOR_NOT_FOUND,
                diagnostics="developer-mode toggle unavailable",
            )
        if state.evidence.get("enabled") is True:
            return self._success(
                "enable_developer_mode",
                started,
                status=OperationStatus.SKIPPED,
                evidence={"enabled": True, "changed": False},
            )
        toggle = self._wait_element(selectors.DEVELOPER_MODE, started)
        if toggle is None or not toggle.enabled:
            return self._unsupported(
                "enable_developer_mode",
                started,
                ErrorCode.UI_SELECTOR_NOT_FOUND,
                diagnostics="developer-mode toggle unavailable",
            )
        try:
            self.backend.toggle(self._window_id, toggle.key, True)
        except Exception as error:
            return self._failure(
                "enable_developer_mode", started, ErrorCode.UI_AUTOMATION_UNAVAILABLE, diagnostics=str(error)
            )
        verify = self.inspect_developer_mode()
        if verify.evidence.get("enabled") is not True:
            return self._needs_user(
                "enable_developer_mode",
                started,
                ErrorCode.USER_CONFIRMATION_REQUIRED,
                diagnostics="toggle did not report enabled; policy or UI may require the user",
            )
        return self._success(
            "enable_developer_mode", started, evidence={"enabled": True, "changed": True}
        )

    def load_unpacked_extension(self, path: Path) -> OperationResult:
        started = self.clock()
        if not path.is_dir() or not (path / "manifest.json").is_file():
            return self._failure(
                "load_unpacked_extension",
                started,
                ErrorCode.PACKAGE_INTEGRITY_INVALID,
                diagnostics=f"extension root invalid: {path}",
            )
        button = self._wait_element(selectors.LOAD_UNPACKED, started)
        if button is None:
            return self._unsupported(
                "load_unpacked_extension",
                started,
                ErrorCode.UI_SELECTOR_NOT_FOUND,
                diagnostics="load-unpacked control not exposed",
            )
        leftover = self._dismiss_stale_dialogs(budget=min(3.0, self.timeout))
        if leftover:
            return self._needs_user(
                "load_unpacked_extension",
                started,
                ErrorCode.USER_CONFIRMATION_REQUIRED,
                diagnostics=f"folder dialog(s) block the fresh click: {leftover}",
                evidence={"blockedDialogs": leftover},
            )
        known = frozenset(window_id for window_id, _title, _pid in self.backend.window_titles())
        try:
            self.backend.invoke(self._window_id, button.key)
        except Exception as error:
            return self._failure(
                "load_unpacked_extension",
                started,
                ErrorCode.UI_AUTOMATION_UNAVAILABLE,
                diagnostics=str(error),
            )
        found_dialog = self._wait_dialog(started, known)
        if found_dialog is None:
            current = []
            for window_id, title, process_id in self._open_folder_dialogs():
                current.append(
                    {
                        "title": title,
                        "attribution": self._classify_process(
                            self.backend.process_info(process_id)
                        ),
                        "windowId": window_id,
                    }
                )
            return self._needs_user(
                "load_unpacked_extension",
                started,
                ErrorCode.USER_CONFIRMATION_REQUIRED,
                diagnostics=(
                    "no folder dialog that is provably ours and exposes the "
                    "expected layout appeared within the timeout"
                ),
                evidence={"dialogCandidates": current} if current else None,
            )
        dialog, _dialog_pid, match_tier = found_dialog
        elements = self.backend.elements(dialog)
        edit = selectors.first(selectors.FOLDER_EDIT, elements)
        confirm = selectors.first(selectors.FOLDER_CONFIRM, elements)
        if edit is None or confirm is None:
            # The layout was proven inside the wait loop; losing it now means
            # the dialog changed hands or closed — never guess around it.
            return self._needs_user(
                "load_unpacked_extension",
                started,
                ErrorCode.USER_CONFIRMATION_REQUIRED,
                diagnostics="folder dialog layout disappeared before it could be driven",
                evidence={"dialog": dialog, "match": match_tier},
            )
        try:
            self.backend.set_value(dialog, edit.key, str(path))
            self.backend.invoke(dialog, confirm.key)
        except Exception as error:
            return self._failure(
                "load_unpacked_extension",
                started,
                ErrorCode.UI_AUTOMATION_UNAVAILABLE,
                diagnostics=str(error),
            )
        return self._success(
            "load_unpacked_extension",
            started,
            evidence={
                "selectedPath": str(path),
                "dialog": dialog,
                "match": match_tier,
            },
            diagnostics="folder accepted; installation is confirmed by state read-back",
        )

    def inspect_extension(self, extension_id: str) -> OperationResult:
        started = self.clock()
        snapshot = self._snapshot(extension_id)
        if snapshot is None:
            return self._success(
                "inspect_extension",
                started,
                status=OperationStatus.SKIPPED,
                evidence={"installed": False, "extensionId": extension_id},
            )
        return self._success(
            "inspect_extension", started, evidence={"installed": True, **snapshot.describe()}
        )

    def enable_extension(self, extension_id: str) -> OperationResult:
        started = self.clock()
        snapshot = self._readback(extension_id, lambda snap: snap is not None)
        if snapshot is None:
            return self._failure(
                "enable_extension",
                started,
                ErrorCode.EXTENSION_INSTALL_FAILED,
                diagnostics="extension is not installed in the target profile",
            )
        if snapshot.enabled:
            return self._success(
                "enable_extension",
                started,
                status=OperationStatus.SKIPPED,
                evidence={"enabled": True, "changed": False},
            )
        # Attribution before action: chrome://extensions flattens every card
        # into ordered siblings, so the first enable toggle on the page may
        # belong to another extension. Only the toggle proven to sit in
        # *this* extension's card is ever driven (same discipline as
        # remove_extension); an unattributable toggle means "manual enable",
        # never a click on a stranger's card.
        toggle: ElementInfo | None = None
        candidates: list[dict[str, Any]] = []
        while self.clock() - started < self.timeout:
            toggle, candidates = self._card_control(
                self.backend.elements(self._window_id),
                extension_id,
                snapshot.name,
                selectors.ENABLE_TOGGLE,
            )
            if toggle is not None:
                break
            time.sleep(self.poll_interval)
        if toggle is None:
            if any(candidate["matches"] for candidate in candidates):
                return self._needs_user(
                    "enable_extension",
                    started,
                    ErrorCode.EXTENSION_ENABLE_FAILED,
                    diagnostics=(
                        "cannot prove which enable toggle belongs to "
                        f"{snapshot.name!r}; manual enable required"
                    ),
                    evidence={"cardCandidates": candidates},
                )
            return self._needs_user(
                "enable_extension",
                started,
                ErrorCode.EXTENSION_ENABLE_FAILED,
                diagnostics="enable toggle not exposed; manual enable required",
            )
        try:
            self.backend.toggle(self._window_id, toggle.key, True)
        except Exception as error:
            return self._failure(
                "enable_extension",
                started,
                ErrorCode.EXTENSION_ENABLE_FAILED,
                diagnostics=str(error),
            )
        refreshed = self._readback(extension_id, lambda snap: snap is not None and snap.enabled)
        if refreshed is None or not refreshed.enabled:
            return self._needs_user(
                "enable_extension",
                started,
                ErrorCode.EXTENSION_ENABLE_FAILED,
                diagnostics="state read-back still reports disabled",
            )
        return self._success(
            "enable_extension", started, evidence={"enabled": True, "changed": True}
        )

    def pin_extension(self, extension_id: str) -> OperationResult:
        started = self.clock()
        snapshot = self._readback(extension_id, lambda snap: snap is not None)
        if snapshot is not None and snapshot.pinned:
            return self._success(
                "pin_extension",
                started,
                status=OperationStatus.SKIPPED,
                evidence={"pinned": True, "changed": False},
            )
        menu = self._wait_element(selectors.EXTENSIONS_TOOLBAR, started)
        if menu is None:
            return self._needs_user(
                "pin_extension",
                started,
                ErrorCode.EXTENSION_PIN_FAILED,
                diagnostics="toolbar extensions control not exposed",
            )
        try:
            self.backend.invoke(self._window_id, menu.key)
        except Exception as error:
            return self._failure(
                "pin_extension", started, ErrorCode.EXTENSION_PIN_FAILED, diagnostics=str(error)
            )
        # Verify the menu actually opened: Chromium-rendered popup triggers can
        # return S_OK from UIA Invoke with no effect (measured on the removal
        # confirmation). If nothing materialized, drive the same control with
        # focus + Space — the mechanism proven to work against those popups —
        # and only then wait the full budget.
        probe = self.clock()
        entry = self._wait_element(selectors.EXTENSION_MENU_ITEM, probe, timeout=3.0)
        pin = self._wait_element(selectors.PIN_TOGGLE, probe, timeout=3.0)
        menu_open = "invoke"
        if entry is None or pin is None:
            try:
                self.backend.activate(self._window_id, menu.key)
            except Exception as error:
                return self._failure(
                    "pin_extension", started, ErrorCode.EXTENSION_PIN_FAILED, diagnostics=str(error)
                )
            menu_open = "activate"
            entry = self._wait_element(selectors.EXTENSION_MENU_ITEM, started)
            pin = self._wait_element(selectors.PIN_TOGGLE, started)
        if entry is None or pin is None:
            exposed = [
                {"name": element.name, "type": element.control_type}
                for element in self.backend.elements(self._window_id)
                if element.name
            ]
            return self._needs_user(
                "pin_extension",
                started,
                ErrorCode.EXTENSION_PIN_FAILED,
                diagnostics="extension entry or pin toggle not exposed; manual pin required",
                evidence={
                    "menuOpen": menu_open,
                    "candidates": exposed[:40],
                },
            )
        try:
            self.backend.invoke(self._window_id, pin.key)
        except Exception as error:
            return self._failure(
                "pin_extension", started, ErrorCode.EXTENSION_PIN_FAILED, diagnostics=str(error)
            )
        refreshed = self._readback(extension_id, lambda snap: snap is not None and snap.pinned)
        pinned = bool(refreshed and refreshed.pinned)
        if not pinned:
            return self._needs_user(
                "pin_extension",
                started,
                ErrorCode.EXTENSION_PIN_FAILED,
                diagnostics="pin state unconfirmed after click; reported as pending confirmation",
                evidence={"pinned": "unconfirmed"},
            )
        return self._success(
            "pin_extension", started, evidence={"pinned": True, "changed": True}
        )

    def inspect_pin_state(self, extension_id: str) -> OperationResult:
        started = self.clock()
        snapshot = self._snapshot(extension_id)
        if snapshot is None:
            return self._failure(
                "inspect_pin_state",
                started,
                ErrorCode.EXTENSION_INSTALL_FAILED,
                diagnostics="extension not installed",
            )
        return self._success(
            "inspect_pin_state",
            started,
            status=OperationStatus.SUCCESS if snapshot.pinned else OperationStatus.SKIPPED,
            evidence={"pinned": snapshot.pinned},
        )

    def reload_extension(self) -> OperationResult:
        """Reload runs through the bound extension's OTA command channel."""
        started = self.clock()
        return self._success(
            "reload_extension",
            started,
            status=OperationStatus.SKIPPED,
            diagnostics="reload is executed by the bound extension via the OTA command channel",
        )

    def remove_extension(self, extension_id: str) -> OperationResult:
        started = self.clock()
        snapshot = self._snapshot(extension_id)
        if snapshot is None:
            return self._success(
                "remove_extension",
                started,
                status=OperationStatus.SKIPPED,
                evidence={"removed": True, "changed": False},
            )
        remove: ElementInfo | None = None
        candidates: list[dict[str, Any]] = []
        while self.clock() - started < self.timeout:
            remove, candidates = self._card_control(
                self.backend.elements(self._window_id),
                extension_id,
                snapshot.name,
                selectors.REMOVE_BUTTON,
            )
            if remove is not None:
                break
            time.sleep(self.poll_interval)
        if remove is None:
            if any(candidate["matches"] for candidate in candidates):
                return self._needs_user(
                    "remove_extension",
                    started,
                    ErrorCode.UI_SELECTOR_NOT_FOUND,
                    diagnostics=(
                        "cannot prove which Remove button belongs to "
                        f"{snapshot.name!r}; manual uninstall required"
                    ),
                    evidence={"cardCandidates": candidates},
                )
            return self._needs_user(
                "remove_extension",
                started,
                ErrorCode.UI_SELECTOR_NOT_FOUND,
                diagnostics="remove control not exposed; manual uninstall required",
            )
        known = frozenset(window_id for window_id, _title, _pid in self.backend.window_titles())
        try:
            self.backend.invoke(self._window_id, remove.key)
        except Exception as error:
            return self._failure(
                "remove_extension",
                started,
                ErrorCode.UI_AUTOMATION_UNAVAILABLE,
                diagnostics=str(error),
            )
        # Chrome 113+ only deletes after the "要删除…吗？" confirmation; a
        # dialog that is not provably ours, or that asks about another
        # extension, is never driven — the state read-back decides instead.
        confirmation = self._confirm_removal(known, snapshot.name)
        remaining = self._readback(extension_id, lambda snap: snap is None)
        if remaining is not None:
            evidence: dict[str, Any] = {
                "card": remove.describe(),
                **confirmation,
            }
            open_dialogs = [
                {
                    "title": title,
                    "attribution": self._classify_process(
                        self.backend.process_info(process_id)
                    ),
                    "windowId": window_id,
                }
                for window_id, title, process_id in self.backend.window_titles()
                if any(
                    token.casefold() in title.casefold()
                    for token in REMOVE_DIALOG_TITLE_TOKENS
                )
            ]
            if open_dialogs:
                evidence["removeDialogs"] = open_dialogs
            return self._failure(
                "remove_extension",
                started,
                ErrorCode.INSTALL_STATE_INCONSISTENT,
                diagnostics="extension still present after remove",
                evidence=evidence,
            )
        return self._success(
            "remove_extension",
            started,
            evidence={"removed": True, "changed": True, **confirmation},
        )

    def _confirm_removal(self, exclude: frozenset[int], name: str) -> dict[str, Any]:
        """Confirm *our own* removal dialog — never anyone else's.

        Returns an outcome record for evidence. Chrome builds without a
        confirmation dialog report ``no-drivable-dialog`` and fall through:
        the state read-back remains the only success proof.
        """
        found = self._wait_owned_dialog(
            exclude,
            title_tokens=REMOVE_DIALOG_TITLE_TOKENS,
            layout=(selectors.REMOVE_BUTTON, selectors.CANCEL_BUTTON),
            name_token=name,
            budget=min(5.0, self.timeout),
        )
        if found is None:
            return {"confirm": "no-drivable-dialog"}
        dialog, _dialog_pid, match_tier = found
        confirm = selectors.first(selectors.REMOVE_BUTTON, self.backend.elements(dialog))
        if confirm is None:
            return {"confirm": "control-lost", "match": match_tier, "dialog": dialog}
        try:
            self.backend.activate(dialog, confirm.key)
        except Exception as error:
            return {
                "confirm": "activate-failed",
                "match": match_tier,
                "dialog": dialog,
                "error": str(error),
            }
        return {"confirm": "confirmed", "match": match_tier, "dialog": dialog}

    def verify_extension(self, extension_id: str, expected_version: str = "") -> OperationResult:
        started = self.clock()
        snapshot = self._readback(extension_id, lambda snap: snap is not None)
        if snapshot is None:
            return self._failure(
                "verify_extension",
                started,
                ErrorCode.EXTENSION_INSTALL_FAILED,
                diagnostics="profile reports no such extension after install",
            )
        if expected_version and snapshot.version != expected_version:
            return self._failure(
                "verify_extension",
                started,
                ErrorCode.INSTALL_STATE_INCONSISTENT,
                diagnostics=f"expected {expected_version}, profile reports {snapshot.version}",
            )
        warnings: list[str] = []
        if not snapshot.enabled:
            warnings.append("extension is installed but disabled")
        if not snapshot.pinned:
            warnings.append("extension is not pinned to the toolbar")
        return self._success(
            "verify_extension",
            started,
            evidence={"snapshot": snapshot.describe(), "warnings": warnings},
            diagnostics="; ".join(warnings),
        )

    def diagnostics(self) -> dict[str, Any]:
        return {
            "browser": self.installation.describe(),
            "profile": self.profile.describe(),
            "windowId": self._window_id,
            "backend": self.backend.diagnostics(),
        }


def _default_state_reader(profile_dir: Path, extension_id: str) -> ExtensionSnapshot | None:
    record = find_managed(profile_dir, extension_id)
    if record is None:
        return None
    return ExtensionSnapshot(
        extension_id=record.extension_id,
        name=record.name,
        version=record.version,
        enabled=record.enabled,
        pinned=record.pinned,
        path=record.path,
    )
