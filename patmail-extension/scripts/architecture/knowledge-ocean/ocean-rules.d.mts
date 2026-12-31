export type OceanResolution = 'confirmed' | 'conditional' | 'candidate' | 'unresolved'

export const GRAPH_SCHEMA_VERSION: number
export const OVERLAY_SCHEMA_VERSION: number
export const GENERATOR_VERSION: string
export const LAYOUT_SCHEMA_VERSION: number
export const LAYOUT_ALGORITHM_VERSION: string

export const NODE_KINDS: ReadonlySet<string>
export const EDGE_KINDS: ReadonlySet<string>
export const BUSINESS_VISIBLE_KINDS: ReadonlySet<string>
export const RESOLUTION_ORDER: readonly OceanResolution[]
export const RESOLUTION_RANK: Readonly<Record<OceanResolution, number>>
export const EDGE_RULES: Readonly<
  Record<string, { affectsImpact: boolean; fromKinds: readonly string[]; toKinds: readonly string[] }>
>

export function compareStable(a: unknown, b: unknown): number
export function edgeAffectsImpact(edge: { kind: string } | null | undefined, includeTypeOnly?: boolean): boolean
export function isTraversableDependencyEdge(
  edge: { kind: string } | null | undefined,
  includeTypeOnly?: boolean,
): boolean
export function worstResolution(resolutions: readonly string[]): OceanResolution
export function canonicalizeValue<T>(value: T): T
export function canonicalJson(value: unknown, indent?: number): string
export function fnv1a32(text: string): number
export function hashUnitInterval(key: string): number
export function sha256HexPure(text: string): string
