// RFC-630 proposal §5.1 item 2 / §5.8 — the time row: four presets (近 24 小时 · 7 天 · 30 天 ·
// 90 天) or a custom start and end to the minute, and the comparison (none, the previous period,
// or — for one workflow or digital employee — split at a revision).
//
// A custom range is checked when it is applied (`customRangeOf`): the end must be after the start
// (an end later than now counts as now) and the range at most 366 days; a wrong range is said in
// the row and the range on screen stays as it was. A custom range wholly in the future falls back
// to the last 30 days, and the row says so. For one task or case the row is one sentence: it is
// read over its whole course, with no time range.
//
// RFC-633 proposal §4.1 / §4.2: beside the controls, how fresh the numbers are (`status`, the page's
// `ObservationFreshness`); a custom range that is one of the presets is applied as that preset, so
// it is shown live (`observationPresetOf`); a range that starts before the 366-day retention is
// counted from the retention's start, and the row says so; a period comparison without a baseline
// says why — the previous period is beyond the retention, or not yet in the history backfill.
import { useEffect, useId, useState, type ReactElement, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  observationLevel,
  type ObservationSummary,
  type ObservationViewerScope,
} from '@agent-workflow/shared'
import { FilterBar, FilterField } from '@/components/FilterBar'
import { TextInput } from '@/components/Form'
import { Segmented } from '@/components/Segmented'
import { Select } from '@/components/Select'
import { dateTime, scopeWords } from './observationFormat'
import { withFields } from './observationLinks'
import {
  OBSERVATION_RETENTION_MS,
  OBSERVATION_SEARCH_RANGES,
  customRangeOf,
  observationDateTimeText,
  observationPositionOf,
  observationPresetOf,
  observationRetentionOf,
  observationWindow,
  type ObservationRangeError,
  type ObservationSearch,
  type ObservationSearchRange,
} from './observationSearch'

type CompareChoice = 'off' | 'period' | 'version'

export function ObservationTimeRow(props: {
  search: ObservationSearch
  onSearch: (next: ObservationSearch) => void
  viewerScope: ObservationViewerScope
  /** The end of the window on screen. */
  anchor: number
  /** The custom range lies wholly in the future and fell back to the last 30 days. */
  future: boolean
  /** The summary on screen: its revisions and the comparison it was computed with. */
  summary: ObservationSummary | undefined
  /** RFC-633: how fresh the numbers on screen are, shown under the controls. */
  status?: ReactNode
}): ReactElement {
  const { t, i18n } = useTranslation()
  const { search, viewerScope, summary } = props
  const errorId = useId()
  const position = observationPositionOf(search)
  const level = observationLevel(position)
  const window = observationWindow(search, props.anchor)
  const shownFrom =
    search.range === 'custom' && search.from !== undefined ? search.from : window.from
  const shownTo = search.range === 'custom' && search.to !== undefined ? search.to : window.to
  const [editing, setEditing] = useState(false)
  const [fromText, setFromText] = useState(() => observationDateTimeText(shownFrom))
  const [toText, setToText] = useState(() => observationDateTimeText(shownTo))
  const [error, setError] = useState<ObservationRangeError | null>(null)
  // A custom range that arrives from the URL (or is applied) is what the fields show.
  useEffect(() => {
    if (search.range !== 'custom' || search.from === undefined || search.to === undefined) return
    setFromText(observationDateTimeText(search.from))
    setToText(observationDateTimeText(search.to))
  }, [search.range, search.from, search.to])

  if (level === 'unit')
    return (
      <p className="muted observation-page__basis" data-testid="observation-time-row">
        {t('observation.page.basis.unit', {
          noun: t(
            `observation.scope.one.${position.type === 'digital-employee' ? 'case' : 'task'}`,
          ),
        })}
      </p>
    )

  const custom = search.range === 'custom' || editing
  const range: ObservationSearchRange = custom ? 'custom' : search.range
  const pickRange = (next: ObservationSearchRange) => {
    setError(null)
    if (next === 'custom') {
      // Start from what is on screen, so a small change is a small edit.
      setFromText(observationDateTimeText(shownFrom))
      setToText(observationDateTimeText(shownTo))
      setEditing(true)
      return
    }
    setEditing(false)
    props.onSearch(withFields(search, { range: next, from: undefined, to: undefined }, viewerScope))
  }
  const apply = () => {
    const now = Date.now()
    const result = customRangeOf(fromText, toText, now)
    if (!result.ok) {
      setError(result.error)
      return
    }
    setError(null)
    setEditing(false)
    // RFC-633 proposal §4.2: a custom range that is one of the presets is that preset, shown live.
    const preset = observationPresetOf(result.from, result.to, now)
    props.onSearch(
      withFields(
        search,
        preset === null
          ? { range: 'custom', from: result.from, to: result.to }
          : { range: preset, from: undefined, to: undefined },
        viewerScope,
      ),
    )
  }

  const versionable =
    level === 'capability' && (position.type === 'workflow' || position.type === 'digital-employee')
  const revisions = summary?.revisions ?? []
  const compare: CompareChoice = search.compare ?? 'off'
  const pickCompare = (next: CompareChoice) => {
    if (next === 'off')
      props.onSearch(withFields(search, { compare: undefined, split: undefined }, viewerScope))
    else if (next === 'period')
      props.onSearch(withFields(search, { compare: 'period', split: undefined }, viewerScope))
    else {
      const newest = revisions[0]?.revision
      if (newest !== undefined)
        props.onSearch(
          withFields(search, { compare: 'version', split: search.split ?? newest }, viewerScope),
        )
    }
  }
  const versionType = position.type === 'digital-employee' ? 'digital-employee' : 'workflow'
  const shown = summary?.compare
  const { noun } = scopeWords(position.type, t)
  // RFC-633 proposal §4.2: a range that starts before the retention is counted from its start.
  const clipped = observationRetentionOf(window, props.anchor) === 'clipped'
  const compareBasis =
    shown === undefined || shown.mode === 'off'
      ? null
      : shown.unavailable !== undefined
        ? t(`observation.compare.unavailable.${shown.unavailable}`)
        : shown.baselineUnits === 0
          ? t('observation.compare.noBaseline')
          : t(`observation.compare.basis.${shown.mode}`, { count: shown.baselineUnits, noun })

  return (
    <div className="stack--sm" data-testid="observation-time-row">
      <FilterBar ariaLabel={t('observation.page.controlsLabel')} density="compact">
        <FilterField label={t('observation.range.label')}>
          <div className="page-filter observation-agg__picker">
            <Segmented<ObservationSearchRange>
              value={range}
              ariaLabel={t('observation.range.label')}
              testidPrefix="observation-range"
              options={OBSERVATION_SEARCH_RANGES.map((value) => ({
                value,
                label: t(`observation.range.${value}`),
              }))}
              onChange={pickRange}
            />
          </div>
        </FilterField>
        {custom ? (
          <>
            <FilterField label={t('observation.range.from')}>
              <TextInput
                type="datetime-local"
                value={fromText}
                onChange={setFromText}
                aria-label={t('observation.range.from')}
                aria-invalid={error === null ? undefined : true}
                {...(error === null ? {} : { 'aria-describedby': errorId })}
                data-testid="observation-range-from"
              />
            </FilterField>
            <FilterField label={t('observation.range.to')}>
              <TextInput
                type="datetime-local"
                value={toText}
                onChange={setToText}
                aria-label={t('observation.range.to')}
                aria-invalid={error === null ? undefined : true}
                {...(error === null ? {} : { 'aria-describedby': errorId })}
                data-testid="observation-range-to"
              />
            </FilterField>
            <button type="button" className="btn btn--sm btn--primary" onClick={apply}>
              {t('observation.range.apply')}
            </button>
          </>
        ) : null}
        <FilterField label={t('observation.compare.label')}>
          <div className="page-filter observation-agg__picker">
            <Segmented<CompareChoice>
              value={compare}
              ariaLabel={t('observation.compare.label')}
              testidPrefix="observation-compare"
              options={[
                { value: 'off', label: t('observation.compare.off') },
                { value: 'period', label: t('observation.compare.period') },
                ...(versionable
                  ? [
                      {
                        value: 'version' as const,
                        label: t('observation.compare.version'),
                        disabled: revisions.length < 2 && compare !== 'version',
                        ...(revisions.length < 2
                          ? { title: t('observation.compare.oneRevision') }
                          : {}),
                      },
                    ]
                  : []),
              ]}
              onChange={pickCompare}
            />
          </div>
          {compare === 'version' && revisions.length > 1 ? (
            <Select<string>
              value={String(search.split ?? revisions[0]?.revision ?? '')}
              ariaLabel={t('observation.compare.versionLabel')}
              data-testid="observation-compare-split"
              options={revisions.slice(0, -1).map((entry) => ({
                value: String(entry.revision),
                label: t(`observation.compare.revision.${versionType}`, {
                  revision: entry.revision,
                  count: entry.units,
                }),
              }))}
              onChange={(value) =>
                props.onSearch(
                  withFields(search, { compare: 'version', split: Number(value) }, viewerScope),
                )
              }
            />
          ) : null}
        </FilterField>
      </FilterBar>
      {custom && error !== null ? (
        <p id={errorId} className="form-field__error" role="alert">
          {t(error)}
        </p>
      ) : null}
      {custom ? <p className="muted observation-agg__note">{t('observation.range.hint')}</p> : null}
      {props.future ? (
        <p className="muted observation-agg__note" role="status">
          {t('observation.range.future')}
        </p>
      ) : null}
      {clipped ? (
        <p className="muted observation-agg__note" data-testid="observation-range-retention">
          {t('observation.range.retentionClipped', {
            from: dateTime(props.anchor - OBSERVATION_RETENTION_MS, i18n.language),
          })}
        </p>
      ) : null}
      {props.status}
      {compareBasis === null ? null : (
        <p
          className="muted observation-agg__note"
          data-testid="observation-compare-basis"
          {...(shown?.unavailable === undefined ? {} : { 'data-unavailable': shown.unavailable })}
        >
          {compareBasis}
        </p>
      )}
    </div>
  )
}
