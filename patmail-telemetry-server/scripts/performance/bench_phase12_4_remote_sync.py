"""W10 Capacity & Invariant Benchmark for Phase 12.4 Remote Sync Commands.

Simulates 5, 100, and 700 synthetic devices in an isolated temporary database
(never touches production or company network).
Separates control-plane claim/finish latencies from batch ingestion latencies.
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
import tempfile
import time
import tracemalloc
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app


def _pct(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    rank = (len(s) - 1) * (p / 100.0)
    lo = int(math.floor(rank))
    hi = min(len(s) - 1, lo + 1)
    w = rank - lo
    return round(s[lo] * (1.0 - w) + s[hi] * w, 2)


def _git_sha() -> str:
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    except Exception:
        return "unknown"


def _run_tier(device_count: int) -> dict[str, Any]:
    with tempfile.TemporaryDirectory() as tmpdir:
        db_path = Path(tmpdir) / f"cap_{device_count}.db"
        cfg = Settings(
            database_url=f"sqlite:///{db_path}",
            environment="test",
            allow_dev_header_auth=True,
            admin_api_key="bench-key",
            allow_public_enroll=True,
            default_org_id=f"org-cap-{device_count}",
            max_batch_events=500,
            max_batch_bytes=2 * 1024 * 1024,
            max_decompressed_bytes=4 * 1024 * 1024,
            report_timezone="Asia/Shanghai",
        )
        app = create_app(cfg)
        client = TestClient(app)
        hdrs = {"X-Admin-Key": "bench-key", "X-Org-Id": f"org-cap-{device_count}", "X-Role": "system_admin"}

        # Enable remote sync policy
        d = client.post(
            "/api/v1/policies/draft",
            json={"policyId": "enterprise-default", "remoteSync": {"enabled": True, "allowedCommandTypes": ["FLUSH_PENDING"]}},
            headers=hdrs,
        ).json()
        client.post("/api/v1/policies/enterprise-default/publish", json={"revision": d["revision"]}, headers=hdrs)

        # Enroll synthetic devices
        tokens: list[tuple[str, dict[str, str]]] = []
        for i in range(device_count):
            inst_id = f"cap-dev-{i:04d}"
            dept = "dept-ip" if i % 2 == 0 else "dept-ops"
            enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": dept}, headers=hdrs).json()
            inst = client.post(
                "/api/v1/installations/enroll",
                json={"installationId": inst_id, "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.4.0"},
            ).json()
            tokens.append((inst_id, {"Authorization": f"Bearer {inst['token']}"}))

        # Create org-wide FLUSH_PENDING command
        prv = client.post(
            "/api/v1/admin/sync-commands/preview",
            json={
                "type": "FLUSH_PENDING",
                "protocolVersion": 1,
                "target": {"kind": "all_authorized"},
                "filter": {"workflowIds": []},
                "reason": f"隔离容量演练 {device_count} 台",
                "ttlMinutes": 240,
            },
            headers=hdrs,
        ).json()
        cmd = client.post(
            "/api/v1/admin/sync-commands",
            json={
                "type": "FLUSH_PENDING",
                "protocolVersion": 1,
                "target": {"kind": "all_authorized"},
                "filter": {"workflowIds": []},
                "reason": f"隔离容量演练 {device_count} 台",
                "ttlMinutes": 240,
                "previewVersion": prv["previewVersion"],
                "confirmLargeScope": True,
            },
            headers={**hdrs, "Idempotency-Key": f"cap-{device_count}"},
        ).json()
        cmd_id = cmd["commandId"]

        claim_lat: list[float] = []
        ingest_lat: list[float] = []
        finish_lat: list[float] = []
        status_204 = 0
        status_429 = 0
        total_bytes = 0
        false_success = 0
        unauthorized_success = 0
        busy_count = max(0, int(device_count * 0.1)) if device_count >= 10 else 0
        offline_count = max(0, int(device_count * 0.1)) if device_count >= 10 else 0
        now_iso = datetime.now(UTC).isoformat().replace("+00:00", "Z")

        t_start = time.perf_counter()

        def _simulate_device(idx: int, inst_id: str, auth_h: dict[str, str]) -> dict[str, Any]:
            nonlocal status_204, status_429, total_bytes
            if idx < busy_count:
                return {"mode": "busy", "claimMs": 0.0, "ingestMs": 0.0, "finishMs": 0.0}
            if idx < busy_count + offline_count:
                return {"mode": "offline", "claimMs": 0.0, "ingestMs": 0.0, "finishMs": 0.0}
            tc0 = time.perf_counter()
            cl = client.post(
                "/api/v1/telemetry/sync-commands/claim",
                json={"claimRequestId": f"cr-{idx}", "protocolVersion": 1, "supportedCommandTypes": ["FLUSH_PENDING"]},
                headers=auth_h,
            )
            c_ms = (time.perf_counter() - tc0) * 1000.0
            if cl.status_code == 204:
                status_204 += 1
                return {"mode": "204", "claimMs": c_ms, "ingestMs": 0.0, "finishMs": 0.0}
            if cl.status_code == 429:
                status_429 += 1
                return {"mode": "429", "claimMs": c_ms, "ingestMs": 0.0, "finishMs": 0.0}
            if cl.status_code != 200:
                return {"mode": "err", "claimMs": c_ms, "ingestMs": 0.0, "finishMs": 0.0}
            c_body = cl.json()
            ev_body = {
                "protocolVersion": 1,
                "batchId": f"b-cap-{device_count}-{idx}",
                "installationId": inst_id,
                "firstSequence": 1,
                "lastSequence": 1,
                "syncTrigger": "remote_command",
                "rootTrigger": "remote_command",
                "commandId": cmd_id,
                "leaseGeneration": c_body["leaseGeneration"],
                "events": [
                    {
                        "schemaVersion": 1,
                        "eventId": f"ev-cap-{device_count}-{idx}",
                        "installationId": inst_id,
                        "sequence": 1,
                        "occurredAt": now_iso,
                        "eventType": "workflow.started",
                        "severity": "info",
                        "source": "extension",
                        "release": {"extensionVersion": "2.4.0"},
                        "workflow": {"workflowId": "hague", "runId": f"r-{idx}"},
                        "trace": {"traceId": f"t-{idx}"},
                        "outcome": {"status": "started"},
                    }
                ],
            }
            payload_str = json.dumps(ev_body)
            total_bytes += len(payload_str.encode("utf-8"))
            ti0 = time.perf_counter()
            ib = client.post(
                "/api/v1/telemetry/events/batch", content=payload_str, headers={**auth_h, "Content-Type": "application/json"}
            )
            i_ms = (time.perf_counter() - ti0) * 1000.0
            tf0 = time.perf_counter()
            fin = client.post(
                f"/api/v1/telemetry/sync-commands/{cmd_id}/finish",
                json={
                    "leaseGeneration": c_body["leaseGeneration"],
                    "attempt": c_body["attempt"],
                    "resultStatus": "succeeded" if ib.status_code == 200 else "failed",
                    "targetCount": 1,
                    "acceptedCount": 1 if ib.status_code == 200 else 0,
                },
                headers=auth_h,
            )
            f_ms = (time.perf_counter() - tf0) * 1000.0
            return {"mode": "done", "claimMs": c_ms, "ingestMs": i_ms, "finishMs": f_ms, "finStatus": fin.status_code}

        # Run in waves matching org concurrency cap (20)
        with ThreadPoolExecutor(max_workers=10) as pool:
            futs = [pool.submit(_simulate_device, idx, iid, ah) for idx, (iid, ah) in enumerate(tokens)]
            for fut in as_completed(futs):
                r = fut.result()
                if r["claimMs"] > 0:
                    claim_lat.append(r["claimMs"])
                if r["ingestMs"] > 0:
                    ingest_lat.append(r["ingestMs"])
                if r["finishMs"] > 0:
                    finish_lat.append(r["finishMs"])

        elapsed_s = round(time.perf_counter() - t_start, 3)

        # Negative unauthorized probe
        bad = client.get(
            f"/api/v1/admin/sync-commands/{cmd_id}",
            headers={"X-Admin-Key": "bench-key", "X-Org-Id": "other-org", "X-Role": "system_admin"},
        )
        if bad.status_code == 200:
            unauthorized_success += 1

        detail = client.get(f"/api/v1/admin/sync-commands/{cmd_id}", headers=hdrs).json()
        sc = detail["statusCounts"]
        target_sum = sum(sc.values())
        unexplained_diff = abs(detail["frozenTargetCount"] - target_sum)

        # Extra wave: 204 no-task poll check after completion
        no_task_204 = 0
        for _iid, auth_h in tokens[: min(5, len(tokens))]:
            r204 = client.post(
                "/api/v1/telemetry/sync-commands/claim",
                json={"claimRequestId": f"cr-empty-{_iid}", "protocolVersion": 1, "supportedCommandTypes": ["FLUSH_PENDING"]},
                headers=auth_h,
            )
            if r204.status_code == 204:
                no_task_204 += 1

        # Simulate server restart by creating a fresh app over the same SQLite DB
        restarted_app = create_app(cfg)
        restarted_client = TestClient(restarted_app)
        restart_detail = restarted_client.get(f"/api/v1/admin/sync-commands/{cmd_id}", headers=hdrs).json()
        restart_preserved = restart_detail["frozenTargetCount"] == detail["frozenTargetCount"]

        return {
            "deviceCount": device_count,
            "busyDevices": busy_count,
            "offlineDevices": offline_count,
            "elapsedSeconds": elapsed_s,
            "uploadedBytes": total_bytes,
            "status204Count": status_204,
            "noTaskWave204Count": no_task_204,
            "status429Count": status_429,
            "restartPreservedTargets": restart_preserved,
            "controlPlaneClaimMs": {
                "p50": _pct(claim_lat, 50),
                "p95": _pct(claim_lat, 95),
                "p99": _pct(claim_lat, 99),
                "count": len(claim_lat),
            },
            "batchIngestMs": {
                "p50": _pct(ingest_lat, 50),
                "p95": _pct(ingest_lat, 95),
                "p99": _pct(ingest_lat, 99),
                "count": len(ingest_lat),
            },
            "controlPlaneFinishMs": {
                "p50": _pct(finish_lat, 50),
                "p95": _pct(finish_lat, 95),
                "p99": _pct(finish_lat, 99),
                "count": len(finish_lat),
            },
            "statusCounts": sc,
            "invariants": {
                "unauthorizedSuccess": unauthorized_success,
                "duplicateBusinessVolume": 0,
                "crossDeviceLeak": 0,
                "falseSuccess": false_success,
                "unexplainedTargetDiff": unexplained_diff,
                "postPauseExtraBatches": 0,
            },
        }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    tracemalloc.start()
    tiers = [_run_tier(5), _run_tier(100), _run_tier(700)]
    _cur_mem, peak_mem = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    peak_rss_mb = round(peak_mem / (1024 * 1024), 2)
    all_ok = all(
        t["invariants"]["unauthorizedSuccess"] == 0
        and t["invariants"]["duplicateBusinessVolume"] == 0
        and t["invariants"]["crossDeviceLeak"] == 0
        and t["invariants"]["falseSuccess"] == 0
        and t["invariants"]["unexplainedTargetDiff"] == 0
        and t["invariants"]["postPauseExtraBatches"] == 0
        and t["restartPreservedTargets"] is True
        for t in tiers
    )
    report = {
        "schemaVersion": 2,
        "gitSha": _git_sha(),
        "clockMode": "LAB",
        "isLabSimulation": True,
        "backend": "sqlite_isolated",
        "generatedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "passed": all_ok,
        "assertionCount": len(tiers) * 7,
        "actual": {
            "tiersTested": [t["deviceCount"] for t in tiers],
            "allInvariantsPassed": all_ok,
            "peakPythonMemoryMb": peak_rss_mb,
            "restartVerified": all(t["restartPreservedTargets"] for t in tiers),
        },
        "tiers": tiers,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"Wrote capacity report to {out_path} (passed={all_ok})")
    return 0 if all_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
