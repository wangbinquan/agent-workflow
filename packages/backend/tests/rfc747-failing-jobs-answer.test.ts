// RFC-747 (design §4) — what one answer of the maintenance status lists when more fails than it holds.
//
// It was the 200 that had been failing longest, whatever they were. A code host that was away for a moment left hundreds of
// repositories behind that had failed once, or as many webhooks were set aside for good: the job that failed all the time
// was not in the answer, and the page showed nothing of it. What is left out now is told as a number, and the page adds it
// up: a row that stands for 1,000 repositories must not say 200.
import {
  FailingJobKeySchema,
  failingRowKey,
  isFailingLongEnough,
  type FailingJob,
  type FailingJobKey,
} from '@agent-workflow/shared'
import { expect, test } from 'bun:test'
import { failingJobsAnswer } from '@/modules/system-operations/application/failingJobsAnswer'

/** Many that keep failing, `count` pieces of one job, since `since` and each a little later than the one before it. */
const pieces = (
  job: FailingJobKey,
  count: number,
  since = 0,
  changes: (index: number) => Partial<FailingJob> = () => ({}),
): FailingJob[] =>
  Array.from({ length: count }, (_, index) => ({
    job,
    piece: `piece ${index}`,
    failures: 3,
    firstFailedAt: since + index,
    lastFailedAt: since + index + 60_000,
    reason: { code: 'job-failed', message: `${job} cannot be done` },
    ...changes(index),
  }))
/** As the counting object hands them over. */
const longestFirst = (...entries: FailingJob[][]) =>
  entries.flat().sort((a, b) => a.firstFailedAt - b.firstFailedAt)
const countOf = (entries: readonly FailingJob[], job: FailingJobKey) =>
  entries.filter((entry) => entry.job === job).length

test('every job that fails as a whole is listed, whatever pieces there are, and the order stays', () => {
  const whole = FailingJobKeySchema.options.map((job, index): FailingJob => {
    const { piece: _, ...entry } = pieces(job, 1, 10_000 + index)[0]!
    return entry
  })
  const { failingJobs } = failingJobsAnswer(longestFirst(pieces('submodule-refresh', 300), whole))
  expect(failingJobs.slice(200)).toEqual(whole)
  expect(failingJobs.slice(0, 200)).toEqual(pieces('submodule-refresh', 200))
})

test('what keeps failing comes before what has failed once, and only that is counted', () => {
  const once = pieces('submodule-refresh', 500, 0, (index) => ({
    failures: 1,
    lastFailedAt: index,
  }))
  const kept = pieces('submodule-refresh', 150, 1_000)
  const answer = failingJobsAnswer(longestFirst(once, kept))
  expect(answer.failingJobs).toHaveLength(200)
  expect(answer.failingJobs.filter(isFailingLongEnough)).toEqual(kept)
  expect(answer.failingJobsNotListed).toEqual([])
})

test('the jobs take turns, so a thousand pieces of one leave the others their place', () => {
  const { failingJobs } = failingJobsAnswer(
    longestFirst(
      pieces('submodule-refresh', 1_000),
      pieces('fusion-reconcile', 3, 5_000),
      pieces('resource-limits', 150, 6_000),
    ),
  )
  expect(failingJobs).toHaveLength(200)
  expect(countOf(failingJobs, 'fusion-reconcile')).toBe(3)
  expect(countOf(failingJobs, 'submodule-refresh')).toBe(99)
  expect(countOf(failingJobs, 'resource-limits')).toBe(98)
  // Of each the ones that have been failing longest.
  expect(failingJobs.filter(({ job }) => job === 'submodule-refresh')).toEqual(
    pieces('submodule-refresh', 99),
  )
})

test('what found no room is counted with those that are listed for the same reason, and otherwise by job', () => {
  const words = 'a cause of its own: '
  const failing = longestFirst(
    pieces('submodule-refresh', 1_000),
    pieces('resource-limits', 300, 0, (index) => ({
      reason: { code: 'job-failed', message: words + 'x'.repeat(index) },
    })),
  )
  const { failingJobs, failingJobsNotListed } = failingJobsAnswer(failing)
  expect(countOf(failingJobs, 'submodule-refresh')).toBe(100)
  expect(failingJobsNotListed).toEqual([
    {
      job: 'submodule-refresh',
      rowKey: failingRowKey(pieces('submodule-refresh', 1)[0]!),
      count: 900,
    },
    { job: 'resource-limits', count: 200 },
  ])
})

test('nothing is left out while there is room', () => {
  const failing = longestFirst(pieces('submodule-refresh', 199), pieces('fusion-reconcile', 1))
  expect(failingJobsAnswer(failing)).toEqual({ failingJobs: failing, failingJobsNotListed: [] })
  expect(failingJobsAnswer([])).toEqual({ failingJobs: [], failingJobsNotListed: [] })
})
