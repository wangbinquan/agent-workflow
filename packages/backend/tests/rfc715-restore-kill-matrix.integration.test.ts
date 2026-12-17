// RFC-715 AC-1 / AC-2 / AC-5 (SQLite, real processes) — the restore is killed with SIGKILL at every phase boundary of
// the new protocol (design §3: after acceptance and inside it, mid-stage, staged, after the config swap, after the
// skills swap, after the pointer write, during verification between participants, after `verified` before cleanup).
// Running the same `restore <tarball> --yes` again (cold) or starting the daemon again (staged) completes it to
// `verified`: the backup's users, config and skills are served, the pointer names the new generation with `previous`
// set, and the next start serves it. Locks the research's M2 / M5 / M6 / M18 cells (they used to leave mixed states).
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  boot,
  buildFixture,
  cli,
  COLD_KILL_POINTS,
  killAt,
  killMatrixHome,
  pointerPayload,
  restoreOperations,
  retentionOf,
  skillsOf,
  type KillMatrixHome,
} from './helpers/restoreKillMatrix'

setDefaultTimeout(240_000)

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
}

describe('RFC-715 SQLite cold restore killed at every phase boundary', () => {
  for (const point of COLD_KILL_POINTS)
    test(`killed at ${point}: the same command completes it`, async () => {
      const { template, backup } = await prepared()
      const home = killMatrixHome(base, template.home)
      roots.push(home.root)
      const original = pointerPayload(home).generationId
      const killed = await killAt(home, point, ['restore', backup, '--yes'])
      expect(killed.reached).toBeTrue()
      const rerun = await cli(home, ['restore', backup, '--yes'])
      expect(rerun.code).toBe(0)
      expect(rerun.output).toMatch(/restore (complete|already complete)/)
      expectRestored(home, original)
      const started = await boot(home)
      expect(started.output).toMatch(/ listening url=/)
      expect(users(home)).toEqual(['alice'])
    })

  test('killed after the pointer write, the next start (not the command) completes it before serving', async () => {
    const { template, backup } = await prepared()
    const home = killMatrixHome(base, template.home)
    roots.push(home.root)
    const original = pointerPayload(home).generationId
    expect(
      (await killAt(home, 'restore-after-pointer-written', ['restore', backup, '--yes'])).reached,
    ).toBeTrue()
    const started = await boot(home)
    expect(started.output).toContain('driving restore operation before the database is prepared')
    expect(started.output).toMatch(/ listening url=/)
    expectRestored(home, original)
  })
})

describe('RFC-715 SQLite staged restore: the boot killed at every phase boundary', () => {
  for (const point of COLD_KILL_POINTS.filter(
    (candidate) => candidate !== 'restore-accept-temporary' && candidate !== 'restore-accepted',
  ))
    test(`boot killed at ${point}: the next boot completes it`, async () => {
      const { template, backup } = await prepared()
      const home = killMatrixHome(base, template.home)
      roots.push(home.root)
      const original = pointerPayload(home).generationId
      const staged = await cli(home, ['restore', backup, '--stage'])
      expect(staged.code).toBe(0)
      expect((await killAt(home, point, ['start', '--port', '0'])).reached).toBeTrue()
      const second = await boot(home)
      expect(second.output).toMatch(/ listening url=/)
      expectRestored(home, original)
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
    const { template, backup } = await prepared()
    const home = killMatrixHome(base, template.home)
    roots.push(home.root)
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
  })
})

function readPointer(home: KillMatrixHome): string {
  return readFileSync(join(home.home, 'database-generation.json'), 'utf8')
}
