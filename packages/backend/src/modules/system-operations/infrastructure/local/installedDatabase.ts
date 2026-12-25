// RFC-739: a command that only reads the installed database opens it as it is — nothing is created, prepared or migrated
// (RFC-395 AF-D10). Without an installed generation there is nothing to read, and the command says so.
import { existsSync } from 'node:fs'
import { closeOnFailure } from '@/platform/contracts/closing'
import {
  resolveDatabaseProviderRuntime,
  type ResolveDatabaseProviderRuntimeOptions,
} from '@/platform/persistence/databaseProviderRuntime'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export interface InstalledDatabase {
  readonly db: PersistenceDb
  close(): void | Promise<void>
}

/** The configuration is asked for once there is an installation: reading it writes the defaults into an empty folder. */
export type InstalledDatabaseOptions = Omit<ResolveDatabaseProviderRuntimeOptions, 'config'> & {
  readonly config: () => ResolveDatabaseProviderRuntimeOptions['config']
}

/** `command` is the name the refusal carries. */
export async function openInstalledDatabase(
  options: InstalledDatabaseOptions,
  command: string,
): Promise<InstalledDatabase> {
  const notInstalled = () => new Error(`${command} requires an installed database generation`)
  if (!existsSync(options.generationPointerPath)) throw notInstalled()
  const runtime = resolveDatabaseProviderRuntime({ ...options, config: options.config() })
  return await closeOnFailure(runtime, () => {
    if ('sqlitePath' in runtime && !existsSync(runtime.sqlitePath)) throw notInstalled()
    return Object.freeze({
      db: runtime.openClient({ skipMigrations: true }),
      close: () => runtime.close(),
    })
  })
}
