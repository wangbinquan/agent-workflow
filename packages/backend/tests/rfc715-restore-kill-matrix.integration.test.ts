// RFC-715 AC-1 / AC-2 / AC-5 (SQLite, real processes) — the restore is killed with SIGKILL at every phase boundary of
// the new protocol (design §3: after acceptance and inside it, mid-stage, staged, after the config swap, after the
// skills swap, after the pointer write, during verification between participants, after `verified` before cleanup).
// Running the same `restore <tarball> --yes` again (cold) or starting the daemon again (staged) completes it to
// `verified`: the backup's users, config and skills are served, the pointer names the new generation with `previous`
// set, and the next start serves it. Locks the research's M2 / M5 / M6 / M18 cells (they used to leave mixed states).
// RFC-717: the fixture holds a running task whose worktree the backup captured; every case loses the worktree first and
// checks that verification rebuilt it completely, including a kill inside the worktree step (`restore-worktree-added`:
// the resume used to skip the half-built worktree as "already present" — research D2). A rollback parks the rebuilt
// worktree (D3), and the CLI's restore door refuses an archive with skill rows and no skills tree unless
// `--skip-integrity-check` is given.
// RFC-723: every case is accepted by the CLI (`restore --yes` / `--stage`) and finished by another process (the rerun or
// the boot): the verified journal still names the CLI as the accepting request, and `restore status` prints it.
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSqliteBaseline } from './helpers/persistenceBaseline'
import { openDb } from './helpers/sqliteDatabase'
import { tarGz } from '@/platform/persistence/archive'
import {
  boot,
  buildFixture,
  cli,
  COLD_KILL_POINTS,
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
import { seedTask, seedWorkflow, worktreeList } from './helpers/archiveMemberFixtures'
import { liveSqlitePath } from './helpers/restoreLiveHome'

setDefaultTimeout(240_000)

const base: Record<string, string> = { ...(process.env as Record<string, string>) }
delete base.AGENT_WORKFLOW_TEST_EPOCH_UPGRADE
const roots: string[] = []
/** RFC-717: the running task's rows, written into the stopped fixture installation's live SQLite generation. */
const seedSqliteTask: KillMatrixTaskSeed = async (template, worktree) => {
  const db = openDb({ path: liveSqlitePath(template.home) })
  try {
    await seedWorkflow(db)
    await seedTask(db, {
      id: worktree.taskId,
      status: 'running',
      repoPath: worktree.repoPath,
      worktreePath: worktree.path,
      branch: worktree.branch,
    })
  } finally {
    // `close()` alone leaves the file open until the statements are collected, somewhere in the cases that follow.
    db.$client.close(true)
  }
}

let fixture: Awaited<ReturnType<typeof buildFixture>> | undefined
async function prepared() {
  if (fixture === undefined) {
    fixture = await buildFixture(base, seedSqliteTask)
    roots.push(fixture.template.root)
  }
  return fixture as typeof fixture & { readonly worktree: NonNullable<typeof fixture.worktree> }
}
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function users(home: KillMatrixHome): string[] {
  const pointer = pointerPayload(home)
  const db = new Database(join(home.home, pointer.database.relativePath!), { readonly: true })
  try {
    return (
      db
        .query("SELECT username FROM users WHERE username != '__system__' ORDER BY username")
        .all() as {
        username: string
      }[]
    ).map((row) => row.username)
  } finally {
    db.close()
  }
}

function expectRestored(home: KillMatrixHome, originalGeneration: string): void {
  const pointer = pointerPayload(home)
  const verified = restoreOperations(home).filter((operation) => operation.status === 'verified')
  expect(verified).toHaveLength(1)
  expect(pointer.generationId).toBe(String(verified[0]!.generationId))
  expect(pointer.operationId).toBe(String(verified[0]!.operationId))
  expect(pointer.role).toBe('installed')
  expect(pointer.previous?.generationId).toBe(originalGeneration)
  expect(users(home)).toEqual(['alice'])
  expect(retentionOf(home)).toBe(7)
  expect(skillsOf(home)).toEqual(['skillA'])
  // RFC-717 AC-3 (implementation gate N2): every case lost the worktree first; the journal records it rebuilt.
  expect(verifiedWorktrees(home)).toEqual({ reconstructed: 1, skipped: undefined })
  // RFC-723: accepted by the CLI; no later process (rerun, boot) rewrote the request.
  expect(verified[0]!.request).toEqual({ origin: 'cli', requestId: null })
}

describe('RFC-715 SQLite cold restore killed at every phase boundary', () => {
  for (const point of COLD_KILL_POINTS)
    test(`killed at ${point}: the same command completes it`, async () => {
      const { template, backup, worktree } = await prepared()
      const home = killMatrixHome(base, template.home)
      roots.push(home.root)
      const original = pointerPayload(home).generationId
      await loseWorktree(worktree)
      const killed = await killAt(home, point, ['restore', backup, '--yes'])
      expect(killed.reached).toBeTrue()
      const rerun = await cli(home, ['restore', backup, '--yes'])
      expect(rerun.code).toBe(0)
      expect(rerun.output).toMatch(/restore (complete|already complete)/)
      expectRestored(home, original)
      expect(await worktreeRestored(worktree)).toEqual(WORKTREE_RESTORED)
      const started = await boot(home)
      expect(started.output).toMatch(/ listening url=/)
      expect(users(home)).toEqual(['alice'])
    })

  test('killed after the pointer write, the next start (not the command) completes it before serving', async () => {
    const { template, backup, worktree } = await prepared()
    const home = killMatrixHome(base, template.home)
    roots.push(home.root)
    const original = pointerPayload(home).generationId
    await loseWorktree(worktree)
    expect(
      (await killAt(home, 'restore-after-pointer-written', ['restore', backup, '--yes'])).reached,
    ).toBeTrue()
    const started = await boot(home)
    expect(started.output).toContain('driving restore operation before the database is prepared')
    expect(started.output).toMatch(/ listening url=/)
    expectRestored(home, original)
    expect(await worktreeRestored(worktree)).toEqual(WORKTREE_RESTORED)
  })
})

describe('RFC-715 SQLite staged restore: the boot killed at every phase boundary', () => {
  for (const point of COLD_KILL_POINTS.filter(
    (candidate) => candidate !== 'restore-accept-temporary' && candidate !== 'restore-accepted',
  ))
    test(`boot killed at ${point}: the next boot completes it`, async () => {
      const { template, backup, worktree } = await prepared()
      const home = killMatrixHome(base, template.home)
      roots.push(home.root)
      const original = pointerPayload(home).generationId
      await loseWorktree(worktree)
      const staged = await cli(home, ['restore', backup, '--stage'])
      expect(staged.code).toBe(0)
      expect((await killAt(home, point, ['start', '--port', '0'])).reached).toBeTrue()
      const second = await boot(home)
      expect(second.output).toMatch(/ listening url=/)
      expectRestored(home, original)
      expect(await worktreeRestored(worktree)).toEqual(WORKTREE_RESTORED)
      // Never applied again (M18): a later write survives the next boot.
      expect(
        (
          await cli(home, [
            'user',
            'create',
            '--username',
            'dave',
            '--password',
            'Dave-pass-123456',
          ])
        ).code,
      ).toBe(0)
      const third = await boot(home)
      expect(third.output).not.toContain('driving restore operation')
      expect(users(home)).toEqual(['alice', 'dave'])
    })

  test('a staging killed inside its acceptance leaves no wedge (M5): status, cancel and the next stage work', async () => {
    const { template, backup } = await prepared()
    const home = killMatrixHome(base, template.home)
    roots.push(home.root)
    expect(
      (await killAt(home, 'restore-accept-temporary', ['restore', backup, '--stage'])).reached,
    ).toBeTrue()
    expect((await cli(home, ['restore', 'status'])).output).toContain('no restore operation')
    expect((await cli(home, ['restore', 'cancel'])).output).toContain(
      'no restore operation to cancel',
    )
    expect((await cli(home, ['restore', backup, '--stage'])).output).toContain(
      'STAGED as restore operation',
    )
  })
})

describe('RFC-715 SQLite verification failure and rollback (AC-2)', () => {
  test('a verification failure refuses the boot with guidance; rollback serves the previous state', async () => {
    const { template, backup, worktree } = await prepared()
    const home = killMatrixHome(base, template.home)
    roots.push(home.root)
    await loseWorktree(worktree)
    const before = readPointer(home)
    // Injected failure at verification (RFC-398 failure file), then a boot: refused, guidance names the commands.
    const failure = join(home.hooks, 'restore-verify-counted')
    await Bun.write(failure, '')
    const failed = await cli(home, ['restore', backup, '--yes'])
    expect(failed.code).toBe(1)
    expect(failed.output).toContain('restore failed:')
    const operationId = /restore resume (dbm_restore_[a-f0-9]{32})/.exec(failed.output)?.[1]
    expect(operationId).toBeDefined()
    const refused = await boot(home)
    expect(refused.code).not.toBe(0)
    expect(refused.output).toContain(`agent-workflow restore rollback ${operationId}`)
    // Roll back: the previous pointer bytes, config and skills; the next start serves them.
    const rolledBack = await cli(home, ['restore', 'rollback', operationId!])
    expect(rolledBack.code).toBe(0)
    expect(readPointer(home)).toBe(before)
    expect(retentionOf(home)).toBe(9)
    expect(skillsOf(home)).toEqual(['skillB'])
    const served = await boot(home)
    expect(served.output).toMatch(/ listening url=/)
    expect(users(home)).toEqual(['alice', 'bob'])
    rmSync(failure)
    // RFC-717: the failure came before the worktree step: nothing was rebuilt, nothing is parked.
    expect(existsSync(worktree.path)).toBeFalse()
  })

  test('RFC-717 D3: rolling back a verified restore parks the rebuilt worktree and unregisters it', async () => {
    const { template, backup, worktree } = await prepared()
    const home = killMatrixHome(base, template.home)
    roots.push(home.root)
    await loseWorktree(worktree)
    const restored = await cli(home, ['restore', backup, '--yes'])
    expect(restored.code).toBe(0)
    const operationId = /operation:\s+(dbm_restore_[a-f0-9]{32})/.exec(restored.output)?.[1]
    expect(operationId).toBeDefined()
    expect(await worktreeRestored(worktree)).toEqual(WORKTREE_RESTORED)
    const rolledBack = await cli(home, ['restore', 'rollback', operationId!])
    expect(rolledBack.code).toBe(0)
    expect(existsSync(worktree.path)).toBeFalse()
    expect(
      (await worktreeList(worktree.repoPath)).some((path) => path.endsWith(worktree.taskId)),
    ).toBe(false)
    const parked = join(home.home, 'restore-operations', operationId!, 'rolled-back-worktrees')
    // AC-4: the command names the folder under this data directory, and so does `restore status` (implementation
    // gate S2: the binary passes its data directory to both).
    const parkedLine = `  parked:     1 worktree(s) in ${parked}: ${worktree.taskId}`
    expect(rolledBack.output).toContain(parkedLine)
    const status = (await cli(home, ['restore', 'status'])).output
    expect(status).toContain(parkedLine)
    // RFC-723: the status names the accepting request (the CLI, without a request id).
    expect(status).toContain('\n  request:    cli\n')
    expect(readdirSync(parked)).toEqual([worktree.taskId])
    expect(readFileSync(join(parked, worktree.taskId, 'file.txt'), 'utf8')).toBe('IN FLIGHT\n')
    const journal = restoreOperations(home).find(
      (operation) => operation.operationId === operationId,
    )
    expect(journal).toMatchObject({ status: 'rolled-back', worktreesParked: [worktree.taskId] })
    expect((await boot(home)).output).toMatch(/ listening url=/)
    expect(users(home)).toEqual(['alice', 'bob'])
  })
})

describe('RFC-717 AC-6: the CLI restore door and --skip-integrity-check (SQLite)', () => {
  test('an archive with skill rows but no skills tree is refused; --skip-integrity-check restores it', async () => {
    const { template } = await prepared()
    const home = killMatrixHome(base, template.home)
    roots.push(home.root)
    const staging = join(home.root, 'artifact')
    mkdirSync(staging)
    const db = createSqliteBaseline()
    try {
      db.exec("INSERT INTO skills (id,name) VALUES ('skill-without-files','Missing payload')")
      writeFileSync(join(staging, 'db.sqlite'), db.serialize())
    } finally {
      db.close()
    }
    const artifact = join(home.root, 'skill-rows-without-tree.tar.gz')
    await tarGz(staging, artifact)
    const refused = await cli(home, ['restore', artifact, '--yes'])
    expect(refused.code).not.toBe(0)
    expect(refused.output).toContain(
      'restore refused: backup contains skill rows but no matching skills filesystem payload',
    )
    expect(skillsOf(home)).toEqual(['skillB'])
    const admitted = await cli(home, ['restore', artifact, '--yes', '--skip-integrity-check'])
    expect(admitted.code).toBe(0)
    expect(admitted.output).toContain('restore complete:')
    expect(skillsOf(home)).toEqual([])
  })
})

function readPointer(home: KillMatrixHome): string {
  return readFileSync(join(home.home, 'database-generation.json'), 'utf8')
}
