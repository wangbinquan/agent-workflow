// RFC-696 T2c: Fail-closed scoped route metadata + operation catalog isolation helper.
// Atomically snapshots and restores BOTH `routeRegistry` AND `OperationCatalog` so tests that
// reset or register routes can run inside backend shared batches with zero cross-file leakage.
import {
  captureRouteMetaRegistryForTests,
  registerRoute,
  resetRouteMetaRegistry,
  restoreRouteMetaRegistryForTests,
  type RouteMetaRegistrySnapshot,
} from '@/platform/http/routeRegistry'
import {
  captureOperationCatalogForTests,
  restoreOperationCatalogForTests,
  type OperationCatalogTestCheckpoint,
} from '@/platform/operations/catalog'

interface RegistryFrame {
  readonly routeSnapshot: RouteMetaRegistrySnapshot
  readonly catalogSnapshot: OperationCatalogTestCheckpoint
  restored: boolean
}

const activeUseFrames: RegistryFrame[] = []
let activeWithScopedRouteRegistryDepth = 0

function captureFrame(): RegistryFrame {
  return {
    routeSnapshot: captureRouteMetaRegistryForTests(),
    catalogSnapshot: captureOperationCatalogForTests(),
    restored: false,
  }
}

function restoreFrame(frame: RegistryFrame): void {
  if (frame.restored) return
  frame.restored = true
  restoreRouteMetaRegistryForTests(frame.routeSnapshot)
  restoreOperationCatalogForTests(frame.catalogSnapshot)
}

export interface ScopedRouteRegistryHandle {
  readonly registerRoute: typeof registerRoute
  reset(): void
  restore(): void
}

/**
 * Snapshot both `routeRegistry` and `OperationCatalog` for the current test/`beforeEach`.
 * Automatically restored in LIFO order by `setup.ts` `afterEach` (or explicitly via `.restore()`).
 */
export function useScopedRouteRegistry(options?: {
  readonly reset?: boolean
}): ScopedRouteRegistryHandle {
  const frame = captureFrame()
  activeUseFrames.push(frame)
  if (options?.reset) {
    resetRouteMetaRegistry()
  }
  return {
    registerRoute,
    reset(): void {
      resetRouteMetaRegistry()
    },
    restore(): void {
      const idx = activeUseFrames.lastIndexOf(frame)
      if (idx !== -1) activeUseFrames.splice(idx, 1)
      restoreFrame(frame)
    },
  }
}

/**
 * Run `fn` against a checkpointed (and optionally reset) route + operation registry, restoring
 * both registries atomically in `finally`.
 */
export async function withScopedRouteRegistry<R>(
  fn: (registry: ScopedRouteRegistryHandle) => R | Promise<R>,
  options?: { readonly reset?: boolean },
): Promise<R> {
  const handle = useScopedRouteRegistry(options)
  activeWithScopedRouteRegistryDepth += 1
  try {
    return await fn(handle)
  } finally {
    activeWithScopedRouteRegistryDepth -= 1
    handle.restore()
  }
}

export function restoreAllUseScopedRouteRegistries(): void {
  while (activeUseFrames.length > 0) {
    restoreFrame(activeUseFrames.pop()!)
  }
}

export function getActiveWithScopedRouteRegistryDepth(): number {
  return activeWithScopedRouteRegistryDepth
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
  if (!hooks.some((h) => h.name === 'withScopedRouteRegistry')) {
    hooks.push({
      name: 'withScopedRouteRegistry',
      checkDanglingDepth: getActiveWithScopedRouteRegistryDepth,
      cleanup: restoreAllUseScopedRouteRegistries,
    })
  }
}
