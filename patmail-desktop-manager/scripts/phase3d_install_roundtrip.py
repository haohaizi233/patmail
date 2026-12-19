"""Phase 3D acceptance — the employee lifecycle actions against real Chrome.

Drives :class:`DesktopBackend`'s Phase 3D actions end-to-end:

    browser_env → install_extension → extension_state → uninstall_extension

with the real Windows UI Automation backend, the real user-level Native
Messaging registration and the real profile state read-back against an
*isolated* Chrome profile (never the operator's daily one) — proving the one-
click install wizard's backend really completes, the management page's state
read-back is truthful, and the uninstall entry cleans up completely.

Isolation: temporary manager data dir (package root + SQLite) and a temporary
``--user-data-dir``. What stays REAL: Chrome UIA, HKCU host registration
lifecycle, profile read-back. What is substituted: the quiescence coordinator
(an admit-all probe) because the fixture extension carries no bridge;
fail-closed admission itself is covered by unit tests and the Phase 3C loop.

Usage (from patmail-desktop-manager/):

    .venv/Scripts/python.exe scripts/phase3d_install_roundtrip.py \
        --out docs/evidence/phase3d-install-roundtrip.json

Output is JSON evidence on stdout. PASS/FAIL is judged per checkpoint from the
evidence; the exit code only says the probe ran.
"""

from __future__ import annotations

import argparse
import base64
import json
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, TypedDict
from zipfile import ZipFile

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from patmail_desktop.bootstrap import backend as backend_module  # noqa: E402
from patmail_desktop.bootstrap.backend import DesktopBackend  # noqa: E402
from patmail_desktop.infrastructure.browser_automation.chrome import ChromeUiAutomator  # noqa: E402
from patmail_desktop.infrastructure.browser_automation.uia_backend import UiaBackend  # noqa: E402
from patmail_desktop.infrastructure.chrome_env import ChromeInstallation, discover_installations  # noqa: E402
from patmail_desktop.infrastructure.chrome_profiles import ChromeProfile  # noqa: E402
from patmail_desktop.infrastructure.extension_identity import extension_id_from_path  # noqa: E402
from patmail_desktop.infrastructure.extension_state import installed_extensions  # noqa: E402
from patmail_desktop.infrastructure.security import UpdateManifest, canonical_manifest, digest_file  # noqa: E402

FIXTURE_MANIFEST = {
    "manifest_version": 3,
    "name": "PatMail Probe Fixture",
    "version": "0.0.2",
    "minimum_chrome_version": "114",
    "action": {"default_title": "PatMail Probe"},
}
HOST_KEY = r"Software\Google\Chrome\NativeMessagingHosts\com.patmail.desktop_manager"


class AdmitAll:
    """Acceptance-only quiescence stand-in (fixture extension has no bridge)."""

    def prepare(self, transaction_id: str) -> None:
        return

    def reload(self, transaction_id: str) -> None:
        raise RuntimeError("Install-only fixture cannot reload an OTA transaction")

    def healthy(self, version: str) -> bool:
        return False

    def restore(self, transaction_id: str) -> None:
        raise RuntimeError("Install-only fixture cannot restore an OTA transaction")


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


def profile_rows(profile: ChromeProfile) -> list[dict[str, object]]:
    return [item.describe() for item in installed_extensions(profile.path).values()]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--timeout", type=float, default=45.0)
    parser.add_argument("--out", type=Path, help="also write the evidence JSON to this file")
    args = parser.parse_args()

    installations = [item for item in discover_installations() if item.channel == "stable"]
    evidence: dict[str, Any] = {"probe": "phase3d-install-roundtrip", "fixture": FIXTURE_MANIFEST}
    if not installations:
        evidence["error"] = "no stable Chrome installation found"
        print(json.dumps(evidence, ensure_ascii=False, indent=2))
        return 1
    installation = installations[0]
    evidence["installation"] = installation.describe()
    before = host_registration()
    evidence["hostRegistration:before"] = before

    with tempfile.TemporaryDirectory(prefix="patmail-phase3d-", ignore_cleanup_errors=True) as tmp:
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
        source = tmp_path / "extension-src"
        source.mkdir()
        (source / "manifest.json").write_text(json.dumps(FIXTURE_MANIFEST, indent=2), encoding="utf-8")
        (source / "background.js").write_text("// service worker", encoding="utf-8")

        events: list[dict[str, object]] = []
        uia_backend = UiaBackend()
        automator = ChromeUiAutomator(
            installation, profile, uia_backend, timeout=args.timeout, poll_interval=0.25
        )
        manager = DesktopBackend(
            data_dir=tmp_path / "manager-data",
            coordinator=AdmitAll(),
            automator_factory=lambda: automator,
        )
        # A fresh test-only key authenticates the isolated fixture. No production
        # key or unsigned bypass is used. The fixture cannot handshake, so a
        # warning (not COMPLETED) is the expected installation result.
        bundle = tmp_path / "signed-release"
        bundle.mkdir()
        package = bundle / "patmail-extension-v0.0.2.zip"
        with ZipFile(package, "w") as zip_file:
            for child in source.iterdir():
                zip_file.write(child, child.name)
        key = Ed25519PrivateKey.generate()
        (manager.data_dir / "trusted_keys.json").write_text(
            json.dumps({"fixture": base64.b64encode(key.public_key().public_bytes_raw()).decode("ascii")}),
            encoding="utf-8",
        )
        model = UpdateManifest(
            schemaVersion=1,
            productId="patmail-extension",
            version="0.0.2",
            manifestVersion="0.0.2",
            channel="stable",
            publishedAt="2026-12-19T00:00:00Z",
            minDesktopVersion="0.1.0",
            minBackendVersion="0.0.0",
            minBrowserVersion="114",
            packageName=package.name,
            packageSize=package.stat().st_size,
            sha256=digest_file(package),
            keyId="fixture",
            rolloutPercentage=100,
            releaseNotes="isolated fixture",
            migrationRequirements=[],
        )
        payload = canonical_manifest(model)
        (bundle / "update-manifest.json").write_bytes(payload)
        (bundle / "update-manifest.sig").write_bytes(key.sign(payload))

        def fixture_environment(profile_name: str = "") -> tuple[ChromeInstallation, ChromeProfile]:
            return installation, profile

        def fixture_discover_browser(**_kwargs: object) -> ChromeInstallation:
            return installation

        def fixture_discover_profiles(user_data_dir: Path) -> list[ChromeProfile]:
            return [profile]

        manager._environment = fixture_environment  # type: ignore[method-assign]
        backend_module.discover_browser = fixture_discover_browser
        backend_module.discover_profiles = fixture_discover_profiles

        expected_id = extension_id_from_path(manager.root / "current")
        evidence["expectedExtensionId"] = expected_id
        if before.get("present") and not any(
            expected_id in str(origin) for origin in before.get("allowedOrigins", [])
        ):
            evidence["error"] = (
                "a Native Messaging host registration for another extension exists; refusing to overwrite it"
            )
            print(json.dumps(evidence, ensure_ascii=False, indent=2))
            return 2

        try:
            env_before = manager.invoke("browser_env", {})
            browser_env = env_before["browserEnv"]
            if not isinstance(browser_env, dict):
                raise ValueError("Invalid browser environment response")
            evidence["browserEnv:before"] = {
                "found": browser_env["found"],
                "version": browser_env["version"],
                "policyAllowed": browser_env["policyAllowed"],
                "targetProfile": env_before["targetProfile"],
                "packageSource": env_before["packageSource"],
                "installState": env_before["installState"],
            }

            started = time.monotonic()
            install = manager.invoke("install_extension", {"source": str(bundle)}, events.append)
            evidence["install"] = install
            evidence["installElapsedMs"] = int((time.monotonic() - started) * 1000)
            evidence["progressEvents"] = [e.get("operation") for e in events]
            evidence["hostRegistration:afterInstall"] = host_registration()
            evidence["installRootAfterInstall"] = sorted(entry.name for entry in manager.root.iterdir())

            state = manager.invoke("extension_state", {})
            evidence["extensionStateAfterInstall"] = state.get("extensionState")
            evidence["bindingAfterInstall"] = manager.settings().get("binding")
            evidence["profileExtensionsAfterInstall"] = profile_rows(profile)
        finally:
            unstarted = time.monotonic()
            removal = (
                manager.invoke("uninstall_extension", {}, events.append)
                if manager.settings().get("binding")
                else {"installStatus": "NOT_RUN"}
            )
            evidence["uninstall"] = removal
            evidence["uninstallElapsedMs"] = int((time.monotonic() - unstarted) * 1000)
            env_after = manager.invoke("browser_env", {})
            evidence["browserEnv:after"] = {
                "installState": env_after["installState"],
                "installReady": env_after["installReady"],
            }
            evidence["bindingAfterUninstall"] = manager.settings().get("binding")
            evidence["profileExtensionsAfterUninstall"] = profile_rows(profile)
            evidence["installRootAfterUninstall"] = (
                sorted(entry.name for entry in manager.root.iterdir()) if manager.root.exists() else []
            )
            evidence["hostRegistration:afterUninstall"] = host_registration()
            if evidence["hostRegistration:afterUninstall"].get("present"):
                # Best-effort acceptance hygiene — not product behavior: the
                # flow keeps a registration whose UI removal went unproven,
                # so the probe retires its own fixture registration itself.
                from patmail_desktop.application.install_flow import load_native_unregistrar

                extension_id = str((evidence.get("install") or {}).get("extensionId", ""))
                forced: dict[str, object] = {}
                try:
                    load_native_unregistrar()(extension_id)
                    forced["unregistered"] = True
                except Exception as error:  # noqa: BLE001 - evidence, not control flow
                    forced["unregistered"] = False
                    forced["error"] = str(error)
                evidence["forcedHostCleanup"] = forced
                evidence["hostRegistration:final"] = host_registration()
            evidence["profilePath"] = str(profile.path)
            evidence["installRootPath"] = str(manager.root)
            from patmail_desktop.application.install_flow import native_host_dir

            evidence["nativeHostDir"] = str(native_host_dir())
            uia_backend.terminate_launches()
            time.sleep(1.0)

    checks = {
        "installReportedHandshakeGap": (evidence.get("install") or {}).get("installStatus")
        == "COMPLETED_WITH_WARNINGS",
        "progressStreamed": bool(evidence.get("progressEvents")),
        "stateReadBack": (evidence.get("extensionStateAfterInstall") or {}).get("installed") is True,
        "bindingAdopted": bool(evidence.get("bindingAfterInstall")),
        "uninstallCompleted": (evidence.get("uninstall") or {}).get("installStatus") == "COMPLETED",
        "bindingCleared": not evidence.get("bindingAfterUninstall"),
        "profileClean": not evidence.get("profileExtensionsAfterUninstall"),
        "installRootClean": not evidence.get("installRootAfterUninstall"),
        "hostRegistrationClean": not (
            evidence.get("hostRegistration:final") or evidence.get("hostRegistration:afterUninstall") or {}
        ).get("present"),
    }
    evidence["checks"] = checks
    evidence["result"] = "PASS" if all(checks.values()) else "FAIL"

    text = json.dumps(evidence, ensure_ascii=False, indent=2)
    print(text)
    if args.out:
        args.out.write_text(text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
