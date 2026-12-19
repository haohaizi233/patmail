"""Phase 3C acceptance — the install failure matrix (T12–T14), real machine.

* T12 an unexpected extension identity blocks the install before anything is
  touched (no registry write, no browser, no package tree);
* T13 a Native Messaging registration failure is reported as failure and never
  leaves a half-registered host behind (positive control registers for real);
* T14 a handshake gap degrades the run — it is never reported as full success.

Everything runs the production code paths: real Windows UI Automation, the
real user-level Native Messaging registrar (sabotaged only at the filesystem
level for T13), the real Native Messaging session machinery, the real profile
state read-back and an *isolated* Chrome profile (never the operator's daily
one). The extension is uninstalled afterwards so the machine is left as it
was found.

Usage (from patmail-desktop-manager/):

    .venv/Scripts/python.exe scripts/phase3c_install_matrix.py \
        --out docs/evidence/phase3c-install-matrix.json

Output is JSON evidence on stdout. Each round records its checks explicitly
(true = PASS, false = FAIL); the exit code only says the probe ran.
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
import time
from pathlib import Path
from typing import TypedDict

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from patmail_desktop.application.install_flow import (  # noqa: E402
    InstallFlow,
    load_native_registrar,
    load_native_unregistrar,
)
from patmail_desktop.domain.errors import ErrorCode  # noqa: E402
from patmail_desktop.infrastructure.browser_automation.chrome import ChromeUiAutomator  # noqa: E402
from patmail_desktop.infrastructure.browser_automation.uia_backend import UiaBackend  # noqa: E402
from patmail_desktop.infrastructure.chrome_env import discover_installations  # noqa: E402
from patmail_desktop.infrastructure.chrome_profiles import ChromeProfile  # noqa: E402
from patmail_desktop.infrastructure.extension_identity import extension_id_from_path  # noqa: E402
from patmail_desktop.infrastructure.extension_state import installed_extensions  # noqa: E402
from patmail_desktop.infrastructure.native_sessions import NativeSessions  # noqa: E402

FIXTURE_MANIFEST = {
    "manifest_version": 3,
    "name": "PatMail 3C Matrix Fixture",
    "version": "0.0.2",
    "minimum_chrome_version": "114",
    "action": {"default_title": "PatMail 3C Matrix"},
}
HOST_KEY = r"Software\Google\Chrome\NativeMessagingHosts\com.patmail.desktop_manager"


class HostRegistration(TypedDict, total=False):
    present: bool
    manifestPath: str
    allowedOrigins: list[str]


def host_registration() -> HostRegistration:
    """Snapshot the user-level Native Messaging registration (ownership included)."""
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, HOST_KEY) as key:
            value, _ = winreg.QueryValueEx(key, "")
    except OSError:
        return {"present": False}
    manifest = Path(str(value)) if value else None
    origins: list[str] = []
    if manifest is not None and manifest.is_file():
        try:
            raw = json.loads(manifest.read_text(encoding="utf-8-sig"))
            entries = raw.get("allowed_origins", []) if isinstance(raw, dict) else []
            origins = (
                [entry for entry in entries if isinstance(entry, str)] if isinstance(entries, list) else []
            )
        except (OSError, ValueError):
            origins = []
    return {"present": True, "manifestPath": str(manifest), "allowedOrigins": origins}


def make_fixture(source: Path) -> Path:
    source.mkdir(parents=True, exist_ok=True)
    (source / "manifest.json").write_text(json.dumps(FIXTURE_MANIFEST, indent=2), encoding="utf-8")
    return source


def step_by_operation(report, operation: str):
    return next((step for step in report.steps if step.operation == operation), None)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--timeout", type=float, default=45.0)
    parser.add_argument("--handshake-timeout", type=float, default=6.0)
    parser.add_argument("--out", type=Path, help="also write the evidence JSON to this file")
    args = parser.parse_args()

    installations = [item for item in discover_installations() if item.channel == "stable"]
    evidence: dict[str, object] = {
        "probe": "phase3c-install-matrix",
        "fixture": FIXTURE_MANIFEST,
        "rounds": {},
    }
    if not installations:
        evidence["error"] = "no stable Chrome installation found"
        print(json.dumps(evidence, ensure_ascii=False, indent=2))
        return 1
    installation = installations[0]
    evidence["installation"] = installation.describe()

    before = host_registration()
    evidence["hostRegistration:before"] = before
    if before.get("present"):
        evidence["error"] = (
            "a Native Messaging host registration already exists; refusing to touch the machine"
        )
        print(json.dumps(evidence, ensure_ascii=False, indent=2))
        return 2

    with tempfile.TemporaryDirectory(prefix="patmail-phase3c-", ignore_cleanup_errors=True) as tmp:
        tmp_path = Path(tmp)
        user_data = tmp_path / "User Data"
        user_data.mkdir()
        profile = ChromeProfile(
            directory_name="Default",
            path=user_data / "Default",
            display_name="Acceptance",
            last_used="",
            is_default=True,
        )
        profile.path.mkdir(parents=True, exist_ok=True)
        install_root = tmp_path / "install-root"
        source = make_fixture(tmp_path / "extension-src")

        backend = UiaBackend()
        automator = ChromeUiAutomator(
            installation, profile, backend, timeout=args.timeout, poll_interval=0.25
        )
        try:
            _round_t12(evidence, installation, profile, automator, source, install_root)
            _round_t13(evidence, installation, profile, automator, source, install_root, tmp_path)
            _round_t14(
                evidence,
                installation,
                profile,
                automator,
                source,
                install_root,
                args.handshake_timeout,
            )
        finally:
            evidence["hostRegistration:final"] = host_registration()
            evidence["installRootEntries"] = (
                sorted(entry.name for entry in install_root.iterdir()) if install_root.exists() else []
            )
            evidence["profileExtensions"] = [
                item.describe() for item in installed_extensions(profile.path).values()
            ]
            backend.terminate_launches()
            time.sleep(1.0)

    text = json.dumps(evidence, ensure_ascii=False, indent=2)
    print(text)
    if args.out:
        args.out.write_text(text, encoding="utf-8")
    return 0


def _round_t12(evidence, installation, profile, automator, source, install_root) -> None:
    """Identity mismatch must stop the run before anything is touched."""
    checks: dict[str, object] = {}
    expected = extension_id_from_path(install_root / "unrelated")
    flow = InstallFlow(
        installation=installation,
        profile=profile,
        automator=automator,
        registrar=lambda *_: (_ for _ in ()).throw(AssertionError("must not register")),
    )
    report = flow.run(source, install_root=install_root, expected_extension_id=expected)
    prepare = step_by_operation(report, "prepare_package")
    checks["blockedWithIdentityError"] = (
        prepare is not None and not prepare.ok and prepare.error == ErrorCode.EXTENSION_ID_MISMATCH
    )
    checks["reportedFailed"] = report.status.value == "FAILED"
    checks["noPackageTree"] = not (install_root / "current").exists()
    checks["noRegistrationAttempt"] = not any(
        step.operation == "register_native_host" for step in report.steps
    )
    checks["hostRegistrationUntouched"] = not host_registration().get("present")
    evidence["rounds"]["t12"] = {
        "expectedId": expected,
        "report": report.describe(),
        "checks": checks,
    }


def _round_t13(evidence, installation, profile, automator, source, install_root, tmp_path) -> None:
    """A registration failure is reported as failure; success registers for real."""
    checks: dict[str, object] = {}
    # Sabotage only the filesystem: make LOCALAPPDATA\\PatMail impossible to
    # create, so the *real* registrar fails inside its real code path.
    sabotage = tmp_path / "sabotage"
    sabotage.mkdir()
    (sabotage / "PatMail").write_text("a file where a directory must be", encoding="utf-8")
    import os

    previous_local = os.environ.get("LOCALAPPDATA")
    os.environ["LOCALAPPDATA"] = str(sabotage)
    try:
        flow = InstallFlow(installation=installation, profile=profile, automator=automator)
        report = flow.run(source, install_root=install_root)
    finally:
        if previous_local is None:
            os.environ.pop("LOCALAPPDATA", None)
        else:
            os.environ["LOCALAPPDATA"] = previous_local
    register_step = step_by_operation(report, "register_native_host")
    checks["failureReported"] = (
        report.status.value == "FAILED"
        and register_step is not None
        and not register_step.ok
        and register_step.error == ErrorCode.NATIVE_HOST_REGISTER_FAILED
    )
    checks["noHalfRegisteredHost"] = (
        not host_registration().get("present") and not (sabotage / "PatMail" / "native-host").exists()
    )
    checks["packagePreparedButRunFailed"] = (
        install_root / "current"
    ).is_dir() and report.status.value == "FAILED"
    evidence["rounds"]["t13"] = {"report": report.describe(), "checks": checks}

    # Positive control: the real registrar writes a real registration and the
    # real unregistrar retires it — the HKCU delta is fully accounted for.
    positive: dict[str, object] = {}
    extension_id = extension_id_from_path(install_root / "current")
    try:
        target = load_native_registrar()(
            extension_id, Path(__file__).resolve().parent.parent / "native_host" / "main.py"
        )
        registered = host_registration()
        positive["registered"] = registered
        positive["ownsRegistration"] = bool(
            registered.get("present")
            and any(extension_id in str(origin) for origin in registered.get("allowedOrigins", []))
        )
        positive["manifestWritten"] = Path(str(target)).is_file()
    finally:
        load_native_unregistrar()(extension_id)
        positive["cleanedUp"] = not host_registration().get("present")
    evidence["rounds"]["t13-positive"] = {"checks": positive}


def _round_t14(evidence, installation, profile, automator, source, install_root, handshake_timeout) -> None:
    """A missing handshake must degrade the run — never full success."""
    checks: dict[str, object] = {}
    sessions = NativeSessions()  # real session machinery; the fixture never connects
    expected = extension_id_from_path(install_root / "current")
    flow = InstallFlow(
        installation=installation,
        profile=profile,
        automator=automator,
        handshake=lambda: sessions.snapshot(expected),
        handshake_timeout=handshake_timeout,
    )
    started = time.monotonic()
    report = flow.run(source, install_root=install_root, require_pin=True)
    evidence["rounds"] = evidence["rounds"] if isinstance(evidence["rounds"], dict) else {}
    handshake = step_by_operation(report, "native_handshake")
    checks["handshakeTimedOut"] = (
        handshake is not None and not handshake.ok and handshake.error == ErrorCode.NATIVE_HANDSHAKE_TIMEOUT
    )
    checks["neverFullSuccess"] = report.status.value == "COMPLETED_WITH_WARNINGS"
    checks["installProvenByReadback"] = any(
        step.operation == "verify_extension" and step.ok for step in report.steps
    )
    evidence["rounds"]["t14"] = {
        "report": report.describe(),
        "elapsedMs": int((time.monotonic() - started) * 1000),
        "checks": checks,
    }

    # Machine restoration: uninstall through the same audited contract.
    removal = flow.uninstall(expected, install_root=install_root)
    evidence["rounds"]["t14-uninstall"] = {
        "report": removal.describe(),
        "checks": {
            "removed": removal.status.value == "COMPLETED",
            "hostRetired": not host_registration().get("present"),
            "packageRetired": not (install_root / "current").exists(),
        },
    }
    if host_registration().get("present"):
        load_native_unregistrar()(expected)
        evidence["rounds"]["t14-uninstall"]["checks"]["forcedCleanup"] = not host_registration().get(
            "present"
        )


if __name__ == "__main__":
    raise SystemExit(main())
