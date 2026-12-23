// RFC-735 — what the running application declares about one route, looked up in the lists production reads.
import { allRouteMeta, type RouteMeta } from '@/platform/http/routeRegistry'
import { allOperationRoutes } from '@/platform/operations/catalog'
import type { OperationId } from '@/platform/operations/contracts'

/** The declaration registered for exactly this method and path template (the start-up coverage check reads the same list). */
export function routeDeclaration(method: string, path: string): RouteMeta | undefined {
  return allRouteMeta().find((meta) => meta.method === method && meta.path === path)
}

/** The operation a mounted route terminates (the API document reads the same list); throws when no route has that path. */
export function routeOperationId(method: string, path: string): OperationId {
  const route = allOperationRoutes().find((entry) => entry.method === method && entry.path === path)
  if (route === undefined) throw new Error(`no operation is mounted for ${method} ${path}`)
  return route.operationId
}
