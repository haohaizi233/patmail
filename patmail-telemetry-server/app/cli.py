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
    db.ensure_phase10_3r4_schema()
    db.ensure_phase10_3r5_schema()
    db.ensure_phase10_3r51_schema()
    db.ensure_phase10_3r52a_schema()
    db.ensure_phase10_3r52e_schema()
    db.ensure_phase10_3r52f_schema()
    db.ensure_phase12_0_schema()
    db.ensure_phase12_1_schema()
    db.ensure_phase12_2_schema()
    return TelemetryRepository(db, report_timezone=cfg.report_timezone)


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
    import json

    from app.domain.catalog_service import MeasurementCatalogService
    from app.domain.timestamps import ReportTimeRangeError, parse_report_time_range

    cfg = load_settings()
    try:
        parse_report_time_range(args.date_from, args.date_to, timezone=cfg.report_timezone)
    except ReportTimeRangeError as exc:
        print(json.dumps({"errorCode": exc.error_code, "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2

    repo = _init_repo()
    if not args.dry_run and not args.verify_only:
        cat_svc = MeasurementCatalogService(repo.db, repo)
        auth = cat_svc.inspect_authority_atomic()
        if auth.state == "inconsistent":
            print(
                json.dumps(
                    {
                        "errorCode": "CATALOG_UNAVAILABLE",
                        "message": f"Authoritative measurement catalog inconsistent ({auth.error_code or auth.state})",
                    },
                    ensure_ascii=False,
                ),
                file=sys.stderr,
            )
            return 2
    try:
        stats = repo.rebuild_org_projections(
            args.org_id,
            date_from=args.date_from,
            date_to=args.date_to,
            workflow_id=args.workflow_id or None,
            installation_id=getattr(args, "installation_id", None) or None,
            operation_id=getattr(args, "operation_id", None) or None,
            metric_id=getattr(args, "metric_id", None) or None,
            dry_run=args.dry_run,
            verify_only=args.verify_only,
        )
    except ReportTimeRangeError as exc:
        print(json.dumps({"errorCode": exc.error_code, "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2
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
        f"runs={stats['rebuiltRuns']},daily={stats['dailyMetricRows']},consistent={stats.get('consistent', True)}",
    )
    if not stats.get("consistent", True):
        print(
            json.dumps(
                {
                    "errorCode": "POST_REBUILD_DRIFT",
                    "orgId": args.org_id,
                    "rebuiltRuns": stats["rebuiltRuns"],
                    "dailyMetricRows": stats["dailyMetricRows"],
                    "driftCount": stats.get("driftCount", 1),
                    "diagnostics": stats.get("diagnostics", []),
                },
                ensure_ascii=False,
            ),
            file=sys.stderr,
        )
        return 2
    print(f"rebuilt org={args.org_id}: {stats['rebuiltRuns']} runs, {stats['dailyMetricRows']} daily metric rows (consistent)")
    return 0


def cmd_reconcile(args: argparse.Namespace) -> int:
    import json

    from app.domain.timestamps import ReportTimeRangeError, parse_report_time_range
    from app.security.auth import TenantScope

    cfg = load_settings()
    try:
        parse_report_time_range(args.date_from, args.date_to, timezone=cfg.report_timezone)
    except ReportTimeRangeError as exc:
        print(json.dumps({"errorCode": exc.error_code, "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2

    repo = _init_repo()
    try:
        report = repo.get_reconciliation_report(
            TenantScope(organization_id=args.org_id),
            date_from=args.date_from,
            date_to=args.date_to,
            workflow_id=args.workflow_id or None,
            installation_id=args.installation_id or None,
        )
    except ReportTimeRangeError as exc:
        print(json.dumps({"errorCode": exc.error_code, "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report.get("consistent") else 2


def cmd_historical_resolution(args: argparse.Namespace) -> int:
    import json

    from app.domain.catalog_service import MeasurementCatalogService
    from app.domain.historical_resolution_service import HistoricalResolutionError, HistoricalResolutionService

    repo = _init_repo()
    cat_svc = MeasurementCatalogService(repo.db, repo)
    svc = HistoricalResolutionService(repo.db, repo, catalog_service=cat_svc)
    try:
        if args.hr_action == "preview":
            inst_ids = list(args.installation_id) if args.installation_id else None
            out = svc.preview(
                organization_id=args.org_id,
                actor_id=args.actor_id,
                actor_role="system_admin",
                historical_catalog_digest=args.catalog_digest,
                reason=args.reason,
                workflow_id=args.workflow_id or None,
                installation_ids=inst_ids,
                date_from=args.date_from,
                date_to=args.date_to,
                limit=args.limit,
            )
        elif args.hr_action == "apply":
            out = svc.apply(
                resolution_id=args.resolution_id,
                organization_id=args.org_id,
                actor_id=args.actor_id,
                actor_role="system_admin",
                idempotency_key=args.idempotency_key,
                expected_scope_digest=args.expected_scope_digest,
                expected_catalog_revision=args.expected_catalog_revision,
                reason=args.reason or None,
            )
        elif args.hr_action == "inspect":
            out = svc.inspect(args.resolution_id, args.org_id)
        else:
            out = svc.revoke(
                resolution_id=args.resolution_id,
                organization_id=args.org_id,
                actor_id=args.actor_id,
                actor_role="system_admin",
                reason=args.reason,
            )
    except HistoricalResolutionError as exc:
        print(json.dumps({"errorCode": exc.error_code, "message": exc.message}, ensure_ascii=False), file=sys.stderr)
        return 2
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def cmd_inspect_history(args: argparse.Namespace) -> int:
    import json

    from app.domain.history_inspector import inspect_history

    repo = _init_repo()
    out = inspect_history(repo.db, args.org_id, limit=args.limit)
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def cmd_plan_repair(args: argparse.Namespace) -> int:
    import json

    from app.domain.history_inspector import build_repair_plan

    repo = _init_repo()
    out = build_repair_plan(repo.db, args.org_id, date_from=args.date_from, date_to=args.date_to)
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def cmd_identity_audit(args: argparse.Namespace) -> int:
    import json

    repo = _init_repo()
    org_id = str(args.org_id)
    with repo.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            repo.db.adapt_sql("SELECT COUNT(*) AS cnt FROM telemetry_accounts WHERE organization_id = ?"),
            (org_id,),
        )
        accounts = int(cur.fetchone()["cnt"])
        cur.execute(
            repo.db.adapt_sql("SELECT COUNT(*) AS cnt FROM account_installations WHERE organization_id = ?"),
            (org_id,),
        )
        account_installs = int(cur.fetchone()["cnt"])
        cur.execute(
            repo.db.adapt_sql(
                "SELECT account_state, COUNT(*) AS cnt FROM event_attributions WHERE organization_id = ? GROUP BY account_state"
            ),
            (org_id,),
        )
        by_state = {str(r["account_state"]): int(r["cnt"]) for r in cur.fetchall()}
        cur.execute(
            repo.db.adapt_sql(
                "SELECT COUNT(*) AS total_cnt, SUM(CASE WHEN has_stable_key = 1 THEN 1 ELSE 0 END) AS keyed_cnt "
                "FROM business_outcome_facts WHERE organization_id = ?"
            ),
            (org_id,),
        )
        bof_row = cur.fetchone()
        cur.execute(
            repo.db.adapt_sql(
                "SELECT COUNT(*) AS cnt FROM account_department_history WHERE organization_id = ? AND status = 'conflict'"
            ),
            (org_id,),
        )
        dept_conflicts = int(cur.fetchone()["cnt"])
    print(
        json.dumps(
            {
                "organizationId": org_id,
                "telemetryAccounts": accounts,
                "accountInstallations": account_installs,
                "eventAttributionsByState": by_state,
                "businessOutcomeFacts": int(bof_row["total_cnt"] or 0),
                "keyedOutcomeFacts": int(bof_row["keyed_cnt"] or 0),
                "departmentConflicts": dept_conflicts,
            },
            indent=2,
            ensure_ascii=False,
        )
    )
    return 0


def cmd_rebuild_attributions(args: argparse.Namespace) -> int:
    import json

    repo = _init_repo()
    org_id = str(args.org_id)
    dry_run = bool(args.dry_run)
    verify_only = bool(args.verify_only)
    with repo.db.transaction(immediate=not (dry_run or verify_only)) as conn:
        cur = conn.cursor()
        cur.execute(
            repo.db.adapt_sql(
                "SELECT installation_id, run_id, account_id, account_state, business_department_id "
                "FROM workflow_runs_v2 WHERE organization_id = ?"
            ),
            (org_id,),
        )
        runs = cur.fetchall()
        drift = 0
        updated = 0
        for r in runs:
            inst_id = r["installation_id"]
            run_id = r["run_id"]
            cur_acct = r["account_id"]
            cur_state = r["account_state"]
            cur_dept = r["business_department_id"]
            cur.execute(
                repo.db.adapt_sql(
                    "SELECT ea.account_id, ea.account_state, ea.business_department_id, ea.department_state "
                    "FROM telemetry_events e "
                    "JOIN event_attributions ea ON ea.organization_id = e.organization_id AND ea.event_id = e.event_id "
                    "WHERE e.organization_id = ? AND e.installation_id = ? AND e.run_id = ? "
                    "AND e.event_type != 'workflow.opened'"
                ),
                (org_id, inst_id, run_id),
            )
            arows = cur.fetchall()
            if not arows:
                continue
            distinct_accts = {str(a["account_id"]) for a in arows if a["account_id"] and str(a["account_state"]) == "resolved"}
            has_conflict = any(str(a["account_state"]) == "conflict" for a in arows) or len(distinct_accts) > 1
            if has_conflict:
                exp_acct, exp_state, exp_dept, exp_dstate = None, "conflict", None, "conflict"
            else:
                picked = next((a for a in arows if a["account_id"] and str(a["account_state"]) == "resolved"), arows[0])
                exp_acct, exp_state = picked["account_id"], str(picked["account_state"] or "unknown")
                dp = next((a for a in arows if a["business_department_id"]), picked)
                exp_dept, exp_dstate = dp["business_department_id"], str(dp["department_state"] or "unassigned")
            if (cur_acct != exp_acct) or (cur_state != exp_state) or (cur_dept != exp_dept):
                drift += 1
                if not dry_run and not verify_only:
                    cur.execute(
                        repo.db.adapt_sql(
                            "UPDATE workflow_runs_v2 SET account_id = ?, account_state = ?, "
                            "business_department_id = ?, department_state = ? "
                            "WHERE organization_id = ? AND installation_id = ? AND run_id = ?"
                        ),
                        (exp_acct, exp_state, exp_dept, exp_dstate, org_id, inst_id, run_id),
                    )
                    updated += 1
    out = {
        "organizationId": org_id,
        "checkedRuns": len(runs),
        "driftCount": drift,
        "updatedRuns": updated,
        "consistent": drift == 0,
        "dryRun": dry_run,
        "verifyOnly": verify_only,
    }
    print(json.dumps(out, indent=2, ensure_ascii=False))
    return 1 if (verify_only and drift > 0) else 0


def cmd_retention_dry_run(args: argparse.Namespace) -> int:
    import json

    from app.domain.retention import RetentionPolicyConfig, evaluate_retention_dry_run

    repo = _init_repo()
    cfg = RetentionPolicyConfig(
        raw_events_days=args.raw_events_days,
        workflow_runs_days=args.workflow_runs_days,
    )
    out = evaluate_retention_dry_run(repo.db, args.org_id, cfg)
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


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
    p_rebuild.add_argument("--date-from", default=None)
    p_rebuild.add_argument("--date-to", default=None)
    p_rebuild.add_argument("--workflow-id", default="")
    p_rebuild.add_argument("--installation-id", default="")
    p_rebuild.add_argument("--operation-id", default="")
    p_rebuild.add_argument("--metric-id", default="")
    p_rebuild.add_argument("--dry-run", action="store_true", help="Preview rebuild counts without writing")
    p_rebuild.add_argument("--verify-only", action="store_true", help="Compare projection counts against raw events")
    p_rebuild.set_defaults(func=cmd_rebuild_projections)

    p_rec = sub.add_parser("reconcile", help="Print JSON reconciliation report for an organization")
    p_rec.add_argument("--org-id", required=True)
    p_rec.add_argument("--date-from", default=None)
    p_rec.add_argument("--date-to", default=None)
    p_rec.add_argument("--workflow-id", default="")
    p_rec.add_argument("--installation-id", default="")
    p_rec.set_defaults(func=cmd_reconcile)

    p_hr = sub.add_parser("historical-resolution", help="Controlled recovery for legacy_unknown telemetry events")
    hr_sub = p_hr.add_subparsers(dest="hr_action", required=True)

    p_hr_prev = hr_sub.add_parser("preview", help="Preview recoverable legacy_unknown events without mutating projections")
    p_hr_prev.add_argument("--org-id", required=True)
    p_hr_prev.add_argument("--catalog-digest", required=True)
    p_hr_prev.add_argument("--reason", required=True)
    p_hr_prev.add_argument("--workflow-id", default="")
    p_hr_prev.add_argument("--installation-id", action="append", default=[])
    p_hr_prev.add_argument("--date-from", default=None)
    p_hr_prev.add_argument("--date-to", default=None)
    p_hr_prev.add_argument("--actor-id", default="cli")
    p_hr_prev.add_argument("--limit", type=int, default=500)
    p_hr_prev.set_defaults(func=cmd_historical_resolution)

    p_hr_apply = hr_sub.add_parser("apply", help="Apply a previewed historical resolution batch")
    p_hr_apply.add_argument("--org-id", required=True)
    p_hr_apply.add_argument("--resolution-id", required=True)
    p_hr_apply.add_argument("--expected-scope-digest", required=True)
    p_hr_apply.add_argument("--expected-catalog-revision", type=int, required=True)
    p_hr_apply.add_argument("--idempotency-key", required=True)
    p_hr_apply.add_argument("--reason", default="")
    p_hr_apply.add_argument("--actor-id", default="cli")
    p_hr_apply.set_defaults(func=cmd_historical_resolution)

    p_hr_ins = hr_sub.add_parser("inspect", help="Inspect a historical resolution batch")
    p_hr_ins.add_argument("--org-id", required=True)
    p_hr_ins.add_argument("--resolution-id", required=True)
    p_hr_ins.set_defaults(func=cmd_historical_resolution)

    p_hr_rev = hr_sub.add_parser("revoke", help="Revoke an applied historical resolution batch")
    p_hr_rev.add_argument("--org-id", required=True)
    p_hr_rev.add_argument("--resolution-id", required=True)
    p_hr_rev.add_argument("--reason", required=True)
    p_hr_rev.add_argument("--actor-id", default="cli")
    p_hr_rev.set_defaults(func=cmd_historical_resolution)

    p_ih = sub.add_parser("inspect-history", help="Strictly read-only historical anomaly inspection")
    p_ih.add_argument("--org-id", required=True)
    p_ih.add_argument("--limit", type=int, default=100)
    p_ih.set_defaults(func=cmd_inspect_history)

    p_pr = sub.add_parser("plan-repair", help="Generate structured non-destructive repair plan")
    p_pr.add_argument("--org-id", required=True)
    p_pr.add_argument("--date-from", default=None)
    p_pr.add_argument("--date-to", default=None)
    p_pr.set_defaults(func=cmd_plan_repair)

    p_rt = sub.add_parser("retention-dry-run", help="Read-only retention policy & storage dry-run")
    p_rt.add_argument("--org-id", required=True)
    p_rt.add_argument("--raw-events-days", type=int, default=90)
    p_rt.add_argument("--workflow-runs-days", type=int, default=365)
    p_rt.set_defaults(func=cmd_retention_dry_run)

    p_ia = sub.add_parser("identity-audit", help="Read-only Phase 12.5 account identity & attribution audit")
    p_ia.add_argument("--org-id", required=True)
    p_ia.set_defaults(func=cmd_identity_audit)

    p_ra = sub.add_parser("rebuild-attributions", help="Verify or rebuild workflow_runs_v2 attributions from event_attributions")
    p_ra.add_argument("--org-id", required=True)
    p_ra.add_argument("--dry-run", action="store_true")
    p_ra.add_argument("--verify-only", action="store_true")
    p_ra.set_defaults(func=cmd_rebuild_attributions)

    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
