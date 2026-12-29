"""Strict Pydantic v2 schemas for Phase 12.5 identity mapping, analytics, and governance."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

AttributionState = Literal[
    "confirmed_local",
    "pending_mapping",
    "resolved",
    "unknown",
    "conflict",
    "legacy",
    "system",
]

DepartmentResolutionState = Literal[
    "resolved",
    "unassigned",
    "ambiguous",
    "conflict",
    "pending_review",
]


class DepartmentObservationInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ref: str = Field(min_length=1, max_length=96)
    sourceDepartmentKey: str | None = Field(default=None, max_length=128)
    deptName: str | None = Field(default=None, max_length=120)
    deptFullName: str | None = Field(default=None, max_length=240)
    method: Literal[
        "direct_dept_id",
        "tree_user_exact",
        "verified_directory_match",
        "full_path_candidate",
        "ambiguous",
        "unassigned",
        "manual_resolution",
    ] = "unassigned"
    observedAt: str | None = Field(default=None, max_length=64)


class IdentityObservationItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schemaVersion: Literal[1] = 1
    observationId: str = Field(min_length=1, max_length=96)
    sourceSystemId: str = Field(min_length=1, max_length=64)
    subjectRef: str = Field(min_length=1, max_length=96)
    sourceSubjectKey: str = Field(min_length=8, max_length=128)
    keyVersion: int = Field(default=1, ge=1, le=10)
    bindingVersion: int = Field(default=1, ge=1, le=100)
    observedAt: str = Field(min_length=10, max_length=64)
    displayAlias: str | None = Field(default=None, max_length=80)
    departmentObservation: DepartmentObservationInput | None = None
    protocolCapabilities: list[str] = Field(default_factory=list, max_length=20)


class IdentityObservationBatchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    observations: list[IdentityObservationItem] = Field(min_length=1, max_length=100)


class IdentityResolutionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal[
        "bind_department",
        "resolve_issue",
        "register_department",
        "register_source",
        "revert_revision",
        "review_department_observation",
    ]
    targetId: str = Field(min_length=1, max_length=128)
    departmentId: str | None = Field(default=None, max_length=64)
    parentDepartmentId: str | None = Field(default=None, max_length=64)
    deptName: str | None = Field(default=None, max_length=120)
    sourceSystemId: str | None = Field(default=None, max_length=64)
    externalDeptKey: str | None = Field(default=None, max_length=128)
    installationId: str | None = Field(default=None, max_length=96)
    decision: Literal["approve", "reject"] | None = None
    effectiveFrom: str | None = Field(default=None, max_length=64)
    effectiveTo: str | None = Field(default=None, max_length=64)
    allowedAliases: list[str] | None = Field(default=None, max_length=20)
    reason: str = Field(min_length=2, max_length=240)
    previewOnly: bool = False
    idempotencyKey: str | None = Field(default=None, max_length=96)
    expectedVersion: int | None = Field(default=None, ge=0)
    extra: dict[str, Any] | None = None
