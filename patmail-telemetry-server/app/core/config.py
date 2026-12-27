"""Server configuration loaded strictly from environment variables with fail-closed production checks."""

from __future__ import annotations

import os
from dataclasses import dataclass
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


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

    def validate_startup(self) -> None:
        try:
            ZoneInfo(self.report_timezone)
        except (ZoneInfoNotFoundError, ValueError, KeyError) as exc:
            raise RuntimeError(f"INVALID_REPORT_TIMEZONE: unknown IANA timezone {self.report_timezone!r}") from exc
        if self.environment.lower() == "production":
            if self.allow_dev_header_auth:
                raise RuntimeError("SECURITY_FAIL_CLOSED: TELEMETRY_ALLOW_DEV_HEADER_AUTH cannot be enabled in production.")
            if self.allow_public_enroll:
                raise RuntimeError("SECURITY_FAIL_CLOSED: TELEMETRY_ALLOW_PUBLIC_ENROLL cannot be enabled in production.")
            if self.allow_auto_enroll:
                raise RuntimeError("SECURITY_FAIL_CLOSED: TELEMETRY_ALLOW_AUTO_ENROLL cannot be enabled in production.")
            if not self.admin_api_key or len(self.admin_api_key) < 16:
                raise RuntimeError("SECURITY_FAIL_CLOSED: TELEMETRY_ADMIN_KEY must be set (>= 16 chars) in production.")


def load_settings() -> Settings:
    env = os.getenv("TELEMETRY_ENV", "development").strip().lower()
    return Settings(
        database_url=os.getenv("TELEMETRY_DATABASE_URL", "sqlite:///./data/telemetry.db"),
        admin_api_key=os.getenv("TELEMETRY_ADMIN_KEY", ""),
        max_batch_events=int(os.getenv("TELEMETRY_MAX_BATCH_EVENTS", "500")),
        max_batch_bytes=int(os.getenv("TELEMETRY_MAX_BATCH_BYTES", str(2 * 1024 * 1024))),
        max_decompressed_bytes=int(os.getenv("TELEMETRY_MAX_DECOMPRESSED_BYTES", str(8 * 1024 * 1024))),
        default_org_id=os.getenv("TELEMETRY_DEFAULT_ORG_ID", "org-default"),
        environment=env,
        allow_dev_header_auth=os.getenv("TELEMETRY_ALLOW_DEV_HEADER_AUTH", "0") == "1",
        session_ttl_hours=int(os.getenv("TELEMETRY_SESSION_TTL_HOURS", "12")),
        allow_public_enroll=os.getenv("TELEMETRY_ALLOW_PUBLIC_ENROLL", "0") == "1",
        allow_auto_enroll=os.getenv("TELEMETRY_ALLOW_AUTO_ENROLL", "0") == "1",
        report_timezone=os.getenv("TELEMETRY_REPORT_TIMEZONE", "Asia/Shanghai").strip() or "Asia/Shanghai",
    )
