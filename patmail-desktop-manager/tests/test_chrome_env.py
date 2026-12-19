import pytest

from patmail_desktop.domain.errors import ErrorCode, LifecycleError
from patmail_desktop.infrastructure.chrome_env import (
    check_browser_policy,
    discover_browser,
    discover_installations,
)

ENV = {
    "PROGRAMFILES": "C:\\Program Files",
    "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
    "LOCALAPPDATA": "C:\\Users\\staff\\AppData\\Local",
}


def registry(entries):
    """Registry probe double: {(key, value): [(root, value), ...]}."""

    def probe(key_path: str, value_name: str):
        return list(entries.get((key_path, value_name), []))

    return probe


def fake_filesystem(monkeypatch, present):
    monkeypatch.setattr(
        "pathlib.Path.is_file", lambda self: self.as_posix().casefold() in present, raising=True
    )


CHROME_EXE = "C:/Program Files/Google/Chrome/Application/chrome.exe".casefold()


def test_discovers_stable_chrome_from_install_record(monkeypatch):
    monkeypatch.setattr(
        "pathlib.Path.is_file", lambda self: self.as_posix().casefold() == CHROME_EXE, raising=True
    )
    probe = registry(
        {
            (r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Google Chrome", "DisplayIcon"): [
                (0x8002, "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe,0")
            ],
            (r"SOFTWARE\Google\Chrome\BLBeacon", "version"): [(0x8001, "131.0.6778.86")],
        }
    )
    found = discover_installations(registry_probe=probe, process_probe=lambda: ["chrome.exe"], environ=ENV)
    assert found and found[0].channel == "stable"
    assert found[0].version == "131.0.6778.86"
    assert found[0].arch == "x64"
    assert found[0].running is True
    assert found[0].user_data_dir.as_posix().endswith("AppData/Local/Google/Chrome/User Data")
    assert found[0].supported is True


def test_raises_typed_error_when_no_browser(monkeypatch):
    monkeypatch.setattr("pathlib.Path.is_file", lambda self: False, raising=True)
    with pytest.raises(LifecycleError) as error:
        discover_browser(registry_probe=registry({}), process_probe=lambda: [], environ=ENV)
    assert error.value.code is ErrorCode.BROWSER_NOT_FOUND
    assert error.value.info.retryable is False


def test_old_chrome_is_reported_as_unsupported(monkeypatch):
    monkeypatch.setattr(
        "pathlib.Path.is_file", lambda self: self.as_posix().casefold() == CHROME_EXE, raising=True
    )
    probe = registry(
        {
            (r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Google Chrome", "DisplayIcon"): [
                (0x8002, "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")
            ],
            (r"SOFTWARE\Google\Chrome\BLBeacon", "version"): [(0x8001, "108.0.5359.125")],
        }
    )
    with pytest.raises(LifecycleError) as error:
        discover_browser(registry_probe=probe, process_probe=lambda: [], environ=ENV)
    assert error.value.code is ErrorCode.BROWSER_VERSION_UNSUPPORTED
    assert "108" in error.value.diagnostics


def test_enterprise_policy_restricting_developer_mode_blocks_install(monkeypatch):
    monkeypatch.setattr(
        "pathlib.Path.is_file", lambda self: self.as_posix().casefold() == CHROME_EXE, raising=True
    )
    probe = registry(
        {
            (r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Google Chrome", "DisplayIcon"): [
                (0x8002, "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")
            ],
            (r"SOFTWARE\Google\Chrome\BLBeacon", "version"): [(0x8001, "131.0.6778.86")],
            (r"SOFTWARE\Policies\Google\Chrome", "DeveloperToolsAvailability"): [(0x8002, 2)],
        }
    )
    with pytest.raises(LifecycleError) as error:
        discover_browser(registry_probe=probe, process_probe=lambda: [], environ=ENV)
    assert error.value.code is ErrorCode.BROWSER_POLICY_RESTRICTED
    assert error.value.info.user_message.startswith("企业策略")


def test_blocklist_star_is_never_bypassed(monkeypatch):
    monkeypatch.setattr(
        "pathlib.Path.is_file", lambda self: self.as_posix().casefold() == CHROME_EXE, raising=True
    )
    probe = registry(
        {
            (r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Google Chrome", "DisplayIcon"): [
                (0x8002, "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")
            ],
            (r"SOFTWARE\Google\Chrome\BLBeacon", "version"): [(0x8001, "131.0.6778.86")],
            (r"SOFTWARE\Policies\Google\Chrome", "ExtensionInstallBlocklist"): [(0x8002, "*")],
        }
    )
    installations = discover_installations(registry_probe=probe, process_probe=lambda: [], environ=ENV)
    with pytest.raises(LifecycleError) as error:
        check_browser_policy(installations[0])
    assert error.value.code is ErrorCode.BROWSER_POLICY_RESTRICTED
    assert error.value.info.user_message == "企业策略限制了扩展安装，本工具不会绕过该限制。"


def test_user_level_chrome_without_policies_is_allowed(monkeypatch):
    monkeypatch.setattr(
        "pathlib.Path.is_file", lambda self: self.as_posix().casefold() == CHROME_EXE, raising=True
    )
    probe = registry(
        {
            (r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Google Chrome", "DisplayIcon"): [
                (0x8002, "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")
            ],
            (r"SOFTWARE\Google\Chrome\BLBeacon", "version"): [(0x8001, "131.0.6778.86")],
        }
    )
    installation = discover_browser(registry_probe=probe, process_probe=lambda: [], environ=ENV)
    assert installation.policy.managed is False
    assert installation.policy.developer_mode_allowed is True
    check_browser_policy(installation)
