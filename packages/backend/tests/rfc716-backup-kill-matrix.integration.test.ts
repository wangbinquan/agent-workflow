// RFC-716 AC-1 / AC-3 (SQLite, real processes; migration tier) — every local archive writer killed with SIGKILL at
// each phase boundary of the publication (design §3): during staging, with the archive written, during the read-back,
// after it, with the receipt staged, and between the publication (the commit point) and the receipt rename. Writers:
// W1 the manual CLI backup, W3 the daemon's scheduled backup, W4 the boot's copy of a corrupt database (the forensic
// pre-migration copy), W5 a restore's pre-restore safety copy. After the kill no truncated archive is under a final name;
// the next backup / start / restore sweeps the staging and records the attempt `interrupted` (or rolls the receipt
// forward past the commit point); every archive a reader sees is verified. Plus the two kills research measured without
// a barrier: the whole group mid-`tar` (P1-group: a truncated archive at the final name before) and only the bun process
// mid-`tar` (P1-main: the orphaned `tar` finished an archive nobody knew of).
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  boot,
  buildFixture,
  cli,
  killAt,
  killMatrixHome,
  pointerPayload,
  restoreOperations,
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
import { resolveBackendCliCommand } from './helpers/releaseUpgrade/cliCommand'

setDefaultTimeout(300_000)

const base: Record<string, string> = { ...(process.env as Record<string, string>) }
delete base.AGENT_WORKFLOW_TEST_EPOCH_UPGRADE
const roots: string[] = []
let fixture: Awaited<ReturnType<typeof buildFixture>> | undefined
async function prepared() {
  if (fixture === undefined) {
    fixture = await buildFixture(base)
    roots.push(fixture.template.root)
  }
  return fixture
}
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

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

/** After the kill: nothing under a final name unless the commit point was passed. */
function expectNothingPublishedUnlessCommitted(
  point: BackupKillPoint,
  before: readonly string[],
  after: readonly string[],
): void {
  if (point === 'backup-published') expect(after.length).toBe(before.length + 1)
  else expect(after).toEqual(before)
}

/** After the next run: the killed attempt recorded (or rolled forward), no staging, everything verified. */
async function expectRecovered(
  home: KillMatrixHome,
  point: BackupKillPoint,
  kind: string,
): Promise<void> {
  expect(stagings(home)).toEqual([])
  await expectEveryArchiveVerified(home)
  const interrupted = attemptsOf(home).filter((record) => record.outcome === 'interrupted')
  if (point === 'backup-published') expect(interrupted).toEqual([])
  else
    expect(interrupted).toEqual([
      expect.objectContaining({ kind, outcome: 'interrupted', phase: phaseAt(point) }),
    ])
}

describe('RFC-716 W1 — the manual CLI backup killed at every phase boundary (SQLite)', () => {
  for (const point of BACKUP_KILL_POINTS)
    test(`killed at ${point}: the next backup sweeps it and publishes a verified archive`, async () => {
      const home = await freshHome()
      const before = archives(home)
      const killed = await killAt(home, point, ['backup'])
      expect(killed.reached).toBeTrue()
      expect(killed.output).not.toContain('backup written:')
      expectNothingPublishedUnlessCommitted(point, before, archives(home))
      const next = await cli(home, ['backup'])
      expect(next.code).toBe(0)
      expect(next.output).toMatch(/backup id: bkp_[0-9A-HJKMNP-TV-Z]{26}/)
      await expectRecovered(home, point, 'manual')
      expect(archives(home)).toHaveLength(before.length + (point === 'backup-published' ? 2 : 1))
      const listed = JSON.parse((await cli(home, ['backup', 'list', '--json'])).output) as {
        backups: { state: string }[]
        attempts: { outcome: string }[]
        temporaries: { count: number }
      }
      expect(listed.backups.every((entry) => entry.state === 'verified')).toBe(true)
      expect(listed.temporaries.count).toBe(0)
      expect(listed.attempts.map((attempt) => attempt.outcome)).toEqual(
        point === 'backup-published' ? [] : ['interrupted'],
      )
      const verify = await cli(home, ['backup', 'verify', '--all'])
      expect(verify.code).toBe(0)
    })
})

describe("RFC-716 W3 — the daemon's scheduled backup killed (SQLite)", () => {
  for (const point of ['backup-staging', 'backup-archived', 'backup-published'] as const)
    test(`killed at ${point}: the next start sweeps it and records the attempt`, async () => {
      const home = await freshHome()
      setConfig(home, { backupIntervalMs: 1_500 })
      const before = archives(home, 'scheduled-')
      const killed = await killAt(home, point, ['start', '--port', '0'])
      expect(killed.reached).toBeTrue()
      expectNothingPublishedUnlessCommitted(point, before, archives(home, 'scheduled-'))
      setConfig(home, { backupIntervalMs: 0 })
      const started = await boot(home)
      expect(started.output).toMatch(/ listening url=/)
      await expectRecovered(home, point, 'scheduled')
      if (point === 'backup-published') {
        const [name] = archives(home, 'scheduled-')
        expect(receiptOf(home, name!)?.request.origin).toBe('scheduled')
      }
    })
})

/** Corrupt the live database's interior pages (the header stays valid; quick_check fails). */
function corruptLiveDatabase(home: KillMatrixHome): void {
  const pointer = pointerPayload(home)
  const path = join(home.home, pointer.database.relativePath!)
  const bytes = readFileSync(path)
  for (let offset = 4096 * 3; offset < Math.min(bytes.length, 4096 * 8); offset++)
    bytes[offset] = 0x5a
  writeFileSync(path, bytes)
  rmSync(`${path}-wal`, { force: true })
  rmSync(`${path}-shm`, { force: true })
}

describe('RFC-716 W4 — the forensic copy of a corrupt database killed at boot (SQLite)', () => {
  for (const point of ['backup-staged', 'backup-read-back', 'backup-published'] as const)
    test(`killed at ${point}: the next start records it, keeps one forensic copy and never recommends it`, async () => {
      const home = await freshHome()
      const good = await cli(home, ['backup'])
      expect(good.code).toBe(0)
      const goodPath = /backup written: (\S+)/.exec(good.output)![1]!
      corruptLiveDatabase(home)
      const killed = await killAt(home, point, ['start', '--port', '0'])
      expect(killed.reached).toBeTrue()
      const second = await boot(home)
      expect(second.code).not.toBe(0)
      expect(second.output).toContain('database corruption detected')
      expect(second.output).toContain(`Recover with: agent-workflow restore ${goodPath}`)
      expect(second.output).toMatch(
        /pre-migration-unknown-\S+\.tar\.gz — forensic copy of a database that failed its integrity check/,
      )
      await expectRecovered(home, point, 'pre-migration')
      expect(archives(home, 'pre-migration-unknown-')).toHaveLength(1)
      // Repeated failed starts on the same corrupt database add no new copy (research P2b).
      const third = await boot(home)
      expect(third.code).not.toBe(0)
      expect(archives(home, 'pre-migration-unknown-')).toHaveLength(1)
      expect(stagings(home)).toEqual([])
    })
})

describe("RFC-716 W5 — a restore's pre-restore safety copy killed (SQLite, RFC-715 resumes)", () => {
  for (const point of ['backup-staged', 'backup-archived', 'backup-published'] as const)
    test(`killed at ${point}: the rerun sweeps it, ends with one verified pair and completes the restore`, async () => {
      const { backup } = await prepared()
      const home = await freshHome()
      const killed = await killAt(home, point, ['restore', backup, '--yes'])
      expect(killed.reached).toBeTrue()
      const before = archives(home, 'pre-restore-')
      expect(before).toEqual(
        point === 'backup-published' ? [expect.stringMatching(/^pre-restore-\d{4}-/)] : [],
      )
      const rerun = await cli(home, ['restore', backup, '--yes'])
      expect(rerun.code).toBe(0)
      expect(rerun.output).toContain('restore complete')
      await expectRecovered(home, point, 'pre-restore')
      const operation = restoreOperations(home).find((entry) => entry.status === 'verified')!
      const receipts = archives(home, 'pre-restore-').map((name) => receiptOf(home, name)!)
      // The safety pair of the completed operation carries its id; the FS copy names its database pair. Killed past the
      // commit point, the first database copy was published (the rerun's sweep rolls it forward) and the resumed stage
      // reuses it instead of taking a second one (design gate N5): one pair either way.
      const pair = receipts.filter(
        (receipt) => receipt.restoreOperationId === operation.operationId,
      )
      expect(pair.map((receipt) => receipt.kind).sort()).toEqual(['pre-restore', 'pre-restore-fs'])
      if (point === 'backup-published')
        expect(pair.find((receipt) => receipt.kind === 'pre-restore')!.fileName).toBe(before[0]!)
      const fs = pair.find((receipt) => receipt.kind === 'pre-restore-fs')!
      expect(pair.some((receipt) => receipt.fileName === fs.pairedWith)).toBe(true)
    })
})

/** The direct children of `pid` (POSIX `ps`). */
function childrenOf(pid: number): number[] {
  const listing = Bun.spawnSync(['ps', '-A', '-o', 'pid=,ppid=']).stdout.toString()
  return listing
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([child, parent]) => parent === pid && Number.isInteger(child))
    .map(([child]) => child!)
}

async function backupKilledMidTar(home: KillMatrixHome, group: boolean): Promise<void> {
  mkdirSync(join(home.home, 'skills', 'zz-big'), { recursive: true })
  writeFileSync(
    join(home.home, 'skills', 'zz-big', 'blob.bin'),
    Buffer.from(crypto.getRandomValues(new Uint8Array(65_536)))
      .toString('hex')
      .repeat(1_200),
  )
  const child = Bun.spawn({
    cmd: [...resolveBackendCliCommand({ env: home.env, forceSource: true }), 'backup'],
    env: home.env,
    stdout: 'ignore',
    stderr: 'ignore',
    stdin: 'ignore',
  })
  const deadline = Date.now() + 120_000
  let tar: number[] = []
  for (;;) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error('tar never started')
    const staging = stagings(home)[0]
    // tar writes `archive.partial` (renamed to `archive.tar.gz` once complete).
    const archive =
      staging === undefined ? null : join(home.home, 'backups', staging, 'archive.partial')
    if (archive !== null && existsSync(archive) && statSync(archive).size > 1_000_000) {
      tar = childrenOf(child.pid)
      break
    }
    await Bun.sleep(10)
  }
  child.kill('SIGKILL')
  if (group) for (const pid of tar) process.kill(pid, 'SIGKILL')
  await child.exited
}

describe('RFC-716 — kills mid-tar without a barrier (research P1-group / P1-main)', () => {
  for (const group of [true, false])
    test(`${group ? 'the process group' : 'only the bun process'} killed mid-tar: no archive ever appears under a final name`, async () => {
      const home = await freshHome()
      await backupKilledMidTar(home, group)
      expect(archives(home)).toEqual([])
      // The next backup sweeps the staging (its writer is gone) even if an orphaned tar still writes into it.
      const next = await cli(home, ['backup'])
      expect(next.code).toBe(0)
      await Bun.sleep(group ? 0 : 3_000)
      expect(stagings(home)).toEqual([])
      expect(archives(home)).toHaveLength(1)
      await expectEveryArchiveVerified(home)
      expect(attemptsOf(home)).toEqual([
        expect.objectContaining({ outcome: 'interrupted', phase: 'staged', kind: 'manual' }),
      ])
      expect(
        readdirSync(join(home.home, 'backups')).filter((name) => name.endsWith('.tar.gz')),
      ).toEqual(archives(home))
    })
})
