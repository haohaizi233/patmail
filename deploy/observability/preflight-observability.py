"""Read-only pilot preflight checker for PatMail Observability (Phase 11.1).

Strictly aligned with `patmail-telemetry-server/app/core/config.py::Settings`.
Checks without modifying data, registering devices, or printing secrets:
1. pre_start_config: TELEMETRY_* env vars, strict booleans, placeholder rejection,
   legacy var migration hints, IANA timezone, batch/byte limits.
2. internal_readiness: /healthz, /readyz, /api/v1/telemetry/config JSON contract.
3. external_reachability: HTTPS enforcement for non-loopback hosts and external reachability.
4. database_schema: migrations 001..012 tables, microsecond columns, required indexes,
   active catalog row, and active admin bootstrap status.
5. host_hygiene: local disk free space, system timezone, optional Windows Native Host.

Outputs PASS / WARN / FAIL / NOT_TESTED and an explicit verdict:
  READY | CONFIG_ONLY | UNINITIALIZED | NOT_READY
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import ssl
import sys
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

_TRUE_VALUES = frozenset({"1", "true", "yes", "on"})
_FALSE_VALUES = frozenset({"0", "false", "no", "off", ""})
_REQUIRED_TABLES = (
    "installations",
    "telemetry_policies",
    "telemetry_events",
    "workflow_runs_v2",
    "business_operation_states",
    "admin_users",
    "measurement_catalog_versions",
    "measurement_catalog_state",
    "measurement_catalog_history",
)
_REQUIRED_COLUMNS: dict[str, tuple[str, ...]] = {
    "telemetry_events": ("occurred_at_us", "timestamp_quality"),
    "workflow_runs_v2": ("started_at_us", "completed_at_us"),
    "business_operation_states": ("last_occurred_at_us",),
}
_REQUIRED_INDEXES = ("idx_events_org_cat_time", "idx_runs_v2_org_started_us")
_PLACEHOLDER_MARKERS = ("CHANGE_ME", "your-company.example", "example.internal", "REPLACE_ME")


def _is_loopback(host: str) -> bool:
    return host.lower() in {"localhost", "127.0.0.1", "::1"}


def _load_env_file(path: str) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path:
        return values
    p = Path(path)
    if not p.is_file():
        raise FileNotFoundError(f"env file not found: {path}")
    for raw_line in p.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip()
        if len(v) >= 2 and ((v[0] == '"' and v[-1] == '"') or (v[0] == "'" and v[-1] == "'")):
            v = v[1:-1]
        values[k] = v
    return values


def _parse_bool(env: dict[str, str], name: str, default: bool = False) -> tuple[bool | None, str | None]:
    if name not in env:
        return default, None
    norm = env[name].strip().lower()
    if norm in _TRUE_VALUES:
        return True, None
    if norm in _FALSE_VALUES:
        return False, None
    return None, f"Invalid boolean for {name}: {env[name]!r} (expected 1/0/true/false/yes/no/on/off)"


def _has_placeholder(val: str) -> bool:
    return any(marker in val for marker in _PLACEHOLDER_MARKERS)


def _check_pre_start_config(env: dict[str, str], profile: str, add: Any) -> None:
    phase = "pre_start_config"
    env_mode = env.get("TELEMETRY_ENV", "production" if profile == "pilot" else "development").strip().lower()
    if not env_mode:
        env_mode = "development"
    is_prod = env_mode == "production" or profile == "pilot"

    # Legacy variable migration hints (stale names ignored by server Settings).
    legacy_present = [k for k in ("ALLOW_DEV_HEADER_AUTH", "ALLOW_AUTO_ENROLL") if k in env and env[k].strip() != ""]
    if legacy_present:
        add(
            "legacy_env_names",
            "WARN",
            f"Legacy variable(s) ignored by server: {', '.join(legacy_present)}; migrate to TELEMETRY_* equivalents",
            phase,
        )

    dev_hdr, dev_err = _parse_bool(env, "TELEMETRY_ALLOW_DEV_HEADER_AUTH", False)
    pub_enroll, pub_err = _parse_bool(env, "TELEMETRY_ALLOW_PUBLIC_ENROLL", False)
    auto_enroll, auto_err = _parse_bool(env, "TELEMETRY_ALLOW_AUTO_ENROLL", False)
    for err in (dev_err, pub_err, auto_err):
        if err:
            add("security_bool_parse", "FAIL", err, phase)

    if is_prod and (dev_hdr or pub_enroll or auto_enroll):
        add(
            "security_config",
            "FAIL",
            "production/pilot MUST disable TELEMETRY_ALLOW_DEV_HEADER_AUTH, TELEMETRY_ALLOW_PUBLIC_ENROLL, and TELEMETRY_ALLOW_AUTO_ENROLL",
            phase,
        )
    elif dev_err or pub_err or auto_err:
        add("security_config", "FAIL", "Invalid boolean security switch", phase)
    else:
        add(
            "security_config",
            "PASS",
            f"env={env_mode}, devHeaderAuth={dev_hdr}, publicEnroll={pub_enroll}, autoEnroll={auto_enroll}",
            phase,
        )

    # Admin key strength & placeholder check.
    admin_key = env.get("TELEMETRY_ADMIN_KEY", "")
    if is_prod:
        if not admin_key or len(admin_key) < 16:
            add("admin_key", "FAIL", "TELEMETRY_ADMIN_KEY must be set (>= 16 chars) in production/pilot", phase)
        elif _has_placeholder(admin_key):
            add("admin_key", "FAIL", "TELEMETRY_ADMIN_KEY still contains a template placeholder value", phase)
        else:
            add("admin_key", "PASS", f"Configured (length={len(admin_key)})", phase)
    else:
        add("admin_key", "PASS" if admin_key else "WARN", "Configured" if admin_key else "Empty in non-production", phase)

    # Placeholder check on database password & FRP token if present.
    pg_pw = env.get("POSTGRES_PASSWORD", "")
    if is_prod and pg_pw and _has_placeholder(pg_pw):
        add("postgres_password", "FAIL", "POSTGRES_PASSWORD still contains a template placeholder value", phase)
    elif pg_pw:
        add("postgres_password", "PASS", "Configured (value redacted)", phase)

    frp_tok = env.get("FRP_AUTH_TOKEN", "")
    topology = env.get("PILOT_TOPOLOGY", "intranet-direct").strip().lower()
    if topology == "controlled-cross-net":
        if is_prod and (not frp_tok or _has_placeholder(frp_tok)):
            add("frp_token", "FAIL", "FRP_AUTH_TOKEN missing or placeholder for controlled-cross-net topology", phase)
        else:
            add("frp_token", "PASS", "Configured (value redacted)", phase)

    # Report timezone validation.
    report_tz = env.get("TELEMETRY_REPORT_TIMEZONE", "Asia/Shanghai").strip() or "Asia/Shanghai"
    try:
        ZoneInfo(report_tz)
        add("report_timezone", "PASS", f"Valid IANA timezone: {report_tz}", phase)
    except (ZoneInfoNotFoundError, ValueError, KeyError):
        add("report_timezone", "FAIL", f"Invalid IANA timezone: {report_tz!r}", phase)

    # Batch / byte limits sanity check.
    try:
        max_ev = int(env.get("TELEMETRY_MAX_BATCH_EVENTS", "500"))
        max_b = int(env.get("TELEMETRY_MAX_BATCH_BYTES", str(2 * 1024 * 1024)))
        max_dec = int(env.get("TELEMETRY_MAX_DECOMPRESSED_BYTES", str(8 * 1024 * 1024)))
        if max_ev < 1 or max_ev > 1000 or max_b < 1024 or max_dec < max_b:
            add("batch_limits", "FAIL", f"Invalid limits: events={max_ev}, bytes={max_b}, decompressed={max_dec}", phase)
        else:
            add("batch_limits", "PASS", f"events={max_ev}, bytes={max_b}, decompressed={max_dec}", phase)
    except ValueError as exc:
        add("batch_limits", "FAIL", f"Non-integer batch limit: {exc}", phase)


def _fetch_json(url: str, *, timeout: int = 5, ca_file: str = "") -> tuple[int, dict[str, Any]]:
    ctx = ssl.create_default_context(cafile=ca_file) if ca_file else None
    req = urllib.request.Request(url, method="GET")  # noqa: S310  # nosec B310
    with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:  # noqa: S310  # nosec B310
        body = json.loads(resp.read().decode("utf-8"))
        return int(resp.status), body if isinstance(body, dict) else {}


def _check_http_endpoints(
    base_url: str,
    *,
    phase: str,
    prefix: str,
    check_readyz: bool,
    ca_file: str,
    add: Any,
) -> None:
    root = base_url.rstrip("/")
    try:
        code, data = _fetch_json(root + "/healthz", ca_file=ca_file)
        ok = code == 200 and data.get("status") == "ok"
        add(f"{prefix}healthz", "PASS" if ok else "FAIL", f"HTTP {code} status={data.get('status')}", phase)
    except Exception as exc:
        add(f"{prefix}healthz", "FAIL", type(exc).__name__, phase)

    if check_readyz:
        try:
            code, data = _fetch_json(root + "/readyz", ca_file=ca_file)
            ok = code == 200 and data.get("status") == "ready"
            add(f"{prefix}readyz", "PASS" if ok else "FAIL", f"HTTP {code} status={data.get('status')}", phase)
        except Exception as exc:
            add(f"{prefix}readyz", "FAIL", type(exc).__name__, phase)

    try:
        code, cfg_data = _fetch_json(root + "/api/v1/telemetry/config", ca_file=ca_file)
        digest = str(cfg_data.get("catalogDigest") or "")
        ver = str(cfg_data.get("catalogVersion") or "")
        supports_q = bool(cfg_data.get("supportsCatalogQuarantine"))
        tz = str(cfg_data.get("reportTimezone") or "")
        ok = code == 200 and bool(ver) and bool(digest) and supports_q
        add(
            f"{prefix}catalog_config",
            "PASS" if ok else "FAIL",
            f"schema={cfg_data.get('catalogSchemaVersion')} version={ver} digest={digest[:12]} quarantine={supports_q} tz={tz or 'missing'}",
            phase,
        )
    except Exception as exc:
        add(f"{prefix}catalog_config", "FAIL", type(exc).__name__, phase)


def _check_database(db_url: str, add: Any) -> bool:
    phase = "database_schema"
    if not db_url:
        add("database", "NOT_TESTED", "No --database-url provided", phase)
        return False
    uninitialized = False
    try:
        if db_url.startswith(("postgresql://", "postgres://")):
            import psycopg2  # type: ignore[import-untyped]

            conn = psycopg2.connect(db_url, connect_timeout=5)
            try:
                with conn.cursor() as cur:
                    cur.execute("SELECT version()")
                    ver = str(cur.fetchone()[0]).split(",")[0]
                    add("database_connect", "PASS", f"Connected ({ver})", phase)
                    cur.execute("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()")
                    tables = {str(r[0]) for r in cur.fetchall()}
                    missing_tables = sorted(set(_REQUIRED_TABLES) - tables)
                    add(
                        "database_tables",
                        "PASS" if not missing_tables else "FAIL",
                        "All 001-012 tables present" if not missing_tables else f"Missing tables: {', '.join(missing_tables)}",
                        phase,
                    )
                    missing_cols: list[str] = []
                    for tbl, cols in _REQUIRED_COLUMNS.items():
                        if tbl not in tables:
                            continue
                        cur.execute(
                            "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = %s",
                            (tbl,),
                        )
                        present = {str(r[0]) for r in cur.fetchall()}
                        missing_cols.extend(f"{tbl}.{c}" for c in cols if c not in present)
                    add(
                        "database_columns_012",
                        "PASS" if not missing_cols else "FAIL",
                        "Microsecond columns present (011/012)" if not missing_cols else f"Missing columns: {', '.join(missing_cols)}",
                        phase,
                    )
                    cur.execute("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()")
                    indexes = {str(r[0]) for r in cur.fetchall()}
                    missing_idx = sorted(set(_REQUIRED_INDEXES) - indexes)
                    add(
                        "database_indexes",
                        "PASS" if not missing_idx else "FAIL",
                        "Required indexes present" if not missing_idx else f"Missing indexes: {', '.join(missing_idx)}",
                        phase,
                    )
                    if "measurement_catalog_state" in tables:
                        cur.execute("SELECT id, active_digest FROM measurement_catalog_state WHERE id = 'singleton'")
                        state_rows = cur.fetchall()
                        active_digest = str(state_rows[0][1] or "").strip() if len(state_rows) == 1 else ""
                        matched_version = False
                        if active_digest and "measurement_catalog_versions" in tables:
                            cur.execute(
                                "SELECT COUNT(*) FROM measurement_catalog_versions WHERE content_digest = %s AND is_active = 1",
                                (active_digest,),
                            )
                            matched_version = int(cur.fetchone()[0]) >= 1
                        ok_cat = len(state_rows) == 1 and bool(active_digest) and matched_version
                        detail_cat = (
                            f"Active catalog state singleton ok (digest={active_digest[:12]})"
                            if ok_cat
                            else (
                                "measurement_catalog_state singleton missing or empty active_digest"
                                if len(state_rows) != 1 or not active_digest
                                else f"active_digest={active_digest[:12]} not found as active in measurement_catalog_versions"
                            )
                        )
                        add("active_catalog_state", "PASS" if ok_cat else "FAIL", detail_cat, phase)
                    if "admin_users" in tables:
                        cur.execute("SELECT COUNT(*) FROM admin_users WHERE active = 1")
                        cnt = int(cur.fetchone()[0])
                        if cnt == 0:
                            uninitialized = True
                            add(
                                "admin_bootstrap",
                                "WARN",
                                "0 active admin users (run: python -m app.cli bootstrap-admin --username <name> --org-id <org> --password-stdin)",
                                phase,
                            )
                        else:
                            add("admin_bootstrap", "PASS", f"{cnt} active admin user(s) found", phase)
            finally:
                conn.close()
        elif db_url.startswith("sqlite:///"):
            raw = db_url.removeprefix("sqlite:///")
            if not Path(raw).is_file():
                add("database_connect", "FAIL", "SQLite file not found", phase)
                return False
            conn = sqlite3.connect(raw)
            try:
                tables = {str(r[0]) for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
                missing_tables = sorted(set(_REQUIRED_TABLES) - tables)
                add("database_connect", "PASS", "SQLite readable", phase)
                add(
                    "database_tables",
                    "PASS" if not missing_tables else "FAIL",
                    "All 001-012 tables present" if not missing_tables else f"Missing tables: {', '.join(missing_tables)}",
                    phase,
                )
                missing_cols = []
                for tbl, cols in _REQUIRED_COLUMNS.items():
                    if tbl not in tables:
                        continue
                    present = {str(r[1]) for r in conn.execute(f"PRAGMA table_info({tbl})").fetchall()}
                    missing_cols.extend(f"{tbl}.{c}" for c in cols if c not in present)
                add(
                    "database_columns_012",
                    "PASS" if not missing_cols else "FAIL",
                    "Microsecond columns present (011/012)" if not missing_cols else f"Missing columns: {', '.join(missing_cols)}",
                    phase,
                )
                indexes = {str(r[0]) for r in conn.execute("SELECT name FROM sqlite_master WHERE type='index'").fetchall()}
                missing_idx = sorted(set(_REQUIRED_INDEXES) - indexes)
                add(
                    "database_indexes",
                    "PASS" if not missing_idx else "FAIL",
                    "Required indexes present" if not missing_idx else f"Missing indexes: {', '.join(missing_idx)}",
                    phase,
                )
                if "measurement_catalog_state" in tables:
                    state_rows = conn.execute("SELECT id, active_digest FROM measurement_catalog_state WHERE id = 'singleton'").fetchall()
                    active_digest = str(state_rows[0][1] or "").strip() if len(state_rows) == 1 else ""
                    matched_version = False
                    if active_digest and "measurement_catalog_versions" in tables:
                        matched_version = (
                            int(
                                conn.execute(
                                    "SELECT COUNT(*) FROM measurement_catalog_versions WHERE content_digest = ? AND is_active = 1",
                                    (active_digest,),
                                ).fetchone()[0]
                            )
                            >= 1
                        )
                    ok_cat = len(state_rows) == 1 and bool(active_digest) and matched_version
                    detail_cat = (
                        f"Active catalog state singleton ok (digest={active_digest[:12]})"
                        if ok_cat
                        else (
                            "measurement_catalog_state singleton missing or empty active_digest"
                            if len(state_rows) != 1 or not active_digest
                            else f"active_digest={active_digest[:12]} not found as active in measurement_catalog_versions"
                        )
                    )
                    add("active_catalog_state", "PASS" if ok_cat else "FAIL", detail_cat, phase)
                if "admin_users" in tables:
                    cnt = int(conn.execute("SELECT COUNT(*) FROM admin_users WHERE active = 1").fetchone()[0])
                    if cnt == 0:
                        uninitialized = True
                        add(
                            "admin_bootstrap",
                            "WARN",
                            "0 active admin users (run: python -m app.cli bootstrap-admin --username <name> --org-id <org> --password-stdin)",
                            phase,
                        )
                    else:
                        add("admin_bootstrap", "PASS", f"{cnt} active admin user(s) found", phase)
            finally:
                conn.close()
        else:
            add("database_connect", "FAIL", "Unsupported database URL scheme", phase)
    except Exception as exc:
        add("database_connect", "FAIL", type(exc).__name__, phase)
    return uninitialized


def _check_native_host(add: Any) -> None:
    phase = "host_hygiene"
    if sys.platform != "win32":
        add("windows_native_host", "NOT_TESTED", f"Non-Windows platform ({sys.platform}); optional for IndexedDB mode", phase)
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
                "Native Messaging manifest registered and present"
                if exists
                else "Registry key exists but manifest file missing (optional)",
                phase,
            )
    except OSError:
        add("windows_native_host", "WARN", "Native Messaging host not registered (optional for IndexedDB mode)", phase)


def run_preflight(
    *,
    profile: str = "pilot",
    env: dict[str, str] | None = None,
    server_url: str = "",
    internal_url: str = "",
    database_url: str = "",
    data_dir: str = ".",
    check_native_host: bool = False,
    ca_file: str = "",
) -> dict[str, Any]:
    checks: list[dict[str, Any]] = []

    def add(name: str, status: str, detail: str, phase: str) -> None:
        checks.append({"check": name, "phase": phase, "status": status, "detail": detail})

    effective_env = dict(os.environ) if env is None else dict(env)

    # 1. Pre-start configuration
    _check_pre_start_config(effective_env, profile, add)

    # 2. Internal readiness
    if not internal_url:
        add("internal_readiness", "NOT_TESTED", "No --internal-url provided", "internal_readiness")
    else:
        _check_http_endpoints(internal_url, phase="internal_readiness", prefix="internal_", check_readyz=True, ca_file=ca_file, add=add)

    # 3. External reachability & transport security
    if not server_url:
        add("server_url", "NOT_TESTED", "No --server-url provided", "external_reachability")
    else:
        parsed = urllib.parse.urlparse(server_url.rstrip("/"))
        host = parsed.hostname or ""
        if parsed.scheme == "https":
            add("transport_security", "PASS", f"HTTPS configured for {host}", "external_reachability")
        elif parsed.scheme == "http" and _is_loopback(host):
            add(
                "transport_security",
                "WARN" if profile == "lab" else "FAIL",
                f"Loopback HTTP ({host}) — allowed only for lab/local dev",
                "external_reachability",
            )
        else:
            add(
                "transport_security",
                "FAIL",
                f"Non-loopback plaintext HTTP rejected for extension ({host})",
                "external_reachability",
            )
        if parsed.scheme in {"http", "https"}:
            _check_http_endpoints(
                server_url,
                phase="external_reachability",
                prefix="external_",
                check_readyz=False,
                ca_file=ca_file,
                add=add,
            )

    # 4. Read-only database schema inspection
    uninitialized = _check_database(database_url, add)

    # 5. Host hygiene
    tz_offset = datetime.now().astimezone().utcoffset()
    add("system_timezone", "PASS", f"local UTC offset={tz_offset}", "host_hygiene")
    try:
        usage = shutil.disk_usage(data_dir)
        free_gb = round(usage.free / (1024**3), 2)
        add("disk_space", "PASS" if free_gb >= 1.0 else "WARN", f"{free_gb} GiB free", "host_hygiene")
    except OSError as exc:
        add("disk_space", "WARN", type(exc).__name__, "host_hygiene")
    if check_native_host:
        _check_native_host(add)

    has_fail = any(c["status"] == "FAIL" for c in checks)
    config_fail = any(c["status"] == "FAIL" and c["phase"] == "pre_start_config" for c in checks)
    required_not_tested = [
        c["check"]
        for c in checks
        if c["status"] == "NOT_TESTED" and c["phase"] in {"internal_readiness", "external_reachability", "database_schema"}
    ]
    if has_fail:
        verdict = "NOT_READY"
    elif uninitialized:
        verdict = "UNINITIALIZED"
    elif required_not_tested:
        verdict = "CONFIG_ONLY"
    else:
        verdict = "READY"

    return {
        "schemaVersion": 1,
        "profile": profile,
        "preDeployConfigOk": not config_fail,
        "verdict": verdict,
        "ok": verdict == "READY",
        "requiredNotTested": required_not_tested,
        "checks": checks,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only PatMail Observability preflight checker (Phase 11.1)")
    parser.add_argument("--profile", choices=("lab", "pilot"), default="pilot")
    parser.add_argument("--env-file", default="", help="Optional .env file to validate without printing secrets")
    parser.add_argument("--server-url", default="", help="External telemetry server base URL")
    parser.add_argument("--internal-url", default="", help="Internal loopback/container URL for /readyz check")
    parser.add_argument("--database-url", default="", help="Optional database URL (credentials never printed)")
    parser.add_argument("--ca-file", default="", help="Optional CA bundle path for test HTTPS verification")
    parser.add_argument("--data-dir", default=".", help="Directory to check free disk space")
    parser.add_argument("--check-native-host", action="store_true", help="Inspect Windows Native Messaging host registry")
    parser.add_argument("--json", action="store_true", help="Output JSON report")
    args = parser.parse_args()

    try:
        file_env = _load_env_file(args.env_file) if args.env_file else {}
    except FileNotFoundError as exc:
        report = {
            "schemaVersion": 1,
            "profile": args.profile,
            "verdict": "NOT_READY",
            "ok": False,
            "checks": [{"check": "env_file", "phase": "pre_start_config", "status": "FAIL", "detail": str(exc)}],
        }
        print(json.dumps(report, indent=2) if args.json else f"[FAIL] env_file: {exc}")
        return 1

    merged_env = dict(os.environ)
    merged_env.update(file_env)

    report = run_preflight(
        profile=args.profile,
        env=merged_env,
        server_url=args.server_url,
        internal_url=args.internal_url,
        database_url=args.database_url,
        data_dir=args.data_dir,
        check_native_host=args.check_native_host,
        ca_file=args.ca_file,
    )
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        for c in report["checks"]:
            print(f"[{c['status']}] ({c['phase']}) {c['check']}: {c['detail']}")
        print(f"Verdict: {report['verdict']}")
    return 0 if report["verdict"] in {"READY", "UNINITIALIZED"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
