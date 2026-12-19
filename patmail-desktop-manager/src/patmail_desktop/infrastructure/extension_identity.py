"""Chromium extension identity derivation and pinning.

Chromium derives an unpacked extension ID from either the manifest `key`
(SubjectPublicKeyInfo DER, when present) or the absolute directory path.
Both reduce to `a`-`p` over the first 16 bytes of a SHA-256 digest: two
characters per digest byte, high nibble first (verified byte-for-byte
against real Chrome 156 "Load unpacked" install records). On Windows the
digest input for a path is the *normalized native* path (8.3 short names
expanded, no trailing separator) as its UTF-16 code units.

Keeping the ID stable across updates therefore means keeping the install
path stable (canonical path, no junctions) and/or pinning the manifest
`key`.

This module only ever handles public material: a manifest `key` is public by
design and the private half must never ship inside any package.
"""

from __future__ import annotations

import base64
import hashlib
import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from patmail_desktop.domain.errors import ErrorCode, LifecycleError

MAX_MANIFEST = 1024 * 1024
IdentitySource = Literal["manifest-key", "install-path"]


def chromium_id(digest_input: bytes) -> str:
    """Chromium's extension-id encoding of a byte string.

    32 ``a``-``p`` characters: the first 16 bytes of the SHA-256 digest,
    two characters per byte (high nibble first).
    """
    digest = hashlib.sha256(digest_input).digest()
    return "".join(
        chr(ord("a") + nibble)
        for byte in digest[:16]
        for nibble in ((byte >> 4) & 0x0F, byte & 0x0F)
    )


def _path_digest_input(absolute: Path) -> bytes:
    """Bytes Chromium hashes for a directory path."""
    if sys.platform == "win32":
        return str(absolute).encode("utf-16-le")
    return str(absolute).encode("utf-8")


def extension_id_from_path(path: Path) -> str:
    """ID Chromium assigns to an unpacked directory.

    The path is normalized first (absolute, 8.3 short names expanded) —
    Chrome hashes the expanded form, so stable IDs require a stable,
    canonical install path.
    """
    return chromium_id(_path_digest_input(path.resolve()))


def extension_id_from_key(key: str) -> str:
    """ID Chromium assigns when the manifest carries a `key`."""
    try:
        der = base64.b64decode(key, validate=True)
    except (ValueError, TypeError) as error:
        raise LifecycleError(ErrorCode.EXTENSION_ID_MISMATCH, "manifest key is not valid base64") from error
    if not 32 <= len(der) <= 512:
        raise LifecycleError(ErrorCode.EXTENSION_ID_MISMATCH, "manifest key length is implausible")
    return chromium_id(der)


@dataclass(frozen=True)
class ExtensionIdentity:
    extension_id: str
    source: IdentitySource
    manifest_version: str
    name: str

    def describe(self) -> dict[str, Any]:
        return {
            "extensionId": self.extension_id,
            "source": self.source,
            "version": self.manifest_version,
            "name": self.name,
        }


def read_manifest(path: Path) -> dict[str, Any]:
    entry = path / "manifest.json"
    try:
        raw = json.loads(entry.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as error:
        raise LifecycleError(ErrorCode.PACKAGE_INTEGRITY_INVALID, f"unreadable manifest: {error}") from error
    if not isinstance(raw, dict):
        raise LifecycleError(ErrorCode.PACKAGE_INTEGRITY_INVALID, "manifest is not an object")
    return raw


def identify(path: Path) -> ExtensionIdentity:
    """Derive the extension identity a fresh Chrome would assign to this directory."""
    raw = read_manifest(path)
    name = raw.get("name")
    version = raw.get("version")
    if not isinstance(name, str) or not isinstance(version, str):
        raise LifecycleError(ErrorCode.PACKAGE_INTEGRITY_INVALID, "manifest name/version missing")
    key = raw.get("key")
    if isinstance(key, str) and key:
        return ExtensionIdentity(extension_id_from_key(key), "manifest-key", version, name)
    return ExtensionIdentity(extension_id_from_path(path), "install-path", version, name)


def assert_identity(path: Path, expected_extension_id: str | None = None) -> ExtensionIdentity:
    """Verify identity before load; an unexpected ID is never installed."""
    identity = identify(path)
    if expected_extension_id is not None:
        if identity.extension_id != expected_extension_id.lower():
            raise LifecycleError(
                ErrorCode.EXTENSION_ID_MISMATCH,
                f"derived {identity.extension_id} via {identity.source}, expected {expected_extension_id}",
            )
    return identity
