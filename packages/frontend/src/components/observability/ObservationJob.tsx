// RFC-633 proposal §4.2 / design §9 / §11 — the background statistic job of a custom period (and of
// a large scope of a viewer who sees only their own tasks), as the page shows it:
//
//   · before it has numbers (`ObservationJobPanel`): the progress bar — the percent and the step
//     being computed — with "取消" and a sentence that the page may be left; once canceled, failed
//     or ended without a result, why, with "重新统计";
//   · with numbers on screen (`ObservationJobNotes`): "统计之后有新变化" with "重新统计" when the
//     window changed after the result was computed; while a new run computes, its progress above
//     the previous numbers; a new run that failed or was canceled, said above the previous numbers.
//
// "取消" drops only this viewer's interest: the job stops when nobody else watches it. Leaving the
// page cancels nothing — coming back asks for the same job again and finds its progress or result.
import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import type { ObservationJob } from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { LoadingState } from '@/components/LoadingState'
import { NoticeBanner } from '@/components/NoticeBanner'
import { ProgressBar, progressPercent } from '@/components/ProgressBar'
import { ObservationQueryError } from './ObservationCoverage'
import { clockTime, type Translate } from './observationFormat'
import { observationJobActive, type ObservationJobView } from './observationQueries'

/** The words of the step a job is computing; a step the page has no words for reads generically. */
export function jobStepText(step: string | null, t: Translate): string {
  return step === null || step === ''
    ? t('observation.job.step.other')
    : t(`observation.job.step.${step}`, { defaultValue: t('observation.job.step.other') })
}

/** Why a job failed, in words; a reason the page has no words for reads generically. */
export function jobErrorText(error: string | null, t: Translate): string {
  return error === null || error === ''
    ? t('observation.job.error.other')
    : t(`observation.job.error.${error}`, { defaultValue: t('observation.job.error.other') })
}

function RerunButton(props: { onRerun: () => void }): ReactElement {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      className="btn btn--sm"
      onClick={props.onRerun}
      data-testid="observation-job-rerun"
    >
      {t('observation.job.rerun')}
    </button>
  )
}

function JobProgress(props: { job: ObservationJob; label: string; testid: string }): ReactElement {
  const { t } = useTranslation()
  return (
    <ProgressBar
      label={props.label}
      percent={progressPercent(props.job.progress.done, props.job.progress.total)}
      detail={jobStepText(props.job.progress.step, t)}
      data-testid={props.testid}
    />
  )
}

/** The job before there are numbers to show. */
export function ObservationJobPanel(props: {
  view: ObservationJobView
  /** Starting or following the job failed (a window not covered yet included). */
  error: unknown
  onRetry: () => void
  /** What the scope's runs are called: 任务 / 交办 / 任务与交办. */
  noun: string
}): ReactElement {
  const { t } = useTranslation()
  const { view } = props
  const job = view.job
  // Starting or following the job failed: say why (a progress bar of a job that cannot be read
  // any more would never move).
  if (props.error) return <ObservationQueryError error={props.error} onRetry={props.onRetry} />
  if (job === undefined) return <LoadingState label={t('observation.job.starting')} />
  if (view.canceled || job.state === 'canceled')
    return (
      <NoticeBanner
        tone="info"
        testid="observation-job-canceled"
        action={<RerunButton onRerun={view.rerun} />}
      >
        {t('observation.job.canceled')}
      </NoticeBanner>
    )
  if (job.state === 'failed')
    return (
      <NoticeBanner
        tone="error"
        title={t('observation.job.failedTitle')}
        testid="observation-job-failed"
        action={<RerunButton onRerun={view.rerun} />}
      >
        {jobErrorText(job.error, t)}
      </NoticeBanner>
    )
  const active = observationJobActive(job.state)
  // When a job frame announces `done` before the final `GET /jobs/:id` returns its result, keep
  // the progress card mounted at its final progress instead of flashing the starting spinner.
  return (
    <Card
      title={t('observation.job.title')}
      actions={
        active ? (
          <button
            type="button"
            className="btn btn--sm"
            onClick={view.cancel}
            data-testid="observation-job-cancel"
          >
            {t('observation.job.cancel')}
          </button>
        ) : undefined
      }
      data-testid="observation-job"
    >
      <div className="stack--sm">
        <JobProgress
          job={job}
          label={t('observation.job.progressLabel', { noun: props.noun })}
          testid="observation-job-progress"
        />
        <p className="muted observation-agg__note">{t('observation.job.hint')}</p>
      </div>
    </Card>
  )
}

/** What is said above the numbers of a job's result; null when there is nothing to say. */
export function ObservationJobNotes(props: { view: ObservationJobView }): ReactElement | null {
  const { t, i18n } = useTranslation()
  const { view } = props
  const job = view.job
  if (view.previous && job !== undefined) {
    const at = view.computedAt === null ? '' : clockTime(view.computedAt, i18n.language)
    if (view.canceled || job.state === 'canceled')
      return (
        <NoticeBanner
          tone="info"
          size="compact"
          testid="observation-job-canceled"
          action={<RerunButton onRerun={view.rerun} />}
        >
          {t('observation.job.rerunCanceled', { time: at })}
        </NoticeBanner>
      )
    if (job.state === 'failed')
      return (
        <NoticeBanner
          tone="warning"
          size="compact"
          testid="observation-job-failed"
          action={<RerunButton onRerun={view.rerun} />}
        >
          {t('observation.job.rerunFailed', { reason: jobErrorText(job.error, t), time: at })}
        </NoticeBanner>
      )
    const active = observationJobActive(job.state)
    // Keep the rerunning card mounted while a `done` frame waits for its final `GET /jobs/:id`
    // result, instead of briefly dropping back to the stale banner.
    return (
      <Card
        title={t('observation.job.rerunning')}
        actions={
          active ? (
            <button
              type="button"
              className="btn btn--sm"
              onClick={view.cancel}
              data-testid="observation-job-cancel"
            >
              {t('observation.job.cancel')}
            </button>
          ) : undefined
        }
        data-testid="observation-job-rerunning"
      >
        {/* The bar is named by what is in progress; what is on screen meanwhile is said beside it. */}
        <JobProgress
          job={job}
          label={t('observation.job.rerunningLabel')}
          testid="observation-job-progress"
        />
        <p className="muted observation-agg__note" data-testid="observation-job-rerunning-note">
          {t('observation.job.rerunningNote', { time: at })}
        </p>
      </Card>
    )
  }
  if (view.stale)
    return (
      <NoticeBanner
        tone="info"
        size="compact"
        testid="observation-job-stale"
        action={<RerunButton onRerun={view.rerun} />}
      >
        {t('observation.job.stale')}
      </NoticeBanner>
    )
  return null
}
