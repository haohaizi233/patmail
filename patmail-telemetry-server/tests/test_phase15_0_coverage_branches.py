"""Targeted branch & negative-control coverage tests for Phase 15.0 app.ocean_control modules."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from app.ocean_control.canonical import (
    MAX_JSON_BYTES,
    CanonicalJsonError,
    canonicalize_json,
    compute_domain_digest,
    parse_json_strict,
)
from app.ocean_control.contracts import OceanControlError, validate_approval_artifact
from app.ocean_control.crypto import (
    generate_es256_keypair_pem,
    load_private_key_pem,
    load_public_key_pem,
    sign_es256_jws,
    verify_es256_jws,
)
from app.ocean_control.policy import DEFAULT_POLICY, OceanPolicySnapshot, evaluate_artifact_against_policy
from app.ocean_control.rbac import OceanControlPrincipal, assert_permission, assert_scope_access
from tests.test_phase15_0_control_plane import (
    make_pilot_artifact,
    make_submission_payload,
    setup_ocean_env,
)


def test_canonical_edge_and_error_branches() -> None:
    # Oversized raw JSON
    with pytest.raises(CanonicalJsonError, match="payload_too_large"):
        parse_json_strict("a" * (MAX_JSON_BYTES + 1))
    # Invalid UTF-8 bytes
    with pytest.raises(CanonicalJsonError, match="invalid_utf8"):
        parse_json_strict(b"\xff\xfe")
    # Invalid JSON syntax
    with pytest.raises(CanonicalJsonError, match="invalid_json"):
        parse_json_strict("{bad json")
    # Float values & zero & unsafe float integer
    assert canonicalize_json(1.5) == "1.5"
    assert canonicalize_json(42.0) == "42"
    assert canonicalize_json(-0.0) == "0"
    with pytest.raises(CanonicalJsonError, match="non_finite_number"):
        canonicalize_json(float("inf"))
    with pytest.raises(CanonicalJsonError, match="unsafe_integer"):
        canonicalize_json(float(10**20))
    # Cyclic list & dict references
    cyc_list: list[Any] = []
    cyc_list.append(cyc_list)
    with pytest.raises(CanonicalJsonError, match="cyclic_reference"):
        canonicalize_json(cyc_list)
    cyc_dict: dict[str, Any] = {}
    cyc_dict["self"] = cyc_dict
    with pytest.raises(CanonicalJsonError, match="cyclic_reference"):
        canonicalize_json(cyc_dict)
    # Non-string key & forbidden key & unsupported type
    with pytest.raises(CanonicalJsonError, match="non_string_object_key"):
        canonicalize_json({1: "x"})
    with pytest.raises(CanonicalJsonError, match="forbidden_key"):
        canonicalize_json({"constructor": {}})
    with pytest.raises(CanonicalJsonError, match="unsupported_type"):
        canonicalize_json(object())
    # Invalid domain tag
    with pytest.raises(CanonicalJsonError, match="invalid_domain_tag"):
        compute_domain_digest("bad:tag", {})
    # Oversized canonical payload
    with pytest.raises(CanonicalJsonError, match="canonical_payload_too_large"):
        canonicalize_json({"s": "x" * MAX_JSON_BYTES})


def test_contracts_policy_rbac_error_branches() -> None:
    art = make_pilot_artifact()
    # Duplicate input id & name
    dup_inp = {
        **art,
        "inputs": [
            {"inputId": "inp_a", "name": "x", "type": "string", "required": True},
            {"inputId": "inp_a", "name": "y", "type": "string", "required": True},
        ],
    }
    with pytest.raises(OceanControlError):
        validate_approval_artifact(dup_inp)

    dup_name = {
        **art,
        "inputs": [
            {"inputId": "inp_a", "name": "x", "type": "string", "required": True},
            {"inputId": "inp_b", "name": "x", "type": "string", "required": True},
        ],
    }
    with pytest.raises(OceanControlError):
        validate_approval_artifact(dup_name)

    # Duplicate step id & invalid output path
    dup_step = {**art, "steps": [art["steps"][0], art["steps"][0]]}
    with pytest.raises(OceanControlError):
        validate_approval_artifact(dup_step)

    bad_out = {
        **art,
        "steps": [
            art["steps"][0],
            {
                "stepId": "step_filter",
                "capabilityId": "data.filter-records",
                "capabilityVersion": 1,
                "bindings": {
                    "records": {"source": "step", "stepId": "step_parse", "path": "nonexistent"},
                    "field": {"source": "const", "valueKind": "field_identifier", "token": "status"},
                },
            },
        ],
    }
    with pytest.raises(OceanControlError, match="invalid_output_path"):
        validate_approval_artifact(bad_out)

    # Forbidden const token
    bad_const = {
        **art,
        "steps": [
            art["steps"][0],
            {
                "stepId": "step_filter",
                "capabilityId": "data.filter-records",
                "capabilityVersion": 1,
                "bindings": {
                    "records": {"source": "step", "stepId": "step_parse", "path": "records"},
                    "field": {"source": "const", "valueKind": "field_identifier", "token": "constructor"},
                },
            },
        ],
    }
    with pytest.raises(OceanControlError, match="forbidden_token"):
        validate_approval_artifact(bad_const)

    # Policy branches: unknown capability, missing required param, forbidden const, const kind mismatch
    unk_art = validate_approval_artifact(
        {
            **art,
            "steps": [{"stepId": "s1", "capabilityId": "unknown.cap", "capabilityVersion": 1, "bindings": {}}],
        }
    )
    elig, risk, blocking, _ = evaluate_artifact_against_policy(unk_art, DEFAULT_POLICY)
    assert not elig and risk == "denied" and any("UNKNOWN_CAPABILITY" in b for b in blocking)

    miss_req = validate_approval_artifact(
        {**art, "steps": [{"stepId": "s1", "capabilityId": "file.parse-table", "capabilityVersion": 1, "bindings": {}}]}
    )
    elig, _risk, blocking, _ = evaluate_artifact_against_policy(miss_req, DEFAULT_POLICY)
    assert not elig and any("MISSING_REQUIRED_PARAM" in b for b in blocking)

    const_forb = validate_approval_artifact(
        {
            **art,
            "steps": [
                {
                    "stepId": "s1",
                    "capabilityId": "file.parse-table",
                    "capabilityVersion": 1,
                    "bindings": {"rawText": {"source": "const", "valueKind": "enum_token", "token": "abc"}},
                }
            ],
        }
    )
    elig, _risk, blocking, _ = evaluate_artifact_against_policy(const_forb, DEFAULT_POLICY)
    assert not elig and any("CONST_BINDING_FORBIDDEN" in b for b in blocking)

    const_kind = validate_approval_artifact(
        {
            **art,
            "steps": [
                art["steps"][0],
                {
                    "stepId": "step_filter",
                    "capabilityId": "data.filter-records",
                    "capabilityVersion": 1,
                    "bindings": {
                        "records": {"source": "step", "stepId": "step_parse", "path": "records"},
                        "field": {"source": "const", "valueKind": "enum_token", "token": "status"},
                    },
                },
            ],
        }
    )
    elig, _risk, blocking, _ = evaluate_artifact_against_policy(const_kind, DEFAULT_POLICY)
    assert not elig and any("CONST_KIND_MISMATCH" in b for b in blocking)

    empty_policy = OceanPolicySnapshot(1, 1, (), 60, 10, 10, 1, 10)
    assert empty_policy.policy_digest.startswith("ec-policy:")

    # RBAC negative branches
    p_empty = OceanControlPrincipal("act_1", "org-1", (), ("ocean_submitter",), 1, is_org_wide=False)
    with pytest.raises(OceanControlError, match="missing_permission"):
        assert_permission(p_empty, "ocean_control:manage")
    with pytest.raises(OceanControlError, match="cross_department_denied"):
        assert_scope_access(p_empty, "org-1", "dept-x")


def test_crypto_error_branches(tmp_path: Path) -> None:
    import base64

    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    from app.ocean_control.crypto import OceanSigningKeyProvider

    priv_pem, pub_pem = generate_es256_keypair_pem()
    priv = load_private_key_pem(priv_pem)
    assert load_public_key_pem(pub_pem) is not None
    tok = sign_es256_jws("k1", priv, {"a": 1})
    h, p, s = tok.split(".")
    pub_map = {"k1": (pub_pem, "ACTIVE")}

    with pytest.raises(OceanControlError, match="jws_malformed"):
        verify_es256_jws("not-a-jws", pub_map)
    with pytest.raises(OceanControlError, match="jws_invalid_base64url"):
        verify_es256_jws(f"{h}.{p}.***", pub_map)
    with pytest.raises(OceanControlError, match="jws_signature_length_invalid"):
        verify_es256_jws(f"{h}.{p}.AAAA", pub_map)
    with pytest.raises(OceanControlError, match="signing_key_invalid_status"):
        verify_es256_jws(tok, {"k1": (pub_pem, "DISABLED")})

    # Invalid JSON / non-object header & payload / empty kid
    bad_json_b64 = base64.urlsafe_b64encode(b"{not-json").rstrip(b"=").decode("ascii")
    with pytest.raises(OceanControlError, match="jws_json_invalid"):
        verify_es256_jws(f"{bad_json_b64}.{p}.{s}", pub_map)
    arr_b64 = base64.urlsafe_b64encode(b"[1,2]").rstrip(b"=").decode("ascii")
    with pytest.raises(OceanControlError, match="jws_parts_must_be_objects"):
        verify_es256_jws(f"{arr_b64}.{p}.{s}", pub_map)
    empty_kid_h = (
        base64.urlsafe_b64encode(b'{"alg":"ES256","kid":"","typ":"patmail-ocean-auth+jws"}').rstrip(b"=").decode("ascii")
    )
    with pytest.raises(OceanControlError, match="jws_kid_missing"):
        verify_es256_jws(f"{empty_kid_h}.{p}.{s}", pub_map)

    # Non-P256 RSA key rejected by both loaders
    rsa_priv = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    rsa_priv_pem = rsa_priv.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")
    rsa_pub_pem = (
        rsa_priv.public_key()
        .public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        .decode("ascii")
    )
    with pytest.raises(OceanControlError, match="signing_key_must_be_p256"):
        load_private_key_pem(rsa_priv_pem)
    with pytest.raises(OceanControlError, match="public_key_must_be_p256"):
        load_public_key_pem(rsa_pub_pem)

    # Key provider: unconfigured, from key_file, set_active_key
    empty_provider = OceanSigningKeyProvider.from_config(environment="test", key_id="", key_pem="", key_file="", is_test_key=True)
    with pytest.raises(OceanControlError, match="signing_key_not_configured"):
        empty_provider.get_active_key()

    key_file = tmp_path / "es256.pem"
    key_file.write_text(priv_pem, encoding="utf-8")
    file_provider = OceanSigningKeyProvider.from_config(
        environment="test", key_id="k_file", key_pem="", key_file=str(key_file), is_test_key=True
    )
    loaded = file_provider.get_active_key()
    assert loaded.kid == "k_file"
    file_provider.set_active_key(None)
    with pytest.raises(OceanControlError, match="signing_key_not_configured"):
        file_provider.get_active_key()

    prod_provider = OceanSigningKeyProvider(None, environment="production")
    with pytest.raises(OceanControlError, match="synthetic_test_key_forbidden_in_production"):
        prod_provider.set_active_key(loaded)


def test_router_lifecycle_review_withdraw_revoke_and_keys(tmp_path: Path) -> None:
    db_url = f"sqlite:///{tmp_path / 'cov.db'}"
    _app, client, ctx = setup_ocean_env(db_url)
    u = ctx["users"]
    art = make_pilot_artifact("art_cov_01")

    assert (
        client.post(
            "/api/v1/ocean-control/artifacts/register",
            headers=u["steward_a"]["headers"],
            json={"idempotencyKey": "k_reg_1", "artifact": art},
        ).status_code
        == 200
    )
    assert client.get("/api/v1/ocean-control/artifacts", headers=u["audit_a"]["headers"]).status_code == 200
    assert client.get("/api/v1/ocean-control/memberships", headers=u["gov_a"]["headers"]).status_code == 200
    assert client.get("/api/v1/ocean-control/policy/current", headers=u["audit_a"]["headers"]).status_code == 200

    sub = client.post(
        "/api/v1/ocean-control/submissions",
        headers=u["submit_a"]["headers"],
        json=make_submission_payload(art, idem_key="k_sub_1"),
    )
    assert sub.status_code == 200
    sub_id = sub.json()["submissionId"]

    assert client.get(f"/api/v1/ocean-control/submissions/{sub_id}/history", headers=u["audit_a"]["headers"]).status_code == 200
    assert (
        client.post(
            f"/api/v1/ocean-control/submissions/{sub_id}/review",
            headers=u["review_a1"]["headers"],
            json={"idempotencyKey": "k_rev_1", "expectedRevision": 1},
        ).status_code
        == 200
    )
    assert (
        client.post(
            f"/api/v1/ocean-control/submissions/{sub_id}/reject",
            headers=u["review_a1"]["headers"],
            json={"idempotencyKey": "k_rej_1", "expectedRevision": 1, "reasonCode": "SECURITY_RISK_REJECTED"},
        ).status_code
        == 200
    )

    sub2 = client.post(
        "/api/v1/ocean-control/submissions",
        headers=u["submit_a"]["headers"],
        json=make_submission_payload(art, idem_key="k_sub_2"),
    )
    sub2_id = sub2.json()["submissionId"]
    assert (
        client.post(
            f"/api/v1/ocean-control/submissions/{sub2_id}/withdraw",
            headers=u["submit_a"]["headers"],
            json={"idempotencyKey": "k_wd_1", "expectedRevision": 1},
        ).status_code
        == 200
    )

    sub3 = client.post(
        "/api/v1/ocean-control/submissions",
        headers=u["submit_a"]["headers"],
        json=make_submission_payload(art, idem_key="k_sub_3"),
    )
    sub3_id = sub3.json()["submissionId"]
    assert (
        client.post(
            f"/api/v1/ocean-control/submissions/{sub3_id}/revoke",
            headers=u["auth_a"]["headers"],
            json={"idempotencyKey": "k_rvk_1", "expectedRevision": 1},
        ).status_code
        == 200
    )

    assert client.get("/api/v1/ocean-control/authorizations", headers=u["audit_a"]["headers"]).status_code == 200
    assert client.post("/api/v1/ocean-control/artifacts/art_cov_01/revoke", headers=u["steward_a"]["headers"]).status_code == 200
    assert client.post("/api/v1/ocean-control/keys/kid_test_p15_01/revoke", headers=u["gov_a"]["headers"]).status_code == 200
