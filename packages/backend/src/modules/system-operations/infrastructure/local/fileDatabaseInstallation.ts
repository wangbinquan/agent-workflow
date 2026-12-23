// RFC-370 A-T2: standalone installation effects. Paths, the daemon lock,
// durable file metadata and local copy recovery stay behind this adapter.
import { createFileSnapshotTracker } from '@/platform/persistence/fileSnapshots'
import type { DaemonStartupLease } from '../../application/ports/daemonStartupLease'
import type { DatabaseConfigurationPort } from '../../application/ports/databaseConfiguration'
import type { DatabaseInstallationPort } from '../../application/ports/databaseInstallation'
import type { OpenDbOptions } from '@/platform/persistence/sqlite/databaseClient'
import {
  prepareDatabaseProviderRuntime,
  type ResolveDatabaseProviderRuntimeOptions,
} from '@/platform/persistence/databaseProviderRuntime'
import { writeDatabaseGenerationAtomic } from '@/platform/persistence/generationStore'
import {
  resolvePostgresqlAdditiveRowBridge,
  type PostgresqlMigrationHistory,
} from '@/platform/persistence/postgresqlMigrationSequence'
import { acquireLock, type Lock } from '@/platform/execution/local/daemonLock'
import { createDatabaseMigrationControlPlane } from '../../application/databaseMigrationControlPlane'
import {
  createDatabaseMigrationCoordinator,
  readDatabaseSchemaUpgradeGeneration,
} from '../databaseMigrationCoordinator'
import { createFileDatabaseMigrationStore } from '../fileDatabaseMigrationStore'
import { createLocalBackupOperations } from './localBackupOperations'
import { dirname } from 'node:path'

export interface DatabaseSchemaUpgradeOptions extends ResolveDatabaseProviderRuntimeOptions {
  readonly sqliteOptions: Omit<OpenDbOptions, 'path'>
  readonly beforeSqliteOpen?: () => void | Promise<void>
  readonly backupOnMigration?: boolean
  readonly lockPath: string
  /** Daemon start already owns this lock before pending restore. */
  readonly lock?: Pick<DaemonStartupLease, 'release'>
  readonly readConfig: DatabaseConfigurationPort['read']
  readonly writeConfig: DatabaseConfigurationPort['write']
  readonly history?: PostgresqlMigrationHistory
  /** File-commit fault seams; production keeps the durable writer defaults. */
  readonly beforePointerReplaceForTest?: () => void
  readonly afterPointerReplaceForTest?: () => void
}

export function createFileDatabaseInstallation(
  options: DatabaseSchemaUpgradeOptions & { readonly history: PostgresqlMigrationHistory },
): DatabaseInstallationPort<Awaited<ReturnType<typeof prepareDatabaseProviderRuntime>>> {
  const controlPlane = createDatabaseMigrationControlPlane({
    store: createFileDatabaseMigrationStore({ root: options.operationsRoot }),
  })
  let heldLock: Lock | undefined
  return {
    readGeneration: (input) => readDatabaseSchemaUpgradeGeneration({ ...options, ...input }),
    resolveRecoverySource: (input) =>
      resolvePostgresqlAdditiveRowBridge(options.history, input).source,
    listMigrations: () => controlPlane.list(),
    readMigration: (operationId) => controlPlane.readManifest(operationId),
    writeGeneration: (payload) =>
      writeDatabaseGenerationAtomic({
        pointerPath: options.generationPointerPath,
        payload,
        beforeReplaceForTest: options.beforePointerReplaceForTest,
        afterReplaceForTest: options.afterPointerReplaceForTest,
      }),
    requireUpgradeLock() {
      if (options.lock === undefined && heldLock === undefined)
        heldLock = acquireLock(options.lockPath)
    },
    releaseUpgradeLock() {
      heldLock?.release()
      heldLock = undefined
    },
    async resumeMigration(input) {
      const recovery = createDatabaseMigrationCoordinator({
        headContract: options.contract,
        schemaHistory: options.liveSchema.history,
        sqlitePath: options.sqlitePath,
        operationsRoot: options.operationsRoot,
        generationPointerPath: options.generationPointerPath,
        contract: input.contract,
        interruptedOperationId: input.operationId,
        env: options.env,
        // The held daemon lock is the standalone freeze/drain boundary.
        admission: {
          async freezeAndDrain() {},
          async reopenSqlite() {},
          async activatePostgresql() {},
          async openPostgresqlAdmission() {},
        },
        activateTargetConfig: (target) => options.writeConfig(target),
        activateSourceConfig: () => options.writeConfig({ provider: 'sqlite' }),
        // RFC-539: the held daemon lock — no daemon checkpoint runs while it snapshots.
        fileSnapshots: createFileSnapshotTracker(),
      })
      return await recovery.resumeInterrupted(input.target)
    },
    // RFC-716: the same injected pre-migration copy as the boot preparation (`fileDatabaseProviderBoot.ts`).
    prepareProvider: (input) =>
      prepareDatabaseProviderRuntime({
        ...options,
        ...input,
        preMigrationCopy: (request) =>
          createLocalBackupOperations({
            appHome: dirname(options.generationPointerPath),
            preMigrationEnabled: options.backupOnMigration !== false,
          }).preMigrationCopy(request),
      }),
  }
}
