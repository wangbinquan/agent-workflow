// RFC-696 T2c: Fail-closed scoped route metadata + operation catalog isolation helper.
// Atomically snapshots and restores BOTH `routeRegistry` AND `OperationCatalog` so tests that
// reset or register routes can run inside backend shared batches with zero cross-file leakage.
import { registerEndpointRoute } from '@/platform/http/endpointRoute'
import {
  captureRouteMetaRegistryForTests,
  registerRoute,
  restoreRouteMetaRegistryForTests,
  type RouteMetaRegistrySnapshot,
} from '@/platform/http/routeRegistry'
import {
  captureOperationCatalogForTests,
  restoreOperationCatalogForTests,
  type OperationCatalogTestCheckpoint,
} from '@/platform/operations/catalog'
import type { OperationId } from '@/platform/operations/contracts'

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

/**
 * Forget every route, as before an application is built: both registries lose their routes and the catalog loses the
 * declarations it derived from them. Static operation declarations and MCP bindings stay.
 */
function forgetRoutes(): void {
  const catalog = captureOperationCatalogForTests()
  const derived = new Set(catalog.routeDerivedDeclarationIds)
  const isStatic = (entry: readonly [string, { readonly id: OperationId }]): boolean =>
    !derived.has(entry[1].id)
  restoreRouteMetaRegistryForTests({ entries: [] })
  restoreOperationCatalogForTests({
    ...catalog,
    declarationsById: catalog.declarationsById.filter(isStatic),
    declarationsByRoute: catalog.declarationsByRoute.filter(isStatic),
    routeDerivedDeclarationIds: [],
    routesById: [],
    routesByKey: [],
  })
}

export interface ScopedRouteRegistryHandle {
  readonly registerRoute: typeof registerRoute
  /** RFC-743: a route with a shared contract. */
  readonly registerEndpointRoute: typeof registerEndpointRoute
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
    forgetRoutes()
  }
  return {
    registerRoute,
    registerEndpointRoute,
    reset(): void {
      forgetRoutes()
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
