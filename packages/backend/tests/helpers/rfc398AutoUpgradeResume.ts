// RFC-398 §7.6 / AC-4 (design §10 `rfc398-auto-upgrade-resume`): every durable boundary uses real
// start -> auto children and SIGKILL of the child, the parent or both, then `start` again.
//
// RFC-691 T3a: the 18 SQLite interruption points are grouped into 6 phase-family files (3 points
// each, bounded concurrency = 3) with zero transitive PostgreSQL import so they run in the pure
// SQLite migration lane instead of `--pg-workers=3`. `rfc398-split-test-coverage.test.ts` requires
// every point exactly once.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isProcessAlive } from '@/platform/execution/local/process'
import { autoUpgradeFixture, type AutoUpgradeFixture } from './rfc398AutoUpgrade'
import { frozenValues } from './rfc395V2/frozenValues'

const ordinary = [
  'intent',
  'discovered',
  'plan',
  'refused',
  'phase-frozen',
  'conversion-finished',
  'phase-validated',
  'awaiting-approval',
  'phase-activated',
  'phase-verified',
  'failure-source-changed',
] as const
const committed: readonly string[] = [
  'acceptance-published',
  'acceptance-referenced',
  'acceptance-journal-failed',
  'verify-failed',
  'rollback-retired',
  'rollback-pointer-restored',
]
export const RESUME_POINTS: readonly string[] = [
  ...ordinary,
  'acceptance-unpublished',
  ...committed,
]
export const POSTGRESQL_RESUME_POINTS: readonly string[] = [
  'phase-frozen',
  'run-returned',
  'acceptance-published',
]
const victims = ['child', 'parent', 'both'] as const

/**
 * RFC-626 §4.2 / §7「先因目标库非空被拒绝，清空后再启动能继续」: since the automatic upgrade decides
 * about data instead of refusing (§3.1), the condition a session still refuses on and that the
 * operator then corrects is the target's. Stopped after planning froze the source and before it
 * checks the target, the run finds a database already at its target path.
 */
function occupiedTarget(f: AutoUpgradeFixture): string {
  const location = f.journals()[0]!.payload.target.location
  if (location?.kind !== 'sqlite-file') throw new Error('expected a SQLite target location')
  return join(f.home, location.relativePath)
}
function occupyTarget(f: AutoUpgradeFixture) {
  const path = occupiedTarget(f)
  mkdirSync(dirname(path), { recursive: true })
  copyFileSync(join(f.home, 'db.sqlite'), path)
}
/** The correction: whatever occupied the target path is moved out of the way. */
function clearTarget(f: AutoUpgradeFixture) {
  const path = occupiedTarget(f)
  for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(`${path}${suffix}`, { force: true })
}

async function atPoint(f: AutoUpgradeFixture, point: string) {
  if (point === 'refused') {
    f.barriers(['plan', point])
    const parent = f.start()
    await f.reached('plan')
    occupyTarget(f)
    f.release('plan')
    const reached = await f.reached(point)
    return { parent, child: reached.pid }
  }
  if (point === 'failure-source-changed') {
    f.barriers(['phase-frozen'])
    const first = f.start()
    const frozen = await f.reached('phase-frozen')
    f.kill(first.process.pid)
    f.kill(frozen.pid)
    await first.exited
    f.release('phase-frozen')
    f.flag('source-changed')
  }
  if (point === 'awaiting-approval') {
    // A built-in runtime row whose binary is inherited from config.json at boot upgrade.
    const row = frozenValues('runtimes', {
      id: 'rfc398-opencode',
      name: 'opencode',
      protocol: 'opencode',
      binary_path: null,
      model: null,
      variant: null,
      temperature: null,
      steps: null,
      max_steps: null,
    })
    const source = new Database(join(f.home, 'db.sqlite'))
    try {
      source
        .query(
          `INSERT INTO runtimes (${Object.keys(row)
            .map((c) => `"${c}"`)
            .join(',')}) VALUES (${Object.keys(row)
            .map(() => '?')
            .join(',')})`,
        )
        .run(
          ...Object.values(row).map(
            (v) => (typeof v === 'boolean' ? Number(v) : v) as SQLQueryBindings,
          ),
        )
    } finally {
      source.close()
    }
  }
  f.barriers(point === 'awaiting-approval' ? ['phase-backed-up', point] : [point])
  const parent = f.start()
  if (point === 'awaiting-approval') {
    await f.reached('phase-backed-up')
    // A real change between planning and freeze: the inherited runtime binary (a material boot
    // upgrade effect bound by the approval digest) changes, so the frozen plan needs re-approval.
    // Row content alone (e.g. a maintenance_state insert) never changes the approval digest.
    const config = JSON.parse(readFileSync(join(f.home, 'config.json'), 'utf8')) as object
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({ ...config, opencodePath: process.execPath }),
    )
    f.release('phase-backed-up')
  }
  const reached = await f.reached(point)
  return { parent, child: reached.pid }
}

type ResumeVictim = (typeof victims)[number]
type ResumeCaseOutcome = { readonly ok: true } | { readonly ok: false; readonly error: unknown }

const SQLITE_RESUME_CONCURRENCY = 3

async function runResumeCase(
  point: string,
  victim: ResumeVictim,
  activeFixtures?: Set<AutoUpgradeFixture>,
): Promise<void> {
  const f = await autoUpgradeFixture()
  activeFixtures?.add(f)
  try {
    const negative = point === 'acceptance-unpublished' || committed.includes(point)
    if (negative) f.flag('negative-health')
    const { parent, child } = await atPoint(f, point)
    if (point === 'intent') expect(f.journals()).toHaveLength(0)
    const firstId = f.sessions()[0]!.operationId
    const sourceBefore = readFileSync(join(f.home, 'db.sqlite'))
    const verifyCalls = f.events().filter((e) => e.point === 'verify-called').length
    if (victim !== 'parent') f.kill(child)
    if (victim !== 'child') f.kill(parent.process.pid)
    await parent.exited
    f.flag('negative-health', false)
    f.flag('source-changed', false)
    f.release(point)
    if (point === 'refused') {
      await f.wait(() =>
        !isProcessAlive(child) ||
        !existsSync(join(f.home, 'database-migrations/auto-upgrade/active.json'))
          ? true
          : null,
      )
      expect(f.sessions()[0]!.records.at(-1)).toMatchObject({
        kind: 'refused',
        data: { reason: 'plan-blocked' },
      })
      clearTarget(f)
    }
    const next = f.start()
    // Killing P alone does not interrupt C's already computed negative result. C must
    // publish it and roll back. Killing C before publication allows a new healthy verify.
    const mustRollback =
      committed.includes(point) || (point === 'acceptance-unpublished' && victim === 'parent')
    if (mustRollback) {
      expect(await next.exited).toBe(1)
      expect(f.sessions()[0]).toMatchObject({
        operationId: firstId,
        outcome: 'failed',
        verificationFailed: true,
      })
      expect(f.journals()[0]!.payload.status).toBe('rolled-back')
      expect(readFileSync(join(f.home, 'db.sqlite'))).toEqual(sourceBefore)
      expect(f.events().filter((e) => e.point === 'verify-called')).toHaveLength(verifyCalls)
      expect(existsSync(join(f.home, 'database-generation.json'))).toBe(false)
      expect(next.error).toContain('--retry')
    } else {
      await f.ready()
      expect(f.sessions()[0]).toMatchObject({
        operationId: firstId,
        outcome: 'completed',
        verificationFailed: false,
      })
      expect(f.journals()[0]!.payload.phase).toBe('verified')
      expect(f.sessions()[0]!.records.some((r) => r.kind === 'verify-failed')).toBe(false)
      if (point === 'failure-source-changed') expect(f.journals()[0]!.payload.run!.ordinal).toBe(1)
      if (point === 'acceptance-unpublished')
        expect(f.events().filter((e) => e.point === 'verify-called').length).toBeGreaterThan(
          verifyCalls,
        )
    }
    expect(f.sessions()).toHaveLength(1)
    expect(f.journals()).toHaveLength(1)
  } finally {
    try {
      await f.close()
    } finally {
      activeFixtures?.delete(f)
    }
  }
}

/** SQLite: SIGKILL child / parent / both at `point`, then `start` again. */
export function registerResumePoint(point: string): void {
  if (!RESUME_POINTS.includes(point)) throw new Error(`unknown RFC-398 resume point ${point}`)
  for (const victim of victims) {
    test.concurrent(
      `${point}: SIGKILL ${victim} preserves one operation and the durable acceptance decision`,
      () => runResumeCase(point, victim),
      240_000,
    )
  }
}

/**
 * SQLite phase-family batch: runs `points.length × 3` independent `(point, victim)` cases under a
 * bounded concurrency pool (`concurrency = 3`) in `beforeAll(600_000)`, capturing per-case results
 * so every test reports exact individual attribution and `afterAll` force-closes any active child.
 */
export function registerResumePoints(points: readonly string[]): void {
  if (points.length === 0) throw new Error('registerResumePoints requires at least one point')
  const seen = new Set<string>()
  for (const point of points) {
    if (!RESUME_POINTS.includes(point)) throw new Error(`unknown RFC-398 resume point ${point}`)
    if (seen.has(point)) throw new Error(`duplicate RFC-398 resume point ${point}`)
    seen.add(point)
  }

  const cases = points.flatMap((point) =>
    victims.map((victim) => ({
      key: `${point}:${victim}`,
      point,
      victim,
      title: `${point}: SIGKILL ${victim} preserves one operation and the durable acceptance decision`,
    })),
  )

  describe(`RFC-398 auto-upgrade resume (${points.join(', ')})`, () => {
    const outcomes = new Map<string, ResumeCaseOutcome>()
    const activeFixtures = new Set<AutoUpgradeFixture>()

    beforeAll(async () => {
      const queue = [...cases]
      const worker = async () => {
        while (queue.length > 0) {
          const entry = queue.shift()!
          try {
            await runResumeCase(entry.point, entry.victim, activeFixtures)
            outcomes.set(entry.key, { ok: true })
          } catch (error) {
            outcomes.set(entry.key, { ok: false, error })
          }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(SQLITE_RESUME_CONCURRENCY, queue.length) }, worker),
      )
    }, 600_000)

    afterAll(async () => {
      const lingering = [...activeFixtures]
      activeFixtures.clear()
      await Promise.all(lingering.map((fixture) => fixture.close().catch(() => undefined)))
    }, 60_000)

    for (const entry of cases) {
      test(entry.title, () => {
        const outcome = outcomes.get(entry.key)
        if (!outcome) {
          throw new Error(`RFC-398 resume case ${entry.key} did not execute during beforeAll`)
        }
        if (!outcome.ok) throw outcome.error
      })
    }
  })
}
