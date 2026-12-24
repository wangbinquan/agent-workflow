// System Operations over a given backup coordinator, for tests of the backup routes and of the scheduled backup. The
// PostgreSQL composition is the one that takes a deployment's own coordinator (RFC-432). It hands its runtime and its
// database client to that coordinator's factory and to nothing else, so here both throw as soon as anything reads them.
import type { DatabaseConfig } from '@agent-workflow/shared'
import { composeBackupArchiveMembers } from '@/bootstrap/backupArchiveMembers'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import type { AdminBackupCoordinatorPort } from '@/modules/system-operations/application/ports/adminBackupCoordinator'
import {
  composePostgresqlSystemOperations,
  STAGED_RESTORES_ONLY,
} from '@/modules/system-operations/composition'

const DATABASE_CONFIG = {
  provider: 'postgresql',
  urlEnv: 'SELECTED_BACKUP_DATABASE_URL',
  poolMax: 16,
  connectTimeoutMs: 10_000,
  statementTimeoutMs: 60_000,
  idleTimeoutMs: 30_000,
} satisfies Extract<DatabaseConfig, { provider: 'postgresql' }>

function unused<T>(name: string): T {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(
          `the backup fixture has no ${name}; only the coordinator's factory gets one`,
        )
      },
    },
  ) as T
}

export function systemOperationsWithBackup(appHome: string, backup: AdminBackupCoordinatorPort) {
  const contract = getLogicalSchemaContract()
  return composePostgresqlSystemOperations({
    appHome,
    backup: () => backup,
    restore: STAGED_RESTORES_ONLY,
    members: composeBackupArchiveMembers(),
    schemaHistory: persistenceSchemaBinding.history,
    headContract: contract,
    contract,
    runtime: unused('PostgreSQL runtime'),
    db: unused('database client'),
    databaseConfig: DATABASE_CONFIG,
    repositoryBackupPreparation: { prepare: async () => ({ sealed: 0, linked: 0, scrubbed: 0 }) },
  })
}
