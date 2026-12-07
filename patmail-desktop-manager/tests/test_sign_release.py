import json
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from patmail_desktop.infrastructure.security import verify_manifest
from scripts.sign_release import pack, sign


def test_release_tool_output_verifies_in_client(tmp_path: Path) -> None:
    extension = tmp_path / "extension"
    extension.mkdir()
    (extension / "manifest.json").write_text(
        '{"name":"PatMail","manifest_version":3,"version":"1.2.3"}', encoding="utf-8"
    )
    package, manifest, signature, pkey = (
        tmp_path / name
        for name in (
            "patmail-extension-v1.2.3.zip",
            "update-manifest.json",
            "update-manifest.sig",
            "test-key.pem",
        )
    )
    key = Ed25519PrivateKey.generate()
    pkey.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )
    )
    manifest.write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "productId": "patmail-extension",
                "version": "1.2.3",
                "manifestVersion": "1.2.3",
                "channel": "stable",
                "publishedAt": "2026-12-07T00:00:00Z",
                "minDesktopVersion": "0.1.0",
                "minBackendVersion": "0.0.0",
                "minBrowserVersion": "114",
                "packageName": package.name,
                "keyId": "testing",
                "rolloutPercentage": 100,
                "releaseNotes": "release",
                "migrationRequirements": [],
            }
        ),
        encoding="utf-8",
    )
    pack(extension, package)
    sign(package, manifest, signature, pkey)
    assert (
        verify_manifest(
            manifest.read_bytes(), signature.read_bytes(), {"testing": key.public_key()}
        ).manifest.version
        == "1.2.3"
    )
    assert (tmp_path / "checksums.sha256").read_text().count("\n") == 3
