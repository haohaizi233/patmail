"""Unified server-side post-ACK sync session receipt verifier (Phase 12.2-R).

Shared by:
- Reconciliation (`telemetry_repo.py` -> `windowSyncEvidence`)
- Operational alerting (`app/main.py` -> `POST /api/v1/ops/alerts/evaluate`)
- Strict pilot window observer (`deploy/observability/pilot.py`, consuming the server verdict)
"""

from __future__ import annotations

from typing import Any

_SCHEDULED_TRIGGERS = frozenset({"scheduled", "alarm", "auto"})
_VALID_ROOT_TRIGGERS = frozenset({"scheduled", "manual", "catchup", "alarm", "auto"})


def effective_batch_trigger(batch: dict[str, Any]) -> str:
    """Resolve effective batch trigger, preserving root_trigger across retries."""
    raw_root = str(batch.get("root_trigger") or "").strip().lower()
    raw_trig = str(batch.get("sync_trigger") or "").strip().lower()
    if raw_trig == "retry" and raw_root in _VALID_ROOT_TRIGGERS:
        return raw_root
    return raw_trig or raw_root


def _opt_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _is_valid_empty_check_receipt(
    sess: dict[str, Any],
    *,
    expected_window_start: str | None = None,
    expected_window_end: str | None = None,
    expected_policy_revision: int | None = None,
) -> bool:
    """Return True only when a batch-less receipt strictly proves a scheduled empty check."""
    if str(sess.get("queue_snapshot_stage") or "").strip() != "after_ack_commit":
        return False
    s_root = str(sess.get("root_trigger") or sess.get("trigger") or "").strip().lower()
    if s_root not in _SCHEDULED_TRIGGERS:
        return False
    if str(sess.get("result") or "").strip().lower() != "empty":
        return False
    c_target = _opt_int(sess.get("cohort_target_count"))
    c_acked = _opt_int(sess.get("cohort_acked_count"))
    c_pending = _opt_int(sess.get("cohort_pending_count"))
    pending = _opt_int(sess.get("pending_count"))
    in_flight = _opt_int(sess.get("in_flight_count"))
    perm_rej = _opt_int(sess.get("permanently_rejected_count")) or 0
    c_quar = _opt_int(sess.get("cohort_quarantined_count")) or 0
    dlq = _opt_int(sess.get("dead_letter_count")) or 0
    q_state = str(sess.get("queue_state") or "").strip().lower()
    if c_target != 0 or c_acked not in (0, None) or c_pending != 0 or pending != 0 or in_flight != 0:
        return False
    if perm_rej > 0 or c_quar > 0 or dlq > 0:
        return False
    if q_state not in ("drained", "cohort_drained"):
        return False
    s_pol = _opt_int(sess.get("policy_revision"))
    if expected_policy_revision is not None and expected_policy_revision > 0 and s_pol != expected_policy_revision:
        return False
    s_ws = str(sess.get("window_start") or "").strip()
    s_we = str(sess.get("window_end") or "").strip()
    if expected_window_start and s_ws and s_ws != expected_window_start:
        return False
    return not (expected_window_end and s_we and s_we != expected_window_end)


def verify_window_sync_closure(
    batches: list[dict[str, Any]],
    sessions: list[dict[str, Any]],
    *,
    expected_window_start: str | None = None,
    expected_window_end: str | None = None,
    expected_policy_revision: int | None = None,
) -> dict[str, Any]:
    """Verify window sync closure from ordered batches & sessions (newest first).

    Fail-closed contract:
    - Never falls back from a newer target session to an older drained receipt.
    - Never matches a legacy batch missing `sync_session_id` to an arbitrary receipt.
    - Never accepts failed/invalid results, missing counts, watermark mismatches,
      quarantined/dead-letter/missing cohort targets, or incomplete ack accounting.
    - Distinguishes scheduled business upload verified vs scheduled empty check.
    """
    b_total = len(batches)
    sched_batches = [b for b in batches if effective_batch_trigger(b) in _SCHEDULED_TRIGGERS]
    b_sched = len(sched_batches)
    b_retry_unknown = sum(1 for b in batches if effective_batch_trigger(b) == "retry")
    b_catchup = sum(1 for b in batches if effective_batch_trigger(b) == "catchup")
    b_manual = sum(1 for b in batches if effective_batch_trigger(b) == "manual")
    b_unknown = max(0, b_total - b_sched - b_retry_unknown - b_catchup - b_manual)

    # Strictly inspect ONLY the latest batch in window; never reuse stale prior readings.
    raw_latest_q = batches[0].get("queue_remaining") if batches else None
    latest_q: int | None = _opt_int(raw_latest_q)

    focus_batches = sched_batches if sched_batches else batches
    target_session_ids: list[str] = []
    for fb in focus_batches:
        sid = str(fb.get("sync_session_id") or "").strip()
        if sid and sid not in target_session_ids:
            target_session_ids.append(sid)

    if b_total == 0:
        trig_status = "no_batches"
    elif b_sched > 0:
        trig_status = "scheduled_verified"
    elif b_manual > 0:
        trig_status = "manual_only"
    elif b_catchup > 0:
        trig_status = "catchup_only"
    elif b_retry_unknown > 0:
        trig_status = "retry_origin_unknown"
    else:
        trig_status = "trigger_missing"

    latest_sess: dict[str, Any] | None = None
    session_receipt_matched = False
    session_receipt_mismatch = False
    legacy_batch_without_session = False
    scheduled_empty_verified = False
    scheduled_business_upload_verified = False
    scheduled_check_verified = False
    post_ack_verified = False
    post_ack_cohort_drained: bool | None = None
    closure_kind = "none"
    reason = "no_batches"

    if focus_batches:
        latest_focus = focus_batches[0]
        latest_sid = str(latest_focus.get("sync_session_id") or "").strip()
        if latest_sid:
            by_sid = {str(s.get("sync_session_id") or "").strip(): s for s in sessions if s.get("sync_session_id")}
            matched = by_sid.get(latest_sid)
            if matched is not None:
                latest_sess = matched
                session_receipt_matched = True
            elif sessions:
                session_receipt_mismatch = True
                reason = "receipt_session_mismatch"
            else:
                reason = "post_ack_receipt_missing"
        else:
            # Legacy batch without sync_session_id: preserve diagnostics, never forge closure from another session.
            legacy_batch_without_session = True
            reason = "legacy_batch_missing_session_id"
    elif sessions:
        matched_empty = next(
            (
                s
                for s in sessions
                if _is_valid_empty_check_receipt(
                    s,
                    expected_window_start=expected_window_start,
                    expected_window_end=expected_window_end,
                    expected_policy_revision=expected_policy_revision,
                )
            ),
            None,
        )
        if matched_empty is not None:
            latest_sess = matched_empty
            session_receipt_matched = True
            scheduled_empty_verified = True
            scheduled_check_verified = True
            post_ack_verified = True
            post_ack_cohort_drained = True
            closure_kind = "scheduled_empty_check"
            reason = "scheduled_empty_check"
        else:
            reason = "receipt_without_matching_batch"
    else:
        reason = "no_batches"

    post_ack_state = "unknown"
    post_ack_pending: int | None = None
    post_ack_in_flight: int | None = None
    post_ack_cohort_target: int | None = None
    post_ack_cohort_acked: int | None = None
    post_ack_cohort_pending: int | None = None
    post_ack_perm_rej = 0
    post_ack_root_trigger: str | None = None
    post_ack_result: str | None = None

    if latest_sess is not None and session_receipt_matched:
        stage = str(latest_sess.get("queue_snapshot_stage") or "").strip()
        post_ack_state = str(latest_sess.get("queue_state") or "unknown").strip().lower() or "unknown"
        post_ack_pending = _opt_int(latest_sess.get("pending_count"))
        post_ack_in_flight = _opt_int(latest_sess.get("in_flight_count"))
        post_ack_cohort_target = _opt_int(latest_sess.get("cohort_target_count"))
        post_ack_cohort_acked = _opt_int(latest_sess.get("cohort_acked_count"))
        post_ack_cohort_pending = _opt_int(latest_sess.get("cohort_pending_count"))
        post_ack_cohort_quar = _opt_int(latest_sess.get("cohort_quarantined_count")) or 0
        post_ack_dlq = _opt_int(latest_sess.get("dead_letter_count")) or 0
        post_ack_perm_rej = _opt_int(latest_sess.get("permanently_rejected_count")) or 0
        post_ack_root_trigger = str(latest_sess.get("root_trigger") or latest_sess.get("trigger") or "").strip().lower() or None
        post_ack_result = str(latest_sess.get("result") or "").strip().lower() or None

        if focus_batches:
            latest_focus = focus_batches[0]
            b_hw = _opt_int(latest_focus.get("cohort_high_water_seq"))
            s_hw = _opt_int(latest_sess.get("cohort_high_water_seq"))
            b_pol = _opt_int(latest_focus.get("policy_revision"))
            s_pol = _opt_int(latest_sess.get("policy_revision"))
            s_ws = str(latest_sess.get("window_start") or "").strip()
            s_we = str(latest_sess.get("window_end") or "").strip()

            if stage != "after_ack_commit":
                reason = "receipt_not_post_ack"
            elif post_ack_result == "failed":
                reason = "receipt_result_failed"
            elif post_ack_result != "synced":
                reason = "receipt_result_invalid"
            elif (
                post_ack_cohort_target is None
                or post_ack_cohort_acked is None
                or post_ack_cohort_pending is None
                or post_ack_pending is None
                or post_ack_in_flight is None
            ):
                reason = "receipt_missing_required_counts"
            elif b_hw is not None and (s_hw is None or b_hw != s_hw):
                reason = "cohort_watermark_mismatch"
            elif (b_pol is not None and s_pol is not None and b_pol != s_pol) or (
                expected_policy_revision is not None and expected_policy_revision > 0 and s_pol != expected_policy_revision
            ):
                reason = "policy_version_mismatch"
            elif (expected_window_start and s_ws and s_ws != expected_window_start) or (
                expected_window_end and s_we and s_we != expected_window_end
            ):
                reason = "window_bounds_mismatch"
            elif post_ack_perm_rej > 0:
                reason = "receipt_permanent_rejections"
            elif (
                post_ack_state == "backlog_remaining"
                or post_ack_cohort_pending > 0
                or post_ack_in_flight > 0
                or (post_ack_state != "cohort_drained" and post_ack_pending > 0)
            ):
                reason = "queue_backlog_remaining"
            elif post_ack_cohort_quar > 0 or post_ack_dlq > 0:
                reason = "cohort_quarantined_or_dead_letter"
            elif post_ack_state not in ("drained", "cohort_drained"):
                reason = "queue_state_unknown"
            elif post_ack_cohort_target < 1:
                reason = "cohort_target_zero_with_batch"
            elif post_ack_cohort_acked < post_ack_cohort_target:
                reason = "cohort_accounting_incomplete"
            elif post_ack_cohort_acked > post_ack_cohort_target:
                reason = "cohort_accounting_inconsistent"
            else:
                post_ack_verified = True
                post_ack_cohort_drained = True
                reason = "verified"
                if b_sched > 0 and (post_ack_root_trigger in _SCHEDULED_TRIGGERS):
                    scheduled_business_upload_verified = True
                    scheduled_check_verified = True
                    closure_kind = "scheduled_business_upload"
                elif post_ack_root_trigger == "manual":
                    closure_kind = "manual_only"
                elif post_ack_root_trigger == "catchup":
                    closure_kind = "catchup_only"
                else:
                    closure_kind = "non_scheduled_verified"

            if not post_ack_verified:
                post_ack_cohort_drained = False

    latest_policy_rev: int | None
    if latest_sess is not None and post_ack_verified and _opt_int(latest_sess.get("policy_revision")) is not None:
        latest_policy_rev = _opt_int(latest_sess.get("policy_revision"))
    elif focus_batches and _opt_int(focus_batches[0].get("policy_revision")) is not None:
        latest_policy_rev = _opt_int(focus_batches[0].get("policy_revision"))
    else:
        latest_policy_rev = None

    return {
        "batchCount": b_total,
        "scheduledBatchCount": b_sched,
        "catchupBatchCount": b_catchup,
        "manualBatchCount": b_manual,
        "unknownTriggerBatchCount": b_unknown + b_retry_unknown,
        "hasScheduledSync": b_sched > 0,
        "manualOnly": b_total > 0 and b_manual > 0 and b_sched == 0,
        "triggerEvidenceStatus": trig_status,
        "latestQueueRemaining": latest_q,
        "preSendQueueRemaining": latest_q,
        "queueState": "unknown" if latest_q is None else ("drained" if latest_q == 0 else "backlog_remaining"),
        "targetSessionIds": target_session_ids,
        "matchedSessionId": str(latest_sess.get("sync_session_id")) if (latest_sess and session_receipt_matched) else None,
        "sessionReceiptMatched": session_receipt_matched,
        "sessionReceiptMismatch": session_receipt_mismatch,
        "legacyBatchWithoutSession": legacy_batch_without_session,
        "windowSessionCount": len(sessions),
        "postAckReceiptVerified": post_ack_verified,
        "postAckQueueState": post_ack_state,
        "postAckPendingCount": post_ack_pending,
        "postAckInFlightCount": post_ack_in_flight,
        "postAckCohortTargetCount": post_ack_cohort_target,
        "postAckCohortAckedCount": post_ack_cohort_acked,
        "postAckCohortPendingCount": post_ack_cohort_pending,
        "postAckCohortDrained": post_ack_cohort_drained,
        "postAckPermanentRejections": post_ack_perm_rej,
        "postAckRootTrigger": post_ack_root_trigger,
        "postAckResult": post_ack_result,
        "postAckSnapshotAt": latest_sess.get("queue_snapshot_at") if (latest_sess and post_ack_verified) else None,
        "receiptVerificationReason": reason,
        "closureKind": closure_kind,
        "scheduledBusinessUploadVerified": scheduled_business_upload_verified,
        "scheduledEmptyVerified": scheduled_empty_verified,
        "scheduledCheckVerified": scheduled_check_verified,
        "latestPolicyRevision": latest_policy_rev,
    }
