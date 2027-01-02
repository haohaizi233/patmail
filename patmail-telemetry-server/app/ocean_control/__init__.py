"""Phase 15.0 Enterprise Workflow Release Approval & Authorization Control Plane.

Strictly isolated from telemetry ingestion and business workflow execution.
All authorizations issued in Phase 15.0 are synthetic-only (`executionAllowed: false`).
"""

from __future__ import annotations

__all__ = ["canonical", "contracts", "policy", "rbac"]
