// RFC-746 D — before a database moves to PostgreSQL, every row whose text PostgreSQL cannot store is found, and no other; the
// copy of such a row gets `�` there and digests that fit it.
//
// A row the scan misses stops the move in the middle of the copy. A row it reports without need holds the move up. A digest
// that is not made again breaks the data of a move that ended well.
import { afterEach, describe, expect, test } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { gateOperationDigests } from '@/modules/collaboration/composition/gateOperationDigests'
import { sourceTextOf, sourceTextRules } from '@/modules/system-operations/domain/sourceTexts'
import { sha256Hex } from '@/platform/contracts/hash'
import {
  decodeLogicalRow,
  encodeLogicalRow,
  type CanonicalLogicalRow,
} from '@/platform/persistence/logicalDatabaseArtifact'
import { openSqliteLogicalSource } from '@/platform/persistence/sqliteLogicalSource'
import { openSqliteLogicalSourceWorker } from '@/platform/persistence/sqliteLogicalSourceWorkerSupervisor'
import {
  storableRow,
  storedTexts,
  type RecomputedColumns,
  type UnstorableTextRow,
} from '@/platform/persistence/unstorableText'

import { contractRow, contractTable, insertAsItIs, rowLines } from './helpers/contractRows'
import { describeEachProvider } from './helpers/eachProvider'
import { PARSED_JSON_COLUMNS } from './helpers/parsedJsonColumns'

const CONTRACT = getLogicalSchemaContract()
const RULES = sourceTextRules(gateOperationDigests)

describe('RFC-746 the texts PostgreSQL can refuse', () => {
  test('are every text column, and of the JSON columns exactly those PostgreSQL parses', () => {
    const named = (json: boolean) =>
      CONTRACT.tables
        .flatMap((table) =>
          storedTexts(table)
            .filter((stored) => stored.json === json)
            .map(({ index }) => `${table.id}.${table.columns[index]!.name}`),
        )
        .sort()
    expect(named(true)).toEqual(Object.keys(PARSED_JSON_COLUMNS).sort())
    expect(named(false)).toEqual(
      CONTRACT.tables
        .flatMap((table) =>
          table.columns
            .filter(({ logicalCodec }) => ['text', 'text-identity'].includes(logicalCodec))
            .map(({ name }) => `${table.id}.${name}`),
        )
        .sort(),
    )
  })
})

describeEachProvider(
  'RFC-746 the scan of a database before it moves',
  (harness) => {
    const roots: string[] = []
    afterEach(() => {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
    })

    test('finds a text, a composite key and each parsed JSON column, and nothing that only looks alike', async () => {
      const { $client: sqlite } = harness.db as unknown as { readonly $client: Database }
      // The rows are made up: they point to nothing and name states that do not exist.
      sqlite.exec('PRAGMA foreign_keys = OFF')
      sqlite.exec('PRAGMA ignore_check_constraints = ON')
      let inserted = 0
      const insert = (id: string, values: Readonly<Record<string, string>>): UnstorableTextRow => {
        const table = contractTable(id)
        inserted += 1
        const row = contractRow(table, inserted + 1_000, values)
        insertAsItIs(sqlite, table, row)
        return {
          table: id,
          key: table.migrationKey.map((column) => String(row[column])),
          columns: Object.keys(values),
        }
      }

      const parsed = Object.keys(PARSED_JSON_COLUMNS).map((name) => name.split('.'))
      const refused = [
        insert('task_feedback', { body_md: 'a\0b' }),
        insert('task_node_clarify_directives', { shard_key: 'part\0 1', set_by: '\0' }),
        ...parsed.flatMap(([table, column]) =>
          ['a\\u0000b', 'cut \\ud83d', 'the other half \\uDE00'].map((text) =>
            insert(table!, { [column!]: `{"text":"${text}"}` }),
          ),
        ),
      ]
      // An escaped backslash before the six characters, a whole pair, the character for half a pair.
      insert('task_feedback', { body_md: 'the six characters \\u0000, and \ufffd' })
      for (const [table, column] of parsed)
        insert(table!, {
          [column!]: '{"text":"\\\\u0000 \\\\ud83d \\ud83d\\ude00 \u{1f600} \ufffd"}',
        })
      // PostgreSQL keeps every other JSON column as plain text: there the escapes are only characters.
      const plain = CONTRACT.tables.flatMap((table) =>
        table.columns
          .filter(
            ({ name, logicalCodec }) =>
              logicalCodec === 'json-text' && !(`${table.id}.${name}` in PARSED_JSON_COLUMNS),
          )
          .map(({ name }) => [table.id, name] as const),
      )
      expect(plain.length).toBeGreaterThan(100)
      for (const [table, column] of plain)
        insert(table, { [column]: '{"text":"a\\u0000b \\ud83d"}' })

      const root = mkdtempSync(join(tmpdir(), 'rfc746-scan-'))
      roots.push(root)
      const path = join(root, 'db.sqlite')
      writeFileSync(path, sqlite.serialize())
      const direct = openSqliteLogicalSource({
        path,
        contract: CONTRACT,
        metaTables: persistenceSchemaBinding.history.metaTables,
      })
      try {
        expect(rowLines(await direct.unstorableTexts())).toEqual(rowLines(refused))
      } finally {
        await direct.close()
      }
      // The move reads through a thread of its own, which has to carry the same answer.
      const worker = await openSqliteLogicalSourceWorker({
        path,
        contract: CONTRACT,
        schemaHistory: persistenceSchemaBinding.history,
      })
      try {
        expect(rowLines(await worker.unstorableTexts())).toEqual(rowLines(refused))
      } finally {
        await worker.close()
      }
    })
  },
  { providers: ['sqlite'] },
)

/** A row of a table with these values, and what the copy makes of it, by column name. */
function moved(
  id: string,
  values: Readonly<Record<string, unknown>>,
  recomputed: RecomputedColumns | null,
): { before: CanonicalLogicalRow; after: CanonicalLogicalRow; columns: Record<string, unknown> } {
  const table = contractTable(id)
  const before = encodeLogicalRow(table, contractRow(table, 1, values))
  const after = storableRow(table, storedTexts(table), before, recomputed)
  return { before, after, columns: { ...decodeLogicalRow(table, after) } }
}

describe('RFC-746 a row as PostgreSQL can store it', () => {
  test('a row without such a text is handed on as it is', () => {
    const { before, after } = moved(
      'workflow_evaluations',
      { status: 'the six characters \\u0000', summary_json: '{"text":"a\\u0000b \\ud83d"}' },
      () => {
        throw new Error('nothing was replaced, so nothing has to be made again')
      },
    )
    expect(after).toBe(before)
  })

  test('only what PostgreSQL refuses is replaced', () => {
    const json = '{"text":"a\\u0000b \\ud83d \\\\u0000"}'
    const { before, columns } = moved(
      'workflow_evaluations',
      { status: 'a\0b', summary_json: json, snapshot_json: json },
      null,
    )
    expect(columns).toEqual({
      ...decodeLogicalRow(contractTable('workflow_evaluations'), before),
      status: 'a\ufffdb',
      snapshot_json: '{"text":"a\ufffdb \ufffd \\\\u0000"}',
    })
  })

  test('a key is replaced along with the column it is made of', () => {
    const { after, columns } = moved('task_node_clarify_directives', { shard_key: 'a\0b' }, null)
    expect(after.key.map((part) => part.type === 'text' && part.value)).toEqual([
      'task_id-1',
      'node_id-1',
      'a\ufffdb',
    ])
    expect(columns.shard_key).toBe('a\ufffdb')
  })

  test('what depends on a text is made from the text that is stored', () => {
    const { columns } = moved('workflow_evaluations', { status: 'a\0b' }, ({ status }) => ({
      request_digest: `made from ${String(status)}`,
    }))
    expect(columns).toMatchObject({ status: 'a\ufffdb', request_digest: 'made from a\ufffdb' })
  })
})

describe('RFC-746 which rows the copy may change', () => {
  test('the list has tables of the schema on it, and none whose text has a digest in another row', () => {
    const tables = CONTRACT.tables.map(({ id }) => id)
    expect([...RULES.keys()].filter((id) => !tables.includes(id))).toEqual([])
    // The digest of an agent, a workflow, an MCP server, a plugin or a runtime is kept with approvals, installations and the
    // snapshots of tasks. Each of them has a page where a person can change the text.
    expect(
      ['agents', 'workflows', 'mcps', 'plugins', 'runtimes'].filter((id) => RULES.has(id)),
    ).toEqual([])
  })

  test('the digest of an event is made again in the form it was written in', () => {
    const old = '{"text":"a\\u0000b"}'
    const stored = '{"text":"a\ufffdb"}'
    const inHex = (text: string) => `canonical-hex-v1:${Buffer.from(text).toString('hex')}`
    for (const digest of [sha256Hex, inHex]) {
      const { columns } = moved(
        'committed_events',
        { payload_json: old, payload_digest: digest(old) },
        RULES.get('committed_events')!,
      )
      expect(columns).toMatchObject({ payload_json: stored, payload_digest: digest(stored) })
    }
  })

  test('the digest of a path of runs is made again wherever the path is kept', () => {
    const path = (occurrence: string) =>
      JSON.stringify([
        { stableNodeKey: 'fan-out', frozenOccurrenceKey: occurrence, workflowRevision: 1 },
      ])
    for (const table of ['task_execution_effects', 'task_execution_lineage_operation_records']) {
      const { columns } = moved(
        table,
        { slot_path_json: path('a\0b'), slot_path_digest: sha256Hex(path('a\0b')) },
        RULES.get(table)!,
      )
      expect(columns).toMatchObject({
        slot_path_json: path('a\ufffdb'),
        slot_path_digest: sha256Hex(path('a\ufffdb')),
      })
    }
  })

  test('the rows nobody can replace are listed first, for the move waits for them', () => {
    const found = [
      { table: 'agents', key: ['a1'], columns: ['description'] },
      { table: 'task_feedback', key: ['f1'], columns: ['body_md'] },
      { table: 'workflows', key: ['w1'], columns: ['name', 'description'] },
    ]
    expect(sourceTextOf(found, RULES)).toEqual({
      rowCount: 3,
      fixedRowCount: 2,
      rows: [
        { ...found[0]!, replaceable: false },
        { ...found[2]!, replaceable: false },
        { ...found[1]!, replaceable: true },
      ],
    })
  })
})
