"""Browser automation: capability contract, selectors, Chrome UIA driver."""

from patmail_desktop.infrastructure.browser_automation.capabilities import (
    AutomationBackend,
    AutomationSession,
    ElementInfo,
    OperationResult,
    OperationStatus,
)
from patmail_desktop.infrastructure.browser_automation.chrome import ChromeUiAutomator

__all__ = [
    "AutomationBackend",
    "AutomationSession",
    "ChromeUiAutomator",
    "ElementInfo",
    "OperationResult",
    "OperationStatus",
]
