"""First-install / repair flow for the PatMail extension (spec §3, §6, §7).

Prepares the extension package at a *stable* install path, proves its derived
identity, registers the Native Messaging host, then drives the real browser UI
(developer mode → Load unpacked → enable → pin) and proves the outcome by
reading the profile state back — a dialog closing is never proof.

Every step yields a structured :class:`OperationResult`; a repair of an
already-bound extension additionally runs the production business admission
first and stays fail-closed when writers are active.
"""

from __future__ import annotations

import importlib.util
import os
import shutil
import sys
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from threading import Lock
from typing import Any, Protocol
from uuid import uuid4

from patmail_desktop.domain.errors import ErrorCode, LifecycleError
from patmail_desktop.domain.models import TERMINAL_STATES, UpdateState
from patmail_desktop.domain.requirements import browser_version_supported
from patmail_desktop.infrastructure.browser_automation.capabilities import (
    OperationResult,
)
from patmail_desktop.infrastructure.chrome_env import ChromeInstallation, check_browser_policy
from patmail_desktop.infrastructure.chrome_profiles import ChromeProfile
from patmail_desktop.infrastructure.extension_identity import (
    ExtensionIdentity,
    extension_id_from_path,
    identify,
)
from patmail_desktop.infrastructure.persistence import Repository
from patmail_desktop.infrastructure.security import assert_regular_path, check_target, tree_digest

IGNORED_NAMES = frozenset({".DS_Store", "Thumbs.db", "desktop.ini"})
NativeRegistrar = Callable[[str, Path], Path]
NativeUnregistrar = Callable[[str], None]

# One shared lifecycle state family with the OTA engine: each install step
# advances the same transaction journal instead of forking a second machine.
INSTALL_STEP_STATES: dict[str, UpdateState] = {
    "check_browser_version": UpdateState.CHECKING_COMPATIBILITY,
    "check_browser_policy": UpdateState.CHECKING_COMPATIBILITY,
    "business_admission": UpdateState.WAITING_FOR_IDLE,
    "prepare_package": UpdateState.PREPARING_FILES,
    "register_native_host": UpdateState.REGISTERING_NATIVE_HOST,
    "unregister_native_host": UpdateState.REGISTERING_NATIVE_HOST,
    "launch_browser": UpdateState.OPENING_BROWSER,
    "enable_developer_mode": UpdateState.CHECKING_DEVELOPER_MODE,
    "load_unpacked_extension": UpdateState.LOADING_EXTENSION,
    "enable_extension": UpdateState.ENABLING_EXTENSION,
    "pin_extension": UpdateState.PINNING_EXTENSION,
    "verify_extension": UpdateState.VERIFYING_INSTALLATION,
    "native_handshake": UpdateState.WAITING_HANDSHAKE,
}


def default_install_root() -> Path:
    base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    return Path(base) / "Patmail" / "extension"


def native_host_dir() -> Path:
    """Where native_host/register.py lives (repo layout; packaging overrides)."""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent / "tools"
    override = os.environ.get("PATMAIL_NATIVE_HOST_DIR")
    if override:
        return Path(override)
    return Path(__file__).resolve().parents[3] / "native_host"


def native_host_executable() -> Path:
    """Packaged clients must launch the actual native host, never the GUI EXE."""
    if getattr(sys, "frozen", False):
        path = Path(sys.executable).resolve().parent / "PatmailNativeHost.exe"
        assert_regular_path(path)
        if not path.is_file():
            raise ValueError("Native Messaging host executable is missing")
        return path
    return native_host_dir() / "main.py"


def load_native_registrar() -> NativeRegistrar:
    """Load the explicit user-level Native Messaging registrar."""
    path = native_host_dir() / "register.py"
    spec = importlib.util.spec_from_file_location("patmail_native_host_register", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load native host registrar: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.register


def load_native_unregistrar() -> NativeUnregistrar:
    """Load the ownership-checked Native Messaging unregistrar."""
    path = native_host_dir() / "register.py"
    spec = importlib.util.spec_from_file_location("patmail_native_host_register", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load native host unregistrar: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.unregister


class ActiveJobRegistry:
    """Counts live install/repair/uninstall flows.

    This is the desktop-side ``active_jobs`` source for business admission:
    an OTA command may not run while an install flow is mid-flight.
    """

    def __init__(self) -> None:
        self._lock = Lock()
        self._running: dict[str, int] = {}

    @contextmanager
    def running(self, transaction_id: str = "") -> Iterator[None]:
        transaction_id = transaction_id or uuid4().hex
        with self._lock:
            self._running[transaction_id] = self._running.get(transaction_id, 0) + 1
        try:
            yield
        finally:
            with self._lock:
                remaining = self._running[transaction_id] - 1
                if remaining:
                    self._running[transaction_id] = remaining
                else:
                    del self._running[transaction_id]

    def active_count(self, exclude_transaction: str = "") -> int:
        with self._lock:
            return sum(count for key, count in self._running.items() if key != exclude_transaction)


@dataclass(frozen=True)
class PreparedPackage:
    """The extension package staged at its stable install path."""

    path: Path
    identity: ExtensionIdentity

    def describe(self) -> dict[str, Any]:
        return {"path": str(self.path), **self.identity.describe()}


@dataclass
class InstallReport:
    """The full, auditable outcome of one install/repair run."""

    steps: list[OperationResult] = field(default_factory=list)
    extension_id: str = ""
    install_path: str = ""
    status: UpdateState = UpdateState.FAILED
    transaction_id: str = ""

    @property
    def ok(self) -> bool:
        return self.status in (UpdateState.COMPLETED, UpdateState.COMPLETED_WITH_WARNINGS)

    @property
    def needs_user(self) -> bool:
        """True when some step is waiting for the employee to act in Chrome."""
        return any(step.needs_user_confirmation for step in self.steps)

    def describe(self) -> dict[str, Any]:
        return {
            "status": self.status.value,
            "extensionId": self.extension_id,
            "installPath": self.install_path,
            "transactionId": self.transaction_id,
            "steps": [step.describe() for step in self.steps],
        }


class Automator(Protocol):
    """The browser-UI capability surface the flow drives (ChromeUiAutomator)."""

    def launch_browser(self, url: str = ...) -> OperationResult: ...
    def enable_developer_mode(self) -> OperationResult: ...
    def load_unpacked_extension(self, path: Path) -> OperationResult: ...
    def enable_extension(self, extension_id: str) -> OperationResult: ...
    def pin_extension(self, extension_id: str) -> OperationResult: ...
    def remove_extension(self, extension_id: str) -> OperationResult: ...
    def verify_extension(self, extension_id: str, expected_version: str = ...) -> OperationResult: ...


class BrowserCoordinator(Protocol):
    """The one coordinator capability an install/repair run needs.

    ``transaction_id`` is the run's journal row id (empty when the run is not
    journalled) — see domain.models.BrowserCoordinator.
    """

    def prepare(self, transaction_id: str) -> None: ...


def _copy_tree_clean(source: Path, target: Path) -> None:
    """Copy the extension tree, refusing anything irregular (spec §15)."""

    def check(directory: Path) -> None:
        for entry in sorted(directory.iterdir()):
            if entry.name in IGNORED_NAMES:
                continue
            try:
                assert_regular_path(entry)
            except (ValueError, OSError) as error:
                raise LifecycleError(
                    ErrorCode.PACKAGE_INTEGRITY_INVALID, "package contains an unsafe file or reparse point"
                ) from error
            if not (entry.is_file() or entry.is_dir()):
                raise LifecycleError(
                    ErrorCode.PACKAGE_INTEGRITY_INVALID, f"package contains an irregular entry: {entry}"
                )
            if entry.is_dir():
                check(entry)

    check(source)
    shutil.copytree(source, target, ignore=shutil.ignore_patterns(*IGNORED_NAMES))


def _replace_tree(staging: Path, target: Path) -> None:
    """Swap the staged tree into place (same volume, rename based)."""
    if not target.exists():
        staging.rename(target)
        return
    retired = target.with_name(f".replaced-{time.time_ns()}")
    target.rename(retired)
    try:
        staging.rename(target)
    except OSError:
        retired.rename(target)  # never leave the install path missing
        raise
    shutil.rmtree(retired, ignore_errors=True)


def _tree_size(root: Path) -> int:
    """Total file size of an installed tree (release bookkeeping only)."""
    total = 0
    for entry in root.rglob("*"):
        if entry.is_file():
            total += entry.stat().st_size
    return total


def prepare_extension_package(
    source: Path,
    install_root: Path | None = None,
    *,
    expected_extension_id: str | None = None,
) -> PreparedPackage:
    """Stage the built extension at its stable path and prove its identity.

    The identity of an unpacked extension derives from its absolute path, so
    the package must live at a *fixed* location — updates swap the tree, they
    never move it. A manifest ``key`` may additionally pin the identity.

    The identity Chrome will see is therefore the one derived from the
    **final** install path (or from the manifest ``key``); the source and
    staging directories are irrelevant to it.
    """
    source = Path(source)
    if not source.is_dir():
        raise LifecycleError(
            ErrorCode.PACKAGE_INTEGRITY_INVALID, f"extension source is not a directory: {source}"
        )
    identity = identify(source)  # validates manifest name/version/key
    root = Path(install_root) if install_root is not None else default_install_root()
    root.mkdir(parents=True, exist_ok=True)
    try:
        target = check_target(root, root / "current")
    except (OSError, ValueError) as error:
        raise LifecycleError(ErrorCode.PACKAGE_INTEGRITY_INVALID, str(error)) from error
    if identity.source == "manifest-key":
        final = identity
    else:
        final = ExtensionIdentity(
            extension_id_from_path(target),
            "install-path",
            identity.manifest_version,
            identity.name,
        )
    if expected_extension_id is not None and final.extension_id != expected_extension_id.lower():
        raise LifecycleError(
            ErrorCode.EXTENSION_ID_MISMATCH,
            f"install path derives {final.extension_id} via {final.source}, expected {expected_extension_id}",
        )
    staging = root / f".stage-{time.time_ns()}"
    try:
        _copy_tree_clean(source, staging)
        staged = identify(staging)
        drifted = (
            staged.source != identity.source
            or staged.manifest_version != identity.manifest_version
            or staged.name != identity.name
            or (identity.source == "manifest-key" and staged.extension_id != identity.extension_id)
        )
        if drifted:
            raise LifecycleError(ErrorCode.PACKAGE_INTEGRITY_INVALID, "staged package identity drifted")
        # Identical retries must not unnecessarily replace the currently loaded tree.
        if tree_digest(staging) != tree_digest(target):
            _replace_tree(staging, target)
    finally:
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)
    return PreparedPackage(path=target, identity=final)


class InstallFlow:
    """One auditable install/repair run against one browser + one profile.

    When a :class:`Repository` journal is supplied, the run persists through
    the same transaction journal as OTA updates — one lifecycle family, one
    crash-recovery story (``TransactionEngine.recover``). The journal is
    optional so UI-less callers can run the flow without a state directory;
    acceptance and production wire the real one.
    """

    def __init__(
        self,
        *,
        installation: ChromeInstallation,
        profile: ChromeProfile,
        automator: Automator,
        jobs: ActiveJobRegistry | None = None,
        coordinator: BrowserCoordinator | None = None,
        handshake: Callable[[], dict[str, Any]] | None = None,
        handshake_timeout: float = 20.0,
        registrar: NativeRegistrar | None = None,
        journal: Repository | None = None,
        observer: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        self.installation = installation
        self.profile = profile
        self.automator = automator
        self.jobs = jobs or ActiveJobRegistry()
        self._coordinator = coordinator
        self._handshake = handshake
        self._handshake_timeout = handshake_timeout
        self._registrar = registrar
        self._journal = journal
        self._observer = observer
        self._row: dict[str, Any] | None = None

    def run(
        self,
        source: Path,
        *,
        install_root: Path | None = None,
        expected_extension_id: str | None = None,
        require_pin: bool = False,
        auto_pin: bool = True,
    ) -> InstallReport:
        report = InstallReport(transaction_id=uuid4().hex)
        with self.jobs.running(report.transaction_id):
            root = Path(install_root) if install_root is not None else default_install_root()
            self._row = self._begin_row(root, Path(source), report)
            try:
                self._run(report, Path(source), install_root, expected_extension_id, require_pin, auto_pin)
            finally:
                self._finish_row(report)
                self._row = None
        return report

    def _begin_row(self, install_root: Path, source: Path, report: InstallReport) -> dict[str, Any] | None:
        """Open one journal row; any earlier interrupted install is retired.

        A superseded run is closed as FAILED with its reason — it never
        proved completion, and the run that supersedes it re-verifies the
        real machine state (profile read-back) before claiming anything.
        """
        if self._journal is None:
            return None
        for stale in self._journal.pending():
            if stale.get("kind") != "install":
                continue
            closed = {key: value for key, value in stale.items() if key != "state"}
            self._journal.save(closed, UpdateState.FAILED, "被新的安装/修复运行接管；该运行重新核实机器状态")
        row = {
            "id": report.transaction_id,
            "kind": "install",
            "target": str(install_root / "current"),
            "source": str(source),
            "version": "",
            "startedAt": datetime.now(UTC).isoformat(),
        }
        report.transaction_id = str(row["id"])
        self._journal.save(row, UpdateState.CHECKING_COMPATIBILITY, "install started")
        return row

    def _finish_row(self, report: InstallReport) -> None:
        row, journal = self._row, self._journal
        if row is None or journal is None:
            return
        terminal = report.status if report.status in TERMINAL_STATES else UpdateState.FAILED
        journal.save(row, terminal, f"install finished: {terminal.value}")
        if terminal not in (UpdateState.COMPLETED, UpdateState.COMPLETED_WITH_WARNINGS):
            return
        target = Path(report.install_path or row["target"])
        try:
            digest = tree_digest(target)
        except OSError:
            return
        if digest is None:
            return
        journal.record_release(
            {
                **row,
                "target": str(target),
                "version": row.get("version") or "",
                "new_digest": digest,
                "channel": "direct",
                "size": _tree_size(target),
                "notes": "",
            }
        )

    def uninstall(
        self,
        extension_id: str,
        *,
        install_root: Path | None = None,
        unregistrar: NativeUnregistrar | None = None,
        remove_managed_package: bool = True,
    ) -> InstallReport:
        """Remove the extension and retire its host registration and package.

        Removal is proven by profile read-back (the automator's contract);
        only then are the Native Messaging registration and the staged package
        retired. A registration that belongs to another extension is never
        touched.
        """
        root = Path(install_root) if install_root is not None else default_install_root()
        report = InstallReport(
            extension_id=extension_id, install_path=str(root / "current"), transaction_id=uuid4().hex
        )
        with self.jobs.running(report.transaction_id):
            self._uninstall(report, extension_id, root, unregistrar, remove_managed_package)
        return report

    def _uninstall(
        self,
        report: InstallReport,
        extension_id: str,
        install_root: Path,
        unregistrar: NativeUnregistrar | None,
        remove_managed_package: bool,
    ) -> None:
        if not self._admit(report):
            return
        # Manual removal or interrupted cleanup must remain recoverable even
        # when Chrome UIA can no longer open a window.
        absence = getattr(self.automator, "confirm_absence", None)
        removed = absence(extension_id) if callable(absence) else None
        if removed is None:
            opened = self._record(
                report,
                lambda: self.automator.launch_browser(f"chrome://extensions/?id={extension_id}"),
            )
            if not opened.ok:
                self._abort(report)
                return
            removed = self._record(report, lambda: self.automator.remove_extension(extension_id))
        else:
            self._append_step(report, removed)
        if not removed.ok:
            self._abort(report)
            return
        host = self._record(report, lambda: self._unregister_native_host(extension_id, unregistrar))
        if not host.ok:
            self._abort(report)
            return
        if remove_managed_package:
            package = self._record(report, lambda: self._remove_package(install_root))
            if not package.ok:
                self._abort(report)
                return
        report.status = UpdateState.COMPLETED

    def _record(self, report: InstallReport, call: Callable[[], OperationResult]) -> OperationResult:
        result = call()
        self._append_step(report, result)
        return result

    def _append_step(self, report: InstallReport, result: OperationResult) -> None:
        report.steps.append(result)
        self._journal_step(result)
        if self._observer is not None:
            # Real progress for the UI: one event per audited step, exactly
            # as the journal records it — never a synthesized percentage.
            phase = (
                "WAITING_USER" if result.needs_user_confirmation else "SUCCEEDED" if result.ok else "FAILED"
            )
            self._observer(
                {
                    "event": "step",
                    "phase": phase,
                    "index": len(report.steps) - 1,
                    **result.describe(),
                }
            )

    def _journal_step(self, result: OperationResult) -> None:
        """Advance the shared journal by one audited step."""
        row, journal = self._row, self._journal
        if row is None or journal is None:
            return
        state = INSTALL_STEP_STATES.get(result.operation)
        if state is None:
            return
        journal.save(row, state, f"{result.operation}: {result.status.value}")

    def _abort(self, report: InstallReport) -> None:
        """Stop the flow — an aborted run is never a completed installation.

        Even a step that only awaits user confirmation aborts as FAILED: the
        install is unproven until the profile read-back says otherwise, and a
        report must never claim completion it cannot evidence. The needs-user
        guidance rides on the step itself (:attr:`InstallReport.needs_user`).
        """
        report.status = UpdateState.FAILED

    def _admit(self, report: InstallReport) -> bool:
        """Business admission before touching a bound extension (fail-closed)."""
        coordinator = self._coordinator
        if coordinator is None:
            return True
        # The run's own journal row is the requester — it must never count as
        # unfinished desktop work in the admission probe.
        transaction = report.transaction_id

        def admit() -> OperationResult:
            try:
                coordinator.prepare(transaction)
            except (ConnectionError, TimeoutError, RuntimeError, ValueError) as error:
                return OperationResult.failure(
                    "business_admission",
                    ErrorCode.BUSINESS_ADMISSION_UNAVAILABLE,
                    browser=str(self.installation.exe_path),
                    profile=self.profile.directory_name,
                    diagnostics=str(error),
                )
            return OperationResult.success("business_admission", diagnostics="全局业务静默已证明")

        result = self._record(report, admit)
        if not result.ok:
            self._abort(report)
            return False
        return True

    def _run(
        self,
        report: InstallReport,
        source: Path,
        install_root: Path | None,
        expected_extension_id: str | None,
        require_pin: bool,
        auto_pin: bool = True,
    ) -> None:
        # 0. Browser version gate (never install into an unsupported browser).
        def version_gate() -> OperationResult:
            if not browser_version_supported(self.installation.version):
                return OperationResult.failure(
                    "check_browser_version",
                    ErrorCode.BROWSER_VERSION_UNSUPPORTED,
                    browser=str(self.installation.exe_path),
                    profile=self.profile.directory_name,
                    diagnostics=f"browser {self.installation.version} is below the supported floor",
                )
            return OperationResult.success(
                "check_browser_version",
                browser=str(self.installation.exe_path),
                profile=self.profile.directory_name,
                evidence={"version": self.installation.version},
            )

        gate = self._record(report, version_gate)
        if not gate.ok:
            self._abort(report)
            return

        # 1. Enterprise policy is respected, never bypassed.
        def check_policy() -> OperationResult:
            try:
                check_browser_policy(self.installation)
            except LifecycleError as error:
                return OperationResult.failure(
                    "check_browser_policy",
                    ErrorCode.BROWSER_POLICY_RESTRICTED,
                    browser=str(self.installation.exe_path),
                    profile=self.profile.directory_name,
                    diagnostics=str(error),
                )
            return OperationResult.success("check_browser_policy")

        policy = self._record(report, check_policy)
        if not policy.ok:
            self._abort(report)
            return

        # 2. Repairing a live extension must respect business admission first.
        if not self._admit(report):
            return

        # 3. Package preparation at the stable path + identity proof.
        def prepare() -> OperationResult:
            try:
                package = prepare_extension_package(
                    source, install_root, expected_extension_id=expected_extension_id
                )
            except LifecycleError as error:
                return OperationResult.failure(
                    "prepare_package",
                    error.code,
                    browser=str(self.installation.exe_path),
                    profile=self.profile.directory_name,
                    diagnostics=str(error),
                )
            report.extension_id = package.identity.extension_id
            report.install_path = str(package.path)
            return OperationResult.success(
                "prepare_package",
                evidence=package.describe(),
                diagnostics="package staged at its stable path",
            )

        prepared = self._record(report, prepare)
        if not prepared.ok:
            self._abort(report)
            return
        extension_id = report.extension_id
        package_path = Path(report.install_path)
        version = str(prepared.evidence.get("version", ""))
        if self._row is not None:
            self._row["version"] = version

        # 4. Native Messaging host registration for this extension id.
        native = self._record(report, lambda: self._register_native_host(extension_id))
        if not native.ok:
            self._abort(report)
            return

        # 5–6. The real browser UI: developer mode → Load unpacked → enable →
        # pin, each step proven; the final verification reads the profile back.
        sequence: list[tuple[str, Callable[[], OperationResult]]] = [
            ("launch_browser", self.automator.launch_browser),
            ("enable_developer_mode", self.automator.enable_developer_mode),
            ("load_unpacked_extension", lambda: self.automator.load_unpacked_extension(package_path)),
            ("enable_extension", lambda: self.automator.enable_extension(extension_id)),
        ]
        for _name, call in sequence:
            result = self._record(report, call)
            if not result.ok:
                self._abort(report)
                return

        pin_ok = True
        if auto_pin:
            pin = self._record(report, lambda: self.automator.pin_extension(extension_id))
            pin_ok = pin.ok
            if not pin.ok and require_pin:
                self._abort(report)
                return

        verify = self._record(report, lambda: self.automator.verify_extension(extension_id, version))
        if not verify.ok:
            self._abort(report)
            return

        handshake_ok = self._handshake is None or self._wait_handshake(report, version)

        warnings = bool(verify.evidence.get("warnings")) or (auto_pin and not pin_ok)
        report.status = (
            UpdateState.COMPLETED_WITH_WARNINGS if warnings or not handshake_ok else UpdateState.COMPLETED
        )

    def _register_native_host(self, extension_id: str) -> OperationResult:
        started = time.monotonic()
        try:
            registrar = self._registrar or load_native_registrar()
            registrar(extension_id, native_host_executable())
        except Exception as error:
            return OperationResult.failure(
                "register_native_host",
                ErrorCode.NATIVE_HOST_REGISTER_FAILED,
                browser=str(self.installation.exe_path),
                profile=self.profile.directory_name,
                diagnostics=str(error),
                elapsed_ms=int((time.monotonic() - started) * 1000),
            )
        return OperationResult.success(
            "register_native_host",
            evidence={"extensionId": extension_id, "host": "com.patmail.desktop_manager"},
            elapsed_ms=int((time.monotonic() - started) * 1000),
        )

    def _unregister_native_host(
        self, extension_id: str, unregistrar: NativeUnregistrar | None
    ) -> OperationResult:
        started = time.monotonic()
        try:
            drop = unregistrar or load_native_unregistrar()
            drop(extension_id)
        except Exception as error:
            return OperationResult.failure(
                "unregister_native_host",
                ErrorCode.NATIVE_HOST_REGISTER_FAILED,
                browser=str(self.installation.exe_path),
                profile=self.profile.directory_name,
                diagnostics=str(error),
                elapsed_ms=int((time.monotonic() - started) * 1000),
            )
        return OperationResult.success(
            "unregister_native_host",
            evidence={"extensionId": extension_id, "host": "com.patmail.desktop_manager"},
            elapsed_ms=int((time.monotonic() - started) * 1000),
        )

    def _remove_package(self, install_root: Path) -> OperationResult:
        started = time.monotonic()
        target = install_root / "current"
        try:
            target = check_target(install_root, target)
            if target.exists() and not target.is_dir():
                raise ValueError("managed extension path is not a directory")
            if target.is_dir():
                for entry in target.rglob("*"):
                    assert_regular_path(entry)
                retired = target.with_name(f".retired-{time.time_ns()}")
                check_target(install_root, retired)
                target.rename(retired)
                shutil.rmtree(retired)
        except (OSError, ValueError) as error:
            return OperationResult.failure(
                "remove_package",
                ErrorCode.INSTALL_STATE_INCONSISTENT,
                browser=str(self.installation.exe_path),
                profile=self.profile.directory_name,
                diagnostics=str(error),
                elapsed_ms=int((time.monotonic() - started) * 1000),
            )
        return OperationResult.success(
            "remove_package",
            evidence={"path": str(target), "removed": True},
            elapsed_ms=int((time.monotonic() - started) * 1000),
        )

    def _wait_handshake(self, report: InstallReport, version: str) -> bool:
        started = time.monotonic()
        while time.monotonic() - started < self._handshake_timeout:
            try:
                snapshot = self._handshake() if self._handshake else {}
            except Exception:
                snapshot = {}
            if isinstance(snapshot, dict) and snapshot.get("runningVersion") == version:
                self._append_step(
                    report,
                    OperationResult.success(
                        "native_handshake",
                        evidence=dict(snapshot),
                        elapsed_ms=int((time.monotonic() - started) * 1000),
                    ),
                )
                return True
            time.sleep(0.25)
        self._append_step(
            report,
            OperationResult.failure(
                "native_handshake",
                ErrorCode.NATIVE_HANDSHAKE_TIMEOUT,
                browser=str(self.installation.exe_path),
                profile=self.profile.directory_name,
                diagnostics="已绑定扩展未在时限内完成 Native Messaging 握手",
                elapsed_ms=int((time.monotonic() - started) * 1000),
            ),
        )
        return False  # installation is proven; the handshake gap is reported honestly
