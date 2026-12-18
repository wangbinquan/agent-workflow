// RFC-370 v3 V5 — assemble hosted database backups: the standalone PostgreSQL
// logical backup format, stored as one CS object through the publication
// journal. Assembly only; provenance and catalog reads live in infrastructure.
// RFC-718: the object client's download serves the read-back before ready and the catalog's verify; `retire` is handed
// out as the hosted delete.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { CrewStationMutationFence } from '@/platform/crewstation/mutationFence'
import type { CrewStationStreamObjectStorage } from '@/platform/crewstation/objectStorage'
import { openPostgresqlLogicalSource } from '@/platform/persistence/postgresqlLogicalSource'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import type { HostedObjectPublications } from '@/platform/content/hostedObjectPublications'
import { createHostedBackupCatalog } from '../infrastructure/crewstation/databaseBackupCatalog'
import { readHostedDatabaseBackupProvenance } from '../infrastructure/crewstation/databaseBackupProvenance'
import { createHostedDatabaseBackups } from '../infrastructure/crewstation/databaseBackups'
import { sha256Hex } from '@/platform/contracts/hash'
import type { WorkflowArchiveExport } from '../application/ports/backupArchiveMembers'

export function composeCrewStationDatabaseBackups(input: {
  readonly contract: LogicalSchemaContract
  /** RFC-549: the binary's schema history, from bootstrap. */
  readonly schemaHistory: SchemaHistoryRuntime
  readonly db: PersistenceDb
  readonly runtime: PostgresqlDatabaseRuntime
  readonly fence: CrewStationMutationFence
  readonly objects: Pick<CrewStationStreamObjectStorage, 'open'>
  readonly publications: HostedObjectPublications
  readonly installation: string
  readonly objectSpaceId: string
  readonly secretKey: Uint8Array
  /** RFC-717: Resource Catalog's workflow YAML export (bootstrap binds it), the archive's only member. */
  readonly workflows: WorkflowArchiveExport
}) {
  const contract = input.contract
  const provenance = () => readHostedDatabaseBackupProvenance(input.runtime, contract)
  const selected = createHostedDatabaseBackups({
    ...input,
    contract,
    keyFingerprint: sha256Hex(input.secretKey),
    workflows: input.workflows,
    openSource: () =>
      openPostgresqlLogicalSource({
        runtime: input.runtime,
        generationId: input.runtime.generationId,
        contract,
        schemaHistory: input.schemaHistory,
      }),
    assertBornHosted: async () => {
      await provenance()
    },
    protectedBackupIds: provenance,
  })
  return {
    maintenance: selected.maintenance,
    backup: {
      ...selected.backup,
      catalog: createHostedBackupCatalog({
        db: input.db,
        objects: input.objects,
        protectedBackupIds: provenance,
      }),
      retire: selected.retire,
    },
  }
}
