"""Strict cross-language canonical JSON serializer and domain-separated SHA-256 digests."""

from __future__ import annotations

import hashlib
import json
import math
from typing import Any

MAX_JSON_DEPTH = 16
MAX_JSON_BYTES = 262_144
MAX_SAFE_INT = 9_007_199_254_740_991
FORBIDDEN_KEYS: frozenset[str] = frozenset({"__proto__", "constructor", "prototype"})


class CanonicalJsonError(ValueError):
    """Raised when input violates strict cross-language canonical JSON constraints."""


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, val in pairs:
        if key in FORBIDDEN_KEYS:
            raise CanonicalJsonError(f"forbidden_key:{key}")
        if key in out:
            raise CanonicalJsonError(f"duplicate_key:{key}")
        out[key] = val
    return out


def _reject_non_finite_constant(token: str) -> Any:
    raise CanonicalJsonError(f"non_finite_number:{token}")


def parse_json_strict(raw: str | bytes) -> Any:
    """Parse JSON strictly rejecting duplicate keys, non-finite numbers, forbidden keys, and oversized payloads."""
    raw_bytes = raw.encode("utf-8") if isinstance(raw, str) else raw
    if len(raw_bytes) > MAX_JSON_BYTES:
        raise CanonicalJsonError(f"payload_too_large:{len(raw_bytes)}")
    try:
        text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise CanonicalJsonError("invalid_utf8") from exc
    try:
        return json.loads(
            text,
            object_pairs_hook=_reject_duplicate_keys,
            parse_constant=_reject_non_finite_constant,
        )
    except CanonicalJsonError:
        raise
    except json.JSONDecodeError as exc:
        raise CanonicalJsonError(f"invalid_json:{exc.msg}") from exc


def _serialize_value(value: Any, depth: int, seen: set[int]) -> str:
    if depth > MAX_JSON_DEPTH:
        raise CanonicalJsonError(f"depth_exceeded:{depth}")
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        if value < -MAX_SAFE_INT or value > MAX_SAFE_INT:
            raise CanonicalJsonError(f"unsafe_integer:{value}")
        return str(value)
    if isinstance(value, float):
        if not math.isfinite(value):
            raise CanonicalJsonError("non_finite_number")
        if value == 0.0:
            return "0"
        if value.is_integer():
            ival = int(value)
            if ival < -MAX_SAFE_INT or ival > MAX_SAFE_INT:
                raise CanonicalJsonError(f"unsafe_integer:{ival}")
            return str(ival)
        return json.dumps(value, ensure_ascii=False, allow_nan=False)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False, allow_nan=False)
    if isinstance(value, (list, tuple)):
        obj_id = id(value)
        if obj_id in seen:
            raise CanonicalJsonError("cyclic_reference")
        seen.add(obj_id)
        try:
            parts = [_serialize_value(item, depth + 1, seen) for item in value]
            return "[" + ",".join(parts) + "]"
        finally:
            seen.remove(obj_id)
    if isinstance(value, dict):
        obj_id = id(value)
        if obj_id in seen:
            raise CanonicalJsonError("cyclic_reference")
        seen.add(obj_id)
        try:
            keys: list[str] = []
            for raw_k in value:
                if not isinstance(raw_k, str):
                    raise CanonicalJsonError("non_string_object_key")
                if raw_k in FORBIDDEN_KEYS:
                    raise CanonicalJsonError(f"forbidden_key:{raw_k}")
                keys.append(raw_k)
            keys.sort(key=lambda s: s.encode("utf-16-be"))
            entries = [
                json.dumps(k, ensure_ascii=False, allow_nan=False) + ":" + _serialize_value(value[k], depth + 1, seen)
                for k in keys
            ]
            return "{" + ",".join(entries) + "}"
        finally:
            seen.remove(obj_id)
    raise CanonicalJsonError(f"unsupported_type:{type(value).__name__}")


def canonicalize_json(value: Any) -> str:
    """Serialize value into exact cross-language canonical JSON (UTF-16 key order, compact, strict)."""
    canon = _serialize_value(value, 0, set())
    if len(canon.encode("utf-8")) > MAX_JSON_BYTES:
        raise CanonicalJsonError("canonical_payload_too_large")
    return canon


def compute_domain_digest(domain_tag: str, value: Any) -> str:
    """Compute `<domain_tag>:<sha256(domain_tag + '\\n' + canonical_json)>`."""
    if not domain_tag or "\n" in domain_tag or ":" in domain_tag:
        raise CanonicalJsonError("invalid_domain_tag")
    canon = canonicalize_json(value)
    digest = hashlib.sha256(f"{domain_tag}\n{canon}".encode()).hexdigest()
    return f"{domain_tag}:{digest}"


def compute_artifact_digest(value: Any) -> str:
    return compute_domain_digest("ec-artifact", value)


def compute_submission_digest(value: Any) -> str:
    return compute_domain_digest("ec-submit", value)


def compute_decision_digest(value: Any) -> str:
    return compute_domain_digest("ec-decision", value)


def compute_auth_payload_digest(value: Any) -> str:
    return compute_domain_digest("ec-auth-payload", value)


def compute_receipt_digest(value: Any) -> str:
    return compute_domain_digest("ec-receipt", value)


def compute_request_digest(value: Any) -> str:
    return compute_domain_digest("ec-request", value)


def compute_policy_digest(value: Any) -> str:
    return compute_domain_digest("ec-policy", value)


def compute_approval_set_digest(value: Any) -> str:
    return compute_domain_digest("ec-approval-set", value)
