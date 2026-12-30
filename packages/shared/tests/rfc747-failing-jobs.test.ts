// RFC-747 — when a background job counts as "keeps failing", and what the maintenance status may say about it.
//
// Some jobs run every second and some once a day. Three failures alone would list a job that was busy for three seconds; a
// span of time alone would list one that failed twice in a day. An embedder that counts nothing sends no list at all.
import { describe, expect, test } from 'bun:test'

import { isFailingLongEnough, MaintenanceStatusSchema, type FailingJob } from '../src/index'

test('a job keeps failing once it has failed three times in a row and for a minute', () => {
  const over = (failures: number, ms: number) =>
    isFailingLongEnough({ failures, firstFailedAt: 5_000, lastFailedAt: 5_000 + ms })
  expect(over(3, 60_000)).toBe(true)
  expect(over(3, 59_999)).toBe(false)
  expect(over(1_000, 59_999)).toBe(false)
  expect(over(2, 86_400_000)).toBe(false)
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
  const failing = {
    job: 'scheduled-backup',
    failures: 1,
    firstFailedAt: 1,
    lastFailedAt: 1,
    reason: null,
  } satisfies FailingJob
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
})
