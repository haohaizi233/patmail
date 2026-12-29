"""Unified Phase 11.1 pilot operations CLI for PatMail Observability.

Pure Python stdlib + Docker Compose CLI wrapper compatible with Linux & Windows PowerShell.
NEVER prints secrets, tokens, or raw DSNs. NEVER deletes data volumes on `stop`.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

DEPLOY_DIR = Path(__file__).resolve().parent
REPO_ROOT = DEPLOY_DIR.parents[1]
COMPOSE_FILE = DEPLOY_DIR / "docker-compose.yml"
NGINX_TEMPLATE = DEPLOY_DIR / "nginx.conf.template"
DEFAULT_EVIDENCE_DIR = REPO_ROOT / "artifacts" / "observability" / "phase11-1"

_SAFE_CONFIG_KEYS = (
    "POSTGRES_DB",
    "POSTGRES_USER",
    "TELEMETRY_ENV",
    "TELEMETRY_REPORT_TIMEZONE",
    "TELEMETRY_DEFAULT_ORG_ID",
    "TELEMETRY_SESSION_TTL_HOURS",
    "TELEMETRY_MAX_BATCH_EVENTS",
    "TELEMETRY_MAX_BATCH_BYTES",
    "TELEMETRY_MAX_DECOMPRESSED_BYTES",
    "TELEMETRY_ALLOW_DEV_HEADER_AUTH",
    "TELEMETRY_ALLOW_PUBLIC_ENROLL",
    "TELEMETRY_ALLOW_AUTO_ENROLL",
    "TELEMETRY_BIND_HOST",
    "TELEMETRY_BIND_PORT",
    "PILOT_TOPOLOGY",
    "PILOT_PUBLIC_BASE_URL",
    "PILOT_UPSTREAM_HOST",
    "PILOT_UPSTREAM_PORT",
    "FRP_SERVER_ADDR",
    "FRP_SERVER_PORT",
    "FRP_REMOTE_PORT",
)


def _now_utc() -> datetime:
    return datetime.now(UTC)


def _now_iso() -> str:
    return _now_utc().isoformat().replace("+00:00", "Z")


def _git_sha() -> str:
    try:
        res = subprocess.run(["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, capture_output=True, text=True, timeout=5, check=False)  # noqa: S607
        return res.stdout.strip() if res.returncode == 0 else "unknown"
    except Exception:
        return "unknown"


def _load_env_file(path: str) -> dict[str, str]:
    vals: dict[str, str] = {}
    p = Path(path)
    if not p.is_file():
        return vals
    for raw in p.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k, v = k.strip(), v.strip()
        if len(v) >= 2 and ((v[0] == '"' and v[-1] == '"') or (v[0] == "'" and v[-1] == "'")):
            v = v[1:-1]
        vals[k] = v
    return vals


def _compose_base(profile: str, env_file: str, project_name: str = "") -> list[str]:
    proj = project_name.strip() if project_name else f"patmail-obs-{profile}"
    cmd = ["docker", "compose", "-f", str(COMPOSE_FILE), "-p", proj]
    if env_file:
        cmd.extend(["--env-file", str(Path(env_file).resolve())])
    return cmd


def _run(cmd: list[str], *, timeout: int = 120, input_text: str | None = None, check: bool = False) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=REPO_ROOT, input=input_text, capture_output=True, text=True, timeout=timeout, check=check)  # noqa: S603


def _fetch_json(url: str, *, method: str = "GET", body: dict[str, Any] | None = None, token: str = "", timeout: int = 10) -> dict[str, Any]:
    headers: dict[str, str] = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)  # noqa: S310  # nosec B310
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310  # nosec B310
        return json.loads(resp.read().decode("utf-8"))


def render_nginx_config(
    *,
    topology: str,
    server_name: str,
    upstream: str,
    listen_port: int = 443,
    ssl_cert: str = "/etc/nginx/ssl/fullchain.pem",
    ssl_key: str = "/etc/nginx/ssl/privkey.pem",
    admin_cidrs: list[str] | None = None,
) -> str:
    if topology not in {"intranet-direct", "controlled-cross-net"}:
        raise ValueError(f"Unsupported topology: {topology}")
    cidrs = admin_cidrs or ["10.0.0.0/8", "192.168.0.0/16", "127.0.0.1/32"]
    allow_lines = "\n".join(f"        allow {c};" for c in cidrs)
    tpl = NGINX_TEMPLATE.read_text(encoding="utf-8")
    return (
        tpl.replace("{{LISTEN_PORT}}", str(int(listen_port)))
        .replace("{{SERVER_NAME}}", server_name)
        .replace("{{SSL_CERT_PATH}}", ssl_cert)
        .replace("{{SSL_KEY_PATH}}", ssl_key)
        .replace("{{UPSTREAM}}", upstream)
        .replace("{{ADMIN_ALLOW_DIRECTIVES}}", allow_lines)
    )


def _default_base_url(env_vals: dict[str, str]) -> str:
    host = env_vals.get("TELEMETRY_BIND_HOST", "127.0.0.1") or "127.0.0.1"
    port = env_vals.get("TELEMETRY_BIND_PORT", "8790") or "8790"
    return f"http://{host}:{port}"


def cmd_render_nginx(args: argparse.Namespace) -> int:
    cidrs = [c.strip() for c in args.admin_cidr if c.strip()] or None
    rendered = render_nginx_config(
        topology=args.topology,
        server_name=args.server_name,
        upstream=args.upstream,
        listen_port=getattr(args, "listen_port", 443),
        ssl_cert=args.ssl_cert,
        ssl_key=args.ssl_key,
        admin_cidrs=cidrs,
    )
    if args.out:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(rendered, encoding="utf-8")
        print(f"Rendered nginx config ({args.topology}) -> {out}")
    else:
        print(rendered)
    return 0


def cmd_plan(args: argparse.Namespace) -> int:
    env_vals = _load_env_file(args.env_file) if args.env_file else {}
    cfg_check = _run([*_compose_base(args.profile, args.env_file), "config", "--quiet"], timeout=30)
    safe_summary = {k: env_vals.get(k, os.getenv(k, "<default>")) for k in _SAFE_CONFIG_KEYS}
    plan = {
        "schemaVersion": 1,
        "profile": args.profile,
        "projectName": f"patmail-obs-{args.profile}",
        "composeFile": str(COMPOSE_FILE.relative_to(REPO_ROOT)),
        "composeValid": cfg_check.returncode == 0,
        "safeConfig": safe_summary,
        "secretsDisplayed": False,
        "nextCommands": [
            f"python deploy/observability/pilot.py doctor --profile {args.profile}"
            + (f" --env-file {args.env_file}" if args.env_file else ""),
            f"python deploy/observability/pilot.py up --profile {args.profile}" + (f" --env-file {args.env_file}" if args.env_file else ""),
        ],
    }
    print(json.dumps(plan, indent=2, ensure_ascii=False))
    return 0 if cfg_check.returncode == 0 else 1


def cmd_doctor(args: argparse.Namespace) -> int:
    env_vals = _load_env_file(args.env_file) if args.env_file else {}
    base_url = _default_base_url(env_vals)
    pre_cmd = [sys.executable, str(DEPLOY_DIR / "preflight-observability.py"), "--profile", args.profile]
    if args.env_file:
        pre_cmd.extend(["--env-file", args.env_file])
    if args.internal_url or args.probe_live:
        pre_cmd.extend(["--internal-url", args.internal_url or base_url])
    if args.server_url:
        pre_cmd.extend(["--server-url", args.server_url])
    if args.database_url:
        pre_cmd.extend(["--database-url", args.database_url])
    if args.check_native_host:
        pre_cmd.append("--check-native-host")
    if args.json:
        pre_cmd.append("--json")
    res = _run(pre_cmd, timeout=30)
    if res.stdout:
        print(res.stdout, end="")
    if res.stderr:
        print(res.stderr, end="", file=sys.stderr)
    return res.returncode


def cmd_up(args: argparse.Namespace) -> int:
    cmd = [*_compose_base(args.profile, args.env_file), "up", "-d"]
    if args.build:
        cmd.append("--build")
    res = _run(cmd, timeout=600)
    if res.returncode != 0:
        print(res.stderr or res.stdout, file=sys.stderr)
        return res.returncode
    env_vals = _load_env_file(args.env_file) if args.env_file else {}
    base_url = _default_base_url(env_vals)
    deadline = time.time() + args.wait_seconds
    while time.time() < deadline:
        try:
            r = _fetch_json(base_url + "/readyz", timeout=3)
            if r.get("status") == "ready":
                print(json.dumps({"ok": True, "profile": args.profile, "ready": True, "url": base_url}))
                return 0
        except Exception:
            time.sleep(2)
    print(json.dumps({"ok": False, "profile": args.profile, "ready": False, "error": "readyz_timeout"}), file=sys.stderr)
    return 1


def cmd_status(args: argparse.Namespace) -> int:
    env_vals = _load_env_file(args.env_file) if args.env_file else {}
    base_url = _default_base_url(env_vals)
    ps = _run([*_compose_base(args.profile, args.env_file), "ps", "--format", "json"], timeout=20)
    health: dict[str, Any] = {"ok": False}
    ready: dict[str, Any] = {"ok": False}
    cfg: dict[str, Any] = {}
    try:
        health = _fetch_json(base_url + "/healthz", timeout=5)
    except Exception as exc:
        health = {"ok": False, "error": type(exc).__name__}
    try:
        ready = _fetch_json(base_url + "/readyz", timeout=5)
    except Exception as exc:
        ready = {"ok": False, "error": type(exc).__name__}
    try:
        raw_cfg = _fetch_json(base_url + "/api/v1/telemetry/config", timeout=5)
        cfg = {
            "catalogSchemaVersion": raw_cfg.get("catalogSchemaVersion"),
            "catalogVersion": raw_cfg.get("catalogVersion"),
            "catalogDigest": str(raw_cfg.get("catalogDigest") or "")[:12],
            "reportTimezone": raw_cfg.get("reportTimezone"),
            "supportsCatalogQuarantine": raw_cfg.get("supportsCatalogQuarantine"),
        }
    except Exception as exc:
        cfg = {"error": type(exc).__name__}
    payload = {
        "schemaVersion": 1,
        "profile": args.profile,
        "projectName": f"patmail-obs-{args.profile}",
        "composePsOk": ps.returncode == 0,
        "healthz": health,
        "readyz": ready,
        "config": cfg,
        "checkedAt": _now_iso(),
    }
    print(json.dumps(payload, indent=2, ensure_ascii=False))
    return 0 if ready.get("status") == "ready" else 1


def cmd_smoke(args: argparse.Namespace) -> int:
    if args.profile != "lab" and not args.allow_synthetic_org:
        print("Refusing smoke write against non-lab profile without --allow-synthetic-org", file=sys.stderr)
        return 2
    env_vals = _load_env_file(args.env_file) if args.env_file else {}
    base_url = _default_base_url(env_vals)
    org_id = args.org_id
    username = args.admin_user
    pw = args.admin_password or os.getenv("PILOT_SMOKE_ADMIN_PASSWORD", "")
    if not pw:
        print("Provide --admin-password or PILOT_SMOKE_ADMIN_PASSWORD for isolated lab smoke", file=sys.stderr)
        return 2
    cbase = _compose_base(args.profile, args.env_file)
    boot = _run(
        [
            *cbase,
            "exec",
            "-T",
            "telemetry-server",
            "python",
            "-m",
            "app.cli",
            "bootstrap-admin",
            "--username",
            username,
            "--org-id",
            org_id,
            "--password-stdin",
        ],
        input_text=pw + "\n",
        timeout=30,
    )
    if boot.returncode != 0 and "already exists" not in (boot.stdout + boot.stderr).lower():
        print(boot.stderr or boot.stdout, file=sys.stderr)
        return 1
    login = _fetch_json(base_url + "/api/v1/auth/login", method="POST", body={"username": username, "password": pw})
    tok = str(login["token"])
    enr = _fetch_json(base_url + "/api/v1/enrollment-tokens", method="POST", body={"departmentId": "dept-lab"}, token=tok)
    inst_id = f"inst-lab-smoke-{int(time.time())}"
    inst = _fetch_json(
        base_url + "/api/v1/installations/enroll",
        method="POST",
        body={"installationId": inst_id, "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.0.0"},
    )
    now_s = _now_iso()
    batch = {
        "protocolVersion": 1,
        "batchId": f"batch-lab-{int(time.time())}",
        "installationId": inst_id,
        "firstSequence": 1,
        "lastSequence": 2,
        "events": [
            {
                "schemaVersion": 1,
                "eventId": f"ev-{inst_id}-1",
                "installationId": inst_id,
                "sequence": 1,
                "occurredAt": now_s,
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "runId": f"run-{inst_id}"},
                "trace": {"traceId": f"trc-{inst_id}"},
                "outcome": {"status": "started"},
            },
            {
                "schemaVersion": 1,
                "eventId": f"ev-{inst_id}-2",
                "installationId": inst_id,
                "sequence": 2,
                "occurredAt": now_s,
                "eventType": "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "runId": f"run-{inst_id}"},
                "trace": {"traceId": f"trc-{inst_id}"},
                "outcome": {"status": "success", "durationMs": 1000},
            },
        ],
    }
    ingest = _fetch_json(base_url + "/api/v1/telemetry/events/batch", method="POST", body=batch, token=str(inst["token"]))
    rec = _fetch_json(base_url + "/api/v1/reconciliation", token=tok)
    evidence = {
        "schemaVersion": 1,
        "gitSha": _git_sha(),
        "environment": "lab",
        "profile": args.profile,
        "checkedAt": _now_iso(),
        "acceptedCount": len(ingest.get("acceptedEventIds") or []),
        "reconciliationConsistent": bool(rec.get("consistent")),
        "passed": len(ingest.get("acceptedEventIds") or []) == 2 and bool(rec.get("consistent")),
    }
    DEFAULT_EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    (DEFAULT_EVIDENCE_DIR / "pilot-smoke.json").write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(evidence, indent=2))
    return 0 if evidence["passed"] else 1


def _compare_restore_baseline(
    source_baseline: dict[str, Any] | None,
    restored_summary: dict[str, Any] | None,
) -> tuple[bool, list[str]]:
    """Compare source backup baseline against restored DB summary (counts + identity digests)."""
    reasons: list[str] = []
    if not isinstance(source_baseline, dict) or not source_baseline:
        return False, ["MISSING_SOURCE_BASELINE"]
    if not isinstance(restored_summary, dict) or not restored_summary:
        return False, ["MISSING_RESTORED_SUMMARY"]
    required_keys = (
        "eventCount",
        "runCount",
        "operationCount",
        "runIdsDigest",
        "operationIdsDigest",
        "activeCatalogDigest",
        "activeCatalogRevision",
        "policyCount",
        "adminCount",
        "installationCount",
    )
    for key in required_keys:
        if key not in source_baseline:
            reasons.append(f"SOURCE_MISSING_FIELD:{key}")
        elif key not in restored_summary:
            reasons.append(f"RESTORED_MISSING_FIELD:{key}")
        elif source_baseline[key] != restored_summary[key]:
            reasons.append(f"MISMATCH:{key}")
    return len(reasons) == 0, reasons


def _pg_baseline_sql() -> str:
    return (
        "SELECT json_build_object("
        "'eventCount', (SELECT COUNT(*) FROM telemetry_events),"
        "'runCount', (SELECT COUNT(*) FROM workflow_runs_v2),"
        "'operationCount', (SELECT COUNT(*) FROM business_operation_states),"
        "'runIdsDigest', COALESCE((SELECT md5(string_agg(organization_id || ':' || installation_id || ':' || run_id, ',' ORDER BY organization_id, installation_id, run_id)) FROM workflow_runs_v2), 'empty'),"
        "'operationIdsDigest', COALESCE((SELECT md5(string_agg(organization_id || ':' || installation_id || ':' || workflow_id || ':' || run_id || ':' || operation_id, ',' ORDER BY organization_id, installation_id, workflow_id, run_id, operation_id)) FROM business_operation_states), 'empty'),"
        "'activeCatalogDigest', COALESCE((SELECT active_digest FROM measurement_catalog_state WHERE id = 'singleton'), ''),"
        "'activeCatalogRevision', COALESCE((SELECT revision FROM measurement_catalog_state WHERE id = 'singleton'), 0),"
        "'policyCount', (SELECT COUNT(*) FROM telemetry_policies),"
        "'adminCount', (SELECT COUNT(*) FROM admin_users WHERE active = 1),"
        "'installationCount', (SELECT COUNT(*) FROM installations)"
        ")::text"
    )


def _read_pg_baseline(cbase: list[str], pg_user: str, db_name: str) -> dict[str, Any] | None:
    res = _run([*cbase, "exec", "-T", "postgres", "psql", "-U", pg_user, "-d", db_name, "-tAc", _pg_baseline_sql()], timeout=30)
    if res.returncode != 0 or not res.stdout.strip():
        return None
    try:
        parsed = json.loads(res.stdout.strip())
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _is_valid_baseline(baseline: dict[str, Any] | None) -> tuple[bool, list[str]]:
    if not isinstance(baseline, dict) or not baseline:
        return False, ["MISSING_SOURCE_BASELINE"]
    required_keys = (
        "eventCount",
        "runCount",
        "operationCount",
        "runIdsDigest",
        "operationIdsDigest",
        "activeCatalogDigest",
        "activeCatalogRevision",
        "policyCount",
        "adminCount",
        "installationCount",
    )
    missing = [f"SOURCE_MISSING_FIELD:{k}" for k in required_keys if k not in baseline]
    return len(missing) == 0, missing


def _export_snapshot_and_baseline(
    cbase: list[str], pg_user: str, pg_db: str
) -> tuple[subprocess.Popen[str] | None, str | None, dict[str, Any] | None]:
    """Open a REPEATABLE READ READ ONLY psql session, export an MVCC snapshot, and read baseline inside the same snapshot."""
    baseline_sql = _pg_baseline_sql().removeprefix("SELECT ").rstrip(";")
    sql_script = (
        "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;\n"
        "SELECT 'SNAP:' || pg_export_snapshot();\n"
        f"SELECT 'BASE:' || ({baseline_sql});\n"
    )
    proc = subprocess.Popen(  # noqa: S603
        [*cbase, "exec", "-T", "postgres", "psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", pg_user, "-d", pg_db, "-tA"],
        cwd=REPO_ROOT,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if proc.stdin is None or proc.stdout is None:
        return None, None, None
    proc.stdin.write(sql_script)
    proc.stdin.flush()
    snap_id: str | None = None
    baseline: dict[str, Any] | None = None
    for _ in range(10):
        line = proc.stdout.readline()
        if not line:
            break
        text = line.strip()
        if text.startswith("SNAP:"):
            snap_id = text.removeprefix("SNAP:").strip()
        elif text.startswith("BASE:"):
            with contextlib.suppress(json.JSONDecodeError):
                parsed = json.loads(text.removeprefix("BASE:").strip())
                if isinstance(parsed, dict):
                    baseline = parsed
        if snap_id and baseline is not None:
            break
    if not snap_id or baseline is None:
        stderr_snippet = ""
        with contextlib.suppress(Exception):
            proc.stdin.write("ROLLBACK;\n")
            proc.stdin.close()
            proc.terminate()
            _, err_out = proc.communicate(timeout=5)
            stderr_snippet = (err_out or "").strip()[:300]
        if stderr_snippet:
            print(f"SNAPSHOT_EXPORT_ERROR: {stderr_snippet}", file=sys.stderr)
        return None, None, None
    return proc, snap_id, baseline


def _close_snapshot_session(proc: subprocess.Popen[str] | None) -> None:
    if proc is None:
        return
    with contextlib.suppress(Exception):
        if proc.stdin and not proc.stdin.closed:
            proc.stdin.write("COMMIT;\n")
            proc.stdin.close()
        proc.wait(timeout=10)


def cmd_backup(args: argparse.Namespace) -> int:
    env_vals = _load_env_file(args.env_file) if args.env_file else {}
    pg_user = env_vals.get("POSTGRES_USER", "patmail")
    pg_db = env_vals.get("POSTGRES_DB", "patmail_telemetry")
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    backup_id = f"{args.profile}-{_now_utc().strftime('%Y%m%dT%H%M%SZ')}"
    dump_path = out_dir / f"{backup_id}.dump"
    meta_path = out_dir / f"{backup_id}.meta.json"
    cbase = _compose_base(args.profile, args.env_file, getattr(args, "project_name", ""))
    snap_proc: subprocess.Popen[str] | None = None
    snapshot_mode = "mvcc_exported_snapshot"
    try:
        # Try MVCC exported snapshot first; fall back to injected/mocked _read_pg_baseline only when explicitly overridden.
        if _read_pg_baseline is not _DEFAULT_READ_PG_BASELINE:
            source_baseline = _read_pg_baseline(cbase, pg_user, pg_db)
            snap_id = None
            snapshot_mode = "standalone_baseline"
        else:
            snap_proc, snap_id, source_baseline = _export_snapshot_and_baseline(cbase, pg_user, pg_db)
        baseline_ok, baseline_errs = _is_valid_baseline(source_baseline)
        if not baseline_ok:
            print(f"BACKUP_BASELINE_UNAVAILABLE: {','.join(baseline_errs)}", file=sys.stderr)
            return 1
        t0 = time.monotonic()
        dump_cmd = [*cbase, "exec", "-T", "postgres", "pg_dump", "-Fc", "-U", pg_user, "-d", pg_db]
        if snap_id:
            dump_cmd.extend(["--snapshot", snap_id])
        with dump_path.open("wb") as fh:
            proc = subprocess.run(  # noqa: S603
                dump_cmd,
                cwd=REPO_ROOT,
                stdout=fh,
                stderr=subprocess.PIPE,
                timeout=300,
                check=False,
            )
    finally:
        _close_snapshot_session(snap_proc)
    if proc.returncode != 0:
        dump_path.unlink(missing_ok=True)
        print(proc.stderr.decode("utf-8", "ignore"), file=sys.stderr)
        return 1
    duration_ms = round((time.monotonic() - t0) * 1000)
    sha256 = hashlib.sha256(dump_path.read_bytes()).hexdigest()
    meta = {
        "schemaVersion": 3,
        "backupId": backup_id,
        "gitSha": _git_sha(),
        "profile": args.profile,
        "databaseName": pg_db,
        "snapshotMode": snapshot_mode,
        "createdAt": _now_iso(),
        "sizeBytes": dump_path.stat().st_size,
        "sha256": sha256,
        "durationMs": duration_ms,
        "dumpFile": dump_path.name,
        "sourceBaseline": source_baseline,
    }
    meta_path.write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    with contextlib.suppress(OSError):
        dump_path.chmod(0o600)
        meta_path.chmod(0o600)
    print(json.dumps(meta, indent=2))
    return 0


_DEFAULT_READ_PG_BASELINE = _read_pg_baseline


def cmd_restore_check(args: argparse.Namespace) -> int:
    env_vals = _load_env_file(args.env_file) if args.env_file else {}
    pg_user = env_vals.get("POSTGRES_USER", "patmail")
    source_db = env_vals.get("POSTGRES_DB", "patmail_telemetry")
    bdir = Path(args.backup_dir).resolve()
    dump_path = bdir / f"{args.backup_id}.dump"
    meta_path = bdir / f"{args.backup_id}.meta.json"
    if not dump_path.is_file() or not meta_path.is_file():
        print(f"Backup or metadata not found for {args.backup_id}", file=sys.stderr)
        return 2
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    actual_sha = hashlib.sha256(dump_path.read_bytes()).hexdigest()
    if actual_sha != meta.get("sha256"):
        print("BACKUP_CHECKSUM_MISMATCH: refusing restore", file=sys.stderr)
        return 2
    source_baseline = meta.get("sourceBaseline")
    if not isinstance(source_baseline, dict) or not source_baseline:
        print("MISSING_SOURCE_BASELINE: backup metadata lacks sourceBaseline snapshot", file=sys.stderr)
        return 2
    temp_db = args.target_db or f"patmail_restore_check_{int(time.time())}"
    if temp_db == source_db:
        print("REFUSE_OVERWRITE_SOURCE_DB: target_db must differ from source DB", file=sys.stderr)
        return 2

    cbase = _compose_base(args.profile, args.env_file, getattr(args, "project_name", ""))
    t0 = time.monotonic()
    created = False
    try:
        cr = _run([*cbase, "exec", "-T", "postgres", "createdb", "-U", pg_user, temp_db], timeout=30)
        if cr.returncode != 0:
            print(f"REFUSE_NON_EMPTY_OR_EXISTING_TARGET_DB: {cr.stderr.strip()}", file=sys.stderr)
            return 2
        created = True
        with dump_path.open("rb") as fh:
            rr = subprocess.run(  # noqa: S603
                [*cbase, "exec", "-T", "postgres", "pg_restore", "--no-owner", "--no-privileges", "-U", pg_user, "-d", temp_db],
                cwd=REPO_ROOT,
                stdin=fh,
                capture_output=True,
                timeout=300,
                check=False,
            )
        if rr.returncode != 0:
            print(rr.stderr.decode("utf-8", "ignore"), file=sys.stderr)
            return 1
        restored_summary = _read_pg_baseline(cbase, pg_user, temp_db)
        matched, diff_reasons = _compare_restore_baseline(source_baseline, restored_summary)
        report = {
            "schemaVersion": 2,
            "gitSha": _git_sha(),
            "environment": args.profile,
            "backupId": args.backup_id,
            "tempDb": temp_db,
            "checksumVerified": True,
            "emptyTargetVerified": True,
            "restoreDurationMs": round((time.monotonic() - t0) * 1000),
            "sourceBaseline": source_baseline,
            "restoredSummary": restored_summary,
            "baselineMatched": matched,
            "diffReasons": diff_reasons,
            "passed": matched,
            "checkedAt": _now_iso(),
        }
        DEFAULT_EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
        (DEFAULT_EVIDENCE_DIR / "restore-check.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(report, indent=2))
        return 0 if report["passed"] else 1
    finally:
        if created:
            _run([*cbase, "exec", "-T", "postgres", "dropdb", "--if-exists", "-U", pg_user, temp_db], timeout=30)


def cmd_collect_evidence(args: argparse.Namespace) -> int:
    env_vals = _load_env_file(args.env_file) if args.env_file else {}
    base_url = args.server_url or _default_base_url(env_vals)
    token = args.token or os.getenv("PILOT_READ_TOKEN", "")
    if not token:
        print("Provide --token or PILOT_READ_TOKEN to collect sanitized evidence", file=sys.stderr)
        return 2
    qs = f"?from={args.date}&to={args.date}" if args.date else ""
    ov = _fetch_json(f"{base_url}/api/v1/metrics/overview{qs}", token=token)
    rec = _fetch_json(f"{base_url}/api/v1/reconciliation{qs}", token=token)
    insts = _fetch_json(f"{base_url}/api/v1/installations", token=token)
    items = insts.get("items") or []
    report = {
        "schemaVersion": 1,
        "gitSha": _git_sha(),
        "environment": args.profile,
        "reportDate": args.date or "all",
        "reportTimezone": ov.get("reportTimezone", "Asia/Shanghai"),
        "checkedAt": _now_iso(),
        "accessScope": {
            "totalRegisteredInstallations": len(items),
            "syncedInstallations": ov.get("syncedInstallations", 0),
            "unsyncedInstallations": ov.get("unsyncedInstallations", 0),
            "note": "Installation count is NOT employee headcount.",
        },
        "dataQuality": {
            "lastDataSyncedAt": ov.get("lastDataSyncedAt"),
            "catalogSnapshotConsistent": ov.get("catalogSnapshotConsistent"),
            "unclassifiedEventCount": ov.get("unclassifiedEventCount", 0),
            "incompleteContractEventCount": ov.get("incompleteContractEventCount", 0),
            "unavailableContractEventCount": ov.get("unavailableContractEventCount", 0),
            "reconciliationConsistent": bool(rec.get("consistent")),
            "projectionDriftCount": int(rec.get("projectionDriftCount") or 0),
        },
        "businessVolume": {
            "totalRuns": ov.get("totalRuns", 0),
            "verifiedItems": ov.get("verifiedItems", 0),
            "pendingItems": ov.get("pendingItems", 0),
            "volumeByUnit": ov.get("volumeByUnit") or [],
        },
    }
    out = Path(args.out) if args.out else DEFAULT_EVIDENCE_DIR / "pilot-daily-report.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0


def _parse_iso_utc(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return None
    return dt.astimezone(UTC)


def _shanghai_window_bounds(
    target_date: str,
    window_start: str = "12:00",
    window_end: str = "14:00",
    timezone: str = "Asia/Shanghai",
) -> tuple[datetime, datetime]:
    tz = ZoneInfo(timezone)
    start_dt = datetime.fromisoformat(f"{target_date}T{window_start}:00").replace(tzinfo=tz).astimezone(UTC)
    end_dt = datetime.fromisoformat(f"{target_date}T{window_end}:00").replace(tzinfo=tz).astimezone(UTC)
    if end_dt <= start_dt:
        raise ValueError(f"CROSS_MIDNIGHT_OR_EMPTY_WINDOW_UNSUPPORTED: [{window_start}, {window_end})")
    return start_dt, end_dt


_PHASE_RANK = {"pre": 0, "window": 1, "post": 2}
_SHANGHAI_TZ = ZoneInfo("Asia/Shanghai")
_COVERAGE_KEYS = (
    "reported_in_window",
    "scheduled_empty_checked",
    "historical_only",
    "never_reported",
    "stale",
    "delayed",
    "offline",
    "sync_failed",
    "disappeared_mid_window",
    "revoked",
    "device_drift",
    "missing_terminal",
    "critical_rejection",
    "post_window_backfill",
    "manual_only",
    "catchup_only",
    "retry_origin_unknown",
    "trigger_evidence_missing",
    "policy_version_mismatch",
    "receipt_session_mismatch",
    "receipt_evidence_invalid",
    "server_received_only",
    "queue_backlog_remaining",
    "queue_state_unknown",
    "no_business",
    "unobservable",
)


def _resolve_state_window_bounds(state: dict[str, Any]) -> tuple[datetime, datetime]:
    target_date = str(state.get("targetDate") or "")
    tz = str(state.get("timezone") or "Asia/Shanghai")
    ws = str(state.get("windowStart") or "").strip()
    we = str(state.get("windowEnd") or "").strip()
    if (not ws or not we) and isinstance(state.get("window"), str) and "-" in state["window"]:
        parts = state["window"].split("-", 1)
        ws = ws or parts[0].strip()
        we = we or parts[1].strip()
    return _shanghai_window_bounds(target_date, ws or "12:00", we or "14:00", tz)


def _is_observed_in_phase(
    obs_dt: datetime,
    target_date: str,
    phase: str,
    win_start: datetime,
    win_end: datetime,
    timezone: str = "Asia/Shanghai",
) -> bool:
    obs_local_date = obs_dt.astimezone(ZoneInfo(timezone)).date().isoformat()
    if obs_local_date != target_date:
        return False
    if phase == "pre":
        return obs_dt < win_start
    if phase == "window":
        return win_start <= obs_dt < win_end
    if phase == "post":
        return obs_dt >= win_end
    return False


def _classify_device_coverage(
    installations: list[dict[str, Any]],
    samples: list[dict[str, Any]],
    *,
    target_date: str = "",
    has_api_error: bool = False,
    expected_devices: list[str] | None = None,
    excluded_devices: set[str] | None = None,
    per_device_metrics: dict[str, dict[str, Any]] | None = None,
    total_verified_items: int | None = None,
    strict_expected_only: bool = False,
    window_start: str = "12:00",
    window_end: str = "14:00",
    timezone: str = "Asia/Shanghai",
) -> dict[str, Any]:
    """Classify every expected/observed device using strict fail-closed post-ACK evidence."""
    statuses: dict[str, str] = {}
    excluded = excluded_devices or set()
    latest_map: dict[str, dict[str, Any]] = {}
    for item in installations:
        inst_id = str(item.get("installation_id") or "")
        if inst_id:
            latest_map[inst_id] = item
    if strict_expected_only and expected_devices is not None:
        target_ids = sorted(set(expected_devices) - excluded)
    else:
        target_ids = sorted(({*(expected_devices or []), *latest_map.keys()}) - excluded)

    win_start: datetime | None = None
    win_end: datetime | None = None
    if target_date:
        with contextlib.suppress(ValueError):
            win_start, win_end = _shanghai_window_bounds(target_date, window_start, window_end, timezone)

    sample_in_window: set[str] = set()
    for sample in samples:
        if sample.get("observationMode") == "live" and not sample.get("orderViolation"):
            for dev_id in sample.get("inWindowInstallations") or []:
                sample_in_window.add(str(dev_id))

    for inst_id in target_ids:
        if has_api_error:
            statuses[inst_id] = "unobservable"
            continue
        item = latest_map.get(inst_id)
        if item is None:
            statuses[inst_id] = "disappeared_mid_window"
            continue
        if int(item.get("credential_revoked") or 0) != 0:
            statuses[inst_id] = "revoked"
            continue
        health_status = str(item.get("healthStatus") or "").lower()
        if health_status == "sync_failed" or bool(item.get("last_sync_error")):
            statuses[inst_id] = "sync_failed"
            continue
        raw_received = item.get("last_received_at")
        raw_sync = item.get("last_sync_at")
        dt_received = _parse_iso_utc(raw_received)
        dt_sync = _parse_iso_utc(raw_sync)
        if (raw_received and dt_received is None) or (raw_sync and dt_sync is None):
            statuses[inst_id] = "unobservable"
            continue
        latest_dt = max((d for d in (dt_received, dt_sync) if d is not None), default=None)
        if latest_dt is None:
            statuses[inst_id] = "never_reported"
            continue
        in_win = inst_id in sample_in_window or (win_start is not None and win_end is not None and win_start <= latest_dt < win_end)
        dev_m = (per_device_metrics or {}).get(inst_id)
        if in_win or (win_start is not None and win_end is not None and latest_dt >= win_start):
            if dev_m is None or dev_m.get("scopeVerified") is False:
                statuses[inst_id] = "unobservable"
                continue
            trig_status = str(dev_m.get("triggerEvidenceStatus") or "")
            post_ack_verified = dev_m.get("postAckReceiptVerified") is True
            post_ack_state = str(dev_m.get("postAckQueueState") or dev_m.get("queueState") or "unknown")
            post_ack_pending = dev_m.get("postAckPendingCount")
            post_ack_in_flight = dev_m.get("postAckInFlightCount")
            post_ack_cohort_target = dev_m.get("postAckCohortTargetCount")
            post_ack_cohort_acked = dev_m.get("postAckCohortAckedCount")
            post_ack_cohort_drained = dev_m.get("postAckCohortDrained")
            post_ack_perm_rej = int(dev_m.get("postAckPermanentRejections") or 0)
            post_ack_root_trig = str(dev_m.get("postAckRootTrigger") or "").strip().lower()
            post_ack_result = str(dev_m.get("postAckResult") or "").strip().lower()
            receipt_reason = str(dev_m.get("receiptVerificationReason") or "").strip().lower()
            batch_cons = bool(dev_m.get("batchConservationConsistent", True))
            if not bool(dev_m.get("consistent", True)) or int(dev_m.get("driftCount") or 0) > 0 or not batch_cons:
                statuses[inst_id] = "device_drift"
            elif int(dev_m.get("missingTerminalRuns") or 0) > 0:
                statuses[inst_id] = "missing_terminal"
            elif int(dev_m.get("criticalRejectedEvents") or 0) > 0 or post_ack_perm_rej > 0:
                statuses[inst_id] = "critical_rejection"
            elif dev_m.get("manualOnly") or trig_status == "manual_only":
                statuses[inst_id] = "manual_only"
            elif trig_status == "catchup_only":
                statuses[inst_id] = "catchup_only"
            elif trig_status == "retry_origin_unknown":
                statuses[inst_id] = "retry_origin_unknown"
            elif trig_status == "no_batches" and bool(dev_m.get("scheduledEmptyVerified")):
                statuses[inst_id] = "scheduled_empty_checked"
            elif trig_status in ("trigger_missing", "no_batches", "") or not bool(dev_m.get("hasScheduledSync")):
                statuses[inst_id] = "trigger_evidence_missing" if in_win else "post_window_backfill"
            elif dev_m.get("policyVersionMismatch") or receipt_reason == "policy_version_mismatch":
                statuses[inst_id] = "policy_version_mismatch"
            elif dev_m.get("sessionReceiptMismatch") or receipt_reason == "receipt_session_mismatch":
                statuses[inst_id] = "receipt_session_mismatch"
            elif receipt_reason == "receipt_permanent_rejections":
                statuses[inst_id] = "critical_rejection"
            elif receipt_reason == "queue_backlog_remaining":
                statuses[inst_id] = "queue_backlog_remaining"
            elif receipt_reason == "receipt_result_failed":
                statuses[inst_id] = "sync_failed"
            elif receipt_reason == "post_ack_receipt_missing":
                statuses[inst_id] = "server_received_only" if dev_m.get("serverReceived") else "queue_state_unknown"
            elif receipt_reason and receipt_reason != "verified":
                statuses[inst_id] = "receipt_evidence_invalid"
            elif not post_ack_verified:
                statuses[inst_id] = "server_received_only" if dev_m.get("serverReceived") else "queue_state_unknown"
            elif post_ack_result and post_ack_result != "synced":
                statuses[inst_id] = "sync_failed" if post_ack_result == "failed" else "receipt_evidence_invalid"
            elif (
                post_ack_cohort_target is None
                or post_ack_cohort_acked is None
                or int(post_ack_cohort_target) < 1
                or int(post_ack_cohort_acked) != int(post_ack_cohort_target)
            ):
                statuses[inst_id] = "receipt_evidence_invalid"
            elif post_ack_root_trig and post_ack_root_trig not in ("scheduled", "alarm", "auto"):
                if post_ack_root_trig == "manual":
                    statuses[inst_id] = "manual_only"
                elif post_ack_root_trig == "catchup":
                    statuses[inst_id] = "catchup_only"
                else:
                    statuses[inst_id] = "receipt_session_mismatch"
            elif (
                post_ack_state == "backlog_remaining"
                or post_ack_cohort_drained is False
                or (post_ack_in_flight is not None and int(post_ack_in_flight) > 0)
                or (post_ack_state == "cohort_drained" and post_ack_cohort_drained is not True)
                or (post_ack_state != "cohort_drained" and post_ack_pending is not None and int(post_ack_pending) > 0)
            ):
                statuses[inst_id] = "queue_backlog_remaining"
            elif post_ack_state not in ("drained", "cohort_drained"):
                statuses[inst_id] = "queue_state_unknown"
            elif in_win:
                if int(dev_m.get("runCount") or 0) == 0 and int(dev_m.get("verifiedCount") or 0) == 0:
                    statuses[inst_id] = "no_business"
                else:
                    statuses[inst_id] = "reported_in_window"
            else:
                statuses[inst_id] = "post_window_backfill"
        elif health_status in {"stale", "delayed", "offline"}:
            statuses[inst_id] = health_status
        else:
            statuses[inst_id] = "historical_only"

    summary = {k: sum(1 for v in statuses.values() if v == k) for k in _COVERAGE_KEYS}
    return {"byDevice": statuses, "summary": summary}


def _evaluate_observe_verdict(state: dict[str, Any]) -> tuple[str, list[str]]:
    anomalies: list[str] = []
    if state.get("environment") != "pilot":
        anomalies.append("NON_PILOT_ENVIRONMENT")
    samples = state.get("samples") or []
    if any(s.get("apiError") or s.get("healthzError") or s.get("readyzError") for s in samples):
        anomalies.append("SAMPLE_ERROR_DETECTED")
    if any(s.get("orderViolation") for s in samples):
        anomalies.append("PHASE_ORDER_VIOLATION")
    if any(s.get("observationMode") == "retrospective" for s in samples):
        anomalies.append("RETROSPECTIVE_OR_OUT_OF_PHASE_SAMPLES")

    live_phases = set(state.get("livePhasesSeen") or [])
    missing_phases = sorted({"pre", "window", "post"} - live_phases)
    if missing_phases:
        anomalies.append(f"MISSING_CLEAN_PHASES:{','.join(missing_phases)}")

    plan = state.get("samplingPlan") or {}
    min_win_samples = int(plan.get("minWindowSamples") or 2)
    min_win_span_sec = int(plan.get("minWindowSpanSec") or 1800)
    max_win_gap_sec = int(plan.get("maxWindowGapSec") or 3600)
    win_ts = sorted(
        dt
        for s in samples
        if s.get("phase") == "window"
        and s.get("observationMode") == "live"
        and not s.get("orderViolation")
        and not (s.get("apiError") or s.get("healthzError") or s.get("readyzError"))
        and (dt := _parse_iso_utc(s.get("observedAt"))) is not None
    )
    if len(win_ts) < min_win_samples:
        anomalies.append(f"INSUFFICIENT_WINDOW_SAMPLES:{len(win_ts)}/{min_win_samples}")
    else:
        span_sec = (win_ts[-1] - win_ts[0]).total_seconds()
        if span_sec < min_win_span_sec:
            anomalies.append(f"INSUFFICIENT_WINDOW_SPAN_SEC:{int(span_sec)}/{min_win_span_sec}")
        win_start, win_end = _resolve_state_window_bounds(state)
        points = [win_start, *win_ts, win_end]
        max_gap = max((points[i + 1] - points[i]).total_seconds() for i in range(len(points) - 1))
        if max_gap > max_win_gap_sec:
            anomalies.append(f"WINDOW_SAMPLE_GAP_EXCEEDED:{int(max_gap)}/{max_win_gap_sec}")

    api_samples = [s for s in samples if "reconciliationConsistent" in s]
    if not api_samples:
        anomalies.append("NO_API_SAMPLES")
    elif any(not bool(s.get("reconciliationConsistent")) or int(s.get("projectionDriftCount") or 0) > 0 for s in api_samples):
        anomalies.append("RECONCILIATION_DRIFT_OR_INCONSISTENT")

    cov_summary = (state.get("deviceCoverage") or {}).get("summary") or {}
    blocking_keys = (
        "never_reported",
        "historical_only",
        "stale",
        "delayed",
        "offline",
        "sync_failed",
        "disappeared_mid_window",
        "revoked",
        "device_drift",
        "missing_terminal",
        "critical_rejection",
        "post_window_backfill",
        "manual_only",
        "catchup_only",
        "retry_origin_unknown",
        "trigger_evidence_missing",
        "policy_version_mismatch",
        "receipt_session_mismatch",
        "receipt_evidence_invalid",
        "server_received_only",
        "queue_backlog_remaining",
        "queue_state_unknown",
        "unobservable",
    )
    anomalies.extend(
        f"DEVICES_{bad_key.upper()}:{cov_summary[bad_key]}" for bad_key in blocking_keys if int(cov_summary.get(bad_key) or 0) > 0
    )
    if int(cov_summary.get("reported_in_window") or 0) < 1:
        if int(cov_summary.get("scheduled_empty_checked") or 0) > 0:
            anomalies.append("NO_BUSINESS_UPLOAD_IN_WINDOW")
        else:
            anomalies.append("NO_DEVICE_REPORTED_IN_WINDOW")

    if not anomalies:
        return "FIELD_OBSERVED_OK", []
    hard_prefixes = (
        "SAMPLE_ERROR",
        "PHASE_ORDER_VIOLATION",
        "RECONCILIATION_",
        "DEVICES_UNOBSERVABLE",
        "DEVICES_SYNC_FAILED",
        "DEVICES_DISAPPEARED_MID_WINDOW",
        "DEVICES_DEVICE_DRIFT",
        "DEVICES_MISSING_TERMINAL",
        "DEVICES_CRITICAL_REJECTION",
    )
    if any(a.startswith(hard_prefixes) for a in anomalies):
        return "FIELD_ANOMALY", anomalies
    return "PENDING_FIELD", anomalies


def cmd_observe_window(args: argparse.Namespace) -> int:
    """Read-only field window observer with strict clock/order/gap/device/SHA validation (schemaVersion 4)."""
    pilot_id = str(getattr(args, "pilot_id", "") or f"{args.profile}-default")
    target_alias = str(getattr(args, "target_alias", "") or (args.server_url or "unbound"))
    phase = str(getattr(args, "phase", "") or "window")
    token = str(getattr(args, "token", "") or os.getenv("PILOT_READ_TOKEN", ""))
    duration_sec = max(0, int(getattr(args, "duration_sec", 0) or 0))
    interval_sec = max(1, int(getattr(args, "interval_sec", 60) or 60))
    req_expected = [str(x).strip() for x in (getattr(args, "expected_device", None) or []) if str(x).strip()]
    req_excluded = [str(x).strip() for x in (getattr(args, "exclude_device", None) or []) if str(x).strip()]
    exclude_reason = str(getattr(args, "exclude_reason", "") or "").strip()
    if req_excluded and not exclude_reason:
        print("EXCLUDE_REASON_REQUIRED: --exclude-device requires a non-empty --exclude-reason", file=sys.stderr)
        return 2
    min_win_samples = max(2, int(getattr(args, "min_window_samples", 2) or 2))
    min_win_span_sec = max(0, int(getattr(args, "min_window_span_sec", 1800) or 1800))
    max_win_gap_sec = max(1, int(getattr(args, "max_window_gap_sec", 3600) or 3600))
    require_field_ok = bool(getattr(args, "require_field_ok", False))

    out = Path(args.out) if args.out else DEFAULT_EVIDENCE_DIR / f"window-observe-{args.date}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    current_sha = _git_sha()
    binding = {
        "pilotId": pilot_id,
        "environment": args.profile,
        "targetDate": args.date,
        "targetAlias": target_alias,
    }
    if out.is_file():
        state = json.loads(out.read_text(encoding="utf-8"))
        if int(state.get("schemaVersion") or 0) < 4 or any(k not in state for k in (*binding.keys(), "gitSha")):
            print("CHECKPOINT_MIGRATION_REQUIRED: existing checkpoint lacks v4 binding fields", file=sys.stderr)
            return 2
        if state.get("gitSha") != current_sha:
            print(
                f"CHECKPOINT_CODE_VERSION_CHANGED: existing={state.get('gitSha')!r} current={current_sha!r}",
                file=sys.stderr,
            )
            return 2
        for k, expected in binding.items():
            if state.get(k) != expected:
                print(
                    f"CHECKPOINT_MISMATCH: field={k} existing={state.get(k)!r} requested={expected!r}",
                    file=sys.stderr,
                )
                return 2
        state.setdefault("samples", [])
        state.setdefault("livePhasesSeen", [])
        state.setdefault("expectedDevices", [])
        state.setdefault("explicitTargetList", False)
        state.setdefault("untrackedOrgInstallations", [])
        state.setdefault("excludedDevices", {})
        state.setdefault("deviceTimeline", {})
        state.setdefault(
            "samplingPlan", {"minWindowSamples": min_win_samples, "minWindowSpanSec": min_win_span_sec, "maxWindowGapSec": max_win_gap_sec}
        )
    else:
        state = {
            "schemaVersion": 4,
            "gitSha": current_sha,
            **binding,
            "timezone": "Asia/Shanghai",
            "window": "12:00-14:00",
            "samplingPlan": {
                "minWindowSamples": min_win_samples,
                "minWindowSpanSec": min_win_span_sec,
                "maxWindowGapSec": max_win_gap_sec,
            },
            "expectedDevices": [],
            "explicitTargetList": False,
            "untrackedOrgInstallations": [],
            "excludedDevices": {},
            "deviceTimeline": {},
            "status": "PENDING_FIELD",
            "anomalies": [],
            "livePhasesSeen": [],
            "samples": [],
            "deviceCoverage": {"byDevice": {}, "summary": dict.fromkeys(_COVERAGE_KEYS, 0)},
            "updatedAt": _now_iso(),
        }

    if req_expected:
        state["explicitTargetList"] = True
    explicit_target_list = bool(state.get("explicitTargetList"))
    for dev_id in req_excluded:
        state["excludedDevices"][dev_id] = exclude_reason
    excluded_set = set(state["excludedDevices"].keys())
    expected_set = (set(state["expectedDevices"]) | set(req_expected)) - excluded_set
    state["expectedDevices"] = sorted(expected_set)

    eff_win_start = str(getattr(args, "window_start", "") or "").strip()
    eff_win_end = str(getattr(args, "window_end", "") or "").strip()
    eff_tz = str(getattr(args, "timezone", "") or "").strip()
    active_policy_rev: int | None = None
    config_fetch_failed = False
    if args.server_url and (not eff_win_start or not eff_win_end or not eff_tz):
        try:
            live_cfg = _fetch_json(f"{args.server_url.rstrip('/')}/api/v1/telemetry/config", token=token, timeout=5)
            eff_win_start = eff_win_start or str(live_cfg.get("windowStart") or "")
            eff_win_end = eff_win_end or str(live_cfg.get("windowEnd") or "")
            eff_tz = eff_tz or str(live_cfg.get("timezone") or "")
            if live_cfg.get("policyRevision") is not None:
                active_policy_rev = int(live_cfg["policyRevision"])
        except Exception:
            config_fetch_failed = True
    eff_win_start = eff_win_start or "12:00"
    eff_win_end = eff_win_end or "14:00"
    eff_tz = eff_tz or "Asia/Shanghai"
    win_start, win_end = _shanghai_window_bounds(args.date, eff_win_start, eff_win_end, eff_tz)
    win_duration_sec = int((win_end - win_start).total_seconds())
    if win_duration_sec < min_win_span_sec:
        print(
            f"WINDOW_TOO_SHORT_FOR_SAMPLING_PLAN: window={win_duration_sec}s < minWindowSpanSec={min_win_span_sec}s. "
            f"Use --min-window-span-sec {max(0, win_duration_sec // 2)} or wider window bounds.",
            file=sys.stderr,
        )
        return 2
    state["window"] = f"{eff_win_start}-{eff_win_end}"
    state["windowStart"] = eff_win_start
    state["windowEnd"] = eff_win_end
    state["timezone"] = eff_tz
    if config_fetch_failed:
        state["configFetchFailed"] = True
    if active_policy_rev is not None:
        state["activePolicyRevision"] = active_policy_rev
    deadline = time.monotonic() + duration_sec
    last_installations: list[dict[str, Any]] = []
    last_per_device: dict[str, dict[str, Any]] = {}
    last_verified_items: int | None = None
    any_api_error = False

    while True:
        obs_dt = _now_utc()
        obs_iso = obs_dt.isoformat().replace("+00:00", "Z")
        in_phase = _is_observed_in_phase(obs_dt, args.date, phase, win_start, win_end, timezone=eff_tz)
        prev_samples = state["samples"]
        order_violation = False
        if prev_samples:
            prev_dt = _parse_iso_utc(prev_samples[-1].get("observedAt"))
            max_rank = max((_PHASE_RANK.get(str(s.get("phase")), -1) for s in prev_samples), default=-1)
            if (prev_dt is not None and obs_dt < prev_dt) or _PHASE_RANK.get(phase, -1) < max_rank:
                order_violation = True
        sample: dict[str, Any] = {
            "observedAt": obs_iso,
            "observedAtShanghai": obs_dt.astimezone(_SHANGHAI_TZ).isoformat(),
            "phase": phase,
            "inPhaseTime": in_phase,
            "observationMode": "live" if in_phase else "retrospective",
            "orderViolation": order_violation,
        }
        sample_ok = True
        if args.server_url:
            base = args.server_url.rstrip("/")
            try:
                sample["healthz"] = _fetch_json(f"{base}/healthz", timeout=5).get("status")
            except Exception as exc:
                sample["healthzError"] = type(exc).__name__
                sample_ok = False
            try:
                sample["readyz"] = _fetch_json(f"{base}/readyz", timeout=5).get("status")
            except Exception as exc:
                sample["readyzError"] = type(exc).__name__
                sample_ok = False
            if token:
                try:
                    qs = f"?from={args.date}&to={args.date}"
                    insts = _fetch_json(f"{base}/api/v1/installations", token=token, timeout=10)
                    ov = _fetch_json(f"{base}/api/v1/metrics/overview{qs}", token=token, timeout=10)
                    rec = _fetch_json(f"{base}/api/v1/reconciliation{qs}", token=token, timeout=10)
                    items = insts.get("items") or []
                    last_installations = items
                    untracked_ids: list[str] = []
                    for i in items:
                        iid = str(i.get("installation_id") or "")
                        if not iid or iid in excluded_set:
                            continue
                        if explicit_target_list:
                            if iid not in expected_set:
                                untracked_ids.append(iid)
                        else:
                            expected_set.add(iid)
                    state["expectedDevices"] = sorted(expected_set)
                    state["untrackedOrgInstallations"] = sorted(set(untracked_ids))
                    in_window_ids: list[str] = []
                    per_device_metrics: dict[str, dict[str, Any]] = {}
                    for i in items:
                        iid = str(i.get("installation_id") or "")
                        if not iid or iid in excluded_set:
                            continue
                        if explicit_target_list and iid not in expected_set:
                            continue
                        dt_r = _parse_iso_utc(i.get("last_received_at"))
                        dt_s = _parse_iso_utc(i.get("last_sync_at"))
                        latest_dt = max((d for d in (dt_r, dt_s) if d is not None), default=None)
                        if latest_dt is not None and win_start <= latest_dt < win_end:
                            in_window_ids.append(iid)
                        dev_qs = urllib.parse.urlencode(
                            {
                                "from": args.date,
                                "to": args.date,
                                "installationId": iid,
                                "windowFrom": win_start.isoformat().replace("+00:00", "Z"),
                                "windowTo": win_end.isoformat().replace("+00:00", "Z"),
                            }
                        )
                        dev_rec = _fetch_json(f"{base}/api/v1/reconciliation?{dev_qs}", token=token, timeout=10)
                        eff = dev_rec.get("effectiveFilter")
                        scope_verified = isinstance(eff, dict) and eff.get("installationId") == iid
                        if not scope_verified:
                            per_device_metrics[iid] = {
                                "runCount": 0,
                                "verifiedCount": 0,
                                "consistent": False,
                                "driftCount": 0,
                                "criticalRejectedEvents": 0,
                                "scopeVerified": False,
                                "healthStatus": str(i.get("healthStatus") or "unknown"),
                                "lastSyncError": i.get("last_sync_error") or "SCOPE_UNVERIFIED",
                            }
                        else:
                            rej_breakdown = dev_rec.get("rejectionBreakdown") or []
                            perm_rej = sum(int(x.get("count") or 0) for x in rej_breakdown if isinstance(x, dict) and x.get("permanent"))
                            unattr_rej = int(dev_rec.get("unattributedHistoricalRejections") or 0)
                            critical_rej = perm_rej + unattr_rej
                            wse = dev_rec.get("windowSyncEvidence") if isinstance(dev_rec.get("windowSyncEvidence"), dict) else {}
                            window_scoped = bool(wse.get("windowScoped", False)) if wse else False
                            raw_inst_trig = str(i.get("last_sync_trigger") or i.get("last_sync_source") or "").strip().lower()
                            trig_status = str(wse.get("triggerEvidenceStatus") or "")
                            if not trig_status:
                                trig_status = "trigger_missing" if int(dev_rec.get("receivedBatchEvents") or 0) > 0 else "no_batches"
                            manual_only = bool(wse.get("manualOnly")) or trig_status == "manual_only"
                            has_sched = bool(wse.get("hasScheduledSync")) and trig_status == "scheduled_verified" and window_scoped
                            if wse and not window_scoped:
                                trig_status = "trigger_missing"
                                has_sched = False
                            pre_send_q = wse.get("preSendQueueRemaining")
                            if pre_send_q is None and "latestQueueRemaining" in wse:
                                pre_send_q = wse.get("latestQueueRemaining")
                            post_ack_verified = bool(wse.get("postAckReceiptVerified"))
                            session_matched = bool(wse.get("sessionReceiptMatched"))
                            session_mismatch = bool(wse.get("sessionReceiptMismatch"))
                            post_ack_state = str(wse.get("postAckQueueState") or "unknown") if post_ack_verified else "unknown"
                            post_ack_pending = wse.get("postAckPendingCount") if post_ack_verified else None
                            post_ack_in_flight = wse.get("postAckInFlightCount") if post_ack_verified else None
                            post_ack_cohort_target = wse.get("postAckCohortTargetCount")
                            post_ack_cohort_acked = wse.get("postAckCohortAckedCount")
                            post_ack_cohort_drained = wse.get("postAckCohortDrained") if post_ack_verified else None
                            post_ack_perm_rej = int(wse.get("postAckPermanentRejections") or 0)
                            post_ack_root_trig = wse.get("postAckRootTrigger") if post_ack_verified else None
                            post_ack_result = wse.get("postAckResult")
                            receipt_reason = wse.get("receiptVerificationReason")
                            latest_pol_rev = wse.get("latestPolicyRevision")
                            pol_mismatch = (
                                active_policy_rev is not None
                                and active_policy_rev > 0
                                and (latest_pol_rev is None or int(latest_pol_rev) != int(active_policy_rev))
                            )
                            sync_trigger = "scheduled" if has_sched else ("manual" if manual_only else (raw_inst_trig or None))
                            per_device_metrics[iid] = {
                                "runCount": int(dev_rec.get("runCount") or 0),
                                "verifiedCount": int(dev_rec.get("verifiedCount") or 0),
                                "consistent": bool(dev_rec.get("consistent", True)),
                                "batchConservationConsistent": bool(dev_rec.get("batchConservationConsistent", True)),
                                "driftCount": int(dev_rec.get("projectionDriftCount") or 0),
                                "rejectedEvents": int(dev_rec.get("rejectedEvents") or 0),
                                "criticalRejectedEvents": critical_rej,
                                "missingTerminalRuns": int(dev_rec.get("missingTerminalRuns") or 0),
                                "syncTrigger": sync_trigger,
                                "triggerEvidenceStatus": trig_status,
                                "hasScheduledSync": has_sched,
                                "manualOnly": manual_only,
                                "preSendQueueRemaining": pre_send_q,
                                "latestQueueRemaining": pre_send_q,
                                "queueState": post_ack_state,
                                "postAckReceiptVerified": post_ack_verified,
                                "sessionReceiptMatched": session_matched,
                                "sessionReceiptMismatch": session_mismatch,
                                "postAckQueueState": post_ack_state,
                                "postAckPendingCount": post_ack_pending,
                                "postAckInFlightCount": post_ack_in_flight,
                                "postAckCohortTargetCount": post_ack_cohort_target,
                                "postAckCohortAckedCount": post_ack_cohort_acked,
                                "postAckCohortDrained": post_ack_cohort_drained,
                                "postAckPermanentRejections": post_ack_perm_rej,
                                "postAckRootTrigger": post_ack_root_trig,
                                "postAckResult": post_ack_result,
                                "receiptVerificationReason": receipt_reason,
                                "scheduledBusinessUploadVerified": bool(wse.get("scheduledBusinessUploadVerified")),
                                "scheduledEmptyVerified": bool(wse.get("scheduledEmptyVerified")),
                                "latestPolicyRevision": latest_pol_rev,
                                "policyVersionMismatch": pol_mismatch,
                                "serverReceived": int(dev_rec.get("receivedBatchEvents") or 0) > 0,
                                "scopeVerified": True,
                                "healthStatus": str(i.get("healthStatus") or "unknown"),
                                "lastSyncError": i.get("last_sync_error"),
                            }
                        tl = state["deviceTimeline"].setdefault(iid, {})
                        tl[f"{phase}Latest"] = {
                            "observedAt": obs_iso,
                            **per_device_metrics[iid],
                        }
                    last_per_device = per_device_metrics
                    last_verified_items = int(ov.get("verifiedItems") or 0)
                    sample["registeredInstallations"] = len(items)
                    sample["inWindowInstallations"] = in_window_ids
                    sample["perDeviceMetrics"] = per_device_metrics
                    sample["verifiedItems"] = last_verified_items
                    sample["syncedInstallations"] = ov.get("syncedInstallations", 0)
                    sample["reconciliationConsistent"] = bool(rec.get("consistent"))
                    sample["projectionDriftCount"] = int(rec.get("projectionDriftCount") or 0)
                except Exception as exc:
                    sample["apiError"] = type(exc).__name__
                    sample_ok = False
                    any_api_error = True
            else:
                sample_ok = False
        else:
            sample_ok = False
        state["samples"].append(sample)
        if sample_ok and in_phase and not order_violation and phase not in state["livePhasesSeen"]:
            state["livePhasesSeen"].append(phase)
        if last_installations or expected_set:
            state["deviceCoverage"] = _classify_device_coverage(
                last_installations,
                state["samples"],
                target_date=args.date,
                has_api_error=any_api_error,
                expected_devices=sorted(expected_set),
                excluded_devices=excluded_set,
                per_device_metrics=last_per_device,
                total_verified_items=last_verified_items,
                strict_expected_only=explicit_target_list,
                window_start=eff_win_start,
                window_end=eff_win_end,
                timezone=eff_tz,
            )
        if time.monotonic() >= deadline:
            break
        time.sleep(min(interval_sec, max(0.0, deadline - time.monotonic())))

    status, anomalies = _evaluate_observe_verdict(state)
    if (
        state.get("configFetchFailed")
        and args.profile == "pilot"
        and not (getattr(args, "window_start", "") and getattr(args, "window_end", ""))
    ):
        if "CONFIG_UNAVAILABLE" not in anomalies:
            anomalies.append("CONFIG_UNAVAILABLE")
        if status == "FIELD_OBSERVED_OK":
            status = "PENDING_FIELD"
    state["status"] = status
    state["anomalies"] = anomalies
    state["updatedAt"] = _now_iso()
    serialized = json.dumps(state, indent=2, ensure_ascii=False) + "\n"
    tmp_out = out.with_suffix(out.suffix + ".tmp")
    tmp_out.write_text(serialized, encoding="utf-8")
    tmp_out.replace(out)

    sanitized_out = str(getattr(args, "sanitized_out", "") or "").strip()
    if sanitized_out:
        alias_map = {dev_id: f"device-{idx:02d}" for idx, dev_id in enumerate(sorted(expected_set), start=1)}
        sanitized_state = {
            **state,
            "expectedDevices": [alias_map.get(d, d) for d in state.get("expectedDevices") or []],
            "deviceCoverage": {
                "byDevice": {alias_map.get(k, k): v for k, v in ((state.get("deviceCoverage") or {}).get("byDevice") or {}).items()},
                "summary": (state.get("deviceCoverage") or {}).get("summary") or {},
            },
            "samples": [
                {k: v for k, v in s.items() if k not in ("perDeviceMetrics", "inWindowInstallations")} for s in state.get("samples") or []
            ],
            "deviceTimeline": {},
            "sanitizedCopy": True,
        }
        s_path = Path(sanitized_out)
        s_path.parent.mkdir(parents=True, exist_ok=True)
        s_tmp = s_path.with_suffix(s_path.suffix + ".tmp")
        s_tmp.write_text(json.dumps(sanitized_state, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        s_tmp.replace(s_path)

    print(serialized.rstrip("\n"))
    if status == "FIELD_ANOMALY":
        return 1
    if require_field_ok and status != "FIELD_OBSERVED_OK":
        return 1
    return 0


def cmd_stop(args: argparse.Namespace) -> int:
    # NEVER pass -v to stop; preserve persistent database volumes.
    res = _run([*_compose_base(args.profile, args.env_file), "down"], timeout=60)
    if res.returncode != 0:
        print(res.stderr or res.stdout, file=sys.stderr)
    return res.returncode


def main() -> int:
    parser = argparse.ArgumentParser(description="PatMail Observability Phase 11.1 pilot operations CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common(p: argparse.ArgumentParser) -> None:
        p.add_argument("--profile", choices=("lab", "pilot"), default="lab")
        p.add_argument("--env-file", default="")

    p_plan = sub.add_parser("plan", help="Validate compose config and print sanitized plan")
    add_common(p_plan)

    p_doc = sub.add_parser("doctor", help="Run read-only preflight checks")
    add_common(p_doc)
    p_doc.add_argument("--server-url", default="")
    p_doc.add_argument("--internal-url", default="")
    p_doc.add_argument("--database-url", default="")
    p_doc.add_argument("--probe-live", action="store_true")
    p_doc.add_argument("--check-native-host", action="store_true")
    p_doc.add_argument("--json", action="store_true")

    p_up = sub.add_parser("up", help="Start compose stack and wait for /readyz")
    add_common(p_up)
    p_up.add_argument("--build", action="store_true")
    p_up.add_argument("--wait-seconds", type=int, default=90)

    p_st = sub.add_parser("status", help="Inspect container status, health, and catalog digest")
    add_common(p_st)
    p_st.add_argument("--json", action="store_true")

    p_smk = sub.add_parser("smoke", help="Run isolated synthetic smoke check")
    add_common(p_smk)
    p_smk.add_argument("--org-id", default="org-default")
    p_smk.add_argument("--admin-user", default="pilot-admin")
    p_smk.add_argument("--admin-password", default="")
    p_smk.add_argument("--allow-synthetic-org", action="store_true")

    p_bk = sub.add_parser("backup", help="Create MVCC-consistent pg_dump -Fc backup with SHA-256 metadata")
    add_common(p_bk)
    p_bk.add_argument("--project-name", default="")
    p_bk.add_argument("--out-dir", default=str(REPO_ROOT / "data" / "pilot-backups"))

    p_rc = sub.add_parser("restore-check", help="Verify backup restore into an isolated temporary DB")
    add_common(p_rc)
    p_rc.add_argument("--project-name", default="")
    p_rc.add_argument("--backup-id", required=True)
    p_rc.add_argument("--backup-dir", default=str(REPO_ROOT / "data" / "pilot-backups"))
    p_rc.add_argument("--target-db", default="")

    p_ng = sub.add_parser("render-nginx", help="Render parameterized nginx HTTPS config")
    p_ng.add_argument("--topology", choices=("intranet-direct", "controlled-cross-net"), required=True)
    p_ng.add_argument("--server-name", required=True)
    p_ng.add_argument("--upstream", required=True)
    p_ng.add_argument("--listen-port", type=int, default=443)
    p_ng.add_argument("--ssl-cert", default="/etc/nginx/ssl/fullchain.pem")
    p_ng.add_argument("--ssl-key", default="/etc/nginx/ssl/privkey.pem")
    p_ng.add_argument("--admin-cidr", action="append", default=[])
    p_ng.add_argument("--out", default="")

    p_ce = sub.add_parser("collect-evidence", help="Collect sanitized pilot daily report JSON")
    add_common(p_ce)
    p_ce.add_argument("--server-url", default="")
    p_ce.add_argument("--token", default="")
    p_ce.add_argument("--date", default="")
    p_ce.add_argument("--out", default="")

    p_ow = sub.add_parser("observe-window", help="Read-only field lunch-window observer with strict checkpoint binding")
    add_common(p_ow)
    p_ow.add_argument("--date", required=True)
    p_ow.add_argument("--pilot-id", default="")
    p_ow.add_argument("--target-alias", default="")
    p_ow.add_argument("--phase", choices=("pre", "window", "post"), default="window")
    p_ow.add_argument("--window-start", default="")
    p_ow.add_argument("--window-end", default="")
    p_ow.add_argument("--timezone", default="")
    p_ow.add_argument("--server-url", default="")
    p_ow.add_argument("--token", default="")
    p_ow.add_argument("--expected-device", action="append", default=[])
    p_ow.add_argument("--exclude-device", action="append", default=[])
    p_ow.add_argument("--exclude-reason", default="")
    p_ow.add_argument("--min-window-samples", type=int, default=2)
    p_ow.add_argument("--min-window-span-sec", type=int, default=1800)
    p_ow.add_argument("--max-window-gap-sec", type=int, default=3600)
    p_ow.add_argument("--require-field-ok", action="store_true")
    p_ow.add_argument("--duration-sec", type=int, default=0)
    p_ow.add_argument("--interval-sec", type=int, default=60)
    p_ow.add_argument("--out", default="")
    p_ow.add_argument("--sanitized-out", default="", help="Optional path to write an alias-masked shareable copy")

    p_stop = sub.add_parser("stop", help="Stop containers while preserving database volumes")
    add_common(p_stop)

    args = parser.parse_args()
    handlers = {
        "plan": cmd_plan,
        "doctor": cmd_doctor,
        "up": cmd_up,
        "status": cmd_status,
        "smoke": cmd_smoke,
        "backup": cmd_backup,
        "restore-check": cmd_restore_check,
        "render-nginx": cmd_render_nginx,
        "collect-evidence": cmd_collect_evidence,
        "observe-window": cmd_observe_window,
        "stop": cmd_stop,
    }
    return handlers[args.command](args)


if __name__ == "__main__":
    raise SystemExit(main())
