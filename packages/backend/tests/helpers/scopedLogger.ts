// RFC-700 T3a: Fail-closed scoped logger mutation helper for shared backend test batches.
//
// Enforces two independent guard rails:
//   1. Static AST gate (`backendBatchPurityAnalyzer.ts`): tests in shared pools may only mutate
//      process-global logger configuration (`configureLogger`, `setLoggerStdoutWriterForTest`,
//      `resetLoggerForTest`) via `useScopedLogger()` or `withScopedLogger(fn)` inside tests,
//      `beforeEach`/`afterEach`, or non-exported local helpers invoked only from them, and never
//      in files using `.concurrent`.
//   2. Runtime gate (`setup.ts`): self-registers via `Symbol.for('agent-workflow.backendTestSetup.afterEachHooks')`
//      with 0ms preload overhead for tests that do not import it. Every `afterEach` asserts
//      `getActiveWithScopedLoggerDepth() === 0` (catching un-awaited async `withScopedLogger`)
//      and restores the logger to defaults via `resetLoggerForTest()`.
import {
  configureLogger,
  resetLoggerForTest,
  setLoggerStdoutWriterForTest,
  type LogLevel,
} from '@/platform/logging/logger'

export interface ScopedLoggerConfigureOptions {
  readonly level?: LogLevel
  readonly logFile?: string | null
  readonly jsonMode?: boolean
}

export type ScopedLoggerStdoutWriter = (line: string) => void

export interface ScopedLoggerHandle {
  configure(opts: ScopedLoggerConfigureOptions): void
  setStdoutWriter(writer: ScopedLoggerStdoutWriter): void
  reset(): void
  restore(): void
}

let activeWithScopedLoggerDepth = 0
let loggerDirty = false

export function getActiveWithScopedLoggerDepth(): number {
  return activeWithScopedLoggerDepth
}

export function restoreAllUseScopedLoggers(): void {
  if (!loggerDirty) return
  loggerDirty = false
  resetLoggerForTest()
}

function createHandle(markDirtyOnMutate: boolean): ScopedLoggerHandle {
  return {
    configure(opts: ScopedLoggerConfigureOptions): void {
      if (markDirtyOnMutate) loggerDirty = true
      configureLogger(opts)
    },
    setStdoutWriter(writer: ScopedLoggerStdoutWriter): void {
      if (markDirtyOnMutate) loggerDirty = true
      setLoggerStdoutWriterForTest(writer)
    },
    reset(): void {
      if (markDirtyOnMutate) loggerDirty = true
      resetLoggerForTest()
    },
    restore(): void {
      loggerDirty = false
      resetLoggerForTest()
    },
  }
}

/**
 * Acquire a scoped handle for logger test mutations. Any `configure` / `setStdoutWriter` /
 * `reset` call marks the logger dirty and is automatically restored to defaults by `setup.ts`
 * `afterEach` (or immediately via `.restore()`).
 */
export function useScopedLogger(options?: { readonly reset?: boolean }): ScopedLoggerHandle {
  if (options?.reset) {
    loggerDirty = true
    resetLoggerForTest()
  }
  return createHandle(true)
}

/**
 * Run `fn` with a scoped logger handle and deterministically reset the global logger in `finally`
 * (supporting both sync and async callbacks).
 */
export function withScopedLogger<T>(
  fn: (logger: ScopedLoggerHandle) => Promise<T>,
  options?: { readonly reset?: boolean },
): Promise<T>
export function withScopedLogger<T>(
  fn: (logger: ScopedLoggerHandle) => T,
  options?: { readonly reset?: boolean },
): T
export function withScopedLogger<T>(
  fn: (logger: ScopedLoggerHandle) => T | Promise<T>,
  options?: { readonly reset?: boolean },
): T | Promise<T> {
  if (options?.reset) {
    resetLoggerForTest()
  }
  const handle = createHandle(false)
  activeWithScopedLoggerDepth += 1
  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    activeWithScopedLoggerDepth = Math.max(0, activeWithScopedLoggerDepth - 1)
    loggerDirty = false
    resetLoggerForTest()
  }
  try {
    const result = fn(handle)
    if (
      result !== null &&
      (typeof result === 'object' || typeof result === 'function') &&
      typeof (result as PromiseLike<T>).then === 'function'
    ) {
      return (result as Promise<T>).finally(restore)
    }
    restore()
    return result
  } catch (error) {
    restore()
    throw error
  }
}

// Self-register with `packages/backend/tests/setup.ts` only when this helper is loaded.
const SETUP_AFTER_EACH_HOOKS_KEY = Symbol.for('agent-workflow.backendTestSetup.afterEachHooks')
{
  const holder = globalThis as Record<PropertyKey, unknown>
  let hooks = holder[SETUP_AFTER_EACH_HOOKS_KEY] as
    | Array<{ name: string; checkDanglingDepth?(): number; cleanup(): void }>
    | undefined
  if (hooks === undefined) {
    hooks = []
    holder[SETUP_AFTER_EACH_HOOKS_KEY] = hooks
  }
  if (!hooks.some((h) => h.name === 'withScopedLogger')) {
    hooks.push({
      name: 'withScopedLogger',
      checkDanglingDepth: getActiveWithScopedLoggerDepth,
      cleanup: restoreAllUseScopedLoggers,
    })
  }
}
