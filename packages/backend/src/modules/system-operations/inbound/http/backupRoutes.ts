// POST /api/backup — produce a tarball under ~/.agent-workflow/backups/.
// The Settings page "Export backup" button calls this. GET /api/backup lists the hosted catalog (hosted deployments);
// RFC-716: GET /api/backup/local lists a standalone installation's local catalog.
// RFC-718: DELETE /api/backup/:backupId deletes a completed hosted backup (hosted deployments only).

import type { Hono } from 'hono'
import type { Actor } from '../../application/ports/actor'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import type {
  DirectAuthorityBinding,
  DirectCommandContextFactory,
  DirectQueryContextFactory,
} from '@/modules/identity-access/public/participants'
import type { SystemOperationDescriptors } from '../../application/operationDescriptors'
import { registerOperationRoute } from '@/platform/http/operationRoute'
import { safeJsonOrThrowInvalid } from '@/platform/http/requestParsing'
import { ValidationError } from '@/platform/errors/domainErrors'
import { z } from 'zod'

interface BackupRouteSystemOperations {
  readonly operations: Pick<
    SystemOperationDescriptors,
    | 'requestBackup'
    | 'hostedBackupCatalog'
    | 'verifyHostedBackup'
    | 'deleteHostedBackup'
    | 'localBackupCatalog'
  >
}

interface BackupRouteIdentityAccess {
  readonly contexts: DirectCommandContextFactory & DirectQueryContextFactory
  readonly directAuthority: DirectAuthorityBinding
}

export function mountBackupRoutes(
  app: Hono,
  systemOperations: BackupRouteSystemOperations,
  identityAccess: BackupRouteIdentityAccess,
): void {
  // Standalone keeps its original contract: the body is not read and an
  // HTTP-requested backup never captures worktrees (only the scheduled one
  // does). A hosted deployment — the one whose backups have a catalog — decodes
  // the request, so an explicit worktree request reaches its refusal (RFC-370
  // v3 V5, C10).
  const hosted = systemOperations.operations.hostedBackupCatalog !== undefined
  registerOperationRoute(app, {
    descriptor: systemOperations.operations.requestBackup,
    method: 'POST',
    path: '/api/backup',
    executionGroup: 'maintenance',
    tokenAccess: 'allow',
    decode: hosted
      ? async (c) => {
          const parsed = z
            .object({ includeWorktrees: z.boolean().default(false) })
            .strict()
            .safeParse(c.req.raw.body === null ? {} : await safeJsonOrThrowInvalid(c.req.raw))
          if (!parsed.success)
            throw new ValidationError('backup-invalid', 'invalid backup payload', {
              issues: parsed.error.issues,
            })
          return parsed.data
        }
      : () => ({ includeWorktrees: false }),
    context: (c) =>
      identityAccess.contexts.fromAuthority(
        identityAccess.directAuthority.authorityForLegacyProjection(requestPrincipalOf<Actor>(c)),
        'http',
      ),
    encode: (c, output) => c.json(output),
  })
  if (systemOperations.operations.hostedBackupCatalog)
    registerOperationRoute(app, {
      descriptor: systemOperations.operations.hostedBackupCatalog,
      method: 'GET',
      path: '/api/backup',
      tokenAccess: 'allow',
      decode: () => ({}),
      context: (c) =>
        identityAccess.contexts.queryFromAuthority(
          identityAccess.directAuthority.authorityForLegacyProjection(requestPrincipalOf<Actor>(c)),
          'http',
        ),
      encode: (c, output) => c.json(output),
    })
  // RFC-716: a standalone daemon lists its local catalog on its own route with its own contract. Not `GET /api/backup`:
  // the platform's operation catalog binds one route to one operation for the whole process, and that route is the
  // hosted catalog's (CI's shared test process composed both deployments and tripped over it).
  if (systemOperations.operations.localBackupCatalog)
    registerOperationRoute(app, {
      descriptor: systemOperations.operations.localBackupCatalog,
      method: 'GET',
      path: '/api/backup/local',
      tokenAccess: 'allow',
      decode: () => ({}),
      context: (c) =>
        identityAccess.contexts.queryFromAuthority(
          identityAccess.directAuthority.authorityForLegacyProjection(requestPrincipalOf<Actor>(c)),
          'http',
        ),
      encode: (c, output) => c.json(output),
    })
  // RFC-718: the hosted delete is a fenced write (standby answers 503 like a new backup does); a standalone daemon has
  // no such route (its local catalog is files, `agent-workflow backup` and RFC-716's sweep manage them).
  if (systemOperations.operations.deleteHostedBackup)
    registerOperationRoute(app, {
      descriptor: systemOperations.operations.deleteHostedBackup,
      method: 'DELETE',
      path: '/api/backup/:backupId',
      executionGroup: 'maintenance',
      tokenAccess: 'allow',
      decode: (c) => ({ backupId: c.req.param('backupId') }),
      context: (c) =>
        identityAccess.contexts.fromAuthority(
          identityAccess.directAuthority.authorityForLegacyProjection(requestPrincipalOf<Actor>(c)),
          'http',
        ),
      encode: (c, output) => c.json(output),
    })
  if (systemOperations.operations.verifyHostedBackup)
    registerOperationRoute(app, {
      descriptor: systemOperations.operations.verifyHostedBackup,
      method: 'POST',
      path: '/api/backup/:backupId/verify',
      tokenAccess: 'allow',
      decode: (c) => ({ backupId: c.req.param('backupId') }),
      context: (c) =>
        identityAccess.contexts.queryFromAuthority(
          identityAccess.directAuthority.authorityForLegacyProjection(requestPrincipalOf<Actor>(c)),
          'http',
        ),
      encode: (c, output) => c.json(output),
    })
}
