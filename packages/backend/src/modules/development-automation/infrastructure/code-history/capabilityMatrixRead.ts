// RFC-359 W12 — one capability matrix reader for both database clients.
//
// RFC-741: one statement on one table, however many cells the repository has.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { asc, eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { CapabilityMatrixReadPort } from '@/modules/development-automation/application/ports/code-history/capabilityMatrixRead'

export function createCapabilityMatrixRead(db: PersistenceDb): CapabilityMatrixReadPort {
  return {
    async loadForRepo(repoId) {
      const { repoCapabilityConfig } = tablesOf(db)
      return await db
        .select({
          repoId: repoCapabilityConfig.repoId,
          capability: repoCapabilityConfig.capability,
          templateId: repoCapabilityConfig.templateId,
          enabled: repoCapabilityConfig.enabled,
        })
        .from(repoCapabilityConfig)
        .where(eq(repoCapabilityConfig.repoId, repoId))
        .orderBy(asc(repoCapabilityConfig.capability))
    },
  }
}
