"""Authoritative server-side batch catalog identity resolver (Phase 10.3-R5.1 B01).

Separates raw event acceptance from business projection eligibility across:
- trusted_known
- known_catalog_unavailable
- legacy_unknown
- capture_unavailable
- invalid_reference
- identity_conflict
- legacy_protocol_unspecified
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

IdentityResolutionKind = Literal[
    "trusted_known",
    "known_catalog_unavailable",
    "legacy_unknown",
    "capture_unavailable",
    "invalid_reference",
    "identity_conflict",
    "legacy_protocol_unspecified",
]


@dataclass(frozen=True)
class ResolvedCatalogIdentity:
    kind: IdentityResolutionKind
    reason: str
    effective_version: str | None = None
    effective_digest: str | None = None


class CatalogIdentityResolver:
    """Stateless resolver evaluating client-declared catalogIdentityState & references."""

    @staticmethod
    def resolve(
        *,
        catalog_identity_state: str | None,
        catalog_version: str | None,
        catalog_digest: str | None,
        server_version: str | None,
        server_digest: str | None,
    ) -> ResolvedCatalogIdentity:
        state = (catalog_identity_state or "").strip() or None
        ver = (catalog_version or "").strip() or None
        dig = (catalog_digest or "").strip() or None
        has_ver = ver is not None
        has_dig = dig is not None

        if state == "legacy_unknown":
            if has_ver or has_dig:
                return ResolvedCatalogIdentity(
                    kind="identity_conflict",
                    reason="legacy_unknown_with_catalog_reference",
                    effective_version=ver,
                    effective_digest=dig,
                )
            return ResolvedCatalogIdentity(
                kind="legacy_unknown",
                reason="legacy_unknown_identity",
            )

        if state == "capture_unavailable":
            if has_dig:
                return ResolvedCatalogIdentity(
                    kind="identity_conflict",
                    reason="capture_unavailable_with_digest",
                    effective_version=ver,
                    effective_digest=dig,
                )
            return ResolvedCatalogIdentity(
                kind="capture_unavailable",
                reason="catalog_identity_capture_unavailable",
            )

        if state == "invalid_reference":
            return ResolvedCatalogIdentity(
                kind="invalid_reference",
                reason="client_reported_invalid_catalog_reference",
                effective_version=ver,
                effective_digest=dig,
            )

        if state == "known":
            if not has_ver or not has_dig:
                return ResolvedCatalogIdentity(
                    kind="identity_conflict",
                    reason="known_state_missing_version_or_digest",
                    effective_version=ver,
                    effective_digest=dig,
                )
            if server_digest and dig == server_digest:
                if server_version and ver != server_version:
                    return ResolvedCatalogIdentity(
                        kind="identity_conflict",
                        reason="catalog_version_digest_mismatch",
                        effective_version=ver,
                        effective_digest=dig,
                    )
                return ResolvedCatalogIdentity(
                    kind="trusted_known",
                    reason="matched_active_catalog",
                    effective_version=ver,
                    effective_digest=dig,
                )
            return ResolvedCatalogIdentity(
                kind="known_catalog_unavailable",
                reason="client_catalog_not_active_on_server",
                effective_version=ver,
                effective_digest=dig,
            )

        if state is not None:
            return ResolvedCatalogIdentity(
                kind="identity_conflict",
                reason=f"unknown_catalog_identity_state:{state}",
                effective_version=ver,
                effective_digest=dig,
            )

        # No catalogIdentityState supplied (pre-R5 client protocol).
        if has_ver and has_dig:
            if server_digest and dig == server_digest:
                if server_version and ver != server_version:
                    return ResolvedCatalogIdentity(
                        kind="identity_conflict",
                        reason="catalog_version_digest_mismatch",
                        effective_version=ver,
                        effective_digest=dig,
                    )
                return ResolvedCatalogIdentity(
                    kind="trusted_known",
                    reason="matched_active_catalog_legacy_header",
                    effective_version=ver,
                    effective_digest=dig,
                )
            return ResolvedCatalogIdentity(
                kind="known_catalog_unavailable",
                reason="client_catalog_not_active_on_server",
                effective_version=ver,
                effective_digest=dig,
            )

        if has_ver != has_dig:
            return ResolvedCatalogIdentity(
                kind="identity_conflict",
                reason="partial_catalog_reference",
                effective_version=ver,
                effective_digest=dig,
            )

        return ResolvedCatalogIdentity(
            kind="legacy_protocol_unspecified",
            reason="pre_r5_protocol_without_identity",
        )
