// RFC-630 proposal §5.3 (design/RFC-630-observability-scope-aspect-navigation) — which of the
// cards that only some scopes have an aspect shows, as pure rules, so "each aspect shows these
// cards and no others" is one table that the page and the tests read alike.
//
//   cost       · "它调起的任务另花了 …" (one capability whose units started other tasks)
//              · one workgroup: coordination share and tokens by role
//   time       · one workgroup: its type facts (rounds, cards, member runs) and the rounds card
//   quality    · the results of reviews; the results of completion and plan confirmation
//              · one digital employee: its outcomes and merge rate
//   human      · the kind picker and the details of the selected kind of human gate
//              · one workgroup: messages and cards people sent · one digital employee: MR comments
//              · one workflow, workgroup or digital employee: the text-theme analysis
//   stability  · the counts (failure retries, interruptions, recoveries, …)
//
// Review *results* are in quality and review *waiting and handling* in human: each result has
// exactly one place. A type's own cards describe its whole runs, so they are not shown while a
// part filter is active.
import {
  PROCESS_GATE_KINDS,
  type ObservationAspect,
  type ObservationMetricId,
  type ObservationSummary,
  type ProcessCompared,
  type ProcessEmployeeSummary,
  type ProcessGateKind,
  type ProcessMetricId,
  type ProcessStageRow,
  type ProcessWorkflowSummary,
  type ProcessWorkgroupSummary,
} from '@agent-workflow/shared'
import type { MetricDelta } from '@/components/MetricTile'
import { metricDelta, type Translate } from './observationFormat'
import {
  breakdownRowName,
  memberName,
  onlyName,
  stageName,
  type ObservationNaming,
} from './observationNames'

export const CAPABILITY_CARDS = [
  'invoked',
  'workgroupCost',
  'workgroupTime',
  'rounds',
  'reviewOutcome',
  'decisionOutcome',
  'employeeQuality',
  'gateDetails',
  'workgroupHuman',
  'mergeRequest',
  'themes',
  'stability',
] as const
export type CapabilityCardId = (typeof CAPABILITY_CARDS)[number]

export type OwnCapabilityDetail =
  | ProcessWorkflowSummary
  | ProcessWorkgroupSummary
  | ProcessEmployeeSummary

/**
 * The type's own summary when the scope is one workflow, workgroup or digital employee and the
 * numbers are about whole runs; null otherwise (above the capability, one agent, a part filter).
 */
export function ownCapability(summary: ObservationSummary): OwnCapabilityDetail | null {
  if (summary.scope.capability === null || summary.scope.unit !== null) return null
  if (summary.grain !== 'unit') return null
  const detail = summary.capability
  if (detail === null || detail.kind === 'agent') return null
  return detail.kind === summary.scope.type ? detail : null
}

/**
 * proposal §5.3 (workflow, "只看一个包装器") — the wrapper the "only" filter names, with its own
 * stage row of the capability, when the filter is one loop, fan-out or Git wrapper of one
 * workflow; null otherwise (no filter, another kind of filter, a plain stage, another type). Under
 * a stage filter the summary still carries the whole workflow's stage rows, so the wrapper's own
 * rounds, shards and span are read from its row there.
 */
export function filteredWrapper(summary: ObservationSummary): ProcessStageRow | null {
  const only = summary.scope.only
  if (only === null || only.kind !== 'stage') return null
  const { type, capability, unit } = summary.scope
  if (type !== 'workflow' || capability === null || unit !== null) return null
  const detail = summary.capability
  if (detail === null || detail.kind !== 'workflow') return null
  const stage = detail.stages.find((row) => row.key === only.key)
  return stage !== undefined && stage.kind.startsWith('wrapper-') ? stage : null
}

/** The kinds of human gate that occur in the scope, in the vocabulary's order. */
export function occurringGateKinds(summary: ObservationSummary): ProcessGateKind[] {
  const present = new Set<ProcessGateKind>()
  for (const gate of summary.totals.gates)
    if (gate.rounds > 0 || gate.waitTotalMs > 0) present.add(gate.kind)
  const { review, clarify, mindmap, completion, planConfirm } = summary.gates
  if (review !== null && (review.rounds > 0 || review.voidRounds > 0)) present.add('review')
  if (clarify !== null && (clarify.rounds > 0 || clarify.voidRounds > 0)) present.add('clarify')
  if (mindmap !== null && mindmap.maps > 0) present.add('clarify')
  if (completion !== null && completion.rounds > 0) present.add('completion')
  if (planConfirm !== null && planConfirm.rounds > 0) present.add('plan-confirm')
  const detail = summary.capability
  if (detail?.kind === 'workgroup') {
    if (detail.human.deliveryMs.n > 0) present.add('delivery')
    if ((detail.completion?.rounds ?? 0) > 0) present.add('completion')
    if ((detail.planConfirm?.rounds ?? 0) > 0) present.add('plan-confirm')
  }
  if (detail?.kind === 'digital-employee') {
    if (detail.blocked.units > 0) present.add('blocked')
    if ((detail.approvals.perUnit ?? 0) > 0) present.add('approval')
  }
  return PROCESS_GATE_KINDS.filter((kind) => present.has(kind))
}

/** The kind the details show: the one in the address when it occurs, else the first that occurs. */
export function selectedGateKind(
  kinds: readonly ProcessGateKind[],
  asked: ProcessGateKind | undefined,
): ProcessGateKind | null {
  if (asked !== undefined && kinds.includes(asked)) return asked
  return kinds[0] ?? null
}

/** The cards of an aspect that only this scope has, in the order they are shown. */
export function capabilityCardIds(
  summary: ObservationSummary,
  aspect: ObservationAspect,
): CapabilityCardId[] {
  if (summary.notApplicable[aspect] !== undefined) return []
  const own = ownCapability(summary)
  const cards: CapabilityCardId[] = []
  switch (aspect) {
    case 'cost':
      if (summary.invoked !== null && summary.invoked.tasks > 0) cards.push('invoked')
      if (own?.kind === 'workgroup') cards.push('workgroupCost')
      break
    case 'time':
      if (own?.kind === 'workgroup') cards.push('workgroupTime', 'rounds')
      break
    case 'quality': {
      const { review, completion, planConfirm } = summary.gates
      const workgroup = own?.kind === 'workgroup' ? own : null
      if (review !== null && review.rounds > 0) cards.push('reviewOutcome')
      if (
        ((completion ?? workgroup?.completion ?? null)?.rounds ?? 0) > 0 ||
        ((planConfirm ?? workgroup?.planConfirm ?? null)?.rounds ?? 0) > 0
      )
        cards.push('decisionOutcome')
      if (own?.kind === 'digital-employee') cards.push('employeeQuality')
      break
    }
    case 'human':
      if (summary.scope.type === 'platform') break
      cards.push('gateDetails')
      if (own?.kind === 'workgroup') cards.push('workgroupHuman')
      if (own?.kind === 'digital-employee') cards.push('mergeRequest')
      // The analysis reads one capability's text; it is not offered for agents (proposal §3.2).
      if (own !== null) cards.push('themes')
      break
    case 'stability':
      if (summary.totals.stability !== null) cards.push('stability')
      break
    default:
      break
  }
  return cards
}

/**
 * The delta of a type's own metric (rounds, coordination, merge rate, …) against its baseline.
 * Those metrics are not observation metric ids, so the wording rule is borrowed from the id that
 * moves the same way and is written the same way: a rate is stated in percentage points, a mean
 * in percent, and the verdict follows the metric's own better direction.
 */
const DELTA_LIKE: Readonly<Record<ProcessMetricId, ObservationMetricId>> = {
  units: 'units',
  successRate: 'successRate',
  leadP50: 'leadP50',
  leadP90: 'leadP90',
  flowEfficiency: 'flowEfficiency',
  tokensPerUnit: 'tokensPerUnit',
  costNanoPerUnit: 'costNanoPerUnit',
  firstPassRate: 'firstPassRate',
  interventionsPerUnit: 'interventionsPerUnit',
  // Fewer is better, a mean count.
  roundsPerUnit: 'runsPerUnit',
  assignmentsPerUnit: 'runsPerUnit',
  // Lower is better, a rate.
  roundCapRate: 'retryRate',
  coordinationShare: 'wasteShare',
  protocolRetryRate: 'retryRate',
  blockedRate: 'waitShare',
  // Higher is better, a rate.
  mergeRate: 'successRate',
}

export function typeMetricDelta(
  id: ProcessMetricId,
  compared: ProcessCompared | undefined,
  summary: Pick<ObservationSummary, 'compare'>,
  t: Translate,
): MetricDelta | null {
  if (compared === undefined || summary.compare.mode === 'off') return null
  return metricDelta(
    DELTA_LIKE[id],
    compared.value,
    compared.baseline,
    t,
    summary.compare.mode === 'version' ? 'version' : 'period',
  )
}

/** Every stage key the summary refers to, with the name the page shows for it. */
export function stageNamesOf(
  summary: ObservationSummary,
  naming: ObservationNaming,
): (key: string) => string {
  const { t, language } = naming
  const names = new Map<string, string>()
  for (const row of summary.breakdowns.stage?.rows ?? [])
    names.set(row.key, breakdownRowName('stage', row, naming))
  const detail = summary.capability
  if (detail?.kind === 'workflow')
    for (const stage of detail.stages)
      if (!names.has(stage.key)) names.set(stage.key, stageName(stage, t, language))
  if (detail?.kind === 'workgroup')
    for (const member of detail.members)
      if (!names.has(member.key)) names.set(member.key, memberName(member, t))
  if (detail?.kind === 'digital-employee')
    for (const item of detail.workItems)
      if (!names.has(item.key)) names.set(item.key, stageName(item, t, language))
  return (key) => names.get(key) ?? onlyName({ kind: 'stage', key }, naming)
}
