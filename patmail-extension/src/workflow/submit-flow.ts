export interface WorkflowSubmitSelectOption {
  value: string
  label: string
}

export const DEFAULT_EASY_FLOW_URGENCY_ID = '0FA8EF3F-8A5A-4E1F-BF75-DEA23292E77F'

export const EASY_FLOW_URGENCY_OPTIONS: readonly WorkflowSubmitSelectOption[] = [
  { value: '0FA8EF3F-8A5A-4E1F-BF75-DEA23292E77F', label: '一般' },
  { value: '20C0ABE7-EE1D-4679-BA7E-6EC5FBAA45BD', label: '加急' },
  { value: '714244BB-2694-4D69-851B-9F819E4B7369', label: '特急' },
]

export function formatEasyFlowUrgencyLabel(
  urgencyId: string,
  options: readonly WorkflowSubmitSelectOption[] = EASY_FLOW_URGENCY_OPTIONS
): string {
  const id = urgencyId.trim()
  if (!id) return options[0]?.label ?? '一般'
  const hit = options.find(opt => opt.value.toLowerCase() === id.toLowerCase())
  return hit?.label ?? id
}
