// RFC-630 proposal §5.3 (human steps, one workflow, workgroup or digital employee) — the
// text-theme analysis: what the review comments, the questions and the other texts people wrote
// keep coming back to. It is the only part of the page that calls a model, so it runs only when
// asked (or weekly, if configured), says what it read and for whom, and shows people's own words
// next to each theme. Not offered for agents (proposal §3.2).
//
// Carried over from process-metrics/ProcessInsights.tsx; the outer tab shell is gone.
import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import type {
  ObservationLabel,
  ProcessSubjectKind,
  ProcessThemeGroup,
} from '@agent-workflow/shared'
import { EvaluationEntry } from '@/features/review-experiments/EvaluationEntry'
import { Card } from '@/components/Card'
import { EmptyState } from '@/components/EmptyState'
import { ErrorBanner } from '@/components/ErrorBanner'
import { LoadingState } from '@/components/LoadingState'
import { MeterBar } from '@/components/MeterBar'
import { NoticeBanner } from '@/components/NoticeBanner'
import { CardNote, CardSubtitle } from './capabilityCardParts'
import { calendarDate, dateTime, labelText, percent, type Translate } from './observationFormat'
import { useObservationInsight, useRequestObservationInsight } from './observationInsight'
import { systemStageMessageKey } from './observationNames'

function stageText(
  key: string,
  labels: Readonly<Record<string, ObservationLabel>>,
  t: Translate,
  language: string,
) {
  const label = labels[key]
  if (label === undefined || label === key)
    return t(`observation.systemStage.${systemStageMessageKey(key)}`, { defaultValue: key })
  return labelText(label, language)
}

function ThemeGroup(props: {
  subjectId: string
  from: number
  to: number
  group: ProcessThemeGroup
  kind: ProcessSubjectKind
  labels: Readonly<Record<string, ObservationLabel>>
}) {
  const { t, i18n } = useTranslation()
  const { group } = props
  return (
    <section className="observation-cap__theme-group" data-source={group.source}>
      <CardSubtitle>{t(`observation.themes.source.${group.source}`)}</CardSubtitle>
      <CardNote>
        {t(`observation.themes.items.${group.source}`, { count: group.items })}
        {group.truncated ? ` ${t('observation.themes.truncated')}` : ''}
      </CardNote>
      {group.themes.length === 0 ? (
        <CardNote>{t('observation.themes.noThemes')}</CardNote>
      ) : (
        group.themes.map((theme, index) => (
          // Two themes of one source may be given the same name by the model.
          <div key={`${index}:${theme.name}`} className="observation-cap__theme">
            <div className="observation-cap__theme-head">
              <span className="observation-cap__theme-name">{theme.name}</span>
              <span className="muted observation-cap__note">
                {t(`observation.themes.items.${group.source}`, { count: theme.items })}
                {theme.stages.length > 0
                  ? ` · ${t('observation.themes.stages', {
                      stages: theme.stages
                        .map((key) => stageText(key, props.labels, t, i18n.language))
                        .join(t('observation.page.listSeparator')),
                    })}`
                  : ''}
              </span>
            </div>
            <EvaluationEntry
              origin={{
                type: props.kind,
                subjectId: props.subjectId,
                from: props.from,
                to: props.to,
                theme: [theme.name, theme.advice, ...theme.quotes.map((q) => q.text)]
                  .filter(Boolean)
                  .join('\n'),
                unitIds: theme.quotes.map((q) => q.unitId),
              }}
            />
            <MeterBar share={theme.share} valueText={percent(theme.share)} />
            {theme.quotes.map((quote, quoteIndex) => (
              <blockquote key={quoteIndex} className="observation-cap__theme-quote">
                {quote.text}{' '}
                {props.kind === 'digital-employee' ? (
                  <Link
                    className="data-table__link"
                    to="/tasks/employee-cases/$caseId"
                    params={{ caseId: quote.unitId }}
                  >
                    {t('observation.themes.source.link.digital-employee')}
                  </Link>
                ) : (
                  <Link className="data-table__link" to="/tasks/$id" params={{ id: quote.unitId }}>
                    {t('observation.themes.source.link.task')}
                  </Link>
                )}
              </blockquote>
            ))}
            {theme.advice ? (
              <p className="observation-cap__theme-advice">
                <strong>{t('observation.themes.advice')}</strong>
                {theme.advice}
              </p>
            ) : null}
          </div>
        ))
      )}
      {group.otherItems > 0 && group.themes.length > 0 ? (
        <CardNote>{t('observation.themes.other', { count: group.otherItems })}</CardNote>
      ) : null}
    </section>
  )
}

export function ThemesCard(props: {
  kind: ProcessSubjectKind
  /** The capability id; `-` for units without a source. */
  capabilityId: string
  window: { readonly from: number; readonly to: number }
  /** What the scope's runs are called: 任务 / 交办. */
  noun: string
}) {
  const { t, i18n } = useTranslation()
  const args = { kind: props.kind, capabilityId: props.capabilityId, window: props.window }
  // "Nothing to read" is an answer about one capability and one range: it must not outlive them.
  const asked = `${props.kind}\u0000${props.capabilityId}\u0000${props.window.from}\u0000${props.window.to}`
  const [emptyFor, setEmptyFor] = useState<string | null>(null)
  const view = useObservationInsight(args)
  const request = useRequestObservationInsight(args)
  const data = view.data
  const busy = request.isPending || (data?.active ?? null) !== null
  const result = data?.result ?? null
  return (
    <Card
      title={t('observation.themes.title')}
      header={
        <CardNote>
          {t('observation.themes.subtitle')}{' '}
          {data ? t(`observation.themes.schedule.${data.schedule}`) : ''}
        </CardNote>
      }
      data-testid="observation-themes"
    >
      {view.isLoading ? (
        <LoadingState size="compact" />
      ) : view.error ? (
        <ErrorBanner error={view.error} onRetry={() => void view.refetch()} />
      ) : data ? (
        <>
          <div className="observation-cap__row">
            <span className="muted observation-cap__note">
              {t(`observation.themes.scope.${data.scope}`, { unit: props.noun })}
              {result
                ? ` · ${t('observation.themes.generatedAt', {
                    time: dateTime(result.finishedAt, i18n.language),
                    trigger: t(`observation.themes.trigger.${result.trigger}`),
                  })} · ${t('observation.themes.covers', {
                    // The result on screen was made for its own range, which need not be the
                    // range chosen now.
                    from: calendarDate(result.windowFrom, i18n.language),
                    to: calendarDate(result.windowTo, i18n.language),
                  })}`
                : ''}
            </span>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={busy}
              onClick={() =>
                request.mutate(undefined, {
                  onSuccess: (accepted) => setEmptyFor(accepted.status === 'empty' ? asked : null),
                })
              }
            >
              {data.active?.status === 'pending'
                ? t('observation.themes.queued')
                : busy
                  ? t('observation.themes.running')
                  : t(result ? 'observation.themes.rerun' : 'observation.themes.run')}
            </button>
          </div>
          {request.error ? <ErrorBanner error={request.error} /> : null}
          {emptyFor === asked ? (
            <NoticeBanner tone="info">{t('observation.themes.nothing')}</NoticeBanner>
          ) : null}
          {data.failure ? (
            <NoticeBanner tone="error" title={t('observation.themes.failed')}>
              {t(`observation.themes.failure.${data.failure.code}`, {
                defaultValue: data.failure.message || data.failure.code,
              })}{' '}
              {result ? t('observation.themes.failedKept') : ''}
            </NoticeBanner>
          ) : null}
          {data.stale && !busy ? (
            <NoticeBanner tone="info">{t('observation.themes.stale')}</NoticeBanner>
          ) : null}
          {result === null ? (
            busy ? null : (
              <EmptyState
                size="compact"
                title={t('observation.themes.never')}
                description={t('observation.themes.neverHint')}
              />
            )
          ) : result.groups.length === 0 ? (
            <EmptyState size="compact" title={t('observation.themes.nothing')} />
          ) : (
            <div className="observation-cap__themes">
              {result.groups.map((group) => (
                <ThemeGroup
                  key={group.source}
                  group={group}
                  subjectId={props.capabilityId}
                  from={result.windowFrom}
                  to={result.windowTo}
                  kind={props.kind}
                  labels={result.stageLabels}
                />
              ))}
            </div>
          )}
        </>
      ) : null}
    </Card>
  )
}
