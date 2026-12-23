// Epoch-2 head installation owns all seed rows on both providers.
import { tablesOf } from './sessionTables'
import { eq } from 'drizzle-orm'
import type { PersistenceDb } from './persistenceDb'
import type { LogicalSchemaContract } from './schemaContract'

export interface HostedInstallationSeedReceipt {
  readonly seeded: boolean
  readonly tables: number
  readonly rows: number
}
export async function seedHostedInstallation(input: {
  readonly contract: LogicalSchemaContract
  readonly target: PersistenceDb
  readonly migrationsFolder?: string
  readonly now: number
  readonly installed?: { readonly tables: number; readonly rows: number }
}): Promise<HostedInstallationSeedReceipt> {
  const { authLoginPolicy } = tablesOf(input.target)
  const rows = await input.target
    .select()
    .from(authLoginPolicy)
    .where(eq(authLoginPolicy.id, 'global'))
    .limit(1)
  if (!rows.length) throw new Error('epoch2-head-seed-login-policy-missing')
  return input.installed
    ? { seeded: true, ...input.installed }
    : { seeded: false, tables: 0, rows: 0 }
}
