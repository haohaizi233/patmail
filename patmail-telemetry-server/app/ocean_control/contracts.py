"""Strict Pydantic v2 contracts, error codes, and structural artifact validator for Phase 15.0."""

from __future__ import annotations

import re
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.ocean_control.canonical import CanonicalJsonError, compute_artifact_digest
from app.ocean_control.policy import AUTHORITATIVE_CAPABILITIES
from app.security.auth import SENSITIVE_VALUE_PATTERNS

SYNTHETIC_AUTH_PURPOSE = "ocean.authorization.synthetic-redemption.v1"
PRODUCTION_EXEC_PURPOSE = "ocean.authorization.production-execution.v1"

OCEAN_ERROR_STATUS: dict[str, int] = {
    "OCEAN_CONTROL_DISABLED": 503,
    "OCEAN_IDENTITY_UNVERIFIED": 401,
    "OCEAN_SCOPE_DENIED": 403,
    "OCEAN_ARTIFACT_UNVERIFIED": 422,
    "OCEAN_INVALID_PAYLOAD": 422,
    "OCEAN_POLICY_STALE": 409,
    "OCEAN_APPROVAL_CONFLICT": 409,
    "OCEAN_SELF_REVIEW_FORBIDDEN": 403,
    "OCEAN_QUORUM_NOT_MET": 409,
    "OCEAN_AUTH_EXPIRED": 410,
    "OCEAN_AUTH_REVOKED": 409,
    "OCEAN_AUTH_REPLAY": 409,
    "OCEAN_AUTH_BINDING_MISMATCH": 403,
    "OCEAN_AUTH_UNAVAILABLE": 503,
    "OCEAN_RATE_LIMITED": 429,
    "OCEAN_PRODUCTION_EXECUTION_FORBIDDEN": 403,
    "OCEAN_NOT_FOUND": 404,
}

ID_SUBMISSION_RE = re.compile(r"^ers_[a-zA-Z0-9_-]{4,64}$")
ID_APPROVAL_RE = re.compile(r"^eap_[a-zA-Z0-9_-]{4,64}$")
ID_AUTH_RE = re.compile(r"^eau_[a-zA-Z0-9_-]{4,64}$")
ID_RECEIPT_RE = re.compile(r"^ear_[a-zA-Z0-9_-]{4,64}$")
ID_ARTIFACT_RE = re.compile(r"^art_[a-zA-Z0-9_-]{4,64}$")
ID_BINDING_RE = re.compile(r"^bnd_[a-zA-Z0-9_-]{4,64}$")
ID_RELEASE_RE = re.compile(r"^kr_[a-zA-Z0-9_-]{2,80}$")
ID_DESIGN_RE = re.compile(r"^kd_[a-zA-Z0-9_-]{2,80}$")
ID_INPUT_RE = re.compile(r"^inp_[a-zA-Z0-9_-]{1,64}$")
IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$")
STEP_ID_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9_-]{0,63}$")
CAP_ID_RE = re.compile(r"^[a-z][a-z0-9.-]{2,64}$")
OUTPUT_PATH_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")

FORBIDDEN_CONST_TOKENS: frozenset[str] = frozenset({"__proto__", "constructor", "prototype"})


class OceanControlError(Exception):
    """Domain error with stable OCEAN_* code and HTTP status."""

    def __init__(self, error_code: str, message: str, *, status_code: int | None = None) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.message = message
        self.status_code = status_code if status_code is not None else OCEAN_ERROR_STATUS.get(error_code, 400)


def assert_no_sensitive_payload(text: str, field_name: str = "payload") -> None:
    for pat in SENSITIVE_VALUE_PATTERNS:
        if pat.search(text):
            raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"sensitive_value_detected_in_{field_name}")


def _check_safe_token(token: str, field_name: str) -> None:
    if token in FORBIDDEN_CONST_TOKENS:
        raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"forbidden_token_in_{field_name}")
    assert_no_sensitive_payload(token, field_name)
    if not IDENT_RE.match(token):
        raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"invalid_const_token:{field_name}")


class ArtifactInputSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")
    inputId: str = Field(pattern=r"^inp_[a-zA-Z0-9_-]{1,64}$")
    name: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$")
    type: Literal["string", "number", "integer", "boolean", "array", "object", "enum"]
    required: bool


class ArtifactInputBinding(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: Literal["input"]
    inputId: str = Field(pattern=r"^inp_[a-zA-Z0-9_-]{1,64}$")
    name: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$")


class ArtifactStepBinding(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: Literal["step"]
    stepId: str = Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,63}$")
    path: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")


class ArtifactConstBinding(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: Literal["const"]
    valueKind: Literal["field_identifier", "enum_token"]
    token: str = Field(min_length=1, max_length=64)


ArtifactBinding = Annotated[
    ArtifactInputBinding | ArtifactStepBinding | ArtifactConstBinding,
    Field(discriminator="source"),
]


class ArtifactStepSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")
    stepId: str = Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,63}$")
    capabilityId: str = Field(pattern=r"^[a-z][a-z0-9.-]{2,64}$")
    capabilityVersion: int = Field(ge=1, le=100)
    bindings: dict[str, ArtifactBinding]


class ApprovalArtifactV1(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schemaVersion: Literal[1]
    kind: Literal["ocean-approval-artifact"]
    artifactId: str = Field(pattern=r"^art_[a-zA-Z0-9_-]{4,64}$")
    graphContentId: str = Field(min_length=4, max_length=128)
    catalogSignature: str = Field(min_length=4, max_length=4096)
    rulesVersion: str = Field(min_length=1, max_length=64)
    inputs: list[ArtifactInputSpec] = Field(default_factory=list, max_length=32)
    steps: list[ArtifactStepSpec] = Field(min_length=1, max_length=32)

    def digest(self) -> str:
        return compute_artifact_digest(self.model_dump(mode="json"))


def validate_approval_artifact(raw: Any) -> ApprovalArtifactV1:
    """Strictly validate an ApprovalArtifactV1 structure, DAG acyclicity, bindings, and token safety."""
    try:
        artifact = ApprovalArtifactV1.model_validate(raw)
    except ValidationError as exc:
        raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"artifact_schema_invalid:{exc.error_count()}") from exc

    assert_no_sensitive_payload(artifact.graphContentId, "graphContentId")
    assert_no_sensitive_payload(artifact.rulesVersion, "rulesVersion")

    inputs_by_id: dict[str, ArtifactInputSpec] = {}
    seen_input_names: set[str] = set()
    for inp in artifact.inputs:
        if inp.inputId in inputs_by_id:
            raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"duplicate_input_id:{inp.inputId}")
        if inp.name in seen_input_names:
            raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"duplicate_input_name:{inp.name}")
        assert_no_sensitive_payload(inp.name, "input.name")
        inputs_by_id[inp.inputId] = inp
        seen_input_names.add(inp.name)

    seen_steps: dict[str, ArtifactStepSpec] = {}
    for step in artifact.steps:
        if step.stepId in seen_steps:
            raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"duplicate_step_id:{step.stepId}")
        if len(step.bindings) > 32:
            raise OceanControlError("OCEAN_INVALID_PAYLOAD", "too_many_bindings")
        for param_key, binding in step.bindings.items():
            if param_key in FORBIDDEN_CONST_TOKENS or not IDENT_RE.match(param_key):
                raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"invalid_param_key:{param_key}")
            if binding.source == "input":
                decl = inputs_by_id.get(binding.inputId)
                if decl is None or decl.name != binding.name:
                    raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"input_binding_mismatch:{step.stepId}.{param_key}")
            elif binding.source == "step":
                upstream = seen_steps.get(binding.stepId)
                if upstream is None:
                    raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"cyclic_or_dangling_step_ref:{step.stepId}.{param_key}")
                up_spec = AUTHORITATIVE_CAPABILITIES.get((upstream.capabilityId, upstream.capabilityVersion))
                if up_spec is not None and binding.path not in up_spec.outputs:
                    raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"invalid_output_path:{step.stepId}.{param_key}")
            elif binding.source == "const":
                _check_safe_token(binding.token, f"{step.stepId}.{param_key}")
        seen_steps[step.stepId] = step

    try:
        artifact.digest()
    except CanonicalJsonError as exc:
        raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"artifact_canonical_failed:{exc}") from exc

    return artifact


ReasonCode = Literal[
    "VERIFIED_LOW_RISK_PURE_PILOT",
    "ARTIFACT_UNVERIFIED",
    "CAPABILITY_NOT_ALLOWED",
    "POLICY_MISMATCH",
    "EVIDENCE_INSUFFICIENT",
    "SECURITY_RISK_REJECTED",
    "OTHER_DOCUMENTED",
]

SubmissionStatus = Literal["SUBMITTED", "IN_REVIEW", "APPROVED", "REJECTED", "WITHDRAWN"]
ValidityStatus = Literal["CURRENT", "STALE", "REVOKED"]
EvidenceTier = Literal["client_reported_synthetic", "server_verified_artifact"]
AuthorizationState = Literal["ISSUED", "REDEEMED", "REVOKED", "EXPIRED"]


class SubmissionCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    idempotencyKey: str = Field(min_length=4, max_length=80)
    departmentId: str = Field(min_length=1, max_length=80)
    sourceReleaseId: str = Field(pattern=r"^kr_[a-zA-Z0-9_-]{2,80}$")
    sourceCandidateVersion: int = Field(ge=1)
    sourceCandidateRevision: int = Field(ge=1)
    sourceDesignId: str = Field(pattern=r"^kd_[a-zA-Z0-9_-]{2,80}$")
    sourceDesignVersion: int = Field(ge=1)
    sourceDesignRevision: int = Field(ge=1)
    sourceDesignContentDigest: str = Field(min_length=8, max_length=160)
    frozenPlanDigest: str = Field(min_length=8, max_length=160)
    evidenceDigest: str = Field(min_length=8, max_length=160)
    artifactId: str = Field(pattern=r"^art_[a-zA-Z0-9_-]{4,64}$")
    artifactDigest: str = Field(pattern=r"^ec-artifact:[0-9a-f]{64}$")
    evidenceTier: EvidenceTier = "server_verified_artifact"


class ApprovalDecisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    idempotencyKey: str = Field(min_length=4, max_length=80)
    expectedRevision: int = Field(ge=1)
    reasonCode: ReasonCode
    note: str = Field(default="", max_length=256)


class SubmissionActionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    idempotencyKey: str = Field(min_length=4, max_length=80)
    expectedRevision: int = Field(ge=1)
    reasonCode: ReasonCode = "OTHER_DOCUMENTED"


class ArtifactRegisterRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    idempotencyKey: str = Field(min_length=4, max_length=80)
    artifact: ApprovalArtifactV1


class PolicyPublishRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    idempotencyKey: str = Field(min_length=4, max_length=80)
    requiredApprovals: int = Field(default=1, ge=1, le=2)
    authTtlSeconds: int = Field(default=120, ge=1, le=120)
    allowedCapabilities: list[dict[str, Any]] = Field(min_length=1, max_length=16)


class IssueAuthorizationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    idempotencyKey: str = Field(min_length=4, max_length=80)
    expectedRevision: int = Field(ge=1)
    subjectActorId: str = Field(min_length=1, max_length=80)
    installationId: str = Field(min_length=2, max_length=128)
    purpose: str = Field(default=SYNTHETIC_AUTH_PURPOSE, max_length=128)
    ttlSeconds: int = Field(default=60, ge=1, le=120)


class RedeemAuthorizationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    operationId: str = Field(min_length=4, max_length=80)
    token: str = Field(min_length=16, max_length=8192)
    purpose: str = Field(default=SYNTHETIC_AUTH_PURPOSE, max_length=128)
    installationId: str = Field(min_length=2, max_length=128)


class GateDisableRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    idempotencyKey: str = Field(min_length=4, max_length=80)
    reason: str = Field(default="emergency_rollback", max_length=128)
