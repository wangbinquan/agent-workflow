// RFC-630 proposal §5.6 — the improvement hints of the overview ("提升点"): the RFC-616 rules,
// computed by the server from the measures, no model involved. For one capability every hint it
// triggers; across capabilities the server picks at most one per capability and one per rule, four
// in all, the most severe first. Each hint has a link to the aspect that explains it — in the
// capability it is about, with the kind of human gate selected where the hint names one.
import type { ReactElement } from 'react'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import {
  observationLevel,
  type ObservationHint,
  type ObservationSummary,
  type ObservationViewerScope,
  type ProcessGateKind,
  type ProcessHintSeverity,
} from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { EmptyState } from '@/components/EmptyState'
import { StatusChip, type StatusChipKind } from '@/components/StatusChip'
import { DASH, decimal, duration, percent, pricedCost, tokens, unitNoun } from './observationFormat'
import { pageLink, positionSearch, withFields } from './observationLinks'
import {
  breakdownRowName,
  capabilityName,
  gateName,
  onlyName,
  stageName,
  type ObservationNaming,
} from './observationNames'
import { observationPositionOf, type ObservationSearch } from './observationSearch'

/** How many hints a scope of several capabilities shows (proposal §5.6). */
export const OBSERVATION_HINTS_ACROSS = 4

const SEVERITY_CHIP: Readonly<Record<ProcessHintSeverity, StatusChipKind>> = {
  high: 'danger',
  mid: 'warn',
  info: 'info',
}

const numberOf = (value: string | number | null | undefined): number | null =>
  typeof value === 'number' ? value : null

/** The numbers and names a hint's sentence is filled with. */
export function hintValues(
  hint: ObservationHint,
  summary: ObservationSummary,
  naming: ObservationNaming,
): Record<string, string> {
  const { t } = naming
  const { params } = hint
  const share = (key: string) => percent(numberOf(params[key]))
  const time = (key: string) => duration(numberOf(params[key]), t)
  const gate = typeof params.gate === 'string' ? (params.gate as ProcessGateKind) : null
  const stageKey = typeof params.stageKey === 'string' ? params.stageKey : null
  // The hint carries the stage it names (its own capability's, or another's in a scope of
  // several). Failing that, the scope's own stage table names it, then the vocabulary (platform
  // stages), then the key.
  const own =
    hint.capability === null
      ? summary.breakdowns.stage?.rows.find((row) => row.key === stageKey)
      : undefined
  const type = hint.capability?.type ?? summary.scope.type
  return {
    unit: t(`observation.scope.one.${unitNoun(type)}`),
    stage:
      stageKey === null
        ? DASH
        : hint.stage !== null
          ? stageName(hint.stage, t, naming.language)
          : own !== undefined
            ? breakdownRowName('stage', own, naming)
            : onlyName({ kind: 'stage', key: stageKey }, naming),
    // "其中等待评审占 …" names the waiting; "评审的等待中位数 …" names the gate.
    gate:
      gate === null
        ? ''
        : hint.id === 'gate-slow'
          ? gateName(gate, t)
          : t(`observation.wait.${gate}`),
    share: share('share'),
    gateShare: share('gateShare'),
    rate: share('rate'),
    codeShare: share('codeShare'),
    failureRate: share('failureRate'),
    p50: time('p50'),
    p90: time('p90'),
    rounds: decimal(numberOf(params.rounds)),
    extraRounds: decimal(numberOf(params.extraRounds)),
    answered: String(params.answered ?? DASH),
    units: String(params.units ?? DASH),
    current: String(params.current ?? 0),
    tokens: tokens(numberOf(params.tokens)),
    cost: pricedCost(numberOf(params.costNano), summary.totals.unpricedCalls > 0, t),
    code: typeof params.code === 'string' ? params.code : '',
  }
}

/** Which of a hint's alternative sentences applies, from what its numbers contain. */
function bodyKey(hint: ObservationHint): 'body' | 'bodyPlain' {
  if (hint.id === 'wait-dominant') return hint.params.gate ? 'body' : 'bodyPlain'
  if (hint.id === 'auto-retry-high') return hint.params.code ? 'body' : 'bodyPlain'
  return 'body'
}

export function HintsCard(props: {
  summary: ObservationSummary
  search: ObservationSearch
  viewerScope: ObservationViewerScope
}): ReactElement {
  const { t, i18n } = useTranslation()
  const { summary, search, viewerScope } = props
  const position = observationPositionOf(search)
  const level = observationLevel(position)
  const across = level === 'all' || level === 'type'
  const naming: ObservationNaming = {
    t,
    language: i18n.language,
    identities: summary.identities,
    type: position.type,
  }
  const hints = summary.hints
  return (
    <Card
      title={t('observation.hints.title')}
      header={
        <p className="muted observation-agg__note">
          {across
            ? t('observation.hints.subtitleTop', { count: OBSERVATION_HINTS_ACROSS })
            : t('observation.hints.subtitle')}
        </p>
      }
      data-testid="observation-hints"
    >
      {hints.length === 0 ? (
        <EmptyState
          size="compact"
          title={t('observation.hints.empty')}
          description={t('observation.hints.emptyHint')}
        />
      ) : (
        <ul className="observation-agg__hints">
          {hints.map((hint, index) => {
            const values = hintValues(hint, summary, naming)
            const target =
              hint.capability === null
                ? { type: position.type, capability: position.capability, unit: null }
                : { type: hint.capability.type, capability: hint.capability.id, unit: null }
            const link = pageLink(
              withFields(
                positionSearch(search, target, viewerScope, hint.aspect),
                { gate: hint.gate ?? undefined },
                viewerScope,
              ),
            )
            const severity = hint.severity
            return (
              <li
                key={`${hint.id}:${hint.capability?.id ?? ''}:${index}`}
                className="observation-agg__hint"
                data-hint={hint.id}
              >
                <StatusChip kind={SEVERITY_CHIP[severity]}>
                  {t(`observation.hints.severity.${severity}`)}
                </StatusChip>
                <div className="observation-agg__hint-text">
                  {hint.capability === null ? null : (
                    <p className="observation-agg__sub">{capabilityName(hint.capability, t)}</p>
                  )}
                  <p className="observation-agg__hint-title">
                    {t(`observation.hints.hint.${hint.id}.title`, values)}
                  </p>
                  <p className="observation-agg__hint-body">
                    {t(`observation.hints.hint.${hint.id}.${bodyKey(hint)}`, values)}
                  </p>
                </div>
                <Link
                  className="btn btn--ghost btn--sm observation-agg__hint-go"
                  to={link.to}
                  search={link.search}
                >
                  {t('observation.hints.go', { aspect: t(`observation.aspect.${hint.aspect}`) })}
                </Link>
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )
}
