"""Security utilities: credential hashing, sensitive data rejection, and RBAC."""

from __future__ import annotations

import hashlib
import hmac
import re
import secrets
from dataclasses import dataclass
from typing import Any

SENSITIVE_KEY_RE = re.compile(
    r"cookie|authorization|token|secret|password|passwd|apikey|api_key|bearer|mail_?body|attachment|patent_?body|raw_?payload",
    re.IGNORECASE,
)

SENSITIVE_VALUE_PATTERNS = [
    re.compile(r"bearer\s+[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE),
    re.compile(r"\bsk-[A-Za-z0-9_-]{12,}\b"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"),
    re.compile(r"(?:cookie|authorization|x-api-key|password|secret)\s*[:=]\s*[^\s;,]+", re.IGNORECASE),
]

ALLOWED_ATTRIBUTE_KEYS = {
    "module",
    "stage",
    "platform",
    "targetSystem",
    "messageType",
    "action",
    "httpMethod",
    "httpStatus",
    "retryAttempt",
    "maxAttempts",
    "channel",
    "model",
    "fallbackModel",
    "provider",
    "failoverReason",
    "businessUnit",
    "runtimeType",
    "operationType",
    "walSlot",
    "walState",
    "walStep",
    "walOnce",
    "recoveryReason",
    "componentId",
    "stackSignature",
    "recoverable",
    "syncTrigger",
    "compression",
    "windowKey",
    "compatibilityTarget",
    "batchId",
    "sourcePage",
    "cancelReason",
    "gateReason",
    "fileKind",
    "detectMethod",
    "reviewStatus",
    "diagnosticEnabled",
}

ROLE_PERMISSIONS: dict[str, set[str]] = {
    "enterprise_manager": {"metrics:read", "efficiency:read"},
    "department_manager": {"metrics:read", "efficiency:read"},
    "developer": {"metrics:read", "runs:read", "errors:read", "errors:write", "releases:read", "installations:read"},
    "system_admin": {
        "metrics:read",
        "efficiency:read",
        "baselines:write",
        "runs:read",
        "errors:read",
        "errors:write",
        "releases:read",
        "installations:read",
        "installations:write",
        "audit:read",
    },
    "auditor": {"audit:read", "metrics:read"},
}


@dataclass(frozen=True)
class AuthPrincipal:
    actor_id: str
    organization_id: str
    role: str
    department_id: str | None = None

    def has_permission(self, permission: str) -> bool:
        return permission in ROLE_PERMISSIONS.get(self.role, set())


def generate_credential() -> str:
    return f"pmt_{secrets.token_urlsafe(32)}"


def hash_credential(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def verify_credential(raw_token: str, stored_hash: str) -> bool:
    computed = hash_credential(raw_token)
    return hmac.compare_digest(computed, stored_hash)


def detect_sensitive_event(event: dict[str, Any]) -> str | None:
    attrs = event.get("attributes")
    if isinstance(attrs, dict):
        for key, value in attrs.items():
            if key not in ALLOWED_ATTRIBUTE_KEYS:
                return f"disallowed_attribute:{key}"
            if SENSITIVE_KEY_RE.search(key):
                return f"sensitive_attribute_key:{key}"
            if isinstance(value, str):
                for pat in SENSITIVE_VALUE_PATTERNS:
                    if pat.search(value):
                        return f"sensitive_attribute_value:{key}"
    metrics = event.get("metrics")
    if isinstance(metrics, dict):
        for key in metrics:
            if SENSITIVE_KEY_RE.search(key):
                return f"sensitive_metric_key:{key}"
    return None
