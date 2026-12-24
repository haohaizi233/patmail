# PatMail Phase 10.2-R Policy ACK Consistency Report (R205)

- Commit: `c22db8f`
- Files: `patmail-telemetry-server/app/schemas/telemetry.py`, `app/main.py`, `app/repositories/phase10_repo.py`, `tests/test_phase10_2_policy_rollout.py`

## Key Fixes
1. `PolicyAckRequest` extended (backward-compatible) with optional `attemptedRevision`, `effectivePolicyFingerprint`, `diagnosticRevision`.
2. `record_policy_ack` validates `attemptedRevision` against published history (`telemetry_policy_versions` when `> 0`) and rejects unpublished future revisions.
3. Stale V1 `rejected` or `applied` ACKs never overwrite current target revision state or clear a V2 rejection error.
4. `list_policy_rollout` never reports un-ACKed Revision 0 (`last_applied_at IS NULL`) as `applied`.
5. PostgreSQL concurrency hardened via `FOR UPDATE` row locking (`self.db.is_postgres`) plus monotonic SQL `CASE` in `ON CONFLICT DO UPDATE`.

## Verification
- `ruff format --check`: PASS
- `ruff check`: PASS
- `mypy app`: PASS (0 issues)
- `pytest -v`: **22 passed** (including `test_r106_rollout_reconciles_published_targeted_applied_rejected_and_stale_ack` and `test_r205_stale_ack_isolation_and_unacked_rev0`).
- PostgreSQL 16 dual-backend CI job executes both tests against real PostgreSQL 16.
