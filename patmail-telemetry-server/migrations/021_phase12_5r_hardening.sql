-- PatMail Phase 12.5-R: Attribution Hardening & Verified Item Count Columns
-- Dual-backend compatible (PostgreSQL 16 + SQLite). Additive & idempotent.
-- Avoid semicolons inside SQL comments for compatibility with naive SQL splitters.

ALTER TABLE department_observations ADD COLUMN IF NOT EXISTS binding_version INTEGER DEFAULT 1;
ALTER TABLE business_outcome_facts ADD COLUMN IF NOT EXISTS item_count INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_event_attr_dept_obs
    ON event_attributions (organization_id, installation_id, department_observation_ref);
