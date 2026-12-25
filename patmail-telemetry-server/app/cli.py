"""CLI for safe production administration of PatMail Telemetry Server (Phase 9E/9G)."""

from __future__ import annotations

import argparse
import getpass
import sys
from pathlib import Path

from app.core.config import load_settings
from app.core.database import Database
from app.repositories.telemetry_repo import TelemetryRepository

MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "migrations"


def _init_repo() -> TelemetryRepository:
    cfg = load_settings()
    db = Database(cfg.database_url)
    for migration in sorted(MIGRATIONS_DIR.glob("*.sql")):
        db.init_schema(migration)
    db.ensure_phase10_columns()
    db.ensure_phase10_3r1_schema()
    db.ensure_phase10_3r2_schema()
    return TelemetryRepository(db)


def cmd_bootstrap_admin(args: argparse.Namespace) -> int:
    repo = _init_repo()
    with repo.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            repo.db.adapt_sql("SELECT user_id FROM admin_users WHERE username = ?"),
            (args.username,),
        )
        if cur.fetchone():
            print(f"error: admin user '{args.username}' already exists", file=sys.stderr)
            return 1

    password = sys.stdin.readline().rstrip("\r\n") if args.password_stdin else getpass.getpass("Admin password: ")
    if len(password) < 8:
        print("error: password must be at least 8 characters", file=sys.stderr)
        return 1

    repo.ensure_org(args.org_id, args.org_name or args.org_id)
    created = repo.create_admin_user(
        username=args.username,
        password=password,
        organization_id=args.org_id,
        department_ids=[],
        roles=["system_admin"],
    )
    repo.write_audit_log(
        args.org_id,
        created["userId"],
        "system_admin",
        "cli.bootstrap_admin",
        args.username,
        "ok",
    )
    print(f"created admin user: {created['userId']} (org={args.org_id})")
    return 0


def cmd_rebuild_projections(args: argparse.Namespace) -> int:
    repo = _init_repo()
    stats = repo.rebuild_org_projections(
        args.org_id,
        date_from=args.date_from or None,
        date_to=args.date_to or None,
        workflow_id=args.workflow_id or None,
        installation_id=getattr(args, "installation_id", None) or None,
        operation_id=getattr(args, "operation_id", None) or None,
        metric_id=getattr(args, "metric_id", None) or None,
        dry_run=args.dry_run,
        verify_only=args.verify_only,
    )
    if args.verify_only:
        status = "consistent" if stats["consistent"] else f"drift={stats['driftCount']}"
        print(f"verify org={args.org_id}: {status} (expected={stats['rebuiltRuns']}, existing={stats['existingRuns']})")
        return 0 if stats["consistent"] else 2
    if args.dry_run:
        print(f"dry-run org={args.org_id}: would rebuild {stats['rebuiltRuns']} runs")
        return 0
    repo.write_audit_log(
        args.org_id,
        "cli",
        "system_admin",
        "cli.rebuild_projections",
        args.org_id,
        f"runs={stats['rebuiltRuns']},daily={stats['dailyMetricRows']}",
    )
    print(f"rebuilt org={args.org_id}: {stats['rebuiltRuns']} runs, {stats['dailyMetricRows']} daily metric rows")
    return 0


def cmd_reconcile(args: argparse.Namespace) -> int:
    import json

    from app.security.auth import TenantScope

    repo = _init_repo()
    report = repo.get_reconciliation_report(
        TenantScope(organization_id=args.org_id),
        date_from=args.date_from or None,
        date_to=args.date_to or None,
        workflow_id=args.workflow_id or None,
        installation_id=args.installation_id or None,
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report.get("consistent") else 2


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m app.cli", description="PatMail Telemetry Server CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_boot = sub.add_parser("bootstrap-admin", help="Safely create the initial organization system_admin user")
    p_boot.add_argument("--username", required=True)
    p_boot.add_argument("--org-id", required=True)
    p_boot.add_argument("--org-name", default="")
    p_boot.add_argument("--password-stdin", action="store_true", help="Read password from stdin (no shell history)")
    p_boot.set_defaults(func=cmd_bootstrap_admin)

    p_rebuild = sub.add_parser("rebuild-projections", help="Idempotently rebuild projections from raw telemetry_events")
    p_rebuild.add_argument("--org-id", required=True)
    p_rebuild.add_argument("--date-from", default="")
    p_rebuild.add_argument("--date-to", default="")
    p_rebuild.add_argument("--workflow-id", default="")
    p_rebuild.add_argument("--installation-id", default="")
    p_rebuild.add_argument("--operation-id", default="")
    p_rebuild.add_argument("--metric-id", default="")
    p_rebuild.add_argument("--dry-run", action="store_true", help="Preview rebuild counts without writing")
    p_rebuild.add_argument("--verify-only", action="store_true", help="Compare projection counts against raw events")
    p_rebuild.set_defaults(func=cmd_rebuild_projections)

    p_rec = sub.add_parser("reconcile", help="Print JSON reconciliation report for an organization")
    p_rec.add_argument("--org-id", required=True)
    p_rec.add_argument("--date-from", default="")
    p_rec.add_argument("--date-to", default="")
    p_rec.add_argument("--workflow-id", default="")
    p_rec.add_argument("--installation-id", default="")
    p_rec.set_defaults(func=cmd_reconcile)

    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
