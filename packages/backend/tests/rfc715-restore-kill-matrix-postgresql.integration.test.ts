// RFC-715 AC-1 / AC-3 / AC-4 (PostgreSQL, real processes; migration tier) — the standalone PostgreSQL restore killed
// with SIGKILL at every phase boundary (acceptance, mid-copy, copy verified, staged, generation activated, config
// swap, skills swap, pointer write, verification, verified before cleanup). The same `restore <tarball> --yes` (cold)
// or the next boot (staged) completes it: the backup's users are served from a NEW generation id (never the live one —
// research M9), the target stage ends `finalized`, the pointer is rewritten with `previous`. A staged restore is applied
// before the database is prepared (M8), and a pointer-less home killed mid-copy is resumed by the boot instead of being
// classified as an epoch-1 source (M12).
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'
import {
  boot,
  buildFixture,
  buildFixtureIn,
  cli,
  killAt,
  killMatrixHome,
  pointerPayload,
  restoreOperations,
  retentionOf,
  skillsOf,
  type KillMatrixHome,
} from './helpers/restoreKillMatrix'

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

let fixture: Awaited<ReturnType<typeof buildFixtureIn>> | undefined
/** The fixture installation lives in the test database; every case copies its home and empties the target. */
async function preparedPostgresql() {
  if (fixture !== undefined) return fixture
  await emptyTarget()
  const seed = killMatrixHome(base)
  writeFileSync(
    join(seed.home, 'config.json'),
    JSON.stringify({ database: { provider: 'postgresql', urlEnv: urlEnv() } }),
  )
  fixture = await buildFixtureIn(seed)
  roots.push(fixture.template.root)
  return fixture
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
  'restore-verified',
] as const

describe('RFC-715 PostgreSQL cold restore killed at every phase boundary', () => {
  for (const point of PG_POINTS)
    realTest(
      `killed at ${point}: the same command completes it (own backup, emptied target — M9 / M11 / M12)`,
      async () => {
        const { template, backup } = await preparedPostgresql()
        const home = killMatrixHome(base, template.home)
        roots.push(home.root)
        const original = pointerPayload(home).generationId
        await emptyTarget()
        expect((await killAt(home, point, ['restore', backup, '--yes'])).reached).toBeTrue()
        // Design §0.6: config and skills are swapped only after the new generation is activated (HEAD swapped them
        // before activation, M9's mixed files); the pointer is written after both swaps.
        const swapped =
          PG_POINTS.indexOf(point) >= PG_POINTS.indexOf('restore-after-config-swapped')
        expect(retentionOf(home)).toBe(swapped ? 7 : 9)
        expect(pointerPayload(home).generationId === original).toBe(
          PG_POINTS.indexOf(point) < PG_POINTS.indexOf('restore-after-pointer-written'),
        )
        const rerun = await cli(home, ['restore', backup, '--yes'])
        expect(rerun.output).toMatch(/restore (complete|already complete)/)
        expect(rerun.code).toBe(0)
        await expectRestored(home, original)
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
      const { template, backup } = await preparedPostgresql()
      const home = killMatrixHome(base, template.home)
      roots.push(home.root)
      const original = pointerPayload(home).generationId
      await emptyTarget()
      expect((await cli(home, ['restore', backup, '--stage'])).code).toBe(0)
      expect((await killAt(home, point, ['start', '--port', '0'])).reached).toBeTrue()
      const second = await boot(home)
      expect(second.output).toMatch(/ listening url=/)
      await expectRestored(home, original)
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
