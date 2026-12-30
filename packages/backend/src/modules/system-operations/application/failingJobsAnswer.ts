// RFC-747 — what the maintenance status says about failing background work when there is more of it than one answer holds.

import {
  failingRowKey,
  isFailingLongEnough,
  type FailingJob,
  type FailingJobsNotListed,
} from '@agent-workflow/shared'

/** Pieces in one answer. The page asks for it every five seconds, and nobody reads more of them. */
const MAX_LISTED_PIECES = 200

/**
 * A job that fails as a whole is always listed. Of the pieces, the ones that keep failing come first, and the jobs take
 * turns, each with what has been failing longest: neither a hundred that failed once nor a job with a thousand of them
 * hides another job. What keeps failing and finds no room is counted. `failing` comes, and is listed, longest failing first.
 */
export function failingJobsAnswer(failing: readonly FailingJob[]): {
  readonly failingJobs: FailingJob[]
  readonly failingJobsNotListed: FailingJobsNotListed[]
} {
  const turns = new Map<string, number>()
  const pieces = failing
    .filter(({ piece }) => piece !== undefined)
    .map((entry) => {
      const keepsFailing = isFailingLongEnough(entry)
      const queue = `${keepsFailing} ${entry.job}`
      const turn = turns.get(queue) ?? 0
      turns.set(queue, turn + 1)
      return { entry, keepsFailing, turn }
    })
    .sort((a, b) => Number(b.keepsFailing) - Number(a.keepsFailing) || a.turn - b.turn)
  const listedPieces = new Set(pieces.slice(0, MAX_LISTED_PIECES).map(({ entry }) => entry))
  const failingJobs = failing.filter(
    (entry) => entry.piece === undefined || listedPieces.has(entry),
  )

  const rows = new Set(failingJobs.filter(isFailingLongEnough).map(failingRowKey))
  const notListed = new Map<string, FailingJobsNotListed>()
  for (const { entry, keepsFailing } of pieces.slice(MAX_LISTED_PIECES)) {
    if (!keepsFailing) break
    const rowKey = failingRowKey(entry)
    const counted = { job: entry.job, ...(rows.has(rowKey) ? { rowKey } : {}) }
    const key = JSON.stringify(counted)
    notListed.set(key, { ...counted, count: (notListed.get(key)?.count ?? 0) + 1 })
  }
  return { failingJobs, failingJobsNotListed: [...notListed.values()] }
}
