// RFC-630 proposal §5.2 item 5 / §5.3 (design/RFC-630-observability-scope-aspect-navigation) —
// every card an aspect has only for some scopes, rendered by the aggregate view after its own
// cards: the type-specific cards of "类型特有的内容", the details of the selected kind of human
// gate (human), the results of reviews and confirmations (quality), the counts (stability), the
// text-theme analysis (human, one capability) and the line "它调起的任务另花了 …" (cost). Which
// card appears where is the table in `capabilityCardsModel.ts`; nothing is rendered when the
// aspect has none, or does not apply to the scope.
//
// `ScopeFacts` — the mode of one workgroup — is shown above the overview tiles instead.
import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  ObservationAspect,
  ObservationSummary,
  ProcessGateKind,
  ProcessSubjectKind,
} from '@agent-workflow/shared'
import { EmptyState } from '@/components/EmptyState'
import { FilterBar, FilterField } from '@/components/FilterBar'
import { Segmented } from '@/components/Segmented'
import {
  capabilityCardIds,
  occurringGateKinds,
  ownCapability,
  selectedGateKind,
  type CapabilityCardId,
} from './capabilityCardsModel'
import { CardNote } from './capabilityCardParts'
import { DecisionOutcomeCard } from './DecisionOutcomeCard'
import { GateDetails } from './GateDetails'
import { gateName } from './observationNames'
import { scopeWords } from './observationFormat'
import { validateObservationSearch, type ObservationSearch } from './observationSearch'
import { ReviewOutcomeCard } from './ReviewOutcomeCard'
import { RoundsCard } from './RoundsCard'
import { StabilityFactsCard } from './StabilityFactsCard'
import { ThemesCard } from './ThemesCard'
import {
  EmployeeQualityCard,
  InvokedCard,
  MergeRequestCard,
  WorkgroupCostCard,
  WorkgroupHumanCard,
  WorkgroupTimeFacts,
} from './TypeFactsCards'

/** The mode of one workgroup, above the overview tiles (proposal §5.3). */
export function ScopeFacts(props: { summary: ObservationSummary }) {
  const { t } = useTranslation()
  const own = ownCapability(props.summary)
  if (own?.kind !== 'workgroup' || own.mode === null) return null
  return (
    <CardNote>
      {t('observation.typeFacts.modeNote', { mode: t(`observation.mode.${own.mode}`) })}
    </CardNote>
  )
}

/** "人工门的种类": only the kinds that occur in the scope; the choice lives in the address. */
function GateKindPicker(props: {
  kinds: readonly ProcessGateKind[]
  value: ProcessGateKind
  onPick: (kind: ProcessGateKind) => void
}) {
  const { t } = useTranslation()
  const label = t('observation.gates.pick')
  return (
    <FilterBar ariaLabel={label} density="compact">
      <FilterField label={label}>
        <div className="page-filter observation-cap__picker">
          <Segmented<ProcessGateKind>
            value={props.value}
            ariaLabel={label}
            options={props.kinds.map((kind) => ({ value: kind, label: gateName(kind, t) }))}
            onChange={props.onPick}
          />
        </div>
      </FilterField>
    </FilterBar>
  )
}

function HumanGates(props: {
  summary: ObservationSummary
  search: ObservationSearch
  onSearch: (next: ObservationSearch) => void
}) {
  const { t } = useTranslation()
  const { summary, search } = props
  const kinds = occurringGateKinds(summary)
  const kind = selectedGateKind(kinds, search.gate)
  if (kind === null)
    return (
      <EmptyState
        size="compact"
        title={t('observation.gates.none')}
        data-testid="observation-gate-none"
      />
    )
  return (
    <>
      <GateKindPicker
        kinds={kinds}
        value={kind}
        onPick={(next) =>
          props.onSearch(validateObservationSearch({ ...search, gate: next }, summary.viewerScope))
        }
      />
      <GateDetails kind={kind} summary={summary} />
    </>
  )
}

export function CapabilityCards(props: {
  summary: ObservationSummary
  aspect: ObservationAspect
  search: ObservationSearch
  /** For the human-gate kind picker (`search.gate`). */
  onSearch: (next: ObservationSearch) => void
  window: { readonly from: number; readonly to: number }
}) {
  const { t } = useTranslation()
  const { summary } = props
  const cards = capabilityCardIds(summary, props.aspect)
  if (cards.length === 0) return null
  const own = ownCapability(summary)
  const card = (id: CapabilityCardId) => {
    switch (id) {
      case 'invoked':
        return summary.invoked === null ? null : <InvokedCard invoked={summary.invoked} />
      case 'workgroupCost':
        return own?.kind === 'workgroup' ? (
          <WorkgroupCostCard detail={own} summary={summary} />
        ) : null
      case 'workgroupTime':
        return own?.kind === 'workgroup' ? (
          <WorkgroupTimeFacts detail={own} summary={summary} />
        ) : null
      case 'rounds':
        return own?.kind === 'workgroup' ? <RoundsCard detail={own} /> : null
      case 'reviewOutcome':
        return summary.gates.review === null ? null : (
          <ReviewOutcomeCard review={summary.gates.review} />
        )
      case 'decisionOutcome': {
        const workgroup = own?.kind === 'workgroup' ? own : null
        return (
          <DecisionOutcomeCard
            completion={summary.gates.completion ?? workgroup?.completion ?? null}
            planConfirm={summary.gates.planConfirm ?? workgroup?.planConfirm ?? null}
          />
        )
      }
      case 'employeeQuality':
        return own?.kind === 'digital-employee' ? (
          <EmployeeQualityCard detail={own} summary={summary} />
        ) : null
      case 'gateDetails':
        return <HumanGates summary={summary} search={props.search} onSearch={props.onSearch} />
      case 'workgroupHuman':
        return own?.kind === 'workgroup' ? <WorkgroupHumanCard detail={own} /> : null
      case 'mergeRequest':
        return own?.kind === 'digital-employee' ? <MergeRequestCard detail={own} /> : null
      case 'themes':
        return own === null || summary.scope.capability === null ? null : (
          <ThemesCard
            kind={own.kind satisfies ProcessSubjectKind}
            capabilityId={summary.scope.capability.id}
            window={props.window}
            noun={scopeWords(summary.scope.type, t).noun}
          />
        )
      case 'stability':
        return <StabilityFactsCard summary={summary} />
    }
  }
  return (
    <>
      {cards.map((id) => (
        <Fragment key={id}>{card(id)}</Fragment>
      ))}
    </>
  )
}
