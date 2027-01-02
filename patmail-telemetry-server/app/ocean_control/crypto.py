"""ES256 (ECDSA P-256 + SHA-256) JWS signing, verification, and key provider for Phase 15.0."""

from __future__ import annotations

import base64
import hashlib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature, encode_dss_signature

from app.ocean_control.canonical import CanonicalJsonError, canonicalize_json, parse_json_strict
from app.ocean_control.contracts import OceanControlError

JWS_ALG = "ES256"
JWS_TYP = "patmail-ocean-auth+jws"
EXPECTED_HEADER_KEYS = frozenset({"alg", "kid", "typ"})


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(text: str) -> bytes:
    if not text or any(ch not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" for ch in text):
        raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_invalid_base64url")
    padding = "=" * ((4 - (len(text) % 4)) % 4)
    try:
        return base64.urlsafe_b64decode(text + padding)
    except Exception as exc:
        raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_base64url_decode_failed") from exc


def generate_es256_keypair_pem() -> tuple[str, str]:
    """Generate an ephemeral ES256 (P-256) PEM keypair for isolated tests/fixtures only."""
    priv = ec.generate_private_key(ec.SECP256R1())
    priv_pem = priv.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")
    pub_pem = (
        priv.public_key()
        .public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        .decode("ascii")
    )
    return priv_pem, pub_pem


def load_private_key_pem(pem_text: str) -> ec.EllipticCurvePrivateKey:
    key = serialization.load_pem_private_key(pem_text.encode("ascii"), password=None)
    if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
        raise OceanControlError("OCEAN_AUTH_UNAVAILABLE", "signing_key_must_be_p256")
    return key


def load_public_key_pem(pem_text: str) -> ec.EllipticCurvePublicKey:
    key = serialization.load_pem_public_key(pem_text.encode("ascii"))
    if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(key.curve, ec.SECP256R1):
        raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "public_key_must_be_p256")
    return key


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def sign_es256_jws(kid: str, private_key: ec.EllipticCurvePrivateKey, payload: dict[str, Any]) -> str:
    """Sign canonical JSON payload as RFC 7515 ES256 JWS (raw 64-byte r||s signature)."""
    header = {"alg": JWS_ALG, "kid": kid, "typ": JWS_TYP}
    header_b64 = _b64url_encode(canonicalize_json(header).encode())
    payload_b64 = _b64url_encode(canonicalize_json(payload).encode())
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    der_sig = private_key.sign(signing_input, ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der_sig)
    raw_sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    return f"{header_b64}.{payload_b64}.{_b64url_encode(raw_sig)}"


def verify_es256_jws(
    token: str,
    public_keys_by_kid: dict[str, tuple[str, str]],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Strictly verify ES256 JWS header, kid status, canonical JSON payload, and P-256 signature."""
    if not isinstance(token, str) or token.count(".") != 2:
        raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_malformed")
    parts = token.split(".")
    header_b64, payload_b64, sig_b64 = parts
    try:
        header = parse_json_strict(_b64url_decode(header_b64))
        payload = parse_json_strict(_b64url_decode(payload_b64))
    except CanonicalJsonError as exc:
        raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", f"jws_json_invalid:{exc}") from exc

    if not isinstance(header, dict) or not isinstance(payload, dict):
        raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_parts_must_be_objects")
    if set(header.keys()) != EXPECTED_HEADER_KEYS:
        raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_header_keys_invalid")
    if header.get("alg") != JWS_ALG or header.get("typ") != JWS_TYP:
        raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_alg_or_typ_invalid")
    kid = header.get("kid")
    if not isinstance(kid, str) or not kid:
        raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_kid_missing")

    key_entry = public_keys_by_kid.get(kid)
    if key_entry is None:
        raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_unknown_kid")
    pub_pem, key_status = key_entry
    if key_status == "REVOKED":
        raise OceanControlError("OCEAN_AUTH_REVOKED", "signing_key_revoked")
    if key_status not in {"ACTIVE", "VERIFY_ONLY"}:
        raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "signing_key_invalid_status")

    raw_sig = _b64url_decode(sig_b64)
    if len(raw_sig) != 64:
        raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_signature_length_invalid")
    r = int.from_bytes(raw_sig[:32], "big")
    s = int.from_bytes(raw_sig[32:], "big")
    der_sig = encode_dss_signature(r, s)

    pub_key = load_public_key_pem(pub_pem)
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    try:
        pub_key.verify(der_sig, signing_input, ec.ECDSA(hashes.SHA256()))
    except InvalidSignature as exc:
        raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_signature_invalid") from exc

    return header, payload


@dataclass(frozen=True)
class LoadedSigningKey:
    kid: str
    private_key: ec.EllipticCurvePrivateKey
    public_key_pem: str
    is_test_key: bool


class OceanSigningKeyProvider:
    """In-memory ES256 active signing key provider. Never auto-generates production keys."""

    def __init__(self, active_key: LoadedSigningKey | None = None, *, environment: str = "development") -> None:
        self._active_key = active_key
        self._environment = environment.lower()

    @classmethod
    def from_config(
        cls,
        *,
        environment: str,
        key_id: str,
        key_pem: str,
        key_file: str,
        is_test_key: bool,
    ) -> OceanSigningKeyProvider:
        raw_pem = key_pem.strip()
        if not raw_pem and key_file:
            p = Path(key_file)
            if p.is_file():
                raw_pem = p.read_text(encoding="utf-8").strip()
        if not raw_pem or not key_id:
            return cls(None, environment=environment)
        priv = load_private_key_pem(raw_pem)
        pub_pem = (
            priv.public_key()
            .public_bytes(
                encoding=serialization.Encoding.PEM,
                format=serialization.PublicFormat.SubjectPublicKeyInfo,
            )
            .decode("ascii")
        )
        return cls(
            LoadedSigningKey(kid=key_id, private_key=priv, public_key_pem=pub_pem, is_test_key=is_test_key),
            environment=environment,
        )

    def get_active_key(self) -> LoadedSigningKey:
        if self._active_key is None:
            raise OceanControlError("OCEAN_AUTH_UNAVAILABLE", "signing_key_not_configured")
        if self._environment == "production" and self._active_key.is_test_key:
            raise OceanControlError("OCEAN_AUTH_UNAVAILABLE", "synthetic_test_key_forbidden_in_production")
        return self._active_key

    def set_active_key(self, key: LoadedSigningKey | None) -> None:
        if key is not None and self._environment == "production" and key.is_test_key:
            raise OceanControlError("OCEAN_AUTH_UNAVAILABLE", "synthetic_test_key_forbidden_in_production")
        self._active_key = key
