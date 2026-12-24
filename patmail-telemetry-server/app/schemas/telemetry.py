"""Strict Pydantic v2 schemas matching TelemetryEventV1 and Phase 8 API contracts."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

Severity = Literal["debug", "info", "warning", "error", "critical"]
Source = Literal["extension", "background", "desktop"]
OutcomeStatus = Literal[
    "started",
    "running",
    "success",
    "partial_success",
    "failed",
    "cancelled",
    "interrupted",
    "blocked",
    "unknown",
    "waiting_for_confirmation",
    "recovered",
    "skipped",
]
Certainty = Literal["confirmed", "unconfirmed", "not_applicable"]
SideEffectState = Literal["not_sent", "sent", "verified", "unknown"]
ErrorLifecycle = Literal["open", "investigating", "fixed", "monitoring", "resolved"]


class ReleaseInfo(BaseModel):
    model_config = ConfigDict(extra="forbid")
    extensionVersion: str | None = Field(default=None, max_length=32)
    desktopVersion: str | None = Field(default=None, max_length=32)
    buildId: str | None = Field(default=None, max_length=64)
    browserMajorVersion: int | None = None
    compatibilityTarget: str | None = Field(default=None, max_length=32)


class ActorInfo(BaseModel):
    model_config = ConfigDict(extra="forbid")
    pseudonymousUserId: str | None = Field(default=None, max_length=96)
    departmentId: str | None = Field(default=None, max_length=64)
    roleId: str | None = Field(default=None, max_length=64)


class WorkflowInfo(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workflowId: str = Field(min_length=1, max_length=80)
    workflowVersion: str | None = Field(default=None, max_length=32)
    categoryId: str | None = Field(default=None, max_length=64)
    runId: str | None = Field(default=None, min_length=1, max_length=96)
    parentRunId: str | None = Field(default=None, max_length=96)
    attemptId: str | None = Field(default=None, max_length=96)


class TraceInfo(BaseModel):
    model_config = ConfigDict(extra="forbid")
    traceId: str = Field(min_length=1, max_length=96)
    spanId: str | None = Field(default=None, max_length=96)
    parentSpanId: str | None = Field(default=None, max_length=96)
    requestId: str | None = Field(default=None, max_length=96)
    executionId: str | None = Field(default=None, max_length=96)
    stepId: str | None = Field(default=None, max_length=80)
    capabilityId: str | None = Field(default=None, max_length=80)


class OutcomeInfo(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: OutcomeStatus
    durationMs: int | None = Field(default=None, ge=0)
    errorCode: str | None = Field(default=None, max_length=80)
    errorCategory: str | None = Field(default=None, max_length=64)
    certainty: Certainty | None = None
    sideEffectState: SideEffectState | None = None


class TelemetryEventV1(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schemaVersion: Literal[1] = 1
    eventId: str = Field(min_length=1, max_length=96)
    installationId: str = Field(min_length=1, max_length=96)
    sequence: int = Field(ge=0)
    occurredAt: str = Field(min_length=10, max_length=64)
    monotonicOffsetMs: int | None = Field(default=None, ge=0)
    eventType: str = Field(min_length=1, max_length=80)
    eventClass: str | None = Field(default=None, max_length=32)
    severity: Severity
    source: Source
    release: ReleaseInfo
    actor: ActorInfo | None = None
    workflow: WorkflowInfo | None = None
    trace: TraceInfo | None = None
    outcome: OutcomeInfo | None = None
    metrics: dict[str, float] | None = None
    attributes: dict[str, str | int | float | bool] | None = None


class BatchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    protocolVersion: Literal[1] = 1
    batchId: str = Field(min_length=1, max_length=96)
    installationId: str = Field(min_length=1, max_length=96)
    firstSequence: int = Field(ge=0)
    lastSequence: int = Field(ge=0)
    events: list[dict[str, Any]] = Field(min_length=1, max_length=500)


class RejectedEvent(BaseModel):
    eventId: str
    reason: str
    errorCode: str
    permanent: bool


class BatchResponse(BaseModel):
    protocolVersion: int = 1
    batchId: str
    acceptedEventIds: list[str]
    duplicateEventIds: list[str]
    rejectedEvents: list[RejectedEvent]
    serverTime: str


class EnrollmentTokenCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    departmentId: str | None = Field(default=None, max_length=64)
    purpose: str = Field(default="terminal_enroll", max_length=64)
    expiresInHours: int = Field(default=24, ge=1, le=720)


class EnrollmentTokenResponse(BaseModel):
    enrollmentToken: str
    organizationId: str
    departmentId: str | None
    expiresAt: str


class EnrollRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    installationId: str = Field(min_length=4, max_length=96)
    enrollmentToken: str | None = Field(default=None, max_length=160)
    extensionVersion: str = Field(default="2.0.0", max_length=32)
    desktopVersion: str | None = Field(default=None, max_length=32)
    browserMajorVersion: int | None = None
    compatibilityTarget: str | None = Field(default=None, max_length=32)


class EnrollResponse(BaseModel):
    installationId: str
    organizationId: str
    departmentId: str | None
    token: str
    syncWindow: dict[str, str]


class LoginRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str = Field(min_length=2, max_length=64)
    password: str = Field(min_length=6, max_length=128)


class LoginResponse(BaseModel):
    token: str
    expiresAt: str
    userId: str
    organizationId: str
    roles: list[str]
    departmentIds: list[str]


class AdminUserCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str = Field(min_length=2, max_length=64)
    password: str = Field(min_length=8, max_length=128)
    departmentIds: list[str] = Field(default_factory=list)
    roles: list[str] = Field(min_length=1)


class BaselineUpsert(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workflowId: str = Field(min_length=1, max_length=80)
    businessUnit: str = Field(min_length=1, max_length=64)
    baselineSecondsPerUnit: float = Field(gt=0)
    hourlyCostCny: float | None = Field(default=None, ge=0)
    sampleSize: int = Field(default=0, ge=0)
    measurementMethod: str = Field(default="manual_sampling", max_length=64)
    confidenceLevel: Literal["low", "medium", "high"] = "medium"
    reviewStatus: Literal["draft", "approved", "deprecated"] = "draft"
    effectiveFrom: str = Field(min_length=10, max_length=32)
    effectiveUntil: str | None = Field(default=None, max_length=32)


class ErrorLifecycleUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: ErrorLifecycle
