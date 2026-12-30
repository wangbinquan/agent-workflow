// RFC-747: the background jobs that keep failing, at the top of the settings page. The card does not depend on the
// configuration: it is there on every tab, and also while the configuration cannot be read.

import { Link } from '@tanstack/react-router'
import { Fragment, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { decodeTime } from 'ulid'
import {
  FAILING_JOB_THRESHOLD,
  FAILURE_MESSAGE_LIMIT,
  failingRowKey,
  isFailingLongEnough,
  isSetAsideWebhook,
  type FailingEntry,
  type MaintenanceSchedule,
  type ReadMaintenanceStatus,
} from '@agent-workflow/shared'
import { ClampedText } from '@/components/ClampedText'
import { ErrorBanner } from '@/components/ErrorBanner'
import { useMaintenanceStatus } from '@/hooks/useMaintenanceStatus'
import { failingJobTexts, type FailingJobTexts } from './backgroundJobs'
import { browserTimezone, maintenanceTimezone } from './maintenanceTime'
import { SettingsCard } from './SettingsCard'

const ROWS_SHOWN_FIRST = 5

/** What fails for the same reason, the one that has been failing longest first. */
interface FailingRow {
  readonly entries: [FailingEntry, ...FailingEntry[]]
  /** How many more do that the daemon only counted. */
  notListed: number
}

interface KeepsFailing {
  readonly count: number
  readonly rows: readonly FailingRow[]
  /** What the daemon only counted, for a reason that no row has: how many, by job. */
  readonly notListed: ReadonlyMap<string, number>
}

function keepsFailing(status: ReadMaintenanceStatus | undefined): KeepsFailing {
  const listed = (status?.failingJobs ?? []).filter(isFailingLongEnough)
  const rows = new Map<string, FailingRow>()
  for (const entry of listed) {
    const key = failingRowKey(entry)
    const row = rows.get(key)
    if (row === undefined) rows.set(key, { entries: [entry], notListed: 0 })
    else row.entries.push(entry)
  }
  let count = listed.length
  const notListed = new Map<string, number>()
  for (const more of status?.failingJobsNotListed ?? []) {
    count += more.count
    const row = more.rowKey === undefined ? undefined : rows.get(more.rowKey)
    if (row === undefined) notListed.set(more.job, (notListed.get(more.job) ?? 0) + more.count)
    else row.notListed += more.count
  }
  return { count, rows: [...rows.values()], notListed }
}

const entryKey = ({ job, piece }: FailingEntry): string => JSON.stringify([job, piece])

export function FailingJobsCard() {
  const { t } = useTranslation()
  const formatTime = useFormatTime()
  const { data, error, dataUpdatedAt } = useMaintenanceStatus()
  // A query that never answered forgets its error with every new try; the banner must not come and go with it.
  const [lastError, setLastError] = useState(error)
  if (error !== null && error !== lastError) setLastError(error)
  const unreadable = (data === undefined ? lastError : error) !== null

  const { count, rows, notListed } = keepsFailing(data)
  const [hadSome, setHadSome] = useState(false)
  if (count > 0 && !hadSome) setHadSome(true)
  const stale =
    unreadable && count > 0 ? t('failingJobs.stale', { time: formatTime(dataUpdatedAt) }) : null
  return (
    <>
      {/* The rows change with every refresh; read out is only how many there are, whenever that changes. The region is
          always there, because one that arrives together with its text is not read out. */}
      <p className="sr-only" role="status">
        {count > 0 && t('failingJobs.announcement', { count })}
        {stale !== null && ` ${stale}`}
        {count === 0 && hadSome && !unreadable && t('failingJobs.announcementNone')}
      </p>
      {data !== undefined && count > 0 && (
        <FailingJobs rows={rows} notListed={notListed} stale={stale} schedule={data.schedule} />
      )}
      {unreadable && count === 0 && (
        <div className="failing-jobs-card">
          <ErrorBanner error={lastError} message={t('failingJobs.unreadable')} />
        </div>
      )}
    </>
  )
}

interface FailingJobsProps extends Pick<KeepsFailing, 'rows' | 'notListed'> {
  readonly stale: string | null
  readonly schedule: MaintenanceSchedule
}

function FailingJobs({ rows, notListed, stale, schedule }: FailingJobsProps) {
  const { t } = useTranslation()
  const [all, setAll] = useState(false)
  const more = rows.length - ROWS_SHOWN_FIRST
  const timezone = browserTimezone()
  const hint = [
    t('failingJobs.hint', { count: FAILING_JOB_THRESHOLD.failures }),
    rows.some(({ entries }) => isSetAsideWebhook(entries[0])) ? t('failingJobs.hintSetAside') : '',
    timezone === maintenanceTimezone(schedule) ? '' : t('failingJobs.hintTimezone', { timezone }),
  ]
  return (
    <SettingsCard
      title={t('failingJobs.title')}
      hint={hint.join('')}
      className="failing-jobs-card"
      data-testid="failing-jobs-card"
    >
      {stale !== null && <p className="settings-hint settings-hint--tight">{stale}</p>}
      <ul className="resource-list">
        {(all ? rows : rows.slice(0, ROWS_SHOWN_FIRST)).map((row) => (
          <li key={entryKey(row.entries[0])} className="resource-list__item">
            <Row {...row} />
          </li>
        ))}
      </ul>
      {/* While everything is shown the button stays, also when no more than five are left: the keyboard may be on it. */}
      {(more > 0 || all) && (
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
      {[...notListed].map(([job, count]) => (
        <p key={job} className="muted settings-hint settings-hint--tight">
          {t('failingJobs.notListedOfJob', { job: failingJobTexts(t, { job }).name, count })}
        </p>
      ))}
    </SettingsCard>
  )
}

/** The same shape for one and for several, so that a second one takes neither the focus nor what is unfolded. */
function Row({ entries, notListed }: FailingRow) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const count = entries.length + notListed
  const setAside = isSetAsideWebhook(entries[0])
  const first = failingJobTexts(t, entries[0])
  const differs = ({ standstill, page }: FailingJobTexts): boolean =>
    standstill !== first.standstill || page !== first.page
  const mixed = entries.some((entry) => differs(failingJobTexts(t, entry)))
  return (
    <>
      <Headline entries={entries} count={count} />
      <Reason entries={entries} />
      {setAside ? (
        <div className="resource-list__secondary">{t('failingJobs.setAsideHint', { count })}</div>
      ) : (
        <Standstill texts={first} named={mixed} />
      )}
      {(count > 1 || open) && (
        <button
          type="button"
          className="btn btn--xs stack-top--sm"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open
            ? t('failingJobs.hide')
            : setAside
              ? t('failingJobs.eachSetAside')
              : t('failingJobs.each')}
        </button>
      )}
      {open && (
        <ul className="resource-list stack-top--sm">
          {entries.map((entry) => {
            const texts = failingJobTexts(t, entry)
            return (
              <li key={entryKey(entry)}>
                <Headline entries={[entry]} count={1} />
                {differs(texts) && <Standstill texts={texts} named={false} />}
              </li>
            )
          })}
          {notListed > 0 && (
            <li className="resource-list__secondary">
              {t('failingJobs.notListed', { count: notListed })}
            </li>
          )}
        </ul>
      )}
    </>
  )
}

/** What fails, `count` in all: a single one with since when and how often in a row, several by name. */
function Headline({ entries, count }: { entries: FailingRow['entries']; count: number }) {
  const { t } = useTranslation()
  const formatTime = useFormatTime()
  const [first, second] = entries
  const text = isSetAsideWebhook(first)
    ? count === 1
      ? t('failingJobs.setAside', { ...SLOTS, arrived: formatTime(arrivedAt(first)) })
      : t('failingJobs.setAsideSeveral', { ...SLOTS, count })
    : count === 1
      ? t('failingJobs.failed', {
          ...SLOTS,
          since: formatTime(first.firstFailedAt),
          count: first.failures,
        })
      : second === undefined
        ? t('failingJobs.firstOfSeveral', { ...SLOTS, count })
        : t(count === 2 ? 'failingJobs.two' : 'failingJobs.several', { ...SLOTS, count })
  return (
    <div className="resource-list__primary">
      {fillSlots(text, {
        job: failingJobTexts(t, first).name,
        first: <EntryName entry={first} />,
        second: second !== undefined && <EntryName entry={second} />,
      })}
    </div>
  )
}

/** A job, with the piece of its work that fails; a task is a link to it. */
function EntryName({ entry: { job, piece } }: { entry: FailingEntry }) {
  const { t } = useTranslation()
  const { name, taskId } = failingJobTexts(t, { job, piece })
  if (piece === undefined) return name
  return fillSlots(t('failingJobs.withPiece', SLOTS), {
    job: name,
    piece:
      taskId === null ? (
        piece
      ) : (
        <Link to="/tasks/$id" params={{ id: taskId }} className="link">
          {piece}
        </Link>
      ),
  })
}

/** What stands still, and the page to go on to. `named`: other jobs of the row leave something else undone. */
function Standstill({ texts, named }: { texts: FailingJobTexts; named: boolean }) {
  const { t } = useTranslation()
  const { name, standstill, page } = texts
  if (standstill === null) return null
  return (
    <div className="resource-list__secondary">
      {named ? t('failingJobs.standstillOfFirst', { job: name, standstill }) : standstill}
      {page !== null && (
        <>
          {' · '}
          <Link to={page.to} search={page.search} className="link">
            {t(page.label)}
          </Link>
        </>
      )}
    </div>
  )
}

/** Recorded for an error that had no code of its own. */
const NO_CODE: ReadonlySet<string> = new Set(['job-failed', 'backup-failed'])

/** The reason in the words of the last failure. */
function Reason({ entries }: { entries: FailingRow['entries'] }) {
  const { t } = useTranslation()
  const formatTime = useFormatTime()
  const last = entries.reduce((a, b) => (b.lastFailedAt > a.lastFailedAt ? b : a))
  const { reason } = last
  return (
    <ClampedText
      className="resource-list__secondary"
      maxLines={3}
      // The card is as wide as the page: three lines hold far more there than the component assumes.
      maxChars={450}
      text={
        reason === null
          ? t('failingJobs.noReason')
          : [
              isSetAsideWebhook(last)
                ? t('failingJobs.setAsideReason')
                : t('failingJobs.lastReason', { last: formatTime(last.lastFailedAt) }),
              reason.message,
              NO_CODE.has(reason.code) ? '' : t('failingJobs.reasonCode', { code: reason.code }),
              reason.message.length > FAILURE_MESSAGE_LIMIT ? t('failingJobs.reasonCut') : '',
            ].join('')
      }
    />
  )
}

/** When a webhook that was set aside arrived: its file is named by a ULID. Named otherwise, since when it is known. */
function arrivedAt({ piece, firstFailedAt }: FailingEntry): number {
  const id = /([0-7][0-9A-HJKMNP-TV-Z]{25})\.json$/.exec(piece ?? '')?.[1]
  return id === undefined ? firstFailedAt : decodeTime(id)
}

/** Leaves the `{{slots}}` of a text open that are not given to it, for `fillSlots`. */
const SLOTS = { interpolation: { skipOnVariables: true } } as const

/** Puts elements into a text. A slot keeps its element when the text around it changes, and a link in it the focus. */
function fillSlots(text: string, slots: Record<string, ReactNode>): ReactNode {
  return text
    .split(/\{\{(\w+)\}\}/)
    .map((part, index) => (index % 2 === 0 ? part : <Fragment key={part}>{slots[part]}</Fragment>))
}

/** In the browser's time zone. */
function useFormatTime(): (at: number) => string {
  const { i18n } = useTranslation()
  const format = new Intl.DateTimeFormat(i18n.resolvedLanguage ?? i18n.language, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: browserTimezone(),
  })
  return (at) => format.format(at)
}
