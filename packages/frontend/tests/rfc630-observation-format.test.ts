// RFC-630 §9.5 / proposal §7 (design/RFC-630-observability-scope-aspect-navigation) — the one
// formatting module of the observation page (components/observability/observationFormat.ts).
//
// Locks: tables and tiles abbreviate tokens (950 / 12.4K / 2.9M) while call tables show every
// digit; durations read "3 分", "1 小时 20 分", "2 天 4 小时"; no sample is a dash and never 0;
// a cost resting on unpriced calls reads "¥x 起", and one with nothing priced "未定价"; every
// metric id is written by its kind; a change against a baseline is stated in percentage points
// for rates and in percent otherwise, judged by `OBSERVATION_METRIC_BETTER`, and nothing is
// shown without a baseline; a metric keeps one name, worded for executions or calls, for whole
// runs or a part.
//
// Also folded in here, from the tests of the removed old page (rfc371-v2-observation-format,
// rfc616-process-format), what still holds on the new page: the four token classes add up to
// the token total; a call's cost by its cost state; one name for a runtime, the built-in runtime
// named as such (the 2026-10-14 finding: calls without a registration were shown under the bare
// protocol); one date-time format for the whole page; colour follows the kind of wait, every
// kind of one capability type has its own, and two kinds that share a colour are never drawn as
// two parts: the later one is hatched other waiting, never queueing; heat bins by rank; stage and member names (system stages by product name, a member
// the viewer may not name by its role, a tree with a wrapper before what runs inside it); and
// the price drafts of Settings › Token 成本 (an empty rate is unknown, a past effective time is
// refused, the compare-and-set base is passed through).
import { describe, expect, test } from 'vitest'
import {
  OBSERVATION_METRIC_IDS,
  OBSERVATION_RATE_METRICS,
  PROCESS_GATE_KINDS,
  PROCESS_SYSTEM_STAGES,
  PROCESS_UNATTRIBUTED_STAGE,
  type ProcessGateKind,
  type ProcessStat,
} from '@agent-workflow/shared'
import {
  OBSERVATION_METRIC_KIND,
  OTHER_WAITS_PART,
  calendarDate,
  callCost,
  coloredWaits,
  cost,
  count,
  dateTime,
  decimal,
  duration,
  durationSpread,
  fullNumber,
  labelText,
  metricDelta,
  metricDetail,
  metricLabel,
  metricText,
  percent,
  pricedCost,
  runtimeLabel,
  scopeWords,
  shortDateTime,
  systemWorkLabel,
  timeLegend,
  timeParts,
  tokenTotal,
  tokens,
  unitNoun,
} from '../src/components/observability/observationFormat'
import {
  memberName,
  stageName,
  stageTree,
  systemStageMessageKey,
} from '../src/components/observability/observationNames'
import { initialPriceDraft, preparePrice } from '../src/components/observability/priceDraft'
import { heatColumn } from '../src/components/observability/stageHeat'
import i18n from '../src/i18n'

const t = i18n.getFixedT('zh-CN')
const en = i18n.getFixedT('en-US')
const MIN = 60_000
const HOUR = 60 * MIN
const stat = (p50: number | null, p90: number | null = p50, n = 3): ProcessStat => ({
  n: p50 === null ? 0 : n,
  p50,
  p90,
  mean: p50,
})

describe('RFC-630 numbers', () => {
  test('compact tokens in tiles and summaries, every digit in call tables', () => {
    expect([tokens(950), tokens(12_400), tokens(2_900_000), tokens(1_450_000)]).toEqual([
      '950',
      '12.4K',
      '2.9M',
      '1.45M',
    ])
    expect([
      fullNumber(950, 'zh-CN'),
      fullNumber(12_400, 'zh-CN'),
      fullNumber(2_900_000, 'en-US'),
      fullNumber(1_234.6, 'zh-CN'),
    ]).toEqual(['950', '12,400', '2,900,000', '1,235'])
    expect(count(1_234, 'zh-CN')).toBe('1,234')
  })

  test('the three duration forms, in both languages', () => {
    expect([duration(3 * MIN, t), duration(80 * MIN, t), duration(52 * HOUR, t)]).toEqual([
      '3 分',
      '1 小时 20 分',
      '2 天 4 小时',
    ])
    expect(duration(12_000, t)).toBe('12 秒')
    expect([duration(3 * MIN, en), duration(80 * MIN, en), duration(52 * HOUR, en)]).toEqual([
      '3 min',
      '1 h 20 min',
      '2 d 4 h',
    ])
    // Median with P90; the P90 only when there is more than one sample.
    expect(durationSpread(stat(HOUR, 3 * HOUR), t)).toBe('1 小时 0 分 / 3 小时 0 分')
    expect(durationSpread(stat(HOUR, 3 * HOUR, 1), t)).toBe('1 小时 0 分')
    expect(durationSpread(stat(HOUR, null), t)).toBe('1 小时 0 分')
  })

  test('no sample is a dash for every kind of number, and a real zero is a zero', () => {
    expect([
      percent(null),
      decimal(undefined),
      tokens(null),
      fullNumber(null, 'zh-CN'),
      count(null, 'zh-CN'),
      cost(null),
      pricedCost(null, true, t),
      duration(null, t),
      durationSpread(stat(null), t),
      systemWorkLabel(null, t),
    ]).toEqual(Array(10).fill('—'))
    for (const id of OBSERVATION_METRIC_IDS) expect(metricText(id, null, t)).toBe('—')
    expect([percent(0), tokens(0), fullNumber(0, 'zh-CN'), duration(0, t)]).toEqual([
      '0%',
      '0',
      '0',
      '0 秒',
    ])
    expect([metricText('units', 0, t), metricText('costNano', 0, t)]).toEqual(['0', '¥0.00'])
  })

  test('a cost on unpriced calls is a lower bound, or "unpriced" when nothing is priced', () => {
    expect(pricedCost(41_200_000_000, false, t)).toBe('¥41.20')
    expect(pricedCost(41_200_000_000, true, t)).toBe('¥41.20 起')
    expect(pricedCost(0, true, t)).toBe('未定价')
    expect([pricedCost(41_200_000_000, true, en), pricedCost(0, true, en)]).toEqual([
      'From ¥41.20',
      'Unpriced',
    ])
    expect(metricText('costNano', 41_200_000_000, t, { unpriced: true })).toBe('¥41.20 起')
    expect(metricText('costNanoPerUnit', 0, t, { unpriced: true })).toBe('未定价')
    // Under a millionth of a yuan is not zero either.
    expect(pricedCost(999, false, t)).toBe('< ¥0.000001')
    // A call's cost by its cost state, in the same words.
    expect(callCost({ costNano: 0, costState: 'none' }, t)).toBe('—')
    expect(callCost({ costNano: 8_000, costState: 'priced' }, t)).toBe('¥0.000008')
    expect(callCost({ costNano: 8_000, costState: 'partial' }, t)).toBe('¥0.000008 起')
    expect(callCost({ costNano: 0, costState: 'unpriced' }, t)).toBe('未定价')
  })

  test('rates, small decimals and compact token counts', () => {
    expect([percent(0.314), percent(1), percent(0.005)]).toEqual(['31%', '100%', '1%'])
    expect([decimal(2.64), decimal(3), decimal(0.449), decimal(1.25, 2)]).toEqual([
      '2.6',
      '3',
      '0.4',
      '1.25',
    ])
    expect([tokens(820_000), tokens(1_000), tokens(31_000_000)]).toEqual(['820K', '1K', '31M'])
    expect(cost(41_200_000_000)).toBe('¥41.20')
    // The four classes add up to the token total; reasoning is already inside output.
    expect(tokenTotal({ input: 1, cacheRead: 2, cacheWrite: 3, output: 4 })).toBe(10)
  })

  test('one name for a runtime: a registration by its name, the built-in runtime as such', () => {
    const row = (runtimeId: string | null, runtimeName: string | null) => ({
      runtimeId,
      runtimeName,
      protocol: 'opencode',
    })
    expect(runtimeLabel(row('builtin:opencode', null), t)).toBe('内置 opencode')
    expect(runtimeLabel(row('builtin:opencode', null), en)).toBe('Built-in opencode')
    expect(runtimeLabel(row('rt-1', 'opencode-hw'), t)).toBe('opencode-hw')
    expect(runtimeLabel(row('rt-1', null), t)).toBe('opencode')
    // Settings knows a price line is the built-in one without reading its id.
    expect(runtimeLabel({ ...row('rt-x', 'ignored'), builtin: true }, t)).toBe('内置 opencode')
    // The text belongs to the pricing vocabulary, not to the observation page.
    expect(t('observationPricing.builtinRuntime', { protocol: 'claude' })).toBe('内置 claude')
  })

  test('one date-time format: with the year, without it (and with seconds for calls), a day', () => {
    const at = new Date(2026, 10, 27, 9, 5, 7).getTime()
    const same = (options: Intl.DateTimeFormatOptions) =>
      new Date(at).toLocaleString('zh-CN', options)
    expect(dateTime(at, 'zh-CN')).toBe(
      same({
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      }),
    )
    expect(shortDateTime(at, 'zh-CN')).toBe(
      same({ month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
    )
    expect(shortDateTime(at, 'zh-CN', { seconds: true })).toBe(
      same({
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    )
    expect(calendarDate(at, 'zh-CN')).toBe(
      new Date(at).toLocaleDateString('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }),
    )
    expect(dateTime(at, 'zh-CN')).toContain('2026')
    expect(shortDateTime(at, 'zh-CN')).not.toContain('2026')
  })

  test('system work is named as Settings › 系统 Agent names it', () => {
    expect(systemWorkLabel('merge-resolve', t)).toBe('合并冲突解决')
    expect(systemWorkLabel('commit-push', t)).toBe('提交推送')
    expect(systemWorkLabel('change-narrative', t)).toBe('变更导读')
    expect(systemWorkLabel('process-insight', t)).toBe('文本主题分析')
    expect(systemWorkLabel('future-kind', t)).toBe('future-kind')
  })

  test('a name from an employee type in the reader language', () => {
    const label = { 'zh-CN': '修复检视问题', 'en-US': 'Fix review issues' }
    expect([
      labelText(label, 'zh-CN'),
      labelText(label, 'en-US'),
      labelText('plain', 'en'),
    ]).toEqual(['修复检视问题', 'Fix review issues', 'plain'])
  })
})

describe('RFC-630 metrics', () => {
  test('every metric has a kind, and the rates are exactly the metrics changes are stated in points for', () => {
    expect(Object.keys(OBSERVATION_METRIC_KIND).sort()).toEqual([...OBSERVATION_METRIC_IDS].sort())
    const rates = OBSERVATION_METRIC_IDS.filter((id) => OBSERVATION_METRIC_KIND[id] === 'rate')
    expect(new Set(rates)).toEqual(new Set(OBSERVATION_RATE_METRICS))
  })

  test('one metric of each kind', () => {
    expect(metricText('successRate', 0.314, t)).toBe('31%')
    expect(metricText('leadP50', 9 * HOUR + 40 * MIN, t)).toBe('9 小时 40 分')
    expect(metricText('tokensPerUnit', 1_450_000, t)).toBe('1.45M')
    expect(metricText('costNanoPerUnit', 2_000_000_000, t)).toBe('¥2.00')
    expect(metricText('runs', 1_234, t)).toBe('1,234')
    expect(metricText('interventionsPerUnit', 2.64, t)).toBe('2.6')
  })

  test('one name per metric, worded for the scope: tasks, cases, executions, calls, a part', () => {
    expect(unitNoun('workflow')).toBe('task')
    expect(unitNoun('agent')).toBe('task')
    expect(unitNoun('digital-employee')).toBe('case')
    expect(unitNoun(null)).toBe('both')
    expect(scopeWords('digital-employee', t)).toEqual({ noun: '交办', per: '每次交办的' })
    expect(metricLabel('tokensPerUnit', t, { type: 'workflow' })).toBe('每个任务的 Token')
    expect(metricLabel('costNanoPerUnit', t, { type: 'digital-employee' })).toBe('每次交办的成本')
    expect(metricLabel('tokensPerUnit', t)).toBe('每个的 Token')
    expect(metricLabel('units', t)).toBe('任务与交办数')
    expect(metricLabel('units', t, { type: 'workgroup' })).toBe('任务数')
    expect(metricLabel('units', t, { grain: 'part' })).toBe('涉及的任务与交办')
    expect(metricLabel('runs', t)).toBe('执行次数')
    expect(metricLabel('runs', t, { runsAre: 'calls' })).toBe('调用次数')
    expect(metricLabel('runFailureRate', t)).toBe('执行失败率')
    expect(metricLabel('runFailureRate', t, { runsAre: 'calls' })).toBe('调用失败率')
    expect(metricLabel('runMsP50', t, { runsAre: 'calls' })).toBe('调用时长中位数')
    expect(metricLabel('failedRuns', t, { runsAre: 'calls' })).toBe('失败或中断的调用')
    expect(metricLabel('gateRejectRate', t)).toBe('打回率')
    expect(metricLabel('gateRejectRate', t, { grain: 'part' })).toBe('产出被打回的比例')
    expect(metricLabel('retryRate', t)).toBe('失败重试率')
    expect(metricDetail('flowEfficiency', t)).toBe('自动执行 ÷ 总历时')
    expect(metricDetail('runFailureRate', t, { runsAre: 'calls' })).toBe(
      '失败或中断的调用 ÷ 已结束的调用',
    )
    expect(metricLabel('tokensPerUnit', en, { type: 'digital-employee' })).toBe(
      'Tokens per assignment',
    )
    // No placeholder is ever left in a name or a definition.
    for (const id of OBSERVATION_METRIC_IDS)
      for (const wording of [
        {},
        { type: 'workflow' as const, runsAre: 'calls' as const },
        { type: 'digital-employee' as const, grain: 'part' as const },
      ]) {
        expect(metricLabel(id, t, wording)).not.toMatch(/\{\{|observation\./)
        expect(metricDetail(id, en, wording)).not.toMatch(/\{\{|observation\./)
      }
  })
})

describe('RFC-630 change against a baseline', () => {
  test('nothing without a value, a baseline, or a visible change', () => {
    expect(metricDelta('leadP50', 10, null, t)).toBeNull()
    expect(metricDelta('leadP50', null, 12, t)).toBeNull()
    expect(metricDelta('leadP50', undefined, undefined, t)).toBeNull()
    expect(metricDelta('leadP50', 12, 12, t)).toBeNull()
    // 0.02 percentage points rounds away.
    expect(metricDelta('runFailureRate', 0.1002, 0.1, t)).toBeNull()
  })

  test('rates move in percentage points', () => {
    expect(metricDelta('successRate', 0.7, 0.9, t)).toEqual({
      direction: 'down',
      tone: 'bad',
      text: '降 20 个百分点 · 较上一期（变差）',
    })
    expect(metricDelta('waitShare', 0.52, 0.5, t)).toEqual({
      direction: 'up',
      tone: 'bad',
      text: '升 2 个百分点 · 较上一期（变差）',
    })
    expect(metricDelta('firstPassRate', 0.31, 0.26, t, 'version')).toEqual({
      direction: 'up',
      tone: 'good',
      text: '升 5 个百分点 · 较分界之前（变好）',
    })
    expect(metricDelta('successRate', 0.7, 0.9, en)?.text).toBe(
      'down 20 points · vs previous period (worse)',
    )
  })

  test('everything else moves in percent', () => {
    expect(metricDelta('leadP50', 86, 100, t)).toEqual({
      direction: 'down',
      tone: 'good',
      text: '降 14% · 较上一期（变好）',
    })
    expect(metricDelta('tokensPerUnit', 120, 100, t)).toEqual({
      direction: 'up',
      tone: 'bad',
      text: '升 20% · 较上一期（变差）',
    })
    expect(metricDelta('costNano', 1_025, 1_000, t)?.text).toBe('升 2.5% · 较上一期（变差）')
    expect(metricDelta('costNano', 5, 0, t)).toEqual({
      direction: 'up',
      tone: 'bad',
      text: '基线为 0 · 较上一期（变差）',
    })
  })

  test('counts and the system work share get a direction but no verdict', () => {
    expect(metricDelta('units', 12, 8, t)).toEqual({
      direction: 'up',
      tone: 'neutral',
      text: '升 50% · 较上一期',
    })
    expect(metricDelta('systemShare', 0.3, 0.2, t)).toEqual({
      direction: 'up',
      tone: 'neutral',
      text: '升 10 个百分点 · 较上一期',
    })
  })
})

describe('RFC-630 where the time went', () => {
  test('running, each kind of waiting and the rest, in the unified wording', () => {
    const parts = timeParts(
      { autoMs: 3 * HOUR, waits: [{ kind: 'review', ms: 4 * HOUR }], otherMs: 2 * HOUR },
      t,
    )
    expect(parts.map((part) => [part.key, part.label, part.fill, part.valueText])).toEqual([
      ['auto', '自动执行', 'cat-1', '3 小时 0 分'],
      ['review', '等待评审', 'cat-2', '4 小时 0 分'],
      ['other', '排队与中断', 'other', '2 小时 0 分'],
    ])
    // The same wait has the same colour whatever else is on the bar.
    expect(
      timeParts({ autoMs: HOUR, waits: [{ kind: 'clarify', ms: HOUR }], otherMs: 0 }, t).map(
        (part) => part.fill,
      ),
    ).toEqual(['cat-1', 'cat-3'])
  })

  test('two kinds of waiting that share a colour are never drawn as two parts', () => {
    // A workgroup's completion and an employee's approval share a colour: only a view that mixes
    // the types holds both.
    const parts = timeParts(
      {
        autoMs: HOUR,
        waits: [
          { kind: 'completion', ms: 2 * HOUR },
          { kind: 'approval', ms: 3 * HOUR },
        ],
        otherMs: HOUR,
      },
      t,
    )
    expect(parts.map((part) => [part.key, part.label, part.fill, part.amount])).toEqual([
      ['auto', '自动执行', 'cat-1', HOUR],
      ['completion', '等待完成确认', 'cat-4', 2 * HOUR],
      // The later one is hatched waiting of its own, never queueing.
      [OTHER_WAITS_PART, '等待其他人工门（外部审批）', 'wait', 3 * HOUR],
      ['other', '排队与中断', 'other', HOUR],
    ])
    expect(new Set(parts.map((part) => part.fill)).size).toBe(parts.length)
  })

  // RFC-630 local check (2026-11-28, real data): under "everything" a workgroup's clarify and an
  // employee's block were both waiting, the block shared the clarify colour and its seven minutes
  // were drawn as "queueing, interruptions and other waiting" — the efficiency split showed 6% of
  // the time waiting on people beside a tile saying 24%, and the human split, which is only about
  // waiting, showed 75% as queueing.
  test('within one capability type every kind of waiting has its own colour', () => {
    const kindsOf: Record<string, readonly ProcessGateKind[]> = {
      workflow: ['review', 'clarify'],
      workgroup: ['clarify', 'completion', 'delivery', 'plan-confirm'],
      'digital-employee': ['review', 'clarify', 'approval', 'blocked'],
      // The real data's mix under "everything".
      mixed: ['clarify', 'completion', 'blocked'],
    }
    for (const [type, kinds] of Object.entries(kindsOf)) {
      const split = { autoMs: HOUR, waits: kinds.map((kind) => ({ kind, ms: HOUR })), otherMs: 0 }
      expect(coloredWaits([split]).folded, type).toEqual([])
      expect(
        timeParts(split, t).map((part) => part.key),
        type,
      ).toEqual(['auto', ...PROCESS_GATE_KINDS.filter((kind) => kinds.includes(kind))])
    }
  })

  test('the waiting parts add up to the waiting, and the muted part is only queueing', () => {
    const waits = PROCESS_GATE_KINDS.map((kind, index) => ({ kind, ms: (index + 1) * HOUR }))
    const parts = timeParts({ autoMs: HOUR, waits, otherMs: 2 * HOUR }, t)
    const waiting = parts.filter((part) => part.key !== 'auto' && part.key !== 'other')
    expect(waiting.reduce((sum, part) => sum + part.amount, 0)).toBe(
      waits.reduce((sum, wait) => sum + wait.ms, 0),
    )
    expect(parts.find((part) => part.key === 'other')).toMatchObject({
      label: '排队与中断',
      amount: 2 * HOUR,
    })
    // Every kind that found no colour is named on the hatched part.
    expect(parts.find((part) => part.key === OTHER_WAITS_PART)).toMatchObject({
      label: '等待其他人工门（人类成员交付、外部审批、阻塞）',
      fill: 'wait',
      amount: (4 + 6 + 7) * HOUR,
    })
    // The human split has no queueing: only waiting.
    expect(timeParts({ autoMs: null, waits, otherMs: 0 }, t).map((part) => part.key)).not.toContain(
      'other',
    )
  })

  test('bars that share a legend share one colour assignment; the legend lists every part', () => {
    const rows = [
      { autoMs: HOUR, waits: [], otherMs: HOUR },
      { autoMs: HOUR, waits: [{ kind: 'clarify' as const, ms: 2 * HOUR }], otherMs: 0 },
      { autoMs: HOUR, waits: [{ kind: 'review' as const, ms: HOUR }], otherMs: HOUR },
      // A workgroup's completion, then an employee's approval: the two share a colour.
      { autoMs: HOUR, waits: [{ kind: 'completion' as const, ms: HOUR }], otherMs: 0 },
      { autoMs: HOUR, waits: [{ kind: 'approval' as const, ms: 3 * HOUR }], otherMs: 0 },
    ]
    const scheme = coloredWaits(rows)
    expect([...scheme.colored]).toEqual(['review', 'clarify', 'completion'])
    expect(scheme.folded).toEqual(['approval'])
    expect(timeLegend(rows, t, scheme).map((part) => [part.key, part.label, part.fill])).toEqual([
      ['auto', '自动执行', 'cat-1'],
      ['review', '等待评审', 'cat-2'],
      ['clarify', '等待反问回答', 'cat-3'],
      ['completion', '等待完成确认', 'cat-4'],
      [OTHER_WAITS_PART, '等待其他人工门（外部审批）', 'wait'],
      ['other', '排队与中断', 'other'],
    ])
    // The approval row draws its three hours hatched, never in completion's colour.
    expect(
      timeParts(rows[4]!, t, scheme).map((part) => [part.key, part.fill, part.amount]),
    ).toEqual([
      ['auto', 'cat-1', HOUR],
      [OTHER_WAITS_PART, 'wait', 3 * HOUR],
    ])
    // On its own the same row would have coloured `approval`: the scheme is per view.
    expect(timeParts(rows[4]!, t).map((part) => part.key)).toEqual(['auto', 'approval'])
    expect(timeLegend([], t)).toEqual([])
  })

  test('a unit without a running-time record has no running part', () => {
    expect(
      timeParts({ autoMs: null, waits: [], otherMs: null }, t).map((part) => part.key),
    ).toEqual(['other'])
  })
})

describe('RFC-630 heat of the stage overview', () => {
  test('levels come from rank, with the lowest and highest value for the legend', () => {
    expect(heatColumn([10, null, 500, 20, 10])).toEqual({
      levels: [1, 0, 5, 3, 1],
      min: 10,
      max: 500,
    })
    expect(heatColumn([null, null])).toEqual({ levels: [0, 0], min: null, max: null })
    // One distinct value sits in the middle, not at either end.
    expect(heatColumn([7, 7]).levels).toEqual([3, 3])
  })
})

describe('RFC-630 names of stages and members', () => {
  test('platform work and unattributed consumption get product names; canvas nodes keep theirs', () => {
    expect(
      PROCESS_SYSTEM_STAGES.map((key) =>
        stageName({ key, label: key, kind: 'system' }, t, 'zh-CN'),
      ),
    ).toEqual(['仓库准备', '提交推送', '合并冲突解决', '动态编排', '其它系统工作'])
    expect(
      stageName(
        { key: PROCESS_UNATTRIBUTED_STAGE, label: 'unattributed', kind: 'unattributed' },
        t,
        'zh-CN',
      ),
    ).toBe('不属于具体环节')
    expect(stageName({ key: 'design', label: 'Design', kind: 'agent-single' }, t, 'zh-CN')).toBe(
      'Design',
    )
    // A removed node keeps its id as its name.
    expect(stageName({ key: 'old', label: 'old', kind: 'unattributed' }, t, 'zh-CN')).toBe('old')
    // A colon in a key would be read as a message namespace.
    expect(systemStageMessageKey('system:repo-prep')).toBe('system-repo-prep')
  })

  test('a stage or member the server could not name is called by its role, never by its key', () => {
    expect(
      stageName({ key: 'member-human', label: 'member-human', kind: 'member-human' }, t, 'zh-CN'),
    ).toBe('人类成员')
    expect(stageName({ key: 'leader', label: 'leader', kind: 'leader' }, t, 'zh-CN')).toBe('Leader')
    expect(stageName({ key: 'members', label: 'members', kind: 'member-agent' }, t, 'zh-CN')).toBe(
      'Agent 成员',
    )
    expect(
      stageName({ key: 'member:m1', label: 'coder-a', kind: 'member-agent' }, t, 'zh-CN'),
    ).toBe('coder-a')
    expect(memberName({ key: 'leader', name: 'planner', role: 'leader' }, t)).toBe('planner')
    expect(memberName({ key: 'member-human', name: null, role: 'member-human' }, t)).toBe(
      '人类成员',
    )
    expect(memberName({ key: 'unattributed', name: 'x', role: 'unattributed' }, t)).toBe(
      '归不到具体成员',
    )
  })

  test('stages read as a tree: a wrapper before what runs inside it, at any depth', () => {
    const stage = (key: string, parentKey: string | null = null) => ({ key, parentKey })
    const rows = stageTree([
      stage('design'),
      stage('code', 'loop'),
      stage('test', 'loop'),
      stage('loop', 'git'),
      stage('git'),
      stage('report'),
    ])
    expect(rows.map((row) => `${'  '.repeat(row.depth)}${row.stage.key}`)).toEqual([
      'design',
      'git',
      '  loop',
      '    code',
      '    test',
      'report',
    ])
    // A parent that is not listed leaves the stage at the top; nothing is ever dropped.
    expect(
      stageTree([stage('a', 'gone'), stage('b', 'b')]).map((row) => [row.stage.key, row.depth]),
    ).toEqual([
      ['a', 0],
      ['b', 0],
    ])
    // Two stages naming each other still get a row each.
    expect(
      stageTree([stage('x', 'y'), stage('y', 'x')])
        .map((row) => row.stage.key)
        .sort(),
    ).toEqual(['x', 'y'])
    expect(stageTree([])).toEqual([])
  })
})

describe('RFC-630 price drafts (Settings › 运行时 › Token 成本)', () => {
  const now = Date.UTC(2026, 9, 14, 8, 0)

  test('a draft starts from the current version, or empty (unknown) rates', () => {
    expect(initialPriceDraft('sonnet', null)).toMatchObject({
      model: 'sonnet',
      input: '',
      output: '',
    })
    expect(
      initialPriceDraft('sonnet', {
        id: 'p1',
        runtimeId: 'rt',
        model: 'sonnet',
        rates: { input: '3', cacheRead: '0.3', cacheWrite: null, output: '15' },
        effectiveFrom: 0,
        createdAt: 0,
        createdBy: 'admin',
        note: '',
      }),
    ).toMatchObject({ input: '3', cacheRead: '0.3', cacheWrite: '', output: '15' })
  })

  test('empty rates are unknown, saves apply on save and carry the compare-and-set base', () => {
    const prepared = preparePrice(
      { ...initialPriceDraft(' sonnet ', null), input: ' 3 ', output: '15.5', note: ' list ' },
      'p-latest',
      now,
    )
    expect(prepared.errors).toEqual({})
    expect(prepared.input).toEqual({
      model: 'sonnet',
      rates: { input: '3', cacheRead: null, cacheWrite: null, output: '15.5' },
      effectiveFrom: now,
      note: 'list',
      expectedLatestId: 'p-latest',
    })
  })

  test('invalid model, rates and past effective times are refused before any request', () => {
    const prepared = preparePrice(
      {
        ...initialPriceDraft('', null),
        input: '-1',
        cacheRead: '1.1234567',
        cacheWrite: '01',
        output: 'abc',
        effectiveFrom: '2000-01-01T00:00',
      },
      null,
      now,
    )
    expect(prepared.input).toBeUndefined()
    expect(prepared.errors).toEqual({
      model: 'observationPricing.invalidModel',
      input: 'observationPricing.invalidRate',
      cacheRead: 'observationPricing.invalidRate',
      cacheWrite: 'observationPricing.invalidRate',
      output: 'observationPricing.invalidRate',
      effectiveFrom: 'observationPricing.invalidEffectiveFrom',
    })
  })

  test('a future effective time is kept', () => {
    const future = new Date(now + 3_600_000)
    const local = `${future.getFullYear()}-${String(future.getMonth() + 1).padStart(2, '0')}-${String(
      future.getDate(),
    ).padStart(2, '0')}T${String(future.getHours()).padStart(2, '0')}:${String(
      future.getMinutes(),
    ).padStart(2, '0')}`
    const prepared = preparePrice(
      { ...initialPriceDraft('sonnet', null), input: '0', effectiveFrom: local },
      null,
      now,
    )
    expect(prepared.input?.effectiveFrom).toBe(now + 3_600_000)
    expect(prepared.input?.rates.input).toBe('0')
  })
})
