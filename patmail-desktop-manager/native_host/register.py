"""Explicit user-level Native Messaging host registration utility."""

import argparse
import json
import os
from pathlib import Path

HOST_ID = "com.patmail.desktop_manager"


def register(extension_id: str, host_script: Path) -> Path:
    if not extension_id or len(extension_id) != 32 or any(c not in "abcdefghijklmnop" for c in extension_id):
        raise ValueError("expected a verified 32-character Chrome extension ID")
    manifest = {
        "name": HOST_ID,
        "description": "PatMail desktop update bridge",
        "path": str(host_script.resolve()),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{extension_id}/"],
    }
    base = Path(os.environ["LOCALAPPDATA"]) / "PatMail" / "native-host"
    base.mkdir(parents=True, exist_ok=True)
    target = base / "manifest.json"
    target.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    import winreg

    key_path = rf"Software\Google\Chrome\NativeMessagingHosts\{HOST_ID}"
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, key_path, 0, winreg.KEY_SET_VALUE) as key:
        winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(target))
    return target


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("extension_id")
    parser.add_argument("--host", type=Path, required=True)
    args = parser.parse_args()
    print(register(args.extension_id, args.host))
