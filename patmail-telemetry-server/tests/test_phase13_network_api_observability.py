"""Phase 13 tests: self-adaptive Network API observability (allowlist, policy, migration, dynamic discovery, RBAC, CR hardening)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.core.database import extract_network_columns
from app.main import create_app
from app.security.auth import detect_sensitive_event


def _make_app_from_url(database_url: str):
    settings = Settings(
        database_url=database_url,
        admin_api_key="test-admin-api-key-123456",
        max_batch_events=250,
        max_batch_bytes=512 * 1024,
        max_decompressed_bytes=2 * 1024 * 1024,
        default_org_id="org-test",
        environment="test",
        allow_dev_header_auth=False,
        allow_public_enroll=True,
    )
    app = create_app(settings)
    app.state.repo.create_admin_user("admin", "AdminPassword!123", "org-test", [], ["system_admin"])
    return app


def _make_app(tmp_path: Path, name: str = "p13.db"):
    return _make_app_from_url(f"sqlite:///{tmp_path / name}")


def _login(client: TestClient, username: str, password: str) -> str:
    res = client.post("/api/v1/auth/login", json={"username": username, "password": password})
    assert res.status_code == 200, res.text
    return str(res.json()["token"])


def _enroll(client: TestClient, installation_id: str) -> str:
    res = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": installation_id, "extensionVersion": "2.0.0", "compatibilityTarget": "chrome"},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    return str(body.get("credential") or body.get("authToken") or body.get("token"))


def _event(
    event_id: str,
    installation_id: str,
    seq: int,
    *,
    event_type: str = "api.request.completed",
    occurred_at: str,
    workflow_id: str | None = "wf-synthetic-99",
    run_id: str | None = "run_syn_1",
    duration_ms: int = 120,
    outcome_status: str = "success",
    severity: str = "info",
    error_code: str | None = None,
    error_category: str | None = None,
    attrs: dict | None = None,
) -> dict:
    ev: dict = {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": installation_id,
        "sequence": seq,
        "occurredAt": occurred_at,
        "eventType": event_type,
        "eventClass": "performance",
        "severity": severity,
        "source": "extension",
        "release": {"extensionVersion": "2.0.0", "compatibilityTarget": "chrome"},
        "outcome": {"status": outcome_status, "durationMs": duration_ms},
        "attributes": attrs or {},
    }
    if error_code:
        ev["outcome"]["errorCode"] = error_code
    if error_category:
        ev["outcome"]["errorCategory"] = error_category
    if workflow_id:
        ev["workflow"] = {"workflowId": workflow_id, "categoryId": "custom"}
        if run_id:
            ev["workflow"]["runId"] = run_id
            ev["workflow"]["attemptId"] = f"att_{run_id}"
            ev["trace"] = {"traceId": f"trc_{run_id}", "spanId": f"spn_{seq}"}
    return ev


def test_allowlist_accepts_network_attrs_and_rejects_sensitive_values() -> None:
    now_iso = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    good = _event(
        "ev_net_ok",
        "inst_1",
        1,
        occurred_at=now_iso,
        attrs={
            "apiHost": "api.example.internal",
            "apiPath": "/AjaxServers/CaseInfo.ashx",
            "apiAction": "GetSearchFiles",
            "httpMethod": "POST",
            "httpStatus": 200,
            "transport": "page-world-fetch",
            "requestKind": "http",
        },
    )
    assert detect_sensitive_event(good) is None

    # Sensitive query string URL must still be rejected
    bad_query = _event(
        "ev_net_bad1",
        "inst_1",
        2,
        occurred_at=now_iso,
        attrs={"apiPath": "https://exmail.qq.com/cgi-bin/mail_list?sid=secret123"},
    )
    assert detect_sensitive_event(bad_query) == "sensitive_attribute_value:apiPath"

    # Patent number must still be rejected
    bad_patent = _event(
        "ev_net_bad2",
        "inst_1",
        3,
        occurred_at=now_iso,
        attrs={"apiPath": "/cases/CN202410123456.7"},
    )
    assert detect_sensitive_event(bad_patent) == "sensitive_attribute_value:apiPath"

    # Unknown attribute key must still be rejected
    bad_key = _event(
        "ev_net_bad3",
        "inst_1",
        4,
        occurred_at=now_iso,
        attrs={"rawUrl": "https://example.com"},
    )
    assert detect_sensitive_event(bad_key) == "disallowed_attribute:rawUrl"


def test_policy_network_requests_roundtrip_and_backward_compat(tmp_path: Path) -> None:
    app = _make_app(tmp_path)
    with TestClient(app) as client:
        token = _login(client, "admin", "AdminPassword!123")
        headers = {"Authorization": f"Bearer {token}"}

        # 1. Backward-compatible draft without networkRequests
        d1 = client.post(
            "/api/v1/policies/draft",
            headers=headers,
            json={"policyId": "enterprise-default", "collection": {"enabled": True}},
        )
        assert d1.status_code == 200, d1.text
        net1 = d1.json()["collection"]["networkRequests"]
        assert net1["enabled"] is True
        assert net1["sampleRate"] == 1.0
        assert net1["recordUnscoped"] is True

        # 2. Explicit custom networkRequests draft + publish
        d2 = client.post(
            "/api/v1/policies/draft",
            headers=headers,
            json={
                "policyId": "enterprise-default",
                "collection": {
                    "enabled": True,
                    "networkRequests": {
                        "enabled": True,
                        "sampleRate": 0.5,
                        "recordUnscoped": False,
                        "slowThresholdMs": 2000,
                        "excludeHosts": ["internal-metrics.local"],
                    },
                },
            },
        )
        assert d2.status_code == 200, d2.text
        rev = d2.json()["revision"]
        pub = client.post(
            "/api/v1/policies/enterprise-default/publish",
            headers=headers,
            json={"revision": rev},
        )
        assert pub.status_code == 200, pub.text
        assert pub.json()["collection"]["networkRequests"]["sampleRate"] == 0.5
        assert pub.json()["collection"]["networkRequests"]["recordUnscoped"] is False
        assert pub.json()["collection"]["networkRequests"]["excludeHosts"] == ["internal-metrics.local"]


@pytest.mark.dual_backend
def test_dynamic_network_api_discovery_filtering_and_rbac(managed_db_url: str) -> None:
    app = _make_app_from_url(managed_db_url)
    now = datetime.now(UTC)
    t1 = (now - timedelta(minutes=5)).isoformat().replace("+00:00", "Z")
    t2 = (now - timedelta(minutes=4)).isoformat().replace("+00:00", "Z")
    t3 = (now - timedelta(minutes=3)).isoformat().replace("+00:00", "Z")
    t4 = (now - timedelta(minutes=2)).isoformat().replace("+00:00", "Z")
    t5 = (now - timedelta(minutes=1)).isoformat().replace("+00:00", "Z")

    with TestClient(app) as client:
        admin_tok = _login(client, "admin", "AdminPassword!123")
        inst_cred = _enroll(client, "inst-syn-01")
        inst_headers = {"Authorization": f"Bearer {inst_cred}"}

        # Create an enterprise_manager user without runs:read
        u_res = client.post(
            "/api/v1/admin/users",
            headers={"Authorization": f"Bearer {admin_tok}"},
            json={
                "username": "mgr_user",
                "password": "MgrPassword!123",
                "roles": ["enterprise_manager"],
                "departmentIds": [],
            },
        )
        assert u_res.status_code == 200, u_res.text
        mgr_tok = _login(client, "mgr_user", "MgrPassword!123")

        events = [
            _event(
                "ev_1",
                "inst-syn-01",
                1,
                occurred_at=t1,
                workflow_id="wf-synthetic-99",
                run_id="run_s99",
                duration_ms=100,
                attrs={
                    "apiHost": "new-vendor.example.com",
                    "apiPath": "/v2/records/:id",
                    "apiAction": "FetchRecords",
                    "httpMethod": "POST",
                    "httpStatus": 200,
                    "transport": "page-world-fetch",
                },
            ),
            _event(
                "ev_2",
                "inst-syn-01",
                2,
                event_type="api.request.failed",
                occurred_at=t2,
                workflow_id="wf-synthetic-99",
                run_id="run_s99",
                duration_ms=4200,
                outcome_status="failed",
                severity="error",
                error_code="HTTP_502",
                error_category="HTTP_ERROR",
                attrs={
                    "apiHost": "new-vendor.example.com",
                    "apiPath": "/v2/records/:id",
                    "apiAction": "FetchRecords",
                    "httpMethod": "POST",
                    "httpStatus": 502,
                    "transport": "page-world-fetch",
                },
            ),
            _event(
                "ev_3",
                "inst-syn-01",
                3,
                occurred_at=t3,
                workflow_id=None,
                run_id=None,
                duration_ms=55,
                attrs={
                    "apiHost": "www.pbc.gov.cn",
                    "apiPath": "/rates/latest",
                    "httpMethod": "GET",
                    "httpStatus": 200,
                    "transport": "ext-fetch",
                },
            ),
            _event(
                "ev_4",
                "inst-syn-01",
                4,
                occurred_at=t4,
                workflow_id="wf-synthetic-99",
                run_id="run_s99",
                duration_ms=30,
                attrs={
                    "module": "full-page-bridge",
                    "messageType": "SEARCH_FILES",
                },
            ),
            _event(
                "ev_5",
                "inst-syn-01",
                5,
                event_type="agent.request.completed",
                occurred_at=t5,
                workflow_id="wf-synthetic-99",
                run_id="run_s99",
                duration_ms=850,
                attrs={
                    "apiHost": "api.xiaomimimo.com",
                    "apiPath": "/v1/chat/completions",
                    "httpMethod": "POST",
                    "httpStatus": 200,
                    "transport": "llm-fetch",
                    "model": "mimo-v2-flash",
                },
            ),
        ]

        batch = client.post(
            "/api/v1/telemetry/events/batch",
            headers=inst_headers,
            json={
                "protocolVersion": 1,
                "batchId": "batch_p13_1",
                "installationId": "inst-syn-01",
                "firstSequence": 1,
                "lastSequence": 5,
                "events": events,
            },
        )
        assert batch.status_code == 200, batch.text
        assert len(batch.json()["acceptedEventIds"]) == 5

        # RBAC: enterprise_manager lacks runs:read -> 403
        deny = client.get("/api/v1/analytics/network-apis", headers={"Authorization": f"Bearer {mgr_tok}"})
        assert deny.status_code == 403

        admin_headers = {"Authorization": f"Bearer {admin_tok}"}
        # Default excludes extension-bridge, includes unscoped
        res = client.get("/api/v1/analytics/network-apis", headers=admin_headers)
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["truncated"] is False
        # SQL pushdown excludes the 1 extension-bridge row before scanning
        assert body["sampledRowCount"] == 4
        assert body["maxScanRows"] == 20000
        assert body["summary"]["slowThresholdMs"] == 3000
        assert body["summary"]["slowCount"] == 1
        assert body["summary"]["totalRequests"] == 4

        # Dynamic slowThresholdMs from active published policy (e.g. 500ms -> 850ms + 4200ms are slow)
        pd = client.post(
            "/api/v1/policies/draft",
            headers=admin_headers,
            json={
                "policyId": "enterprise-default",
                "collection": {
                    "enabled": True,
                    "networkRequests": {"enabled": True, "sampleRate": 1.0, "recordUnscoped": True, "slowThresholdMs": 500},
                },
            },
        )
        assert pd.status_code == 200, pd.text
        pub_res = client.post(
            "/api/v1/policies/enterprise-default/publish",
            headers=admin_headers,
            json={"revision": pd.json()["revision"]},
        )
        assert pub_res.status_code == 200, pub_res.text
        app.state.analytics_cache.clear()
        res_slow = client.get("/api/v1/analytics/network-apis", headers=admin_headers)
        assert res_slow.status_code == 200
        assert res_slow.json()["summary"]["slowThresholdMs"] == 500
        assert res_slow.json()["summary"]["slowCount"] == 2

        # Legacy policy revision without networkRequests still normalizes defaults on read
        with app.state.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                app.state.db.adapt_sql(
                    "INSERT INTO telemetry_policy_versions "
                    "(organization_id, policy_id, revision, status, etag, policy_json, created_by, created_at, published_at) "
                    "VALUES ('org-test', 'enterprise-default', 99, 'published', '\"legacy-99\"', "
                    '\'{"schemaVersion":1,"policyId":"enterprise-default","revision":99,"collection":{"enabled":true}}\', '
                    "'admin', ?, ?)"
                ),
                (t1, t1),
            )
        eff = client.get("/api/v1/telemetry/policies/effective", headers=inst_headers)
        assert eff.status_code == 200, eff.text
        assert eff.json()["collection"]["networkRequests"]["enabled"] is True
        assert eff.json()["collection"]["networkRequests"]["slowThresholdMs"] == 3000
        pol_list = client.get("/api/v1/policies", headers=admin_headers)
        assert pol_list.status_code == 200
        rev99 = next(v for v in pol_list.json()["versions"] if v["revision"] == 99)
        assert rev99["policy"]["collection"]["networkRequests"]["slowThresholdMs"] == 3000
        assert body["summary"]["failedCount"] == 1
        assert body["summary"]["uniqueHosts"] == 3
        hosts = {h["host"] for h in body["facets"]["hosts"]}
        assert hosts == {"new-vendor.example.com", "www.pbc.gov.cn", "api.xiaomimimo.com"}

        # extensionVersion filter works dynamically
        res_ver_hit = client.get("/api/v1/analytics/network-apis?extensionVersion=2.0.0", headers=admin_headers)
        assert res_ver_hit.status_code == 200
        assert res_ver_hit.json()["summary"]["totalRequests"] == 4
        res_ver_miss = client.get("/api/v1/analytics/network-apis?extensionVersion=9.9.9", headers=admin_headers)
        assert res_ver_miss.status_code == 200
        assert res_ver_miss.json()["summary"]["totalRequests"] == 0

        # First item sorted by errors DESC is the failing vendor endpoint
        top = body["items"][0]
        assert top["apiHost"] == "new-vendor.example.com"
        assert top["apiAction"] == "FetchRecords"
        assert top["failedCount"] == 1
        assert top["successCount"] == 1
        assert top["statusCodes"] == {"200": 1, "502": 1}
        assert top["sampleRun"]["runId"] == "run_s99"

        # includeUnscoped=false drops www.pbc.gov.cn
        res_scoped = client.get("/api/v1/analytics/network-apis?includeUnscoped=false", headers=admin_headers)
        assert res_scoped.status_code == 200
        assert all(i["apiHost"] != "www.pbc.gov.cn" for i in res_scoped.json()["items"])

        # includeBridgeRpc=true surfaces extension-bridge
        res_bridge = client.get("/api/v1/analytics/network-apis?includeBridgeRpc=true", headers=admin_headers)
        assert res_bridge.status_code == 200
        assert any(i["transport"] == "extension-bridge" for i in res_bridge.json()["items"])

        # Workflow detail exposes networkApis dynamically
        wf_detail = client.get("/api/v1/analytics/workflows/wf-synthetic-99", headers=admin_headers)
        assert wf_detail.status_code == 200, wf_detail.text
        assert len(wf_detail.json()["networkApis"]) == 2

        # Spans endpoint returns structured network columns
        spans = client.get(
            "/api/v1/installations/inst-syn-01/workflow-runs/run_s99/spans",
            headers=admin_headers,
        )
        assert spans.status_code == 200, spans.text
        vendor_span = next(s for s in spans.json()["items"] if s["event_id"] == "ev_2")
        assert vendor_span["api_host"] == "new-vendor.example.com"
        assert vendor_span["api_path"] == "/v2/records/:id"
        assert vendor_span["api_action"] == "FetchRecords"
        assert vendor_span["http_method"] == "POST"
        assert vendor_span["http_status"] == 502
        assert vendor_span["transport"] == "page-world-fetch"

        # R3-5: Filtering by workflowId keeps ALL workflows in facets.workflows for one-click switching
        res_wf = client.get("/api/v1/analytics/network-apis?workflowId=wf-synthetic-99", headers=admin_headers)
        assert res_wf.status_code == 200
        wf_facet_ids = {w["workflowId"] for w in res_wf.json()["facets"]["workflows"]}
        assert "wf-synthetic-99" in wf_facet_ids
        assert "__unscoped__" in wf_facet_ids

        # R3-4: Unextractable legacy row is stamped transport='legacy' so startup backfill never re-scans it
        with app.state.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                app.state.db.adapt_sql(
                    "INSERT INTO telemetry_events "
                    "(event_id, organization_id, installation_id, sequence, schema_version, event_type, "
                    "severity, source, occurred_at, received_at, attributes_json, network_indexed_v) "
                    "VALUES ('ev_legacy_empty', 'org-test', 'inst-syn-01', 999, 1, 'api.request.completed', "
                    "'info', 'extension', ?, ?, '{}', 0)"
                ),
                (t1, t1),
            )
        app.state.db.ensure_phase13_network_schema()
        with app.state.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute("SELECT transport FROM telemetry_events WHERE event_id = 'ev_legacy_empty'")
            row = cur.fetchone()
            assert (row["transport"] if hasattr(row, "keys") else row[0]) == "legacy"

        # Backfill migration idempotency check
        app.state.db.ensure_phase13_network_schema()
        with app.state.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                "UPDATE telemetry_events SET api_host = NULL, transport = NULL, network_indexed_v = 0 WHERE event_id = 'ev_1'"
            )
        app.state.db.ensure_phase13_network_schema()
        with app.state.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute("SELECT api_host FROM telemetry_events WHERE event_id = 'ev_1'")
            row = cur.fetchone()
            assert (row["api_host"] if hasattr(row, "keys") else row[0]) == "new-vendor.example.com"


def test_network_apis_sql_pushdown_bidirectional_sort_and_full_facets(tmp_path: Path) -> None:
    app = _make_app(tmp_path, name="p13_opt.db")
    now = datetime.now(UTC)
    events = [
        _event(
            "ev_fast",
            "inst-opt-01",
            1,
            occurred_at=(now - timedelta(minutes=3)).isoformat().replace("+00:00", "Z"),
            workflow_id="wf-alpha",
            run_id="run_a1",
            duration_ms=50,
            attrs={
                "apiHost": "alpha.internal",
                "apiPath": "/api/fast",
                "httpMethod": "GET",
                "httpStatus": 200,
                "transport": "ext-fetch",
            },
        ),
        _event(
            "ev_slow_err",
            "inst-opt-01",
            2,
            event_type="api.request.failed",
            occurred_at=(now - timedelta(minutes=2)).isoformat().replace("+00:00", "Z"),
            workflow_id="wf-beta",
            run_id="run_b1",
            duration_ms=2500,
            outcome_status="failed",
            severity="error",
            error_code="HTTP_500",
            error_category="HTTP_ERROR",
            attrs={
                "apiHost": "beta.internal",
                "apiPath": "/api/slow",
                "httpMethod": "POST",
                "httpStatus": 500,
                "transport": "page-world-fetch",
            },
        ),
        _event(
            "ev_mid",
            "inst-opt-01",
            3,
            occurred_at=(now - timedelta(minutes=1)).isoformat().replace("+00:00", "Z"),
            workflow_id="wf-alpha",
            run_id="run_a2",
            duration_ms=400,
            attrs={
                "apiHost": "gamma.internal",
                "apiPath": "/api/mid",
                "httpMethod": "GET",
                "httpStatus": 200,
                "transport": "content-xhr",
            },
        ),
    ]

    with TestClient(app) as client:
        admin_tok = _login(client, "admin", "AdminPassword!123")
        inst_cred = _enroll(client, "inst-opt-01")
        batch = client.post(
            "/api/v1/telemetry/events/batch",
            headers={"Authorization": f"Bearer {inst_cred}"},
            json={
                "protocolVersion": 1,
                "batchId": "batch_p13_opt",
                "installationId": "inst-opt-01",
                "firstSequence": 1,
                "lastSequence": 3,
                "events": events,
            },
        )
        assert batch.status_code == 200, batch.text
        headers = {"Authorization": f"Bearer {admin_tok}"}

        # Bidirectional sort by p95
        res_desc = client.get("/api/v1/analytics/network-apis?sortBy=p95&sortDir=desc", headers=headers)
        assert res_desc.status_code == 200, res_desc.text
        assert [i["apiHost"] for i in res_desc.json()["items"]] == [
            "beta.internal",
            "gamma.internal",
            "alpha.internal",
        ]

        res_asc = client.get("/api/v1/analytics/network-apis?sortBy=p95&sortDir=asc", headers=headers)
        assert res_asc.status_code == 200, res_asc.text
        assert [i["apiHost"] for i in res_asc.json()["items"]] == [
            "alpha.internal",
            "gamma.internal",
            "beta.internal",
        ]

        # SQL pushdown by apiHost, transport, onlyErrors — while keeping complete facets
        res_host = client.get("/api/v1/analytics/network-apis?apiHost=alpha.internal", headers=headers)
        assert res_host.status_code == 200, res_host.text
        body_host = res_host.json()
        assert [i["apiHost"] for i in body_host["items"]] == ["alpha.internal"]
        assert {h["host"] for h in body_host["facets"]["hosts"]} == {
            "alpha.internal",
            "beta.internal",
            "gamma.internal",
        }
        assert {t["transport"] for t in body_host["facets"]["transports"]} == {
            "ext-fetch",
            "page-world-fetch",
            "content-xhr",
        }

        res_tr = client.get("/api/v1/analytics/network-apis?transport=content-xhr", headers=headers)
        assert res_tr.status_code == 200, res_tr.text
        assert [i["apiHost"] for i in res_tr.json()["items"]] == ["gamma.internal"]

        res_err = client.get("/api/v1/analytics/network-apis?onlyErrors=true", headers=headers)
        assert res_err.status_code == 200, res_err.text
        assert [i["apiHost"] for i in res_err.json()["items"]] == ["beta.internal"]


def test_cr04_server_api_action_validation() -> None:
    _, _, action_bad_num, _, _, _ = extract_network_columns(
        "api.request.completed", {"apiHost": "demo.test", "apiAction": "123456"}
    )
    assert action_bad_num is None
    _, _, action_bad_pat, _, _, _ = extract_network_columns(
        "api.request.completed", {"apiHost": "demo.test", "apiAction": "CN202410123456.7"}
    )
    assert action_bad_pat is None
    _, _, action_generic_ignored, _, _, _ = extract_network_columns(
        "api.request.completed", {"apiHost": "demo.test", "action": "SomethingArbitrary"}
    )
    assert action_generic_ignored is None
    _, _, action_good, _, _, _ = extract_network_columns(
        "api.request.completed", {"apiHost": "demo.test", "apiAction": "GetSearchFiles"}
    )
    assert action_good == "GetSearchFiles"


@pytest.mark.dual_backend
def test_cr05_cancelled_separation_and_sampling_transparency(managed_db_url: str) -> None:
    app = _make_app_from_url(managed_db_url)
    now = datetime.now(UTC)
    with TestClient(app) as client:
        admin_tok = _login(client, "admin", "AdminPassword!123")
        inst_cred = _enroll(client, "inst-cr05")
        headers = {"Authorization": f"Bearer {admin_tok}"}
        events = [
            _event(
                "ev_ok_1",
                "inst-cr05",
                1,
                occurred_at=(now - timedelta(minutes=2)).isoformat().replace("+00:00", "Z"),
                duration_ms=100,
                attrs={
                    "apiHost": "demo.test",
                    "apiPath": "/op",
                    "httpMethod": "POST",
                    "httpStatus": 200,
                    "transport": "ext-fetch",
                    "sampleRate": 0.1,
                    "samplingMode": "sampled",
                },
            ),
            _event(
                "ev_cancel_1",
                "inst-cr05",
                2,
                event_type="api.request.failed",
                occurred_at=(now - timedelta(minutes=1)).isoformat().replace("+00:00", "Z"),
                duration_ms=50,
                outcome_status="cancelled",
                severity="info",
                error_code="USER_CANCELLED",
                error_category="USER_CANCELLED",
                attrs={
                    "apiHost": "demo.test",
                    "apiPath": "/op",
                    "httpMethod": "POST",
                    "transport": "ext-fetch",
                    "sampleRate": 0.1,
                    "samplingMode": "sampled",
                },
            ),
            _event(
                "ev_err_1",
                "inst-cr05",
                3,
                event_type="api.request.failed",
                occurred_at=now.isoformat().replace("+00:00", "Z"),
                duration_ms=300,
                outcome_status="failed",
                severity="error",
                error_code="HTTP_500",
                error_category="HTTP_ERROR",
                attrs={
                    "apiHost": "demo.test",
                    "apiPath": "/op",
                    "httpMethod": "POST",
                    "httpStatus": 500,
                    "transport": "ext-fetch",
                    "sampleRate": 0.1,
                    "samplingMode": "forced_error",
                },
            ),
        ]
        res = client.post(
            "/api/v1/telemetry/events/batch",
            headers={"Authorization": f"Bearer {inst_cred}"},
            json={
                "protocolVersion": 1,
                "batchId": "b_cr05",
                "installationId": "inst-cr05",
                "firstSequence": 1,
                "lastSequence": 3,
                "events": events,
            },
        )
        assert res.status_code == 200, res.text
        q = client.get("/api/v1/analytics/network-apis", headers=headers)
        assert q.status_code == 200, q.text
        summary = q.json()["summary"]
        assert summary["totalRequests"] == 3
        assert summary["successCount"] == 1
        assert summary["failedCount"] == 1
        assert summary["cancelledCount"] == 1
        assert summary["completedCount"] == 2
        assert summary["successRate"] == 0.5
        assert summary["isSampled"] is True
        assert summary["rateBasis"] == "sampled_events_only"
        assert summary["effectiveSampleRate"] == 0.1

        qc = client.get("/api/v1/analytics/network-apis?statusClass=cancelled", headers=headers)
        assert qc.status_code == 200
        assert qc.json()["summary"]["cancelledCount"] == 1
        assert qc.json()["summary"]["totalRequests"] == 1


def test_cr06_chunked_backfill_handles_5001_partial_rows(tmp_path: Path) -> None:
    app = _make_app(tmp_path, name="cr06.db")
    base_us = 1_767_000_000_000_000
    rows = []
    for i in range(5000):
        rows.append(
            (
                f"ev_part_{i:05d}",
                "org-test",
                "inst-cr06",
                i + 1,
                1,
                "api.request.completed",
                "info",
                "extension",
                "2026-12-30T00:00:00Z",
                base_us + i,
                "2026-12-30T00:00:00Z",
                '{"httpMethod":"GET"}',
                0,
            )
        )
    rows.append(
        (
            "ev_target_5001",
            "org-test",
            "inst-cr06",
            5001,
            1,
            "api.request.completed",
            "info",
            "extension",
            "2026-12-30T00:01:00Z",
            base_us + 5001,
            "2026-12-30T00:01:00Z",
            '{"apiHost":"needle.test","apiPath":"/found","httpMethod":"GET","transport":"ext-fetch"}',
            0,
        )
    )
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.executemany(
            "INSERT INTO telemetry_events "
            "(event_id, organization_id, installation_id, sequence, schema_version, event_type, "
            "severity, source, occurred_at, occurred_at_us, received_at, attributes_json, network_indexed_v) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            rows,
        )
    stats = app.state.db.backfill_network_columns(batch_size=2000, max_rows=50000)
    assert stats["processed"] == 5001
    assert stats["remaining"] == 0
    with TestClient(app) as client:
        tok = _login(client, "admin", "AdminPassword!123")
        r = client.get("/api/v1/analytics/network-apis?apiHost=needle.test", headers={"Authorization": f"Bearer {tok}"})
        assert r.status_code == 200
        assert r.json()["backfillIncomplete"] is False
        assert r.json()["summary"]["totalRequests"] == 1


def test_cr08_sql_pushdown_finds_oldest_500_beyond_20000_rows(tmp_path: Path) -> None:
    app = _make_app(tmp_path, name="cr08.db")
    base_us = int((datetime.now(UTC) - timedelta(hours=1)).timestamp() * 1_000_000)
    now_iso = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    rows = [
        (
            "ev_oldest_500",
            "org-test",
            "inst-cr08",
            1,
            1,
            "api.request.failed",
            "error",
            "extension",
            now_iso,
            base_us,
            now_iso,
            "legacy.test",
            "/rare-failure",
            "GET",
            500,
            "ext-fetch",
            "failed",
            "{}",
            1,
        )
    ]
    for i in range(20000):
        rows.append(
            (
                f"ev_ok_{i:05d}",
                "org-test",
                "inst-cr08",
                i + 2,
                1,
                "api.request.completed",
                "info",
                "extension",
                now_iso,
                base_us + i + 1,
                now_iso,
                "ok.test",
                "/health",
                "GET",
                200,
                "ext-fetch",
                "success",
                "{}",
                1,
            )
        )
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.executemany(
            "INSERT INTO telemetry_events "
            "(event_id, organization_id, installation_id, sequence, schema_version, event_type, "
            "severity, source, occurred_at, occurred_at_us, received_at, api_host, api_path, http_method, "
            "http_status, transport, outcome_status, attributes_json, network_indexed_v) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            rows,
        )
    with TestClient(app) as client:
        tok = _login(client, "admin", "AdminPassword!123")
        headers = {"Authorization": f"Bearer {tok}"}
        r_5xx = client.get("/api/v1/analytics/network-apis?statusClass=5xx", headers=headers)
        assert r_5xx.status_code == 200
        assert r_5xx.json()["summary"]["totalRequests"] == 1
        assert r_5xx.json()["items"][0]["apiPath"] == "/rare-failure"

        r_search = client.get("/api/v1/analytics/network-apis?search=rare-failure", headers=headers)
        assert r_search.status_code == 200
        assert r_search.json()["summary"]["totalRequests"] == 1


@pytest.mark.dual_backend
def test_cr10_monotonic_alias_prevents_older_report_regression(managed_db_url: str) -> None:
    from app.repositories.identity_repo import IdentityRepository

    app = _make_app_from_url(managed_db_url)
    repo = IdentityRepository(app.state.db)
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        # First report Dec 30: NewAlias
        acct_id = repo._upsert_account_in_tx(
            cur,
            org_id="org-test",
            source_system_id="large",
            source_subject_key="subj_key_cr10",
            key_version=1,
            observed_iso="2026-12-30T08:00:00Z",
            observed_us=int(datetime(2026, 12, 30, 8, 0, tzinfo=UTC).timestamp() * 1_000_000),
            now_iso="2026-12-30T08:00:00Z",
            display_alias="NewAlias",
        )
        # Late backfill Dec 29: OldAlias (must NOT overwrite NewAlias!)
        acct_id_2 = repo._upsert_account_in_tx(
            cur,
            org_id="org-test",
            source_system_id="large",
            source_subject_key="subj_key_cr10",
            key_version=1,
            observed_iso="2026-12-29T08:00:00Z",
            observed_us=int(datetime(2026, 12, 29, 8, 0, tzinfo=UTC).timestamp() * 1_000_000),
            now_iso="2026-12-30T09:00:00Z",
            display_alias="OldAlias",
        )
        assert acct_id == acct_id_2
        cur.execute(
            app.state.db.adapt_sql("SELECT display_alias FROM telemetry_accounts WHERE account_id = ?"),
            (acct_id,),
        )
        row = cur.fetchone()
        alias_val = row["display_alias"] if hasattr(row, "keys") else row[0]
        assert alias_val == "NewAlias"


@pytest.mark.dual_backend
def test_l01_redacted_business_item_id_does_not_collapse_distinct_outcome_keys(managed_db_url: str) -> None:
    from app.repositories.telemetry_repo import _is_usable_operation_key

    assert _is_usable_operation_key("CN|[REDACTED]") is False
    assert _is_usable_operation_key("op_real_123") is True
    assert _is_usable_operation_key("ok_v1_0123456789abcdef0123456789abcdef") is True
    assert _is_usable_operation_key("  ") is False

    app = _make_app_from_url(managed_db_url)
    now_iso = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    with TestClient(app) as client:
        _enroll(client, "inst-l01")
    from app.schemas.telemetry import TelemetryEventV1

    parsed_pairs = []
    for i in range(4):
        ev = _event(
            f"ev_l01_{i}",
            "inst-l01",
            i + 1,
            event_type="business.item.verified",
            occurred_at=now_iso,
            workflow_id="publicationIntake",
            run_id="run_l01",
            attrs={
                "businessUnit": "publication_count",
                "metricId": "publications_verified",
                "measurementVersion": 1,
                "businessItemId": "CN|[REDACTED]",
                "outcomeKey": f"ok_v1_{i:032x}",
            },
        )
        ev["eventClass"] = "audit"
        ev["outcome"]["status"] = "success"
        ev["metrics"] = {"itemCount": 1}
        parsed_pairs.append((TelemetryEventV1.model_validate(ev), ev))
    elig_map = {
        f"ev_l01_{i}": {
            "classification": "valid",
            "eligible": True,
            "normalized_business_unit": "publication_count",
            "normalized_metric_id": "publications_verified",
            "normalized_measurement_version": 1,
        }
        for i in range(4)
    }
    accepted, _, rejected = app.state.repo.ingest_events_atomic(
        batch_id="b_l01",
        installation_id="inst-l01",
        organization_id="org-test",
        department_id="unassigned",
        first_sequence=1,
        last_sequence=4,
        events=parsed_pairs,
        pre_rejected=[],
        event_eligibility=elig_map,
    )
    assert len(accepted) == 4, rejected
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql(
                "SELECT COUNT(DISTINCT operation_id) AS cnt FROM telemetry_events WHERE organization_id = ? AND workflow_id = ? AND event_type = 'business.item.verified'"
            ),
            ("org-test", "publicationIntake"),
        )
        row = cur.fetchone()
        assert int(row["cnt"] if hasattr(row, "keys") else row[0]) == 4
        cur.execute(
            app.state.db.adapt_sql(
                "SELECT COUNT(*) AS cnt FROM business_operation_states WHERE organization_id = ? AND workflow_id = ?"
            ),
            ("org-test", "publicationIntake"),
        )
        row2 = cur.fetchone()
        assert int(row2["cnt"] if hasattr(row2, "keys") else row2[0]) == 4


def test_gap4_all_null_indexed_rows_trigger_backfill_and_python_facets(tmp_path: Path) -> None:
    app = _make_app(tmp_path, name="gap4.db")
    now_iso = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    now_us = int(datetime.now(UTC).timestamp() * 1_000_000)
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        # Simulate a wiped/all-6-NULL row that mistakenly already has network_indexed_v = 1
        cur.execute(
            "INSERT INTO telemetry_events "
            "(event_id, organization_id, installation_id, sequence, schema_version, event_type, "
            "severity, source, occurred_at, occurred_at_us, received_at, workflow_id, attributes_json, network_indexed_v) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "ev_all_null",
                "org-test",
                "inst-gap4",
                1,
                1,
                "api.request.completed",
                "info",
                "extension",
                now_iso,
                now_us,
                now_iso,
                "wfGap4",
                '{"apiHost":"fallback.test","apiPath":"/live","httpMethod":"GET","transport":"ext-fetch"}',
                1,
            ),
        )
    with TestClient(app) as client:
        tok = _login(client, "admin", "AdminPassword!123")
        r = client.get("/api/v1/analytics/network-apis", headers={"Authorization": f"Bearer {tok}"})
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["backfillIncomplete"] is True
        assert body["facets"]["hosts"] == [{"host": "fallback.test", "count": 1, "errorCount": 0}]
        assert body["facets"]["transports"] == [{"transport": "ext-fetch", "count": 1}]
        assert body["facets"]["workflows"] == [{"workflowId": "wfGap4", "count": 1, "errorCount": 0}]

        r_filtered = client.get("/api/v1/analytics/network-apis?apiHost=other.test", headers={"Authorization": f"Bearer {tok}"})
        assert r_filtered.status_code == 200
        assert r_filtered.json()["backfillIncomplete"] is True
        assert r_filtered.json()["items"] == []
        assert r_filtered.json()["facets"]["hosts"] == [{"host": "fallback.test", "count": 1, "errorCount": 0}]

    stats = app.state.db.backfill_network_columns(batch_size=100, max_rows=1000)
    assert stats["processed"] == 1
    assert stats["remaining"] == 0
    app.state.analytics_cache.bump_org("org-test")
    with TestClient(app) as client:
        tok = _login(client, "admin", "AdminPassword!123")
        r2 = client.get("/api/v1/analytics/network-apis", headers={"Authorization": f"Bearer {tok}"})
        assert r2.status_code == 200
        assert r2.json()["backfillIncomplete"] is False
        assert r2.json()["facets"]["hosts"][0]["host"] == "fallback.test"


def test_gap6_detect_sensitive_event_catches_unprefixed_cn_app_no() -> None:
    from app.security.auth import detect_sensitive_event

    reason = detect_sensitive_event({"attributes": {"businessItemId": "CN|202610123456.7"}})
    assert reason is not None
