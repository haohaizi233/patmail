"""Phase 12.5-R Remediation Regression Tests (R2, R3, R4, R5, R6).

Runs against both SQLite and PostgreSQL 16 via `@pytest.mark.dual_backend`.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH
from app.main import create_app

FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures" / "phase12_5_identity_fixtures.json"


def _make_app(db_url: str, org_id: str = "O1") -> tuple[Any, TestClient]:
    cfg = Settings(
        database_url=db_url,
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="test-key",
        allow_public_enroll=True,
        default_org_id=org_id,
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    return app, TestClient(app)


def _admin_hdrs(org_id: str = "O1", *, role: str = "system_admin", dept: str | None = None) -> dict[str, str]:
    h = {"X-Admin-Key": "test-key", "X-Org-Id": org_id, "X-Role": role}
    if dept:
        h["X-Department-Id"] = dept
    return h


def _setup_depts(client: TestClient, org_id: str = "O1") -> None:
    hdrs = _admin_hdrs(org_id)
    for did, name, parent in [("ROOT", "总部", None), ("P", "流程部", "ROOT"), ("Q", "涉外部", "ROOT")]:
        r = client.post(
            "/api/v1/admin/identity/resolutions",
            json={
                "action": "register_department",
                "targetId": did,
                "departmentId": did,
                "deptName": name,
                "parentDepartmentId": parent,
                "sourceSystemId": "large",
                "externalDeptKey": did,
                "reason": "phase12_5r init",
            },
            headers=hdrs,
        )
        assert r.status_code == 200, r.text


def _enroll(client: TestClient, inst_id: str, org_id: str = "O1", dept: str = "OPS") -> dict[str, str]:
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": dept}, headers=_admin_hdrs(org_id)).json()
    res = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": inst_id, "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.5.0"},
    )
    assert res.status_code == 200, res.text
    return {"Authorization": f"Bearer {res.json()['token']}"}


def _enable_remote_sync(client: TestClient, org_id: str = "O1") -> None:
    hdrs = _admin_hdrs(org_id)
    draft = client.post(
        "/api/v1/policies/draft",
        json={
            "policyId": "enterprise-default",
            "remoteSync": {
                "enabled": True,
                "pollIntervalMinutes": 30,
                "idleGraceSeconds": 120,
                "busyRecheckMinutes": 5,
                "defaultTtlMinutes": 240,
                "maxRetries": 3,
                "allowedCommandTypes": ["FLUSH_PENDING", "RECONCILE_RETAINED"],
            },
        },
        headers=hdrs,
    )
    assert draft.status_code == 200, draft.text
    rev = draft.json()["revision"]
    pub = client.post("/api/v1/policies/enterprise-default/publish", json={"revision": rev}, headers=hdrs)
    assert pub.status_code == 200, pub.text


@pytest.mark.dual_backend
def test_r4_config_and_batch_expose_identity_protocol_capabilities(managed_db_url: str) -> None:
    _, client = _make_app(managed_db_url)
    auth = _enroll(client, "inst-r4-cap")
    cfg_resp = client.get("/api/v1/telemetry/config", headers=auth)
    assert cfg_resp.status_code == 200, cfg_resp.text
    cfg_json = cfg_resp.json()
    assert cfg_json.get("supportsIdentityProtocol") is True
    assert "identity_scope_v1" in (cfg_json.get("protocolCapabilities") or [])

    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    now = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    batch_resp = client.post(
        "/api/v1/telemetry/events/batch",
        headers=auth,
        json={
            "protocolVersion": 1,
            "batchId": "b-r4-cap",
            "installationId": "inst-r4-cap",
            "firstSequence": 1,
            "lastSequence": 1,
            "catalogIdentityState": "known",
            "catalogSchemaVersion": cat["schemaVersion"],
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": "ev-r4-cap-1",
                    "installationId": "inst-r4-cap",
                    "sequence": 1,
                    "occurredAt": now,
                    "eventType": "workflow.started",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.5.0"},
                    "actor": {
                        "sourceSystemId": "large",
                        "subjectRef": "sref_cap",
                        "bindingVersion": 1,
                        "attributionState": "pending_mapping",
                    },
                    "workflow": {"workflowId": "publicationIntake", "runId": "run-r4-1"},
                    "trace": {"traceId": "trc-r4-1"},
                    "outcome": {"status": "started", "certainty": "not_applicable"},
                }
            ],
        },
    )
    assert batch_resp.status_code == 200, batch_resp.text
    assert "identity_scope_v1" in (batch_resp.json().get("serverProtocolCapabilities") or [])


@pytest.mark.dual_backend
def test_r2_r5_r6_mismatched_ref_candidate_visits_overview_and_item_counts(managed_db_url: str) -> None:
    import hashlib

    _, client = _make_app(managed_db_url)
    _setup_depts(client, "O1")
    _enable_remote_sync(client, "O1")
    auth = _enroll(client, "inst-shared-ops", dept="OPS")
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    base_dt = datetime(2026, 12, 28, 2, 0, 0, tzinfo=UTC)

    def skey(tag: str) -> str:
        return f"sub_v1_{hashlib.sha256(f'v1:O1:large:{tag}'.encode()).hexdigest()}"

    # Bind A -> P (direct_dept_id), B -> Q (direct_dept_id), C -> P (full_path_candidate = NOT authorized!)
    obs_resp = client.post(
        "/api/v1/telemetry/identity/observations",
        headers=auth,
        json={
            "observations": [
                {
                    "schemaVersion": 1,
                    "observationId": "obs-A",
                    "sourceSystemId": "large",
                    "subjectRef": "ref_A",
                    "sourceSubjectKey": skey("A"),
                    "bindingVersion": 1,
                    "observedAt": base_dt.isoformat().replace("+00:00", "Z"),
                    "departmentObservation": {"ref": "dobs_A_P", "sourceDepartmentKey": "P", "method": "direct_dept_id"},
                },
                {
                    "schemaVersion": 1,
                    "observationId": "obs-B",
                    "sourceSystemId": "large",
                    "subjectRef": "ref_B",
                    "sourceSubjectKey": skey("B"),
                    "bindingVersion": 1,
                    "observedAt": base_dt.isoformat().replace("+00:00", "Z"),
                    "departmentObservation": {"ref": "dobs_B_Q", "sourceDepartmentKey": "Q", "method": "direct_dept_id"},
                },
                {
                    "schemaVersion": 1,
                    "observationId": "obs-C",
                    "sourceSystemId": "large",
                    "subjectRef": "ref_C",
                    "sourceSubjectKey": skey("C"),
                    "bindingVersion": 1,
                    "observedAt": base_dt.isoformat().replace("+00:00", "Z"),
                    "departmentObservation": {"ref": "dobs_C_cand", "sourceDepartmentKey": "P", "method": "full_path_candidate"},
                },
            ]
        },
    )
    assert obs_resp.status_code == 200, obs_resp.text

    def make_run_events(
        prefix: str, seq_start: int, sref: str, dref: str, item_count: int = 1, ver_n: int = 1
    ) -> list[dict[str, Any]]:
        ts = (base_dt + timedelta(seconds=seq_start)).isoformat().replace("+00:00", "Z")
        actor = {
            "sourceSystemId": "large",
            "subjectRef": sref,
            "bindingVersion": 1,
            "departmentObservationRef": dref,
            "attributionState": "resolved",
        }
        evs: list[dict[str, Any]] = [
            {
                "schemaVersion": 1,
                "eventId": f"{prefix}-start",
                "installationId": "inst-shared-ops",
                "sequence": seq_start,
                "occurredAt": ts,
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.5.0"},
                "actor": actor,
                "workflow": {"workflowId": "publicationIntake", "runId": f"run-{prefix}"},
                "trace": {"traceId": f"trc-{prefix}"},
                "outcome": {"status": "started", "certainty": "not_applicable"},
            }
        ]
        for idx in range(ver_n):
            evs.append(
                {
                    "schemaVersion": 1,
                    "eventId": f"{prefix}-v-{idx}",
                    "installationId": "inst-shared-ops",
                    "sequence": seq_start + 1 + idx,
                    "occurredAt": ts,
                    "eventType": "business.item.verified",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.5.0"},
                    "actor": actor,
                    "workflow": {"workflowId": "publicationIntake", "runId": f"run-{prefix}"},
                    "trace": {"traceId": f"trc-{prefix}"},
                    "outcome": {"status": "success", "certainty": "confirmed"},
                    "metrics": {"itemCount": item_count},
                    "attributes": {
                        "metricId": "default",
                        "businessUnit": "publication_notice",
                        "measurementVersion": 1,
                        "operationId": f"op-{prefix}-{idx}",
                        "outcomeKey": f"ok_v1_{hashlib.sha256(f'{prefix}-{idx}'.encode()).hexdigest()[:32]}",
                        "operationSemantic": "verified_publication",
                        "businessPeriod": "2026-12",
                        "sourceSystemId": "large",
                    },
                }
            )
        evs.append(
            {
                "schemaVersion": 1,
                "eventId": f"{prefix}-end",
                "installationId": "inst-shared-ops",
                "sequence": seq_start + 1 + ver_n,
                "occurredAt": ts,
                "eventType": "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.5.0"},
                "actor": actor,
                "workflow": {"workflowId": "publicationIntake", "runId": f"run-{prefix}"},
                "trace": {"traceId": f"trc-{prefix}"},
                "outcome": {"status": "success", "durationMs": 200, "certainty": "confirmed"},
            }
        )
        return evs

    # A: 1 run with 4 verified events * itemCount=25 -> verifiedRecords=4, verifiedItemCount=100
    evs_a = make_run_events("A", 1, "ref_A", "dobs_A_P", item_count=25, ver_n=4)
    # B with mismatched dept ref pointing to A's dobs_A_P -> MUST NOT appear in P!
    evs_b_bad = make_run_events("Bbad", 10, "ref_B", "dobs_A_P", item_count=1, ver_n=2)
    # C with candidate dept obs -> MUST NOT appear in P!
    evs_c_cand = make_run_events("Ccand", 20, "ref_C", "dobs_C_cand", item_count=1, ver_n=3)
    # Q page visit -> MUST only appear for org & Q, NOT P/OPS/other workflow
    evs_q_visit = [
        {
            "schemaVersion": 1,
            "eventId": "visit-Q-1",
            "installationId": "inst-shared-ops",
            "sequence": 30,
            "occurredAt": (base_dt + timedelta(seconds=30)).isoformat().replace("+00:00", "Z"),
            "eventType": "workflow.opened",
            "severity": "info",
            "source": "extension",
            "release": {"extensionVersion": "2.5.0"},
            "actor": {
                "sourceSystemId": "large",
                "subjectRef": "ref_B",
                "bindingVersion": 1,
                "departmentObservationRef": "dobs_B_Q",
                "attributionState": "resolved",
            },
            "workflow": {"workflowId": "publicationIntake"},
            "trace": {"traceId": "trc-visit-q"},
            "attributes": {"visitId": "vq-1"},
        }
    ]
    all_evs = evs_a + evs_b_bad + evs_c_cand + evs_q_visit
    br = client.post(
        "/api/v1/telemetry/events/batch",
        headers=auth,
        json={
            "protocolVersion": 1,
            "batchId": "b-r2-r5-r6",
            "installationId": "inst-shared-ops",
            "firstSequence": min(e["sequence"] for e in all_evs),
            "lastSequence": max(e["sequence"] for e in all_evs),
            "catalogIdentityState": "known",
            "catalogSchemaVersion": cat["schemaVersion"],
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "events": all_evs,
        },
    )
    assert br.status_code == 200 and not br.json()["rejectedEvents"], br.text

    # R2 + R6: P manager sees ONLY A (1 account, 1 run, 4 verified records, 100 verified items, 0 Q visits)
    p_cov = client.get(
        "/api/v1/analytics/account-coverage?from=2026-12-28&to=2026-12-28",
        headers=_admin_hdrs(role="department_manager", dept="P"),
    ).json()
    assert p_cov["activeAccounts"] == 1
    assert p_cov["executions"] == 1
    assert p_cov["verifiedRecords"] == 4
    assert p_cov["verifiedItemCount"] == 100
    assert p_cov["pageVisits"] == 0

    # Q manager sees 1 visit from Q
    q_cov = client.get(
        "/api/v1/analytics/account-coverage?from=2026-12-28&to=2026-12-28",
        headers=_admin_hdrs(role="department_manager", dept="Q"),
    ).json()
    assert q_cov["pageVisits"] == 1

    # R5: Overview, trends, workflow detail, and error analytics parity between P, OPS, and org
    ov_p = client.get(
        "/api/v1/analytics/overview?from=2026-12-28&to=2026-12-28",
        headers=_admin_hdrs(role="department_manager", dept="P"),
    ).json()
    assert ov_p["current"]["totalRuns"] == 1
    assert ov_p["current"]["activeAccounts"] == 1

    ov_ops = client.get(
        "/api/v1/analytics/overview?from=2026-12-28&to=2026-12-28",
        headers=_admin_hdrs(role="department_manager", dept="OPS"),
    ).json()
    assert ov_ops["current"]["totalRuns"] == 0
    assert ov_ops["current"]["activeAccounts"] == 0

    trends_p = client.get(
        "/api/v1/analytics/trends?from=2026-12-28&to=2026-12-28&granularity=day",
        headers=_admin_hdrs(role="department_manager", dept="P"),
    ).json()
    day_p = next(pt for pt in trends_p["series"] if pt["bucket"] == "2026-12-28")
    assert day_p["totalRuns"] == 1
    assert day_p["activeAccounts"] == 1

    wf_p = client.get(
        "/api/v1/analytics/workflows/publicationIntake?from=2026-12-28&to=2026-12-28",
        headers=_admin_hdrs(role="department_manager", dept="P"),
    ).json()
    assert wf_p["workflow"]["runCount"] == 1
    assert wf_p["workflow"]["activeAccounts"] == 1

    wf_ops = client.get(
        "/api/v1/analytics/workflows/publicationIntake?from=2026-12-28&to=2026-12-28",
        headers=_admin_hdrs(role="department_manager", dept="OPS"),
    ).json()
    assert wf_ops["workflow"]["runCount"] == 0
    assert wf_ops["workflow"]["activeAccounts"] == 0

    errs_ops = client.get(
        "/api/v1/analytics/errors?from=2026-12-28&to=2026-12-28",
        headers=_admin_hdrs(role="department_manager", dept="OPS"),
    )
    assert errs_ops.status_code == 403, errs_ops.text

    errs_admin = client.get(
        "/api/v1/analytics/errors?from=2026-12-28&to=2026-12-28",
        headers=_admin_hdrs(role="system_admin"),
    )
    assert errs_admin.status_code == 200, errs_admin.text
    assert errs_admin.json()["summary"]["totalErrorEvents"] == 0

    # Remote sync preview for business_department P: department_manager without create_business_dept gets 403
    prev_dm = client.post(
        "/api/v1/admin/sync-commands/preview",
        headers=_admin_hdrs(role="department_manager", dept="P"),
        json={
            "type": "FLUSH_PENDING",
            "protocolVersion": 1,
            "target": {"kind": "business_department", "businessDepartmentId": "P", "includeDescendants": True},
            "filter": {"workflowIds": []},
            "reason": "scoped P check",
            "ttlMinutes": 60,
        },
    )
    assert prev_dm.status_code == 403, prev_dm.text

    # Admin remote sync preview for business_department P includes ONLY A's verified ref on shared OPS device
    prev_p = client.post(
        "/api/v1/admin/sync-commands/preview",
        headers=_admin_hdrs(role="system_admin"),
        json={
            "type": "FLUSH_PENDING",
            "protocolVersion": 1,
            "target": {"kind": "business_department", "businessDepartmentId": "P", "includeDescendants": True},
            "filter": {"workflowIds": []},
            "reason": "scoped P check",
            "ttlMinutes": 60,
        },
    )
    assert prev_p.status_code == 200, prev_p.text
    assert prev_p.json()["targetCount"] == 1

    # Admin preview for Q includes ONLY B/Q (0 since B's ref was mismatched and Q only had a visit event)
    prev_q = client.post(
        "/api/v1/admin/sync-commands/preview",
        headers=_admin_hdrs(role="system_admin"),
        json={
            "type": "FLUSH_PENDING",
            "protocolVersion": 1,
            "target": {"kind": "business_department", "businessDepartmentId": "Q", "includeDescendants": True},
            "filter": {"workflowIds": []},
            "reason": "mismatched Q excluded",
            "ttlMinutes": 60,
        },
    )
    assert prev_q.status_code == 200, prev_q.text
    assert prev_q.json()["targetCount"] == 1

    # R2: RECONCILE_RETAINED rejects forged/mismatched departmentObservationRef with 400 COMMAND_IDENTITY_SCOPE_VIOLATION
    rec_prv = client.post(
        "/api/v1/admin/sync-commands/preview",
        headers=_admin_hdrs(role="system_admin"),
        json={
            "type": "RECONCILE_RETAINED",
            "protocolVersion": 1,
            "target": {"kind": "business_department", "businessDepartmentId": "P", "includeDescendants": True},
            "filter": {"workflowIds": []},
            "reason": "reconcile forged ref check",
            "ttlMinutes": 60,
        },
    )
    assert rec_prv.status_code == 200, rec_prv.text
    rec_cmd = client.post(
        "/api/v1/admin/sync-commands",
        headers={**_admin_hdrs(role="system_admin"), "Idempotency-Key": "idem-r2-rec-forged"},
        json={
            "type": "RECONCILE_RETAINED",
            "protocolVersion": 1,
            "target": {"kind": "business_department", "businessDepartmentId": "P", "includeDescendants": True},
            "filter": {"workflowIds": []},
            "reason": "reconcile forged ref check",
            "ttlMinutes": 60,
            "previewVersion": rec_prv.json()["previewVersion"],
            "confirmLargeScope": True,
        },
    )
    assert rec_cmd.status_code == 200, rec_cmd.text
    cmd_id = rec_cmd.json()["commandId"]
    claim = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        headers=auth,
        json={
            "claimRequestId": "cr-r2-forged",
            "protocolVersion": 1,
            "supportedCommandTypes": ["RECONCILE_RETAINED"],
            "supportedCapabilities": ["identity_scope_v1"],
            "activity": {
                "businessState": "IDLE",
                "syncState": "IDLE",
                "activeRunCount": 0,
                "activeOperationCount": 0,
                "recoveryInProgress": False,
                "observedAt": base_dt.isoformat().replace("+00:00", "Z"),
            },
        },
    )
    assert claim.status_code == 200, claim.text
    lgen = claim.json()["leaseGeneration"]
    bad_rec = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd_id}/reconcile",
        headers=auth,
        json={
            "leaseGeneration": lgen,
            "pageIndex": 0,
            "eventRefs": [
                {
                    "eventId": "ev-forged-1",
                    "occurredAt": base_dt.isoformat().replace("+00:00", "Z"),
                    "sequence": 99,
                    "subjectRef": "ref_B",
                    "bindingVersion": 1,
                    "departmentObservationRef": "dobs_A_P",
                }
            ],
            "ackRetentionMs": 86_400_000,
        },
    )
    assert bad_rec.status_code == 400, bad_rec.text
    assert "COMMAND_IDENTITY_SCOPE_VIOLATION" in bad_rec.text


@pytest.mark.dual_backend
@pytest.mark.parametrize(
    "obs_order",
    [
        [("obs-tr-p", "dobs-day1-P", "P", 0), ("obs-tr-q", "dobs-day2-Q", "Q", 1)],
        [("obs-tr-q", "dobs-day2-Q", "Q", 1), ("obs-tr-p", "dobs-day1-P", "P", 0)],
    ],
)
def test_r3_same_device_transfer_order_independent(
    managed_db_url: str,
    obs_order: list[tuple[str, str, str, int]],
) -> None:
    import hashlib

    from app.repositories.identity_repo import rebuild_org_attributions_in_tx

    app, client = _make_app(managed_db_url)
    _setup_depts(client, "O1")
    auth = _enroll(client, "inst-transfer-1", dept="OPS")
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    skey = f"sub_v1_{hashlib.sha256(b'v1:O1:large:transfer-user').hexdigest()}"
    times = [
        datetime(2026, 12, 28, 1, 0, 0, tzinfo=UTC),
        datetime(2026, 12, 29, 1, 0, 0, tzinfo=UTC),
    ]

    # Send BOTH days' events FIRST (before identity observations arrive)
    evs: list[dict[str, Any]] = []
    seq = 1
    for day_idx, (ts, dref, run_n) in enumerate([(times[0], "dobs-day1-P", 4), (times[1], "dobs-day2-Q", 6)]):
        for r in range(run_n):
            rid = f"run-tr-{day_idx}-{r}"
            actor = {
                "sourceSystemId": "large",
                "subjectRef": "ref_tr_1",
                "bindingVersion": 1,
                "departmentObservationRef": dref,
                "attributionState": "pending_mapping",
            }
            rt = (ts + timedelta(seconds=r)).isoformat().replace("+00:00", "Z")
            evs.append(
                {
                    "schemaVersion": 1,
                    "eventId": f"{rid}-s",
                    "installationId": "inst-transfer-1",
                    "sequence": seq,
                    "occurredAt": rt,
                    "eventType": "workflow.started",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.5.0"},
                    "actor": actor,
                    "workflow": {"workflowId": "publicationIntake", "runId": rid},
                    "trace": {"traceId": f"trc-{rid}"},
                    "outcome": {"status": "started", "certainty": "not_applicable"},
                }
            )
            seq += 1
            evs.append(
                {
                    "schemaVersion": 1,
                    "eventId": f"{rid}-e",
                    "installationId": "inst-transfer-1",
                    "sequence": seq,
                    "occurredAt": rt,
                    "eventType": "workflow.completed",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.5.0"},
                    "actor": actor,
                    "workflow": {"workflowId": "publicationIntake", "runId": rid},
                    "trace": {"traceId": f"trc-{rid}"},
                    "outcome": {"status": "success", "durationMs": 100, "certainty": "confirmed"},
                }
            )
            seq += 1

    br = client.post(
        "/api/v1/telemetry/events/batch",
        headers=auth,
        json={
            "protocolVersion": 1,
            "batchId": "b-r3-events",
            "installationId": "inst-transfer-1",
            "firstSequence": 1,
            "lastSequence": seq - 1,
            "catalogIdentityState": "known",
            "catalogSchemaVersion": cat["schemaVersion"],
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "events": evs,
        },
    )
    assert br.status_code == 200 and not br.json()["rejectedEvents"], br.text

    for oid, dref, did, ts_idx in obs_order:
        ro = client.post(
            "/api/v1/telemetry/identity/observations",
            headers=auth,
            json={
                "observations": [
                    {
                        "schemaVersion": 1,
                        "observationId": oid,
                        "sourceSystemId": "large",
                        "subjectRef": "ref_tr_1",
                        "sourceSubjectKey": skey,
                        "bindingVersion": 1,
                        "observedAt": times[ts_idx].isoformat().replace("+00:00", "Z"),
                        "departmentObservation": {"ref": dref, "sourceDepartmentKey": did, "method": "direct_dept_id"},
                    }
                ]
            },
        )
        assert ro.status_code == 200, ro.text

    p_cov = client.get(
        "/api/v1/analytics/account-coverage?from=2026-12-28&to=2026-12-29",
        headers=_admin_hdrs(role="department_manager", dept="P"),
    ).json()
    q_cov = client.get(
        "/api/v1/analytics/account-coverage?from=2026-12-28&to=2026-12-29",
        headers=_admin_hdrs(role="department_manager", dept="Q"),
    ).json()
    assert (p_cov["activeAccounts"], p_cov["executions"]) == (1, 4)
    assert (q_cov["activeAccounts"], q_cov["executions"]) == (1, 6)

    # Rebuild twice: idempotent and zero drift
    repo_db = app.state.db
    for _ in range(2):
        with repo_db.transaction(immediate=True) as conn:
            res = rebuild_org_attributions_in_tx(conn.cursor(), repo_db, "O1")
        assert res["consistent"] is True
        assert res["driftCount"] == 0

    # Tamper a run and verify rebuild restores exact attribution
    with repo_db.transaction(immediate=True) as conn:
        cur = conn.cursor()
        cur.execute(
            repo_db.adapt_sql(
                "UPDATE workflow_runs_v2 SET business_department_id = 'Q' WHERE organization_id = 'O1' AND run_id = 'run-tr-0-0'"
            )
        )
    with repo_db.transaction(immediate=True) as conn:
        repaired = rebuild_org_attributions_in_tx(conn.cursor(), repo_db, "O1")
    assert repaired["runDriftCount"] == 1
    assert repaired["updatedRuns"] == 1
    with repo_db.transaction() as conn:
        verified = rebuild_org_attributions_in_tx(conn.cursor(), repo_db, "O1", verify_only=True)
    assert verified["consistent"] is True
