// RFC-630 proposal §5.3 (design/RFC-630-observability-scope-aspect-navigation/) — the table of what
// every aspect shows (src/components/observability/aspectSpec.ts).
//
// Locks: no aspect ever has more than six tiles, at either grain, for any type and level; the
// tiles, the split charts, the trend options and the breakdown columns are the ones proposal §5.3
// lists for whole runs and for a part of each run; the digital employee shows its merge rate
// instead of the two review rates; platform calls have no "units involved" or rework tiles; the
// overview's tiles each lead to their own aspect; "right now" tiles sit on the human and stability
// aspects; rows of a dimension inside the run are part grain and count executions for stages and
// causes, calls for agents, models and system work, and their headers say so; the default
// dimension (the human aspect opens on gate kinds) and the default sort (stages and causes keep
// their own order); and the metrics the stage overview may be coloured by.
import { describe, expect, test } from 'vitest'
import {
  OBSERVATION_ASPECTS,
  OBSERVATION_TYPES,
  type ObservationAspect,
  type ObservationBy,
  type ObservationLevel,
  type ObservationType,
} from '@agent-workflow/shared'
import {
  GATE_KIND_COLUMNS,
  HANDLER_COLUMNS,
  OBSERVATION_MAX_TILES,
  aspectCards,
  aspectSplits,
  aspectTiles,
  aspectTrends,
  breakdownColumns,
  breakdownDefaultSort,
  breakdownRowGrain,
  breakdownRunsAre,
  breakdownWording,
  defaultBreakdown,
  stageColorMetrics,
  type AspectScope,
  type AspectTile,
} from '../src/components/observability/aspectSpec'
import { metricLabel } from '../src/components/observability/observationFormat'
import i18n from '../src/i18n'

const t = i18n.getFixedT('zh-CN')

const scope = (over: Partial<AspectScope>): AspectScope => ({
  aspect: 'overview',
  grain: 'unit',
  type: null,
  runsAre: 'executions',
  level: 'all',
  ...over,
})

/** A tile as a short name: the metric id, `live:<what>`, or the kind. */
const names = (tiles: readonly AspectTile[]) =>
  tiles.map((tile) =>
    tile.kind === 'metric' ? tile.metric : tile.kind === 'live' ? `live:${tile.live}` : tile.kind,
  )

const LEVELS: readonly ObservationLevel[] = ['all', 'type', 'capability']
const TYPES: readonly (ObservationType | null)[] = [null, ...OBSERVATION_TYPES]

describe('RFC-630 aspect spec: tiles', () => {
  test('never more than six, for every aspect, grain, type, level and wording', () => {
    for (const aspect of OBSERVATION_ASPECTS)
      for (const grain of ['unit', 'part'] as const)
        for (const type of TYPES)
          for (const level of LEVELS)
            for (const runsAre of ['executions', 'calls'] as const) {
              const tiles = aspectTiles({ aspect, grain, type, runsAre, level })
              expect(tiles.length, `${aspect} ${grain} ${type} ${level}`).toBeLessThanOrEqual(
                OBSERVATION_MAX_TILES,
              )
              if (aspect === 'records') expect(tiles).toEqual([])
              else expect(tiles.length, `${aspect} ${grain} ${type}`).toBeGreaterThan(0)
            }
  })

  test('whole runs: the tiles of proposal §5.3, the overview leading to each aspect', () => {
    const overview = aspectTiles(scope({ aspect: 'overview' }))
    expect(names(overview)).toEqual([
      'units',
      'successRate',
      'costNano',
      'leadP50',
      'waitShare',
      'runFailureRate',
    ])
    expect(overview.map((tile) => (tile.kind === 'metric' ? tile.go : null))).toEqual([
      'records',
      'quality',
      'cost',
      'time',
      'human',
      'stability',
    ])
    expect(names(aspectTiles(scope({ aspect: 'cost' })))).toEqual([
      'costNano',
      'tokens',
      'costNanoPerUnit',
      'tokensPerUnit',
      'wasteShare',
      'systemShare',
    ])
    expect(names(aspectTiles(scope({ aspect: 'time' })))).toEqual([
      'leadP50',
      'leadP90',
      'flowEfficiency',
      'waitShare',
      'otherShare',
    ])
    expect(
      names(aspectTiles(scope({ aspect: 'quality', type: 'workflow', level: 'capability' }))),
    ).toEqual([
      'successRate',
      'firstPassRate',
      'reviewFirstPassRate',
      'reviewRejectRate',
      'wasteShare',
    ])
    expect(names(aspectTiles(scope({ aspect: 'human' })))).toEqual([
      'live:waiting',
      'interventionsPerUnit',
      'waitShare',
      'reviewWaitP50',
      'clarifyAnswerP50',
    ])
    expect(names(aspectTiles(scope({ aspect: 'stability' })))).toEqual([
      'runFailureRate',
      'retryRate',
      'failedUnits',
      'interruptedUnits',
      'live:openAlerts',
    ])
  })

  test('the lines under the tiles: five classes of units, four token classes, counted interventions', () => {
    const detailOf = (aspect: ObservationAspect, metric: string) => {
      const tile = aspectTiles(scope({ aspect })).find(
        (entry) => entry.kind === 'metric' && entry.metric === metric,
      )
      return tile?.kind === 'metric' ? tile.detail : null
    }
    expect(detailOf('overview', 'units')).toBe('statuses')
    expect(detailOf('overview', 'leadP50')).toBe('leadP90')
    expect(detailOf('cost', 'tokens')).toBe('tokenClasses')
    expect(detailOf('human', 'interventionsPerUnit')).toBe('interventions')
  })

  test('one digital employee: its merge rate instead of the two review rates', () => {
    const one = names(
      aspectTiles(scope({ aspect: 'quality', type: 'digital-employee', level: 'capability' })),
    )
    expect(one).toEqual(['successRate', 'firstPassRate', 'mergeRate', 'wasteShare'])
    // Above one employee there is no employee summary: the capability table carries the column.
    const all = names(
      aspectTiles(scope({ aspect: 'quality', type: 'digital-employee', level: 'type' })),
    )
    expect(all).not.toContain('mergeRate')
    expect(all).not.toContain('reviewFirstPassRate')
    expect(all).not.toContain('reviewRejectRate')
  })

  test('a part of each run: the tiles of proposal §5.3 "运行里的一部分"', () => {
    const part = (aspect: ObservationAspect, type: ObservationType | null = 'workflow') =>
      names(aspectTiles(scope({ aspect, grain: 'part', type, level: 'capability' })))
    expect(part('overview')).toEqual([
      'units',
      'runs',
      'costNano',
      'runMsP50',
      'runFailureRate',
      'wasteRunShare',
    ])
    expect(part('cost')).toEqual(['costNano', 'tokens', 'costNanoPerRun', 'wasteShare'])
    expect(part('time')).toEqual(['runMsP50', 'runMsP90', 'runsPerUnit', 'runMsTotal'])
    expect(part('quality')).toEqual(['wasteRunShare', 'gateRejectRate', 'wasteShare'])
    expect(part('human')).toEqual(['gateRounds', 'gateWaitP50', 'gateRejectRate'])
    expect(part('stability')).toEqual(['runFailureRate', 'retryRate', 'topFailureCode'])
    // "Right now" is never a tile of a part.
    for (const aspect of OBSERVATION_ASPECTS)
      expect(part(aspect).some((name) => name.startsWith('live:'))).toBe(false)
  })

  test('platform calls belong to no unit: no units involved, no runs per unit, no rework', () => {
    const platform = (aspect: ObservationAspect) =>
      names(aspectTiles(scope({ aspect, grain: 'part', type: 'platform', level: 'type' })))
    expect(platform('overview')).toEqual(['runs', 'costNano', 'runMsP50', 'runFailureRate'])
    expect(platform('cost')).toEqual(['costNano', 'tokens', 'costNanoPerRun'])
    expect(platform('time')).toEqual(['runMsP50', 'runMsP90', 'runMsTotal'])
  })
})

describe('RFC-630 aspect spec: splits and trends', () => {
  test('one split per aspect, by grain; the digital employee splits its own way', () => {
    const split = (aspect: ObservationAspect, grain: 'unit' | 'part', employee = false) =>
      aspectSplits({ aspect, grain, employee })
    expect(split('overview', 'unit')).toEqual(['outcomes'])
    expect(split('overview', 'part')).toEqual(['causes'])
    expect(split('cost', 'unit')).toEqual(['causes'])
    expect(split('time', 'unit')).toEqual(['time'])
    expect(split('time', 'part')).toEqual(['runTime'])
    expect(split('time', 'unit', true)).toEqual(['employeeCycle'])
    expect(split('quality', 'unit')).toEqual(['ended'])
    expect(split('quality', 'unit', true)).toEqual(['employeeOutcomes'])
    expect(split('human', 'unit')).toEqual(['gates'])
    expect(split('stability', 'part')).toEqual(['failureCodes'])
    expect(split('records', 'unit')).toEqual([])
  })

  test('the trend options of proposal §5.3, tokens stacked first in cost', () => {
    const trend = (aspect: ObservationAspect, grain: 'unit' | 'part' = 'unit') =>
      aspectTrends({ aspect, grain })
    expect(trend('overview')).toEqual(['units', 'successRate', 'costNano'])
    expect(trend('cost')).toEqual(['tokens', 'costNano', 'costNanoPerUnit', 'tokensPerUnit'])
    expect(trend('time')).toEqual(['leadP50', 'waitShare'])
    expect(trend('quality')).toEqual(['firstPassRate', 'successRate'])
    expect(trend('human')).toEqual(['waitShare', 'interventionsPerUnit'])
    expect(trend('stability')).toEqual(['runFailureRate', 'retryRate'])
    expect(trend('records')).toEqual([])
    for (const aspect of OBSERVATION_ASPECTS)
      if (aspect !== 'records') expect(trend(aspect, 'part').length).toBeGreaterThan(0)
  })
})

describe('RFC-630 aspect spec: the "按…看" table', () => {
  test('whole-run columns of proposal §5.3', () => {
    expect(breakdownColumns('overview', 'unit')).toEqual([
      'units',
      'successRate',
      'leadP50',
      'waitShare',
      'firstPassRate',
      'costNanoPerUnit',
      'costNano',
    ])
    expect(breakdownColumns('cost', 'unit')).toEqual([
      'units',
      'tokens',
      'costNano',
      'costShare',
      'tokensPerUnit',
      'costNanoPerUnit',
      'wasteShare',
    ])
    expect(breakdownColumns('time', 'unit')).toEqual([
      'units',
      'leadP50',
      'leadP90',
      'flowEfficiency',
      'waitShare',
      'otherShare',
    ])
    expect(breakdownColumns('human', 'unit')).toEqual([
      'interventionsPerUnit',
      'waitShare',
      'reviewWaitP50',
      'clarifyAnswerP50',
    ])
    expect(breakdownColumns('stability', 'unit')).toContain('failureCodes')
    expect(breakdownColumns('records', 'unit')).toEqual([])
  })

  test('part-grain columns of proposal §5.3', () => {
    expect(breakdownColumns('cost', 'part')).toEqual([
      'runs',
      'input',
      'cacheRead',
      'cacheWrite',
      'output',
      'tokens',
      'costNano',
      'costShare',
    ])
    expect(breakdownColumns('time', 'part')).toEqual([
      'runs',
      'runMsP50',
      'runMsP90',
      'runsPerUnit',
      'runMsTotal',
      'runShare',
    ])
    expect(breakdownColumns('quality', 'part')).toEqual([
      'runs',
      'wasteRunShare',
      'gateRejectRate',
      'reviewRounds',
    ])
    expect(breakdownColumns('human', 'part')).toEqual([
      'gateRounds',
      'gateWaitP50',
      'gateWaitP90',
      'gateRejectRate',
      'gateWaitTotal',
    ])
    expect(breakdownColumns('stability', 'part')).toEqual([
      'runs',
      'failedRuns',
      'runFailureRate',
      'retries',
      'failureCodes',
    ])
  })

  test('the two human-gate tables: by gate kind and by handler', () => {
    expect(GATE_KIND_COLUMNS).toEqual([
      'gateRounds',
      'gateWaitP50',
      'gateWaitP90',
      'gateWaitTotal',
      'gateRejectRate',
    ])
    expect(HANDLER_COLUMNS).toEqual(['decisions', 'comments', 'answers', 'responseP50'])
  })

  test('rows inside the run are part grain; executions for stages and causes, calls otherwise', () => {
    for (const dimension of ['stage', 'agent', 'model', 'cause', 'system'] as const)
      expect(breakdownRowGrain(dimension, 'unit')).toBe('part')
    for (const dimension of ['type', 'capability', 'origin', 'owner', 'version'] as const)
      expect(breakdownRowGrain(dimension, 'unit')).toBe('unit')
    expect(breakdownRunsAre('stage', 'executions')).toBe('executions')
    expect(breakdownRunsAre('cause', 'executions')).toBe('executions')
    for (const dimension of ['agent', 'model', 'system'] as const)
      expect(breakdownRunsAre(dimension, 'executions')).toBe('calls')
    // A scope that counts calls (an agent filter, platform calls) counts calls in every row.
    expect(breakdownRunsAre('stage', 'calls')).toBe('calls')
  })

  test('the headers say executions or calls, and "units involved" for a part', () => {
    const context = { grain: 'unit', runsAre: 'executions', type: 'workflow' } as const
    expect(metricLabel('runs', t, breakdownWording('stage', context))).toBe('执行次数')
    expect(metricLabel('runs', t, breakdownWording('agent', context))).toBe('调用次数')
    expect(metricLabel('runFailureRate', t, breakdownWording('model', context))).toBe('调用失败率')
    expect(metricLabel('runFailureRate', t, breakdownWording('cause', context))).toBe('执行失败率')
    expect(metricLabel('units', t, breakdownWording('stage', context))).toBe('涉及的任务')
    expect(metricLabel('units', t, breakdownWording('origin', context))).toBe('任务数')
    expect(
      metricLabel(
        'units',
        t,
        breakdownWording('capability', { ...context, type: 'digital-employee' }),
      ),
    ).toBe('交办数')
  })

  test('default dimension: the position first; the human aspect opens on gate kinds', () => {
    const choices: ObservationBy[] = ['type', 'capability', 'agent', 'model', 'cause', 'gate']
    expect(defaultBreakdown('overview', choices)).toBe('type')
    expect(defaultBreakdown('cost', ['capability', 'unit', 'agent'])).toBe('capability')
    expect(defaultBreakdown('time', ['stage', 'agent', 'model'])).toBe('stage')
    expect(defaultBreakdown('human', choices)).toBe('gate')
    // Without gate kinds (a part filter) the human aspect falls back to the position.
    expect(defaultBreakdown('human', ['capability', 'agent'])).toBe('capability')
    expect(defaultBreakdown('records', choices)).toBeNull()
    expect(defaultBreakdown('stability', [])).toBeNull()
  })

  test('default sort: the main metric largest first; stages and causes keep their own order', () => {
    expect(breakdownDefaultSort('overview', 'type', 'unit')).toBe('units')
    expect(breakdownDefaultSort('cost', 'capability', 'unit')).toBe('costNano')
    expect(breakdownDefaultSort('time', 'agent', 'unit')).toBe('runMsP50')
    expect(breakdownDefaultSort('stability', 'origin', 'unit')).toBe('runFailureRate')
    expect(breakdownDefaultSort('cost', 'stage', 'unit')).toBeNull()
    expect(breakdownDefaultSort('cost', 'cause', 'unit')).toBeNull()
  })
})

describe('RFC-630 aspect spec: stage colours and cards', () => {
  test("the stage overview is coloured by the aspect's metrics, the default first", () => {
    expect(stageColorMetrics('time', 'workflow')[0]).toBe('runMsP50')
    expect(stageColorMetrics('cost', 'workgroup')[0]).toBe('costNano')
    expect(stageColorMetrics('human', 'digital-employee')[0]).toBe('gateWaitP50')
    expect(stageColorMetrics('records', 'workflow')).toEqual([])
    // One stage only, or no stages at all: nothing to colour.
    expect(stageColorMetrics('overview', 'agent')).toEqual([])
    expect(stageColorMetrics('overview', 'platform')).toEqual([])
    expect(stageColorMetrics('overview', null)).toEqual([])
  })

  test('the common cards: right now on the overview and the human aspect, actual spend in cost, alerts in stability', () => {
    expect(aspectCards('overview')).toMatchObject({ now: 'strip', hints: true, scopeFacts: true })
    expect(aspectCards('human').now).toBe('waiting')
    expect(aspectCards('cost').actual).toBe(true)
    expect(aspectCards('stability').alerts).toBe(true)
    for (const aspect of ['time', 'quality', 'records'] as const)
      expect(aspectCards(aspect)).toEqual({
        now: null,
        scopeFacts: false,
        hints: false,
        actual: false,
        alerts: false,
      })
  })
})
