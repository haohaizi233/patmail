"""Phase 15.0 Batch A fail-first tests for canonical JSON, contracts, artifact validation, and enterprise RBAC."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from app.ocean_control.canonical import canonicalize_json, compute_domain_digest, parse_json_strict
from app.ocean_control.contracts import OceanControlError, validate_approval_artifact
from app.ocean_control.policy import DEFAULT_POLICY, evaluate_artifact_against_policy
from app.ocean_control.rbac import (
    OCEAN_ROLE_PERMISSIONS,
    OceanControlPrincipal,
    assert_distinct_quorum,
    assert_not_self_issue,
    assert_not_self_registered_approval,
    assert_not_self_review,
    assert_scope_access,
)

GOLDEN_PATH = Path(__file__).resolve().parents[2] / "docs" / "knowledge-ocean" / "acceptance" / "phase15-0-golden-vectors.json"


def _load_vectors() -> dict[str, Any]:
    return json.loads(GOLDEN_PATH.read_text(encoding="utf-8"))  # type: ignore[no-any-return]


def test_valid_golden_vectors_canonical_and_digest() -> None:
    data = _load_vectors()
    assert len(data["validVectors"]) == 15
    for vec in data["validVectors"]:
        actual_canon = canonicalize_json(vec["input"])
        assert actual_canon == vec["expectedCanonical"], f"Canonical mismatch for {vec['id']}"
        actual_digest = compute_domain_digest(vec["domainTag"], vec["input"])
        assert actual_digest == vec["expectedDigest"], f"Digest mismatch for {vec['id']}"


def test_invalid_golden_vectors_rejected() -> None:
    data = _load_vectors()
    assert len(data["invalidVectors"]) == 10
    for vec in data["invalidVectors"]:
        kind = vec["kind"]
        if kind == "canonical_raw_json":
            with pytest.raises((ValueError, OceanControlError)):
                parsed = parse_json_strict(vec["rawJson"])
                canonicalize_json(parsed)
        elif kind == "canonical_value":
            with pytest.raises((ValueError, OceanControlError)):
                canonicalize_json(vec["input"])
        elif kind == "artifact":
            with pytest.raises(OceanControlError):
                validate_approval_artifact(vec["input"])
        elif kind == "artifact_policy":
            art = validate_approval_artifact(vec["input"])
            eligible, _risk, blocking, _notes = evaluate_artifact_against_policy(art, DEFAULT_POLICY)
            assert eligible is False
            assert len(blocking) > 0
        else:
            raise AssertionError(f"Unknown vector kind: {kind}")


def test_enterprise_rbac_namespace_isolated_and_sod_enforced() -> None:
    for role, perms in OCEAN_ROLE_PERMISSIONS.items():
        assert all(
            p.startswith(
                ("ocean_release:", "ocean_artifact:", "ocean_policy:", "ocean_authorization:", "ocean_audit:", "ocean_control:")
            )
            for p in perms
        ), role
        assert "releases:read" not in perms
        assert "enrollment:write" not in perms

    with pytest.raises(OceanControlError) as exc_rev:
        assert_not_self_review("actor_a", "actor_a")
    assert exc_rev.value.error_code == "OCEAN_SELF_REVIEW_FORBIDDEN"

    with pytest.raises(OceanControlError) as exc_iss:
        assert_not_self_issue("actor_a", "actor_a")
    assert exc_iss.value.error_code == "OCEAN_SELF_REVIEW_FORBIDDEN"

    with pytest.raises(OceanControlError) as exc_reg:
        assert_not_self_registered_approval("actor_a", "actor_a")
    assert exc_reg.value.error_code == "OCEAN_SELF_REVIEW_FORBIDDEN"

    with pytest.raises(OceanControlError) as exc_q:
        assert_distinct_quorum(["actor_r1", "actor_r1"], required_approvals=2)
    assert exc_q.value.error_code == "OCEAN_QUORUM_NOT_MET"

    principal = OceanControlPrincipal(
        actor_id="actor_sub",
        organization_id="org-alpha",
        department_ids=("dept-a",),
        roles=("ocean_submitter",),
        membership_revision=1,
    )
    assert_scope_access(principal, "org-alpha", "dept-a")
    with pytest.raises(OceanControlError) as exc_scope:
        assert_scope_access(principal, "org-beta", "dept-a")
    assert exc_scope.value.error_code == "OCEAN_SCOPE_DENIED"
