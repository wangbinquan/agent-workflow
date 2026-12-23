// What answers a request no route took (RFC-734, from `server.ts`): the JSON 404 and, in a compiled binary, the web page.
import type { Context, Handler } from 'hono'
import {
  getEmbeddedFrontendResponse,
  type EmbeddedAssetLookup,
} from '@/platform/embedded/embeddedFiles'

/** Mounted as the application's `notFound`. */
export function routeNotFound(c: Context): Response {
  return c.json({ ok: false, code: 'route-not-found', message: `no route for ${c.req.path}` }, 404)
}

/**
 * The page a compiled binary carries, mounted as the last GET so that it only sees what no route answered. A path of the
 * API or of the socket endpoints stays a JSON 404; everything else gets its file, or the page itself, which routes on the
 * client. `marker` states the deployment to the page (null for a standalone one).
 */
export function createEmbeddedPageHandler(
  marker: string | null,
  lookup?: EmbeddedAssetLookup,
): Handler {
  return async (c) => {
    if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/ws/')) return routeNotFound(c)
    return (await getEmbeddedFrontendResponse(c.req.path, lookup, marker)) ?? routeNotFound(c)
  }
}
