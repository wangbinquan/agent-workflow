// /api/restore — RFC-213 PR-1b UI path.
//
// Upload a backup tarball; validate it to the SAME depth the boot apply will
// enforce (impl-gate P1-1); STAGE it (never hot-swap the live DB). The daemon
// applies it on the next boot (before openDb), so the user must restart to
// complete the restore. This mirrors the CLI `restore --stage`.
//
// Impl-gate P1-5 (2026-07-22): the armed state is visible and cancelable —
// GET  /api/restore/pending  → { pending, failed[] }
// DELETE /api/restore/pending → dis-arm
// All three endpoints require `backup:run`: a restore rolls back the WHOLE
// instance (every user's tasks/resources), which is not a member-level power.

import type { Hono } from 'hono'
import type { Actor } from '../../application/ports/actor'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import type {
  DirectAuthorityBinding,
  DirectCommandContextFactory,
  DirectQueryContextFactory,
} from '@/modules/identity-access/public/participants'
import type { SystemOperationDescriptors } from '../../application/operationDescriptors'
import { SOURCE_VERSION_UNSUPPORTED } from '../../domain/epochSwitch/upgradeFloor'
import type { RestoreArtifactRef } from '@/modules/system-operations/public/types'
import { registerOperationRoute } from '@/platform/http/operationRoute'
import { DomainError } from '@/platform/errors/domainErrors'

interface RestoreRouteSystemOperations {
  readonly operations: Pick<
    SystemOperationDescriptors,
    'getRecoveryStatus' | 'cancelStagedRestore' | 'stageRestore'
  >
  readonly artifacts: {
    ingestHttpUpload(upload: { arrayBuffer(): Promise<ArrayBuffer> }): Promise<RestoreArtifactRef>
  }
}

interface SystemOperationContextFactory {
  readonly contexts: DirectCommandContextFactory & DirectQueryContextFactory
  readonly directAuthority: DirectAuthorityBinding
}

/** What is wrong with the archive itself: the answer names it, so that the page can say it in the reader's language. */
const ABOUT_THE_ARCHIVE: readonly string[] = [
  'restore-artifact-damaged',
  SOURCE_VERSION_UNSUPPORTED,
]

export function mountRestoreRoutes(
  app: Hono,
  systemOperations: RestoreRouteSystemOperations,
  identityAccess: SystemOperationContextFactory,
): void {
  registerOperationRoute(app, {
    descriptor: systemOperations.operations.getRecoveryStatus,
    method: 'GET',
    path: '/api/restore/pending',
    tokenAccess: 'allow',
    decode: () => ({}),
    context: (c) => queryContext(identityAccess, requestPrincipalOf<Actor>(c)),
    encode: (c, output) => c.json(output),
  })

  registerOperationRoute(app, {
    descriptor: systemOperations.operations.cancelStagedRestore,
    method: 'DELETE',
    path: '/api/restore/pending',
    tokenAccess: 'allow',
    decode: () => ({}),
    context: (c) => commandContext(identityAccess, requestPrincipalOf<Actor>(c)),
    encode: (c, output) => c.json(output),
  })

  registerOperationRoute(app, {
    descriptor: systemOperations.operations.stageRestore,
    method: 'POST',
    path: '/api/restore',
    tokenAccess: 'allow',
    decode: async (c) => {
      let form: FormData
      try {
        form = await c.req.formData()
      } catch (err) {
        throw new Error(
          `failed to parse multipart body: ${err instanceof Error ? err.message : err}`,
        )
      }
      const file = form.get('file')
      if (file === null || typeof file === 'string') {
        throw new Error("multipart field 'file' (a backup .tar.gz) is required")
      }
      return {
        artifactRef: await systemOperations.artifacts.ingestHttpUpload(file),
        noSafetyBackup: false,
        noMigrate: false,
        skipIntegrityCheck: false,
      }
    },
    context: (c) => commandContext(identityAccess, requestPrincipalOf<Actor>(c)),
    encode: (c, output) =>
      c.json({
        status:
          output.outcome === 'duplicate' ? ('already-restored' as const) : ('staged' as const),
        direction: output.direction,
        operationId: output.operationId,
        message:
          output.outcome === 'duplicate'
            ? 'this backup was already restored onto the live generation; nothing was staged'
            : 'restart the daemon to apply the restore (agent-workflow stop && start)',
      }),
    // The legacy 400 body for every staging failure; RFC-715: a conflicting physical operation is a 409 that names it.
    // RFC-716, RFC-749: a damaged or too old archive keeps the 400 and also names its code (the body gains one field).
    mapError: (error, c) =>
      error instanceof DomainError && error.code === 'recovery-operation-open'
        ? c.json(
            {
              error: error.message,
              code: error.code,
              message: error.message,
              details: error.details,
            },
            409,
          )
        : error instanceof DomainError && ABOUT_THE_ARCHIVE.includes(error.code)
          ? c.json({ error: error.message, code: error.code }, 400)
          : c.json({ error: error instanceof Error ? error.message : String(error) }, 400),
  })
}

function commandContext(factory: SystemOperationContextFactory, actor: Actor) {
  return factory.contexts.fromAuthority(
    factory.directAuthority.authorityForLegacyProjection(actor),
    'http',
  )
}

function queryContext(factory: SystemOperationContextFactory, actor: Actor) {
  return factory.contexts.queryFromAuthority(
    factory.directAuthority.authorityForLegacyProjection(actor),
    'http',
  )
}
