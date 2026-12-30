// RFC-744: an older program of this lineage. It carries the history files up to its own version and nothing newer, read by
// the very source a release reads its files with, so it knows neither the later versions nor their PostgreSQL catalogs.
import { resolve } from 'node:path'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/composition/schema'
import { registryFromContract } from '@/platform/persistence/schema/contract'
import { schemaHistoryFiles } from '@/platform/persistence/schema/history/artifacts'
import { projectLogicalSchemaContract } from '@/platform/persistence/schema/logicalContract'
import { createSchemaHeadSource } from '@/platform/persistence/schema/schemaHeadSource'
import type { RuntimeSchemaBinding } from '@/platform/persistence/schema/tables'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'

export const EPOCH2_HISTORY_DIRECTORY = resolve(import.meta.dir, '../../db/schema-history/epoch2')

/** What a program brings to a database: its live schema (with its history) and its logical contract. */
export interface TestProgram {
  readonly liveSchema: RuntimeSchemaBinding
  readonly contract: LogicalSchemaContract
}

/** This checkout's program, through the production binding: what the wiring forgets, the cases see. */
export const currentProgram = (): TestProgram => ({
  liveSchema: persistenceSchemaBinding,
  contract: getLogicalSchemaContract(),
})

/** How an older program refuses a version that is not expand-only: on PostgreSQL, and on SQLite. */
const SUCCESSOR_REFUSALS: readonly unknown[] = ['non-expand-successor', 'binary-contract-mismatch']
/**
 * Around every start of an older program that has to succeed. One of these refusals there means that a version was added
 * which older programs do not accept; the case that says what to do about it is in another file, so the failure names it.
 */
export async function olderOpens<T>(starting: Promise<T>): Promise<T> {
  try {
    return await starting
  } catch (error) {
    if (!SUCCESSOR_REFUSALS.includes((error as { code?: unknown } | null)?.code)) throw error
    throw new Error(
      `${(error as Error).message}\nThe older program does not accept a version this checkout added: is it expand-only? What to do is written in the failure of ` +
        '"the older program can open a database upgraded to any of them" (packages/backend/tests/rfc744-history-with-major.test.ts).',
      { cause: error },
    )
  }
}

const older = new Map<number, TestProgram>()
/** The program whose newest version is `version`. */
export function programUpTo(version: number): TestProgram {
  const known = older.get(version)
  if (known) return known
  const source = createSchemaHeadSource({
    files: () =>
      Object.fromEntries(
        Object.entries(schemaHistoryFiles(EPOCH2_HISTORY_DIRECTORY)).filter(
          ([name]) => Number(name.slice(0, name.indexOf('_'))) <= version,
        ),
      ),
    metaTables: EPOCH2_META_TABLES,
  })
  const head = source.head()
  if (head.contract.version !== version) throw new Error(`no history version ${version}`)
  const program: TestProgram = {
    liveSchema: Object.freeze({
      ...persistenceSchemaBinding,
      history: Object.freeze({
        head: () => source.head(),
        history: source.history,
        catalogCache: source.catalogCache,
        metaTables: EPOCH2_META_TABLES,
        // No released program that opens these databases has a floor (RFC-749).
        floor: () => null,
      }),
    }),
    contract: projectLogicalSchemaContract(registryFromContract(head.contract.contract)),
  }
  older.set(version, program)
  return program
}
