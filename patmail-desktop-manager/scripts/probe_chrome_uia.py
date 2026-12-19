"""Real-Chrome accessibility probe (Phase 3A acceptance evidence).

Launches an isolated Chrome profile (never the operator's daily one), opens
chrome://extensions/ and dumps what Windows UI Automation can actually see:
control tree, selector matches, developer-mode toggle state, and — with
--install-test — the full Load-unpacked dialog round trip plus state read-back.

Usage (from patmail-desktop-manager/):

    .venv/Scripts/python.exe scripts/probe_chrome_uia.py --install-test

Output is JSON evidence on stdout; exit code 0 means the probe ran (not that
every selector matched — read the JSON for that).
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from patmail_desktop.infrastructure.browser_automation import diagnostics as diag  # noqa: E402
from patmail_desktop.infrastructure.browser_automation.chrome import ChromeUiAutomator  # noqa: E402
from patmail_desktop.infrastructure.browser_automation.uia_backend import UiaBackend  # noqa: E402
from patmail_desktop.infrastructure.chrome_env import discover_installations  # noqa: E402
from patmail_desktop.infrastructure.chrome_profiles import ChromeProfile  # noqa: E402

PROBE_MANIFEST = {
    "manifest_version": 3,
    "name": "PatMail Probe Fixture",
    "version": "0.0.1",
    "minimum_chrome_version": "114",
    "action": {"default_title": "PatMail Probe"},
}


def build_fixture(root: Path) -> Path:
    extension = root / "extension-fixture"
    extension.mkdir(parents=True, exist_ok=True)
    (extension / "manifest.json").write_text(json.dumps(PROBE_MANIFEST, indent=2), encoding="utf-8")
    return extension


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--install-test", action="store_true", help="run the load-unpacked round trip")
    parser.add_argument("--timeout", type=float, default=20.0)
    parser.add_argument("--out", type=Path, help="also write the evidence JSON to this file")
    args = parser.parse_args()

    installations = [item for item in discover_installations() if item.channel == "stable"]
    evidence: dict[str, object] = {
        "probe": "chrome-uia",
        "installations": [item.describe() for item in installations],
    }
    if not installations:
        evidence["error"] = "no stable Chrome installation found"
        print(json.dumps(evidence, ensure_ascii=False, indent=2))
        return 1
    installation = installations[0]

    with tempfile.TemporaryDirectory(prefix="patmail-uia-probe-", ignore_cleanup_errors=True) as tmp:
        user_data = Path(tmp) / "User Data"
        user_data.mkdir()
        profile = ChromeProfile(
            directory_name="Default",
            path=user_data / "Default",
            display_name="Probe",
            last_used="",
            is_default=True,
        )
        # The profile directory must exist before Chrome adopts it.
        profile.path.mkdir(parents=True, exist_ok=True)
        fixture = build_fixture(Path(tmp))

        backend = UiaBackend()
        tool = ChromeUiAutomator(
            installation, profile, backend, timeout=args.timeout, poll_interval=0.25
        )
        launched = tool.launch_browser()
        evidence["launch"] = launched.describe()
        evidence["allWindows"] = [list(item) for item in backend.window_titles()[:60]]
        opened = tool.open_extensions_page()
        evidence["extensionsPage"] = opened.describe()

        window_id = tool._window_id
        elements = backend.elements(window_id) if window_id else []
        evidence["tree"] = diag.summarize_tree(elements, limit=400)
        for role in ("developer_mode", "load_unpacked", "extensions_toolbar", "pin_toggle"):
            evidence[f"selector:{role}"] = diag.selector_report(elements, role)

        inspected = tool.inspect_developer_mode()
        evidence["developerMode:before"] = inspected.describe()
        enabled = tool.enable_developer_mode()
        evidence["developerMode:enable"] = enabled.describe()
        again = tool.enable_developer_mode()
        evidence["developerMode:repeat"] = again.describe()

        if args.install_test:
            loaded = tool.load_unpacked_extension(fixture)
            evidence["loadUnpacked"] = loaded.describe()
            # Chrome needs a beat to write profile state after the dialog closes.
            from patmail_desktop.infrastructure.extension_identity import extension_id_from_path
            from patmail_desktop.infrastructure.extension_state import installed_extensions

            expected_id = extension_id_from_path(fixture)
            recorded = {}
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                recorded = {
                    key: value
                    for key, value in installed_extensions(profile.path).items()
                    if key == expected_id or "PatMail Probe" in value.name
                }
                if recorded:
                    break
                time.sleep(0.5)
            evidence["profileExtensions"] = [item.describe() for item in recorded.values()]
            evidence["identity:expectedFromPath"] = expected_id
            if recorded:
                extension_id = next(iter(recorded))
                evidence["identity:observed"] = extension_id
                evidence["identity:match"] = extension_id == extension_id_from_path(fixture)
                evidence["verify"] = tool.verify_extension(
                    extension_id, recorded[extension_id].version
                ).describe()
            evidence["treeAfterInstall"] = diag.summarize_tree(backend.elements(window_id), limit=80)

        evidence["diagnostics"] = tool.diagnostics()
        evidence["profilePath"] = str(profile.path)
        backend.terminate_launches()
        time.sleep(1.0)

    text = json.dumps(evidence, ensure_ascii=False, indent=2)
    print(text)
    if args.out:
        args.out.write_text(text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
