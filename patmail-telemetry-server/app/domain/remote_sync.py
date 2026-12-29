"""Domain helpers for Phase 12.4 remote sync commands, digests, CSV escaping, and status labels."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from app.security.auth import SENSITIVE_KEY_RE, SENSITIVE_VALUE_PATTERNS

REMOTE_SYNC_LEASE_SECONDS = 300
REMOTE_SYNC_PREVIEW_TTL_SECONDS = 900
REMOTE_SYNC_DEFAULT_GLOBAL_CONCURRENCY = 50
REMOTE_SYNC_DEFAULT_ORG_CONCURRENCY = 20
REMOTE_SYNC_MAX_TARGETS = 1000
REMOTE_SYNC_LARGE_SCOPE_THRESHOLD = 50
REMOTE_SYNC_MAX_OPEN_COMMANDS_PER_DEVICE = 5
REMOTE_SYNC_MAX_CREATE_PER_MINUTE = 30

TERMINAL_TARGET_STATUSES = frozenset(
    {"succeeded", "empty", "partial", "failed", "cancelled", "expired", "unsupported", "revoked"}
)
RETRYABLE_TARGET_STATUSES = frozenset({"failed", "partial", "expired"})
ACTIVE_TARGET_STATUSES = frozenset({"leased", "running"})
CLAIMABLE_TARGET_STATUSES = frozenset({"queued", "paused_busy", "retry_wait"})

TARGET_STATUS_LABELS_ZH: dict[str, str] = {
    "queued": "未领取",
    "leased": "已领取待启动",
    "running": "同步中",
    "paused_busy": "已领取等待空闲",
    "retry_wait": "等待重试",
    "succeeded": "已完成",
    "empty": "空队列",
    "partial": "部分完成",
    "failed": "失败",
    "cancelled": "已取消",
    "expired": "已过期",
    "unsupported": "版本不支持",
    "revoked": "已撤销",
}

DEFAULT_REMOTE_SYNC_POLICY: dict[str, Any] = {
    "enabled": False,
    "pollIntervalMinutes": 30,
    "idleGraceSeconds": 120,
    "busyRecheckMinutes": 5,
    "defaultTtlMinutes": 240,
    "maxRetries": 3,
    "allowedCommandTypes": ["FLUSH_PENDING"],
    "maxBatchEvents": 250,
    "maxBatchBytes": 262_144,
}


class RemoteSyncError(Exception):
    def __init__(self, status_code: int, error_code: str, message: str, extra: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.error_code = error_code
        self.message = message
        self.extra = extra or {}


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha256_digest(value: Any) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def validate_safe_reason(reason: str) -> str:
    cleaned = reason.strip()
    if len(cleaned) < 2 or len(cleaned) > 240:
        raise RemoteSyncError(400, "INVALID_REASON", "原因说明长度必须在 2 到 240 个字符之间")
    if SENSITIVE_KEY_RE.search(cleaned):
        raise RemoteSyncError(400, "SENSITIVE_REASON_REJECTED", "原因说明不能包含凭据、令牌或密码关键字")
    for pat in SENSITIVE_VALUE_PATTERNS:
        if pat.search(cleaned):
            raise RemoteSyncError(400, "SENSITIVE_REASON_REJECTED", "原因说明检测到敏感内容，请移除后再提交")
    return cleaned


def escape_csv_cell(value: Any) -> str:
    """Protect exported CSV cells against Excel/Sheets formula injection."""
    if value is None:
        return ""
    s = str(value).replace("\r", " ").replace("\n", " ")
    if s and s[0] in ("=", "+", "-", "@", "\t"):
        s = "'" + s
    if any(ch in s for ch in (",", '"')):
        return '"' + s.replace('"', '""') + '"'
    return s


def mask_device_id(installation_id: str) -> str:
    if len(installation_id) > 8:
        return f"{installation_id[:4]}***{installation_id[-4:]}"
    return f"{installation_id[:2]}***"


def aggregate_command_status(counts: dict[str, int], total: int, cancelled: bool) -> str:
    """Derive parent command status strictly from frozen target rows."""
    if total == 0:
        return "empty"
    if counts.get("running", 0) > 0 or counts.get("leased", 0) > 0:
        return "running"
    active_wait = counts.get("queued", 0) + counts.get("paused_busy", 0) + counts.get("retry_wait", 0)
    if active_wait > 0:
        return "cancelling" if cancelled else "pending"
    if counts.get("failed", 0) > 0:
        return "partial" if (counts.get("succeeded", 0) + counts.get("empty", 0)) > 0 else "failed"
    if counts.get("partial", 0) > 0:
        return "partial"
    if counts.get("cancelled", 0) == total:
        return "cancelled"
    if counts.get("expired", 0) == total:
        return "expired"
    if counts.get("empty", 0) == total:
        return "empty"
    if counts.get("succeeded", 0) + counts.get("empty", 0) == total:
        return "succeeded"
    return "partial"
