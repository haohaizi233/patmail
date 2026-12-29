"""Unified server-side post-ACK sync session receipt verifier (Phase 12.2-R / 12.3).

Single business-logic entry point shared by:
- Reconciliation (`telemetry_repo.py` -> `windowSyncEvidence`)
- Read-only window coverage API (`app/main.py` -> `GET /api/v1/analytics/window-coverage`)
- Operational alerting (`app/main.py` -> `POST /api/v1/ops/alerts/evaluate`)
- Strict pilot window observer (`deploy/observability/pilot.py`, consuming server verdict)
"""

from __future__ import annotations

from typing import Any

_SCHEDULED_TRIGGERS = frozenset({"scheduled", "alarm", "auto"})
_VALID_ROOT_TRIGGERS = frozenset({"scheduled", "manual", "catchup", "remote_command", "alarm", "auto"})

REASON_LABELS_ZH: dict[str, str] = {
    "verified": "计划业务上传已验证",
    "scheduled_empty_check": "无业务计划检查已验证",
    "no_batches": "窗口内无上传批次",
    "post_ack_receipt_missing": "已收业务批次，缺 ACK 后回执",
    "receipt_session_mismatch": "回执会话与最新批次不匹配",
    "legacy_batch_missing_session_id": "旧版批次缺会话号（证据不足）",
    "receipt_without_matching_batch": "仅收到回执，无对应业务批次",
    "manual_empty_check": "手动空检查不计计划覆盖",
    "remote_command_only": "仅存在远程同步批次，未完成自然计划窗口检查",
    "receipt_not_post_ack": "回执快照阶段非 after_ack_commit",
    "receipt_result_failed": "回执声明同步失败",
    "receipt_result_invalid": "回执结果字段非法",
    "receipt_missing_required_counts": "回执缺少必填队列计数",
    "cohort_watermark_mismatch": "批次与回执水位不一致",
    "policy_version_mismatch": "策略版本与预期不一致",
    "window_date_mismatch": "回执窗口日期与预期不一致",
    "window_bounds_mismatch": "回执窗口起止与预期不一致",
    "window_timezone_mismatch": "回执窗口时区与预期不一致",
    "receipt_permanent_rejections": "回执存在永久拒收事件",
    "queue_backlog_remaining": "回执显示仍有待传或在途积压",
    "cohort_quarantined_or_dead_letter": "目标集合存在隔离或死信事件",
    "queue_state_unknown": "回执队列状态未知",
    "cohort_target_zero_with_batch": "存在批次但回执目标数为零",
    "cohort_accounting_incomplete": "回执已确认数小于目标数",
    "cohort_accounting_inconsistent": "回执已确认数大于目标数",
    "cohort_target_exceeds_server_batches": "回执目标数超过服务端可证批次上界",
    "server_batch_zero_accepted": "服务端批次接收与去重均为 0（全部拒收），无法确认业务上传",
    "server_batch_evidence_missing": "服务端批次缺少可证接收计数（证据缺失）",
    "retry_chain_invalid": "重试会话引用的父会话不合法或归属不一致",
    "receipt_precedes_latest_batch": "回执接收时间早于目标会话最新批次",
    "receipt_trigger_root_contradiction": "回执 trigger 与 rootTrigger 来源矛盾",
    "receipt_content_conflict": "同会话回执发生内容冲突",
}


def reason_label_zh(code: str) -> str:
    return REASON_LABELS_ZH.get(code, code or "未知原因")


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


def _is_trigger_root_consistent(trigger: str | None, root_trigger: str | None) -> bool:
    """Reject contradictory trigger/rootTrigger combinations (e.g. manual + scheduled)."""
    t = str(trigger or "").strip().lower()
    r = str(root_trigger or "").strip().lower()
    if not r:
        return True
    if t == "retry":
        return r in _VALID_ROOT_TRIGGERS
    if t in _SCHEDULED_TRIGGERS:
        return r in _SCHEDULED_TRIGGERS
    if t == "manual":
        return r == "manual"
    if t == "catchup":
        return r == "catchup"
    if t == "remote_command":
        return r == "remote_command"
    return t == "unknown"


def _compute_sequence_span_bound(batches: list[dict[str, Any]]) -> int | None:
    """Merge overlapping [first_sequence, last_sequence] intervals to bound distinct events."""
    intervals: list[tuple[int, int]] = []
    for b in batches:
        fs = _opt_int(b.get("first_sequence"))
        ls = _opt_int(b.get("last_sequence"))
        if fs is None or ls is None or ls < fs:
            return None
        intervals.append((fs, ls))
    if not intervals:
        return None
    intervals.sort()
    merged_total = 0
    cur_start, cur_end = intervals[0]
    for start, end in intervals[1:]:
        if start <= cur_end + 1:
            if end > cur_end:
                cur_end = end
        else:
            merged_total += cur_end - cur_start + 1
            cur_start, cur_end = start, end
    merged_total += cur_end - cur_start + 1
    return merged_total


def _evaluate_empty_check_receipt(
    sess: dict[str, Any],
    *,
    expected_window_date: str | None = None,
    expected_window_start: str | None = None,
    expected_window_end: str | None = None,
    expected_timezone: str | None = None,
    expected_policy_revision: int | None = None,
) -> tuple[bool, str]:
    """Return (True, 'scheduled_empty_check') only when a batch-less receipt strictly proves a scheduled empty check."""
    if int(_opt_int(sess.get("conflict_count")) or 0) > 0 or bool(sess.get("conflict_detected")):
        return False, "receipt_content_conflict"
    if str(sess.get("queue_snapshot_stage") or "").strip() != "after_ack_commit":
        return False, "receipt_not_post_ack"
    raw_trig = str(sess.get("trigger") or "").strip().lower()
    raw_root = str(sess.get("root_trigger") or "").strip().lower()
    if not _is_trigger_root_consistent(raw_trig, raw_root):
        return False, "receipt_trigger_root_contradiction"
    eff_root = raw_root or raw_trig
    if eff_root == "manual":
        return False, "manual_empty_check"
    if eff_root not in _SCHEDULED_TRIGGERS:
        return False, "receipt_without_matching_batch"
    res_str = str(sess.get("result") or "").strip().lower()
    if res_str == "failed":
        return False, "receipt_result_failed"
    if res_str != "empty":
        return False, "receipt_without_matching_batch"
    c_target = _opt_int(sess.get("cohort_target_count"))
    c_acked = _opt_int(sess.get("cohort_acked_count"))
    c_pending = _opt_int(sess.get("cohort_pending_count"))
    pending = _opt_int(sess.get("pending_count"))
    in_flight = _opt_int(sess.get("in_flight_count"))
    perm_rej = _opt_int(sess.get("permanently_rejected_count")) or 0
    c_quar = _opt_int(sess.get("cohort_quarantined_count")) or 0
    dlq = _opt_int(sess.get("dead_letter_count")) or 0
    q_state = str(sess.get("queue_state") or "").strip().lower()
    if c_target is None or c_pending is None or pending is None or in_flight is None:
        return False, "receipt_missing_required_counts"
    if c_target != 0 or c_acked not in (0, None) or c_pending != 0 or pending != 0 or in_flight != 0:
        return False, "queue_backlog_remaining"
    if perm_rej > 0:
        return False, "receipt_permanent_rejections"
    if c_quar > 0 or dlq > 0:
        return False, "cohort_quarantined_or_dead_letter"
    if q_state not in ("drained", "cohort_drained"):
        return False, "queue_state_unknown"
    s_pol = _opt_int(sess.get("policy_revision"))
    if expected_policy_revision is not None and expected_policy_revision > 0 and s_pol != expected_policy_revision:
        return False, "policy_version_mismatch"
    s_wd = str(sess.get("window_date") or "").strip()
    if expected_window_date and s_wd and s_wd != expected_window_date:
        return False, "window_date_mismatch"
    s_tz = str(sess.get("window_timezone") or "").strip()
    if expected_timezone and s_tz and s_tz != expected_timezone:
        return False, "window_timezone_mismatch"
    s_ws = str(sess.get("window_start") or "").strip()
    s_we = str(sess.get("window_end") or "").strip()
    if (expected_window_start and s_ws and s_ws != expected_window_start) or (
        expected_window_end and s_we and s_we != expected_window_end
    ):
        return False, "window_bounds_mismatch"
    return True, "scheduled_empty_check"


def verify_window_sync_closure(
    batches: list[dict[str, Any]],
    sessions: list[dict[str, Any]],
    *,
    expected_window_date: str | None = None,
    expected_window_start: str | None = None,
    expected_window_end: str | None = None,
    expected_timezone: str | None = None,
    expected_policy_revision: int | None = None,
) -> dict[str, Any]:
    """Verify window sync closure from ordered batches & sessions (newest first).

    Fail-closed contract:
    - Never falls back from a newer target session to an older drained receipt.
    - Never matches a legacy batch missing `sync_session_id` to an arbitrary receipt.
    - Rejects contradictory trigger/rootTrigger, receipt conflicts, temporal inversion
      (receipt received before target session's latest batch), and target counts
      exceeding the server-provable accepted+duplicate upper bound.
    - Allows legitimate ACK-lost replays where events return as duplicate_count.
    - Distinguishes scheduled business upload verified vs scheduled empty check.
    """
    b_total = len(batches)
    sched_batches = [b for b in batches if effective_batch_trigger(b) in _SCHEDULED_TRIGGERS]
    remote_batches = [b for b in batches if effective_batch_trigger(b) == "remote_command"]
    b_sched = len(sched_batches)
    b_remote = len(remote_batches)
    b_retry_unknown = sum(1 for b in batches if effective_batch_trigger(b) == "retry")
    b_catchup = sum(1 for b in batches if effective_batch_trigger(b) == "catchup")
    b_manual = sum(1 for b in batches if effective_batch_trigger(b) == "manual")
    b_unknown = max(0, b_total - b_sched - b_remote - b_retry_unknown - b_catchup - b_manual)

    # Strictly inspect ONLY the latest batch in window; never reuse stale prior readings.
    raw_latest_q = batches[0].get("queue_remaining") if batches else None
    latest_q: int | None = _opt_int(raw_latest_q)

    # Partition sessions by source so remote_command / manual receipts never overwrite or mask scheduled checks.
    scheduled_sessions = [
        s
        for s in sessions
        if (str(s.get("root_trigger") or "").strip().lower() in _SCHEDULED_TRIGGERS)
        or (not s.get("root_trigger") and str(s.get("trigger") or "").strip().lower() in _SCHEDULED_TRIGGERS)
    ]

    focus_batches = sched_batches
    if not sched_batches and not scheduled_sessions:
        focus_batches = [b for b in batches if effective_batch_trigger(b) != "remote_command"]
    target_session_ids: list[str] = []
    for fb in focus_batches:
        sid = str(fb.get("sync_session_id") or "").strip()
        if sid and sid not in target_session_ids:
            target_session_ids.append(sid)

    if b_total == 0:
        trig_status = "no_batches"
    elif b_sched > 0:
        trig_status = "scheduled_verified"
    elif b_remote > 0 and b_manual == 0 and b_catchup == 0 and b_retry_unknown == 0:
        trig_status = "remote_command_only"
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
    provable_bound: int | None = None
    session_batch_count = 0
    latest_batch_us: int | None = None
    receipt_us: int | None = None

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
            legacy_batch_without_session = True
            reason = "legacy_batch_missing_session_id"
    elif scheduled_sessions or (sessions and b_remote == 0):
        cand_sessions = scheduled_sessions if scheduled_sessions else sessions
        matched_empty: dict[str, Any] | None = None
        first_fail_reason = "receipt_without_matching_batch"
        for idx, s in enumerate(cand_sessions):
            ok, empty_reason = _evaluate_empty_check_receipt(
                s,
                expected_window_date=expected_window_date,
                expected_window_start=expected_window_start,
                expected_window_end=expected_window_end,
                expected_timezone=expected_timezone,
                expected_policy_revision=expected_policy_revision,
            )
            if ok:
                matched_empty = s
                break
            if idx == 0:
                first_fail_reason = empty_reason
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
            reason = first_fail_reason
    elif b_remote > 0:
        reason = "remote_command_only"
        closure_kind = "remote_command_only"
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
        raw_trig = str(latest_sess.get("trigger") or "").strip().lower()
        raw_root = str(latest_sess.get("root_trigger") or "").strip().lower()
        post_ack_state = str(latest_sess.get("queue_state") or "unknown").strip().lower() or "unknown"
        post_ack_pending = _opt_int(latest_sess.get("pending_count"))
        post_ack_in_flight = _opt_int(latest_sess.get("in_flight_count"))
        post_ack_cohort_target = _opt_int(latest_sess.get("cohort_target_count"))
        post_ack_cohort_acked = _opt_int(latest_sess.get("cohort_acked_count"))
        post_ack_cohort_pending = _opt_int(latest_sess.get("cohort_pending_count"))
        post_ack_cohort_quar = _opt_int(latest_sess.get("cohort_quarantined_count")) or 0
        post_ack_dlq = _opt_int(latest_sess.get("dead_letter_count")) or 0
        post_ack_perm_rej = _opt_int(latest_sess.get("permanently_rejected_count")) or 0
        post_ack_root_trigger = raw_root or raw_trig or None
        post_ack_result = str(latest_sess.get("result") or "").strip().lower() or None
        receipt_us = _opt_int(latest_sess.get("received_at_us"))
        conflict_count = _opt_int(latest_sess.get("conflict_count")) or 0
        has_conflict = conflict_count > 0 or bool(latest_sess.get("conflict_detected"))

        if focus_batches:
            latest_focus = focus_batches[0]
            latest_sid = str(latest_focus.get("sync_session_id") or "").strip()
            linked_sids = {latest_sid}
            parent_refs = [
                str(latest_sess.get(ref_key) or "").strip()
                for ref_key in ("parent_sync_session_id", "retry_of_session_id")
                if str(latest_sess.get(ref_key) or "").strip()
            ]
            retry_chain_invalid = False
            if parent_refs:
                if raw_trig != "retry":
                    retry_chain_invalid = True
                else:
                    sess_org = str(latest_sess.get("organization_id") or "")
                    sess_inst = str(latest_sess.get("installation_id") or "")
                    sess_root = str(latest_sess.get("root_trigger") or "").strip().lower()
                    latest_focus_us = _opt_int(latest_focus.get("received_at_us"))
                    for ref_sid in parent_refs:
                        if ref_sid == latest_sid:
                            retry_chain_invalid = True
                            break
                        ref_batches = [b for b in batches if str(b.get("sync_session_id") or "").strip() == ref_sid]
                        for rb in ref_batches:
                            rb_org = str(rb.get("organization_id") or "")
                            rb_inst = str(rb.get("installation_id") or "")
                            rb_root = effective_batch_trigger(rb)
                            rb_us = _opt_int(rb.get("received_at_us"))
                            if sess_org and rb_org and rb_org != sess_org:
                                retry_chain_invalid = True
                                break
                            if sess_inst and rb_inst and rb_inst != sess_inst:
                                retry_chain_invalid = True
                                break
                            if sess_root and rb_root and rb_root != sess_root:
                                retry_chain_invalid = True
                                break
                            if latest_focus_us is not None and rb_us is not None and rb_us > latest_focus_us:
                                retry_chain_invalid = True
                                break
                        if retry_chain_invalid:
                            break
                        linked_sids.add(ref_sid)

            # Deduplicate session/retry-chain batches by batch_id
            seen_batch_ids: set[str] = set()
            session_batches: list[dict[str, Any]] = []
            for b in batches:
                b_sid = str(b.get("sync_session_id") or "").strip()
                bid = str(b.get("batch_id") or "")
                if b_sid in linked_sids and (not bid or bid not in seen_batch_ids):
                    if bid:
                        seen_batch_ids.add(bid)
                    session_batches.append(b)
            session_batch_count = len(session_batches)
            if session_batches:
                acc_dup_vals = [
                    (_opt_int(b.get("accepted_count")) or 0) + (_opt_int(b.get("duplicate_count")) or 0) for b in session_batches
                ]
                has_all_count_cols = all(
                    b.get("accepted_count") is not None or b.get("duplicate_count") is not None for b in session_batches
                )
                if has_all_count_cols:
                    raw_sum = sum(acc_dup_vals)
                    if raw_sum == 0:
                        provable_bound = 0
                    else:
                        seq_bound = _compute_sequence_span_bound(session_batches)
                        provable_bound = min(raw_sum, seq_bound) if seq_bound is not None else raw_sum
                ts_vals = [_opt_int(b.get("received_at_us")) or 0 for b in session_batches]
                max_b_us = max(ts_vals, default=0)
                if max_b_us > 0:
                    latest_batch_us = max_b_us

            b_hw = _opt_int(latest_focus.get("cohort_high_water_seq"))
            s_hw = _opt_int(latest_sess.get("cohort_high_water_seq"))
            b_pol = _opt_int(latest_focus.get("policy_revision"))
            s_pol = _opt_int(latest_sess.get("policy_revision"))
            s_wd = str(latest_sess.get("window_date") or "").strip()
            s_tz = str(latest_sess.get("window_timezone") or "").strip()
            s_ws = str(latest_sess.get("window_start") or "").strip()
            s_we = str(latest_sess.get("window_end") or "").strip()

            if has_conflict:
                reason = "receipt_content_conflict"
            elif retry_chain_invalid:
                reason = "retry_chain_invalid"
            elif stage != "after_ack_commit":
                reason = "receipt_not_post_ack"
            elif not _is_trigger_root_consistent(raw_trig, raw_root):
                reason = "receipt_trigger_root_contradiction"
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
            elif latest_batch_us is not None and receipt_us is not None and receipt_us > 0 and receipt_us < latest_batch_us:
                reason = "receipt_precedes_latest_batch"
            elif b_hw is not None and (s_hw is None or b_hw != s_hw):
                reason = "cohort_watermark_mismatch"
            elif (b_pol is not None and s_pol is not None and b_pol != s_pol) or (
                expected_policy_revision is not None and expected_policy_revision > 0 and s_pol != expected_policy_revision
            ):
                reason = "policy_version_mismatch"
            elif expected_window_date and s_wd and s_wd != expected_window_date:
                reason = "window_date_mismatch"
            elif expected_timezone and s_tz and s_tz != expected_timezone:
                reason = "window_timezone_mismatch"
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
            elif provable_bound is None:
                reason = "server_batch_evidence_missing"
            elif provable_bound == 0:
                reason = "server_batch_zero_accepted"
            elif post_ack_cohort_target > provable_bound:
                reason = "cohort_target_exceeds_server_batches"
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
        "remoteCommandBatchCount": b_remote,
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
        "sessionBatchCount": session_batch_count,
        "provableBatchEventBound": provable_bound,
        "latestBatchReceivedAtUs": latest_batch_us,
        "receiptReceivedAtUs": receipt_us,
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
        "receiptVerificationLabelZh": reason_label_zh(reason),
        "closureKind": closure_kind,
        "scheduledBusinessUploadVerified": scheduled_business_upload_verified,
        "scheduledEmptyVerified": scheduled_empty_verified,
        "scheduledCheckVerified": scheduled_check_verified,
        "latestPolicyRevision": latest_policy_rev,
    }
