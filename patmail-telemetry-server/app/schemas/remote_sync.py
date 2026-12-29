"""Strict Pydantic v2 schemas for Phase 12.4 remote sync commands & reconciliation."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

CommandType = Literal["FLUSH_PENDING", "RECONCILE_RETAINED"]
TargetKind = Literal[
    "single",
    "selected",
    "department",
    "extension_version",
    "all_authorized",
    "account",
    "accounts",
    "business_department",
]
TargetStatus = Literal[
    "queued",
    "leased",
    "running",
    "paused_busy",
    "retry_wait",
    "succeeded",
    "empty",
    "partial",
    "failed",
    "cancelled",
    "expired",
    "unsupported",
    "revoked",
]


class SyncCommandTargetSelector(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: TargetKind
    installationIds: list[str] | None = Field(default=None, max_length=1000)
    departmentId: str | None = Field(default=None, max_length=64)
    extensionVersion: str | None = Field(default=None, max_length=32)
    accountIds: list[str] | None = Field(default=None, max_length=200)
    businessDepartmentId: str | None = Field(default=None, max_length=64)
    includeDescendants: bool = True


class SyncCommandEventFilter(BaseModel):
    model_config = ConfigDict(extra="forbid")
    occurredFrom: str | None = Field(default=None, max_length=64)
    occurredTo: str | None = Field(default=None, max_length=64)
    timezone: str = Field(default="Asia/Shanghai", min_length=1, max_length=64)
    workflowIds: list[str] = Field(default_factory=list, max_length=200)


class SyncCommandPreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: CommandType
    protocolVersion: Literal[1] = 1
    target: SyncCommandTargetSelector
    filter: SyncCommandEventFilter = Field(default_factory=SyncCommandEventFilter)
    reason: str = Field(min_length=2, max_length=240)
    ttlMinutes: int = Field(default=240, ge=5, le=1440)


class SyncCommandCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: CommandType
    protocolVersion: Literal[1] = 1
    target: SyncCommandTargetSelector
    filter: SyncCommandEventFilter = Field(default_factory=SyncCommandEventFilter)
    reason: str = Field(min_length=2, max_length=240)
    ttlMinutes: int = Field(default=240, ge=5, le=1440)
    previewVersion: str = Field(min_length=4, max_length=96)
    priority: int = Field(default=100, ge=1, le=1000)
    confirmLargeScope: bool = False


class SyncCommandCancelRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    reason: str = Field(default="cancelled_by_admin", min_length=1, max_length=240)


class SyncCommandRetryFailedRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    reason: str = Field(default="retry_failed_targets", min_length=1, max_length=240)
    ttlMinutes: int = Field(default=240, ge=5, le=1440)


class DeviceActivitySnapshotPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    businessState: Literal["INITIALIZING", "UNKNOWN", "RECOVERING", "RUNNING", "BUSY", "WAITING_USER", "IDLE"]
    syncState: str = Field(default="IDLE", max_length=32)
    activeRunCount: int = Field(default=0, ge=0, le=1000)
    activeOperationCount: int = Field(default=0, ge=0, le=1000)
    recoveryInProgress: bool = False
    pendingCount: int | None = Field(default=None, ge=0)
    pendingSampledAt: str | None = Field(default=None, max_length=64)
    ackRetentionMs: int | None = Field(default=None, ge=0)
    observedAt: str | None = Field(default=None, max_length=64)


def _default_supported_command_types() -> list[CommandType]:
    return ["FLUSH_PENDING"]


class DeviceClaimRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    claimRequestId: str = Field(min_length=4, max_length=96)
    protocolVersion: int = Field(default=1, ge=1, le=10)
    supportedCommandTypes: list[CommandType] = Field(default_factory=_default_supported_command_types, max_length=10)
    supportedCapabilities: list[str] = Field(default_factory=list, max_length=20)
    activity: DeviceActivitySnapshotPayload | None = None

    @field_validator("supportedCommandTypes")
    @classmethod
    def _dedupe_types(cls, v: list[CommandType]) -> list[CommandType]:
        seen: set[CommandType] = set()
        out: list[CommandType] = []
        for item in v:
            if item not in seen:
                seen.add(item)
                out.append(item)
        return out


class DeviceProgressRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    leaseGeneration: int = Field(ge=1)
    attempt: int = Field(ge=1)
    progressSeq: int = Field(ge=1)
    status: Literal["running", "paused_busy", "retry_wait"] = "running"
    waitReason: str | None = Field(default=None, max_length=80)
    renewLease: bool = False
    highWaterSeq: int | None = Field(default=None, ge=0)
    targetCount: int | None = Field(default=None, ge=0)
    acceptedCount: int = Field(default=0, ge=0)
    duplicateCount: int = Field(default=0, ge=0)
    pendingCount: int | None = Field(default=None, ge=0)
    inFlightCount: int | None = Field(default=None, ge=0)
    quarantinedCount: int = Field(default=0, ge=0)
    deadLetterCount: int = Field(default=0, ge=0)
    missingCount: int = Field(default=0, ge=0)
    syncSessionId: str | None = Field(default=None, max_length=96)
    lastErrorCode: str | None = Field(default=None, max_length=80)
    activity: DeviceActivitySnapshotPayload | None = None


class DeviceFinishRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    leaseGeneration: int = Field(ge=1)
    attempt: int = Field(ge=1)
    resultStatus: Literal["succeeded", "empty", "partial", "failed", "paused_busy", "cancelled", "unsupported"]
    highWaterSeq: int | None = Field(default=None, ge=0)
    targetCount: int = Field(default=0, ge=0)
    acceptedCount: int = Field(default=0, ge=0)
    duplicateCount: int = Field(default=0, ge=0)
    pendingCount: int = Field(default=0, ge=0)
    inFlightCount: int = Field(default=0, ge=0)
    quarantinedCount: int = Field(default=0, ge=0)
    deadLetterCount: int = Field(default=0, ge=0)
    missingCount: int = Field(default=0, ge=0)
    syncSessionId: str | None = Field(default=None, max_length=96)
    errorCode: str | None = Field(default=None, max_length=80)
    waitReason: str | None = Field(default=None, max_length=80)
    reconcileSummary: dict[str, Any] | None = None
    activity: DeviceActivitySnapshotPayload | None = None


class RetainedEventRefItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    eventId: str = Field(min_length=1, max_length=96)
    occurredAt: str = Field(min_length=10, max_length=64)
    workflowId: str | None = Field(default=None, max_length=80)
    sequence: int | None = Field(default=None, ge=0)
    schemaVersion: int | None = Field(default=None, ge=1)
    payloadDigest: str | None = Field(default=None, max_length=128)
    subjectRef: str | None = Field(default=None, max_length=96)
    bindingVersion: int | None = Field(default=None, ge=1)
    departmentObservationRef: str | None = Field(default=None, max_length=96)


class DeviceReconcileRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    leaseGeneration: int = Field(ge=1)
    pageIndex: int = Field(ge=0)
    eventRefs: list[RetainedEventRefItem] = Field(max_length=500)
    ackRetentionMs: int | None = Field(default=None, ge=0)
