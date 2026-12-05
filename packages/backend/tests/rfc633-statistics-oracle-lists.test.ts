// RFC-633 §14 item 1 (design/RFC-633-observability-complete-live-statistics/design.md; proposal
// AC-2, AC-6, AC-10) — the five lists read from the statistics projection (`/units`, `/calls`,
// `/live`, `/scopes`, `/actual`) equal, field by field, what the in-memory engine of RFC-630
// answers from the live facts, for workflow and agent units, on both database engines.
//
// The world is the one of the summary oracle (`helpers/statisticsOracle.ts`), projected through
// the real projector and store. Seeded combinations of the scope, the window and the time zone,
// the run-attribute and part filters, the statuses, the search, the sorts and their directions,
// the pages (the first, a middle one, the last, one past the last) and both visibilities are
// read from both engines; every row of every page is compared, with the exact totals.
//
// Where RFC-633 deliberately answers differently, the new rule is asserted instead:
//   - `coverage`: the projection's (complete history, the scope's version), not the oracle's
//     `MEMORY_ENGINE_COVERAGE` (design §6, §8.10);
//   - no limit and no `truncated` flag on either side: the oracle has none since RFC-633 either
//     (`MEMORY_ENGINE_UNIT_LIMIT`, `MEMORY_ENGINE_CALL_LIMIT`);
//   - actual spend never asks for a task to be projected once every task was (design §6).
import { expect, test } from 'bun:test'
import {
  ObservationActualQuerySchema,
  ObservationCallsQuerySchema,
  ObservationLiveQuerySchema,
  ObservationScopesQuerySchema,
  ObservationUnitsQuerySchema,
  OBSERVATION_CALL_PAGE_SIZE,
  OBSERVATION_LIVE_PAGE_SIZE,
  OBSERVATION_UNIT_PAGE_SIZE,
  observationModelKey,
  observationOnlyAllowed,
  type ObservationOnlyKind,
  type ObservationType,
} from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import { describeEachProvider } from './helpers/eachProvider'
import { person } from './helpers/processMetricsFakes'
import {
  DAY,
  HOUR,
  buildOracleWorld,
  differences,
  oracleOf,
  seededRandom,
  settle,
  settledDifferences,
  without,
  type Rng,
} from './helpers/statisticsOracle'

const BUDGET_MS = 600_000

/** Friday 2026-11-20 15:30 UTC (the summary oracle's world). */
const NOW = Date.UTC(2026, 10, 20, 15, 30)
const WORLD = buildOracleWorld({ seed: 633, now: NOW })

const admin = person('root', 'admin')
const alice = person('alice', 'user')
const bob = person('bob', 'user')
const ACTORS: readonly Actor[] = [admin, alice, admin, bob]

type Engines = Awaited<ReturnType<typeof oracleOf>>

interface Position {
  readonly type?: ObservationType
  readonly capability?: string
}

const POSITIONS: readonly Position[] = [
  {},
  { type: 'workflow' },
  { type: 'agent' },
  { type: 'workflow', capability: 'wf-review' },
  { type: 'workflow', capability: 'wf-fan' },
  { type: 'workflow', capability: 'wf-child' },
  { type: 'workflow', capability: '-' },
  { type: 'agent', capability: 'ag-helper' },
  { type: 'agent', capability: '~Legacy bot' },
  { type: 'platform' },
  { type: 'platform', capability: 'intent' },
  { type: 'workflow', capability: 'wf-nothing' },
]

const WINDOWS: readonly { readonly from: number; readonly to: number }[] = [
  { from: NOW - 6 * HOUR, to: NOW },
  { from: NOW - DAY, to: NOW },
  { from: NOW - 7 * DAY, to: NOW },
  { from: NOW - 30 * DAY, to: NOW },
  { from: NOW - 90 * DAY, to: NOW },
  { from: NOW - 20 * DAY, to: NOW - 6 * DAY },
  { from: NOW - 175 * DAY, to: NOW },
]

const TIME_ZONES: readonly number[] = [0, 480, -300, 330, -600]

/** Run attributes and parts worth filtering by, per kind. */
const FILTERS: Readonly<Record<ObservationOnlyKind, readonly string[]>> = {
  stage: [
    'design',
    'review',
    'ask',
    'loop',
    'work',
    'shard',
    'fan',
    'system:commit-push',
    'system:other',
    'unattributed',
  ],
  agent: [
    'agent-design',
    'agent-build',
    '~Scratch',
    'aw-followup',
    'aw-git',
    'agent-helper',
    '~Legacy bot',
    'aw-memory',
    'aw-intent',
  ],
  model: [
    observationModelKey('rt-claude', 'sonnet'),
    observationModelKey('rt-claude', 'haiku'),
    observationModelKey('builtin:opencode', 'gpt-x'),
    observationModelKey('builtin:opencode', ''),
  ],
  cause: ['first', 'review-rework', 'clarify-rerun', 'auto-retry', 'other-rerun', 'system'],
  system: ['commit-push', 'merge-resolve', 'memory-distill', 'clarify-followup', 'other', 'intent'],
  origin: ['manual', 'webhook', 'subtask'],
  owner: ['alice', 'bob', '-'],
  version: ['1', '2', '3'],
}

const ATTRIBUTE_KINDS: readonly ObservationOnlyKind[] = ['origin', 'owner', 'version']

const positionQuery = (position: Position) => ({
  ...(position.type === undefined ? {} : { type: position.type }),
  ...(position.capability === undefined ? {} : { capability: position.capability }),
})

const positionOf = (position: Position) => ({
  type: position.type ?? null,
  capability: position.capability ?? null,
  unit: null,
})

const scopeOf = (actor: Actor) => (actor.permissions.has('tasks:read:all') ? 'all' : 'own')

/** An "only" filter the position offers the actor, of one of the kinds; null when none is. */
function filterOf(
  rng: Rng,
  position: Position,
  actor: Actor,
  kinds: readonly ObservationOnlyKind[],
): { readonly onlyKind: ObservationOnlyKind; readonly only: string } | null {
  const offered = kinds.filter((kind) =>
    observationOnlyAllowed(positionOf(position), kind, scopeOf(actor)),
  )
  if (offered.length === 0) return null
  const kind = rng.pick(offered)
  return { onlyKind: kind, only: rng.pick(FILTERS[kind]) }
}

/** Compare one read of both engines: everything but the coverage, which must be the projection's. */
async function readDifferences<T extends { readonly coverage: unknown }>(
  env: Engines,
  label: string,
  position: Position,
  read: (engine: 'oracle' | 'projected') => Promise<T | null>,
): Promise<string[]> {
  const [expected, actual] = await Promise.all([settle(read('oracle')), settle(read('projected'))])
  const found = settledDifferences(expected, actual, (left, right) =>
    differences(without(left, ['coverage']), without(right, ['coverage'])),
  )
  if (actual.ok && actual.value !== null)
    differences(
      await env.expectedCoverage(positionOf(position)),
      actual.value.coverage,
      '$.coverage',
      found,
    )
  return found.map((line) => `${label}: ${line}`)
}

describeEachProvider('RFC-633 statistics oracle: the lists', (harness) => {
  test(
    'units: every status, search, sort, direction, filter and page equals the in-memory engine',
    async () => {
      const env = await oracleOf(harness.db, WORLD)
      const rng = seededRandom(11)
      const failures: string[] = []
      const statuses = [
        'all',
        'succeeded',
        'failed',
        'canceled',
        'running',
        'waiting',
        'interrupted',
      ] as const
      const sorts = ['start', 'lead', 'cost', 'interventions'] as const
      const searches = [undefined, 'mr', '评审', 'HOTFIX', 'wr-0', 'child', 'zz-none'] as const
      let turn = 0
      for (const position of POSITIONS) {
        for (const status of statuses) {
          const actor = ACTORS[turn % ACTORS.length]!
          const window = WINDOWS[turn % WINDOWS.length]!
          const sort = sorts[turn % sorts.length]!
          const direction = turn % 3 === 0 ? 'asc' : 'desc'
          const q = searches[turn % searches.length]
          const filter = rng.chance(0.3) ? filterOf(rng, position, actor, ATTRIBUTE_KINDS) : null
          turn++
          const base = {
            ...positionQuery(position),
            ...(filter ?? {}),
            ...window,
            tzOffset: rng.pick(TIME_ZONES),
            status,
            sort,
            direction,
            ...(q === undefined ? {} : { q }),
          }
          const first = ObservationUnitsQuerySchema.parse({ ...base, page: 1 })
          const label = `${actor.user.id} ${JSON.stringify(base)}`
          failures.push(
            ...(await readDifferences(env, `${label} page 1`, position, (engine) =>
              env[engine].units(actor, first),
            )),
          )
          // The last page, and one past it: every unit is reachable, nothing is cut.
          const total = (await env.oracle.units(actor, first))?.total ?? 0
          const last = Math.max(1, Math.ceil(total / OBSERVATION_UNIT_PAGE_SIZE))
          for (const page of new Set([2, last, last + 1])) {
            const query = ObservationUnitsQuerySchema.parse({ ...base, page })
            failures.push(
              ...(await readDifferences(env, `${label} page ${page}`, position, (engine) =>
                env[engine].units(actor, query),
              )),
            )
          }
        }
      }
      // A part of each run has no unit list: both refuse it alike (422).
      const part = ObservationUnitsQuerySchema.parse({
        type: 'workflow',
        capability: 'wf-review',
        onlyKind: 'stage',
        only: 'design',
        ...WINDOWS[2]!,
      })
      failures.push(
        ...(await readDifferences(
          env,
          'stage filter',
          { type: 'workflow', capability: 'wf-review' },
          (engine) => env[engine].units(admin, part),
        )),
      )
      expect(failures).toEqual([])
    },
    BUDGET_MS,
  )

  test(
    'calls: every filter, scope and page, with exact totals, equals the in-memory engine',
    async () => {
      const env = await oracleOf(harness.db, WORLD)
      const rng = seededRandom(12)
      const failures: string[] = []
      const kinds: readonly ObservationOnlyKind[] = [
        'stage',
        'agent',
        'model',
        'cause',
        'system',
        'origin',
        'owner',
        'version',
      ]
      let turn = 0
      for (const position of POSITIONS) {
        for (let round = 0; round < 4; round++) {
          const actor = ACTORS[turn % ACTORS.length]!
          const window = WINDOWS[turn % WINDOWS.length]!
          turn++
          const filter = round === 0 ? null : filterOf(rng, position, actor, kinds)
          const base = { ...positionQuery(position), ...(filter ?? {}), ...window }
          const first = ObservationCallsQuerySchema.parse({ ...base, page: 1 })
          const label = `${actor.user.id} ${JSON.stringify(base)}`
          failures.push(
            ...(await readDifferences(env, `${label} page 1`, position, (engine) =>
              env[engine].calls(actor, first),
            )),
          )
          const total = (await env.oracle.calls(actor, first))?.total ?? 0
          const last = Math.max(1, Math.ceil(total / OBSERVATION_CALL_PAGE_SIZE))
          for (const page of new Set([2, last, last + 1])) {
            const query = ObservationCallsQuerySchema.parse({ ...base, page })
            failures.push(
              ...(await readDifferences(env, `${label} page ${page}`, position, (engine) =>
                env[engine].calls(actor, query),
              )),
            )
          }
        }
      }
      expect(failures).toEqual([])
    },
    BUDGET_MS,
  )

  test(
    '"right now": counts, the waiting rounds and the open alerts, page by page, equal the in-memory engine',
    async () => {
      const env = await oracleOf(harness.db, WORLD)
      const rng = seededRandom(13)
      const failures: string[] = []
      let turn = 0
      for (const position of POSITIONS) {
        for (let round = 0; round < 3; round++) {
          const actor = ACTORS[turn % ACTORS.length]!
          turn++
          const filter = round === 2 ? filterOf(rng, position, actor, ATTRIBUTE_KINDS) : null
          const base = { ...positionQuery(position), ...(filter ?? {}) }
          const first = ObservationLiveQuerySchema.parse({ ...base })
          const label = `${actor.user.id} ${JSON.stringify(base)}`
          failures.push(
            ...(await readDifferences(env, `${label} first pages`, position, (engine) =>
              env[engine].live(actor, first),
            )),
          )
          const found = await env.oracle.live(actor, first)
          const lastWaiting = Math.max(
            1,
            Math.ceil((found?.waiting.total ?? 0) / OBSERVATION_LIVE_PAGE_SIZE),
          )
          const lastAlerts = Math.max(
            1,
            Math.ceil((found?.alerts.total ?? 0) / OBSERVATION_LIVE_PAGE_SIZE),
          )
          const query = ObservationLiveQuerySchema.parse({
            ...base,
            waitingPage: lastWaiting + (round === 1 ? 1 : 0),
            alertsPage: lastAlerts + (round === 1 ? 1 : 0),
          })
          failures.push(
            ...(await readDifferences(env, `${label} last pages`, position, (engine) =>
              env[engine].live(actor, query),
            )),
          )
        }
      }
      // "Right now" has nothing for a part of each run: both refuse it alike (422).
      const part = ObservationLiveQuerySchema.parse({ onlyKind: 'agent', only: 'agent-design' })
      failures.push(
        ...(await readDifferences(env, 'agent filter', {}, (engine) =>
          env[engine].live(admin, part),
        )),
      )
      expect(failures).toEqual([])
    },
    BUDGET_MS,
  )

  test(
    'the scope picker and actual spend equal the in-memory engine in every scope, window and time zone',
    async () => {
      const env = await oracleOf(harness.db, WORLD)
      const rng = seededRandom(14)
      const failures: string[] = []
      let turn = 0
      for (const position of POSITIONS) {
        for (const window of [
          WINDOWS[turn % WINDOWS.length]!,
          WINDOWS[(turn + 3) % WINDOWS.length]!,
        ]) {
          const actor = ACTORS[turn % ACTORS.length]!
          turn++
          const tzOffset = rng.pick(TIME_ZONES)
          const scopes = ObservationScopesQuerySchema.parse({
            ...positionQuery(position),
            ...window,
            tzOffset,
          })
          failures.push(
            ...(await readDifferences(
              env,
              `scopes ${actor.user.id} ${JSON.stringify(scopes)}`,
              position,
              (engine) => env[engine].scopes(actor, scopes),
            )),
          )
          // Actual spend: no filter, then a call filter or a run attribute; stage and cause are
          // refused alike (422), as is platform calls (their cost is their actual spend).
          for (const filter of [
            null,
            filterOf(rng, position, actor, ['agent', 'model', 'system']),
            filterOf(rng, position, actor, ATTRIBUTE_KINDS),
            rng.chance(0.2) ? filterOf(rng, position, actor, ['stage', 'cause']) : null,
          ]) {
            const actual = ObservationActualQuerySchema.parse({
              ...positionQuery(position),
              ...(filter ?? {}),
              ...window,
              tzOffset,
            })
            failures.push(
              ...(await readDifferences(
                env,
                `actual ${actor.user.id} ${JSON.stringify(actual)}`,
                position,
                (engine) => env[engine].actual(actor, actual),
              )),
            )
          }
        }
      }
      // Every call of the window is placed: no task had to be asked for (design §6).
      expect(env.unplaced).toEqual([])
      expect(failures).toEqual([])
    },
    BUDGET_MS,
  )
})
