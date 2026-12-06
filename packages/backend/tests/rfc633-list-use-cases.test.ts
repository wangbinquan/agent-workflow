// RFC-633 §6, §8.5–§8.9 (design/RFC-633-observability-complete-live-statistics/design.md) — the
// list use cases over the projection, with their ports faked. This file locks what the lists
// decide themselves, apart from SQL:
//   - coverage (§6): a window the backfill has not reached, or one before the retention period,
//     is answered `observation-not-covered` (409, the coverage in the details); a window is cut at
//     the retention floor; the three unit-list statuses that ignore the window and "right now"
//     never fail on it and still echo the coverage;
//   - the 422s each list keeps (a part of each run has no unit list and no "right now"; actual
//     spend has no stage, cause or platform calls);
//   - the rows: the time split of a unit that has not ended is computed now, an ended one's is
//     the projected one; per-person detail only for a viewer who may read every task; capability
//     names live for workflows and employees, frozen otherwise; archived units marked;
//   - the call table's "only" stage holds its wrapper's stages; causes are grouped; executions
//     numbered from the node-run records;
//   - "right now": rounds that opened at the same moment are ordered by `localeCompare`, the
//     page cut where the adapter says; the handler rule of a workgroup delivery;
//   - the scope picker's order and names; actual spend's unplaced tasks are asked for and the
//     window is not covered until they are;
//   - the stage catalogues of a page (definitions, frozen agent names, rosters, manifests).
import { describe, expect, test } from 'bun:test'
import {
  OBSERVATION_NOT_COVERED_CODE,
  ObservationActualQuerySchema,
  ObservationCallsQuerySchema,
  ObservationLiveQuerySchema,
  ObservationScopesQuerySchema,
  ObservationUnitsQuerySchema,
  type ObservationCapabilityRef,
  type ObservationCoverage,
} from '@agent-workflow/shared'
import type { CallModelRow, CallRow } from '@/modules/run-observability/application/ports/callStore'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import { createProjectedActual } from '@/modules/run-observability/application/statistics/lists/actual'
import {
  causeGroupOf,
  causesOfGroup,
  createProjectedCalls,
} from '@/modules/run-observability/application/statistics/lists/callTable'
import { offsetOf } from '@/modules/run-observability/application/statistics/lists/listCommon'
import {
  createProjectedLive,
  createDeliveryHandlers,
} from '@/modules/run-observability/application/statistics/lists/live'
import type {
  ActualQueries,
  ActualSpendQuery,
  ActualSpendResult,
  CallTableQueries,
  CallTableQuery,
  ListAlertRow,
  ListCallRow,
  ListGateRow,
  ListOpenRound,
  ListPhase,
  ListScope,
  ListSeen,
  ListUnitRef,
  ListUnitRow,
  ListWaitRow,
  LiveQueries,
  ScopeListQueries,
  UnitListQueries,
  UnitListQuery,
} from '@/modules/run-observability/application/statistics/lists/ports'
import {
  byUnits,
  createProjectedScopes,
} from '@/modules/run-observability/application/statistics/lists/scopes'
import {
  catalogueOf,
  createStageCatalogues,
  type StageCatalogues,
} from '@/modules/run-observability/application/statistics/lists/stageCatalogues'
import {
  createProjectedUnits,
  rowExtrasOf,
  unitTimeOf,
} from '@/modules/run-observability/application/statistics/lists/unitList'
import type { ProcessStage } from '@/modules/run-observability/domain/process/model'
import type {
  ProcessAttemptRow,
  ProcessEmployeeCaseRow,
  ProcessEmployeeManifest,
  ProcessTaskUnitRow,
  ProcessViewer,
  ProcessWorkgroupAssignmentRow,
  ProcessWorkgroupRosterRow,
} from '@/platform/contracts/processFacts'
import { caseRow, person, taskUnit } from './helpers/processMetricsFakes'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
/** Monday 2026-11-02 00:00 UTC. */
const T0 = Date.UTC(2026, 10, 2)
const NOW = T0 + 10 * DAY
const RETENTION_MS = 366 * DAY

const admin = person('u-admin', 'admin')
const member = person('alice', 'user')
const nobody = person('guest', 'user', [])

const coverageOf = (over: Partial<ObservationCoverage> = {}): ObservationCoverage => ({
  coveredFrom: NOW - RETENTION_MS,
  complete: true,
  backfill: { done: RETENTION_MS, total: RETENTION_MS },
  lagMs: null,
  failedUnits: 0,
  unfinishedProjected: true,
  version: 7,
  ...over,
})

/** The coverage source, recording the scope keys it was asked for. */
function coverageSource(value: ObservationCoverage = coverageOf()) {
  const keys: string[] = []
  return {
    keys,
    coverage: async (_now: number, scopeKey: string) => {
      keys.push(scopeKey)
      return value
    },
  }
}

async function rejection(promise: Promise<unknown>): Promise<{
  readonly name: string
  readonly code: string
  readonly category: string
  readonly details: unknown
}> {
  try {
    await promise
  } catch (error) {
    const domain = error as { name: string; code: string; category: string; details: unknown }
    return {
      name: domain.name,
      code: domain.code,
      category: domain.category,
      details: domain.details,
    }
  }
  throw new Error('expected a rejection')
}

// --- fake sources -----------------------------------------------------------------------------------

interface SourceSeed {
  readonly workflowNames?: Readonly<Record<string, string>>
  readonly cases?: readonly ProcessEmployeeCaseRow[]
  readonly manifests?: Readonly<Record<string, ProcessEmployeeManifest>>
  readonly attempts?: readonly ProcessAttemptRow[]
  readonly rosters?: readonly ProcessWorkgroupRosterRow[]
  readonly assignments?: readonly ProcessWorkgroupAssignmentRow[]
  readonly taskUnits?: readonly ProcessTaskUnitRow[]
  readonly platformKinds?: readonly { readonly key: string | null; readonly calls: number }[]
}

function sourcesOf(seed: SourceSeed = {}): ProcessSources {
  const inIds = <T>(
    rows: readonly T[] | undefined,
    ids: readonly string[],
    id: (row: T) => string,
  ) => (rows ?? []).filter((row) => ids.includes(id(row)))
  return {
    identities: {
      identities: async (ids: readonly string[]) =>
        ids.map((id) => ({ id, username: id, displayName: id.toUpperCase() })),
    },
    workflowNames: {
      names: async (ids: readonly string[]) =>
        new Map(
          ids.flatMap((id) =>
            seed.workflowNames?.[id] === undefined ? [] : [[id, seed.workflowNames[id]!] as const],
          ),
        ),
    },
    employees: {
      casesByIds: async (ids: readonly string[]) => inIds(seed.cases, ids, (row) => row.caseId),
      manifest: async (typeId: string, revision: number) =>
        seed.manifests?.[`${typeId}@${revision}`] ?? null,
      cases: async (_viewer: ProcessViewer, query: { readonly employeeId?: string }) =>
        (seed.cases ?? []).filter(
          (row) => query.employeeId === undefined || row.employeeId === query.employeeId,
        ),
    },
    tasks: {
      attempts: async (ids: readonly string[]) => inIds(seed.attempts, ids, (row) => row.taskId),
      units: async () => [...(seed.taskUnits ?? [])],
    },
    workgroups: {
      rosters: async (ids: readonly string[]) => inIds(seed.rosters, ids, (row) => row.taskId),
      assignments: async (ids: readonly string[]) =>
        inIds(seed.assignments, ids, (row) => row.taskId),
    },
    calls: {
      aggregate: async () => (seed.platformKinds ?? []).map((row) => ({ ...row, label: null })),
    },
  } as unknown as ProcessSources
}

/** A loader whose `capabilityRef` names the capability by the first name seen; null when none was. */
function fakeLoader(found: ObservationCapabilityRef | 'by-seen' = 'by-seen') {
  const asked: { type: string; id: string; seenNames: readonly (string | null)[] }[] = []
  return {
    asked,
    loader: {
      async capabilityRef(
        _viewer: ProcessViewer,
        type: 'workflow' | 'workgroup' | 'agent' | 'digital-employee',
        id: string,
        seenNames: readonly (string | null)[],
      ): Promise<ObservationCapabilityRef | null> {
        asked.push({ type, id, seenNames })
        if (found !== 'by-seen') return found
        return seenNames.length === 0
          ? null
          : { type, id, name: seenNames[0] ?? null, deleted: false }
      },
    },
  }
}

const NO_CATALOGUE: StageCatalogues = { of: async () => catalogueOf(new Map()) }

const stage = (key: string, label: string, parentKey: string | null = null): ProcessStage => ({
  key,
  label,
  kind: 'agent-single',
  parentKey,
  order: 0,
  removed: false,
})

/** A catalogue of fixed stages by `type:capability`, recording the units it was built from. */
function fixedCatalogues(stages: Record<string, readonly ProcessStage[]>) {
  const built: (readonly string[])[] = []
  const catalogues: StageCatalogues = {
    async of(units) {
      built.push(units.map((unit) => unit.unitId))
      return catalogueOf(new Map(Object.entries(stages)))
    },
  }
  return { built, catalogues }
}

const unitRef = (over: Partial<ListUnitRef> & { unitId: string }): ListUnitRef => ({
  unitKind: 'task',
  type: 'workflow',
  capability: 'wf-1',
  subjectId: 'wf-1',
  subjectRevision: 1,
  subjectNameFrozen: null,
  name: `unit ${over.unitId}`,
  status: 'succeeded',
  startedAt: T0 + HOUR,
  ownerUserId: 'alice',
  archived: false,
  ...over,
})

const listRow = (over: Partial<ListUnitRow> & { unitId: string }): ListUnitRow => ({
  ...unitRef(over),
  origin: 'manual',
  outcome: 'done',
  endedAt: T0 + 2 * HOUR,
  waiting: false,
  leadMs: HOUR,
  autoMs: 40 * MIN,
  otherMs: 20 * MIN,
  autoRecordMs: 40 * MIN,
  calls: 2,
  incompleteCalls: 0,
  unpricedCalls: 0,
  tokenClasses: { input: 10, cacheRead: 1, cacheWrite: 2, output: 3 },
  costNano: 50,
  autoRetries: 0,
  manualRetries: 0,
  interventions: 0,
  firstPass: true,
  typeJson: null,
  archived: false,
  ...over,
})

const seenOf = (units: readonly ListUnitRef[], name: string | null = null): ListSeen => ({
  units: units.length,
  newest: units[0] ?? null,
  newestNamed:
    name === null || units[0] === undefined
      ? null
      : { name, startedAt: units[0].startedAt, unitId: units[0].unitId },
})

/** The phase the lists ask for when a capability has no unit where they read (`EVER_PHASE`). */
const EVER: ListPhase = { kind: 'window', window: { from: 0, to: Number.MAX_SAFE_INTEGER } }
const ever = (phase: ListPhase): boolean =>
  phase.kind === 'window' && phase.window.to === Number.MAX_SAFE_INTEGER

// --- the unit list ----------------------------------------------------------------------------------

function fakeUnitQueries(input: {
  readonly rows: readonly ListUnitRow[]
  readonly gates?: readonly ListGateRow[]
  readonly waits?: readonly ListWaitRow[]
  /** What the units of a phase are; one answer for every phase, or one by phase. */
  readonly seen?: ListSeen | ((phase: ListPhase) => ListSeen)
}) {
  const pages: UnitListQuery[] = []
  const seen: [ListScope, ListPhase][] = []
  const variants: string[] = []
  const queries: UnitListQueries = {
    async seen(scope, phase) {
      seen.push([scope, phase])
      if (typeof input.seen === 'function') return input.seen(phase)
      return input.seen ?? seenOf(input.rows)
    },
    async newest() {
      return input.rows
    },
    async page(query) {
      pages.push(query)
      return {
        total: input.rows.length,
        rows: input.rows.slice(query.offset, query.offset + query.limit),
      }
    },
    async gates(ids, variant) {
      variants.push(variant)
      return (input.gates ?? []).filter((row) => ids.includes(row.unitId))
    },
    async waits(ids) {
      return (input.waits ?? []).filter((row) => ids.includes(row.unitId))
    },
  }
  return { queries, pages, seen, variants }
}

const unitsQuery = (over: Record<string, unknown> = {}) =>
  ObservationUnitsQuerySchema.parse({ from: T0, to: T0 + 7 * DAY, ...over })

describe('RFC-633 the unit list over the projection', () => {
  const unitsOf = (input: {
    readonly queries: UnitListQueries
    readonly coverage?: ObservationCoverage
    readonly sources?: ProcessSources
    readonly catalogues?: StageCatalogues
    readonly loader?: ReturnType<typeof fakeLoader>['loader']
  }) =>
    createProjectedUnits({
      sources: input.sources ?? sourcesOf(),
      loader: input.loader ?? fakeLoader().loader,
      queries: input.queries,
      catalogues: input.catalogues ?? NO_CATALOGUE,
      coverage: coverageSource(input.coverage).coverage,
      clock: () => NOW,
    })

  test('a part of each run has no unit list (422)', async () => {
    const units = unitsOf({ queries: fakeUnitQueries({ rows: [] }).queries })
    const error = await rejection(units(admin, unitsQuery({ onlyKind: 'agent', only: 'a1' })))
    expect(error).toMatchObject({
      name: 'ValidationError',
      code: 'observation-unsupported',
      category: 'validation',
    })
  })

  test('a window the backfill has not reached, or before the retention period, is not covered; a window is cut at the floor', async () => {
    const fake = fakeUnitQueries({ rows: [] })
    const late = coverageOf({ coveredFrom: T0 + DAY, complete: false })
    const notCovered = await rejection(
      unitsOf({ queries: fake.queries, coverage: late })(admin, unitsQuery()),
    )
    expect(notCovered).toEqual({
      name: 'ConflictError',
      code: OBSERVATION_NOT_COVERED_CODE,
      category: 'conflict',
      details: { reason: 'backfill', coverage: late },
    })
    const retention = await rejection(
      unitsOf({ queries: fake.queries })(
        admin,
        unitsQuery({ from: NOW - 400 * DAY, to: NOW - 380 * DAY }),
      ),
    )
    expect(retention).toMatchObject({
      code: OBSERVATION_NOT_COVERED_CODE,
      details: { reason: 'retention' },
    })
    expect(fake.pages).toEqual([])

    // Starting before the floor: read from the floor, echoed as asked.
    const cut = await unitsOf({ queries: fake.queries })(
      admin,
      unitsQuery({ from: NOW - 370 * DAY, to: NOW - 300 * DAY }),
    )
    expect(fake.pages[0]!.phase).toEqual({
      kind: 'window',
      window: { from: NOW - RETENTION_MS, to: NOW - 300 * DAY },
    })
    expect({ from: cut!.from, to: cut!.to }).toEqual({ from: NOW - 370 * DAY, to: NOW - 300 * DAY })
  })

  test('running, waiting and interrupted ignore the window: never not covered, the coverage echoed', async () => {
    const nothingYet = coverageOf({ coveredFrom: null, complete: false })
    for (const [status, phase] of [
      ['running', { kind: 'open', waiting: false }],
      ['waiting', { kind: 'open', waiting: true }],
      ['interrupted', { kind: 'interrupted' }],
    ] as const) {
      const fake = fakeUnitQueries({ rows: [] })
      const page = await unitsOf({ queries: fake.queries, coverage: nothingYet })(
        admin,
        unitsQuery({ status }),
      )
      expect(fake.pages[0]!.phase).toEqual(phase)
      expect(page!.coverage).toEqual(nothingYet)
    }
    const fake = fakeUnitQueries({ rows: [] })
    await unitsOf({ queries: fake.queries })(admin, unitsQuery({ status: 'failed' }))
    expect(fake.pages[0]!.phase).toEqual({
      kind: 'window',
      window: { from: T0, to: T0 + 7 * DAY },
      status: 'failed',
    })
  })

  // Takeover review (2026-12-02), C-F5: these three lists read the units that have not ended —
  // the very units "当前" reads — but only "当前" waited for them to be projected after an upgrade.
  // The lists answered at once with the few units projected so far, as if that were all of them.
  test('running, waiting and interrupted are refused until every unit that has not ended is projected; the other statuses are not', async () => {
    const pending = coverageOf({ unfinishedProjected: false })
    for (const status of ['running', 'waiting', 'interrupted'] as const) {
      const fake = fakeUnitQueries({ rows: [] })
      expect(
        await rejection(
          unitsOf({ queries: fake.queries, coverage: pending })(admin, unitsQuery({ status })),
        ),
      ).toEqual({
        name: 'ConflictError',
        code: OBSERVATION_NOT_COVERED_CODE,
        category: 'conflict',
        details: { reason: 'unfinished', coverage: pending },
      })
      expect(fake.pages).toEqual([])
    }
    // A window is covered or not by the backfill alone.
    const fake = fakeUnitQueries({ rows: [] })
    const page = await unitsOf({ queries: fake.queries, coverage: pending })(
      admin,
      unitsQuery({ status: 'failed' }),
    )
    expect(page!.coverage).toEqual(pending)
    // An account that may read nothing gets its empty list, not a refusal.
    const empty = await unitsOf({ queries: fake.queries, coverage: pending })(
      nobody,
      unitsQuery({ status: 'running' }),
    )
    expect(empty!.total).toBe(0)
  })

  test('the request reaches the adapter: scope, viewer, folded search, sort and page', async () => {
    const fake = fakeUnitQueries({ rows: [] })
    const coverage = coverageSource()
    await createProjectedUnits({
      sources: sourcesOf(),
      loader: fakeLoader().loader,
      queries: fake.queries,
      catalogues: NO_CATALOGUE,
      coverage: coverage.coverage,
      clock: () => NOW,
    })(
      member,
      unitsQuery({
        type: 'workgroup',
        onlyKind: 'origin',
        only: 'scheduled',
        q: 'Fix LOGIN',
        sort: 'cost',
        direction: 'asc',
        page: 3,
      }),
    )
    expect(coverage.keys).toEqual(['type:workgroup'])
    expect(fake.pages[0]).toEqual({
      scope: {
        types: ['workgroup'],
        capability: null,
        attribute: { kind: 'origin', key: 'scheduled' },
        viewer: { userId: 'alice', canReadAll: false },
      },
      phase: { kind: 'window', window: { from: T0, to: T0 + 7 * DAY } },
      search: 'fix login',
      sort: 'cost',
      direction: 'asc',
      offset: 50,
      limit: 25,
      asOf: NOW,
    })
  })

  test('rows: an ended unit’s time as projected, one that has not ended split up to now; people, names, archived', async () => {
    const ended = listRow({
      unitId: 'u-ended',
      leadMs: HOUR,
      autoMs: 40 * MIN,
      otherMs: 5 * MIN,
      archived: true,
      ownerUserId: 'bob',
    })
    const open = listRow({
      unitId: 'u-open',
      status: 'active',
      startedAt: NOW - 2 * HOUR,
      endedAt: null,
      leadMs: null,
      autoMs: null,
      otherMs: null,
      autoRecordMs: 30 * MIN,
      incompleteCalls: 1,
      unpricedCalls: 2,
    })
    const group = listRow({
      unitId: 'u-group',
      type: 'workgroup',
      capability: 'g-1',
      subjectId: 'g-1',
      subjectNameFrozen: 'Team',
      typeJson: {
        rounds: 4,
        assignments: 9,
        completionRejections: 1,
        capped: true,
        mode: 'leader_worker',
      },
    })
    const gone = listRow({ unitId: 'u-gone', subjectId: 'wf-gone', capability: 'wf-gone' })
    const employee = listRow({
      unitId: 'case-1',
      unitKind: 'case',
      type: 'digital-employee',
      capability: 'emp-1',
      subjectId: 'emp-1',
      typeJson: { rework: [{ key: 'wi-fix', rounds: 2 }, { key: 7 }], typeKey: 'dev@1' },
    })
    const fake = fakeUnitQueries({
      rows: [ended, open, group, gone, employee],
      gates: [
        {
          unitId: 'u-ended',
          kind: 'review',
          stageKey: 'n2',
          instanceKey: 'i',
          ordinal: 1,
          openedAt: T0,
          closedAt: T0 + MIN,
          void: false,
          inherited: false,
        },
        {
          unitId: 'u-ended',
          kind: 'clarify',
          stageKey: 'n2',
          instanceKey: 'j',
          ordinal: 0,
          openedAt: T0,
          closedAt: T0 + MIN,
          void: true,
          inherited: false,
        },
        {
          unitId: 'u-open',
          kind: 'review',
          stageKey: 'n1',
          instanceKey: 'k',
          ordinal: 1,
          openedAt: NOW - HOUR,
          closedAt: null,
          void: false,
          inherited: false,
        },
        {
          unitId: 'u-open',
          kind: 'clarify',
          stageKey: 'n1',
          instanceKey: 'l',
          ordinal: 1,
          openedAt: NOW - 90 * MIN,
          closedAt: NOW - 80 * MIN,
          void: false,
          inherited: true,
        },
      ],
      waits: [
        { unitId: 'u-ended', kind: 'clarify', ms: 5 * MIN },
        { unitId: 'u-ended', kind: 'review', ms: 10 * MIN },
      ],
    })
    const sources = sourcesOf({
      workflowNames: { 'wf-1': 'Release flow' },
      cases: [caseRow({ caseId: 'case-1', employeeId: 'emp-1', employeeName: 'Reviewer' })],
    })
    const { catalogues, built } = fixedCatalogues({
      'digital-employee:emp-1': [stage('wi-fix', 'Fix the code'), stage('wi-other', 'Other')],
    })
    const page = await unitsOf({ queries: fake.queries, sources, catalogues })(admin, unitsQuery())
    const items = new Map(page!.items.map((item) => [item.unitId, item]))

    expect(items.get('u-ended')).toMatchObject({
      taskId: 'u-ended',
      leadMs: HOUR,
      autoMs: 40 * MIN,
      otherMs: 5 * MIN,
      // By gate kind, whatever order the rows came in.
      waits: [
        { kind: 'review', ms: 10 * MIN },
        { kind: 'clarify', ms: 5 * MIN },
      ],
      gateRounds: [{ kind: 'review', rounds: 1 }],
      archived: true,
      ownerUserId: 'bob',
      tokens: 16,
      capability: { type: 'workflow', id: 'wf-1', name: 'Release flow', deleted: false },
    })
    // Two hours in, half an hour of it running; an open review (an hour) and an inherited clarify
    // round (ten minutes) wait.
    expect(items.get('u-open')).toMatchObject({
      leadMs: 2 * HOUR,
      autoMs: 30 * MIN,
      waits: [
        { kind: 'review', ms: HOUR },
        { kind: 'clarify', ms: 10 * MIN },
      ],
      otherMs: 20 * MIN,
      gateRounds: [],
      usageLowerBound: true,
      unpriced: true,
      endedAt: null,
    })
    expect(items.get('u-group')).toMatchObject({
      rounds: 4,
      assignments: 9,
      completionRejections: 1,
      capped: true,
      rework: [],
      capability: { type: 'workgroup', id: 'g-1', name: 'Team', deleted: false },
    })
    expect(items.get('u-gone')!.capability).toEqual({
      type: 'workflow',
      id: 'wf-gone',
      name: null,
      deleted: true,
    })
    expect(items.get('case-1')).toMatchObject({
      taskId: null,
      rework: [{ key: 'wi-fix', rounds: 2 }],
      capability: { type: 'digital-employee', id: 'emp-1', name: 'Reviewer', deleted: false },
    })
    expect(page!.stageLabels).toEqual({ 'wi-fix': 'Fix the code' })
    expect(built).toEqual([['case-1']])
    expect(fake.variants).toEqual(['raw'])
    expect(page!.identities.map((identity) => identity.id).sort()).toEqual(['alice', 'bob'])
    expect(page!.total).toBe(5)

    // A viewer who may not read every task: no owners, no identities, the folded view.
    const own = fakeUnitQueries({ rows: [ended] })
    const mine = await unitsOf({ queries: own.queries, sources })(member, unitsQuery())
    expect(mine!.items[0]!.ownerUserId).toBeNull()
    expect(mine!.identities).toEqual([])
    expect(own.variants).toEqual(['folded'])
  })

  test('the capability echo: seen names, 404 for a capability nothing knows, platform and unreadable answers', async () => {
    const units = [
      unitRef({ unitId: 'g-new', type: 'workgroup', capability: 'g-1', subjectId: 'g-1' }),
    ]
    const fake = fakeUnitQueries({ rows: [], seen: seenOf(units, 'Team New') })
    const loader = fakeLoader()
    const page = await unitsOf({ queries: fake.queries, loader: loader.loader })(
      admin,
      unitsQuery({ type: 'workgroup', capability: 'g-1', onlyKind: 'origin', only: 'manual' }),
    )
    expect(loader.asked).toEqual([{ type: 'workgroup', id: 'g-1', seenNames: ['Team New'] }])
    // Seen before the attribute narrows the units.
    expect(fake.seen[0]![0].attribute).toBeNull()
    expect(page!.scope.capability).toEqual({
      type: 'workgroup',
      id: 'g-1',
      name: 'Team New',
      deleted: false,
    })

    // An employee is named by its current name, through its newest case.
    const cases = [
      unitRef({
        unitId: 'case-9',
        unitKind: 'case',
        type: 'digital-employee',
        capability: 'emp-1',
        subjectId: 'emp-1',
      }),
    ]
    const employeeLoader = fakeLoader()
    await unitsOf({
      queries: fakeUnitQueries({ rows: [], seen: seenOf(cases) }).queries,
      loader: employeeLoader.loader,
      sources: sourcesOf({ cases: [caseRow({ caseId: 'case-9', employeeName: 'Reviewer' })] }),
    })(admin, unitsQuery({ type: 'digital-employee', capability: 'emp-1' }))
    expect(employeeLoader.asked[0]!.seenNames).toEqual(['Reviewer'])

    const missing = await unitsOf({
      queries: fakeUnitQueries({ rows: [], seen: seenOf([]) }).queries,
    })(admin, unitsQuery({ type: 'workflow', capability: 'wf-x' }))
    expect(missing).toBeNull()

    // Takeover review (2026-12-02, implementation gate): a capability whose units all lie outside
    // the window — archived ones count, their tasks are gone — is known by the units it ever had.
    // Its summary answered an empty summary while this list answered "not found" beside it.
    const phases: ListPhase[] = []
    const elsewhere = fakeUnitQueries({
      rows: [],
      seen: (phase) => {
        phases.push(phase)
        return ever(phase) ? seenOf(units, 'Team Old') : seenOf([])
      },
    })
    const known = await unitsOf({ queries: elsewhere.queries })(
      admin,
      unitsQuery({ type: 'workgroup', capability: 'g-1' }),
    )
    expect(known!.scope.capability).toEqual({
      type: 'workgroup',
      id: 'g-1',
      name: 'Team Old',
      deleted: false,
    })
    expect(known!.total).toBe(0)
    expect(phases).toEqual([{ kind: 'window', window: { from: T0, to: T0 + 7 * DAY } }, EVER])

    const platform = await unitsOf({ queries: fakeUnitQueries({ rows: [] }).queries })(
      admin,
      unitsQuery({ type: 'platform', capability: 'commit-push' }),
    )
    expect(platform).toMatchObject({
      items: [],
      total: 0,
      scope: { capability: { type: 'platform', id: 'commit-push', name: null, deleted: false } },
    })
    const unreadable = fakeUnitQueries({ rows: [listRow({ unitId: 'x' })] })
    const empty = await unitsOf({ queries: unreadable.queries })(
      nobody,
      unitsQuery({ type: 'workflow', capability: 'wf-1' }),
    )
    expect(empty).toMatchObject({
      items: [],
      total: 0,
      scope: { capability: { id: 'wf-1', name: null } },
    })
    expect(unreadable.pages).toEqual([])
  })

  test('row helpers: extras of other kinds, and an ended unit without a projected time', () => {
    expect(rowExtrasOf(null)).toEqual({
      rounds: null,
      assignments: null,
      completionRejections: null,
      capped: false,
      rework: [],
    })
    expect(rowExtrasOf([1, 2])).toEqual(rowExtrasOf(null))
    const ended = listRow({
      unitId: 'e',
      leadMs: null,
      startedAt: T0,
      endedAt: T0 + 3 * HOUR,
      autoRecordMs: HOUR,
    })
    expect(unitTimeOf(ended, [], [], NOW)).toEqual({
      leadMs: 3 * HOUR,
      autoMs: HOUR,
      waits: [],
      otherMs: 2 * HOUR,
    })
  })
})

// --- the call table -----------------------------------------------------------------------------------

const callOf = (over: Partial<CallRow> & { id: string }): CallRow => ({
  purpose: 'task',
  taskId: 'U1',
  nodeRunId: null,
  systemKind: null,
  systemLabel: null,
  ownerUserId: null,
  agentId: 'a1',
  agentName: 'planner',
  runtimeId: 'rt-1',
  runtimeName: 'claude-main',
  protocol: 'claude-code',
  startedAt: T0 + 2 * HOUR,
  status: 'done',
  endedAt: T0 + 2 * HOUR + MIN,
  usageState: 'complete',
  input: 1,
  cacheRead: 0,
  cacheWrite: 0,
  output: 1,
  reasoning: 0,
  costNano: 3,
  costState: 'priced',
  ...over,
})

function fakeCallQueries(input: {
  readonly rows: readonly ListCallRow[]
  readonly units?: readonly ListUnitRef[]
  /** The units of a phase, by phase; by default those of `units`, whatever the phase. */
  readonly seen?: (phase: ListPhase) => ListSeen
}) {
  const pages: CallTableQuery[] = []
  const newest: [ListScope, ListPhase, number][] = []
  const queries: CallTableQueries = {
    async seen(_scope, phase) {
      if (input.seen !== undefined) return input.seen(phase)
      return seenOf(input.units ?? [unitRef({ unitId: 'U1' })])
    },
    async newest(scope, phase, limit) {
      newest.push([scope, phase, limit])
      return input.units ?? []
    },
    async page(query) {
      pages.push(query)
      return { total: input.rows.length + 100, rows: input.rows }
    },
  }
  return { queries, pages, newest }
}

const callsQuery = (over: Record<string, unknown> = {}) =>
  ObservationCallsQuerySchema.parse({ from: T0, to: T0 + 7 * DAY, ...over })

describe('RFC-633 the call table over the projection', () => {
  const callsOf = (input: {
    readonly queries: CallTableQueries
    readonly coverage?: ObservationCoverage
    readonly sources?: ProcessSources
    readonly catalogues?: StageCatalogues
  }) =>
    createProjectedCalls({
      sources: input.sources ?? sourcesOf(),
      loader: fakeLoader().loader,
      queries: input.queries,
      catalogues: input.catalogues ?? NO_CATALOGUE,
      coverage: coverageSource(input.coverage).coverage,
      clock: () => NOW,
    })

  test('platform calls: the requested window, the capability as the recorded kind, the agent and model of the part; never not covered', async () => {
    const platformRow: ListCallRow = {
      call: callOf({ id: 'p1', taskId: null, purpose: 'system', systemKind: 'commit-push' }),
      models: [],
      place: null,
    }
    const fake = fakeCallQueries({ rows: [platformRow] })
    const page = await callsOf({
      queries: fake.queries,
      coverage: coverageOf({ coveredFrom: null }),
    })(
      admin,
      callsQuery({
        type: 'platform',
        capability: 'commit-push',
        onlyKind: 'agent',
        only: 'a1',
        page: 2,
      }),
    )
    expect(fake.pages[0]).toEqual({
      units: null,
      platform: {
        window: { from: T0, to: T0 + 7 * DAY },
        viewer: { userId: 'u-admin', canReadAll: true },
        agentKey: 'a1',
        model: null,
        systemKind: 'commit-push',
      },
      offset: 50,
      limit: 50,
    })
    expect(page!.items[0]).toMatchObject({
      id: 'p1',
      unit: null,
      cause: 'system',
      stageKey: null,
      runtimeId: 'rt-1',
    })
    expect(page!.scope.only).toEqual({ kind: 'agent', key: 'a1', label: 'planner' })
    expect(page!.total).toBe(101)
  })

  test('units: not covered windows fail; "everything" holds calls of no task under the part’s conditions', async () => {
    const late = coverageOf({ coveredFrom: T0 + DAY })
    const fake = fakeCallQueries({ rows: [] })
    expect(
      await rejection(callsOf({ queries: fake.queries, coverage: late })(admin, callsQuery())),
    ).toMatchObject({
      code: OBSERVATION_NOT_COVERED_CODE,
      details: { reason: 'backfill' },
    })
    await callsOf({ queries: fake.queries })(
      admin,
      callsQuery({ onlyKind: 'model', only: 'rt-1/sonnet' }),
    )
    expect(fake.pages[0]).toMatchObject({
      units: { part: { kind: 'model', model: { runtimeKey: 'rt-1', model: 'sonnet' } } },
      platform: {
        agentKey: null,
        model: { runtimeKey: 'rt-1', model: 'sonnet' },
        systemKind: null,
      },
    })
    // A cause other than system work holds no calls of no task; its raw causes reach the adapter.
    await callsOf({ queries: fake.queries })(
      admin,
      callsQuery({ onlyKind: 'cause', only: 'other-rerun' }),
    )
    expect(fake.pages[1]).toMatchObject({
      units: { part: { kind: 'cause', causes: ['cascade', 'recovery'] } },
      platform: null,
    })
    await callsOf({ queries: fake.queries })(
      admin,
      callsQuery({ onlyKind: 'cause', only: 'system' }),
    )
    expect(fake.pages[2]!.platform).toMatchObject({ agentKey: null, model: null, systemKind: null })
    // A type holds no calls of no task.
    await callsOf({ queries: fake.queries })(admin, callsQuery({ type: 'workflow' }))
    expect(fake.pages[3]!.platform).toBeNull()
  })

  test('an "only" stage holds what its wrapper holds, named from the capability’s newest units', async () => {
    const newest = [unitRef({ unitId: 'U9' }), unitRef({ unitId: 'U8' })]
    const fake = fakeCallQueries({ rows: [], units: newest })
    const { catalogues, built } = fixedCatalogues({
      'workflow:wf-1': [
        stage('loop', 'Loop'),
        stage('inner', 'Inner', 'loop'),
        stage('deep', 'Deep', 'inner'),
        stage('other', 'Other'),
      ],
    })
    const page = await callsOf({ queries: fake.queries, catalogues })(
      admin,
      callsQuery({ type: 'workflow', capability: 'wf-1', onlyKind: 'stage', only: 'loop' }),
    )
    expect(fake.newest[0]![2]).toBe(50)
    expect(fake.newest[0]![0].attribute).toBeNull()
    expect(built[0]).toEqual(['U9', 'U8'])
    expect(fake.pages[0]!.units!.part).toEqual({
      kind: 'stage',
      stageKeys: ['loop', 'inner', 'deep'],
    })
    expect(page!.scope.only).toEqual({ kind: 'stage', key: 'loop', label: 'Loop' })
  })

  test('rows: the unit, its live name, the stage named from the page’s units, the cause group, the execution', async () => {
    const unit = unitRef({ unitId: 'U1' })
    const placed = (
      id: string,
      stageKey: string | null,
      cause: string | null,
      nodeRunId: string | null,
    ): ListCallRow => ({
      call: callOf({ id, nodeRunId }),
      models: [
        {
          callId: id,
          model: 'sonnet',
          input: 1,
          cacheRead: 0,
          cacheWrite: 0,
          output: 1,
          reasoning: 0,
          costNano: null,
          costState: 'unpriced',
        } satisfies CallModelRow,
      ],
      place: { unit, stageKey, cause },
    })
    const fake = fakeCallQueries({
      rows: [
        placed('c1', 'n1', 'auto-retry', 'nr-1'),
        placed('c2', 'system:other', 'cascade', null),
        placed('c3', 'n9', 'no-such-cause', 'nr-2'),
      ],
    })
    const sources = sourcesOf({
      workflowNames: { 'wf-1': 'Release flow' },
      attempts: [
        { taskId: 'U1', nodeRunId: 'nr-1', nodeId: 'node-a', retryIndex: 1 },
        { taskId: 'U1', nodeRunId: 'nr-2', nodeId: 'node-b', retryIndex: null },
      ],
    })
    const { catalogues, built } = fixedCatalogues({
      'workflow:wf-1': [stage('n1', 'Write the code')],
    })
    const page = await callsOf({ queries: fake.queries, sources, catalogues })(admin, callsQuery())
    expect(built).toEqual([['U1']])
    expect(
      page!.items.map((row) => [
        row.id,
        row.stageKey,
        row.stageLabel,
        row.cause,
        row.nodeId,
        row.attempt,
      ]),
    ).toEqual([
      ['c1', 'n1', 'Write the code', 'auto-retry', 'node-a', 2],
      ['c2', 'system:other', 'system:other', 'other-rerun', null, null],
      ['c3', 'n9', 'n9', null, 'node-b', null],
    ])
    expect(page!.items[0]).toMatchObject({
      unit: { type: 'workflow', id: 'U1', name: 'unit U1' },
      capabilityName: 'Release flow',
      models: [{ model: 'sonnet', costNano: null }],
    })
    // A unit that is not archived says nothing about it.
    expect(page!.items[0]!.unit).not.toHaveProperty('archived')
  })

  // Takeover review (2026-12-02), C-F4: the unit list, the breakdowns and the alerts marked an
  // archived unit; the call table did not, so the page drew its name as a link — into "找不到".
  test('a call of an archived unit says the unit is archived', async () => {
    const archived = unitRef({ unitId: 'U-old', archived: true })
    const fake = fakeCallQueries({
      rows: [
        {
          call: callOf({ id: 'c-old', nodeRunId: null }),
          models: [],
          place: { unit: archived, stageKey: null, cause: 'first' },
        },
      ],
    })
    const page = await callsOf({ queries: fake.queries })(admin, callsQuery())
    expect(page!.items[0]!.unit).toEqual({
      type: 'workflow',
      id: 'U-old',
      name: 'unit U-old',
      archived: true,
    })
  })

  // Takeover review (2026-12-02), C-F6: a page number large enough made the offset exceed what a
  // number holds exactly; the database refused it, and the request answered 500.
  test('a page number no list reaches reads an offset no row is at, and answers an empty page', async () => {
    expect(offsetOf(1, 50)).toBe(0)
    expect(offsetOf(3, 50)).toBe(100)
    expect(offsetOf(0, 50)).toBe(0)
    expect(offsetOf(Number.MAX_SAFE_INTEGER, 50)).toBe(Number.MAX_SAFE_INTEGER)
    const fake = fakeCallQueries({ rows: [] })
    const page = await callsOf({ queries: fake.queries })(
      admin,
      callsQuery({ page: Number.MAX_SAFE_INTEGER }),
    )
    expect(fake.pages[0]).toMatchObject({ offset: Number.MAX_SAFE_INTEGER, limit: 50 })
    expect(page!.items).toEqual([])
  })

  // Takeover review (2026-12-02, implementation gate): as for the unit list.
  test('a capability with no unit in the window is known by the units it ever had; one nothing knows is not found', async () => {
    const old = unitRef({ unitId: 'g-old', type: 'workgroup', capability: 'g-1', subjectId: 'g-1' })
    const elsewhere = fakeCallQueries({
      rows: [],
      seen: (phase) => (ever(phase) ? seenOf([old], 'Team Old') : seenOf([])),
    })
    const page = await callsOf({ queries: elsewhere.queries })(
      admin,
      callsQuery({ type: 'workgroup', capability: 'g-1' }),
    )
    expect(page!.scope.capability).toEqual({
      type: 'workgroup',
      id: 'g-1',
      name: 'Team Old',
      deleted: false,
    })
    expect(page!.items).toEqual([])
    const unknown = fakeCallQueries({ rows: [], seen: () => seenOf([]) })
    expect(
      await callsOf({ queries: unknown.queries })(
        admin,
        callsQuery({ type: 'workgroup', capability: 'g-x' }),
      ),
    ).toBeNull()
  })

  test('cause helpers', () => {
    expect(causesOfGroup('first')).toEqual(['first'])
    expect(causesOfGroup('nothing')).toEqual([])
    expect(causeGroupOf('recovery')).toBe('other-rerun')
    expect(causeGroupOf('constructor')).toBeNull()
    expect(causeGroupOf(null)).toBeNull()
  })
})

// --- right now ------------------------------------------------------------------------------------------

function fakeLiveQueries(input: {
  readonly rounds?: {
    readonly total: number
    readonly before: number
    readonly rows: readonly ListOpenRound[]
  }
  readonly alerts?: readonly ListAlertRow[]
  readonly oldest?: number | null
}) {
  const asked: { variant?: string; page?: unknown; alertsPage?: unknown } = {}
  const queries: LiveQueries = {
    async seen() {
      return seenOf([unitRef({ unitId: 'U1' })])
    },
    async newest() {
      return []
    },
    async counts() {
      return { running: 3, waiting: 2, interrupted: 1, openAlerts: 42 }
    },
    async oldestOpenRound(_scope, variant) {
      asked.variant = variant
      return input.oldest ?? null
    },
    async openRounds(_scope, _variant, page) {
      asked.page = page
      return input.rounds ?? { total: 0, before: 0, rows: [] }
    },
    async openAlerts(_scope, page) {
      asked.alertsPage = page
      return input.alerts ?? []
    },
  }
  return { queries, asked }
}

const liveQuery = (over: Record<string, unknown> = {}) =>
  ObservationLiveQuerySchema.parse({ ...over })

const round = (over: Partial<ListOpenRound> & { instanceKey: string }): ListOpenRound => ({
  unit: unitRef({ unitId: 'U1' }),
  kind: 'review',
  stageKey: 'n1',
  ordinal: 1,
  openedAt: T0,
  ...over,
})

describe('RFC-633 right now over the projection', () => {
  const liveOf = (input: {
    readonly queries: LiveQueries
    readonly coverage?: ObservationCoverage
    readonly sources?: ProcessSources
    readonly catalogues?: StageCatalogues
  }) => {
    const sources = input.sources ?? sourcesOf()
    return createProjectedLive({
      sources,
      loader: fakeLoader().loader,
      queries: input.queries,
      catalogues: input.catalogues ?? NO_CATALOGUE,
      handlers: createDeliveryHandlers(sources),
      coverage: coverageSource(input.coverage).coverage,
      clock: () => NOW,
    })
  }

  test('a part of each run has no "right now" (422); no window, so never not covered', async () => {
    const fake = fakeLiveQueries({})
    expect(
      await rejection(
        liveOf({ queries: fake.queries })(admin, liveQuery({ onlyKind: 'agent', only: 'a1' })),
      ),
    ).toMatchObject({
      code: 'observation-unsupported',
      details: { reason: 'live-part' },
    })
    const nothingYet = coverageOf({ coveredFrom: null, complete: false })
    const live = await liveOf({ queries: fake.queries, coverage: nothingYet })(admin, liveQuery())
    expect(live!.coverage).toEqual(nothingYet)
    expect(live!.counts).toEqual({ running: 3, waiting: 2, interrupted: 1, openAlerts: 42 })
    expect(live!.alerts).toEqual({ items: [], total: 42, page: 1, pageSize: 50 })
  })

  test('design §6: until every unit that has not ended was projected, "right now" is not covered (409)', async () => {
    const fake = fakeLiveQueries({})
    const pending = coverageOf({ unfinishedProjected: false })
    expect(
      await rejection(liveOf({ queries: fake.queries, coverage: pending })(admin, liveQuery())),
    ).toMatchObject({
      code: 'observation-not-covered',
      category: 'conflict',
      // Takeover review F-F8: its own reason — "right now" has no time range the backfill could
      // reach, and the page said "this time range is earlier than the history built so far".
      details: { reason: 'unfinished', coverage: pending },
    })
  })

  test('rounds that opened together are ordered by unit and instance with localeCompare; the page is cut after the earlier rounds', async () => {
    const lower = unitRef({ unitId: 'a2' })
    const upper = unitRef({ unitId: 'B1' })
    const rows = [
      round({ unit: upper, instanceKey: 'x', openedAt: T0 + HOUR }),
      round({ unit: lower, instanceKey: 'y', openedAt: T0 + HOUR }),
      round({ unit: lower, instanceKey: 'w', openedAt: T0 + HOUR }),
    ]
    // Page 2: 49 rounds opened earlier, so the page starts at the second of the tied rounds.
    const fake = fakeLiveQueries({ rounds: { total: 52, before: 49, rows }, oldest: T0 })
    const live = await liveOf({ queries: fake.queries })(admin, liveQuery({ waitingPage: 2 }))
    expect(fake.asked.page).toEqual({ offset: 50, limit: 50 })
    expect(live!.waiting.items.map((row) => [row.unit.id, row.since])).toEqual([
      ['a2', T0 + HOUR],
      ['B1', T0 + HOUR],
    ])
    expect(live!.waiting).toMatchObject({ total: 52, page: 2, pageSize: 50 })
    expect(live!.longestWaitMs).toBe(NOW - T0)

    const first = fakeLiveQueries({ rounds: { total: 3, before: 0, rows } })
    const page1 = await liveOf({ queries: first.queries })(admin, liveQuery())
    expect(page1!.waiting.items.map((row) => `${row.unit.id}/${row.since}`)).toHaveLength(3)
    expect(page1!.waiting.items.map((row) => row.unit.id)).toEqual(['a2', 'a2', 'B1'])
    expect(page1!.longestWaitMs).toBeNull()
  })

  test('the handler: a delivery’s member account, otherwise the owner; nobody for a viewer who may not see people', async () => {
    const group = unitRef({
      unitId: 'G1',
      type: 'workgroup',
      capability: 'g-1',
      subjectId: 'g-1',
      subjectNameFrozen: 'Team',
      ownerUserId: 'owner-1',
    })
    const rows = [
      round({
        unit: group,
        kind: 'delivery',
        stageKey: 'member:h1',
        instanceKey: 'as-1',
        openedAt: T0,
      }),
      round({
        unit: group,
        kind: 'completion',
        stageKey: 'leader',
        instanceKey: 'completion',
        openedAt: T0 + MIN,
      }),
      round({
        unit: group,
        kind: 'delivery',
        stageKey: 'member:h2',
        instanceKey: 'as-2',
        openedAt: T0 + 2 * MIN,
      }),
    ]
    const sources = sourcesOf({
      rosters: [
        {
          taskId: 'G1',
          mode: 'leader_worker',
          leaderMemberId: 'lead',
          members: [
            {
              id: 'h1',
              memberType: 'human',
              displayName: 'Helen',
              agentId: null,
              agentName: null,
              userId: 'u-helen',
              roleNote: null,
            },
            {
              id: 'lead',
              memberType: 'agent',
              displayName: 'Lead',
              agentId: 'ag',
              agentName: 'lead',
              userId: null,
              roleNote: null,
            },
          ],
          maxRounds: null,
          pauseReason: null,
          configRevision: 1,
          planRejections: 0,
        },
      ],
      assignments: [
        {
          taskId: 'G1',
          assignmentId: 'as-1',
          round: 1,
          source: 'leader',
          assigneeMemberId: 'h1',
          status: 'open',
          createdAt: T0,
          updatedAt: T0,
          deliveredAt: null,
          deliveredByUserId: null,
        },
        {
          taskId: 'G1',
          assignmentId: 'as-2',
          round: 1,
          source: 'leader',
          assigneeMemberId: null,
          status: 'open',
          createdAt: T0,
          updatedAt: T0,
          deliveredAt: null,
          deliveredByUserId: null,
        },
      ],
    })
    const { catalogues } = fixedCatalogues({
      'workgroup:g-1': [stage('member:h1', 'Helen'), stage('leader', 'Lead')],
    })
    const fake = fakeLiveQueries({ rounds: { total: 3, before: 0, rows } })
    const live = await liveOf({ queries: fake.queries, sources, catalogues })(admin, liveQuery())
    expect(live!.waiting.items.map((row) => [row.kind, row.stageLabel, row.handlerUserId])).toEqual(
      [
        ['delivery', 'Helen', 'u-helen'],
        ['completion', 'Lead', 'owner-1'],
        ['delivery', 'member:h2', null],
      ],
    )
    expect(live!.waiting.items[0]!.capability).toEqual({
      type: 'workgroup',
      id: 'g-1',
      name: 'Team',
      deleted: false,
    })
    expect(live!.identities.map((identity) => identity.id).sort()).toEqual(['owner-1', 'u-helen'])
    expect(fake.asked.variant).toBe('raw')

    const own = fakeLiveQueries({ rounds: { total: 3, before: 0, rows } })
    const mine = await liveOf({ queries: own.queries, sources })(member, liveQuery())
    expect(mine!.waiting.items.map((row) => row.handlerUserId)).toEqual([null, null, null])
    expect(own.asked.variant).toBe('folded')
  })

  test('alerts: a page of the open alerts, their units named; platform and unreadable answers are empty', async () => {
    const alert: ListAlertRow = {
      id: 'al-1',
      rule: 'stuck',
      severity: 'warning',
      detectedAt: T0,
      resolvedAt: null,
      unit: unitRef({ unitId: 'U1' }),
    }
    const fake = fakeLiveQueries({ alerts: [alert] })
    const live = await liveOf({
      queries: fake.queries,
      sources: sourcesOf({ workflowNames: { 'wf-1': 'Release flow' } }),
    })(admin, liveQuery({ alertsPage: 3 }))
    expect(fake.asked.alertsPage).toEqual({ offset: 100, limit: 50 })
    expect(live!.alerts).toEqual({
      items: [
        {
          id: 'al-1',
          rule: 'stuck',
          severity: 'warning',
          detectedAt: T0,
          resolvedAt: null,
          unit: { type: 'workflow', id: 'U1', name: 'unit U1' },
          capabilityName: 'Release flow',
        },
      ],
      total: 42,
      page: 3,
      pageSize: 50,
    })
    const platform = await liveOf({ queries: fake.queries })(admin, liveQuery({ type: 'platform' }))
    expect(platform!.counts).toEqual({ running: 0, waiting: 0, interrupted: 0, openAlerts: 0 })
    const unreadable = await liveOf({ queries: fake.queries })(nobody, liveQuery())
    expect(unreadable!.waiting.items).toEqual([])
  })
})

// --- the scope picker -----------------------------------------------------------------------------------

function fakeScopeQueries(input: {
  readonly groups: Awaited<ReturnType<ScopeListQueries['capabilities']>>
  readonly recent?: readonly ListUnitRef[]
  readonly revisions?: readonly { readonly revision: number; readonly units: number }[]
}) {
  const asked: {
    capabilities?: [ListScope, unknown]
    newest?: [ListScope, ListPhase, number]
    revisions?: ListScope
  } = {}
  const queries: ScopeListQueries = {
    async seen() {
      return seenOf([])
    },
    async newest(scope, phase, limit) {
      asked.newest = [scope, phase, limit]
      return input.recent ?? []
    },
    async capabilities(scope, window) {
      asked.capabilities = [scope, window]
      return input.groups
    },
    async revisions(scope) {
      asked.revisions = scope
      return input.revisions ?? []
    },
  }
  return { queries, asked }
}

const scopesQuery = (over: Record<string, unknown> = {}) =>
  ObservationScopesQuerySchema.parse({ from: T0, to: T0 + 7 * DAY, ...over })

describe('RFC-633 the scope picker over the projection', () => {
  const group = (
    type: ListUnitRef['type'],
    capability: string,
    units: number,
    over: Partial<ListUnitRef> = {},
    frozen: string | null = null,
  ) => ({
    type,
    capability,
    units,
    newest: unitRef({
      unitId: `${capability}-newest`,
      type,
      capability,
      subjectId: capability === '-' ? null : capability,
      ...over,
    }),
    newestFrozenName: frozen,
  })

  test('types and capabilities counted, named live or frozen, ordered by units, name and id; platform calls by kind', async () => {
    const fake = fakeScopeQueries({
      groups: [
        group('workflow', 'wf-b', 2),
        group('workflow', 'wf-a', 2),
        group('workflow', 'wf-gone', 5),
        group('workflow', '-', 1),
        group('workgroup', 'g-1', 3, {}, 'Team'),
        group('agent', '~solo', 1),
        group('digital-employee', 'emp-1', 4, { unitKind: 'case' }),
      ],
    })
    const scopes = createProjectedScopes({
      sources: sourcesOf({
        workflowNames: { 'wf-a': 'beta', 'wf-b': 'Alpha' },
        cases: [caseRow({ caseId: 'emp-1-newest', employeeId: 'emp-1', employeeName: 'Reviewer' })],
        platformKinds: [
          { key: null, calls: 2 },
          { key: 'commit-push', calls: 5 },
          { key: '', calls: 1 },
        ],
      }),
      queries: fake.queries,
      coverage: coverageSource().coverage,
      clock: () => NOW,
    })
    const result = await scopes(admin, scopesQuery())
    const byType = new Map(result.types.map((entry) => [entry.type, entry]))
    expect(byType.get('workflow')!.units).toBe(10)
    expect(
      byType.get('workflow')!.capabilities.map((ref) => [ref.id, ref.name, ref.deleted, ref.units]),
    ).toEqual([
      ['wf-gone', null, true, 5],
      ['wf-b', 'Alpha', false, 2],
      ['wf-a', 'beta', false, 2],
      ['-', null, false, 1],
    ])
    expect(byType.get('workgroup')!.capabilities[0]).toMatchObject({
      id: 'g-1',
      name: 'Team',
      deleted: false,
    })
    expect(byType.get('agent')!.capabilities[0]).toMatchObject({
      id: '~solo',
      name: 'solo',
      deleted: false,
    })
    expect(byType.get('digital-employee')!.capabilities[0]).toMatchObject({
      id: 'emp-1',
      name: 'Reviewer',
      deleted: false,
    })
    expect(byType.get('platform')).toEqual({
      type: 'platform',
      units: 8,
      capabilities: [
        { type: 'platform', id: 'commit-push', name: null, deleted: false, units: 5 },
        { type: 'platform', id: 'other', name: null, deleted: false, units: 3 },
      ],
    })
    expect(result.recentUnits).toBeNull()
    expect(result.revisions).toBeNull()
    expect(result.coverage.version).toBe(7)
    expect(fake.asked.capabilities![0].types).toEqual([
      'workflow',
      'workgroup',
      'agent',
      'digital-employee',
    ])
  })

  test('one capability: its newest units and its revisions, newest first; not covered windows fail; unreadable is empty', async () => {
    const fake = fakeScopeQueries({
      groups: [],
      recent: [
        unitRef({ unitId: 'w2', status: 'active' }),
        unitRef({ unitId: 'w1' }),
        // RFC-633: an archived unit is listed, flagged: the picker does not open it.
        unitRef({ unitId: 'w0', archived: true }),
      ],
      revisions: [
        { revision: 1, units: 2 },
        { revision: 3, units: 1 },
      ],
    })
    const scopesOf = (coverage?: ObservationCoverage) =>
      createProjectedScopes({
        sources: sourcesOf(),
        queries: fake.queries,
        coverage: coverageSource(coverage).coverage,
        clock: () => NOW,
      })
    const result = await scopesOf()(admin, scopesQuery({ type: 'workflow', capability: 'wf-1' }))
    expect(result.recentUnits).toEqual([
      { id: 'w2', name: 'unit w2', startedAt: T0 + HOUR, status: 'active' },
      { id: 'w1', name: 'unit w1', startedAt: T0 + HOUR, status: 'succeeded' },
      { id: 'w0', name: 'unit w0', startedAt: T0 + HOUR, status: 'succeeded', archived: true },
    ])
    expect(result.revisions).toEqual([
      { revision: 3, units: 1 },
      { revision: 1, units: 2 },
    ])
    expect(fake.asked.newest).toEqual([
      {
        types: ['workflow'],
        capability: 'wf-1',
        attribute: null,
        viewer: { userId: 'u-admin', canReadAll: true },
      },
      { kind: 'window', window: { from: T0, to: T0 + 7 * DAY } },
      50,
    ])
    expect(
      await rejection(scopesOf(coverageOf({ coveredFrom: T0 + DAY }))(admin, scopesQuery())),
    ).toMatchObject({
      code: OBSERVATION_NOT_COVERED_CODE,
    })
    const empty = await scopesOf()(nobody, scopesQuery({ type: 'workgroup', capability: 'g-1' }))
    expect({ recent: empty.recentUnits, revisions: empty.revisions }).toEqual({
      recent: [],
      revisions: null,
    })
  })

  test('the order of capabilities', () => {
    const ref = (id: string, name: string | null, units: number) => ({
      type: 'workflow' as const,
      id,
      name,
      deleted: false,
      units,
    })
    expect(
      [ref('b', 'x', 1), ref('a', 'x', 1), ref('c', null, 1), ref('d', 'y', 2)]
        .sort(byUnits)
        .map((entry) => entry.id),
    ).toEqual(['d', 'c', 'a', 'b'])
  })
})

// --- actual spend -----------------------------------------------------------------------------------------

const NO_SPEND = {
  calls: 0,
  failedCalls: 0,
  incompleteCalls: 0,
  unpricedCalls: 0,
  tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  costNano: 0,
}

function fakeActualQueries(result: Partial<ActualSpendResult> = {}) {
  const asked: ActualSpendQuery[] = []
  const queries: ActualQueries = {
    async spend(query) {
      asked.push(query)
      return {
        buckets: [],
        earlier: { units: 0, tokens: 0, costNano: 0 },
        detached: { calls: 0, tokens: 0, costNano: 0 },
        missingTaskIds: [],
        seen: query.seenCapability === null ? null : { units: 1, newestFrozenName: null },
        ...result,
      }
    },
  }
  return { queries, asked }
}

const actualQuery = (over: Record<string, unknown> = {}) =>
  ObservationActualQuerySchema.parse({ from: T0, to: T0 + 7 * DAY, ...over })

describe('RFC-633 actual spend over the projection', () => {
  const actualOf = (input: {
    readonly queries: ActualQueries
    readonly coverage?: ObservationCoverage
    readonly sources?: ProcessSources
    readonly marked?: (readonly [readonly string[], string])[]
    readonly seenEver?: (scope: ListScope) => Promise<ListSeen>
  }) =>
    createProjectedActual({
      sources: input.sources ?? sourcesOf(),
      queries: input.queries,
      coverage: coverageSource(input.coverage).coverage,
      markForProjection: async (taskIds, when) => {
        input.marked?.push([[...taskIds], when])
      },
      ...(input.seenEver === undefined ? {} : { seenEver: input.seenEver }),
      clock: () => NOW,
    })

  test('no card for platform calls, a stage or a cause; a filter the position does not offer; a model key that does not parse', async () => {
    const actual = actualOf({ queries: fakeActualQueries().queries })
    for (const query of [
      actualQuery({ type: 'platform' }),
      actualQuery({ type: 'workflow', capability: 'wf-1', onlyKind: 'stage', only: 'n1' }),
      actualQuery({ onlyKind: 'cause', only: 'first' }),
    ])
      expect(await rejection(actual(admin, query))).toMatchObject({
        details: { reason: 'actual-scope' },
      })
    expect(
      await rejection(actual(admin, actualQuery({ onlyKind: 'version', only: '2' }))),
    ).toMatchObject({
      details: { reason: 'only-not-allowed' },
    })
    expect(
      await rejection(actual(admin, actualQuery({ onlyKind: 'model', only: 'no-slash' }))),
    ).toMatchObject({
      details: { reason: 'only-invalid' },
    })
  })

  test('the query: the window cut at the floor, the earlier part before the asked start, weeks read as local days', async () => {
    const fake = fakeActualQueries()
    await actualOf({ queries: fake.queries })(
      member,
      actualQuery({
        from: NOW - 370 * DAY,
        to: NOW - 300 * DAY,
        tzOffset: 480,
        onlyKind: 'agent',
        only: '~helper',
      }),
    )
    expect(fake.asked[0]).toEqual({
      window: { from: NOW - RETENTION_MS, to: NOW - 300 * DAY },
      earlierThan: NOW - 370 * DAY,
      storeBucket: { offsetMinutes: 480, bucketMs: DAY },
      viewer: { userId: 'alice', canReadAll: false },
      types: ['workflow', 'workgroup', 'agent', 'digital-employee'],
      capability: null,
      attribute: null,
      everything: true,
      agentKey: '~helper',
      systemKind: null,
      model: null,
      seenCapability: null,
      missingLimit: 500,
    })
  })

  test('calls the projection cannot place yet, while the backfill runs: their tasks are asked for ahead of it, and the window is not covered', async () => {
    const marked: (readonly [readonly string[], string])[] = []
    const actual = actualOf({
      queries: fakeActualQueries({ missingTaskIds: ['M1', 'P1'] }).queries,
      // The backfill has reached the window, and is still going.
      coverage: coverageOf({ complete: false, coveredFrom: T0 - DAY }),
      marked,
    })
    expect(await rejection(actual(admin, actualQuery()))).toMatchObject({
      name: 'ConflictError',
      code: OBSERVATION_NOT_COVERED_CODE,
      details: { reason: 'backfill' },
    })
    expect(marked).toEqual([[['M1', 'P1'], 'backfilling']])
    const early = await rejection(
      actualOf({
        queries: fakeActualQueries().queries,
        coverage: coverageOf({ coveredFrom: T0 + DAY }),
      })(admin, actualQuery()),
    )
    expect(early).toMatchObject({
      code: OBSERVATION_NOT_COVERED_CODE,
      details: { reason: 'backfill' },
    })
  })

  // Takeover review (2026-12-02), C-F1 / E-F1: with the history complete, a call whose task is not
  // projected yet is a unit a moment away from its first projection. Refusing the whole window for
  // it (409, "历史统计建立中") blanked the actual-spend card whenever a task had just started, and
  // failed every custom-period job that happened to run then.
  test('calls the projection cannot place yet, once the history is complete: asked for as live work, and the rest is answered', async () => {
    const marked: (readonly [readonly string[], string])[] = []
    const actual = actualOf({
      queries: fakeActualQueries({
        missingTaskIds: ['M1'],
        buckets: [
          {
            start: T0,
            spend: {
              ...NO_SPEND,
              calls: 2,
              costNano: 20,
              tokens: { ...NO_SPEND.tokens, input: 2 },
            },
          },
        ],
      }).queries,
      marked,
    })
    const answer = await actual(admin, actualQuery())
    expect(answer!.totals.calls).toBe(2)
    expect(marked).toEqual([[['M1'], 'live']])
  })

  test('the answer: buckets of the window with the totals their sum, earlier and detached parts, labels', async () => {
    const spend = (calls: number, costNano: number) => ({
      ...NO_SPEND,
      calls,
      costNano,
      tokens: { ...NO_SPEND.tokens, input: calls },
    })
    const fake = fakeActualQueries({
      buckets: [
        { start: T0, spend: spend(2, 20) },
        { start: T0, spend: spend(1, 5) },
        { start: T0 + 2 * DAY, spend: spend(3, 30) },
      ],
      earlier: { units: 1, tokens: 7, costNano: 9 },
      detached: { calls: 1, tokens: 1, costNano: 5 },
    })
    const result = await actualOf({ queries: fake.queries })(
      admin,
      actualQuery({ onlyKind: 'model', only: 'rt-1/sonnet' }),
    )
    expect(result!.bucket).toBe('day')
    expect(result!.buckets).toHaveLength(7)
    expect(result!.buckets[0]!.spend).toMatchObject({ calls: 3, costNano: 25 })
    expect(result!.buckets[2]!.spend).toMatchObject({ calls: 3, costNano: 30 })
    expect(result!.totals).toMatchObject({ calls: 6, costNano: 55 })
    expect(result!.earlier).toEqual({ units: 1, tokens: 7, costNano: 9 })
    expect(result!.detached).toEqual({ calls: 1, tokens: 1, costNano: 5 })
    expect(result!.scope.only).toEqual({ kind: 'model', key: 'rt-1/sonnet', label: 'sonnet' })
    expect(result!.identities).toEqual([])
    expect(fake.asked[0]!.model).toEqual({ runtimeKey: 'rt-1', model: 'sonnet' })

    // A type is not "everything": no detached part.
    const typed = await actualOf({ queries: fakeActualQueries().queries })(
      admin,
      actualQuery({ type: 'workgroup' }),
    )
    expect(typed!.detached).toBeNull()
    // Nothing may be read: zeros, every bucket of the window.
    const zeros = await actualOf({ queries: fakeActualQueries().queries })(nobody, actualQuery())
    expect({
      buckets: zeros!.buckets.length,
      totals: zeros!.totals,
      detached: zeros!.detached,
    }).toEqual({
      buckets: 7,
      totals: NO_SPEND,
      detached: { calls: 0, tokens: 0, costNano: 0 },
    })
  })

  test('the capability: an employee by its newest case, a workgroup by the name seen, none when nothing knows it', async () => {
    const employee = await actualOf({
      queries: fakeActualQueries({ seen: { units: 0, newestFrozenName: null } }).queries,
      sources: sourcesOf({
        cases: [caseRow({ caseId: 'c1', employeeId: 'emp-1', employeeName: 'Reviewer' })],
      }),
    })(admin, actualQuery({ type: 'digital-employee', capability: 'emp-1' }))
    expect(employee!.scope.capability).toEqual({
      type: 'digital-employee',
      id: 'emp-1',
      name: 'Reviewer',
      deleted: false,
    })

    const fake = fakeActualQueries({ seen: { units: 2, newestFrozenName: 'Team' } })
    const group = await actualOf({ queries: fake.queries })(
      admin,
      actualQuery({ type: 'workgroup', capability: 'g-1' }),
    )
    expect(group!.scope.capability).toEqual({
      type: 'workgroup',
      id: 'g-1',
      name: 'Team',
      deleted: false,
    })
    expect(fake.asked[0]).toMatchObject({
      types: ['workgroup'],
      capability: 'g-1',
      everything: false,
      seenCapability: { type: 'workgroup', capability: 'g-1' },
    })
    // Seen nowhere and unknown to the facts: not found.
    const missing = await actualOf({
      queries: fakeActualQueries({ seen: { units: 0, newestFrozenName: null } }).queries,
    })(admin, actualQuery({ type: 'workflow', capability: 'wf-x' }))
    expect(missing).toBeNull()
    // Takeover review (2026-12-02, implementation gate): no call in the window, its tasks
    // archived (the facts know none) — but the projection holds units of it: found, as its
    // summary and its other lists are.
    const scopes: ListScope[] = []
    const archived = await actualOf({
      queries: fakeActualQueries({ seen: { units: 0, newestFrozenName: null } }).queries,
      seenEver: async (scope) => {
        scopes.push(scope)
        return seenOf(
          [unitRef({ unitId: 'g-old', type: 'workgroup', capability: 'g-1', subjectId: 'g-1' })],
          'Team Old',
        )
      },
    })(admin, actualQuery({ type: 'workgroup', capability: 'g-1' }))
    expect(archived!.scope.capability).toEqual({
      type: 'workgroup',
      id: 'g-1',
      name: 'Team Old',
      deleted: false,
    })
    expect(scopes).toEqual([
      {
        types: ['workgroup'],
        capability: 'g-1',
        attribute: null,
        viewer: { userId: 'u-admin', canReadAll: true },
      },
    ])
    // Nothing it ever had either: still not found.
    expect(
      await actualOf({
        queries: fakeActualQueries({ seen: { units: 0, newestFrozenName: null } }).queries,
        seenEver: async () => seenOf([]),
      })(admin, actualQuery({ type: 'workgroup', capability: 'g-x' })),
    ).toBeNull()
    // Known to the facts only (older than the window): found, named by its newest task.
    const older = await actualOf({
      queries: fakeActualQueries({ seen: { units: 0, newestFrozenName: null } }).queries,
      sources: sourcesOf({
        taskUnits: [
          taskUnit({
            taskId: 't-old',
            subjectKind: 'agent',
            subjectId: 'ag-1',
            subjectName: 'Solo',
          }),
        ],
      }),
    })(admin, actualQuery({ type: 'agent', capability: 'ag-1' }))
    expect(older!.scope.capability).toEqual({
      type: 'agent',
      id: 'ag-1',
      name: 'Solo',
      deleted: false,
    })
  })
})

// --- stage catalogues ---------------------------------------------------------------------------------------

describe('RFC-633 the stage catalogues of a page', () => {
  test('a workflow by its newest unit’s saved definition, its wrappers holding their stages; an agent by its frozen name', async () => {
    const asked: unknown[] = []
    const catalogues = createStageCatalogues({
      sources: sourcesOf(),
      definitions: async (keys) => {
        asked.push(keys)
        return [
          {
            subjectKind: 'workflow',
            subjectId: 'wf-1',
            revision: 2,
            catalog: {
              definition: {
                nodes: [
                  { id: 'loop', kind: 'wrapper-loop', title: 'Loop', nodeIds: ['write'] },
                  { id: 'write', kind: 'agent-single', title: 'Write the code' },
                  { id: 'review', kind: 'review', agentName: 'Reviewer' },
                ],
                edges: [],
              },
            },
          },
        ]
      },
    })
    const catalogue = await catalogues.of(
      [
        unitRef({ unitId: 'old', subjectRevision: 1, startedAt: T0 }),
        unitRef({ unitId: 'new', subjectRevision: 2, startedAt: T0 + HOUR }),
        unitRef({
          unitId: 'ag',
          type: 'agent',
          capability: 'ag-1',
          subjectId: 'ag-1',
          subjectNameFrozen: 'Solo',
        }),
      ],
      { people: true },
    )
    expect(asked).toEqual([[{ subjectKind: 'workflow', subjectId: 'wf-1', revision: 2 }]])
    const wf = { type: 'workflow' as const, capability: 'wf-1' }
    expect([...catalogue.labels(wf)]).toEqual([
      ['loop', 'Loop'],
      ['write', 'Write the code'],
      ['review', 'Reviewer'],
    ])
    expect(catalogue.stagesUnder(wf, 'loop')).toEqual(['loop', 'write'])
    expect(catalogue.stagesUnder(wf, 'write')).toEqual(['write'])
    expect(catalogue.label(wf, 'system:commit-push')).toBeNull()
    expect(catalogue.label({ type: 'agent', capability: 'ag-1' }, 'agent')).toBe('Solo')
    expect(catalogue.label({ type: 'workflow', capability: 'wf-x' }, 'loop')).toBeNull()
  })

  test('a workgroup by its rosters (newest first, a leader’s real name kept, people folded for a viewer who may not see them); an employee by its newest case’s manifest', async () => {
    const roster = (
      taskId: string,
      leaderName: string | null,
      helperName: string | null,
    ): ProcessWorkgroupRosterRow => ({
      taskId,
      mode: 'leader_worker',
      leaderMemberId: 'lead',
      members: [
        {
          id: 'lead',
          memberType: 'agent',
          displayName: leaderName,
          agentId: 'ag',
          agentName: 'lead-agent',
          userId: null,
          roleNote: null,
        },
        {
          id: 'h1',
          memberType: 'human',
          displayName: helperName,
          agentId: null,
          agentName: null,
          userId: 'u-h1',
          roleNote: null,
        },
        {
          id: 'w1',
          memberType: 'agent',
          displayName: null,
          agentId: 'aw',
          agentName: 'writer',
          userId: null,
          roleNote: null,
        },
      ],
      maxRounds: null,
      pauseReason: null,
      configRevision: 1,
      planRejections: 0,
    })
    const manifest: ProcessEmployeeManifest = {
      typeId: 'dev',
      typeRevision: 3,
      regions: [],
      workItems: [
        {
          workItemRef: 'wi-fix',
          regionId: 'r',
          laneId: 'l',
          order: 0,
          label: { 'zh-CN': '修复', 'en-US': 'Fix' },
          nodeKind: 'system',
        },
      ],
      reworkWorkItemRefs: null,
    }
    const catalogues = createStageCatalogues({
      sources: sourcesOf({
        rosters: [roster('g-new', null, 'Helen'), roster('g-old', 'Lead', 'Helen Old')],
        cases: [
          caseRow({ caseId: 'case-new', employeeId: 'emp-1', typeId: 'dev', typeRevision: 3 }),
          caseRow({ caseId: 'case-old', employeeId: 'emp-1', typeId: 'dev', typeRevision: 1 }),
        ],
        manifests: { 'dev@3': manifest },
      }),
      definitions: async () => [],
    })
    const units = [
      unitRef({
        unitId: 'g-old',
        type: 'workgroup',
        capability: 'g-1',
        subjectId: 'g-1',
        startedAt: T0,
      }),
      unitRef({
        unitId: 'g-new',
        type: 'workgroup',
        capability: 'g-1',
        subjectId: 'g-1',
        startedAt: T0 + HOUR,
      }),
      unitRef({
        unitId: 'case-old',
        unitKind: 'case',
        type: 'digital-employee',
        capability: 'emp-1',
        subjectId: 'emp-1',
        startedAt: T0,
      }),
      unitRef({
        unitId: 'case-new',
        unitKind: 'case',
        type: 'digital-employee',
        capability: 'emp-1',
        subjectId: 'emp-1',
        startedAt: T0 + HOUR,
      }),
    ]
    const group = { type: 'workgroup' as const, capability: 'g-1' }
    const people = await catalogues.of(units, { people: true })
    expect([...people.labels(group)]).toEqual([
      ['leader', 'Lead'],
      ['member:h1', 'Helen'],
      ['member:w1', 'writer'],
    ])
    const folded = await catalogues.of(units, { people: false })
    expect(folded.label(group, 'member-human')).toBe('member-human')
    expect(folded.label(group, 'member:h1')).toBeNull()
    expect(people.label({ type: 'digital-employee', capability: 'emp-1' }, 'wi-fix')).toEqual({
      'zh-CN': '修复',
      'en-US': 'Fix',
    })
  })

  test('RFC-633 P1-8: archived workgroup & employee stage catalogues read projected wg-roster and definitions when live sources are empty', async () => {
    const manifest: ProcessEmployeeManifest = {
      typeId: 'dev',
      typeRevision: 2,
      regions: [],
      workItems: [
        {
          workItemRef: 'wi-archived',
          regionId: 'r',
          laneId: 'l',
          order: 0,
          label: { 'zh-CN': '已归档工作项', 'en-US': 'Archived Item' },
          nodeKind: 'system',
        },
      ],
      reworkWorkItemRefs: null,
    }
    const catalogues = createStageCatalogues({
      sources: sourcesOf({ rosters: [], cases: [], manifests: {} }),
      definitions: async () => [
        {
          subjectKind: 'employee-type',
          subjectId: 'dev',
          revision: 2,
          catalog: { manifest },
        },
      ],
      workgroupRosters: async (_ids, variant) =>
        variant === 'raw'
          ? [
              {
                unitId: 'wg-archived',
                stage: 'leader',
                position: 0,
                memberId: 'lead',
                displayName: 'Lead Archived',
                agentName: null,
              },
              {
                unitId: 'wg-archived',
                stage: 'member:h1',
                position: 1,
                memberId: 'h1',
                displayName: 'Alice Human',
                agentName: null,
              },
            ]
          : [
              {
                unitId: 'wg-archived',
                stage: 'leader',
                position: 0,
                memberId: 'lead',
                displayName: 'Lead Archived',
                agentName: null,
              },
              {
                unitId: 'wg-archived',
                stage: 'member-human',
                position: 1,
                memberId: null,
                displayName: null,
                agentName: null,
              },
            ],
      employeeTypes: async () => [{ unitId: 'case-archived', typeId: 'dev', typeRevision: 2 }],
    })
    const units = [
      unitRef({
        unitId: 'wg-archived',
        type: 'workgroup',
        capability: 'g-arch',
        subjectId: 'g-arch',
        archived: true,
      }),
      unitRef({
        unitId: 'case-archived',
        unitKind: 'case',
        type: 'digital-employee',
        capability: 'emp-arch',
        subjectId: 'emp-arch',
        archived: true,
      }),
    ]
    const rawCat = await catalogues.of(units, { people: true })
    expect([...rawCat.labels({ type: 'workgroup', capability: 'g-arch' })]).toEqual([
      ['leader', 'Lead Archived'],
      ['member:h1', 'Alice Human'],
    ])
    expect([...rawCat.labels({ type: 'digital-employee', capability: 'emp-arch' })]).toEqual([
      ['wi-archived', { 'zh-CN': '已归档工作项', 'en-US': 'Archived Item' }],
    ])
    const foldedCat = await catalogues.of(units, { people: false })
    expect([...foldedCat.labels({ type: 'workgroup', capability: 'g-arch' })]).toEqual([
      ['leader', 'Lead Archived'],
      ['member-human', 'member-human'],
    ])
  })
})
