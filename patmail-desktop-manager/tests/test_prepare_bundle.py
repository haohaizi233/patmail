import base64
import json
from pathlib import Path
from zipfile import ZipFile

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from patmail_desktop.infrastructure.security import digest_file, verify_manifest
from scripts.prepare_bundle import make_bundle, signing_key


def test_bundle_contains_only_signed_release_and_public_key(tmp_path: Path):
    source = tmp_path / "dist"
    source.mkdir()
    (source / "manifest.json").write_text(
        json.dumps(
            {
                "manifest_version": 3,
                "name": "PatMail",
                "version": "2.0.0",
                "minimum_chrome_version": "114",
                "permissions": ["nativeMessaging"],
            }
        )
    )
    (source / "background.js").write_text("// fixture")
    dest = tmp_path / "bundle"
    key = Ed25519PrivateKey.generate()
    make_bundle(source, dest, key, "test")
    assert {p.name for p in dest.iterdir()} == {
        "patmail-extension-v2.0.0.zip",
        "update-manifest.json",
        "update-manifest.sig",
        "trusted_keys.json",
    }
    public = Ed25519PublicKey.from_public_bytes(
        base64.b64decode(json.loads((dest / "trusted_keys.json").read_text())["test"])
    )
    model = verify_manifest(
        (dest / "update-manifest.json").read_bytes(),
        (dest / "update-manifest.sig").read_bytes(),
        {"test": public},
    ).manifest
    assert digest_file(dest / model.packageName) == model.sha256
    with ZipFile(dest / model.packageName) as archive:
        assert set(archive.namelist()) == {"manifest.json", "background.js"}


def test_production_refuses_missing_signing_key(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("PATMAIL_OTA_ED25519_PEM", raising=False)
    monkeypatch.delenv("PATMAIL_OTA_PRIVATE_KEY_FILE", raising=False)
    with pytest.raises(ValueError, match="Organization signing key required"):
        signing_key(False, tmp_path / "dev.pem")
    assert not (tmp_path / "dev.pem").exists()
