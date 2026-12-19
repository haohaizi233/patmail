"""First-install / repair flow: staging, identity proof, UI sequence, outcomes.

A run is only successful after the profile state has been read back — an
aborted or unproven run is never reported as completed — and every gate
(unsupported browser, enterprise policy, business admission, package identity)
stays fail-closed before anything touches the browser or the registry.
"""

import base64
import json
from pathlib import Path

import pytest

from patmail_desktop.application.install_flow import (
    ActiveJobRegistry,
    InstallFlow,
    prepare_extension_package,
)
from patmail_desktop.domain.errors import ErrorCode, LifecycleError
from patmail_desktop.domain.models import UpdateState
from patmail_desktop.infrastructure.browser_automation.capabilities import (
    ElementInfo,
    OperationResult,
    OperationStatus,
)
from patmail_desktop.infrastructure.browser_automation.chrome import ChromeUiAutomator
from patmail_desktop.infrastructure.chrome_env import ChromeInstallation, ChromePolicy
from patmail_desktop.infrastructure.chrome_profiles import ChromeProfile
from patmail_desktop.infrastructure.extension_identity import (
    extension_id_from_key,
    extension_id_from_path,
)
from patmail_desktop.infrastructure.extension_state import ExtensionSnapshot

WINDOW = 4242
DIALOG = 4343
DIALOG_PID = 2002
BROWSER_PID = 1001
CHROME_EXE = "C:/Program Files/Google/Chrome/Application/chrome.exe"
USER_DATA = "C:/Users/staff/AppData/Local/Google/Chrome/User Data"
# The folder dialog is hosted by a separate chrome.mojom.UtilWin utility
# process whose command line carries the target --user-data-dir.
OWNED_PROCESS_INFO = {
    "exe": CHROME_EXE,
    "commandLine": f'"{CHROME_EXE}" --user-data-dir="{USER_DATA}"',
}

SUCCESS_ORDER = [
    "check_browser_version",
    "check_browser_policy",
    "prepare_package",
    "register_native_host",
    "launch_browser",
    "enable_developer_mode",
    "load_unpacked_extension",
    "enable_extension",
    "pin_extension",
    "verify_extension",
    "native_handshake",
]


# ------------------------------------------------------------------ fixtures


def make_source(where: Path, *, name="PatMail", version="2.0.0", key=None) -> Path:
    where.mkdir(parents=True, exist_ok=True)
    manifest = {
        "manifest_version": 3,
        "name": name,
        "version": version,
        "minimum_chrome_version": "114",
    }
    if key is not None:
        manifest["key"] = key
    (where / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (where / "background.js").write_text("// service worker", encoding="utf-8")
    return where


def make_installation(*, version="131.0.6778.86", policy=None) -> ChromeInstallation:
    return ChromeInstallation(
        exe_path=Path("C:/Program Files/Google/Chrome/Application/chrome.exe"),
        version=version,
        arch="x64",
        channel="stable",
        user_data_dir=Path("C:/Users/staff/AppData/Local/Google/Chrome/User Data"),
        policy=policy or ChromePolicy(),
        running=False,
        source="registry",
    )


def make_profile() -> ChromeProfile:
    return ChromeProfile(
        directory_name="Profile 1",
        path=Path("C:/Users/staff/AppData/Local/Google/Chrome/User Data/Profile 1"),
        display_name="工作",
        last_used="",
        is_default=False,
    )


class FakeAutomator:
    """Scripted browser-UI double recording every capability call."""

    def __init__(self, results=None, on_call=None):
        self.calls: list[str] = []
        self._on_call = on_call
        self.results = {
            "launch_browser": OperationResult.success("launch_browser"),
            "enable_developer_mode": OperationResult.success("enable_developer_mode"),
            "load_unpacked_extension": OperationResult.success("load_unpacked_extension"),
            "enable_extension": OperationResult.success("enable_extension"),
            "pin_extension": OperationResult.success("pin_extension"),
            "remove_extension": OperationResult.success("remove_extension"),
            "verify_extension": OperationResult.success(
                "verify_extension", evidence={"warnings": []}
            ),
        }
        self.results.update(results or {})

    def _play(self, name):
        self.calls.append(name)
        if self._on_call is not None:
            self._on_call(name)
        return self.results[name]

    def launch_browser(self, url="chrome://extensions/"):
        return self._play("launch_browser")

    def enable_developer_mode(self):
        return self._play("enable_developer_mode")

    def load_unpacked_extension(self, path):
        return self._play("load_unpacked_extension")

    def enable_extension(self, extension_id):
        return self._play("enable_extension")

    def pin_extension(self, extension_id):
        return self._play("pin_extension")

    def remove_extension(self, extension_id):
        return self._play("remove_extension")

    def verify_extension(self, extension_id, expected_version=""):
        return self._play("verify_extension")


class FakeRegistrar:
    """Stand-in for native_host/register.py — never touches the real HKCU."""

    def __init__(self, error=None):
        self.error = error
        self.calls: list[tuple[str, Path]] = []

    def __call__(self, extension_id, host_script):
        self.calls.append((extension_id, Path(host_script)))
        if self.error is not None:
            raise self.error
        return Path(host_script)


class FakeUnregistrar:
    """Stand-in for native_host/register.py unregister — never touches HKCU."""

    def __init__(self, error=None):
        self.error = error
        self.calls: list[str] = []

    def __call__(self, extension_id):
        self.calls.append(extension_id)
        if self.error is not None:
            raise self.error


class FakeCoordinator:
    def __init__(self, error=None):
        self.error = error
        self.prepared = 0

    def prepare(self, transaction_id):
        self.prepared += 1
        if self.error is not None:
            raise self.error


def run_flow(
    tmp_path,
    automator=None,
    *,
    registrar=None,
    coordinator=None,
    handshake=None,
    handshake_timeout=0.05,
    require_pin=False,
    expected_extension_id=None,
    source_version="2.0.0",
    installation_version="131.0.6778.86",
    policy=None,
    jobs=None,
    source=None,
    journal=None,
    observer=None,
):
    source = source if source is not None else make_source(tmp_path / "src", version=source_version)
    install_root = tmp_path / "install-root"
    flow = InstallFlow(
        installation=make_installation(version=installation_version, policy=policy),
        profile=make_profile(),
        automator=automator if automator is not None else FakeAutomator(),
        jobs=jobs,
        coordinator=coordinator,
        handshake=handshake,
        handshake_timeout=handshake_timeout,
        registrar=registrar if registrar is not None else FakeRegistrar(),
        journal=journal,
        observer=observer,
    )
    report = flow.run(
        source,
        install_root=install_root,
        expected_extension_id=expected_extension_id,
        require_pin=require_pin,
    )
    return report, install_root


# ------------------------------------------------------- package preparation


def test_path_derived_identity_comes_from_the_stable_install_path(tmp_path):
    source = make_source(tmp_path / "src")
    install_root = tmp_path / "install-root"
    package = prepare_extension_package(source, install_root)
    final = install_root / "current"
    assert package.path == final
    assert package.identity.source == "install-path"
    assert package.identity.extension_id == extension_id_from_path(final)
    assert package.identity.extension_id != extension_id_from_path(source)
    assert (final / "manifest.json").is_file()
    assert [entry.name for entry in install_root.iterdir()] == ["current"]


def test_manifest_key_identity_is_path_independent(tmp_path):
    key = base64.b64encode(bytes(range(128))).decode("ascii")
    source = make_source(tmp_path / "src", key=key)
    package = prepare_extension_package(source, tmp_path / "install-root")
    assert package.identity.source == "manifest-key"
    assert package.identity.extension_id == extension_id_from_key(key)
    other = prepare_extension_package(source, tmp_path / "other-root")
    assert other.identity.extension_id == package.identity.extension_id


def test_expected_extension_id_is_checked_against_the_final_identity(tmp_path):
    source = make_source(tmp_path / "src")
    install_root = tmp_path / "install-root"
    with pytest.raises(LifecycleError) as caught:
        prepare_extension_package(source, install_root, expected_extension_id="b" * 32)
    assert caught.value.code is ErrorCode.EXTENSION_ID_MISMATCH
    assert not (install_root / "current").exists()
    good = extension_id_from_path(install_root / "current")
    package = prepare_extension_package(source, install_root, expected_extension_id=good.upper())
    assert package.identity.extension_id == good


def test_update_swaps_the_tree_in_place_without_moving_the_identity(tmp_path):
    install_root = tmp_path / "install-root"
    first = prepare_extension_package(make_source(tmp_path / "v1", version="2.0.0"), install_root)
    second = prepare_extension_package(make_source(tmp_path / "v2", version="2.1.0"), install_root)
    assert second.path == first.path
    assert second.identity.extension_id == first.identity.extension_id
    manifest = json.loads((install_root / "current" / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["version"] == "2.1.0"
    assert sorted(entry.name for entry in install_root.iterdir()) == ["current"]


def test_os_noise_is_dropped_but_irregular_entries_are_refused(tmp_path):
    source = make_source(tmp_path / "src")
    (source / "Thumbs.db").write_bytes(b"\x00")
    package = prepare_extension_package(source, tmp_path / "install-root")
    assert not (package.path / "Thumbs.db").exists()

    linked = make_source(tmp_path / "linked")
    try:
        (linked / "foreign").symlink_to(tmp_path, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlink creation is not permitted in this environment")
    with pytest.raises(LifecycleError) as caught:
        prepare_extension_package(linked, tmp_path / "install-root-2")
    assert caught.value.code is ErrorCode.PACKAGE_INTEGRITY_INVALID
    assert not (tmp_path / "install-root-2" / "current").exists()


def test_missing_or_malformed_source_is_refused(tmp_path):
    with pytest.raises(LifecycleError) as missing:
        prepare_extension_package(tmp_path / "nope", tmp_path / "install-root")
    assert missing.value.code is ErrorCode.PACKAGE_INTEGRITY_INVALID

    bare = tmp_path / "bare"
    bare.mkdir()
    (bare / "manifest.json").write_text('{"manifest_version": 3}', encoding="utf-8")
    with pytest.raises(LifecycleError) as malformed:
        prepare_extension_package(bare, tmp_path / "install-root-2")
    assert malformed.value.code is ErrorCode.PACKAGE_INTEGRITY_INVALID


def test_active_job_registry_counts_nested_flows():
    jobs = ActiveJobRegistry()
    with jobs.running():
        with jobs.running():
            assert jobs.active_count() == 2
        assert jobs.active_count() == 1
    assert jobs.active_count() == 0


# ------------------------------------------------------------- install flow


def test_full_install_flow_produces_an_auditable_success(tmp_path):
    automator = FakeAutomator()
    registrar = FakeRegistrar()
    report, install_root = run_flow(
        tmp_path,
        automator,
        registrar=registrar,
        handshake=lambda: {"runningVersion": "2.0.0"},
    )
    assert report.status is UpdateState.COMPLETED
    assert report.ok and not report.needs_user
    assert [step.operation for step in report.steps] == SUCCESS_ORDER
    assert all(step.ok for step in report.steps)
    final_id = extension_id_from_path(install_root / "current")
    assert report.extension_id == final_id
    assert report.install_path == str(install_root / "current")
    assert registrar.calls == [(final_id, registrar.calls[0][1])]
    assert registrar.calls[0][1].name == "main.py"
    described = report.describe()
    assert described["status"] == "COMPLETED"
    assert described["extensionId"] == final_id
    assert [step["operation"] for step in described["steps"]] == SUCCESS_ORDER


def test_observer_reports_each_audited_step_in_order(tmp_path):
    """Real progress for the UI: one event per journal step, never synthesis."""
    events = []
    report, _install_root = run_flow(
        tmp_path,
        FakeAutomator(),
        registrar=FakeRegistrar(),
        handshake=lambda: {"runningVersion": "2.0.0"},
        observer=events.append,
    )
    assert report.ok
    assert [event["event"] for event in events] == ["step"] * len(SUCCESS_ORDER)
    assert [event["operation"] for event in events] == SUCCESS_ORDER
    assert [event["index"] for event in events] == list(range(len(SUCCESS_ORDER)))
    assert all(event["status"] == "SUCCESS" for event in events)


def test_repair_runs_business_admission_before_touching_anything(tmp_path):
    coordinator = FakeCoordinator()
    report, _ = run_flow(
        tmp_path,
        FakeAutomator(),
        coordinator=coordinator,
        handshake=lambda: {"runningVersion": "2.0.0"},
    )
    assert report.status is UpdateState.COMPLETED
    assert [step.operation for step in report.steps] == [
        SUCCESS_ORDER[0],
        SUCCESS_ORDER[1],
        "business_admission",
        *SUCCESS_ORDER[2:],
    ]
    assert coordinator.prepared == 1


def test_unsupported_browser_version_stops_before_touching_anything(tmp_path):
    automator = FakeAutomator()
    registrar = FakeRegistrar()
    report, install_root = run_flow(
        tmp_path, automator, registrar=registrar, installation_version="100.0.0.0"
    )
    assert report.status is UpdateState.FAILED
    assert not report.ok
    assert [step.operation for step in report.steps] == ["check_browser_version"]
    assert report.steps[0].error is ErrorCode.BROWSER_VERSION_UNSUPPORTED
    assert automator.calls == [] and registrar.calls == []
    assert not (install_root / "current").exists()


@pytest.mark.parametrize(
    "policy",
    [
        ChromePolicy(developer_mode_allowed=False),
        ChromePolicy(extension_install_blocked=True),
    ],
)
def test_enterprise_policy_is_never_bypassed(tmp_path, policy):
    automator = FakeAutomator()
    registrar = FakeRegistrar()
    report, _ = run_flow(tmp_path, automator, registrar=registrar, policy=policy)
    assert report.status is UpdateState.FAILED
    assert [step.operation for step in report.steps] == [
        "check_browser_version",
        "check_browser_policy",
    ]
    assert report.steps[-1].error is ErrorCode.BROWSER_POLICY_RESTRICTED
    assert automator.calls == [] and registrar.calls == []


@pytest.mark.parametrize(
    "error",
    [RuntimeError("bridge down"), ConnectionError("pipe gone"), TimeoutError("no ack")],
)
def test_repair_admission_stays_fail_closed(tmp_path, error):
    coordinator = FakeCoordinator(error)
    automator = FakeAutomator()
    registrar = FakeRegistrar()
    report, install_root = run_flow(
        tmp_path, automator, registrar=registrar, coordinator=coordinator
    )
    assert report.status is UpdateState.FAILED
    assert report.steps[-1].operation == "business_admission"
    assert report.steps[-1].error is ErrorCode.BUSINESS_ADMISSION_UNAVAILABLE
    assert coordinator.prepared == 1
    assert automator.calls == [] and registrar.calls == []
    assert not (install_root / "current").exists()


def test_identity_mismatch_blocks_before_registration(tmp_path):
    automator = FakeAutomator()
    registrar = FakeRegistrar()
    report, install_root = run_flow(
        tmp_path,
        automator,
        registrar=registrar,
        expected_extension_id="b" * 32,
    )
    assert report.status is UpdateState.FAILED
    assert report.steps[-1].operation == "prepare_package"
    assert report.steps[-1].error is ErrorCode.EXTENSION_ID_MISMATCH
    assert automator.calls == [] and registrar.calls == []
    assert not (install_root / "current").exists()


def test_native_host_registration_failure_stops_the_flow(tmp_path):
    registrar = FakeRegistrar(error=OSError("registry write denied"))
    automator = FakeAutomator()
    report, _ = run_flow(tmp_path, automator, registrar=registrar)
    assert report.status is UpdateState.FAILED
    assert report.steps[-1].operation == "register_native_host"
    assert report.steps[-1].error is ErrorCode.NATIVE_HOST_REGISTER_FAILED
    assert automator.calls == []


def test_require_pin_makes_an_unconfirmed_pin_hard(tmp_path):
    automator = FakeAutomator(
        results={
            "pin_extension": OperationResult.needs_user(
                "pin_extension",
                ErrorCode.EXTENSION_PIN_FAILED,
                evidence={"pinned": "unconfirmed"},
            ),
        }
    )
    report, _ = run_flow(tmp_path, automator, require_pin=True)
    assert report.status is UpdateState.FAILED
    assert not report.ok
    assert report.needs_user is True
    assert report.steps[-1].operation == "pin_extension"
    assert "verify_extension" not in automator.calls


def test_soft_pin_gap_degrades_to_completed_with_warnings(tmp_path):
    automator = FakeAutomator(
        results={
            "pin_extension": OperationResult.needs_user(
                "pin_extension",
                ErrorCode.EXTENSION_PIN_FAILED,
                evidence={"pinned": "unconfirmed"},
            ),
        }
    )
    report, _ = run_flow(tmp_path, automator, require_pin=False)
    assert report.status is UpdateState.COMPLETED_WITH_WARNINGS
    assert report.ok and report.needs_user
    assert report.steps[-1].operation == "verify_extension"


def test_verify_warnings_never_upgrade_to_clean_completion(tmp_path):
    automator = FakeAutomator(
        results={
            "verify_extension": OperationResult.success(
                "verify_extension",
                evidence={"warnings": ["extension is not pinned to the toolbar"]},
            ),
        }
    )
    report, _ = run_flow(tmp_path, automator)
    assert report.status is UpdateState.COMPLETED_WITH_WARNINGS


def test_needs_user_abort_is_never_reported_as_completed(tmp_path):
    automator = FakeAutomator(
        results={
            "load_unpacked_extension": OperationResult.needs_user(
                "load_unpacked_extension",
                ErrorCode.USER_CONFIRMATION_REQUIRED,
                evidence={
                    "blockedDialogs": [
                        {
                            "title": "选择扩展程序目录。",
                            "attribution": "unknown",
                            "windowId": 4343,
                        }
                    ]
                },
            ),
        }
    )
    report, _ = run_flow(tmp_path, automator)
    assert report.status is UpdateState.FAILED
    assert not report.ok, "an unproven install must never read as completed"
    assert report.needs_user is True
    assert report.steps[-1].operation == "load_unpacked_extension"
    assert "enable_extension" not in automator.calls


def test_browser_step_failure_aborts_with_its_error(tmp_path):
    automator = FakeAutomator(
        results={
            "enable_developer_mode": OperationResult.unsupported(
                "enable_developer_mode", ErrorCode.UI_SELECTOR_NOT_FOUND
            ),
        }
    )
    report, _ = run_flow(tmp_path, automator)
    assert report.status is UpdateState.FAILED
    assert report.steps[-1].operation == "enable_developer_mode"
    assert report.steps[-1].error is ErrorCode.UI_SELECTOR_NOT_FOUND


def test_handshake_success_records_the_live_version(tmp_path):
    probe = {"runningVersion": "2.0.0", "session": "abc"}
    report, _ = run_flow(tmp_path, FakeAutomator(), handshake=lambda: dict(probe))
    assert report.status is UpdateState.COMPLETED
    assert report.steps[-1].operation == "native_handshake"
    assert report.steps[-1].evidence == probe


def test_handshake_timeout_is_reported_but_installation_stays_proven(tmp_path):
    report, _ = run_flow(tmp_path, FakeAutomator(), handshake=lambda: {"runningVersion": "0.0.0"})
    assert report.status is UpdateState.COMPLETED_WITH_WARNINGS
    assert report.ok
    last = report.steps[-1]
    assert last.operation == "native_handshake"
    assert last.status is OperationStatus.FAILED
    assert last.error is ErrorCode.NATIVE_HANDSHAKE_TIMEOUT


def test_absent_handshake_probe_is_honest_not_faked(tmp_path):
    report, _ = run_flow(tmp_path, FakeAutomator())
    assert report.status is UpdateState.COMPLETED
    assert "native_handshake" not in [step.operation for step in report.steps]


def test_active_job_registry_guards_each_live_run(tmp_path):
    jobs = ActiveJobRegistry()
    seen: list[int] = []
    automator = FakeAutomator(on_call=lambda _name: seen.append(jobs.active_count()))
    report, _ = run_flow(tmp_path, automator, jobs=jobs)
    assert report.ok
    assert set(seen) == {1}, "every flow step runs while the job counter is held"
    assert jobs.active_count() == 0


# --------------------------------------------------------------- uninstall


def run_uninstall(tmp_path, automator=None, *, unregistrar=None, coordinator=None):
    install_root = tmp_path / "install-root"
    package = prepare_extension_package(make_source(tmp_path / "src"), install_root)
    flow = InstallFlow(
        installation=make_installation(),
        profile=make_profile(),
        automator=automator if automator is not None else FakeAutomator(),
        coordinator=coordinator,
        registrar=FakeRegistrar(),
    )
    report = flow.uninstall(
        package.identity.extension_id,
        install_root=install_root,
        unregistrar=unregistrar if unregistrar is not None else FakeUnregistrar(),
    )
    return report, install_root


def test_uninstall_proves_removal_before_retiring_anything(tmp_path):
    unregistrar = FakeUnregistrar()
    report, install_root = run_uninstall(tmp_path, unregistrar=unregistrar)
    assert report.status is UpdateState.COMPLETED
    assert [step.operation for step in report.steps] == [
        "launch_browser",
        "remove_extension",
        "unregister_native_host",
        "remove_package",
    ]
    assert unregistrar.calls == [report.extension_id]
    assert not (install_root / "current").exists()
    assert [entry.name for entry in install_root.iterdir()] == []


def test_uninstall_admission_stays_fail_closed(tmp_path):
    automator = FakeAutomator()
    unregistrar = FakeUnregistrar()
    report, install_root = run_uninstall(
        tmp_path,
        automator,
        unregistrar=unregistrar,
        coordinator=FakeCoordinator(RuntimeError("bridge down")),
    )
    assert report.status is UpdateState.FAILED
    assert report.steps[-1].error is ErrorCode.BUSINESS_ADMISSION_UNAVAILABLE
    assert "remove_extension" not in automator.calls
    assert unregistrar.calls == []
    assert (install_root / "current").is_dir()


def test_uninstall_keeps_everything_when_removal_is_unproven(tmp_path):
    automator = FakeAutomator(
        results={
            "remove_extension": OperationResult.failure(
                "remove_extension", ErrorCode.INSTALL_STATE_INCONSISTENT
            ),
        }
    )
    unregistrar = FakeUnregistrar()
    report, install_root = run_uninstall(tmp_path, automator, unregistrar=unregistrar)
    assert report.status is UpdateState.FAILED
    assert report.steps[-1].operation == "remove_extension"
    assert unregistrar.calls == []
    assert (install_root / "current").is_dir(), "an unproven removal retires nothing"


def test_uninstall_refuses_a_foreign_native_host_registration(tmp_path):
    unregistrar = FakeUnregistrar(error=ValueError("manifest belongs to another extension"))
    report, install_root = run_uninstall(tmp_path, unregistrar=unregistrar)
    assert report.status is UpdateState.FAILED
    assert report.steps[-1].operation == "unregister_native_host"
    assert report.steps[-1].error is ErrorCode.NATIVE_HOST_REGISTER_FAILED
    assert (install_root / "current").is_dir(), "the package outlives a refused host cleanup"


# -------------------------------------------- real automator wiring (end-to-end)


class ScriptedBackend:
    """Minimal UIA double for the wiring test — test-only, never shipped."""

    def __init__(self):
        self.windows = [(WINDOW, "扩展程序 - Google Chrome", BROWSER_PID)]
        self.elements_by_window = {
            WINDOW: [
                ElementInfo("dev", "开发者模式", "CheckBox", toggle_state=True, depth=2),
                ElementInfo("load-unpacked", "加载已解压的扩展程序", "Button", depth=2),
            ]
        }
        self.actions: list[tuple] = []
        self.processes: dict[int, dict[str, str]] = {}

    def launch(self, executable, arguments):
        return BROWSER_PID

    def window_titles(self):
        return list(self.windows)

    def elements(self, window_id):
        return list(self.elements_by_window.get(window_id, []))

    def invoke(self, window_id, key):
        self.actions.append(("invoke", window_id, key))
        if key == "load-unpacked":
            self.windows.append((DIALOG, "选择文件夹", DIALOG_PID))
            self.elements_by_window[DIALOG] = [
                ElementInfo("folder-edit", "文件夹:", "Edit", depth=1),
                ElementInfo("folder-confirm", "选择文件夹", "Button", depth=1),
            ]
            self.processes[DIALOG_PID] = dict(OWNED_PROCESS_INFO)

    def toggle(self, window_id, key, value):
        self.actions.append(("toggle", window_id, key, value))

    def set_value(self, window_id, key, value):
        self.actions.append(("set_value", window_id, key, value))

    def submit(self, window_id, key):
        self.actions.append(("submit", window_id, key))

    def process_running(self, pid):
        return True

    def process_info(self, pid):
        return dict(self.processes.get(pid, {}))

    def diagnostics(self):
        return {"backend": "scripted"}


def test_real_automator_wiring_drives_the_full_ui_sequence(tmp_path):
    """InstallFlow against the real ChromeUiAutomator: the folder-dialog
    protocol, the identity hand-off and the read-back proof all connect."""
    source = make_source(tmp_path / "src", version="2.0.0")
    install_root = tmp_path / "install-root"
    backend = ScriptedBackend()
    reader_calls: list[str] = []

    def state_reader(_profile_dir, extension_id):
        reader_calls.append(extension_id)
        return ExtensionSnapshot(
            extension_id=extension_id,
            name="PatMail",
            version="2.0.0",
            enabled=True,
            pinned=True,
            path=str(install_root / "current"),
        )

    automator = ChromeUiAutomator(
        make_installation(),
        make_profile(),
        backend,
        state_reader=state_reader,
        timeout=0.5,
        poll_interval=0.001,
    )
    registrar = FakeRegistrar()
    flow = InstallFlow(
        installation=make_installation(),
        profile=make_profile(),
        automator=automator,
        registrar=registrar,
        handshake=lambda: {"runningVersion": "2.0.0"},
        handshake_timeout=0.5,
    )
    report = flow.run(source, install_root=install_root)
    assert report.status is UpdateState.COMPLETED
    final_id = extension_id_from_path(install_root / "current")
    assert report.extension_id == final_id
    load_step = next(s for s in report.steps if s.operation == "load_unpacked_extension")
    assert load_step.evidence["selectedPath"] == str(install_root / "current")
    assert load_step.evidence["match"] == "owned-process"
    assert load_step.evidence["dialog"] == DIALOG
    verify_step = next(s for s in report.steps if s.operation == "verify_extension")
    assert verify_step.ok and verify_step.evidence["warnings"] == []
    assert set(reader_calls) == {final_id}, "the automator must see the final path-derived id"
    assert registrar.calls and registrar.calls[0][0] == final_id
    assert [action[0] for action in backend.actions] == ["invoke", "set_value", "invoke"]


# ------------------------------------------------- shared transaction journal


def test_successful_install_persists_through_the_shared_journal(tmp_path):
    from patmail_desktop.infrastructure.persistence import Repository

    journal = Repository(tmp_path / "state.db")
    report, install_root = run_flow(tmp_path, handshake=lambda: {"runningVersion": "2.0.0"}, journal=journal)
    assert report.status is UpdateState.COMPLETED
    assert report.transaction_id
    rows = journal.pending()
    assert rows == [], "a completed install leaves no pending transaction"
    events = journal.events()
    states = [entry["state"] for entry in events]
    assert "COMPLETED" in states
    assert "LOADING_EXTENSION" in states and "WAITING_HANDSHAKE" in states
    recorded = journal.current(install_root / "current")
    assert recorded is not None and recorded["version"] == "2.0.0"
    assert recorded["digest"]


def test_failed_install_finishes_the_journal_row_as_failed(tmp_path):
    from patmail_desktop.infrastructure.persistence import Repository

    journal = Repository(tmp_path / "state.db")
    report, _ = run_flow(
        tmp_path,
        registrar=FakeRegistrar(error=RuntimeError("registry denied")),
        journal=journal,
    )
    assert report.status is UpdateState.FAILED
    assert journal.pending() == []
    states = [entry["state"] for entry in journal.events()]
    assert "FAILED" in states
    assert journal.current(tmp_path / "install-root" / "current") is None


def test_a_superseded_install_row_is_closed_by_the_next_run(tmp_path):
    from uuid import uuid4

    from patmail_desktop.infrastructure.persistence import Repository

    journal = Repository(tmp_path / "state.db")
    install_root = tmp_path / "install-root"
    stale = {
        "id": uuid4().hex,
        "kind": "install",
        "target": str(install_root / "current"),
        "source": "old",
    }
    journal.save(stale, UpdateState.LOADING_EXTENSION, "crashed mid-install")
    report, _ = run_flow(tmp_path, handshake=lambda: {"runningVersion": "2.0.0"}, journal=journal)
    assert report.status is UpdateState.COMPLETED
    assert journal.pending() == []
    events = journal.events()
    supersede = next(entry for entry in events if entry["transaction_id"] == stale["id"])
    assert supersede["state"] == "FAILED"
    assert "接管" in supersede["detail"]


def test_handshake_gap_is_journaled_as_warnings_not_success(tmp_path):
    from patmail_desktop.infrastructure.persistence import Repository

    journal = Repository(tmp_path / "state.db")
    report, _ = run_flow(tmp_path, handshake=lambda: {}, handshake_timeout=0.05, journal=journal)
    assert report.status is UpdateState.COMPLETED_WITH_WARNINGS
    states = [entry["state"] for entry in journal.events()]
    assert "COMPLETED_WITH_WARNINGS" in states and "COMPLETED" not in states
