// RFC-630 design §6: call slices by agent, runtime and model; filters; buckets; call lists.
//
// On both providers, this file locks what the observation engine builds every
// number from:
//
// - the call slices of a task add up to the task's call totals (calls, the
//   four token classes, cost), and so do the token classes and cost of its
//   model slices, including a call with two models, a call without any model
//   row, an unattributed model (`''`), a running, a failed, an interrupted and
//   a canceled call; task-less calls belong to no slice;
// - the agent key (`agent_id`, or `~` + name without an id), the runtime key
//   (registration id, or `builtin:<protocol>`), the `detached` scope, and the
//   agent and model filters on `aggregate`, `aggregateModels` and `callsOf`;
// - ended calls on the aggregates (the denominator of the platform calls'
//   failure rate), and model aggregates by system kind (platform calls by kind
//   under a model filter);
// - time buckets of one hour, three hours and one day aligned to local time at
//   a non-zero offset, next to the unchanged `'day'` group;
// - `callsOf`: each "any" condition alone and together (a union), filtering
//   before the cap, `total` and `truncated`, both orders, paging, the model rows
//   of the page, and id lists longer than one 500-id statement; the groups of
//   calls without a node run (task, purpose, system kind as recorded, no kind
//   matching only no kind) that the call tables list under the stage the unit
//   facts place them on (RFC-630 implementation gate, finding A1).
//
// Finding recorded here (2026-11-27): the recorder stores a model the runtime
// did not attribute as a model row named `''`, and a call that ended or is
// running without any reported usage has no model row at all (its totals are
// zero). Model slices and model filters report both under `model: ''`.
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { CallList } from '@/modules/run-observability/application/ports/callStore'
import { createCallRecorder } from '@/modules/run-observability/application/recordCalls'
import { createCallPersistence } from '@/modules/run-observability/infrastructure/callPersistence'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider } from './helpers/eachProvider'

const SECOND = 1_000
const MIN = 60 * SECOND
const HOUR = 60 * MIN
const DAY = 24 * HOUR
/** 2026-11-02 00:00 UTC, a UTC midnight: 08:00 at UTC+8, 19:00 the day before at UTC−5. */
const T0 = Date.UTC(2026, 10, 2)

type Status = 'running' | 'done' | 'failed' | 'canceled' | 'interrupted'

interface SeedModel {
  readonly model: string
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  /** null: no price for this model. */
  readonly costNano: number | null
}

interface SeedCall {
  readonly id: string
  readonly taskId: string | null
  readonly startedAt: number
  readonly nodeRunId?: string | null
  readonly purpose?: 'task' | 'system'
  readonly systemKind?: string | null
  readonly ownerUserId?: string | null
  readonly agentId?: string | null
  readonly agentName?: string
  readonly runtimeId?: string | null
  readonly runtimeName?: string | null
  readonly protocol?: string
  readonly status?: Status
  /** Of an ended call; default ten minutes. */
  readonly durationMs?: number
  readonly models?: readonly SeedModel[]
  /** Totals on the call row; default the sum of its model rows, which is what the recorder writes. */
  readonly totals?: {
    readonly input: number
    readonly cacheRead: number
    readonly cacheWrite: number
    readonly output: number
    readonly costNano: number
  }
}

const tokensOf = (row: {
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
}) => row.input + row.cacheRead + row.cacheWrite + row.output

async function seed(db: PersistenceDb, calls: readonly SeedCall[]) {
  const { observationCalls, observationCallModels } = tablesOf(db)
  for (const call of calls) {
    const status = call.status ?? 'done'
    const ended = status !== 'running'
    const models = (call.models ?? []).map((row) => ({
      ...row,
      cacheRead: row.cacheRead ?? 0,
      cacheWrite: row.cacheWrite ?? 0,
    }))
    const sum = (pick: (row: (typeof models)[number]) => number) =>
      models.reduce((acc, row) => acc + pick(row), 0)
    const totals = call.totals ?? {
      input: sum((row) => row.input),
      cacheRead: sum((row) => row.cacheRead),
      cacheWrite: sum((row) => row.cacheWrite),
      output: sum((row) => row.output),
      costNano: sum((row) => row.costNano ?? 0),
    }
    const relevant = models.filter((row) => tokensOf(row) > 0)
    const costState = call.totals
      ? 'priced'
      : relevant.length === 0
        ? 'none'
        : relevant.every((row) => row.costNano !== null)
          ? 'priced'
          : relevant.every((row) => row.costNano === null)
            ? 'unpriced'
            : 'partial'
    const reported = models.length > 0 || call.totals !== undefined
    const usageState = !reported
      ? ended
        ? 'none'
        : 'pending'
      : !ended || status === 'canceled' || status === 'interrupted'
        ? 'partial'
        : 'complete'
    await insertOne(db, observationCalls, {
      id: call.id,
      purpose: call.purpose ?? 'task',
      taskId: call.taskId,
      nodeRunId: call.nodeRunId ?? null,
      systemKind: call.systemKind ?? null,
      systemLabel: null,
      ownerUserId: call.ownerUserId ?? null,
      agentId: call.agentId === undefined ? 'a1' : call.agentId,
      agentName: call.agentName ?? 'planner',
      runtimeId: call.runtimeId === undefined ? 'rt-1' : call.runtimeId,
      runtimeName: call.runtimeName === undefined ? 'claude-main' : call.runtimeName,
      protocol: call.protocol ?? 'claude-code',
      status,
      startedAt: call.startedAt,
      endedAt: ended ? call.startedAt + (call.durationMs ?? 10 * MIN) : null,
      usageState,
      inputTokens: totals.input,
      cacheReadTokens: totals.cacheRead,
      cacheWriteTokens: totals.cacheWrite,
      outputTokens: totals.output,
      reasoningTokens: 0,
      costNano: totals.costNano,
      costState,
      updatedAt: call.startedAt,
    })
    for (const row of models)
      await insertOne(db, observationCallModels, {
        callId: call.id,
        model: row.model,
        inputTokens: row.input,
        cacheReadTokens: row.cacheRead,
        cacheWriteTokens: row.cacheWrite,
        outputTokens: row.output,
        reasoningTokens: 0,
        priceId: null,
        costNano: row.costNano,
        costState: tokensOf(row) === 0 ? 'none' : row.costNano === null ? 'unpriced' : 'priced',
      })
  }
}

/**
 * Two tasks and two task-less calls. Defaults: agent `a1` "planner", runtime
 * `rt-1` "claude-main" (claude-code), purpose task, status done.
 */
const LEDGER: readonly SeedCall[] = [
  // Two models in one call; the haiku part has no price.
  {
    id: 'c1',
    taskId: 't1',
    nodeRunId: 'nr-1',
    startedAt: T0 + HOUR,
    durationMs: 10 * MIN,
    models: [
      { model: 'sonnet', input: 100, cacheRead: 5, cacheWrite: 1, output: 10, costNano: 1_000 },
      { model: 'haiku', input: 20, output: 2, costNano: null },
    ],
  },
  {
    id: 'c2',
    taskId: 't1',
    nodeRunId: 'nr-1',
    status: 'failed',
    startedAt: T0 + 2 * HOUR,
    durationMs: 5 * MIN,
    models: [{ model: 'sonnet', input: 50, output: 5, costNano: 500 }],
  },
  // No agent id, interrupted before it reported anything: no model row.
  {
    id: 'c3',
    taskId: 't1',
    nodeRunId: 'nr-2',
    agentId: null,
    agentName: 'aw-merge',
    status: 'interrupted',
    startedAt: T0 + 3 * HOUR,
    durationMs: MIN,
  },
  // No runtime registration, still running, the model was not attributed.
  {
    id: 'c4',
    taskId: 't1',
    nodeRunId: 'nr-2',
    agentId: 'a2',
    agentName: 'coder',
    runtimeId: null,
    runtimeName: null,
    protocol: 'opencode',
    status: 'running',
    startedAt: T0 + 4 * HOUR,
    models: [{ model: '', input: 10, output: 0, costNano: null }],
  },
  {
    id: 's1',
    taskId: 't1',
    purpose: 'system',
    systemKind: 'clarify-followup',
    agentId: null,
    agentName: 'aw-followup',
    startedAt: T0 + 5 * HOUR,
    durationMs: 2 * MIN,
    models: [{ model: 'sonnet', input: 30, output: 3, costNano: 300 }],
  },
  {
    id: 'c5',
    taskId: 't1',
    nodeRunId: 'nr-3',
    status: 'canceled',
    startedAt: T0 + 6 * HOUR,
    durationMs: 3 * MIN,
    models: [{ model: 'sonnet', input: 7, output: 1, costNano: 70 }],
  },
  {
    id: 'c6',
    taskId: 't2',
    nodeRunId: 'nr-4',
    agentName: 'planner (renamed)',
    startedAt: T0 + 7 * HOUR,
    durationMs: MIN,
    models: [{ model: 'sonnet', input: 1, output: 1, costNano: 10 }],
  },
  // Written outside the recorder: totals on the call row and no model row.
  {
    id: 'c7',
    taskId: 't2',
    nodeRunId: 'nr-4',
    startedAt: T0 + 8 * HOUR,
    durationMs: MIN,
    totals: { input: 40, cacheRead: 0, cacheWrite: 0, output: 4, costNano: 400 },
  },
  {
    id: 'd1',
    taskId: null,
    purpose: 'system',
    systemKind: 'memory-distill',
    ownerUserId: 'u1',
    agentId: null,
    agentName: 'aw-memory',
    startedAt: T0 + 30 * MIN,
    durationMs: MIN,
    models: [{ model: 'haiku', input: 9, output: 1, costNano: 90 }],
  },
  {
    id: 'd2',
    taskId: null,
    purpose: 'system',
    systemKind: 'intent',
    ownerUserId: 'u2',
    agentId: null,
    agentName: 'aw-intent',
    status: 'running',
    startedAt: T0 + 9 * HOUR,
  },
]

const TASKS = { kind: 'tasks', taskIds: ['t1', 't2'] } as const
const ids = (list: CallList) => list.calls.map((row) => row.id)
const sorted = <T>(rows: readonly T[], key: (row: T) => string): T[] =>
  [...rows].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
const page = { offset: 0, limit: 50, cap: 100 }

describeEachProvider('RFC-630 call store', (harness) => {
  test('the recorder stores an unattributed model as a row named "" and a call without usage with no row', async () => {
    const db = harness.db
    const store = createCallPersistence(db)
    const calls = createCallRecorder({
      store,
      prices: { line: async () => [] },
      clock: () => T0,
      changes: NO_PROCESS_FACT_CHANGES,
    })
    const start = {
      purpose: 'task' as const,
      taskId: 'tr',
      nodeRunId: 'nr-r',
      agentId: 'a1',
      agentName: 'planner',
      runtimeId: 'rt-1',
      runtimeName: 'claude-main',
      protocol: 'claude-code',
    }
    await calls.accept({ ...start, id: 'r1', startedAt: T0 })
    await calls.finish('r1', {
      status: 'done',
      endedAt: T0 + MIN,
      usage: {
        state: 'complete',
        models: [{ model: '  ', input: 5, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0 }],
      },
    })
    await calls.accept({ ...start, id: 'r2', startedAt: T0 + SECOND })
    await calls.finish('r2', { status: 'failed', endedAt: T0 + MIN, usage: null })

    const { observationCalls, observationCallModels } = tablesOf(db)
    const modelNames = async (callId: string) =>
      (
        await db
          .select({ model: observationCallModels.model })
          .from(observationCallModels)
          .where(eq(observationCallModels.callId, callId))
      ).map((row) => row.model)
    expect(await modelNames('r1')).toEqual([''])
    expect(await modelNames('r2')).toEqual([])
    const [r2] = await db.select().from(observationCalls).where(eq(observationCalls.id, 'r2'))
    expect(r2).toMatchObject({ usageState: 'none', inputTokens: 0, costNano: 0 })

    // Both are the unattributed part of the runtime.
    const slices = await store.modelSlices(['tr'])
    expect(
      slices.map((row) => [row.model, row.calls, row.failedCalls, row.input, row.output]),
    ).toEqual([['', 2, 1, 5, 1]])
    const [total] = await store.aggregate({ scope: { kind: 'tasks', taskIds: ['tr'] } }, 'task')
    expect(total).toMatchObject({ calls: 2, input: 5, output: 1 })
  })

  test('call slices and model slices of a task add up to its call totals', async () => {
    const db = harness.db
    await seed(db, LEDGER)
    const store = createCallPersistence(db)
    const callSlices = await store.callSlices(['t1', 't2', 'missing'])
    const modelSlices = await store.modelSlices(['t1', 't2', 'missing'])
    // Task-less calls belong to no task and so to no slice.
    expect(new Set(callSlices.map((row) => row.taskId))).toEqual(new Set(['t1', 't2']))
    expect(new Set(modelSlices.map((row) => row.taskId))).toEqual(new Set(['t1', 't2']))

    const totals = Object.fromEntries(
      (await store.aggregate({ scope: TASKS }, 'task')).map((row) => [String(row.key), row]),
    )
    expect(totals.t1).toMatchObject({
      calls: 6,
      input: 217,
      cacheRead: 5,
      cacheWrite: 1,
      output: 21,
      costNano: 1_870,
    })
    expect(totals.t2).toMatchObject({ calls: 2, input: 41, output: 5, costNano: 410 })
    for (const taskId of ['t1', 't2']) {
      const add = (
        rows: readonly {
          readonly taskId: string
          readonly input: number
          readonly cacheRead: number
          readonly cacheWrite: number
          readonly output: number
          readonly costNano: number
        }[],
      ) =>
        rows
          .filter((row) => row.taskId === taskId)
          .reduce(
            (sum, row) => ({
              input: sum.input + row.input,
              cacheRead: sum.cacheRead + row.cacheRead,
              cacheWrite: sum.cacheWrite + row.cacheWrite,
              output: sum.output + row.output,
              costNano: sum.costNano + row.costNano,
            }),
            { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costNano: 0 },
          )
      const expected = {
        input: totals[taskId]!.input,
        cacheRead: totals[taskId]!.cacheRead,
        cacheWrite: totals[taskId]!.cacheWrite,
        output: totals[taskId]!.output,
        costNano: totals[taskId]!.costNano,
      }
      expect(add(callSlices)).toEqual(expected)
      expect(add(modelSlices)).toEqual(expected)
      expect(
        callSlices.filter((row) => row.taskId === taskId).reduce((sum, row) => sum + row.calls, 0),
      ).toBe(totals[taskId]!.calls)
    }

    const t1Calls = sorted(
      callSlices.filter((row) => row.taskId === 't1'),
      (row) => `${row.nodeRunId ?? '-'}|${row.agentKey}|${row.runtimeKey}`,
    )
    expect(
      t1Calls.map((row) => [
        row.nodeRunId,
        row.purpose,
        row.systemKind,
        row.agentKey,
        row.agentName,
        row.runtimeKey,
        row.calls,
        row.endedCalls,
        row.failedCalls,
        row.incompleteCalls,
        row.unpricedCalls,
        row.durationMs,
        row.input,
        row.costNano,
      ]),
    ).toEqual([
      [
        null,
        'system',
        'clarify-followup',
        '~aw-followup',
        'aw-followup',
        'rt-1',
        1,
        1,
        0,
        0,
        0,
        2 * MIN,
        30,
        300,
      ],
      // Failed counts, the haiku part of c1 leaves it partly priced.
      ['nr-1', 'task', null, 'a1', 'planner', 'rt-1', 2, 2, 1, 0, 1, 15 * MIN, 170, 1_500],
      // Running: not ended, no duration, usage still incomplete.
      ['nr-2', 'task', null, 'a2', 'coder', 'builtin:opencode', 1, 0, 0, 1, 1, 0, 10, 0],
      // Interrupted counts as failed; without an agent id the key is the name.
      ['nr-2', 'task', null, '~aw-merge', 'aw-merge', 'rt-1', 1, 1, 1, 1, 0, MIN, 0, 0],
      // Canceled has ended but has not failed.
      ['nr-3', 'task', null, 'a1', 'planner', 'rt-1', 1, 1, 0, 1, 0, 3 * MIN, 7, 70],
    ])
    // One slice per agent id even when the name snapshot changed.
    expect(
      callSlices
        .filter((row) => row.taskId === 't2')
        .map((row) => [row.agentKey, row.agentName, row.calls]),
    ).toEqual([['a1', 'planner (renamed)', 2]])

    const t1Models = sorted(
      modelSlices.filter((row) => row.taskId === 't1'),
      (row) => `${row.nodeRunId ?? '-'}|${row.agentKey}|${row.runtimeKey}|${row.model}`,
    )
    expect(
      t1Models.map((row) => [
        row.nodeRunId,
        row.agentKey,
        row.runtimeKey,
        row.model,
        row.calls,
        row.endedCalls,
        row.failedCalls,
        row.durationMs,
        row.input,
        row.cacheRead,
        row.cacheWrite,
        row.output,
        row.costNano,
        row.unpricedCalls,
      ]),
    ).toEqual([
      [null, '~aw-followup', 'rt-1', 'sonnet', 1, 1, 0, 2 * MIN, 30, 0, 0, 3, 300, 0],
      // c1 appears under both of its models, with its count and duration in each.
      ['nr-1', 'a1', 'rt-1', 'haiku', 1, 1, 0, 10 * MIN, 20, 0, 0, 2, 0, 1],
      ['nr-1', 'a1', 'rt-1', 'sonnet', 2, 2, 1, 15 * MIN, 150, 5, 1, 15, 1_500, 0],
      ['nr-2', 'a2', 'builtin:opencode', '', 1, 0, 0, 0, 10, 0, 0, 0, 0, 1],
      // A call without any model row is the unattributed part of its runtime.
      ['nr-2', '~aw-merge', 'rt-1', '', 1, 1, 1, MIN, 0, 0, 0, 0, 0, 0],
      ['nr-3', 'a1', 'rt-1', 'sonnet', 1, 1, 0, 3 * MIN, 7, 0, 0, 1, 70, 0],
    ])
    expect(t1Models.find((row) => row.runtimeKey === 'builtin:opencode')).toMatchObject({
      runtimeName: null,
      protocol: 'opencode',
      purpose: 'task',
      systemKind: null,
    })
    expect(t1Models[0]).toMatchObject({
      purpose: 'system',
      systemKind: 'clarify-followup',
      runtimeName: 'claude-main',
      protocol: 'claude-code',
    })
    // Counts are not additive over models: c1 is counted twice.
    expect(t1Models.reduce((sum, row) => sum + row.calls, 0)).toBe(7)
    // The legacy call without model rows keeps its own totals under ''.
    expect(
      sorted(
        modelSlices.filter((row) => row.taskId === 't2'),
        (row) => row.model,
      ).map((row) => [row.model, row.calls, row.input, row.costNano]),
    ).toEqual([
      ['', 1, 40, 400],
      ['sonnet', 1, 1, 10],
    ])

    expect(await store.callSlices([])).toEqual([])
    expect(await store.modelSlices([])).toEqual([])
    const tooMany = Array.from({ length: 501 }, (_, index) => `t${index}`)
    await expect(store.callSlices(tooMany)).rejects.toThrow(RangeError)
    await expect(store.modelSlices(tooMany)).rejects.toThrow(RangeError)
  })

  test('agent and model filters on the aggregates; the detached scope', async () => {
    const db = harness.db
    await seed(db, LEDGER)
    const store = createCallPersistence(db)

    const [planner] = await store.aggregate({ scope: TASKS, agentKey: 'a1' }, 'none')
    // Ended calls are counted as the call slices count them: a failed and a canceled call have ended.
    expect(planner).toMatchObject({ calls: 5, endedCalls: 5, input: 218, costNano: 1_980 })
    const [merge] = await store.aggregate({ scope: TASKS, agentKey: '~aw-merge' }, 'none')
    expect(merge).toMatchObject({ calls: 1, endedCalls: 1, failedCalls: 1, input: 0 })
    expect(await store.aggregate({ scope: TASKS, agentKey: 'nobody' }, 'none')).toEqual([])
    // The filter key is the key of the agent group.
    const agents = await store.aggregate({ scope: TASKS }, 'agent')
    expect(agents.map((row) => row.key).sort()).toEqual(['a1', 'a2', '~aw-followup', '~aw-merge'])
    for (const row of agents) {
      const [filtered] = await store.aggregate({ scope: TASKS, agentKey: row.key! }, 'none')
      expect([filtered!.calls, filtered!.input, filtered!.costNano]).toEqual([
        row.calls,
        row.input,
        row.costNano,
      ])
    }
    // On call totals a model filter keeps the calls that used the model.
    const [usedHaiku] = await store.aggregate(
      { scope: TASKS, model: { runtimeKey: 'rt-1', model: 'haiku' } },
      'none',
    )
    expect(usedHaiku).toMatchObject({ calls: 1, input: 120 })
    const [unattributed] = await store.aggregate(
      { scope: TASKS, model: { runtimeKey: 'rt-1', model: '' } },
      'none',
    )
    expect(unattributed).toMatchObject({ calls: 2, input: 40 })

    const modelRows = async (filter: Parameters<typeof store.aggregateModels>[0]) =>
      sorted(await store.aggregateModels(filter), (row) => `${row.runtimeId}|${row.model}`).map(
        (row) => [row.runtimeId, row.model, row.calls, row.input, row.costNano, row.key],
      )
    expect(
      await modelRows({ scope: TASKS, model: { runtimeKey: 'rt-1', model: 'sonnet' } }),
    ).toEqual([['rt-1', 'sonnet', 5, 188, 1_880, null]])
    expect(await modelRows({ scope: TASKS, model: { runtimeKey: 'rt-1', model: '' } })).toEqual([
      ['rt-1', '', 2, 40, 400, null],
    ])
    expect(
      await modelRows({ scope: TASKS, model: { runtimeKey: 'builtin:opencode', model: '' } }),
    ).toEqual([['builtin:opencode', '', 1, 10, 0, null]])
    expect(
      await modelRows({ scope: TASKS, model: { runtimeKey: 'builtin:opencode', model: 'sonnet' } }),
    ).toEqual([])
    expect(await modelRows({ scope: TASKS, agentKey: 'a1' })).toEqual([
      ['rt-1', '', 1, 40, 400, null],
      ['rt-1', 'haiku', 1, 20, 0, null],
      ['rt-1', 'sonnet', 4, 158, 1_580, null],
    ])
    // Model tokens and cost of every model add up to the call totals.
    const everything = await store.aggregateModels({ scope: TASKS })
    const [whole] = await store.aggregate({ scope: TASKS }, 'none')
    // c4 still runs: eight calls, seven of them ended.
    expect(whole).toMatchObject({ calls: 8, endedCalls: 7 })
    expect(
      (await store.callSlices(['t1', 't2'])).reduce((sum, row) => sum + row.endedCalls, 0),
    ).toBe(whole!.endedCalls)
    expect(everything.reduce((sum, row) => sum + tokensOf(row), 0)).toBe(tokensOf(whole!))
    expect(everything.reduce((sum, row) => sum + row.costNano, 0)).toBe(whole!.costNano)
    expect(everything.find((row) => row.runtimeId === 'builtin:opencode')?.unpricedCalls).toBe(1)
    // A call's duration counts under every model it used, as the call does: c1 (10 min) is under
    // sonnet and under haiku. c3 (no model row) and c7 are the calls without a named model; c4
    // still runs and has no duration yet.
    const durations = new Map(
      everything.map((row) => [`${row.runtimeId}|${row.model}`, row.durationMs]),
    )
    expect(durations.get('rt-1|sonnet')).toBe((10 + 5 + 2 + 3 + 1) * MIN)
    expect(durations.get('rt-1|haiku')).toBe(10 * MIN)
    expect(durations.get('rt-1|')).toBe(2 * MIN)
    expect(durations.get('builtin:opencode|')).toBe(0)

    // Task-less calls of every owner, beside the owner scope.
    const [detached] = await store.aggregate({ scope: { kind: 'detached' } }, 'none')
    expect(detached).toMatchObject({ calls: 2, input: 9, tasks: 0 })
    expect(
      (await store.aggregate({ scope: { kind: 'detached' } }, 'kind')).map((row) => row.key).sort(),
    ).toEqual(['intent', 'memory-distill'])
    expect(
      await store.aggregate({ scope: { kind: 'detached' }, from: T0 + HOUR, to: T0 + DAY }, 'none'),
    ).toMatchObject([{ calls: 1, input: 0 }])
    const [mine] = await store.aggregate({ scope: { kind: 'owner', userId: 'u1' } }, 'none')
    expect(mine).toMatchObject({ calls: 1, input: 9 })
    expect(await modelRows({ scope: { kind: 'detached' } })).toEqual([
      ['rt-1', '', 1, 0, 0, null],
      ['rt-1', 'haiku', 1, 9, 90, null],
    ])
  })

  test('model aggregates by system kind: the model part of platform calls per kind, with ended calls', async () => {
    const db = harness.db
    await seed(db, LEDGER)
    const store = createCallPersistence(db)
    const byKind = async (filter: Parameters<typeof store.aggregateModels>[0]) =>
      sorted(
        await store.aggregateModels(filter, 'kind'),
        (row) => `${row.key ?? '-'}|${row.runtimeId}|${row.model}`,
      ).map((row) => [
        row.key,
        row.runtimeId,
        row.model,
        row.calls,
        row.endedCalls,
        row.input,
        row.costNano,
      ])
    // d2 still runs and reported nothing: the unattributed part of its kind, not ended.
    expect(await byKind({ scope: { kind: 'detached' } })).toEqual([
      ['intent', 'rt-1', '', 1, 0, 0, 0],
      ['memory-distill', 'rt-1', 'haiku', 1, 1, 9, 90],
    ])
    expect(
      await byKind({ scope: { kind: 'detached' }, model: { runtimeKey: 'rt-1', model: 'haiku' } }),
    ).toEqual([['memory-distill', 'rt-1', 'haiku', 1, 1, 9, 90]])
    // Task calls carry no kind; under a model filter the kinds add up to the model's part.
    const sonnet = { runtimeKey: 'rt-1', model: 'sonnet' }
    const rows = await byKind({ scope: TASKS, model: sonnet })
    expect(rows).toEqual([
      [null, 'rt-1', 'sonnet', 4, 4, 158, 1_580],
      ['clarify-followup', 'rt-1', 'sonnet', 1, 1, 30, 300],
    ])
    const [whole] = await store.aggregateModels({ scope: TASKS, model: sonnet })
    expect(rows.reduce((sum, row) => sum + Number(row[5]), 0)).toBe(whole!.input)
    expect(rows.reduce((sum, row) => sum + Number(row[6]), 0)).toBe(whole!.costNano)
  })

  test('agent and model filters on call lists; task-less call lists', async () => {
    const db = harness.db
    await seed(db, LEDGER)
    const store = createCallPersistence(db)

    expect(ids(await store.callsOf({ scope: TASKS, agentKey: 'a1', order: 'asc' }, page))).toEqual([
      'c1',
      'c2',
      'c5',
      'c6',
      'c7',
    ])
    expect(
      ids(await store.callsOf({ scope: TASKS, agentKey: '~aw-merge', order: 'asc' }, page)),
    ).toEqual(['c3'])

    const haiku = await store.callsOf(
      { scope: TASKS, model: { runtimeKey: 'rt-1', model: 'haiku' }, order: 'desc' },
      page,
    )
    expect(ids(haiku)).toEqual(['c1'])
    // The page carries every model row of its calls, not only the filtered one.
    expect(haiku.models.map((row) => [row.callId, row.model])).toEqual([
      ['c1', 'haiku'],
      ['c1', 'sonnet'],
    ])
    expect(haiku).toMatchObject({ total: 1, truncated: false })
    const none = await store.callsOf(
      { scope: TASKS, model: { runtimeKey: 'rt-1', model: '' }, order: 'desc' },
      page,
    )
    expect(ids(none)).toEqual(['c7', 'c3'])
    expect(none.models).toEqual([])
    const builtin = await store.callsOf(
      { scope: TASKS, model: { runtimeKey: 'builtin:opencode', model: '' }, order: 'desc' },
      page,
    )
    expect(ids(builtin)).toEqual(['c4'])
    expect(builtin.calls[0]).toMatchObject({
      status: 'running',
      endedAt: null,
      runtimeId: null,
      protocol: 'opencode',
      input: 10,
    })
    expect(builtin.models).toMatchObject([{ callId: 'c4', model: '', input: 10, costNano: null }])
    expect(
      ids(
        await store.callsOf(
          {
            scope: TASKS,
            agentKey: 'a1',
            model: { runtimeKey: 'rt-1', model: 'sonnet' },
            order: 'asc',
          },
          page,
        ),
      ),
    ).toEqual(['c1', 'c2', 'c5', 'c6'])

    const day = { from: T0, to: T0 + DAY }
    expect(
      ids(await store.callsOf({ scope: { kind: 'detached', ...day }, order: 'desc' }, page)),
    ).toEqual(['d2', 'd1'])
    expect(
      ids(
        await store.callsOf(
          { scope: { kind: 'detached', from: T0 + HOUR, to: T0 + DAY }, order: 'desc' },
          page,
        ),
      ),
    ).toEqual(['d2'])
    expect(
      ids(
        await store.callsOf(
          { scope: { kind: 'owner', userId: 'u1', ...day }, order: 'desc' },
          page,
        ),
      ),
    ).toEqual(['d1'])
    expect(
      ids(
        await store.callsOf(
          { scope: { kind: 'detached', ...day }, agentKey: '~aw-intent', order: 'desc' },
          page,
        ),
      ),
    ).toEqual(['d2'])
  })

  test('system calls carry their ids', async () => {
    const db = harness.db
    await seed(db, LEDGER)
    const store = createCallPersistence(db)
    expect(await store.systemCalls(['t1', 't2'], 'clarify-followup')).toEqual([
      {
        id: 's1',
        taskId: 't1',
        startedAt: T0 + 5 * HOUR,
        endedAt: T0 + 5 * HOUR + 2 * MIN,
        tokens: 33,
        costNano: 300,
      },
    ])
  })

  test('time buckets of one hour, three hours and a day are aligned to local time', async () => {
    const db = harness.db
    const sonnet = { model: 'sonnet', input: 10, output: 0, costNano: 10 }
    await seed(db, [
      // Local times at UTC+8.
      { id: 'b1', taskId: 'tb1', startedAt: T0 - 8 * HOUR - 30 * MIN, models: [sonnet] }, // 23:30 the day before
      {
        id: 'b2',
        taskId: 'tb1',
        startedAt: T0 - 8 * HOUR, // 00:00
        models: [sonnet, { model: 'haiku', input: 1, output: 0, costNano: 1 }],
      },
      { id: 'b3', taskId: 'tb1', startedAt: T0 - 6 * HOUR - 1, models: [sonnet] }, // 01:59:59.999
      { id: 'b4', taskId: 'tb2', startedAt: T0 - 5 * HOUR, models: [sonnet] }, // 03:00
      { id: 'b5', taskId: 'tb2', startedAt: T0 + 30 * MIN, models: [sonnet] }, // 08:30
      { id: 'b6', taskId: 'tb2', startedAt: T0 + 5 * HOUR + MIN, models: [sonnet] }, // 13:01
    ])
    const store = createCallPersistence(db)
    const scope = { kind: 'tasks', taskIds: ['tb1', 'tb2'] } as const
    const buckets = async (offsetMinutes: number, bucketMs: number) =>
      Object.fromEntries(
        (await store.aggregate({ scope }, 'bucket', { offsetMinutes, bucketMs })).map((row) => [
          String(row.key),
          row.calls,
        ]),
      )
    const at = (entries: readonly (readonly [number, number])[]) =>
      Object.fromEntries(entries.map(([start, calls]) => [String(start), calls]))

    expect(await buckets(480, HOUR)).toEqual(
      at([
        [T0 - 9 * HOUR, 1],
        [T0 - 8 * HOUR, 1],
        [T0 - 7 * HOUR, 1],
        [T0 - 5 * HOUR, 1],
        [T0, 1],
        [T0 + 5 * HOUR, 1],
      ]),
    )
    // Three-hour blocks start at local 00:00, 03:00, 06:00, …
    expect(await buckets(480, 3 * HOUR)).toEqual(
      at([
        [T0 - 11 * HOUR, 1],
        [T0 - 8 * HOUR, 2],
        [T0 - 5 * HOUR, 1],
        [T0 - 2 * HOUR, 1],
        [T0 + 4 * HOUR, 1],
      ]),
    )
    expect(await buckets(480, DAY)).toEqual(
      at([
        [T0 - 32 * HOUR, 1],
        [T0 - 8 * HOUR, 5],
      ]),
    )
    // West of UTC: local midnight is 05:00 UTC.
    expect(await buckets(-300, DAY)).toEqual(
      at([
        [T0 - 19 * HOUR, 5],
        [T0 + 5 * HOUR, 1],
      ]),
    )
    // The day group is unchanged: local day indexes.
    const dayIndex = T0 / DAY
    expect(
      Object.fromEntries(
        (await store.aggregate({ scope }, 'day', 480)).map((row) => [String(row.key), row.calls]),
      ),
    ).toEqual({ [String(dayIndex - 1)]: 1, [String(dayIndex)]: 5 })
    expect(
      Object.fromEntries(
        (await store.aggregate({ scope }, 'day')).map((row) => [String(row.key), row.calls]),
      ),
    ).toEqual({ [String(dayIndex - 1)]: 4, [String(dayIndex)]: 2 })

    // Model aggregates by bucket and by task.
    const byBucket = await store.aggregateModels({ scope }, 'bucket', {
      offsetMinutes: 480,
      bucketMs: 3 * HOUR,
    })
    expect(
      sorted(byBucket, (row) => `${row.key}|${row.model}`).map((row) => [
        row.key,
        row.model,
        row.calls,
        row.input,
        row.costNano,
      ]),
    ).toEqual([
      [String(T0 - 11 * HOUR), 'sonnet', 1, 10, 10],
      [String(T0 - 8 * HOUR), 'haiku', 1, 1, 1],
      [String(T0 - 8 * HOUR), 'sonnet', 2, 20, 20],
      [String(T0 - 5 * HOUR), 'sonnet', 1, 10, 10],
      [String(T0 - 2 * HOUR), 'sonnet', 1, 10, 10],
      [String(T0 + 4 * HOUR), 'sonnet', 1, 10, 10],
    ])
    const byTask = await store.aggregateModels({ scope }, 'task')
    expect(
      sorted(byTask, (row) => `${row.key}|${row.model}`).map((row) => [
        row.key,
        row.model,
        row.calls,
        row.input,
      ]),
    ).toEqual([
      ['tb1', 'haiku', 1, 1],
      ['tb1', 'sonnet', 3, 30],
      ['tb2', 'sonnet', 3, 30],
    ])
    expect(
      (await store.aggregateModels({ scope }, 'none')).map((row) => [row.model, row.key]).sort(),
    ).toEqual([
      ['haiku', null],
      ['sonnet', null],
    ])

    await expect(store.aggregate({ scope }, 'bucket')).rejects.toThrow(RangeError)
    await expect(store.aggregateModels({ scope }, 'bucket')).rejects.toThrow(RangeError)
    await expect(
      store.aggregate({ scope }, 'bucket', { offsetMinutes: 0, bucketMs: 0 }),
    ).rejects.toThrow(RangeError)
  })

  test('call lists filter first, keep the newest calls up to the cap, then order and page', async () => {
    const db = harness.db
    const kinds: Record<number, Partial<SeedCall>> = {
      9: { purpose: 'system', systemKind: 'clarify-followup' },
      10: { purpose: 'system', systemKind: 'clarify-followup' },
      11: { purpose: 'system', systemKind: 'memory-distill' },
    }
    const nodeRun = (index: number) =>
      index <= 4 ? 'nr-a' : index <= 8 ? 'nr-b' : index === 12 ? 'nr-c' : null
    await seed(db, [
      ...Array.from(
        { length: 12 },
        (_, offset): SeedCall => ({
          id: `k${String(offset + 1).padStart(3, '0')}`,
          taskId: 'ta',
          nodeRunId: nodeRun(offset + 1),
          startedAt: T0 + (offset + 1) * MIN,
          models:
            offset === 0
              ? [
                  { model: 'sonnet', input: 1, output: 1, costNano: 1 },
                  { model: 'haiku', input: 1, output: 1, costNano: 1 },
                ]
              : offset === 1
                ? [{ model: 'sonnet', input: 2, output: 2, costNano: 2 }]
                : [],
          ...kinds[offset + 1],
        }),
      ),
      // Ten days older than everything else.
      { id: 'm001', taskId: 'tb', nodeRunId: 'nr-old', startedAt: T0 - 10 * DAY },
    ])
    const store = createCallPersistence(db)
    const scope = { kind: 'tasks', taskIds: ['ta', 'tb'] } as const
    const list = (
      over: Partial<Parameters<typeof store.callsOf>[0]>,
      paging: Partial<typeof page> = {},
    ) => store.callsOf({ scope, order: 'desc', ...over }, { ...page, ...paging })

    // Paging through everything, newest first.
    const first = await list({}, { limit: 5 })
    expect(ids(first)).toEqual(['k012', 'k011', 'k010', 'k009', 'k008'])
    expect(first).toMatchObject({ total: 13, truncated: false })
    expect(ids(await list({}, { offset: 5, limit: 5 }))).toEqual([
      'k007',
      'k006',
      'k005',
      'k004',
      'k003',
    ])
    expect(ids(await list({}, { offset: 10, limit: 5 }))).toEqual(['k002', 'k001', 'm001'])
    expect(ids(await list({ order: 'asc' }, { limit: 5 }))).toEqual([
      'm001',
      'k001',
      'k002',
      'k003',
      'k004',
    ])

    // The cap keeps the newest calls; the order applies to what was kept.
    const capped = await list({}, { cap: 4 })
    expect(ids(capped)).toEqual(['k012', 'k011', 'k010', 'k009'])
    expect(capped).toMatchObject({ total: 4, truncated: true })
    expect(ids(await list({ order: 'asc' }, { cap: 4 }))).toEqual(['k009', 'k010', 'k011', 'k012'])
    expect(ids(await list({ order: 'asc' }, { cap: 4, offset: 1, limit: 2 }))).toEqual([
      'k010',
      'k011',
    ])
    const exact = await list({}, { cap: 13 })
    expect(exact).toMatchObject({ total: 13, truncated: false })

    // A selective filter still finds an old call: the filter applies before the cap.
    const old = await list({ any: { nodeRunIds: ['nr-old'] } }, { cap: 4 })
    expect(ids(old)).toEqual(['m001'])
    expect(old).toMatchObject({ total: 1, truncated: false })

    // Each condition alone.
    expect(ids(await list({ any: { nodeRunIds: ['nr-a'] } }))).toEqual([
      'k004',
      'k003',
      'k002',
      'k001',
    ])
    expect(ids(await list({ any: { callIds: ['k006', 'm001', 'unknown'] } }))).toEqual([
      'k006',
      'm001',
    ])
    expect(ids(await list({ any: { system: true } }))).toEqual(['k011', 'k010', 'k009'])
    expect(ids(await list({ any: { systemKind: 'clarify-followup' } }))).toEqual(['k010', 'k009'])
    // Together they are a union.
    expect(
      ids(await list({ any: { nodeRunIds: ['nr-b'], systemKind: 'memory-distill' } })),
    ).toEqual(['k011', 'k008', 'k007', 'k006', 'k005'])
    expect(ids(await list({ any: { callIds: ['k001'], system: true } }))).toEqual([
      'k011',
      'k010',
      'k009',
      'k001',
    ])
    // Filtered lists are capped too.
    const systemCapped = await list({ any: { system: true } }, { cap: 2 })
    expect(ids(systemCapped)).toEqual(['k011', 'k010'])
    expect(systemCapped).toMatchObject({ total: 2, truncated: true })
    const runsCapped = await list({ any: { nodeRunIds: ['nr-a', 'nr-b'] } }, { cap: 3 })
    expect(ids(runsCapped)).toEqual(['k008', 'k007', 'k006'])
    expect(runsCapped).toMatchObject({ total: 3, truncated: true })
    // Conditions that cannot match anything.
    for (const any of [{}, { nodeRunIds: [] }, { system: false }, { nodeRunIds: ['nr-none'] }])
      expect(await list({ any })).toEqual({ calls: [], models: [], total: 0, truncated: false })

    // The model rows are those of the returned calls.
    const three = { any: { callIds: ['k001', 'k002', 'k003'] }, order: 'asc' as const }
    const withModels = await list(three)
    expect(ids(withModels)).toEqual(['k001', 'k002', 'k003'])
    expect(withModels.models.map((row) => [row.callId, row.model])).toEqual([
      ['k001', 'haiku'],
      ['k001', 'sonnet'],
      ['k002', 'sonnet'],
    ])
    expect((await list(three, { limit: 1 })).models.map((row) => row.callId)).toEqual([
      'k001',
      'k001',
    ])
    expect((await list(three, { offset: 1, limit: 1 })).models.map((row) => row.model)).toEqual([
      'sonnet',
    ])
    expect(await list(three, { offset: 5 })).toEqual({
      calls: [],
      models: [],
      total: 3,
      truncated: false,
    })
    expect(
      await store.callsOf({ scope: { kind: 'tasks', taskIds: [] }, order: 'desc' }, page),
    ).toEqual({ calls: [], models: [], total: 0, truncated: false })
  })

  test('call lists take id lists longer than one statement', async () => {
    const db = harness.db
    const taskIds = Array.from(
      { length: 1_203 },
      (_, index) => `bulk-${String(index).padStart(4, '0')}`,
    )
    const placed = [7, 600, 1_100, 1_202]
    await seed(
      db,
      placed.map((index, order) => ({
        id: `x${String(index).padStart(4, '0')}`,
        taskId: taskIds[index]!,
        nodeRunId: `nr-bulk-${String(index).padStart(4, '0')}`,
        startedAt: T0 + (order + 1) * SECOND,
      })),
    )
    const store = createCallPersistence(db)
    const scope = { kind: 'tasks', taskIds } as const

    const all = await store.callsOf({ scope, order: 'desc' }, page)
    expect(ids(all)).toEqual(['x1202', 'x1100', 'x0600', 'x0007'])
    expect(all).toMatchObject({ total: 4, truncated: false })
    // The cap holds across statements: the newest two of three task-id chunks.
    const capped = await store.callsOf({ scope, order: 'desc' }, { ...page, cap: 2 })
    expect(ids(capped)).toEqual(['x1202', 'x1100'])
    expect(capped).toMatchObject({ total: 2, truncated: true })
    expect(
      ids(await store.callsOf({ scope, order: 'asc' }, { offset: 1, limit: 2, cap: 100 })),
    ).toEqual(['x0600', 'x1100'])

    const nodeRunIds = Array.from(
      { length: 1_000 },
      (_, index) => `nr-bulk-${String(index).padStart(4, '0')}`,
    )
    const callIds = [...Array.from({ length: 800 }, (_, index) => `zz-${index}`), 'x1202']
    expect(ids(await store.callsOf({ scope, any: { nodeRunIds }, order: 'desc' }, page))).toEqual([
      'x0600',
      'x0007',
    ])
    expect(ids(await store.callsOf({ scope, any: { callIds }, order: 'desc' }, page))).toEqual([
      'x1202',
    ])
    expect(
      ids(await store.callsOf({ scope, any: { nodeRunIds, callIds }, order: 'desc' }, page)),
    ).toEqual(['x1202', 'x0600', 'x0007'])

    // The slices stay one statement each: callers pass at most 500 task ids.
    expect(
      (await store.callSlices(taskIds.slice(500, 1_000))).map((row) => [row.taskId, row.calls]),
    ).toEqual([['bulk-0600', 1]])
    expect((await store.modelSlices(taskIds.slice(0, 500))).map((row) => row.model)).toEqual([''])

    // Groups of calls without a node run are matched like the other lists: across every chunk.
    const withoutRun = [
      { taskId: taskIds[1_202]!, purpose: 'task' as const, systemKind: null },
      { taskId: taskIds[7]!, purpose: 'task' as const, systemKind: null },
    ]
    expect(ids(await store.callsOf({ scope, any: { withoutRun }, order: 'desc' }, page))).toEqual(
      [],
    )
    await seed(db, [
      { id: 'y1202', taskId: taskIds[1_202]!, startedAt: T0 + 10 * SECOND },
      { id: 'y0007', taskId: taskIds[7]!, startedAt: T0 + 11 * SECOND },
    ])
    expect(ids(await store.callsOf({ scope, any: { withoutRun }, order: 'desc' }, page))).toEqual([
      'y0007',
      'y1202',
    ])
  })

  test('call lists: calls without a node run, by the task, purpose and system kind they were recorded with', async () => {
    const db = harness.db
    await seed(db, [
      { id: 'w-run', taskId: 'tw', nodeRunId: 'nr-w', startedAt: T0 + MIN },
      { id: 'w-loose', taskId: 'tw', startedAt: T0 + 2 * MIN },
      {
        id: 'w-mem',
        taskId: 'tw',
        purpose: 'system',
        systemKind: 'memory-distill',
        startedAt: T0 + 3 * MIN,
      },
      { id: 'w-bare', taskId: 'tw', purpose: 'system', systemKind: null, startedAt: T0 + 4 * MIN },
      // A system call on a node run is not a call without one.
      {
        id: 'w-session',
        taskId: 'tw',
        nodeRunId: 'nr-cp',
        purpose: 'system',
        systemKind: 'memory-distill',
        startedAt: T0 + 5 * MIN,
      },
      // Another task's call of the same kind.
      {
        id: 'v-mem',
        taskId: 'tv',
        purpose: 'system',
        systemKind: 'memory-distill',
        startedAt: T0 + 6 * MIN,
      },
    ])
    const store = createCallPersistence(db)
    const scope = { kind: 'tasks', taskIds: ['tw', 'tv'] } as const
    const list = (any: NonNullable<Parameters<typeof store.callsOf>[0]['any']>) =>
      store.callsOf({ scope, any, order: 'desc' }, page)

    expect(
      ids(
        await list({
          withoutRun: [{ taskId: 'tw', purpose: 'system', systemKind: 'memory-distill' }],
        }),
      ),
    ).toEqual(['w-mem'])
    // No kind recorded matches only "no kind".
    expect(
      ids(await list({ withoutRun: [{ taskId: 'tw', purpose: 'system', systemKind: null }] })),
    ).toEqual(['w-bare'])
    expect(
      ids(await list({ withoutRun: [{ taskId: 'tw', purpose: 'task', systemKind: null }] })),
    ).toEqual(['w-loose'])
    // A union with the other lists, under the agent filter like any condition.
    const union = await list({
      nodeRunIds: ['nr-w'],
      withoutRun: [
        { taskId: 'tw', purpose: 'task', systemKind: null },
        { taskId: 'tv', purpose: 'system', systemKind: 'memory-distill' },
      ],
    })
    expect(ids(union)).toEqual(['v-mem', 'w-loose', 'w-run'])
    expect(union).toMatchObject({ total: 3, truncated: false })
    expect(
      ids(
        await store.callsOf(
          {
            scope,
            agentKey: 'nobody',
            any: { withoutRun: [{ taskId: 'tw', purpose: 'task', systemKind: null }] },
            order: 'desc',
          },
          page,
        ),
      ),
    ).toEqual([])
    // An empty list is no condition: with nothing else, nothing matches.
    expect(await list({ withoutRun: [] })).toEqual({
      calls: [],
      models: [],
      total: 0,
      truncated: false,
    })
  })
})
