// RFC-680 (RFC-294 S17 batch 13) — the persistence of development adapter definitions and their published revisions: the
// configuration's reads and writes (create, draft revision, publish, archive), the resource ACL identity Resource Catalog's
// write transaction reads and writes, the runners' revision reads and the tool connection catalog's reads. Development
// automation owns `development_adapter_definitions` and `development_adapter_definition_revisions` and implements this
// port; bootstrap binds the factory. The content contract, the author and purpose rules, revision numbers and digests,
// authorization, the ACL type, binding resolution and the catalog projection stay with integration.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { DevelopmentAdapterStore } from '../developmentAdapterCommands'

export type DevelopmentAdapterDefinitionsFactory = (db: PersistenceDb) => DevelopmentAdapterStore
