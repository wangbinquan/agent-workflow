// RFC-633 §14 item 1 (design/RFC-633-observability-complete-live-statistics/design.md; proposal
// AC-2, AC-6, AC-10) — the summary read from the statistics projection equals, field by field,
// the summary the in-memory engine of RFC-630 computes from the live facts, for workflow and
// agent units, on both database engines.
//
// One seeded world (`helpers/statisticsOracle.ts`: a few hundred workflow and agent units with
// loops, fan-outs, reviews sent back, questions and mind maps, retries, interruptions, operations,
// several agents and models, system work, child tasks, calls of no task, owners and collaborators)
// is projected through the real projector and store; then both engines answer the same requests:
// seeded combinations of the scope (everything, a type, a capability, platform calls), the window
// and the time zone (week buckets included), each "only" filter, the breakdowns, both comparisons
// (the previous period, a version split) and both visibilities (an account that reads every task,
// accounts that see only their own). Everything of the summary is compared: totals, the baseline
// and the comparison, the trend, every breakdown (complete — no `rest` row — same rows, same
// order), the gates, the capability's own summary, what the units started, the hints, the
// resolved alerts, the revisions, the data note, the echo with its labels.
//
// Where RFC-633 deliberately answers differently, the new rule is asserted instead:
//   - `coverage`: the oracle reads live facts (`MEMORY_ENGINE_COVERAGE`); the projection gives the
//     backfill's coverage and the scope's version (design §6, §8.10);
//   - `candidates`: the oracle has none; the projection lists the values each "only" filter can
//     take inside the active filter (design §8.4) — checked against the oracle's own breakdowns;
//   - `identities`: the projection also names the owners among those candidates;
//   - `breakdowns`: stage and cause always, the others as asked (`breakdowns`, design §8.4);
//   - no unit limit, no `partial`, no `truncated`, no `rest` row on either side (design §8.4).
// The comparison with the previous period beyond the retention period, a window cut at the
// retention floor and the result cache have tests of their own (`rfc633-statistics-oracle-rules`).
//
// Numbers that are not whole compare to a relative 1e-12 (`differences`): a mean of ratios summed
// in the database may differ from the in-memory order of addition in the last bits of a double.
import { expect, test } from 'bun:test'
import {
  OBSERVATION_DIMENSIONS,
  PROCESS_CAUSE_GROUPS,
  ObservationSummaryQuerySchema,
  observationDimensionsOf,
  observationModelKey,
  observationOnlyAllowed,
  type ObservationDimension,
  type ObservationOnlyKind,
  type ObservationPosition,
  type ObservationSummary,
  type ObservationSummaryQuery,
  type ObservationType,
  type ObservationViewerScope,
} from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import { PLATFORM_ROW_KEY } from '@/modules/run-observability/domain/process/breakdown'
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

/** Seeding, projecting and reading a few dozen scopes takes a while on PostgreSQL. */
const BUDGET_MS = 600_000

/** Friday 2026-11-20 15:30 UTC: windows and buckets do not line up with midnight. */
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
  { type: 'workflow', capability: 'wf-gone' },
  { type: 'workflow', capability: '-' },
  { type: 'agent', capability: 'ag-helper' },
  { type: 'agent', capability: '~Legacy bot' },
  { type: 'platform' },
  { type: 'platform', capability: 'memory-distill' },
  // A workflow no unit ever ran: both answer "not found".
  { type: 'workflow', capability: 'wf-nothing' },
]

/** Windows of every bucket: 1h, 3h, day, week; open ("up to now") and closed ones. */
const WINDOWS: readonly { readonly from: number; readonly to: number }[] = [
  { from: NOW - 6 * HOUR, to: NOW },
  { from: NOW - DAY, to: NOW },
  { from: NOW - 3 * DAY, to: NOW },
  { from: NOW - 7 * DAY, to: NOW },
  { from: NOW - 30 * DAY, to: NOW },
  { from: NOW - 90 * DAY, to: NOW },
  { from: NOW - 20 * DAY, to: NOW - 6 * DAY },
  { from: NOW - 50 * DAY, to: NOW - 10 * DAY },
  // Its previous period still lies inside the retention period.
  { from: NOW - 175 * DAY, to: NOW },
]

const TIME_ZONES: readonly number[] = [0, 480, -300, 330, -600, 540, 60]

const STAGES: Readonly<Record<string, readonly string[]>> = {
  'wf-review': [
    'design',
    'review',
    'ask',
    'loop',
    'work',
    'call',
    'legacy',
    'system:commit-push',
    'system:repo-prep',
    'system:merge-resolve',
    'system:other',
    'unattributed',
    'no-such-stage',
  ],
  'wf-fan': ['prep', 'fan', 'shard', 'merge', 'system:commit-push'],
  'wf-child': ['build', 'check'],
  'wf-gone': ['step'],
  '-': ['step', 'system:other'],
}

const ONLY_KEYS: Readonly<Record<Exclude<ObservationOnlyKind, 'stage'>, readonly string[]>> = {
  agent: [
    'agent-design',
    'agent-review',
    'agent-build',
    '~Scratch',
    'aw-followup',
    'aw-git',
    'agent-helper',
    '~Legacy bot',
    'aw-memory',
    'aw-intent',
    'nobody',
  ],
  model: [
    observationModelKey('rt-claude', 'sonnet'),
    observationModelKey('rt-claude', 'haiku'),
    observationModelKey('rt-claude', ''),
    observationModelKey('builtin:opencode', 'gpt-x'),
    observationModelKey('builtin:opencode', ''),
    observationModelKey('rt-claude', 'unknown'),
  ],
  cause: PROCESS_CAUSE_GROUPS,
  system: [
    'commit-push',
    'merge-resolve',
    'memory-distill',
    'change-narrative',
    'clarify-followup',
    'other',
    'intent',
  ],
  origin: ['manual', 'scheduled', 'event', 'webhook', 'api', 'subtask', 'digital-employee'],
  owner: ['alice', 'bob', 'carol', '-', 'nobody'],
  version: ['1', '2', '3', '-'],
}

const positionOf = (position: Position): ObservationPosition => ({
  type: position.type ?? null,
  capability: position.capability ?? null,
  unit: null,
})

const viewerScopeOf = (actor: Actor): ObservationViewerScope =>
  actor.permissions.has('tasks:read:all') ? 'all' : 'own'

/** The "only" filters a position offers this actor, each with the keys worth trying. */
function onlyChoices(
  position: Position,
  actor: Actor,
): { kind: ObservationOnlyKind; key: string }[] {
  const at = positionOf(position)
  const scope = viewerScopeOf(actor)
  const choices: { kind: ObservationOnlyKind; key: string }[] = []
  for (const kind of Object.keys({ stage: 1, ...ONLY_KEYS }) as ObservationOnlyKind[]) {
    if (!observationOnlyAllowed(at, kind, scope)) continue
    const keys =
      kind === 'stage'
        ? (STAGES[position.capability ?? ''] ?? [])
        : ONLY_KEYS[kind as Exclude<ObservationOnlyKind, 'stage'>]
    for (const key of keys) choices.push({ kind, key })
  }
  return choices
}

interface SummaryCase {
  readonly label: string
  readonly actor: Actor
  readonly query: ObservationSummaryQuery
}

function summaryCase(input: {
  readonly actor: Actor
  readonly position: Position
  readonly window: { readonly from: number; readonly to: number }
  readonly tzOffset: number
  readonly compare: 'off' | 'period' | 'version'
  readonly split?: number
  readonly only?: { readonly kind: ObservationOnlyKind; readonly key: string } | null
  readonly breakdowns?: readonly ObservationDimension[]
  readonly resolvedPage?: number
}): SummaryCase {
  const query = ObservationSummaryQuerySchema.parse({
    ...(input.position.type === undefined ? {} : { type: input.position.type }),
    ...(input.position.capability === undefined ? {} : { capability: input.position.capability }),
    ...(input.only == null ? {} : { onlyKind: input.only.kind, only: input.only.key }),
    from: input.window.from,
    to: input.window.to,
    tzOffset: input.tzOffset,
    compare: input.compare,
    ...(input.split === undefined ? {} : { split: input.split }),
    ...(input.breakdowns === undefined ? {} : { breakdowns: input.breakdowns.join(',') }),
    ...(input.resolvedPage === undefined ? {} : { resolvedPage: input.resolvedPage }),
  })
  const label = [
    input.actor.user.id,
    input.position.type ?? 'all',
    input.position.capability ?? '',
    `${Math.round((input.window.to - input.window.from) / HOUR)}h@${Math.round((NOW - input.window.to) / HOUR)}h`,
    `tz${input.tzOffset}`,
    input.compare === 'version' ? `version>=${input.split}` : input.compare,
    input.only == null ? 'whole' : `${input.only.kind}=${input.only.key}`,
    input.breakdowns === undefined ? '' : `by[${input.breakdowns.join(',')}]`,
    input.resolvedPage === undefined ? '' : `resolved#${input.resolvedPage}`,
  ]
    .filter((part) => part !== '')
    .join(' ')
  return { label, actor: input.actor, query }
}

/** The breakdowns the projection returns for a request (design §8.4): stage and cause always. */
function returnedDimensions(
  position: ObservationPosition,
  query: ObservationSummaryQuery,
  viewerScope: ObservationViewerScope,
): readonly ObservationDimension[] {
  const only =
    query.onlyKind === undefined || query.only === undefined
      ? null
      : { kind: query.onlyKind, key: query.only }
  const offered = observationDimensionsOf(position, only, viewerScope)
  // Platform calls have no lazy breakdowns: every dimension they offer is returned.
  if (position.type === 'platform' || query.breakdowns === undefined) return offered
  const asked = new Set<ObservationDimension>(query.breakdowns)
  return offered.filter(
    (dimension) => asked.has(dimension) || dimension === 'stage' || dimension === 'cause',
  )
}

/**
 * RFC-633 §8.4 (new): what each offered "only" kind can take inside the active filter, checked
 * against the oracle's breakdowns where they describe the same units: a part kind's values are
 * the rows of its breakdown under the same filter (keys, names, models — in the order they were
 * met, so compared by key); a run attribute's values are its breakdown's rows without a filter;
 * the stages are the catalogue; the causes the six groups.
 */
function candidateDifferences(
  position: ObservationPosition,
  query: ObservationSummaryQuery,
  viewerScope: ObservationViewerScope,
  expected: ObservationSummary,
  actual: ObservationSummary,
): string[] {
  const out: string[] = []
  const only = query.onlyKind === undefined ? null : query.onlyKind
  const candidates = actual.candidates
  if (position.type === 'platform') {
    // Platform calls: an agent's and a model's values are the rows of their breakdowns.
    for (const kind of ['agent', 'model'] as const) {
      const rows = expected.breakdowns[kind]?.rows ?? []
      differences(
        rows.length === 0
          ? undefined
          : rows.map((row) => ({
              key: row.key,
              label: row.label,
              sub: row.sub,
              ...(kind === 'model' && row.model !== undefined ? { model: row.model } : {}),
            })),
        candidates[kind],
        `$.candidates.${kind}`,
        out,
      )
    }
    return out
  }
  const offered = observationDimensionsOf(position, null, viewerScope).filter(
    (dimension): dimension is ObservationOnlyKind =>
      dimension !== 'type' && dimension !== 'capability',
  )
  differences([...offered].sort(), Object.keys(candidates).sort(), '$.candidates.kinds', out)
  const byKey = <T extends { readonly key: string }>(rows: readonly T[]) =>
    [...rows].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  for (const kind of offered) {
    const got = candidates[kind] ?? []
    const breakdown = expected.breakdowns[kind]
    if (kind === 'cause') {
      differences(
        PROCESS_CAUSE_GROUPS.map((key) => ({ key, label: null, sub: null })),
        got,
        '$.candidates.cause',
        out,
      )
    } else if (kind === 'stage') {
      if (breakdown === undefined) continue
      differences(
        breakdown.rows.map((row) => ({
          key: row.key,
          label: row.label,
          sub: null,
          stage: row.stage,
        })),
        got,
        '$.candidates.stage',
        out,
      )
    } else if (kind === 'agent' || kind === 'model' || kind === 'system') {
      // An active agent, model or system filter narrows the platform calls the candidates read.
      if (breakdown === undefined || only === 'agent' || only === 'model' || only === 'system')
        continue
      differences(
        byKey(
          breakdown.rows.map((row) => ({
            key: row.key,
            label: row.label,
            sub: row.sub,
            ...(kind === 'model' && row.model !== undefined ? { model: row.model } : {}),
          })),
        ),
        byKey(got),
        `$.candidates.${kind}`,
        out,
      )
    } else {
      // A run attribute: every value of the scope before any filter.
      if (breakdown === undefined || only !== null) continue
      differences(
        byKey(
          breakdown.rows
            .filter((row) => row.key !== PLATFORM_ROW_KEY)
            .map((row) => ({
              key: row.key,
              label: null,
              sub: null,
              ...(row.userId === undefined ? {} : { userId: row.userId }),
            })),
        ),
        byKey(got),
        `$.candidates.${kind}`,
        out,
      )
    }
  }
  return out
}

async function summaryDifferences(env: Engines, item: SummaryCase): Promise<string[]> {
  const { actor, query } = item
  const position = positionOf({ type: query.type, capability: query.capability })
  const viewerScope = viewerScopeOf(actor)
  const [expected, actual] = await Promise.all([
    settle(env.oracle.summary(actor, query)),
    settle(env.projected.summary(actor, query)),
  ])
  // RFC-633 §8.4 (takeover review 2026-12-02, F-F2): a later page of the resolved alerts is read
  // by itself — the projection answers that page and nothing else (`resolvedAlertsOnly`), where
  // it used to compute the whole summary again for fifty rows. The oracle still computes its
  // whole summary; what the two must agree on is the page, and whose page it is.
  if (query.resolvedPage > 1) {
    const page = settledDifferences(expected, actual, (left, right) => {
      if ('job' in left || 'job' in right) return ['an answer was deferred to a statistic job']
      const oracle = left as ObservationSummary
      const projected = right as ObservationSummary
      const whose = (summary: ObservationSummary) => ({
        scope: summary.scope,
        viewerScope: summary.viewerScope,
        from: summary.from,
        to: summary.to,
        resolvedAlerts: summary.resolvedAlerts,
      })
      const out = differences(whose(oracle), whose(projected))
      if (projected.resolvedAlertsOnly !== true)
        out.push('$.resolvedAlertsOnly: a later page is answered by itself')
      if (projected.totals.units !== 0 || projected.trend.points.length > 0)
        out.push('$: a later page of alerts carries no numbers of its own')
      return out
    })
    return page.map((line) => `${item.label}: ${line}`)
  }
  const found = settledDifferences(expected, actual, (left, right) => {
    if ('job' in left || 'job' in right) return ['an answer was deferred to a statistic job']
    const oracle = left as ObservationSummary
    const projected = right as ObservationSummary
    const separate = ['coverage', 'candidates', 'identities', 'breakdowns']
    const out = differences(without(oracle, separate), without(projected, separate))
    // Every breakdown the projection returns, the oracle's (complete: same rows, same order).
    const dimensions = returnedDimensions(position, query, viewerScope)
    differences(
      Object.fromEntries(dimensions.map((dimension) => [dimension, oracle.breakdowns[dimension]])),
      projected.breakdowns,
      '$.breakdowns',
      out,
    )
    for (const dimension of OBSERVATION_DIMENSIONS)
      if (
        projected.breakdowns[dimension] !== undefined &&
        'rest' in projected.breakdowns[dimension]!
      )
        out.push(`$.breakdowns.${dimension}: a rest row is gone since RFC-633`)
    return out
  })
  if (expected.ok && actual.ok && expected.value !== null && actual.value !== null) {
    const oracle = expected.value as ObservationSummary
    const projected = actual.value as ObservationSummary
    if (!('job' in projected) && !('job' in oracle)) {
      // The projection's coverage: the history is complete; the version is the scope's.
      differences(await env.expectedCoverage(position), projected.coverage, '$.coverage', found)
      // The oracle's identities, and the owners the "only" candidates name.
      const named = new Set([
        ...oracle.identities.map((identity) => identity.id),
        ...(projected.candidates.owner ?? []).flatMap((candidate) =>
          candidate.userId === undefined ? [] : [candidate.userId],
        ),
      ])
      differences(
        viewerScope === 'all'
          ? env.data.identities.filter((identity) => named.has(identity.id))
          : [],
        projected.identities,
        '$.identities',
        found,
      )
      found.push(...candidateDifferences(position, query, viewerScope, oracle, projected))
    }
  }
  return found.map((line) => `${item.label}: ${line}`)
}

async function compareAll(env: Engines, cases: readonly SummaryCase[]): Promise<string[]> {
  const failures: string[] = []
  for (const item of cases) failures.push(...(await summaryDifferences(env, item)))
  return failures
}

/** Whole runs: every scope, window, time zone, comparison and visibility. */
function wholeRunCases(rng: Rng): SummaryCase[] {
  const cases: SummaryCase[] = []
  let turn = 0
  for (const position of POSITIONS) {
    for (const compare of ['off', 'period'] as const) {
      const actor = ACTORS[turn % ACTORS.length]!
      cases.push(
        summaryCase({
          actor,
          position,
          window: WINDOWS[turn % WINDOWS.length]!,
          tzOffset: TIME_ZONES[turn % TIME_ZONES.length]!,
          compare,
        }),
      )
      turn++
    }
  }
  // A version split of the review flow (three revisions), and of the fan flow (one).
  for (const split of [0, 1, 2, 3, 4]) {
    for (const actor of [admin, alice]) {
      cases.push(
        summaryCase({
          actor,
          position: { type: 'workflow', capability: rng.chance(0.8) ? 'wf-review' : 'wf-fan' },
          window: rng.pick(WINDOWS),
          tzOffset: rng.pick(TIME_ZONES),
          compare: 'version',
          split,
        }),
      )
    }
  }
  // Every week bucket in every time zone, everything and one capability.
  for (const tzOffset of TIME_ZONES)
    cases.push(
      summaryCase({
        actor: admin,
        position: rng.chance(0.5) ? {} : { type: 'workflow', capability: 'wf-review' },
        window: { from: NOW - 90 * DAY, to: NOW },
        tzOffset,
        compare: 'off',
      }),
    )
  return cases
}

/** "Only" filters of every kind, at every position that offers them, with every comparison. */
function onlyCases(rng: Rng, count: number): SummaryCase[] {
  const cases: SummaryCase[] = []
  const positions = POSITIONS.filter((position) => position.capability !== 'wf-nothing')
  // Each kind at least once, at the review flow (it offers all of them) and above it.
  for (const kind of [
    'stage',
    'agent',
    'model',
    'cause',
    'system',
    'origin',
    'owner',
    'version',
  ] as const) {
    const position: Position =
      kind === 'stage' || kind === 'version' ? { type: 'workflow', capability: 'wf-review' } : {}
    const choices = onlyChoices(position, admin).filter((choice) => choice.kind === kind)
    cases.push(
      summaryCase({
        actor: admin,
        position,
        window: { from: NOW - 30 * DAY, to: NOW },
        tzOffset: 480,
        compare: kind === 'version' ? 'period' : 'off',
        only: rng.pick(choices),
      }),
    )
  }
  while (cases.length < count) {
    const actor = rng.pick(ACTORS)
    const position = rng.pick(positions)
    const choices = onlyChoices(position, actor)
    if (choices.length === 0) continue
    const only = rng.pick(choices)
    const versionable =
      position.type === 'workflow' && position.capability !== undefined && only.kind !== 'version'
    const compare = rng.weighted<'off' | 'period' | 'version'>([
      ['off', 3],
      ['period', 2],
      ['version', versionable ? 2 : 0],
    ])
    cases.push(
      summaryCase({
        actor,
        position,
        window: rng.pick(WINDOWS),
        tzOffset: rng.pick(TIME_ZONES),
        compare,
        ...(compare === 'version' ? { split: rng.int(0, 4) } : {}),
        only,
      }),
    )
  }
  return cases
}

describeEachProvider('RFC-633 statistics oracle: the summary', (harness) => {
  test(
    'whole runs: every scope, window, time zone, comparison and visibility equals the in-memory engine',
    async () => {
      const env = await oracleOf(harness.db, WORLD)
      const failures = await compareAll(env, wholeRunCases(seededRandom(1)))
      expect(failures).toEqual([])
    },
    BUDGET_MS,
  )

  test(
    '"only" filters of every kind, with comparisons and both visibilities, equal the in-memory engine',
    async () => {
      const env = await oracleOf(harness.db, WORLD)
      const failures = await compareAll(env, onlyCases(seededRandom(2), 48))
      expect(failures).toEqual([])
    },
    BUDGET_MS,
  )

  test(
    'lazy breakdowns, pages of resolved alerts and refused requests agree with the in-memory engine',
    async () => {
      const env = await oracleOf(harness.db, WORLD)
      const rng = seededRandom(3)
      const cases: SummaryCase[] = []
      // Breakdowns asked one or two at a time: those, and stage and cause always.
      for (const position of [
        {},
        { type: 'workflow' as const },
        { type: 'workflow' as const, capability: 'wf-review' },
      ]) {
        for (const breakdowns of [
          ['agent'],
          ['model', 'owner'],
          ['type', 'system'],
          ['capability'],
          ['version', 'origin'],
        ] as const) {
          cases.push(
            summaryCase({
              actor: admin,
              position,
              window: rng.pick(WINDOWS),
              tzOffset: rng.pick(TIME_ZONES),
              compare: 'off',
              breakdowns,
            }),
          )
        }
      }
      // The second page of the resolved alerts: the same total, the next ones (none here).
      for (const resolvedPage of [1, 2, 3])
        cases.push(
          summaryCase({
            actor: rng.pick([admin, alice]),
            position: rng.pick([{}, { type: 'workflow' as const, capability: 'wf-review' }]),
            window: { from: NOW - 175 * DAY, to: NOW },
            tzOffset: 0,
            compare: 'off',
            resolvedPage,
          }),
        )
      // Refused alike (422): a stage outside one capability, an owner for an account that sees
      // only its own units, a version comparison above one capability, a model key that does not
      // parse, a version split that also keeps one version.
      cases.push(
        summaryCase({
          actor: admin,
          position: {},
          window: WINDOWS[3]!,
          tzOffset: 0,
          compare: 'off',
          only: { kind: 'stage', key: 'design' },
        }),
        summaryCase({
          actor: alice,
          position: {},
          window: WINDOWS[3]!,
          tzOffset: 0,
          compare: 'off',
          only: { kind: 'owner', key: 'alice' },
        }),
        summaryCase({
          actor: admin,
          position: { type: 'workflow' },
          window: WINDOWS[3]!,
          tzOffset: 0,
          compare: 'version',
          split: 2,
        }),
        summaryCase({
          actor: admin,
          position: {},
          window: WINDOWS[3]!,
          tzOffset: 0,
          compare: 'off',
          only: { kind: 'model', key: 'no-slash' },
        }),
        summaryCase({
          actor: admin,
          position: { type: 'workflow', capability: 'wf-review' },
          window: WINDOWS[3]!,
          tzOffset: 0,
          compare: 'version',
          split: 2,
          only: { kind: 'version', key: '2' },
        }),
      )
      const failures = await compareAll(env, cases)
      expect(failures).toEqual([])
    },
    BUDGET_MS,
  )
})
