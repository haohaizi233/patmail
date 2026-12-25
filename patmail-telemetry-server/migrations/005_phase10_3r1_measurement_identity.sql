-- PatMail Observability Center - Phase 10.3-R1 Multi-Metric Operation Identity & Indexed Hot Paths
-- Safe, additive, idempotent migration. Dialect-specific PK upgrade and backfill are performed by
-- Database.ensure_phase10_3r1_schema() so both SQLite and PostgreSQL 16/18 upgrade with zero data loss.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
);
