import { QueryClient } from '@tanstack/react-query'
import type { FailingEntry, FailingJobsNotListed, MaintenanceStatus } from '@agent-workflow/shared'
import { act, screen, waitFor } from '@testing-library/react'
import { expect, vi } from 'vitest'

import { FailingJobsCard } from '../../src/components/settings/FailingJobsCard'
import { MAINTENANCE_STATUS_QUERY_KEY } from '../../src/hooks/useMaintenanceStatus'
import { setBaseUrl, setToken } from '../../src/stores/auth'
import { renderWithMemoryRouter } from './memoryRouter'

/** What a daemon sends: a newer one than the page may have jobs that the page does not know. */
export type Status = Omit<MaintenanceStatus, 'failingJobs' | 'failingJobsNotListed'> & {
  failingJobs?: FailingEntry[]
  failingJobsNotListed?: (Omit<FailingJobsNotListed, 'job'> & { job: string })[]
}

/** In Tokyo the first is January 5, 9:00 PM, and the last January 8, 3:30 AM. */
export const FIRST_FAILED = Date.UTC(2026, 0, 5, 12)
export const LAST_FAILED = Date.UTC(2026, 0, 7, 18, 30)

/** One that is listed; a case states what it is about. */
export function failing(changes: Partial<FailingEntry> = {}): FailingEntry {
  return {
    job: 'scheduled-tasks',
    failures: 3,
    firstFailedAt: FIRST_FAILED,
    lastFailedAt: LAST_FAILED,
    reason: { code: 'job-failed', message: 'the configuration file cannot be read' },
    ...changes,
  }
}

const STATUS: Status = {
  version: 1,
  worker: { state: 'ready', lastHeartbeatAt: 1, error: null },
  schedule: { kind: 'hourly' },
  nextRunAt: null,
  active: null,
  last: null,
  backlog: [],
}

/** The card alone, asking a daemon that answers what the case says; an error for `null`. */
export async function renderCard(first: Partial<Status> | null) {
  let answer = first
  setBaseUrl('http://daemon.test')
  setToken('tok')
  const asked = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (request: RequestInfo | URL) => {
      const { pathname } = new URL(request.toString())
      if (pathname !== '/api/maintenance/status') throw new Error(`unexpected fetch: ${pathname}`)
      return answer === null
        ? new Response(JSON.stringify({ code: 'internal', message: 'the disk is full' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        : new Response(JSON.stringify({ ...STATUS, ...answer }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
    })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  renderWithMemoryRouter(<FailingJobsCard />, { queryClient })
  await waitFor(() =>
    expect(queryClient.getQueryState(MAINTENANCE_STATUS_QUERY_KEY)?.fetchStatus).toBe('idle'),
  )
  return {
    asked,
    /** The page asks again. */
    async refresh(next: Partial<Status> | null) {
      answer = next
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: MAINTENANCE_STATUS_QUERY_KEY })
        // The query library tells the page in a timer of its own.
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    },
  }
}

export const renderJobs = async (...failingJobs: FailingEntry[]) =>
  await renderCard({ failingJobs })

/** Some builds put a narrow space before AM and PM. */
export const words = (element: Element | null | undefined): string =>
  (element?.textContent ?? '').replaceAll('\u202f', ' ')

export const theCard = () => screen.queryByTestId('failing-jobs-card')
/** What a screen reader is told. */
export const announced = () => words(screen.getByRole('status'))
/** The rows of the card. */
export const rows = () => [
  ...(theCard()?.querySelectorAll<HTMLElement>('.resource-list__item') ?? []),
]
/** The words of the rows. */
export const lines = () => rows().map(words)
