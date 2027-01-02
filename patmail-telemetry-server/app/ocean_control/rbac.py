"""Independent enterprise RBAC namespace and Separation-of-Duties (SoD) enforcement."""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass

from app.ocean_control.contracts import OceanControlError

OCEAN_ROLE_PERMISSIONS: dict[str, frozenset[str]] = {
    "ocean_submitter": frozenset(
        {
            "ocean_release:submit",
            "ocean_release:read",
            "ocean_release:withdraw",
            "ocean_authorization:request",
            "ocean_authorization:read",
        }
    ),
    "ocean_reviewer": frozenset(
        {
            "ocean_release:read",
            "ocean_release:review",
            "ocean_release:approve",
            "ocean_release:reject",
            "ocean_authorization:read",
        }
    ),
    "ocean_authorizer": frozenset(
        {
            "ocean_release:read",
            "ocean_release:revoke",
            "ocean_authorization:issue",
            "ocean_authorization:redeem",
            "ocean_authorization:revoke",
            "ocean_authorization:read",
        }
    ),
    "ocean_auditor": frozenset(
        {
            "ocean_release:read",
            "ocean_authorization:read",
            "ocean_audit:read",
        }
    ),
    "ocean_registry_steward": frozenset(
        {
            "ocean_release:read",
            "ocean_artifact:register",
            "ocean_policy:manage",
            "ocean_audit:read",
        }
    ),
    "ocean_governance_admin": frozenset(
        {
            "ocean_release:read",
            "ocean_release:revoke",
            "ocean_policy:manage",
            "ocean_authorization:revoke",
            "ocean_authorization:read",
            "ocean_audit:read",
            "ocean_control:manage",
        }
    ),
}

OCEAN_ALL_ROLES: frozenset[str] = frozenset(OCEAN_ROLE_PERMISSIONS.keys())
OCEAN_ALL_PERMISSIONS: frozenset[str] = frozenset().union(*OCEAN_ROLE_PERMISSIONS.values())


def resolve_ocean_permissions(roles: Iterable[str]) -> list[str]:
    perms: set[str] = set()
    for role in roles:
        perms.update(OCEAN_ROLE_PERMISSIONS.get(role, frozenset()))
    return sorted(perms)


@dataclass(frozen=True)
class OceanControlPrincipal:
    actor_id: str
    organization_id: str
    department_ids: tuple[str, ...]
    roles: tuple[str, ...]
    membership_revision: int
    installation_id: str | None = None
    verified_binding_id: str | None = None
    verified_binding_revision: int | None = None
    session_hash: str | None = None
    is_org_wide: bool = False

    def has_permission(self, permission: str) -> bool:
        return any(permission in OCEAN_ROLE_PERMISSIONS.get(r, frozenset()) for r in self.roles)

    def can_access_department(self, department_id: str) -> bool:
        if self.is_org_wide:
            return True
        if not self.department_ids:
            return False
        return "*" in self.department_ids or department_id in self.department_ids


def assert_permission(principal: OceanControlPrincipal, permission: str) -> None:
    if not principal.has_permission(permission):
        raise OceanControlError("OCEAN_SCOPE_DENIED", f"missing_permission:{permission}")


def assert_scope_access(
    principal: OceanControlPrincipal,
    target_org_id: str,
    target_dept_id: str | None = None,
) -> None:
    if principal.organization_id != target_org_id:
        raise OceanControlError("OCEAN_SCOPE_DENIED", "cross_organization_denied")
    if target_dept_id is not None and not principal.can_access_department(target_dept_id):
        raise OceanControlError("OCEAN_SCOPE_DENIED", "cross_department_denied")


def assert_not_self_review(submitter_actor_id: str, reviewer_actor_id: str) -> None:
    if submitter_actor_id == reviewer_actor_id:
        raise OceanControlError("OCEAN_SELF_REVIEW_FORBIDDEN", "submitter_cannot_review_own_submission")


def assert_not_self_issue(submitter_actor_id: str, issuer_actor_id: str) -> None:
    if submitter_actor_id == issuer_actor_id:
        raise OceanControlError("OCEAN_SELF_REVIEW_FORBIDDEN", "submitter_cannot_issue_own_authorization")


def assert_not_self_registered_approval(registered_by: str, reviewer_actor_id: str) -> None:
    if registered_by == reviewer_actor_id:
        raise OceanControlError("OCEAN_SELF_REVIEW_FORBIDDEN", "artifact_registrar_cannot_approve_same_artifact")


def assert_distinct_quorum(reviewer_ids: Iterable[str], required_approvals: int) -> list[str]:
    unique = sorted({rid for rid in reviewer_ids if rid})
    if len(unique) < required_approvals:
        raise OceanControlError("OCEAN_QUORUM_NOT_MET", f"distinct_approvals_{len(unique)}_lt_{required_approvals}")
    return unique
