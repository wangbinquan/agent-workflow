// RFC-691 T1b-5: Fail-closed scoped process.env mutation helpers for shared backend test batches.
//
// Enforces two independent guard rails:
//   1. Static AST gate (`backendBatchPurityAnalyzer.ts`): only literal, non-reserved keys may be
//      written via `useScopedEnv()` (declared at module/describe top-level, mutated in test/hook)
//      or `withScopedEnv(patch, fn)` (called in test/hook), never in files using `.concurrent`.
//   2. Runtime gate (`setup.ts`): every `afterEach` first asserts `getActiveWithScopedEnvDepth() === 0`
//      (catching un-awaited `withScopedEnv` calls), then invokes `restoreAllUseScopedEnv()` before
//      restoring the baseline process.env snapshot.
import { afterEach } from 'bun:test'

export const SCOPED_ENV_RESERVED_PREFIXES = [
  'AW_TEST_',
  'AGENT_WORKFLOW_TEST_',
  'AW_RELEASE_',
  'AW_BACKEND_CLI_',
  'AW_OP_SOURCE_',
  'AW_V3_HISTORY_',
  'RFC357_',
  'RFC359_',
  'BUN_',
  'NODE_',
] as const

export const SCOPED_ENV_RESERVED_KEYS: ReadonlySet<string> = new Set([
  'CI',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'HOME',
  'PATH',
])

export function isReservedScopedEnvKey(key: string): boolean {
  if (SCOPED_ENV_RESERVED_KEYS.has(key)) return true
  return SCOPED_ENV_RESERVED_PREFIXES.some((prefix) => key.startsWith(prefix))
}

function assertAllowedScopedEnvKey(key: string): void {
  if (key.length === 0 || isReservedScopedEnvKey(key)) {
    throw new Error(
      `scopedEnv refuses to mutate reserved or empty environment variable: ${JSON.stringify(key)}`,
    )
  }
}

export type ScopedEnvPatch = Readonly<Record<string, string | undefined>>

export interface ScopedEnvHandle {
  set(key: string, value: string | undefined): void
  unset(key: string): void
  apply(patch: ScopedEnvPatch): void
  restore(): void
}

let activeWithScopedEnvDepth = 0
const activeUseScopedEnvHandles = new Set<ScopedEnvHandle>()

export function getActiveWithScopedEnvDepth(): number {
  return activeWithScopedEnvDepth
}

export function restoreAllUseScopedEnv(): void {
  for (const handle of activeUseScopedEnvHandles) {
    handle.restore()
  }
}

function applyRawEnvValue(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

export function withScopedEnv<T>(patch: ScopedEnvPatch, fn: () => Promise<T>): Promise<T>
export function withScopedEnv<T>(patch: ScopedEnvPatch, fn: () => T): T
export function withScopedEnv<T>(patch: ScopedEnvPatch, fn: () => T | Promise<T>): T | Promise<T> {
  const entries = Object.entries(patch)
  for (const [key] of entries) assertAllowedScopedEnvKey(key)
  const saved: Array<[string, string | undefined]> = entries.map(([key]) => [
    key,
    Object.hasOwn(process.env, key) ? process.env[key] : undefined,
  ])
  for (const [key, value] of entries) applyRawEnvValue(key, value)
  activeWithScopedEnvDepth += 1
  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    activeWithScopedEnvDepth = Math.max(0, activeWithScopedEnvDepth - 1)
    for (let i = saved.length - 1; i >= 0; i -= 1) {
      const [key, prev] = saved[i]!
      applyRawEnvValue(key, prev)
    }
  }
  try {
    const result = fn()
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

export function useScopedEnv(): ScopedEnvHandle {
  const saved = new Map<string, string | undefined>()
  const handle: ScopedEnvHandle = {
    set(key: string, value: string | undefined): void {
      assertAllowedScopedEnvKey(key)
      if (!saved.has(key)) {
        saved.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined)
      }
      applyRawEnvValue(key, value)
    },
    unset(key: string): void {
      handle.set(key, undefined)
    },
    apply(patch: ScopedEnvPatch): void {
      const entries = Object.entries(patch)
      for (const [key] of entries) assertAllowedScopedEnvKey(key)
      for (const [key, value] of entries) {
        handle.set(key, value)
      }
    },
    restore(): void {
      if (saved.size === 0) return
      const entries = [...saved.entries()]
      saved.clear()
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const [key, prev] = entries[i]!
        applyRawEnvValue(key, prev)
      }
    },
  }
  activeUseScopedEnvHandles.add(handle)
  afterEach(() => {
    handle.restore()
  })
  return handle
}
