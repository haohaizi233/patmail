import { readonly, ref } from 'vue'

export interface ConfirmOptions {
  title: string
  message: string
  details?: string[]
  confirmText?: string
  cancelText?: string
  variant?: 'primary' | 'danger'
}

interface ConfirmState extends ConfirmOptions {
  open: boolean
}

const state = ref<ConfirmState>({
  open: false,
  title: '',
  message: '',
  details: [],
  confirmText: '确认',
  cancelText: '取消',
  variant: 'primary',
})

let resolver: ((ok: boolean) => void) | null = null

export function useConfirm() {
  function confirm(options: ConfirmOptions): Promise<boolean> {
    if (resolver) {
      resolver(false)
      resolver = null
    }
    state.value = {
      open: true,
      title: options.title,
      message: options.message,
      details: options.details ?? [],
      confirmText: options.confirmText ?? '确认',
      cancelText: options.cancelText ?? '取消',
      variant: options.variant ?? 'primary',
    }
    return new Promise<boolean>(resolve => {
      resolver = resolve
    })
  }

  function settle(ok: boolean): void {
    state.value = { ...state.value, open: false }
    const fn = resolver
    resolver = null
    if (fn) fn(ok)
  }

  return {
    state: readonly(state),
    confirm,
    resolveConfirm: () => settle(true),
    cancelConfirm: () => settle(false),
  }
}
