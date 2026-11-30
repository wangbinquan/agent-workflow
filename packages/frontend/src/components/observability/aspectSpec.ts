// RFC-630 proposal §5.3 (design/RFC-630-observability-scope-aspect-navigation/) — what every
// aspect shows, as one table. Page components read it and never branch on an aspect themselves:
//
//   · the tiles (never more than six) and what the line under each says;
//   · the split charts ("…由什么组成") and the trend options;
//   · the columns of the "按…看" table per kind of dimension, the default dimension and sort;
//   · the metrics the stage overview may be coloured by.
//
// Two grains (proposal §4.4): at unit grain the numbers are about whole tasks and cases; at
// part grain (an "only" filter on a stage, agent, model, cause or system kind, or platform
// calls) about that part of each run. Rows of a dimension inside the run are always part grain,
// and they count executions for stages and causes, calls for agents, models and system work.
// The digital employee substitutes its merge rate for the two review rates of the quality tiles,
// and splits outcomes and delivery time its own way.
//
// Pure: no React, no i18n. Names come from `metricLabel` with the wording this module returns.
import {
  OBSERVATION_PART_KINDS,
  type ObservationAspect,
  type ObservationBy,
  type ObservationDimension,
  type ObservationGrain,
  type ObservationLevel,
  type ObservationMetricId,
  type ObservationTrendMetric,
  type ObservationType,
} from '@agent-workflow/shared'
import type { ObservationWording } from './observationFormat'

/** The scope an aspect is shown for. */
export interface AspectScope {
  readonly aspect: ObservationAspect
  readonly grain: ObservationGrain
  /** The scope's type; null above the type level. */
  readonly type: ObservationType | null
  readonly runsAre: 'executions' | 'calls'
  readonly level: ObservationLevel
}

/** Never more tiles than this on one aspect (proposal §5.2). */
export const OBSERVATION_MAX_TILES = 6

/** What the line under a metric tile says. */
export type TileDetail =
  /** The metric's own one-line definition. */
  | 'definition'
  /** The five classes of how units ended (成功 · 失败 · 已取消 · 已中断 · 进行中). */
  | 'statuses'
  /** The tokens behind a cost. */
  | 'tokens'
  /** Input, cache read, cache write and output. */
  | 'tokenClasses'
  /** Human gates, manual retries and operations, counted. */
  | 'interventions'
  /** "中位数；P90 为 …" of the lead time, of the run time, of gate waits, of review waits. */
  | 'leadP90'
  | 'runP90'
  | 'gateWaitP90'
  | 'reviewWaitP90'
  /** How many runs failed, how many were retried. */
  | 'failedRuns'
  | 'retries'

export type AspectTile =
  | {
      readonly kind: 'metric'
      readonly metric: ObservationMetricId
      readonly detail: TileDetail
      /** The overview's tiles each lead to their own aspect. */
      readonly go?: ObservationAspect
    }
  /** A number of "right now" (proposal §5.5), from the live endpoint, not the window. */
  | { readonly kind: 'live'; readonly live: 'waiting' | 'openAlerts' }
  /** The most frequent failure code of the part. */
  | { readonly kind: 'topFailureCode' }
  /** One digital employee: merged ÷ ended cases, from the employee's own summary. */
  | { readonly kind: 'mergeRate' }

const tile = (
  metric: ObservationMetricId,
  detail: TileDetail = 'definition',
  go?: ObservationAspect,
): AspectTile =>
  go === undefined ? { kind: 'metric', metric, detail } : { kind: 'metric', metric, detail, go }

type StatisticAspect = Exclude<ObservationAspect, 'records'>

/** Unit grain, proposal §5.3 "整次运行粒度". */
function unitTiles(scope: AspectScope): AspectTile[] {
  switch (scope.aspect as StatisticAspect) {
    case 'overview':
      return [
        tile('units', 'statuses', 'records'),
        tile('successRate', 'definition', 'quality'),
        tile('costNano', 'tokens', 'cost'),
        tile('leadP50', 'leadP90', 'time'),
        tile('waitShare', 'definition', 'human'),
        tile('runFailureRate', 'failedRuns', 'stability'),
      ]
    case 'cost':
      return [
        tile('costNano'),
        tile('tokens', 'tokenClasses'),
        tile('costNanoPerUnit'),
        tile('tokensPerUnit'),
        tile('wasteShare'),
        tile('systemShare'),
      ]
    case 'time':
      return [
        tile('leadP50'),
        tile('leadP90'),
        tile('flowEfficiency'),
        tile('waitShare'),
        tile('otherShare'),
      ]
    case 'quality':
      // One digital employee: its merge rate instead of the two review rates (proposal §5.3).
      // Above one employee there is no employee summary to read it from; the breakdown by
      // capability carries it as a column instead.
      return scope.type === 'digital-employee'
        ? [
            tile('successRate'),
            tile('firstPassRate'),
            ...(scope.level === 'capability' ? [{ kind: 'mergeRate' } as const] : []),
            tile('wasteShare'),
          ]
        : [
            tile('successRate'),
            tile('firstPassRate'),
            tile('reviewFirstPassRate'),
            tile('reviewRejectRate'),
            tile('wasteShare'),
          ]
    case 'human':
      return [
        { kind: 'live', live: 'waiting' },
        tile('interventionsPerUnit', 'interventions'),
        tile('waitShare'),
        tile('reviewWaitP50', 'reviewWaitP90'),
        tile('clarifyAnswerP50'),
      ]
    case 'stability':
      return [
        tile('runFailureRate', 'failedRuns'),
        tile('retryRate', 'retries'),
        tile('failedUnits'),
        tile('interruptedUnits'),
        { kind: 'live', live: 'openAlerts' },
      ]
  }
}

/**
 * Part grain, proposal §5.3 "运行里的一部分". Platform calls belong to no unit, so they have no
 * "units involved", no "runs per unit" and no rework (their every call is system work).
 */
function partTiles(scope: AspectScope): AspectTile[] {
  const units = scope.type !== 'platform'
  switch (scope.aspect as StatisticAspect) {
    case 'overview':
      return [
        ...(units ? [tile('units', 'definition', 'records')] : []),
        tile('runs', 'definition', 'records'),
        tile('costNano', 'tokens', 'cost'),
        tile('runMsP50', 'runP90', 'time'),
        tile('runFailureRate', 'failedRuns', 'stability'),
        ...(units ? [tile('wasteRunShare', 'definition', 'quality')] : []),
      ]
    case 'cost':
      return [
        tile('costNano'),
        tile('tokens', 'tokenClasses'),
        tile('costNanoPerRun'),
        ...(units ? [tile('wasteShare')] : []),
      ]
    case 'time':
      return [
        tile('runMsP50'),
        tile('runMsP90'),
        ...(units ? [tile('runsPerUnit')] : []),
        tile('runMsTotal'),
      ]
    case 'quality':
      return [tile('wasteRunShare'), tile('gateRejectRate'), tile('wasteShare')]
    case 'human':
      return [tile('gateRounds'), tile('gateWaitP50', 'gateWaitP90'), tile('gateRejectRate')]
    case 'stability':
      return [
        tile('runFailureRate', 'failedRuns'),
        tile('retryRate', 'retries'),
        { kind: 'topFailureCode' },
      ]
  }
}

/** The tiles of an aspect; the records aspect has none. */
export function aspectTiles(scope: AspectScope): readonly AspectTile[] {
  if (scope.aspect === 'records') return []
  return (scope.grain === 'part' ? partTiles(scope) : unitTiles(scope)).slice(
    0,
    OBSERVATION_MAX_TILES,
  )
}

/** How every name on an aspect is worded: by the scope's type, its runs and its grain. */
export function aspectWording(
  scope: Pick<AspectScope, 'type' | 'runsAre' | 'grain'>,
): ObservationWording {
  return { type: scope.type, runsAre: scope.runsAre, grain: scope.grain }
}

// --- the split charts ---------------------------------------------------------------------

/**
 * One split chart of an aspect:
 *   · `outcomes` — how the units of the window ended, in five classes;
 *   · `ended` — how the ended ones finished: first pass, succeeded after rework, failed, canceled;
 *   · `causes` — tokens by why the execution ran, with cost and the system-work kinds;
 *   · `time` — where the succeeded units' time went: running, each kind of waiting, the rest;
 *   · `runTime` — the duration of the part's runs by why they ran;
 *   · `gates` — waiting time by kind of human gate;
 *   · `failureCodes` — the most frequent failure codes;
 *   · `employeeOutcomes` / `employeeCycle` — one digital employee's own outcomes, and its delivery
 *     time split at the first duty region followed by where the time went (one card for both).
 */
export type SplitKind =
  | 'outcomes'
  | 'ended'
  | 'causes'
  | 'time'
  | 'runTime'
  | 'gates'
  | 'failureCodes'
  | 'employeeOutcomes'
  | 'employeeCycle'

export function aspectSplits(scope: {
  readonly aspect: ObservationAspect
  readonly grain: ObservationGrain
  /** The scope is one digital employee and its own summary is at hand. */
  readonly employee: boolean
}): readonly SplitKind[] {
  const part = scope.grain === 'part'
  switch (scope.aspect) {
    case 'overview':
      return part ? ['causes'] : ['outcomes']
    case 'cost':
      return ['causes']
    case 'time':
      if (part) return ['runTime']
      return scope.employee ? ['employeeCycle'] : ['time']
    case 'quality':
      if (part) return ['causes']
      return scope.employee ? ['employeeOutcomes'] : ['ended']
    case 'human':
      return ['gates']
    case 'stability':
      return ['failureCodes']
    case 'records':
      return []
  }
}

// --- the trend chart -----------------------------------------------------------------------

const UNIT_TRENDS: Readonly<Record<StatisticAspect, readonly ObservationTrendMetric[]>> = {
  overview: ['units', 'successRate', 'costNano'],
  cost: ['tokens', 'costNano', 'costNanoPerUnit', 'tokensPerUnit'],
  time: ['leadP50', 'waitShare'],
  quality: ['firstPassRate', 'successRate'],
  human: ['waitShare', 'interventionsPerUnit'],
  stability: ['runFailureRate', 'retryRate'],
}

const PART_TRENDS: Readonly<Record<StatisticAspect, readonly ObservationTrendMetric[]>> = {
  overview: ['runs', 'costNano', 'runFailureRate'],
  cost: ['tokens', 'costNano'],
  time: ['runMsP50'],
  quality: ['wasteRunShare'],
  human: ['gateRounds'],
  stability: ['runFailureRate', 'retryRate'],
}

/** The metrics the trend chart can show, the default first; `tokens` is stacked by class. */
export function aspectTrends(
  scope: Pick<AspectScope, 'aspect' | 'grain'>,
): readonly ObservationTrendMetric[] {
  if (scope.aspect === 'records') return []
  return (scope.grain === 'part' ? PART_TRENDS : UNIT_TRENDS)[scope.aspect]
}

// --- the "按…看" table ---------------------------------------------------------------------

/** A column of the breakdown table: a metric, or one of the few that are not one. */
export type BreakdownColumnId =
  | ObservationMetricId
  /** Share of the scope's cost (by tokens where calls are unpriced). */
  | 'costShare'
  /** Share of the scope's summed run time ("占全部时长"). */
  | 'runShare'
  /** The most frequent failure codes of the row. */
  | 'failureCodes'
  /** Review and confirmation rounds that ended in a decision ("评审与确认的轮次"). */
  | 'reviewRounds'
  /** The four token classes. */
  | 'input'
  | 'cacheRead'
  | 'cacheWrite'
  | 'output'

export const OBSERVATION_TOKEN_CLASSES = ['input', 'cacheRead', 'cacheWrite', 'output'] as const
export type ObservationTokenClass = (typeof OBSERVATION_TOKEN_CLASSES)[number]

const UNIT_COLUMNS: Readonly<Record<StatisticAspect, readonly BreakdownColumnId[]>> = {
  overview: [
    'units',
    'successRate',
    'leadP50',
    'waitShare',
    'firstPassRate',
    'costNanoPerUnit',
    'costNano',
  ],
  cost: [
    'units',
    'tokens',
    'costNano',
    'costShare',
    'tokensPerUnit',
    'costNanoPerUnit',
    'wasteShare',
  ],
  time: ['units', 'leadP50', 'leadP90', 'flowEfficiency', 'waitShare', 'otherShare'],
  quality: [
    'units',
    'successRate',
    'firstPassRate',
    'reviewFirstPassRate',
    'reviewRejectRate',
    'wasteShare',
  ],
  // "其它维度" of the human aspect; gate kinds and handlers have tables of their own.
  human: ['interventionsPerUnit', 'waitShare', 'reviewWaitP50', 'clarifyAnswerP50'],
  stability: [
    'units',
    'failedUnits',
    'interruptedUnits',
    'runFailureRate',
    'retryRate',
    'failureCodes',
  ],
}

const PART_COLUMNS: Readonly<Record<StatisticAspect, readonly BreakdownColumnId[]>> = {
  overview: ['units', 'runs', 'runFailureRate', 'runMsP50', 'tokens', 'costNano', 'costShare'],
  cost: ['runs', 'input', 'cacheRead', 'cacheWrite', 'output', 'tokens', 'costNano', 'costShare'],
  time: ['runs', 'runMsP50', 'runMsP90', 'runsPerUnit', 'runMsTotal', 'runShare'],
  quality: ['runs', 'wasteRunShare', 'gateRejectRate', 'reviewRounds'],
  human: ['gateRounds', 'gateWaitP50', 'gateWaitP90', 'gateRejectRate', 'gateWaitTotal'],
  stability: ['runs', 'failedRuns', 'runFailureRate', 'retries', 'failureCodes'],
}

/** The columns of a breakdown table, after the name, at the grain of its rows. */
export function breakdownColumns(
  aspect: ObservationAspect,
  grain: ObservationGrain,
): readonly BreakdownColumnId[] {
  if (aspect === 'records') return []
  return (grain === 'part' ? PART_COLUMNS : UNIT_COLUMNS)[aspect]
}

/** The human aspect "按人工门的种类": rounds, wait, P90, wait total, reject rate. */
export const GATE_KIND_COLUMNS = [
  'gateRounds',
  'gateWaitP50',
  'gateWaitP90',
  'gateWaitTotal',
  'gateRejectRate',
] as const satisfies readonly ObservationMetricId[]

/** The human aspect "按处理人": rounds handled, comments, answers, response time. */
export const HANDLER_COLUMNS = ['decisions', 'comments', 'answers', 'responseP50'] as const
export type HandlerColumn = (typeof HANDLER_COLUMNS)[number]

/** Tables whose totals add up to the cost tile carry a totals row (proposal §5.3). */
export function breakdownHasTotals(aspect: ObservationAspect): boolean {
  return aspect === 'cost'
}

/** Rows of a dimension inside the run are always part grain (design §5.5). */
export function breakdownRowGrain(
  dimension: ObservationDimension,
  scopeGrain: ObservationGrain,
): ObservationGrain {
  return (OBSERVATION_PART_KINDS as readonly string[]).includes(dimension) ? 'part' : scopeGrain
}

/**
 * What the rows of a breakdown count: stages and causes count executions, agents, models and
 * system work count calls (proposal §4.4); position and run-attribute rows count what the scope
 * counts.
 */
export function breakdownRunsAre(
  dimension: ObservationDimension,
  scopeRunsAre: 'executions' | 'calls',
): 'executions' | 'calls' {
  if (scopeRunsAre === 'calls') return 'calls'
  if (dimension === 'agent' || dimension === 'model' || dimension === 'system') return 'calls'
  return 'executions'
}

/** The wording of a breakdown table's headers. */
export function breakdownWording(
  dimension: ObservationDimension,
  context: {
    readonly grain: ObservationGrain
    readonly runsAre: 'executions' | 'calls'
    readonly type: ObservationType | null
  },
): ObservationWording {
  return {
    type: context.type,
    grain: breakdownRowGrain(dimension, context.grain),
    runsAre: breakdownRunsAre(dimension, context.runsAre),
  }
}

const UNIT_SORT: Readonly<Record<StatisticAspect, BreakdownColumnId>> = {
  overview: 'units',
  cost: 'costNano',
  time: 'leadP50',
  quality: 'successRate',
  human: 'waitShare',
  stability: 'runFailureRate',
}

const PART_SORT: Readonly<Record<StatisticAspect, BreakdownColumnId>> = {
  overview: 'runs',
  cost: 'costNano',
  time: 'runMsP50',
  quality: 'wasteRunShare',
  human: 'gateRounds',
  stability: 'runFailureRate',
}

/**
 * The column a breakdown is sorted by at first, largest first: the aspect's main metric
 * (proposal §5.2). Stages and causes are not sorted at first: they are never cut, and they keep
 * the definition's order (a wrapper above what runs inside it) and the order of the cause groups.
 */
export function breakdownDefaultSort(
  aspect: ObservationAspect,
  dimension: ObservationDimension,
  grain: ObservationGrain,
): BreakdownColumnId | null {
  if (aspect === 'records' || dimension === 'stage' || dimension === 'cause') return null
  return (breakdownRowGrain(dimension, grain) === 'part' ? PART_SORT : UNIT_SORT)[aspect]
}

const BY_PREFERENCE: Readonly<Record<StatisticAspect, readonly ObservationBy[]>> = {
  overview: ['type', 'capability', 'stage', 'agent', 'model'],
  cost: ['type', 'capability', 'stage', 'model', 'agent'],
  time: ['type', 'capability', 'stage', 'agent', 'model'],
  quality: ['type', 'capability', 'stage', 'agent', 'model'],
  // "人卡在哪": the human aspect opens on the kinds of human gate (proposal §12 story 4).
  human: ['gate', 'type', 'capability', 'stage', 'agent'],
  stability: ['type', 'capability', 'stage', 'agent', 'model'],
}

/** The dimension a breakdown opens on: the aspect's first preference that is offered here. */
export function defaultBreakdown(
  aspect: ObservationAspect,
  choices: readonly ObservationBy[],
): ObservationBy | null {
  if (aspect === 'records') return null
  return BY_PREFERENCE[aspect].find((by) => choices.includes(by)) ?? choices[0] ?? null
}

/**
 * The dimension the "按…看" card shows: the one in the address when this scope offers it, else
 * the aspect's default. RFC-633 §8.4: the summary request asks for the same one
 * (`observationLazyBreakdowns`), so the card and the request never disagree.
 */
export function shownBreakdown(
  aspect: ObservationAspect,
  choices: readonly ObservationBy[],
  by: ObservationBy | undefined,
): ObservationBy | null {
  if (choices.length === 0) return null
  return by !== undefined && choices.includes(by)
    ? by
    : (defaultBreakdown(aspect, choices) ?? choices[0]!)
}

// --- the cards every scope of an aspect has ------------------------------------------------------

/**
 * The cards of an aspect besides the tiles, the split, the trend, the stage overview and the
 * breakdown (proposal §5.2 item 5, §5.5, §5.6, §6.1); the type-specific cards are
 * `CapabilityCards`'s.
 */
export interface AspectCards {
  /** "Right now" above the tiles: the strip (overview) or the waiting list (human). */
  readonly now: 'strip' | 'waiting' | null
  /** The workgroup's mode, directly above the tiles of one workgroup (overview). */
  readonly scopeFacts: boolean
  /** The improvement hints, under the tiles. */
  readonly hints: boolean
  /** The actual spend inside the window, by call time (cost). */
  readonly actual: boolean
  /** Open alerts and alerts resolved in the window (stability). */
  readonly alerts: boolean
}

const NO_CARDS: AspectCards = {
  now: null,
  scopeFacts: false,
  hints: false,
  actual: false,
  alerts: false,
}

const ASPECT_CARDS: Readonly<Record<ObservationAspect, AspectCards>> = {
  overview: { ...NO_CARDS, now: 'strip', scopeFacts: true, hints: true },
  cost: { ...NO_CARDS, actual: true },
  time: NO_CARDS,
  quality: NO_CARDS,
  human: { ...NO_CARDS, now: 'waiting' },
  stability: { ...NO_CARDS, alerts: true },
  records: NO_CARDS,
}

export function aspectCards(aspect: ObservationAspect): AspectCards {
  return ASPECT_CARDS[aspect]
}

// --- the stage overview ----------------------------------------------------------------------

const STAGE_COLOR: Readonly<Record<ObservationAspect, readonly ObservationMetricId[]>> = {
  overview: ['runMsP50', 'costNano', 'runFailureRate', 'runs'],
  cost: ['costNano', 'tokens', 'wasteShare', 'costNanoPerRun'],
  time: ['runMsP50', 'runMsP90', 'runsPerUnit', 'runMsTotal'],
  quality: ['gateRejectRate', 'wasteRunShare', 'wasteShare'],
  human: ['gateWaitP50', 'gateRounds', 'gateRejectRate', 'gateWaitTotal'],
  stability: ['runFailureRate', 'retryRate', 'failedRuns'],
  records: [],
}

/**
 * The metrics the stage overview may be coloured by in an aspect, the default first.
 * All are read from a stage row's measures with `observationMetricValue`. Only one workflow,
 * workgroup or digital employee has a stage overview (an agent task has a single stage).
 */
export function stageColorMetrics(
  aspect: ObservationAspect,
  type: ObservationType | null,
): readonly ObservationMetricId[] {
  if (type !== 'workflow' && type !== 'workgroup' && type !== 'digital-employee') return []
  return STAGE_COLOR[aspect]
}
