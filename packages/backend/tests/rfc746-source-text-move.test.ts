// RFC-746 D — a move to PostgreSQL does not begin while the database holds a text PostgreSQL cannot store and nobody has said
// what to do about it.
//
// An earlier version came upon such a text in the middle of the copy and ended with an error that named neither the table nor
// the row. A start looks first now: it is refused before anything of the move exists, unless the person chose to have the
// character replaced, and then the rows are written down before the first one is copied. No case here needs PostgreSQL. The
// address of the target is not set, so a start that gets past the question ends with the error about the address.
import { afterEach, describe, expect, test } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StartDatabaseMigrationInput } from '@agent-workflow/shared'

import { DATABASE_MIGRATION_TEXT_REPLACEMENTS_FILE } from '@/modules/system-operations/infrastructure/fileDatabaseMigrationArtifactStore'

import { contractRow, contractTable, insertAsItIs } from './helpers/contractRows'
import { databaseFileOf, moveCoordinator, movesOf } from './helpers/moveCoordinator'
import { createTestDb } from './helpers/testDatabase'

const PAST_THE_QUESTION = { code: 'postgresql-url-env-missing' }
const START: StartDatabaseMigrationInput = {
  idempotencyKey: 'rfc746-start-01',
  target: {
    provider: 'postgresql',
    urlEnv: 'RFC746_INTENTIONALLY_MISSING_URL',
    poolMax: 1,
    connectTimeoutMs: 5_000,
    statementTimeoutMs: 30_000,
    idleTimeoutMs: 30_000,
  },
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type Row = readonly [table: string, values: Readonly<Record<string, unknown>>]

/** An installation on SQLite whose database holds these rows as an earlier version stored them. */
async function installation(rows: readonly Row[]) {
  const root = mkdtempSync(join(tmpdir(), 'rfc746-start-'))
  roots.push(root)
  const source = await createTestDb({ provider: 'sqlite' })
  try {
    const sqlite = (source.db as unknown as { $client: Database }).$client
    for (const [index, [id, values]] of rows.entries()) {
      const table = contractTable(id)
      insertAsItIs(sqlite, table, contractRow(table, index + 1, values))
    }
    writeFileSync(databaseFileOf(root), sqlite.serialize())
  } finally {
    await source.close()
  }
  const moves = movesOf(root)
  return {
    coordinator: moveCoordinator(root),
    /** What stands on the disk of any move that was begun. */
    begun: () => (existsSync(moves) ? readdirSync(moves) : []),
    forgetTheRows: (operationId: string) =>
      rmSync(join(moves, operationId, DATABASE_MIGRATION_TEXT_REPLACEMENTS_FILE)),
  }
}

const REPLACEABLE: Row = ['task_feedback', { body_md: 'a\0b' }]
const FIXED: Row = ['agents', { description: 'a\0b' }]

describe('RFC-746 the start of a move and the texts PostgreSQL cannot store', () => {
  test('without a choice the start is refused: it says where they are and what can be done, and no move exists', async () => {
    const { coordinator, begun } = await installation([REPLACEABLE])

    await expect(coordinator.start(START)).rejects.toMatchObject({
      category: 'conflict',
      code: 'database-migration-source-text',
      // Both commands run as they stand here.
      message:
        '1 row(s) hold a character that PostgreSQL cannot store (usually NUL, U+0000); the move has not started. ' +
        `\`agent-workflow db preflight --to postgresql --url-env ${START.target.urlEnv}\` lists them. Change them on ` +
        'their page first, or have the character replaced in the copy ' +
        `(\`agent-workflow db migrate --to postgresql --url-env ${START.target.urlEnv} --auto --replace-nul\`).`,
      details: {
        count: 1,
        fixedRowCount: 0,
        rows: [{ table: 'task_feedback', key: ['id-1'], columns: ['body_md'], replaceable: true }],
      },
    })
    expect(await coordinator.list()).toEqual([])
    expect(begun()).toEqual([])
  })

  test('a row nobody can replace holds the move up with the choice as well', async () => {
    const { coordinator, begun } = await installation([REPLACEABLE, FIXED])

    await expect(coordinator.start({ ...START, replaceNul: true })).rejects.toMatchObject({
      code: 'database-migration-source-text',
      message: expect.stringContaining('1 of them cannot be replaced'),
      details: {
        count: 2,
        fixedRowCount: 1,
        rows: [
          { table: 'agents', key: ['id-2'], columns: ['description'], replaceable: false },
          { table: 'task_feedback', key: ['id-1'], columns: ['body_md'], replaceable: true },
        ],
      },
    })
    expect(begun()).toEqual([])
  })

  test('a refusal brings the first 50 rows and the number of all', async () => {
    const { coordinator } = await installation(Array.from({ length: 51 }, () => REPLACEABLE))

    const refused = await coordinator.start(START).catch((error: unknown) => error)
    expect(refused).toMatchObject({ details: { count: 51, fixedRowCount: 0 } })
    expect((refused as { details: { rows: unknown[] } }).details.rows).toHaveLength(50)
  })

  test('with the choice the move begins, and all its rows are written down before one is copied', async () => {
    const { coordinator } = await installation([
      REPLACEABLE,
      ['maintenance_runs', { error_message: 'a\0b', payload_json: '{"text":"\\ud83d"}' }],
    ])

    await expect(coordinator.start({ ...START, replaceNul: true })).rejects.toMatchObject(
      PAST_THE_QUESTION,
    )
    const [operation] = await coordinator.list()
    expect(operation).toMatchObject({
      phase: 'planned',
      failure: { detailCode: PAST_THE_QUESTION.code },
    })
    // Nothing is replaced until the copy is done.
    expect(operation!.replacedRows).toBeUndefined()
    const { operationId } = operation!
    const list = await coordinator.readArtifact({ operationId, kind: 'text-replacements' })
    expect(JSON.parse(list.json)).toEqual({
      version: 1,
      operationId,
      rows: [
        { table: 'task_feedback', key: ['id-1'], columns: ['body_md'] },
        { table: 'maintenance_runs', key: ['id-2'], columns: ['payload_json', 'error_message'] },
      ],
    })
  })

  // The program ended after the operation was made and before its rows were: what stands on the disk then is an operation
  // that knows nothing of them. The copy would come upon the first one with the target half filled.
  test('a move that ended before its rows were written down looks for them again when it is resumed', async () => {
    const { coordinator, forgetTheRows } = await installation([REPLACEABLE])
    await expect(coordinator.start({ ...START, replaceNul: true })).rejects.toMatchObject(
      PAST_THE_QUESTION,
    )
    const [operation] = await coordinator.list()
    const { operationId } = operation!

    // With its rows it goes on: nobody is asked a second time.
    await expect(coordinator.resume({ operationId })).rejects.toMatchObject(PAST_THE_QUESTION)

    forgetTheRows(operationId)
    await expect(coordinator.resume({ operationId })).rejects.toMatchObject({
      code: 'database-migration-source-text',
      details: { count: 1, fixedRowCount: 0 },
    })
  })

  test('a move of a database without such a text is resumed as before', async () => {
    const { coordinator } = await installation([['task_feedback', { body_md: 'a' }]])
    await expect(coordinator.start(START)).rejects.toMatchObject(PAST_THE_QUESTION)
    const [operation] = await coordinator.list()

    await expect(coordinator.resume({ operationId: operation!.operationId })).rejects.toMatchObject(
      PAST_THE_QUESTION,
    )
  })

  test('a database without such a text is not asked about: the choice changes nothing, and no list is written', async () => {
    for (const replaceNul of [undefined, true]) {
      const { coordinator } = await installation([
        ['task_feedback', { body_md: 'a\ufffdb \\u0000' }],
      ])

      await expect(
        coordinator.start({ ...START, ...(replaceNul === undefined ? {} : { replaceNul }) }),
      ).rejects.toMatchObject(PAST_THE_QUESTION)
      const [operation] = await coordinator.list()
      await expect(
        coordinator.readArtifact({
          operationId: operation!.operationId,
          kind: 'text-replacements',
        }),
      ).rejects.toMatchObject({ code: 'database-migration-artifact-unavailable' })
    }
  })
})
