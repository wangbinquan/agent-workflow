// RFC-747 — what the daemon counts about its background jobs, how a polling job reports its rounds, and what a change of
// database does to the counts.
//
// Every failed round used to leave a log line, and nobody added them up: a job could fail for months without a sign of it on
// any page. What is counted here is what the settings page lists, so these cases catch the ways to count wrong: a success
// that clears nothing; a tick on which nothing was due that counts as a success, so that a failing job never shows; a piece
// of work that was not tried this time forgotten, or one that no longer exists kept for ever; a round that a stop cut short
// counted as a failure, or left open, so that the first round after the stop is taken for its second half. And a job that
// tries every second asks here whether a failure is news: without that it writes the same line every second, or none.
import { COUNTED_DAEMON_JOB_KEYS } from '@agent-workflow/shared'
import { DrizzleQueryError } from 'drizzle-orm'
import { describe, expect, test } from 'bun:test'

import { DAEMON_JOB_OUTCOMES } from '@/bootstrap/daemonJobOutcomes'
import {
  DAEMON_BACKGROUND_JOBS,
  DAEMON_INSTANCE_JOBS,
  DAEMON_RUNTIME_JOBS,
} from '@/bootstrap/daemonLifecycleProgram'
import {
  createPollingDaemonRuntimeHandleFactory,
  type PollingDaemonRuntimeHandleFactoryInput,
  type PollingRound,
} from '@/bootstrap/daemonProviderRuntimeHandles'
import {
  createBackgroundJobOutcomes,
  createSessionJobOutcomes,
  jobOutcomeReporter,
  MAX_PIECES_PER_JOB,
  type JobOutcomeReports,
  type JobOutcomes,
} from '@/platform/background/jobOutcomes'
import { lifecycle, runtimeSession } from './helpers/daemonLifecycle'
import { eventually } from './helpers/eventually'

type Job = 'backup' | 'refresh'

/** The counting object over a clock that stands still until the case moves it. */
function counted() {
  let now = 0
  const outcomes = createBackgroundJobOutcomes<Job>({ now: () => now })
  return {
    outcomes,
    at: (ms: number) => void (now = ms),
    backup: jobOutcomeReporter(outcomes, 'backup'),
    refresh: jobOutcomeReporter(outcomes, 'refresh'),
  }
}

describe('RFC-747: the count of one job', () => {
  test('only the failures since the last success count, and the reason is the latest one', () => {
    const { outcomes, at, backup } = counted()
    at(1_000)
    backup.failed(new Error('first'))
    at(2_000)
    backup.failed(new Error('second'))
    expect(outcomes.failing()).toEqual([
      {
        job: 'backup',
        failures: 2,
        firstFailedAt: 1_000,
        lastFailedAt: 2_000,
        reason: { code: 'job-failed', message: 'second' },
      },
    ])

    backup.ended()
    expect(outcomes.failing()).toEqual([])

    at(5_000)
    backup.failed(new Error('third'))
    at(6_000)
    backup.failed(new Error('fourth'))
    expect(outcomes.failing()).toEqual([
      {
        job: 'backup',
        failures: 2,
        firstFailedAt: 5_000,
        lastFailedAt: 6_000,
        reason: { code: 'job-failed', message: 'fourth' },
      },
    ])
  })

  test('the success of one job leaves the others alone, and the one failing longest comes first', () => {
    const { outcomes, at, backup, refresh } = counted()
    at(1_000)
    refresh.failed(new Error('unreachable'))
    at(2_000)
    backup.failed(new Error('disk full'))
    at(3_000)
    refresh.failed(new Error('unreachable'))
    expect(outcomes.failing().map(({ job }) => job)).toEqual(['refresh', 'backup'])
    refresh.ended()
    expect(outcomes.failing()).toMatchObject([{ job: 'backup', failures: 1 }])
  })

  test('a failed query is kept with the words of the database, not with the statement', () => {
    const { outcomes, backup } = counted()
    // As the PostgreSQL driver reports it: one code for every server error, the database's own beside it.
    const refused = Object.assign(new Error('deadlock detected'), {
      code: 'ERR_POSTGRES_SERVER_ERROR',
      errno: '40P01',
    })
    backup.failed(new DrizzleQueryError('update "tasks" set "status" = $1', ['done'], refused))
    expect(outcomes.failing()[0]?.reason).toEqual({ code: '40P01', message: 'deadlock detected' })
  })

  test('a reason is cut after 2,000 characters, whoever hands it in, and one that was cut shows it', () => {
    const { outcomes, backup, refresh } = counted()
    const reasons = (length: number) => {
      const message = 'x'.repeat(length)
      backup.failed(new Error(message))
      refresh.seed({
        failures: 1,
        firstFailedAt: 1,
        lastFailedAt: 1,
        reason: { code: 'refused', message },
      })
      return outcomes.failing().map(({ reason }) => reason?.message)
    }
    const whole = 'x'.repeat(2_000)
    expect(reasons(2_000)).toEqual([whole, whole])
    expect(reasons(2_001)).toEqual([`${whole}…`, `${whole}…`])
  })

  test('what the records of a job say is where its count goes on from', () => {
    const { outcomes, at, backup } = counted()
    backup.failed(new Error('counted before the records were read'))
    backup.seed({ failures: 2, firstFailedAt: 100, lastFailedAt: 200, reason: null })
    expect(outcomes.failing()).toEqual([
      { job: 'backup', failures: 2, firstFailedAt: 100, lastFailedAt: 200, reason: null },
    ])
    at(300)
    backup.failed(new Error('once more'))
    expect(outcomes.failing()).toEqual([
      {
        job: 'backup',
        failures: 3,
        firstFailedAt: 100,
        lastFailedAt: 300,
        reason: { code: 'job-failed', message: 'once more' },
      },
    ])
    backup.ended()
    expect(outcomes.failing()).toEqual([])
  })
})

describe('RFC-747: the count of one piece of a job', () => {
  test('a piece that fails in every round adds up although the rounds themselves end well', () => {
    const { outcomes, at, refresh } = counted()
    for (const ms of [1_000, 2_000, 3_000]) {
      at(ms)
      refresh.pieceFailed('bad', new Error(`unreachable at ${ms}`))
      refresh.ended()
    }
    expect(outcomes.failing()).toEqual([
      {
        job: 'refresh',
        piece: 'bad',
        failures: 3,
        firstFailedAt: 1_000,
        lastFailedAt: 3_000,
        reason: { code: 'job-failed', message: 'unreachable at 3000' },
      },
    ])
  })

  test('a piece whose turn it was not keeps its count; one that is done or gone loses it', () => {
    const { outcomes, refresh } = counted()
    for (const piece of ['waiting', 'repaired', 'deleted'])
      refresh.pieceFailed(piece, new Error('unreachable'))
    refresh.ended()
    expect(outcomes.failing()).toHaveLength(3)

    refresh.ended(['waiting'])
    expect(outcomes.failing()).toMatchObject([{ piece: 'waiting', failures: 1 }])
    refresh.pieceFailed('waiting', new Error('unreachable'))
    refresh.ended()
    expect(outcomes.failing()).toMatchObject([{ piece: 'waiting', failures: 2 }])
    refresh.ended()
    expect(outcomes.failing()).toEqual([])
  })

  test('a round that fails as a whole says nothing about the pieces', () => {
    const { outcomes, refresh } = counted()
    refresh.pieceFailed('bad', new Error('unreachable'))
    refresh.ended()
    refresh.failed(new Error('the list of repositories cannot be read'))
    const counts = () =>
      Object.fromEntries(
        outcomes.failing().map(({ piece, failures }) => [piece ?? 'whole job', failures]),
      )
    expect(counts()).toEqual({ bad: 1, 'whole job': 1 })

    // It broke off after the piece had failed: that attempt counts, and so does the one in the next round.
    refresh.pieceFailed('bad', new Error('unreachable'))
    refresh.failed(new Error('the list of repositories cannot be read'))
    expect(counts()).toEqual({ bad: 2, 'whole job': 2 })
    refresh.pieceFailed('bad', new Error('unreachable'))
    refresh.ended()
    expect(counts()).toEqual({ bad: 3 })
  })

  test('a piece that one round meets twice has failed once', () => {
    const { outcomes, refresh } = counted()
    refresh.pieceFailed('task', new Error('its first run'))
    refresh.pieceFailed('task', new Error('its second run'))
    refresh.ended()
    expect(outcomes.failing()).toMatchObject([
      { piece: 'task', failures: 1, reason: { message: 'its first run' } },
    ])
  })

  test('the pieces kept are bounded, those failing longest stay; one that recovers makes room for the next', () => {
    const { outcomes, refresh } = counted()
    const round = (pieces: readonly number[]) => {
      for (const piece of pieces) refresh.pieceFailed(`piece ${piece}`, new Error('unreachable'))
      refresh.ended()
    }
    const all = Array.from({ length: MAX_PIECES_PER_JOB + 1 }, (_, index) => index)
    const last = `piece ${MAX_PIECES_PER_JOB}`
    round(all)
    const listed = () => new Set(outcomes.failing().map(({ piece }) => piece))
    expect(listed().size).toBe(MAX_PIECES_PER_JOB)
    expect(listed()).not.toContain(last)

    round(all.filter((piece) => piece !== 7))
    round(all.filter((piece) => piece !== 7))
    expect(listed().size).toBe(MAX_PIECES_PER_JOB)
    expect(listed()).not.toContain('piece 7')
    expect(listed()).toContain(last)
  })

  test('the first failure in a row is news, and so is another reason; the same one again is not', () => {
    const { refresh } = counted()
    const piece = 'https://git.example/shop.git'
    const round = (...messages: string[]) => {
      const news = messages.map((message) => refresh.pieceFailed(piece, new Error(message)))
      refresh.ended()
      return news
    }
    const down = (ms: number) => `unable to access '${piece}/': no answer after ${ms} ms`
    expect(round(down(12))).toEqual([true])
    // The same, whatever the try took; and a second time in one round is told by nobody.
    expect(round(down(9), 'the disk is full')).toEqual([false, false])
    expect(round('could not read Username')).toEqual([true])
    expect(round('could not read Username')).toEqual([false])
    expect(round()).toEqual([])
    expect(round('could not read Username')).toEqual([true])
  })
})

describe('RFC-747: how a polling job reports its rounds', () => {
  type PieceFailed = Parameters<PollingDaemonRuntimeHandleFactoryInput['run']>[2]
  type Round = (pieceFailed: PieceFailed) => PollingRound

  const broken: Round = () => {
    throw new Error('the dependency is down')
  }

  /** Runs the job of the daemon through these rounds, and answers once the last of them has been reported. */
  async function runRounds(outcomes: JobOutcomeReports<Job>, rounds: readonly Round[]) {
    const left = [...rounds]
    const allReported = Promise.withResolvers<void>()
    const errors: unknown[] = []
    const handle = await createPollingDaemonRuntimeHandleFactory({
      id: 'refresh',
      intervalMs: 1,
      runImmediately: true,
      outcomes,
      onError: (error) => void errors.push(error),
      async run(_lifecycle, _signal, pieceFailed) {
        const round = left.shift()
        if (round !== undefined) return round(pieceFailed)
        // A round begins only after the one before it was reported.
        allReported.resolve()
        return 'not-due'
      },
    }).start(lifecycle)
    await allReported.promise
    await handle.stop()
    await handle.drain()
    return errors
  }

  test('a round that throws counts and is still handed to the log; one that returns clears', async () => {
    const { outcomes } = counted()
    expect(await runRounds(outcomes, [broken, broken])).toHaveLength(2)
    expect(outcomes.failing()).toMatchObject([
      { job: 'refresh', failures: 2, reason: { message: 'the dependency is down' } },
    ])
    await runRounds(outcomes, [() => undefined])
    expect(outcomes.failing()).toEqual([])
  })

  test('a tick on which nothing was due is no success: what failed before still counts', async () => {
    const { outcomes } = counted()
    await runRounds(outcomes, [broken, () => 'not-due', broken, () => 'not-due'])
    expect(outcomes.failing()).toMatchObject([{ job: 'refresh', failures: 2 }])
  })

  test('a round says which pieces are still there although it did not try them', async () => {
    const { outcomes } = counted()
    await runRounds(outcomes, [
      (pieceFailed) => void pieceFailed('bad', new Error('unreachable')),
      () => ({ open: ['bad'] }),
    ])
    expect(outcomes.failing()).toMatchObject([{ piece: 'bad', failures: 1 }])
    await runRounds(outcomes, [() => ({ open: [] })])
    expect(outcomes.failing()).toEqual([])
  })
})

describe('RFC-747: the counts and the sessions of the daemon', () => {
  /** One background job of a session: it fails while `broken` says so, and hangs in its round while `held` says so. */
  function sessionJob(outcomes: JobOutcomeReports<Job>) {
    const state = { broken: true, held: false }
    const inRound = Promise.withResolvers<void>()
    const factory = createPollingDaemonRuntimeHandleFactory({
      id: 'refresh',
      intervalMs: 1,
      runImmediately: true,
      outcomes,
      onError: () => {},
      async run(_lifecycle, signal) {
        if (state.held) {
          inRound.resolve()
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          // Cut short by the stop: what the round was doing fails, or returns early.
          if (!state.broken) return
          throw new Error('aborted')
        }
        if (state.broken) throw new Error('the dependency is down')
      },
    })
    return { state, factory, inRound: inRound.promise }
  }

  /** The daemon's one counting object, and sessions whose one job reports to it, each through a shell of its own. */
  function daemon() {
    let now = 0
    const outcomes = createBackgroundJobOutcomes<Job>({ now: () => ++now })
    const open = async (generationId: string) => {
      const jobOutcomes = createSessionJobOutcomes(outcomes)
      const job = sessionJob(jobOutcomes)
      const session = await runtimeSession({
        generationId,
        jobOutcomes,
        backgroundWriterFactories: [job.factory],
      })
      return { ...job, session, at: { ...lifecycle, generationId } }
    }
    const failures = (accept: (failures: number) => boolean, what: string) =>
      eventually(async () => outcomes.failing()[0]?.failures ?? 0, accept, { what, intervalMs: 2 })
    return { outcomes, open, failures }
  }

  test('the next session goes on from the count of the one before it', async () => {
    const { outcomes, open, failures } = daemon()
    const first = await open('first')
    await first.session.resume(first.at)
    await failures((count) => count >= 2, 'two failures in the first session')
    await first.session.pause(first.at)
    await first.session.close({ reason: 'provider-switch' })
    const [before] = outcomes.failing()

    const second = await open('second')
    await second.session.resume(second.at)
    await failures((count) => count > before!.failures, 'a failure in the second session')
    expect(outcomes.failing()[0]?.firstFailedAt).toBe(before!.firstFailedAt)
    second.state.broken = false
    await failures((count) => count === 0, 'a round that ended well in the second session')
    await second.session.close({ reason: 'daemon-shutdown' })
  })

  test('after a change that did not happen the resumed session counts failures and successes again', async () => {
    const { outcomes, open, failures } = daemon()
    const { session, state, at } = await open('only')
    await session.resume(at)
    await failures((count) => count >= 2, 'two failures before the pause')
    await session.pause(at)
    const before = outcomes.failing()[0]!.failures

    await session.resume(at)
    await failures((count) => count > before, 'a failure after the pause')
    state.broken = false
    await failures((count) => count === 0, 'a round that ended well after the pause')
    await session.close({ reason: 'daemon-shutdown' })
  })

  for (const outcome of ['fails', 'returns early'] as const) {
    test(`a round that a stop cuts short is neither a failure nor a success (it ${outcome})`, async () => {
      const { outcomes, open, failures } = daemon()
      const { session, state, at, inRound } = await open('only')
      await session.resume(at)
      await failures((count) => count >= 1, 'a failure before the round that is cut short')
      state.held = true
      await inRound
      state.broken = outcome === 'fails'
      const before = outcomes.failing()
      await session.pause(at)
      expect(outcomes.failing()).toEqual(before)
      await session.close({ reason: 'daemon-shutdown' })
      expect(outcomes.failing()).toEqual(before)
    })
  }

  const piecesOf = (outcomes: Pick<JobOutcomes<Job>, 'failing'>) =>
    outcomes.failing().map(({ piece, failures }) => [piece, failures])

  test('the first round after a stop counts anew what the one cut short had met', () => {
    const { outcomes } = counted()
    const session = createSessionJobOutcomes(outcomes)
    const refresh = jobOutcomeReporter(session, 'refresh')
    session.open()
    refresh.pieceFailed('bad', new Error('unreachable'))
    refresh.pieceFailed('repaired', new Error('unreachable'))
    session.close()
    // The round does come to its end, but after the stop: nobody hears it.
    refresh.ended()

    session.open()
    refresh.pieceFailed('bad', new Error('unreachable'))
    refresh.ended()
    expect(piecesOf(outcomes)).toEqual([['bad', 2]])
  })

  test('a pause in the middle of a round does not swallow what the next round finds', async () => {
    const { outcomes } = counted()
    const jobOutcomes = createSessionJobOutcomes(outcomes)
    const inFirstRound = Promise.withResolvers<void>()
    const secondReported = Promise.withResolvers<void>()
    let round = 0
    const session = await runtimeSession({
      generationId: 'only',
      jobOutcomes,
      backgroundWriterFactories: [
        createPollingDaemonRuntimeHandleFactory({
          id: 'refresh',
          intervalMs: 1,
          runImmediately: true,
          outcomes: jobOutcomes,
          onError: () => {},
          async run(_lifecycle, signal, pieceFailed) {
            round += 1
            if (round > 2) {
              // A round begins only after the one before it was reported.
              secondReported.resolve()
              return 'not-due'
            }
            pieceFailed('bad', new Error('unreachable'))
            if (round === 2) return
            pieceFailed('repaired', new Error('unreachable'))
            inFirstRound.resolve()
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), { once: true })
            })
          },
        }),
      ],
    })
    const at = { ...lifecycle, generationId: 'only' }
    await session.resume(at)
    await inFirstRound.promise
    await session.pause(at)
    expect(piecesOf(outcomes)).toEqual([
      ['bad', 1],
      ['repaired', 1],
    ])

    await session.resume(at)
    await secondReported.promise
    expect(piecesOf(outcomes)).toEqual([['bad', 2]])
    await session.close({ reason: 'daemon-shutdown' })
  })

  test('what a job says before its session runs is dropped', () => {
    const { outcomes } = counted()
    const session = createSessionJobOutcomes(outcomes)
    const refresh = jobOutcomeReporter(session, 'refresh')
    refresh.failed(new Error('while the session is being built'))
    refresh.seed({ failures: 9, firstFailedAt: 1, lastFailedAt: 2, reason: null })
    // Not counted, so not news either: a round that a stop cuts short fails for that reason alone.
    expect(refresh.pieceFailed('piece', new Error('while the session is being built'))).toBe(false)
    expect(session.failing()).toEqual([])
    session.open()
    refresh.failed(new Error('while it runs'))
    session.close()
    refresh.failed(new Error('after it was stopped'))
    refresh.ended()
    // What was counted can still be read while a change of database is under way.
    expect(session.failing()).toMatchObject([{ failures: 1, reason: { message: 'while it runs' } }])
  })
})

// The compiler holds the same: this names the job that is missing.
test('RFC-747: every declared job is counted or says why not, and those counted are the ones the page has names for', () => {
  const declared = [...DAEMON_RUNTIME_JOBS, ...DAEMON_BACKGROUND_JOBS, ...DAEMON_INSTANCE_JOBS]
    .map(({ id }) => id)
    .sort()
  expect(Object.keys(DAEMON_JOB_OUTCOMES).sort()).toEqual(declared)
  const counted = declared.filter((id) =>
    ['rounds', 'rounds-and-pieces'].includes(DAEMON_JOB_OUTCOMES[id]),
  )
  expect(counted).toEqual([...COUNTED_DAEMON_JOB_KEYS].sort())
})
