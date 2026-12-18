// RFC-716 AC-1 (PostgreSQL, real processes; migration tier) — the PostgreSQL writers killed with SIGKILL at each phase
// boundary of the publication: W2 the manual CLI backup (logical export, no db.sqlite) at every checkpoint, W3 the
// daemon's scheduled backup at three. After the kill no truncated archive is under a final name; the next backup or
// start sweeps the staging and records the attempt `interrupted` (or rolls the receipt forward past the commit point);
// every archive a reader sees is verified, and a restore plan of it names its backup id. Research P6 / P7b flip.
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import {
  boot,
  buildFixtureIn,
  cli,
  killAt,
  killMatrixHome,
  type KillMatrixHome,
} from './helpers/restoreKillMatrix'
import {
  archives,
  attemptsOf,
  BACKUP_KILL_POINTS,
  expectEveryArchiveVerified,
  phaseAt,
  receiptOf,
  stagings,
  type BackupKillPoint,
} from './helpers/backupKillMatrix'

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

async function emptyTarget(): Promise<void> {
  const runtime = createPostgresqlDatabaseRuntime({
    config: {
      provider: 'postgresql',
      urlEnv: urlEnv(),
      poolMax: 2,
      connectTimeoutMs: 5_000,
      statementTimeoutMs: 30_000,
      idleTimeoutMs: 30_000,
    },
    generationId: 'dbg_rfc716_kill_matrix_probe',
  })
  try {
    await runtime.providerPool().unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
    await runtime.providerPool().unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
  } finally {
    await runtime.close()
  }
}

let fixture: Awaited<ReturnType<typeof buildFixtureIn>> | undefined
/** One PostgreSQL installation (backups only read it); every case copies its home. */
async function prepared() {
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

async function freshHome(): Promise<KillMatrixHome> {
  const { template } = await prepared()
  const home = killMatrixHome(base, template.home)
  roots.push(home.root)
  return home
}

function setConfig(home: KillMatrixHome, patch: Record<string, unknown>): void {
  const path = join(home.home, 'config.json')
  const config = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  writeFileSync(path, JSON.stringify({ ...config, ...patch }, null, 2))
}

async function expectRecovered(home: KillMatrixHome, point: BackupKillPoint, kind: string) {
  expect(stagings(home)).toEqual([])
  const receipts = await expectEveryArchiveVerified(home)
  for (const receipt of receipts) expect(receipt.provider).toBe('postgresql')
  const interrupted = attemptsOf(home).filter((record) => record.outcome === 'interrupted')
  if (point === 'backup-published') expect(interrupted).toEqual([])
  else
    expect(interrupted).toEqual([
      expect.objectContaining({
        kind,
        provider: 'postgresql',
        outcome: 'interrupted',
        phase: phaseAt(point),
      }),
    ])
}

describe('RFC-716 W2 — the PostgreSQL manual backup killed at every phase boundary', () => {
  for (const point of BACKUP_KILL_POINTS)
    realTest(
      `killed at ${point}: the next backup sweeps it and publishes a verified archive`,
      async () => {
        const home = await freshHome()
        const before = archives(home)
        const killed = await killAt(home, point, ['backup'])
        expect(killed.reached).toBeTrue()
        if (point === 'backup-published') expect(archives(home)).toHaveLength(before.length + 1)
        else expect(archives(home)).toEqual(before)
        const next = await cli(home, ['backup'])
        expect(next.code).toBe(0)
        await expectRecovered(home, point, 'manual')
        expect(next.output).toMatch(/backup id: bkp_[0-9A-HJKMNP-TV-Z]{26}/)
      },
    )
})

describe('RFC-716 W3 — the PostgreSQL scheduled backup killed', () => {
  for (const point of ['backup-staged', 'backup-reading', 'backup-published'] as const)
    realTest(`killed at ${point}: the next start sweeps it and records the attempt`, async () => {
      const home = await freshHome()
      setConfig(home, { backupIntervalMs: 1_500 })
      const killed = await killAt(home, point, ['start', '--port', '0'])
      expect(killed.reached).toBeTrue()
      setConfig(home, { backupIntervalMs: 0 })
      const started = await boot(home)
      expect(started.output).toMatch(/ listening url=/)
      await expectRecovered(home, point, 'scheduled')
      if (point === 'backup-published')
        expect(receiptOf(home, archives(home, 'scheduled-')[0]!)?.kind).toBe('scheduled')
    })
})
