// RFC-739: a command that only reads the installed database opens it as it is — nothing is created, prepared or migrated
// (RFC-395 AF-D10). Without an installed generation there is nothing to read, and the command says so.
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { closeOnFailure } from '@/platform/contracts/closing'
import {
  resolveDatabaseProviderRuntime,
  type ResolveDatabaseProviderRuntimeOptions,
} from '@/platform/persistence/databaseProviderRuntime'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { admitInstallationInUse, type InstallationInUse } from '../epochSwitch/bootAdmission'

export interface InstalledDatabase {
  readonly db: PersistenceDb
  close(): void | Promise<void>
}

/** Asked before anything uses the installed database: throws what to do instead when this release does not take it. */
export const admitInstalledDatabase = (
  options: Pick<
    ResolveDatabaseProviderRuntimeOptions,
    'config' | 'generationPointerPath' | 'liveSchema' | 'env' | 'postgresqlPoolFactory'
  > &
    Pick<InstallationInUse, 'autoEpochMigration'>,
): Promise<void> =>
  admitInstallationInUse({
    appHome: dirname(options.generationPointerPath),
    database: options.config,
    env: options.env,
    poolFactory: options.postgresqlPoolFactory,
    schemaHistory: options.liveSchema.history,
    autoEpochMigration: options.autoEpochMigration,
  })

/** `command` is the name the refusal carries. */
export async function openInstalledDatabase(
  options: ResolveDatabaseProviderRuntimeOptions & Pick<InstallationInUse, 'autoEpochMigration'>,
  command: string,
): Promise<InstalledDatabase> {
  const notInstalled = () => new Error(`${command} requires an installed database generation`)
  await admitInstalledDatabase(options)
  if (!existsSync(options.generationPointerPath)) throw notInstalled()
  const runtime = resolveDatabaseProviderRuntime(options)
  return await closeOnFailure(runtime, () => {
    if ('sqlitePath' in runtime && !existsSync(runtime.sqlitePath)) throw notInstalled()
    return Object.freeze({
      db: runtime.openClient({ skipMigrations: true }),
      close: () => runtime.close(),
    })
  })
}
