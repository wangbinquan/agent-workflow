// RFC-715 AC-1 / AC-3 / AC-4 (PostgreSQL, real processes; migration tier) — the standalone PostgreSQL restore killed
// with SIGKILL at every phase boundary (acceptance, mid-copy, copy verified, staged, generation activated, config
// swap, skills swap, pointer write, verification, verified before cleanup). The same `restore <tarball> --yes` (cold)
// or the next boot (staged) completes it: the backup's users are served from a NEW generation id (never the live one —
// research M9), the target stage ends `finalized`, the pointer is rewritten with `previous`. A staged restore is applied
// before the database is prepared (M8), and a pointer-less home killed mid-copy is resumed by the boot instead of being
// classified as an epoch-1 source (M12).
// RFC-717: the fixture holds a running task whose worktree the backup captured; every case loses the worktree first and
// checks that verification rebuilt it completely, including a kill inside the worktree step (`restore-worktree-added`,
// research D2). The PostgreSQL restore door now refuses an archive with skill rows and no skills tree as SQLite's does
// (it used to accept it and restore an empty tree); `--skip-integrity-check` admits it.
// RFC-723: every case is accepted by the CLI and finished by another process (the rerun or the boot); the verified journal
// still names the CLI as the accepting request (the PostgreSQL half of the SQLite matrix's check).
// RFC-749: from the first row it writes a restore cannot be called off any more. Whoever asks for that in the middle of the
// copy would keep a database with a part of the backup in it; no other test notices when a restore forgets to say that it
// begins to write.
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { createBackup } from './helpers/backups'
import { taskFixture, workflowFixture } from './helpers/model'
import { failAt, restoreOperationsForTest } from './helpers/restoreOperations'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'
import {
  boot,
  buildFixture,
  buildFixtureIn,
  cli,
  killAt,
  killMatrixHome,
  loseWorktree,
  pointerPayload,
  restoreOperations,
  retentionOf,
  skillsOf,
  verifiedWorktrees,
  WORKTREE_RESTORED,
  worktreeRestored,
  type KillMatrixHome,
  type KillMatrixTaskSeed,
} from './helpers/restoreKillMatrix'
import { seedTask, seedWorkflow, sqliteSourceHome } from './helpers/archiveMemberFixtures'

setDefaultTimeout(300_000)

const enabled = resolveTestProviders(process.env).includes('postgresql')
const realTest =
  enabled && resolvePostgresqlTestUrlEnv(process.env) !== undefined ? test : test.skip

const base: Record<string, string> = { ...(process.env as Record<string, string>) }
delete base.AGENT_WORKFLOW_TEST_EPOCH_UPGRADE
const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function urlEnv(): string {
  const name = resolvePostgresqlTestUrlEnv(process.env)
  if (name === undefined)
    throw new Error('the PostgreSQL kill matrix needs a disposable PostgreSQL URL')
  return name
}

async function withPool<T>(
  body: (
    pool: ReturnType<ReturnType<typeof createPostgresqlDatabaseRuntime>['providerPool']>,
  ) => Promise<T>,
): Promise<T> {
  const runtime = createPostgresqlDatabaseRuntime({
    config: {
      provider: 'postgresql',
      urlEnv: urlEnv(),
      poolMax: 2,
      connectTimeoutMs: 5_000,
      statementTimeoutMs: 30_000,
      idleTimeoutMs: 30_000,
    },
    generationId: 'dbg_rfc715_kill_matrix_probe',
  })
  try {
    return await body(runtime.providerPool())
  } finally {
    await runtime.close()
  }
}

const emptyTarget = () =>
  withPool(async (pool) => {
    await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
    await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
  })

const users = () =>
  withPool(async (pool) =>
    (
      await pool.unsafe(
        "SELECT username FROM agent_workflow.users WHERE username <> '__system__' ORDER BY username",
      )
    ).map((row) => String(row.username)),
  )

/** The logical target's stage for the restore's copy run (design §0.6: `finalized` once the restore is verified). */
const targetStage = (operationId: string) =>
  withPool(async (pool) => {
    const rows = await pool.unsafe(
      `SELECT record_json FROM agent_workflow_meta.migration_records WHERE run_id = $1 AND unit_id = 'epoch2-copy' AND ordinal = 0`,
      [operationId],
    )
    return rows[0] === undefined
      ? null
      : String((JSON.parse(String(rows[0].record_json)) as { stage?: unknown }).stage)
  })

const generations = () =>
  withPool(async (pool) =>
    (
      await pool.unsafe(
        "SELECT generation_id, state FROM agent_workflow_meta.generations WHERE state = 'active'",
      )
    ).map((row) => String(row.generation_id)),
  )

/** RFC-717: the running task's rows, written into the stopped fixture installation's active PostgreSQL generation. */
const seedPostgresqlTask: KillMatrixTaskSeed = async (template, worktree) => {
  const runtime = createPostgresqlDatabaseRuntime({
    config: {
      provider: 'postgresql',
      urlEnv: urlEnv(),
      poolMax: 2,
      connectTimeoutMs: 5_000,
      statementTimeoutMs: 30_000,
      idleTimeoutMs: 30_000,
    },
    generationId: pointerPayload(template).generationId,
  })
  try {
    const db = createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding })
    await seedWorkflow(db)
    await seedTask(db, {
      id: worktree.taskId,
      status: 'running',
      repoPath: worktree.repoPath,
      worktreePath: worktree.path,
      branch: worktree.branch,
    })
  } finally {
    await runtime.close()
  }
}

let fixture: Awaited<ReturnType<typeof buildFixtureIn>> | undefined
/** The fixture installation lives in the test database; every case copies its home and empties the target. */
async function preparedPostgresql() {
  if (fixture === undefined) {
    await emptyTarget()
    const seed = killMatrixHome(base)
    writeFileSync(
      join(seed.home, 'config.json'),
      JSON.stringify({ database: { provider: 'postgresql', urlEnv: urlEnv() } }),
    )
    fixture = await buildFixtureIn(seed, seedPostgresqlTask)
    roots.push(fixture.template.root)
  }
  return fixture as typeof fixture & { readonly worktree: NonNullable<typeof fixture.worktree> }
}

async function expectRestored(home: KillMatrixHome, previous: string | null): Promise<void> {
  const pointer = pointerPayload(home)
  const verified = restoreOperations(home).filter((operation) => operation.status === 'verified')
  expect(verified).toHaveLength(1)
  expect(pointer.generationId).toBe(String(verified[0]!.generationId))
  expect(pointer.generationId).toMatch(/^dbg_restore_/)
  expect(pointer.operationId).toBe(String(verified[0]!.operationId))
  expect(pointer.role).toBe('installed')
  expect(pointer.previous?.generationId ?? null).toBe(previous)
  expect(pointer.database.kind).toBe('postgresql-target')
  expect(await targetStage(String(verified[0]!.operationId))).toBe('finalized')
  expect(await generations()).toEqual([pointer.generationId])
  expect(await users()).toEqual(['alice'])
  expect(retentionOf(home)).toBe(7)
  expect(skillsOf(home)).toEqual(['skillA'])
  expect(verified[0]!.request).toEqual({ origin: 'cli', requestId: null })
}

const PG_POINTS = [
  'restore-accepted',
  'restore-stage-copied',
  'restore-stage-published',
  'restore-staged',
  'restore-after-generation-activated',
  'restore-after-config-swapped',
  'restore-after-skills-swapped',
  'restore-after-pointer-written',
  'restore-verify-normalized-task-execution',
  // RFC-717: inside the worktree step (after `git worktree add`, before the captured overlay).
  'restore-worktree-added',
  'restore-verified',
] as const

describe('RFC-715 PostgreSQL cold restore killed at every phase boundary', () => {
  for (const point of PG_POINTS)
    realTest(
      `killed at ${point}: the same command completes it (own backup, emptied target — M9 / M11 / M12)`,
      async () => {
        const { template, backup, worktree } = await preparedPostgresql()
        const home = killMatrixHome(base, template.home)
        roots.push(home.root)
        const original = pointerPayload(home).generationId
        await emptyTarget()
        await loseWorktree(worktree)
        expect((await killAt(home, point, ['restore', backup, '--yes'])).reached).toBeTrue()
        // Design §0.6: config and skills are swapped only after the new generation is activated (HEAD swapped them
        // before activation, M9's mixed files); the pointer is written after both swaps.
        const swapped =
          PG_POINTS.indexOf(point) >= PG_POINTS.indexOf('restore-after-config-swapped')
        expect(retentionOf(home)).toBe(swapped ? 7 : 9)
        expect(pointerPayload(home).generationId === original).toBe(
          PG_POINTS.indexOf(point) < PG_POINTS.indexOf('restore-after-pointer-written'),
        )
        if (point === 'restore-stage-copied') {
          const canceled = await cli(home, ['restore', 'cancel'])
          expect(canceled.output).toMatch(/restore operation \S+ can no longer be canceled/)
          expect(canceled.code).not.toBe(0)
        }
        const rerun = await cli(home, ['restore', backup, '--yes'])
        expect(rerun.output).toMatch(/restore (complete|already complete)/)
        expect(rerun.code).toBe(0)
        await expectRestored(home, original)
        expect(await worktreeRestored(worktree)).toEqual(WORKTREE_RESTORED)
        // RFC-717 AC-3 (implementation gate N2): the journal records the lost worktree as rebuilt, nothing skipped.
        expect(verifiedWorktrees(home)).toEqual({ reconstructed: 1, skipped: undefined })
        expect((await boot(home)).output).toMatch(/ listening url=/)
        expect(await users()).toEqual(['alice'])
      },
    )
})

describe('RFC-715 one physical operation at a time on real processes (M13)', () => {
  realTest('a staged SQLite restore refuses a provider move until it is canceled', async () => {
    const sqlite = await buildFixture(base)
    roots.push(sqlite.template.root)
    const home = killMatrixHome(base, sqlite.template.home)
    roots.push(home.root)
    await emptyTarget()
    expect((await cli(home, ['restore', sqlite.backup, '--stage'])).code).toBe(0)
    const move = ['db', 'migrate', '--to', 'postgresql', '--url-env', urlEnv(), '--auto']
    const refused = await cli(home, move)
    expect(refused.code).not.toBe(0)
    expect(refused.output).toContain(
      'another physical recovery operation is open: restore dbm_restore_',
    )
    expect(pointerPayload(home).provider).toBe('sqlite')
    expect((await cli(home, ['restore', 'cancel'])).code).toBe(0)
    const moved = await cli(home, move)
    expect(moved.output).not.toContain('another physical recovery operation is open')
    expect(pointerPayload(home).provider).toBe('postgresql')
  })
})

describe('RFC-715 PostgreSQL staged restore: applied before the database is prepared, the boot killed at every boundary', () => {
  for (const point of PG_POINTS.filter((candidate) => candidate !== 'restore-accepted'))
    realTest(`boot killed at ${point}: the next boot completes it (M8)`, async () => {
      const { template, backup, worktree } = await preparedPostgresql()
      const home = killMatrixHome(base, template.home)
      roots.push(home.root)
      const original = pointerPayload(home).generationId
      await emptyTarget()
      await loseWorktree(worktree)
      expect((await cli(home, ['restore', backup, '--stage'])).code).toBe(0)
      expect((await killAt(home, point, ['start', '--port', '0'])).reached).toBeTrue()
      const second = await boot(home)
      expect(second.output).toMatch(/ listening url=/)
      await expectRestored(home, original)
      expect(await worktreeRestored(worktree)).toEqual(WORKTREE_RESTORED)
      expect(verifiedWorktrees(home)).toEqual({ reconstructed: 1, skipped: undefined })
    })

  // The boot step runs before the installation is classified: a pointer-less target that already holds tables is an
  // epoch-1 source to the classification, which would start the automatic upgrade on the half-restored copy (research
  // M12a / M12b on HEAD: "automatic database upgrade started", `<db>_epoch2` databases left behind).
  for (const point of ['restore-stage-copied', 'restore-after-generation-activated'] as const)
    realTest(
      `a pointer-less home killed at ${point} is resumed by the boot, not classified as epoch 1 (M12)`,
      async () => {
        const { backup } = await preparedPostgresql()
        const home = killMatrixHome(base)
        roots.push(home.root)
        writeFileSync(
          join(home.home, 'config.json'),
          JSON.stringify({ database: { provider: 'postgresql', urlEnv: urlEnv() } }),
        )
        await emptyTarget()
        expect((await killAt(home, point, ['restore', backup, '--yes'])).reached).toBeTrue()
        const started = await boot(home)
        expect(started.output).not.toMatch(/automatic database upgrade/i)
        expect(started.output).toContain(
          'driving restore operation before the database is prepared',
        )
        expect(started.output).toMatch(/ listening url=/)
        await expectRestored(home, null)
      },
    )
})

// RFC-715 follow-up (found by the RFC-717 research, its D1): verify counted the restored rows against the staged receipt
// on every attempt, but the owners' normalization commits its own writes (interrupting the backup's running task writes
// its events). On PostgreSQL a replaced operation can neither be canceled nor rolled back, so a restore interrupted
// after a normalization committed wedged the installation: the resume failed the recount, `cancel` did not clear it and
// every other restore was refused. The passed count and each owner's counters are recorded; the resume completes.
// RFC-294 review 2026-12-22 (F63): the window before the owner's counters are recorded (its transaction committed — the
// defect itself) and the one after the recovery event are stopped at too; a whole restore leaves one recovery event.
describe('RFC-715 PostgreSQL: a restore interrupted after the owners normalized resumes (RFC-717 research D1)', () => {
  const D1_TASK = '01J00000000000000000000D11'
  /** A portable backup holding one running task (made from a SQLite source; a PostgreSQL restore takes either). */
  const portableBackup = async (root: string): Promise<string> => {
    const source = join(root, 'source')
    mkdirSync(source, { recursive: true })
    const db = createInMemoryDb()
    const { generation_id: generationId } = db.$client
      .query("SELECT generation_id FROM aw_meta_generations WHERE state = 'active'")
      .get() as { generation_id: string }
    writeGenerationPointerV2({
      pointerPath: join(source, 'database-generation.json'),
      payload: {
        version: 2,
        schemaEpoch: 2,
        generationId,
        provider: 'sqlite',
        role: 'installed',
        database: { kind: 'sqlite-file', relativePath: 'db.sqlite' },
        contractDigest: persistenceHead().contract.contract.digest,
        planDigest: persistenceHead().sqlite.digest,
        operationId: null,
        manifestDigest: null,
        activatedAt: 1,
        previous: null,
      },
    })
    await workflowFixture(db, {
      id: 'rfc715-d1-workflow',
      name: 'wf-d1',
      definition: JSON.stringify({ $schema_version: 7, inputs: [], nodes: [], edges: [] }),
    })
    await taskFixture(db, {
      id: D1_TASK,
      name: 't',
      workflowId: 'rfc715-d1-workflow',
      workflowSnapshot: '{}',
      repoPath: join(root, 'repo'),
      worktreePath: join(root, 'worktree'),
      baseBranch: 'main',
      branch: 'b',
      status: 'running' as never,
      inputs: '{}',
      startedAt: 0,
    })
    return (await createBackup({ contract: getLogicalSchemaContract(), db, appHome: source })).path
  }

  for (const [point, counted] of [
    // Nothing recorded the first attempt's counters: the resume normalizes again and finds the task interrupted already.
    ['restore-verify-committed-task-execution', 0],
    ['restore-verify-normalized-task-execution', 1],
    ['restore-verify-recorded', 1],
  ] as const)
    realTest(`stopped at ${point}: the resume verifies and frees the installation`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'rfc715-pg-verify-resume-'))
      roots.push(root)
      const artifactPath = await portableBackup(root)
      const appHome = join(root, 'target-home')
      mkdirSync(appHome, { recursive: true })
      await emptyTarget()
      const options = {
        appHome,
        databaseConfig: {
          provider: 'postgresql' as const,
          urlEnv: urlEnv(),
          poolMax: 4,
          connectTimeoutMs: 5_000,
          statementTimeoutMs: 30_000,
          idleTimeoutMs: 30_000,
        },
        env: process.env,
        noSafetyBackup: true,
      }
      await expect(
        restoreOperationsForTest({ ...options, checkpoint: failAt(new Set([point])) }).request({
          artifactPath,
          mode: 'cold',
          options: { noSafetyBackup: true, noMigrate: false, skipIntegrityCheck: false },
        }),
      ).rejects.toThrow(`test failure injected at ${point}`)
      const failed = (await restoreOperationsForTest(options).status()).operation!
      expect(failed.payload).toMatchObject({ status: 'open', phase: 'replaced' })
      const operationId = failed.payload.operationId
      const resumed = await restoreOperationsForTest(options).resume(operationId)
      expect(resumed.payload.status).toBe('verified')
      expect(resumed.payload.result?.normalized['task-execution.interruptedTasks']).toBe(counted)
      await withPool(async (pool) => {
        const tasks = await pool.unsafe('SELECT status FROM agent_workflow.tasks WHERE id = $1', [
          D1_TASK,
        ])
        expect(tasks.map((row) => row.status)).toEqual(['interrupted'])
        const events = await pool.unsafe(
          'SELECT kind, after_json FROM agent_workflow.recovery_events ORDER BY id',
        )
        expect(
          events.map((row) => [
            row.kind,
            (JSON.parse(String(row.after_json)) as { operationId: string }).operationId,
          ]),
        ).toEqual([['restore', operationId]])
      })
      // Nothing is left open: the installation takes another restore again.
      expect((await restoreOperationsForTest(options).status()).operation?.payload.status).toBe(
        'verified',
      )
    })
})

describe('RFC-717 AC-6: the PostgreSQL restore door refuses skill rows without a skills tree (CLI)', () => {
  realTest('refused like SQLite; --skip-integrity-check restores it', async () => {
    const { template } = await preparedPostgresql()
    const home = killMatrixHome(base, template.home)
    roots.push(home.root)
    // A portable archive (any provider restores it) whose database has a skill row and which carries no skills tree.
    const source = join(home.root, 'source')
    const db = sqliteSourceHome(source)
    db.$client.exec("INSERT INTO skills (id,name) VALUES ('skill-without-files','Missing payload')")
    const archive = (
      await createBackup({ contract: getLogicalSchemaContract(), db, appHome: source })
    ).path
    db.$client.close()
    await emptyTarget()
    const refused = await cli(home, ['restore', archive, '--yes'])
    expect(refused.code).not.toBe(0)
    expect(refused.output).toContain(
      'restore refused: backup contains skill rows but no matching skills filesystem payload',
    )
    expect(restoreOperations(home)).toEqual([])
    expect(skillsOf(home)).toEqual(['skillB'])
    const admitted = await cli(home, ['restore', archive, '--yes', '--skip-integrity-check'])
    expect(admitted.output).toContain('restore complete:')
    expect(admitted.code).toBe(0)
    expect(skillsOf(home)).toEqual([])
  })
})
