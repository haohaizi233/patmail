export declare const REQUIRED_TOP_LEVEL_KEYS: string[]
export declare const REQUIRED_IDENTITY_KEYS: string[]
export declare const REQUIRED_EXECUTION_KEYS: string[]
export declare function validateSchema(record: unknown): { ok: boolean; violations: string[] }
