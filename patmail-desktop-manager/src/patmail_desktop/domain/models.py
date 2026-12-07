from enum import StrEnum
from typing import Protocol


class UpdateState(StrEnum):
    IDLE = "IDLE"
    CHECKING = "CHECKING"
    UPDATE_AVAILABLE = "UPDATE_AVAILABLE"
    DOWNLOADING = "DOWNLOADING"
    DOWNLOADED = "DOWNLOADED"
    VERIFYING = "VERIFYING"
    VERIFIED = "VERIFIED"
    STAGING = "STAGING"
    WAITING_FOR_IDLE = "WAITING_FOR_IDLE"
    BACKING_UP = "BACKING_UP"
    INSTALLING = "INSTALLING"
    RELOADING = "RELOADING"
    HEALTH_CHECKING = "HEALTH_CHECKING"
    COMMITTED = "COMMITTED"
    ROLLING_BACK = "ROLLING_BACK"
    ROLLED_BACK = "ROLLED_BACK"
    RECOVERY_REQUIRED = "RECOVERY_REQUIRED"
    FAILED = "FAILED"
    CANCELLED = "CANCELLED"


class BrowserCoordinator(Protocol):
    def prepare(self) -> None: ...
    def reload(self) -> None: ...
    def healthy(self, version: str) -> bool: ...
    def restore(self) -> None: ...
