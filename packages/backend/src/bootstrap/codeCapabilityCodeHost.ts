// RFC-655 (RFC-294 S17 batch 2) — code-capability's code-host ports, assembled from their owners' reads.
//
// The capability matrix needs facts three tables away from code-capability: integration's enabled webhook endpoints,
// code-host connections and `code-round` triggers, and source-control's repository URL. Code-capability declares the ports
// (`CodeCapabilityCodeHostPorts`); integration and source-control implement the reads on their own tables. The three
// contexts import none of each other — bootstrap binds them here, on the root handle, and the daemon's HTTP composition
// (and every test that composes the matrix) takes the record from this one function.

import type { CodeCapabilityCodeHostPorts } from '@/modules/code-capability/composition/historyQueries'
import { createCodeHostFactQueries } from '@/modules/integration/composition'
import { createRepositoryIdentityQueries } from '@/modules/source-control/composition'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export function composeCodeCapabilityCodeHostPorts(db: PersistenceDb): CodeCapabilityCodeHostPorts {
  const codeHostFacts = createCodeHostFactQueries(db)
  const repositories = createRepositoryIdentityQueries(db)
  return Object.freeze({
    endpoints: Object.freeze({
      listEnabledEndpoints: () => codeHostFacts.listEnabledEndpoints(),
      readRepoUrl: (repoId: string) => repositories.redactedUrl(repoId),
      listConnections: () => codeHostFacts.listConnections(),
    }),
    triggers: Object.freeze({
      listCodeRoundTriggers: (endpointId: string) =>
        codeHostFacts.listCodeRoundTriggers(endpointId),
    }),
  })
}
