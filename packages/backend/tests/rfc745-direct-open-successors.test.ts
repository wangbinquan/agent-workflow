// RFC-745 group 3: the program a SQLite database was upgraded from can still open it, without restoring the copy.
//
// This holds since v0.20.0 (schema version 0020), and only while every later version is extend-only: the older program
// derives each recorded change again and refuses to start on any other kind.
//
// IF THE FIRST CASE IS RED (a version is not extend-only): do not adjust it. That version takes "start the older program on
// the upgraded database" away from users. The RFC that adds it lists that loss in its capability impact and the user
// confirms it; then that RFC changes together: this file, `rfc744-history-with-major.test.ts`, the release gate
// (`scripts/release-upgrade/verify.ts`) and the two handbooks (`docs/release-upgrade-rollback.md` §3f and
// `docs/disaster-recovery.md` §1.3).
// IF THE SECOND CASE IS RED (a foreign key of a new table): nothing has to be given up. Declare `onDelete: 'cascade'`, or
// `'set null'` with every column of the key nullable.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import type { TableDefinition } from '@/platform/persistence/schema/contribution'
import {
  column,
  defineContribution,
  foreignKey,
  index,
  retention,
} from '@/platform/persistence/schema/dsl'
import { readSchemaHistory } from '@/platform/persistence/schema/history/artifacts'
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import { isExpandOnlyEdge } from '@/platform/persistence/schema/history/edgeDiff'
import type { HistoryVersion, SchemaEdge } from '@/platform/persistence/schema/history/types'
import type { SchemaRegistry } from '@/platform/persistence/schema/registry'
import { deriveSchemaBatch, splitSchemaBatch } from '../../../scripts/lib/schemaHistoryBatch'
import { LIVE_BATCH_OF_KINDS, liveSteps, withNewTable, withTable } from './helpers/rfc745Batch'
import { describeR2Providers } from './helpers/rfc395R2Harness'

/** The schema version v0.20.0 and v0.20.1 were released with. */
const RELEASED_WITH_DIRECT_OPEN = 20
const LIVE_CASE_TIMEOUT_MS = 90_000

const history = readSchemaHistory(resolve(import.meta.dir, '..', 'db', 'schema-history', 'epoch2'))
const label = (version: HistoryVersion): string =>
  `${String(version.contract.version).padStart(4, '0')}_${version.contract.slug}`

const notExtendOnly = (versions: readonly HistoryVersion[]): readonly string[] =>
  versions
    .filter(({ contract }) => !contract.edge || !isExpandOnlyEdge(contract.edge, contract.contract))
    .map(label)

/**
 * Foreign keys of new tables that stop the older program from deleting a parent row: it does not know the new table, and
 * neither its start-up check nor the release gate notices.
 */
function blockingForeignKeys(versions: readonly HistoryVersion[]): readonly string[] {
  return versions.flatMap((version) => {
    const { edge, contract } = version.contract
    if (edge?.kind !== 'add-table') return []
    const table: TableDefinition = contract.tables.find((entry) => entry.id === edge.tableId)!
    const nullable = (name: string) =>
      Object.values(table.columns).some((entry) => entry.name === name && entry.nullable)
    return table.foreignKeys
      .filter(
        (key) =>
          key.onDelete !== 'cascade' &&
          !(key.onDelete === 'set null' && key.columns.every(nullable)),
      )
      .map((key) => `${label(version)}: ${table.id}.${key.name} (${key.onDelete})`)
  })
}

/** A version that some later RFC might append to today's head. */
const candidate = (registry: SchemaRegistry, slug: string, edge: SchemaEdge): HistoryVersion =>
  createHistoryVersion({ registry, slug, previous: history.at(-1)!, edge })
const successor = (onDelete: 'no action' | 'set null' | 'cascade', nullable: boolean) =>
  candidate(
    withNewTable(
      persistenceSchema,
      defineContribution('task-execution').table({
        id: 'probe_notes',
        schemaSymbol: 'probeNotes',
        retention: retention.business,
        columns: {
          id: column.id('id', { primary: true }),
          taskId: column.id('task_id', { nullable }),
        },
        foreignKeys: [foreignKey('probe_notes_task', ['task_id'], 'tasks', ['id'], { onDelete })],
      }),
    ),
    'probe',
    { kind: 'add-table', tableId: 'probe_notes' },
  )

describe('RFC-745 every version since v0.20.0 keeps the older program able to open the database', () => {
  const later = history.slice(RELEASED_WITH_DIRECT_OPEN + 1)

  test('the versions after 0020 are all extend-only', () => {
    expect(history[RELEASED_WITH_DIRECT_OPEN]!.contract.version).toBe(RELEASED_WITH_DIRECT_OPEN)
    expect(later.length).toBeGreaterThanOrEqual(10)
    expect(notExtendOnly(later)).toEqual([])
  })
  test('a foreign key of a table added after 0020 cascades or sets nullable columns to null', () => {
    expect(blockingForeignKeys(later)).toEqual([])
    // Seen on real history: the check above is not empty for want of foreign keys.
    expect(
      later.some(
        ({ contract }) =>
          contract.edge?.kind === 'add-table' &&
          contract.contract.tables.some(
            (table) =>
              contract.edge?.kind === 'add-table' &&
              table.id === contract.edge.tableId &&
              table.foreignKeys.length > 0,
          ),
      ),
    ).toBe(true)
  })

  test(
    'negative control: a version with a unique index is named, one with a plain index is not',
    () => {
      const indexed = (unique: boolean) =>
        candidate(
          withTable(persistenceSchema, 'tasks', (table) => ({
            ...table,
            indexes: [...table.indexes, index('probe_index', ['id'], { unique })],
          })),
          unique ? 'unique_index' : 'plain_index',
          { kind: 'add-index', tableId: 'tasks', name: 'probe_index' },
        )
      const names = notExtendOnly([indexed(true), indexed(false)])
      expect(names).toHaveLength(1)
      expect(names[0]).toEndWith('_unique_index')
    },
    LIVE_CASE_TIMEOUT_MS,
  )
  test(
    'negative control: a foreign key with the default action is named, and so is a null set on a required column',
    () => {
      expect(blockingForeignKeys([successor('no action', false)])).toEqual([
        expect.stringContaining('probe_notes.probe_notes_task (no action)'),
      ])
      expect(blockingForeignKeys([successor('set null', false)])).toHaveLength(1)
      expect(blockingForeignKeys([successor('set null', true)])).toEqual([])
      expect(blockingForeignKeys([successor('cascade', false)])).toEqual([])
    },
    LIVE_CASE_TIMEOUT_MS,
  )
})

// The admission itself, on a database that went through a split batch. On PostgreSQL the older program needs the catalog in
// the last row: the upgrade writes it there since RFC-744, whose own cases cover that; here the harness does.
describeR2Providers('RFC-745 the program at the last published version', (h) => {
  test(
    'admits a database after part of a batch, and after all of it',
    async () => {
      const binary = history.at(-1)!
      const registry = liveSteps(LIVE_BATCH_OF_KINDS).at(-1)!.registry
      const versions = splitSchemaBatch(
        registry,
        binary,
        deriveSchemaBatch(registry, binary, 'rfc745'),
      )
      expect(versions.map((version) => version.contract.edge)).toEqual(
        LIVE_BATCH_OF_KINDS.map((step) => step.edge),
      )
      await h.installHead(binary)
      expect((await h.admit(binary)).contract.digest).toBe(binary.contract.digest)
      for (const version of versions) {
        await h.apply(version)
        expect((await h.admit(binary)).contract.digest).toBe(version.contract.digest)
      }
    },
    LIVE_CASE_TIMEOUT_MS,
  )
})
