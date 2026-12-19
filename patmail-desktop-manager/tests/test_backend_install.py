"""DesktopBackend lifecycle actions (Phase 3D): install/repair/uninstall/ops.

The backend turns the audited install flow into employee-facing actions:
environment detection with classified guidance, one-click install with real
per-step progress, and lifecycle operations that keep fail-closed admission
for any bound extension. Registry and UI sides are always faked here.
"""

import base64
import json
from pathlib import Path
from zipfile import ZipFile

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from patmail_desktop.application import install_flow as install_flow_module
from patmail_desktop.bootstrap import backend as backend_module
from patmail_desktop.bootstrap.backend import DesktopBackend
from patmail_desktop.domain.errors import ErrorCode, LifecycleError, error_info
from patmail_desktop.infrastructure.browser_automation.capabilities import (
    OperationResult,
    OperationStatus,
)
from patmail_desktop.infrastructure.chrome_env import ChromeInstallation, ChromePolicy
from patmail_desktop.infrastructure.chrome_profiles import ChromeProfile
from patmail_desktop.infrastructure.extension_identity import extension_id_from_path
from patmail_desktop.infrastructure.security import UpdateManifest, canonical_manifest, digest_file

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


def make_source(where: Path) -> Path:
    where.mkdir(parents=True, exist_ok=True)
    package = where / "patmail-extension-v2.0.0.zip"
    with ZipFile(package, "w") as archive:
        archive.writestr("manifest.json", '{"manifest_version":3,"name":"PatMail","version":"2.0.0"}')
        archive.writestr("background.js", "// fixture service worker")
    key = Ed25519PrivateKey.generate()
    (where.parent / "trusted_keys.json").write_text(
        json.dumps({"test": base64.b64encode(key.public_key().public_bytes_raw()).decode("ascii")}),
        encoding="utf-8",
    )
    model = UpdateManifest(
        schemaVersion=1,
        productId="patmail-extension",
        version="2.0.0",
        manifestVersion="2.0.0",
        channel="stable",
        publishedAt="2026-12-19T00:00:00Z",
        minDesktopVersion="0.1.0",
        minBackendVersion="0.0.0",
        minBrowserVersion="114",
        packageName=package.name,
        packageSize=package.stat().st_size,
        sha256=digest_file(package),
        keyId="test",
        rolloutPercentage=100,
        releaseNotes="fixture",
        migrationRequirements=[],
    )
    payload = canonical_manifest(model)
    (where / "update-manifest.json").write_bytes(payload)
    (where / "update-manifest.sig").write_bytes(key.sign(payload))
    return where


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


class FakeAutomator:
    """Scripted browser double recording every capability call."""

    def __init__(self, results=None):
        self.calls: list[str] = []
        self.results = {
            "open_extensions_page": OperationResult.success("open_extensions_page"),
            "launch_browser": OperationResult.success("launch_browser"),
            "enable_developer_mode": OperationResult.success("enable_developer_mode"),
            "load_unpacked_extension": OperationResult.success("load_unpacked_extension"),
            "enable_extension": OperationResult.success("enable_extension"),
            "pin_extension": OperationResult.success("pin_extension"),
            "remove_extension": OperationResult.success("remove_extension"),
            "verify_extension": OperationResult.success("verify_extension", evidence={"warnings": []}),
        }
        self.results.update(results or {})

    def _play(self, name):
        self.calls.append(name)
        return self.results[name]

    def open_extensions_page(self, *, started=None):
        return self._play("open_extensions_page")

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
    def __init__(self):
        self.calls: list[tuple[str, Path]] = []

    def __call__(self, extension_id, host_script):
        self.calls.append((extension_id, Path(host_script)))
        return Path(host_script)


class FakeUnregistrar:
    def __init__(self):
        self.calls: list[str] = []

    def __call__(self, extension_id):
        self.calls.append(extension_id)


class FakeCoordinator:
    def __init__(self, error=None):
        self.error = error
        self.prepared: list[str] = []

    def prepare(self, transaction_id):
        self.prepared.append(transaction_id)
        if self.error is not None:
            raise self.error


@pytest.fixture()
def fakes(monkeypatch):
    registrar, unregistrar = FakeRegistrar(), FakeUnregistrar()
    monkeypatch.setattr(install_flow_module, "load_native_registrar", lambda: registrar)
    monkeypatch.setattr(install_flow_module, "load_native_unregistrar", lambda: unregistrar)
    return registrar, unregistrar


def make_backend(tmp_path, monkeypatch, fakes, *, automator=None, coordinator=None):
    automator = automator if automator is not None else FakeAutomator()
    backend = DesktopBackend(
        data_dir=tmp_path,
        coordinator=coordinator if coordinator is not None else FakeCoordinator(),
        automator_factory=lambda: automator,
    )
    monkeypatch.setattr(backend, "_environment", lambda profile_name="": (installation(), profile()))
    monkeypatch.setattr(backend_module, "discover_profiles", lambda _dir: [profile()])
    monkeypatch.setattr(backend, "_handshake_probe", lambda: {"runningVersion": "2.0.0"})
    return backend, automator


# ---------------------------------------------------------- browser_env


def test_browser_env_reports_a_ready_environment(tmp_path, monkeypatch, fakes):
    backend, _ = make_backend(tmp_path, monkeypatch, fakes)
    source = make_source(tmp_path / "pkg")
    assert source.is_dir()
    monkeypatch.setattr(backend_module, "discover_browser", lambda: installation())
    monkeypatch.setattr(backend_module, "discover_profiles", lambda _dir: [profile()])
    monkeypatch.setattr(backend_module, "find_managed", lambda _p, _e: None)
    env = backend.invoke("browser_env", {})
    assert env["browserEnv"]["found"] and env["browserEnv"]["policyAllowed"]
    assert env["browserEnv"]["version"] == "131.0.6778.86"
    assert env["targetProfile"]["displayName"] == "工作"
    assert env["packageSource"]["ready"] is True
    assert env["installState"]["installed"] is False
    # OTA readiness still names the missing binding honestly — first install
    # is gated by the wizard fields above, not by this update-oriented probe.
    assert env["installReady"] is False
    assert env["installReadiness"] == ["尚未绑定扩展"]


def test_browser_env_classifies_a_missing_browser(tmp_path, monkeypatch, fakes):
    backend, _ = make_backend(tmp_path, monkeypatch, fakes)
    monkeypatch.setattr(
        backend_module,
        "discover_browser",
        lambda: (_ for _ in ()).throw(LifecycleError(ErrorCode.BROWSER_NOT_FOUND, "none")),
    )
    monkeypatch.setattr(backend_module, "discover_installations", lambda: [])
    env = backend.invoke("browser_env", {})["browserEnv"]
    assert env["found"] is False
    assert env["errorCode"] == ErrorCode.BROWSER_NOT_FOUND.value
    assert env["userMessage"] == error_info(ErrorCode.BROWSER_NOT_FOUND).user_message
    assert env["nextStep"]


# ------------------------------------------------------- install/repair


def test_install_extension_completes_and_adopts_the_binding(tmp_path, monkeypatch, fakes):
    registrar, _ = fakes
    backend, automator = make_backend(tmp_path, monkeypatch, fakes)
    source = make_source(tmp_path / "pkg")
    events: list[dict] = []
    result = backend.invoke("install_extension", {"source": str(source)}, events.append)
    assert result["installStatus"] == "COMPLETED"
    final_id = extension_id_from_path(backend.root / "current")
    assert result["extensionId"] == final_id
    assert [step["operation"] for step in result["steps"]] == SUCCESS_ORDER
    assert [event["operation"] for event in events] == SUCCESS_ORDER
    assert all(event["event"] == "step" for event in events)
    assert registrar.calls and registrar.calls[0][0] == final_id
    assert automator.calls == SUCCESS_ORDER[4:-1]
    binding = backend.settings()["binding"]
    assert binding == {
        "path": str(backend.root / "current"),
        "extensionId": final_id,
        "profile": profile().directory_name,
        "userDataDir": str(installation().user_data_dir),
    }


def test_install_failure_is_classified_for_the_employee(tmp_path, monkeypatch, fakes):
    automator = FakeAutomator(
        {
            "load_unpacked_extension": OperationResult.failure(
                "load_unpacked_extension",
                ErrorCode.UI_SELECTOR_NOT_FOUND,
                diagnostics="probe",
            )
        }
    )
    backend, _ = make_backend(tmp_path, monkeypatch, fakes, automator=automator)
    source = make_source(tmp_path / "pkg")
    result = backend.invoke("install_extension", {"source": str(source)}, lambda _e: None)
    assert result["installStatus"] == "FAILED"
    assert result["errorCode"] == ErrorCode.UI_SELECTOR_NOT_FOUND.value
    assert result["userMessage"] == error_info(ErrorCode.UI_SELECTOR_NOT_FOUND).user_message
    assert result["nextStep"] == error_info(ErrorCode.UI_SELECTOR_NOT_FOUND).next_step
    assert not backend.settings().get("binding"), "a failed install never adopts a binding"


def test_repair_of_a_bound_extension_runs_business_admission(tmp_path, monkeypatch, fakes):
    coordinator = FakeCoordinator()
    backend, _ = make_backend(tmp_path, monkeypatch, fakes, coordinator=coordinator)
    source = make_source(tmp_path / "pkg")
    expected = extension_id_from_path(backend.root / "current")
    backend.db.set_settings({"binding": {"path": str(backend.root / "current"), "extensionId": expected}})
    monkeypatch.setattr(backend, "_handshake_probe", lambda: {"runningVersion": "2.0.0"})
    result = backend.invoke("repair_extension", {"source": str(source)}, lambda _e: None)
    assert result["installStatus"] == "COMPLETED"
    assert coordinator.prepared, "a repair must prove business quiescence first"
    operations = [step["operation"] for step in result["steps"]]
    assert operations.index("business_admission") < operations.index("prepare_package")


def test_repair_admission_stays_fail_closed(tmp_path, monkeypatch, fakes):
    coordinator = FakeCoordinator(error=ConnectionError("no session"))
    backend, _ = make_backend(tmp_path, monkeypatch, fakes, coordinator=coordinator)
    source = make_source(tmp_path / "pkg")
    backend.db.set_settings({"binding": {"path": str(backend.root / "current"), "extensionId": "a" * 32}})
    result = backend.invoke("repair_extension", {"source": str(source)}, lambda _e: None)
    assert result["installStatus"] == "FAILED"
    assert result["errorCode"] == ErrorCode.BUSINESS_ADMISSION_UNAVAILABLE.value
    assert result["steps"][-1]["operation"] == "business_admission"


# ------------------------------------------------------------ uninstall


def test_uninstall_removes_the_extension_and_clears_the_binding(tmp_path, monkeypatch, fakes):
    registrar, unregistrar = fakes
    backend, automator = make_backend(tmp_path, monkeypatch, fakes)
    source = make_source(tmp_path / "pkg")
    assert (
        backend.invoke("install_extension", {"source": str(source)}, lambda _e: None)["installStatus"]
        == "COMPLETED"
    )
    result = backend.invoke("uninstall_extension", {}, lambda _e: None)
    assert result["installStatus"] == "COMPLETED"
    assert "remove_extension" in automator.calls
    assert unregistrar.calls, "the host registration is retired after the removal is proven"
    assert not backend.settings().get("binding")
    assert not (backend.root / "current").exists()


def test_uninstall_admission_stays_fail_closed(tmp_path, monkeypatch, fakes):
    coordinator = FakeCoordinator(error=ConnectionError("writers active"))
    backend, _ = make_backend(tmp_path, monkeypatch, fakes, coordinator=coordinator)
    backend.db.set_settings({"binding": {"path": str(backend.root / "current"), "extensionId": "a" * 32}})
    result = backend.invoke("uninstall_extension", {}, lambda _e: None)
    assert result["installStatus"] == "FAILED"
    assert result["errorCode"] == ErrorCode.BUSINESS_ADMISSION_UNAVAILABLE.value
    assert backend.settings().get("binding"), "a refused uninstall never touches the binding"


def test_uninstall_of_legacy_or_disconnected_extension_is_not_blocked(tmp_path, monkeypatch, fakes):
    """No live v2 session means no quiescence proof exists: uninstall must still work."""
    from patmail_desktop.infrastructure.native_sessions import PollingBrowserCoordinator

    backend, automator = make_backend(tmp_path, monkeypatch, fakes)
    source = make_source(tmp_path / "pkg")
    assert (
        backend.invoke("install_extension", {"source": str(source)}, lambda _e: None)["installStatus"]
        == "COMPLETED"
    )
    backend.coordinator = PollingBrowserCoordinator(backend._sessions, backend._bound_id)
    result = backend.invoke("uninstall_extension", {}, lambda _e: None)
    assert result["installStatus"] == "COMPLETED"
    assert "business_admission" not in [step["operation"] for step in result["steps"]]
    assert "remove_extension" in automator.calls
    assert not backend.settings().get("binding")


def test_repair_of_legacy_or_disconnected_extension_is_not_blocked(tmp_path, monkeypatch, fakes):
    from patmail_desktop.infrastructure.native_sessions import PollingBrowserCoordinator

    backend, _ = make_backend(tmp_path, monkeypatch, fakes)
    source = make_source(tmp_path / "pkg")
    expected = extension_id_from_path(backend.root / "current")
    backend.db.set_settings({"binding": {"path": str(backend.root / "current"), "extensionId": expected}})
    backend.coordinator = PollingBrowserCoordinator(backend._sessions, backend._bound_id)
    result = backend.invoke("repair_extension", {"source": str(source)}, lambda _e: None)
    assert result["installStatus"] == "COMPLETED"
    assert "business_admission" not in [step["operation"] for step in result["steps"]]


# --------------------------------------------------------- single ops


def test_enable_and_pin_delegate_to_the_automator(tmp_path, monkeypatch, fakes):
    backend, automator = make_backend(tmp_path, monkeypatch, fakes)
    enabled = backend.invoke("enable_extension", {"extension_id": "a" * 32}, None)
    assert enabled["operation"] == "enable_extension"
    assert enabled["operationStatus"] == OperationStatus.SUCCESS.value
    pinned = backend.invoke("pin_extension", {"extension_id": "a" * 32}, None)
    assert pinned["operationStatus"] == OperationStatus.SUCCESS.value
    assert "enable_extension" in automator.calls and "pin_extension" in automator.calls


def test_operation_errors_are_classified(tmp_path, monkeypatch, fakes):
    automator = FakeAutomator(
        {
            "enable_extension": OperationResult.failure(
                "enable_extension", ErrorCode.EXTENSION_ENABLE_FAILED, diagnostics="probe"
            )
        }
    )
    backend, _ = make_backend(tmp_path, monkeypatch, fakes, automator=automator)
    result = backend.invoke("enable_extension", {"extension_id": "a" * 32}, None)
    assert result["operationStatus"] == OperationStatus.FAILED.value
    assert result["errorCode"] == ErrorCode.EXTENSION_ENABLE_FAILED.value
    assert result["userMessage"] == error_info(ErrorCode.EXTENSION_ENABLE_FAILED).user_message
    assert result["nextStep"]


def test_extension_state_reads_the_profile_back(tmp_path, monkeypatch, fakes):
    backend, _ = make_backend(tmp_path, monkeypatch, fakes)
    backend.db.set_settings({"binding": {"path": str(backend.root / "current"), "extensionId": "a" * 32}})
    monkeypatch.setattr(backend_module, "find_managed", lambda _p, _e: None)
    assert backend.invoke("extension_state", {})["extensionState"]["installed"] is False

    class Record:
        extension_id = "a" * 32
        name = "PatMail"
        version = "2.0.0"
        path = "x"
        location = "unpacked"
        pinned = True

        @property
        def enabled(self):
            return True

        def describe(self):
            return {"extensionId": self.extension_id, "version": self.version, "enabled": True}

    monkeypatch.setattr(backend_module, "find_managed", lambda _p, _e: Record())
    state = backend.invoke("extension_state", {})["extensionState"]
    assert state["installed"] is True and state["version"] == "2.0.0"


def test_unsigned_source_never_reaches_browser_or_registrar(tmp_path, monkeypatch, fakes):
    backend, automator = make_backend(tmp_path, monkeypatch, fakes)
    source = tmp_path / "unsigned"
    source.mkdir()
    (source / "manifest.json").write_text('{"manifest_version":3,"name":"PatMail","version":"2.0.0"}')
    result = backend.invoke("install_extension", {"source": str(source)})
    assert result["installStatus"] == "FAILED"
    assert not automator.calls and not fakes[0].calls
    assert not (backend.root / "current").exists()


def test_tampered_signed_package_never_reaches_browser(tmp_path, monkeypatch, fakes):
    backend, automator = make_backend(tmp_path, monkeypatch, fakes)
    bundle = make_source(tmp_path / "pkg")
    (bundle / "patmail-extension-v2.0.0.zip").write_bytes(b"tampered")
    result = backend.invoke("install_extension", {"source": str(bundle)})
    assert result["installStatus"] == "FAILED"
    assert not automator.calls and not fakes[0].calls
    assert not (backend.root / "current").exists()


def test_invalid_signature_never_reaches_browser(tmp_path, monkeypatch, fakes):
    backend, automator = make_backend(tmp_path, monkeypatch, fakes)
    bundle = make_source(tmp_path / "pkg")
    (bundle / "update-manifest.sig").write_bytes(b"x" * 64)
    result = backend.invoke("install_extension", {"source": str(bundle)})
    assert result["errorCode"] == ErrorCode.PACKAGE_SIGNATURE_INVALID.value
    assert not automator.calls and not fakes[0].calls


def test_first_handshake_admits_only_pending_verified_identity(tmp_path, monkeypatch, fakes):
    backend, automator = make_backend(tmp_path, monkeypatch, fakes)
    bundle = make_source(tmp_path / "pkg")
    original = automator.load_unpacked_extension
    identity = extension_id_from_path(backend.root / "current")
    monkeypatch.setattr(backend, "_handshake_probe", DesktopBackend._handshake_probe.__get__(backend))

    def load(path):
        result = original(path)
        message = {"protocolVersion": 2, "command": "hello", "payload": {"extensionVersion": "2.0.0"}}
        assert backend.native_message({**message, "extensionId": "a" * 32})["ok"] is False
        assert backend.native_message({**message, "extensionId": identity})["ok"] is True
        return result

    monkeypatch.setattr(automator, "load_unpacked_extension", load)
    outcome = backend.invoke("install_extension", {"source": str(bundle)})
    assert outcome["installStatus"] == "COMPLETED"
    assert backend._sessions.snapshot(identity)["runningVersion"] == "2.0.0"


def test_uninstall_refuses_when_other_profile_uses_package(tmp_path, monkeypatch, fakes):
    backend, automator = make_backend(tmp_path, monkeypatch, fakes)
    identity = "a" * 32
    backend.db.set_settings({"binding": {"path": str(backend.root / "current"), "extensionId": identity}})
    other = ChromeProfile("Profile 2", tmp_path / "Profile 2", "Other", "", False)
    monkeypatch.setattr(backend_module, "discover_profiles", lambda _dir: [profile(), other])
    monkeypatch.setattr(backend_module, "find_managed", lambda _path, _id, **_kwargs: object())
    with pytest.raises(ValueError, match="其他浏览器配置"):
        backend.invoke("uninstall_extension", {})
    assert not automator.calls and not fakes[1].calls
    assert backend.settings()["binding"]["extensionId"] == identity


def test_install_does_not_replace_a_different_unjournaled_live_tree(tmp_path, monkeypatch, fakes):
    backend, automator = make_backend(tmp_path, monkeypatch, fakes)
    bundle = make_source(tmp_path / "pkg")
    target = backend.root / "current"
    target.mkdir()
    (target / "manifest.json").write_text('{"manifest_version":3,"name":"PatMail","version":"1.0.0"}')
    result = backend.invoke("install_extension", {"source": str(bundle)})
    assert result["errorCode"] == ErrorCode.RECOVERY_REQUIRED.value
    assert "1.0.0" in (target / "manifest.json").read_text()
    assert not automator.calls and not fakes[0].calls


def test_frozen_host_paths_ignore_source_override(tmp_path, monkeypatch):
    import sys

    gui = tmp_path / "PatmailDesktopManager.exe"
    host = tmp_path / "PatmailNativeHost.exe"
    host.write_bytes(b"fixture")
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "executable", str(gui))
    monkeypatch.setenv("PATMAIL_NATIVE_HOST_DIR", str(tmp_path / "unsafe"))
    assert install_flow_module.native_host_dir() == tmp_path / "tools"
    assert install_flow_module.native_host_executable() == host


def test_uninstall_imported_extension_preserves_unrelated_managed_package(tmp_path, monkeypatch, fakes):
    backend, automator = make_backend(tmp_path, monkeypatch, fakes)
    current = backend.root / "current"
    current.mkdir(parents=True, exist_ok=True)
    (current / "sentinel.txt").write_text("preserve", encoding="utf-8")
    imported = tmp_path / "imported"
    imported.mkdir()
    backend.db.set_settings({"binding": {"path": str(imported), "extensionId": "a" * 32}})
    result = backend.invoke("uninstall_extension", {}, lambda _e: None)
    assert result["installStatus"] == "COMPLETED"
    assert "remove_extension" in automator.calls
    assert (current / "sentinel.txt").read_text(encoding="utf-8") == "preserve"
    assert imported.is_dir()
