// RFC-739: the commands CrewStation starts for the database of a hosted release. What a job is for the platform says in its
// environment; the converter is loaded only for a job that needs it.
import type { Closable } from '@/platform/contracts/closing'
import { migrateDatabase, type MigratedDatabase } from './databaseMigrateCommand'

export interface HostedMigrateEffects {
  loadSwitchJob(): Promise<{ run(): Promise<string>; restore(): Promise<string> }>
  prepare(): Promise<MigratedDatabase>
}

/** `migrate`: with an operation of the platform the job of a format switch or of an old backup, else an ordinary migration. */
export async function migrateHostedDatabase(
  env: Readonly<Record<string, string | undefined>>,
  effects: HostedMigrateEffects,
): Promise<{ readonly output: string }> {
  if (!env.CS_DATABASE_MIGRATION_OPERATION_ID) return migrateDatabase(() => effects.prepare())
  const job = await effects.loadSwitchJob()
  return { output: await (env.CS_DATABASE_RESTORE_REFERENCE ? job.restore() : job.run()) }
}

export interface HostedRestoreEffects {
  /** Opens the database the way a serving instance does: its schema is checked, never changed. */
  openDatabase(): Promise<{ readonly runtime: Closable }>
  verifyRestore(): Promise<unknown>
}

/** `verify-database-restore`: a release could serve from the database, and the restore did what its receipt says. */
export async function verifyRestoredHostedDatabase(effects: HostedRestoreEffects): Promise<string> {
  const opened = await effects.openDatabase()
  await opened.runtime.close()
  const receipt = await effects.verifyRestore()
  return `CS_DATABASE_RESTORE_RECEIPT=${JSON.stringify(receipt)}\n`
}
