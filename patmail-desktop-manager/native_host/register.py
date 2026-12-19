"""Explicit user-level Native Messaging host registration utility.

Chrome launches native messaging hosts with ``CreateProcess``; a Python
source file is not an executable image, so a ``.py`` host is wrapped into a
tiny ``host.bat`` launcher pinning interpreter and script (the pattern from
Google's native-messaging sample). An existing executable — production ships
``PatmailNativeHost.exe`` — is registered as-is.

Registration is atomic from the outside: any failure retires every artifact
this call created (manifest, generated launcher, registry entry) and restores
whatever registration existed before, so a failed registration never leaves
half a host behind.
"""

import argparse
import json
import os
import sys
from contextlib import suppress
from pathlib import Path

HOST_ID = "com.patmail.desktop_manager"
LAUNCHER_NAME = "host.bat"


def _base_dir() -> Path:
    return Path(os.environ["LOCALAPPDATA"]) / "PatMail" / "native-host"


def _validate_extension_id(extension_id: str) -> None:
    if not extension_id or len(extension_id) != 32 or any(c not in "abcdefghijklmnop" for c in extension_id):
        raise ValueError("expected a verified 32-character Chrome extension ID")


def _key_path() -> str:
    return rf"Software\Google\Chrome\NativeMessagingHosts\{HOST_ID}"


def _read_manifest(target: Path) -> dict | None:
    if not target.is_file():
        return None
    try:
        raw = json.loads(target.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None
    return raw if isinstance(raw, dict) else None


def _refuse_foreign_manifest(target: Path, extension_id: str) -> None:
    """A registration owned by another extension is never overwritten."""
    raw = _read_manifest(target)
    if raw is None:
        return
    origins = raw.get("allowed_origins")
    if not isinstance(origins, list) or f"chrome-extension://{extension_id}/" not in origins:
        raise ValueError("native host manifest belongs to another extension; refusing to overwrite")


def _short_path(path: Path) -> str | None:
    """8.3 form of an existing path; pure ASCII where the volume allows it."""
    import ctypes

    buffer = ctypes.create_unicode_buffer(260)
    length = ctypes.windll.kernel32.GetShortPathNameW(str(path), buffer, 260)
    if 0 < length < 260 and buffer.value.isascii():
        return buffer.value
    return None


def _batch_bytes(interpreter: Path, script: Path) -> bytes:
    """Batch content cmd.exe can actually parse.

    cmd.exe decodes batch files with the console codepage — a UTF-8 launcher
    garbles any non-ASCII path (project folders, user names) and the host
    dies before first contact. Prefer plain ASCII paths, then 8.3 short
    paths (also ASCII), then the ANSI codepage; refuse loudly when nothing
    is representable so the atomic rollback runs instead of a dead launcher.
    """
    line = f'@echo off\r\n"{interpreter}" "{script}" %*\r\n'
    try:
        return line.encode("ascii")
    except UnicodeEncodeError:
        pass
    short_interpreter = _short_path(interpreter)
    short_script = _short_path(script)
    if short_interpreter and short_script:
        return f'@echo off\r\n"{short_interpreter}" "{short_script}" %*\r\n'.encode("ascii")
    try:
        return line.encode("mbcs")
    except UnicodeEncodeError:
        pass
    raise ValueError("宿主启动器路径无法用控制台代码页或短名表示")


def _launcher(host_script: Path, base: Path) -> tuple[Path, bool]:
    """Executable host path Chrome may spawn; flag says whether we generated it."""
    resolved = host_script.resolve()
    if resolved.suffix.casefold() != ".py":
        return resolved, False
    base.mkdir(parents=True, exist_ok=True)
    launcher = base / LAUNCHER_NAME
    launcher.write_bytes(_batch_bytes(Path(sys.executable), resolved))
    return launcher, True


def _query_registry() -> tuple[bool, str | None]:
    import winreg

    try:
        with winreg.OpenKeyEx(winreg.HKEY_CURRENT_USER, _key_path(), 0, winreg.KEY_QUERY_VALUE) as key:
            value, _ = winreg.QueryValueEx(key, "")
    except FileNotFoundError:
        return False, None
    return True, str(value) if value else ""


def _restore_registry(was_present: bool, previous: str | None) -> None:
    """Best-effort rollback of the registry entry to its pre-call state."""
    import winreg

    with suppress(OSError):
        if was_present:
            with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, _key_path(), 0, winreg.KEY_SET_VALUE) as key:
                winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(previous or ""))
            return
        with winreg.OpenKeyEx(winreg.HKEY_CURRENT_USER, _key_path(), 0, winreg.KEY_SET_VALUE) as key:
            with suppress(FileNotFoundError):
                winreg.DeleteValue(key, "")
        winreg.DeleteKey(winreg.HKEY_CURRENT_USER, _key_path())


def _restore_file(path: Path, content: bytes | str | None) -> None:
    """Restore a file to its pre-call content, or retire it when it was absent."""
    if content is None:
        path.unlink(missing_ok=True)
        return
    if isinstance(content, bytes):
        path.write_bytes(content)
    else:
        path.write_text(content, encoding="utf-8")


def register(extension_id: str, host_script: Path) -> Path:
    """Register the host for ``extension_id`` atomically.

    On any failure every artifact this call touched — manifest, generated
    launcher and registry entry — is restored to its pre-call state, so a
    failed registration never leaves half a host behind.
    """
    _validate_extension_id(extension_id)
    base = _base_dir()
    base.mkdir(parents=True, exist_ok=True)
    target = base / "manifest.json"
    launcher_path = base / LAUNCHER_NAME
    _refuse_foreign_manifest(target, extension_id)
    was_present, previous = _query_registry()
    previous_manifest = target.read_text(encoding="utf-8-sig") if target.is_file() else None
    previous_launcher = launcher_path.read_bytes() if launcher_path.is_file() else None
    generated = False
    try:
        launcher, generated = _launcher(Path(host_script), base)
        manifest = {
            "name": HOST_ID,
            "description": "PatMail desktop update bridge",
            "path": str(launcher),
            "type": "stdio",
            "allowed_origins": [f"chrome-extension://{extension_id}/"],
        }
        target.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        import winreg

        key_path = _key_path()
        with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, key_path, 0, winreg.KEY_SET_VALUE) as key:
            winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(target))
    except Exception:
        _restore_file(target, previous_manifest)
        if generated:
            _restore_file(launcher_path, previous_launcher)
        _restore_registry(was_present, previous)
        raise
    return target


def unregister(extension_id: str) -> None:
    """Remove the user-level registration (idempotent, ownership-checked).

    A registration whose manifest does not name this extension is left
    untouched — cleanup never clobbers someone else's host entry.
    """
    import winreg

    _validate_extension_id(extension_id)
    base = _base_dir()
    manifest = base / "manifest.json"
    present, registered = _query_registry()
    if present and (
        not registered or Path(registered).resolve() != manifest.resolve() or not manifest.is_file()
    ):
        raise ValueError("native host registration cannot be attributed to this manager")
    if manifest.is_file():
        raw = json.loads(manifest.read_text(encoding="utf-8-sig"))
        origins = raw.get("allowed_origins") if isinstance(raw, dict) else None
        if origins != [f"chrome-extension://{extension_id}/"]:
            raise ValueError("native host manifest belongs to another extension; refusing to remove")
    key_path = _key_path()
    try:
        with winreg.OpenKeyEx(winreg.HKEY_CURRENT_USER, key_path, 0, winreg.KEY_SET_VALUE) as key:
            winreg.DeleteValue(key, "")
        winreg.DeleteKey(winreg.HKEY_CURRENT_USER, key_path)
    except FileNotFoundError:
        pass
    if manifest.is_file():
        manifest.unlink()
    (base / LAUNCHER_NAME).unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("extension_id")
    parser.add_argument("--host", type=Path, required=True)
    args = parser.parse_args()
    print(register(args.extension_id, args.host))
