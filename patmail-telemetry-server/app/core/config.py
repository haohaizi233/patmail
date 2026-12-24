"""Server configuration loaded strictly from environment variables."""

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    database_url: str
    admin_api_key: str
    max_batch_events: int
    max_batch_bytes: int
    max_decompressed_bytes: int
    default_org_id: str
    environment: str


def load_settings() -> Settings:
    return Settings(
        database_url=os.getenv("TELEMETRY_DATABASE_URL", "sqlite:///./data/telemetry.db"),
        admin_api_key=os.getenv("TELEMETRY_ADMIN_KEY", ""),
        max_batch_events=int(os.getenv("TELEMETRY_MAX_BATCH_EVENTS", "500")),
        max_batch_bytes=int(os.getenv("TELEMETRY_MAX_BATCH_BYTES", str(2 * 1024 * 1024))),
        max_decompressed_bytes=int(os.getenv("TELEMETRY_MAX_DECOMPRESSED_BYTES", str(8 * 1024 * 1024))),
        default_org_id=os.getenv("TELEMETRY_DEFAULT_ORG_ID", "org-default"),
        environment=os.getenv("TELEMETRY_ENV", "development"),
    )
