"""Bounded Native Messaging command exchange for one managed browser identity."""

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from secrets import compare_digest, token_urlsafe
from threading import Condition
from time import monotonic
from typing import Any
from uuid import uuid4

from patmail_desktop.infrastructure.security import chrome_version

SESSION_TTL = 150.0
COMMANDS = frozenset({"prepare", "reload", "restore", "status"})


@dataclass
class Session:
    extension_id: str
    nonce: str
    version: str
    seen_at: float
    seen_wall: str


@dataclass
class Pending:
    nonce: str
    envelope: dict[str, str]
    deadline: float
    response: dict[str, str] | None = None


class NativeSessions:
    def __init__(self) -> None:
        self._changed = Condition()
        self._session: Session | None = None
        self._pending: Pending | None = None

    def invalidate(self) -> None:
        with self._changed:
            self._session = None
            self._pending = None
            self._changed.notify_all()

    def receive(self, extension_id: str, command: str, payload: dict[str, Any]) -> dict[str, Any]:
        with self._changed:
            now = monotonic()
            session = self._session if self._active(extension_id, now) else None
            if command == "hello":
                version = payload.get("extensionVersion")
                if not isinstance(version, str):
                    return {"ok": False, "error": "extension_version_missing"}
                try:
                    chrome_version(version)
                except ValueError:
                    return {"ok": False, "error": "extension_version_invalid"}
                session = Session(
                    extension_id, token_urlsafe(32), version, now, datetime.now(UTC).isoformat()
                )
                self._session = session
                self._pending = None
                self._changed.notify_all()
                return {"ok": True, "sessionNonce": session.nonce, "protocolVersion": 2}
            nonce = payload.get("sessionNonce")
            if (
                session is None
                or not isinstance(nonce, str)
                or not nonce.isascii()
                or not compare_digest(nonce, session.nonce)
            ):
                return {"ok": False, "error": "invalid_or_expired_session"}
            session.seen_at = now
            session.seen_wall = datetime.now(UTC).isoformat()
            pending = self._pending
            active = pending is not None and pending.nonce == session.nonce and pending.deadline > now
            if command == "poll_commands":
                commands = (
                    [pending.envelope] if active and pending is not None and pending.response is None else []
                )
                return {"ok": True, "sessionNonce": session.nonce, "commands": commands}
            if command == "ack_command":
                if (
                    not active
                    or pending is None
                    or pending.response is not None
                    or any(
                        payload.get(key) != pending.envelope[key] for key in ("commandId", "transactionId")
                    )
                    or payload.get("status") != "rejected"
                ):
                    return {"ok": False, "error": "unexpected_command_receipt"}
                pending.response = {"status": "rejected", "detail": "global_business_admission_unavailable"}
                self._changed.notify_all()
                return {"ok": True}
            if command in {"status", "heartbeat"}:
                return {"ok": True, "sessionNonce": session.nonce, "idle": False}
            return {"ok": False, "error": "unsupported_command"}

    def _active(self, extension_id: str, now: float) -> bool:
        session = self._session
        return bool(session and session.extension_id == extension_id and now - session.seen_at < SESSION_TTL)

    def snapshot(self, extension_id: str) -> dict[str, Any]:
        with self._changed:
            session = self._session
            if session is None or not self._active(extension_id, monotonic()):
                return {}
            return {
                "runningVersion": session.version,
                "protocolVersion": 2,
                "lastHeartbeat": session.seen_wall,
            }

    def request(
        self, extension_id: str, action: str, transaction_id: str, timeout: float = 8
    ) -> dict[str, str]:
        if action not in COMMANDS:
            raise ValueError("Unsupported command")
        timeout = min(max(timeout, 0.1), 30)
        with self._changed:
            session, now = self._session, monotonic()
            if session is None or not self._active(extension_id, now):
                raise ConnectionError("已绑定扩展尚未建立有效的 OTA 会话")
            if self._pending is not None:
                raise RuntimeError("已有扩展命令正在等待回执")
            stamp = datetime.now(UTC)
            pending = Pending(
                session.nonce,
                {
                    "commandId": uuid4().hex,
                    "transactionId": transaction_id,
                    "action": action,
                    "issuedAt": stamp.isoformat(),
                    "expiresAt": (stamp + timedelta(seconds=timeout)).isoformat(),
                },
                now + timeout,
            )
            self._pending = pending
            try:
                self._changed.wait_for(
                    lambda: pending.response is not None or self._pending is not pending, timeout
                )
                if pending.response is None:
                    raise TimeoutError("未收到当前扩展会话的事务回执")
                return pending.response
            finally:
                if self._pending is pending:
                    self._pending = None


class PollingBrowserCoordinator:
    """Bound browser session. Only diagnostic and refusal responses are trusted."""

    def __init__(self, sessions: NativeSessions, binding: Callable[[], str]) -> None:
        self._sessions = sessions
        self._binding = binding

    def prepare(self) -> None:
        self._sessions.request(self._binding(), "prepare", uuid4().hex)
        raise ConnectionError("扩展未证明全局业务准入与健康检查")

    def reload(self) -> None:
        raise ConnectionError("扩展重载未获准")

    def healthy(self, version: str) -> bool:
        return False

    def restore(self) -> None:
        return
