import { readonly, ref } from 'vue'

export type ToastTone = 'success' | 'info' | 'warning' | 'error'

export interface ToastMessage {
  id: number
  tone: ToastTone
  title?: string
  message: string
  durationMs: number
}

const toasts = ref<ToastMessage[]>([])
let nextId = 1

function push(tone: ToastTone, message: string, options: { title?: string; durationMs?: number } = {}): number {
  const id = nextId++
  const durationMs = options.durationMs ?? (tone === 'error' ? 5500 : tone === 'warning' ? 4500 : 3200)
  const item: ToastMessage = {
    id,
    tone,
    title: options.title,
    message,
    durationMs,
  }
  toasts.value = [...toasts.value.slice(-4), item]
  return id
}

function dismiss(id: number): void {
  toasts.value = toasts.value.filter(t => t.id !== id)
}

export function useToast() {
  return {
    toasts: readonly(toasts),
    show: push,
    success: (message: string, title?: string) => push('success', message, { title }),
    info: (message: string, title?: string) => push('info', message, { title }),
    warning: (message: string, title?: string) => push('warning', message, { title }),
    error: (message: string, title?: string) => push('error', message, { title }),
    dismiss,
  }
}
