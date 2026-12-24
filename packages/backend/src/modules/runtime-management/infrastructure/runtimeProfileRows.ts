// RFC-666 (RFC-294 S17 batch 10) — runtime registry rows other contexts read. Runtime Management owns `runtimes`; the
// statements moved here verbatim:
//   · `createRuntimeProfileRows` — intent's runtime resolution and inventory (from
//     `intent/infrastructure/intentSqlPersistence.ts`): one runtime's profile by name, and every profile ordered by name,
//     as raw SQL with the same column aliases and codecs, on the handle the caller holds (intent's root handle);
//   · `createRuntimeAvailabilityLookup` — resource-catalog's agent write check (from
//     `resource-catalog/infrastructure/agentBranchPorts.ts`): whether a runtime exists and is enabled, on the agent
//     write's transaction.
// Bootstrap hands both factories over; what a missing or disabled runtime means stays with each caller.

import { rawFirst, rawRows, first } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { eq, sql } from 'drizzle-orm'

import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { RuntimeKind } from '../domain/runtimeProfile'

/** One `runtimes` row as intent reads it (aliased columns, booleans and integers decoded). */
export interface RuntimeProfileRow {
  readonly id: string
  readonly name: string
  readonly probeFence: number
  readonly protocol: RuntimeKind
  readonly binaryPath: string | null
  readonly enabled: boolean
  readonly model: string | null
  readonly variant: string | null
  readonly temperature: number | null
  readonly steps: number | null
  readonly maxSteps: number | null
  readonly isSandbox: boolean
  readonly configDirEnv: string | null
  readonly configDirName: string | null
  readonly extraArgsJson: string | null
}

const runtimeColumns = (db: object) => {
  const { runtimes } = tablesOf(db)
  return sql`
  ${runtimes.id} AS "id",
  ${runtimes.name} AS "name",
  ${runtimes.probeFence} AS "probeFence",
  ${runtimes.protocol} AS "protocol",
  ${runtimes.binaryPath} AS "binaryPath",
  ${runtimes.enabled} AS "enabled",
  ${runtimes.model} AS "model",
  ${runtimes.variant} AS "variant",
  ${runtimes.temperature} AS "temperature",
  ${runtimes.steps} AS "steps",
  ${runtimes.maxSteps} AS "maxSteps",
  ${runtimes.isSandbox} AS "isSandbox",
  ${runtimes.configDirEnv} AS "configDirEnv",
  ${runtimes.configDirName} AS "configDirName",
  ${runtimes.extraArgsJson} AS "extraArgsJson"
`
}

const RUNTIME_ROW_CODECS = {
  probeFence: 'int',
  enabled: 'bool',
  temperature: 'real',
  steps: 'int',
  maxSteps: 'int',
  isSandbox: 'bool',
} as const

export function createRuntimeProfileRows(db: PersistenceDb) {
  return Object.freeze({
    /** The runtime with this name, or null. */
    async byName(name: string): Promise<RuntimeProfileRow | null> {
      const { runtimes } = tablesOf(db)
      return (
        (await rawFirst<RuntimeProfileRow>(
          db,
          sql`
        SELECT ${runtimeColumns(db)} FROM ${runtimes}
        WHERE ${runtimes.name} = ${name} LIMIT 1
      `,
          RUNTIME_ROW_CODECS,
        )) ?? null
      )
    },
    /** Every runtime, ordered by name. */
    async listByName(): Promise<readonly RuntimeProfileRow[]> {
      const { runtimes } = tablesOf(db)
      return await rawRows<RuntimeProfileRow>(
        db,
        sql`
        SELECT ${runtimeColumns(db)} FROM ${runtimes}
        ORDER BY ${runtimes.name}
      `,
        RUNTIME_ROW_CODECS,
      )
    },
  })
}

/** Whether a runtime exists and is enabled, read on the caller's transaction. */
export function createRuntimeAvailabilityLookup(transaction: PersistenceTx) {
  return Object.freeze({
    async get(name: string) {
      const { runtimes } = tablesOf(transaction)
      const row = await first(
        transaction
          .select({ enabled: runtimes.enabled })
          .from(runtimes)
          .where(eq(runtimes.name, name)),
      )
      return row === undefined ? null : Object.freeze({ enabled: row.enabled })
    },
  })
}
