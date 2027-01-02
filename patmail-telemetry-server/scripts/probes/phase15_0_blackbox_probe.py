"""Standalone black-box HTTP probe for Phase 15.0 Ocean Control Plane.

Zero imports from `app.ocean_control` internals. Runs purely over HTTP against `--base-url`.
"""

from __future__ import annotations

import argparse
import base64
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import httpx


def _b64u(obj: dict[str, Any]) -> str:
    return base64.urlsafe_b64encode(json.dumps(obj, separators=(",", ":")).encode("utf-8")).rstrip(b"=").decode("ascii")


def run_probe(base_url: str, fixture: dict[str, Any]) -> dict[str, Any]:
    results: list[dict[str, Any]] = []
    passed_all = True

    def record(check_id: str, ok: bool, detail: Any) -> None:
        nonlocal passed_all
        if not ok:
            passed_all = False
        results.append({"id": check_id, "ok": ok, "detail": detail})

    with httpx.Client(base_url=base_url, timeout=15.0) as client:
        # 1. Unauthenticated / dev-header / telemetry-token rejected
        r_unauth = client.get("/api/v1/ocean-control/capabilities")
        r_dev = client.get(
            "/api/v1/ocean-control/capabilities",
            headers={"X-Org-Id": fixture["orgA"], "X-Role": "system_admin", "X-Admin-Key": "invalid"},
        )
        r_tel = client.get("/api/v1/ocean-control/capabilities", headers={"Authorization": f"Bearer {fixture['telemetryToken']}"})
        record(
            "BB01-auth-boundaries",
            r_unauth.status_code == 401 and r_dev.status_code == 401 and r_tel.status_code == 401,
            {"unauth": r_unauth.status_code, "devHeader": r_dev.status_code, "telemetryToken": r_tel.status_code},
        )

        # 2. Cross-tenant isolation
        r_cross = client.get(
            f"/api/v1/ocean-control/submissions/{fixture['submissionId']}",
            headers={"Authorization": f"Bearer {fixture['orgBToken']}"},
        )
        r_cross_list = client.get(
            "/api/v1/ocean-control/submissions",
            headers={"Authorization": f"Bearer {fixture['orgBToken']}"},
        )
        record(
            "BB02-cross-tenant-isolation",
            r_cross.status_code in {403, 404} and r_cross_list.status_code == 200 and r_cross_list.json().get("total") == 0,
            {"detailStatus": r_cross.status_code, "listTotal": r_cross_list.json().get("total")},
        )

        # 3. Unverified client_reported_synthetic submission cannot be approved
        r_unreg = client.post(
            "/api/v1/ocean-control/submissions",
            headers={"Authorization": f"Bearer {fixture['submitterToken']}"},
            json={**fixture["submissionTemplate"], "idempotencyKey": "bb_unreg_01", "artifactId": "art_bb_missing_99"},
        )
        unreg_id = r_unreg.json().get("submissionId", "")
        r_unreg_app = client.post(
            f"/api/v1/ocean-control/submissions/{unreg_id}/approve",
            headers={"Authorization": f"Bearer {fixture['reviewerToken']}"},
            json={"idempotencyKey": "bb_unreg_app", "expectedRevision": 1, "reasonCode": "VERIFIED_LOW_RISK_PURE_PILOT"},
        )
        record(
            "BB03-unverified-artifact-blocked",
            r_unreg.status_code == 200
            and r_unreg.json().get("evidenceTier") == "client_reported_synthetic"
            and r_unreg_app.status_code == 422,
            {"tier": r_unreg.json().get("evidenceTier"), "approveStatus": r_unreg_app.status_code},
        )

        # 4. Production purpose rejected
        r_prod = client.post(
            "/api/v1/ocean-control/authorizations/redeem",
            headers={"Authorization": f"Bearer {fixture['submitterToken']}"},
            json={
                "operationId": "bb_prod_deny",
                "token": fixture["grantToken"],
                "purpose": "ocean.authorization.production-execution.v1",
                "installationId": fixture["installationId"],
            },
        )
        record("BB04-production-purpose-denied", r_prod.status_code == 403, {"status": r_prod.status_code})

        # 5. Tampered JWS rejected
        h_b64, _p_b64, s_b64 = fixture["grantToken"].split(".")
        tampered = (
            f"{h_b64}.{_b64u({'grantId': 'eau_tampered', 'purpose': 'ocean.authorization.synthetic-redemption.v1'})}.{s_b64}"
        )
        r_tamp = client.post(
            "/api/v1/ocean-control/authorizations/redeem",
            headers={"Authorization": f"Bearer {fixture['submitterToken']}"},
            json={
                "operationId": "bb_tamp_01",
                "token": tampered,
                "purpose": "ocean.authorization.synthetic-redemption.v1",
                "installationId": fixture["installationId"],
            },
        )
        record("BB05-tampered-jws-denied", r_tamp.status_code == 403, {"status": r_tamp.status_code})

        # 6. 20-way concurrent redemption yields EXACTLY 1 winner
        def _redeem(idx: int) -> tuple[int, dict[str, Any]]:
            resp = client.post(
                "/api/v1/ocean-control/authorizations/redeem",
                headers={"Authorization": f"Bearer {fixture['submitterToken']}"},
                json={
                    "operationId": f"bb_race_{idx:02d}",
                    "token": fixture["grantToken"],
                    "purpose": "ocean.authorization.synthetic-redemption.v1",
                    "installationId": fixture["installationId"],
                },
            )
            return resp.status_code, resp.json()

        with ThreadPoolExecutor(max_workers=20) as pool:
            race = list(pool.map(_redeem, range(20)))
        winners = [b for c, b in race if c == 200]
        replays = [b for c, b in race if c == 409]
        ok_race = (
            len(winners) == 1
            and len(replays) == 19
            and winners[0].get("executionOccurred") is False
            and winners[0].get("executorInvocations") == 0
        )
        record("BB06-20-way-concurrent-redemption", ok_race, {"winners": len(winners), "replays": len(replays)})

    return {"passed": passed_all, "baseUrl": base_url, "checks": results}


def main() -> int:
    parser = argparse.ArgumentParser(description="Phase 15.0 black-box HTTP probe")
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--fixture-json", required=True)
    args = parser.parse_args()
    with open(args.fixture_json, encoding="utf-8") as fh:
        fixture = json.load(fh)
    report = run_probe(args.base_url, fixture)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
