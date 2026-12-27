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
        "schemaVersion": 1,
        "backupId": backup_id,
        "gitSha": _git_sha(),
        "profile": args.profile,
        "databaseName": pg_db,
        "createdAt": _now_iso(),
        "sizeBytes": dump_path.stat().st_size,
        "sha256": sha256,
        "durationMs": duration_ms,
        "dumpFile": dump_path.name,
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
            print(cr.stderr, file=sys.stderr)
            return 1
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
        chk = _run(
            [
                *cbase,
                "exec",
                "-T",
                "postgres",
                "psql",
                "-U",
                pg_user,
                "-d",
                temp_db,
                "-tAc",
                "SELECT (SELECT COUNT(*) FROM telemetry_events) || ',' || (SELECT COUNT(*) FROM workflow_runs_v2) || ',' || (SELECT COUNT(*) FROM business_operation_states)",
            ],
            timeout=30,
        )
        counts = [int(x) for x in chk.stdout.strip().split(",")] if chk.returncode == 0 and "," in chk.stdout else []
        report = {
            "schemaVersion": 1,
            "gitSha": _git_sha(),
            "environment": args.profile,
            "backupId": args.backup_id,
            "tempDb": temp_db,
            "checksumVerified": True,
            "restoreDurationMs": round((time.monotonic() - t0) * 1000),
            "restoredCounts": {"events": counts[0], "runs": counts[1], "operations": counts[2]} if len(counts) == 3 else {},
            "passed": len(counts) == 3,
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


def cmd_observe_window(args: argparse.Namespace) -> int:
    """Read-only field window observer with checkpoint file & PENDING_FIELD status."""
    out = Path(args.out) if args.out else DEFAULT_EVIDENCE_DIR / f"window-observe-{args.date}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    state: dict[str, Any] = {
        "schemaVersion": 1,
        "gitSha": _git_sha(),
        "environment": args.profile,
        "targetDate": args.date,
        "timezone": "Asia/Shanghai",
        "window": "12:00-14:00",
        "status": "PENDING_FIELD",
        "samples": [],
        "updatedAt": _now_iso(),
    }
    if out.is_file():
        with contextlib.suppress(Exception):
            state = json.loads(out.read_text(encoding="utf-8"))
    if args.server_url:
        try:
            health = _fetch_json(args.server_url.rstrip("/") + "/healthz", timeout=5)
            state["samples"].append({"observedAt": _now_iso(), "healthz": health.get("status")})
        except Exception as exc:
            state["samples"].append({"observedAt": _now_iso(), "error": type(exc).__name__})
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

    p_ow = sub.add_parser("observe-window", help="Read-only field lunch-window observer with checkpoint")
    add_common(p_ow)
    p_ow.add_argument("--date", required=True)
    p_ow.add_argument("--server-url", default="")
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
