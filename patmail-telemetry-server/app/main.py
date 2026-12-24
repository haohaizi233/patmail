"""FastAPI application entrypoint for PatMail Telemetry Server."""

from __future__ import annotations

import gzip
import json
import os
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import ValidationError

from app.core.config import Settings, load_settings
from app.core.database import Database
from app.domain.analytics import utc_now_iso
from app.repositories.telemetry_repo import TelemetryRepository
from app.schemas.telemetry import (
    BaselineUpsert,
    BatchRequest,
    BatchResponse,
    EnrollRequest,
    EnrollResponse,
    ErrorLifecycleUpdate,
    RejectedEvent,
    TelemetryEventV1,
)
from app.security.auth import (
    AuthPrincipal,
    detect_sensitive_event,
    generate_credential,
    hash_credential,
    verify_credential,
)

MIGRATION_FILE = Path(__file__).resolve().parent.parent / "migrations" / "001_initial_schema.sql"


def create_app(settings: Settings | None = None) -> FastAPI:
    cfg = settings or load_settings()
    db = Database(cfg.database_url)
    db.init_schema(MIGRATION_FILE)
    repo = TelemetryRepository(db)

    app = FastAPI(title="PatMail Telemetry Server", version="1.0.0")
    app.state.settings = cfg
    app.state.db = db
    app.state.repo = repo

    def resolve_principal(
        x_admin_key: str | None = Header(default=None),
        x_org_id: str | None = Header(default=None),
        x_role: str | None = Header(default=None),
        x_department_id: str | None = Header(default=None),
        x_actor_id: str | None = Header(default=None),
    ) -> AuthPrincipal:
        if cfg.admin_api_key and x_admin_key != cfg.admin_api_key:
            raise HTTPException(status_code=401, detail="invalid_admin_key")
        if not x_org_id or not x_role:
            raise HTTPException(status_code=401, detail="missing_auth_context")
        return AuthPrincipal(
            actor_id=x_actor_id or "api-user",
            organization_id=x_org_id,
            role=x_role,
            department_id=x_department_id,
        )

    def require_permission(permission: str):
        def _dep(principal: AuthPrincipal = Depends(resolve_principal)) -> AuthPrincipal:
            if not principal.has_permission(permission):
                raise HTTPException(status_code=403, detail=f"missing_permission:{permission}")
            return principal

        return _dep

    @app.get("/healthz")
    def healthz() -> dict[str, str]:
        return {"status": "ok", "time": utc_now_iso()}

    @app.get("/readyz")
    def readyz() -> dict[str, Any]:
        ok = db.health_check()
        if not ok:
            raise HTTPException(status_code=503, detail="database_unavailable")
        return {"status": "ready", "time": utc_now_iso()}

    @app.post("/api/v1/installations/enroll", response_model=EnrollResponse)
    def enroll(payload: EnrollRequest) -> EnrollResponse:
        token = generate_credential()
        repo.enroll_installation(
            installation_id=payload.installationId,
            organization_id=payload.organizationId,
            department_id=payload.departmentId,
            credential_hash=hash_credential(token),
            extension_version=payload.extensionVersion,
            desktop_version=payload.desktopVersion,
            browser_major_version=payload.browserMajorVersion,
            compatibility_target=payload.compatibilityTarget,
        )
        return EnrollResponse(
            installationId=payload.installationId,
            organizationId=payload.organizationId,
            token=token,
            syncWindow={"timezone": "Asia/Shanghai", "windowStart": "12:00", "windowEnd": "14:00"},
        )

    @app.post("/api/v1/installations/{installation_id}/revoke")
    def revoke(
        installation_id: str,
        principal: AuthPrincipal = Depends(require_permission("installations:write")),
    ) -> dict[str, Any]:
        ok = repo.revoke_installation(installation_id, principal.organization_id)
        repo.write_audit_log(
            principal.organization_id,
            principal.actor_id,
            principal.role,
            "installation.revoke",
            installation_id,
            "ok" if ok else "not_found",
        )
        if not ok:
            raise HTTPException(status_code=404, detail="installation_not_found")
        return {"ok": True, "installationId": installation_id}

    @app.get("/api/v1/telemetry/config")
    def telemetry_config() -> dict[str, Any]:
        return {
            "protocolVersion": 1,
            "timezone": "Asia/Shanghai",
            "windowStart": "12:00",
            "windowEnd": "14:00",
            "maxBatchEvents": cfg.max_batch_events,
            "maxBatchBytes": cfg.max_batch_bytes,
        }

    @app.post("/api/v1/telemetry/events/batch", response_model=BatchResponse)
    async def ingest_batch(
        request: Request,
        authorization: str | None = Header(default=None),
        content_encoding: str | None = Header(default=None),
    ) -> BatchResponse:
        if not authorization or not authorization.lower().startswith("bearer "):
            raise HTTPException(status_code=401, detail="missing_bearer_token")
        raw_token = authorization.split(" ", 1)[1].strip()

        raw_body = await request.body()
        if len(raw_body) > cfg.max_batch_bytes:
            raise HTTPException(status_code=413, detail="batch_payload_too_large")

        if content_encoding and content_encoding.lower() == "gzip":
            try:
                decompressed = gzip.decompress(raw_body)
            except Exception as exc:
                raise HTTPException(status_code=400, detail="invalid_gzip_payload") from exc
            if len(decompressed) > cfg.max_decompressed_bytes:
                raise HTTPException(status_code=413, detail="decompressed_payload_too_large")
            raw_body = decompressed

        try:
            parsed_json = json.loads(raw_body.decode("utf-8"))
            batch = BatchRequest.model_validate(parsed_json)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"invalid_batch_schema:{type(exc).__name__}") from exc

        if len(batch.events) > cfg.max_batch_events:
            raise HTTPException(status_code=413, detail="batch_event_count_exceeded")

        inst = repo.get_installation(batch.installationId)
        if not inst or int(inst.get("credential_revoked") or 0) == 1:
            raise HTTPException(status_code=403, detail="installation_revoked_or_unknown")
        if not verify_credential(raw_token, str(inst["credential_hash"])):
            raise HTTPException(status_code=401, detail="invalid_installation_credential")

        valid_events: list[TelemetryEventV1] = []
        rejected: list[RejectedEvent] = []
        for raw_ev in batch.events:
            ev_id = str(raw_ev.get("eventId") or "unknown")
            if raw_ev.get("schemaVersion") != 1:
                rejected.append(
                    RejectedEvent(eventId=ev_id, reason="unsupported_schema_version", errorCode="SCHEMA_VERSION", permanent=True)
                )
                continue
            sensitive = detect_sensitive_event(raw_ev)
            if sensitive:
                rejected.append(
                    RejectedEvent(eventId=ev_id, reason=sensitive, errorCode="SENSITIVE_DATA_REJECTED", permanent=True)
                )
                continue
            try:
                ev = TelemetryEventV1.model_validate(raw_ev)
                valid_events.append(ev)
            except ValidationError:
                rejected.append(
                    RejectedEvent(eventId=ev_id, reason="event_validation_failed", errorCode="SCHEMA_INVALID", permanent=True)
                )

        accepted, duplicates = repo.ingest_events_atomic(
            batch_id=batch.batchId,
            installation_id=batch.installationId,
            organization_id=str(inst["organization_id"]),
            department_id=inst.get("department_id"),
            first_sequence=batch.firstSequence,
            last_sequence=batch.lastSequence,
            events=valid_events,
            rejected_count=len(rejected),
        )
        return BatchResponse(
            protocolVersion=1,
            batchId=batch.batchId,
            acceptedEventIds=accepted,
            duplicateEventIds=duplicates,
            rejectedEvents=rejected,
            serverTime=utc_now_iso(),
        )

    @app.get("/api/v1/metrics/overview")
    def metrics_overview(
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
        department_id: str | None = Query(default=None, alias="departmentId"),
    ) -> dict[str, Any]:
        scoped_dept = principal.department_id if principal.role == "department_manager" else department_id
        return repo.get_overview_metrics(principal.organization_id, scoped_dept)

    @app.get("/api/v1/metrics/workflows")
    def metrics_workflows(
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
    ) -> dict[str, Any]:
        return {"items": repo.get_workflow_metrics(principal.organization_id)}

    @app.get("/api/v1/metrics/efficiency")
    def metrics_efficiency(
        principal: AuthPrincipal = Depends(require_permission("efficiency:read")),
    ) -> dict[str, Any]:
        overview = repo.get_overview_metrics(principal.organization_id)
        baselines = repo.list_baselines(principal.organization_id)
        return {"overview": overview, "baselines": baselines}

    @app.get("/api/v1/baselines")
    def list_baselines(
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
    ) -> dict[str, Any]:
        return {"items": repo.list_baselines(principal.organization_id)}

    @app.post("/api/v1/baselines")
    def create_baseline(
        payload: BaselineUpsert,
        principal: AuthPrincipal = Depends(require_permission("baselines:write")),
    ) -> dict[str, Any]:
        created = repo.upsert_baseline(principal.organization_id, payload)
        repo.write_audit_log(
            principal.organization_id, principal.actor_id, principal.role, "baseline.create", payload.workflowId, "ok"
        )
        return created

    @app.get("/api/v1/workflow-runs")
    def workflow_runs(
        principal: AuthPrincipal = Depends(require_permission("runs:read")),
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        status: str | None = Query(default=None),
        version: str | None = Query(default=None, alias="extensionVersion"),
        limit: int = Query(default=50, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
    ) -> dict[str, Any]:
        return repo.list_runs(principal.organization_id, workflow_id, status, version, limit, offset)

    @app.get("/api/v1/workflow-runs/{run_id}/spans")
    def workflow_run_spans(
        run_id: str,
        principal: AuthPrincipal = Depends(require_permission("runs:read")),
    ) -> dict[str, Any]:
        spans = repo.get_run_spans(principal.organization_id, run_id)
        return {"runId": run_id, "items": spans}

    @app.get("/api/v1/errors")
    def errors_list(
        principal: AuthPrincipal = Depends(require_permission("errors:read")),
        status: str | None = Query(default=None),
    ) -> dict[str, Any]:
        return {"items": repo.list_errors(principal.organization_id, status)}

    @app.patch("/api/v1/errors/{fingerprint}")
    def error_update(
        fingerprint: str,
        payload: ErrorLifecycleUpdate,
        principal: AuthPrincipal = Depends(require_permission("errors:write")),
    ) -> dict[str, Any]:
        ok = repo.update_error_status(principal.organization_id, fingerprint, payload.status)
        if not ok:
            raise HTTPException(status_code=404, detail="error_not_found")
        return {"ok": True, "fingerprint": fingerprint, "status": payload.status}

    @app.get("/api/v1/releases/regressions")
    def release_regressions(
        principal: AuthPrincipal = Depends(require_permission("releases:read")),
    ) -> dict[str, Any]:
        return {"items": repo.get_release_regressions(principal.organization_id)}

    @app.get("/api/v1/installations")
    def installations_list(
        principal: AuthPrincipal = Depends(require_permission("installations:read")),
    ) -> dict[str, Any]:
        return {"items": repo.list_installations(principal.organization_id)}

    @app.post("/api/v1/aggregation/rebuild")
    def rebuild_agg(
        principal: AuthPrincipal = Depends(require_permission("installations:write")),
    ) -> dict[str, Any]:
        count = repo.rebuild_daily_metrics(principal.organization_id)
        return {"ok": True, "buckets": count}

    static_dir = Path(os.getenv("TELEMETRY_STATIC_DIR", str(Path(__file__).resolve().parent.parent / "static")))
    index_file = static_dir / "index.html"
    assets_dir = static_dir / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")
    if index_file.is_file():

        @app.get("/", include_in_schema=False)
        def serve_index() -> FileResponse:
            return FileResponse(str(index_file))

    return app


app = create_app()
