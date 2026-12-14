import type { InjectionKey } from 'vue'

export interface SortParticipant {
  flush: () => void
  cancel: () => void
}

export interface SortBarrierRegistry {
  register: (participant: SortParticipant) => () => void
  setActive?: (groupId: string, active: boolean) => void
}

export const SORT_BARRIER_KEY: InjectionKey<SortBarrierRegistry> = Symbol('workflow-sort-barrier')
