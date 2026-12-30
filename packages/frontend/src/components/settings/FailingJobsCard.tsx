// RFC-747: the background jobs that keep failing, at the top of the settings page. The card does not depend on the
// configuration: it is there on every tab, and also while the configuration cannot be read.

import { Link } from '@tanstack/react-router'
import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { FAILING_JOB_THRESHOLD, isFailingLongEnough, type FailingJob } from '@agent-workflow/shared'
import { ClampedText } from '@/components/ClampedText'
import { useMaintenanceStatus } from '@/hooks/useMaintenanceStatus'
import { failingJobTexts } from './backgroundJobs'
import { SettingsCard } from './SettingsCard'

const ROWS_SHOWN_FIRST = 5

interface FailingRow {
  readonly key: string
  readonly entries: readonly [FailingJob, ...FailingJob[]]
}

const entryKey = ({ job, piece }: FailingJob): string => JSON.stringify([job, piece])

/** What fails for the same reason stands in one row, at the place of the one that has been failing longest. */
function rowsByReason(entries: readonly FailingJob[]): readonly FailingRow[] {
  const rows = new Map<string, FailingRow>()
  for (const entry of entries) {
    // Nothing says that two entries without a reason have the same one.
    const key =
      entry.reason === null
        ? entryKey(entry)
        : JSON.stringify({ code: entry.reason.code, message: entry.reason.message })
    const row = rows.get(key)
    rows.set(key, { key, entries: row === undefined ? [entry] : [...row.entries, entry] })
  }
  return [...rows.values()]
}

/**
 * A webhook is tried five times, a second apart, and then set aside: one that has failed long enough to be listed is no
 * longer tried, so how often it failed says nothing about it.
 */
const isSetAside = ({ job, piece }: FailingJob): boolean =>
  job === 'webhook-spool-replay' && piece !== undefined

export function FailingJobsCard() {
  const { t } = useTranslation()
  const status = useMaintenanceStatus()
  const failing = (status.data?.failingJobs ?? []).filter(isFailingLongEnough)
  return (
    <>
      {/* The rows change with every refresh; read out is only how many there are, whenever that changes. The region is
          always there, because one that arrives together with its text is not read out. */}
      <p className="sr-only" role="status">
        {failing.length > 0 && t('failingJobs.announcement', { count: failing.length })}
      </p>
      {status.isSuccess && failing.length > 0 && <FailingJobs entries={failing} />}
    </>
  )
}

function FailingJobs({ entries }: { entries: readonly FailingJob[] }) {
  const { t } = useTranslation()
  const [all, setAll] = useState(false)
  const rows = rowsByReason(entries)
  const more = rows.length - ROWS_SHOWN_FIRST
  return (
    <SettingsCard
      title={t('failingJobs.title')}
      hint={t('failingJobs.hint', { count: FAILING_JOB_THRESHOLD.failures })}
      className="failing-jobs-card"
      data-testid="failing-jobs-card"
    >
      <ul className="resource-list">
        {(all ? rows : rows.slice(0, ROWS_SHOWN_FIRST)).map((row) => (
          <li key={row.key} className="resource-list__item">
            {row.entries.length === 1 ? (
              <Failure entry={row.entries[0]}>
                <Reason entries={row.entries} />
              </Failure>
            ) : (
              <SharedReason entries={row.entries} />
            )}
          </li>
        ))}
      </ul>
      {more > 0 && (
        <div>
          <button
            type="button"
            className="btn btn--sm"
            aria-expanded={all}
            onClick={() => setAll(!all)}
          >
            {all ? t('failingJobs.hide') : t('failingJobs.more', { count: more })}
          </button>
        </div>
      )}
    </SettingsCard>
  )
}

/** One job, or one piece of its work: since when, how often in a row, and what stands still because of it. */
function Failure({ entry, children }: { entry: FailingJob; children?: ReactNode }) {
  const { t } = useTranslation()
  const entryName = useEntryName()
  const formatTime = useFormatTime()
  const { standstill, page } = failingJobTexts(entry.job)
  const setAside = isSetAside(entry)
  return (
    <>
      <div className="resource-list__primary">
        {t(setAside ? 'failingJobs.setAside' : 'failingJobs.failed', {
          job: entryName(entry),
          since: formatTime(entry.firstFailedAt),
          count: entry.failures,
        })}
      </div>
      {children}
      <div className="resource-list__secondary">
        {setAside ? t('failingJobs.setAsideHint') : t(standstill)}
        {page !== null && (
          <>
            {' · '}
            <Link to={page.to} search={page.search} className="link">
              {t(page.label)}
            </Link>
          </>
        )}
      </div>
    </>
  )
}

function SharedReason({ entries }: { entries: FailingRow['entries'] }) {
  const { t } = useTranslation()
  const entryName = useEntryName()
  const [open, setOpen] = useState(false)
  return (
    <>
      <div className="resource-list__primary">
        {t(entries.length === 2 ? 'failingJobs.two' : 'failingJobs.several', {
          first: entryName(entries[0]),
          second: entryName(entries[1]!),
          count: entries.length,
        })}
      </div>
      <Reason entries={entries} />
      <button
        type="button"
        className="btn btn--xs stack-top--sm"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? t('failingJobs.hide') : t('failingJobs.each')}
      </button>
      {open && (
        <ul className="resource-list stack-top--sm">
          {entries.map((entry) => (
            <li key={entryKey(entry)}>
              <Failure entry={entry} />
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function Reason({ entries }: { entries: FailingRow['entries'] }) {
  const { t } = useTranslation()
  const formatTime = useFormatTime()
  const { reason } = entries[0]
  return (
    <ClampedText
      className="resource-list__secondary"
      maxLines={3}
      // The card is as wide as the page: three lines hold far more there than the component assumes.
      maxChars={240}
      text={
        reason === null
          ? t('failingJobs.noReason')
          : t('failingJobs.reason', {
              last: formatTime(Math.max(...entries.map((entry) => entry.lastFailedAt))),
              message: reason.message,
              code: reason.code,
            })
      }
    />
  )
}

function useEntryName(): (entry: FailingJob) => string {
  const { t } = useTranslation()
  return ({ job, piece }) => {
    const name = t(failingJobTexts(job).name)
    return piece === undefined ? name : t('failingJobs.withPiece', { job: name, piece })
  }
}

/** In the browser's time zone; the maintenance card beside it writes its times in the schedule's. */
function useFormatTime(): (at: number) => string {
  const { i18n } = useTranslation()
  const format = new Intl.DateTimeFormat(i18n.resolvedLanguage ?? i18n.language, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })
  return (at) => format.format(at)
}
