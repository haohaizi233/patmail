"""Production admission wiring inside DesktopBackend.

The same verification code runs here as in production — only the evidence
sources are scripted. A command is accepted only when the extension's audited
proof is complete and fresh *and* every desktop-side writer is silent.
"""

import json
from datetime import UTC, datetime, timedelta
from threading import Thread
from time import monotonic, sleep

from patmail_desktop.application.admission import REQUIRED_WRITER_SLOTS
from patmail_desktop.application.install_flow import InstallReport
from patmail_desktop.bootstrap.backend import DesktopBackend
from patmail_desktop.domain.errors import ErrorCode
from patmail_desktop.domain.models import UpdateState
from patmail_desktop.infrastructure.browser_automation.capabilities import OperationResult

EXTENSION = "a" * 32


def test_admission_failure_explains_old_bridge_without_exposing_scope():
    report = InstallReport(
        steps=[
            OperationResult.failure(
                "business_admission",
                ErrorCode.BUSINESS_ADMISSION_UNAVAILABLE,
                diagnostics="wal_unknown:file-query:private-scope:; audit_unavailable:automation_jobs",
            )
        ]
    )
    result = DesktopBackend._classify_report(report)
    assert "自动化任务审核" in result["userMessage"]
    assert "修复版扩展" in result["nextStep"]
    assert "private-scope" not in result["userMessage"]


def live_evidence(**overrides):
    payload = {
        "auditedAt": (datetime.now(UTC) - timedelta(seconds=2)).isoformat(),
        "walHeads": {slot: [] for slot in REQUIRED_WRITER_SLOTS},
        "downloadsInProgress": 0,
        "automationJobsActive": 0,
        "extensionVersion": "2.0.0",
    }
    payload.update(overrides)
    return payload


def bind(backend, extension_id=EXTENSION):
    target = backend.root / "current"
    target.mkdir(parents=True, exist_ok=True)
    (target / "manifest.json").write_text(
        json.dumps({"manifest_version": 3, "name": "PatMail", "version": "2.0.0"}),
        encoding="utf-8",
    )
    backend.invoke("bind", {"path": str(target), "extension_id": extension_id})
    return target


def open_session(backend, extension_id=EXTENSION):
    reply = backend.native_message(
        {
            "extensionId": extension_id,
            "protocolVersion": 2,
            "command": "hello",
            "payload": {"extensionVersion": "2.0.0"},
        }
    )
    assert reply["ok"] is True
    return str(reply["sessionNonce"])


def native(backend, command, payload):
    return backend.native_message(
        {"extensionId": EXTENSION, "protocolVersion": 2, "command": command, "payload": payload}
    )


def run_command(backend, nonce, ack_evidence, transaction_id="txn-1"):
    """One prepare() round-trip through the real coordinator + verifier."""
    outcome = {}

    def worker():
        try:
            backend.coordinator.prepare(transaction_id)
            outcome["status"] = "accepted"
        except (ConnectionError, ValueError) as error:
            outcome["status"] = "rejected"
            outcome["detail"] = str(error)

    thread = Thread(target=worker)
    thread.start()
    envelope, pending = None, []
    deadline = monotonic() + 3
    while not pending and monotonic() < deadline:
        pending = native(backend, "poll_commands", {"sessionNonce": nonce}).get("commands") or []
        sleep(0.01)
    assert pending, "the queued command must reach the extension"
    envelope = pending[0]
    reply = native(
        backend,
        "ack_command",
        {
            "sessionNonce": nonce,
            "commandId": envelope["commandId"],
            "transactionId": envelope["transactionId"],
            "status": "accepted",
            **ack_evidence,
        },
    )
    assert reply["ok"] is True
    thread.join(4)
    assert not thread.is_alive(), "the command exchange must complete"
    return outcome


def bound_backend(tmp_path):
    backend = DesktopBackend(tmp_path)
    bind(backend)
    nonce = open_session(backend)
    return backend, nonce


def test_complete_silent_proof_admits_the_command(tmp_path):
    backend, nonce = bound_backend(tmp_path)
    outcome = run_command(backend, nonce, live_evidence())
    assert outcome["status"] == "accepted"


def test_pending_writers_in_the_ack_keep_the_command_denied(tmp_path):
    backend, nonce = bound_backend(tmp_path)
    evidence = live_evidence()
    evidence["walHeads"]["file-mail"] = [{"scope": "mail:9", "state": "pending", "at": 1.0}]
    outcome = run_command(backend, nonce, evidence)
    assert outcome["status"] == "rejected"
    assert "未完成写入：file-mail:mail:9" in outcome["detail"]


def test_desktop_side_writers_block_admission_too(tmp_path):
    backend, nonce = bound_backend(tmp_path)
    with backend._jobs.running():
        outcome = run_command(backend, nonce, live_evidence())
    assert outcome["status"] == "rejected"
    assert "自动化作业" in outcome["detail"]


def test_real_native_admission_excludes_only_the_requesting_job(tmp_path):
    backend, nonce = bound_backend(tmp_path)
    with backend._jobs.running("uninstall-transaction"):
        result = run_command(backend, nonce, live_evidence(), transaction_id="uninstall-transaction")
        assert result["status"] == "accepted"
        with backend._jobs.running("other-transaction"):
            result = run_command(backend, nonce, live_evidence(), transaction_id="uninstall-transaction")
            assert result["status"] == "rejected"


def pend_row(backend, key="row-1"):
    row = {"id": key, "target": str(backend.root / "current")}
    backend.db.save(row, UpdateState.STAGING, "test")
    return row


def test_the_requesting_transaction_is_never_its_own_debt(tmp_path):
    """The journal row of the transaction that *commands* the browser is the
    update itself — it must never be counted as unfinished desktop work
    (otherwise every update deadlocks against itself at WAITING_FOR_IDLE)."""
    backend, nonce = bound_backend(tmp_path)
    row = pend_row(backend)
    outcome = run_command(backend, nonce, live_evidence(), transaction_id=row["id"])
    assert outcome["status"] == "accepted"


def test_another_unfinished_transaction_still_denies(tmp_path):
    backend, nonce = bound_backend(tmp_path)
    pend_row(backend, "other-row")
    outcome = run_command(backend, nonce, live_evidence(), transaction_id="txn-1")
    assert outcome["status"] == "rejected"
    assert "未完成安装事务" in outcome["detail"]


def test_missing_or_stale_evidence_stays_denied(tmp_path):
    backend, nonce = bound_backend(tmp_path)
    outcome = run_command(backend, nonce, {})
    assert outcome["status"] == "rejected"
    assert "准入证据无效" in outcome["detail"]

    stale = live_evidence(auditedAt=(datetime.now(UTC) - timedelta(minutes=3)).isoformat())
    outcome = run_command(backend, nonce, stale)
    assert outcome["status"] == "rejected"
    assert "证据过期" in outcome["detail"]


def test_install_ready_reflects_the_real_preconditions(tmp_path):
    backend = DesktopBackend(tmp_path)
    status = backend.invoke("status", {})
    assert status["installReady"] is False
    assert "尚未绑定扩展" in status["installReadiness"]

    bind(backend)
    status = backend.invoke("status", {})
    assert status["installReady"] is False
    assert "已绑定扩展尚未建立有效会话" in status["installReadiness"]

    open_session(backend)
    status = backend.invoke("status", {})
    assert status["installReady"] is True
    assert status["installReadiness"] == []
    assert "准入前置已就绪" in status["browser"]

    with backend._jobs.running():
        status = backend.invoke("status", {})
        assert status["installReady"] is False
        assert any("自动化作业" in reason for reason in status["installReadiness"])


def test_v1_protocol_stays_fail_closed(tmp_path):
    backend = DesktopBackend(tmp_path)
    bind(backend)
    reply = backend.native_message(
        {
            "extensionId": EXTENSION,
            "protocolVersion": 1,
            "command": "hello",
            "payload": {"extensionVersion": "2.0.0"},
        }
    )
    assert reply["ok"] is True
    assert reply["businessReady"] is False
    status = backend.invoke("status", {})
    assert status["installReady"] is False
    assert any("旧版扩展协议" in reason for reason in status["installReadiness"])
