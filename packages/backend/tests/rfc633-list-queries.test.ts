// RFC-633 §8.5–§8.8 (design/RFC-633-observability-complete-live-statistics/design.md) — the SQL
// adapters of the lists over the statistics projection, on both engines, with projection rows
// seeded directly. This file locks:
//   - the unit list: the window and the statuses (running / waiting / interrupted ignore the
//     window and never list an archived unit; the others list archived units, marked), the run
//     attributes (a version key no revision is written as matches nothing), the viewer's own
//     units, the search on the folded name and on the id, the sorts with their ties (newest
//     first, then by id, whatever the direction), exact totals and pages, the calls a unit made
//     since its projection added to its usage and its cost sort;
//   - the call table: the calls of the units that started in the window (made whenever), the
//     calls of no task made in the window, newest first, exact totals, the "only" filters through
//     `call-place` rows and the call ledger's keys, the viewer's own calls;
//   - "right now": exact counts without archived units, open rounds and their tied page edges,
//     open alerts newest first;
//   - the scope picker: counts by capability with the newest unit and the newest frozen name;
//   - actual spend: every call of the window placed through the projection (unit, a case through
//     `host-ref`, non-unit, tombstone, no task), the earlier part, the detached part, the viewer
//     rules, the unplaced tasks, the ledger's filters;
//   - design §2.2 #7: a workgroup row in both views ('raw' / 'folded') is read once.
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { PROCESS_CAUSE_GROUP_OF } from '@agent-workflow/shared'
import type {
  ActualSpendQuery,
  ListCallPart,
  ListScope,
  UnitListQuery,
} from '@/modules/run-observability/application/statistics/lists/ports'
import { createProjectedListQueries } from '@/modules/run-observability/infrastructure/statistics/lists/listQueries'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider } from './helpers/eachProvider'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
/** Monday 2026-11-02 00:00 UTC. */
const T0 = Date.UTC(2026, 10, 2)
const NOW = T0 + 10 * DAY
const WEEK = { from: T0, to: T0 + 7 * DAY }

const ADMIN = { userId: 'u-admin', canReadAll: true } as const
const ALICE = { userId: 'alice', canReadAll: false } as const
const BOB = { userId: 'bob', canReadAll: false } as const

const ALL_TYPES = ['workflow', 'workgroup', 'agent', 'digital-employee'] as const

const everything = (viewer: ListScope['viewer'] = ADMIN): ListScope => ({
  types: ALL_TYPES,
  capability: null,
  attribute: null,
  viewer,
})

// --- seeding -------------------------------------------------------------------------------------

interface UnitSeed {
  readonly unitId: string
  readonly startedAt: number
  readonly rowState?: 'projected' | 'non-unit' | 'tombstone' | 'placeholder'
  readonly unitKind?: 'task' | 'case'
  readonly type?: (typeof ALL_TYPES)[number]
  readonly subjectId?: string | null
  readonly subjectRevision?: number | null
  readonly subjectNameFrozen?: string | null
  readonly capability?: string
  readonly name?: string
  readonly origin?: string
  readonly ownerUserId?: string | null
  readonly status?: 'succeeded' | 'failed' | 'canceled' | 'interrupted' | 'active'
  readonly endedAt?: number | null
  readonly waiting?: boolean
  readonly leadMs?: number | null
  readonly autoMs?: number | null
  readonly otherMs?: number | null
  readonly autoRecordMs?: number | null
  readonly calls?: number
  readonly callsIncomplete?: number
  readonly tokInput?: number
  readonly costNano?: number
  readonly interventions?: number
  readonly typeJson?: unknown
  readonly archivedAt?: number | null
  readonly lastProjectedAt?: number | null
  /** Accounts that may see the unit besides every account that may read all tasks. */
  readonly viewers?: readonly string[]
}

type SeededUnit = Required<
  Pick<UnitSeed, 'unitId' | 'startedAt' | 'type' | 'capability' | 'status'>
>

async function seedUnit(db: PersistenceDb, seed: UnitSeed): Promise<SeededUnit> {
  const t = tablesOf(db)
  const type = seed.type ?? 'workflow'
  const subjectId = seed.subjectId === undefined ? 'wf-1' : seed.subjectId
  const capability = seed.capability ?? subjectId ?? '-'
  const status = seed.status ?? 'succeeded'
  const ended = status === 'succeeded' || status === 'failed' || status === 'canceled'
  const name = seed.name ?? `unit ${seed.unitId}`
  await insertOne(db, t.observationUnits, {
    unitId: seed.unitId,
    rowState: seed.rowState ?? 'projected',
    unitKind: seed.unitKind ?? (type === 'digital-employee' ? 'case' : 'task'),
    type,
    subjectId,
    subjectRevision: seed.subjectRevision === undefined ? 1 : seed.subjectRevision,
    subjectNameFrozen: seed.subjectNameFrozen ?? null,
    capability,
    name,
    nameFolded: name.toLocaleLowerCase(),
    origin: seed.origin ?? 'manual',
    ownerUserId: seed.ownerUserId === undefined ? 'alice' : seed.ownerUserId,
    status,
    outcome: status === 'succeeded' ? 'done' : status,
    terminalAt: ended ? (seed.endedAt ?? seed.startedAt + HOUR) : null,
    startedAt: seed.startedAt,
    endedAt: ended ? (seed.endedAt === undefined ? seed.startedAt + HOUR : seed.endedAt) : null,
    waiting: seed.waiting ?? false,
    leadMs: ended ? (seed.leadMs === undefined ? HOUR : seed.leadMs) : null,
    autoMs: ended ? (seed.autoMs === undefined ? HOUR / 2 : seed.autoMs) : null,
    otherMs: ended ? (seed.otherMs === undefined ? HOUR / 2 : seed.otherMs) : null,
    waitMs: ended ? 0 : null,
    autoRecordMs: seed.autoRecordMs === undefined ? HOUR / 2 : seed.autoRecordMs,
    calls: seed.calls ?? 0,
    callsIncomplete: seed.callsIncomplete ?? 0,
    tokInput: seed.tokInput ?? 0,
    costNano: seed.costNano ?? 0,
    interventions: seed.interventions ?? 0,
    typeJson: seed.typeJson === undefined ? null : JSON.stringify(seed.typeJson),
    archivedAt: seed.archivedAt ?? null,
    lastProjectedAt: seed.lastProjectedAt === undefined ? seed.startedAt : seed.lastProjectedAt,
    updatedAt: NOW,
  })
  for (const userId of seed.viewers ?? [])
    await insertOne(db, t.observationUnitViewers, {
      unitId: seed.unitId,
      userId,
      role: 'collaborator',
    })
  return { unitId: seed.unitId, startedAt: seed.startedAt, type, capability, status }
}

async function seedFact(
  db: PersistenceDb,
  unit: SeededUnit,
  kind: string,
  rowKey: string,
  values: Readonly<Record<string, unknown>> = {},
): Promise<void> {
  const t = tablesOf(db)
  const { jExtra, ...rest } = values as { jExtra?: unknown }
  await insertOne(db, t.observationUnitFacts, {
    unitId: unit.unitId,
    kind,
    rowKey,
    seq: 0,
    startedAt: unit.startedAt,
    type: unit.type,
    capability: unit.capability,
    unitStatus: unit.status,
    kVariant: '',
    ...rest,
    jExtra: jExtra === undefined ? null : JSON.stringify(jExtra),
  } as never)
}

interface CallSeed {
  readonly id: string
  readonly taskId: string | null
  readonly startedAt: number
  /** Default: one minute after the start; null while it runs. */
  readonly endedAt?: number | null
  readonly purpose?: 'task' | 'system'
  readonly systemKind?: string | null
  readonly ownerUserId?: string | null
  readonly agentId?: string | null
  readonly agentName?: string
  readonly input?: number
  readonly output?: number
  readonly costNano?: number
  readonly costState?: 'none' | 'priced' | 'partial' | 'unpriced'
  readonly models?: readonly {
    readonly model: string
    readonly input: number
    readonly output: number
    readonly costNano: number | null
  }[]
}

async function seedCall(db: PersistenceDb, call: CallSeed): Promise<void> {
  const t = tablesOf(db)
  const endedAt = call.endedAt === undefined ? call.startedAt + MIN : call.endedAt
  await insertOne(db, t.observationCalls, {
    id: call.id,
    purpose: call.purpose ?? 'task',
    taskId: call.taskId,
    nodeRunId: null,
    systemKind: call.systemKind ?? null,
    systemLabel: null,
    ownerUserId: call.ownerUserId ?? null,
    agentId: call.agentId === undefined ? 'a1' : call.agentId,
    agentName: call.agentName ?? 'planner',
    runtimeId: 'rt-1',
    runtimeName: 'claude-main',
    protocol: 'claude-code',
    status: endedAt === null ? 'running' : 'done',
    startedAt: call.startedAt,
    endedAt,
    usageState: endedAt === null ? 'partial' : 'complete',
    inputTokens: call.input ?? 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: call.output ?? 0,
    reasoningTokens: 0,
    costNano: call.costNano ?? 0,
    costState: call.costState ?? 'priced',
    updatedAt: call.startedAt,
  })
  for (const model of call.models ?? [])
    await insertOne(db, t.observationCallModels, {
      callId: call.id,
      model: model.model,
      inputTokens: model.input,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: model.output,
      reasoningTokens: 0,
      priceId: null,
      costNano: model.costNano,
      costState: model.costNano === null ? 'unpriced' : 'priced',
    })
}

/** The `call-place` row a unit's projection writes for one of its calls. */
const place = (
  db: PersistenceDb,
  unit: SeededUnit,
  callId: string,
  taskId: string,
  values: Readonly<Record<string, unknown>> = {},
) =>
  seedFact(db, unit, 'call-place', callId, {
    kRef: callId,
    kSourceTask: taskId,
    kStage: 'n1',
    kCause: 'first',
    ...values,
  })

const pageQuery = (over: Partial<UnitListQuery>): UnitListQuery => ({
  scope: everything(),
  phase: { kind: 'window', window: WEEK },
  search: null,
  sort: 'start',
  direction: 'desc',
  offset: 0,
  limit: 25,
  asOf: NOW,
  ...over,
})

const idsOf = (rows: readonly { readonly unitId: string }[]) => rows.map((row) => row.unitId)

describeEachProvider('RFC-633 list queries over the projection', (harness) => {
  // --- the unit list ------------------------------------------------------------------------------

  test('unit list: the window lists every status and archived units; running, waiting and interrupted ignore it and never list archived units', async () => {
    const db = harness.db
    await seedUnit(db, { unitId: 'u-done', startedAt: T0 + HOUR })
    await seedUnit(db, { unitId: 'u-fail', startedAt: T0 + 2 * HOUR, status: 'failed' })
    await seedUnit(db, { unitId: 'u-cancel', startedAt: T0 + 3 * HOUR, status: 'canceled' })
    await seedUnit(db, {
      unitId: 'u-wait',
      startedAt: T0 + 4 * HOUR,
      status: 'active',
      waiting: true,
    })
    await seedUnit(db, { unitId: 'u-run', startedAt: T0 - 30 * DAY, status: 'active' })
    await seedUnit(db, { unitId: 'u-int', startedAt: T0 - 40 * DAY, status: 'interrupted' })
    await seedUnit(db, {
      unitId: 'u-int-arch',
      startedAt: T0 + 5 * HOUR,
      status: 'interrupted',
      archivedAt: NOW,
    })
    await seedUnit(db, { unitId: 'u-old', startedAt: T0 - 5 * DAY })
    await seedUnit(db, { unitId: 'u-arch', startedAt: T0 + 6 * HOUR, archivedAt: NOW })
    await seedUnit(db, {
      unitId: 'u-group',
      startedAt: T0 + 7 * HOUR,
      type: 'workgroup',
      subjectId: 'g-1',
      subjectNameFrozen: 'Team',
    })
    await seedUnit(db, { unitId: 'u-nonunit', startedAt: T0 + 8 * HOUR, rowState: 'non-unit' })
    const { units } = createProjectedListQueries(db)

    const all = await units.page(pageQuery({}))
    expect(all.total).toBe(7)
    expect(idsOf(all.rows)).toEqual([
      'u-group',
      'u-arch',
      'u-int-arch',
      'u-wait',
      'u-cancel',
      'u-fail',
      'u-done',
    ])
    expect(all.rows.find((row) => row.unitId === 'u-arch')!.archived).toBe(true)
    expect(all.rows.find((row) => row.unitId === 'u-done')!.archived).toBe(false)

    const succeeded = await units.page(
      pageQuery({ phase: { kind: 'window', window: WEEK, status: 'succeeded' } }),
    )
    expect(idsOf(succeeded.rows)).toEqual(['u-group', 'u-arch', 'u-done'])

    const workflows = await units.page(
      pageQuery({ scope: { ...everything(), types: ['workflow'] } }),
    )
    expect(idsOf(workflows.rows)).not.toContain('u-group')
    const group = await units.page(
      pageQuery({ scope: { ...everything(), types: ['workgroup'], capability: 'g-1' } }),
    )
    expect(idsOf(group.rows)).toEqual(['u-group'])

    const waiting = await units.page(pageQuery({ phase: { kind: 'open', waiting: true } }))
    expect(idsOf(waiting.rows)).toEqual(['u-wait'])
    const running = await units.page(pageQuery({ phase: { kind: 'open', waiting: false } }))
    expect(idsOf(running.rows)).toEqual(['u-run'])
    const interrupted = await units.page(pageQuery({ phase: { kind: 'interrupted' } }))
    expect({ total: interrupted.total, ids: idsOf(interrupted.rows) }).toEqual({
      total: 1,
      ids: ['u-int'],
    })
    // An account that may read no task reads nothing.
    expect((await units.page(pageQuery({ scope: { ...everything(), types: [] } }))).total).toBe(0)
  })

  test('unit list: run attributes, the viewer, and the search on the folded name and on the id', async () => {
    const db = harness.db
    await seedUnit(db, {
      unitId: 'a-sched',
      startedAt: T0 + HOUR,
      origin: 'scheduled',
      viewers: ['alice'],
    })
    await seedUnit(db, { unitId: 'a-nobody', startedAt: T0 + 2 * HOUR, ownerUserId: null })
    await seedUnit(db, { unitId: 'a-norev', startedAt: T0 + 3 * HOUR, subjectRevision: null })
    await seedUnit(db, { unitId: 'a-rev3', startedAt: T0 + 4 * HOUR, subjectRevision: 3 })
    await seedUnit(db, { unitId: 'W-ABC', startedAt: T0 + 5 * HOUR, name: 'Fix Login BUG' })
    await seedUnit(db, { unitId: 'a-pct', startedAt: T0 + 6 * HOUR, name: 'Rollout 100% done' })
    const { units } = createProjectedListQueries(db)
    const attribute = async (kind: 'origin' | 'owner' | 'version', key: string) =>
      idsOf(
        (await units.page(pageQuery({ scope: { ...everything(), attribute: { kind, key } } })))
          .rows,
      )

    expect(await attribute('origin', 'scheduled')).toEqual(['a-sched'])
    expect(await attribute('owner', '-')).toEqual(['a-nobody'])
    expect(await attribute('version', '-')).toEqual(['a-norev'])
    expect(await attribute('version', '3')).toEqual(['a-rev3'])
    // `String(revision)` never writes these: they match nothing (no error on either engine).
    expect(await attribute('version', '03')).toEqual([])
    expect(await attribute('version', 'x')).toEqual([])

    // A viewer who may not read every task reads the units it may see.
    const own = await units.page(pageQuery({ scope: everything(ALICE) }))
    expect(idsOf(own.rows)).toEqual(['a-sched'])

    const search = async (text: string) =>
      idsOf((await units.page(pageQuery({ search: text.toLocaleLowerCase() }))).rows)
    expect(await search('LOGIN')).toEqual(['W-ABC'])
    expect(await search('abc')).toEqual(['W-ABC'])
    // A wildcard of LIKE is an ordinary character here.
    expect(await search('0%')).toEqual(['a-pct'])
    expect(await search('%')).toEqual(['a-pct'])
  })

  test('unit list: sorts in both directions, ties newest first and then by id', async () => {
    const db = harness.db
    await seedUnit(db, {
      unitId: 's1',
      startedAt: T0 + HOUR,
      costNano: 100,
      interventions: 2,
      leadMs: 5 * MIN,
    })
    await seedUnit(db, {
      unitId: 's2',
      startedAt: T0 + HOUR,
      costNano: 300,
      interventions: 0,
      leadMs: 9 * MIN,
    })
    await seedUnit(db, {
      unitId: 's3',
      startedAt: T0 + 2 * HOUR,
      costNano: 200,
      interventions: 2,
      leadMs: 1 * MIN,
    })
    await seedUnit(db, {
      unitId: 's4',
      startedAt: T0 + 3 * HOUR,
      costNano: 200,
      interventions: 1,
      leadMs: 7 * MIN,
    })
    // Not ended: its lead time runs to now (10 days), the longest.
    await seedUnit(db, { unitId: 's5', startedAt: T0 + 4 * HOUR, status: 'active' })
    const { units } = createProjectedListQueries(db)
    const sorted = async (sort: UnitListQuery['sort'], direction: 'asc' | 'desc') =>
      idsOf((await units.page(pageQuery({ sort, direction }))).rows)

    expect(await sorted('start', 'desc')).toEqual(['s5', 's4', 's3', 's2', 's1'])
    expect(await sorted('start', 'asc')).toEqual(['s2', 's1', 's3', 's4', 's5'])
    expect(await sorted('cost', 'desc')).toEqual(['s2', 's4', 's3', 's1', 's5'])
    expect(await sorted('cost', 'asc')).toEqual(['s5', 's1', 's4', 's3', 's2'])
    expect(await sorted('lead', 'desc')).toEqual(['s5', 's2', 's4', 's1', 's3'])
    expect(await sorted('lead', 'asc')).toEqual(['s3', 's1', 's4', 's2', 's5'])
    expect(await sorted('interventions', 'desc')).toEqual(['s3', 's1', 's4', 's5', 's2'])
    expect(await sorted('interventions', 'asc')).toEqual(['s5', 's2', 's4', 's3', 's1'])
  })

  test('unit list: exact totals, pages past the end, and the calls since a unit was projected', async () => {
    const db = harness.db
    const window = { from: NOW - DAY, to: NOW }
    const live = await seedUnit(db, {
      unitId: 'l1',
      startedAt: NOW - 2 * HOUR,
      status: 'active',
      calls: 1,
      tokInput: 5,
      costNano: 100,
      lastProjectedAt: NOW - HOUR,
    })
    await seedUnit(db, { unitId: 'l2', startedAt: NOW - 3 * HOUR, costNano: 150 })
    await seedUnit(db, { unitId: 'l3', startedAt: NOW - 4 * HOUR, costNano: 120 })
    // Running; ended after the projection; ended before it (already in the unit's numbers).
    await seedCall(db, {
      id: 'c-run',
      taskId: 'l1',
      startedAt: NOW - HOUR,
      endedAt: null,
      input: 10,
      output: 5,
      costNano: 70,
    })
    await seedCall(db, {
      id: 'c-late',
      taskId: 'l1',
      startedAt: NOW - 90 * MIN,
      endedAt: NOW - 30 * MIN,
      input: 1,
      costNano: 9,
    })
    await seedCall(db, {
      id: 'c-early',
      taskId: 'l1',
      startedAt: NOW - 100 * MIN,
      endedAt: NOW - 80 * MIN,
      input: 5,
      costNano: 100,
    })
    for (const id of ['c-late', 'c-early']) await place(db, live, id, 'l1')
    // Placed on a member: one row per view, each viewer adds the call once.
    await place(db, live, 'c-run', 'l1', { kStage: 'member:h1', kVariant: 'raw' })
    await place(db, live, 'c-run', 'l1', { kStage: 'member-human', kVariant: 'folded' })
    const { units } = createProjectedListQueries(db)
    const query = (over: Partial<UnitListQuery>) =>
      pageQuery({ phase: { kind: 'window', window }, ...over })

    const byCost = await units.page(query({ sort: 'cost' }))
    expect(idsOf(byCost.rows)).toEqual(['l1', 'l2', 'l3'])
    const row = byCost.rows[0]!
    expect({
      calls: row.calls,
      incomplete: row.incompleteCalls,
      cost: row.costNano,
      tokens: row.tokenClasses,
    }).toEqual({
      calls: 3,
      incomplete: 1,
      cost: 179,
      tokens: { input: 16, cacheRead: 0, cacheWrite: 0, output: 5 },
    })

    // The folded view (a viewer who may not read every task) adds the same calls once too.
    await insertOne(db, tablesOf(db).observationUnitViewers, {
      unitId: 'l1',
      userId: 'alice',
      role: 'owner',
    })
    const folded = await units.page(query({ scope: everything(ALICE) }))
    expect(folded.rows.map((item) => [item.unitId, item.calls, item.costNano])).toEqual([
      ['l1', 3, 179],
    ])

    const second = await units.page(query({ offset: 2, limit: 2 }))
    expect({ total: second.total, ids: idsOf(second.rows) }).toEqual({ total: 3, ids: ['l3'] })
    const past = await units.page(query({ offset: 5, limit: 2 }))
    expect({ total: past.total, ids: idsOf(past.rows) }).toEqual({ total: 3, ids: [] })
  })

  test('unit list: gate rounds and waits of the page, a workgroup row read in the viewer view only', async () => {
    const db = harness.db
    const unit = await seedUnit(db, {
      unitId: 'g1',
      startedAt: T0 + HOUR,
      type: 'workgroup',
      subjectId: 'g-1',
    })
    const round = {
      kGateKind: 'review',
      kStage: 'leader',
      kInstance: 'i-1',
      nOrdinal: 1,
      tStart: T0 + 2 * HOUR,
      tEnd: T0 + 3 * HOUR,
      bVoid: false,
      bInherited: false,
      bClosed: true,
    }
    await seedFact(db, unit, 'gate-round', 'r1', round)
    const delivery = {
      ...round,
      kGateKind: 'delivery',
      kInstance: 'as-1',
      tEnd: null,
      bClosed: false,
    }
    await seedFact(db, unit, 'gate-round', 'r2', {
      ...delivery,
      kStage: 'member:h1',
      kVariant: 'raw',
    })
    await seedFact(db, unit, 'gate-round', 'r2', {
      ...delivery,
      kStage: 'member-human',
      kVariant: 'folded',
    })
    await seedFact(db, unit, 'unit-wait', 'review', { kGateKind: 'review', nWaitMs: HOUR })
    const { units } = createProjectedListQueries(db)

    const raw = await units.gates(['g1'], 'raw')
    expect(raw.map((row) => [row.kind, row.stageKey, row.closedAt]).sort()).toEqual(
      [
        ['delivery', 'member:h1', null],
        ['review', 'leader', T0 + 3 * HOUR],
      ].sort(),
    )
    const folded = await units.gates(['g1'], 'folded')
    expect(folded.map((row) => row.stageKey).sort()).toEqual(['leader', 'member-human'])
    expect(await units.waits(['g1'], 'folded')).toEqual([
      { unitId: 'g1', kind: 'review', ms: HOUR },
    ])
    expect(await units.gates([], 'raw')).toEqual([])
  })

  test('the units a phase holds before any filter: how many, the newest, the newest frozen name', async () => {
    const db = harness.db
    const group = { type: 'workgroup', subjectId: 'g-1' } as const
    await seedUnit(db, {
      unitId: 'n1',
      startedAt: T0 + HOUR,
      ...group,
      subjectNameFrozen: 'Team Old',
    })
    await seedUnit(db, {
      unitId: 'n2',
      startedAt: T0 + 2 * HOUR,
      ...group,
      subjectNameFrozen: 'Team New',
    })
    await seedUnit(db, { unitId: 'n3', startedAt: T0 + 3 * HOUR, ...group, subjectNameFrozen: '' })
    await seedUnit(db, {
      unitId: 'n4',
      startedAt: T0 - DAY,
      ...group,
      subjectNameFrozen: 'Too old',
    })
    const { units } = createProjectedListQueries(db)
    const scope: ListScope = { ...everything(), types: ['workgroup'], capability: 'g-1' }

    const seen = await units.seen(scope, { kind: 'window', window: WEEK })
    expect({ units: seen.units, newest: seen.newest?.unitId, named: seen.newestNamed }).toEqual({
      units: 3,
      newest: 'n3',
      named: { name: 'Team New', startedAt: T0 + 2 * HOUR, unitId: 'n2' },
    })
    expect(idsOf(await units.newest(scope, { kind: 'window', window: WEEK }, 2))).toEqual([
      'n3',
      'n2',
    ])
    const none = await units.seen(scope, { kind: 'open' })
    expect(none).toEqual({ units: 0, newest: null, newestNamed: null })
  })

  // --- the call table --------------------------------------------------------------------------

  async function seedCallWorld(db: PersistenceDb) {
    const u1 = await seedUnit(db, { unitId: 'U1', startedAt: T0 + HOUR, viewers: ['alice'] })
    const u2 = await seedUnit(db, {
      unitId: 'U2',
      startedAt: T0 + 2 * HOUR,
      type: 'workgroup',
      subjectId: 'g-1',
      ownerUserId: 'bob',
      viewers: ['bob'],
    })
    const u0 = await seedUnit(db, { unitId: 'U0', startedAt: T0 - DAY })
    await seedCall(db, {
      id: 'c1',
      taskId: 'U1',
      startedAt: T0 + HOUR + MIN,
      models: [{ model: 'sonnet', input: 3, output: 1, costNano: 10 }],
      input: 3,
      output: 1,
      costNano: 10,
    })
    // Made after the window ended: the unit started in it, so the call is listed.
    await seedCall(db, {
      id: 'c2',
      taskId: 'U1',
      startedAt: T0 + 8 * DAY,
      purpose: 'system',
      systemKind: 'memory-extract',
    })
    await seedCall(db, { id: 'c3', taskId: 'U0', startedAt: T0 + 2 * HOUR })
    await seedCall(db, {
      id: 'c4',
      taskId: 'U2',
      startedAt: T0 + 3 * HOUR,
      agentId: null,
      agentName: 'helper',
    })
    await seedCall(db, {
      id: 'c5',
      taskId: 'U1',
      startedAt: T0 + 3 * HOUR + MIN,
      purpose: 'system',
      systemKind: null,
    })
    await seedCall(db, {
      id: 'p1',
      taskId: null,
      startedAt: T0 + 4 * HOUR,
      ownerUserId: 'alice',
      purpose: 'system',
      systemKind: 'commit-push',
    })
    await seedCall(db, {
      id: 'p2',
      taskId: null,
      startedAt: T0 + 5 * HOUR,
      ownerUserId: 'bob',
      purpose: 'system',
    })
    await seedCall(db, {
      id: 'p3',
      taskId: null,
      startedAt: T0 + 8 * DAY,
      ownerUserId: 'alice',
      purpose: 'system',
    })
    await place(db, u1, 'c1', 'U1', { kStage: 'n1', kCause: 'first' })
    await place(db, u1, 'c2', 'U1', {
      kStage: 'system:other',
      kCause: 'system',
      kSystem: 'memory-extract',
    })
    await place(db, u1, 'c5', 'U1', { kStage: 'system:other', kCause: 'system', kSystem: '' })
    await place(db, u0, 'c3', 'U0')
    // A workgroup's call placed on a member: one row per view.
    await place(db, u2, 'c4', 'U2', { kStage: 'member:h1', kCause: 'first', kVariant: 'raw' })
    await place(db, u2, 'c4', 'U2', { kStage: 'member-human', kCause: 'first', kVariant: 'folded' })
  }

  const platformOf = (viewer: ListScope['viewer'], over: object = {}) => ({
    window: WEEK,
    viewer,
    agentKey: null,
    model: null,
    systemKind: null,
    ...over,
  })

  test('call table: the units’ calls whenever made and the calls of no task in the window, newest first, exact totals', async () => {
    const db = harness.db
    await seedCallWorld(db)
    const { calls } = createProjectedListQueries(db)
    const ids = (page: Awaited<ReturnType<typeof calls.page>>) =>
      page.rows.map((row) => row.call.id)

    const all = await calls.page({
      units: { scope: everything(), window: WEEK, part: null },
      platform: platformOf(ADMIN),
      offset: 0,
      limit: 50,
    })
    expect({ total: all.total, ids: ids(all) }).toEqual({
      total: 6,
      ids: ['c2', 'p2', 'p1', 'c5', 'c4', 'c1'],
    })
    const c1 = all.rows.find((row) => row.call.id === 'c1')!
    expect(c1.place).toMatchObject({
      unit: { unitId: 'U1', type: 'workflow' },
      stageKey: 'n1',
      cause: 'first',
    })
    expect(c1.models.map((row) => row.model)).toEqual(['sonnet'])
    expect(all.rows.find((row) => row.call.id === 'p1')!.place).toBeNull()
    expect(all.rows.find((row) => row.call.id === 'c4')!.place?.stageKey).toBe('member:h1')

    const second = await calls.page({
      units: { scope: everything(), window: WEEK, part: null },
      platform: platformOf(ADMIN),
      offset: 1,
      limit: 2,
    })
    expect({ total: second.total, ids: ids(second) }).toEqual({ total: 6, ids: ['p2', 'p1'] })

    // An account that may not read every task: its units' calls and its own calls of no task.
    const alice = await calls.page({
      units: { scope: everything(ALICE), window: WEEK, part: null },
      platform: platformOf(ALICE),
      offset: 0,
      limit: 50,
    })
    expect(ids(alice)).toEqual(['c2', 'p1', 'c5', 'c1'])
    // The folded view of the workgroup's member row, once.
    const bob = await calls.page({
      units: { scope: everything(BOB), window: WEEK, part: null },
      platform: null,
      offset: 0,
      limit: 50,
    })
    expect(bob.rows.map((row) => [row.call.id, row.place?.stageKey])).toEqual([
      ['c4', 'member-human'],
    ])
  })

  test('call table: "only" filters by place, by the ledger’s agent and model keys, and on calls of no task', async () => {
    const db = harness.db
    await seedCallWorld(db)
    const { calls } = createProjectedListQueries(db)
    const unitCalls = async (part: ListCallPart) =>
      (
        await calls.page({
          units: { scope: everything(), window: WEEK, part },
          platform: null,
          offset: 0,
          limit: 50,
        })
      ).rows.map((row) => row.call.id)
    const causes = (group: string) =>
      Object.entries(PROCESS_CAUSE_GROUP_OF)
        .filter(([, value]) => value === group)
        .map(([cause]) => cause)

    expect(await unitCalls({ kind: 'stage', stageKeys: ['n1'] })).toEqual(['c1'])
    expect(await unitCalls({ kind: 'stage', stageKeys: [] })).toEqual([])
    expect(await unitCalls({ kind: 'cause', causes: causes('system') })).toEqual(['c2', 'c5'])
    expect(await unitCalls({ kind: 'system', key: 'memory-extract' })).toEqual(['c2'])
    // A system kind recorded empty is `other`.
    expect(await unitCalls({ kind: 'system', key: 'other' })).toEqual(['c5'])
    expect(await unitCalls({ kind: 'agent', key: 'a1' })).toEqual(['c2', 'c5', 'c1'])
    expect(await unitCalls({ kind: 'agent', key: '~helper' })).toEqual(['c4'])
    expect(
      await unitCalls({ kind: 'model', model: { runtimeKey: 'rt-1', model: 'sonnet' } }),
    ).toEqual(['c1'])
    // `''`: also the calls without any model row.
    expect(await unitCalls({ kind: 'model', model: { runtimeKey: 'rt-1', model: '' } })).toEqual([
      'c2',
      'c5',
      'c4',
    ])
    expect(await unitCalls({ kind: 'model', model: { runtimeKey: 'rt-2', model: '' } })).toEqual([])

    const platform = async (over: object) =>
      (
        await calls.page({ units: null, platform: platformOf(ADMIN, over), offset: 0, limit: 50 })
      ).rows.map((row) => row.call.id)
    expect(await platform({})).toEqual(['p2', 'p1'])
    expect(await platform({ systemKind: 'commit-push' })).toEqual(['p1'])
    expect(await platform({ agentKey: 'a1' })).toEqual(['p2', 'p1'])
    expect(await platform({ agentKey: '~nobody' })).toEqual([])
    expect(await calls.page({ units: null, platform: null, offset: 0, limit: 50 })).toEqual({
      total: 0,
      rows: [],
    })
  })

  // --- right now --------------------------------------------------------------------------------

  test('right now: exact counts without archived units, open rounds with tied page edges, open alerts newest first', async () => {
    const db = harness.db
    const a1 = await seedUnit(db, { unitId: 'A1', startedAt: T0 - 30 * DAY, status: 'active' })
    const a2 = await seedUnit(db, {
      unitId: 'A2',
      startedAt: T0 + HOUR,
      status: 'active',
      waiting: true,
    })
    const i1 = await seedUnit(db, { unitId: 'I1', startedAt: T0 - 40 * DAY, status: 'interrupted' })
    const i2 = await seedUnit(db, {
      unitId: 'I2',
      startedAt: T0,
      status: 'interrupted',
      archivedAt: NOW,
    })
    const d1 = await seedUnit(db, { unitId: 'D1', startedAt: T0 + 2 * HOUR })
    const open = (kind: string, instance: string, at: number, over: object = {}) => ({
      kGateKind: kind,
      kStage: 'n-review',
      kInstance: instance,
      nOrdinal: 1,
      tStart: at,
      tEnd: null,
      bVoid: false,
      bInherited: false,
      bClosed: false,
      ...over,
    })
    await seedFact(db, a2, 'gate-round', 'r-a', open('review', 'i-b', T0 + 2 * HOUR))
    await seedFact(db, a2, 'gate-round', 'r-b', open('clarify', 'i-a', T0 + 2 * HOUR))
    await seedFact(
      db,
      a2,
      'gate-round',
      'r-c',
      open('review', 'i-c', T0 + HOUR, { tEnd: T0 + 2 * HOUR, bClosed: true }),
    )
    await seedFact(db, a2, 'gate-round', 'r-d', open('review', 'i-d', T0, { bVoid: true }))
    await seedFact(db, a2, 'gate-round', 'r-e', open('review', 'i-e', T0, { bInherited: true }))
    await seedFact(
      db,
      a1,
      'gate-round',
      'r-f',
      open('delivery', 'as-1', T0 + HOUR, { kStage: 'member:h1', kVariant: 'raw' }),
    )
    await seedFact(
      db,
      a1,
      'gate-round',
      'r-f',
      open('delivery', 'as-1', T0 + HOUR, { kStage: 'member-human', kVariant: 'folded' }),
    )
    await seedFact(db, i1, 'gate-round', 'r-g', open('review', 'i-g', T0 - DAY))
    await seedFact(db, d1, 'gate-round', 'r-h', open('review', 'i-h', T0 - DAY))
    const alert = (id: string, at: number, status: 'open' | 'resolved') => ({
      kRef: id,
      kSourceTask: 'x',
      kStatus: status,
      tStart: at,
      tEnd: status === 'open' ? null : at + HOUR,
      jExtra: { rule: `rule-${id}`, severity: 'warning' },
    })
    await seedFact(db, a1, 'alert', 'al-1', alert('al-1', T0 + HOUR, 'open'))
    await seedFact(db, d1, 'alert', 'al-2', alert('al-2', T0 + 2 * HOUR, 'open'))
    await seedFact(db, d1, 'alert', 'al-0', alert('al-0', T0 + 2 * HOUR, 'open'))
    await seedFact(db, d1, 'alert', 'al-3', alert('al-3', T0 + 3 * HOUR, 'resolved'))
    await seedFact(db, i2, 'alert', 'al-4', alert('al-4', T0 + 4 * HOUR, 'open'))
    const { live } = createProjectedListQueries(db)

    expect(await live.counts(everything())).toEqual({
      running: 1,
      waiting: 1,
      interrupted: 1,
      openAlerts: 3,
    })
    expect(await live.oldestOpenRound(everything(), 'raw')).toBe(T0 + HOUR)

    const first = await live.openRounds(everything(), 'raw', { offset: 0, limit: 10 })
    expect(first.total).toBe(3)
    expect(first.rows.map((row) => row.instanceKey).sort()).toEqual(['as-1', 'i-a', 'i-b'])
    // Page 2 of size 1 ends on a tie: both rounds that opened then come back, the earlier one counted.
    const edge = await live.openRounds(everything(), 'raw', { offset: 1, limit: 1 })
    expect({
      total: edge.total,
      before: edge.before,
      rows: edge.rows.map((row) => row.instanceKey).sort(),
    }).toEqual({ total: 3, before: 1, rows: ['i-a', 'i-b'] })
    const folded = await live.openRounds(everything(), 'folded', { offset: 0, limit: 10 })
    expect(folded.rows.find((row) => row.instanceKey === 'as-1')?.stageKey).toBe('member-human')
    expect(folded.total).toBe(3)

    const alerts = await live.openAlerts(everything(), { offset: 0, limit: 10 })
    expect(alerts.map((row) => [row.id, row.unit.unitId, row.rule])).toEqual([
      ['al-2', 'D1', 'rule-al-2'],
      ['al-0', 'D1', 'rule-al-0'],
      ['al-1', 'A1', 'rule-al-1'],
    ])
    expect(
      (await live.openAlerts(everything(), { offset: 2, limit: 10 })).map((row) => row.id),
    ).toEqual(['al-1'])
    expect(await live.counts(everything(ALICE))).toEqual({
      running: 0,
      waiting: 0,
      interrupted: 0,
      openAlerts: 0,
    })
  })

  // --- the scope picker ---------------------------------------------------------------------------

  test('scope picker: units by capability with the newest unit and frozen name, revisions, the viewer', async () => {
    const db = harness.db
    await seedUnit(db, {
      unitId: 'w-a',
      startedAt: T0 + HOUR,
      subjectRevision: 1,
      viewers: ['alice'],
    })
    await seedUnit(db, { unitId: 'w-b', startedAt: T0 + 3 * HOUR, subjectRevision: 2 })
    await seedUnit(db, { unitId: 'w-old', startedAt: T0 - DAY, subjectRevision: 1 })
    const group = { type: 'workgroup', subjectId: 'g-1' } as const
    await seedUnit(db, {
      unitId: 'g-a',
      startedAt: T0 + HOUR,
      ...group,
      subjectNameFrozen: 'Team Old',
    })
    await seedUnit(db, {
      unitId: 'g-b',
      startedAt: T0 + 4 * HOUR,
      ...group,
      subjectNameFrozen: 'Team New',
    })
    await seedUnit(db, { unitId: 'g-c', startedAt: T0 + 5 * HOUR, ...group, subjectNameFrozen: '' })
    await seedUnit(db, {
      unitId: 'case-1',
      startedAt: T0 + 2 * HOUR,
      type: 'digital-employee',
      subjectId: 'emp-1',
    })
    await seedUnit(db, { unitId: 'skip', startedAt: T0 + 2 * HOUR, rowState: 'non-unit' })
    const { scopes } = createProjectedListQueries(db)

    const counted = await scopes.capabilities(everything(), WEEK)
    const brief = counted
      .map((row) => [row.type, row.capability, row.units, row.newest.unitId, row.newestFrozenName])
      .sort()
    expect(brief).toEqual(
      [
        ['digital-employee', 'emp-1', 1, 'case-1', null],
        ['workflow', 'wf-1', 2, 'w-b', null],
        ['workgroup', 'g-1', 3, 'g-c', 'Team New'],
      ].sort(),
    )
    const own = await scopes.capabilities(everything(ALICE), WEEK)
    expect(own.map((row) => [row.capability, row.units])).toEqual([['wf-1', 1]])

    const wf: ListScope = { ...everything(), types: ['workflow'], capability: 'wf-1' }
    expect(await scopes.revisions(wf, WEEK)).toEqual([
      { revision: 2, units: 1 },
      { revision: 1, units: 1 },
    ])
    const recent = await scopes.newest(wf, { kind: 'window', window: WEEK }, 50)
    expect(recent.map((row) => [row.unitId, row.status])).toEqual([
      ['w-b', 'succeeded'],
      ['w-a', 'succeeded'],
    ])
  })

  // --- actual spend -------------------------------------------------------------------------------

  async function seedSpendWorld(db: PersistenceDb) {
    await seedUnit(db, { unitId: 'T1', startedAt: T0 + HOUR, viewers: ['alice'] })
    await seedUnit(db, {
      unitId: 'T2',
      startedAt: T0 - 3 * DAY,
      type: 'workgroup',
      subjectId: 'g-1',
      subjectNameFrozen: 'Team',
      ownerUserId: 'bob',
      viewers: ['bob'],
    })
    const c1 = await seedUnit(db, {
      unitId: 'C1',
      startedAt: T0 + HOUR,
      type: 'digital-employee',
      subjectId: 'emp-1',
      viewers: ['alice'],
    })
    // C1's internal host task, and a retired kind's task: both belong to no unit of their own.
    await seedUnit(db, { unitId: 'H1', startedAt: T0 + HOUR, rowState: 'non-unit' })
    await seedUnit(db, {
      unitId: 'N1',
      startedAt: T0 + HOUR,
      rowState: 'non-unit',
      viewers: ['alice'],
    })
    await seedUnit(db, { unitId: 'X1', startedAt: T0, rowState: 'tombstone' })
    await seedFact(db, c1, 'host-ref', 'H1', { kRef: 'H1', kStatus: 'present' })
    await seedCall(db, {
      id: 'k1',
      taskId: 'T1',
      startedAt: T0 + 2 * HOUR,
      input: 10,
      output: 5,
      costNano: 100,
      models: [
        { model: 'sonnet', input: 6, output: 3, costNano: 60 },
        { model: 'haiku', input: 4, output: 2, costNano: 40 },
      ],
    })
    await seedCall(db, {
      id: 'k2',
      taskId: 'T1',
      startedAt: T0 + DAY + HOUR,
      input: 1,
      costNano: 10,
    })
    await seedCall(db, {
      id: 'k3',
      taskId: 'T2',
      startedAt: T0 + 3 * HOUR,
      input: 20,
      costNano: 200,
      agentId: null,
      agentName: 'helper',
    })
    await seedCall(db, { id: 'k4', taskId: 'H1', startedAt: T0 + 4 * HOUR, input: 3, costNano: 30 })
    await seedCall(db, {
      id: 'k5',
      taskId: 'N1',
      startedAt: T0 + 5 * HOUR,
      input: 4,
      costNano: 40,
      purpose: 'system',
      systemKind: 'memory-extract',
    })
    await seedCall(db, { id: 'k6', taskId: 'X1', startedAt: T0 + 6 * HOUR, input: 5, costNano: 50 })
    await seedCall(db, {
      id: 'k7',
      taskId: null,
      startedAt: T0 + 7 * HOUR,
      input: 6,
      costNano: 60,
      ownerUserId: 'alice',
    })
    await seedCall(db, {
      id: 'k8',
      taskId: null,
      startedAt: T0 + 8 * HOUR,
      input: 7,
      costNano: 70,
      ownerUserId: 'bob',
    })
    await seedCall(db, {
      id: 'k9',
      taskId: 'T1',
      startedAt: T0 - HOUR,
      input: 1000,
      costNano: 1000,
    })
  }

  const spendQuery = (over: Partial<ActualSpendQuery>): ActualSpendQuery => ({
    window: WEEK,
    earlierThan: WEEK.from,
    storeBucket: { offsetMinutes: 0, bucketMs: DAY },
    viewer: ADMIN,
    types: ALL_TYPES,
    capability: null,
    attribute: null,
    everything: true,
    agentKey: null,
    systemKind: null,
    model: null,
    seenCapability: null,
    missingLimit: 500,
    ...over,
  })

  const bucketsOf = (
    result: Awaited<ReturnType<ReturnType<typeof createProjectedListQueries>['actual']['spend']>>,
  ) => {
    const out = new Map<number, { calls: number; cost: number; input: number }>()
    for (const row of result.buckets) {
      const entry = out.get(row.start) ?? { calls: 0, cost: 0, input: 0 }
      entry.calls += row.spend.calls
      entry.cost += row.spend.costNano
      entry.input += row.spend.tokens.input
      out.set(row.start, entry)
    }
    return Object.fromEntries([...out].sort((a, b) => a[0] - b[0]))
  }

  test('actual spend: every call of the window placed through the projection, with the earlier and the detached parts', async () => {
    const db = harness.db
    await seedSpendWorld(db)
    const { actual } = createProjectedListQueries(db)

    const all = await actual.spend(spendQuery({}))
    expect(all.missingTaskIds).toEqual([])
    expect(bucketsOf(all)).toEqual({
      [T0]: {
        calls: 7,
        cost: 100 + 200 + 30 + 40 + 50 + 60 + 70,
        input: 10 + 20 + 3 + 4 + 5 + 6 + 7,
      },
      [T0 + DAY]: { calls: 1, cost: 10, input: 1 },
    })
    // T2 started three days before the window.
    expect(all.earlier).toEqual({ units: 1, tokens: 20, costNano: 200 })
    // The retired kind's task and the deleted one.
    expect(all.detached).toEqual({ calls: 2, tokens: 9, costNano: 90 })

    // Alice: her units (the case through its host task too), the non-unit task she may see, her
    // own call of no task; never a tombstone's call.
    const alice = await actual.spend(spendQuery({ viewer: ALICE }))
    expect(bucketsOf(alice)).toEqual({
      [T0]: { calls: 4, cost: 100 + 30 + 40 + 60, input: 10 + 3 + 4 + 6 },
      [T0 + DAY]: { calls: 1, cost: 10, input: 1 },
    })
    expect(alice.detached).toEqual({ calls: 1, tokens: 4, costNano: 40 })
    expect(alice.earlier).toEqual({ units: 0, tokens: 0, costNano: 0 })

    // A type: its units only; neither detached calls nor calls of no task.
    const workflows = await actual.spend(spendQuery({ types: ['workflow'], everything: false }))
    expect(bucketsOf(workflows)).toEqual({
      [T0]: { calls: 1, cost: 100, input: 10 },
      [T0 + DAY]: { calls: 1, cost: 10, input: 1 },
    })
    const employee = await actual.spend(
      spendQuery({
        types: ['digital-employee'],
        capability: 'emp-1',
        everything: false,
        seenCapability: { type: 'digital-employee', capability: 'emp-1' },
      }),
    )
    expect(bucketsOf(employee)).toEqual({ [T0]: { calls: 1, cost: 30, input: 3 } })
    expect(employee.seen).toEqual({ units: 1, newestFrozenName: null })
    const group = await actual.spend(
      spendQuery({
        types: ['workgroup'],
        capability: 'g-1',
        everything: false,
        seenCapability: { type: 'workgroup', capability: 'g-1' },
      }),
    )
    expect(group.seen).toEqual({ units: 1, newestFrozenName: 'Team' })
    expect(group.earlier).toEqual({ units: 1, tokens: 20, costNano: 200 })
    // A run attribute narrows by the unit.
    const bobs = await actual.spend(
      spendQuery({ attribute: { kind: 'owner', key: 'bob' }, everything: false }),
    )
    expect(bucketsOf(bobs)).toEqual({ [T0]: { calls: 1, cost: 200, input: 20 } })
  })

  test('actual spend: the ledger’s filters, local buckets, and the tasks it cannot place yet', async () => {
    const db = harness.db
    await seedSpendWorld(db)
    const { actual } = createProjectedListQueries(db)

    const sonnet = await actual.spend(
      spendQuery({ model: { runtimeKey: 'rt-1', model: 'sonnet' } }),
    )
    expect(bucketsOf(sonnet)).toEqual({ [T0]: { calls: 1, cost: 60, input: 6 } })
    // `''`: the calls without a model row, each with its own totals.
    const unattributed = await actual.spend(
      spendQuery({
        model: { runtimeKey: 'rt-1', model: '' },
        types: ['workflow'],
        everything: false,
      }),
    )
    expect(bucketsOf(unattributed)).toEqual({ [T0 + DAY]: { calls: 1, cost: 10, input: 1 } })
    const helper = await actual.spend(spendQuery({ agentKey: '~helper' }))
    expect(bucketsOf(helper)).toEqual({ [T0]: { calls: 1, cost: 200, input: 20 } })
    const memory = await actual.spend(spendQuery({ systemKind: 'memory-extract' }))
    expect(bucketsOf(memory)).toEqual({ [T0]: { calls: 1, cost: 40, input: 4 } })
    expect(memory.detached).toEqual({ calls: 1, tokens: 4, costNano: 40 })

    // Eight hours east of UTC: local days start at 16:00 UTC the day before.
    const local = await actual.spend(
      spendQuery({
        storeBucket: { offsetMinutes: 8 * 60, bucketMs: DAY },
        types: ['workflow'],
        everything: false,
      }),
    )
    expect(Object.keys(bucketsOf(local)).map(Number)).toEqual([T0 - 8 * HOUR, T0 + DAY - 8 * HOUR])

    // A task with no row, and one still waiting for its first projection.
    await seedUnit(db, { unitId: 'P1', startedAt: T0, rowState: 'placeholder' })
    await seedCall(db, { id: 'k10', taskId: 'P1', startedAt: T0 + 9 * HOUR })
    await seedCall(db, { id: 'k11', taskId: 'M1', startedAt: T0 + 10 * HOUR })
    const missing = await actual.spend(spendQuery({}))
    expect(missing.missingTaskIds).toEqual(['M1', 'P1'])
    expect((await actual.spend(spendQuery({ missingLimit: 1 }))).missingTaskIds).toEqual(['M1'])
  })

  // Takeover review (2026-12-02), C-F1 / E-F1: a task whose statistics were given up before it was
  // ever projected stays a placeholder for good. Counted as "not placed yet", its calls refused
  // every actual-spend read of every window they fall in (409) and failed every custom-period job
  // — permanently, because asking for the unit again only fails again. What it spent was spent:
  // its calls are part of the total, in the part no unit holds.
  test('actual spend: a task given up before it was ever projected is counted as detached, not waited for', async () => {
    const db = harness.db
    await seedSpendWorld(db)
    const t = tablesOf(db)
    for (const unitId of ['F1', 'P1'])
      await seedUnit(db, { unitId, startedAt: T0, rowState: 'placeholder' })
    await db
      .update(t.observationUnits)
      .set({ failures: 5, failureState: 'failed', failedAt: NOW })
      .where(eq(t.observationUnits.unitId, 'F1'))
    await seedCall(db, {
      id: 'k12',
      taskId: 'F1',
      startedAt: T0 + 9 * HOUR,
      input: 8,
      costNano: 80,
    })
    const { actual } = createProjectedListQueries(db)

    const all = await actual.spend(spendQuery({}))
    expect(all.missingTaskIds).toEqual([])
    // The two detached calls of the seeded world (4 + 5 tokens), and this one.
    expect(all.detached).toEqual({ calls: 3, tokens: 9 + 8, costNano: 90 + 80 })
    expect(bucketsOf(all)[T0]).toEqual({
      calls: 8,
      cost: 100 + 200 + 30 + 40 + 50 + 60 + 70 + 80,
      input: 10 + 20 + 3 + 4 + 5 + 6 + 7 + 8,
    })
    // An account that reads only its own tasks sees none of it: the row has no viewers.
    const alice = await actual.spend(spendQuery({ viewer: ALICE }))
    expect(alice.detached).toEqual({ calls: 1, tokens: 4, costNano: 40 })

    // One that is still being tried is still waited for.
    await seedCall(db, { id: 'k13', taskId: 'P1', startedAt: T0 + 9 * HOUR, input: 1 })
    expect((await actual.spend(spendQuery({}))).missingTaskIds).toEqual(['P1'])
  })

  // --- definitions --------------------------------------------------------------------------------

  test('definitions saved with projected units, by key', async () => {
    const db = harness.db
    const t = tablesOf(db)
    await insertOne(db, t.observationDefinitions, {
      subjectKind: 'workflow',
      subjectId: 'wf-1',
      revision: 2,
      catalogJson: JSON.stringify({ definition: { nodes: [{ id: 'n1', title: 'Write' }] } }),
      updatedAt: NOW,
    })
    const { definitions } = createProjectedListQueries(db)
    const found = await definitions([
      { subjectKind: 'workflow', subjectId: 'wf-1', revision: 2 },
      { subjectKind: 'workflow', subjectId: 'wf-1', revision: 3 },
      { subjectKind: 'workflow', subjectId: 'wf-1', revision: 2 },
    ])
    expect(found).toEqual([
      {
        subjectKind: 'workflow',
        subjectId: 'wf-1',
        revision: 2,
        catalog: { definition: { nodes: [{ id: 'n1', title: 'Write' }] } },
      },
    ])
    expect(await definitions([])).toEqual([])
  })
})
