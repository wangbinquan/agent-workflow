// RFC-633 §9 (design/RFC-633-observability-complete-live-statistics/design.md) — statistic jobs on
// a real daemon: a custom window's summary computed in the background, shared by whoever asks the
// same, followed to its result, and left. The default end-to-end run must hit all three routes
// (POST, GET and DELETE `/api/observability/jobs`, `architecture/e2e-endpoint-coverage.json`).
import { expect, test } from '@playwright/test'
import type { ObservationJob, ObservationSummary } from '@agent-workflow/shared'
import {
  OBSERVATION,
  startRfc630ObservabilityHarness,
  type Rfc630Harness,
} from './helpers/rfc630Observability'

let harness: Rfc630Harness

test.setTimeout(180_000)

test.beforeAll(async () => {
  harness = await startRfc630ObservabilityHarness({ includeHinted: false })
})
test.afterAll(async () => {
  if (harness !== undefined) await harness.stop()
})

const DAY = 86_400_000

/** A custom window that is no preset: the last three whole days and today. */
function customWindow(): { from: number; to: number; tzOffset: number } {
  const to = Date.now()
  const from = Math.floor(to / DAY) * DAY - 3 * DAY
  return { from, to, tzOffset: 0 }
}

/** `DELETE /api/observability/jobs/:id`: stop following the job. */
async function leave(id: string): Promise<ObservationJob> {
  const response = await harness.request(
    `${OBSERVATION}/jobs/${id}`,
    undefined,
    undefined,
    'DELETE',
  )
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json()) as ObservationJob
}

async function followed(id: string): Promise<ObservationJob> {
  const deadline = Date.now() + 60_000
  for (;;) {
    const job = await harness.api<ObservationJob>(`${OBSERVATION}/jobs/${id}`)
    if (job.state === 'done' || job.state === 'failed' || job.state === 'canceled') return job
    expect(job.progress.total).toBeGreaterThan(0)
    if (Date.now() > deadline) throw new Error(`job ${id} did not finish`)
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

test('a custom window is computed by a job: shared by the same request, followed to its result, then left', async () => {
  const body = { ...customWindow(), compare: 'off' }
  const started = await harness.api<ObservationJob>(`${OBSERVATION}/jobs`, body)
  expect(['pending', 'running', 'done']).toContain(started.state)

  // The same request of the same visibility joins the same job (design §9 `share_key`).
  const joined = await harness.api<ObservationJob>(`${OBSERVATION}/jobs`, body)
  expect(joined.id).toBe(started.id)

  const done = await followed(started.id)
  expect(done.state).toBe('done')
  expect(done.error).toBeNull()
  expect(done.expiresAt).toBeGreaterThan(done.finishedAt!)
  const summary = done.result!.summary as ObservationSummary
  // Every aspect at once: the seeded workflow, workgroup and review units, with their cost.
  expect(summary.totals.units).toBeGreaterThanOrEqual(3)
  expect(summary.totals.costNano).toBeGreaterThan(0)
  expect(summary.coverage.complete).toBe(true)
  expect(Object.keys(summary.breakdowns)).toEqual(
    expect.arrayContaining(['type', 'capability', 'cause']),
  )
  expect(done.result!.actual).not.toBeNull()
  // Whether units of the window changed since is said (the rule itself is locked by the backend
  // tests: a unit waiting for its review may be projected again at any moment here).
  expect(typeof done.stale).toBe('boolean')

  // Leaving a finished job removes only the caller; the result stays for the others.
  const left = await leave(started.id)
  expect(left.id).toBe(started.id)
  expect(left.state).toBe('done')
})

test('leaving a job nobody else follows stops it; a job of an unknown id is not found', async () => {
  const window = customWindow()
  const started = await harness.api<ObservationJob>(`${OBSERVATION}/jobs`, {
    ...window,
    // Another request than the test above: its own job.
    type: 'workflow',
    compare: 'off',
  })
  const left = await leave(started.id)
  // It may have finished before it was left; otherwise leaving stopped it.
  expect(['canceled', 'done']).toContain(left.state)

  const missing = await harness.request(`${OBSERVATION}/jobs/01JUNKNOWNJOB0000000000000`)
  expect(missing.status).toBe(404)
})
