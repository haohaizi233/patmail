"""Phase 12.5-R2 CR Remediation Regression Tests (CR-02 through CR-08).

Runs against both SQLite and PostgreSQL 16 via `@pytest.mark.dual_backend`.
"""

from __future__ import annotations

import runpy
import uuid
from pathlib import Path
from typing import Any

import pytest

from app.cli import main as cli_main
from app.core.database import backfill_outcome_item_counts_in_tx
from app.security.auth import detect_sensitive_event

_FIXTURES_MOD = runpy.run_path(str(Path(__file__).resolve().parent / "test_phase12_5_fixtures.py"))
_make_app = _FIXTURES_MOD["_make_app"]
_admin_hdrs = _FIXTURES_MOD["_admin_hdrs"]
_load_fixtures = _FIXTURES_MOD["_load_fixtures"]
_get_case = _FIXTURES_MOD["_get_case"]
_ingest_case = _FIXTURES_MOD["_ingest_case"]


def _dept_hdrs(dept: str | None, org: str = "O1") -> dict[str, str]:
    base = _admin_hdrs(org)
    if not dept:
        return base
    return {**base, "X-Role": "department_manager", "X-Department-Id": dept}


def _apply_res(client: Any, org: str, action: str, target_id: str, **options: Any) -> Any:
    return client.post(
        "/api/v1/admin/identity/resolutions",
        headers=_admin_hdrs(org),
        json={"action": action, "targetId": target_id, "reason": "phase12_5r2 regression", **options},
    )


@pytest.mark.dual_backend
def test_cr02_multi_org_department_pk_isolation(managed_db_url: str) -> None:
    _, client = _make_app(managed_db_url, "O1")
    fx = _load_fixtures()
    case = _get_case(fx, "F04")
    _ingest_case(client, fx, case)

    # Register same department_id "P" in O2 with a different name.
    resp = _apply_res(
        client,
        "O2",
        "register_department",
        "P",
        departmentId="P",
        deptName="Org2 Team P",
        parentDepartmentId="ROOT",
        sourceSystemId="large",
        externalDeptKey="P",
    )
    assert resp.status_code == 200, resp.text

    tree_o1 = client.get("/api/v1/analytics/department-tree", headers=_admin_hdrs("O1"))
    tree_o2 = client.get("/api/v1/analytics/department-tree", headers=_admin_hdrs("O2"))
    assert tree_o1.status_code == 200
    assert tree_o2.status_code == 200

    def _find_name(nodes: list[dict[str, Any]], dept_id: str) -> str | None:
        for n in nodes:
            if n.get("departmentId") == dept_id:
                return str(n.get("name"))
            found = _find_name(n.get("children") or [], dept_id)
            if found is not None:
                return found
        return None

    o1_p = _find_name(tree_o1.json().get("nodes") or [], "P")
    o2_p = _find_name(tree_o2.json().get("nodes") or [], "P")
    assert o1_p is not None and o1_p != "Org2 Team P"
    assert o2_p == "Org2 Team P"


@pytest.mark.dual_backend
@pytest.mark.parametrize("case_id", ["F02", "F05"])
def test_cr03_unified_business_department_authorization(managed_db_url: str, case_id: str) -> None:
    _, client = _make_app(managed_db_url, "O1")
    fx = _load_fixtures()
    case = _get_case(fx, case_id)
    _ingest_case(client, fx, case)

    params = {"from": "2026-12-28", "to": "2026-12-29"}
    # Device registration department OPS must not see business department P/Q runs.
    ops_hdrs = _dept_hdrs("OPS")
    ov_new = client.get("/api/v1/analytics/overview", headers=ops_hdrs, params=params).json()["current"]
    ov_old = client.get("/api/v1/metrics/overview", headers=ops_hdrs, params=params).json()
    wf_old = client.get("/api/v1/metrics/workflows", headers=ops_hdrs, params=params).json()["items"]
    rank_new = client.get("/api/v1/analytics/workflow-ranking", headers=ops_hdrs, params=params).json()["items"]
    cov = client.get("/api/v1/analytics/account-coverage", headers=ops_hdrs, params=params).json()
    dept_old = client.get("/api/v1/metrics/departments", headers=ops_hdrs, params=params).json()
    dept_new = client.get("/api/v1/analytics/departments", headers=ops_hdrs, params=params).json()["items"]

    assert ov_new["totalRuns"] == 0
    assert ov_old["totalRuns"] == 0
    assert ov_old["workflowStartCount"] == 0
    assert sum(int(i.get("runCount") or 0) for i in wf_old) == 0
    assert sum(int(i.get("runCount") or 0) for i in rank_new) == 0
    assert cov["executions"] == 0
    assert cov["activeAccounts"] == 0
    assert len(dept_old.get("items") or []) == 0
    assert all(int(i.get("runCount") or 0) == 0 and int(i.get("activeAccounts") or 0) == 0 for i in dept_new)

    # Business department P must agree between analytics/overview, metrics/overview, metrics/workflows, ranking.
    p_hdrs = _dept_hdrs("P")
    p_new = client.get("/api/v1/analytics/overview", headers=p_hdrs, params=params).json()["current"]
    p_old = client.get("/api/v1/metrics/overview", headers=p_hdrs, params=params).json()
    p_cov = client.get("/api/v1/analytics/account-coverage", headers=p_hdrs, params=params).json()
    assert p_new["totalRuns"] > 0
    assert p_old["totalRuns"] == p_new["totalRuns"]
    assert p_cov["executions"] == p_new["totalRuns"]


@pytest.mark.dual_backend
def test_cr04_rebuild_verify_only_detects_run_drift(
    managed_db_url: str,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    app, client = _make_app(managed_db_url, "O1")
    fx = _load_fixtures()
    case = _get_case(fx, "F02")
    orig_post = client.post

    def _poison_post(url: str, **kw: Any) -> Any:
        if url.endswith("/events/batch"):
            for ev in kw["json"]["events"]:
                if ev["actor"].get("subjectRef") == "ref_D1_B_large":
                    ev["actor"]["departmentObservationRef"] = "dobs_F02-G1"
        return orig_post(url, **kw)

    client.post = _poison_post  # type: ignore[method-assign]
    _ingest_case(client, fx, case)
    client.post = orig_post  # type: ignore[method-assign]

    # Simulate pre-12.5-R upgraded DB where B's poisoned events/outcomes/runs were wrongly attributed to P.
    with app.state.db.transaction(immediate=True) as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql(
                "UPDATE event_attributions SET business_department_id = 'P', department_state = 'resolved' "
                "WHERE organization_id = 'O1' AND subject_ref = 'ref_D1_B_large'"
            )
        )
        cur.execute(
            app.state.db.adapt_sql(
                "UPDATE business_outcome_facts SET business_department_id = 'P' "
                "WHERE organization_id = 'O1' AND event_id IN ("
                "SELECT event_id FROM event_attributions WHERE organization_id = 'O1' AND subject_ref = 'ref_D1_B_large')"
            )
        )
        cur.execute(
            app.state.db.adapt_sql(
                "UPDATE workflow_runs_v2 SET business_department_id = 'P', department_state = 'resolved' "
                "WHERE organization_id = 'O1' AND subject_ref = 'ref_D1_B_large'"
            )
        )

    p_hdrs = _dept_hdrs("P")
    params = {"from": "2026-12-28", "to": "2026-12-29"}
    before = client.get("/api/v1/analytics/account-coverage", headers=p_hdrs, params=params).json()
    assert before["executions"] == 15

    monkeypatch.setenv("TELEMETRY_DATABASE_URL", managed_db_url)
    capsys.readouterr()
    # First --verify-only MUST exit non-zero (drift detected) and must NOT mutate rows.
    rc_before = cli_main(["rebuild-attributions", "--org-id", "O1", "--verify-only"])
    assert rc_before != 0
    import json as _json

    verify_out = _json.loads(capsys.readouterr().out)
    assert verify_out["eventDriftCount"] == 60
    assert verify_out["outcomeDriftCount"] == 50
    assert verify_out["runDriftCount"] == 5
    still_before = client.get("/api/v1/analytics/account-coverage", headers=p_hdrs, params=params).json()
    assert still_before["executions"] == 15

    # Apply rebuild -> exit 0, then second --verify-only -> exit 0.
    rc_apply = cli_main(["rebuild-attributions", "--org-id", "O1"])
    assert rc_apply == 0
    after = client.get("/api/v1/analytics/account-coverage", headers=p_hdrs, params=params).json()
    assert after["executions"] == 10
    rc_after = cli_main(["rebuild-attributions", "--org-id", "O1", "--verify-only"])
    assert rc_after == 0


@pytest.mark.dual_backend
def test_cr05_idempotent_item_count_backfill_and_audit(managed_db_url: str, monkeypatch: pytest.MonkeyPatch) -> None:
    app, client = _make_app(managed_db_url, "O1")
    fx = _load_fixtures()
    case = _get_case(fx, "F08")
    orig_post = client.post

    def _summary_post(url: str, **kw: Any) -> Any:
        if url.endswith("/events/batch"):
            for ev in kw["json"]["events"]:
                if ev["eventType"] == "business.item.verified":
                    ev["metrics"]["itemCount"] = 25
        return orig_post(url, **kw)

    client.post = _summary_post  # type: ignore[method-assign]
    _ingest_case(client, fx, case, include_outcome_key=False)
    client.post = orig_post  # type: ignore[method-assign]

    db = app.state.db
    with db.transaction(immediate=True) as conn:
        cur = conn.cursor()
        # Simulate pre-CR05 rows: item_count reset to 1 and item_count_source cleared.
        cur.execute("UPDATE business_outcome_facts SET item_count = 1, item_count_source = NULL WHERE organization_id = 'O1'")
        stats1 = backfill_outcome_item_counts_in_tx(cur, db, org_id="O1")
        assert stats1["updatedRows"] == 4
        stats2 = backfill_outcome_item_counts_in_tx(cur, db, org_id="O1")
        assert stats2["updatedRows"] == 0

    cov = client.get(
        "/api/v1/analytics/account-coverage",
        headers=_admin_hdrs("O1"),
        params={"from": "2026-12-28", "to": "2026-12-29"},
    ).json()
    assert cov["verifiedRecords"] == 4
    assert cov["verifiedItemCount"] == 100
    assert cov["uniqueOutcomes"] is None

    monkeypatch.setenv("TELEMETRY_DATABASE_URL", managed_db_url)
    assert cli_main(["backfill-outcome-item-counts", "--org-id", "O1"]) == 0
    assert cli_main(["identity-audit", "--org-id", "O1"]) == 0


@pytest.mark.dual_backend
def test_cr06_revert_revision_compensates_timeline_and_review_observation(managed_db_url: str) -> None:
    _, client = _make_app(managed_db_url, "O1")
    fx = _load_fixtures()
    case = _get_case(fx, "F02")
    _ingest_case(client, fx, case)

    # Locate an account currently in department P.
    accts = client.get("/api/v1/analytics/accounts", headers=_admin_hdrs("O1")).json()["items"]
    p_acct = next(a["accountId"] for a in accts if a.get("currentDepartmentId") == "P")

    bind = _apply_res(client, "O1", "bind_department", p_acct, departmentId="Q", effectiveFrom="2026-12-29T02:00:00Z")
    assert bind.status_code == 200, bind.text
    rev_id = bind.json()["revisionId"]

    detail_mid = client.get(f"/api/v1/analytics/accounts/{p_acct}", headers=_admin_hdrs("O1")).json()
    assert detail_mid["currentDepartmentId"] == "Q"

    # Revert revision -> restores current dept P and open P history segment; records reverted row separately.
    rev = _apply_res(client, "O1", "revert_revision", rev_id)
    assert rev.status_code == 200, rev.text

    detail_after = client.get(f"/api/v1/analytics/accounts/{p_acct}", headers=_admin_hdrs("O1")).json()
    assert detail_after["currentDepartmentId"] == "P"
    assert any(h["department_id"] == "P" and h["valid_to"] is None for h in detail_after["departmentHistory"])
    assert len(detail_after.get("revertedDepartmentHistory") or []) == 1

    # Duplicate revert rejected with 409 REVISION_ALREADY_REVERTED.
    dup = _apply_res(client, "O1", "revert_revision", rev_id)
    assert dup.status_code == 409

    # Candidate observation review flow with preview_only returning affected counts.
    # Use a fresh org O_CAND for isolated candidate observation test.
    fx2 = _load_fixtures()
    case2 = _get_case(fx2, "F08")
    case2["groups"] = [{**g, "org": "O_CAND"} for g in case2["groups"]]
    orig_post = client.post

    def _cand_post(url: str, **kw: Any) -> Any:
        if url.endswith("/identity/observations"):
            for o in kw["json"]["observations"]:
                o["departmentObservation"]["method"] = "full_path_candidate"
        return orig_post(url, **kw)

    client.post = _cand_post  # type: ignore[method-assign]
    _ingest_case(client, fx2, case2, include_outcome_key=False)
    client.post = orig_post  # type: ignore[method-assign]

    issues = client.get("/api/v1/admin/identity/issues", headers=_admin_hdrs("O_CAND")).json()
    obs_issues = issues.get("departmentObservationIssues") or []
    assert len(obs_issues) >= 1
    obs_ref = obs_issues[0]["observation_ref"]
    obs_inst = obs_issues[0]["installation_id"]

    # Ensure dept P exists in O_CAND before approving observation into P.
    _apply_res(
        client,
        "O_CAND",
        "register_department",
        "P",
        departmentId="P",
        deptName="O_CAND Dept P",
        parentDepartmentId="ROOT",
        sourceSystemId="large",
        externalDeptKey="P",
    )

    cov_params = {"from": "2026-12-28", "to": "2026-12-29"}
    cov_before = client.get("/api/v1/analytics/account-coverage", headers=_dept_hdrs("P", "O_CAND"), params=cov_params).json()
    assert cov_before["executions"] == 0

    preview = _apply_res(
        client,
        "O_CAND",
        "review_department_observation",
        obs_ref,
        installationId=obs_inst,
        decision="approve",
        departmentId="P",
        previewOnly=True,
    )
    assert preview.status_code == 200, preview.text
    pj = preview.json()
    assert "affectedEvents" in pj and "affectedRuns" in pj

    applied = _apply_res(
        client,
        "O_CAND",
        "review_department_observation",
        obs_ref,
        installationId=obs_inst,
        decision="approve",
        departmentId="P",
        previewOnly=False,
    )
    assert applied.status_code == 200, applied.text
    obs_rev_id = applied.json()["revisionId"]

    cov_after = client.get("/api/v1/analytics/account-coverage", headers=_dept_hdrs("P", "O_CAND"), params=cov_params).json()
    assert cov_after["executions"] > 0

    reverted = _apply_res(client, "O_CAND", "revert_revision", obs_rev_id)
    assert reverted.status_code == 200, reverted.text
    cov_reverted = client.get("/api/v1/analytics/account-coverage", headers=_dept_hdrs("P", "O_CAND"), params=cov_params).json()
    assert cov_reverted["executions"] == 0

    dup_obs_rev = _apply_res(client, "O_CAND", "revert_revision", obs_rev_id)
    assert dup_obs_rev.status_code == 409


@pytest.mark.dual_backend
@pytest.mark.parametrize(
    ("mode", "expected_items", "expected_unique", "expected_cap"),
    [
        ("summary", 100, None, "unavailable"),
        ("summary_single_key", 100, None, "unavailable"),
        ("bad_key", 4, None, "unavailable"),
        ("valid", 4, 4, "full"),
    ],
)
def test_cr07_outcome_key_contract_and_dedup_capability(
    managed_db_url: str,
    mode: str,
    expected_items: int,
    expected_unique: int | None,
    expected_cap: str,
) -> None:
    _, client = _make_app(managed_db_url, "O1")
    fx = _load_fixtures()
    case = _get_case(fx, "F08")
    orig_post = client.post

    valid_keys = [
        "ok_v1_" + "13812345678a" + "b" * 52,
        "ok_v1_" + "a" * 20 + "15987654321" + "c" * 33,
        "ok_v1_" + "d" * 52 + "a18600001234",
        "ok_v1_" + "e" * 64,
    ]
    valid_idx = 0

    def _mode_post(url: str, **kw: Any) -> Any:
        nonlocal valid_idx
        if url.endswith("/events/batch"):
            for ev in kw["json"]["events"]:
                if ev["eventType"] != "business.item.verified":
                    continue
                if mode.startswith("summary"):
                    ev["metrics"]["itemCount"] = 25
                if mode == "summary_single_key":
                    ev["attributes"]["outcomeKey"] = "ok_v1_" + "a" * 64
                if mode == "bad_key":
                    ev["attributes"]["outcomeKey"] = "invalid!"
                if mode == "valid":
                    ev["attributes"]["outcomeKey"] = valid_keys[valid_idx % len(valid_keys)]
                    valid_idx += 1
        resp = orig_post(url, **kw)
        if url.endswith("/events/batch") and mode == "valid":
            assert resp.status_code == 200, resp.text
            assert resp.json()["rejectedEvents"] == [], resp.text
        return resp

    client.post = _mode_post  # type: ignore[method-assign]
    _ingest_case(client, fx, case, include_outcome_key=False)
    client.post = orig_post  # type: ignore[method-assign]

    cov = client.get(
        "/api/v1/analytics/account-coverage",
        headers=_admin_hdrs("O1"),
        params={"from": "2026-12-28", "to": "2026-12-29"},
    ).json()
    assert cov["verifiedRecords"] == 4
    assert cov["verifiedItemCount"] == expected_items
    assert cov["uniqueOutcomes"] == expected_unique
    assert cov["dedupCapability"] == expected_cap


def test_cr07_sensitive_phone_regex_ignores_hex_tokens_and_blocks_real_phones() -> None:
    hex_ok_events = [
        {
            "eventType": "business.item.verified",
            "attributes": {"outcomeKey": "ok_v1_" + "13812345678a" + "b" * 52},
        },
        {
            "eventType": "business.item.verified",
            "attributes": {"outcomeKey": "ok_v1_" + "a" * 20 + "15987654321" + "c" * 33},
        },
        {
            "eventType": "business.item.verified",
            "attributes": {"outcomeKey": "ok_v1_" + "d" * 52 + "a18600001234"},
        },
        {
            "eventType": "business.item.verified",
            "trace": {"traceId": "a13812345678b0000000000000000000"},
        },
        {
            "eventType": "business.item.verified",
            "workflow": {"runId": "run-f13912345678a"},
        },
    ]
    for ev in hex_ok_events:
        assert detect_sensitive_event(ev) is None, ev

    real_phone_reasons = [
        "13812345678",
        "联系人13812345678",
        "tel:13812345678",
        "user_13812345678",
    ]
    for reason in real_phone_reasons:
        detected = detect_sensitive_event(
            {"eventType": "business.item.verified", "attributes": {"reason": reason}}
        )
        assert detected == "sensitive_attribute_value:reason", (reason, detected)


@pytest.mark.dual_backend
def test_cr08_server_authorized_account_search_and_pagination(managed_db_url: str) -> None:
    _, client = _make_app(managed_db_url, "O1")
    fx = _load_fixtures()
    case = _get_case(fx, "F02")
    base = case["groups"][0].copy()
    base.pop("items", None)
    case["groups"] = []
    for i in range(201):
        who = f"U{i}"
        fx["syntheticSubjects"][who] = str(uuid.uuid5(uuid.NAMESPACE_DNS, f"synthetic{who}.invalid"))
        case["groups"].append({**base, "groupId": f"G{i}", "runCount": 1, "subject": who})
    _ingest_case(client, fx, case)

    # Paginate across 201 accounts without overlap.
    p1 = client.get("/api/v1/analytics/accounts", headers=_admin_hdrs("O1"), params={"page": 1, "pageSize": 200}).json()
    p2 = client.get("/api/v1/analytics/accounts", headers=_admin_hdrs("O1"), params={"page": 2, "pageSize": 200}).json()
    assert p1["total"] == 201
    assert len(p1["items"]) == 200
    assert len(p2["items"]) == 1
    target_acct = p2["items"][0]
    assert target_acct["accountId"] not in {i["accountId"] for i in p1["items"]}

    # Search directly for the 201st account inside authorized scope.
    found = client.get(
        "/api/v1/analytics/accounts",
        headers=_admin_hdrs("O1"),
        params={"q": target_acct["accountId"], "page": 1, "pageSize": 50},
    ).json()
    assert found["total"] == 1
    assert found["items"][0]["accountId"] == target_acct["accountId"]

    # Unauthorized department scope must not leak it via ?q=.
    denied = client.get(
        "/api/v1/analytics/accounts",
        headers=_dept_hdrs("Q"),
        params={"q": target_acct["accountId"], "page": 1, "pageSize": 50},
    ).json()
    assert denied["total"] == 0
    assert denied["items"] == []
