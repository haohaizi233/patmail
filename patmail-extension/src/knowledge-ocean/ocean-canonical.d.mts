export declare const RESOLUTION_RANK: Readonly<Record<'confirmed' | 'conditional' | 'candidate' | 'unresolved', number>>
export declare function compareStable(a: unknown, b: unknown): number
export declare function fnv1a32(str: unknown): number
export declare function isCredibleResolution(grade: string): boolean
export declare function weakestResolution(grades: Iterable<string>): 'confirmed' | 'conditional' | 'candidate' | 'unresolved'
export declare function normalizeZero(value: number): number
export declare function isStrictFiniteNumber(value: unknown): value is number
export declare function canonicalJson(value: unknown, indent?: number): string
export declare function sha256HexBrowser(text: string): Promise<string>
