// RFC-747 — when a background job counts as "keeps failing", which of them fail for the same reason, and what the
// maintenance status may say about it.
//
// Some jobs run every second and some once a day. Three failures alone would list a job that was busy for three seconds; a
// span of time alone would list one that failed twice in a day. An embedder that counts nothing sends no list at all.
//
// A code host that is down gives every repository words of its own for the one reason: its address, and the milliseconds
// the try took. Compared word for word, forty repositories made forty rows. The two sentences below are git's own.
import { describe, expect, test } from 'bun:test'

import {
  failingRowKey,
  isFailingLongEnough,
  MaintenanceStatusSchema,
  ReadMaintenanceStatusSchema,
  WEBHOOK_SPOOL_QUARANTINE_AFTER,
  type FailingEntry,
  type FailingJob,
} from '../src/index'

const failing = {
  job: 'scheduled-backup',
  failures: 1,
  firstFailedAt: 1,
  lastFailedAt: 1,
  reason: null,
} satisfies FailingJob

test('a job keeps failing once it has failed three times in a row and for a minute', () => {
  const over = (failures: number, ms: number) =>
    isFailingLongEnough({ failures, firstFailedAt: 5_000, lastFailedAt: 5_000 + ms })
  expect(over(3, 60_000)).toBe(true)
  expect(over(3, 59_999)).toBe(false)
  expect(over(1_000, 59_999)).toBe(false)
  expect(over(2, 86_400_000)).toBe(false)
})

describe('RFC-747: which of them fail for the same reason', () => {
  const because = (message: string, changes: Partial<FailingEntry> = {}): FailingEntry => ({
    ...failing,
    job: 'submodule-refresh',
    reason: { code: 'job-failed', message },
    ...changes,
  })
  const rows = (entries: readonly FailingEntry[]) => new Set(entries.map(failingRowKey)).size

  const HOST = 'http://127.0.0.1:52011'
  const unreachable = (address: string, ms: number) =>
    `repository refresh failed for ${address}: fatal: unable to access '${address}/': Failed to connect to 127.0.0.1 port 52011 after ${ms} ms: Couldn't connect to server`
  const outOfDate = (address: string) =>
    `repository refresh failed for ${address}: fatal: could not read Username for '${HOST}': terminal prompts disabled`
  const sevenRepositories = (reason: (address: string, ms: number) => string) =>
    ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta'].map((name, index) => {
      const address = `${HOST}/${name}.git`
      return because(reason(address, index * 7), { piece: address })
    })

  test('seven repositories of a code host that is down make one row, with a password that is out of date another', () => {
    const [down, refused] = [sevenRepositories(unreachable), sevenRepositories(outOfDate)]
    expect(new Set(down.map(({ reason }) => reason?.message)).size).toBe(7)
    expect(rows(down)).toBe(1)
    expect(rows(refused)).toBe(1)
    expect(rows([...down, ...refused])).toBe(2)
  })

  test('the name of a piece is known in its other spellings, and only where it stands by itself', () => {
    const about = (piece: string, address: string) =>
      because(`cannot read '${address}': no answer`, { piece })
    const spellings = ['http://git/a', 'http://git/a/', 'http://git/a.git', 'http://git/a.git/']
    expect(
      rows(spellings.flatMap((piece) => spellings.map((address) => about(piece, address)))),
    ).toBe(1)
    // Both say the same, though the words of it contain the name of the first.
    const same = 'the workshop has no shops left'
    expect(rows([because(same, { piece: 'shop' }), because(same, { piece: 'crm' })])).toBe(1)
  })

  test('ids and numbers make no difference', () => {
    const lost = (run: string, seconds: number) =>
      because(`run ${run} has given no sign of life for ${seconds}s`)
    expect(rows([lost(`01KD${'0'.repeat(22)}`, 61), lost(`01KD${'Z'.repeat(22)}`, 3_600)])).toBe(1)
  })

  test('reasons that really differ never share a row', () => {
    const messages = [
      'The requested URL returned error: 403',
      'The requested URL returned error: 502',
      'HTTP 429 Too Many Requests',
      'HTTP 500 Internal Server Error',
      'Could not resolve host: git.example',
      'Could not resolve host: code.example',
      `fatal: Authentication failed for '${HOST}'`,
      'no space left on device',
    ]
    expect(rows(messages.map((message) => because(message)))).toBe(messages.length)
    const busy = (code: string) => because('', { reason: { code, message: 'it is busy' } })
    expect(rows([busy('EBUSY'), busy('job-failed')])).toBe(2)
    // Nothing says that two without a reason have the same one.
    expect(
      rows([failing, { ...failing, job: 'memory-distill' }, { ...failing, piece: 'one' }]),
    ).toBe(3)
  })

  test('a webhook that was set aside shares no row with one that is still tried', () => {
    const webhook = (failures: number, piece?: string) =>
      because('the delivery was not recorded: rate-limited', {
        job: 'webhook-spool-replay',
        failures,
        ...(piece === undefined ? {} : { piece }),
      })
    const setAside = WEBHOOK_SPOOL_QUARANTINE_AFTER
    expect(rows([webhook(setAside, 'one'), webhook(setAside + 1_000, 'two')])).toBe(1)
    expect(rows([webhook(setAside - 1, 'one'), webhook(setAside, 'two')])).toBe(2)
    // The job as a whole is never set aside.
    expect(rows([webhook(setAside - 1), webhook(setAside)])).toBe(1)
  })
})

describe('RFC-747: the maintenance status', () => {
  const status = {
    version: 1,
    worker: { state: 'ready', lastHeartbeatAt: null, error: null },
    schedule: { kind: 'hourly' },
    nextRunAt: null,
    active: null,
    last: null,
    backlog: [],
  }
  const accepted = (failingJobs: readonly unknown[]) =>
    MaintenanceStatusSchema.safeParse({ ...status, failingJobs }).success

  test('is complete without the list of failing jobs', () => {
    expect(MaintenanceStatusSchema.parse(status).failingJobs).toBeUndefined()
  })

  test('lists a whole job or a piece of one, with or without a reason, and never one that has not failed', () => {
    expect(accepted([failing])).toBe(true)
    expect(
      accepted([
        {
          ...failing,
          job: 'submodule-refresh',
          piece: 'https://git.example/shop',
          reason: { code: 'EACCES', message: 'no access' },
        },
      ]),
    ).toBe(true)
    expect(accepted([{ ...failing, failures: 0 }])).toBe(false)
    // Nothing runs it any more, so it has no name on the page.
    expect(accepted([{ ...failing, job: 'humanGateRecovery' }])).toBe(false)
  })

  test('counts among the waiting runs only those that wait', () => {
    const waiting = (state: string) =>
      MaintenanceStatusSchema.safeParse({
        ...status,
        backlog: [{ runId: 'a run', job: 'eventsArchive', state, since: 1 }],
      }).success
    expect(['pending', 'deferred', 'failed'].map(waiting)).toEqual([true, true, false])
  })

  test('a page that stays open reads what it can of the status of a daemon of another version', () => {
    const run = { runId: 'a run', job: 'moonPhaseGc', counters: {} }
    const waiting = { runId: 'a run', job: 'eventsArchive', state: 'pending', since: 1 }
    const unknown = { ...failing, job: 'moon-phase' }
    const sent = {
      ...status,
      active: { ...run, cycleKey: null, startedAt: 1 },
      last: { ...run, outcome: 'succeeded', finishedAt: 1 },
      // The third is how a daemon from before RFC-747 lists a run that failed.
      backlog: [waiting, { ...waiting, job: 'moonPhaseGc' }, { ...waiting, state: 'failed' }, null],
      failingJobs: [failing, unknown, { job: 'moon-phase' }],
      failingJobsNotListed: [{ job: 'moon-phase', count: 2 }, { job: 'moon-phase' }],
    }
    expect(MaintenanceStatusSchema.safeParse(sent).success).toBe(false)
    const read: unknown = ReadMaintenanceStatusSchema.parse(sent)
    expect(read).toEqual({
      ...sent,
      backlog: [waiting, { ...waiting, job: 'moonPhaseGc' }],
      failingJobs: [failing, unknown],
      failingJobsNotListed: [{ job: 'moon-phase', count: 2 }],
    })
    // One that sends neither list is no error; something that is no status is.
    const bare: unknown = ReadMaintenanceStatusSchema.parse(status)
    expect(bare).toEqual(status)
    expect(ReadMaintenanceStatusSchema.safeParse({}).success).toBe(false)
  })
})
