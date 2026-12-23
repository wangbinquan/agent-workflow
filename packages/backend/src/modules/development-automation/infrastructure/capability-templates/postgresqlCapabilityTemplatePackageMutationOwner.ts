import { tablesOf } from '@/platform/persistence/sessionTables'
import { eq } from 'drizzle-orm'

import { prepareCapabilityTemplatePackageWrite } from '../../application/capability-templates/capabilityTemplateOperations'
import type { CapabilityTemplateRecord } from '../../application/ports/capability-templates/capabilityTemplatePersistence'
import { createCapabilityTemplatePersistence } from './capabilityTemplatePersistence'
import { createPostgresqlCapabilityTemplatePackageCommit } from './capabilityTemplatePackageCommit'
import { createCapabilityTemplatePackageRows } from './capabilityTemplateCatalogRows'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { CapabilityTemplatePackageMutationOwner } from '../../application/adapters/resource-catalog-adapter'
import { ValidationError } from '@/platform/errors/domainErrors'

type CapabilityTemplateOwnerPrepareContext = Parameters<
  CapabilityTemplatePackageMutationOwner['prepareOwnerNative']
>[0]
type CapabilityTemplateOwnerPrepareRequest = Parameters<
  CapabilityTemplatePackageMutationOwner['prepareOwnerNative']
>[1]
type CapabilityTemplateOwnerCommitContext = Parameters<
  CapabilityTemplatePackageMutationOwner['commitOwnerNativeInTransaction']
>[1]
type CapabilityTemplateOwnerCommitRequest = Parameters<
  CapabilityTemplatePackageMutationOwner['commitOwnerNativeInTransaction']
>[2]

async function ownerNameExists(
  transaction: PersistenceTx,
  input: {
    readonly ownerUserId: string | null
    readonly name: string
    readonly excludeId: string | null
  },
): Promise<boolean> {
  const { capabilityTemplates } = tablesOf(transaction)
  const rows = await transaction
    .select({ id: capabilityTemplates.id, ownerUserId: capabilityTemplates.ownerUserId })
    .from(capabilityTemplates)
    .where(eq(capabilityTemplates.name, input.name))
  return rows.some((row) => row.ownerUserId === input.ownerUserId && row.id !== input.excludeId)
}

/**
 * The capability templates' owner-native arm for the PostgreSQL ResourcePackage
 * transaction. Preparation freezes the existing owner row; final payload
 * normalization, privilege checks, uniqueness and the write all execute
 * against the aggregate's reserved transaction. RFC-667: the arm also carries
 * the template rows the package reads and the apply reader take (on the
 * caller's handle).
 */
export function createPostgresqlCapabilityTemplatePackageMutationOwner(input: {
  readonly db: PersistenceDb
  readonly now?: () => number
}): CapabilityTemplatePackageMutationOwner {
  const persistence = createCapabilityTemplatePersistence(input.db)
  const now = input.now ?? Date.now
  const preparedStates = new WeakMap<object, CapabilityTemplateRecord | null>()
  return Object.freeze({
    ...createCapabilityTemplatePackageRows(),
    async prepareOwnerNative(
      _context: CapabilityTemplateOwnerPrepareContext,
      request: CapabilityTemplateOwnerPrepareRequest,
    ) {
      const update = request.mutation.kind.endsWith('-update')
      const existing = update ? await persistence.load(request.resourceId) : null
      if (update && existing === null) {
        throw new ValidationError(
          'capability-template-not-found',
          `template '${request.resourceId}' no longer exists`,
        )
      }
      const token = Object.freeze({ kind: 'capability-template-package-owner-state' as const })
      preparedStates.set(token, existing)
      return token
    },
    async commitOwnerNativeInTransaction(
      transaction: PersistenceTx,
      context: CapabilityTemplateOwnerCommitContext,
      request: CapabilityTemplateOwnerCommitRequest,
    ) {
      if (typeof request.prepared !== 'object' || request.prepared === null) {
        throw new Error('capability-template-package-owner-state-invalid')
      }
      const existing = preparedStates.get(request.prepared)
      if (!preparedStates.has(request.prepared)) {
        throw new Error('capability-template-package-owner-state-invalid')
      }
      const prepared = await prepareCapabilityTemplatePackageWrite({
        actor: context.actor,
        raw: request.payload,
        resourceId: request.resourceId,
        existing: existing ?? null,
        nameExists: (candidate) => ownerNameExists(transaction, candidate),
        now: now(),
      })
      await createPostgresqlCapabilityTemplatePackageCommit(transaction).commit(prepared)
    },
  })
}
