// RFC-630 proposal §7 (design/RFC-630-observability-scope-aspect-navigation) — the one vocabulary
// of the observation page (src/i18n/observation.ts).
//
// Locks: Chinese and English carry the same keys and are registered as `observation` in both
// bundles; every piece of server vocabulary the page renders (metric ids, cause groups, gate
// kinds, capability types, aspects, "break down by" dimensions, unit filters, statuses, hints,
// system-work kinds, origins, stage kinds, operations, buckets) has a name, so a new value
// cannot ship as a raw key; the unified names of §7's right-hand column are present; and the
// names §7 replaces do not come back in the new file.
import { describe, expect, test } from 'vitest'
import {
  OBSERVATION_ASPECTS,
  OBSERVATION_BUCKETS,
  OBSERVATION_BY,
  OBSERVATION_METRIC_IDS,
  OBSERVATION_NOT_APPLICABLE,
  OBSERVATION_TYPES,
  OBSERVATION_UNIT_FILTERS,
  OBSERVATION_UNIT_SORTS,
  OBSERVATION_UNIT_STATUSES,
  PROCESS_CAUSE_GROUPS,
  PROCESS_GATE_KINDS,
  PROCESS_HINT_IDS,
  PROCESS_HINT_SEVERITIES,
  PROCESS_OPERATION_ACTIONS,
  PROCESS_ORIGINS,
  PROCESS_STAGE_KINDS,
  PROCESS_SYSTEM_WORK_KINDS,
} from '@agent-workflow/shared'
import {
  OBSERVATION_CALL_WORDED_METRICS,
  OBSERVATION_PART_WORDED_METRICS,
} from '../src/components/observability/observationFormat'
import {
  OBSERVATION_COLUMN_SETS,
  OBSERVATION_RANGE_PRESETS,
} from '../src/components/observability/observationSearch'
import i18n from '../src/i18n'
import { enUS } from '../src/i18n/en-US'
import { observationEn, observationZh } from '../src/i18n/observation'
import { zhCN } from '../src/i18n/zh-CN'

function leaves(node: unknown, prefix = ''): [string, string][] {
  if (typeof node === 'string') return [[prefix, node]]
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    leaves(value, prefix === '' ? key : `${prefix}.${key}`),
  )
}

const zh = new Map(leaves(observationZh))
const enText = new Map(leaves(observationEn))
const zhBlob = [...zh.values()].join('\n')
const enBlob = [...enText.values()].join('\n')
const t = i18n.getFixedT('zh-CN')

/** The text of a key in both languages; empty when the key is missing. */
const both = (key: string) => [zh.get(key) ?? '', enText.get(key) ?? '']

describe('RFC-630 vocabulary: one file, two languages', () => {
  test('Chinese and English have exactly the same keys, and no empty text', () => {
    expect([...enText.keys()].sort()).toEqual([...zh.keys()].sort())
    for (const [key, value] of [...zh, ...enText]) expect(value.trim(), key).not.toBe('')
  })

  test('registered once as `observation` in both bundles; the two old vocabularies are gone', () => {
    expect(zhCN.observation).toBe(observationZh)
    expect(enUS.observation).toBe(observationEn)
    // RFC-630 §10: `runObservability.ts` and `processMetrics.ts` were removed with the old page.
    for (const bundle of [zhCN, enUS]) {
      expect(Object.keys(bundle)).not.toContain('runObservability')
      expect(Object.keys(bundle)).not.toContain('processMetrics')
    }
    expect(t('observation.page.title')).toBe('运行观测与统计')
    expect(i18n.getFixedT('en-US')('observation.entry.label')).toBe('View observation')
  })
})

describe('RFC-630 vocabulary: every value the page renders has a name', () => {
  test('metrics: a label and a definition each, with the call and part wordings', () => {
    for (const id of OBSERVATION_METRIC_IDS)
      for (const field of ['label', 'detail'])
        for (const text of both(`metric.${id}.${field}`))
          expect(text, `${id}.${field}`).not.toBe('')
    for (const id of OBSERVATION_CALL_WORDED_METRICS)
      for (const field of ['callLabel', 'callDetail'])
        for (const text of both(`metric.${id}.${field}`))
          expect(text, `${id}.${field}`).not.toBe('')
    for (const id of OBSERVATION_PART_WORDED_METRICS)
      for (const field of ['partLabel', 'partDetail'])
        for (const text of both(`metric.${id}.${field}`))
          expect(text, `${id}.${field}`).not.toBe('')
  })

  test.each([
    ['cause group', PROCESS_CAUSE_GROUPS, 'cause'],
    ['gate kind', PROCESS_GATE_KINDS, 'gate'],
    ['wait of a gate kind', PROCESS_GATE_KINDS, 'wait'],
    ['capability type', OBSERVATION_TYPES, 'scope.type'],
    ['aspect', OBSERVATION_ASPECTS, 'aspect'],
    ['link to an aspect', OBSERVATION_ASPECTS, 'aspect.go'],
    ['dimension', OBSERVATION_BY, 'dimension'],
    ['unit filter', OBSERVATION_UNIT_FILTERS, 'records.units.filter'],
    ['unit status', OBSERVATION_UNIT_STATUSES, 'status'],
    ['unit sort', OBSERVATION_UNIT_SORTS, 'records.units.sort'],
    ['column set', OBSERVATION_COLUMN_SETS, 'records.units.columnSets'],
    ['range preset', OBSERVATION_RANGE_PRESETS, 'range'],
    ['trend bucket', OBSERVATION_BUCKETS, 'trend.bucket'],
    ['hint severity', PROCESS_HINT_SEVERITIES, 'hints.severity'],
    ['system work kind', PROCESS_SYSTEM_WORK_KINDS, 'systemWork'],
    ['origin', PROCESS_ORIGINS, 'origin'],
    ['stage kind', PROCESS_STAGE_KINDS, 'stageKind'],
    // Keyed with the action's dot written as a dash (a dot is a key path); see `operationName`.
    [
      'human operation',
      PROCESS_OPERATION_ACTIONS.map((action) => action.replace('.', '-')),
      'unit.operations.action',
    ],
    ['not-applicable reason', OBSERVATION_NOT_APPLICABLE, 'notApplicable'],
  ] as const)('every %s', (_what, values, prefix) => {
    for (const value of values)
      for (const text of both(`${prefix}.${value}`)) expect(text, `${prefix}.${value}`).not.toBe('')
  })

  test('every hint has its sentence', () => {
    for (const id of PROCESS_HINT_IDS)
      for (const text of [...both(`hints.hint.${id}.title`), ...both(`hints.hint.${id}.body`)])
        expect(text, id).not.toBe('')
  })

  test('the names for units with and without a source, per capability type', () => {
    for (const type of ['workflow', 'workgroup', 'digital-employee'] as const) {
      for (const text of both(`scope.noSource.${type}`)) expect(text).not.toBe('')
      for (const text of both(`scope.deleted.${type}`)) expect(text).not.toBe('')
      for (const text of both(`entry.hint.${type}`)) expect(text).not.toBe('')
    }
  })

  test('the three errors of a custom range and the seven data notes', () => {
    for (const error of ['invalid', 'order', 'tooLong'])
      for (const text of both(`range.error.${error}`)) expect(text).not.toBe('')
    // RFC-633: no note says "only the newest N" any more; a note counts the units whose
    // statistics failed.
    for (const note of [
      'own',
      'usageLowerBound',
      'unpriced',
      'withoutUsage',
      'withoutRuntime',
      'withoutCause',
      'failedUnits',
    ])
      for (const text of both(`notes.${note}`)) expect(text, note).not.toBe('')
    expect(zh.has('notes.partial')).toBe(false)
  })

  test('RFC-633: the words of freshness, the backfill, the comparison and the statistic job', () => {
    for (const key of [
      'freshness.live',
      'freshness.lag',
      'freshness.computed',
      'coverage.building',
      'coverage.notCovered',
      'coverage.notStarted',
      'coverage.unfinishedTitle',
      'coverage.unfinished',
      'coverage.unfinishedProgressLabel',
      'coverage.outside',
      'compare.unavailable.retention',
      'compare.unavailable.not-covered',
      'range.retentionClipped',
      'job.cancel',
      'job.rerun',
      'job.stale',
      'job.rerunningLabel',
      'job.rerunningNote',
      'records.units.pastEnd',
      'records.calls.pastEnd',
      'job.step.other',
      'job.error.other',
      'records.units.archived',
    ])
      for (const text of both(key)) expect(text, key).not.toBe('')
    expect(t('observation.freshness.live', { time: '10:00:37' })).toBe('实时 · 更新于 10:00:37')
    expect(t('observation.freshness.lag', { duration: '45 秒' })).toBe('统计延迟（约 45 秒）')
    expect(t('observation.coverage.building', { percent: 37 })).toBe('历史统计建立中 37%')
    expect(t('observation.freshness.computed', { time: '10:00' })).toBe('统计于 10:00')
    expect(t('observation.job.stale')).toContain('统计之后')
    // Takeover review (2026-12-02): a progress bar is named by what is in progress (F2-3); the
    // refusal of a read without a time range does not talk about a time range (F-F8); the count
    // of failed statistics says it is of the whole installation (F-F7).
    expect(t('observation.job.rerunningLabel')).toBe('正在重新统计这段时间')
    expect(t('observation.coverage.unfinished')).not.toContain('这段时间')
    expect(t('observation.notes.failedUnits', { count: '2' })).toContain('整个系统里有 2 个')
  })
})

describe('RFC-630 vocabulary: the names of proposal §7', () => {
  test('the unified names are there', () => {
    for (const name of [
      'Token',
      '输入',
      '输出',
      '缓存读取',
      '缓存写入',
      '成本',
      '总历时',
      '交付周期',
      '自动执行',
      '等人',
      '排队与中断',
      '执行时长',
      '调用时长',
      '流动效率',
      '环节',
      '节点',
      '成员',
      '工作项',
      '失败重试',
      '失败重试率',
      '打回率',
      '评审打回率',
      '产出被打回的比例',
      '首次执行',
      '评审返工',
      '反问后续跑',
      '其它重跑',
      '合并冲突解决',
      '提交推送',
      '变更导读',
      '文本主题分析',
      '记忆提取',
      '分支追问',
      // Settings › 系统 Agent calls it 意图构建; the category names follow Settings (proposal §7).
      '意图构建',
      'MCP 测试',
      '运行时探测',
      '未标明用途',
      '系统工作',
      '任务之外的平台调用',
      '人发的消息与派单',
      'MR 上人提的检视意见',
      '查看观测',
      '运行观测与统计',
      '失败或中断的调用',
      '已中断',
      '中断的执行',
      '执行失败率',
      '调用失败率',
      '执行次数',
      '调用次数',
      '提升点',
      '优先处理',
      '值得关注',
      '供参考',
      '期间实际消耗',
      '现在在等谁',
      '任务成员',
      '全过程',
      '在子任务里',
      '人工门的种类',
      '处理人',
    ])
      expect(zhBlob, name).toContain(name)
    // Names built from a scope's words.
    expect(
      t('observation.metric.tokensPerUnit.label', { per: t('observation.scope.per.task') }),
    ).toBe('每个任务的 Token')
    expect(
      t('observation.metric.costNanoPerUnit.label', { per: t('observation.scope.per.case') }),
    ).toBe('每次交办的成本')
    expect(t('observation.cause.nth', { cause: t('observation.cause.auto-retry'), n: 2 })).toBe(
      '失败重试 #2',
    )
    expect(t('observation.cause.nth', { cause: t('observation.cause.review-rework'), n: 1 })).toBe(
      '评审返工 #1',
    )
    // The five capability types, named as the task list names them.
    expect(OBSERVATION_TYPES.map((type) => zh.get(`scope.type.${type}`))).toEqual([
      '工作流',
      '工作组',
      '数字员工',
      '单代理',
      '任务之外的平台调用',
    ])
    expect(OBSERVATION_ASPECTS.map((aspect) => zh.get(`aspect.${aspect}`))).toEqual([
      '概况',
      '成本',
      '效率',
      '质量',
      '人工介入',
      '稳定性',
      '明细',
    ])
  })

  test('the names §7 replaces are gone from the new file', () => {
    for (const name of [
      '期间 Token',
      'Token 合计',
      '总 tokens',
      '缓存创建',
      '人民币估值',
      '人民币',
      '墙钟',
      '运行态时长',
      '自动重试',
      '合并冲突处理',
      '提交与推送',
      '变更叙述',
      '过程主题分析',
      '系统执行',
      '人的介入',
      '查看度量',
      '过程度量',
      '被打回率',
      '平台工作',
      '每任务',
    ])
      expect(zhBlob, name).not.toContain(name)
    for (const name of ['View metrics', 'Process metrics', 'CNY', 'Wall clock', 'Automatic retr'])
      expect(enBlob, name).not.toContain(name)
  })
})
