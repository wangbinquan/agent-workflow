// RFC-747: a webhook that arrives during a database change waits in a file and is received afterwards. One that cannot be
// received five times in a row is set aside, and nothing tries it again: a line in the log was all that was left of it.
// It is listed now for as long as its file lies there, by a daemon that started later too, and by the name of that file:
// whoever has to move one of several back must know which.
//
// Real files in a home of their own; only the endpoint and the recording of a delivery are stood in for.
import type { FailingJobKey } from '@agent-workflow/shared'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WEBHOOK_SPOOL_QUARANTINE_AFTER } from '@agent-workflow/shared'
import {
  createWebhookSpoolReplay,
  runWebhookSpoolReplayRound,
  type WebhookSpoolReplayDependencies,
} from '@/modules/integration/application/webhookSpoolReplay'
import {
  createLocalWebhookDeliverySpool,
  WEBHOOK_SPOOL_DIRECTORY,
  WEBHOOK_SPOOL_FAILED_DIRECTORY,
} from '@/modules/integration/infrastructure/local/webhookDeliverySpool'
import { createBackgroundJobOutcomes } from '@/platform/background/jobOutcomes'
import { createLogger } from '@/platform/logging/logger'
import { removeTempDirSync } from './fixtures/tempDir'
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { oneJobRound } from './helpers/oneJobRound'

type Endpoint = Awaited<ReturnType<WebhookSpoolReplayDependencies['endpoints']['get']>>

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aw-rfc747-webhooks-'))
})
afterEach(() => removeTempDirSync(home))

const waiting = () => join(home, WEBHOOK_SPOOL_DIRECTORY)
const setAside = () => join(waiting(), WEBHOOK_SPOOL_FAILED_DIRECTORY)
const FIRST = Date.UTC(2026, 11, 27, 8)
/** As the card calls a delivery: the name an administrator gave its endpoint, and the file it waits in. */
const named = (id: string, endpoint = 'shop') => `${endpoint}, ${id}.json`

/** What a daemon does with the deliveries in this home from its start on. */
function daemon(receive: (arrival: number) => 'accepted' | 'rate-limited' | Error) {
  const spool = createLocalWebhookDeliverySpool(home)
  const outcomes = createBackgroundJobOutcomes<FailingJobKey>({ now: Date.now })
  const received: number[] = []
  const replay = createWebhookSpoolReplay({
    spool,
    endpoints: { get: async (id) => (id === 'endpoint-1' ? ({ name: 'shop' } as Endpoint) : null) },
    receiver: {
      async replaySpooled({ receivedAt }) {
        const arrival = (receivedAt - FIRST) / 60_000
        const outcome = receive(arrival)
        if (outcome instanceof Error) throw outcome
        if (outcome === 'rate-limited') return { kind: outcome }
        received.push(arrival)
        return { kind: outcome, receipt: { deliveryId: String(arrival), status: 'received' } }
      },
    },
    work: openApplicationWork(),
  })
  return {
    received,
    async arrives(arrival: number, endpointId = 'endpoint-1') {
      return await spool.write({
        version: 1,
        provider: 'gitlab',
        urlToken: 'token',
        endpointId,
        headers: {},
        bodyBase64: '',
        receivedAt: FIRST + arrival * 60_000,
      })
    },
    round: oneJobRound(outcomes, 'webhook-spool-replay', (deliveryFailed) =>
      runWebhookSpoolReplayRound(replay, deliveryFailed, createLogger('webhooks-not-received')),
    ),
    listed: () =>
      outcomes.failing().map(({ job, piece, failures, reason }) => ({
        job,
        piece,
        failures,
        why: reason!.message,
      })),
  }
}

test('the delivery that cannot be received is counted, the ones behind it are not, and it stays listed when it is set aside', async () => {
  const { arrives, round, received, listed } = daemon((arrival) =>
    arrival === 1 ? new Error('database unavailable') : 'accepted',
  )
  await arrives(0)
  const piece = named(await arrives(1))
  await arrives(2)
  const failing = (failures: number) => [
    { job: 'webhook-spool-replay', piece, failures, why: 'database unavailable' },
  ]
  for (let pass = 1; pass < WEBHOOK_SPOOL_QUARANTINE_AFTER; pass += 1) {
    await round()
    // The order is kept: the third waits behind the second, which says nothing about the third.
    expect(received).toEqual([0])
    expect(listed()).toEqual(failing(pass) as ReturnType<typeof listed>)
  }

  await round()
  expect(received).toEqual([0, 2])
  expect(readdirSync(setAside())).toHaveLength(1)
  expect(listed()).toEqual(failing(WEBHOOK_SPOOL_QUARANTINE_AFTER) as ReturnType<typeof listed>)
  // Nothing tries it any more, and it is still not received.
  await round()
  expect(listed()).toEqual(failing(WEBHOOK_SPOOL_QUARANTINE_AFTER + 1) as ReturnType<typeof listed>)
})

test('a daemon that starts later lists what was set aside, until its file is moved back and received, or deleted', async () => {
  const before = daemon(() => 'rate-limited')
  const ids = [
    await before.arrives(0),
    await before.arrives(1, 'endpoint-that-was-deleted'),
  ] as const
  for (let pass = 0; pass < 2 * WEBHOOK_SPOOL_QUARANTINE_AFTER; pass += 1) await before.round()
  expect(readdirSync(setAside()).sort()).toEqual(ids.map((id) => `${id}.json`))
  expect(new Set(before.listed().map(({ why }) => why))).toEqual(
    new Set(['the delivery was not recorded: rate-limited']),
  )

  const after = daemon(() => 'accepted')
  await after.round()
  const [first, second] = [named(ids[0]), named(ids[1], 'endpoint-that-was-deleted')]
  expect(
    after
      .listed()
      .map(({ piece }) => piece)
      .sort(),
  ).toEqual([first, second].sort())
  expect(new Set(after.listed().map(({ why }) => why))).toEqual(
    new Set(['it was set aside before this start of the daemon, whose log has the reason']),
  )
  expect(after.received).toEqual([])

  renameSync(join(setAside(), `${ids[0]}.json`), join(waiting(), `${ids[0]}.json`))
  await after.round()
  expect(after.received).toEqual([0])
  expect(after.listed().map(({ piece }) => piece)).toEqual([second])

  rmSync(join(setAside(), `${ids[1]}.json`))
  await after.round()
  expect(after.listed()).toEqual([])
})

test('a file that holds no delivery is listed by its name', async () => {
  const id = '01JZZZZZZZZZZZZZZZZZZZZZZZ'
  mkdirSync(waiting(), { recursive: true })
  writeFileSync(join(waiting(), `${id}.json`), '{"half a deliv')
  const { round, listed } = daemon(() => 'accepted')
  await round()
  expect(listed()).toEqual([
    {
      job: 'webhook-spool-replay',
      piece: `${id}.json`,
      failures: 1,
      why: 'the file cannot be read as a webhook delivery',
    },
  ])
})
