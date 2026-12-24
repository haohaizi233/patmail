# PatMail Phase 10.2-R Real Browser E2E Report (R210)

- Test script: `patmail-extension/tests/e2e/observability-fullstack.e2e.mjs`
- Execution mode: **real-browser** (Playwright persistent Chromium context loading real built `patmail-extension/dist`)
- Zero mocking of `CollectionGate`, `TelemetryClient`, `TelemetryOutboxStore`, IndexedDB, `TelemetrySyncScheduler`, or FastAPI.
- Local run result: **PASS** (4 scenarios, `backend=sqlite`, ephemeral localhost FastAPI subprocess with CLI-bootstrapped admin).
  - `E2E-R13`: synthetic sensitive string (`secret-mail-body-token-99999`) never persisted into real IndexedDB.
  - `E2E-R03`: local `enabled: false` persisted across real Chromium close & reopen on the same persistent `userDataDir`; manual sync returned `skipped_local_disabled`.
  - `E2E-R04`: real admin API published `collection.enabled=false`, enrolled installation reflected on `/api/v1/policies/rollout` with matching `target_revision`.
  - `E2E-R01`: real Chromium -> real IndexedDB -> real HTTP -> real FastAPI overview endpoint verified.

## Still Not Executed
- Full Hague UI click-through against mocked external Hague HTTP endpoints (`E2E-R02` business UI) — current E2E exercises the real background/SDK/IndexedDB/HTTP/FastAPI pipeline directly.
- Full 1M-event PostgreSQL 16 stress test.
