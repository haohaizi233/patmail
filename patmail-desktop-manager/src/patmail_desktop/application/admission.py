"""Global business admission for OTA commands (spec §8).

Before the transaction engine may prepare / reload / switch the extension,
*global business silence* must be proven — by both sides:

- the bound extension audits every durable writer it owns (the WAL writer
  slots, its downloads and its automation jobs) at ack time and returns the
  audit as structured evidence; and
- the desktop verifies that evidence itself (it never trusts a bare status
  word) while also proving its own writers are silent.

Everything here is fail-closed: a missing, stale, malformed or partially
covered proof denies admission. There is no mock path and no unconditional
allow — production and tests run the same verification code.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

# Every durable writer slot the extension may hold (mirrors
# patmail-extension/src/recovery/wal-ledger.ts RecoverySlot). The evidence must
# cover all of them: a slot the extension did not audit is not silence.
REQUIRED_WRITER_SLOTS: tuple[str, ...] = (
    "workflow-desk",
    "billing-desk",
    "limit-query",
    "limit-mail",
    "limit-mail-intent",
    "file-mail",
    "file-desk",
    "workflow-exec",
    "workflow-write",
    "mail-exec",
    "filing-export",
    "file-query",
)

RESOLVED_STATES = frozenset({"completed", "not-sent"})
SNAPSHOT_SLOTS = frozenset(
    {"workflow-desk", "billing-desk", "limit-query", "file-desk", "filing-export", "file-query"}
)
EVIDENCE_MAX_AGE_SECONDS = 30.0
CLOCK_SKEW_SECONDS = 30.0


@dataclass(frozen=True)
class WriterHead:
    """One durable WAL head as reported by the extension."""

    slot: str
    scope: str
    state: str
    at: float | None = None


@dataclass(frozen=True)
class ExtensionEvidence:
    """Parsed audit of the bound extension's business writers."""

    audited_at: datetime
    wal_heads: dict[str, tuple[WriterHead, ...]]
    downloads_in_progress: int
    automation_jobs_active: int
    extension_version: str
    update_lease: dict[str, Any] | None = None
    prior_lease: dict[str, Any] | None = None

    def describe(self) -> dict[str, Any]:
        described: dict[str, Any] = {
            "auditedAt": self.audited_at.isoformat(),
            "walHeads": {
                slot: [{"scope": head.scope, "state": head.state, "at": head.at} for head in heads]
                for slot, heads in self.wal_heads.items()
            },
            "downloadsInProgress": self.downloads_in_progress,
            "automationJobsActive": self.automation_jobs_active,
            "extensionVersion": self.extension_version,
        }
        if self.update_lease is not None:
            described["updateLease"] = self.update_lease
        if self.prior_lease is not None:
            described["priorLease"] = self.prior_lease
        return described


@dataclass(frozen=True)
class AdmissionDecision:
    """Why a command is (not) admitted — structured, auditable, honest."""

    admitted: bool
    reasons: tuple[str, ...] = ()
    evidence: dict[str, Any] = field(default_factory=dict)

    def describe(self) -> dict[str, Any]:
        return {
            "admitted": self.admitted,
            "reasons": list(self.reasons),
            "evidence": self.evidence,
        }


def _deny(reasons: Iterable[str], evidence: Mapping[str, Any] | None = None) -> AdmissionDecision:
    return AdmissionDecision(False, tuple(reasons), dict(evidence or {}))


def parse_extension_evidence(payload: Mapping[str, Any]) -> ExtensionEvidence:
    """Parse the ack evidence. Any gap raises — callers must deny on error."""
    audited_raw = payload.get("auditedAt")
    if not isinstance(audited_raw, str):
        raise ValueError("evidence missing auditedAt")
    try:
        audited_at = datetime.fromisoformat(audited_raw.replace("Z", "+00:00"))
    except ValueError as error:
        raise ValueError("evidence auditedAt is not an ISO timestamp") from error
    if audited_at.tzinfo is None:
        raise ValueError("evidence auditedAt must carry a timezone")

    raw_heads = payload.get("walHeads")
    if not isinstance(raw_heads, dict):
        raise ValueError("evidence missing walHeads coverage")
    wal_heads: dict[str, tuple[WriterHead, ...]] = {}
    for slot, entries in raw_heads.items():
        if not isinstance(slot, str) or not isinstance(entries, list):
            raise ValueError("walHeads coverage is malformed")
        heads: list[WriterHead] = []
        for entry in entries:
            if not isinstance(entry, Mapping):
                raise ValueError("walHeads entry is malformed")
            scope = entry.get("scope")
            state = entry.get("state")
            at = entry.get("at")
            if not isinstance(scope, str) or not isinstance(state, str):
                raise ValueError("walHeads entry lacks scope/state")
            if at is not None and not isinstance(at, (int, float)):
                raise ValueError("walHeads entry has a non-numeric timestamp")
            heads.append(WriterHead(slot, scope, state, None if at is None else float(at)))
        wal_heads[slot] = tuple(heads)

    downloads = payload.get("downloadsInProgress")
    jobs = payload.get("automationJobsActive")
    if isinstance(downloads, bool) or not isinstance(downloads, int) or downloads < 0:
        raise ValueError("evidence downloadsInProgress is not a count")
    if isinstance(jobs, bool) or not isinstance(jobs, int) or jobs < 0:
        raise ValueError("evidence automationJobsActive is not a count")

    version = payload.get("extensionVersion")
    if not isinstance(version, str) or not version:
        raise ValueError("evidence missing extensionVersion")
    return ExtensionEvidence(
        audited_at=audited_at.astimezone(UTC),
        wal_heads=wal_heads,
        downloads_in_progress=downloads,
        automation_jobs_active=jobs,
        extension_version=version,
        update_lease=_parse_lease(payload.get("updateLease"), "updateLease"),
        prior_lease=_parse_lease(payload.get("priorLease"), "priorLease"),
    )


def _parse_lease(value: Any, field: str) -> dict[str, Any] | None:
    """Parse an optional update-lease record; malformed presence denies."""
    if value is None:
        return None
    if not isinstance(value, Mapping):
        raise ValueError(f"evidence {field} is malformed")
    lease = dict(value)
    for key in ("commandId", "transactionId", "action"):
        if not isinstance(lease.get(key), str) or not lease[key]:
            raise ValueError(f"evidence {field} lacks {key}")
    for key in ("grantedAt", "expiresAt"):
        stamp = lease.get(key)
        if isinstance(stamp, bool) or not isinstance(stamp, (int, float)):
            raise ValueError(f"evidence {field} lacks {key}")
    return lease


def _verify_evidence(
    evidence: ExtensionEvidence,
    *,
    now: datetime,
    command_issued_at: datetime | None,
    max_age_seconds: float,
) -> list[str]:
    reasons: list[str] = []
    age = (now - evidence.audited_at).total_seconds()
    if age > max_age_seconds:
        reasons.append(f"证据过期：审计于 {age:.1f}s 前（上限 {max_age_seconds:.0f}s）")
    if age < -CLOCK_SKEW_SECONDS:
        reasons.append("证据时间戳超前于当前时间过多")
    if command_issued_at is not None:
        issued = command_issued_at.astimezone(UTC)
        if (
            evidence.audited_at < issued
            and (issued - evidence.audited_at).total_seconds() > CLOCK_SKEW_SECONDS
        ):
            reasons.append("审计早于命令下发时间，不能证明本次命令时刻的静默")

    missing = [slot for slot in REQUIRED_WRITER_SLOTS if slot not in evidence.wal_heads]
    if missing:
        reasons.append(f"未覆盖的写入槽位：{', '.join(missing)}")
    for slot, heads in evidence.wal_heads.items():
        for head in heads:
            if head.state == "pending":
                reasons.append(f"未完成写入：{slot}:{head.scope}")
            elif head.state == "snapshot" and (
                slot in SNAPSHOT_SLOTS
                or (slot == "workflow-exec" and head.scope == "local|hague-workspace-v1")
            ):
                continue
            elif head.state not in RESOLVED_STATES:
                reasons.append(f"无法确认的写入状态：{slot}:{head.scope}={head.state}")
    if evidence.downloads_in_progress:
        reasons.append(f"仍有 {evidence.downloads_in_progress} 个下载进行中")
    if evidence.automation_jobs_active:
        reasons.append(f"仍有 {evidence.automation_jobs_active} 个自动化作业运行中")
    return reasons


def verify_extension_proof(
    payload: Mapping[str, Any],
    *,
    now: datetime | None = None,
    command_issued_at: datetime | None = None,
    max_age_seconds: float = EVIDENCE_MAX_AGE_SECONDS,
) -> AdmissionDecision:
    """Verify the extension's quiescence proof. Never trusts the status word."""
    current = (now or datetime.now(UTC)).astimezone(UTC)
    try:
        evidence = parse_extension_evidence(payload)
    except ValueError as error:
        return _deny([f"准入证据无效：{error}"])
    reasons = _verify_evidence(
        evidence, now=current, command_issued_at=command_issued_at, max_age_seconds=max_age_seconds
    )
    return AdmissionDecision(not reasons, tuple(reasons), evidence.describe())


class DesktopQuiescence:
    """The desktop's own writers must be silent before an OTA command too.

    Sources are injected so production wires the real engines (transaction
    repository, download manager, automation job registry) and tests wire
    scripted ones — the *decision logic* is identical in both cases.

    ``pending_transactions`` receives the id of the transaction that is
    *requesting* the command and must count only the *other* unfinished
    transactions: the requester's own journal row is the update itself, not
    desktop debt. With no id to exclude (a malformed envelope) the requester
    is not excluded and the probe stays fail-closed.
    """

    def __init__(
        self,
        *,
        pending_transactions: Callable[[str], int],
        active_downloads: Callable[[], int],
        active_jobs: Callable[[str], int],
    ) -> None:
        self._pending_transactions = pending_transactions
        self._active_downloads = active_downloads
        self._active_jobs = active_jobs

    def probe(self, active_transaction: str = "") -> AdmissionDecision:
        reasons: list[str] = []
        evidence: dict[str, Any] = {}
        try:
            transactions = self._pending_transactions(active_transaction)
            downloads = self._active_downloads()
            jobs = self._active_jobs(active_transaction)
        except Exception as error:  # unknown state is never silence
            return _deny([f"桌面侧静默探测失败：{error}"])
        evidence = {
            "pendingTransactions": transactions,
            "activeDownloads": downloads,
            "activeJobs": jobs,
        }
        if transactions:
            reasons.append(f"桌面侧仍有 {transactions} 个未完成安装事务")
        if downloads:
            reasons.append(f"桌面侧仍有 {downloads} 个下载进行中")
        if jobs:
            reasons.append(f"桌面侧仍有 {jobs} 个自动化作业运行中")
        return AdmissionDecision(not reasons, tuple(reasons), evidence)


class GlobalAdmission:
    """Combines both proofs: extension evidence + desktop quiescence."""

    def __init__(self, quiescence: DesktopQuiescence) -> None:
        self._quiescence = quiescence

    def evaluate(
        self,
        extension_payload: Mapping[str, Any],
        *,
        now: datetime | None = None,
        command_issued_at: datetime | None = None,
        active_transaction: str = "",
        max_age_seconds: float = EVIDENCE_MAX_AGE_SECONDS,
    ) -> AdmissionDecision:
        extension = verify_extension_proof(
            extension_payload,
            now=now,
            command_issued_at=command_issued_at,
            max_age_seconds=max_age_seconds,
        )
        desktop = self._quiescence.probe(active_transaction)
        reasons = extension.reasons + desktop.reasons
        return AdmissionDecision(
            not reasons,
            reasons,
            {"extension": extension.evidence, "desktop": desktop.evidence},
        )


class NativeAckVerifier:
    """Adapter from the native ack envelope to :class:`GlobalAdmission`.

    The signature matches ``infrastructure.native_sessions.ProofVerifier``:
    ``(payload, issued_at) -> decision-dict``. Every failure path denies.
    """

    def __init__(self, admission: GlobalAdmission) -> None:
        self._admission = admission

    def __call__(self, payload: dict[str, Any], issued_at: str) -> dict[str, Any]:
        if not isinstance(issued_at, str) or not issued_at:
            return AdmissionDecision(False, ("命令缺少下发时间，无法校验准入证据",)).describe()
        try:
            issued = datetime.fromisoformat(issued_at.replace("Z", "+00:00"))
        except ValueError:
            return AdmissionDecision(False, ("命令下发时间格式无效",)).describe()
        if issued.tzinfo is None:
            return AdmissionDecision(False, ("命令下发时间缺少时区",)).describe()
        # The ack echoes the transaction its command was issued for; passing it
        # lets the desktop probe distinguish that transaction's own journal row
        # (the update itself) from real unfinished desktop work. A missing id
        # excludes nothing — fail-closed.
        transaction = payload.get("transactionId")
        return self._admission.evaluate(
            payload,
            command_issued_at=issued,
            active_transaction=transaction if isinstance(transaction, str) else "",
        ).describe()
