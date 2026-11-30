// RFC-630 §9.1 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the
// address of the run-observation page, and the one definition of a link into it.
//
// Everything the page shows is in the URL (proposal §5.1): the scope (type › capability ›
// task or case), the "only" filter, the aspect, the time (a preset, or a custom start and
// end), the comparison, the "break down by" dimension, the kind of human gate, and the
// search, filter, sort, column set and page of the records. Every field is validated on its
// own: an invalid one is dropped (or replaced by its default) without touching the others,
// and parameters the page does not know — the old `tab`, `task`, `kind`, `subject`, `view` —
// are never read. Entries from other pages and jumps inside the page all build their search
// through `observationLink` or the three `with…` transitions, which run the same validator.
import {
  OBSERVATION_ASPECTS,
  OBSERVATION_ONLY_KINDS,
  OBSERVATION_TYPES,
  OBSERVATION_UNIT_FILTERS,
  OBSERVATION_UNIT_SORTS,
  OBSERVATION_MAX_WINDOW_MS,
  PROCESS_CAUSE_GROUPS,
  PROCESS_GATE_KINDS,
  isObservationPartKind,
  observationDimensionsOf,
  observationGrain,
  observationLevel,
  observationOnlyAllowed,
  parseObservationModelKey,
  type ObservationAspect,
  type ObservationBy,
  type ObservationGrain,
  type ObservationOnly,
  type ObservationOnlyKind,
  type ObservationPosition,
  type ObservationType,
  type ObservationUnitFilter,
  type ObservationUnitSort,
  type ObservationViewerScope,
  type ProcessGateKind,
} from '@agent-workflow/shared'

// --- vocabulary of the address --------------------------------------------------------

export const OBSERVATION_RANGE_PRESETS = ['24h', '7d', '30d', '90d'] as const
export type ObservationRangePreset = (typeof OBSERVATION_RANGE_PRESETS)[number]
export const OBSERVATION_SEARCH_RANGES = [...OBSERVATION_RANGE_PRESETS, 'custom'] as const
export type ObservationSearchRange = (typeof OBSERVATION_SEARCH_RANGES)[number]
export const OBSERVATION_DEFAULT_RANGE: ObservationRangePreset = '30d'

const HOUR_MS = 3_600_000
export const OBSERVATION_RANGE_MS: Readonly<Record<ObservationRangePreset, number>> = {
  '24h': 24 * HOUR_MS,
  '7d': 7 * 24 * HOUR_MS,
  '30d': 30 * 24 * HOUR_MS,
  '90d': 90 * 24 * HOUR_MS,
}

export const OBSERVATION_COMPARE_PARAMS = ['period', 'version'] as const
export type ObservationCompareParam = (typeof OBSERVATION_COMPARE_PARAMS)[number]

/** Column sets of the unit table (proposal §5.7): 概要, 用量, 过程. */
export const OBSERVATION_COLUMN_SETS = ['summary', 'usage', 'process'] as const
export type ObservationColumnSet = (typeof OBSERVATION_COLUMN_SETS)[number]

/** `cost` sorts by cost, largest first; `cost:asc` the other way round. */
export type ObservationSortParam = ObservationUnitSort | `${ObservationUnitSort}:asc`

/**
 * A type alias, not an interface: the router, `MetricTile`'s link and the validator all take a
 * search as a plain record, and only an alias is assignable to one.
 */
export type ObservationSearch = {
  readonly aspect: ObservationAspect
  readonly range: ObservationSearchRange
  /** Milliseconds; only with `range: 'custom'`. */
  readonly from?: number
  readonly to?: number
  readonly type?: ObservationType
  /** A capability id; `-` for units without a source; a system-work kind under `platform`. */
  readonly cap?: string
  /** A task id or a case id. */
  readonly unit?: string
  /** `<kind>:<key>`, split at the first colon. */
  readonly only?: string
  readonly compare?: ObservationCompareParam
  /** With `compare: 'version'`: the revision that starts the current group. */
  readonly split?: number
  /** Absent: the aspect's default dimension. */
  readonly by?: ObservationBy
  /** Absent: the first kind of human gate the scope has. */
  readonly gate?: ProcessGateKind
  readonly q?: string
  readonly status?: Exclude<ObservationUnitFilter, 'all'>
  readonly sort?: ObservationSortParam
  readonly cols?: ObservationColumnSet
  /** From 1; absent on the first page. */
  readonly page?: number
}

export const OBSERVATION_DEFAULT_SEARCH: ObservationSearch = {
  aspect: 'overview',
  range: OBSERVATION_DEFAULT_RANGE,
}

// --- parsing ------------------------------------------------------------------------------

const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max ? value : undefined

/** A number, or a string of digits: `Number()` alone would read '', null or [] as 0. */
function wholeNumber(value: unknown, max: number): number | undefined {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d{1,16}$/.test(value)
        ? Number(value)
        : Number.NaN
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= max ? parsed : undefined
}

const oneOf = <T extends string>(values: readonly T[], value: unknown): T | undefined =>
  values.includes(value as T) ? (value as T) : undefined

/** Whether a key is a value its kind can take at all (the position is checked separately). */
function validOnlyKey(kind: ObservationOnlyKind, key: string): boolean {
  if (key.trim() === '' || key.length > 600) return false
  switch (kind) {
    case 'cause':
      return (PROCESS_CAUSE_GROUPS as readonly string[]).includes(key)
    case 'model':
      return parseObservationModelKey(key) !== null
    case 'version':
      return /^\d{1,9}$/.test(key)
    default:
      return true
  }
}

/** `<kind>:<key>` split at the first colon; null when either half is not valid. */
export function parseObservationOnly(value: unknown): ObservationOnly | null {
  if (typeof value !== 'string') return null
  const at = value.indexOf(':')
  if (at <= 0) return null
  const kind = oneOf(OBSERVATION_ONLY_KINDS, value.slice(0, at))
  const key = value.slice(at + 1)
  return kind !== undefined && validOnlyKey(kind, key) ? { kind, key } : null
}

export function observationOnlyParam(only: ObservationOnly): string {
  return `${only.kind}:${only.key}`
}

function validCustom(from: number | undefined, to: number | undefined): boolean {
  return (
    from !== undefined && to !== undefined && to > from && to - from <= OBSERVATION_MAX_WINDOW_MS
  )
}

function parseSort(value: unknown): ObservationSortParam | undefined {
  if (typeof value !== 'string') return undefined
  const [key, direction, ...rest] = value.split(':')
  const sort = oneOf(OBSERVATION_UNIT_SORTS, key)
  if (sort === undefined || rest.length > 0) return undefined
  if (direction === undefined || direction === 'desc') return sort === 'start' ? undefined : sort
  return direction === 'asc' ? `${sort}:asc` : undefined
}

/** The sort of the unit table; every column starts with the largest (newest) first. */
export function observationSortOf(search: Pick<ObservationSearch, 'sort'>): {
  readonly sort: ObservationUnitSort
  readonly direction: 'asc' | 'desc'
} {
  if (search.sort === undefined) return { sort: 'start', direction: 'desc' }
  const [key, direction] = search.sort.split(':')
  return { sort: key as ObservationUnitSort, direction: direction === 'asc' ? 'asc' : 'desc' }
}

/** The URL form of a sort; the default (newest first) is no parameter. */
export function observationSortParam(sort: {
  readonly sort: ObservationUnitSort
  readonly direction: 'asc' | 'desc'
}): ObservationSortParam | undefined {
  if (sort.direction === 'asc') return `${sort.sort}:asc`
  return sort.sort === 'start' ? undefined : sort.sort
}

export function observationPositionOf(
  search: Pick<ObservationSearch, 'type' | 'cap' | 'unit'>,
): ObservationPosition {
  return { type: search.type ?? null, capability: search.cap ?? null, unit: search.unit ?? null }
}

export function observationOnlyOf(search: Pick<ObservationSearch, 'only'>): ObservationOnly | null {
  return search.only === undefined ? null : parseObservationOnly(search.only)
}

/** The time fields of a search, for links inside the page that keep the time range. */
export function observationTimeOf(
  search: Pick<ObservationSearch, 'range' | 'from' | 'to'>,
): Pick<ObservationSearch, 'range' | 'from' | 'to'> {
  return search.range === 'custom' && search.from !== undefined && search.to !== undefined
    ? { range: 'custom', from: search.from, to: search.to }
    : { range: search.range }
}

/**
 * The time of a search and the comparison that can go with it into another capability's scope: a
 * comparison with the previous period travels (a task opened from here and left upwards arrives
 * at its capability still compared); a split at a revision belongs to one capability and stays.
 */
export function observationTimeAndPeriodOf(
  search: Pick<ObservationSearch, 'range' | 'from' | 'to' | 'compare'>,
): Pick<ObservationSearch, 'range' | 'from' | 'to' | 'compare'> {
  return search.compare === 'period'
    ? { ...observationTimeOf(search), compare: 'period' }
    : observationTimeOf(search)
}

// --- "break down by" ------------------------------------------------------------------------

/**
 * The "按…看" options of an aspect, in display order (proposal §4.3): the position
 * dimensions, the units themselves (cost, above the unit level), the dimensions inside
 * and about the runs, then the two dimensions of human gates (human aspect, whole runs;
 * the handler only for viewers who may see every task). System work is broken down in
 * the cost aspect only; the records aspect has no breakdown.
 */
export function breakdownChoices(
  aspect: ObservationAspect,
  position: ObservationPosition,
  only: ObservationOnly | null,
  viewerScope: ObservationViewerScope,
  grain: ObservationGrain,
): readonly ObservationBy[] {
  if (aspect === 'records') return []
  const level = observationLevel(position)
  const dimensions = observationDimensionsOf(position, only, viewerScope).filter(
    (dimension) => dimension !== 'system' || aspect === 'cost',
  )
  const placed = (dimension: ObservationBy) => dimension === 'type' || dimension === 'capability'
  const choices: ObservationBy[] = dimensions.filter(placed)
  // The units of a part are not ranked: a unit row carries the whole unit's cost.
  if (aspect === 'cost' && level !== 'unit' && position.type !== 'platform' && grain === 'unit')
    choices.push('unit')
  choices.push(...dimensions.filter((dimension) => !placed(dimension)))
  if (aspect === 'human' && grain === 'unit') {
    choices.push('gate')
    if (viewerScope === 'all') choices.push('handler')
  }
  return choices
}

/**
 * proposal §4.3 — whether clicking a breakdown row narrows the scope. Type, capability and
 * unit rows move the position and keep the "only" filter. Rows of the other dimensions set
 * the "only" filter, so they are clickable only while none is active (with one active they
 * show both conditions at once). Gate kinds and handlers are never clickable.
 */
export function rowDrillable(dimension: ObservationBy, only: ObservationOnly | null): boolean {
  switch (dimension) {
    case 'type':
    case 'capability':
    case 'unit':
      return true
    case 'gate':
    case 'handler':
      return false
    default:
      return only === null
  }
}

// --- the validator ---------------------------------------------------------------------------

/**
 * The page's search from a raw URL search. `viewerScope` drops what only viewers who may read
 * every task are offered (the owner filter, the handler breakdown); the route validates with
 * `'all'` and the page re-applies the validator once the server has said `'own'`.
 */
export function validateObservationSearch(
  raw: Record<string, unknown>,
  viewerScope: ObservationViewerScope = 'all',
): ObservationSearch {
  const aspect = oneOf(OBSERVATION_ASPECTS, raw.aspect) ?? 'overview'

  // Time: a custom range needs both ends, the end after the start, at most 366 days.
  let range = oneOf(OBSERVATION_SEARCH_RANGES, raw.range) ?? OBSERVATION_DEFAULT_RANGE
  const customFrom = wholeNumber(raw.from, Number.MAX_SAFE_INTEGER)
  const customTo = wholeNumber(raw.to, Number.MAX_SAFE_INTEGER)
  const custom = range === 'custom' && validCustom(customFrom, customTo)
  if (range === 'custom' && !custom) range = OBSERVATION_DEFAULT_RANGE

  // Position: a capability and a unit each need a type; platform calls have no units.
  const type = oneOf(OBSERVATION_TYPES, raw.type)
  const cap = type === undefined ? undefined : text(raw.cap, 200)
  const unit = type === undefined || type === 'platform' ? undefined : text(raw.unit, 200)
  const position: ObservationPosition = {
    type: type ?? null,
    capability: cap ?? null,
    unit: unit ?? null,
  }
  const level = observationLevel(position)

  // Comparison: a version split only inside one workflow or employee. One unit keeps the
  // comparison of the level above it in the address — it has no time range, so nothing there
  // reads it or sends it — and going back up restores it.
  const compareRaw = oneOf(OBSERVATION_COMPARE_PARAMS, raw.compare)
  const split = wholeNumber(raw.split, 999_999_999)
  const above = observationLevel({ ...position, unit: null })
  const versionable = above === 'capability' && (type === 'workflow' || type === 'digital-employee')
  const compare =
    compareRaw === 'version'
      ? versionable && split !== undefined
        ? 'version'
        : undefined
      : compareRaw

  // Only: where the position offers it; never a version while splitting at a version.
  let only = parseObservationOnly(raw.only)
  if (only !== null && !observationOnlyAllowed(position, only.kind, viewerScope)) only = null
  if (only !== null && only.kind === 'version' && compare === 'version') only = null

  const grain = observationGrain(position, only)
  const by = oneOf(breakdownChoices(aspect, position, only, viewerScope, grain), raw.by)
  const gate =
    aspect === 'human' && type !== 'platform' ? oneOf(PROCESS_GATE_KINDS, raw.gate) : undefined

  // Records: the unit table (whole runs above one unit) has search, filter, sort and
  // columns; the call tables (one unit, a part, platform calls) only pages.
  const unitTable = aspect === 'records' && level !== 'unit' && grain === 'unit'
  const q = unitTable ? text(raw.q, 200)?.trim() : undefined
  const statusRaw = unitTable ? oneOf(OBSERVATION_UNIT_FILTERS, raw.status) : undefined
  const status = statusRaw === 'all' ? undefined : statusRaw
  const sort = unitTable ? parseSort(raw.sort) : undefined
  const colsRaw = unitTable ? oneOf(OBSERVATION_COLUMN_SETS, raw.cols) : undefined
  // The process columns are type-specific: there is no such set across every type.
  const cols = colsRaw === 'process' && level === 'all' ? undefined : colsRaw
  const pageRaw = aspect === 'records' ? wholeNumber(raw.page, 100_000) : undefined
  const page = pageRaw !== undefined && pageRaw >= 2 ? pageRaw : undefined

  return {
    aspect,
    range,
    ...(custom ? { from: customFrom, to: customTo } : {}),
    ...(type === undefined ? {} : { type }),
    ...(cap === undefined ? {} : { cap }),
    ...(unit === undefined ? {} : { unit }),
    ...(only === null ? {} : { only: observationOnlyParam(only) }),
    ...(compare === undefined ? {} : { compare }),
    ...(compare === 'version' ? { split } : {}),
    ...(by === undefined ? {} : { by }),
    ...(gate === undefined ? {} : { gate }),
    ...(q === undefined ? {} : { q }),
    ...(status === undefined ? {} : { status }),
    ...(sort === undefined ? {} : { sort }),
    ...(cols === undefined ? {} : { cols }),
    ...(page === undefined ? {} : { page }),
  }
}

// --- transitions -------------------------------------------------------------------------------

function withoutPage(search: ObservationSearch): Record<string, unknown> {
  const { page: _page, ...rest } = search
  return rest
}

/**
 * Move to another place in the scope tree. The aspect, the time and the "only" filter stay
 * when they are still valid there (proposal §4.3); the page starts again at 1.
 */
export function withPosition(
  search: ObservationSearch,
  position: ObservationPosition,
  viewerScope: ObservationViewerScope = 'all',
): ObservationSearch {
  const { type: _type, cap: _cap, unit: _unit, ...rest } = withoutPage(search)
  return validateObservationSearch(
    {
      ...rest,
      ...(position.type === null ? {} : { type: position.type }),
      ...(position.capability === null ? {} : { cap: position.capability }),
      ...(position.unit === null ? {} : { unit: position.unit }),
    },
    viewerScope,
  )
}

/**
 * Set or clear the "only" filter. Choosing a version while splitting at a version ends the
 * split: the newer choice wins.
 */
export function withOnly(
  search: ObservationSearch,
  only: ObservationOnly | null,
  viewerScope: ObservationViewerScope = 'all',
): ObservationSearch {
  const { only: _only, ...rest } = withoutPage(search)
  const next: Record<string, unknown> =
    only === null ? rest : { ...rest, only: observationOnlyParam(only) }
  if (only?.kind === 'version' && next.compare === 'version') {
    delete next.compare
    delete next.split
  }
  return validateObservationSearch(next, viewerScope)
}

/** Switch the aspect; the scope and the time stay (proposal §5.1). */
export function withAspect(
  search: ObservationSearch,
  aspect: ObservationAspect,
  viewerScope: ObservationViewerScope = 'all',
): ObservationSearch {
  return validateObservationSearch({ ...withoutPage(search), aspect }, viewerScope)
}

/** A new aspect, scope or filter starts at the top of the page; a new page of a table does not. */
export function scrollResets(prev: ObservationSearch, next: ObservationSearch): boolean {
  return (
    prev.aspect !== next.aspect ||
    prev.type !== next.type ||
    prev.cap !== next.cap ||
    prev.unit !== next.unit ||
    prev.only !== next.only
  )
}

// --- time ----------------------------------------------------------------------------------------

/**
 * The time window of the statistics. A preset is `[anchor − length, anchor)`; a custom range is
 * `[from, min(to, anchor))` — an end later than now counts as now. A custom range that lies
 * wholly in the future falls back to the last 30 days, and `future` says so.
 */
export function observationWindow(
  search: Pick<ObservationSearch, 'range' | 'from' | 'to'>,
  anchor: number,
): { readonly from: number; readonly to: number; readonly future: boolean } {
  if (search.range === 'custom' && search.from !== undefined && search.to !== undefined) {
    const to = Math.min(search.to, anchor)
    if (search.from < to) return { from: search.from, to, future: false }
    return {
      from: anchor - OBSERVATION_RANGE_MS[OBSERVATION_DEFAULT_RANGE],
      to: anchor,
      future: true,
    }
  }
  const preset = search.range === 'custom' ? OBSERVATION_DEFAULT_RANGE : search.range
  return { from: anchor - OBSERVATION_RANGE_MS[preset], to: anchor, future: false }
}

/**
 * RFC-633 §7.1: the statistics of a task or case are kept until 366 days after it ended (one that
 * has not ended is kept). A window is read against that period at its anchor.
 */
export const OBSERVATION_RETENTION_MS = 366 * 24 * HOUR_MS

export type ObservationRetention = 'inside' | 'clipped' | 'outside'

/**
 * Where a window lies against the retention period at `now` (proposal §4.2): wholly before it —
 * its numbers are gone; starting before it — it is counted from the retention's start, and the
 * page says so; inside it.
 */
export function observationRetentionOf(
  window: { readonly from: number; readonly to: number },
  now: number,
): ObservationRetention {
  const start = now - OBSERVATION_RETENTION_MS
  if (window.to <= start) return 'outside'
  return window.from < start ? 'clipped' : 'inside'
}

/** A custom range is typed to the minute: within this of a preset it is that preset. */
const PRESET_TOLERANCE_MS = 60_000

/**
 * RFC-633 proposal §4.2: a custom range that is one of the presets — it ends now (or later, which
 * counts as now) and is as long as the preset, to the minute — is shown as that preset, live.
 * Null for any other range.
 */
export function observationPresetOf(
  from: number,
  to: number,
  now: number,
): ObservationRangePreset | null {
  if (to < now - PRESET_TOLERANCE_MS) return null
  const span = Math.min(to, now) - from
  return (
    OBSERVATION_RANGE_PRESETS.find(
      (preset) => Math.abs(span - OBSERVATION_RANGE_MS[preset]) <= PRESET_TOLERANCE_MS,
    ) ?? null
  )
}

export const OBSERVATION_RANGE_ERRORS = [
  'observation.range.error.invalid',
  'observation.range.error.order',
  'observation.range.error.tooLong',
] as const
export type ObservationRangeError = (typeof OBSERVATION_RANGE_ERRORS)[number]

/** A `datetime-local` text (local time) as a timestamp, as `priceDraft.ts` reads one; NaN if unreadable. */
export function observationDateTimeOf(value: string): number {
  return value.trim() === '' ? Number.NaN : new Date(value).getTime()
}

/** A timestamp as the `datetime-local` text of the same minute in local time. */
export function observationDateTimeText(at: number): string {
  const date = new Date(at)
  const two = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(
    date.getHours(),
  )}:${two(date.getMinutes())}`
}

/**
 * The custom range typed into the time row (proposal §5.1): both ends readable; the end, which
 * counts as now when it is later than now, after the start; at most 366 days. The end is kept as
 * typed, so a range that reaches into the future grows with every refresh until it ends.
 */
export function customRangeOf(
  fromText: string,
  toText: string,
  now: number,
):
  | { readonly ok: true; readonly from: number; readonly to: number }
  | { readonly ok: false; readonly error: ObservationRangeError } {
  const from = observationDateTimeOf(fromText)
  const to = observationDateTimeOf(toText)
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0)
    return { ok: false, error: 'observation.range.error.invalid' }
  if (Math.min(to, now) <= from) return { ok: false, error: 'observation.range.error.order' }
  if (to - from > OBSERVATION_MAX_WINDOW_MS)
    return { ok: false, error: 'observation.range.error.tooLong' }
  return { ok: true, from, to }
}

// --- links ---------------------------------------------------------------------------------------

/** Where a link into the page lands: a place in the scope tree, a filter, an aspect, a time. */
export interface ObservationLinkTarget {
  readonly type?: ObservationType | null
  readonly capability?: string | null
  readonly unit?: string | null
  readonly only?: ObservationOnly | null
  readonly aspect?: ObservationAspect
  readonly range?: ObservationSearchRange
  readonly from?: number
  readonly to?: number
  readonly compare?: ObservationCompareParam
  readonly split?: number
  readonly by?: ObservationBy
  readonly gate?: ProcessGateKind
  readonly status?: ObservationUnitFilter
}

/**
 * The one link into the page, for `<Link {...observationLink(…)}>` and `navigate(…)`: every
 * entry (sidebar, capability pages, task and case pages, the node drawer, the agent page) and
 * every jump inside the page. The search always passes through the validator, so a link never
 * carries what the target cannot show.
 */
export function observationLink(
  target: ObservationLinkTarget = {},
  viewerScope: ObservationViewerScope = 'all',
) {
  const raw: Record<string, unknown> = {
    aspect: target.aspect,
    range: target.range,
    from: target.from,
    to: target.to,
    type: target.type ?? undefined,
    cap: target.capability ?? undefined,
    unit: target.unit ?? undefined,
    only: target.only ? observationOnlyParam(target.only) : undefined,
    compare: target.compare,
    split: target.split,
    by: target.by,
    gate: target.gate,
    status: target.status,
  }
  return {
    to: '/observability' as const,
    search: validateObservationSearch(raw, viewerScope),
  }
}

/** Whether the "only" filter of a search narrows to a part of each run. */
export function observationPartFilter(search: Pick<ObservationSearch, 'only'>): boolean {
  const only = observationOnlyOf(search)
  return only !== null && isObservationPartKind(only.kind)
}
