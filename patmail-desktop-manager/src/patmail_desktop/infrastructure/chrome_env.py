"""Browser Discovery Service: locate and describe Chrome installations.

Detection combines the Windows registry (App Paths, uninstall records, product
beacon), standard install directories and the running process list. Nothing
here reads browsing data (passwords, cookies, history) — only install metadata
required to target the right browser and profile.
"""

from __future__ import annotations

import os
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from patmail_desktop.domain.errors import ErrorCode, LifecycleError
from patmail_desktop.domain.requirements import browser_version_supported

_REGISTRY_VIEWS = (0x0100, 0x0200)  # KEY_WOW64_64KEY / KEY_WOW64_32KEY
_INSTALL_KEYS = (
    r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe",
    r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Google Chrome",
)
_BEACON_KEY = r"SOFTWARE\Google\Chrome\BLBeacon"
_POLICY_KEY = r"SOFTWARE\Policies\Google\Chrome"

ChannelSpec = tuple[str, str, str]  # (registry display name, channel id, user-data folder)
CHANNELS: tuple[ChannelSpec, ...] = (
    ("Google Chrome", "stable", "Google\\Chrome"),
    ("Chrome Beta", "beta", "Google\\Chrome Beta"),
    ("Chrome Dev", "dev", "Google\\Chrome Dev"),
    ("Chrome SxS", "canary", "Google\\Chrome SxS"),
)


@dataclass(frozen=True)
class ChromePolicy:
    """Enterprise policy facts that gate installation (never bypassed)."""

    managed: bool = False
    developer_mode_allowed: bool = True
    extension_install_blocked: bool = False
    forcelist: tuple[str, ...] = ()
    settings_digest: str = ""
    raw: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class ChromeInstallation:
    exe_path: Path
    version: str
    arch: str
    channel: str
    user_data_dir: Path
    policy: ChromePolicy
    running: bool
    source: str

    @property
    def supported(self) -> bool:
        return browser_version_supported(self.version)

    def describe(self) -> dict[str, Any]:
        return {
            "exePath": str(self.exe_path),
            "version": self.version,
            "arch": self.arch,
            "channel": self.channel,
            "userDataDir": str(self.user_data_dir),
            "managed": self.policy.managed,
            "developerModeAllowed": self.policy.developer_mode_allowed,
            "extensionInstallBlocked": self.policy.extension_install_blocked,
            "running": self.running,
            "source": self.source,
            "supported": self.supported,
        }


RegistryReader = Callable[[str, str], Any]
ProcessProbe = Callable[[], Iterable[str]]


def _registry_probe(roots: Iterable[int]) -> Callable[[str, str], list[tuple[int, Any]]]:
    """Return every value found across HKCU/HKLM and both registry views."""

    def probe(key_path: str, value_name: str) -> list[tuple[int, Any]]:
        import winreg

        found: list[tuple[int, Any]] = []
        for root in roots:
            for view in _REGISTRY_VIEWS:
                try:
                    with winreg.OpenKey(root, key_path, 0, winreg.KEY_READ | view) as key:
                        value, _ = winreg.QueryValueEx(key, value_name)
                except OSError:
                    continue
                found.append((root, value))
        return found

    return probe


def _default_processes() -> list[str]:
    """Enumerate running image names through the Toolhelp snapshot (no shell)."""
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    class PROCESSENTRY32(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", ctypes.c_long),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", ctypes.c_char * 260),
        ]

    snapshot = kernel32.CreateToolhelp32Snapshot(0x00000002, 0)  # TH32CS_SNAPPROCESS
    if snapshot == -1:
        return []
    names: list[str] = []
    try:
        entry = PROCESSENTRY32()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32)
        if kernel32.Process32First(snapshot, ctypes.byref(entry)):
            while True:
                names.append(entry.szExeFile.decode("utf-8", "replace"))
                if not kernel32.Process32Next(snapshot, ctypes.byref(entry)):
                    break
    finally:
        kernel32.CloseHandle(snapshot)
    return names


def _file_version(path: Path) -> str:
    try:
        import win32api

        info = win32api.GetFileVersionInfo(str(path), "\\")
        high, low = info["FileVersionMS"], info["FileVersionLS"]
        return f"{high >> 16}.{high & 0xFFFF}.{low >> 16}.{low & 0xFFFF}"
    except Exception:
        return ""


def _arch_of(path: Path) -> str:
    name = path.as_posix().lower()
    if "(x86)" in name or "\\x86\\" in name:
        return "x86"
    return "x64"


def _policy(probe: Callable[[str, str], list[tuple[int, Any]]]) -> ChromePolicy:
    raw: dict[str, str] = {}
    managed = False
    developer_mode_allowed = True
    extension_install_blocked = False
    for value_name in (
        "DeveloperToolsAvailability",
        "ExtensionInstallBlocklist",
        "ExtensionInstallForcelist",
        "ExtensionSettings",
        "ExtensionInstallAllowlist",
    ):
        for _root, value in probe(_POLICY_KEY, value_name):
            managed = True
            if isinstance(value, str):
                text = value
            elif isinstance(value, (list, tuple)):
                text = ";".join(str(item) for item in value)
            else:
                text = str(value)
            raw[value_name] = text[:2000]
            if value_name == "DeveloperToolsAvailability":
                # 0 = allowed everywhere, 1 = allowed for extensions, 2 = disallowed.
                developer_mode_allowed = str(value) != "2"
            if value_name == "ExtensionInstallBlocklist" and any(
                item.strip() == "*" for item in text.split(";") if item.strip()
            ):
                extension_install_blocked = True
    forcelist = tuple(part for part in raw.get("ExtensionInstallForcelist", "").split(";") if part.strip())
    return ChromePolicy(
        managed=managed,
        developer_mode_allowed=developer_mode_allowed,
        extension_install_blocked=extension_install_blocked,
        forcelist=forcelist,
        raw=raw,
    )


def discover_installations(
    *,
    registry_probe: Callable[[str, str], list[tuple[int, Any]]] | None = None,
    process_probe: ProcessProbe | None = None,
    environ: dict[str, str] | None = None,
) -> list[ChromeInstallation]:
    """Find every Chrome family installation visible to the current user."""
    env = environ if environ is not None else dict(os.environ)
    probe = registry_probe or _registry_probe((0x8001, 0x8002))  # HKCU / HKLM
    running = {name.lower() for name in (process_probe or _default_processes)()}
    policy = _policy(probe)
    installations: dict[str, ChromeInstallation] = {}

    def add(path: Path, channel: str, data_dir: Path, source: str) -> None:
        try:
            resolved = path if path.is_absolute() else Path(str(path))
            if not resolved.is_file() or resolved.suffix.lower() != ".exe":
                return
        except OSError:
            return
        version = ""
        for _root, value in probe(_BEACON_KEY, "version"):
            version = version or str(value)
        version = version or _file_version(resolved)
        key = resolved.as_posix().casefold()
        if key in installations:
            return
        installations[key] = ChromeInstallation(
            exe_path=resolved,
            version=version,
            arch=_arch_of(resolved),
            channel=channel,
            user_data_dir=data_dir,
            policy=policy,
            running=channel == "stable" and "chrome.exe" in running,
            source=source,
        )

    for spec_key in _INSTALL_KEYS:
        for value_name in ("", "DisplayIcon", "InstallLocation"):
            for _root, value in probe(spec_key, value_name):
                text = str(value).split(",")[0].strip().strip('"')
                if not text.lower().endswith("chrome.exe"):
                    candidate = Path(text) / "chrome.exe"
                else:
                    candidate = Path(text)
                for channel, channel_id, data_folder in CHANNELS:
                    folder = data_folder.split("\\")[-1]
                    if folder.lower() in candidate.as_posix().lower() or channel_id == "stable":
                        data_dir = Path(env.get("LOCALAPPDATA", "")) / data_folder / "User Data"
                        add(candidate, channel_id, data_dir, "registry")
                        break

    program_files = [env.get("PROGRAMFILES", ""), env.get("PROGRAMFILES(X86)", "")]
    local_appdata = env.get("LOCALAPPDATA", "")
    for channel, channel_id, data_folder in CHANNELS:
        for base in (*program_files, local_appdata):
            if not base:
                continue
            add(
                Path(base) / "Google" / data_folder.split("\\")[-1] / "Application" / "chrome.exe",
                channel_id,
                Path(local_appdata) / data_folder / "User Data" if local_appdata else Path("User Data"),
                "standard-directory",
            )

    order = {channel: index for index, (_n, channel, _d) in enumerate(CHANNELS)}
    found = sorted(installations.values(), key=lambda item: (order.get(item.channel, 9), item.arch != "x64"))
    return found


def discover_browser(
    *,
    registry_probe: Callable[[str, str], list[tuple[int, Any]]] | None = None,
    process_probe: ProcessProbe | None = None,
    environ: dict[str, str] | None = None,
) -> ChromeInstallation:
    """Return the preferred supported installation or raise a typed failure."""
    candidates = discover_installations(
        registry_probe=registry_probe, process_probe=process_probe, environ=environ
    )
    if not candidates:
        raise LifecycleError(ErrorCode.BROWSER_NOT_FOUND, "no Chrome installation found")
    supported = [item for item in candidates if item.supported]
    if not supported:
        versions = ", ".join(item.version or "unknown" for item in candidates)
        raise LifecycleError(ErrorCode.BROWSER_VERSION_UNSUPPORTED, f"installed Chrome versions: {versions}")
    chosen = supported[0]
    if chosen.policy.extension_install_blocked or not chosen.policy.developer_mode_allowed:
        raise LifecycleError(
            ErrorCode.BROWSER_POLICY_RESTRICTED,
            f"policy values: {chosen.policy.raw}",
        )
    return chosen


def check_browser_policy(installation: ChromeInstallation) -> None:
    """Raise when enterprise policy forbids the developer-mode install path."""
    if installation.policy.extension_install_blocked:
        raise LifecycleError(
            ErrorCode.BROWSER_POLICY_RESTRICTED,
            f"ExtensionInstallBlocklist blocks extension installs: {installation.policy.raw}",
        )
    if not installation.policy.developer_mode_allowed:
        raise LifecycleError(
            ErrorCode.BROWSER_POLICY_RESTRICTED,
            f"DeveloperToolsAvailability forbids developer mode: {installation.policy.raw}",
        )
