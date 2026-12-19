"""Browser automation capability contract.

Every operation returns a structured :class:`OperationResult` — never a bare
bool — so callers can distinguish "already done", "needs the employee" and
"capability unavailable", and so evidence can be logged per stage.

The platform-specific side lives behind :class:`AutomationBackend`; production
uses the Windows UI Automation implementation, tests use a scripted double.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any, Protocol

from patmail_desktop.domain.errors import ErrorCode


class OperationStatus(StrEnum):
    SUCCESS = "SUCCESS"
    SKIPPED = "SKIPPED"  # 幂等：目标状态已满足，没有做任何更改
    NEEDS_USER_CONFIRMATION = "NEEDS_USER_CONFIRMATION"
    FAILED = "FAILED"
    UNSUPPORTED = "UNSUPPORTED"  # 控件不可可靠访问 → 辅助安装流程


@dataclass(frozen=True)
class OperationResult:
    operation: str
    status: OperationStatus
    browser: str = ""
    profile: str = ""
    error: ErrorCode | None = None
    diagnostics: str = ""
    needs_user_confirmation: bool = False
    retryable: bool = False
    evidence: dict[str, Any] = field(default_factory=dict)
    elapsed_ms: int = 0

    @property
    def ok(self) -> bool:
        return self.status in (OperationStatus.SUCCESS, OperationStatus.SKIPPED)

    @classmethod
    def success(
        cls,
        operation: str,
        *,
        status: OperationStatus = OperationStatus.SUCCESS,
        browser: str = "",
        profile: str = "",
        evidence: dict[str, Any] | None = None,
        elapsed_ms: int = 0,
        diagnostics: str = "",
    ) -> OperationResult:
        return cls(
            operation, status, browser, profile, None, diagnostics, False, False, evidence or {}, elapsed_ms
        )

    @classmethod
    def failure(
        cls,
        operation: str,
        error: ErrorCode,
        *,
        browser: str = "",
        profile: str = "",
        diagnostics: str = "",
        evidence: dict[str, Any] | None = None,
        elapsed_ms: int = 0,
    ) -> OperationResult:
        from patmail_desktop.domain.errors import error_info

        info = error_info(error)
        return cls(
            operation,
            OperationStatus.FAILED,
            browser,
            profile,
            error,
            diagnostics,
            False,
            info.retryable,
            evidence or {},
            elapsed_ms,
        )

    @classmethod
    def needs_user(
        cls,
        operation: str,
        error: ErrorCode,
        *,
        browser: str = "",
        profile: str = "",
        diagnostics: str = "",
        evidence: dict[str, Any] | None = None,
        elapsed_ms: int = 0,
    ) -> OperationResult:
        return cls(
            operation,
            OperationStatus.NEEDS_USER_CONFIRMATION,
            browser,
            profile,
            error,
            diagnostics,
            True,
            True,
            evidence or {},
            elapsed_ms,
        )

    @classmethod
    def unsupported(
        cls,
        operation: str,
        error: ErrorCode,
        *,
        browser: str = "",
        profile: str = "",
        diagnostics: str = "",
        evidence: dict[str, Any] | None = None,
        elapsed_ms: int = 0,
    ) -> OperationResult:
        return cls(
            operation,
            OperationStatus.UNSUPPORTED,
            browser,
            profile,
            error,
            diagnostics,
            True,
            True,
            evidence or {},
            elapsed_ms,
        )

    def describe(self) -> dict[str, Any]:
        return {
            "operation": self.operation,
            "status": self.status.value,
            "browser": self.browser,
            "profile": self.profile,
            "error": self.error.value if self.error else "",
            "diagnostics": self.diagnostics[:2000],
            "needsUserConfirmation": self.needs_user_confirmation,
            "retryable": self.retryable,
            "evidence": self.evidence,
            "elapsedMs": self.elapsed_ms,
        }


@dataclass(frozen=True)
class ElementInfo:
    """One accessibility node as the automator understands it.

    ``parent_key`` links a node to its parent within the same walk so callers
    can reason about *subtree ownership* (which card a button belongs to)
    instead of guessing from list order.
    """

    key: str
    name: str
    control_type: str
    automation_id: str = ""
    enabled: bool = True
    toggle_state: bool | None = None
    value: str | None = None
    depth: int = 0
    parent_key: str = ""

    def describe(self) -> dict[str, Any]:
        return {
            "key": self.key,
            "name": self.name,
            "controlType": self.control_type,
            "automationId": self.automation_id,
            "enabled": self.enabled,
            "toggleState": self.toggle_state,
            "value": self.value,
            "depth": self.depth,
            "parentKey": self.parent_key,
        }


class AutomationBackend(Protocol):
    """Platform automation primitives. Implementations must stay passive-safe.

    ``window_id`` is an opaque platform window reference (the HWND on Windows).
    ``window_titles`` yields ``(window_id, title, process_id)`` so callers can
    target the right browser process instead of trusting a title alone.
    ``process_running`` / ``process_info`` prove which instance a window
    belongs to; an unknown process must report an empty dict and is never
    treated as the caller's own.
    """

    def launch(self, executable: str, arguments: list[str]) -> int: ...

    def window_titles(self) -> list[tuple[int, str, int]]: ...

    def elements(self, window_id: int) -> list[ElementInfo]: ...

    def invoke(self, window_id: int, key: str) -> None: ...

    def activate(self, window_id: int, key: str) -> None:
        """Keyboard-activate a located control (focus + Space).

        Chrome's remove-confirmation dialog accepts UIA Invoke calls that
        return success but do nothing (measured on Chrome 156), so buttons
        that must actually fire are driven by focusing the *exact* control
        found through the accessibility tree and sending Space — never by
        screen coordinates.
        """
        ...

    def toggle(self, window_id: int, key: str, value: bool) -> None: ...

    def set_value(self, window_id: int, key: str, value: str) -> None: ...

    def submit(self, window_id: int, key: str) -> None: ...

    def process_running(self, pid: int) -> bool: ...

    def process_info(self, pid: int) -> dict[str, str]: ...

    def diagnostics(self) -> dict[str, Any]: ...


@dataclass
class AutomationSession:
    """Binds a backend to one browser + profile target."""

    backend: AutomationBackend
    browser: str
    profile: str
    window_id: int = 0
