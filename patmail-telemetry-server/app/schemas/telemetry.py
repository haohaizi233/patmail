"""Strict Pydantic v2 schemas matching TelemetryEventV1 and Phase 8 API contracts."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.security.auth import ROLE_PERMISSIONS

Severity = Literal["debug", "info", "warning", "error", "critical"]
Source = Literal["extension", "background", "desktop"]
OutcomeStatus = Literal[
    "started",
    "running",
    "success",
    "no_op",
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
    sourceSystemId: str | None = Field(default=None, max_length=64)
    subjectRef: str | None = Field(default=None, max_length=96)
    bindingVersion: int | None = Field(default=None, ge=1)
    departmentObservationRef: str | None = Field(default=None, max_length=96)
    attributionState: (
        Literal["confirmed_local", "pending_mapping", "resolved", "unknown", "conflict", "legacy", "system"] | None
    ) = None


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
    catalogSchemaVersion: int | None = Field(default=None, ge=1, le=10)
    catalogVersion: str | None = Field(default=None, max_length=64)
    catalogDigest: str | None = Field(default=None, max_length=128)
    extensionVersion: str | None = Field(default=None, max_length=32)
    catalogIdentityState: Literal["known", "legacy_unknown", "capture_unavailable", "invalid_reference"] | None = None
    syncTrigger: Literal["scheduled", "alarm", "auto", "retry", "catchup", "manual", "remote_command", "unknown"] | None = None
    queueRemaining: int | None = Field(default=None, ge=0)
    syncSessionId: str | None = Field(default=None, max_length=96)
    rootTrigger: Literal["scheduled", "manual", "catchup", "remote_command", "unknown"] | None = None
    parentSyncSessionId: str | None = Field(default=None, max_length=96)
    retryOfSessionId: str | None = Field(default=None, max_length=96)
    commandId: str | None = Field(default=None, max_length=96)
    leaseGeneration: int | None = Field(default=None, ge=1)
    policyRevision: int | None = Field(default=None, ge=0)
    effectiveWindow: dict[str, str] | None = None
    cohortHighWaterSeq: int | None = Field(default=None, ge=0)
    events: list[dict[str, Any]] = Field(min_length=1, max_length=500)


class SyncSessionReceiptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    syncSessionId: str = Field(min_length=1, max_length=96)
    installationId: str = Field(min_length=1, max_length=96)
    policyId: str | None = Field(default=None, max_length=80)
    policyRevision: int | None = Field(default=None, ge=0)
    trigger: Literal["scheduled", "manual", "retry", "catchup", "remote_command", "unknown"] = "unknown"
    rootTrigger: Literal["scheduled", "manual", "catchup", "remote_command", "unknown"] | None = None
    parentSyncSessionId: str | None = Field(default=None, max_length=96)
    retryOfSessionId: str | None = Field(default=None, max_length=96)
    commandId: str | None = Field(default=None, max_length=96)
    leaseGeneration: int | None = Field(default=None, ge=1)
    windowDate: str | None = Field(default=None, max_length=16)
    windowStart: str | None = Field(default=None, max_length=16)
    windowEnd: str | None = Field(default=None, max_length=16)
    windowTimezone: str | None = Field(default=None, max_length=64)
    startedAt: str | None = Field(default=None, max_length=64)
    completedAt: str | None = Field(default=None, max_length=64)
    cohortHighWaterSeq: int | None = Field(default=None, ge=0)
    cohortTargetCount: int | None = Field(default=None, ge=0)
    cohortAckedCount: int | None = Field(default=None, ge=0)
    cohortPendingCount: int | None = Field(default=None, ge=0)
    cohortQuarantinedCount: int | None = Field(default=None, ge=0)
    claimedCount: int = Field(default=0, ge=0)
    acceptedCount: int = Field(default=0, ge=0)
    duplicateCount: int = Field(default=0, ge=0)
    permanentlyRejectedCount: int = Field(default=0, ge=0)
    retryableRejectedCount: int = Field(default=0, ge=0)
    pendingCount: int | None = Field(default=None, ge=0)
    inFlightCount: int | None = Field(default=None, ge=0)
    quarantinedCount: int | None = Field(default=None, ge=0)
    deadLetterCount: int | None = Field(default=None, ge=0)
    locallyAcknowledgedCount: int | None = Field(default=None, ge=0)
    queueSnapshotStage: Literal["before_claim", "after_claim", "after_ack_commit"] = "after_ack_commit"
    queueSnapshotAt: str | None = Field(default=None, max_length=64)
    queueState: Literal["drained", "cohort_drained", "backlog_remaining", "unknown"] = "unknown"
    result: str = Field(default="unknown", max_length=40)
    errorCode: str | None = Field(default=None, max_length=80)


class AlertActionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["acknowledge", "silence", "resolve", "reopen"]
    note: str = Field(default="", max_length=240)
    silenceMinutes: int = Field(default=60, ge=5, le=10080)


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
    quarantinedEventIds: list[str] = Field(default_factory=list)
    serverCatalogVersion: str | None = None
    serverCatalogDigest: str | None = None
    catalogStatus: str | None = None
    serverProtocolCapabilities: list[str] | None = None
    serverTime: str


class EnrollmentTokenCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    departmentId: str | None = Field(default=None, max_length=64)
    purpose: str = Field(default="terminal_enroll", max_length=64)
    expiresInHours: int = Field(default=72, ge=1, le=720)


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
    permissions: list[str] = Field(default_factory=list)


class AdminUserCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str = Field(min_length=2, max_length=64)
    password: str = Field(min_length=8, max_length=128)
    departmentIds: list[str] = Field(default_factory=list)
    roles: list[str] = Field(min_length=1)

    @field_validator("roles")
    @classmethod
    def validate_roles_allowlist(cls, value: list[str]) -> list[str]:
        disallowed = [role for role in value if role not in ROLE_PERMISSIONS]
        if disallowed:
            raise ValueError(f"disallowed_role:{','.join(sorted(set(disallowed)))}")
        return value


class BaselineUpsert(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workflowId: str = Field(min_length=1, max_length=80)
    businessUnit: str = Field(min_length=1, max_length=64)
    baselineSecondsPerUnit: float = Field(gt=0)
    hourlyCostCny: float | None = Field(default=None, ge=0)
    sampleSize: int = Field(default=0, ge=0)
    measurementMethod: str = Field(default="manual_sampling", max_length=64)
    confidenceLevel: Literal["low", "medium", "high"] = "medium"
    reviewStatus: Literal["draft", "pending_review", "approved", "deprecated"] = "draft"
    effectiveFrom: str = Field(min_length=10, max_length=32)
    effectiveUntil: str | None = Field(default=None, max_length=32)
    notes: str | None = Field(default=None, max_length=500)
    sourceDescription: str | None = Field(default=None, max_length=300)
    scopeType: Literal["organization", "department"] = "organization"
    previousBaselineId: str | None = Field(default=None, max_length=80)


class BaselineLifecycleUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    reviewStatus: Literal["draft", "pending_review", "approved", "rejected", "deprecated"] | None = None
    notes: str | None = Field(default=None, max_length=500)
    effectiveUntil: str | None = Field(default=None, max_length=32)
    baselineSecondsPerUnit: float | None = Field(default=None, gt=0)
    sampleSize: int | None = Field(default=None, ge=0)
    sourceDescription: str | None = Field(default=None, max_length=300)


class ErrorLifecycleUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: ErrorLifecycle


# --- Phase 10: Dynamic Policy Center, Diagnostics & Workflow Catalog ---


class PolicyPerformanceConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool = True
    sampleRate: float = Field(default=0.25, ge=0.0, le=1.0)
    slowThresholdMs: int = Field(default=3000, ge=100, le=300_000)


class PolicyNetworkRequestsConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool = True
    sampleRate: float = Field(default=1.0, ge=0.0, le=1.0)
    recordUnscoped: bool = True
    slowThresholdMs: int = Field(default=3000, ge=100, le=300_000)
    excludeHosts: list[str] = Field(default_factory=list, max_length=64)


class PolicyCollectionConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool = True
    workflowLifecycle: bool = True
    stepLifecycle: bool = True
    businessOutcomes: bool = True
    errors: bool = True
    wal: bool = True
    performance: PolicyPerformanceConfig = Field(default_factory=PolicyPerformanceConfig)
    networkRequests: PolicyNetworkRequestsConfig = Field(default_factory=PolicyNetworkRequestsConfig)


class PolicySyncConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool = True
    timezone: str = Field(default="Asia/Shanghai", min_length=1, max_length=64)
    windowStart: str = Field(default="12:00", pattern=r"^([01]\d|2[0-3]):([0-5]\d)$")
    windowEnd: str = Field(default="14:00", pattern=r"^([01]\d|2[0-3]):([0-5]\d)$")
    jitterMinutes: int = Field(default=90, ge=0, le=720)
    maxBatchEvents: int = Field(default=250, ge=1, le=1000)
    maxBatchBytes: int = Field(default=262_144, ge=4096, le=5_242_880)
    compression: Literal["gzip", "none"] = "gzip"
    catchUpMissedWindow: bool = True


class PolicyRetryConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    initialDelayMs: int = Field(default=30_000, ge=1000, le=3_600_000)
    maxDelayMs: int = Field(default=3_600_000, ge=1000, le=86_400_000)
    multiplier: float = Field(default=2.0, ge=1.0, le=5.0)
    jitterRatio: float = Field(default=0.2, ge=0.0, le=0.5)


class PolicyRetentionConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    acknowledgedDays: int = Field(default=7, ge=1, le=365)
    diagnosticDays: int = Field(default=7, ge=1, le=90)


class PolicyWorkflowOverride(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool | None = None
    sampleRate: float | None = Field(default=None, ge=0.0, le=1.0)
    diagnostic: bool | None = None


def _default_allowed_command_types() -> list[Literal["FLUSH_PENDING", "RECONCILE_RETAINED"]]:
    return ["FLUSH_PENDING"]


class PolicyRemoteSyncConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool = False
    pollIntervalMinutes: int = Field(default=30, ge=5, le=240)
    idleGraceSeconds: int = Field(default=120, ge=10, le=1800)
    busyRecheckMinutes: int = Field(default=5, ge=1, le=60)
    defaultTtlMinutes: int = Field(default=240, ge=5, le=1440)
    maxRetries: int = Field(default=3, ge=0, le=10)
    allowedCommandTypes: list[Literal["FLUSH_PENDING", "RECONCILE_RETAINED"]] = Field(
        default_factory=_default_allowed_command_types, max_length=5
    )
    maxBatchEvents: int = Field(default=250, ge=1, le=1000)
    maxBatchBytes: int = Field(default=262_144, ge=4096, le=5_242_880)


class PolicyDraftCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    policyId: str = Field(default="enterprise-default", pattern=r"^[a-zA-Z0-9._-]{2,80}$")
    scopeType: Literal["organization", "department", "workflow"] = "organization"
    scopeTarget: str = Field(default="*", min_length=1, max_length=80)
    collection: PolicyCollectionConfig = Field(default_factory=PolicyCollectionConfig)
    sync: PolicySyncConfig = Field(default_factory=PolicySyncConfig)
    retry: PolicyRetryConfig = Field(default_factory=PolicyRetryConfig)
    retention: PolicyRetentionConfig = Field(default_factory=PolicyRetentionConfig)
    remoteSync: PolicyRemoteSyncConfig | None = None
    workflowOverrides: dict[str, PolicyWorkflowOverride] = Field(default_factory=dict)
    notes: str | None = Field(default=None, max_length=256)


class PolicyPublishRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=1)


class PolicyRollbackRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    targetRevision: int = Field(ge=1)
    notes: str | None = Field(default=None, max_length=256)


class PolicyAckRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    attemptedRevision: int | None = Field(default=None, ge=0)
    appliedRevision: int = Field(ge=0)
    state: Literal["applied", "rejected"]
    effectivePolicyFingerprint: str | None = Field(default=None, max_length=128)
    diagnosticRevision: str | None = Field(default=None, max_length=96)
    error: str | None = Field(default=None, max_length=160)


class DiagnosticSessionCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    installationId: str = Field(min_length=4, max_length=96)
    workflowId: str = Field(min_length=1, max_length=80)
    durationMinutes: int = Field(default=30, ge=5, le=240)
    stepTiming: bool = True
    failureCategory: bool = True
    httpStatus: bool = True
    walState: bool = True
    retries: bool = True


class SupportedMetricPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    metricId: str = Field(min_length=1, max_length=64)
    unit: str = Field(min_length=1, max_length=64)
    unitLabel: str = Field(min_length=1, max_length=80)
    measurementVersion: int = Field(default=1, ge=1, le=100)
    aggregation: Literal["sum", "distinct", "count"] = "sum"
    confirmation: Literal["immediate", "receipt_required", "external_confirmation", "not_applicable"] = "not_applicable"


class WorkflowCatalogEntryPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workflowId: str = Field(min_length=1, max_length=80)
    displayName: str = Field(min_length=1, max_length=80)
    categoryId: str = Field(default="uncategorized", max_length=64)
    measurementProfile: str = Field(default="generic", max_length=64)
    businessUnit: str = Field(default="workflow_item", max_length=64)
    businessUnitLabel: str = Field(default="已处理业务单元", max_length=80)
    operationType: str = Field(default="unknown", max_length=32)
    measurementVersion: int = Field(default=1, ge=1, le=100)
    source: Literal["system", "custom"] = "system"
    status: Literal["active", "deprecated", "disabled"] = "active"
    supportedMetrics: list[SupportedMetricPayload] | None = None


class WorkflowCatalogReportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    catalogRevision: str = Field(min_length=1, max_length=96)
    extensionVersion: str = Field(default="2.0.0", max_length=32)
    workflows: list[WorkflowCatalogEntryPayload] = Field(min_length=1, max_length=500)


# --- Phase 10.3-R5.2C C01/C02: Strict Historical Resolution Request Models ---


class HistoricalResolutionPreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    historicalCatalogDigest: str = Field(min_length=1, max_length=128)
    reason: str = Field(min_length=1, max_length=500)
    sourceState: Literal["legacy_unknown"] = "legacy_unknown"
    workflowId: str | None = Field(default=None, min_length=1, max_length=80)
    installationIds: list[str] | None = Field(default=None, max_length=500)
    date_from: str | None = Field(default=None, alias="from", max_length=64)
    date_to: str | None = Field(default=None, alias="to", max_length=64)
    limit: int = Field(default=500, ge=1, le=5000)
    ttlMinutes: int = Field(default=30, ge=1, le=1440)
    resolutionSource: str | None = Field(default=None, max_length=128)
    resolutionEvidenceRef: str | None = Field(default=None, max_length=256)
    mappingRuleId: str | None = Field(default=None, max_length=128)
    mappingRuleVersion: str | None = Field(default=None, max_length=64)


class HistoricalResolutionApplyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    resolutionId: str = Field(min_length=1, max_length=80)
    expectedScopeDigest: str = Field(min_length=1, max_length=128)
    expectedCatalogRevision: int = Field(ge=0)
    reason: str | None = Field(default=None, max_length=500)
    idempotencyKey: str | None = Field(default=None, max_length=128)


class HistoricalResolutionRevokeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    reason: str = Field(default="revoked", min_length=1, max_length=500)
