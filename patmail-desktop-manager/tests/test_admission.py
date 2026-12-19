"""Global business admission: the same verification code runs in production
and here — only the evidence *sources* are scripted."""

from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from time import monotonic, sleep

from patmail_desktop.application.admission import (
    REQUIRED_WRITER_SLOTS,
    DesktopQuiescence,
    GlobalAdmission,
    NativeAckVerifier,
    verify_extension_proof,
)
from patmail_desktop.application.install_flow import ActiveJobRegistry
from patmail_desktop.infrastructure.native_sessions import NativeSessions, PollingBrowserCoordinator

NOW = datetime(2026, 12, 18, 12, 0, 0, tzinfo=UTC)


def evidence(base=NOW, **overrides):
    wal_heads = {slot: [] for slot in REQUIRED_WRITER_SLOTS}
    wal_heads["workflow-write"] = [{"scope": "easy:42", "state": "completed", "at": 1.0}]
    payload = {
        "auditedAt": (base - timedelta(seconds=2)).isoformat(),
        "walHeads": wal_heads,
        "downloadsInProgress": 0,
        "automationJobsActive": 0,
        "extensionVersion": "2.0.0",
    }
    payload.update(overrides)
    return payload


def live_evidence(**overrides):
    """Fresh proof for paths that verify against the real clock."""
    return evidence(base=datetime.now(UTC), **overrides)


def decision_of(payload, *, issued_at=NOW - timedelta(seconds=5)):
    return verify_extension_proof(payload, now=NOW, command_issued_at=issued_at)


def test_complete_silent_proof_is_admitted():
    decision = decision_of(evidence())
    assert decision.admitted is True
    assert decision.reasons == ()
    assert decision.evidence["extensionVersion"] == "2.0.0"


def test_snapshot_is_only_admitted_for_known_checkpoint_slots():
    payload = evidence()
    payload["walHeads"]["file-query"] = [{"scope": "local", "state": "snapshot", "at": None}]
    assert decision_of(payload).admitted
    payload["walHeads"]["workflow-write"] = [{"scope": "write", "state": "snapshot", "at": None}]
    assert not decision_of(payload).admitted


def test_desktop_does_not_count_the_requesting_install_or_uninstall_as_another_job():
    jobs = ActiveJobRegistry()
    silence = DesktopQuiescence(
        pending_transactions=lambda _active: 0,
        active_downloads=lambda: 0,
        active_jobs=jobs.active_count,
    )
    with jobs.running("uninstall-transaction"):
        assert silence.probe("uninstall-transaction").admitted
        assert not silence.probe().admitted
        with jobs.running("other-transaction"):
            assert not silence.probe("uninstall-transaction").admitted
    assert silence.probe().admitted


def test_pending_write_anywhere_blocks_admission():
    payload = evidence()
    payload["walHeads"]["file-mail"] = [{"scope": "mail:9", "state": "pending", "at": 1.0}]
    decision = decision_of(payload)
    assert decision.admitted is False
    assert "未完成写入：file-mail:mail:9" in decision.reasons


def test_uncovered_writer_slots_block_admission():
    payload = evidence()
    del payload["walHeads"]["workflow-exec"]
    decision = decision_of(payload)
    assert decision.admitted is False
    assert any("未覆盖的写入槽位" in reason and "workflow-exec" in reason for reason in decision.reasons)


def test_unknown_head_state_is_not_silence():
    payload = evidence()
    payload["walHeads"]["mail-exec"] = [{"scope": "x", "state": "mystery", "at": None}]
    decision = decision_of(payload)
    assert decision.admitted is False
    assert any("无法确认的写入状态" in reason for reason in decision.reasons)


def test_stale_or_futuristic_evidence_is_refused():
    stale = decision_of(evidence(auditedAt=(NOW - timedelta(minutes=3)).isoformat()))
    assert stale.admitted is False
    assert any("证据过期" in reason for reason in stale.reasons)
    from_the_future = decision_of(evidence(auditedAt=(NOW + timedelta(minutes=5)).isoformat()))
    assert from_the_future.admitted is False


def test_audit_must_not_predate_the_command():
    payload = evidence(auditedAt=(NOW - timedelta(minutes=10)).isoformat())
    decision = verify_extension_proof(
        payload, now=NOW, command_issued_at=NOW - timedelta(seconds=5), max_age_seconds=3600
    )
    assert decision.admitted is False
    assert any("审计早于命令下发时间" in reason for reason in decision.reasons)


def test_downloads_and_automation_jobs_block():
    assert decision_of(evidence(downloadsInProgress=2)).admitted is False
    assert decision_of(evidence(automationJobsActive=1)).admitted is False


def test_malformed_evidence_denies_without_crashing():
    for payload in (
        {},
        {"auditedAt": "not-a-date"},
        {"auditedAt": "2026-12-18T12:00:00"},  # naive timestamp
        evidence(walHeads="nope"),
        evidence(walHeads={"workflow-write": [{"scope": 5, "state": "completed"}]}),
        evidence(downloadsInProgress=True),
        evidence(downloadsInProgress=-1),
        evidence(automationJobsActive="0"),
        evidence(extensionVersion=""),
    ):
        decision = decision_of(payload)
        assert decision.admitted is False
        assert decision.reasons


def test_desktop_quiescence_requires_all_sources_silent():
    quiescence = DesktopQuiescence(
        pending_transactions=lambda _active: 0, active_downloads=lambda: 0, active_jobs=lambda _active: 0
    )
    assert quiescence.probe().admitted is True
    busy = DesktopQuiescence(
        pending_transactions=lambda _active: 1, active_downloads=lambda: 2, active_jobs=lambda _active: 0
    )
    decision = busy.probe()
    assert decision.admitted is False
    assert len(decision.reasons) == 2

    def broken(_active):
        raise RuntimeError("source unavailable")

    assert (
        DesktopQuiescence(
            pending_transactions=broken, active_downloads=lambda: 0, active_jobs=lambda _active: 0
        )
        .probe()
        .admitted
        is False
    )


def test_global_admission_combines_both_proofs():
    admission = GlobalAdmission(
        DesktopQuiescence(
            pending_transactions=lambda _active: 1, active_downloads=lambda: 0, active_jobs=lambda _active: 0
        )
    )
    busy_desktop = admission.evaluate(evidence(), command_issued_at=NOW - timedelta(seconds=5), now=NOW)
    assert busy_desktop.admitted is False
    assert busy_desktop.reasons == ("桌面侧仍有 1 个未完成安装事务",)

    silent = GlobalAdmission(
        DesktopQuiescence(
            pending_transactions=lambda _active: 0, active_downloads=lambda: 0, active_jobs=lambda _active: 0
        )
    )
    payload = evidence()
    payload["walHeads"]["billing-desk"] = [{"scope": "b", "state": "pending"}]
    both = silent.evaluate(payload, command_issued_at=NOW - timedelta(seconds=5), now=NOW)
    assert both.admitted is False
    assert both.reasons == ("未完成写入：billing-desk:b",)


def silent_verifier():
    quiescence = DesktopQuiescence(
        pending_transactions=lambda _active: 0, active_downloads=lambda: 0, active_jobs=lambda _active: 0
    )
    return NativeAckVerifier(GlobalAdmission(quiescence))


def test_native_ack_verifier_requires_a_wellformed_issued_at():
    verifier = silent_verifier()
    payload = live_evidence()
    now_iso = datetime.now(UTC).isoformat()
    for issued_at in ("", "garbage", "2026-12-18T12:00:00"):
        decision = verifier(payload, issued_at)
        assert decision["admitted"] is False
    assert verifier(payload, now_iso)["admitted"] is True


def test_the_ack_transaction_excludes_only_its_own_journal_row():
    """The transaction id echoed by the ack tells the desktop probe which
    pending journal row is the requesting update itself. Anything else —
    including a missing id — stays counted and denies (fail-closed)."""
    quiescence = DesktopQuiescence(
        pending_transactions=lambda active: 0 if active == "row-7" else 1,
        active_downloads=lambda: 0,
        active_jobs=lambda _active: 0,
    )
    verifier = NativeAckVerifier(GlobalAdmission(quiescence))
    now_iso = datetime.now(UTC).isoformat()
    mine = {**live_evidence(), "transactionId": "row-7"}
    assert verifier(mine, now_iso)["admitted"] is True
    other = {**live_evidence(), "transactionId": "row-elsewhere"}
    decision = verifier(other, now_iso)
    assert decision["admitted"] is False
    assert "未完成安装事务" in decision["reasons"][0]
    assert verifier(dict(live_evidence()), now_iso)["admitted"] is False


def run_command_exchange(verifier, ack_payload):
    """Full session round trip: hello → request → poll → ack → result."""
    sessions = NativeSessions(verifier)
    extension = "a" * 32
    hello = sessions.receive(extension, "hello", {"extensionVersion": "2.0.0"})
    nonce = str(hello["sessionNonce"])
    with ThreadPoolExecutor(max_workers=1) as pool:
        command = pool.submit(sessions.request, extension, "prepare", "transaction-a", 2)
        pending = []
        deadline = monotonic() + 1
        while not pending and monotonic() < deadline:
            pending = sessions.receive(extension, "poll_commands", {"sessionNonce": nonce})["commands"]
            sleep(0.01)
        assert pending, "command must reach the extension"
        sessions.receive(
            extension,
            "ack_command",
            {
                "sessionNonce": nonce,
                "commandId": pending[0]["commandId"],
                "transactionId": "transaction-a",
                **ack_payload,
            },
        )
        return command.result()


def test_verified_accepted_ack_admits_the_command():
    result = run_command_exchange(silent_verifier(), {"status": "accepted", **live_evidence()})
    assert result["status"] == "accepted"
    assert result["admission"]["admitted"] is True


def test_accepted_ack_without_proof_is_still_rejected():
    result = run_command_exchange(silent_verifier(), {"status": "accepted"})
    assert result["status"] == "rejected"
    assert "准入证据无效" in result["detail"]


def test_accepted_ack_with_pending_write_is_rejected():
    payload = live_evidence()
    payload["walHeads"]["file-query"] = [{"scope": "q", "state": "pending"}]
    result = run_command_exchange(silent_verifier(), {"status": "accepted", **payload})
    assert result["status"] == "rejected"
    assert "未完成写入：file-query:q" in result["detail"]


def test_unwired_verifier_never_admits():
    result = run_command_exchange(None, {"status": "accepted", **live_evidence()})
    assert result["status"] == "rejected"
    assert "未接线" in result["detail"]


def _exchange(sessions, extension, nonce, call):
    """Drive one coordinator command and answer it like a live extension."""
    with ThreadPoolExecutor(max_workers=1) as pool:
        command = pool.submit(call)
        pending = []
        deadline = monotonic() + 2
        while not pending and monotonic() < deadline:
            pending = sessions.receive(extension, "poll_commands", {"sessionNonce": nonce})["commands"]
            sleep(0.01)
        assert pending, "command must reach the extension"
        sessions.receive(
            extension,
            "ack_command",
            {
                "sessionNonce": nonce,
                "commandId": pending[0]["commandId"],
                "transactionId": pending[0]["transactionId"],
                "status": "accepted",
                **live_evidence(),
            },
        )
        return command.result()


def test_coordinator_follows_the_verified_result():
    sessions = NativeSessions(silent_verifier())
    extension = "a" * 32
    hello = sessions.receive(extension, "hello", {"extensionVersion": "2.0.0"})
    nonce = str(hello["sessionNonce"])
    coordinator = PollingBrowserCoordinator(sessions, lambda: extension, health_budget=0.3)
    _exchange(sessions, extension, nonce, lambda: coordinator.prepare("txn-1"))
    # health is never claimed before the extension reloaded under observation
    assert coordinator.healthy("2.0.0") is False
    _exchange(sessions, extension, nonce, lambda: coordinator.reload("txn-1"))
    # a lingering pre-reload session is not health evidence
    assert coordinator.healthy("2.0.0") is False
    # the reloaded worker re-handshakes; only then can health be proven
    hello = sessions.receive(extension, "hello", {"extensionVersion": "2.0.0"})
    nonce = str(hello["sessionNonce"])
    assert coordinator.healthy("2.0.0") is True
    assert coordinator.healthy("9.9.9") is False


def test_a_touching_pre_reload_session_never_proves_health():
    """Even when the pre-reload session keeps answering (its last polls and
    heartbeats advance ``seen_at``), it is still the runtime the reload was
    meant to replace — only a session *established* after the reload proves
    health. Otherwise a broken release would be reported healthy on residue."""
    sessions = NativeSessions(silent_verifier())
    extension = "a" * 32
    hello = sessions.receive(extension, "hello", {"extensionVersion": "2.0.0"})
    nonce = str(hello["sessionNonce"])
    coordinator = PollingBrowserCoordinator(sessions, lambda: extension, health_budget=0.3)
    _exchange(sessions, extension, nonce, lambda: coordinator.reload("txn-1"))
    sessions.receive(extension, "heartbeat", {"sessionNonce": nonce})
    assert coordinator.healthy("2.0.0") is False


def test_stale_version_never_passes_health_after_reload():
    sessions = NativeSessions(silent_verifier())
    extension = "a" * 32
    sessions.receive(extension, "hello", {"extensionVersion": "1.0.0"})
    coordinator = PollingBrowserCoordinator(sessions, lambda: extension, health_budget=0.2)
    coordinator._reloaded_at = monotonic()
    assert coordinator.healthy("1.0.0") is False
