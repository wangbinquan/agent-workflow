// RFC-630 proposal §6.4 — the one place on the page that says what the numbers do and do not
// cover, each sentence only when it applies: the viewer sees only their own tasks and cases;
// usage is incomplete or calls are unpriced, so tokens or cost are lower bounds; some units are
// left out of the token statistics or of the time split; some executions have no recorded cause.
//
// RFC-633: every number covers every unit of the window — there is no "only the newest N" any
// more. What is new: while the history backfill runs after an upgrade, "历史统计建立中 x%" once at
// the top (proposal §4.4; a window it has not reached has no numbers at all, `ObservationCoverage`);
// and how many units' statistics could not be computed (proposal §4.5).
import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  ObservationCoverage,
  ObservationType,
  ObservationViewerScope,
  ProcessDataNote,
} from '@agent-workflow/shared'
import { NoticeBanner } from '@/components/NoticeBanner'
import { observationBackfillPercent } from './ObservationCoverage'
import { count, scopeWords, type Translate } from './observationFormat'
import { useObservationLiveState } from './observationLive'

/** The sentences about lower bounds and left-out samples, in the order proposal §6.4 lists them. */
export function dataNoteLines(
  note: ProcessDataNote,
  type: ObservationType | null,
  t: Translate,
  language: string,
  coverage?: Pick<ObservationCoverage, 'failedUnits'>,
): string[] {
  const { noun } = scopeWords(type, t)
  const lines: string[] = []
  if (note.usageLowerBound) lines.push(t('observation.notes.usageLowerBound'))
  if (note.unpriced) lines.push(t('observation.notes.unpriced'))
  if (note.unitsWithoutUsage > 0)
    lines.push(
      t('observation.notes.withoutUsage', { count: count(note.unitsWithoutUsage, language), noun }),
    )
  if (note.unitsWithoutRuntime > 0)
    lines.push(
      t('observation.notes.withoutRuntime', {
        count: count(note.unitsWithoutRuntime, language),
        noun,
      }),
    )
  if (note.runsWithoutCause > 0)
    lines.push(
      t('observation.notes.withoutCause', { count: count(note.runsWithoutCause, language) }),
    )
  // RFC-633 §4 step 7: units whose statistics failed count with their last numbers, or not at all.
  if (coverage !== undefined && coverage.failedUnits > 0)
    lines.push(
      t('observation.notes.failedUnits', { count: count(coverage.failedUnits, language), noun }),
    )
  return lines
}

export function ObservationNotes(props: {
  /** The data note of the response on screen; undefined while it loads. */
  note: ProcessDataNote | undefined
  /** RFC-633: how complete the statistics behind the page are; undefined while unknown. */
  coverage?: ObservationCoverage
  viewerScope: ObservationViewerScope | undefined
  type: ObservationType | null
}): ReactElement | null {
  const { t, i18n } = useTranslation()
  const live = useObservationLiveState()
  const { note, coverage } = props
  const own = props.viewerScope === 'own'
  // The channel's latest frame says the backfill is done before the next response does.
  const building =
    coverage !== undefined &&
    !coverage.complete &&
    !(
      live.backfill !== null &&
      live.backfill.total > 0 &&
      live.backfill.done >= live.backfill.total
    )
  const lines =
    note === undefined ? [] : dataNoteLines(note, props.type, t, i18n.language, coverage)
  if (!own && !building && lines.length === 0) return null
  return (
    <div className="stack--sm" data-testid="observation-notes">
      {own ? (
        <NoticeBanner tone="info" size="compact" testid="observation-note-own">
          {t('observation.notes.own')}
        </NoticeBanner>
      ) : null}
      {building && coverage !== undefined ? (
        <NoticeBanner
          tone="info"
          size="compact"
          title={t('observation.coverage.building', {
            percent: observationBackfillPercent(coverage.backfill, live.backfill),
          })}
          testid="observation-note-backfill"
        >
          {t('observation.coverage.banner')}
        </NoticeBanner>
      ) : null}
      {lines.length > 0 ? (
        <NoticeBanner
          tone="info"
          size="compact"
          title={t('observation.notes.title')}
          testid="observation-note-data"
        >
          <ul className="observation-page__note-list">
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </NoticeBanner>
      ) : null}
    </div>
  )
}
