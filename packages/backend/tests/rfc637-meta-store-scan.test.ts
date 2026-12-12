// RFC-637 §2: the per-row migration receipt tables are read page by page. Before it, the meta
// store's "streams" read every row of the run in one statement and sorted them in JS by each row's
// canonical JSON, and the receipt export nested them into one string past what a string can hold
// (v0.20.0, `RangeError: Out of memory`). These cases lock the paged read: every row exactly once,
// in the order one `ORDER BY` on the key gives, the next page bounded on the key columns after the
// ones the filter fixes, pages sized by the bytes they return, and the same inside a transaction.
import { expect, test } from 'bun:test'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import { describeV3Providers, type V3Harness } from './helpers/rfc395V3Harness'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { valueDigest } from '@/platform/persistence/migration/conversion/digest'
import {
  canonicalValue,
  encodeMigrationKey,
} from '@/platform/persistence/migration/conversion/migrationKey'
import type { ConversionTargetConnection } from '@/platform/persistence/migration/run/types'
import { metaTableName } from '@/platform/persistence/schema/history/meta'
import { RESOLUTION_CODES } from '@/platform/persistence/migration/conversion/types'
import { readLoadRejections } from '@/modules/system-operations/infrastructure/epochSwitch/loadRejections'
import {
  collectMigrationRows,
  createMigrationMetaStore,
  type MetaScanPaging,
  type MigrationMetaStore,
} from '@/modules/system-operations/infrastructure/epochSwitch/metaStore'

ensureMinDefaultTimeout(30_000)

/**
 * Keys whose order by bytes and by a natural-language collation differ: case, punctuation,
 * digits against letters, and characters outside ASCII.
 */
const KEYS = ['b', 'B', 'a-c', 'ab', 'a_c', 'Ä', 'z', '10', '9', 'é', 'e', 'ü-1', 'u', 'A', 'a']
const RUN = 'run-a'
const OTHER = 'run-b'

async function seed(h: V3Harness, meta: MigrationMetaStore) {
  await h.target.transaction(async (tx) => {
    const store = meta.withConnection(tx)
    for (const [i, value] of KEYS.entries())
      for (const table of ['users', 'Users', 'maintenance_state']) {
        const key = encodeMigrationKey(table, [canonicalValue(value)])
        for (const ordinal of [0, 1]) {
          await store.insert('migration_row_dispositions', {
            runId: RUN,
            sourceTable: table,
            sourcePhase: 'current',
            sourceKey: key,
            ordinal,
            unitId: `unit-${i % 3}`,
            class: 'converted',
            kind: ordinal ? 'merged' : 'derived-id',
            ruleId: 'fixture/copy',
            ruleVersion: 1,
            targetsJson: [{ table, key }],
            archiveRef: null,
            decisionJson: { code: 'fixture', detail: { value, ordinal } },
            historyJson: null,
            codecColumnsJson: null,
            allocationJson: null,
          })
          await store.insert('migration_artifact_receipts', {
            runId: RUN,
            sourceTable: table,
            sourceKey: key,
            sourceColumn: ordinal ? 'Body' : 'body',
            ordinal,
            unitId: `unit-${i % 3}`,
            originalReference: null,
            targetTable: table,
            targetKey: key,
            contentId: null,
            backend: 'inline',
            sha256: null,
            size: null,
            publication: 'not-required',
            missingState: null,
            missingEvidence: null,
          })
        }
        for (const run of [RUN, OTHER])
          await store.insert('migration_history_restrictions', {
            taskId: `task-${value}`,
            sourceTable: table,
            sourcePhase: 'current',
            sourceKey: key,
            runId: run,
            ordinal: i,
            nodeRunId: null,
            execution: 'terminal-history',
            executionUse: null,
            reason: null,
            missingFieldsJson: ['fixture'],
            decisionCode: 'history-only',
            unitId: 'unit-0',
          })
      }
    for (const [i, value] of KEYS.entries()) {
      const record = { kind: 'decision' as const, code: 'fixture', payload: { value } }
      await store.insert('migration_records', {
        runId: RUN,
        unitId: `unit-${value}`,
        ordinal: i,
        kind: 'decision',
        tableName: null,
        recordJson: record,
        recordDigest: valueDigest(record),
      })
      await store.insert('migration_units', {
        runId: RUN,
        unitId: `unit-${value}`,
        ruleId: 'fixture/copy',
        ruleVersion: 1,
        unitJson: { value },
        receiptJson: { unitId: `unit-${value}` },
        receiptDigest: valueDigest(value),
        outcome: 'committed',
        rowsWritten: i,
        committedAt: 123,
      })
    }
  })
}

describeV3Providers(
  'RFC-637 paged reads of the per-row receipt tables',
  (h) => {
    async function stores(paging: Partial<MetaScanPaging> = { firstRows: 2, maxRows: 3 }) {
      await h.installTargetFromTemplate({
        head: h.head,
        metaTables: h.metaTables,
        generationId: h.generationId,
        now: 123,
      })
      // One page holds everything: the order of a single `ORDER BY` on the key.
      const whole = createMigrationMetaStore({
        target: h.target,
        registry: persistenceSchema,
        paging: { firstRows: 100_000, maxRows: 100_000 },
      })
      await seed(h, whole)
      const paged = createMigrationMetaStore({
        target: h.target,
        registry: persistenceSchema,
        paging,
      })
      return { whole, paged }
    }
    const tables: readonly [string, Record<string, unknown>][] = [
      ['migration_row_dispositions', { runId: RUN }],
      ['migration_artifact_receipts', { runId: RUN }],
      ['migration_history_restrictions', { runId: RUN }],
      ['migration_records', { runId: RUN }],
      ['migration_units', { runId: RUN }],
    ]

    test('every row comes back once, in the order of one ORDER BY on the key', async () => {
      const { whole, paged } = await stores()
      for (const [table, where] of tables) {
        const all = await collectMigrationRows(whole.scan(table, where))
        expect(all.length).toBeGreaterThan(3)
        expect(await collectMigrationRows(paged.scan(table, where))).toEqual(all)
        // The same rows `select` reads, whatever its order.
        const selected = (await whole.select(table, where)).map((row) => JSON.stringify(row)).sort()
        expect(all.map((row) => JSON.stringify(row)).sort()).toEqual(selected)
      }
      // The four readers of the read port page the same way.
      expect(await collectMigrationRows(paged.units(RUN))).toEqual(
        await collectMigrationRows(whole.units(RUN)),
      )
      expect(await collectMigrationRows(paged.records(RUN))).toEqual(
        await collectMigrationRows(whole.records(RUN)),
      )
      expect(await collectMigrationRows(paged.dispositions({ runId: RUN }))).toEqual(
        await collectMigrationRows(whole.dispositions({ runId: RUN })),
      )
      expect(await collectMigrationRows(paged.artifacts({ runId: RUN }))).toEqual(
        await collectMigrationRows(whole.artifacts({ runId: RUN })),
      )
    })

    test('the order is the database order of the key, not the order of the JSON', async () => {
      const { paged } = await stores()
      const rows = await collectMigrationRows(
        paged.scan('migration_row_dispositions', { runId: RUN }),
      )
      const ordered = await h.target.execute(
        `SELECT source_table, source_key, ordinal FROM ${metaTableName(
          h.targetProvider,
          'migration_row_dispositions',
        )} WHERE run_id = '${RUN}' ORDER BY run_id, source_table, source_phase, source_key, ordinal`,
      )
      expect(rows.map((row) => [row.sourceTable, row.sourceKey, Number(row.ordinal)])).toEqual(
        ordered.map((row) => [row.source_table, row.source_key, Number(row.ordinal)]),
      )
    })

    test('a filter through source_key pages on the ordinal; filters outside the key only filter', async () => {
      const { whole, paged } = await stores({ firstRows: 1, maxRows: 1 })
      const all = await collectMigrationRows(whole.dispositions({ runId: RUN }))
      const source = {
        sourceTable: 'users',
        sourcePhase: 'current' as const,
        sourceKey: encodeMigrationKey('users', [canonicalValue('a')]),
      }
      expect(await collectMigrationRows(paged.dispositions({ runId: RUN, source }))).toEqual(
        all.filter((row) => row.sourceTable === 'users' && row.sourceKey === source.sourceKey),
      )
      const byUnit = await collectMigrationRows(
        paged.dispositions({ runId: RUN, unitId: 'unit-1' }),
      )
      expect(byUnit.length).toBeGreaterThan(1)
      expect(byUnit.map((row) => row.decision as unknown)).toEqual(
        (await collectMigrationRows(whole.scan('migration_row_dispositions', { runId: RUN })))
          .filter((row) => row.unitId === 'unit-1')
          .map((row) => row.decisionJson),
      )
    })

    test('the restrictions of one run come back alone while two runs interleave by task', async () => {
      const { whole, paged } = await stores({ firstRows: 2, maxRows: 2 })
      const both = await collectMigrationRows(whole.scan('migration_history_restrictions'))
      expect(new Set(both.map((row) => row.runId))).toEqual(new Set([RUN, OTHER]))
      const mine = await collectMigrationRows(paged.restrictionRows(RUN))
      expect(mine.length).toBe(both.length / 2)
      expect(mine.every((row) => row.runId === RUN)).toBe(true)
      expect(mine).toEqual(await collectMigrationRows(whole.restrictionRows(RUN)))
    })

    test('pages grow while their bytes are few and shrink when they are many', async () => {
      const { whole } = await stores()
      const limits: number[] = []
      const watched: ConversionTargetConnection = {
        provider: h.target.provider,
        async execute(sql, values) {
          const limit = /LIMIT (\d+)$/.exec(sql)
          if (limit && sql.includes('migration_row_dispositions')) limits.push(Number(limit[1]))
          return h.target.execute(sql, values)
        },
        transaction: (body) => h.target.transaction(body),
        close: () => h.target.close(),
      }
      const all = await collectMigrationRows(whole.dispositions({ runId: RUN }))
      const growing = createMigrationMetaStore({
        target: watched,
        registry: persistenceSchema,
        paging: { firstRows: 2, maxRows: 8, lowBytes: 1e12, highBytes: 2e12 },
      })
      expect(await collectMigrationRows(growing.dispositions({ runId: RUN }))).toEqual(all)
      expect(limits.slice(0, 4)).toEqual([2, 4, 8, 8])
      limits.length = 0
      // Every page is over the budget: halved down to one row a page, and still complete.
      const shrinking = createMigrationMetaStore({
        target: watched,
        registry: persistenceSchema,
        paging: { firstRows: 8, maxRows: 8, lowBytes: 0, highBytes: 1 },
      })
      expect(await collectMigrationRows(shrinking.dispositions({ runId: RUN }))).toEqual(all)
      expect(limits.slice(0, 5)).toEqual([8, 4, 2, 1, 1])
      expect(Math.min(...limits)).toBe(1)
    })

    test('a store on a transaction connection pages inside the transaction', async () => {
      const { whole } = await stores()
      const expected = await collectMigrationRows(whole.records(RUN))
      const inside = await h.target.transaction(async (tx) =>
        collectMigrationRows(
          createMigrationMetaStore({
            target: tx,
            registry: persistenceSchema,
            paging: { firstRows: 1, maxRows: 2 },
          }).records(RUN),
        ),
      )
      expect(inside).toEqual(expected)
    })

    // The replayed load refusals are read with a filter outside the key (`kind`) across pages; each
    // unit gets the same decisions, whatever their order (design §2.4).
    test('load refusals read across pages give every unit the same decisions', async () => {
      const { whole, paged } = await stores({ firstRows: 2, maxRows: 2 })
      await h.target.transaction(async (tx) => {
        const store = whole.withConnection(tx)
        for (let i = 0; i < 9; i++) {
          const key = encodeMigrationKey('maintenance_state', [canonicalValue(`refused-${i}`)])
          await store.insert('migration_row_dispositions', {
            runId: RUN,
            sourceTable: 'maintenance_state',
            sourcePhase: 'current',
            sourceKey: key,
            ordinal: 0,
            unitId: `unit-${i % 3}`,
            class: 'archived',
            kind: 'archived',
            ruleId: 'fixture/copy',
            ruleVersion: 1,
            targetsJson: [],
            archiveRef: null,
            decisionJson: { code: RESOLUTION_CODES.loadRejected, detail: { refused: i } },
            historyJson: null,
            codecColumnsJson: null,
            allocationJson: null,
          })
        }
      })
      const settle = (found: ReadonlyMap<string, readonly unknown[]>) =>
        Object.fromEntries(
          [...found].map(([unit, list]) => [unit, list.map((item) => JSON.stringify(item)).sort()]),
        )
      const all = settle(await readLoadRejections(whole, RUN))
      expect(Object.values(all).flat()).toHaveLength(9)
      expect(settle(await readLoadRejections(paged, RUN))).toEqual(all)
    })
  },
  { sourceMode: 'none' },
)
