// RFC-398 §4/§7.6: captured release outputs are the oracle, not the current runner. RFC-749: only the converter still ends such
// a move, so the commands of these cases run with the floor taken away; what a release answers is the last case of the suite.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  createLegacyMigrationFinalize,
  type LegacyFinalizeStep,
} from '@/modules/system-operations/infrastructure/epochSwitch/legacyMigrationFinalize'
import {
  installationBelowFloor,
  UPGRADE_FLOOR,
} from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import {
  DATABASE_MIGRATION_PHASES,
  markDatabaseFirstLiveWrite,
  verifyDatabaseMigrationManifest,
  type DatabaseMigrationManifest,
} from '@/modules/system-operations/domain/databaseMigration'
import { canonicalSchemaJson, digestSchemaContract } from '@/platform/persistence/schema/canonical'
import {
  digestDatabaseArtifact,
  writeDatabaseGenerationAtomic,
} from '@/platform/persistence/generationStore'
import { legacyEpochMigrationCommand } from '@/cli/epochMigrationLegacy'
import {
  decodeCopyTextField,
  describeRfc398Postgresql,
  pgQuote,
  plainDumpChunks,
  rfc398Postgresql,
} from './helpers/rfc398Postgresql'
import { resolveBackendCliCommand } from './helpers/releaseUpgrade/cliCommand'
import { describeChild, withStepReport } from './helpers/stuckChildReport'
import { takeUpgradeFloorAway } from './helpers/upgradeFloor'
import { changedFiles, homeState } from '../../../scripts/release-upgrade/lib/home-state'

const fixtures = join(import.meta.dirname, 'fixtures/release-upgrade/rfc349-finalize')
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const persistManifest = (path: string, manifest: DatabaseMigrationManifest) => {
  const value = { payload: manifest.payload, digest: digestSchemaContract(manifest.payload) }
  writeFileSync(path, canonicalSchemaJson(verifyDatabaseMigrationManifest(value)))
  return value
}
async function fixture(tag: string, beforeTemplate?: string) {
  const f = await rfc398Postgresql()
  try {
    const capture = read(join(fixtures, tag, 'capture.json')) as { operationId: string }
    let database = beforeTemplate ? await f.createFromTemplate(beforeTemplate) : null
    if (!database) {
      database = await f.create()
      await f.restore(database.database, join(fixtures, tag, 'before/postgres.sql.gz'))
    }
    const appHome = join(f.root, 'home')
    cpSync(join(fixtures, tag, 'before/home'), appHome, { recursive: true })
    const operationRoot = join(appHome, 'database-migrations', capture.operationId)
    const manifestPath = join(operationRoot, 'manifest.json')
    const rawBefore = verifyDatabaseMigrationManifest(read(manifestPath))
    const rawAfter = verifyDatabaseMigrationManifest(
      read(
        join(fixtures, tag, 'after/home/database-migrations', capture.operationId, 'manifest.json'),
      ),
    )
    const fingerprint = (await f.runtime(database.database).readiness()).databaseFingerprint
    // Preserve captured IDs, source identity, source/artifact paths and checkpoint times: finalize never opens those paths.
    // Only the live target fingerprint changes. Recompute envelope/previous/pointer digests, never mask them.
    const before = persistManifest(manifestPath, {
      ...rawBefore,
      payload: {
        ...rawBefore.payload,
        target: { ...rawBefore.payload.target, databaseFingerprint: fingerprint },
      },
    })
    const pointer = read(join(appHome, 'database-generation.json'))
    writeDatabaseGenerationAtomic({
      pointerPath: join(appHome, 'database-generation.json'),
      payload: {
        ...pointer.payload,
        manifestDigest: digestDatabaseArtifact(readFileSync(manifestPath)),
      },
    })
    const env = { ...process.env, AW_PG_URL: database.url, AGENT_WORKFLOW_HOME: appHome }
    // `-unwritten` captures (gate r1 P2-8): no PostgreSQL first write, so finalize advances
    // straight from `before`; otherwise status first refreshes firstLiveWriteAt.
    const unwritten = rawAfter.payload.firstLiveWriteAt === null
    const previousDigest = unwritten
      ? before.digest
      : markDatabaseFirstLiveWrite(before, {
          expectedRevision: before.payload.revision,
          ownerId: before.payload.owner.id,
          ownerFence: before.payload.owner.fence,
          now: rawAfter.payload.firstLiveWriteAt!,
        }).digest
    const expectedPayload = {
      ...rawAfter.payload,
      target: { ...rawAfter.payload.target, databaseFingerprint: fingerprint },
      previousDigest,
    }
    const expected = { payload: expectedPayload, digest: digestSchemaContract(expectedPayload) }
    const options = { appHome, env, now: () => rawAfter.payload.updatedAt }
    return {
      ...f,
      database,
      appHome,
      operationId: capture.operationId,
      operationRoot,
      manifestPath,
      before,
      expected,
      options,
      rawAfter,
      tag,
      unwritten,
    }
  } catch (error) {
    await f.close()
    throw error
  }
}
interface PrecomputedOracleSnapshot {
  readonly tables: readonly { readonly table_schema: string; readonly table_name: string }[]
  readonly rowsByTable: ReadonlyMap<string, readonly { readonly value: string }[]>
}

async function collectFinalizeSnapshot(
  sql: Awaited<ReturnType<typeof fixture>>['database']['sql'],
  tables: readonly { readonly table_schema: string; readonly table_name: string }[],
): Promise<Map<string, readonly { readonly value: string }[]>> {
  const nonEmpty = new Set<string>()
  for (let offset = 0; offset < tables.length; offset += 64) {
    const batch = tables.slice(offset, offset + 64)
    const probes = await sql.unsafe<{ name: string; present: boolean }[]>(
      batch
        .map(
          (table, idx) =>
            `SELECT $${idx + 1}::text AS name, EXISTS (SELECT 1 FROM ${pgQuote(String(table.table_schema))}.${pgQuote(String(table.table_name))}) AS present`,
        )
        .join(' UNION ALL '),
      batch.map((table) => `${table.table_schema}.${table.table_name}`),
    )
    for (const row of probes) {
      if (row.present) nonEmpty.add(row.name)
    }
  }
  const rowsByTable = new Map<string, readonly { readonly value: string }[]>()
  for (const table of tables) {
    const key = `${table.table_schema}.${table.table_name}`
    if (!nonEmpty.has(key)) {
      rowsByTable.set(key, [])
      continue
    }
    const name = `${pgQuote(String(table.table_schema))}.${pgQuote(String(table.table_name))}`
    // JSON text preserves every field, including bigint values, without JavaScript numeric coercion.
    const rows = await sql.unsafe<{ value: string }[]>(
      `SELECT row_to_json(row)::text AS value FROM ${name} AS row ORDER BY row_to_json(row)::text COLLATE "C"`,
    )
    rowsByTable.set(key, rows)
  }
  return rowsByTable
}

async function assertEquivalent(
  f: Awaited<ReturnType<typeof fixture>>,
  cachedOracle?: PrecomputedOracleSnapshot,
) {
  const actual = verifyDatabaseMigrationManifest(read(f.manifestPath))
  expect(actual).toEqual(f.expected)
  const receipt = read(join(f.operationRoot, 'receipt.json'))
  const expectedReceipt = read(
    join(fixtures, f.tag, 'after/home/database-migrations', f.operationId, 'receipt.json'),
  )
  expect(receipt).toEqual(expectedReceipt)
  expect(actual.payload.receiptDigest).toBe(
    digestDatabaseArtifact(readFileSync(join(f.operationRoot, 'receipt.json'))),
  )
  const pointer = read(join(f.appHome, 'database-generation.json'))
  const expectedPointer = read(join(fixtures, f.tag, 'after/home/database-generation.json'))
  expectedPointer.payload.manifestDigest = digestDatabaseArtifact(readFileSync(f.manifestPath))
  expectedPointer.digest = digestSchemaContract(expectedPointer.payload)
  expect(pointer).toEqual(expectedPointer)
  expect(pointer.payload.version).toBe(1)
  let oracleSnapshot = cachedOracle
  if (!oracleSnapshot) {
    const fresh = await f.create()
    await f.restore(fresh.database, join(fixtures, f.tag, 'after/postgres.sql.gz'))
    const tables = await fresh.sql.unsafe<{ table_schema: string; table_name: string }[]>(
      "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema IN ('agent_workflow','agent_workflow_meta') AND table_type='BASE TABLE' ORDER BY table_schema,table_name",
    )
    oracleSnapshot = {
      tables,
      rowsByTable: await collectFinalizeSnapshot(fresh.sql, tables),
    }
  }
  const actualRows = await collectFinalizeSnapshot(f.database.sql, oracleSnapshot.tables)
  for (const table of oracleSnapshot.tables) {
    const key = `${table.table_schema}.${table.table_name}`
    expect(actualRows.get(key) ?? []).toEqual(oracleSnapshot.rowsByTable.get(key) ?? [])
  }
}

/**
 * The CLI case was twice stopped at its 180 s limit with nothing to read (runs 50246538105 and 51283027703), and the cause
 * is not known. After 120 s it now says which step it is in and, for a CLI child, what the child printed, where its threads
 * wait, whether it still holds the installation's lock (its command is not done) and what its database sessions do; then it
 * ends the child, so the case fails with that child's exit. There is one report: a child started after it is neither
 * reported nor ended. Passing runs in the CI logs took 2.9 to 35.8 s.
 */
const CLI_REPORT_AFTER_MS = 120_000

async function describeCliChild(
  f: Awaited<ReturnType<typeof fixture>>,
  child: Bun.Subprocess,
  outputs: readonly string[],
): Promise<string> {
  const query = f.admin
    .unsafe(
      `SELECT pid, state, wait_event_type, wait_event, pg_blocking_pids(pid)::text AS blocked_by,
              (clock_timestamp() - state_change)::text AS since, left(query, 300) AS query
         FROM pg_stat_activity WHERE datname = $1 ORDER BY pid`,
      [f.database.database],
    )
    .then(
      (rows: unknown) => JSON.stringify(rows, null, 2),
      (error: unknown) => String(error),
    )
  // A server that does not answer is a finding too, and must not cost the rest of the report.
  const sessions = await Promise.race([
    query,
    Bun.sleep(5_000).then(() => '(the server did not answer in 5 s)'),
  ])
  return [
    describeChild(child),
    ...outputs,
    `installation lock held: ${existsSync(join(f.appHome, '.daemon.lock'))}`,
    `migration phase on disk: ${read(f.manifestPath).payload.phase}`,
    `database sessions: ${sessions}`,
  ].join('\n')
}

const CAPTURES = ['v0.18.19', 'v0.19.2', 'v0.18.19-unwritten', 'v0.19.2-unwritten'] as const
describeRfc398Postgresql('RFC-398 epoch-1 finalize release equivalence', () => {
  let suitePg: Awaited<ReturnType<typeof rfc398Postgresql>> | undefined
  const beforeTemplates = new Map<string, string>()
  const afterOracles = new Map<string, PrecomputedOracleSnapshot>()

  beforeAll(async () => {
    suitePg = await rfc398Postgresql()
    await Promise.all(
      CAPTURES.map(async (tag) => {
        const beforeTemplate = await suitePg!.createTemplate(
          join(fixtures, tag, 'before/postgres.sql.gz'),
        )
        beforeTemplates.set(tag, beforeTemplate)
        const afterOracle = await suitePg!.create()
        await suitePg!.restore(afterOracle.database, join(fixtures, tag, 'after/postgres.sql.gz'))
        const tables = await afterOracle.sql.unsafe<{ table_schema: string; table_name: string }[]>(
          "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema IN ('agent_workflow','agent_workflow_meta') AND table_type='BASE TABLE' ORDER BY table_schema,table_name",
        )
        afterOracles.set(tag, {
          tables,
          rowsByTable: await collectFinalizeSnapshot(afterOracle.sql, tables),
        })
      }),
    )
  }, 240_000)

  afterAll(async () => {
    beforeTemplates.clear()
    afterOracles.clear()
    if (suitePg) {
      await suitePg.close()
      suitePg = undefined
    }
  }, 60_000)

  const MAX_CONCURRENT_FINALIZE_TESTS = 3
  let activeFinalizeTests = 0
  const finalizeWaiters: Array<() => void> = []
  async function withFinalizeSlot<T>(work: () => Promise<T>): Promise<T> {
    while (activeFinalizeTests >= MAX_CONCURRENT_FINALIZE_TESTS) {
      await new Promise<void>((resolveWait) => finalizeWaiters.push(resolveWait))
    }
    activeFinalizeTests++
    try {
      return await work()
    } finally {
      activeFinalizeTests--
      finalizeWaiters.shift()?.()
    }
  }

  for (const tag of CAPTURES) {
    test.concurrent(
      `${tag}: refresh first-write, finalize, replay preserve every captured field and v1 pointer`,
      () =>
        withFinalizeSlot(async () => {
          const f = await fixture(tag, beforeTemplates.get(tag))
          try {
            const adapter = createLegacyMigrationFinalize(f.options)
            const status = await adapter.status(f.operationId)
            expect(status.phase).toBe('accepting-writes')
            expect(status.firstLiveWriteAt).toBe(f.rawAfter.payload.firstLiveWriteAt)
            expect(read(join(f.appHome, 'database-generation.json')).payload.version).toBe(1)
            await adapter.finalize(f.operationId)
            const bytes = readFileSync(f.manifestPath)
            await adapter.finalize(f.operationId)
            expect(readFileSync(f.manifestPath)).toEqual(bytes)
            await assertEquivalent(f, afterOracles.get(tag))
          } finally {
            await f.close()
          }
        }),
      180_000,
    )

    for (const step of [
      // Without a first write there is no refresh, so these two points are never reached.
      ...(tag.endsWith('-unwritten') ? [] : (['first-write-manifest', 'status-pointer'] as const)),
      'final-receipt',
      'target-finalized',
      'finalized-manifest',
      'finalized-pointer',
    ] as const satisfies readonly LegacyFinalizeStep[]) {
      test.concurrent(
        `${tag}: interrupted after ${step} replays to identical captured finalize output`,
        () =>
          withFinalizeSlot(async () => {
            const f = await fixture(tag, beforeTemplates.get(tag))
            try {
              const adapter = createLegacyMigrationFinalize({
                ...f.options,
                afterPersist(point) {
                  if (point === step) throw new Error(`interrupted:${step}`)
                },
              })
              await expect(adapter.finalize(f.operationId)).rejects.toThrow(`interrupted:${step}`)
              await createLegacyMigrationFinalize(f.options).finalize(f.operationId)
              await assertEquivalent(f, afterOracles.get(tag))
            } finally {
              await f.close()
            }
          }),
        180_000,
      )
    }
    test.concurrent(
      `${tag}: all non-accepting phases and rolled-back operations refuse finalize`,
      () =>
        withFinalizeSlot(async () => {
          const f = await fixture(tag, beforeTemplates.get(tag))
          try {
            for (const phase of DATABASE_MIGRATION_PHASES.filter(
              (phase) => !['accepting-writes', 'finalized'].includes(phase),
            )) {
              persistManifest(f.manifestPath, {
                ...f.before,
                payload: { ...f.before.payload, phase },
              })
              await expect(
                createLegacyMigrationFinalize(f.options).finalize(f.operationId),
              ).rejects.toMatchObject({ code: 'rfc349-operation-unfinished' })
            }
            persistManifest(f.manifestPath, {
              ...f.before,
              payload: {
                ...f.before.payload,
                rolledBackAt: 123,
                rollbackReceiptDigest: digestSchemaContract('rollback'),
              },
            })
            await expect(
              createLegacyMigrationFinalize(f.options).finalize(f.operationId),
            ).rejects.toMatchObject({ code: 'rfc349-operation-unfinished' })
          } finally {
            await f.close()
          }
        }),
      120_000,
    )
    test.concurrent(
      `${tag}: CLI status/finalize route to epoch-1 adapter and never emit v2`,
      () => {
        let child: Bun.Subprocess | undefined
        return withStepReport(
          {
            name: `${tag}: CLI status/finalize`,
            afterMs: CLI_REPORT_AFTER_MS,
            afterReport: () => child?.kill('SIGKILL'),
          },
          (steps) => {
            steps.begin('wait for one of the concurrent cases to end')
            return withFinalizeSlot(async () => {
              steps.begin('prepare the installation and its database')
              const f = await fixture(tag, beforeTemplates.get(tag))
              try {
                const cliCmd = resolveBackendCliCommand({ env: f.options.env })
                const hooks = join(f.root, 'hooks')
                mkdirSync(hooks)
                takeUpgradeFloorAway(hooks)
                const env = { ...f.options.env, AGENT_WORKFLOW_TEST_EPOCH_UPGRADE: hooks }
                for (const verb of ['status', 'finalize']) {
                  // Files and not pipes: once, on 2026-12-30, the command had done its work and ended, and nothing of its output
                  // arrived here until the time of the case was over (docs/audit-backlog.md, "用例挂满 180 秒").
                  const written = (name: string) => join(f.root, `${verb}.${name}`)
                  const running = Bun.spawn(
                    [...cliCmd, 'db', 'migration', verb, f.operationId, '--json'],
                    {
                      cwd: resolve(import.meta.dirname, '..'),
                      env,
                      stdout: Bun.file(written('stdout')),
                      stderr: Bun.file(written('stderr')),
                    },
                  )
                  child = running
                  const output = () => ({
                    out: readFileSync(written('stdout'), 'utf8'),
                    err: readFileSync(written('stderr'), 'utf8'),
                  })
                  steps.begin(`run db migration ${verb}`, () => {
                    const { out, err } = output()
                    return describeCliChild(f, running, [`stdout: ${out}`, `stderr: ${err}`])
                  })
                  const exit = await running.exited
                  const { out, err } = output()
                  child = undefined
                  expect({ exit, err }).toEqual({ exit: 0, err: '' })
                  expect(JSON.parse(out).phase).toBe(
                    verb === 'status' ? 'accepting-writes' : 'finalized',
                  )
                  expect(read(join(f.appHome, 'database-generation.json')).payload.version).toBe(1)
                }
                steps.begin('repeat finalize inside this process')
                expect(
                  (
                    await legacyEpochMigrationCommand({
                      ...f.options,
                      createApplication: () => createLegacyMigrationFinalize(f.options),
                      argv: ['finalize', f.operationId, '--json'],
                    })
                  )?.status,
                ).toBe('ok')
              } finally {
                steps.begin('close the pools and drop the database')
                await f.close()
              }
            })
          },
        )
      },
      180_000,
    )
  }

  test.concurrent(
    'a release ends no such move: both commands name the version to install first, and nothing changes',
    () =>
      withFinalizeSlot(async () => {
        const f = await fixture('v0.19.2', beforeTemplates.get('v0.19.2'))
        try {
          const tables = afterOracles.get('v0.19.2')!.tables
          const files = homeState(f.appHome)
          const rows = await collectFinalizeSnapshot(f.database.sql, tables)
          for (const verb of ['status', 'finalize']) {
            const child = Bun.spawn(
              [
                ...resolveBackendCliCommand({ env: f.options.env }),
                'db',
                'migration',
                verb,
                f.operationId,
                '--json',
              ],
              {
                cwd: resolve(import.meta.dirname, '..'),
                env: f.options.env,
                stdout: 'pipe',
                stderr: 'pipe',
                timeout: 60_000,
              },
            )
            const [exit, out, err] = await Promise.all([
              child.exited,
              new Response(child.stdout).text(),
              new Response(child.stderr).text(),
            ])
            expect({ exit, answer: `${out}${err}`.trim() }, verb).toEqual({
              exit: 1,
              answer: installationBelowFloor(UPGRADE_FLOOR, { restorePending: false }),
            })
          }
          expect(changedFiles(files, homeState(f.appHome))).toEqual([])
          expect(await collectFinalizeSnapshot(f.database.sql, tables)).toEqual(rows)
        } finally {
          await f.close()
        }
      }),
    180_000,
  )
})

// The captured release dumps are restored without a native psql (neither lane ships one); the
// decoder must reproduce COPY text format exactly or every equivalence oracle above is void.
test('plain-dump fixtures decode COPY text format and keep SQL between data blocks', () => {
  expect(decodeCopyTextField('\\N')).toBeNull()
  expect(decodeCopyTextField('a\\tb\\nc\\\\d\\x41\\101\\q')).toBe('a\tb\nc\\dAAq')
  expect(decodeCopyTextField('\\\\x0102')).toBe('\\x0102')
  expect(() => decodeCopyTextField('\\xff')).toThrow('unsupported COPY byte escape')
  expect(() => decodeCopyTextField('dangling\\')).toThrow('dangling COPY escape')
  const chunks = plainDumpChunks(
    [
      '\\restrict abc',
      'SET standard_conforming_strings = on;',
      'COPY s.t (a, b) FROM stdin;',
      "1\tit's",
      '2\t\\N',
      '\\.',
      "SELECT pg_catalog.setval('s.q', 2, true);",
      '\\unrestrict abc',
    ].join('\n'),
  )
  expect(chunks).toEqual([
    { kind: 'sql', text: 'SET standard_conforming_strings = on;' },
    {
      kind: 'copy',
      target: 's.t (a, b)',
      rows: [
        ['1', "it's"],
        ['2', null],
      ],
    },
    { kind: 'sql', text: "SELECT pg_catalog.setval('s.q', 2, true);" },
  ])
  expect(() => plainDumpChunks('COPY s.t (a) FROM stdin;\n1')).toThrow('unterminated COPY block')
  for (const tag of CAPTURES)
    for (const side of ['before', 'after']) {
      const dump = gunzipSync(readFileSync(join(fixtures, tag, side, 'postgres.sql.gz'))).toString()
      const blocks = plainDumpChunks(dump).filter((chunk) => chunk.kind === 'copy')
      expect(blocks.length).toBe((dump.match(/^COPY .+ FROM stdin;$/gm) ?? []).length)
      expect(blocks.some((chunk) => chunk.rows.length > 0)).toBe(true)
    }
})
