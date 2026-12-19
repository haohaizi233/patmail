"""Create the signed offline release included in the Windows installer."""

from __future__ import annotations

import argparse
import base64
import json
import os
from datetime import UTC, datetime
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from semver import Version

from patmail_desktop.infrastructure.security import (
    UpdateManifest,
    canonical_manifest,
    digest_file,
    extension_manifest,
    verify_manifest,
)
from scripts.sign_release import pack


def signing_key(dev: bool, key_path: Path) -> tuple[Ed25519PrivateKey, str]:
    pem = os.environ.get("PATMAIL_OTA_ED25519_PEM")
    external = os.environ.get("PATMAIL_OTA_PRIVATE_KEY_FILE")
    if pem or external:
        data = pem.encode() if pem else Path(str(external)).read_bytes()
        key_id = os.environ.get("PATMAIL_OTA_KEY_ID")
        if not key_id:
            raise ValueError("PATMAIL_OTA_KEY_ID is required for organization signing")
    elif dev:
        key_id = "local-development"
        key_path.parent.mkdir(parents=True, exist_ok=True)
        if not key_path.exists():
            key = Ed25519PrivateKey.generate()
            with key_path.open("xb") as stream:
                stream.write(
                    key.private_bytes(
                        serialization.Encoding.PEM,
                        serialization.PrivateFormat.PKCS8,
                        serialization.NoEncryption(),
                    )
                )
        data = key_path.read_bytes()
    else:
        raise ValueError(
            "Organization signing key required; use --development-signing only for local test installers"
        )
    loaded = serialization.load_pem_private_key(data, password=None)
    if not isinstance(loaded, Ed25519PrivateKey):
        raise ValueError("Expected an Ed25519 signing key")
    return loaded, key_id


def make_bundle(source: Path, output: Path, key: Ed25519PrivateKey, key_id: str) -> None:
    manifest = extension_manifest(source)
    version = Version.parse(str(manifest["version"]))
    if "nativeMessaging" not in manifest.get("permissions", []):
        raise ValueError("Extension dist does not include Native Messaging permission; rebuild first")
    output.mkdir(parents=True, exist_ok=False)
    package = output / f"patmail-extension-v{version}.zip"
    pack(source, package)
    model = UpdateManifest(
        schemaVersion=1,
        productId="patmail-extension",
        version=str(version),
        manifestVersion=manifest["version"],
        channel="beta" if version.prerelease else "stable",
        publishedAt=datetime.now(UTC).isoformat(),
        minDesktopVersion="0.2.0",
        minBackendVersion="0.0.0",
        minBrowserVersion=manifest["minimum_chrome_version"],
        packageName=package.name,
        packageSize=package.stat().st_size,
        sha256=digest_file(package),
        keyId=key_id,
        rolloutPercentage=100,
        releaseNotes="Windows offline installation bundle",
        migrationRequirements=[],
    )
    payload = canonical_manifest(model)
    signature = key.sign(payload)
    verify_manifest(payload, signature, {key_id: key.public_key()})
    (output / "update-manifest.json").write_bytes(payload)
    (output / "update-manifest.sig").write_bytes(signature)
    (output / "trusted_keys.json").write_text(
        json.dumps({key_id: base64.b64encode(key.public_key().public_bytes_raw()).decode()}), encoding="utf-8"
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dist", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--development-signing", action="store_true")
    args = parser.parse_args()
    key, key_id = signing_key(
        args.development_signing, Path(__file__).resolve().parents[1] / "build" / "local-signing" / "dev.pem"
    )
    make_bundle(args.dist, args.output, key, key_id)
    print(f"Signed offline extension release prepared ({key_id}): {args.output}")


if __name__ == "__main__":
    main()
