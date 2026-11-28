// RFC-630 §9.1 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the address
// of the run-observation page (components/observability/observationSearch.ts).
//
// Locks: every field of the URL is validated on its own and an invalid one is dropped or
// replaced by its default; the "only" filter is offered exactly where proposal §4.3 offers it;
// a custom time range needs both ends, the end after the start and at most 366 days, and one
// that lies wholly in the future falls back to the last 30 days; the old parameters (`tab`,
// `task`, `kind`, `subject`, `view`) are ignored while same-named ones follow the new rules;
// the three transitions keep what is still valid and start the page again; every entry of
// proposal §9 builds a link that survives the validator unchanged; and the "按…看" options and
// the click rule of breakdown rows follow proposal §4.3 for every aspect, level and grain.
import { describe, expect, test } from 'vitest'
import { observationRequests } from '../src/components/observability/observationClient'
import { observationArgs } from '../src/components/observability/observationQueries'
import {
  OBSERVATION_ONLY_KINDS,
  type ObservationOnly,
  type ObservationOnlyKind,
  type ObservationPosition,
  type ObservationType,
} from '@agent-workflow/shared'
import {
  breakdownChoices,
  customRangeOf,
  observationDateTimeText,
  observationLink,
  observationOnlyOf,
  observationPositionOf,
  observationSortOf,
  observationSortParam,
  observationTimeOf,
  observationWindow,
  parseObservationOnly,
  rowDrillable,
  scrollResets,
  validateObservationSearch,
  withAspect,
  withOnly,
  withPosition,
  type ObservationSearch,
} from '../src/components/observability/observationSearch'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const validate = validateObservationSearch

const pos = (
  type: ObservationType | null,
  capability: string | null = null,
  unit: string | null = null,
): ObservationPosition => ({ type, capability, unit })

describe('RFC-630 address: defaults and each field on its own', () => {
  test('an empty address is everything › overview over the last 30 days', () => {
    expect(validate({})).toEqual({ aspect: 'overview', range: '30d' })
  })

  test('aspect and preset range: valid values stay, anything else is the default', () => {
    expect(validate({ aspect: 'cost', range: '7d' })).toEqual({ aspect: 'cost', range: '7d' })
    expect(validate({ aspect: 'storage', range: '1y' })).toEqual({
      aspect: 'overview',
      range: '30d',
    })
    expect(validate({ aspect: 'records', range: '24h' }).range).toBe('24h')
    expect(validate({ range: '90d' }).range).toBe('90d')
  })

  test('a custom range needs both ends, the end after the start and at most 366 days', () => {
    const from = Date.UTC(2026, 10, 1)
    expect(validate({ range: 'custom', from, to: from + DAY })).toEqual({
      aspect: 'overview',
      range: 'custom',
      from,
      to: from + DAY,
    })
    // URL values arrive as digit strings as well as numbers.
    expect(validate({ range: 'custom', from: String(from), to: String(from + DAY) })).toMatchObject(
      { range: 'custom', from, to: from + DAY },
    )
    expect(validate({ range: 'custom', from, to: from + 366 * DAY }).range).toBe('custom')
    for (const raw of [
      { range: 'custom', from, to: from },
      { range: 'custom', from, to: from - HOUR },
      { range: 'custom', from, to: from + 366 * DAY + 1 },
      { range: 'custom', from },
      { range: 'custom', to: from },
      { range: 'custom', from: 'yesterday', to: from },
      { range: 'custom', from: -5, to: from },
    ])
      expect(validate(raw)).toEqual({ aspect: 'overview', range: '30d' })
    // The ends are read only for a custom range.
    expect(validate({ range: '7d', from, to: from + DAY })).toEqual({
      aspect: 'overview',
      range: '7d',
    })
  })

  test('a range wholly in the future is a valid address; the window falls back (below)', () => {
    const from = Date.UTC(2100, 0, 1)
    expect(validate({ range: 'custom', from, to: from + DAY }).range).toBe('custom')
  })

  test('position: a capability and a unit each need a type; platform calls have no units', () => {
    expect(validate({ type: 'workflow' })).toMatchObject({ type: 'workflow' })
    expect(validate({ type: 'nope' })).toEqual({ aspect: 'overview', range: '30d' })
    expect(validate({ type: 'workgroup', cap: 'wg-1' })).toMatchObject({
      type: 'workgroup',
      cap: 'wg-1',
    })
    expect(validate({ cap: 'wf-1' })).toEqual({ aspect: 'overview', range: '30d' })
    expect(validate({ type: 'agent', unit: 't-1' })).toMatchObject({ type: 'agent', unit: 't-1' })
    expect(validate({ unit: 't-1' })).toEqual({ aspect: 'overview', range: '30d' })
    expect(validate({ type: 'platform', cap: 'runtime-probe', unit: 't-1' })).toEqual({
      aspect: 'overview',
      range: '30d',
      type: 'platform',
      cap: 'runtime-probe',
    })
    expect(validate({ type: 'workflow', cap: 'x'.repeat(201) })).toEqual({
      aspect: 'overview',
      range: '30d',
      type: 'workflow',
    })
    expect(validate({ type: 'workflow', cap: '   ' }).cap).toBeUndefined()
    // The reserved id of units without a source.
    expect(validate({ type: 'workflow', cap: '-' }).cap).toBe('-')
  })

  test('only: `<kind>:<key>` split at the first colon, each half checked', () => {
    expect(parseObservationOnly('agent:~my agent:v2')).toEqual({
      kind: 'agent',
      key: '~my agent:v2',
    })
    expect(parseObservationOnly('model:opencode/claude%3Asonnet')).toEqual({
      kind: 'model',
      key: 'opencode/claude%3Asonnet',
    })
    for (const bad of [
      'model:no-slash',
      'cause:nope',
      'version:v3',
      'nokind:1',
      ':key',
      'agent:',
      'agent:   ',
      'agent',
      42,
      null,
    ])
      expect(parseObservationOnly(bad)).toBeNull()
    expect(parseObservationOnly('cause:review-rework')).toEqual({
      kind: 'cause',
      key: 'review-rework',
    })
    expect(parseObservationOnly('version:3')).toEqual({ kind: 'version', key: '3' })
    expect(validate({ only: 'agent:a-1' }).only).toBe('agent:a-1')
    expect(validate({ only: 'agent:' }).only).toBeUndefined()
  })

  test('comparison: a version split only in one workflow or employee', () => {
    expect(validate({ compare: 'period' }).compare).toBe('period')
    expect(validate({ compare: 'nope' }).compare).toBeUndefined()
    expect(validate({ type: 'workflow', cap: 'wf', compare: 'version', split: '3' })).toMatchObject(
      { compare: 'version', split: 3 },
    )
    expect(
      validate({ type: 'digital-employee', cap: 'de', compare: 'version', split: 0 }),
    ).toMatchObject({ compare: 'version', split: 0 })
    // Without a revision, in a workgroup, above one capability: nothing.
    expect(validate({ type: 'workflow', cap: 'wf', compare: 'version' }).compare).toBeUndefined()
    expect(
      validate({ type: 'workgroup', cap: 'wg', compare: 'version', split: 3 }).compare,
    ).toBeUndefined()
    expect(validate({ type: 'workflow', compare: 'version', split: 3 }).compare).toBeUndefined()
    // A revision without a version split means nothing.
    expect(validate({ type: 'workflow', cap: 'wf', split: 3 }).split).toBeUndefined()
    expect(validate({ type: 'workflow', cap: 'wf', compare: 'period', split: 3 })).toMatchObject({
      compare: 'period',
    })
    expect(validate({ type: 'workflow', cap: 'wf', compare: 'period', split: 3 }).split).toBe(
      undefined,
    )
  })

  // B9 (implementation gate): the scope bar rebuilds the levels above one unit from the unit's
  // address, so a comparison dropped there was lost on the way back up.
  test('one unit keeps the comparison of the level above, and going up restores it', () => {
    const period = validate({ type: 'workflow', cap: 'wf', unit: 't', compare: 'period' })
    expect(period).toMatchObject({ unit: 't', compare: 'period' })
    expect(withPosition(period, pos('workflow', 'wf'))).toMatchObject({ compare: 'period' })
    // A version split belongs to the capability the unit is in, so it stays with it.
    const capability = validate({ type: 'workflow', cap: 'wf', compare: 'version', split: 3 })
    const unit = withPosition(capability, pos('workflow', 'wf', 't'))
    expect(unit).toMatchObject({ unit: 't', compare: 'version', split: 3 })
    expect(withPosition(unit, pos('workflow', 'wf'))).toEqual(capability)
    expect(
      validate({ type: 'digital-employee', cap: 'de', unit: 'c', compare: 'version', split: 2 }),
    ).toMatchObject({ compare: 'version', split: 2 })
    // A unit reached without its capability has no version split to keep; a period stays.
    expect(validate({ type: 'workflow', unit: 't', compare: 'version', split: 3 }).compare).toBe(
      undefined,
    )
    expect(validate({ type: 'workflow', unit: 't', compare: 'period' }).compare).toBe('period')
    // Nothing at the unit level sends it: the unit endpoints take no comparison.
    const args = observationArgs(unit, 1_800_000_000_000)
    expect(args.summary).toBeNull()
    expect(args.unit).toEqual({ type: 'workflow', unitId: 't', only: null })
    expect(Object.keys(observationRequests.unit(args.unit!).query)).toEqual([])
    expect(Object.keys(observationRequests.unitCalls(args.unitCalls!).query)).toEqual(['page'])
  })

  test('a version split and an "only this version" filter never go together', () => {
    expect(
      validate({ type: 'workflow', cap: 'wf', compare: 'version', split: 3, only: 'version:2' }),
    ).toEqual({
      aspect: 'overview',
      range: '30d',
      type: 'workflow',
      cap: 'wf',
      compare: 'version',
      split: 3,
    })
  })

  test('break down by: only what the aspect offers at this position', () => {
    expect(validate({ by: 'type' }).by).toBe('type')
    expect(validate({ by: 'stage' }).by).toBeUndefined()
    expect(validate({ by: 'system' }).by).toBeUndefined()
    expect(validate({ aspect: 'cost', by: 'system' }).by).toBe('system')
    expect(validate({ aspect: 'cost', by: 'unit' }).by).toBe('unit')
    expect(validate({ by: 'unit' }).by).toBeUndefined()
    expect(validate({ aspect: 'human', by: 'gate' }).by).toBe('gate')
    expect(validate({ aspect: 'human', by: 'handler' }).by).toBe('handler')
    expect(validate({ aspect: 'human', by: 'handler' }, 'own').by).toBeUndefined()
    expect(validate({ aspect: 'records', by: 'type' }).by).toBeUndefined()
    expect(validate({ type: 'workflow', cap: 'wf', aspect: 'time', by: 'stage' }).by).toBe('stage')
    // The dimension that is the "only" filter is not offered again.
    expect(validate({ by: 'agent', only: 'agent:a' }).by).toBeUndefined()
  })

  test('kind of human gate: in the human aspect only, never for platform calls', () => {
    expect(validate({ aspect: 'human', gate: 'review' }).gate).toBe('review')
    expect(validate({ aspect: 'human', gate: 'plan-confirm' }).gate).toBe('plan-confirm')
    expect(validate({ aspect: 'human', gate: 'nope' }).gate).toBeUndefined()
    expect(validate({ aspect: 'quality', gate: 'review' }).gate).toBeUndefined()
    expect(validate({ aspect: 'human', type: 'platform', gate: 'review' }).gate).toBeUndefined()
  })

  test('records: the unit table has search, status, sort, columns and pages', () => {
    const records = (extra: Record<string, unknown>) =>
      validate({ aspect: 'records', type: 'workflow', ...extra })
    expect(
      records({ q: '  deploy  ', status: 'failed', sort: 'cost', cols: 'usage', page: '3' }),
    ).toEqual({
      aspect: 'records',
      range: '30d',
      type: 'workflow',
      q: 'deploy',
      status: 'failed',
      sort: 'cost',
      cols: 'usage',
      page: 3,
    })
    // Defaults are no parameter at all.
    expect(records({ status: 'all', sort: 'start', page: '1' })).toEqual({
      aspect: 'records',
      range: '30d',
      type: 'workflow',
    })
    expect(records({ sort: 'cost:desc' }).sort).toBe('cost')
    expect(records({ sort: 'start:asc' }).sort).toBe('start:asc')
    expect(records({ sort: 'lead:asc' }).sort).toBe('lead:asc')
    for (const sort of ['cost:up', 'size', 'cost:asc:x', 7])
      expect(records({ sort }).sort).toBe(undefined)
    for (const status of ['running', 'waiting', 'interrupted', 'succeeded', 'canceled'])
      expect(records({ status }).status).toBe(status)
    expect(records({ status: 'awaiting_review' }).status).toBeUndefined()
    expect(records({ cols: 'process' }).cols).toBe('process')
    expect(records({ cols: 'wide' }).cols).toBeUndefined()
    for (const page of ['0', '-2', 'x', 100_001, 1.5])
      expect(records({ page }).page).toBeUndefined()
    expect(records({ q: 'x'.repeat(201) }).q).toBeUndefined()
  })

  test('records: no process columns across every type; only pages for the call tables', () => {
    expect(validate({ aspect: 'records', cols: 'process' }).cols).toBeUndefined()
    expect(validate({ aspect: 'records', cols: 'usage' }).cols).toBe('usage')
    // One unit, a part of each run and platform calls show call tables.
    for (const raw of [
      { type: 'workflow', unit: 't-1' },
      { type: 'workflow', only: 'agent:a' },
      { type: 'platform' },
    ])
      expect(
        validate({
          aspect: 'records',
          ...raw,
          q: 'x',
          status: 'failed',
          sort: 'cost',
          cols: 'usage',
          page: 2,
        }),
      ).toEqual(validate({ aspect: 'records', ...raw, page: 2 }))
    expect(validate({ aspect: 'records', type: 'platform', page: 2 }).page).toBe(2)
    // Outside the records aspect none of them is kept.
    expect(
      validate({ aspect: 'cost', q: 'x', status: 'failed', sort: 'cost', cols: 'usage', page: 2 }),
    ).toEqual({ aspect: 'cost', range: '30d' })
  })

  test('the sort of the unit table round-trips between the URL and the request', () => {
    expect(observationSortOf({})).toEqual({ sort: 'start', direction: 'desc' })
    expect(observationSortOf({ sort: 'cost' })).toEqual({ sort: 'cost', direction: 'desc' })
    expect(observationSortOf({ sort: 'lead:asc' })).toEqual({ sort: 'lead', direction: 'asc' })
    expect(observationSortParam({ sort: 'start', direction: 'desc' })).toBeUndefined()
    expect(observationSortParam({ sort: 'interventions', direction: 'desc' })).toBe('interventions')
    expect(observationSortParam({ sort: 'start', direction: 'asc' })).toBe('start:asc')
  })
})

describe('RFC-630 address: where "only" is offered (proposal §4.3)', () => {
  const KEYS: Record<ObservationOnlyKind, string> = {
    stage: 'node-1',
    agent: 'a-1',
    model: 'opencode/sonnet',
    cause: 'first',
    system: 'commit-push',
    origin: 'manual',
    owner: 'u-1',
    version: '3',
  }
  const RUN_PARTS = ['agent', 'model', 'cause', 'system'] as const
  const ABOVE_UNITS = [...RUN_PARTS, 'origin', 'owner'] as const
  const TABLE: readonly [string, ObservationPosition, readonly ObservationOnlyKind[]][] = [
    ['everything', pos(null), ABOVE_UNITS],
    ['the workflow type', pos('workflow'), ABOVE_UNITS],
    ['the digital-employee type', pos('digital-employee'), ABOVE_UNITS],
    ['the single-agent type', pos('agent'), ABOVE_UNITS],
    ['platform calls', pos('platform'), ['agent', 'model']],
    ['one workflow', pos('workflow', 'wf'), ['stage', ...ABOVE_UNITS, 'version']],
    ['one workgroup', pos('workgroup', 'wg'), ['stage', ...ABOVE_UNITS]],
    ['one digital employee', pos('digital-employee', 'de'), ['stage', ...ABOVE_UNITS, 'version']],
    ['one agent (a single stage)', pos('agent', 'a'), ABOVE_UNITS],
    ['one kind of platform call', pos('platform', 'runtime-probe'), ['agent', 'model']],
    ['one workflow task', pos('workflow', 'wf', 't'), ['stage', ...RUN_PARTS]],
    ['one case', pos('digital-employee', null, 'c'), ['stage', ...RUN_PARTS]],
    ['one single-agent task', pos('agent', 'a', 't'), RUN_PARTS],
  ]

  test.each(TABLE)('%s', (_name, position, offered) => {
    for (const viewer of ['all', 'own'] as const) {
      const expected = offered.filter((kind) => kind !== 'owner' || viewer === 'all')
      const kept = OBSERVATION_ONLY_KINDS.filter(
        (kind) =>
          validate(
            {
              type: position.type ?? undefined,
              cap: position.capability ?? undefined,
              unit: position.unit ?? undefined,
              only: `${kind}:${KEYS[kind]}`,
            },
            viewer,
          ).only !== undefined,
      )
      expect(new Set(kept)).toEqual(new Set(expected))
    }
  })
})

describe('RFC-630 address: old addresses', () => {
  test('parameters the page does not know are ignored; same-named ones follow the new rules', () => {
    expect(
      validate({
        tab: 'process',
        task: 't-1',
        kind: 'workflow',
        subject: 'wf-1',
        view: 'stages',
        origin: 'manual',
        range: '7d',
        q: 'deploy',
        status: 'failed',
        compare: 'version',
        split: '3',
      }),
    ).toEqual({ aspect: 'overview', range: '7d' })
    expect(validate({ tab: 'tasks', range: '1y', status: 'awaiting_human' })).toEqual({
      aspect: 'overview',
      range: '30d',
    })
    // An old "expanded unit" link carries `unit` without a type: everything › overview.
    expect(validate({ tab: 'process', subject: 'wf-1', unit: 't-1' })).toEqual({
      aspect: 'overview',
      range: '30d',
    })
    // A same-named parameter that is valid now is kept.
    expect(validate({ tab: 'overview', compare: 'period' })).toEqual({
      aspect: 'overview',
      range: '30d',
      compare: 'period',
    })
  })
})

describe('RFC-630 address: transitions', () => {
  test('withPosition keeps the aspect, time and a still-valid "only", and starts at page 1', () => {
    const search = validate({
      aspect: 'records',
      range: '7d',
      type: 'workflow',
      only: 'origin:manual',
      status: 'failed',
      page: 3,
    })
    expect(search.page).toBe(3)
    const capability = withPosition(search, pos('workflow', 'wf-1'))
    expect(capability).toEqual({
      aspect: 'records',
      range: '7d',
      type: 'workflow',
      cap: 'wf-1',
      only: 'origin:manual',
      status: 'failed',
    })
    // One unit has no origin filter and shows its call table.
    expect(withPosition(capability, pos('workflow', 'wf-1', 't-1'))).toEqual({
      aspect: 'records',
      range: '7d',
      type: 'workflow',
      cap: 'wf-1',
      unit: 't-1',
    })
    const stage = validate({ type: 'workflow', cap: 'wf-1', only: 'stage:n-1' })
    expect(withPosition(stage, pos('workflow', 'wf-1', 't-1')).only).toBe('stage:n-1')
    expect(withPosition(stage, pos(null))).toEqual({ aspect: 'overview', range: '30d' })
    // A version split belongs to its capability.
    const split = validate({ type: 'workflow', cap: 'wf-1', compare: 'version', split: 2 })
    expect(withPosition(split, pos('workflow', 'wf-2'))).toMatchObject({ compare: 'version' })
    expect(withPosition(split, pos('workflow')).compare).toBeUndefined()
  })

  test('withOnly sets and clears the filter; a version filter ends a version split', () => {
    const base = validate({ aspect: 'cost', range: '90d', by: 'agent' })
    const agent: ObservationOnly = { kind: 'agent', key: 'a-1' }
    const only = withOnly(base, agent)
    expect(only).toEqual({ aspect: 'cost', range: '90d', only: 'agent:a-1' })
    expect(observationOnlyOf(only)).toEqual(agent)
    expect(withOnly(only, null)).toEqual({ aspect: 'cost', range: '90d' })
    // Not offered at this position: nothing changes but the page.
    expect(withOnly(base, { kind: 'stage', key: 'n' })).toEqual(base)
    const split = validate({ type: 'workflow', cap: 'wf', compare: 'version', split: 2 })
    expect(withOnly(split, { kind: 'version', key: '1' })).toEqual({
      aspect: 'overview',
      range: '30d',
      type: 'workflow',
      cap: 'wf',
      only: 'version:1',
    })
    const records = validate({ aspect: 'records', page: 4 })
    expect(withOnly(records, { kind: 'origin', key: 'api' }).page).toBeUndefined()
  })

  test('withAspect keeps scope and time, and drops what the new aspect does not show', () => {
    const cost = validate({
      aspect: 'cost',
      range: 'custom',
      from: 1_000,
      to: 1_000 + DAY,
      type: 'workflow',
      cap: 'wf',
      only: 'origin:manual',
      by: 'system',
    })
    expect(withAspect(cost, 'time')).toEqual({
      aspect: 'time',
      range: 'custom',
      from: 1_000,
      to: 1_000 + DAY,
      type: 'workflow',
      cap: 'wf',
      only: 'origin:manual',
    })
    expect(withAspect(validate({ aspect: 'cost', by: 'agent' }), 'stability').by).toBe('agent')
    expect(withAspect(validate({ aspect: 'human', gate: 'review' }), 'quality').gate).toBe(
      undefined,
    )
    expect(
      withAspect(validate({ aspect: 'records', q: 'x', status: 'failed', page: 2 }), 'overview'),
    ).toEqual({ aspect: 'overview', range: '30d' })
    expect(withAspect(validate({ aspect: 'records', page: 2 }), 'records').page).toBeUndefined()
  })

  test('scroll resets for a new aspect, scope or filter, not for paging or table controls', () => {
    const base = validate({ aspect: 'records', type: 'workflow', cap: 'wf' })
    const resets = (patch: Partial<ObservationSearch>) => scrollResets(base, { ...base, ...patch })
    expect(resets({ aspect: 'cost' })).toBe(true)
    expect(resets({ type: 'workgroup' })).toBe(true)
    expect(resets({ cap: 'wf-2' })).toBe(true)
    expect(resets({ unit: 't' })).toBe(true)
    expect(resets({ only: 'agent:a' })).toBe(true)
    expect(resets({ page: 2 })).toBe(false)
    expect(resets({ q: 'x', status: 'failed', sort: 'cost', cols: 'usage' })).toBe(false)
    expect(resets({ range: '7d', by: 'agent' })).toBe(false)
  })
})

describe('RFC-630 time', () => {
  const anchor = Date.UTC(2026, 10, 27, 8, 30)

  test('a preset ends at the anchor', () => {
    expect(observationWindow({ range: '7d' }, anchor)).toEqual({
      from: anchor - 7 * DAY,
      to: anchor,
      future: false,
    })
    expect(observationWindow({ range: '24h' }, anchor).from).toBe(anchor - DAY)
    expect(observationWindow({ range: '90d' }, anchor).from).toBe(anchor - 90 * DAY)
  })

  test('a custom range ends at its end, or at the anchor when the end is later than now', () => {
    const from = anchor - 10 * DAY
    expect(observationWindow({ range: 'custom', from, to: from + DAY }, anchor)).toEqual({
      from,
      to: from + DAY,
      future: false,
    })
    expect(observationWindow({ range: 'custom', from, to: anchor + 5 * DAY }, anchor)).toEqual({
      from,
      to: anchor,
      future: false,
    })
  })

  test('a custom range wholly in the future falls back to the last 30 days, and says so', () => {
    expect(
      observationWindow({ range: 'custom', from: anchor + DAY, to: anchor + 2 * DAY }, anchor),
    ).toEqual({ from: anchor - 30 * DAY, to: anchor, future: true })
    expect(observationWindow({ range: 'custom', from: anchor, to: anchor + DAY }, anchor)).toEqual({
      from: anchor - 30 * DAY,
      to: anchor,
      future: true,
    })
  })

  test('links inside the page keep the time range', () => {
    expect(observationTimeOf({ range: 'custom', from: 1, to: 2 })).toEqual({
      range: 'custom',
      from: 1,
      to: 2,
    })
    expect(observationTimeOf({ range: '7d', from: 1, to: 2 })).toEqual({ range: '7d' })
  })

  describe('customRangeOf', () => {
    const now = new Date(2026, 10, 27, 10, 0).getTime()
    const at = (y: number, m: number, d: number, h = 0, min = 0) =>
      new Date(y, m - 1, d, h, min).getTime()

    test('reads local datetime-local texts the way price drafts do', () => {
      expect(observationDateTimeText(at(2026, 11, 1, 9, 5))).toBe('2026-11-01T09:05')
      expect(customRangeOf('2026-11-01T09:05', '2026-11-02T18:30', now)).toEqual({
        ok: true,
        from: at(2026, 11, 1, 9, 5),
        to: at(2026, 11, 2, 18, 30),
      })
    })

    test('an end later than now is kept as typed: it counts as now in the window', () => {
      expect(customRangeOf('2026-11-20T00:00', '2026-12-31T00:00', now)).toEqual({
        ok: true,
        from: at(2026, 11, 20),
        to: at(2026, 12, 31),
      })
    })

    test('the end must be after the start, counting an end later than now as now', () => {
      for (const [from, to] of [
        ['2026-11-02T00:00', '2026-11-02T00:00'],
        ['2026-11-02T00:00', '2026-11-01T00:00'],
        // The whole range is later than now.
        ['2026-11-28T00:00', '2026-11-30T00:00'],
      ] as const)
        expect(customRangeOf(from, to, now)).toEqual({
          ok: false,
          error: 'observation.range.error.order',
        })
    })

    test('at most 366 days', () => {
      expect(customRangeOf('2025-01-01T00:00', '2026-11-01T00:00', now)).toEqual({
        ok: false,
        error: 'observation.range.error.tooLong',
      })
      expect(customRangeOf('2026-01-01T00:00', '2026-11-01T00:00', now).ok).toBe(true)
    })

    test('an empty or unreadable end is refused', () => {
      for (const [from, to] of [
        ['', '2026-11-01T00:00'],
        ['2026-11-01T00:00', ''],
        ['yesterday', '2026-11-01T00:00'],
      ] as const)
        expect(customRangeOf(from, to, now)).toEqual({
          ok: false,
          error: 'observation.range.error.invalid',
        })
    })
  })
})

describe('RFC-630 links (proposal §9)', () => {
  const ENTRIES: readonly [string, Parameters<typeof observationLink>[0], ObservationSearch][] = [
    ['the sidebar', {}, { aspect: 'overview', range: '30d' }],
    [
      'the workflow editor',
      { type: 'workflow', capability: 'wf-1' },
      { aspect: 'overview', range: '30d', type: 'workflow', cap: 'wf-1' },
    ],
    [
      'the workgroup page',
      { type: 'workgroup', capability: 'wg-1' },
      { aspect: 'overview', range: '30d', type: 'workgroup', cap: 'wg-1' },
    ],
    [
      'the digital employee card',
      { type: 'digital-employee', capability: 'de-1' },
      { aspect: 'overview', range: '30d', type: 'digital-employee', cap: 'de-1' },
    ],
    [
      'the task page',
      { type: 'workflow', unit: 't-1' },
      { aspect: 'overview', range: '30d', type: 'workflow', unit: 't-1' },
    ],
    [
      'the task page of an internal host task (its case)',
      { type: 'digital-employee', unit: 'case-1' },
      { aspect: 'overview', range: '30d', type: 'digital-employee', unit: 'case-1' },
    ],
    [
      'the node drawer of a task',
      { type: 'workflow', unit: 't-1', only: { kind: 'stage', key: 'n-1' }, aspect: 'records' },
      {
        aspect: 'records',
        range: '30d',
        type: 'workflow',
        unit: 't-1',
        only: 'stage:n-1',
      },
    ],
    [
      'the node drawer of a workgroup room',
      { type: 'workgroup', unit: 't-2' },
      { aspect: 'overview', range: '30d', type: 'workgroup', unit: 't-2' },
    ],
    [
      'the agent page',
      { only: { kind: 'agent', key: 'agent-1' } },
      { aspect: 'overview', range: '30d', only: 'agent:agent-1' },
    ],
    [
      'a hint',
      { type: 'workflow', capability: 'wf-1', aspect: 'human', gate: 'review', range: '7d' },
      {
        aspect: 'human',
        range: '7d',
        type: 'workflow',
        cap: 'wf-1',
        gate: 'review',
      },
    ],
    [
      'the "running" count of right now',
      { aspect: 'records', status: 'running' },
      { aspect: 'records', range: '30d', status: 'running' },
    ],
    [
      'a waiting round',
      { type: 'workgroup', unit: 't-3', aspect: 'human' },
      { aspect: 'human', range: '30d', type: 'workgroup', unit: 't-3' },
    ],
    [
      'a breakdown dimension, keeping a custom range',
      { aspect: 'cost', by: 'model', ...observationTimeOf({ range: 'custom', from: 5, to: DAY }) },
      { aspect: 'cost', range: 'custom', from: 5, to: DAY, by: 'model' },
    ],
  ]

  test.each(ENTRIES)('%s', (_name, target, expected) => {
    const link = observationLink(target)
    expect(link.to).toBe('/observability')
    expect(link.search).toEqual(expected)
    // The link is already in its normal form: the route reads it back unchanged.
    expect(validate({ ...link.search })).toEqual(link.search)
    expect(observationPositionOf(link.search)).toEqual({
      type: target?.type ?? null,
      capability: target?.capability ?? null,
      unit: target?.unit ?? null,
    })
  })

  test('a link never carries what its target cannot show', () => {
    expect(observationLink({ type: 'workflow', only: { kind: 'stage', key: 'n' } }).search).toEqual(
      { aspect: 'overview', range: '30d', type: 'workflow' },
    )
    expect(observationLink({ only: { kind: 'owner', key: 'u' } }, 'own').search).toEqual({
      aspect: 'overview',
      range: '30d',
    })
  })
})

describe('RFC-630 break down by (proposal §4.3)', () => {
  const choices = (
    aspect: Parameters<typeof breakdownChoices>[0],
    position: ObservationPosition,
    only: ObservationOnly | null = null,
    viewer: 'all' | 'own' = 'all',
  ) =>
    breakdownChoices(
      aspect,
      position,
      only,
      viewer,
      position.type === 'platform' || (only !== null && only.kind !== 'origin') ? 'part' : 'unit',
    )

  test('everything: types and capabilities; system work and units in the cost aspect only', () => {
    expect(choices('overview', pos(null))).toEqual([
      'type',
      'capability',
      'agent',
      'model',
      'cause',
      'origin',
      'owner',
    ])
    expect(choices('cost', pos(null))).toEqual([
      'type',
      'capability',
      'unit',
      'agent',
      'model',
      'cause',
      'system',
      'origin',
      'owner',
    ])
    expect(choices('records', pos(null))).toEqual([])
  })

  test('human gates and handlers in the human aspect; handlers only for viewers of everything', () => {
    expect(choices('human', pos(null))).toEqual([
      'type',
      'capability',
      'agent',
      'model',
      'cause',
      'origin',
      'owner',
      'gate',
      'handler',
    ])
    expect(choices('human', pos(null), null, 'own')).toEqual([
      'type',
      'capability',
      'agent',
      'model',
      'cause',
      'origin',
      'gate',
    ])
  })

  test('one type and one capability', () => {
    expect(choices('cost', pos('workflow'))).toEqual([
      'capability',
      'unit',
      'agent',
      'model',
      'cause',
      'system',
      'origin',
      'owner',
    ])
    expect(choices('cost', pos('workflow', 'wf'))).toEqual([
      'unit',
      'stage',
      'agent',
      'model',
      'cause',
      'system',
      'origin',
      'owner',
      'version',
    ])
    expect(choices('time', pos('workflow', 'wf'))).toEqual([
      'stage',
      'agent',
      'model',
      'cause',
      'origin',
      'owner',
      'version',
    ])
    expect(choices('quality', pos('workgroup', 'wg'))).toEqual([
      'stage',
      'agent',
      'model',
      'cause',
      'origin',
      'owner',
    ])
    expect(choices('cost', pos('agent', 'a'))).toEqual([
      'unit',
      'agent',
      'model',
      'cause',
      'system',
      'origin',
      'owner',
    ])
  })

  test('one unit: the parts of the run, and its human gates', () => {
    expect(choices('cost', pos('workflow', 'wf', 't'))).toEqual([
      'stage',
      'agent',
      'model',
      'cause',
      'system',
    ])
    expect(choices('human', pos('digital-employee', null, 'c'))).toEqual([
      'stage',
      'agent',
      'model',
      'cause',
      'gate',
      'handler',
    ])
    expect(choices('stability', pos('agent', 'a', 't'))).toEqual(['agent', 'model', 'cause'])
  })

  test('a part of each run: no units, no gate kinds, and not the filter itself', () => {
    const agent: ObservationOnly = { kind: 'agent', key: 'a' }
    expect(choices('cost', pos('workflow', 'wf'), agent)).toEqual([
      'stage',
      'model',
      'cause',
      'system',
      'origin',
      'owner',
      'version',
    ])
    expect(choices('human', pos('workflow', 'wf'), agent)).toEqual([
      'stage',
      'model',
      'cause',
      'origin',
      'owner',
      'version',
    ])
    // A filter on the runs themselves keeps whole-run grain.
    expect(choices('cost', pos('workflow', 'wf'), { kind: 'origin', key: 'manual' })).toEqual([
      'unit',
      'stage',
      'agent',
      'model',
      'cause',
      'system',
      'owner',
      'version',
    ])
  })

  test('platform calls: their kinds, agents and models', () => {
    expect(choices('cost', pos('platform'))).toEqual(['capability', 'agent', 'model'])
    expect(choices('human', pos('platform', 'runtime-probe'))).toEqual(['agent', 'model'])
  })

  test('which rows can be clicked', () => {
    const agent: ObservationOnly = { kind: 'agent', key: 'a' }
    for (const dimension of ['type', 'capability', 'unit'] as const) {
      expect(rowDrillable(dimension, null)).toBe(true)
      // Moving the position keeps the filter, so these stay clickable under one.
      expect(rowDrillable(dimension, agent)).toBe(true)
    }
    for (const dimension of [
      'stage',
      'agent',
      'model',
      'cause',
      'system',
      'origin',
      'owner',
      'version',
    ] as const) {
      expect(rowDrillable(dimension, null)).toBe(true)
      expect(rowDrillable(dimension, agent)).toBe(false)
      expect(rowDrillable(dimension, { kind: 'origin', key: 'api' })).toBe(false)
    }
    for (const dimension of ['gate', 'handler'] as const) {
      expect(rowDrillable(dimension, null)).toBe(false)
      expect(rowDrillable(dimension, agent)).toBe(false)
    }
  })
})
