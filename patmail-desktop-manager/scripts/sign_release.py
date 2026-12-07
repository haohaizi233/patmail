"""Build optional ZIP output and sign the deterministic extension release manifest."""

import argparse
import hashlib
import json
import stat
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from patmail_desktop.infrastructure.security import (
    UpdateManifest,
    assert_regular_path,
    canonical_manifest,
    digest_file,
    extension_manifest,
    safe_extract,
)


def pack(source: Path, package: Path) -> None:
    if not source.is_dir() or package.absolute().is_relative_to(source.absolute()):
        raise ValueError("package must be built from a dist directory into a separate directory")
    extension_manifest(source)
    package.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(package, "x") as archive:
        for entry in sorted(source.rglob("*")):
            assert_regular_path(entry)
            if entry.is_file():
                info = ZipInfo(entry.relative_to(source).as_posix())
                info.external_attr = (stat.S_IFREG | 0o644) << 16
                archive.writestr(info, entry.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=6)


def sign(package: Path, manifest_path: Path, signature_path: Path, private_key: Path) -> None:
    raw = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    raw["packageSize"] = package.stat().st_size
    raw["sha256"] = digest_file(package)
    manifest = UpdateManifest.model_validate(raw)
    if package.name != manifest.packageName:
        raise ValueError("release ZIP name does not match signed packageName")
    checksums = manifest_path.with_name("checksums.sha256")
    if (
        len({item.resolve() for item in (package, manifest_path, signature_path, private_key, checksums)})
        != 5
    ):
        raise ValueError("each artifact must have a separate path")
    if manifest_path.name != "update-manifest.json" or signature_path.name != "update-manifest.sig":
        raise ValueError("manifest and signature must use the release artifact filenames")
    with TemporaryDirectory(prefix="patmail-sign-check-") as work:
        contents = Path(work) / "contents"
        safe_extract(package, contents)
        if extension_manifest(contents)["version"] != manifest.manifestVersion:
            raise ValueError("archive manifest version does not match the release metadata")
    key = serialization.load_pem_private_key(private_key.read_bytes(), password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise TypeError("Expected an Ed25519 PEM private key")
    payload = canonical_manifest(manifest)
    signature = key.sign(payload)
    manifest_path.write_bytes(payload)
    signature_path.write_bytes(signature)
    checksums.write_text(
        f"{manifest.sha256}  {package.name}\n"
        f"{hashlib.sha256(payload).hexdigest()}  {manifest_path.name}\n"
        f"{hashlib.sha256(signature).hexdigest()}  {signature_path.name}\n",
        encoding="ascii",
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument(
        "--extension-dist", type=Path, help="Build a new ZIP from this already-built MV3 directory."
    )
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--signature", type=Path, required=True)
    parser.add_argument("--private-key", type=Path, required=True)
    args = parser.parse_args()
    if args.extension_dist is not None:
        pack(args.extension_dist, args.package)
    sign(args.package, args.manifest, args.signature, args.private_key)


if __name__ == "__main__":
    main()
