// RFC-630 proposal §5.3 "类型特有的内容" (design/RFC-630-observability-scope-aspect-navigation) —
// the columns only one capability type has, appended to the "by stage" and "by capability"
// tables after the aspect's own columns.
//
// By stage (one capability: its type's own stage rows, matched by stage key; one task or case:
// its unit stage rows):
//   workflow   · time: loop rounds per task (mean and max), shards per task, a wrapper's own span
//              · stability: loop cap rate, shard failure rate
//              · human: clarify trigger rate
//              · cost: "它调起的任务" on a call node (what the tasks it started spent)
//   workgroup  · time: cards taken per task
//              · stability: card failure rate, protocol retry rate
//              · human: questions asked, a human member's delivery time
//   employee   · time: rounds per case, time per round
//              · stability: attempts per round
//              · cost: "它调起的任务" on a work item that used a workflow as a tool
// A number the generic columns of the stage table already show (the share of outputs rejected,
// a member's execution time, a work item's failure rate) is not repeated here.
//   one unit   · quality and human: review comments and questions raised at the stage
//              · cost: "它调起的任务"
// By capability (the scope is the workgroup type or the digital-employee type), from `row.extra`:
//   workgroup  · overview: mode · time: rounds, cards per task · cost: coordination share
//   employee   · quality: merge rate · human: blocked rate
//
// "它调起的任务" is what other tasks spent: it is a column of its own and never part of the
// table's totals (proposal §6.2), so it reads only `row.invoked`, which a totals row never has.
import type { TFunction } from 'i18next'
import type {
  ObservationAspect,
  ObservationBreakdownRow,
  ObservationCapabilityDetail,
  ObservationType,
  ProcessStageKind,
  ProcessStageRow,
  ProcessUnitStageRow,
  ProcessWorkItemRow,
  ProcessWorkgroupMemberRow,
} from '@agent-workflow/shared'
import type { BreakdownExtraColumn } from './BreakdownTable'
import {
  DASH,
  count,
  decimal,
  durationSpread,
  percent,
  pricedCost,
  scopeWords,
  tokens,
  type Translate,
} from './observationFormat'

/** The kinds of stage that start other tasks. */
const INVOKING_KINDS: ReadonlySet<ProcessStageKind> = new Set([
  'call-workflow',
  'call-workgroup',
  'work-item-tool',
])

const isWrapper = (kind: ProcessStageKind) => kind.startsWith('wrapper-')

// The texts of a wrapper's own numbers, shared by the "by stage" columns and the card of one
// wrapper (`WrapperFactsCard`), so the two never word them differently.

/** Loop rounds per task: the mean, and the most any task took when that differs. */
export function loopRoundsText(stage: Pick<ProcessStageRow, 'loop'>, t: Translate): string {
  const loop = stage.loop
  if (loop === null || loop.roundsMean === null) return DASH
  // The mean hides the one task that went round and round; the most rounds any took says it.
  return loop.roundsMax !== null && loop.roundsMax !== loop.roundsMean
    ? t('observation.typeColumns.roundsMeanMax', {
        mean: decimal(loop.roundsMean),
        max: decimal(loop.roundsMax),
      })
    : decimal(loop.roundsMean)
}

/** How often a loop hit its round limit. */
export function loopCapRateText(stage: Pick<ProcessStageRow, 'loop'>, t: Translate): string {
  const loop = stage.loop
  if (loop === null || loop.capRate === null) return DASH
  return loop.capIncludesFullRuns
    ? t('observation.stages.loop.capRateFull', { value: percent(loop.capRate) })
    : percent(loop.capRate)
}

/** Shards per task of a fan-out. */
export function shardsText(stage: Pick<ProcessStageRow, 'fanout'>): string {
  return decimal(stage.fanout?.shardsMean)
}

/** A wrapper's own span, start to end each time; never added to what runs inside it. */
export function wrapperSpanText(
  stage: Pick<ProcessStageRow, 'kind' | 'durationMs'>,
  t: Translate,
): string {
  return isWrapper(stage.kind) ? durationSpread(stage.durationMs, t) : DASH
}

/** "¥2.40（3 个任务）": what the tasks a stage started spent; a dash for any other row. */
export function invokedCell(row: Pick<ObservationBreakdownRow, 'invoked'>, t: Translate): string {
  const invoked = row.invoked
  if (invoked === undefined || invoked.tasks === 0) return DASH
  return t('observation.typeColumns.invokedCell', {
    // Tokens without a price never read as free: "¥x 起", or "未定价" when nothing has a price.
    cost: pricedCost(invoked.costNano, invoked.unpriced, t),
    tokens: tokens(invoked.tokens),
    count: invoked.tasks,
  })
}

function invokedColumn(t: Translate): BreakdownExtraColumn {
  return {
    key: 'invoked',
    label: t('observation.invoked.column'),
    // What other tasks spent is not part of this table's totals row (proposal §6.2).
    hint: t('observation.breakdown.col.invokedHint'),
    numeric: true,
    cell: (row) => invokedCell(row, t),
  }
}

/** A column whose value is read from the type's own row of the same stage key. */
function byKey<T extends { readonly key: string }>(
  items: readonly T[],
  key: string,
  label: string,
  read: (item: T) => string,
): BreakdownExtraColumn {
  const index = new Map(items.map((item) => [item.key, item]))
  return {
    key,
    label,
    numeric: true,
    cell: (row) => {
      const item = index.get(row.key)
      return item === undefined ? DASH : read(item)
    },
  }
}

function workflowColumns(
  aspect: ObservationAspect,
  stages: readonly ProcessStageRow[],
  t: Translate,
): BreakdownExtraColumn[] {
  const column = (key: string, label: string, read: (stage: ProcessStageRow) => string) =>
    byKey(stages, key, label, read)
  const words = scopeWords('workflow', t)
  switch (aspect) {
    case 'time':
      return [
        column('loopRounds', t('observation.metric.loopRounds.label'), (stage) =>
          loopRoundsText(stage, t),
        ),
        column('shards', t('observation.metric.shards.label'), (stage) => shardsText(stage)),
        column('wrapperSpan', t('observation.metric.wrapperSpan.label'), (stage) =>
          wrapperSpanText(stage, t),
        ),
      ]
    case 'stability':
      return [
        column('loopCapRate', t('observation.metric.loopCapRate.label'), (stage) =>
          loopCapRateText(stage, t),
        ),
        column('shardFailureRate', t('observation.metric.shardFailureRate.label'), (stage) =>
          percent(stage.fanout?.shardFailureRate),
        ),
      ]
    case 'human':
      return [
        column('clarifyRate', t('observation.metric.clarifyRate.label', words), (stage) =>
          percent(stage.clarifyRate),
        ),
      ]
    // Quality has no column of its own: the share of outputs rejected is the generic
    // "产出被打回的比例" column of the stage table.
    case 'cost':
      return stages.some((stage) => INVOKING_KINDS.has(stage.kind)) ? [invokedColumn(t)] : []
    default:
      return []
  }
}

function workgroupColumns(
  aspect: ObservationAspect,
  members: readonly ProcessWorkgroupMemberRow[],
  t: Translate,
): BreakdownExtraColumn[] {
  const column = (
    key: string,
    label: string,
    read: (member: ProcessWorkgroupMemberRow) => string,
  ) => byKey(members, key, label, read)
  const human = (member: ProcessWorkgroupMemberRow) => member.role === 'member-human'
  switch (aspect) {
    // The execution time of a member is the generic duration columns of the stage table.
    case 'time':
      return [
        column(
          'cardsTaken',
          t('observation.typeColumns.cardsTaken', scopeWords('workgroup', t)),
          (member) => decimal(member.assignmentsPerUnit),
        ),
      ]
    case 'stability':
      return [
        column('cardFailureRate', t('observation.metric.assignmentFailureRate.label'), (member) =>
          percent(member.failureRate),
        ),
        column('protocolRetryRate', t('observation.metric.protocolRetryRate.label'), (member) =>
          percent(member.protocolRetryRate),
        ),
      ]
    case 'human':
      return [
        column('memberClarify', t('observation.metric.memberClarify.label'), (member) =>
          decimal(member.clarifyPerUnit),
        ),
        column('deliveryTime', t('observation.metric.deliveryTime.label'), (member) =>
          human(member) ? durationSpread(member.deliveryMs, t) : DASH,
        ),
      ]
    default:
      return []
  }
}

function employeeColumns(
  aspect: ObservationAspect,
  items: readonly ProcessWorkItemRow[],
  t: Translate,
): BreakdownExtraColumn[] {
  const column = (key: string, label: string, read: (item: ProcessWorkItemRow) => string) =>
    byKey(items, key, label, read)
  switch (aspect) {
    case 'time':
      return [
        column('workItemRounds', t('observation.metric.workItemRounds.label'), (item) =>
          decimal(item.roundsPerUnit),
        ),
        column('roundTime', t('observation.metric.roundTime.label'), (item) =>
          durationSpread(item.roundMs, t),
        ),
      ]
    // The failure rate of a work item is the generic failure-rate column of the stage table.
    case 'stability':
      return [
        column('attemptsPerRound', t('observation.metric.attemptsPerRound.label'), (item) =>
          decimal(item.attemptsPerRound),
        ),
      ]
    case 'cost':
      return items.some((item) => INVOKING_KINDS.has(item.kind)) ? [invokedColumn(t)] : []
    default:
      return []
  }
}

function unitColumns(
  aspect: ObservationAspect,
  stages: readonly ProcessUnitStageRow[],
  t: Translate,
  language: string,
): BreakdownExtraColumn[] {
  const column = (key: string, label: string, read: (stage: ProcessUnitStageRow) => string) =>
    byKey(stages, key, label, read)
  const comments = column('comments', t('observation.typeColumns.comments'), (stage) =>
    stage.comments > 0 ? count(stage.comments, language) : DASH,
  )
  switch (aspect) {
    case 'quality':
      return [comments]
    case 'human':
      return [
        comments,
        column('questions', t('observation.typeColumns.questions'), (stage) =>
          stage.questions > 0 ? count(stage.questions, language) : DASH,
        ),
      ]
    case 'cost':
      return stages.some((stage) => INVOKING_KINDS.has(stage.kind)) ? [invokedColumn(t)] : []
    default:
      return []
  }
}

/** For the "by stage" table of an aspect. `detail` in a capability scope, `unitStages` in a unit scope. */
export function stageTypeColumns(input: {
  aspect: ObservationAspect
  type: ObservationType | null
  detail: ObservationCapabilityDetail | null
  unitStages: readonly ProcessUnitStageRow[] | null
  t: TFunction
  language: string
}): readonly BreakdownExtraColumn[] {
  const t: Translate = input.t
  if (input.aspect === 'records') return []
  if (input.unitStages !== null) {
    // An agent task has one stage and nothing only its type has.
    if (input.type === 'agent' || input.type === 'platform') return []
    return unitColumns(input.aspect, input.unitStages, t, input.language)
  }
  const detail = input.detail
  if (detail === null) return []
  switch (detail.kind) {
    case 'workflow':
      return workflowColumns(input.aspect, detail.stages, t)
    case 'workgroup':
      return workgroupColumns(input.aspect, detail.members, t)
    case 'digital-employee':
      return employeeColumns(input.aspect, detail.workItems, t)
    default:
      return []
  }
}

/** For the "by capability" table when the scope is the workgroup or the digital-employee type. */
export function capabilityTypeColumns(input: {
  aspect: ObservationAspect
  type: ObservationType | null
  t: TFunction
}): readonly BreakdownExtraColumn[] {
  const t: Translate = input.t
  const extra = (
    key: string,
    label: string,
    read: (row: ObservationBreakdownRow) => string,
    numeric = true,
  ): BreakdownExtraColumn => ({ key, label, numeric, cell: read })
  if (input.type === 'workgroup') {
    switch (input.aspect) {
      case 'overview':
        return [
          extra(
            'mode',
            t('observation.typeColumns.mode'),
            (row) => {
              const mode = row.extra?.mode
              return mode === undefined || mode === null ? DASH : t(`observation.mode.${mode}`)
            },
            false,
          ),
        ]
      case 'time':
        return [
          extra('rounds', t('observation.metric.rounds.label'), (row) =>
            decimal(row.extra?.roundsPerUnit),
          ),
          extra(
            'cardsPerUnit',
            t('observation.typeColumns.cardsPerUnit', scopeWords('workgroup', t)),
            (row) => decimal(row.extra?.assignmentsPerUnit),
          ),
        ]
      case 'cost':
        return [
          extra('coordination', t('observation.metric.coordination.label'), (row) =>
            percent(row.extra?.coordinationShare),
          ),
        ]
      default:
        return []
    }
  }
  if (input.type === 'digital-employee') {
    switch (input.aspect) {
      case 'quality':
        return [
          extra('mergeRate', t('observation.metric.mergeRate.label'), (row) =>
            percent(row.extra?.mergeRate),
          ),
        ]
      case 'human':
        return [
          extra('blockedRate', t('observation.metric.blockedRate.label'), (row) =>
            percent(row.extra?.blockedRate),
          ),
        ]
      default:
        return []
    }
  }
  return []
}
