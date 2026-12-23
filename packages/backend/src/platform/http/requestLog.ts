// One debug line per request, written once its answer is known (RFC-734, from `server.ts`).
import type { MiddlewareHandler } from 'hono'
import { createLogger } from '@/platform/logging/logger'

/** Mounted first, it times and reports everything behind it, the JSON 404 and the embedded page included. */
export function createRequestLogMiddleware(): MiddlewareHandler {
  const log = createLogger('http')
  return async (c, next) => {
    const started = performance.now()
    await next()
    const ms = Math.round(performance.now() - started)
    log.debug('req', { method: c.req.method, path: c.req.path, status: c.res.status, ms })
  }
}
