// RFC-746 D — a whole move to a real PostgreSQL of a database that holds texts PostgreSQL cannot store.
//
// The scan, the refusal of a start, the copy and the digests have suites of their own. What only a server can show is here:
// that nothing is written to it before the person has chosen, that it takes every row afterwards, and that the program goes
// on in the new database with what waited in the old one. An earlier version stopped in the middle of the copy instead, with
// an error that named neither the table nor the row.
//
// The cases run on PostgreSQL only. A move begins in an empty database, so each one gets a database of its own.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseConfig, StartDatabaseMigrationInput } from '@agent-workflow/shared'
import { SQL } from 'bun'
import { eq } from 'drizzle-orm'

import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { sha256Hex } from '@/platform/contracts/hash'
import { createCommittedEventDeliveryPersistence } from '@/platform/events/committed/deliveryPersistence'
import { logicalChunkPath } from '@/platform/persistence/logicalArtifactFiles'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { tablesOf } from '@/platform/persistence/sessionTables'

import { sqliteSourceHome } from './helpers/archiveMemberFixtures'
import { createBackup } from './helpers/backups'
import { contractRow, contractTable, insertAsItIs, rowLines } from './helpers/contractRows'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import { databaseFileOf, moveCoordinator, movesOf } from './helpers/moveCoordinator'
import { OLD_TEXT, STORED_TEXT } from './helpers/oldGateOperations'
import { appendEvent, writeOldInstallation, type OldInstallation } from './helpers/oldInstallation'
import { PARSED_JSON_COLUMNS } from './helpers/parsedJsonColumns'
import { DESIGNER } from './helpers/questionDispatchFixture'
import { coldRestoreForTest } from './helpers/restoreOperations'
import {
  createRfc395FixtureDatabase,
  type FixtureDatabase,
} from './helpers/rfc395FixturePostgresql'
import { openDb } from './helpers/sqliteDatabase'
import {
  gatesOf,
  goOnWithAnswer,
  NOW,
  prepareClarifyOpening,
  statusOf,
} from './helpers/waitingGates'

// A move creates every table of the program and copies it: several seconds each, and one case makes two of them.
ensureMinDefaultTimeout(240_000)

const CONTRACT = getLogicalSchemaContract()
const URL_ENV = 'RFC746_TARGET_URL'
const TARGET = {
  provider: 'postgresql',
  urlEnv: URL_ENV,
  poolMax: 4,
  connectTimeoutMs: 5_000,
  statementTimeoutMs: 30_000,
  idleTimeoutMs: 30_000,
} as const satisfies DatabaseConfig
const START: StartDatabaseMigrationInput = { idempotencyKey: 'rfc746-move-01', target: TARGET } // gitleaks:allow
const PARSED = Object.keys(PARSED_JSON_COLUMNS).sort()

/** Where the program finds the address of the target. */
type Target = Readonly<Record<typeof URL_ENV, string>>

if (resolveTestProviders(process.env).includes('postgresql'))
  describe('RFC-746 a move of a database with old texts [postgresql]', () => {
    const template = mkdtempSync(join(tmpdir(), 'rfc746-old-'))
    let old: OldInstallation
    beforeAll(async () => {
      old = await writeOldInstallation(template)
    })
    afterAll(() => rmSync(template, { recursive: true, force: true }))

    const folders: string[] = []
    const databases: FixtureDatabase[] = []
    afterEach(async () => {
      for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
      for (const database of databases.splice(0)) await database.drop()
    })

    function emptyFolder(): string {
      const folder = mkdtempSync(join(tmpdir(), 'rfc746-move-'))
      folders.push(folder)
      return folder
    }

    /** The old installation, byte for byte the same each time. */
    function oldInstallation(): string {
      const appHome = emptyFolder()
      cpSync(template, appHome, { recursive: true })
      return appHome
    }

    async function emptyTarget(): Promise<Target> {
      const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
      const url = urlEnv ? process.env[urlEnv] : undefined
      if (!url) throw new Error('these cases need a disposable PostgreSQL server')
      const database = await createRfc395FixtureDatabase(url)
      databases.push(database)
      return { [URL_ENV]: database.url }
    }

    async function ask(target: Target, statement: string): Promise<Record<string, unknown>[]> {
      const server = new SQL(target[URL_ENV], { max: 1 })
      try {
        const rows = (await server.unsafe(statement)) as Record<string, unknown>[]
        return rows.map((row) => ({ ...row }))
      } finally {
        await server.close()
      }
    }

    /** The new database as the program opens it after the move. */
    async function inTheNewDatabase(
      target: Target,
      operationId: string,
      body: (db: PersistenceDb) => Promise<void>,
    ): Promise<void> {
      const runtime = createPostgresqlDatabaseRuntime({
        config: TARGET,
        generationId: `dbg_pg_${operationId.slice(4)}`,
        env: target,
      })
      try {
        await body(
          createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding }),
        )
      } finally {
        await runtime.close()
      }
    }

    test('every row is listed, and until somebody has chosen nothing is written to the target', async () => {
      const target = await emptyTarget()
      const coordinator = moveCoordinator(oldInstallation(), { env: target })
      // The database has what the case is about: a text column, a part of a key, each column PostgreSQL reads as JSON.
      const columns = new Set(
        old.refused.flatMap(({ table, columns }) => columns.map((column) => `${table}.${column}`)),
      )
      expect(
        [...PARSED, 'task_feedback.body_md', 'task_node_clarify_directives.shard_key'].filter(
          (column) => !columns.has(column),
        ),
      ).toEqual([])

      const { sourceText } = await coordinator.preflight({ target: TARGET })
      expect(rowLines(sourceText.rows)).toEqual(rowLines(old.refused))
      const count = old.refused.length
      expect(sourceText).toMatchObject({ rowCount: count, fixedRowCount: 0 })

      await expect(coordinator.start(START)).rejects.toMatchObject({
        code: 'database-migration-source-text',
        details: { count, fixedRowCount: 0 },
      })
      expect(await coordinator.list()).toEqual([])
      expect(await coordinator.preflight({ target: TARGET })).toMatchObject({
        targetState: 'empty',
        applicationTableCount: 0,
        metadataTableCount: 0,
      })
    })

    test('with the choice every row arrives, and the program goes on with what waited', async () => {
      const appHome = oldInstallation()
      const target = await emptyTarget()
      const coordinator = moveCoordinator(appHome, { env: target })

      const moved = await coordinator.start({ ...START, replaceNul: true })
      expect(moved).toMatchObject({
        phase: 'accepting-writes',
        failure: null,
        progress: { tablesCompleted: CONTRACT.tables.length },
        replacedRows: old.refused.length,
      })
      const { operationId } = moved
      const list = await coordinator.readArtifact({ operationId, kind: 'text-replacements' })
      expect(rowLines(JSON.parse(list.json).rows)).toEqual(rowLines(old.refused))
      const source = readFileSync(databaseFileOf(appHome))
      expect(source.equals(readFileSync(databaseFileOf(template)))).toBe(true)

      const parsed = await ask(
        target,
        PARSED.map((name) => {
          const [table, column] = name.split('.')
          return `SELECT '${name}' AS name, count("${column}"::jsonb)::int AS rows FROM agent_workflow."${table}"`
        }).join(' UNION ALL '),
      )
      expect(parsed).toHaveLength(PARSED.length)
      expect(parsed.filter(({ rows }) => rows === 0)).toEqual([])

      await inTheNewDatabase(target, operationId, async (db) => {
        // A copy that goes on from a key it has replaced leaves rows out where a table is longer than one part of the copy.
        const { taskNodeClarifyDirectives } = tablesOf(db)
        const shards = await db
          .select({ key: taskNodeClarifyDirectives.shardKey })
          .from(taskNodeClarifyDirectives)
          .where(eq(taskNodeClarifyDirectives.taskId, old.shards.taskId))
        expect(shards.map(({ key }) => key).sort()).toEqual(
          old.shards.keys.map((key) => key.replace(OLD_TEXT, STORED_TEXT)).sort(),
        )

        const { taskExecutionEffects, taskExecutionLineageOperationRecords } = tablesOf(db)
        for (const table of [taskExecutionEffects, taskExecutionLineageOperationRecords]) {
          const paths = await db
            .select({ json: table.slotPathJson, digest: table.slotPathDigest })
            .from(table)
            .where(eq(table.requestHash, 'request_hash-1'))
          expect(paths).toHaveLength(1)
          expect(paths[0]!.json).toContain(STORED_TEXT)
          expect(paths[0]!.digest).toBe(sha256Hex(paths[0]!.json))
        }

        await expectEventsTaken(db)

        const { operationId: openingId, ...asking } = old.opening
        const opening = await prepareClarifyOpening(db, asking, STORED_TEXT)
        expect(opening.operation.id).toBe(openingId)
        await gatesOf(db).parkPrepared({ prepared: opening.prepared, now: NOW + 1 })
        expect(await statusOf(db, asking.taskId)).toBe('awaiting_human')

        const { taskId, operationId: questionId } = old.question
        expect(await gatesOf(db).settleManualQuestionParks({ taskId, now: NOW + 1 })).toMatchObject(
          {
            parked: true,
            operationIds: [questionId],
          },
        )
        expect(await statusOf(db, taskId)).toBe('awaiting_human')

        expect(await goOnWithAnswer(db, old.answer)).toEqual([DESIGNER])
      })
    })

    /** Whoever waits for the two events gets them, and one of them that is sent once more is still the same event. */
    async function expectEventsTaken(db: PersistenceDb): Promise<void> {
      const { hashed, inHex } = old.events
      const deliveries = createCommittedEventDeliveryPersistence(db)
      const now = Date.now()
      const taken = new Map<string, { readonly payload: unknown; readonly digest: string }>()
      for (;;) {
        const claim = await deliveries.claimNext({ workerId: 'rfc746', now })
        if (claim === null) break
        const { envelope, payloadDigest: digest } = claim.event
        taken.set(envelope.eventId, { payload: envelope.payload, digest })
      }
      const payload = { value: STORED_TEXT }
      expect(taken.get(hashed)).toMatchObject({ payload })
      expect(taken.get(inHex)).toMatchObject({
        payload,
        digest: expect.stringMatching(/^canonical-hex-v1:[0-9a-f]+$/),
      })
      expect(await appendEvent(db, 'hashed', OLD_TEXT)).toBe(hashed)
    }

    /** Every table of the program in the target, with the number of its rows and a digest over all of them. */
    async function contentOf(target: Target): Promise<Record<string, unknown>[]> {
      return await ask(
        target,
        CONTRACT.tables
          .map(
            ({ id, providerTables }) =>
              `SELECT '${id}' AS name, count(*)::int AS rows, md5(string_agg(t::text, '|' ORDER BY t::text)) AS digest FROM agent_workflow."${providerTables.postgresql}" AS t`,
          )
          .join(' UNION ALL '),
      )
    }

    test('a move that stopped in the middle and is resumed ends with the same rows as one that did not', async () => {
      const appHome = oldInstallation()
      const target = await emptyTarget()
      const moves = movesOf(appHome)
      const directives = contractTable('task_node_clarify_directives')
      const secondPartWritten = () =>
        existsSync(moves) &&
        readdirSync(moves).some((move) =>
          existsSync(logicalChunkPath(join(moves, move), directives, 1)),
        )
      let stopped = false
      const coordinator = moveCoordinator(appHome, {
        env: target,
        // The clock is asked right before a part goes to the target. The first one with replaced keys is there already.
        now: () => {
          if (stopped || !secondPartWritten()) return Date.now()
          stopped = true
          throw Object.assign(new Error('the connection is gone'), { code: 'ECONNRESET' })
        },
      })
      await expect(coordinator.start({ ...START, replaceNul: true })).rejects.toThrow(
        'the connection is gone',
      )
      const [operation] = await coordinator.list()
      expect(operation).toMatchObject({
        phase: 'copying',
        failure: { category: 'copy-transient', retryable: true },
      })
      expect(operation!.replacedRows).toBeUndefined()

      // Whoever resumes it knows only what stands on the disk: nobody is asked a second time.
      const resumed = await moveCoordinator(appHome, { env: target }).resume({
        operationId: operation!.operationId,
      })
      expect(resumed).toMatchObject({
        phase: 'accepting-writes',
        failure: null,
        replacedRows: old.refused.length,
      })

      const undisturbed = await emptyTarget()
      await moveCoordinator(oldInstallation(), { env: undisturbed }).start({
        ...START,
        replaceNul: true,
      })
      const content = await contentOf(target)
      expect(content).toEqual(await contentOf(undisturbed))
      expect(
        content.find(({ name }) => name === directives.id)!.rows as number,
      ).toBeGreaterThanOrEqual(old.shards.keys.length)
    })

    const feedback = contractTable('task_feedback')
    const oneFeedback = contractRow(feedback, 1, { body_md: OLD_TEXT })

    // PostgreSQL answers differently for each: a text cannot hold the character itself, a column with a check refuses the
    // escape of it, and a column that only a query reads as JSON takes it without a word.
    const runs = contractTable('maintenance_runs')
    const evaluations = contractTable('workflow_evaluations')
    const ESCAPED = '{"text":"a\\u0000b"}'
    const oneEvaluation = contractRow(evaluations, 1, { snapshot_json: ESCAPED })
    for (const { table, row, column } of [
      { table: feedback, row: oneFeedback, column: 'body_md' },
      { table: runs, row: contractRow(runs, 1, { payload_json: ESCAPED }), column: 'payload_json' },
      { table: evaluations, row: oneEvaluation, column: 'snapshot_json' },
    ])
      test(`a text that comes in after the scan ends the move, and its table and key are named: ${table.id}.${column}`, async () => {
        const appHome = emptyFolder()
        const source = sqliteSourceHome(appHome).$client
        writeFileSync(databaseFileOf(appHome), source.serialize())
        source.close()
        const coordinator = moveCoordinator(appHome, {
          env: await emptyTarget(),
          // Work that was under way when the move began still writes its result.
          freezeAndDrain: async () => {
            const late = openDb({ path: databaseFileOf(appHome), journalMode: 'preserve' }).$client
            insertAsItIs(late, table, row)
            late.close()
          },
        })

        await expect(coordinator.start(START)).rejects.toMatchObject({
          code: 'source-codec-text-nul',
        })
        expect(await coordinator.list()).toMatchObject([
          {
            phase: 'copying',
            failure: {
              category: 'source-codec',
              detailCode: 'source-codec-text-nul',
              retryable: false,
              sourceText: { table: table.id, key: ['id-1'], columns: [column] },
            },
          },
        ])
      })

    for (const { table, row, column } of [
      { table: feedback, row: oneFeedback, column: 'body_md' },
      { table: evaluations, row: oneEvaluation, column: 'snapshot_json' },
    ])
      test(`a restore of a backup with such a text names its table and key as well: ${table.id}.${column}`, async () => {
        const source = emptyFolder()
        const db = sqliteSourceHome(source)
        insertAsItIs(db.$client, table, row)
        const backup = await createBackup({ contract: CONTRACT, db, appHome: source })
        db.$client.close()

        const restored = coldRestoreForTest(backup.path, {
          appHome: emptyFolder(),
          databaseConfig: TARGET,
          env: await emptyTarget(),
          noSafetyBackup: true,
        })
        await expect(restored).rejects.toMatchObject({
          code: 'restore-operation-incomplete',
          details: {
            failure: {
              code: 'source-codec-text-nul',
              message: `${table.id}, key id-1: ${column} holds a character that PostgreSQL cannot store (usually NUL, U+0000)`,
            },
          },
        })
      })
  })
