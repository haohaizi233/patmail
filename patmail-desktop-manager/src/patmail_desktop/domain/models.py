from enum import StrEnum
from typing import Protocol


class UpdateState(StrEnum):
    """Single lifecycle state family shared by first-install and OTA transactions.

    First-install states extend the original OTA states rather than forking a
    second machine: both flows persist through the same transaction journal and
    both terminate in the same terminal set.
    """

    IDLE = "IDLE"
    # OTA states (original engine).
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
    # First-install states.
    DISCOVERING_BROWSER = "DISCOVERING_BROWSER"
    SELECTING_PROFILE = "SELECTING_PROFILE"
    CHECKING_COMPATIBILITY = "CHECKING_COMPATIBILITY"
    PREPARING_FILES = "PREPARING_FILES"
    REGISTERING_NATIVE_HOST = "REGISTERING_NATIVE_HOST"
    WAITING_USER_AUTHORIZATION = "WAITING_USER_AUTHORIZATION"
    OPENING_BROWSER = "OPENING_BROWSER"
    CHECKING_DEVELOPER_MODE = "CHECKING_DEVELOPER_MODE"
    LOADING_EXTENSION = "LOADING_EXTENSION"
    VERIFYING_INSTALLATION = "VERIFYING_INSTALLATION"
    ENABLING_EXTENSION = "ENABLING_EXTENSION"
    PINNING_EXTENSION = "PINNING_EXTENSION"
    WAITING_HANDSHAKE = "WAITING_HANDSHAKE"
    COMMITTING = "COMMITTING"
    COMPLETED = "COMPLETED"
    COMPLETED_WITH_WARNINGS = "COMPLETED_WITH_WARNINGS"
    # Shared terminal / recovery states.
    ROLLING_BACK = "ROLLING_BACK"
    ROLLED_BACK = "ROLLED_BACK"
    RECOVERY_REQUIRED = "RECOVERY_REQUIRED"
    FAILED = "FAILED"
    CANCELLED = "CANCELLED"


TERMINAL_STATES = frozenset(
    {
        UpdateState.COMMITTED,
        UpdateState.COMPLETED,
        UpdateState.COMPLETED_WITH_WARNINGS,
        UpdateState.ROLLED_BACK,
        UpdateState.FAILED,
        UpdateState.CANCELLED,
    }
)

# First-install states from which a crashed run may already have touched the
# browser profile. Recovery of those rows is repair territory — the profile
# is re-verified by a real run, never guessed from the journal alone.
BROWSER_TOUCHED_STATES = frozenset(
    state.value
    for state in (
        UpdateState.WAITING_USER_AUTHORIZATION,
        UpdateState.OPENING_BROWSER,
        UpdateState.CHECKING_DEVELOPER_MODE,
        UpdateState.LOADING_EXTENSION,
        UpdateState.ENABLING_EXTENSION,
        UpdateState.PINNING_EXTENSION,
        UpdateState.VERIFYING_INSTALLATION,
        UpdateState.WAITING_HANDSHAKE,
        UpdateState.COMMITTING,
    )
)


class BrowserCoordinator(Protocol):
    """Commands sent to the bound extension on behalf of one update transaction.

    ``transaction_id`` is the journal row id of the transaction that commands
    the browser. It travels in the command envelope (spec: every ack is bound
    to a command id *and* a transaction id) so the desktop-side admission can
    tell the *requesting* transaction apart from real unfinished desktop work.
    """

    def prepare(self, transaction_id: str) -> None: ...
    def reload(self, transaction_id: str) -> None: ...
    def healthy(self, version: str) -> bool: ...
    def restore(self, transaction_id: str) -> None: ...
