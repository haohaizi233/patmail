export type CapabilityOperationType = 'pure' | 'readonly' | 'write' | 'manual' | 'internal'
export type CapabilityMaturity = 'available' | 'adaptable' | 'coupled' | 'restricted'

export type ParameterType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'enum'
  | 'multi-select'
  | 'array'
  | 'object'
  | 'date'
  | 'dateRange'
  | 'fileRef'
  | 'directoryRef'
  | 'artifactRef'
  | 'resourceRef'
  | 'expressionRef'

export type ParameterBinding =
  | { source: 'const'; value: unknown }
  | { source: 'input'; name: string }
  | { source: 'variable'; name: string }
  | { source: 'step'; stepId: string; path: string }
  | { source: 'context'; key: string }
  | { source: 'template'; templateId: string; field: string }

export interface ParameterOption {
  value: string
  label: string
}

export interface ParameterConstraints {
  min?: number
  max?: number
  minLength?: number
  maxLength?: number
  pattern?: string
}

export interface CapabilityParameterSchema {
  key: string
  label: string
  description: string
  type: ParameterType
  required?: boolean
  defaultValue?: unknown
  constraints?: ParameterConstraints
  options?: readonly ParameterOption[]
  advanced?: boolean
  readonly?: boolean
  allowOverride?: boolean
  uiWidget?: 'theme-select' | 'mail-type-tree' | 'customer-select' | 'textarea' | 'json'
}

export interface CapabilityDefinition {
  id: string
  version: number
  title: string
  description: string
  categoryId: string
  maturity: CapabilityMaturity
  operationType: CapabilityOperationType
  inputSchema: Record<string, string>
  outputSchema: Record<string, string>
  parameterSchema: readonly CapabilityParameterSchema[]
  requiredContext: readonly ('easySession' | 'workspaceCustomers')[]
  requiredPermissions: readonly string[]
  supportsDryRun: boolean
  supportsCheckpoint: boolean
  supportsResume: boolean
  retryPolicy: { maxAttempts: number; backoffMs: number }
  errorContract: readonly string[]
  executorId: string
}

export interface WorkflowInputSpec {
  name: string
  label: string
  type: ParameterType
  required?: boolean
  defaultValue?: unknown
  description?: string
  options?: readonly ParameterOption[]
}

export type CompileStatus =
  | 'valid'
  | 'invalid'
  | 'missing-capability'
  | 'missing-parameters'
  | 'missing-context'
  | 'readonly-preview'
  | 'restricted'

export interface CompileDiagnostic {
  stepId?: string
  parameterKey?: string
  status: CompileStatus
  message: string
}

export interface CompiledStepPlan {
  stepId: string
  title: string
  capability: CapabilityDefinition
  bindings: Record<string, ParameterBinding>
  dependsOn: string[]
}

export interface CompiledWorkflowPlan {
  workflowId: string
  runnable: boolean
  status: CompileStatus
  diagnostics: CompileDiagnostic[]
  steps: CompiledStepPlan[]
  hasWriteSteps: boolean
}

export interface ArtifactRecord {
  id: string
  kind: 'xlsx' | 'json' | 'text' | 'binary'
  filename: string
  mimeType: string
  byteLength: number
  data: unknown
  createdAt: string
}

export interface StepExecutionSnapshot {
  stepId: string
  capabilityId: string
  status: 'completed' | 'failed' | 'cancelled' | 'skipped'
  resolvedParams: Record<string, unknown>
  output: unknown
  durationMs: number
  error?: string
}

export interface WorkflowRunProgress {
  stepIndex: number
  totalSteps: number
  stepId: string
  title: string
  phase: 'running' | 'completed' | 'failed' | 'cancelled'
}

export interface WorkflowRunResult {
  runId: string
  workflowId: string
  ok: boolean
  cancelled: boolean
  error?: string
  stepSnapshots: StepExecutionSnapshot[]
  artifacts: ArtifactRecord[]
  finalOutput: unknown
}
