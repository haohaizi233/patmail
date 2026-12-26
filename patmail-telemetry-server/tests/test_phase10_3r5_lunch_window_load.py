"""Phase 10.3-R5 R910: Repeatable lunch-window concurrent upload benchmark (10 / 50 installations)."""

from __future__ import annotations

import json
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH
from app.main import create_app

pytestmark = pytest.mark.dual_backend


@pytest.mark.parametrize("install_count", [10, 50, 100])
def test_r910_lunch_window_concurrency_benchmark(managed_db_url: str, install_count: int) -> None:
    settings = Settings(
        database_url=managed_db_url,
        environment="test",
        admin_api_key="load-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id="org-load",
    )
    app = create_app(settings)
    client = TestClient(app)
    admin_headers = {
        "X-Admin-Key": "load-admin-key",
        "X-Org-Id": "org-load",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-load",
    }
    catalog = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    tokens: list[tuple[str, str]] = []
    for idx in range(install_count):
        inst_id = f"inst-load-{idx:03d}"
        enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-load"}, headers=admin_headers)
        assert enr.status_code == 200
        tok = enr.json()["enrollmentToken"]
        res = client.post(
            "/api/v1/installations/enroll",
            json={"installationId": inst_id, "enrollmentToken": tok, "extensionVersion": "2.0.0"},
        )
        assert res.status_code == 200
        tokens.append((inst_id, res.json()["token"]))

    now_iso = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    events_per_inst = 5

    def upload_one(pair: tuple[str, str]) -> int:
        inst_id, bearer = pair
        events = [
            {
                "schemaVersion": 1,
                "eventId": f"ev-{inst_id}-{s}",
                "installationId": inst_id,
                "sequence": s + 1,
                "occurredAt": now_iso,
                "eventType": "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "monthly-report", "runId": f"run-{inst_id}-{s}"},
                "trace": {"traceId": f"tr-{inst_id}-{s}"},
                "outcome": {"status": "success", "certainty": "confirmed"},
            }
            for s in range(events_per_inst)
        ]
        resp = client.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": f"batch-{inst_id}",
                "installationId": inst_id,
                "firstSequence": 1,
                "lastSequence": events_per_inst,
                "catalogSchemaVersion": catalog["schemaVersion"],
                "catalogVersion": catalog["catalogVersion"],
                "catalogDigest": catalog["contentDigest"],
                "extensionVersion": "2.0.0",
                "events": events,
            },
            headers={"Authorization": f"Bearer {bearer}"},
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert len(body["rejectedEvents"]) == 0
        return len(body["acceptedEventIds"])

    t0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=min(16, install_count)) as pool:
        accepted = sum(pool.map(upload_one, tokens))
    elapsed_ms = (time.perf_counter() - t0) * 1000
    assert accepted == install_count * events_per_inst
    ov = client.get("/api/v1/metrics/overview", headers=admin_headers).json()
    assert ov["totalRuns"] == install_count * events_per_inst
    rec = client.get("/api/v1/reconciliation", headers=admin_headers).json()
    assert rec["consistent"] is True
    print(f"[r910-load] installs={install_count} events={accepted} elapsedMs={elapsed_ms:.1f} consistent=True")
