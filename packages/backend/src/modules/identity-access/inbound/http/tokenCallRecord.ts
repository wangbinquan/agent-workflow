// The REST half of the token-call audit (RFC-247): which answered requests leave a record. RFC-734 moved it here from
// `server.ts`, next to the authentication it depends on; the MCP half is the tool transport's (`platform/mcp/server.ts`).
import type { MiddlewareHandler } from 'hono'
import type { TokenCallAuditParticipant } from '../../application/tokenCallAudit'
import type { AuthenticatedAuthoritySnapshot } from '../../public/participants'
import type { DatabaseSourceWriteWindow } from '@/platform/contracts/databaseSourceWriteWindow'
import { takeDeleteSnapshot } from '@/platform/http/deleteSnapshot'
import { tryRequestPrincipalOf } from '@/platform/http/requestPrincipal'

export interface TokenCallRecordDependencies {
  readonly tokenCallAudit: Pick<TokenCallAuditParticipant, 'record'>
  readonly sourceWriteWindow: DatabaseSourceWriteWindow
}

/** Mounted behind authentication: a refused credential never gets here, so it leaves no record. */
export function createTokenCallRecordMiddleware(
  deps: TokenCallRecordDependencies,
): MiddlewareHandler {
  return async (c, next) => {
    await next()
    const actor = tryRequestPrincipalOf<AuthenticatedAuthoritySnapshot>(c)
    if (actor === null || actor.source !== 'pat' || c.req.path === '/api/mcp') return
    // RFC-349 T10: the migration-control path stays reachable while the source
    // is frozen, so this projection would be the request path's other writer.
    if (!deps.sourceWriteWindow.writable()) return
    void deps.tokenCallAudit.record({
      actor,
      channel: 'rest',
      method: c.req.method,
      path: c.req.path,
      statusCode: c.res.status,
      deletedSnapshot: takeDeleteSnapshot(c),
    })
  }
}
