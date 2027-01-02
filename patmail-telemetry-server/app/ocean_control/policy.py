"""Authoritative server-side capability policy matrix and hard limits for Phase 15.0."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from app.ocean_control.contracts import ApprovalArtifactV1

from app.ocean_control.canonical import compute_policy_digest


@dataclass(frozen=True)
class CapabilityParamSpec:
    key: str
    param_type: str
    required: bool
    allowed_const_kind: str | None = None


@dataclass(frozen=True)
class CapabilityPolicySpec:
    capability_id: str
    version: int
    execution_tier: str
    synthetic_pilot_allowed: bool
    reviewable_only: bool
    risk_level: str
    params: tuple[CapabilityParamSpec, ...]
    outputs: dict[str, str]
    deny_code: str | None = None


AUTHORITATIVE_CAPABILITIES: dict[tuple[str, int], CapabilityPolicySpec] = {
    ("file.parse-table", 1): CapabilityPolicySpec(
        capability_id="file.parse-table",
        version=1,
        execution_tier="pure_local",
        synthetic_pilot_allowed=True,
        reviewable_only=False,
        risk_level="low",
        params=(CapabilityParamSpec("rawText", "string", True),),
        outputs={"records": "array", "total": "integer"},
    ),
    ("data.filter-records", 1): CapabilityPolicySpec(
        capability_id="data.filter-records",
        version=1,
        execution_tier="pure_local",
        synthetic_pilot_allowed=True,
        reviewable_only=False,
        risk_level="low",
        params=(
            CapabilityParamSpec("records", "array", True),
            CapabilityParamSpec("field", "string", True, allowed_const_kind="field_identifier"),
            CapabilityParamSpec("equals", "string", False, allowed_const_kind="enum_token"),
        ),
        outputs={"records": "array", "matchedCount": "integer"},
    ),
    ("data.deduplicate-records", 1): CapabilityPolicySpec(
        capability_id="data.deduplicate-records",
        version=1,
        execution_tier="pure_local",
        synthetic_pilot_allowed=True,
        reviewable_only=False,
        risk_level="low",
        params=(
            CapabilityParamSpec("records", "array", True),
            CapabilityParamSpec("keyField", "string", True, allowed_const_kind="field_identifier"),
        ),
        outputs={"records": "array", "removedCount": "integer"},
    ),
    ("manual.confirm", 1): CapabilityPolicySpec(
        capability_id="manual.confirm",
        version=1,
        execution_tier="manual_confirm",
        synthetic_pilot_allowed=False,
        reviewable_only=True,
        risk_level="medium",
        params=(CapabilityParamSpec("summary", "string", False),),
        outputs={"confirmed": "boolean"},
        deny_code="MANUAL_CONFIRM_REVIEW_ONLY",
    ),
    ("easy.query-records", 1): CapabilityPolicySpec(
        capability_id="easy.query-records",
        version=1,
        execution_tier="fixture_only",
        synthetic_pilot_allowed=False,
        reviewable_only=False,
        risk_level="denied",
        params=(),
        outputs={"records": "array", "total": "integer"},
        deny_code="CAPABILITY_FIXTURE_ONLY_BLOCKED",
    ),
    ("excel.export-sheet", 1): CapabilityPolicySpec(
        capability_id="excel.export-sheet",
        version=1,
        execution_tier="artifact_preview",
        synthetic_pilot_allowed=False,
        reviewable_only=False,
        risk_level="denied",
        params=(),
        outputs={"artifactId": "artifactRef", "rowCount": "integer", "filename": "string"},
        deny_code="CAPABILITY_ARTIFACT_PREVIEW_BLOCKED",
    ),
    ("file.extract-wenhao", 1): CapabilityPolicySpec(
        capability_id="file.extract-wenhao",
        version=1,
        execution_tier="not_in_pilot",
        synthetic_pilot_allowed=False,
        reviewable_only=False,
        risk_level="denied",
        params=(),
        outputs={"rows": "array", "summary": "object", "mismatchCount": "integer"},
        deny_code="CAPABILITY_NOT_IN_PILOT",
    ),
    ("proposal.parse-geely", 1): CapabilityPolicySpec(
        capability_id="proposal.parse-geely",
        version=1,
        execution_tier="not_in_pilot",
        synthetic_pilot_allowed=False,
        reviewable_only=False,
        risk_level="denied",
        params=(),
        outputs={"items": "array", "total": "integer"},
        deny_code="CAPABILITY_NOT_IN_PILOT",
    ),
}

DEFAULT_SYNTHETIC_PILOT_CAPABILITIES: tuple[tuple[str, int], ...] = (
    ("file.parse-table", 1),
    ("data.filter-records", 1),
    ("data.deduplicate-records", 1),
)


@dataclass(frozen=True)
class HardLimits:
    max_auth_ttl_seconds: int = 120
    max_redemptions: int = 1
    max_submissions_per_artifact: int = 100
    max_commands_per_minute: int = 10
    max_unredeemed_per_actor: int = 3
    max_unredeemed_per_org: int = 100


HARD_LIMITS = HardLimits()


@dataclass(frozen=True)
class OceanPolicySnapshot:
    policy_revision: int
    required_approvals: int
    allowed_capabilities: tuple[tuple[str, int], ...]
    auth_ttl_seconds: int
    max_submissions_per_artifact: int
    max_commands_per_minute: int
    max_unredeemed_per_actor: int
    max_unredeemed_per_org: int

    def to_canonical_payload(self) -> dict[str, Any]:
        return {
            "allowedCapabilities": [{"id": cap_id, "version": ver} for cap_id, ver in sorted(self.allowed_capabilities)],
            "authTtlSeconds": min(self.auth_ttl_seconds, HARD_LIMITS.max_auth_ttl_seconds),
            "maxCommandsPerMinute": min(self.max_commands_per_minute, HARD_LIMITS.max_commands_per_minute),
            "maxSubmissionsPerArtifact": min(self.max_submissions_per_artifact, HARD_LIMITS.max_submissions_per_artifact),
            "maxUnredeemedPerActor": min(self.max_unredeemed_per_actor, HARD_LIMITS.max_unredeemed_per_actor),
            "maxUnredeemedPerOrg": min(self.max_unredeemed_per_org, HARD_LIMITS.max_unredeemed_per_org),
            "policyRevision": self.policy_revision,
            "requiredApprovals": max(1, min(2, self.required_approvals)),
        }

    @property
    def policy_digest(self) -> str:
        return compute_policy_digest(self.to_canonical_payload())


DEFAULT_POLICY = OceanPolicySnapshot(
    policy_revision=1,
    required_approvals=1,
    allowed_capabilities=DEFAULT_SYNTHETIC_PILOT_CAPABILITIES,
    auth_ttl_seconds=HARD_LIMITS.max_auth_ttl_seconds,
    max_submissions_per_artifact=HARD_LIMITS.max_submissions_per_artifact,
    max_commands_per_minute=HARD_LIMITS.max_commands_per_minute,
    max_unredeemed_per_actor=HARD_LIMITS.max_unredeemed_per_actor,
    max_unredeemed_per_org=HARD_LIMITS.max_unredeemed_per_org,
)


def evaluate_artifact_against_policy(
    artifact: ApprovalArtifactV1,
    policy: OceanPolicySnapshot,
) -> tuple[bool, str, list[str], list[str]]:
    """Evaluate a structurally valid ApprovalArtifactV1 against the authoritative policy snapshot.

    Returns (eligible_for_synthetic_auth, risk_level, blocking_codes, review_notes).
    """
    allowed_set = set(policy.allowed_capabilities)
    blocking: list[str] = []
    notes: list[str] = []
    has_manual_confirm = False
    has_denied = False

    for step in artifact.steps:
        cap_key = (step.capabilityId, step.capabilityVersion)
        spec = AUTHORITATIVE_CAPABILITIES.get(cap_key)
        if spec is None:
            has_denied = True
            blocking.append(f"UNKNOWN_CAPABILITY:{step.capabilityId}@{step.capabilityVersion}")
            continue
        if spec.reviewable_only:
            has_manual_confirm = True
            blocking.append(spec.deny_code or "MANUAL_CONFIRM_REVIEW_ONLY")
            notes.append(f"Step {step.stepId} uses manual.confirm@1 (reviewable only, excluded from synthetic pilot).")
            continue
        if not spec.synthetic_pilot_allowed or cap_key not in allowed_set:
            has_denied = True
            blocking.append(spec.deny_code or f"CAPABILITY_DISALLOWED:{step.capabilityId}@{step.capabilityVersion}")
            continue

        # Validate required parameters and allowed const bindings strictly against authoritative schema.
        for p_spec in spec.params:
            binding = step.bindings.get(p_spec.key)
            if p_spec.required and binding is None:
                has_denied = True
                blocking.append(f"MISSING_REQUIRED_PARAM:{step.stepId}.{p_spec.key}")
                continue
            if binding is not None and binding.source == "const":
                if p_spec.allowed_const_kind is None:
                    has_denied = True
                    blocking.append(f"CONST_BINDING_FORBIDDEN:{step.stepId}.{p_spec.key}")
                elif binding.valueKind != p_spec.allowed_const_kind:
                    has_denied = True
                    blocking.append(f"CONST_KIND_MISMATCH:{step.stepId}.{p_spec.key}")

    dedup_blocking = list(dict.fromkeys(blocking))
    if has_denied:
        return False, "denied", dedup_blocking, notes
    if has_manual_confirm:
        return False, "medium", dedup_blocking, notes
    if dedup_blocking:
        return False, "denied", dedup_blocking, notes
    return True, "low", [], notes
