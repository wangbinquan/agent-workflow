// RFC-630 §5.3 / §5.5 (design/RFC-630-observability-scope-aspect-navigation/design.md) —
// calls that belong to no task (platform calls) in a breakdown computed from the units alone.
//
// `breakdownOf` reads platform calls one dimension at a time: with an "only" filter on an
// agent, a model or a system kind it cannot narrow them by that filter and by the row's own
// value at once. Under such a filter the platform calls of the scope "everything" are read
// already narrowed to it (the call store filters by agent and system kind, and splits a model's
// own share by kind), and added here row by row, by the key each dimension gives them. The same
// function builds every breakdown of the type "platform calls", which has no units at all.
//
// Platform calls carry only sums (usage, call counts and, when runs are calls, runs), never
// units, statuses or duration samples, so adding them to a finished row is exact: the rows of a
// dimension plus `rest` still add up to the totals.

import {
  OBSERVATION_BREAKDOWN_ROWS,
  PROCESS_CAUSE_GROUPS,
  processSystemWorkOfCall,
  type ObservationBreakdown,
  type ObservationBreakdownRow,
  type ObservationDimension,
  type ObservationMeasures,
} from '@agent-workflow/shared'
import { PLATFORM_ROW_KEY } from './breakdown'
import {
  PLATFORM_MEASURES,
  addPlatformSamples,
  emptySamples,
  measuresOf,
  type PlatformCallTotals,
  type PlatformCalls,
} from './measures'
import { addTokenClasses } from './model'

/** Platform calls as one set of measures: no units, only sums. */
export function platformMeasuresOf(rows: readonly PlatformCallTotals[]): ObservationMeasures {
  const samples = emptySamples()
  addPlatformSamples(samples, rows, PLATFORM_MEASURES)
  return measuresOf(samples, PLATFORM_MEASURES)
}

const tokenSum = (row: PlatformCallTotals) =>
  row.tokens.input + row.tokens.cacheRead + row.tokens.cacheWrite + row.tokens.output

/**
 * Platform calls added to a finished set of measures, the way `addPlatformSamples` adds them to
 * samples: usage and call counts always, runs (and the runs of the `system` cause) when runs
 * are calls. Exact, because nothing else is touched.
 */
export function addPlatformMeasures(
  measures: ObservationMeasures,
  rows: readonly PlatformCallTotals[],
  runsAre: 'executions' | 'calls',
): ObservationMeasures {
  if (rows.length === 0) return measures
  let tokens = measures.tokens
  let costNano = measures.costNano
  let calls = measures.calls
  let endedCalls = measures.endedCalls
  let failedCalls = measures.failedCalls
  let incompleteCalls = measures.incompleteCalls
  let unpricedCalls = measures.unpricedCalls
  const runs = { ...measures.runs }
  const system = new Map(
    measures.system.map((entry) => [
      entry.kind,
      { tokens: entry.tokens, costNano: entry.costNano, calls: entry.calls },
    ]),
  )
  let causeTokens = 0
  let causeCost = 0
  let causeRuns = 0
  let causeMs = 0
  for (const row of rows) {
    const rowTokens = tokenSum(row)
    tokens = addTokenClasses(tokens, row.tokens)
    costNano += row.costNano
    calls += row.calls
    endedCalls += row.endedCalls
    failedCalls += row.failedCalls
    incompleteCalls += row.incompleteCalls
    unpricedCalls += row.unpricedCalls
    causeTokens += rowTokens
    causeCost += row.costNano
    if (runsAre === 'calls') {
      causeRuns += row.calls
      causeMs += row.durationMs
      runs.count += row.calls
      runs.ended += row.endedCalls
      runs.failed += row.failedCalls
    }
    if (row.systemKind === undefined) continue
    const kind = processSystemWorkOfCall(row.systemKind)
    const entry = system.get(kind) ?? { tokens: 0, costNano: 0, calls: 0 }
    entry.tokens += rowTokens
    entry.costNano += row.costNano
    entry.calls += row.calls
    system.set(kind, entry)
  }
  return {
    ...measures,
    tokens,
    costNano,
    calls,
    endedCalls,
    failedCalls,
    incompleteCalls,
    unpricedCalls,
    runs,
    // The duration total covers the calls the count covers (`causeMs` is added only when runs
    // are calls); the median and the P90 stay those of the units.
    runMs: { ...measures.runMs, total: measures.runMs.total + causeMs },
    causes: measures.causes.map((cause) =>
      cause.cause === 'system'
        ? {
            ...cause,
            tokens: cause.tokens + causeTokens,
            costNano: cause.costNano + causeCost,
            runs: cause.runs + causeRuns,
            activeMs: cause.activeMs + causeMs,
          }
        : cause,
    ),
    // Ordered as `measuresOf` orders them.
    system: [...system]
      .map(([kind, value]) => ({ kind, ...value }))
      .filter((entry) => entry.tokens > 0 || entry.costNano > 0 || entry.calls > 0)
      .sort(
        (a, b) => b.tokens - a.tokens || b.costNano - a.costNano || a.kind.localeCompare(b.kind),
      ),
  }
}

/** What a new row of platform calls carries besides its measures. */
type PlatformRowMeta = Omit<ObservationBreakdownRow, 'key' | 'drill' | 'measures'>

interface Contribution {
  readonly rows: PlatformCallTotals[]
  readonly meta: PlatformRowMeta
}

const kindOf = (row: PlatformCallTotals) => processSystemWorkOfCall(row.systemKind ?? row.key)

/**
 * The platform calls of one dimension by the key of the row they belong to: the type and the
 * rows by origin and owner are one row of everything, a capability and a system kind are the
 * kind the calls were recorded with, the cause is `system`, agents and models are their own.
 */
export function platformContributions(
  platform: PlatformCalls,
  dimension: ObservationDimension,
): Map<string, Contribution> {
  const result = new Map<string, Contribution>()
  const add = (key: string, row: PlatformCallTotals, meta: PlatformRowMeta) => {
    const entry = result.get(key)
    if (entry) entry.rows.push(row)
    else result.set(key, { rows: [row], meta })
  }
  const none: PlatformRowMeta = { label: null, sub: null }
  switch (dimension) {
    case 'type':
    case 'origin':
    case 'owner':
      for (const row of platform.byKind)
        add(dimension === 'type' ? 'platform' : PLATFORM_ROW_KEY, row, none)
      break
    case 'cause':
      for (const row of platform.byKind) add('system', row, none)
      break
    case 'capability':
      for (const row of platform.byKind) {
        const kind = kindOf(row)
        add(`platform:${kind}`, row, {
          label: null,
          sub: 'platform',
          capability: { type: 'platform', id: kind, name: null, deleted: false },
        })
      }
      break
    case 'system':
      for (const row of platform.byKind) add(kindOf(row), row, none)
      break
    case 'agent':
      for (const row of platform.byAgent) add(row.key, row, { label: row.label, sub: null })
      break
    case 'model':
      for (const row of platform.byModel)
        add(row.key, row, {
          label: row.model === undefined || row.model.model === '' ? null : row.model.model,
          sub: row.model?.runtimeName ?? null,
          ...(row.model === undefined ? {} : { model: row.model }),
        })
      break
    case 'stage':
    case 'version':
      break
  }
  return result
}

/** Keys of these dimensions are never a unit's: a platform row is always a row of its own. */
const PLATFORM_ONLY_KEYS: ReadonlySet<ObservationDimension> = new Set([
  'type',
  'capability',
  'origin',
  'owner',
])

const nothing = (rows: readonly PlatformCallTotals[]) =>
  rows.every((row) => row.calls === 0 && row.costNano === 0 && tokenSum(row) === 0)

const causeOrder = (key: string) => {
  const index = (PROCESS_CAUSE_GROUPS as readonly string[]).indexOf(key)
  return index < 0 ? PROCESS_CAUSE_GROUPS.length : index
}

/**
 * RFC-630 §5.5 — a breakdown with the platform calls (already narrowed to the active "only"
 * part, if any) added. A row of the same key takes them; a key no row has becomes a row of its
 * own, unless rows were merged into `rest` and the key may be among them, in which case `rest`
 * takes them. Rows are ordered as `breakdownOf` orders them; should new rows pass the row limit,
 * the cheapest new rows are merged into `rest`, so the rows plus `rest` still add up.
 */
export function withPlatformRows(input: {
  readonly breakdown: ObservationBreakdown
  readonly dimension: ObservationDimension
  readonly platform: PlatformCalls
  /** What the rows count as runs (the spec they were measured with). */
  readonly runsAre: 'executions' | 'calls'
  /** Any "only" filter is active: rows inside the run cannot be drilled into. */
  readonly filtered: boolean
}): ObservationBreakdown {
  const { breakdown, dimension } = input
  const contributions = platformContributions(input.platform, dimension)
  if (contributions.size === 0) return breakdown
  const drill = dimension === 'type' || dimension === 'capability' || !input.filtered
  const rows = [...breakdown.rows]
  const position = new Map(rows.map((row, index) => [row.key, index]))
  let rest = breakdown.rest
  const fresh = new Set<string>()
  for (const [key, { rows: parts, meta }] of contributions) {
    if (nothing(parts)) continue
    const at = position.get(key)
    if (at !== undefined) {
      const row = rows[at]!
      rows[at] = { ...row, measures: addPlatformMeasures(row.measures, parts, input.runsAre) }
      continue
    }
    if (rest !== null && !PLATFORM_ONLY_KEYS.has(dimension)) {
      rest = { rows: rest.rows, measures: addPlatformMeasures(rest.measures, parts, input.runsAre) }
      continue
    }
    fresh.add(key)
    position.set(key, rows.length)
    rows.push({ key, drill, measures: platformMeasuresOf(parts), ...meta })
  }
  // Cause rows are never cut and keep the order of the six groups (stages get no platform calls).
  if (dimension === 'cause') {
    rows.sort((a, b) => causeOrder(a.key) - causeOrder(b.key))
    return { ...breakdown, rows, rest }
  }
  rows.sort(
    (a, b) =>
      b.measures.costNano - a.measures.costNano ||
      b.measures.units - a.measures.units ||
      a.key.localeCompare(b.key),
  )
  while (rows.length > OBSERVATION_BREAKDOWN_ROWS) {
    let index = rows.length - 1
    while (index >= 0 && !fresh.has(rows[index]!.key)) index--
    if (index < 0) break
    const [moved] = rows.splice(index, 1)
    const parts = contributions.get(moved!.key)!.rows
    rest =
      rest === null
        ? { rows: 1, measures: platformMeasuresOf(parts) }
        : {
            rows: rest.rows + 1,
            measures: addPlatformMeasures(rest.measures, parts, input.runsAre),
          }
  }
  return { ...breakdown, rows, rest }
}

/** A breakdown with no row yet: what the type "platform calls" starts from. */
export function emptyBreakdown(dimension: ObservationDimension): ObservationBreakdown {
  return { dimension, rows: [], rest: null, countsAdditive: dimension !== 'model' }
}
