-- PatMail Observability Center - Phase 10.3-R2 Measurement Eligibility & Legacy Isolation (R601)
-- Safe, additive, idempotent migration. Dialect-specific ALTER TABLE / backfill / index creation
-- are performed by Database.ensure_phase10_3r2_schema() so both SQLite and PostgreSQL 16/18 upgrade
-- with zero data loss and full re-run safety.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
);
