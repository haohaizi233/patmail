"""FastAPI application entrypoint for PatMail Telemetry Server (Phase 8 hardened)."""

from __future__ import annotations

import json
import os
import re
import shutil
import time
import zlib
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import ValidationError

from app.core.analytics_cache import AnalyticsCache
from app.core.config import Settings, load_settings
from app.core.database import Database
from app.domain.alerting import DEFAULT_ALERT_RULES, AlertEngine
from app.domain.analytics import utc_now_iso
from app.domain.catalog_service import (
    CatalogConflictError,
    CatalogIntegrityError,
    CatalogPublishError,
    CatalogUnavailableError,
    MeasurementCatalogService,
)
from app.domain.data_quality import evaluate_layered_data_quality
from app.domain.historical_resolution_service import HistoricalResolutionError, HistoricalResolutionService
from app.domain.history_inspector import inspect_history
from app.domain.measurement_catalog import TrustedMeasurementCatalog
from app.domain.ops_metrics import OpsMetricsCollector
from app.domain.receipt_verifier import verify_window_sync_closure
from app.domain.remote_sync import RemoteSyncError
from app.domain.retention import evaluate_retention_dry_run
from app.domain.sync_window import resolve_effective_window
from app.domain.timestamps import ReportTimeRangeError, parse_rfc3339_utc
from app.ocean_control.router import build_ocean_control_router
from app.ocean_control.service import OceanControlService
from app.repositories.account_analytics_repo import AccountAnalyticsRepository
from app.repositories.analytics_repo import AnalyticsRepository
from app.repositories.identity_repo import IdentityError, IdentityRepository
from app.repositories.phase10_repo import Phase10Repository
from app.repositories.remote_sync_repo import RemoteSyncRepository
from app.repositories.telemetry_repo import TelemetryRepository
from app.schemas.identity import IdentityObservationBatchRequest, IdentityResolutionRequest
from app.schemas.remote_sync import (
    DeviceClaimRequest,
    DeviceFinishRequest,
    DeviceProgressRequest,
    DeviceReconcileRequest,
    SyncCommandCancelRequest,
    SyncCommandCreateRequest,
    SyncCommandPreviewRequest,
    SyncCommandRetryFailedRequest,
)
from app.schemas.telemetry import (
    AdminUserCreate,
    AlertActionRequest,
    BaselineLifecycleUpdate,
    BaselineUpsert,
    BatchRequest,
    BatchResponse,
    DiagnosticSessionCreate,
    EnrollmentTokenCreate,
    EnrollmentTokenResponse,
    EnrollRequest,
    EnrollResponse,
    ErrorLifecycleUpdate,
    HistoricalResolutionApplyRequest,
    HistoricalResolutionPreviewRequest,
    HistoricalResolutionRevokeRequest,
    LoginRequest,
    LoginResponse,
    PolicyAckRequest,
    PolicyDraftCreate,
    PolicyPublishRequest,
    PolicyRollbackRequest,
    RejectedEvent,
    SyncSessionReceiptRequest,
    TelemetryEventV1,
    WorkflowCatalogReportRequest,
)
from app.security.auth import (
    AuthPrincipal,
    TenantScope,
    detect_sensitive_event,
    verify_credential,
)

MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "migrations"


async def read_body_bounded(request: Request, max_bytes: int) -> bytes:
    """Stream request body and abort immediately when exceeding max_bytes."""
    buf = bytearray()
    async for chunk in request.stream():
        if len(buf) + len(chunk) > max_bytes:
            raise HTTPException(status_code=413, detail="batch_payload_too_large")
        buf.extend(chunk)
    return bytes(buf)


def decompress_gzip_bounded(raw: bytes, max_bytes: int) -> bytes:
    """Streaming gzip decompression that halts immediately if decompressed size exceeds max_bytes."""
    try:
        dec = zlib.decompressobj(16 + zlib.MAX_WBITS)
        out = bytearray()
        chunk_size = 64 * 1024
        for idx in range(0, len(raw), chunk_size):
            part = dec.decompress(raw[idx : idx + chunk_size], max_bytes - len(out) + 1)
            out.extend(part)
            if len(out) > max_bytes or dec.unconsumed_tail:
                raise HTTPException(status_code=413, detail="decompressed_payload_too_large")
        tail = dec.flush()
        if len(out) + len(tail) > max_bytes:
            raise HTTPException(status_code=413, detail="decompressed_payload_too_large")
        out.extend(tail)
        return bytes(out)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail="invalid_gzip_payload") from exc


def create_app(settings: Settings | None = None) -> FastAPI:
    cfg = settings or load_settings()
    cfg.validate_startup()
    db = Database(cfg.database_url, pool_min=cfg.db_pool_min, pool_max=cfg.db_pool_max)
    with db.schema_bootstrap_lock():
        for migration in sorted(MIGRATIONS_DIR.glob("*.sql")):
            db.init_schema(migration)
        db.ensure_phase10_columns()
        db.ensure_phase10_3r1_schema()
        db.ensure_phase10_3r2_schema()
        db.ensure_phase10_3r4_schema()
        db.ensure_phase10_3r5_schema()
        db.ensure_phase10_3r51_schema()
        db.ensure_phase10_3r52a_schema()
        db.ensure_phase10_3r52e_schema()
        db.ensure_phase10_3r52f_schema()
        db.ensure_phase12_0_schema()
        db.ensure_phase12_1_schema()
        db.ensure_phase12_2_schema()
        db.ensure_phase12_4_schema()
        db.ensure_phase13_network_schema()
        db.ensure_phase15_0_schema()
    repo = TelemetryRepository(db, report_timezone=cfg.report_timezone)
    identity_repo = IdentityRepository(db)
    account_analytics_repo = AccountAnalyticsRepository(db)
    p10 = Phase10Repository(db)
    remote_sync_repo = RemoteSyncRepository(db)
    analytics_repo = AnalyticsRepository(db, p10, report_timezone=cfg.report_timezone)
    measurement_catalog = TrustedMeasurementCatalog()
    catalog_service = MeasurementCatalogService(db, repo, measurement_catalog)
    catalog_service.bootstrap()
    historical_resolution = HistoricalResolutionService(db, repo, catalog_service=catalog_service)
    analytics_cache = AnalyticsCache(
        enabled=cfg.analytics_cache_enabled,
        max_entries=cfg.analytics_cache_max_entries,
        ttl_seconds=cfg.analytics_cache_ttl_seconds,
    )
    ops_metrics = OpsMetricsCollector()
    alert_engine = AlertEngine(db)
    ocean_service = OceanControlService(db, repo, cfg)

    app = FastAPI(title="PatMail Telemetry Server", version="2.2.0")
    app.state.settings = cfg
    app.state.db = db
    app.state.repo = repo
    app.state.p10 = p10
    app.state.remote_sync_repo = remote_sync_repo
    app.state.analytics_repo = analytics_repo
    app.state.measurement_catalog = measurement_catalog
    app.state.catalog_service = catalog_service
    app.state.historical_resolution = historical_resolution
    app.state.analytics_cache = analytics_cache
    app.state.ops_metrics = ops_metrics
    app.state.alert_engine = alert_engine
    app.state.ocean_service = ocean_service
    app.include_router(build_ocean_control_router(ocean_service))

    def _bump_identity_rev(org_id: str) -> None:
        analytics_cache.bump_org(org_id)

    def _cached_analytics_with_etag(
        endpoint: str,
        scope: TenantScope,
        params: dict[str, Any],
        loader: Any,
        *,
        catalog_snapshot: Any = None,
    ) -> tuple[dict[str, Any], str]:
        scope_sig = f"{int(scope.restrict_departments)}:{','.join(sorted(scope.department_ids))}"
        cat_rev = int(getattr(catalog_snapshot, "revision", 0) or 0) if catalog_snapshot is not None else 0
        key = analytics_cache.make_key(
            organization_id=scope.organization_id,
            scope_signature=scope_sig,
            endpoint=endpoint,
            params=params,
            catalog_revision=cat_rev,
        )
        cached = analytics_cache.get(key)
        if cached is not None:
            return cached[0], cached[1]
        result: dict[str, Any] = loader()
        etag = analytics_cache.set(key, result)
        return result, etag

    def _cached_analytics(
        endpoint: str,
        scope: TenantScope,
        params: dict[str, Any],
        loader: Any,
        *,
        catalog_snapshot: Any = None,
    ) -> dict[str, Any]:
        payload, _etag = _cached_analytics_with_etag(endpoint, scope, params, loader, catalog_snapshot=catalog_snapshot)
        return payload

    @app.middleware("http")
    async def _ops_metrics_middleware(request: Request, call_next: Any) -> Response:
        ops_metrics.enter_request()
        t0 = time.perf_counter()
        status_code = 500
        try:
            response: Response = await call_next(request)
            status_code = response.status_code
            return response
        finally:
            dur_ms = (time.perf_counter() - t0) * 1000.0
            route = request.scope.get("route")
            tmpl = getattr(route, "path", None) or "unmatched"
            ops_metrics.exit_request(str(tmpl), status_code, dur_ms)

    def resolve_principal(
        authorization: str | None = Header(default=None),
        x_admin_key: str | None = Header(default=None),
        x_org_id: str | None = Header(default=None),
        x_role: str | None = Header(default=None),
        x_department_id: str | None = Header(default=None),
        x_actor_id: str | None = Header(default=None),
    ) -> AuthPrincipal:
        # 1. Preferred: real Bearer session token issued by /api/v1/auth/login
        if authorization and authorization.lower().startswith("bearer "):
            raw_tok = authorization.split(" ", 1)[1].strip()
            principal = repo.resolve_session_principal(raw_tok)
            if principal is None:
                raise HTTPException(status_code=401, detail="invalid_or_expired_session")
            return principal

        # 2. Controlled dev/test header auth (STRICTLY disabled in production)
        if cfg.allow_dev_header_auth and cfg.environment in {"development", "test"}:
            if cfg.admin_api_key and x_admin_key != cfg.admin_api_key:
                raise HTTPException(status_code=401, detail="invalid_admin_key")
            if not x_org_id or not x_role:
                raise HTTPException(status_code=401, detail="missing_auth_context")
            depts = (x_department_id,) if x_department_id else ()
            return AuthPrincipal(
                actor_id=x_actor_id or "dev-user",
                organization_id=x_org_id,
                roles=(x_role,),
                department_ids=depts,
            )

        raise HTTPException(status_code=401, detail="authentication_required")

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

    # --- Real admin authentication ---

    @app.post("/api/v1/auth/login", response_model=LoginResponse)
    def login(payload: LoginRequest) -> LoginResponse:
        res = repo.authenticate_user(payload.username, payload.password, cfg.session_ttl_hours)
        if not res:
            raise HTTPException(status_code=401, detail="invalid_credentials")
        return LoginResponse(**res)

    @app.post("/api/v1/auth/logout")
    def logout(authorization: str | None = Header(default=None)) -> dict[str, bool]:
        if authorization and authorization.lower().startswith("bearer "):
            repo.revoke_session(authorization.split(" ", 1)[1].strip())
        return {"ok": True}

    @app.get("/api/v1/auth/me")
    def auth_me(principal: AuthPrincipal = Depends(resolve_principal)) -> dict[str, Any]:
        from app.security.auth import resolve_role_permissions

        return {
            "userId": principal.actor_id,
            "organizationId": principal.organization_id,
            "roles": list(principal.roles),
            "departmentIds": list(principal.department_ids),
            "permissions": resolve_role_permissions(principal.roles),
            "oceanPermissions": ocean_service.resolve_user_ocean_permissions(principal.organization_id, principal.actor_id),
        }

    @app.post("/api/v1/admin/users")
    def create_user(
        payload: AdminUserCreate,
        principal: AuthPrincipal = Depends(require_permission("enrollment:write")),
    ) -> dict[str, Any]:
        return repo.create_admin_user(
            username=payload.username,
            password=payload.password,
            organization_id=principal.organization_id,
            department_ids=payload.departmentIds,
            roles=payload.roles,
        )

    # --- Enrollment tokens & Installation lifecycle (P0-05) ---

    @app.post("/api/v1/enrollment-tokens", response_model=EnrollmentTokenResponse)
    def issue_enrollment_token(
        payload: EnrollmentTokenCreate,
        principal: AuthPrincipal = Depends(require_permission("enrollment:write")),
    ) -> EnrollmentTokenResponse:
        raw_token, expires_at = repo.create_enrollment_token(
            organization_id=principal.organization_id,
            department_id=payload.departmentId,
            purpose=payload.purpose,
            expires_in_hours=payload.expiresInHours,
            issued_by=principal.actor_id,
        )
        repo.write_audit_log(
            principal.organization_id,
            principal.actor_id,
            principal.primary_role,
            "enrollment_token.issue",
            payload.departmentId or "org",
            "ok",
        )
        return EnrollmentTokenResponse(
            enrollmentToken=raw_token,
            organizationId=principal.organization_id,
            departmentId=payload.departmentId,
            expiresAt=expires_at,
        )

    @app.post("/api/v1/installations/enroll", response_model=EnrollResponse)
    def enroll(payload: EnrollRequest) -> EnrollResponse:
        org_id, dept_id, cred_or_err = repo.enroll_installation_with_token(
            installation_id=payload.installationId,
            enrollment_token=payload.enrollmentToken,
            extension_version=payload.extensionVersion,
            desktop_version=payload.desktopVersion,
            browser_major_version=payload.browserMajorVersion,
            compatibility_target=payload.compatibilityTarget,
            allow_public_enroll=(cfg.allow_public_enroll or cfg.allow_auto_enroll),
            default_org_id=cfg.default_org_id,
        )
        if org_id is None:
            status_code = (
                409 if cred_or_err == "installation_already_enrolled" else 403 if cred_or_err == "installation_revoked" else 401
            )
            raise HTTPException(status_code=status_code, detail=cred_or_err)
        analytics_cache.bump_org(org_id)
        return EnrollResponse(
            installationId=payload.installationId,
            organizationId=org_id,
            departmentId=dept_id,
            token=cred_or_err,
            syncWindow={"timezone": "Asia/Shanghai", "windowStart": "12:00", "windowEnd": "14:00"},
        )

    @app.post("/api/v1/installations/{installation_id}/rotate")
    def rotate(
        installation_id: str,
        principal: AuthPrincipal = Depends(require_permission("installations:write")),
    ) -> dict[str, Any]:
        new_cred = repo.rotate_installation_credential(installation_id, principal.organization_id)
        if not new_cred:
            raise HTTPException(status_code=404, detail="installation_not_found_or_revoked")
        repo.write_audit_log(
            principal.organization_id,
            principal.actor_id,
            principal.primary_role,
            "installation.rotate",
            installation_id,
            "ok",
        )
        return {"ok": True, "installationId": installation_id, "token": new_cred}

    @app.post("/api/v1/installations/{installation_id}/revoke")
    def revoke(
        installation_id: str,
        principal: AuthPrincipal = Depends(require_permission("installations:write")),
    ) -> dict[str, Any]:
        ok = repo.revoke_installation(installation_id, principal.organization_id)
        repo.write_audit_log(
            principal.organization_id,
            principal.actor_id,
            principal.primary_role,
            "installation.revoke",
            installation_id,
            "ok" if ok else "not_found",
        )
        if not ok:
            raise HTTPException(status_code=404, detail="installation_not_found")
        analytics_cache.bump_org(principal.organization_id)
        return {"ok": True, "installationId": installation_id}

    def _resolve_org_effective_window(organization_id: str) -> Any:
        published_policy: dict[str, Any] | None = None
        try:
            policies_res = p10.list_policies(organization_id)
            if isinstance(policies_res, dict):
                versions = policies_res.get("versions") or []
                if isinstance(versions, list):
                    for ver in versions:
                        if isinstance(ver, dict) and ver.get("status") == "published":
                            doc = ver.get("policy")
                            if isinstance(doc, dict):
                                published_policy = {
                                    **doc,
                                    "policyId": ver.get("policy_id") or doc.get("policyId"),
                                    "revision": ver.get("revision") if ver.get("revision") is not None else doc.get("revision"),
                                    "publishedAt": ver.get("published_at") or doc.get("publishedAt"),
                                }
                                break
                if published_policy is None:
                    pol_items = policies_res.get("items")
                    if isinstance(pol_items, list):
                        published_policy = next(
                            (p for p in pol_items if isinstance(p, dict) and p.get("status") == "published"),
                            None,
                        )
        except Exception:
            published_policy = None
        return resolve_effective_window(
            published_policy,
            default_timezone=cfg.report_timezone,
            default_batch_limit=cfg.max_batch_events,
            default_max_batch_bytes=cfg.max_batch_bytes,
        )

    def _compute_window_coverage_snapshot(
        scope: TenantScope,
        *,
        target_date: str | None = None,
        window_days: int = 1,
        expected_devices: list[str] | None = None,
        excluded_devices: dict[str, str] | None = None,
        include_technical_details: bool = True,
    ) -> dict[str, Any]:
        eff_win = _resolve_org_effective_window(scope.organization_id)
        win_tz = ZoneInfo(eff_win.timezone)
        now_dt = datetime.now(UTC)
        local_now = now_dt.astimezone(win_tz)
        today_local = local_now.date()
        start_h, start_m = (int(x) for x in eff_win.window_start.split(":", 1))
        end_h, end_m = (int(x) for x in eff_win.window_end.split(":", 1))
        today_win_start_local = datetime(today_local.year, today_local.month, today_local.day, start_h, start_m, tzinfo=win_tz)
        today_win_end_local = datetime(today_local.year, today_local.month, today_local.day, end_h, end_m, tzinfo=win_tz)

        if target_date:
            sel_date = datetime.fromisoformat(target_date).date()
            sel_win_start = datetime(sel_date.year, sel_date.month, sel_date.day, start_h, start_m, tzinfo=win_tz)
            sel_win_end = datetime(sel_date.year, sel_date.month, sel_date.day, end_h, end_m, tzinfo=win_tz)
            in_progress = sel_win_start <= local_now < sel_win_end
        else:
            sel_date = today_local if local_now >= today_win_end_local else (today_local - timedelta(days=1))
            in_progress = today_win_start_local <= local_now < today_win_end_local

        safe_days = max(1, min(window_days, 30))
        window_dates = [(sel_date - timedelta(days=d)).isoformat() for d in range(safe_days)]
        latest_win_date_str = window_dates[0]
        window_ranges_by_date: dict[str, tuple[int, int, str, str]] = {}
        for d_str in window_dates:
            d_obj = datetime.fromisoformat(d_str).date()
            ws_dt = datetime(d_obj.year, d_obj.month, d_obj.day, start_h, start_m, tzinfo=win_tz).astimezone(UTC)
            we_dt = datetime(d_obj.year, d_obj.month, d_obj.day, end_h, end_m, tzinfo=win_tz).astimezone(UTC)
            window_ranges_by_date[d_str] = (
                int(ws_dt.timestamp() * 1_000_000),
                int(we_dt.timestamp() * 1_000_000),
                ws_dt.isoformat().replace("+00:00", "Z"),
                we_dt.isoformat().replace("+00:00", "Z"),
            )
        min_win_us = min(r[0] for r in window_ranges_by_date.values())
        max_win_us = max(r[1] for r in window_ranges_by_date.values())
        latest_ws_us, latest_we_us, latest_ws_iso, latest_we_iso = window_ranges_by_date[latest_win_date_str]

        excluded = excluded_devices or {}
        with db.transaction() as conn:
            cur = conn.cursor()
            inst_clauses = ["organization_id = ?", "credential_revoked = 0"]
            inst_params: list[Any] = [scope.organization_id]
            if scope.restrict_departments:
                if not scope.department_ids:
                    active_insts: list[dict[str, Any]] = []
                else:
                    dp = ", ".join(["?"] * len(scope.department_ids))
                    inst_clauses.append(f"department_id IN ({dp})")
                    inst_params.extend(scope.department_ids)
                    cur.execute(
                        db.adapt_sql(
                            "SELECT installation_id, department_id, created_at, last_sync_at, last_received_at, "
                            "estimated_queue_size, extension_version FROM installations WHERE " + " AND ".join(inst_clauses)
                        ),
                        tuple(inst_params),
                    )
                    active_insts = [dict(r) for r in cur.fetchall()]
            else:
                if scope.department_ids:
                    dp = ", ".join(["?"] * len(scope.department_ids))
                    inst_clauses.append(f"department_id IN ({dp})")
                    inst_params.extend(scope.department_ids)
                cur.execute(
                    db.adapt_sql(
                        "SELECT installation_id, department_id, created_at, last_sync_at, last_received_at, "
                        "estimated_queue_size, extension_version FROM installations WHERE " + " AND ".join(inst_clauses)
                    ),
                    tuple(inst_params),
                )
                active_insts = [dict(r) for r in cur.fetchall()]

            inst_by_id = {str(r.get("installation_id") or ""): r for r in active_insts if r.get("installation_id")}
            inst_created_dates: dict[str, str] = {}
            roster_ids: list[str] = []
            expected_set = {x.strip() for x in (expected_devices or []) if x.strip()}
            for iid, inst in inst_by_id.items():
                if iid in excluded:
                    continue
                created_raw = str(inst.get("created_at") or "")
                if created_raw:
                    try:
                        c_dt = datetime.fromisoformat(created_raw.replace("Z", "+00:00")).astimezone(win_tz)
                        inst_created_dates[iid] = c_dt.date().isoformat()
                    except ValueError:
                        inst_created_dates[iid] = ""
                else:
                    inst_created_dates[iid] = ""
                if expected_set:
                    if iid in expected_set:
                        roster_ids.append(iid)
                elif not created_raw or created_raw <= latest_we_iso:
                    roster_ids.append(iid)

            if expected_set:
                for missing_id in sorted(expected_set - set(roster_ids) - set(excluded.keys())):
                    roster_ids.append(missing_id)
            roster_ids = sorted(set(roster_ids))

            cur.execute(
                db.adapt_sql(
                    "SELECT organization_id, installation_id, batch_id, sync_session_id, sync_trigger, root_trigger, "
                    "first_sequence, last_sequence, queue_remaining, policy_revision, cohort_high_water_seq, "
                    "effective_window_start, effective_window_end, received_at, received_at_us, "
                    "accepted_count, duplicate_count, rejected_count "
                    "FROM telemetry_batches WHERE organization_id = ? "
                    "AND received_at_us >= ? AND received_at_us < ? "
                    "ORDER BY received_at_us DESC, batch_id DESC"
                ),
                (scope.organization_id, min_win_us, max_win_us),
            )
            batches_by_inst_day: dict[tuple[str, str], list[dict[str, Any]]] = {}
            for br in cur.fetchall():
                b_dict = dict(br)
                b_us = int(b_dict.get("received_at_us") or 0)
                iid = str(b_dict.get("installation_id") or "")
                for d_str, (ws_us, we_us, _ws_iso, _we_iso) in window_ranges_by_date.items():
                    if ws_us <= b_us < we_us:
                        batches_by_inst_day.setdefault((iid, d_str), []).append(b_dict)
                        break

            cur.execute(
                db.adapt_sql(
                    "SELECT organization_id, installation_id, sync_session_id, policy_revision, trigger, root_trigger, "
                    "parent_sync_session_id, retry_of_session_id, queue_state, "
                    "window_date, window_start, window_end, window_timezone, "
                    "pending_count, in_flight_count, cohort_high_water_seq, cohort_target_count, "
                    "cohort_acked_count, cohort_pending_count, cohort_quarantined_count, "
                    "dead_letter_count, permanently_rejected_count, conflict_count, "
                    "queue_snapshot_at, queue_snapshot_stage, result, received_at, received_at_us "
                    "FROM telemetry_sync_sessions WHERE organization_id = ? "
                    "AND received_at_us >= ? AND received_at_us < ? "
                    "ORDER BY received_at_us DESC, sync_session_id DESC"
                ),
                (scope.organization_id, min_win_us, max_win_us),
            )
            sessions_by_inst_day: dict[tuple[str, str], list[dict[str, Any]]] = {}
            for sr in cur.fetchall():
                s_dict = dict(sr)
                s_us = int(s_dict.get("received_at_us") or 0)
                iid = str(s_dict.get("installation_id") or "")
                for d_str, (ws_us, we_us, _ws_iso, _we_iso) in window_ranges_by_date.items():
                    if ws_us <= s_us < we_us:
                        sessions_by_inst_day.setdefault((iid, d_str), []).append(s_dict)
                        break

            cur.execute(
                db.adapt_sql(
                    "SELECT installation_id, COUNT(*) AS cnt FROM workflow_runs_v2 "
                    "WHERE organization_id = ? AND started_at_us >= ? AND started_at_us < ? "
                    "GROUP BY installation_id"
                ),
                (scope.organization_id, latest_ws_us - 86_400_000_000, latest_we_us),
            )
            run_counts = {str(r["installation_id"]): int(r["cnt"] or 0) for r in cur.fetchall()}

        verified_upload_count = 0
        verified_empty_count = 0
        unverified_count = 0
        unverified_by_reason: dict[str, int] = {}
        verified_dates_by_inst: dict[str, set[str]] = {}
        devices: list[dict[str, Any]] = []

        for iid in roster_ids:
            for d_str in window_dates:
                day_b = batches_by_inst_day.get((iid, d_str), [])
                day_s = sessions_by_inst_day.get((iid, d_str), [])
                if not day_b and not day_s:
                    continue
                dv = verify_window_sync_closure(
                    day_b,
                    day_s,
                    expected_window_date=d_str,
                    expected_window_start=eff_win.window_start,
                    expected_window_end=eff_win.window_end,
                    expected_timezone=eff_win.timezone,
                    expected_policy_revision=eff_win.policy_revision,
                )
                if dv["scheduledBusinessUploadVerified"] or dv["scheduledEmptyVerified"]:
                    verified_dates_by_inst.setdefault(iid, set()).add(d_str)

            latest_b = batches_by_inst_day.get((iid, latest_win_date_str), [])
            latest_s = sessions_by_inst_day.get((iid, latest_win_date_str), [])
            inst_row = inst_by_id.get(iid)
            if inst_row is None:
                category = "unverified"
                reason_code = "device_not_found_or_revoked"
                reason_zh = "终端不存在或已撤销"
                v_out = verify_window_sync_closure([], [])
            elif not latest_b and not latest_s:
                category = "unverified"
                reason_code = "no_batches"
                reason_zh = "窗口内无上传批次"
                v_out = verify_window_sync_closure([], [])
            else:
                v_out = verify_window_sync_closure(
                    latest_b,
                    latest_s,
                    expected_window_date=latest_win_date_str,
                    expected_window_start=eff_win.window_start,
                    expected_window_end=eff_win.window_end,
                    expected_timezone=eff_win.timezone,
                    expected_policy_revision=eff_win.policy_revision,
                )
                reason_code = str(v_out["receiptVerificationReason"])
                reason_zh = str(v_out["receiptVerificationLabelZh"])
                if v_out["scheduledBusinessUploadVerified"]:
                    category = "business_upload_verified"
                elif v_out["scheduledEmptyVerified"]:
                    category = "empty_check_verified"
                else:
                    category = "unverified"

            if category == "business_upload_verified":
                verified_upload_count += 1
            elif category == "empty_check_verified":
                verified_empty_count += 1
            else:
                unverified_count += 1
                unverified_by_reason[reason_code] = unverified_by_reason.get(reason_code, 0) + 1

            masked_id = f"{iid[:4]}***{iid[-4:]}" if len(iid) > 8 else f"{iid[:2]}***"
            entry: dict[str, Any] = {
                "installationId": iid if include_technical_details else masked_id,
                "maskedInstallationId": masked_id,
                "departmentId": (inst_row or {}).get("department_id") or "unassigned",
                "extensionVersion": (inst_row or {}).get("extension_version"),
                "category": category,
                "reasonCode": reason_code,
                "reasonLabelZh": reason_zh,
                "closureKind": v_out["closureKind"],
                "scheduledBusinessUploadVerified": v_out["scheduledBusinessUploadVerified"],
                "scheduledEmptyVerified": v_out["scheduledEmptyVerified"],
                "scheduledCheckVerified": v_out["scheduledCheckVerified"],
                "runCount": run_counts.get(iid, 0),
                "lastSyncAt": (inst_row or {}).get("last_sync_at"),
                "lastReceivedAt": (inst_row or {}).get("last_received_at"),
            }
            if include_technical_details:
                entry.update(
                    {
                        "matchedSessionId": v_out["matchedSessionId"],
                        "batchCount": v_out["batchCount"],
                        "scheduledBatchCount": v_out["scheduledBatchCount"],
                        "sessionBatchCount": v_out["sessionBatchCount"],
                        "provableBatchEventBound": v_out["provableBatchEventBound"],
                        "latestBatchReceivedAt": latest_b[0].get("received_at") if latest_b else None,
                        "receiptReceivedAt": latest_s[0].get("received_at") if latest_s else None,
                        "policyRevision": v_out["latestPolicyRevision"],
                        "cohortTargetCount": v_out["postAckCohortTargetCount"],
                        "cohortAckedCount": v_out["postAckCohortAckedCount"],
                        "cohortPendingCount": v_out["postAckCohortPendingCount"],
                        "pendingCount": v_out["postAckPendingCount"],
                        "inFlightCount": v_out["postAckInFlightCount"],
                        "postAckQueueState": v_out["postAckQueueState"],
                        "postAckResult": v_out["postAckResult"],
                    }
                )
            devices.append(entry)

        roster_n = len(roster_ids)
        check_exec = verified_upload_count + verified_empty_count
        max_missed_windows = 0
        missed_sample = 0
        for iid in roster_ids:
            c_date = inst_created_dates.get(iid, "")
            eligible_dates = [d for d in window_dates if (not c_date or d >= c_date)]
            if not eligible_dates:
                continue
            missed_sample += 1
            seen = verified_dates_by_inst.get(iid, set())
            streak = 0
            for d in eligible_dates:
                if d in seen:
                    break
                streak += 1
            if streak > max_missed_windows:
                max_missed_windows = streak

        return {
            "organizationId": scope.organization_id,
            "windowDate": latest_win_date_str,
            "windowStart": eff_win.window_start,
            "windowEnd": eff_win.window_end,
            "windowFromUtc": latest_ws_iso,
            "windowToUtc": latest_we_iso,
            "timezone": eff_win.timezone,
            "policyId": eff_win.policy_id,
            "policyRevision": eff_win.policy_revision,
            "inProgress": in_progress,
            "rosterCount": roster_n,
            "businessUploadVerifiedCount": verified_upload_count,
            "emptyCheckVerifiedCount": verified_empty_count,
            "unverifiedCount": unverified_count,
            "checkExecutedCount": check_exec,
            "checkCoverageRate": round(check_exec / roster_n, 4) if roster_n > 0 else None,
            "businessUploadShare": round(verified_upload_count / roster_n, 4) if roster_n > 0 else None,
            "unverifiedByReason": unverified_by_reason,
            "maxConsecutiveMissedWindows": max_missed_windows if missed_sample > 0 else None,
            "missedWindowSampleSize": missed_sample,
            "windowDaysEvaluated": safe_days,
            "activeTerminalsCount": len(active_insts),
            "devices": devices,
            "_internal": {
                "latestWinDate": latest_win_date_str,
                "activeInsts": active_insts,
                "rosterCount": roster_n,
                "verifiedUploadCount": verified_upload_count,
                "verifiedEmptyCount": verified_empty_count,
                "checkExecutedCount": check_exec,
                "maxMissedWindows": max_missed_windows,
                "missedSample": missed_sample,
                "effWin": eff_win,
            },
        }

    @app.get("/api/v1/telemetry/config")
    def telemetry_config(
        authorization: str | None = Header(default=None),
        x_admin_key: str | None = Header(default=None, alias="X-Admin-Key"),
        x_org_id: str | None = Header(default=None, alias="X-Org-Id"),
    ) -> dict[str, Any]:
        try:
            snapshot = catalog_service.acquire_active_snapshot()
        except CatalogUnavailableError as exc:
            raise HTTPException(
                status_code=503,
                detail={"errorCode": "CATALOG_UNAVAILABLE", "message": "Measurement catalog temporarily unavailable"},
            ) from exc
        cat_summary = snapshot.summary()
        target_org = cfg.default_org_id
        if authorization and authorization.lower().startswith("bearer "):
            raw_tok = authorization.split(" ", 1)[1].strip()
            principal_sess = repo.resolve_session_principal(raw_tok)
            if principal_sess and principal_sess.organization_id:
                target_org = str(principal_sess.organization_id)
            else:
                with db.transaction() as conn:
                    cur = conn.cursor()
                    cur.execute(
                        db.adapt_sql("SELECT organization_id, credential_hash FROM installations WHERE credential_revoked = 0")
                    )
                    for row in cur.fetchall():
                        rd = dict(row)
                        if verify_credential(raw_tok, str(rd["credential_hash"])):
                            target_org = str(rd["organization_id"])
                            break
        elif cfg.allow_dev_header_auth and x_admin_key and x_org_id and x_admin_key == cfg.admin_api_key:
            target_org = x_org_id
        eff_win = _resolve_org_effective_window(target_org)
        return {
            "protocolVersion": 1,
            "organizationId": target_org,
            "timezone": eff_win.timezone,
            "reportTimezone": cfg.report_timezone,
            "windowStart": eff_win.window_start,
            "windowEnd": eff_win.window_end,
            "policyId": eff_win.policy_id,
            "policyRevision": eff_win.policy_revision,
            "effectiveWindow": eff_win.to_dict(),
            "maxBatchEvents": cfg.max_batch_events,
            "maxBatchBytes": cfg.max_batch_bytes,
            "catalogSchemaVersion": cat_summary.get("schemaVersion"),
            "catalogVersion": cat_summary.get("catalogVersion"),
            "catalogDigest": cat_summary.get("contentDigest"),
            "catalogRevision": snapshot.revision,
            "workflowCount": cat_summary.get("workflowCount", 0),
            "metricCount": cat_summary.get("metricCount", 0),
            "legacyWorkflowCount": cat_summary.get("legacyWorkflowCount", 0),
            "supportsCatalogQuarantine": True,
            "supportsSyncSessionReceipts": True,
            "supportsScheduledEmptyChecks": True,
            "supportsIdentityProtocol": True,
            "oceanControlEnabled": bool(cfg.ocean_control_enabled),
            "protocolCapabilities": ["identity_scope_v1"],
        }

    # --- Streaming bounded idempotent ingestion (P0-08 + P1-05) ---

    @app.post("/api/v1/telemetry/events/batch", response_model=BatchResponse)
    async def ingest_batch(
        request: Request,
        authorization: str | None = Header(default=None),
        content_encoding: str | None = Header(default=None),
    ) -> BatchResponse:
        if not authorization or not authorization.lower().startswith("bearer "):
            raise HTTPException(status_code=401, detail="missing_bearer_token")
        raw_token = authorization.split(" ", 1)[1].strip()

        raw_body = await read_body_bounded(request, cfg.max_batch_bytes)
        try:
            active_snapshot = catalog_service.acquire_active_snapshot()
        except CatalogUnavailableError as exc:
            raise HTTPException(
                status_code=503,
                detail={"errorCode": "CATALOG_UNAVAILABLE", "message": "Measurement catalog temporarily unavailable"},
            ) from exc
        if content_encoding and content_encoding.lower() == "gzip":
            raw_body = decompress_gzip_bounded(raw_body, cfg.max_decompressed_bytes)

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

        valid_events: list[tuple[TelemetryEventV1, dict[str, Any]]] = []
        event_eligibility: dict[str, dict[str, Any]] = {}
        pre_rejected: list[RejectedEvent] = []
        rejection_meta: dict[str, dict[str, str | None]] = {}
        quarantined_ids: list[str] = []
        cat_summary = active_snapshot.summary()
        catalog_status = active_snapshot.compare_client_catalog(batch.catalogVersion, batch.catalogDigest)
        _ver_re = re.compile(r"^[0-9A-Za-z._-]{1,32}$")
        _ev_type_re = re.compile(r"^[a-z0-9._-]{1,64}$")
        _allowed_ev_prefixes = ("workflow.", "business.item.", "api.", "wal.", "step.", "telemetry.")
        inner_cat = getattr(active_snapshot, "catalog", active_snapshot)
        trusted_wf_ids = set(getattr(inner_cat, "_workflows", {}).keys())
        raw_inst_ver = inst.get("extension_version")
        trusted_ext_ver = str(raw_inst_ver) if raw_inst_ver and _ver_re.match(str(raw_inst_ver)) else None

        def _safe_rej_meta(raw_ev_obj: dict[str, Any]) -> dict[str, str | None]:
            raw_type = raw_ev_obj.get("eventType")
            ev_type_safe = (
                str(raw_type)
                if isinstance(raw_type, str) and raw_type.startswith(_allowed_ev_prefixes) and _ev_type_re.match(raw_type)
                else None
            )
            wf_obj = raw_ev_obj.get("workflow")
            raw_wf_id = wf_obj.get("workflowId") if isinstance(wf_obj, dict) else None
            wf_safe = str(raw_wf_id) if isinstance(raw_wf_id, str) and raw_wf_id in trusted_wf_ids else None
            rel_obj = raw_ev_obj.get("release")
            raw_rel_ver = rel_obj.get("extensionVersion") if isinstance(rel_obj, dict) else None
            ext_safe = str(raw_rel_ver) if isinstance(raw_rel_ver, str) and _ver_re.match(raw_rel_ver) else trusted_ext_ver
            return {"event_type": ev_type_safe, "extension_version": ext_safe, "workflow_id": wf_safe}

        for raw_ev in batch.events:
            ev_id = str(raw_ev.get("eventId") or "unknown")
            if raw_ev.get("schemaVersion") != 1:
                pre_rejected.append(
                    RejectedEvent(eventId=ev_id, reason="unsupported_schema_version", errorCode="SCHEMA_VERSION", permanent=True)
                )
                rejection_meta[ev_id] = _safe_rej_meta(raw_ev)
                continue
            if raw_ev.get("installationId") != batch.installationId:
                pre_rejected.append(
                    RejectedEvent(
                        eventId=ev_id,
                        reason="installation_id_mismatch",
                        errorCode="INSTALLATION_MISMATCH",
                        permanent=True,
                    )
                )
                rejection_meta[ev_id] = _safe_rej_meta(raw_ev)
                continue
            sensitive = detect_sensitive_event(raw_ev)
            if sensitive:
                pre_rejected.append(
                    RejectedEvent(eventId=ev_id, reason=sensitive, errorCode="SENSITIVE_DATA_REJECTED", permanent=True)
                )
                rejection_meta[ev_id] = _safe_rej_meta(raw_ev)
                continue
            try:
                ev = TelemetryEventV1.model_validate(raw_ev)
            except ValidationError:
                pre_rejected.append(
                    RejectedEvent(eventId=ev_id, reason="event_validation_failed", errorCode="SCHEMA_INVALID", permanent=True)
                )
                rejection_meta[ev_id] = _safe_rej_meta(raw_ev)
                continue
            try:
                _ev_dt, _ev_canon, ev_us = parse_rfc3339_utc(ev.occurredAt)
            except ValueError:
                pre_rejected.append(
                    RejectedEvent(
                        eventId=ev_id,
                        reason="invalid_event_timestamp",
                        errorCode="INVALID_EVENT_TIMESTAMP",
                        permanent=True,
                    )
                )
                rejection_meta[ev_id] = _safe_rej_meta(raw_ev)
                continue
            contract_res = active_snapshot.validate_business_event(
                event_type=ev.eventType,
                workflow_id=ev.workflow.workflowId if ev.workflow else None,
                metrics=ev.metrics,
                attributes=ev.attributes,
                catalog_version=batch.catalogVersion,
                catalog_digest=batch.catalogDigest,
                catalog_identity_state=batch.catalogIdentityState,
            )
            if not contract_res.ok:
                pre_rejected.append(
                    RejectedEvent(
                        eventId=ev_id,
                        reason=contract_res.reason or "measurement_contract_violation",
                        errorCode=contract_res.error_code or "CONTRACT_INVALID",
                        permanent=True,
                    )
                )
                rejection_meta[ev_id] = _safe_rej_meta(raw_ev)
                continue
            if contract_res.classification in {
                "catalog_pending_approval",
                "contract_unavailable",
                "historical_contract_required",
                "invalid_catalog_reference",
            }:
                quarantined_ids.append(ev.eventId)
            valid_events.append((ev, raw_ev))
            event_eligibility[ev.eventId] = {
                "classification": contract_res.classification,
                "eligible": contract_res.eligible_for_business_projection,
                "normalized_metric_id": contract_res.normalized_metric_id,
                "normalized_business_unit": contract_res.normalized_business_unit,
                "normalized_measurement_version": contract_res.normalized_measurement_version,
                "catalog_identity_state": batch.catalogIdentityState,
                "original_catalog_version": batch.catalogVersion,
                "original_catalog_digest": batch.catalogDigest,
                "classification_reason": contract_res.reason,
                "occurred_at_us": ev_us,
                "timestamp_quality": "valid",
            }

        # Resolve batch sync trigger strictly from explicit field or event attributes (never fabricate 'scheduled').
        _auto_triggers = {"scheduled", "alarm", "auto"}
        batch_sync_trigger: str | None = None
        if batch.syncTrigger is not None:
            norm_trig = batch.syncTrigger.strip().lower()
            if norm_trig in _auto_triggers:
                batch_sync_trigger = "scheduled"
            elif norm_trig in {"retry", "catchup", "manual", "remote_command"}:
                batch_sync_trigger = norm_trig
            else:
                batch_sync_trigger = "unknown"
        else:
            ev_triggers: set[str] = set()
            for ev_obj, _raw in valid_events:
                raw_t = (ev_obj.attributes or {}).get("syncTrigger")
                if isinstance(raw_t, str) and raw_t.strip():
                    ev_triggers.add(raw_t.strip().lower())
            has_auto = bool(ev_triggers & _auto_triggers)
            has_manual = "manual" in ev_triggers
            if has_auto and has_manual:
                batch_sync_trigger = "mixed"
            elif has_manual:
                batch_sync_trigger = "manual"
            elif has_auto:
                batch_sync_trigger = "scheduled"
            elif "retry" in ev_triggers:
                batch_sync_trigger = "retry"
            elif "catchup" in ev_triggers:
                batch_sync_trigger = "catchup"
            elif ev_triggers:
                batch_sync_trigger = "unknown"

        ingest_t0 = time.perf_counter()
        eff_win_doc = batch.effectiveWindow or {}
        is_remote_batch = bool(
            batch.commandId
            or batch.leaseGeneration is not None
            or batch_sync_trigger == "remote_command"
            or (batch.rootTrigger or "").strip().lower() == "remote_command"
        )
        try:
            accepted, duplicates, rejected = repo.ingest_events_atomic(
                batch_id=batch.batchId,
                installation_id=batch.installationId,
                organization_id=str(inst["organization_id"]),
                department_id=inst.get("department_id"),
                first_sequence=batch.firstSequence,
                last_sequence=batch.lastSequence,
                events=valid_events,
                pre_rejected=pre_rejected,
                event_eligibility=event_eligibility,
                rejection_meta=rejection_meta,
                sync_trigger=batch_sync_trigger,
                queue_remaining=batch.queueRemaining,
                sync_session_id=batch.syncSessionId,
                root_trigger=batch.rootTrigger,
                parent_sync_session_id=batch.parentSyncSessionId,
                retry_of_session_id=batch.retryOfSessionId,
                policy_revision=batch.policyRevision,
                effective_window_start=eff_win_doc.get("windowStart"),
                effective_window_end=eff_win_doc.get("windowEnd"),
                effective_timezone=eff_win_doc.get("timezone"),
                cohort_high_water_seq=batch.cohortHighWaterSeq,
                command_id=batch.commandId,
                lease_generation=batch.leaseGeneration,
                is_remote_command=is_remote_batch,
                remote_command_validator=remote_sync_repo.validate_command_access_in_tx if is_remote_batch else None,
            )
        except RemoteSyncError as exc:
            raise HTTPException(
                status_code=exc.status_code,
                detail={"errorCode": exc.error_code, "message": exc.message, **exc.extra},
            ) from exc
        ops_metrics.record_ingest_batch(
            received=len(batch.events),
            accepted=len(accepted),
            duplicate=len(duplicates),
            rejected=len(rejected),
            duration_ms=(time.perf_counter() - ingest_t0) * 1000.0,
        )
        analytics_cache.bump_org(str(inst["organization_id"]))
        return BatchResponse(
            protocolVersion=1,
            batchId=batch.batchId,
            acceptedEventIds=accepted,
            duplicateEventIds=duplicates,
            rejectedEvents=rejected,
            quarantinedEventIds=quarantined_ids,
            serverCatalogVersion=cat_summary.get("catalogVersion"),
            serverCatalogDigest=cat_summary.get("contentDigest"),
            catalogStatus=catalog_status,
            serverProtocolCapabilities=["identity_scope_v1"],
            serverTime=utc_now_iso(),
        )

    # --- Tenant-scoped analytics & diagnostics APIs ---

    @app.get("/api/v1/metrics/overview")
    def metrics_overview(
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
        department_id: str | None = Query(default=None, alias="departmentId"),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
    ) -> dict[str, Any]:
        try:
            overview = repo.get_overview_metrics(principal.tenant_scope(department_id), date_from, date_to)
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc
        catalog_health = catalog_service.health_snapshot()
        overview["catalogHealth"] = catalog_health
        overview["catalogSnapshotConsistent"] = bool(catalog_health.get("snapshotConsistent", True))
        overview["catalogRecoveryPending"] = bool(catalog_health.get("recoveryPending", False))
        return overview

    @app.get("/api/v1/metrics/workflows")
    def metrics_workflows(
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
        department_id: str | None = Query(default=None, alias="departmentId"),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
        group_by: str = Query(default="raw", alias="groupBy"),
    ) -> dict[str, Any]:
        try:
            active_snapshot = catalog_service.acquire_active_snapshot()
        except CatalogUnavailableError as exc:
            raise HTTPException(
                status_code=503,
                detail={"errorCode": "CATALOG_UNAVAILABLE", "message": "Measurement catalog temporarily unavailable"},
            ) from exc
        try:
            items = repo.get_workflow_metrics(
                principal.tenant_scope(department_id),
                date_from,
                date_to,
                legacy_map=active_snapshot.get_legacy_workflows(),
                group_by=group_by if group_by in {"raw", "canonical"} else "raw",
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc
        return {"items": items}

    @app.get("/api/v1/metrics/departments")
    def metrics_departments(
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
    ) -> dict[str, Any]:
        try:
            items = repo.get_department_metrics(principal.tenant_scope(), date_from, date_to)
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc
        return {"items": items}

    @app.get("/api/v1/metrics/efficiency")
    def metrics_efficiency(
        principal: AuthPrincipal = Depends(require_permission("efficiency:read")),
        department_id: str | None = Query(default=None, alias="departmentId"),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
    ) -> dict[str, Any]:
        scope = principal.tenant_scope(department_id)
        try:
            overview = repo.get_overview_metrics(scope, date_from, date_to)
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc
        return {
            "overview": overview,
            "baselines": repo.list_baselines(scope),
        }

    @app.get("/api/v1/baselines")
    def list_baselines(
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
    ) -> dict[str, Any]:
        return {"items": repo.list_baselines(principal.tenant_scope())}

    @app.post("/api/v1/baselines")
    def create_baseline(
        payload: BaselineUpsert,
        principal: AuthPrincipal = Depends(require_permission("baselines:write")),
    ) -> dict[str, Any]:
        created = repo.upsert_baseline(principal.organization_id, payload, actor_id=principal.actor_id)
        repo.write_audit_log(
            principal.organization_id,
            principal.actor_id,
            principal.primary_role,
            "baseline.create",
            payload.workflowId,
            "ok",
        )
        analytics_cache.bump_org(principal.organization_id)
        return created

    @app.get("/api/v1/workflow-runs")
    def workflow_runs(
        request: Request,
        principal: AuthPrincipal = Depends(require_permission("runs:read")),
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        department_id: str | None = Query(default=None, alias="departmentId"),
        category: str | None = Query(default=None),
        installation_id: str | None = Query(default=None, alias="installationId"),
        run_group: str = Query(default="all", alias="runGroup"),
        status: str | None = Query(default=None),
        version: str | None = Query(default=None, alias="extensionVersion"),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
        timezone: str | None = Query(default=None),
        weekday: int | None = Query(default=None),
        hour: int | None = Query(default=None),
        cursor: str | None = Query(default=None),
        limit: int = Query(default=50, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
    ) -> dict[str, Any]:
        _validate_query_params(
            request,
            frozenset(
                {
                    "workflowId",
                    "departmentId",
                    "category",
                    "installationId",
                    "runGroup",
                    "status",
                    "extensionVersion",
                    "from",
                    "to",
                    "timezone",
                    "weekday",
                    "hour",
                    "cursor",
                    "limit",
                    "offset",
                }
            ),
        )
        try:
            return repo.list_runs(
                principal.tenant_scope(department_id),
                workflow_id,
                status,
                version,
                date_from,
                date_to,
                limit,
                offset,
                installation_id=installation_id,
                run_group=run_group,
                category=category,
                timezone=timezone,
                weekday=weekday,
                hour=hour,
                cursor=cursor,
                include_aliases=principal.has_permission("accounts:alias:read"),
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc

    @app.get("/api/v1/installations/{installation_id}/workflow-runs/{run_id}")
    def installation_workflow_run_detail(
        installation_id: str,
        run_id: str,
        principal: AuthPrincipal = Depends(require_permission("runs:read")),
    ) -> dict[str, Any]:
        detail = repo.get_run_detail(
            principal.tenant_scope(),
            installation_id,
            run_id,
            include_aliases=principal.has_permission("accounts:alias:read"),
        )
        if not detail:
            raise HTTPException(status_code=404, detail="workflow_run_not_found")
        return detail

    @app.get("/api/v1/installations/{installation_id}/workflow-runs/{run_id}/spans")
    def installation_workflow_run_spans(
        installation_id: str,
        run_id: str,
        principal: AuthPrincipal = Depends(require_permission("runs:read")),
    ) -> dict[str, Any]:
        return {
            "installationId": installation_id,
            "runId": run_id,
            "items": repo.get_run_spans(principal.tenant_scope(), run_id, installation_id),
        }

    @app.get("/api/v1/workflow-runs/{run_id}/spans")
    def workflow_run_spans(
        run_id: str,
        installation_id: str | None = Query(default=None, alias="installationId"),
        principal: AuthPrincipal = Depends(require_permission("runs:read")),
    ) -> dict[str, Any]:
        scope = principal.tenant_scope()
        if not installation_id and repo.count_run_installations(scope, run_id) > 1:
            raise HTTPException(status_code=409, detail="ambiguous_run_id_installation_required")
        return {"runId": run_id, "items": repo.get_run_spans(scope, run_id, installation_id)}

    @app.get("/api/v1/analytics/network-apis")
    def analytics_network_apis(
        request: Request,
        response: Response,
        principal: AuthPrincipal = Depends(require_permission("runs:read")),
        department_id: str | None = Query(default=None, alias="departmentId"),
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        extension_version: str | None = Query(default=None, alias="extensionVersion"),
        api_host: str | None = Query(default=None, alias="apiHost"),
        transport: str | None = Query(default=None),
        status_class: str | None = Query(default=None, alias="statusClass"),
        search: str | None = Query(default=None),
        only_errors: bool = Query(default=False, alias="onlyErrors"),
        include_unscoped: bool = Query(default=True, alias="includeUnscoped"),
        include_bridge_rpc: bool = Query(default=False, alias="includeBridgeRpc"),
        sort_by: str = Query(default="errors", alias="sortBy"),
        sort_dir: str = Query(default="desc", alias="sortDir"),
        timezone: str | None = Query(default=None),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
        limit: int = Query(default=100, ge=1, le=500),
        offset: int = Query(default=0, ge=0),
    ) -> dict[str, Any]:
        _validate_query_params(
            request,
            frozenset(
                {
                    "departmentId",
                    "workflowId",
                    "extensionVersion",
                    "apiHost",
                    "transport",
                    "statusClass",
                    "search",
                    "onlyErrors",
                    "includeUnscoped",
                    "includeBridgeRpc",
                    "sortBy",
                    "sortDir",
                    "timezone",
                    "from",
                    "to",
                    "limit",
                    "offset",
                }
            ),
        )
        scope = principal.tenant_scope(department_id)
        try:
            payload, etag = _cached_analytics_with_etag(
                "network-apis",
                scope,
                {
                    "workflowId": workflow_id,
                    "extensionVersion": extension_version,
                    "apiHost": api_host,
                    "transport": transport,
                    "statusClass": status_class,
                    "search": search,
                    "onlyErrors": only_errors,
                    "includeUnscoped": include_unscoped,
                    "includeBridgeRpc": include_bridge_rpc,
                    "sortBy": sort_by,
                    "sortDir": sort_dir,
                    "timezone": timezone,
                    "from": date_from,
                    "to": date_to,
                    "limit": limit,
                    "offset": offset,
                },
                lambda: analytics_repo.get_network_apis(
                    scope,
                    date_from=date_from,
                    date_to=date_to,
                    timezone=timezone,
                    workflow_id=workflow_id,
                    extension_version=extension_version,
                    api_host=api_host,
                    transport=transport,
                    status_class=status_class,
                    search=search,
                    only_errors=only_errors,
                    include_unscoped=include_unscoped,
                    include_bridge_rpc=include_bridge_rpc,
                    sort_by=sort_by,
                    sort_dir=sort_dir,
                    limit=limit,
                    offset=offset,
                ),
            )
            response.headers["ETag"] = etag
            return payload
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc

    @app.get("/api/v1/errors")
    def errors_list(
        principal: AuthPrincipal = Depends(require_permission("errors:read")),
        status: str | None = Query(default=None),
    ) -> dict[str, Any]:
        return {"items": repo.list_errors(principal.tenant_scope(), status)}

    @app.patch("/api/v1/errors/{fingerprint}")
    def error_update(
        fingerprint: str,
        payload: ErrorLifecycleUpdate,
        principal: AuthPrincipal = Depends(require_permission("errors:write")),
    ) -> dict[str, Any]:
        ok = repo.update_error_status(principal.tenant_scope(), fingerprint, payload.status)
        if not ok:
            raise HTTPException(status_code=404, detail="error_not_found")
        analytics_cache.bump_org(principal.organization_id)
        return {"ok": True, "fingerprint": fingerprint, "status": payload.status}

    @app.get("/api/v1/releases/regressions")
    def release_regressions(
        principal: AuthPrincipal = Depends(require_permission("releases:read")),
    ) -> dict[str, Any]:
        return {"items": repo.get_release_regressions(principal.tenant_scope())}

    @app.get("/api/v1/installations")
    def installations_list(
        principal: AuthPrincipal = Depends(require_permission("installations:read")),
    ) -> dict[str, Any]:
        items = repo.list_installations(
            principal.tenant_scope(),
            include_aliases=principal.has_permission("accounts:alias:read"),
        )
        active_cmds = remote_sync_repo.get_active_command_summary_for_installations(principal.organization_id)
        for item in items:
            iid = str(item.get("installation_id") or "")
            item["activeRemoteCommand"] = active_cmds.get(iid)
        return {"items": items}

    @app.post("/api/v1/aggregation/rebuild")
    def rebuild_agg(
        principal: AuthPrincipal = Depends(require_permission("installations:write")),
    ) -> dict[str, Any]:
        buckets = repo.rebuild_daily_metrics(principal.organization_id)
        analytics_cache.bump_org(principal.organization_id)
        return {"ok": True, "buckets": buckets}

    @app.post("/api/v1/projections/rebuild")
    def rebuild_projections_endpoint(
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
        dry_run: bool = Query(default=False, alias="dryRun"),
        verify_only: bool = Query(default=False, alias="verifyOnly"),
        principal: AuthPrincipal = Depends(require_permission("installations:write")),
    ) -> dict[str, Any]:
        try:
            res = repo.rebuild_org_projections(
                principal.organization_id,
                date_from=date_from,
                date_to=date_to,
                workflow_id=workflow_id,
                dry_run=dry_run,
                verify_only=verify_only,
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc
        repo.write_audit_log(
            principal.organization_id,
            principal.actor_id,
            principal.primary_role,
            "projections.rebuild",
            workflow_id or "all",
            f"consistent={res.get('consistent')}",
        )
        if not dry_run and not verify_only:
            analytics_cache.bump_org(principal.organization_id)
        return res

    _SNAKE_TO_CAMEL_PARAMS = {
        "installation_id": "installationId",
        "workflow_id": "workflowId",
        "metric_id": "metricId",
        "measurement_version": "measurementVersion",
        "business_unit": "businessUnit",
        "run_group": "runGroup",
        "window_from": "windowFrom",
        "window_to": "windowTo",
    }

    def _reject_snake_case_params(request: Request) -> None:
        bad = {k: v for k, v in _SNAKE_TO_CAMEL_PARAMS.items() if k in request.query_params}
        if bad:
            raise HTTPException(
                status_code=400,
                detail={
                    "errorCode": "INVALID_QUERY_PARAM",
                    "message": "Use canonical camelCase query parameters",
                    "invalidParams": bad,
                },
            )

    def _validate_query_params(request: Request, allowed: frozenset[str]) -> None:
        _reject_snake_case_params(request)
        unknown = sorted(set(request.query_params.keys()) - allowed)
        if unknown:
            raise HTTPException(
                status_code=400,
                detail={
                    "errorCode": "UNSUPPORTED_QUERY_PARAM",
                    "message": f"Unsupported query parameter(s): {', '.join(unknown)}",
                    "unsupportedParams": unknown,
                },
            )

    @app.get("/api/v1/reconciliation")
    def reconciliation_report(
        request: Request,
        principal: AuthPrincipal = Depends(require_permission("reconciliation:read")),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        installation_id: str | None = Query(default=None, alias="installationId"),
        measurement_version: int | None = Query(default=None, alias="measurementVersion"),
        metric_id: str | None = Query(default=None, alias="metricId"),
        business_unit: str | None = Query(default=None, alias="businessUnit"),
        window_from: str | None = Query(default=None, alias="windowFrom"),
        window_to: str | None = Query(default=None, alias="windowTo"),
    ) -> dict[str, Any]:
        _reject_snake_case_params(request)
        if bool(window_from) != bool(window_to):
            raise HTTPException(
                status_code=400,
                detail={"errorCode": "INVALID_TIME_RANGE", "message": "windowFrom and windowTo must be provided together"},
            )
        if window_from and window_to:
            try:
                _wf_dt, _wf_c, wf_us = parse_rfc3339_utc(window_from)
                _wt_dt, _wt_c, wt_us = parse_rfc3339_utc(window_to)
            except ValueError as exc:
                raise HTTPException(
                    status_code=400,
                    detail={"errorCode": "INVALID_TIME_RANGE", "message": "windowFrom/windowTo must be valid RFC3339 timestamps"},
                ) from exc
            if wf_us >= wt_us:
                raise HTTPException(
                    status_code=400,
                    detail={"errorCode": "INVALID_TIME_RANGE", "message": "windowFrom must be strictly earlier than windowTo"},
                )
        eff_win = _resolve_org_effective_window(principal.organization_id)
        exp_win_date = date_from if (date_from and date_from == date_to) else None
        # When querying an explicit custom window [windowFrom, windowTo), honor its local bounds instead of default org policy.
        exp_win_start = eff_win.window_start
        exp_win_end = eff_win.window_end
        if window_from and window_to:
            try:
                _wf_dt, _, _ = parse_rfc3339_utc(window_from)
                _wt_dt, _, _ = parse_rfc3339_utc(window_to)
                w_tz = ZoneInfo(eff_win.timezone)
                exp_win_start = _wf_dt.astimezone(w_tz).strftime("%H:%M")
                exp_win_end = _wt_dt.astimezone(w_tz).strftime("%H:%M")
            except (ValueError, Exception):
                pass
        try:
            report = repo.get_reconciliation_report(
                principal.tenant_scope(),
                date_from=date_from,
                date_to=date_to,
                workflow_id=workflow_id,
                installation_id=installation_id,
                measurement_version=measurement_version,
                metric_id=metric_id,
                business_unit=business_unit,
                window_from=window_from,
                window_to=window_to,
                expected_window_date=exp_win_date,
                expected_window_start=exp_win_start,
                expected_window_end=exp_win_end,
                expected_timezone=eff_win.timezone,
                expected_policy_revision=eff_win.policy_revision,
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc
        repo.write_audit_log(
            principal.organization_id,
            principal.actor_id,
            principal.primary_role,
            "reconciliation.read",
            workflow_id or "all",
            "ok",
        )
        return report

    # --- Phase 10: Dynamic Policy Center, Temporary Diagnostics & Dynamic Workflow Catalog ---

    def resolve_installation(authorization: str | None = Header(default=None)) -> dict[str, Any]:
        if not authorization or not authorization.lower().startswith("bearer "):
            raise HTTPException(status_code=401, detail="missing_bearer_token")
        raw_token = authorization.split(" ", 1)[1].strip()
        # Look up installation by verifying credential hash (bounded check via org-agnostic lookup)
        with db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(db.adapt_sql("SELECT * FROM installations WHERE credential_revoked = 0"))
            rows = [dict(r) for r in cur.fetchall()]
        for inst in rows:
            if verify_credential(raw_token, str(inst.get("credential_hash") or "")):
                return inst
        raise HTTPException(status_code=401, detail="invalid_installation_credential")

    @app.get("/api/v1/policies")
    def policies_list(principal: AuthPrincipal = Depends(require_permission("policy:read"))) -> dict[str, Any]:
        return p10.list_policies(principal.organization_id)

    @app.post("/api/v1/policies/draft")
    def policies_create_draft(
        payload: PolicyDraftCreate,
        principal: AuthPrincipal = Depends(require_permission("policy:write")),
    ) -> dict[str, Any]:
        try:
            return p10.create_policy_draft(principal.organization_id, principal.actor_id, principal.primary_role, payload)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/v1/policies/{policy_id}/publish")
    def policies_publish(
        policy_id: str,
        payload: PolicyPublishRequest,
        principal: AuthPrincipal = Depends(require_permission("policy:write")),
    ) -> dict[str, Any]:
        published = p10.publish_policy(
            principal.organization_id, principal.actor_id, principal.primary_role, policy_id, payload.revision
        )
        if not published:
            raise HTTPException(status_code=404, detail="policy_version_not_found")
        analytics_cache.bump_org(principal.organization_id)
        return published

    @app.post("/api/v1/policies/{policy_id}/rollback")
    def policies_rollback(
        policy_id: str,
        payload: PolicyRollbackRequest,
        principal: AuthPrincipal = Depends(require_permission("policy:write")),
    ) -> dict[str, Any]:
        rolled = p10.rollback_policy(
            principal.organization_id,
            principal.actor_id,
            principal.primary_role,
            policy_id,
            payload.targetRevision,
            payload.notes,
        )
        if not rolled:
            raise HTTPException(status_code=404, detail="policy_version_not_found")
        analytics_cache.bump_org(principal.organization_id)
        return rolled

    @app.get("/api/v1/policies/rollout")
    def policies_rollout(principal: AuthPrincipal = Depends(require_permission("policy:read"))) -> dict[str, Any]:
        return {"items": p10.list_policy_rollout(principal.organization_id)}

    @app.get("/api/v1/policies/audit")
    def policies_audit(principal: AuthPrincipal = Depends(require_permission("policy:read"))) -> dict[str, Any]:
        return {"items": p10.list_policy_audit(principal.organization_id)}

    @app.get("/api/v1/telemetry/policies/effective")
    def telemetry_effective_policy(
        response: Response,
        if_none_match: str | None = Header(default=None),
        x_patmail_client_capabilities: str | None = Header(default=None),
        inst: dict[str, Any] = Depends(resolve_installation),
    ) -> Any:
        policy = p10.get_effective_policy_for_installation(str(inst["organization_id"]), str(inst["installation_id"]))
        # Gate remoteSync field strictly behind capability negotiation so legacy strict validators never break.
        caps = {c.strip() for c in (x_patmail_client_capabilities or "").split(",") if c.strip()}
        supports_remote_sync = "remote_sync_v1" in caps or int(inst.get("remote_sync_protocol_version") or 0) >= 1
        if not supports_remote_sync and "remoteSync" in policy:
            policy = {k: v for k, v in policy.items() if k != "remoteSync"}
        etag = str(policy.get("etag") or '"policy-revision-0"')
        response.headers["ETag"] = etag
        if if_none_match and if_none_match.strip() == etag:
            return Response(status_code=304, headers={"ETag": etag})
        return policy

    @app.post("/api/v1/telemetry/policies/ack")
    def telemetry_policy_ack(
        payload: PolicyAckRequest,
        inst: dict[str, Any] = Depends(resolve_installation),
    ) -> dict[str, bool]:
        try:
            p10.record_policy_ack(
                str(inst["organization_id"]),
                str(inst["installation_id"]),
                payload.appliedRevision,
                payload.state,
                payload.error,
                attempted_revision=payload.attemptedRevision,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"ok": True}

    @app.get("/api/v1/diagnostics/sessions")
    def diagnostics_list(principal: AuthPrincipal = Depends(require_permission("policy:read"))) -> dict[str, Any]:
        return {"items": p10.list_diagnostic_sessions(principal.organization_id)}

    @app.post("/api/v1/diagnostics/sessions")
    def diagnostics_create(
        payload: DiagnosticSessionCreate,
        principal: AuthPrincipal = Depends(require_permission("diagnostics:write")),
    ) -> dict[str, Any]:
        return p10.create_diagnostic_session(principal.organization_id, principal.actor_id, principal.primary_role, payload)

    @app.post("/api/v1/diagnostics/sessions/{session_id}/revoke")
    def diagnostics_revoke(
        session_id: str,
        principal: AuthPrincipal = Depends(require_permission("diagnostics:write")),
    ) -> dict[str, Any]:
        ok = p10.revoke_diagnostic_session(principal.organization_id, principal.actor_id, principal.primary_role, session_id)
        if not ok:
            raise HTTPException(status_code=404, detail="diagnostic_session_not_found")
        return {"ok": True, "sessionId": session_id}

    @app.post("/api/v1/telemetry/catalog")
    def telemetry_catalog_report(
        payload: WorkflowCatalogReportRequest,
        inst: dict[str, Any] = Depends(resolve_installation),
    ) -> dict[str, Any]:
        count = p10.upsert_workflow_catalog(str(inst["organization_id"]), str(inst["installation_id"]), payload)
        return {"ok": True, "catalogRevision": payload.catalogRevision, "upserted": count}

    @app.get("/api/v1/catalog/workflows")
    def catalog_workflows(
        include_legacy: bool = Query(default=False, alias="includeLegacy"),
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
    ) -> dict[str, Any]:
        items = p10.list_workflow_catalog(principal.organization_id)
        if not include_legacy:
            legacy_ids = set(measurement_catalog.get_legacy_workflows().keys())
            items = [item for item in items if str(item.get("workflow_id") or "") not in legacy_ids]
        return {"items": items}

    @app.get("/api/v1/measurement-catalog")
    def get_measurement_catalog(principal: AuthPrincipal = Depends(require_permission("metrics:read"))) -> dict[str, Any]:
        try:
            active_snapshot = catalog_service.acquire_active_snapshot()
        except CatalogUnavailableError as exc:
            raise HTTPException(
                status_code=503,
                detail={"errorCode": "CATALOG_UNAVAILABLE", "message": "Measurement catalog temporarily unavailable"},
            ) from exc
        return {
            "summary": active_snapshot.summary(),
            "catalog": active_snapshot.export_full(),
            "health": catalog_service.health_snapshot(),
        }

    @app.post("/api/v1/measurement-catalog/activate")
    def activate_measurement_catalog(
        payload: dict[str, Any],
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
        expected_revision: int | None = Query(default=None, alias="expectedRevision"),
        principal: AuthPrincipal = Depends(require_permission("policy:write")),
    ) -> dict[str, Any]:
        catalog_body = payload
        eff_expected_rev = expected_revision
        eff_idem = idempotency_key
        eff_reason: str | None = None
        # Support both raw catalog JSON (backward compatible) and envelope {catalog, expectedRevision, idempotencyKey, reason}.
        if isinstance(payload.get("catalog"), dict):
            catalog_body = payload["catalog"]
            if eff_expected_rev is None and payload.get("expectedRevision") is not None:
                eff_expected_rev = int(payload["expectedRevision"])
            if not eff_idem and payload.get("idempotencyKey"):
                eff_idem = str(payload["idempotencyKey"])
            if payload.get("reason"):
                eff_reason = str(payload["reason"])
        try:
            summary = catalog_service.activate(
                catalog_body,
                actor_id=principal.actor_id,
                organization_id=principal.organization_id,
                actor_role=principal.primary_role,
                expected_revision=eff_expected_rev,
                idempotency_key=eff_idem,
                reason=eff_reason,
            )
        except CatalogUnavailableError as exc:
            raise HTTPException(
                status_code=503,
                detail={
                    "errorCode": "CATALOG_UNAVAILABLE",
                    "reason": exc.reason,
                    "message": "Measurement catalog authority inconsistent; controlled repair required",
                },
            ) from exc
        except CatalogConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except CatalogPublishError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        analytics_cache.bump_org(principal.organization_id)
        return {"ok": True, "summary": summary, "health": catalog_service.health_snapshot()}

    @app.post("/api/v1/measurement-catalog/rollback")
    def rollback_measurement_catalog(
        target_digest: str | None = Query(default=None, alias="targetDigest"),
        expected_revision: int | None = Query(default=None, alias="expectedRevision"),
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
        principal: AuthPrincipal = Depends(require_permission("policy:write")),
    ) -> dict[str, Any]:
        try:
            summary = catalog_service.rollback(
                actor_id=principal.actor_id,
                organization_id=principal.organization_id,
                actor_role=principal.primary_role,
                target_digest=target_digest,
                expected_revision=expected_revision,
                idempotency_key=idempotency_key,
            )
        except CatalogUnavailableError as exc:
            raise HTTPException(
                status_code=503,
                detail={
                    "errorCode": "CATALOG_UNAVAILABLE",
                    "reason": exc.reason,
                    "message": "Measurement catalog authority inconsistent; controlled repair required",
                },
            ) from exc
        except CatalogIntegrityError as exc:
            raise HTTPException(
                status_code=409,
                detail={"errorCode": exc.error_code, "message": str(exc)},
            ) from exc
        except CatalogConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except CatalogPublishError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if summary is None:
            raise HTTPException(status_code=409, detail="no_previous_catalog_version")
        analytics_cache.bump_org(principal.organization_id)
        return {"ok": True, "summary": summary, "health": catalog_service.health_snapshot()}

    @app.post("/api/v1/measurements/reclassify")
    def reclassify_measurements(
        dry_run: bool = Query(default=False, alias="dryRun"),
        principal: AuthPrincipal = Depends(require_permission("policy:write")),
    ) -> dict[str, Any]:
        try:
            active_snapshot = catalog_service.acquire_active_snapshot()
        except CatalogUnavailableError as exc:
            raise HTTPException(
                status_code=503,
                detail={"errorCode": "CATALOG_UNAVAILABLE", "message": "Measurement catalog temporarily unavailable"},
            ) from exc
        result = repo.reclassify_events(principal.organization_id, active_snapshot.catalog, dry_run=dry_run)
        repo.write_audit_log(
            principal.organization_id,
            principal.actor_id,
            principal.primary_role,
            "measurements.reclassify",
            f"dryRun={dry_run}",
            "ok",
        )
        if not dry_run:
            analytics_cache.bump_org(principal.organization_id)
        return result

    @app.get("/api/v1/diagnostics/catalog")
    def diagnostics_catalog(
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
    ) -> dict[str, Any]:
        try:
            active_snapshot = catalog_service.acquire_active_snapshot()
        except CatalogUnavailableError as exc:
            raise HTTPException(
                status_code=503,
                detail={"errorCode": "CATALOG_UNAVAILABLE", "message": "Measurement catalog temporarily unavailable"},
            ) from exc
        diag = repo.get_catalog_diagnostics(principal.tenant_scope(), active_snapshot.summary())
        diag["catalogHealth"] = catalog_service.health_snapshot()
        return diag

    # --- Phase 10.3-R5.2A A04: Controlled Historical Unknown-Identity Resolution ---

    @app.post("/api/v1/measurements/historical-resolution/preview")
    def historical_resolution_preview(
        payload: HistoricalResolutionPreviewRequest,
        principal: AuthPrincipal = Depends(require_permission("policy:write")),
    ) -> dict[str, Any]:
        try:
            return historical_resolution.preview(
                organization_id=principal.organization_id,
                actor_id=principal.actor_id,
                actor_role=principal.primary_role,
                historical_catalog_digest=payload.historicalCatalogDigest,
                reason=payload.reason,
                source_state=payload.sourceState,
                workflow_id=payload.workflowId,
                installation_ids=payload.installationIds,
                date_from=payload.date_from,
                date_to=payload.date_to,
                limit=payload.limit,
                ttl_minutes=payload.ttlMinutes,
                resolution_source=payload.resolutionSource,
                resolution_evidence_ref=payload.resolutionEvidenceRef,
                mapping_rule_id=payload.mappingRuleId,
                mapping_rule_version=payload.mappingRuleVersion,
            )
        except HistoricalResolutionError as exc:
            raise HTTPException(
                status_code=exc.status_code, detail={"errorCode": exc.error_code, "message": exc.message}
            ) from exc

    @app.post("/api/v1/measurements/historical-resolution/apply")
    def historical_resolution_apply(
        payload: HistoricalResolutionApplyRequest,
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
        principal: AuthPrincipal = Depends(require_permission("policy:write")),
    ) -> dict[str, Any]:
        eff_idem = idempotency_key or payload.idempotencyKey or ""
        try:
            res = historical_resolution.apply(
                resolution_id=payload.resolutionId,
                organization_id=principal.organization_id,
                actor_id=principal.actor_id,
                actor_role=principal.primary_role,
                idempotency_key=eff_idem,
                expected_scope_digest=payload.expectedScopeDigest,
                expected_catalog_revision=payload.expectedCatalogRevision,
                reason=payload.reason,
            )
            analytics_cache.bump_org(principal.organization_id)
            return res
        except HistoricalResolutionError as exc:
            raise HTTPException(
                status_code=exc.status_code, detail={"errorCode": exc.error_code, "message": exc.message}
            ) from exc

    @app.get("/api/v1/measurements/historical-resolution/{resolution_id}")
    def historical_resolution_inspect(
        resolution_id: str,
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
    ) -> dict[str, Any]:
        try:
            return historical_resolution.inspect(resolution_id, principal.organization_id)
        except HistoricalResolutionError as exc:
            raise HTTPException(
                status_code=exc.status_code, detail={"errorCode": exc.error_code, "message": exc.message}
            ) from exc

    @app.post("/api/v1/measurements/historical-resolution/{resolution_id}/revoke")
    def historical_resolution_revoke(
        resolution_id: str,
        payload: HistoricalResolutionRevokeRequest | None = None,
        principal: AuthPrincipal = Depends(require_permission("policy:write")),
    ) -> dict[str, Any]:
        body = payload or HistoricalResolutionRevokeRequest()
        try:
            res = historical_resolution.revoke(
                resolution_id=resolution_id,
                organization_id=principal.organization_id,
                actor_id=principal.actor_id,
                actor_role=principal.primary_role,
                reason=body.reason,
            )
            analytics_cache.bump_org(principal.organization_id)
            return res
        except HistoricalResolutionError as exc:
            raise HTTPException(
                status_code=exc.status_code, detail={"errorCode": exc.error_code, "message": exc.message}
            ) from exc

    # --- Phase 12.1: Enterprise Automation Intelligence Analytics APIs ---

    @app.get("/api/v1/analytics/overview", response_model=None)
    def analytics_overview(
        request: Request,
        response: Response,
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
        department_id: str | None = Query(default=None, alias="departmentId"),
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        installation_id: str | None = Query(default=None, alias="installationId"),
        extension_version: str | None = Query(default=None, alias="extensionVersion"),
        category: str | None = Query(default=None),
        comparison: str = Query(default="previous_period"),
        timezone: str | None = Query(default=None),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
        if_none_match: str | None = Header(default=None, alias="If-None-Match"),
    ) -> Any:
        _validate_query_params(
            request,
            frozenset(
                {
                    "departmentId",
                    "workflowId",
                    "installationId",
                    "extensionVersion",
                    "category",
                    "comparison",
                    "timezone",
                    "from",
                    "to",
                }
            ),
        )
        try:
            snap = catalog_service.acquire_active_snapshot()
        except CatalogUnavailableError:
            snap = None
        try:
            scope = principal.tenant_scope(department_id)
            data, etag = _cached_analytics_with_etag(
                "overview",
                scope,
                {
                    "date_from": date_from,
                    "date_to": date_to,
                    "timezone": timezone,
                    "comparison": comparison,
                    "workflow_id": workflow_id,
                    "installation_id": installation_id,
                    "extension_version": extension_version,
                    "category": category,
                },
                lambda: analytics_repo.get_analytics_overview(
                    scope,
                    date_from=date_from,
                    date_to=date_to,
                    timezone=timezone,
                    comparison=comparison,
                    workflow_id=workflow_id,
                    installation_id=installation_id,
                    extension_version=extension_version,
                    category=category,
                    trusted_catalog=snap,
                    catalog_health=catalog_service.health_snapshot(),
                ),
                catalog_snapshot=snap,
            )
            response.headers["ETag"] = etag
            if if_none_match and if_none_match.strip() == etag:
                return Response(status_code=304, headers={"ETag": etag})
            return data
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc

    @app.get("/api/v1/analytics/trends")
    def analytics_trends(
        request: Request,
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
        department_id: str | None = Query(default=None, alias="departmentId"),
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        installation_id: str | None = Query(default=None, alias="installationId"),
        extension_version: str | None = Query(default=None, alias="extensionVersion"),
        category: str | None = Query(default=None),
        granularity: str = Query(default="auto"),
        comparison: str = Query(default="none"),
        timezone: str | None = Query(default=None),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
    ) -> dict[str, Any]:
        _validate_query_params(
            request,
            frozenset(
                {
                    "departmentId",
                    "workflowId",
                    "installationId",
                    "extensionVersion",
                    "category",
                    "granularity",
                    "comparison",
                    "timezone",
                    "from",
                    "to",
                }
            ),
        )
        try:
            scope = principal.tenant_scope(department_id)
            return _cached_analytics(
                "trends",
                scope,
                {
                    "date_from": date_from,
                    "date_to": date_to,
                    "timezone": timezone,
                    "granularity": granularity,
                    "comparison": comparison,
                    "workflow_id": workflow_id,
                    "installation_id": installation_id,
                    "extension_version": extension_version,
                    "category": category,
                },
                lambda: analytics_repo.get_trends(
                    scope,
                    date_from=date_from,
                    date_to=date_to,
                    timezone=timezone,
                    granularity=granularity,
                    comparison=comparison,
                    workflow_id=workflow_id,
                    installation_id=installation_id,
                    extension_version=extension_version,
                    category=category,
                ),
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc

    @app.get("/api/v1/analytics/activity-heatmap")
    def analytics_activity_heatmap(
        request: Request,
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
        department_id: str | None = Query(default=None, alias="departmentId"),
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        installation_id: str | None = Query(default=None, alias="installationId"),
        extension_version: str | None = Query(default=None, alias="extensionVersion"),
        category: str | None = Query(default=None),
        timezone: str | None = Query(default=None),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
    ) -> dict[str, Any]:
        _validate_query_params(
            request,
            frozenset(
                {
                    "departmentId",
                    "workflowId",
                    "installationId",
                    "extensionVersion",
                    "category",
                    "timezone",
                    "from",
                    "to",
                }
            ),
        )
        try:
            scope = principal.tenant_scope(department_id)
            return _cached_analytics(
                "activity-heatmap",
                scope,
                {
                    "date_from": date_from,
                    "date_to": date_to,
                    "timezone": timezone,
                    "workflow_id": workflow_id,
                    "installation_id": installation_id,
                    "extension_version": extension_version,
                    "category": category,
                },
                lambda: analytics_repo.get_activity_heatmap(
                    scope,
                    date_from=date_from,
                    date_to=date_to,
                    timezone=timezone,
                    workflow_id=workflow_id,
                    installation_id=installation_id,
                    extension_version=extension_version,
                    category=category,
                ),
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc

    @app.get("/api/v1/analytics/workflow-ranking")
    def analytics_workflow_ranking(
        request: Request,
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
        department_id: str | None = Query(default=None, alias="departmentId"),
        installation_id: str | None = Query(default=None, alias="installationId"),
        extension_version: str | None = Query(default=None, alias="extensionVersion"),
        category: str | None = Query(default=None),
        comparison: str = Query(default="previous_period"),
        include_unused: bool = Query(default=True, alias="includeUnused"),
        sort_by: str = Query(default="runCount", alias="sortBy"),
        sort_order: str = Query(default="desc", alias="sortOrder"),
        limit: int | None = Query(default=None, ge=1, le=500),
        offset: int = Query(default=0, ge=0),
        timezone: str | None = Query(default=None),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
    ) -> dict[str, Any]:
        _validate_query_params(
            request,
            frozenset(
                {
                    "departmentId",
                    "installationId",
                    "extensionVersion",
                    "category",
                    "comparison",
                    "includeUnused",
                    "sortBy",
                    "sortOrder",
                    "limit",
                    "offset",
                    "timezone",
                    "from",
                    "to",
                }
            ),
        )
        allowed_sort = {
            "runCount",
            "activeTerminals",
            "activeUsers",
            "completedRate",
            "failedCount",
            "avgDurationMs",
            "p95DurationMs",
            "baselineWorkloadHours",
            "displayName",
        }
        if sort_by not in allowed_sort:
            raise HTTPException(
                status_code=400, detail={"errorCode": "INVALID_SORT_BY", "message": f"Unsupported sortBy: {sort_by}"}
            )
        if sort_order not in {"asc", "desc"}:
            raise HTTPException(
                status_code=400,
                detail={"errorCode": "INVALID_SORT_ORDER", "message": f"Unsupported sortOrder: {sort_order}"},
            )
        try:
            snap = catalog_service.acquire_active_snapshot()
        except CatalogUnavailableError:
            snap = None
        try:
            scope = principal.tenant_scope(department_id)
            return _cached_analytics(
                "workflow-ranking",
                scope,
                {
                    "date_from": date_from,
                    "date_to": date_to,
                    "timezone": timezone,
                    "comparison": comparison,
                    "installation_id": installation_id,
                    "extension_version": extension_version,
                    "category": category,
                    "include_unused": include_unused,
                    "sort_by": sort_by,
                    "sort_order": sort_order,
                    "limit": limit,
                    "offset": offset,
                },
                lambda: analytics_repo.get_workflow_ranking(
                    scope,
                    date_from=date_from,
                    date_to=date_to,
                    timezone=timezone,
                    comparison=comparison,
                    installation_id=installation_id,
                    extension_version=extension_version,
                    category=category,
                    include_unused=include_unused,
                    trusted_catalog=snap,
                    sort_by=sort_by,
                    sort_order=sort_order,
                    limit=limit,
                    offset=offset,
                ),
                catalog_snapshot=snap,
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc

    @app.get("/api/v1/analytics/workflows/{workflow_id}")
    def analytics_workflow_detail(
        workflow_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
        department_id: str | None = Query(default=None, alias="departmentId"),
        extension_version: str | None = Query(default=None, alias="extensionVersion"),
        timezone: str | None = Query(default=None),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
    ) -> dict[str, Any]:
        _validate_query_params(
            request,
            frozenset({"departmentId", "extensionVersion", "timezone", "from", "to"}),
        )
        try:
            snap = catalog_service.acquire_active_snapshot()
        except CatalogUnavailableError:
            snap = None
        try:
            return analytics_repo.get_workflow_detail(
                principal.tenant_scope(department_id),
                workflow_id,
                date_from=date_from,
                date_to=date_to,
                timezone=timezone,
                extension_version=extension_version,
                trusted_catalog=snap,
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc

    @app.get("/api/v1/analytics/departments")
    def analytics_departments(
        request: Request,
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        extension_version: str | None = Query(default=None, alias="extensionVersion"),
        timezone: str | None = Query(default=None),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
    ) -> dict[str, Any]:
        _validate_query_params(
            request,
            frozenset({"workflowId", "extensionVersion", "timezone", "from", "to"}),
        )
        try:
            snap = catalog_service.acquire_active_snapshot()
        except CatalogUnavailableError:
            snap = None
        try:
            scope = principal.tenant_scope()
            return _cached_analytics(
                "departments",
                scope,
                {
                    "date_from": date_from,
                    "date_to": date_to,
                    "timezone": timezone,
                    "workflow_id": workflow_id,
                    "extension_version": extension_version,
                },
                lambda: analytics_repo.get_department_analytics(
                    scope,
                    date_from=date_from,
                    date_to=date_to,
                    timezone=timezone,
                    workflow_id=workflow_id,
                    extension_version=extension_version,
                    trusted_catalog=snap,
                ),
                catalog_snapshot=snap,
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc

    @app.get("/api/v1/analytics/efficiency")
    def analytics_efficiency(
        request: Request,
        principal: AuthPrincipal = Depends(require_permission("efficiency:read")),
        department_id: str | None = Query(default=None, alias="departmentId"),
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        timezone: str | None = Query(default=None),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
    ) -> dict[str, Any]:
        _validate_query_params(
            request,
            frozenset({"departmentId", "workflowId", "timezone", "from", "to"}),
        )
        try:
            snap = catalog_service.acquire_active_snapshot()
        except CatalogUnavailableError:
            snap = None
        try:
            return analytics_repo.get_efficiency_analytics(
                principal.tenant_scope(department_id),
                date_from=date_from,
                date_to=date_to,
                timezone=timezone,
                workflow_id=workflow_id,
                trusted_catalog=snap,
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc

    @app.get("/api/v1/analytics/errors")
    def analytics_errors(
        request: Request,
        principal: AuthPrincipal = Depends(require_permission("errors:read")),
        department_id: str | None = Query(default=None, alias="departmentId"),
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        extension_version: str | None = Query(default=None, alias="extensionVersion"),
        timezone: str | None = Query(default=None),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
    ) -> dict[str, Any]:
        _validate_query_params(
            request,
            frozenset({"departmentId", "workflowId", "extensionVersion", "timezone", "from", "to"}),
        )
        try:
            snap = catalog_service.acquire_active_snapshot()
        except CatalogUnavailableError:
            snap = None
        try:
            return analytics_repo.get_error_analytics(
                principal.tenant_scope(department_id),
                date_from=date_from,
                date_to=date_to,
                timezone=timezone,
                workflow_id=workflow_id,
                extension_version=extension_version,
                trusted_catalog=snap,
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc

    @app.get("/api/v1/analytics/versions")
    def analytics_versions(
        request: Request,
        principal: AuthPrincipal = Depends(require_permission("releases:read")),
        department_id: str | None = Query(default=None, alias="departmentId"),
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        base_version: str | None = Query(default=None, alias="baseVersion"),
        target_version: str | None = Query(default=None, alias="targetVersion"),
        compatibility_target: str | None = Query(default=None, alias="compatibilityTarget"),
        timezone: str | None = Query(default=None),
        date_from: str | None = Query(default=None, alias="from"),
        date_to: str | None = Query(default=None, alias="to"),
    ) -> dict[str, Any]:
        _validate_query_params(
            request,
            frozenset(
                {
                    "departmentId",
                    "workflowId",
                    "baseVersion",
                    "targetVersion",
                    "compatibilityTarget",
                    "timezone",
                    "from",
                    "to",
                }
            ),
        )
        try:
            snap = catalog_service.acquire_active_snapshot()
        except CatalogUnavailableError:
            snap = None
        try:
            scope = principal.tenant_scope(department_id)
            return _cached_analytics(
                "versions",
                scope,
                {
                    "date_from": date_from,
                    "date_to": date_to,
                    "timezone": timezone,
                    "base_version": base_version,
                    "target_version": target_version,
                    "workflow_id": workflow_id,
                    "compatibility_target": compatibility_target,
                },
                lambda: analytics_repo.get_version_comparison(
                    scope,
                    date_from=date_from,
                    date_to=date_to,
                    timezone=timezone,
                    base_version=base_version,
                    target_version=target_version,
                    workflow_id=workflow_id,
                    compatibility_target=compatibility_target,
                    trusted_catalog=snap,
                ),
                catalog_snapshot=snap,
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc

    @app.patch("/api/v1/baselines/{baseline_id}")
    def update_baseline(
        baseline_id: str,
        payload: BaselineLifecycleUpdate,
        principal: AuthPrincipal = Depends(require_permission("baselines:write")),
    ) -> dict[str, Any]:
        try:
            updated = analytics_repo.update_baseline_lifecycle(
                principal.organization_id, baseline_id, payload.model_dump(exclude_unset=True), principal.actor_id
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if updated is None:
            raise HTTPException(status_code=404, detail="baseline_not_found")
        repo.write_audit_log(
            principal.organization_id,
            principal.actor_id,
            principal.primary_role,
            "baseline.update",
            baseline_id,
            str(updated.get("review_status") or "ok"),
        )
        analytics_cache.bump_org(principal.organization_id)
        return updated

    @app.post("/api/v1/telemetry/sync-sessions")
    def submit_sync_session_receipt(
        payload: SyncSessionReceiptRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        """Idempotent lightweight post-ACK sync session receipt endpoint (Phase 12.2)."""
        if not authorization or not authorization.lower().startswith("bearer "):
            raise HTTPException(status_code=401, detail="missing_bearer_token")
        raw_token = authorization.split(" ", 1)[1].strip()
        inst = repo.get_installation(payload.installationId)
        if not inst or int(inst.get("credential_revoked") or 0) == 1:
            raise HTTPException(status_code=403, detail="installation_revoked_or_unknown")
        if not verify_credential(raw_token, str(inst["credential_hash"])):
            raise HTTPException(status_code=401, detail="invalid_installation_credential")
        res = repo.upsert_sync_session_receipt(
            str(inst["organization_id"]),
            payload.installationId,
            payload.model_dump(),
        )
        if res.get("conflict"):
            raise HTTPException(
                status_code=409,
                detail={
                    "errorCode": "RECEIPT_CONTENT_CONFLICT",
                    "syncSessionId": payload.syncSessionId,
                    "conflictingFields": res.get("conflictingFields") or [],
                    "message": "Receipt conflicts with previously accepted facts for this syncSessionId",
                },
            )
        analytics_cache.bump_org(str(inst["organization_id"]))
        return res

    @app.get("/api/v1/analytics/window-coverage")
    def analytics_window_coverage(
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
        target_date: str | None = Query(default=None, alias="date"),
        department_id: str | None = Query(default=None, alias="departmentId"),
        days: int = Query(default=1, ge=1, le=30),
    ) -> dict[str, Any]:
        """Read-only unified window coverage & diagnostic endpoint (zero write side effects)."""
        scope = principal.tenant_scope(department_id)
        is_tech = any(r in {"developer", "system_admin", "ops_admin", "auditor"} for r in principal.roles)
        snap = _compute_window_coverage_snapshot(
            scope,
            target_date=target_date,
            window_days=days,
            include_technical_details=is_tech,
        )
        snap.pop("_internal", None)
        return snap

    @app.get("/api/v1/analytics/data-quality")
    def analytics_data_quality(
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
    ) -> dict[str, Any]:
        scope = principal.tenant_scope()
        rec = repo.get_reconciliation_report(scope)
        return evaluate_layered_data_quality(db, scope, reconciliation_report=rec)

    @app.get("/api/v1/admin/retention/dry-run")
    def retention_dry_run(
        principal: AuthPrincipal = Depends(require_permission("reconciliation:read")),
    ) -> dict[str, Any]:
        return evaluate_retention_dry_run(db, principal.organization_id)

    @app.get("/api/v1/admin/history/inspect")
    def admin_history_inspect(
        principal: AuthPrincipal = Depends(require_permission("reconciliation:read")),
        limit: int = Query(default=100, ge=1, le=500),
    ) -> dict[str, Any]:
        return inspect_history(db, principal.organization_id, limit=limit)

    @app.get("/api/v1/ops/health")
    def ops_health(
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
    ) -> dict[str, Any]:
        snap = ops_metrics.snapshot()
        snap["cache"] = analytics_cache.stats()
        snap["database"]["pool"] = db.pool_stats()
        snap["database"]["connected"] = db.health_check()
        snap["organizationId"] = principal.organization_id
        with db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                db.adapt_sql(
                    "SELECT backup_id, verified_at, duration_ms, size_bytes, baseline_matched "
                    "FROM backup_verification_records WHERE organization_id = ? "
                    "ORDER BY verified_at DESC LIMIT 1"
                ),
                (principal.organization_id,),
            )
            bv_row = cur.fetchone()
        snap["lastBackupVerification"] = dict(bv_row) if bv_row else None
        return snap

    @app.get("/api/v1/ops/alerts/rules")
    def ops_alert_rules(
        _principal: AuthPrincipal = Depends(require_permission("metrics:read")),
    ) -> dict[str, Any]:
        return {"rules": [r.to_dict() for r in DEFAULT_ALERT_RULES]}

    @app.get("/api/v1/ops/alerts")
    def ops_alerts_list(
        principal: AuthPrincipal = Depends(require_permission("metrics:read")),
        status: str | None = Query(default=None),
    ) -> dict[str, Any]:
        items = alert_engine.list_alerts(principal.organization_id, status=status)
        firing = sum(1 for a in items if a.get("status") == "firing")
        return {"items": items, "firingCount": firing, "total": len(items)}

    @app.post("/api/v1/ops/alerts/evaluate")
    def ops_alerts_evaluate(
        principal: AuthPrincipal = Depends(require_permission("reconciliation:read")),
    ) -> dict[str, Any]:
        scope = principal.tenant_scope()
        rec = repo.get_reconciliation_report(scope)
        _ = evaluate_layered_data_quality(db, scope, reconciliation_report=rec)
        snap = ops_metrics.snapshot()
        ev_recv = int(snap["ingestion"]["eventsReceived"])
        ingest_http_reqs = int(snap["ingestion"].get("httpRequests") or 0)
        ingest_http_5xx = int(snap["ingestion"].get("http5xxCount") or 0)
        now_dt = datetime.now(UTC)
        cutoff_24h = (now_dt - timedelta(hours=24)).isoformat().replace("+00:00", "Z")

        cov_snap = _compute_window_coverage_snapshot(scope, window_days=7, include_technical_details=False)
        cov_int = cov_snap.pop("_internal")
        eff_win = cov_int["effWin"]
        latest_win_date_str = cov_int["latestWinDate"]
        active_insts = cov_int["activeInsts"]
        total_active = len(active_insts)
        active_24h_count = sum(1 for inst in active_insts if str(inst.get("last_sync_at") or "") >= cutoff_24h)
        backlog_count = sum(1 for inst in active_insts if int(inst.get("estimated_queue_size") or 0) > 0)
        roster_n = int(cov_int["rosterCount"])
        verified_upload_count = int(cov_int["verifiedUploadCount"])
        verified_empty_count = int(cov_int["verifiedEmptyCount"])
        window_covered_count = verified_upload_count
        window_check_covered_count = int(cov_int["checkExecutedCount"])
        max_missed_windows = int(cov_int["maxMissedWindows"])
        missed_sample = int(cov_int["missedSample"])

        with db.transaction() as conn:
            cur = conn.cursor()

            cur.execute(
                db.adapt_sql(
                    "SELECT COUNT(*) AS cnt FROM installation_policy_states WHERE organization_id = ? AND state = 'failed'"
                ),
                (principal.organization_id,),
            )
            policy_failed_count = int((cur.fetchone() or {"cnt": 0})["cnt"] or 0)
            cur.execute(
                db.adapt_sql("SELECT COUNT(*) AS cnt FROM error_fingerprints_v2 WHERE organization_id = ? AND status = 'open'"),
                (principal.organization_id,),
            )
            open_err_fps = int((cur.fetchone() or {"cnt": 0})["cnt"] or 0)
            cur.execute(
                db.adapt_sql(
                    "SELECT verified_at FROM backup_verification_records "
                    "WHERE organization_id = ? ORDER BY verified_at DESC LIMIT 1"
                ),
                (principal.organization_id,),
            )
            bv = cur.fetchone()
            hours_since_backup: float | None = None
            backup_sample = 0
            if bv and bv["verified_at"]:
                try:
                    bv_dt = datetime.fromisoformat(str(bv["verified_at"]).replace("Z", "+00:00"))
                    hours_since_backup = round(max(0.0, (now_dt - bv_dt).total_seconds()) / 3600.0, 2)
                    backup_sample = 1
                except ValueError:
                    hours_since_backup = None
        cat_health = catalog_service.health_snapshot()
        try:
            du = shutil.disk_usage(str(Path.cwd()))
            disk_free_pct: float | None = round((du.free / du.total) * 100.0, 2) if du.total > 0 else None
        except OSError:
            disk_free_pct = None
        metrics_map: dict[str, tuple[float | None, int]] = {
            # External availability cannot be self-certified by the server process itself.
            "service_available": (None, 0),
            "db_connected": (1.0 if db.health_check() else 0.0, 1),
            "ingest_5xx_rate": (
                round(ingest_http_5xx / ingest_http_reqs, 4) if ingest_http_reqs > 0 else None,
                ingest_http_reqs,
            ),
            "event_rejection_rate": (
                snap["ingestion"]["eventsRejected"] / ev_recv if ev_recv > 0 else None,
                ev_recv,
            ),
            "sync_window_coverage_rate": (
                round(window_check_covered_count / roster_n, 4) if roster_n else None,
                roster_n,
            ),
            "backlog_terminal_count": (float(backlog_count), total_active),
            "max_consecutive_missed_windows": (
                float(max_missed_windows) if missed_sample > 0 else None,
                missed_sample,
            ),
            "policy_failed_terminals": (float(policy_failed_count), max(1, total_active)),
            "catalog_inconsistent": (0.0 if cat_health.get("consistent", True) else 1.0, 1),
            "open_error_fingerprints": (float(open_err_fps), 1),
            "missing_terminal_ratio": (
                float(rec.get("missingTerminalRuns") or 0) / max(1, int(rec.get("runCount") or 0)),
                int(rec.get("runCount") or 0),
            ),
            "projection_drift_count": (float(rec.get("projectionDriftCount") or 0), 1),
            "hours_since_last_backup": (hours_since_backup, backup_sample),
            "api_p95_ms": (snap["http"]["p95Ms"], int(snap["http"]["totalRequests"])),
            "disk_free_pct": (disk_free_pct, 1 if disk_free_pct is not None else 0),
        }
        result = alert_engine.evaluate(principal.organization_id, metrics_map)
        result["diagnostics"] = {
            "latestCompletedWindowDate": latest_win_date_str,
            "windowTimezone": eff_win.timezone,
            "windowInterval": f"[{eff_win.window_start}, {eff_win.window_end})",
            "fixedRosterCount": roster_n,
            "verifiedScheduledWindowCount": window_covered_count,
            "verifiedScheduledBusinessUploadCount": verified_upload_count,
            "verifiedScheduledEmptyCheckCount": verified_empty_count,
            "scheduledCheckExecutedCount": window_check_covered_count,
            "terminalActive24hCount": active_24h_count,
            "ingestHttpRequests": ingest_http_reqs,
            "ingestHttp5xxCount": ingest_http_5xx,
            "serviceAvailabilityStatus": "external_probe_required",
        }
        return result

    @app.patch("/api/v1/ops/alerts/{alert_id}")
    def ops_alert_action(
        alert_id: str,
        payload: AlertActionRequest,
        principal: AuthPrincipal = Depends(require_permission("installations:write")),
    ) -> dict[str, Any]:
        updated = alert_engine.update_alert_action(
            principal.organization_id,
            alert_id,
            payload.action,
            principal.actor_id,
            note=payload.note,
            silence_minutes=payload.silenceMinutes,
        )
        if updated is None:
            raise HTTPException(status_code=404, detail="alert_not_found")
        repo.write_audit_log(
            principal.organization_id,
            principal.actor_id,
            principal.primary_role,
            f"alert.{payload.action}",
            alert_id,
            payload.note or "ok",
        )
        return updated

    @app.get("/api/v1/installations/{installation_id}")
    def installation_detail(
        installation_id: str,
        principal: AuthPrincipal = Depends(require_permission("installations:read")),
    ) -> dict[str, Any]:
        detail = analytics_repo.get_installation_detail(
            principal.tenant_scope(),
            installation_id,
            include_aliases=principal.has_permission("accounts:alias:read"),
        )
        if detail is None:
            raise HTTPException(status_code=404, detail="installation_not_found")
        return detail

    def _handle_remote_sync_error(exc: RemoteSyncError) -> HTTPException:
        detail: dict[str, Any] = {"errorCode": exc.error_code, "message": exc.message, **exc.extra}
        return HTTPException(status_code=exc.status_code, detail=detail)

    def _require_create_permission_for_payload(principal: AuthPrincipal, cmd_type: str, target_kind: str) -> None:
        if cmd_type == "RECONCILE_RETAINED" and not principal.has_permission("remote_sync:reconcile"):
            raise HTTPException(status_code=403, detail="missing_permission:remote_sync:reconcile")
        if target_kind == "all_authorized":
            if not principal.has_permission("remote_sync:create_org_all"):
                raise HTTPException(status_code=403, detail="missing_permission:remote_sync:create_org_all")
        elif target_kind in ("account", "accounts"):
            if not principal.has_permission("remote_sync:create_account"):
                raise HTTPException(status_code=403, detail="missing_permission:remote_sync:create_account")
        elif target_kind == "business_department":
            if not principal.has_permission("remote_sync:create_business_dept"):
                raise HTTPException(status_code=403, detail="missing_permission:remote_sync:create_business_dept")
        elif target_kind in ("selected", "department", "extension_version"):
            if not principal.has_permission("remote_sync:create_batch"):
                raise HTTPException(status_code=403, detail="missing_permission:remote_sync:create_batch")
        elif not principal.has_permission("remote_sync:create_single"):
            raise HTTPException(status_code=403, detail="missing_permission:remote_sync:create_single")

    # --- Phase 12.4 Remote Sync Command Center APIs (Admin) ---

    @app.post("/api/v1/admin/sync-commands/preview")
    def admin_sync_commands_preview(
        payload: SyncCommandPreviewRequest,
        principal: AuthPrincipal = Depends(resolve_principal),
    ) -> dict[str, Any]:
        _require_create_permission_for_payload(principal, payload.type, payload.target.kind)
        try:
            return remote_sync_repo.preview_command(principal, payload.model_dump())
        except RemoteSyncError as exc:
            raise _handle_remote_sync_error(exc) from exc

    @app.post("/api/v1/admin/sync-commands")
    def admin_sync_commands_create(
        payload: SyncCommandCreateRequest,
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
        principal: AuthPrincipal = Depends(resolve_principal),
    ) -> dict[str, Any]:
        _require_create_permission_for_payload(principal, payload.type, payload.target.kind)
        if not idempotency_key:
            raise HTTPException(
                status_code=400,
                detail={"errorCode": "MISSING_IDEMPOTENCY_KEY", "message": "Idempotency-Key header is required"},
            )
        try:
            return remote_sync_repo.create_command(principal, payload.model_dump(), idempotency_key)
        except RemoteSyncError as exc:
            raise _handle_remote_sync_error(exc) from exc

    @app.get("/api/v1/admin/sync-commands")
    def admin_sync_commands_list(
        principal: AuthPrincipal = Depends(require_permission("remote_sync:summary:read")),
        command_type: str | None = Query(default=None, alias="type"),
        target_kind: str | None = Query(default=None, alias="targetKind"),
        status_filter: str | None = Query(default=None, alias="status"),
        date_from: str | None = Query(default=None, alias="dateFrom"),
        date_to: str | None = Query(default=None, alias="dateTo"),
        created_by: str | None = Query(default=None, alias="createdBy"),
        limit: int = Query(default=50, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
    ) -> dict[str, Any]:
        try:
            return remote_sync_repo.list_commands(
                principal,
                command_type=command_type,
                target_kind=target_kind,
                status_filter=status_filter,
                date_from=date_from,
                date_to=date_to,
                created_by=created_by,
                limit=limit,
                offset=offset,
            )
        except RemoteSyncError as exc:
            raise _handle_remote_sync_error(exc) from exc

    @app.get("/api/v1/admin/sync-commands/{command_id}")
    def admin_sync_command_detail(
        command_id: str,
        principal: AuthPrincipal = Depends(require_permission("remote_sync:summary:read")),
    ) -> dict[str, Any]:
        try:
            return remote_sync_repo.get_command_detail(principal, command_id)
        except RemoteSyncError as exc:
            raise _handle_remote_sync_error(exc) from exc

    @app.get("/api/v1/admin/sync-commands/{command_id}/targets")
    def admin_sync_command_targets(
        command_id: str,
        principal: AuthPrincipal = Depends(require_permission("remote_sync:devices:read")),
        status_filter: str | None = Query(default=None, alias="status"),
        error_code: str | None = Query(default=None, alias="errorCode"),
        limit: int = Query(default=100, ge=1, le=500),
        offset: int = Query(default=0, ge=0),
    ) -> dict[str, Any]:
        return remote_sync_repo.list_command_targets(
            principal,
            command_id,
            status_filter=status_filter,
            error_code=error_code,
            limit=limit,
            offset=offset,
        )

    @app.get("/api/v1/admin/sync-commands/{command_id}/events")
    def admin_sync_command_events(
        command_id: str,
        principal: AuthPrincipal = Depends(require_permission("remote_sync:devices:read")),
        installation_id: str | None = Query(default=None, alias="installationId"),
        limit: int = Query(default=100, ge=1, le=500),
    ) -> dict[str, Any]:
        try:
            return remote_sync_repo.list_command_events(
                principal,
                command_id,
                installation_id=installation_id,
                limit=limit,
            )
        except RemoteSyncError as exc:
            raise _handle_remote_sync_error(exc) from exc

    @app.post("/api/v1/admin/sync-commands/{command_id}/cancel")
    def admin_sync_command_cancel(
        command_id: str,
        payload: SyncCommandCancelRequest,
        principal: AuthPrincipal = Depends(require_permission("remote_sync:cancel")),
    ) -> dict[str, Any]:
        try:
            return remote_sync_repo.cancel_command(principal, command_id, payload.reason)
        except RemoteSyncError as exc:
            raise _handle_remote_sync_error(exc) from exc

    @app.delete("/api/v1/admin/sync-commands/{command_id}")
    def admin_sync_command_delete(
        command_id: str,
        principal: AuthPrincipal = Depends(require_permission("remote_sync:cancel")),
    ) -> dict[str, Any]:
        try:
            return remote_sync_repo.delete_command(principal, command_id)
        except RemoteSyncError as exc:
            raise _handle_remote_sync_error(exc) from exc

    @app.post("/api/v1/admin/sync-commands/{command_id}/retry-failed")
    def admin_sync_command_retry_failed(
        command_id: str,
        payload: SyncCommandRetryFailedRequest,
        principal: AuthPrincipal = Depends(require_permission("remote_sync:retry")),
    ) -> dict[str, Any]:
        try:
            return remote_sync_repo.retry_failed_command(principal, command_id, payload.reason, payload.ttlMinutes)
        except RemoteSyncError as exc:
            raise _handle_remote_sync_error(exc) from exc

    @app.get("/api/v1/admin/sync-commands/{command_id}/export.csv")
    def admin_sync_command_export_csv(
        command_id: str,
        principal: AuthPrincipal = Depends(require_permission("remote_sync:export")),
    ) -> PlainTextResponse:
        csv_text = remote_sync_repo.export_command_csv(principal, command_id)
        return PlainTextResponse(
            content=csv_text,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="sync-command-{command_id[:16]}.csv"'},
        )

    # --- Phase 12.4 Remote Sync Command Device Endpoints (Installation Bearer Auth) ---

    @app.post("/api/v1/telemetry/sync-commands/claim")
    def telemetry_sync_command_claim(
        payload: DeviceClaimRequest,
        inst: dict[str, Any] = Depends(resolve_installation),
    ) -> Any:
        try:
            claimed = remote_sync_repo.claim_command(inst, payload.model_dump())
        except RemoteSyncError as exc:
            headers = {}
            if exc.status_code == 429 and exc.extra.get("retryAfterSeconds"):
                headers["Retry-After"] = str(exc.extra["retryAfterSeconds"])
            raise HTTPException(
                status_code=exc.status_code,
                detail={"errorCode": exc.error_code, "message": exc.message, **exc.extra},
                headers=headers,
            ) from exc
        if claimed is None:
            return Response(status_code=204)
        return claimed

    @app.post("/api/v1/telemetry/sync-commands/{command_id}/progress")
    def telemetry_sync_command_progress(
        command_id: str,
        payload: DeviceProgressRequest,
        inst: dict[str, Any] = Depends(resolve_installation),
    ) -> dict[str, Any]:
        try:
            return remote_sync_repo.report_progress(inst, command_id, payload.model_dump())
        except RemoteSyncError as exc:
            raise _handle_remote_sync_error(exc) from exc

    @app.post("/api/v1/telemetry/sync-commands/{command_id}/finish")
    def telemetry_sync_command_finish(
        command_id: str,
        payload: DeviceFinishRequest,
        inst: dict[str, Any] = Depends(resolve_installation),
    ) -> dict[str, Any]:
        try:
            return remote_sync_repo.finish_command(inst, command_id, payload.model_dump())
        except RemoteSyncError as exc:
            raise _handle_remote_sync_error(exc) from exc

    @app.post("/api/v1/telemetry/sync-commands/{command_id}/reconcile")
    def telemetry_sync_command_reconcile(
        command_id: str,
        payload: DeviceReconcileRequest,
        inst: dict[str, Any] = Depends(resolve_installation),
    ) -> dict[str, Any]:
        try:
            return remote_sync_repo.reconcile_retained_page(inst, command_id, payload.model_dump())
        except RemoteSyncError as exc:
            raise _handle_remote_sync_error(exc) from exc

    # --- Phase 12.5: Identity mapping, account analytics, department tree & governance ---
    def _handle_identity_error(exc: IdentityError) -> HTTPException:
        return HTTPException(
            status_code=exc.status_code,
            detail={"errorCode": exc.error_code, "message": exc.message, **exc.extra},
        )

    @app.post("/api/v1/telemetry/identity/observations")
    def telemetry_identity_observations(
        payload: IdentityObservationBatchRequest,
        inst: dict[str, Any] = Depends(resolve_installation),
    ) -> dict[str, Any]:
        try:
            res = identity_repo.record_identity_observations(inst, [item.model_dump() for item in payload.observations])
            _bump_identity_rev(str(inst["organization_id"]))
            return res
        except IdentityError as exc:
            raise _handle_identity_error(exc) from exc

    @app.get("/api/v1/analytics/account-coverage")
    def analytics_account_coverage(
        from_date: str | None = Query(default=None, alias="from"),
        to_date: str | None = Query(default=None, alias="to"),
        timezone: str = Query(default=cfg.report_timezone),
        source_system_id: str | None = Query(default=None, alias="sourceSystemId"),
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        business_department_id: str | None = Query(default=None, alias="businessDepartmentId"),
        include_descendants: bool = Query(default=True, alias="includeDescendants"),
        principal: AuthPrincipal = Depends(resolve_principal),
    ) -> dict[str, Any]:
        if not principal.has_permission("accounts:read") and not principal.has_permission("metrics:read"):
            raise HTTPException(status_code=403, detail="forbidden")
        scope = principal.tenant_scope(None)
        try:
            return account_analytics_repo.get_account_coverage(
                scope,
                from_date=from_date,
                to_date=to_date,
                timezone=timezone,
                source_system_id=source_system_id,
                business_department_id=business_department_id,
                include_descendants=include_descendants,
                workflow_id=workflow_id,
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/v1/analytics/accounts")
    def analytics_accounts_list(
        from_date: str | None = Query(default=None, alias="from"),
        to_date: str | None = Query(default=None, alias="to"),
        timezone: str = Query(default=cfg.report_timezone),
        source_system_id: str | None = Query(default=None, alias="sourceSystemId"),
        business_department_id: str | None = Query(default=None, alias="businessDepartmentId"),
        include_descendants: bool = Query(default=True, alias="includeDescendants"),
        workflow_id: str | None = Query(default=None, alias="workflowId"),
        search: str | None = Query(default=None, alias="q"),
        page: int = Query(default=1, ge=1),
        page_size: int = Query(default=20, ge=1, le=200, alias="pageSize"),
        principal: AuthPrincipal = Depends(resolve_principal),
    ) -> dict[str, Any]:
        if not principal.has_permission("accounts:read"):
            raise HTTPException(status_code=403, detail="forbidden")
        scope = principal.tenant_scope(None)
        try:
            return account_analytics_repo.list_accounts(
                scope,
                from_date=from_date,
                to_date=to_date,
                timezone=timezone,
                source_system_id=source_system_id,
                business_department_id=business_department_id,
                include_descendants=include_descendants,
                workflow_id=workflow_id,
                include_aliases=principal.has_permission("accounts:alias:read"),
                search=search,
                page=page,
                page_size=page_size,
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/v1/analytics/accounts/{account_id}")
    def analytics_account_detail(
        account_id: str,
        from_date: str | None = Query(default=None, alias="from"),
        to_date: str | None = Query(default=None, alias="to"),
        timezone: str = Query(default=cfg.report_timezone),
        principal: AuthPrincipal = Depends(resolve_principal),
    ) -> dict[str, Any]:
        if not principal.has_permission("accounts:read"):
            raise HTTPException(status_code=403, detail="forbidden")
        scope = principal.tenant_scope(None)
        try:
            detail = account_analytics_repo.get_account_detail(
                scope,
                account_id,
                from_date=from_date,
                to_date=to_date,
                timezone=timezone,
                include_aliases=principal.has_permission("accounts:alias:read"),
                include_devices=principal.has_permission("installations:read"),
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if detail is None:
            raise HTTPException(status_code=404, detail="account_not_found")
        return detail

    @app.get("/api/v1/analytics/department-tree")
    def analytics_department_tree(
        from_date: str | None = Query(default=None, alias="from"),
        to_date: str | None = Query(default=None, alias="to"),
        timezone: str = Query(default=cfg.report_timezone),
        source_system_id: str | None = Query(default=None, alias="sourceSystemId"),
        include_descendants: bool = Query(default=True, alias="includeDescendants"),
        principal: AuthPrincipal = Depends(resolve_principal),
    ) -> dict[str, Any]:
        if not principal.has_permission("accounts:read") and not principal.has_permission("metrics:read"):
            raise HTTPException(status_code=403, detail="forbidden")
        scope = principal.tenant_scope(None)
        try:
            return account_analytics_repo.get_department_tree(
                scope,
                from_date=from_date,
                to_date=to_date,
                timezone=timezone,
                source_system_id=source_system_id,
                include_descendants=include_descendants,
            )
        except ReportTimeRangeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/v1/admin/identity/issues")
    def admin_identity_issues(
        limit: int = Query(default=100, ge=1, le=500),
        principal: AuthPrincipal = Depends(resolve_principal),
    ) -> dict[str, Any]:
        if not principal.has_permission("identity:issues:read"):
            raise HTTPException(status_code=403, detail="forbidden")
        return identity_repo.list_issues(principal.organization_id, limit=limit)

    @app.post("/api/v1/admin/identity/resolutions")
    def admin_identity_resolutions(
        payload: IdentityResolutionRequest,
        principal: AuthPrincipal = Depends(resolve_principal),
    ) -> dict[str, Any]:
        if not principal.has_permission("identity:resolutions:write"):
            raise HTTPException(status_code=403, detail="forbidden")
        try:
            res = identity_repo.apply_resolution(principal.organization_id, principal.actor_id, payload.model_dump())
            if not payload.previewOnly:
                _bump_identity_rev(principal.organization_id)
            return res
        except IdentityError as exc:
            raise _handle_identity_error(exc) from exc

    # --- Static observability console bundle ---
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
