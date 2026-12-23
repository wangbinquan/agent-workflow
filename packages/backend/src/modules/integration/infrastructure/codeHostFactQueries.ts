// RFC-655 (RFC-294 S17 batch 2) — the code-host facts the capability matrix reads: the enabled webhook endpoints, the
// code-host connections and one endpoint's `code-round` triggers. Integration owns the three tables; the three statements
// moved here verbatim from the matrix's own reads. Bootstrap builds this read on the root handle and hands it to
// development-automation's `code-history` family (code-capability until RFC-732), which declares the ports it needs
// (`RepoEndpointReadPort`, `CodeRoundTriggerReadPort`) and imports nothing from here.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, asc, eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export function createCodeHostFactQueries(db: PersistenceDb) {
  return Object.freeze({
    /** The enabled webhook endpoints (disabled ones are not an identity a repository can be keyed to). */
    async listEnabledEndpoints() {
      const { webhookEndpoints } = tablesOf(db)
      return await db
        .select({ id: webhookEndpoints.id, provider: webhookEndpoints.provider })
        .from(webhookEndpoints)
        .where(eq(webhookEndpoints.enabled, true))
    },
    /** Every configured code-host connection, without its token. */
    async listConnections() {
      const { codeHostConnections } = tablesOf(db)
      return await db
        .select({
          provider: codeHostConnections.provider,
          baseUrl: codeHostConnections.baseUrl,
          repositoryUrlPrefixesJson: codeHostConnections.repositoryUrlPrefixesJson,
        })
        .from(codeHostConnections)
    },
    /** One endpoint's `code-round` triggers, enabled or not, oldest first (the matrix takes the first that fits). */
    async listCodeRoundTriggers(endpointId: string) {
      const { webhookTriggers } = tablesOf(db)
      return await db
        .select({
          id: webhookTriggers.id,
          launchRefId: webhookTriggers.launchRefId,
          repoScope: webhookTriggers.repoScope,
          eventTypes: webhookTriggers.eventTypes,
        })
        .from(webhookTriggers)
        .where(
          and(
            eq(webhookTriggers.endpointId, endpointId),
            eq(webhookTriggers.launchKind, 'code-round'),
          ),
        )
        .orderBy(asc(webhookTriggers.createdAt), asc(webhookTriggers.id))
    },
  })
}
