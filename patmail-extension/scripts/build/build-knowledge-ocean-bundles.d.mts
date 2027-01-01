export interface BuildKnowledgeOceanBundlesOptions {
  outDir?: string
  impactSummary?: string
  baseSnapshot?: string
  headSnapshot?: string
  headSnapshotObj?: unknown
  repoRoot?: string
  extensionRoot?: string
  cacheRoot?: string
  writeCiReport?: boolean
  onBeforeCommitView?: (view: 'business' | 'engineering', stagingViewDir: string) => void | Promise<void>
}

export interface BuildKnowledgeOceanBundlesResult {
  schemaVersion: number
  algorithmVersion: string
  outDir: string
  sourceCommit: string
  revisionLabel: string
  sourceDigest: string
  cacheKey: string
  durationMs: number
  views: Record<
    string,
    {
      cacheStatus: string
      contentId: string
      layoutDigest: string
      projectionDigest: string
      geometryDigest: string
      counts: Record<string, unknown>
      rawBytes: number
      gzipBytes: number
      impactSummaryBytes?: number
    }
  >
}

export declare function buildKnowledgeOceanBundles(
  options?: BuildKnowledgeOceanBundlesOptions,
): Promise<BuildKnowledgeOceanBundlesResult>
