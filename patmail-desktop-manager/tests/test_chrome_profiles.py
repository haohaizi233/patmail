import json

import pytest

from patmail_desktop.domain.errors import ErrorCode, LifecycleError
from patmail_desktop.infrastructure.chrome_profiles import discover_profiles, select_profile


def write_state(user_data, profiles, last_used="Default"):
    section = {
        "info_cache": {
            name: {"name": display, "gaia_name": "employee@example.com"} for name, display in profiles
        },
        "last_used": last_used,
    }
    (user_data / "Local State").write_text(
        json.dumps({"profile": section, "browser": {"last_redirect_origin": ""}}), encoding="utf-8"
    )
    for name, _display in profiles:
        (user_data / name).mkdir(parents=True)


def test_lists_profiles_with_display_names_only(tmp_path):
    write_state(tmp_path, [("Profile 2", "研发"), ("Default", "工作")])
    profiles = discover_profiles(tmp_path)
    assert [p.directory_name for p in profiles] == ["Default", "Profile 2"]
    assert profiles[1].display_name == "研发"
    described = profiles[1].describe()
    assert set(described) == {"directoryName", "path", "displayName", "lastUsed", "isDefault"}


def test_single_profile_is_selected_automatically(tmp_path):
    write_state(tmp_path, [("Default", "工作")])
    profile = select_profile(tmp_path, None)
    assert profile.directory_name == "Default"


def test_ambiguous_profiles_require_explicit_choice(tmp_path):
    write_state(tmp_path, [("Default", "工作"), ("Profile 1", "私人")])
    with pytest.raises(LifecycleError) as error:
        select_profile(tmp_path, None)
    assert error.value.code is ErrorCode.PROFILE_AMBIGUOUS
    assert error.value.info.next_step.startswith("在下方列表中选择")
    assert select_profile(tmp_path, "Profile 1").display_name == "私人"


def test_unknown_profile_is_rejected(tmp_path):
    write_state(tmp_path, [("Default", "工作")])
    with pytest.raises(LifecycleError) as error:
        select_profile(tmp_path, "Profile 9")
    assert error.value.code is ErrorCode.PROFILE_NOT_FOUND


def test_missing_local_state_is_typed_failure(tmp_path):
    with pytest.raises(LifecycleError) as error:
        discover_profiles(tmp_path)
    assert error.value.code is ErrorCode.PROFILE_NOT_FOUND
