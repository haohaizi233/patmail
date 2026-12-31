# Knowledge Ocean Contract Migration: 14.1 (v1) → 14.2 (v2)

## Breaking Changes

1. **`schemaVersion` bumped from `1` to `2` (`algorithmVersion: 14.2.0-layered-ocean-v2`)**.
   - Legacy v1 bundles are explicitly rejected with `LEGACY_SCHEMA_VERSION_UNSUPPORTED` rather than silently accepted.
   - Incremental layout mode (`--mode incremental`) validates the entire `previous` bundle; invalid or v1 previous bundles trigger a tracked canonical fallback (`fallbackApplied: true`).
2. **Per-owner proof decoupling (`ownerIndex` + `proofStore`)**.
   - Every `displayLinks[i]` now carries `ownerIndex: Record<workflowId, { grade, rootPathGrade, segmentGrade, proofRef, alternativeCount }>` covering 100% of `workflowIds` regardless of `maxAlternatives`.
   - Deduplicated proof records live in `projection.proofStore[proofRef]`.
   - `link.proofs` remains a UI alternative sample capped by `maxAlternatives`.
3. **Complete canonical digests**.
   - `projectionDigest` now covers all consumed semantic fields (`visibleNodes` labels/metadata, `ownerIndex`, `proofStore`, `evidenceRefs`, `assetIndex`, `outOfBudgetPaths`, `budgetStatus`, `diagnostics`, `stats`).
   - `geometryDigest` stays geometry-only (`coordinateFrame`, `clusters`, `anchors`, `placements`).
   - `layoutDigest` covers the complete manifest core, `cameraPilot`, `clusters`, `anchors`, `placements`, and `qualityMetrics`.
   - `manifest.contentId` is `v2-${layoutDigest.slice(0, 24)}`.
4. **Atomic immutable generation publishing (`current.json` + `gens/<contentId>/`)**.
   - Publishing writes all files into a same-filesystem staging dir, validates & `fsync`s them, atomically renames to `gens/<contentId>/`, then atomically swaps `current.json`.
   - Readers (`readLayoutBundle`, preview server `/data/bundle.json`, browser `BundleLoader`) read `current.json` once and bind to that single immutable generation.
5. **`expandOutOfBudgetPath` defaults to `credibleOnly: true`**.
   - Candidate/unresolved paths are excluded unless explicitly opted in with `{ credibleOnly: false }`.

## How to Migrate

Rebuild layout bundles from a valid source snapshot:

```bash
pnpm --dir patmail-extension ocean:scan --out <scanDir>
pnpm --dir patmail-extension ocean:layout --in <scanDir> --out <outDir> --view business --seed patmail-v1
```
