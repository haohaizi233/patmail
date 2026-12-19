"""Phase 3B acceptance — the full install/uninstall flow against real Chrome.

Drives :class:`InstallFlow` end-to-end with the real Windows UI Automation
backend, the real user-level Native Messaging registration and the real
profile state read-back against an *isolated* Chrome profile (never the
operator's daily one):

version gate → enterprise policy → package staging + identity proof →
native host registration → launch → developer mode → Load unpacked →
enable → toolbar pin round trip (T08) → read-back verification.

The extension is then uninstalled through the same audited contract so the
machine is left as it was found; both the host registration and the package
tree are recorded before/after.

Usage (from patmail-desktop-manager/):

    .venv/Scripts/python.exe scripts/phase3b_install_flow.py \
        --out docs/evidence/phase3b-install-flow.json

Output is JSON evidence on stdout. Read the step list — SUCCESS / SKIPPED /
NEEDS_USER_CONFIRMATION / FAILED are reported honestly per step; the exit
code only says the probe ran.
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, TypedDict

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from patmail_desktop.application.install_flow import InstallFlow, native_host_dir  # noqa: E402
from patmail_desktop.infrastructure.browser_automation.chrome import ChromeUiAutomator  # noqa: E402
from patmail_desktop.infrastructure.browser_automation.uia_backend import UiaBackend  # noqa: E402
from patmail_desktop.infrastructure.chrome_env import discover_installations  # noqa: E402
from patmail_desktop.infrastructure.chrome_profiles import ChromeProfile  # noqa: E402
from patmail_desktop.infrastructure.extension_identity import extension_id_from_path  # noqa: E402
from patmail_desktop.infrastructure.extension_state import installed_extensions  # noqa: E402

FIXTURE_MANIFEST = {
    "manifest_version": 3,
    "name": "PatMail Probe Fixture",
    "version": "0.0.2",
    "minimum_chrome_version": "114",
    "action": {"default_title": "PatMail Probe"},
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
    return {
        "present": True,
        "manifestPath": str(manifest),
        "allowedOrigins": origins,
    }


def profile_rows(profile: ChromeProfile) -> list[dict[str, object]]:
    return [item.describe() for item in installed_extensions(profile.path).values()]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--timeout", type=float, default=45.0)
    parser.add_argument("--out", type=Path, help="also write the evidence JSON to this file")
    args = parser.parse_args()

    installations = [item for item in discover_installations() if item.channel == "stable"]
    evidence: dict[str, Any] = {"probe": "phase3b-install-flow", "fixture": FIXTURE_MANIFEST}
    if not installations:
        evidence["error"] = "no stable Chrome installation found"
        print(json.dumps(evidence, ensure_ascii=False, indent=2))
        return 1
    installation = installations[0]
    evidence["installation"] = installation.describe()

    with tempfile.TemporaryDirectory(prefix="patmail-phase3b-", ignore_cleanup_errors=True) as tmp:
        user_data = Path(tmp) / "User Data"
        user_data.mkdir()
        profile = ChromeProfile(
            directory_name="Default",
            path=user_data / "Default",
            display_name="Acceptance",
            last_used="",
            is_default=True,
        )
        profile.path.mkdir(parents=True, exist_ok=True)
        source = Path(tmp) / "extension-src"
        source.mkdir()
        (source / "manifest.json").write_text(json.dumps(FIXTURE_MANIFEST, indent=2), encoding="utf-8")
        install_root = Path(tmp) / "install-root"
        expected_id = extension_id_from_path(install_root / "current")

        before = host_registration()
        evidence["hostRegistration:before"] = before
        evidence["expectedExtensionId"] = expected_id
        if before.get("present") and not any(
            expected_id in str(origin) for origin in before.get("allowedOrigins", [])
        ):
            evidence["error"] = (
                "a Native Messaging host registration for another extension exists; refusing to overwrite it"
            )
            print(json.dumps(evidence, ensure_ascii=False, indent=2))
            return 2

        backend = UiaBackend()
        automator = ChromeUiAutomator(
            installation, profile, backend, timeout=args.timeout, poll_interval=0.25
        )
        flow = InstallFlow(installation=installation, profile=profile, automator=automator)
        try:
            started = time.monotonic()
            report = flow.run(
                source,
                install_root=install_root,
                expected_extension_id=expected_id,
                require_pin=True,
            )
            evidence["install"] = report.describe()
            evidence["installElapsedMs"] = int((time.monotonic() - started) * 1000)
            evidence["installRootAfterInstall"] = (
                sorted(entry.name for entry in install_root.iterdir()) if install_root.exists() else []
            )
            evidence["profileExtensionsAfterInstall"] = profile_rows(profile)
            evidence["windowsAfterInstall"] = [list(item) for item in backend.window_titles()]
            evidence["hostRegistration:afterInstall"] = host_registration()
        finally:
            unstarted = time.monotonic()
            removal = flow.uninstall(expected_id, install_root=install_root)
            evidence["uninstall"] = removal.describe()
            evidence["uninstallElapsedMs"] = int((time.monotonic() - unstarted) * 1000)
            evidence["windowsAfterUninstall"] = [list(item) for item in backend.window_titles()]
            evidence["profileExtensionsAfterUninstall"] = profile_rows(profile)
            evidence["installRootAfterUninstall"] = (
                sorted(entry.name for entry in install_root.iterdir()) if install_root.exists() else []
            )
            evidence["hostRegistration:afterUninstall"] = host_registration()
            if evidence["hostRegistration:afterUninstall"].get("present"):
                # Best-effort acceptance hygiene — not product behavior: the
                # flow keeps a registration whose UI removal went unproven,
                # so the probe retires its own fixture registration itself.
                from patmail_desktop.application.install_flow import load_native_unregistrar

                forced: dict[str, object] = {}
                try:
                    load_native_unregistrar()(expected_id)
                    forced["unregistered"] = True
                except Exception as error:  # noqa: BLE001 - evidence, not control flow
                    forced["unregistered"] = False
                    forced["error"] = str(error)
                evidence["forcedHostCleanup"] = forced
                evidence["hostRegistration:final"] = host_registration()
            evidence["profilePath"] = str(profile.path)
            evidence["installRootPath"] = str(install_root)
            evidence["nativeHostDir"] = str(native_host_dir())
            backend.terminate_launches()
            time.sleep(1.0)

    text = json.dumps(evidence, ensure_ascii=False, indent=2)
    print(text)
    if args.out:
        args.out.write_text(text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
