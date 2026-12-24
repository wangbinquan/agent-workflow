// RFC-395 plan §3 activation/restore and migration §7: before AND after each durable phase.
// RFC-690 P1-10: each provider manages an independent `beforeAll(180_000)` / `afterAll(90_000)`
// lifecycle with one shared read-only epoch-1 `'head'` source DB (`poolMax >= 4` on PG) and
// bounded concurrent execution (PG=2, SQLite=4) of the 4 `(restore, side)` cases, each owning
// its own `VersionedSourceReader`, cloned target DB, and switch fixture directory.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  EPOCH_SWITCH_PHASES,
  type EpochSwitchJournal,
  type EpochSwitchPhase,
} from '@/modules/system-operations/domain/epochSwitch/model'
import { parseMigrationPlanDocument } from '@/modules/system-operations/domain/epochSwitch/documents'
import { parseGenerationPointerV2 } from '@/platform/persistence/generationPointerDocument'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './eachProvider'
import {
  createQ3SharedSource,
  q3SwitchFixtureFromSharedSource,
  type Q3SharedSource,
} from './rfc395Q3SwitchHarness'

interface Q3BoundaryCase {
  readonly key: string
  readonly phase: EpochSwitchPhase
  readonly restore: boolean
  readonly side: 'before' | 'after'
  readonly title: string
}

type Q3BoundaryOutcome = { readonly ok: true } | { readonly ok: false; readonly error: unknown }

async function runBoundaryCase(
  shared: Q3SharedSource,
  phase: EpochSwitchPhase,
  restore: boolean,
  side: 'before' | 'after',
): Promise<void> {
  const f = await q3SwitchFixtureFromSharedSource(shared, restore)
  let fired = false
  let atBoundary: EpochSwitchJournal | undefined
  const cut = (next: EpochSwitchJournal, when: typeof side) => {
    if (!fired && phase === next.payload.phase && side === when) {
      fired = true
      atBoundary = next
      throw new Error(`q3-${side}-${phase}`)
    }
  }
  const create = f.deps.journal.create
  f.deps.journal.create = async (next) => {
    cut(next, 'before')
    const result = await create(next)
    cut(next, 'after')
    return result
  }
  const cas = f.deps.journal.compareAndSwap
  f.deps.journal.compareAndSwap = async (expected, next) => {
    const current = await f.deps.journal.read(expected.operationId)
    const transition = current!.payload.phase !== next.payload.phase
    if (transition) cut(next, 'before')
    const result = await cas(expected, next)
    if (transition) cut(next, 'after')
    return result
  }
  const finish = async () => {
    const app = f.reopen()
    let journal = await f.deps.journal.read(f.operationId)
    if (!journal) await f.initialPlan()
    else if (!journal.payload.plan) await app.plan({ operationId: f.operationId })
    journal = (await f.deps.journal.read(f.operationId))!
    if (
      EPOCH_SWITCH_PHASES.indexOf(journal.payload.phase) < EPOCH_SWITCH_PHASES.indexOf('activated')
    ) {
      const plan = parseMigrationPlanDocument(
        (await app.receipt({ operationId: f.operationId, kind: 'plan' })).json,
      )
      expect(plan.payload.blocks).toEqual([])
      expect(
        (await app.run({ operationId: f.operationId, approve: plan.approvalDigest })).phase,
      ).toBe('activated')
    }
    journal = (await f.deps.journal.read(f.operationId))!
    if (journal.payload.phase === 'activated') await app.verify({ operationId: f.operationId })
    return app.complete({ operationId: f.operationId })
  }
  try {
    // A committed boundary may legitimately be durable even when its response was lost.
    // The caller must still observe failure; it must never be told that the whole switch succeeded.
    await expect(finish()).rejects.toThrow()
    expect(fired).toBe(true)
    const boundary = atBoundary!
    const result = await finish()
    expect(result.phase).toBe('completed')
    expect(result.status).toBe('completed')
    expect(result.runId).toBe(boundary.payload.run!.runId)
    expect(result.targetGenerationId).toBe(boundary.payload.target.generationId!)
    expect(await f.deps.journal.list()).toHaveLength(1)
    const generations = await f.generations()
    expect(generations).toHaveLength(1)
    expect(generations[0]).toMatchObject({
      state: 'active',
      generation_id: result.targetGenerationId,
    })
    expect((await f.rows('tasks')).map((row) => row.id)).toEqual(['q3-retained-task'])
    expect((await f.rows('task_definitions')).map((row) => row.task_id)).toEqual([
      'q3-retained-task',
    ])
    expect(
      (await f.rows('maintenance_state')).find((row) => row.key === 'q3-byte-proof')?.value,
    ).toBe(' { "原文": "retained" }\r\n')
    for (const entry of f.retainedConfigurations) {
      const retained = await f.rows(entry.table)
      expect(retained).toHaveLength(1)
      expect(retained[0]).toMatchObject({
        id: 'q3-shared-employee-id',
        name: 'same retained name',
        draft_json: entry.draft,
      })
    }
    await f.assertSourceUnchanged()
    const pointer = readFileSync(f.pointerPath)
    expect(parseGenerationPointerV2(pointer.toString()).payload.generationId).toBe(
      result.targetGenerationId!,
    )
    const receipt = await f.reopen().receipt({ operationId: f.operationId, kind: 'switch' })
    expect(JSON.parse(receipt.json).payload.kind).toBe('completed')
    expect((await finish()).journal.payload.completion).toEqual(result.journal.payload.completion)
    expect((await f.reopen().receipt({ operationId: f.operationId, kind: 'switch' })).json).toBe(
      receipt.json,
    )
    expect(readFileSync(f.pointerPath)).toEqual(pointer)
    if (restore) {
      expect(readFileSync(join(f.root, 'skills/proof'))).toEqual(
        Buffer.from([0xef, 0xbb, 0xbf, 0, 255]),
      )
      expect(readFileSync(join(f.root, 'config.json'), 'utf8')).toBe('{"restored":true}\n')
      expect(readFileSync(join(f.root, 'backup/skills/proof'))).toEqual(
        Buffer.from([0xef, 0xbb, 0xbf, 0, 255]),
      )
    }
  } finally {
    await f.close()
  }
}

function registerQ3PhaseCases(
  phases: readonly EpochSwitchPhase[],
  beforeAllTimeoutMs: number,
  options?: { readonly providers?: readonly ('sqlite' | 'postgresql')[] },
): void {
  if (phases.length === 0) throw new Error('describeQ3PhaseBoundaries requires at least one phase')
  const seen = new Set<EpochSwitchPhase>()
  for (const phase of phases) {
    if (!EPOCH_SWITCH_PHASES.includes(phase)) {
      throw new Error(`unknown Q3 epoch-switch phase ${String(phase)}`)
    }
    if (seen.has(phase)) throw new Error(`duplicate Q3 epoch-switch phase ${phase}`)
    seen.add(phase)
  }

  const cases: Q3BoundaryCase[] = []
  for (const phase of phases) {
    for (const restore of [false, true]) {
      for (const side of ['before', 'after'] as const) {
        cases.push({
          key: `${phase}:${restore ? 'restore' : 'switch'}:${side}`,
          phase,
          restore,
          side,
          title: `${restore ? 'restore' : 'switch'} ${side} ${phase}: one run, generation and complete receipt`,
        })
      }
    }
  }

  const allowedProviders = options?.providers ? new Set(options.providers) : null
  for (const provider of resolveTestProviders(process.env).filter(
    (p) => !allowedProviders || allowedProviders.has(p),
  )) {
    describe(`Q-3 native phase boundary restart [${provider}]`, () => {
      if (provider === 'postgresql' && resolvePostgresqlTestUrlEnv(process.env) === undefined) {
        test('PostgreSQL 未配置——双引擎是缺省，缺库即红', () => {
          throw new Error(
            '把 AW_TEST_POSTGRESQL_URL（或 RFC357_DATABASE_URL）指向一个可以被整个清空的 PostgreSQL 库；' +
              '只想跑 SQLite 时显式 AW_TEST_PROVIDERS=sqlite（Ubuntu CI 保持双引擎）',
          )
        })
        return
      }

      let sharedSource: Q3SharedSource | undefined
      const outcomes = new Map<string, Q3BoundaryOutcome>()

      beforeAll(async () => {
        sharedSource = await createQ3SharedSource(provider)
        const concurrency = 4
        const queue = [...cases]
        const runWorker = async () => {
          while (queue.length > 0) {
            const entry = queue.shift()!
            try {
              await runBoundaryCase(sharedSource!, entry.phase, entry.restore, entry.side)
              outcomes.set(entry.key, { ok: true })
            } catch (error) {
              outcomes.set(entry.key, { ok: false, error })
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, runWorker))
      }, beforeAllTimeoutMs)

      afterAll(async () => {
        const current = sharedSource
        sharedSource = undefined
        if (current) await current.close()
      }, 90_000)

      for (const entry of cases) {
        test(entry.title, () => {
          const outcome = outcomes.get(entry.key)
          if (!outcome) {
            throw new Error(`Q3 boundary case ${entry.key} did not execute during beforeAll`)
          }
          if (!outcome.ok) throw outcome.error
        })
      }
    })
  }
}

export function describeQ3PhaseBoundary(phase: EpochSwitchPhase): void {
  registerQ3PhaseCases([phase], 180_000)
}

/**
 * RFC-691 T3b / RFC-705 T2a: registers multiple Q-3 durable phase boundaries against one shared
 * read-only `Q3SharedSource` per selected provider (`beforeAll(420_000)` to cover up to 16 cases).
 */
export function describeQ3PhaseBoundaries(
  phases: readonly EpochSwitchPhase[],
  options?: { readonly providers?: readonly ('sqlite' | 'postgresql')[] },
): void {
  registerQ3PhaseCases(phases, 420_000, options)
}
