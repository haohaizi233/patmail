"""AC1200: Real child uvicorn subprocess SQL attribution + 10x100 live TCP dropped-ACK + 6 negative controls."""

from __future__ import annotations

import contextlib
import http.client
import json
import os
import socket
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest

from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH
from tests.child_sql_attribution import managed_tracked_uvicorn, verify_child_attribution

REPO_ROOT = Path(__file__).resolve().parents[2]
pytestmark = pytest.mark.dual_backend


def _http_json(url: str, method: str = "GET", body: dict[str, Any] | None = None, headers: dict[str, str] | None = None) -> Any:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    hdrs = {"Content-Type": "application/json", **(headers or {})}
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    with urllib.request.urlopen(req, timeout=15.0) as resp:
        return json.loads(resp.read().decode("utf-8"))


def test_ac1200_child_uvicorn_10x100_live_tcp_dropped_ack_attribution(
    managed_db_url: str,
    tmp_path: Path,
    request: pytest.FixtureRequest,
) -> None:
    requested = os.getenv("TELEMETRY_TEST_BACKEND", "sqlite").strip().lower()
    org_id = "org-ac1200-child"
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    start_ms = int(time.time() * 1000)

    with managed_tracked_uvicorn(
        db_url=managed_db_url,
        org_id=org_id,
        node_id=request.node.nodeid,
        requested_backend=requested,
        report_dir=tmp_path,
    ) as (backend_port, round_id, report_path, child_pid):
        base_url = f"http://127.0.0.1:{backend_port}"
        admin = {
            "X-Admin-Key": "ac1200-admin-key",
            "X-Org-Id": org_id,
            "X-Role": "system_admin",
            "X-Actor-Id": "adm-ac1200",
        }
        tokens: list[tuple[str, str]] = []
        for t in range(10):
            inst_id = f"inst-ac1200-{t:02d}"
            enr = _http_json(f"{base_url}/api/v1/enrollment-tokens", "POST", {"departmentId": "d1"}, admin)
            ir = _http_json(
                f"{base_url}/api/v1/installations/enroll",
                "POST",
                {"installationId": inst_id, "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.0.0"},
            )
            tokens.append((inst_id, ir["token"]))

        # TCP proxy dropping first ACK after child uvicorn commits batch.
        drop_lock = threading.Lock()
        dropped_once: set[str] = set()
        stop_proxy = threading.Event()
        proxy_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        proxy_sock.bind(("127.0.0.1", 0))
        proxy_port = proxy_sock.getsockname()[1]
        proxy_sock.listen(64)
        proxy_sock.settimeout(0.2)

        def _handle(conn: socket.socket) -> None:
            up: socket.socket | None = None
            try:
                up = socket.create_connection(("127.0.0.1", backend_port), timeout=10.0)
                conn.settimeout(5.0)
                up.settimeout(10.0)
                buf = b""
                while b"\r\n\r\n" not in buf:
                    chunk = conn.recv(65536)
                    if not chunk:
                        return
                    buf += chunk
                hdr, rest = buf.split(b"\r\n\r\n", 1)
                clen = 0
                tag = ""
                for line in hdr.decode("latin-1").split("\r\n")[1:]:
                    low = line.lower()
                    if low.startswith("content-length:"):
                        clen = int(line.split(":", 1)[1].strip())
                    elif low.startswith("x-ac1200-key:"):
                        tag = line.split(":", 1)[1].strip()
                body = rest
                while len(body) < clen:
                    c = conn.recv(65536)
                    if not c:
                        break
                    body += c
                up.sendall(hdr + b"\r\n\r\n" + body)
                first = up.recv(65536)
                if not first:
                    return
                drop = False
                if tag:
                    with drop_lock:
                        if tag not in dropped_once:
                            dropped_once.add(tag)
                            drop = True
                if drop:
                    conn.close()
                    return
                conn.sendall(first)
                while True:
                    more = up.recv(65536)
                    if not more:
                        break
                    conn.sendall(more)
            except OSError:
                pass
            finally:
                if up is not None:
                    with contextlib.suppress(OSError):
                        up.close()
                with contextlib.suppress(OSError):
                    conn.close()

        def _loop() -> None:
            while not stop_proxy.is_set():
                try:
                    c, _ = proxy_sock.accept()
                except (TimeoutError, OSError):
                    continue
                threading.Thread(target=_handle, args=(c,), daemon=True).start()

        threading.Thread(target=_loop, daemon=True).start()
        try:
            proxy_url = f"http://127.0.0.1:{proxy_port}/api/v1/telemetry/events/batch"

            def _send(pair: tuple[int, tuple[str, str]]) -> int:
                idx, (inst_id, bearer) = pair
                bid = f"b-ac1200-{idx:02d}"
                raw = json.dumps(
                    {
                        "protocolVersion": 1,
                        "batchId": bid,
                        "installationId": inst_id,
                        "firstSequence": 1,
                        "lastSequence": 100,
                        "catalogIdentityState": "known",
                        "catalogSchemaVersion": cat["schemaVersion"],
                        "catalogVersion": cat["catalogVersion"],
                        "catalogDigest": cat["contentDigest"],
                        "events": [
                            {
                                "schemaVersion": 1,
                                "eventId": f"ev-ac1200-{idx:02d}-{i:03d}",
                                "installationId": inst_id,
                                "sequence": i + 1,
                                "occurredAt": "2026-12-27T01:00:00Z",
                                "eventType": "business.item.verified",
                                "severity": "info",
                                "source": "extension",
                                "release": {"extensionVersion": "2.0.0"},
                                "workflow": {"workflowId": "patent-annuity-verification", "runId": f"run-ac1200-{idx:02d}"},
                                "trace": {"traceId": f"trc-ac1200-{idx:02d}"},
                                "outcome": {"status": "success", "certainty": "confirmed"},
                                "metrics": {"itemCount": 1},
                                "attributes": {
                                    "metricId": "annuity_verified",
                                    "businessUnit": "checked_record",
                                    "measurementVersion": 2,
                                    "operationId": f"op-ac1200-{idx:02d}-{i:03d}",
                                },
                            }
                            for i in range(100)
                        ],
                    }
                ).encode("utf-8")
                req1 = urllib.request.Request(
                    proxy_url,
                    data=raw,
                    method="POST",
                    headers={"Content-Type": "application/json", "Authorization": f"Bearer {bearer}", "X-AC1200-Key": bid},
                )
                saw_drop = False
                try:
                    with urllib.request.urlopen(req1, timeout=15.0) as r:
                        r.read()
                except (urllib.error.URLError, OSError, http.client.HTTPException):
                    saw_drop = True
                assert saw_drop, f"expected dropped ACK for {bid}"

                req2 = urllib.request.Request(
                    proxy_url,
                    data=raw,
                    method="POST",
                    headers={"Content-Type": "application/json", "Authorization": f"Bearer {bearer}", "X-AC1200-Key": bid},
                )
                with urllib.request.urlopen(req2, timeout=15.0) as r:
                    body = json.loads(r.read().decode("utf-8"))
                assert len(body["acceptedEventIds"]) == 0
                assert len(body["duplicateEventIds"]) == 100
                return len(body["duplicateEventIds"])

            with ThreadPoolExecutor(max_workers=10) as pool:
                dups = sum(pool.map(_send, enumerate(tokens)))
            assert dups == 1000

            rec = _http_json(f"{base_url}/api/v1/reconciliation", "GET", headers=admin)
            assert rec["consistent"] is True
            assert rec["verifiedCount"] == 1000
        finally:
            stop_proxy.set()
            proxy_sock.close()

    assert report_path.is_file(), "child uvicorn attribution report missing"
    report = json.loads(report_path.read_text(encoding="utf-8"))
    ok, reason = verify_child_attribution(
        report,
        expected_node_id=request.node.nodeid,
        expected_round_id=round_id,
        expected_backend=requested,
        min_start_ms=start_ms,
    )
    assert ok, f"child attribution failed: {reason} report={report}"
    assert report["childPid"] == child_pid
    assert report["businessSqlCount"] > 0
    assert report["startupSqlCount"] > 0
    assert report["healthRequests"] >= 1

    import sys

    conf = sys.modules.get("conftest") or sys.modules.get("tests.conftest")
    if conf is not None and hasattr(conf, "record_child_sql_attribution"):
        conf.record_child_sql_attribution(request.node.nodeid, report)

    out_dir = REPO_ROOT / "artifacts" / "observability"
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "r52f-child-sql.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "gitSha": os.getenv("GITHUB_SHA", "local"),
                "workflowRunId": os.getenv("GITHUB_RUN_ID", ""),
                "runAttempt": int(os.getenv("GITHUB_RUN_ATTEMPT", "1") or "1"),
                "passed": True,
                "childReport": report,
            },
            indent=2,
            ensure_ascii=False,
        )
        + "\n",
        encoding="utf-8",
    )


def test_ac1200_negative_attribution_controls() -> None:
    base = {
        "nodeId": "test_x",
        "roundId": "round-1",
        "childPid": 12345,
        "actualBackend": "postgresql",
        "observedBackends": ["postgresql"],
        "businessSqlCount": 42,
        "startupSqlCount": 10,
        "healthSqlCount": 2,
        "emptyTxCount": 0,
        "recordedAtMs": 2000,
    }
    assert verify_child_attribution(
        base, expected_node_id="test_x", expected_round_id="round-1", expected_backend="postgresql", min_start_ms=1000
    ) == (True, "verified")

    # 1. Startup-only SQL (businessSqlCount == 0)
    ok, reason = verify_child_attribution(
        {**base, "businessSqlCount": 0},
        expected_node_id="test_x",
        expected_round_id="round-1",
        expected_backend="postgresql",
    )
    assert not ok and reason == "no_business_sql_executed"

    # 2. Empty transaction only
    ok, reason = verify_child_attribution(
        {**base, "businessSqlCount": 0, "emptyTxCount": 5},
        expected_node_id="test_x",
        expected_round_id="round-1",
        expected_backend="postgresql",
    )
    assert not ok and reason == "no_business_sql_executed"

    # 3. Wrong backend
    ok, reason = verify_child_attribution(
        {**base, "actualBackend": "sqlite", "observedBackends": ["sqlite"]},
        expected_node_id="test_x",
        expected_round_id="round-1",
        expected_backend="postgresql",
    )
    assert not ok and "backend_mismatch" in reason

    # 4. Wrong nodeId / roundId
    ok1, _ = verify_child_attribution(base, expected_node_id="other", expected_round_id="round-1", expected_backend="postgresql")
    ok2, _ = verify_child_attribution(base, expected_node_id="test_x", expected_round_id="round-2", expected_backend="postgresql")
    assert not ok1 and not ok2

    # 5. Missing report
    ok, reason = verify_child_attribution(
        None, expected_node_id="test_x", expected_round_id="round-1", expected_backend="postgresql"
    )
    assert not ok and reason == "report_missing"

    # 6. Stale report file reused
    ok, reason = verify_child_attribution(
        {**base, "recordedAtMs": 500},
        expected_node_id="test_x",
        expected_round_id="round-1",
        expected_backend="postgresql",
        min_start_ms=1000,
    )
    assert not ok and reason == "stale_report_reused"
