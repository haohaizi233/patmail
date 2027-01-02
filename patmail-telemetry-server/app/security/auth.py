"""Security utilities: credential hashing, PBKDF2 passwords, TenantScope, RBAC, and validation."""

from __future__ import annotations

import hashlib
import hmac
import json
import math
import re
import secrets
from collections.abc import Iterable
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
    re.compile(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}"),
    re.compile(r"(?<![0-9A-Za-z])1[3-9]\d{9}(?![0-9A-Za-z])"),
    re.compile(r"\b(?:CN|PCT/CN|US|EP)\d{6,14}(?:\.\d|[A-Z]\d?)?\b", re.IGNORECASE),
    re.compile(r"(?<![0-9A-Za-z])(?:19|20)\d{10}\.[\dX](?![0-9A-Za-z])", re.IGNORECASE),
    re.compile(r"[A-Za-z]:\\(?:[^\s\\/:*?\"<>|\r\n]+\\)*[^\s\\/:*?\"<>|\r\n]*"),
    re.compile(r"https?://[^\s\"'<>?]+\?[^\s\"'<>]+", re.IGNORECASE),
]

ALLOWED_EVENT_TYPES = {
    "workflow.opened",
    "workflow.started",
    "workflow.completed",
    "workflow.failed",
    "workflow.cancelled",
    "workflow.interrupted",
    "workflow.blocked",
    "workflow.resumed",
    "workflow.partially_completed",
    "step.started",
    "step.completed",
    "step.failed",
    "step.skipped",
    "step.blocked",
    "step.retried",
    "business.item.detected",
    "business.item.processed",
    "business.item.verified",
    "business.item.failed",
    "business.item.skipped",
    "business.item.pending",
    "business.item.unknown",
    "api.request.started",
    "api.request.completed",
    "api.request.failed",
    "api.request.timeout",
    "wal.intent.persisted",
    "wal.dispatch.blocked",
    "wal.request.dispatched",
    "wal.receipt.received",
    "wal.receipt.verified",
    "wal.pending_verification",
    "wal.not_sent",
    "recovery.started",
    "recovery.resumed",
    "recovery.completed",
    "recovery.blocked",
    "agent.request.started",
    "agent.request.completed",
    "agent.request.failed",
    "agent.model.failover",
    "agent.validation.failed",
    "download.started",
    "download.completed",
    "download.failed",
    "download.interrupted",
    "file.parse.started",
    "file.parse.completed",
    "file.parse.failed",
    "sync.started",
    "sync.completed",
    "sync.failed",
    "sync.backlog_detected",
    "sync.authentication_expired",
}

ALLOWED_ATTRIBUTE_KEYS = {
    "module",
    "stage",
    "platform",
    "targetSystem",
    "messageType",
    "action",
    "httpMethod",
    "httpStatus",
    "apiHost",
    "apiPath",
    "apiAction",
    "transport",
    "requestKind",
    "retryAttempt",
    "maxAttempts",
    "channel",
    "model",
    "fallbackModel",
    "provider",
    "failoverReason",
    "businessUnit",
    "unitLabel",
    "metricId",
    "measurementAggregation",
    "measurementConfirmation",
    "confirmationId",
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
    "visitId",
    "businessItemId",
    "itemKey",
    "operationId",
    "contextSource",
    "reason",
    "policyRevision",
    "profileId",
    "profileVersion",
    "measurementVersion",
    "resolutionSource",
    "rootRunId",
    "diagnosticSessionId",
    "outcomeKey",
    "businessPeriod",
    "operationSemantic",
    "sourceSystemId",
    "requestStartedAtMs",
    "timestampBasis",
    "sampleRate",
    "samplingMode",
}

ROLE_PERMISSIONS: dict[str, set[str]] = {
    "enterprise_manager": {
        "metrics:read",
        "efficiency:read",
        "policy:read",
        "accounts:read",
        "remote_sync:summary:read",
    },
    "department_manager": {
        "metrics:read",
        "efficiency:read",
        "accounts:read",
        "remote_sync:summary:read",
        "remote_sync:devices:read",
    },
    "account_viewer": {
        "metrics:read",
        "accounts:read",
        "accounts:alias:read",
    },
    "developer": {
        "metrics:read",
        "runs:read",
        "errors:read",
        "errors:write",
        "releases:read",
        "installations:read",
        "policy:read",
        "diagnostics:write",
        "reconciliation:read",
        "remote_sync:summary:read",
        "remote_sync:devices:read",
        "remote_sync:create_single",
        "remote_sync:cancel",
        "remote_sync:retry",
    },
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
        "enrollment:write",
        "audit:read",
        "policy:read",
        "policy:write",
        "diagnostics:write",
        "reconciliation:read",
        "accounts:read",
        "accounts:alias:read",
        "identity:issues:read",
        "identity:resolutions:write",
        "remote_sync:summary:read",
        "remote_sync:devices:read",
        "remote_sync:create_single",
        "remote_sync:create_batch",
        "remote_sync:create_org_all",
        "remote_sync:create_account",
        "remote_sync:create_business_dept",
        "remote_sync:reconcile",
        "remote_sync:cancel",
        "remote_sync:retry",
        "remote_sync:export",
    },
    "auditor": {
        "audit:read",
        "metrics:read",
        "policy:read",
        "reconciliation:read",
        "accounts:read",
        "identity:issues:read",
        "remote_sync:summary:read",
        "remote_sync:devices:read",
        "remote_sync:export",
    },
}


def resolve_role_permissions(roles: Iterable[str]) -> list[str]:
    """Return deduplicated, sorted permission names granted to the given roles."""
    perms: set[str] = set()
    for role in roles:
        perms.update(ROLE_PERMISSIONS.get(role, set()))
    return sorted(perms)


@dataclass(frozen=True)
class TenantScope:
    organization_id: str
    department_ids: tuple[str, ...] = ()
    restrict_departments: bool = False


@dataclass(frozen=True)
class AuthPrincipal:
    actor_id: str
    organization_id: str
    roles: tuple[str, ...]
    department_ids: tuple[str, ...] = ()

    @property
    def primary_role(self) -> str:
        return self.roles[0] if self.roles else "anonymous"

    def has_permission(self, permission: str) -> bool:
        return any(permission in ROLE_PERMISSIONS.get(role, set()) for role in self.roles)

    def tenant_scope(self, requested_department: str | None = None) -> TenantScope:
        is_dept_only = "department_manager" in self.roles and not (
            {"system_admin", "enterprise_manager", "developer", "auditor"} & set(self.roles)
        )
        if is_dept_only:
            if requested_department:
                if requested_department not in self.department_ids:
                    return TenantScope(
                        organization_id=self.organization_id,
                        department_ids=("__denied__",),
                        restrict_departments=True,
                    )
                return TenantScope(
                    organization_id=self.organization_id,
                    department_ids=(requested_department,),
                    restrict_departments=True,
                )
            return TenantScope(
                organization_id=self.organization_id,
                department_ids=self.department_ids if self.department_ids else ("__denied__",),
                restrict_departments=True,
            )
        if requested_department:
            return TenantScope(
                organization_id=self.organization_id,
                department_ids=(requested_department,),
                restrict_departments=True,
            )
        return TenantScope(organization_id=self.organization_id, department_ids=(), restrict_departments=False)


def generate_credential(prefix: str = "pmt") -> str:
    return f"{prefix}_{secrets.token_urlsafe(32)}"


def hash_credential(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def verify_credential(raw_token: str, stored_hash: str) -> bool:
    computed = hash_credential(raw_token)
    return hmac.compare_digest(computed, stored_hash)


def hash_password(password: str, iterations: int = 120_000) -> str:
    salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), iterations)
    return f"pbkdf2_sha256${iterations}${salt}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        algo, iters_s, salt, hex_digest = stored_hash.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        iterations = int(iters_s)
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), iterations)
        return hmac.compare_digest(dk.hex(), hex_digest)
    except Exception:
        return False


def canonical_event_digest(event: dict[str, Any]) -> str:
    normalized = json.dumps(event, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def detect_sensitive_event(event: dict[str, Any]) -> str | None:
    event_type = event.get("eventType")
    if not isinstance(event_type, str) or event_type not in ALLOWED_EVENT_TYPES:
        return f"invalid_event_type:{event_type}"

    for section in ("release", "actor", "workflow", "trace", "outcome"):
        obj = event.get(section)
        if isinstance(obj, dict):
            for key, value in obj.items():
                if isinstance(value, str):
                    for pat in SENSITIVE_VALUE_PATTERNS:
                        if pat.search(value):
                            return f"sensitive_field_value:{section}.{key}"

    attrs = event.get("attributes")
    if isinstance(attrs, dict):
        if len(attrs) > 32:
            return "too_many_attributes"
        for key, value in attrs.items():
            if key not in ALLOWED_ATTRIBUTE_KEYS:
                return f"disallowed_attribute:{key}"
            if SENSITIVE_KEY_RE.search(key):
                return f"sensitive_attribute_key:{key}"
            if isinstance(value, str):
                if len(value) > 256:
                    return f"attribute_too_long:{key}"
                for pat in SENSITIVE_VALUE_PATTERNS:
                    if pat.search(value):
                        return f"sensitive_attribute_value:{key}"
            elif isinstance(value, float) and not math.isfinite(value):
                return f"non_finite_attribute:{key}"

    metrics = event.get("metrics")
    if isinstance(metrics, dict):
        if len(metrics) > 24:
            return "too_many_metrics"
        for key, value in metrics.items():
            if SENSITIVE_KEY_RE.search(key):
                return f"sensitive_metric_key:{key}"
            if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(float(value)):
                return f"invalid_metric_value:{key}"
            if float(value) < 0:
                return f"negative_metric_value:{key}"
    return None
