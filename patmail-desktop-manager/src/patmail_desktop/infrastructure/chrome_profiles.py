"""Chrome profile identification.

Only display metadata is read: the `profile` section of Chrome's `Local State`
(profile directory names and their display names). Passwords, cookies, history
and every other browsing datum stay untouched — this module deliberately opens
no per-profile data file.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from patmail_desktop.domain.errors import ErrorCode, LifecycleError

MAX_LOCAL_STATE = 64 * 1024 * 1024


@dataclass(frozen=True)
class ChromeProfile:
    directory_name: str
    path: Path
    display_name: str
    last_used: str
    is_default: bool

    def describe(self) -> dict[str, Any]:
        return {
            "directoryName": self.directory_name,
            "path": str(self.path),
            "displayName": self.display_name,
            "lastUsed": self.last_used,
            "isDefault": self.is_default,
        }


def _local_state(user_data_dir: Path) -> dict[str, Any]:
    state_path = user_data_dir / "Local State"
    if not state_path.is_file():
        raise LifecycleError(ErrorCode.PROFILE_NOT_FOUND, f"missing {state_path}")
    if state_path.stat().st_size > MAX_LOCAL_STATE:
        raise LifecycleError(ErrorCode.PROFILE_NOT_FOUND, "Local State is unexpectedly large")
    try:
        raw = json.loads(state_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as error:
        raise LifecycleError(ErrorCode.PROFILE_NOT_FOUND, f"unreadable Local State: {error}") from error
    if not isinstance(raw, dict):
        raise LifecycleError(ErrorCode.PROFILE_NOT_FOUND, "Local State is not an object")
    return raw


def discover_profiles(user_data_dir: Path) -> list[ChromeProfile]:
    """List usable profiles of one user data directory, default first."""
    state = _local_state(user_data_dir)
    section = state.get("profile")
    if not isinstance(section, dict):
        raise LifecycleError(ErrorCode.PROFILE_NOT_FOUND, "Local State has no profile section")
    cache = section.get("info_cache")
    last_used = section.get("last_used")
    profiles: list[ChromeProfile] = []
    entries = cache.items() if isinstance(cache, dict) else []
    for name, meta in entries:
        if not isinstance(name, str) or not _valid_directory(name):
            continue
        path = user_data_dir / name
        if not path.is_dir():
            continue
        display = meta.get("name") if isinstance(meta, dict) else None
        profiles.append(
            ChromeProfile(
                directory_name=name,
                path=path,
                display_name=display if isinstance(display, str) and display.strip() else name,
                last_used=str(last_used) if isinstance(last_used, str) else "",
                is_default=name == "Default",
            )
        )
    if not profiles:
        raise LifecycleError(ErrorCode.PROFILE_NOT_FOUND, f"no usable profile under {user_data_dir}")
    profiles.sort(
        key=lambda item: (not item.is_default, item.directory_name != "Default", item.directory_name)
    )
    return profiles


def select_profile(user_data_dir: Path, directory_name: str | None = None) -> ChromeProfile:
    """Resolve a profile; a single candidate is chosen automatically."""
    profiles = discover_profiles(user_data_dir)
    if directory_name is None:
        if len(profiles) == 1:
            return profiles[0]
        raise LifecycleError(
            ErrorCode.PROFILE_AMBIGUOUS,
            "candidates: " + ", ".join(f"{p.directory_name}({p.display_name})" for p in profiles),
        )
    if not _valid_directory(directory_name):
        raise LifecycleError(ErrorCode.PROFILE_NOT_FOUND, f"invalid profile directory {directory_name!r}")
    for profile in profiles:
        if profile.directory_name == directory_name:
            return profile
    raise LifecycleError(ErrorCode.PROFILE_NOT_FOUND, f"unknown profile {directory_name!r}")


def _valid_directory(name: str) -> bool:
    return (
        bool(name) and name not in {".", ".."} and "/" not in name and "\\" not in name and "\x00" not in name
    )
