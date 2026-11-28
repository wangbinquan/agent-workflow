// RFC-630 proposal §6.4 — the one place on the page that says what the numbers do and do not
// cover, each sentence only when it applies: the viewer sees only their own tasks and cases; the
// scope was over the limit and only the newest were counted; usage is incomplete or calls are
// unpriced, so tokens or cost are lower bounds; some units are left out of the token statistics or
// of the time split; some executions have no recorded cause.
import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  ObservationType,
  ObservationViewerScope,
  ProcessDataNote,
} from '@agent-workflow/shared'
import { NoticeBanner } from '@/components/NoticeBanner'
import { count, scopeWords, type Translate } from './observationFormat'

/** The sentences about lower bounds and left-out samples, in the order proposal §6.4 lists them. */
export function dataNoteLines(
  note: ProcessDataNote,
  type: ObservationType | null,
  t: Translate,
  language: string,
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
  return lines
}

export function ObservationNotes(props: {
  /** The data note of the response on screen; undefined while it loads. */
  note: ProcessDataNote | undefined
  viewerScope: ObservationViewerScope | undefined
  type: ObservationType | null
}): ReactElement | null {
  const { t, i18n } = useTranslation()
  const { note } = props
  const own = props.viewerScope === 'own'
  const partial = note?.partial === true
  const lines = note === undefined ? [] : dataNoteLines(note, props.type, t, i18n.language)
  if (!own && !partial && lines.length === 0) return null
  return (
    <div className="stack--sm" data-testid="observation-notes">
      {own ? (
        <NoticeBanner tone="info" size="compact" testid="observation-note-own">
          {t('observation.notes.own')}
        </NoticeBanner>
      ) : null}
      {partial && note !== undefined ? (
        <NoticeBanner tone="warning" size="compact" testid="observation-note-partial">
          {t('observation.notes.partial', {
            limit: count(note.unitLimit, i18n.language),
            noun: scopeWords(props.type, t).noun,
          })}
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
