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


def _now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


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


def _compose_base(profile: str, env_file: str) -> list[str]:
    cmd = ["docker", "compose", "-f", str(COMPOSE_FILE), "-p", f"patmail-obs-{profile}"]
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
        tpl.replace("{{SERVER_NAME}}", server_name)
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


def cmd_backup(args: argparse.Namespace) -> int:
    env_vals = _load_env_file(args.env_file) if args.env_file else {}
    pg_user = env_vals.get("POSTGRES_USER", "patmail")
    pg_db = env_vals.get("POSTGRES_DB", "patmail_telemetry")
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    backup_id = f"{args.profile}-{datetime.now(UTC).strftime('%Y%m%dT%H%M%SZ')}"
    dump_path = out_dir / f"{backup_id}.dump"
    meta_path = out_dir / f"{backup_id}.meta.json"
    cbase = _compose_base(args.profile, args.env_file)
    source_baseline = _read_pg_baseline(cbase, pg_user, pg_db)
    baseline_ok, baseline_errs = _is_valid_baseline(source_baseline)
    if not baseline_ok:
        print(f"BACKUP_BASELINE_UNAVAILABLE: {','.join(baseline_errs)}", file=sys.stderr)
        return 1
    t0 = time.monotonic()
    with dump_path.open("wb") as fh:
        proc = subprocess.run(  # noqa: S603
            [*cbase, "exec", "-T", "postgres", "pg_dump", "-Fc", "-U", pg_user, "-d", pg_db],
            cwd=REPO_ROOT,
            stdout=fh,
            stderr=subprocess.PIPE,
            timeout=300,
            check=False,
        )
    if proc.returncode != 0:
        dump_path.unlink(missing_ok=True)
        print(proc.stderr.decode("utf-8", "ignore"), file=sys.stderr)
        return 1
    duration_ms = round((time.monotonic() - t0) * 1000)
    sha256 = hashlib.sha256(dump_path.read_bytes()).hexdigest()
    meta = {
        "schemaVersion": 2,
        "backupId": backup_id,
        "gitSha": _git_sha(),
        "profile": args.profile,
        "databaseName": pg_db,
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

    cbase = _compose_base(args.profile, args.env_file)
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


def _shanghai_window_bounds(target_date: str, window_start: str = "12:00", window_end: str = "14:00") -> tuple[datetime, datetime]:
    tz = ZoneInfo("Asia/Shanghai")
    start_dt = datetime.fromisoformat(f"{target_date}T{window_start}:00").replace(tzinfo=tz).astimezone(UTC)
    end_dt = datetime.fromisoformat(f"{target_date}T{window_end}:00").replace(tzinfo=tz).astimezone(UTC)
    return start_dt, end_dt


def _classify_device_coverage(
    installations: list[dict[str, Any]],
    samples: list[dict[str, Any]],
    *,
    target_date: str = "",
    has_api_error: bool = False,
    total_verified_items: int | None = None,
) -> dict[str, Any]:
    """Classify registered devices against real /api/v1/installations contract & Shanghai lunch window."""
    statuses: dict[str, str] = {}
    summary_keys = ("reported_in_window", "historical_only", "never_reported", "offline", "no_business", "unobservable")
    win_start: datetime | None = None
    win_end: datetime | None = None
    if target_date:
        with contextlib.suppress(ValueError):
            win_start, win_end = _shanghai_window_bounds(target_date)

    sample_in_window: set[str] = set()
    for sample in samples:
        for dev_id in sample.get("inWindowInstallations") or []:
            sample_in_window.add(str(dev_id))

    for item in installations:
        inst_id = str(item.get("installation_id") or "")
        if not inst_id:
            continue
        if has_api_error:
            statuses[inst_id] = "unobservable"
            continue
        raw_received = item.get("last_received_at")
        raw_sync = item.get("last_sync_at")
        health_status = str(item.get("healthStatus") or "").lower()
        dt_received = _parse_iso_utc(raw_received)
        dt_sync = _parse_iso_utc(raw_sync)
        if (raw_received and dt_received is None) or (raw_sync and dt_sync is None):
            statuses[inst_id] = "unobservable"
            continue
        latest_dt = max((d for d in (dt_received, dt_sync) if d is not None), default=None)
        if latest_dt is None:
            statuses[inst_id] = "never_reported"
        elif inst_id in sample_in_window or (win_start is not None and win_end is not None and win_start <= latest_dt < win_end):
            if total_verified_items == 0:
                statuses[inst_id] = "no_business"
            else:
                statuses[inst_id] = "reported_in_window"
        elif health_status == "offline":
            statuses[inst_id] = "offline"
        else:
            statuses[inst_id] = "historical_only"
    summary = {k: sum(1 for v in statuses.values() if v == k) for k in summary_keys}
    return {"byDevice": statuses, "summary": summary}


def _evaluate_observe_verdict(state: dict[str, Any]) -> tuple[str, list[str]]:
    anomalies: list[str] = []
    if state.get("environment") != "pilot":
        anomalies.append("NON_PILOT_ENVIRONMENT")
    samples = state.get("samples") or []
    if any(s.get("apiError") or s.get("healthzError") or s.get("readyzError") for s in samples):
        anomalies.append("SAMPLE_ERROR_DETECTED")
    clean_phases = set(state.get("phasesSeen") or [])
    missing_phases = sorted({"pre", "window", "post"} - clean_phases)
    if missing_phases:
        anomalies.append(f"MISSING_CLEAN_PHASES:{','.join(missing_phases)}")
    api_samples = [s for s in samples if "reconciliationConsistent" in s]
    if not api_samples:
        anomalies.append("NO_API_SAMPLES")
    elif any(not bool(s.get("reconciliationConsistent")) or int(s.get("projectionDriftCount") or 0) > 0 for s in api_samples):
        anomalies.append("RECONCILIATION_DRIFT_OR_INCONSISTENT")
    cov_summary = (state.get("deviceCoverage") or {}).get("summary") or {}
    anomalies.extend(
        f"DEVICES_{bad_key.upper()}:{cov_summary[bad_key]}"
        for bad_key in ("never_reported", "unobservable", "offline")
        if int(cov_summary.get(bad_key) or 0) > 0
    )
    if int(cov_summary.get("reported_in_window") or 0) < 1:
        anomalies.append("NO_DEVICE_REPORTED_IN_WINDOW")
    if not anomalies:
        return "FIELD_OBSERVED_OK", []
    if any(a.startswith(("SAMPLE_ERROR", "RECONCILIATION_", "DEVICES_UNOBSERVABLE")) for a in anomalies):
        return "FIELD_ANOMALY", anomalies
    return "PENDING_FIELD", anomalies


def cmd_observe_window(args: argparse.Namespace) -> int:
    """Read-only field window observer with strict checkpoint binding & real-contract classification."""
    pilot_id = str(getattr(args, "pilot_id", "") or f"{args.profile}-default")
    target_alias = str(getattr(args, "target_alias", "") or (args.server_url or "unbound"))
    phase = str(getattr(args, "phase", "") or "window")
    token = str(getattr(args, "token", "") or os.getenv("PILOT_READ_TOKEN", ""))
    duration_sec = max(0, int(getattr(args, "duration_sec", 0) or 0))
    interval_sec = max(1, int(getattr(args, "interval_sec", 60) or 60))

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
        if int(state.get("schemaVersion") or 0) < 3 or any(k not in state for k in (*binding.keys(), "gitSha")):
            print("CHECKPOINT_MIGRATION_REQUIRED: existing checkpoint lacks v3 binding fields", file=sys.stderr)
            return 2
        for k, expected in binding.items():
            if state.get(k) != expected:
                print(
                    f"CHECKPOINT_MISMATCH: field={k} existing={state.get(k)!r} requested={expected!r}",
                    file=sys.stderr,
                )
                return 2
        state.setdefault("samples", [])
        state.setdefault("phasesSeen", [])
    else:
        state = {
            "schemaVersion": 3,
            "gitSha": current_sha,
            **binding,
            "timezone": "Asia/Shanghai",
            "window": "12:00-14:00",
            "status": "PENDING_FIELD",
            "anomalies": [],
            "phasesSeen": [],
            "samples": [],
            "deviceCoverage": {
                "byDevice": {},
                "summary": {
                    "reported_in_window": 0,
                    "historical_only": 0,
                    "never_reported": 0,
                    "offline": 0,
                    "no_business": 0,
                    "unobservable": 0,
                },
            },
            "updatedAt": _now_iso(),
        }

    win_start, win_end = _shanghai_window_bounds(args.date)
    deadline = time.monotonic() + duration_sec
    last_installations: list[dict[str, Any]] = []
    last_verified_items: int | None = None
    any_api_error = False
    while True:
        sample: dict[str, Any] = {"observedAt": _now_iso(), "phase": phase}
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
                    in_window_ids: list[str] = []
                    for i in items:
                        dt_r = _parse_iso_utc(i.get("last_received_at"))
                        dt_s = _parse_iso_utc(i.get("last_sync_at"))
                        latest_dt = max((d for d in (dt_r, dt_s) if d is not None), default=None)
                        if latest_dt is not None and win_start <= latest_dt < win_end:
                            in_window_ids.append(str(i.get("installation_id")))
                    last_verified_items = int(ov.get("verifiedItems") or 0)
                    sample["registeredInstallations"] = len(items)
                    sample["inWindowInstallations"] = in_window_ids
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
        if sample_ok and phase not in state["phasesSeen"]:
            state["phasesSeen"].append(phase)
        if last_installations:
            state["deviceCoverage"] = _classify_device_coverage(
                last_installations,
                state["samples"],
                target_date=args.date,
                has_api_error=any_api_error,
                total_verified_items=last_verified_items,
            )
        if time.monotonic() >= deadline:
            break
        time.sleep(min(interval_sec, max(0.0, deadline - time.monotonic())))

    status, anomalies = _evaluate_observe_verdict(state)
    state["status"] = status
    state["anomalies"] = anomalies
    state["updatedAt"] = _now_iso()
    out.write_text(json.dumps(state, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps(state, indent=2, ensure_ascii=False))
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

    p_bk = sub.add_parser("backup", help="Create pg_dump -Fc backup with SHA-256 metadata")
    add_common(p_bk)
    p_bk.add_argument("--out-dir", default=str(REPO_ROOT / "data" / "pilot-backups"))

    p_rc = sub.add_parser("restore-check", help="Verify backup restore into an isolated temporary DB")
    add_common(p_rc)
    p_rc.add_argument("--backup-id", required=True)
    p_rc.add_argument("--backup-dir", default=str(REPO_ROOT / "data" / "pilot-backups"))
    p_rc.add_argument("--target-db", default="")

    p_ng = sub.add_parser("render-nginx", help="Render parameterized nginx HTTPS config")
    p_ng.add_argument("--topology", choices=("intranet-direct", "controlled-cross-net"), required=True)
    p_ng.add_argument("--server-name", required=True)
    p_ng.add_argument("--upstream", required=True)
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
    p_ow.add_argument("--server-url", default="")
    p_ow.add_argument("--token", default="")
    p_ow.add_argument("--duration-sec", type=int, default=0)
    p_ow.add_argument("--interval-sec", type=int, default=60)
    p_ow.add_argument("--out", default="")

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
