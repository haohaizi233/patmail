-- Phase 10.3-R5.2E E02: Indexed UTC epoch microseconds & timestamp quality tracking.
-- Safe, idempotent upgrade; actual column additions and resumable batched backfill are
-- performed in Database.ensure_phase10_3r52e_schema() for cross-backend SQLite/PG16 parity.

SELECT 1;
