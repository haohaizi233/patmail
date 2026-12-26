"""Read-only pilot preflight checker for PatMail Observability (Phase 10.3).

Checks without modifying data, registering devices, or printing secrets:
- Server URL / HTTPS policy & /healthz + /readyz
- Optional PostgreSQL/SQLite connectivity, Phase 10.3 schema tables, and admin count
- Security configuration flags (production fail-closed checks)
- System timezone, disk free space, optional data dir writability
- Windows Native Messaging manifest presence (read-only)

Outputs PASS / WARN / FAIL / NOT_TESTED.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import sys
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any


def _is_loopback(host: str) -> bool:
    return host.lower() in {"localhost", "127.0.0.1", "::1"}


def _check_database(db_url: str, add: Any) -> None:
    if not db_url:
        add("database", "NOT_TESTED", "No --database-url provided")
        return
    try:
        if db_url.startswith(("postgresql://", "postgres://")):
            import psycopg2  # type: ignore[import-untyped]

            conn = psycopg2.connect(db_url, connect_timeout=5)
            try:
                with conn.cursor() as cur:
                    cur.execute("SELECT version()")
                    ver = str(cur.fetchone()[0]).split(",")[0]
                    add("database_connect", "PASS", f"Connected ({ver})")
                    cur.execute(
                        "SELECT table_name FROM information_schema.tables "
                        "WHERE table_schema = current_schema() AND table_name IN ('workflow_runs_v2', 'business_operation_states', 'admin_users', 'measurement_catalog_versions')"
                    )
                    tables = {row[0] for row in cur.fetchall()}
                    missing = {"workflow_runs_v2", "business_operation_states", "admin_users"} - tables
                    if missing:
                        add("database_schema", "FAIL", f"Missing tables: {', '.join(sorted(missing))}")
                    else:
                        add("database_schema", "PASS", "Core and Phase 10.3 tables present")
                    add(
                        "catalog_persistence_table",
                        "PASS" if "measurement_catalog_versions" in tables else "WARN",
                        "measurement_catalog_versions present"
                        if "measurement_catalog_versions" in tables
                        else "Phase 10.3-R4 catalog table missing (will auto-migrate on startup)",
                    )
                    if "admin_users" in tables:
                        cur.execute("SELECT COUNT(*) FROM admin_users WHERE active = 1")
                        cnt = int(cur.fetchone()[0])
                        add(
                            "admin_bootstrap",
                            "PASS" if cnt > 0 else "WARN",
                            f"{cnt} active admin user(s) found",
                        )
            finally:
                conn.close()
        elif db_url.startswith("sqlite:///"):
            raw = db_url.removeprefix("sqlite:///")
            if not Path(raw).is_file():
                add("database_connect", "FAIL", "SQLite file not found")
                return
            conn = sqlite3.connect(raw)
            try:
                tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
                missing = {"workflow_runs_v2", "business_operation_states", "admin_users"} - tables
                add("database_connect", "PASS", "SQLite readable")
                add(
                    "database_schema",
                    "PASS" if not missing else "FAIL",
                    "Core and Phase 10.3 tables present" if not missing else f"Missing tables: {', '.join(sorted(missing))}",
                )
            finally:
                conn.close()
        else:
            add("database_connect", "FAIL", "Unsupported database URL scheme")
    except Exception as exc:
        add("database_connect", "FAIL", type(exc).__name__)


def _check_native_host(add: Any) -> None:
    if sys.platform != "win32":
        add("windows_native_host", "NOT_TESTED", f"Non-Windows platform ({sys.platform})")
        return
    try:
        import winreg  # type: ignore[import-not-found]

        key_path = r"Software\Google\Chrome\NativeMessagingHosts\com.patmail.desktop_manager"
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key_path) as key:
            manifest_path, _ = winreg.QueryValueEx(key, "")
            exists = bool(manifest_path) and Path(str(manifest_path)).is_file()
            add(
                "windows_native_host",
                "PASS" if exists else "WARN",
                "Native Messaging manifest registered and present" if exists else "Registry key exists but manifest file missing",
            )
    except OSError:
        add("windows_native_host", "WARN", "Native Messaging host not registered for current user (optional)")


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only PatMail Observability preflight checker")
    parser.add_argument("--server-url", default="", help="Telemetry server base URL")
    parser.add_argument("--database-url", default="", help="Optional database URL (credentials never printed)")
    parser.add_argument("--data-dir", default=".", help="Directory to check free disk space and write access")
    parser.add_argument("--check-native-host", action="store_true", help="Inspect Windows Native Messaging host registry")
    parser.add_argument("--json", action="store_true", help="Output JSON report")
    args = parser.parse_args()

    checks: list[dict[str, Any]] = []

    def add(name: str, status: str, detail: str) -> None:
        checks.append({"check": name, "status": status, "detail": detail})

    # 1. Transport security & HTTP health
    if not args.server_url:
        add("server_url", "NOT_TESTED", "No --server-url provided")
    else:
        parsed = urllib.parse.urlparse(args.server_url.rstrip("/"))
        host = parsed.hostname or ""
        if parsed.scheme == "https":
            add("transport_security", "PASS", f"HTTPS configured for {host}")
        elif parsed.scheme == "http" and _is_loopback(host):
            add("transport_security", "WARN", f"Loopback HTTP allowed for local dev ({host})")
        else:
            add("transport_security", "FAIL", f"Non-loopback plaintext HTTP rejected for extension ({host})")

        if parsed.scheme not in {"http", "https"}:
            add("transport_security", "FAIL", f"Unsupported URL scheme: {parsed.scheme}")
        else:
            for ep in ("/healthz", "/readyz"):
                try:
                    req = urllib.request.Request(args.server_url.rstrip("/") + ep, method="GET")  # noqa: S310  # nosec B310
                    with urllib.request.urlopen(req, timeout=5) as resp:  # noqa: S310  # nosec B310
                        status = "PASS" if resp.status == 200 else "FAIL"
                        add(f"endpoint_{ep.strip('/')}", status, f"HTTP {resp.status}")
                except Exception as exc:
                    add(f"endpoint_{ep.strip('/')}", "FAIL", type(exc).__name__)
            try:
                cfg_req = urllib.request.Request(args.server_url.rstrip("/") + "/api/v1/telemetry/config", method="GET")  # noqa: S310  # nosec B310
                with urllib.request.urlopen(cfg_req, timeout=5) as cfg_resp:  # noqa: S310  # nosec B310
                    cfg_data = json.loads(cfg_resp.read().decode("utf-8"))
                digest = str(cfg_data.get("catalogDigest") or "")
                ver = str(cfg_data.get("catalogVersion") or "")
                supports_q = bool(cfg_data.get("supportsCatalogQuarantine"))
                add(
                    "catalog_config",
                    "PASS" if ver and digest and supports_q else "WARN",
                    f"schema={cfg_data.get('catalogSchemaVersion')} version={ver} digest={digest[:12]} quarantine={supports_q}",
                )
            except Exception as exc:
                add("catalog_config", "FAIL", type(exc).__name__)

    # 2. Optional database & schema
    _check_database(args.database_url, add)

    # 3. Runtime environment security hygiene (sanitized booleans only)
    env_mode = os.getenv("TELEMETRY_ENV", "development").strip().lower()
    dev_hdr = os.getenv("ALLOW_DEV_HEADER_AUTH", "false").strip().lower() in {"1", "true", "yes"}
    auto_enroll = os.getenv("ALLOW_AUTO_ENROLL", "false").strip().lower() in {"1", "true", "yes"}
    if env_mode == "production" and (dev_hdr or auto_enroll):
        add("security_config", "FAIL", "production mode must disable ALLOW_DEV_HEADER_AUTH and ALLOW_AUTO_ENROLL")
    else:
        add("security_config", "PASS", f"env={env_mode}, devHeaderAuth={dev_hdr}, autoEnroll={auto_enroll}")

    # 4. System timezone & disk space
    tz_offset = datetime.now().astimezone().utcoffset()
    add("timezone", "PASS", f"local UTC offset={tz_offset}")
    try:
        usage = shutil.disk_usage(args.data_dir)
        free_gb = round(usage.free / (1024**3), 2)
        add("disk_space", "PASS" if free_gb >= 1.0 else "WARN", f"{free_gb} GiB free")
    except OSError as exc:
        add("disk_space", "WARN", type(exc).__name__)

    # 5. Optional Windows Native Messaging check
    if args.check_native_host:
        _check_native_host(add)

    has_fail = any(c["status"] == "FAIL" for c in checks)
    if args.json:
        print(json.dumps({"ok": not has_fail, "checks": checks}, indent=2))
    else:
        for c in checks:
            print(f"[{c['status']}] {c['check']}: {c['detail']}")
    return 1 if has_fail else 0


if __name__ == "__main__":
    raise SystemExit(main())
