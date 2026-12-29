type PromiseWithResolvers = PromiseConstructor & {
  withResolvers?: <T>() => {
    promise: Promise<T>
    resolve: (value: T | PromiseLike<T>) => void
    reject: (reason?: unknown) => void
  }
}

type ArrayPrototypeWithToSpliced = typeof Array.prototype & {
  toSpliced?: <T>(this: readonly T[], start: number, deleteCount?: number, ...items: T[]) => T[]
}

type AbortSignalWithAny = {
  any?: (signals: AbortSignal[]) => AbortSignal
}

export {}

// PDF.js uses these Chrome 110+/116+/119+ APIs in both the extension page and the PDF worker.
const promiseConstructor: PromiseWithResolvers = Promise
if (typeof promiseConstructor.withResolvers !== 'function') {
  Object.defineProperty(promiseConstructor, 'withResolvers', {
    configurable: true,
    writable: true,
    value: function withResolvers<T>(this: PromiseConstructor) {
      let resolve!: (value: T | PromiseLike<T>) => void
      let reject!: (reason?: unknown) => void
      const promise = new this<T>((onResolve, onReject) => {
        resolve = onResolve
        reject = onReject
      })
      return { promise, resolve, reject }
    },
  })
}

const arrayPrototype: ArrayPrototypeWithToSpliced = Array.prototype
if (typeof arrayPrototype.toSpliced !== 'function') {
  Object.defineProperty(Array.prototype, 'toSpliced', {
    configurable: true,
    writable: true,
    value: function toSpliced<T>(this: readonly T[], start: number, deleteCount?: number, ...items: T[]): T[] {
      const copy = Array.from(this)
      if (arguments.length === 0) return copy
      if (arguments.length === 1) {
        copy.splice(start)
      } else {
        copy.splice(start, deleteCount ?? 0, ...items)
      }
      return copy
    },
  })
}

if (typeof AbortSignal !== 'undefined') {
  const abortSignalConstructor: AbortSignalWithAny = AbortSignal
  if (typeof abortSignalConstructor.any !== 'function') {
    Object.defineProperty(AbortSignal, 'any', {
      configurable: true,
      writable: true,
      value: function any(signals: Iterable<AbortSignal>): AbortSignal {
        const controller = new AbortController()
        const list = Array.from(signals)
        for (const signal of list) {
          if (signal.aborted) {
            controller.abort(signal.reason)
            return controller.signal
          }
        }
        const cleanups: Array<() => void> = []
        const cleanupAll = () => {
          while (cleanups.length > 0) {
            const fn = cleanups.pop()
            if (fn) fn()
          }
        }
        for (const signal of list) {
          const onAbort = () => {
            cleanupAll()
            if (!controller.signal.aborted) {
              controller.abort(signal.reason)
            }
          }
          signal.addEventListener('abort', onAbort, { once: true })
          cleanups.push(() => signal.removeEventListener('abort', onAbort))
        }
        return controller.signal
      },
    })
  }
}
