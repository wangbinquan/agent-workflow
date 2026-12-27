import { act } from '@testing-library/react'
import type { QueryClient } from '@tanstack/react-query'
import type { Permission } from '@agent-workflow/shared'
import { vi } from 'vitest'
import { meQueryOptions, type MeResponse } from '../../src/hooks/useActor'
import { getToken } from '../../src/stores/auth'

/** A complete, active account as `/api/auth/me` answers it. */
export function accountWith(permissions: readonly Permission[]): MeResponse {
  return {
    user: { id: 'u1', username: 'dev', displayName: 'Dev', role: 'user', status: 'active' },
    profile: {
      displayName: 'Dev',
      gitName: 'Dev',
      email: 'dev@example.test',
      gitCommitIdentity: { name: 'Dev', email: 'dev@example.test' },
    },
    source: 'session',
    permissions: [...permissions],
    linkedIdentities: [],
    pats: [],
  }
}

export interface AskedAgain {
  /** The answer arrives. */
  answer(account: unknown): Promise<void>
  /** The answer never arrives: the server refuses, or the connection breaks. */
  fail(): Promise<void>
}

/** TanStack Query tells its readers on a timer: before it has run, the page still shows the moment before. */
async function pageCatchesUp(): Promise<void> {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0)
  else await new Promise((later) => setTimeout(later, 0))
}

/**
 * The page asks who it is again and the answer is on its way, for as long as the test needs. The query is the one
 * the page reads, so what it shows meanwhile, and what it does afterwards, is what a user gets.
 */
export async function askAccountAgain(client: QueryClient): Promise<AskedAgain> {
  const { queryKey } = meQueryOptions(getToken())
  let settle!: (value: MeResponse) => void
  let reject!: (reason: Error) => void
  const onItsWay = new Promise<MeResponse>((resolvePromise, rejectPromise) => {
    settle = resolvePromise
    reject = rejectPromise
  })
  let asked!: Promise<unknown>
  await act(async () => {
    const query = client.getQueryCache().find<MeResponse>({ queryKey })
    if (query === undefined) throw new Error('nothing on this page has asked for the account yet')
    const options = query.options
    asked = query
      .fetch({ ...options, queryFn: () => onItsWay, retry: false })
      .catch(() => undefined)
    // Only this one question is held; the next one goes to the server of the test again.
    query.setOptions(options)
    await pageCatchesUp()
  })
  if (client.getQueryState(queryKey)?.fetchStatus !== 'fetching') {
    throw new Error('the account is not being asked for')
  }
  const finish = async (go: () => void) => {
    await act(async () => {
      go()
      await asked
      await pageCatchesUp()
    })
  }
  return {
    answer: (account) => finish(() => settle(account as MeResponse)),
    fail: () => finish(() => reject(new Error('the account could not be read'))),
  }
}
