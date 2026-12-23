// RFC-517 — the file database's boot / manual-command preparation (RFC-294 S10): the upgrade lock is taken only when a
// step asks for it and is released whatever the outcome; epoch admission runs before the provider-move recovery and the
// runtime preparation.
import { dirname } from 'node:path'
import {
  prepareEpoch2DatabaseProviderRuntime,
  type ResolveDatabaseProviderRuntimeOptions,
} from '@/platform/persistence/databaseProviderRuntime'
import type { OpenDbOptions } from '@/platform/persistence/sqlite/databaseClient'
import { acquireLock } from '@/platform/execution/local/daemonLock'
import type { DaemonStartupLease } from '../../application/ports/daemonStartupLease'
import { admitEpochBoot } from '../epochSwitch/bootAdmission'
import { recoverEpoch2ProviderMove } from './epoch2ProviderMoveRecovery'
import { createLocalBackupOperations } from './localBackupOperations'

export interface FileDatabaseBootPreparation extends ResolveDatabaseProviderRuntimeOptions {
  readonly sqliteOptions: Omit<OpenDbOptions, 'path'>
  readonly beforeSqliteOpen?: () => void | Promise<void>
  readonly backupOnMigration?: boolean
  readonly lockPath: string
  /** Daemon start already owns this lock before pending restore. */
  readonly lock?: Pick<DaemonStartupLease, 'release'>
}

export type PreparedFileDatabase = Awaited<ReturnType<typeof prepareEpoch2DatabaseProviderRuntime>>

export async function prepareFileDatabaseProviderForBoot(
  input: FileDatabaseBootPreparation,
): Promise<PreparedFileDatabase> {
  let held: ReturnType<typeof acquireLock> | undefined
  const requireUpgradeLock = () => {
    if (input.lock === undefined && held === undefined) held = acquireLock(input.lockPath)
  }
  try {
    admitEpochBoot({
      appHome: dirname(input.generationPointerPath),
      provider: input.config.provider,
    })
    await recoverEpoch2ProviderMove({ ...input, requireUpgradeLock })
    // RFC-716: the pre-migration copy is System Operations' use case (policy, publication, receipt), injected into the
    // platform preparation as a port; `backupOnMigration=false` is the explicit opt-out (unset means on).
    const backups = createLocalBackupOperations({
      appHome: dirname(input.generationPointerPath),
      preMigrationEnabled: input.backupOnMigration !== false,
    })
    return await prepareEpoch2DatabaseProviderRuntime({
      ...input,
      requireUpgradeLock,
      preMigrationCopy: (request) => backups.preMigrationCopy(request),
    })
  } finally {
    held?.release()
  }
}
