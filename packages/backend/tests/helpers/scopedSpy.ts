// RFC-696 T2c: Fail-closed scoped `spyOn` helpers for backend shared-pool tests.
// Every spy created through `useScopedSpy` / `withScopedSpy` is deterministically restored in
// reverse LIFO order on scope exit or in `packages/backend/tests/setup.ts` `afterEach`.
import { spyOn } from 'bun:test'

type RestorableSpy = { mockRestore(): void }

interface ActiveSpyEntry {
  readonly spy: RestorableSpy
  restored: boolean
}

const activeUseSpies: ActiveSpyEntry[] = []
let activeWithScopedSpyDepth = 0

export interface ScopedSpyHandle {
  spy: typeof spyOn
  restore(): void
}

/**
 * Register a `spyOn` handle inside a test or `beforeEach` that is guaranteed to be restored in
 * reverse order either via `handle.restore()` or automatically by `setup.ts` `afterEach`.
 */
export function useScopedSpy(): ScopedSpyHandle {
  const owned: ActiveSpyEntry[] = []
  const spy = ((target: unknown, key: unknown) => {
    const created = spyOn(target as never, key as never) as unknown as RestorableSpy
    const entry: ActiveSpyEntry = { spy: created, restored: false }
    owned.push(entry)
    activeUseSpies.push(entry)
    return created
  }) as unknown as typeof spyOn
  return {
    spy,
    restore(): void {
      while (owned.length > 0) {
        const current = owned.pop()!
        if (current.restored) continue
        current.restored = true
        const idx = activeUseSpies.lastIndexOf(current)
        if (idx !== -1) activeUseSpies.splice(idx, 1)
        current.spy.mockRestore()
      }
    },
  }
}

/**
 * Execute `fn` with a scoped spy registry; guarantees LIFO restoration on sync/async completion
 * or throw, and enforces `getActiveWithScopedSpyDepth() === 0` in `setup.ts` `afterEach`.
 */
export async function withScopedSpy<R>(fn: (spies: ScopedSpyHandle) => R | Promise<R>): Promise<R> {
  const handle = useScopedSpy()
  activeWithScopedSpyDepth += 1
  try {
    return await fn(handle)
  } finally {
    activeWithScopedSpyDepth -= 1
    handle.restore()
  }
}

export function restoreAllUseScopedSpies(): void {
  while (activeUseSpies.length > 0) {
    const current = activeUseSpies.pop()!
    if (current.restored) continue
    current.restored = true
    current.spy.mockRestore()
  }
}

export function getActiveWithScopedSpyDepth(): number {
  return activeWithScopedSpyDepth
}
