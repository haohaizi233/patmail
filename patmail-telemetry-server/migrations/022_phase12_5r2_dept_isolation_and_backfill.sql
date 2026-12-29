-- PatMail Phase 12.5-R2: Multi-Org Department Isolation & Outcome Item Count Source
-- Dual-backend compatible (PostgreSQL 16 + SQLite). Additive & idempotent.
-- Note: PRIMARY KEY (organization_id, department_id) upgrade for existing tables is handled
-- atomically in app/core/database.py ensure_phase12_5_schema() for both PostgreSQL and SQLite.
-- Avoid semicolons inside SQL comments for compatibility with naive SQL splitters.

ALTER TABLE business_outcome_facts ADD COLUMN IF NOT EXISTS item_count_source TEXT;
ALTER TABLE departments ADD COLUMN IF NOT EXISTS parent_department_id TEXT;

CREATE INDEX IF NOT EXISTS idx_departments_org_parent
    ON departments (organization_id, parent_department_id);
