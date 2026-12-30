// RFC-747: what a background job tells about its rounds, for the cases that check it and for those about something else.
import {
  createBackgroundJobOutcomes,
  createSessionJobOutcomes,
  jobOutcomeReporter,
  type BackgroundJobOutcomes,
  type JobOutcomeReporter,
  type SessionJobOutcomes,
} from '@/platform/background/jobOutcomes'
import { recordedFailure } from '@/platform/persistence/queryErrorCause'

/** The words the counting object keeps. */
const messageOf = (error: unknown): string => recordedFailure(error, 'job-failed').message

/** Everything a job says about its rounds, one line each, in the order it is said. */
export function recordRounds(): JobOutcomeReporter & { readonly reports: string[] } {
  const reports: string[] = []
  return {
    reports,
    ended(open = []) {
      reports.push(open.length === 0 ? 'ended' : `ended, open: ${[...open].sort().join(', ')}`)
    },
    failed(error) {
      reports.push(`failed: ${messageOf(error)}`)
    },
    pieceFailed(piece, error) {
      const report = `${piece} failed: ${messageOf(error)}`
      const news = !reports.includes(report)
      reports.push(report)
      return news
    },
    seed(counted) {
      reports.push(`${counted.failures} recorded`)
    },
  }
}

/** The real counting object, for a case that does not look at what it counted. */
export function uncheckedOutcomes<Job extends string>(): BackgroundJobOutcomes<Job> {
  return createBackgroundJobOutcomes<Job>({ now: Date.now })
}

/** What a session's jobs report through, for a case that does not look at what was counted. */
export function uncheckedSessionJobs(): SessionJobOutcomes<string> {
  return createSessionJobOutcomes(uncheckedOutcomes<string>())
}

/** The reports of one job, for a case that does not look at them. */
export function uncheckedRounds(): JobOutcomeReporter {
  return jobOutcomeReporter(uncheckedOutcomes<string>(), 'job')
}

/** For a round over tasks in which none may fail: one that is reported as failed fails the case. */
export function noTaskFails(taskId: string, error: unknown): never {
  throw new Error(`task '${taskId}' was reported as failed: ${messageOf(error)}`, { cause: error })
}
