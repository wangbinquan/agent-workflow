// RFC-371 v2 §3.4 / §6 — pure display rules of run observation: token totals, and CNY /
// duration labels that never show an unknown price or an incomplete usage as an exact zero.
//
// RFC-630 §9.5 (design/RFC-630-observability-scope-aspect-navigation/design.md) — this
// is the one formatting module of the observation page: percentages, decimals, counts,
// abbreviated and full numbers, costs, the three duration forms and their spread, where the
// time went, one date-time format, the names of runtimes and of system work, the names of the
// metrics in the wording of the scope, `metricText` that formats any metric by its kind, and
// `metricDelta` that states a change in percentage points for rates and in percent otherwise.
// `null` always means "no sample" and is shown as a dash, never as zero.
import type {
  ObservationCall,
  ObservationCostState,
  ObservationGrain,
  ObservationLabel,
  ObservationMetricId,
  ObservationType,
  ObservationUsage,
  ProcessGateKind,
  ProcessStat,
} from '@agent-workflow/shared'
import {
  OBSERVATION_METRIC_BETTER,
  OBSERVATION_RATE_METRICS,
  PROCESS_GATE_KINDS,
  formatObservationAmount,
  formatObservationCny,
  observationBuiltinProtocol,
} from '@agent-workflow/shared'
import type { MetricDelta } from '@/components/MetricTile'
import type { SegmentedBarPart, VizFill } from '@/components/SegmentedBar'
import { formatDurationMs } from '@/lib/duration'

export type Translate = (key: string, options?: Record<string, unknown>) => string

export const DASH = '—'

/** input + cache read + cache write + output (reasoning is part of output). */
export function tokenTotal(
  usage: Pick<ObservationUsage, 'input' | 'cacheRead' | 'cacheWrite' | 'output'>,
): number {
  return usage.input + usage.cacheRead + usage.cacheWrite + usage.output
}

// --- points in time ---------------------------------------------------------------------

/**
 * A point in time with its year, to the minute: the "as of" time of the page, the start of a
 * unit in a picker, when a text theme analysis was made. The page writes every date and time
 * through the functions of this section, so it shows one format.
 */
export function dateTime(at: number, language: string): string {
  return new Date(at).toLocaleString(language, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/**
 * The same format without the year, for table cells and the ruler of the whole course; the call
 * table adds the seconds, since one task's calls are often seconds apart.
 */
export function shortDateTime(
  at: number,
  language: string,
  options: { readonly seconds?: boolean } = {},
): string {
  return new Date(at).toLocaleString(language, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    ...(options.seconds === true ? { second: '2-digit' as const } : {}),
  })
}

/**
 * RFC-633: the time of day, for "更新于 hh:mm:ss" (with the seconds) and "统计于 hh:mm"; a moment of
 * another day than `now` keeps its month and day, so it cannot be read as today.
 */
export function clockTime(
  at: number,
  language: string,
  options: { readonly seconds?: boolean; readonly now?: number } = {},
): string {
  const day = new Date(at)
  const today = new Date(options.now ?? Date.now())
  const sameDay =
    day.getFullYear() === today.getFullYear() &&
    day.getMonth() === today.getMonth() &&
    day.getDate() === today.getDate()
  if (!sameDay) return shortDateTime(at, language, options)
  return day.toLocaleTimeString(language, {
    hour: '2-digit',
    minute: '2-digit',
    ...(options.seconds === true ? { second: '2-digit' as const } : {}),
  })
}

/** A day of the same format, for ranges of days. */
export function calendarDate(at: number, language: string): string {
  return new Date(at).toLocaleDateString(language, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
}

/** CNY of one call or model row by its cost state. */
export function callCost(
  call: Pick<ObservationCall, 'costNano'> & { readonly costState: ObservationCostState },
  t: Translate,
): string {
  switch (call.costState) {
    case 'none':
      return DASH
    case 'priced':
      return formatObservationCny(call.costNano)
    case 'partial':
      return t('observation.cost.from', { cost: formatObservationCny(call.costNano) })
    case 'unpriced':
      return t('observation.cost.unpriced')
  }
}

/** RFC-630: a kind of system work, named as Settings › 系统 Agent names it, or the raw kind. */
export function systemWorkLabel(kind: string | null | undefined, t: Translate): string {
  if (kind === null || kind === undefined || kind === '') return DASH
  return t(`observation.systemWork.${kind}`, { defaultValue: kind })
}

/**
 * The one name of a runtime: its registration's name, or the built-in runtime of its protocol (a
 * call made without a registration, the pricing line kept for it). Used by the call table, the
 * breakdown by model and Settings › 运行时 › Token 成本; the text belongs to the pricing vocabulary.
 */
export function runtimeLabel(
  row: {
    /** A registration id, or `builtin:<protocol>`. */
    readonly runtimeId: string | null
    readonly runtimeName: string | null
    readonly protocol: string
    /** Set where the caller already knows the runtime is the built-in one of its protocol. */
    readonly builtin?: boolean
  },
  t: Translate,
): string {
  const builtin = row.builtin === true ? row.protocol : observationBuiltinProtocol(row.runtimeId)
  if (builtin !== null) return t('observationPricing.builtinRuntime', { protocol: builtin })
  return row.runtimeName ?? row.protocol
}

// --- numbers ---------------------------------------------------------------------------

/** A plain name, or both languages for names that come from an employee type. */
export function labelText(label: ObservationLabel, language: string): string {
  if (typeof label === 'string') return label
  return language.startsWith('en') ? label['en-US'] : label['zh-CN']
}

export function percent(value: number | null | undefined): string {
  return value === null || value === undefined ? DASH : `${Math.round(value * 100)}%`
}

/** A small decimal such as "rounds per task": one fraction digit, no trailing zero. */
export function decimal(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined) return DASH
  const factor = 10 ** digits
  return String(Math.round(value * factor) / factor)
}

export function count(value: number | null | undefined, language: string): string {
  return value === null || value === undefined
    ? DASH
    : new Intl.NumberFormat(language).format(value)
}

/** A whole number with every digit, for call tables: 12,400 rather than 12.4K. */
export function fullNumber(value: number | null | undefined, language: string): string {
  return value === null || value === undefined
    ? DASH
    : new Intl.NumberFormat(language, { maximumFractionDigits: 0 }).format(value)
}

/** Tokens in a compact form: 950, 12.4K, 2.9M. Exact values are in the call tables. */
export function tokens(value: number | null | undefined): string {
  if (value === null || value === undefined) return DASH
  const trim = (text: string) => text.replace(/\.0+$|(\.\d*?)0+$/, '$1')
  if (value >= 1e6) return `${trim((value / 1e6).toFixed(value >= 1e7 ? 1 : 2))}M`
  if (value >= 1e3) return `${trim((value / 1e3).toFixed(value >= 1e5 ? 0 : 1))}K`
  return String(Math.round(value))
}

/**
 * An amount added up over calls: to the fen from one yuan up, exact below it
 * (`formatObservationAmount`). One call keeps its exact cost (`callCost`).
 */
export function cost(nano: number | null | undefined): string {
  return nano === null || nano === undefined ? DASH : formatObservationAmount(nano)
}

/**
 * A cost that may rest on calls without a price, by run observation's own rule: unpriced
 * tokens never read as free. Nothing priced reads "unpriced"; a part priced reads as a
 * lower bound ("¥x 起").
 */
export function pricedCost(
  nano: number | null | undefined,
  unpriced: boolean,
  t: Translate,
): string {
  if (nano === null || nano === undefined) return DASH
  if (!unpriced) return formatObservationAmount(nano)
  return nano === 0
    ? t('observation.cost.unpriced')
    : t('observation.cost.from', { cost: formatObservationAmount(nano) })
}

/** "3 分", "1 小时 20 分", "2 天 4 小时" (proposal §7). */
export function duration(ms: number | null | undefined, t: Translate): string {
  if (ms === null || ms === undefined) return DASH
  const token = formatDurationMs(Math.round(ms))
  return t(`observation.duration.${token.key}`, token.opts)
}

/** "median / P90" of a duration distribution; the P90 only when it adds something. */
export function durationSpread(stat: ProcessStat, t: Translate): string {
  if (stat.p50 === null) return DASH
  return stat.p90 === null || stat.n < 2
    ? duration(stat.p50, t)
    : t('observation.duration.spread', { p50: duration(stat.p50, t), p90: duration(stat.p90, t) })
}

// --- where the time went ------------------------------------------------------------------

/**
 * The fill of each kind of waiting. Colour follows the kind of wait, never its
 * rank in one subject, so the same wait is the same colour on every page. There
 * are fewer colours than kinds, so a colour is shared only by kinds of different
 * capability types: workflows wait on review and clarify, workgroups on clarify,
 * completion, delivery and plan confirmation, digital employees on review and
 * clarify of their tools, approval and blocks. Within one type every kind has its
 * own colour; only a view that mixes types can hold two kinds of one colour, and
 * then the later one joins the hatched part of other waiting (`coloredWaits`).
 */
const WAIT_FILL: Readonly<Record<ProcessGateKind, VizFill>> = {
  review: 'cat-2',
  delivery: 'cat-2',
  clarify: 'cat-3',
  completion: 'cat-4',
  approval: 'cat-4',
  'plan-confirm': 'cat-5',
  blocked: 'cat-5',
}

/** The part of a time split that holds the kinds of waiting with no colour of their own. */
export const OTHER_WAITS_PART = 'other-waits'

export interface TimeSplitLike {
  readonly autoMs: number | null
  readonly waits: readonly { readonly kind: ProcessGateKind; readonly ms: number }[]
  readonly otherMs: number | null
}

/**
 * Which kinds of waiting get a colour of their own among these splits. Decided once for
 * everything that shares a legend — every row of a table — so one colour never means two
 * kinds of waiting in the same view.
 */
export function coloredWaits(splits: readonly TimeSplitLike[]): {
  readonly colored: ReadonlySet<ProcessGateKind>
  /** Kinds of waiting here that found no colour, in gate order: they share the hatched part. */
  readonly folded: readonly ProcessGateKind[]
} {
  const present = new Set(splits.flatMap((split) => split.waits.map((wait) => wait.kind)))
  const taken = new Set<VizFill>(['cat-1'])
  const colored = new Set<ProcessGateKind>()
  const folded: ProcessGateKind[] = []
  for (const kind of PROCESS_GATE_KINDS) {
    if (!present.has(kind)) continue
    const fill = WAIT_FILL[kind]
    if (taken.has(fill)) folded.push(kind)
    else {
      taken.add(fill)
      colored.add(kind)
    }
  }
  return { colored, folded }
}

/** "等待其他人工门（…）": the hatched part, naming the kinds of waiting it holds. */
function otherWaitsLabel(kinds: readonly ProcessGateKind[], t: Translate): string {
  return t('observation.split.time.otherWaits', {
    kinds: kinds
      .map((kind) => t(`observation.gate.${kind}`))
      .join(t('observation.page.listSeparator')),
  })
}

/**
 * Where a unit's time went, as the parts of one bar: running, each kind of waiting, the rest.
 * `scheme` is the colour assignment shared with the other bars under the same legend; a bar
 * on its own decides for itself. Waiting is never counted as queueing: a kind without a colour
 * of its own goes to the hatched part of other waiting, so the waiting parts always add up to
 * the waiting share, and the muted part is only queueing and interruptions.
 */
export function timeParts(
  split: TimeSplitLike,
  t: Translate,
  scheme: ReturnType<typeof coloredWaits> = coloredWaits([split]),
): SegmentedBarPart[] {
  const parts: SegmentedBarPart[] = []
  const folded: { readonly kind: ProcessGateKind; readonly ms: number }[] = []
  if (split.autoMs !== null) {
    parts.push({
      key: 'auto',
      label: t('observation.split.time.auto'),
      amount: split.autoMs,
      valueText: duration(split.autoMs, t),
      fill: 'cat-1',
    })
  }
  for (const wait of split.waits) {
    if (!scheme.colored.has(wait.kind)) {
      folded.push(wait)
      continue
    }
    parts.push({
      key: wait.kind,
      label: t(`observation.wait.${wait.kind}`),
      amount: wait.ms,
      valueText: duration(wait.ms, t),
      fill: WAIT_FILL[wait.kind],
    })
  }
  if (folded.length > 0) {
    const ms = folded.reduce((sum, wait) => sum + wait.ms, 0)
    parts.push({
      key: OTHER_WAITS_PART,
      label: otherWaitsLabel(
        PROCESS_GATE_KINDS.filter((kind) => folded.some((wait) => wait.kind === kind)),
        t,
      ),
      amount: ms,
      valueText: duration(ms, t),
      fill: 'wait',
    })
  }
  const other = split.otherMs ?? 0
  if (other > 0 || parts.length === 0) {
    parts.push({
      key: 'other',
      label: t('observation.split.time.other'),
      amount: other,
      valueText: duration(other, t),
      fill: 'other',
    })
  }
  return parts
}

/** The legend of several bars drawn with one scheme: every part any of them shows, once, in bar order. */
export function timeLegend(
  splits: readonly TimeSplitLike[],
  t: Translate,
  scheme: ReturnType<typeof coloredWaits> = coloredWaits(splits),
): SegmentedBarPart[] {
  const byKey = new Map<string, SegmentedBarPart>()
  for (const split of splits)
    for (const part of timeParts(split, t, scheme))
      if (!byKey.has(part.key))
        // The legend names every kind the hatched part holds anywhere under it.
        byKey.set(
          part.key,
          part.key === OTHER_WAITS_PART
            ? { ...part, label: otherWaitsLabel(scheme.folded, t) }
            : part,
        )
  const rank = (key: string) =>
    key === 'auto'
      ? -1
      : key === OTHER_WAITS_PART
        ? PROCESS_GATE_KINDS.length
        : key === 'other'
          ? PROCESS_GATE_KINDS.length + 1
          : PROCESS_GATE_KINDS.indexOf(key as ProcessGateKind)
  return [...byKey.values()].sort((a, b) => rank(a.key) - rank(b.key))
}

// --- metrics (RFC-630) ------------------------------------------------------------------

/** How a metric is written: a rate, a duration, tokens, a cost, a count, or a mean count. */
export type ObservationMetricKind = 'rate' | 'duration' | 'tokens' | 'cost' | 'count' | 'mean'

export const OBSERVATION_METRIC_KIND = {
  units: 'count',
  succeededUnits: 'count',
  failedUnits: 'count',
  canceledUnits: 'count',
  interruptedUnits: 'count',
  activeUnits: 'count',
  successRate: 'rate',
  costNano: 'cost',
  tokens: 'tokens',
  calls: 'count',
  costNanoPerUnit: 'cost',
  tokensPerUnit: 'tokens',
  costNanoPerRun: 'cost',
  leadP50: 'duration',
  leadP90: 'duration',
  flowEfficiency: 'rate',
  waitShare: 'rate',
  otherShare: 'rate',
  firstPassRate: 'rate',
  reviewFirstPassRate: 'rate',
  reviewRejectRate: 'rate',
  gateRejectRate: 'rate',
  wasteShare: 'rate',
  wasteRunShare: 'rate',
  systemShare: 'rate',
  interventionsPerUnit: 'mean',
  gateRounds: 'count',
  gateWaitP50: 'duration',
  gateWaitP90: 'duration',
  gateWaitTotal: 'duration',
  reviewWaitP50: 'duration',
  reviewWaitP90: 'duration',
  clarifyAnswerP50: 'duration',
  runs: 'count',
  runsPerUnit: 'mean',
  failedRuns: 'count',
  retries: 'count',
  interruptedRuns: 'count',
  runFailureRate: 'rate',
  retryRate: 'rate',
  runMsP50: 'duration',
  runMsP90: 'duration',
  runMsTotal: 'duration',
} as const satisfies Record<ObservationMetricId, ObservationMetricKind>

/** Metrics whose name differs when the runs are calls (proposal §4.4): `callLabel` / `callDetail`. */
export const OBSERVATION_CALL_WORDED_METRICS: ReadonlySet<ObservationMetricId> = new Set([
  'costNanoPerRun',
  'wasteRunShare',
  'runs',
  'runsPerUnit',
  'failedRuns',
  'runFailureRate',
  'retryRate',
  'runMsP50',
  'runMsP90',
  'runMsTotal',
])

/** Metrics whose name differs for a part of each run: `partLabel` / `partDetail`. */
export const OBSERVATION_PART_WORDED_METRICS: ReadonlySet<ObservationMetricId> = new Set([
  'units',
  'gateRejectRate',
  'wasteShare',
  'gateRounds',
])

/** What a scope's runs are called: tasks, cases (交办), or both. */
export type ObservationNoun = 'task' | 'case' | 'both'

export function unitNoun(type: ObservationType | null | undefined): ObservationNoun {
  if (type === 'digital-employee') return 'case'
  if (type === 'workflow' || type === 'workgroup' || type === 'agent') return 'task'
  return 'both'
}

/** The `{{noun}}` and `{{per}}` of the scope's type, for any sentence that counts its runs. */
export function scopeWords(
  type: ObservationType | null | undefined,
  t: Translate,
): { readonly noun: string; readonly per: string } {
  const noun = unitNoun(type)
  return { noun: t(`observation.scope.noun.${noun}`), per: t(`observation.scope.per.${noun}`) }
}

/** How a metric is named in this scope: its type, whether runs are calls, the grain. */
export interface ObservationWording {
  readonly type?: ObservationType | null
  readonly runsAre?: 'executions' | 'calls'
  readonly grain?: ObservationGrain
}

function metricWord(
  id: ObservationMetricId,
  field: 'Label' | 'Detail',
  t: Translate,
  wording: ObservationWording,
): string {
  const variant =
    wording.grain === 'part' && OBSERVATION_PART_WORDED_METRICS.has(id)
      ? 'part'
      : wording.runsAre === 'calls' && OBSERVATION_CALL_WORDED_METRICS.has(id)
        ? 'call'
        : null
  const key = variant === null ? field.toLowerCase() : `${variant}${field}`
  return t(`observation.metric.${id}.${key}`, scopeWords(wording.type, t))
}

/** The one name of a metric: tiles, table headers and trend options all use it. */
export function metricLabel(
  id: ObservationMetricId,
  t: Translate,
  wording: ObservationWording = {},
): string {
  return metricWord(id, 'Label', t, wording)
}

/** The one-line definition shown under a tile or in a column header's description. */
export function metricDetail(
  id: ObservationMetricId,
  t: Translate,
  wording: ObservationWording = {},
): string {
  return metricWord(id, 'Detail', t, wording)
}

/** Any metric written by its kind; no sample is a dash. */
export function metricText(
  id: ObservationMetricId,
  value: number | null | undefined,
  t: Translate,
  options: { readonly unpriced?: boolean; readonly language?: string } = {},
): string {
  if (value === null || value === undefined) return DASH
  switch (OBSERVATION_METRIC_KIND[id]) {
    case 'rate':
      return percent(value)
    case 'duration':
      return duration(value, t)
    case 'tokens':
      return tokens(value)
    case 'cost':
      return pricedCost(value, options.unpriced === true, t)
    case 'count':
      return count(value, options.language ?? 'zh-CN')
    case 'mean':
      return decimal(value)
  }
}

/** One fraction digit below ten, whole numbers above: "2.6", "14". */
function changeAmount(value: number): string {
  return value >= 10 ? String(Math.round(value)) : decimal(value, 1)
}

/**
 * The change line of a metric against its baseline: percentage points for rates
 * (`OBSERVATION_RATE_METRICS`), percent for everything else, and whether the
 * movement is an improvement (`OBSERVATION_METRIC_BETTER`; counts and the system
 * work share get a direction without a verdict). Nothing is shown without a
 * baseline, or when the change rounds away.
 */
export function metricDelta(
  id: ObservationMetricId,
  value: number | null | undefined,
  baseline: number | null | undefined,
  t: Translate,
  mode: 'period' | 'version' = 'period',
): MetricDelta | null {
  if (value === null || value === undefined || baseline === null || baseline === undefined)
    return null
  if (value === baseline) return null
  const direction = value > baseline ? 'up' : 'down'
  const better = OBSERVATION_METRIC_BETTER[id]
  const tone = better === 'neutral' ? 'neutral' : better === direction ? 'good' : 'bad'
  let amount: string
  if (OBSERVATION_RATE_METRICS.has(id)) {
    const points = changeAmount(Math.abs(value - baseline) * 100)
    if (points === '0') return null
    amount = `${t(`observation.compare.delta.${direction}`)} ${t('observation.compare.delta.points', { value: points })}`
  } else if (baseline === 0) {
    amount = t('observation.compare.delta.fromZero')
  } else {
    const share = changeAmount((Math.abs(value - baseline) / Math.abs(baseline)) * 100)
    if (share === '0') return null
    amount = `${t(`observation.compare.delta.${direction}`)} ${t('observation.compare.delta.percent', { value: share })}`
  }
  const basis = t(`observation.compare.delta.${mode}`)
  const judged =
    tone === 'neutral'
      ? ''
      : t('observation.compare.delta.judged', {
          verdict: t(`observation.compare.verdict.${tone === 'good' ? 'better' : 'worse'}`),
        })
  return { direction, tone, text: `${amount} · ${basis}${judged}` }
}
