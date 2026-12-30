// RFC-747 (design §5.2) — the card "background jobs that keep failing" at the top of the settings page.
//
// Whoever reads it has no log at hand, it is refreshed every five seconds, and it holds one line or dozens. These cases catch
// a card that is there although a job has failed only now and then, or against a daemon that does not send the list; a code
// host that is down and fills the page with forty times the same sentence; a reason of two thousand characters; a line that
// says how often something is tried that is not tried any more; and a screen reader that reads the counts out at every refresh.
// Where the card stands on the page is locked in settings-route-history.test.tsx.

import { QueryClient } from '@tanstack/react-query'
import {
  FailingJobKeySchema,
  type FailingJob,
  type FailingJobKey,
  type MaintenanceStatus,
} from '@agent-workflow/shared'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { failingJobTexts } from '../src/components/settings/backgroundJobs'
import { FailingJobsCard } from '../src/components/settings/FailingJobsCard'
import { MAINTENANCE_STATUS_QUERY_KEY } from '../src/hooks/useMaintenanceStatus'
import i18n from '../src/i18n'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { renderWithMemoryRouter } from './helpers/memoryRouter'

/** Noon in UTC is the same day in every time zone this may run in. */
const NOON = Date.UTC(2026, 0, 5, 12)
const HALF_AN_HOUR = 1_800_000

/** One that is listed; a case states what it is about. */
function failing(changes: Partial<FailingJob> = {}): FailingJob {
  return {
    job: 'scheduled-tasks',
    failures: 3,
    firstFailedAt: NOON,
    lastFailedAt: NOON + HALF_AN_HOUR,
    reason: { code: 'job-failed', message: 'the configuration file cannot be read' },
    ...changes,
  }
}

const STATUS: MaintenanceStatus = {
  version: 1,
  worker: { state: 'ready', lastHeartbeatAt: 1, error: null },
  schedule: { kind: 'hourly' },
  nextRunAt: null,
  active: null,
  last: null,
  backlog: [],
}

/** What the daemon answers; `null`: it cannot. */
let answer: MaintenanceStatus | null

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  setBaseUrl('http://daemon.test')
  setToken('tok')
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (request: RequestInfo | URL) => {
    const { pathname } = new URL(request.toString())
    if (pathname !== '/api/maintenance/status') throw new Error(`unexpected fetch: ${pathname}`)
    return new Response(JSON.stringify(answer ?? { code: 'internal', message: 'no answer' }), {
      status: answer === null ? 500 : 200,
      headers: { 'content-type': 'application/json' },
    })
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function renderCard(first: MaintenanceStatus | null) {
  answer = first
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  renderWithMemoryRouter(<FailingJobsCard />, { queryClient })
  await waitFor(() =>
    expect(queryClient.getQueryState(MAINTENANCE_STATUS_QUERY_KEY)?.fetchStatus).toBe('idle'),
  )
  return {
    /** The page asks again. */
    async refresh(next: MaintenanceStatus | null) {
      answer = next
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: MAINTENANCE_STATUS_QUERY_KEY })
        // The query library tells the page in a timer of its own.
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    },
  }
}
const renderJobs = async (...failingJobs: FailingJob[]) =>
  await renderCard({ ...STATUS, failingJobs })

const theCard = () => screen.queryByTestId('failing-jobs-card')
const announced = () => screen.getByRole('status').textContent
/** The lines of the card, without the ones inside a line that was unfolded. */
const lines = () =>
  [...theCard()!.querySelectorAll<HTMLElement>('.resource-list > .resource-list__item')].map(
    (line) => line.textContent!,
  )

describe('RFC-747: when the card is there', () => {
  test('not for what has failed less than three times in a row, or for less than a minute', async () => {
    const { refresh } = await renderJobs(
      failing({ failures: 2 }),
      failing({ job: 'event-center', failures: 59, lastFailedAt: NOON + 59_000 }),
    )
    expect(theCard()).toBeNull()
    expect(announced()).toBe('')

    await refresh({ ...STATUS, failingJobs: [failing()] })
    expect(lines()).toHaveLength(1)
    expect(announced()).toBe('1 background job keeps failing')

    // The job has worked again.
    await refresh({ ...STATUS, failingJobs: [] })
    expect(theCard()).toBeNull()
    expect(announced()).toBe('')
  })

  test('not where the daemon does not send the list, and not while it does not answer', async () => {
    const { refresh } = await renderCard(STATUS)
    expect(theCard()).toBeNull()
    await refresh({ ...STATUS, failingJobs: [failing()] })
    expect(theCard()).not.toBeNull()
    await refresh(null)
    expect(theCard()).toBeNull()
  })
})

describe('RFC-747: what the card says', () => {
  test.each([
    {
      language: 'en-US',
      title: 'Background jobs that keep failing',
      line: /^Scheduled tasks · failed 3 times in a row since Jan 5, 2026, .+?Last reason \(Jan 5, 2026, .+?\): the configuration file cannot be read \(job-failed\)Schedules that are due do not start · Scheduled$/,
    },
    {
      language: 'zh-CN',
      title: '一直失败的后台作业',
      line: /^定时任务 · 自 2026年1月5日.+? 起连续失败 3 次最近一次（2026年1月5日.+?）的原因：the configuration file cannot be read（job-failed）到点的定时任务没有启动 · 定时任务$/,
    },
  ])(
    '$language: which job, since when, how often, why, what stands still, and where to look',
    async ({ language, title, line }) => {
      await i18n.changeLanguage(language)
      await renderJobs(failing())
      expect(within(theCard()!).getByRole('heading').textContent).toBe(title)
      expect(lines()).toEqual([expect.stringMatching(line)])
      expect(within(theCard()!).getByRole('link').getAttribute('href')).toBe('/scheduled')
    },
  )

  test('a piece of a job that fails is named, and one of a job without a page has no link', async () => {
    await renderJobs(
      failing({ job: 'task-idle-timeout', piece: '01KD0000000000000000000000', failures: 9 }),
    )
    expect(lines()[0]).toMatch(
      /^Ending idle tasks \(01KD0000000000000000000000\) · failed 9 times in a row since /,
    )
    expect(within(theCard()!).queryByRole('link')).toBeNull()
  })

  test('every job that can fail has a name, and says what stands still, in both languages', () => {
    const missing = FailingJobKeySchema.options.flatMap((job: FailingJobKey) => {
      const { name, standstill, page } = failingJobTexts(job)
      return [name, standstill, ...(page === null ? [] : [page.label])].flatMap((key) =>
        ['zh-CN', 'en-US'].filter((lng) => !i18n.exists(key, { lng, fallbackLng: [] })),
      )
    })
    expect(missing).toEqual([])
  })

  test('a webhook that was set aside: what to do with its file, not how often it was tried', async () => {
    await renderJobs(
      failing({
        job: 'webhook-spool-replay',
        piece: 'shop, 2026-01-05T12:00:00.000Z',
        failures: 4_321,
        reason: { code: 'job-failed', message: 'the file cannot be read as a webhook delivery' },
      }),
      // The job itself is tried again and again.
      failing({ job: 'webhook-spool-replay', failures: 8 }),
    )
    const [setAside, job] = lines()
    expect(setAside).toMatch(
      /^Webhook spool replay \(shop, 2026-01-05T12:00:00\.000Z\) · not received since .+, set aside/,
    )
    expect(setAside).toContain('webhook-spool/failed/')
    expect(setAside).not.toContain('4321')
    expect(job).toMatch(/^Webhook spool replay · failed 8 times in a row since /)
  })

  test('one whose record holds no reason says so, and is not taken for the same as another without one', async () => {
    await renderJobs(
      failing({ job: 'scheduled-backup', reason: null }),
      failing({ job: 'memory-distill', reason: null }),
    )
    expect(lines()).toHaveLength(2)
    for (const line of lines()) expect(line).toContain('No reason was recorded')
  })
})

describe('RFC-747: when many fail', () => {
  const noAccess = { code: 'job-failed', message: 'could not resolve host git.example' }
  const repository = (index: number): FailingJob =>
    failing({
      job: 'submodule-refresh',
      piece: `https://git.example/${index}`,
      failures: 3 + index,
      lastFailedAt: NOON + HALF_AN_HOUR + index,
      reason: noAccess,
    })

  test('those that fail for one reason stand in one line; each one can be unfolded', async () => {
    await renderJobs(
      ...Array.from({ length: 40 }, (_, index) => repository(index)),
      // The same words from somewhere else are another reason.
      failing({ job: 'event-center', reason: { ...noAccess, code: 'ENOTFOUND' } }),
    )
    expect(announced()).toBe('41 background jobs keep failing')
    const [repositories, eventCenter] = lines()
    expect(repositories).toMatch(
      /^Repository refresh \(https:\/\/git\.example\/0\), Repository refresh \(https:\/\/git\.example\/1\) and others, 40 in all/,
    )
    expect(eventCenter).toMatch(/^Event centre · failed 3 times/)
    expect(lines()).toHaveLength(2)
    expect(within(theCard()!).getAllByText(/could not resolve host/)).toHaveLength(2)

    const unfold = within(theCard()!).getByRole('button', { name: 'Each one' })
    expect(unfold.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(unfold)
    const each = within(theCard()!).getAllByText(/^Repository refresh \(.+\) · failed \d+ times/)
    expect(each).toHaveLength(40)
    expect(each[39]!.textContent).toContain('https://git.example/39) · failed 42 times')
    // Still said once.
    expect(within(theCard()!).getAllByText(/could not resolve host/)).toHaveLength(2)
    fireEvent.click(within(theCard()!).getByRole('button', { name: 'Hide' }))
    expect(within(theCard()!).queryByText(/· failed 42 times/)).toBeNull()
  })

  test('two for one reason are both named', async () => {
    await renderJobs(repository(0), repository(1))
    expect(lines()).toEqual([
      expect.stringMatching(
        /^Repository refresh \(https:\/\/git\.example\/0\) and Repository refresh \(https:\/\/git\.example\/1\)Last reason/,
      ),
    ])
  })

  test('five lines first, those failing longest; the others are one click away', async () => {
    await renderJobs(
      ...Array.from({ length: 7 }, (_, index) =>
        failing({
          job: 'resource-limits',
          piece: `task ${index}`,
          reason: { code: 'job-failed', message: `reason ${index}` },
        }),
      ),
    )
    const shown = () => lines().map((line) => /reason (\d)/.exec(line)![1])
    expect(shown()).toEqual(['0', '1', '2', '3', '4'])
    const more = within(theCard()!).getByRole('button', { name: 'Show 2 more' })
    fireEvent.click(more)
    expect(shown()).toEqual(['0', '1', '2', '3', '4', '5', '6'])
    // The same button folds them back: whoever got there with the keyboard has not lost their place.
    expect([more.textContent, more.getAttribute('aria-expanded')]).toEqual(['Hide', 'true'])
    fireEvent.click(more)
    expect(shown()).toHaveLength(5)
  })

  test('a long reason is folded, and all of it can be read', async () => {
    const message = `first words ${'x'.repeat(1_900)} last words`
    await renderJobs(failing({ reason: { code: 'job-failed', message } }))
    const reason = within(theCard()!).getByText(/^Last reason .+ last words \(job-failed\)$/)
    expect(reason.getAttribute('data-expanded')).toBe('false')
    fireEvent.click(within(theCard()!).getByRole('button', { name: 'Show all' }))
    expect(reason.getAttribute('data-expanded')).toBe('true')
  })
})

test('RFC-747: read out is how many keep failing, when that changes, and not every new count', async () => {
  const { refresh } = await renderJobs(failing())
  const region = screen.getByRole('status')
  const seen: MutationRecord[] = []
  const observer = new MutationObserver((records) => void seen.push(...records))
  observer.observe(region, { childList: true, characterData: true, subtree: true })
  const changes = () => seen.concat(observer.takeRecords()).length

  await refresh({ ...STATUS, failingJobs: [failing({ failures: 4 })] })
  expect(lines()[0]).toContain('failed 4 times')
  expect(changes()).toBe(0)
  expect(theCard()!.querySelectorAll('[role="status"], [role="alert"], [aria-live]')).toHaveLength(
    0,
  )

  await refresh({
    ...STATUS,
    failingJobs: [failing({ failures: 5 }), failing({ job: 'event-center' })],
  })
  expect(screen.getByRole('status')).toBe(region)
  expect(announced()).toBe('2 background jobs keep failing')
  expect(changes()).toBeGreaterThan(0)
  observer.disconnect()
})
