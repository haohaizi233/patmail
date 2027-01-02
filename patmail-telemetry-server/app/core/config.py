"""Server configuration loaded strictly from environment variables with fail-closed production checks."""

from __future__ import annotations

import os
from dataclasses import dataclass
from urllib.parse import quote_plus
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

_TRUE_VALUES = frozenset({"1", "true", "yes", "on"})
_FALSE_VALUES = frozenset({"0", "false", "no", "off", ""})


def _parse_bool_env(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    norm = raw.strip().lower()
    if norm in _TRUE_VALUES:
        return True
    if norm in _FALSE_VALUES:
        return False
    raise RuntimeError(f"INVALID_BOOLEAN_ENV: {name}={raw!r} (expected one of 1/0/true/false/yes/no/on/off)")


def build_postgres_url_from_env() -> str | None:
    host = os.getenv("POSTGRES_HOST", "").strip()
    password = os.getenv("POSTGRES_PASSWORD", "")
    if not host and not password:
        return None
    pg_host = host or "postgres"
    pg_port = os.getenv("POSTGRES_PORT", "5432").strip() or "5432"
    pg_db = os.getenv("POSTGRES_DB", "patmail_telemetry").strip() or "patmail_telemetry"
    pg_user = os.getenv("POSTGRES_USER", "patmail").strip() or "patmail"
    return f"postgresql://{quote_plus(pg_user)}:{quote_plus(password)}@{pg_host}:{pg_port}/{quote_plus(pg_db)}"


@dataclass(frozen=True)
class Settings:
    database_url: str
    admin_api_key: str
    max_batch_events: int
    max_batch_bytes: int
    max_decompressed_bytes: int
    default_org_id: str
    environment: str
    allow_dev_header_auth: bool = False
    session_ttl_hours: int = 12
    allow_public_enroll: bool = False
    allow_auto_enroll: bool = False
    report_timezone: str = "Asia/Shanghai"
    db_pool_min: int = 1
    db_pool_max: int = 20
    analytics_cache_enabled: bool = True
    analytics_cache_max_entries: int = 256
    analytics_cache_ttl_seconds: float = 30.0
    ocean_control_enabled: bool = False
    ocean_submission_enabled: bool = False
    ocean_synthetic_auth_enabled: bool = False
    ocean_production_execution_enabled: bool = False
    ocean_signing_key_pem: str = ""
    ocean_signing_key_file: str = ""
    ocean_signing_key_id: str = ""
    ocean_signing_key_is_test: bool = False

    def validate_startup(self) -> None:
        try:
            ZoneInfo(self.report_timezone)
        except (ZoneInfoNotFoundError, ValueError, KeyError) as exc:
            raise RuntimeError(f"INVALID_REPORT_TIMEZONE: unknown IANA timezone {self.report_timezone!r}") from exc
        if self.ocean_production_execution_enabled:
            raise RuntimeError("SECURITY_FAIL_CLOSED: OCEAN_PRODUCTION_EXECUTION_ENABLED is forbidden in Phase 15.0.")
        if self.environment.lower() == "production":
            if self.allow_dev_header_auth:
                raise RuntimeError("SECURITY_FAIL_CLOSED: TELEMETRY_ALLOW_DEV_HEADER_AUTH cannot be enabled in production.")
            if self.allow_public_enroll:
                raise RuntimeError("SECURITY_FAIL_CLOSED: TELEMETRY_ALLOW_PUBLIC_ENROLL cannot be enabled in production.")
            if self.allow_auto_enroll:
                raise RuntimeError("SECURITY_FAIL_CLOSED: TELEMETRY_ALLOW_AUTO_ENROLL cannot be enabled in production.")
            if self.ocean_signing_key_is_test:
                raise RuntimeError("SECURITY_FAIL_CLOSED: synthetic test key cannot be enabled in production.")
            if self.ocean_synthetic_auth_enabled:
                raise RuntimeError("SECURITY_FAIL_CLOSED: OCEAN_SYNTHETIC_AUTH_ENABLED cannot be enabled in production.")
            if not self.admin_api_key or len(self.admin_api_key) < 16:
                raise RuntimeError("SECURITY_FAIL_CLOSED: TELEMETRY_ADMIN_KEY must be set (>= 16 chars) in production.")


def load_settings() -> Settings:
    env = os.getenv("TELEMETRY_ENV", "development").strip().lower()
    explicit_db_url = os.getenv("TELEMETRY_DATABASE_URL", "").strip()
    db_url = explicit_db_url or build_postgres_url_from_env() or "sqlite:///./data/telemetry.db"
    return Settings(
        database_url=db_url,
        admin_api_key=os.getenv("TELEMETRY_ADMIN_KEY", ""),
        max_batch_events=int(os.getenv("TELEMETRY_MAX_BATCH_EVENTS", "500")),
        max_batch_bytes=int(os.getenv("TELEMETRY_MAX_BATCH_BYTES", str(2 * 1024 * 1024))),
        max_decompressed_bytes=int(os.getenv("TELEMETRY_MAX_DECOMPRESSED_BYTES", str(8 * 1024 * 1024))),
        default_org_id=os.getenv("TELEMETRY_DEFAULT_ORG_ID", "org-default"),
        environment=env,
        allow_dev_header_auth=_parse_bool_env("TELEMETRY_ALLOW_DEV_HEADER_AUTH", False),
        session_ttl_hours=int(os.getenv("TELEMETRY_SESSION_TTL_HOURS", "12")),
        allow_public_enroll=_parse_bool_env("TELEMETRY_ALLOW_PUBLIC_ENROLL", False),
        allow_auto_enroll=_parse_bool_env("TELEMETRY_ALLOW_AUTO_ENROLL", False),
        report_timezone=os.getenv("TELEMETRY_REPORT_TIMEZONE", "Asia/Shanghai").strip() or "Asia/Shanghai",
        db_pool_min=max(1, int(os.getenv("TELEMETRY_DB_POOL_MIN", "1"))),
        db_pool_max=max(2, int(os.getenv("TELEMETRY_DB_POOL_MAX", "20"))),
        analytics_cache_enabled=_parse_bool_env("TELEMETRY_ANALYTICS_CACHE_ENABLED", True),
        analytics_cache_max_entries=max(1, int(os.getenv("TELEMETRY_ANALYTICS_CACHE_MAX_ENTRIES", "256"))),
        analytics_cache_ttl_seconds=max(0.0, float(os.getenv("TELEMETRY_ANALYTICS_CACHE_TTL_SECONDS", "30"))),
        ocean_control_enabled=_parse_bool_env("OCEAN_CONTROL_ENABLED", False),
        ocean_submission_enabled=_parse_bool_env("OCEAN_SUBMISSION_ENABLED", False),
        ocean_synthetic_auth_enabled=_parse_bool_env("OCEAN_SYNTHETIC_AUTH_ENABLED", False),
        ocean_production_execution_enabled=_parse_bool_env("OCEAN_PRODUCTION_EXECUTION_ENABLED", False),
        ocean_signing_key_pem=os.getenv("OCEAN_SIGNING_KEY_PEM", ""),
        ocean_signing_key_file=os.getenv("OCEAN_SIGNING_KEY_FILE", "").strip(),
        ocean_signing_key_id=os.getenv("OCEAN_SIGNING_KEY_ID", "").strip(),
        ocean_signing_key_is_test=_parse_bool_env("OCEAN_SIGNING_KEY_IS_TEST", False),
    )
