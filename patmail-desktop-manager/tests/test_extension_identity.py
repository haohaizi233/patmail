import base64
import hashlib
import json

import pytest

from patmail_desktop.domain.errors import ErrorCode, LifecycleError
from patmail_desktop.infrastructure.extension_identity import (
    assert_identity,
    chromium_id,
    extension_id_from_key,
    extension_id_from_path,
    identify,
)


def test_derived_ids_use_chromium_a_p_mapping():
    digest = hashlib.sha256(b"example").digest()
    expected = "".join(
        chr(ord("a") + nibble)
        for byte in digest[:16]
        for nibble in ((byte >> 4) & 0x0F, byte & 0x0F)
    )
    assert chromium_id(b"example") == expected
    assert len(chromium_id(b"example")) == 32
    assert set(chromium_id(b"example")) <= set("abcdefghijklmnop")


def test_golden_vector_matches_real_chrome_install_record():
    """Observed from a real Chrome 156 "Load unpacked" install: Chrome hashes
    the normalized native path as UTF-16 code units (high nibble first)."""
    recorded_path = (
        "C:\\Users\\Administrator\\AppData\\Local\\Temp"
        "\\patmail-dialogrt-419h8hgb\\extension-fixture"
    )
    assert chromium_id(recorded_path.encode("utf-16-le")) == "llaeplehkmmjfhmnponfeagljfobelhp"


def test_path_derived_id_is_stable_for_the_same_directory(tmp_path):
    target = tmp_path / "current"
    target.mkdir()
    first = extension_id_from_path(target)
    assert first == extension_id_from_path(target)
    assert extension_id_from_path(tmp_path / "other") != first


def test_manifest_key_derivation_wins_over_path(tmp_path):
    der = bytes(range(64))
    (tmp_path / "manifest.json").write_text(
        json.dumps(
            {
                "manifest_version": 3,
                "name": "PatMail",
                "version": "2.0.0",
                "key": base64.b64encode(der).decode(),
            }
        ),
        encoding="utf-8",
    )
    identity = identify(tmp_path)
    assert identity.source == "manifest-key"
    assert identity.extension_id == extension_id_from_key(base64.b64encode(der).decode())


def test_without_key_the_install_path_defines_identity(tmp_path):
    (tmp_path / "manifest.json").write_text(
        json.dumps({"manifest_version": 3, "name": "PatMail", "version": "2.0.0"}), encoding="utf-8"
    )
    identity = identify(tmp_path)
    assert identity.source == "install-path"
    assert identity.extension_id == extension_id_from_path(tmp_path)


def test_unexpected_identity_is_refused(tmp_path):
    (tmp_path / "manifest.json").write_text(
        json.dumps({"manifest_version": 3, "name": "PatMail", "version": "2.0.0"}), encoding="utf-8"
    )
    with pytest.raises(LifecycleError) as error:
        assert_identity(tmp_path, "b" * 32)
    assert error.value.code is ErrorCode.EXTENSION_ID_MISMATCH
    assert assert_identity(tmp_path, extension_id_from_path(tmp_path)).manifest_version == "2.0.0"


def test_invalid_manifest_key_is_rejected():
    with pytest.raises(LifecycleError) as error:
        extension_id_from_key("!!!not-base64!!!")
    assert error.value.code is ErrorCode.EXTENSION_ID_MISMATCH
