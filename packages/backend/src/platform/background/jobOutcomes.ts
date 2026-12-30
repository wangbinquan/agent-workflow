// RFC-747 — what of the daemon's background work failed the last time it was tried, and how many times in a row.
//
// One thing that fails is a whole round of a job, or one piece of its work: a repository, a task, a merge request. Counting
// rounds alone would lose the pieces. The repositories fall due at different hours, so the round in which only a good one was
// due would clear what the bad one had gathered, and it would never be seen.
//
// Nothing is stored: a daemon counts for as long as it runs, and a job whose own records reach further back says so (`seed`).
import { commonReason, FAILURE_MESSAGE_LIMIT, type FailureReason } from '@agent-workflow/shared'
import { recordedFailure } from '@/platform/persistence/queryErrorCause'

/**
 * Pieces kept per job. Only there to keep the memory bounded: no installation comes near it, so what is told about how
 * many fail is their number. Beyond it the ones failing longest stay, and the rest find room again as those recover.
 */
export const MAX_PIECES_PER_JOB = 10_000

/** What a job's own records say about its failures before this start. */
export interface SeededFailures {
  /** At least one: a job whose records hold none is not seeded. */
  readonly failures: number
  readonly firstFailedAt: number
  readonly lastFailedAt: number
  /** The last failure's reason; `null` when the records hold none. */
  readonly reason: FailureReason | null
}

export interface FailingJob<Job extends string> extends SeededFailures {
  readonly job: Job
  /** Absent: the whole job. */
  readonly piece?: string
}

/** The side the jobs report to. */
export interface JobOutcomeReports<Job extends string> {
  /**
   * A round ended, or the job is switched off. The job's own count is dropped, and so is the count of every piece that did
   * not fail in this round, except the pieces in `open`: still there, but not tried this time.
   */
  ended(job: Job, open?: readonly string[]): void
  /** The round failed as a whole. The pieces keep their counts: nobody knows how far the round came. */
  failed(job: Job, error: unknown): void
  /**
   * One piece failed; the round goes on. `piece` is what the administrator reads: an address, a task id. It counts once per
   * round, however many times the round met it (two runs of one task).
   *
   * Answers whether that is news: the first failure in a row, or for another reason than the last time. A job that tries
   * every second writes only the news to the log.
   */
  pieceFailed(job: Job, piece: string, error: unknown): boolean
  /** Replaces what was counted for the job with what its own records say. */
  seed(job: Job, counted: SeededFailures): void
}

export interface JobOutcomes<Job extends string> extends JobOutcomeReports<Job> {
  /** Every job or piece that failed last time, the longest failing first. */
  failing(): readonly FailingJob<Job>[]
}

/** The daemon's one counting object. */
export interface BackgroundJobOutcomes<Job extends string> extends JobOutcomes<Job> {
  /** The rounds in progress will never say that they ended: what the jobs report next belongs to new rounds. */
  abandonRounds(): void
}

/** What a job tells about itself, its name already filled in. */
export interface JobOutcomeReporter {
  ended(open?: readonly string[]): void
  failed(error: unknown): void
  pieceFailed(piece: string, error: unknown): boolean
  seed(counted: SeededFailures): void
}

/** Counted by this daemon, so why it failed is known. */
interface CountedFailures extends SeededFailures {
  readonly reason: FailureReason
}

interface CountedJob {
  whole: SeededFailures | null
  readonly pieces: Map<string, CountedFailures>
  /** The pieces that failed in the round in progress: its end does not clear them. */
  readonly failedThisRound: Set<string>
}

function clipped({ code, message }: FailureReason): FailureReason {
  return {
    code,
    message:
      message.length > FAILURE_MESSAGE_LIMIT
        ? `${message.slice(0, FAILURE_MESSAGE_LIMIT)}…`
        : message,
  }
}

function oneMore(counted: SeededFailures | null, error: unknown, now: number): CountedFailures {
  return {
    failures: (counted?.failures ?? 0) + 1,
    firstFailedAt: counted?.firstFailedAt ?? now,
    lastFailedAt: now,
    reason: clipped(recordedFailure(error, 'job-failed')),
  }
}

export function createBackgroundJobOutcomes<Job extends string>(options: {
  readonly now: () => number
}): BackgroundJobOutcomes<Job> {
  const jobs = new Map<Job, CountedJob>()
  const counted = (job: Job): CountedJob => {
    const existing = jobs.get(job)
    if (existing !== undefined) return existing
    const added: CountedJob = { whole: null, pieces: new Map(), failedThisRound: new Set() }
    jobs.set(job, added)
    return added
  }

  return Object.freeze({
    ended(job: Job, open: readonly string[] = []) {
      const entry = jobs.get(job)
      if (entry === undefined) return
      const untried = new Set(open)
      for (const piece of entry.pieces.keys())
        if (!entry.failedThisRound.has(piece) && !untried.has(piece)) entry.pieces.delete(piece)
      entry.whole = null
      entry.failedThisRound.clear()
      if (entry.pieces.size === 0) jobs.delete(job)
    },
    failed(job: Job, error: unknown) {
      const entry = counted(job)
      entry.whole = oneMore(entry.whole, error, options.now())
      entry.failedThisRound.clear()
    },
    pieceFailed(job: Job, piece: string, error: unknown) {
      const entry = counted(job)
      if (entry.failedThisRound.has(piece)) return false
      const before = entry.pieces.get(piece) ?? null
      if (before === null && entry.pieces.size >= MAX_PIECES_PER_JOB) return false
      const after = oneMore(before, error, options.now())
      entry.pieces.set(piece, after)
      entry.failedThisRound.add(piece)
      return (
        before === null || commonReason(before.reason, piece) !== commonReason(after.reason, piece)
      )
    },
    seed(job: Job, seeded: SeededFailures) {
      jobs.delete(job)
      counted(job).whole = { ...seeded, reason: seeded.reason && clipped(seeded.reason) }
    },
    failing() {
      const failing: FailingJob<Job>[] = []
      for (const [job, entry] of jobs) {
        if (entry.whole !== null) failing.push({ job, ...entry.whole })
        for (const [piece, failures] of entry.pieces) failing.push({ job, piece, ...failures })
      }
      return failing.sort((left, right) => left.firstFailedAt - right.firstFailedAt)
    },
    abandonRounds() {
      for (const entry of jobs.values()) entry.failedThisRound.clear()
    },
  })
}

/**
 * The counting object as one session sees it. The session opens it at every resume, before it starts a job, and closes it as the
 * first thing of a pause or a close; what is reported in between counts, everything else is dropped. A round that was cut short
 * therefore reports to nobody, and no job has to tell an interruption from a failure.
 */
export interface SessionJobOutcomes<Job extends string> extends JobOutcomes<Job> {
  /** The counts go on from where they were; the rounds begin anew, because the ones a stop cut short never reported an end. */
  open(): void
  close(): void
}

export function createSessionJobOutcomes<Job extends string>(
  outcomes: BackgroundJobOutcomes<Job>,
): SessionJobOutcomes<Job> {
  let running = false
  const whileRunning =
    <Args extends unknown[]>(report: (...args: Args) => void) =>
    (...args: Args): void => {
      if (running) report(...args)
    }
  return Object.freeze({
    open() {
      outcomes.abandonRounds()
      running = true
    },
    close() {
      running = false
    },
    ended: whileRunning(outcomes.ended),
    failed: whileRunning(outcomes.failed),
    pieceFailed: (job: Job, piece: string, error: unknown) =>
      running && outcomes.pieceFailed(job, piece, error),
    seed: whileRunning(outcomes.seed),
    failing: outcomes.failing,
  })
}

export function jobOutcomeReporter<Job extends string>(
  outcomes: JobOutcomeReports<Job>,
  job: Job,
): JobOutcomeReporter {
  return Object.freeze({
    ended: (open?: readonly string[]) => outcomes.ended(job, open),
    failed: (error: unknown) => outcomes.failed(job, error),
    pieceFailed: (piece: string, error: unknown) => outcomes.pieceFailed(job, piece, error),
    seed: (counted: SeededFailures) => outcomes.seed(job, counted),
  })
}
