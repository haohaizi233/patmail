"""FastAPI router for Phase 15.0 Enterprise Workflow Release Approval & Authorization Control Plane."""

from __future__ import annotations

from typing import Any, TypeVar

from fastapi import APIRouter, Header, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.ocean_control.canonical import CanonicalJsonError, parse_json_strict
from app.ocean_control.contracts import (
    ApprovalDecisionRequest,
    ArtifactRegisterRequest,
    GateDisableRequest,
    IssueAuthorizationRequest,
    OceanControlError,
    PolicyPublishRequest,
    RedeemAuthorizationRequest,
    SubmissionActionRequest,
    SubmissionCreateRequest,
)
from app.ocean_control.service import OceanControlService

TModel = TypeVar("TModel", bound=BaseModel)
MAX_OCEAN_BODY_BYTES = 262_144


class MembershipUpsertBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    actorId: str = Field(min_length=1, max_length=80)
    roles: list[str] = Field(min_length=1, max_length=6)
    departmentIds: list[str] = Field(default_factory=list, max_length=32)
    isOrgWide: bool = False
    status: str = Field(default="active", max_length=16)
    expiresAt: str | None = Field(default=None, max_length=40)


class DeviceBindingCreateBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    actorId: str = Field(min_length=1, max_length=80)
    installationId: str = Field(min_length=2, max_length=128)
    expiresInHours: int = Field(default=24, ge=1, le=720)


class ClientSessionExchangeBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    installationId: str = Field(min_length=2, max_length=128)
    ttlSeconds: int = Field(default=900, ge=60, le=3600)


class SigningKeyRegisterBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kid: str = Field(min_length=4, max_length=64)
    publicKeyPem: str = Field(min_length=64, max_length=4096)
    isTestKey: bool = False
    status: str = Field(default="ACTIVE", max_length=16)


class OrgGateConfigureBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    controlEnabled: bool
    submissionEnabled: bool
    syntheticAuthEnabled: bool
    bumpEpoch: bool = False


def _raise_http(exc: OceanControlError) -> HTTPException:
    return HTTPException(
        status_code=exc.status_code,
        detail={"errorCode": exc.error_code, "message": exc.message},
    )


async def _parse_strict_body(request: Request, model_cls: type[TModel]) -> TModel:
    buf = bytearray()
    async for chunk in request.stream():
        if len(buf) + len(chunk) > MAX_OCEAN_BODY_BYTES:
            raise HTTPException(
                status_code=413,
                detail={"errorCode": "OCEAN_INVALID_PAYLOAD", "message": "payload_too_large"},
            )
        buf.extend(chunk)
    try:
        parsed = parse_json_strict(bytes(buf))
        return model_cls.model_validate(parsed)
    except CanonicalJsonError as exc:
        raise HTTPException(
            status_code=422,
            detail={"errorCode": "OCEAN_INVALID_PAYLOAD", "message": str(exc)},
        ) from exc
    except ValidationError as exc:
        raise HTTPException(
            status_code=422,
            detail={"errorCode": "OCEAN_INVALID_PAYLOAD", "message": f"validation_failed:{exc.error_count()}"},
        ) from exc


def build_ocean_control_router(service: OceanControlService) -> APIRouter:
    router = APIRouter(prefix="/api/v1/ocean-control", tags=["ocean-control"])

    def _auth(authorization: str | None, *, require_membership: bool = True) -> Any:
        try:
            return service.resolve_ocean_principal(authorization, require_membership=require_membership)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.get("/capabilities")
    def get_capabilities(authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization, require_membership=False)
        return service.get_capabilities(principal)

    @router.get("/memberships")
    def list_memberships(authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        try:
            return {"items": service.list_memberships(principal)}
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/memberships")
    async def upsert_membership(request: Request, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        if not principal.has_permission("ocean_control:manage"):
            raise _raise_http(OceanControlError("OCEAN_SCOPE_DENIED", "missing_permission:ocean_control:manage"))
        body = await _parse_strict_body(request, MembershipUpsertBody)
        try:
            return service.upsert_membership(
                org_id=principal.organization_id,
                actor_id=body.actorId,
                roles=body.roles,
                department_ids=body.departmentIds,
                is_org_wide=body.isOrgWide,
                granted_by=principal.actor_id,
                status=body.status,
                expires_at=body.expiresAt,
            )
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/device-bindings")
    async def create_device_binding(request: Request, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, DeviceBindingCreateBody)
        try:
            return service.create_device_actor_binding(
                principal,
                actor_id=body.actorId,
                installation_id=body.installationId,
                expires_in_hours=body.expiresInHours,
            )
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/device-bindings/{binding_id}/revoke")
    def revoke_device_binding(binding_id: str, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        try:
            return service.revoke_device_actor_binding(principal, binding_id)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/client-sessions")
    async def exchange_client_session(request: Request, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, ClientSessionExchangeBody)
        try:
            return service.exchange_client_session(
                principal,
                installation_id=body.installationId,
                ttl_seconds=body.ttlSeconds,
            )
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/client-sessions/revoke")
    def revoke_client_session(authorization: str | None = Header(default=None)) -> dict[str, bool]:
        principal = _auth(authorization)
        return service.revoke_client_session(principal)

    @router.post("/keys/register")
    async def register_key(request: Request, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, SigningKeyRegisterBody)
        try:
            return service.register_signing_key(
                principal,
                kid=body.kid,
                public_key_pem=body.publicKeyPem,
                is_test_key=body.isTestKey,
                status=body.status,
            )
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/keys/{kid}/revoke")
    def revoke_key(kid: str, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        try:
            return service.revoke_signing_key(principal, kid)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/gate/configure")
    async def configure_gate(request: Request, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, OrgGateConfigureBody)
        try:
            return service.configure_org_state(
                principal,
                control_enabled=body.controlEnabled,
                submission_enabled=body.submissionEnabled,
                synthetic_auth_enabled=body.syntheticAuthEnabled,
                bump_epoch=body.bumpEpoch,
            )
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/gate/disable")
    async def disable_gate(request: Request, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, GateDisableRequest)
        try:
            return service.disable_org_gate(principal, body)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/artifacts/register")
    async def register_artifact(request: Request, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, ArtifactRegisterRequest)
        try:
            return service.register_artifact(principal, body)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/artifacts/{artifact_id}/revoke")
    def revoke_artifact(artifact_id: str, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        try:
            return service.revoke_artifact(principal, artifact_id)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.get("/artifacts")
    def list_artifacts(authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        try:
            return {"items": service.list_artifacts(principal)}
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/policies/publish")
    async def publish_policy(request: Request, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, PolicyPublishRequest)
        try:
            return service.publish_policy(principal, body)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.get("/policy/current")
    def get_current_policy(authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        try:
            return service.get_current_policy(principal)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/submissions")
    async def create_submission(request: Request, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, SubmissionCreateRequest)
        try:
            return service.create_submission(principal, body)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.get("/submissions")
    def list_submissions(
        authorization: str | None = Header(default=None),
        status: str | None = Query(default=None),
        departmentId: str | None = Query(default=None),
        page: int = Query(default=1, ge=1),
        pageSize: int = Query(default=20, ge=1, le=100),
    ) -> dict[str, Any]:
        principal = _auth(authorization)
        try:
            return service.list_submissions(
                principal,
                status=status,
                department_id=departmentId,
                page=page,
                page_size=pageSize,
            )
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.get("/submissions/{submission_id}")
    def get_submission(submission_id: str, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        try:
            return service.get_submission_detail(principal, submission_id)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.get("/submissions/{submission_id}/history")
    def get_submission_history(submission_id: str, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        try:
            return service.get_submission_history(principal, submission_id)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/submissions/{submission_id}/review")
    async def review_submission(
        submission_id: str,
        request: Request,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, SubmissionActionRequest)
        try:
            return service.start_review(principal, submission_id, body)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/submissions/{submission_id}/approve")
    async def approve_submission(
        submission_id: str,
        request: Request,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, ApprovalDecisionRequest)
        try:
            return service.decide_submission(principal, submission_id, "APPROVED", body)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/submissions/{submission_id}/reject")
    async def reject_submission(
        submission_id: str,
        request: Request,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, ApprovalDecisionRequest)
        try:
            return service.decide_submission(principal, submission_id, "REJECTED", body)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/submissions/{submission_id}/withdraw")
    async def withdraw_submission(
        submission_id: str,
        request: Request,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, SubmissionActionRequest)
        try:
            return service.withdraw_submission(principal, submission_id, body)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/submissions/{submission_id}/revoke")
    async def revoke_submission(
        submission_id: str,
        request: Request,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, SubmissionActionRequest)
        try:
            return service.revoke_submission(principal, submission_id, body)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/submissions/{submission_id}/authorizations")
    async def issue_authorization(
        submission_id: str,
        request: Request,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, IssueAuthorizationRequest)
        try:
            return service.issue_authorization(principal, submission_id, body)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.get("/authorizations")
    def list_authorizations(authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        try:
            return {"items": service.list_authorizations(principal)}
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/authorizations/redeem")
    async def redeem_authorization(request: Request, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        body = await _parse_strict_body(request, RedeemAuthorizationRequest)
        try:
            return service.redeem_authorization(principal, body)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.get("/authorizations/{grant_id}")
    def get_authorization(grant_id: str, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        try:
            return service.get_authorization(principal, grant_id)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.post("/authorizations/{grant_id}/revoke")
    def revoke_authorization(grant_id: str, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        principal = _auth(authorization)
        try:
            return service.revoke_authorization(principal, grant_id)
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    @router.get("/audit")
    def list_audit(
        authorization: str | None = Header(default=None),
        targetId: str | None = Query(default=None),
        eventType: str | None = Query(default=None),
        page: int = Query(default=1, ge=1),
        pageSize: int = Query(default=50, ge=1, le=100),
    ) -> dict[str, Any]:
        principal = _auth(authorization)
        try:
            return service.list_audit(
                principal,
                target_id=targetId,
                event_type=eventType,
                page=page,
                page_size=pageSize,
            )
        except OceanControlError as exc:
            raise _raise_http(exc) from exc

    return router
