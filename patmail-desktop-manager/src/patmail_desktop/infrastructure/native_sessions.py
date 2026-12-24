"""Bounded Native Messaging command exchange for one managed browser identity."""

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from secrets import compare_digest, token_urlsafe
from threading import Condition
from time import monotonic, sleep
from typing import Any
from uuid import uuid4

from patmail_desktop.infrastructure.security import chrome_version

SESSION_TTL = 150.0
COMMANDS = frozenset({"prepare", "reload", "restore", "status"})

# Verifies the extension's quiescence evidence carried by an "accepted" ack.
# Returns the decision as a dict: {"admitted": bool, "reasons": [...], ...}.
# Production wires application.admission.NativeAckVerifier; an unwired or
# misbehaving verifier never admits anything (fail-closed).
ProofVerifier = Callable[[dict[str, Any], str], dict[str, Any]]


@dataclass
class Session:
    extension_id: str
    nonce: str
    version: str
    seen_at: float
    seen_wall: str
    started_at: float
    started_wall: str


@dataclass
class Pending:
    nonce: str
    envelope: dict[str, str]
    deadline: float
    response: dict[str, Any] | None = None


class NativeSessions:
    def __init__(self, verifier: ProofVerifier | None = None) -> None:
        self._changed = Condition()
        self._session: Session | None = None
        self._pending: Pending | None = None
        self._verifier = verifier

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
                    extension_id,
                    token_urlsafe(32),
                    version,
                    now,
                    datetime.now(UTC).isoformat(),
                    now,
                    datetime.now(UTC).isoformat(),
                )
                self._session = session
                if (
                    self._pending is not None
                    and self._pending.response is None
                    and self._pending.deadline > now
                ):
                    # A benign re-handshake must not abort an admitted
                    # in-flight command: retarget it to the refreshed
                    # session so the next poll still delivers it. The
                    # envelope's own expiresAt keeps the exchange bounded.
                    self._pending.nonce = session.nonce
                else:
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
            if command == "telemetry_append_batch":
                from patmail_desktop.telemetry.store import DesktopTelemetryStore

                events = payload.get("events")
                if not isinstance(events, list):
                    return {"ok": False, "error": "invalid_events_payload"}
                store = DesktopTelemetryStore()
                return store.append_batch(extension_id, events)
            if command == "telemetry_query_status":
                from patmail_desktop.telemetry.store import DesktopTelemetryStore

                return DesktopTelemetryStore().query_status()
            if command == "telemetry_sync_request":
                from patmail_desktop.telemetry.store import DesktopTelemetryStore

                telemetry_status = DesktopTelemetryStore().query_status()
                return {"ok": True, "accepted": True, **telemetry_status}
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
                ):
                    return {"ok": False, "error": "unexpected_command_receipt"}
                status = payload.get("status")
                if status == "rejected":
                    detail = payload.get("detail")
                    pending.response = {
                        "status": "rejected",
                        "detail": detail if isinstance(detail, str) and detail else "rejected",
                    }
                    self._changed.notify_all()
                    return {"ok": True}
                decision = self._verify_extension_proof(payload, str(pending.envelope.get("issuedAt", "")))
                if decision.get("admitted") is True:
                    pending.response = {
                        "status": "accepted",
                        "detail": "admitted",
                        "admission": decision,
                    }
                else:
                    reasons = decision.get("reasons")
                    detail = "; ".join(map(str, reasons))[:400] if reasons else "admission_denied"
                    pending.response = {"status": "rejected", "detail": detail}
                self._changed.notify_all()
                return {"ok": True}
            if command in {"status", "heartbeat"}:
                return {"ok": True, "sessionNonce": session.nonce, "idle": False}
            return {"ok": False, "error": "unsupported_command"}

    def _verify_extension_proof(self, payload: dict[str, Any], issued_at: str) -> dict[str, Any]:
        """Run the injected admission verifier; any failure denies (fail-closed)."""
        verifier = self._verifier
        if verifier is None:
            return {"admitted": False, "reasons": ["准入校验未接线"]}
        try:
            decision = verifier(payload, issued_at)
        except Exception as error:
            return {"admitted": False, "reasons": [f"准入校验异常：{error}"]}
        if not isinstance(decision, dict):
            return {"admitted": False, "reasons": ["准入校验返回无效结果"]}
        if decision.get("admitted") is True:
            return decision
        reasons = decision.get("reasons")
        return {
            "admitted": False,
            "reasons": list(reasons) if isinstance(reasons, list) and reasons else ["准入未获证明"],
        }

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
                "sessionStartedAt": session.started_wall,
            }

    def session_started(self, extension_id: str) -> float | None:
        """Monotonic time of the active session's *hello* (its establishment).

        Health may only be proven by a session established after a confirmed
        reload: a lingering pre-reload session keeps matching the version and
        may even keep touching ``seen_at`` with its last polls, yet it is the
        runtime that the reload was supposed to replace.
        """
        with self._changed:
            session = self._session
            if session is None or not self._active(extension_id, monotonic()):
                return None
            return session.started_at

    def last_seen(self, extension_id: str) -> float | None:
        """Monotonic timestamp of the active session's last message.

        Lets callers distinguish a session that is live *now* from one that
        merely lingers inside the TTL window (e.g. the version reported
        before an extension reload).
        """
        with self._changed:
            session = self._session
            if session is None or not self._active(extension_id, monotonic()):
                return None
            return session.seen_at

    def request(
        self, extension_id: str, action: str, transaction_id: str, timeout: float = 8
    ) -> dict[str, Any]:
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
    """Bound browser session. Commands succeed only on a verified admission.

    The extension proves global business silence in its ack; the desktop-side
    verifier (see application.admission) checks that proof. A rejected or
    missing proof keeps every command fail-closed.

    :meth:`healthy` proves the *post-reload* runtime: it passes only when the
    extension reports the expected version from a session *established* after
    this coordinator's latest confirmed ``reload()``. A lingering pre-reload
    session — even one still touching its heartbeat — is never accepted as
    health evidence (a dead worker after a broken release must not be
    reported healthy).
    """

    def __init__(
        self,
        sessions: NativeSessions,
        binding: Callable[[], str],
        *,
        health_budget: float = 15.0,
    ) -> None:
        self._sessions = sessions
        self._binding = binding
        self._health_budget = health_budget
        self._reloaded_at: float | None = None

    def _command(self, action: str, transaction_id: str, fallback: str) -> None:
        response = self._sessions.request(self._binding(), action, transaction_id)
        if response.get("status") != "accepted":
            raise ConnectionError(str(response.get("detail") or fallback))

    def prepare(self, transaction_id: str) -> None:
        self._command("prepare", transaction_id, "扩展未证明全局业务准入与健康检查")

    def reload(self, transaction_id: str) -> None:
        self._command("reload", transaction_id, "扩展重载未获准")
        self._reloaded_at = monotonic()

    def healthy(self, version: str) -> bool:
        deadline = monotonic() + self._health_budget
        while True:
            if self._reloaded_at is not None:
                started = self._sessions.session_started(self._binding())
                snapshot = self._sessions.snapshot(self._binding())
                if (
                    started is not None
                    and started > self._reloaded_at
                    and snapshot.get("runningVersion") == version
                ):
                    return True
            if monotonic() >= deadline:
                return False
            sleep(0.1)

    def restore(self, transaction_id: str) -> None:
        self._command("restore", transaction_id, "扩展恢复未获准")
