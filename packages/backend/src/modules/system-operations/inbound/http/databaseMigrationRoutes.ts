// RFC-349 — HTTP adapter over the database-migration operation descriptors.

import type { Hono } from 'hono'
import { DATABASE_MIGRATION_SOURCE_TEXT_ROWS_SHOWN } from '@agent-workflow/shared'
import type { Actor } from '../../application/ports/actor'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import type {
  DirectAuthorityBinding,
  DirectCommandContextFactory,
  DirectQueryContextFactory,
} from '@/modules/identity-access/public/participants'
import type { DatabaseMigrationOperationDescriptors } from '../../application/operationDescriptors'
import { registerOperationRoute } from '@/platform/http/operationRoute'
import { safeJsonOrEmpty } from '@/platform/http/requestParsing'
import type { DatabaseMigrationArtifactView } from '@/modules/system-operations/public/types'

interface DatabaseMigrationRouteIdentityAccess {
  readonly contexts: DirectCommandContextFactory & DirectQueryContextFactory
  readonly directAuthority: DirectAuthorityBinding
}

function commandContext(identity: DatabaseMigrationRouteIdentityAccess, actor: Actor) {
  return identity.contexts.fromAuthority(
    identity.directAuthority.authorityForLegacyProjection(actor),
    'http',
  )
}

function queryContext(identity: DatabaseMigrationRouteIdentityAccess, actor: Actor) {
  return identity.contexts.queryFromAuthority(
    identity.directAuthority.authorityForLegacyProjection(actor),
    'http',
  )
}

function artifactResponse(output: DatabaseMigrationArtifactView): Response {
  return new Response(output.json, {
    headers: {
      'content-type': output.contentType,
      'content-length': String(output.byteLength),
      'content-disposition': `attachment; filename="${output.fileName}"`,
      etag: `"${output.fileDigest}"`,
      'x-agent-workflow-artifact-digest': output.digest,
    },
  })
}

export function mountDatabaseMigrationRoutes(
  app: Hono,
  operations: DatabaseMigrationOperationDescriptors,
  identity: DatabaseMigrationRouteIdentityAccess,
): void {
  registerOperationRoute(app, {
    descriptor: operations.overview,
    method: 'GET',
    path: '/api/database',
    tokenAccess: 'allow',
    decode: () => ({}),
    context: (c) => queryContext(identity, requestPrincipalOf<Actor>(c)),
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: operations.preflight,
    method: 'POST',
    path: '/api/database/migrations/preflight',
    tokenAccess: 'allow',
    decode: (c) => safeJsonOrEmpty(c.req.raw),
    context: (c) => commandContext(identity, requestPrincipalOf<Actor>(c)),
    // The rows found can be very many; the whole list is for `db preflight --json`.
    encode: (c, { sourceText, ...output }) =>
      c.json({
        ...output,
        sourceText: {
          ...sourceText,
          rows: sourceText.rows.slice(0, DATABASE_MIGRATION_SOURCE_TEXT_ROWS_SHOWN),
        },
      }),
  })
  registerOperationRoute(app, {
    descriptor: operations.list,
    method: 'GET',
    path: '/api/database/migrations',
    tokenAccess: 'allow',
    decode: () => ({}),
    context: (c) => queryContext(identity, requestPrincipalOf<Actor>(c)),
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: operations.start,
    method: 'POST',
    path: '/api/database/migrations',
    tokenAccess: 'allow',
    decode: (c) => safeJsonOrEmpty(c.req.raw),
    context: (c) => commandContext(identity, requestPrincipalOf<Actor>(c)),
    encode: (c, output) => c.json(output, 202),
  })
  registerOperationRoute(app, {
    descriptor: operations.get,
    method: 'GET',
    path: '/api/database/migrations/:id',
    tokenAccess: 'allow',
    decode: (c) => ({ operationId: c.req.param('id') }),
    context: (c) => queryContext(identity, requestPrincipalOf<Actor>(c)),
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: operations.readArtifact,
    method: 'GET',
    path: '/api/database/migrations/:id/artifacts/:kind',
    tokenAccess: 'allow',
    decode: (c) => ({ operationId: c.req.param('id'), kind: c.req.param('kind') }),
    context: (c) => queryContext(identity, requestPrincipalOf<Actor>(c)),
    encode: (_c, output) => artifactResponse(output),
  })
  registerOperationRoute(app, {
    descriptor: operations.inspectLegacyTable,
    method: 'GET',
    path: '/api/database/migrations/:id/legacy/:table',
    tokenAccess: 'allow',
    decode: (c) => ({ operationId: c.req.param('id'), table: c.req.param('table') }),
    context: (c) => queryContext(identity, requestPrincipalOf<Actor>(c)),
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: operations.readLegacyChunk,
    method: 'GET',
    path: '/api/database/migrations/:id/legacy/:table/chunks/:chunk',
    tokenAccess: 'allow',
    decode: (c) => ({
      operationId: c.req.param('id'),
      table: c.req.param('table'),
      chunkIndex: Number(c.req.param('chunk')),
    }),
    context: (c) => queryContext(identity, requestPrincipalOf<Actor>(c)),
    encode: (_c, output) => artifactResponse(output),
  })
  registerOperationRoute(app, {
    descriptor: operations.resume,
    method: 'POST',
    path: '/api/database/migrations/:id/resume',
    tokenAccess: 'allow',
    decode: (c) => ({ operationId: c.req.param('id') }),
    context: (c) => commandContext(identity, requestPrincipalOf<Actor>(c)),
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: operations.cancel,
    method: 'POST',
    path: '/api/database/migrations/:id/cancel',
    tokenAccess: 'allow',
    decode: (c) => ({ operationId: c.req.param('id') }),
    context: (c) => commandContext(identity, requestPrincipalOf<Actor>(c)),
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: operations.rollback,
    method: 'POST',
    path: '/api/database/migrations/:id/rollback',
    tokenAccess: 'allow',
    decode: (c) => ({ operationId: c.req.param('id') }),
    context: (c) => commandContext(identity, requestPrincipalOf<Actor>(c)),
    encode: (c, output) => c.json(output),
  })
  registerOperationRoute(app, {
    descriptor: operations.finalize,
    method: 'POST',
    path: '/api/database/migrations/:id/finalize',
    tokenAccess: 'allow',
    decode: (c) => ({ operationId: c.req.param('id') }),
    context: (c) => commandContext(identity, requestPrincipalOf<Actor>(c)),
    encode: (c, output) => c.json(output),
  })
}
