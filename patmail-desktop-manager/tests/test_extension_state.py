import json

import pytest

from patmail_desktop.infrastructure.extension_state import (
    ProfileStateUnavailable,
    find_managed,
    installed_extensions,
)

SETTINGS = {
    "extensions": {
        "settings": {
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": {
                "path": "C:\\Users\\staff\\AppData\\Local\\Patmail\\extension\\current",
                "state": 1,
                "location": 4,
                "manifest": {"name": "PatMail", "version": "2.0.0"},
            },
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb": {
                "path": "C:\\other",
                "state": 0,
                "location": 4,
                "manifest": {"name": "Other", "version": "1.0.0"},
            },
        },
        "pinned_extensions": ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
    }
}


def test_reads_only_the_extension_subtree(tmp_path):
    (tmp_path / "Secure Preferences").write_text(json.dumps(SETTINGS), encoding="utf-8")
    found = installed_extensions(tmp_path)
    assert set(found) == {
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    }
    managed = find_managed(tmp_path, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    assert managed is not None
    assert managed.enabled is True
    assert managed.pinned is True
    assert managed.version == "2.0.0"
    assert managed.describe()["extensionId"] == "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"


def test_disabled_unpinned_extension_is_reported_honestly(tmp_path):
    (tmp_path / "Secure Preferences").write_text(json.dumps(SETTINGS), encoding="utf-8")
    other = find_managed(tmp_path, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
    assert other is not None
    assert other.enabled is False
    assert other.pinned is False


def test_missing_or_corrupt_profile_files_yield_nothing(tmp_path):
    assert installed_extensions(tmp_path) == {}
    (tmp_path / "Secure Preferences").write_text("{not json", encoding="utf-8")
    assert installed_extensions(tmp_path) == {}
    assert find_managed(tmp_path, "a" * 32) is None


def test_strict_profile_read_does_not_confuse_corruption_with_absence(tmp_path):
    (tmp_path / "Preferences").write_text(json.dumps(SETTINGS), encoding="utf-8")
    (tmp_path / "Secure Preferences").write_text("{not json", encoding="utf-8")
    with pytest.raises(ProfileStateUnavailable):
        find_managed(tmp_path, "a" * 32, strict=True)


def test_strict_profile_read_can_prove_absence_from_readable_preferences(tmp_path):
    (tmp_path / "Preferences").write_text(json.dumps(SETTINGS), encoding="utf-8")
    assert find_managed(tmp_path, "c" * 32, strict=True) is None


def test_chrome156_style_records_without_manifest_or_state(tmp_path):
    """Unpacked records since Chrome ~127 omit the embedded manifest and the
    `state` key: name/version come from the extension's manifest.json and the
    enabled state from `disable_reasons`."""
    ext_dir = tmp_path / "extension-fixture"
    ext_dir.mkdir()
    (ext_dir / "manifest.json").write_text(
        json.dumps({"manifest_version": 3, "name": "PatMail Probe Fixture", "version": "0.0.1"}),
        encoding="utf-8",
    )
    settings = {
        "extensions": {
            "settings": {
                "c" * 32: {"path": str(ext_dir), "location": 4, "disable_reasons": []},
                "d" * 32: {"path": str(ext_dir), "location": 4, "disable_reasons": [11]},
            }
        }
    }
    (tmp_path / "Secure Preferences").write_text(json.dumps(settings), encoding="utf-8")
    enabled = find_managed(tmp_path, "c" * 32)
    assert enabled is not None
    assert enabled.name == "PatMail Probe Fixture"
    assert enabled.version == "0.0.1"
    assert enabled.enabled is True
    disabled = find_managed(tmp_path, "d" * 32)
    assert disabled is not None
    assert disabled.enabled is False
    assert disabled.name == "PatMail Probe Fixture"
