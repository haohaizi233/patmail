-- Phase 12.0 R3: Real server-persisted sync trigger & queue remaining evidence for strict window observer.
-- Idempotent forward-only migration for PostgreSQL 16 (mirrored in Database.ensure_phase12_0_schema for SQLite).

ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS sync_trigger TEXT;
ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS queue_remaining INTEGER;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS last_sync_trigger TEXT;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS last_queue_remaining INTEGER;
