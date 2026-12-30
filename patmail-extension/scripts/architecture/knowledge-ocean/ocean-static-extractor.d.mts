export interface ExtractedCall {
  fromFile: string
  toFile: string
  symbol: string
  line: number
  conditional: boolean
  branch?: string
}

export interface ExtractedBridgeCall {
  fromFile: string
  rawWorkflowId: string
  targetMode?: string
  line: number
}

export interface ExtractedHttpOp {
  fromFile: string
  line: number
  systemId: string
  method: string
  pathTemplate: string
  action: string
  transport: string
  conditional: boolean
  branch?: string
}

export interface ExtractedUnresolved {
  code: string
  file: string
  line: number
  reason: string
}

export interface StaticSemanticsResult {
  baseInventory: unknown
  moduleMeta: Map<string, unknown>
  calls: ExtractedCall[]
  bridgeCalls: ExtractedBridgeCall[]
  httpOps: ExtractedHttpOp[]
  unresolved: ExtractedUnresolved[]
  toolPageBindings: Map<string, { file: string; line: number }>
  workflowEntryBindings: Map<string, { file: string; line: number; component: string }>
  catalogDefaultEntry: { file: string; line: number; sourceFile: string } | null
  catalogBranchBindings: Map<string, { file: string; line: number; sourceFile: string; branch: string }>
  messageTypesDispatched: Array<{ fromFile: string; messageType: string; line: number; boundary: string }>
  messageHandlers: Array<{
    file: string
    handlerSymbol?: string
    declSymbol?: string
    messageType: string
    line: number | null
    registrationFile?: string
    registrationSymbol?: string
    registrationLine?: number
    degraded?: boolean
  }>
  channelDispatches: Array<{ fromFile: string; channelConst: string; channelValue: string; line: number; boundary: string }>
  channelHandlers: Array<{
    file: string
    handlerSymbol?: string
    declSymbol?: string
    channelConst: string
    channelValue: string
    line: number | null
    registrationFile?: string
    registrationSymbol?: string
    registrationLine?: number
    usesPageWorld: boolean
  }>
  backgroundHandlers: Array<{ file: string; handler: string; line: number }>
  walUsages: Array<{ file: string; symbol: string; line: number }>
  parseFailures: Array<{ file: string; line?: number; code?: string; reason: string }>
  failedFileCount: number
  durationMs: number
}

export function extractStaticSemantics(
  extensionRoot: string,
  options?: { repoRoot?: string; allowedRelFiles?: readonly string[] },
): StaticSemanticsResult
