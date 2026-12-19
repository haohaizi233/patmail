"""Read-back of what Chrome actually installed for one profile.

Verification after "Load unpacked" must come from the browser itself, not from
a dialog closing. This module reads only the ``extensions`` subtree of the
profile's ``Secure Preferences`` / ``Preferences`` (extension id, path, state,
manifest name/version, pin list) — no passwords, cookies or history are touched
and nothing is ever written back to Chrome's files.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

MAX_PREFERENCES = 64 * 1024 * 1024
MAX_MANIFEST = 1024 * 1024
PIN_SOURCES = (
    ("extensions", "pinned_extensions"),
    ("extensions", "toolbar", "pinned_extensions"),
    ("browser", "pinned_extensions"),
)


@dataclass(frozen=True)
class ExtensionSnapshot:
    """Identity + runtime facts about one extension inside one profile."""

    extension_id: str
    name: str
    version: str
    enabled: bool
    pinned: bool
    path: str = ""

    def describe(self) -> dict[str, Any]:
        return {
            "extensionId": self.extension_id,
            "name": self.name,
            "version": self.version,
            "enabled": self.enabled,
            "pinned": self.pinned,
            "path": self.path,
        }


@dataclass(frozen=True)
class InstalledExtension:
    extension_id: str
    name: str
    version: str
    path: str
    state: int  # 1 = enabled, 0 = disabled (Chrome's internal value)
    location: str
    pinned: bool

    @property
    def enabled(self) -> bool:
        return self.state == 1

    def describe(self) -> dict[str, Any]:
        return {
            "extensionId": self.extension_id,
            "name": self.name,
            "version": self.version,
            "path": self.path,
            "enabled": self.enabled,
            "pinned": self.pinned,
            "location": self.location,
        }


class ProfileStateUnavailable(RuntimeError):
    """A profile read failed; this is not evidence of absence."""


def _load_json(path: Path, *, strict: bool = False) -> dict[str, Any]:
    try:
        if path.stat().st_size > MAX_PREFERENCES:
            if strict:
                raise ProfileStateUnavailable(f"Profile file too large: {path.name}")
            return {}
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(raw, dict) and strict:
            raise ProfileStateUnavailable(f"Invalid profile file: {path.name}")
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as error:
        if strict:
            raise ProfileStateUnavailable(f"Cannot read profile file: {path.name}") from error
        return {}
    return raw if isinstance(raw, dict) else {}


def _pinned_ids(document: dict[str, Any]) -> set[str]:
    pinned: set[str] = set()
    for route in PIN_SOURCES:
        node: Any = document
        for part in route:
            node = node.get(part) if isinstance(node, dict) else None
            if node is None:
                break
        if isinstance(node, list):
            pinned.update(str(item) for item in node if isinstance(item, str))
    return pinned


def _manifest_from_disk(profile_dir: Path, path_str: str) -> dict[str, Any]:
    """Chrome ≥ 127 records omit the embedded manifest for unpacked loads;
    the name/version live in the extension's own manifest.json on disk."""
    if not path_str:
        return {}
    root = Path(path_str)
    if not root.is_absolute():
        root = profile_dir / "Extensions" / root
    entry = root / "manifest.json"
    try:
        if not entry.is_file() or entry.stat().st_size > MAX_MANIFEST:
            return {}
        raw = json.loads(entry.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


def _record_state(entry: dict[str, Any]) -> int:
    """1 = enabled, 0 = disabled. Older records carry `state`; Chrome ≥ 127
    omits it and only lists `disable_reasons` (empty = enabled)."""
    state = entry.get("state")
    if isinstance(state, int):
        return state
    reasons = entry.get("disable_reasons")
    if isinstance(reasons, list) and reasons:
        return 0
    return 1


def installed_extensions(profile_dir: Path, *, strict: bool = False) -> dict[str, InstalledExtension]:
    """Every extension Chrome has recorded for this profile (read-only)."""
    documents = [
        _load_json(profile_dir / "Secure Preferences", strict=strict),
        _load_json(profile_dir / "Preferences", strict=strict),
    ]
    if strict and not any(documents):
        raise ProfileStateUnavailable("No readable Chrome profile state")
    pinned: set[str] = set()
    for document in documents:
        pinned |= _pinned_ids(document)

    result: dict[str, InstalledExtension] = {}
    for document in documents:
        extensions = document.get("extensions")
        settings = extensions.get("settings") if isinstance(extensions, dict) else None
        if strict and (
            (extensions is not None and not isinstance(extensions, dict))
            or (settings is not None and not isinstance(settings, dict))
        ):
            raise ProfileStateUnavailable("Invalid extension settings")
        if not isinstance(settings, dict):
            continue
        for extension_id, entry in settings.items():
            if strict and not isinstance(entry, dict):
                raise ProfileStateUnavailable("Invalid extension record")
            if not isinstance(entry, dict) or extension_id in result:
                continue
            manifest = entry.get("manifest")
            manifest = manifest if isinstance(manifest, dict) else {}
            path = entry.get("path")
            path_str = path if isinstance(path, str) else ""
            name = str(manifest.get("name") or entry.get("name") or "")
            version = str(manifest.get("version") or entry.get("version") or "")
            if not name or not version:
                on_disk = _manifest_from_disk(profile_dir, path_str)
                name = name or str(on_disk.get("name") or "")
                version = version or str(on_disk.get("version") or "")
            location = entry.get("location")
            result[extension_id] = InstalledExtension(
                extension_id=extension_id,
                name=name,
                version=version,
                path=path_str,
                state=_record_state(entry),
                location=str(location) if isinstance(location, (int, str)) else "",
                pinned=extension_id in pinned,
            )
    return result


def find_managed(profile_dir: Path, extension_id: str, *, strict: bool = False) -> InstalledExtension | None:
    return installed_extensions(profile_dir, strict=strict).get(extension_id)
