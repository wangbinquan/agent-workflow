// Asking for the account again is not losing it. `/api/auth/me` is asked again all the time — its answer is older
// than 30 s and something new on the page reads it, or `/ws/authority` reconnected — and the answer takes tens to
// hundreds of milliseconds. Pages used to read that moment as "no permission": an open dialog closed, a detail form
// turned read-only and dropped the letters typed in it, and nobody was told (found by the e2e nightlies: RES-43 in
// rfc319-skills-management.spec.ts, WebKit run 51833116559).
//
// The rule since then, in one place (`actorInForce`): the last answer counts until the next one is there. A failed
// answer still counts as none. A request waits for the answer that is on its way and is then checked against it.
// That every page keeps to it: actor-in-force-source-guard.test.ts.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest'
import {
  actorInForce,
  authoritySettled,
  currentActorAtRequest,
  hasPermissionAtRequest,
  meQueryOptions,
  useActorInForce,
  useLastResolvedPermissions,
  usePermission,
  type ActorAnswer,
  type MeResponse,
} from '../src/hooks/useActor'
import { clearToken, setBaseUrl, setToken } from '../src/stores/auth'
import { accountWith, askAccountAgain } from './helpers/accountAnswer'

const TOKEN = 'tok-actor-in-force'
const key = (token = TOKEN) => meQueryOptions(token).queryKey

function clientWith(account: unknown): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  client.setQueryData(key(), account as MeResponse)
  return client
}

function Probe() {
  const all = useLastResolvedPermissions()
  return (
    <>
      <output data-testid="account">{useActorInForce()?.user.id ?? 'none'}</output>
      <output data-testid="one">{usePermission('repos:create') ? 'yes' : 'no'}</output>
      <output data-testid="all">
        {all.resolved ? [...all.permissions].join(',') || 'nothing' : 'unknown'}
      </output>
    </>
  )
}

function renderProbe(client: QueryClient): void {
  render(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>,
  )
}

const shown = () => ['account', 'one', 'all'].map((id) => screen.getByTestId(id).textContent)

beforeEach(() => {
  setBaseUrl('http://actor-in-force.test')
  setToken(TOKEN)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('the account a page works with', () => {
  test('a page is told whether `/me` has answered and what, never that it is being asked again', () => {
    // The compiler keeps this one: with another member on the list, `typecheck` fails here.
    expectTypeOf<keyof ActorAnswer>().toEqualTypeOf<
      'status' | 'data' | 'error' | 'isPending' | 'isLoading' | 'refetch'
    >()
  })

  test('stays while it is asked for again, and follows the answer', async () => {
    const client = clientWith(accountWith(['repos:create']))
    renderProbe(client)
    expect(shown()).toEqual(['u1', 'yes', 'repos:create'])

    const asked = await askAccountAgain(client)
    expect(shown()).toEqual(['u1', 'yes', 'repos:create'])
    expect(hasPermissionAtRequest(client, 'repos:create')).toBe(true)

    await asked.answer(accountWith([]))
    await waitFor(() => expect(shown()).toEqual(['u1', 'no', 'nothing']))
    expect(hasPermissionAtRequest(client, 'repos:create')).toBe(false)
  })

  test('is gone when the answer cannot be had, although the cache keeps the old one', async () => {
    const client = clientWith(accountWith(['repos:create']))
    renderProbe(client)
    await (await askAccountAgain(client)).fail()

    await waitFor(() => expect(shown()).toEqual(['none', 'no', 'unknown']))
    expect(client.getQueryData(key())).toEqual(accountWith(['repos:create']))
    expect(currentActorAtRequest(client)).toBeUndefined()
  })

  test('is nobody before the first answer', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderProbe(client)
    expect(shown()).toEqual(['none', 'no', 'unknown'])
    expect(currentActorAtRequest(client)).toBeUndefined()
    expect(hasPermissionAtRequest(client, 'repos:create')).toBe(false)
  })

  test('is never the account of another token', () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}))
    const client = clientWith(accountWith(['repos:create']))
    renderProbe(client)
    act(() => setToken('tok-somebody-else'))
    expect(shown()).toEqual(['none', 'no', 'unknown'])
    expect(currentActorAtRequest(client)).toBeUndefined()
  })

  test.each([
    ['no account', null],
    ['a payload without a user', { permissions: ['repos:create'] }],
    [
      'an account that is not active',
      {
        ...accountWith(['repos:create']),
        user: { ...accountWith([]).user, status: 'disabled' },
      },
    ],
    ['permissions that are no list', { ...accountWith([]), permissions: 'repos:create' }],
  ])('is not %s', (_what, data) => {
    expect(actorInForce({ status: 'success', data: data as MeResponse })).toBeUndefined()
    expect(currentActorAtRequest(clientWith(data))).toBeUndefined()
  })
})

describe('before a request goes out', () => {
  test('nothing is waited for when no answer is on its way', async () => {
    await authoritySettled(clientWith(accountWith([])))
    await authoritySettled(new QueryClient())
  })

  test.each([
    ['kept', accountWith(['repos:create']), true],
    ['taken away', accountWith([]), false],
  ])('the check waits for the answer, here a permission %s', async (_what, next, allowed) => {
    const client = clientWith(accountWith(['repos:create']))
    const asked = await askAccountAgain(client)
    const checked = vi.fn()
    const request = authoritySettled(client).then(() =>
      checked(hasPermissionAtRequest(client, 'repos:create')),
    )
    // Other queries come and go meanwhile; they are not the answer.
    client.setQueryData(['something', 'else'], 1)
    await new Promise((later) => setTimeout(later, 20))
    expect(checked).not.toHaveBeenCalled()

    await asked.answer(next)
    await request
    expect(checked).toHaveBeenCalledExactlyOnceWith(allowed)
    // Nobody else reads this cache: what still listens now would be the wait itself, for as long as the page lives.
    expect(client.getQueryCache().hasListeners()).toBe(false)
  })

  test('an answer that cannot be had refuses the request', async () => {
    const client = clientWith(accountWith(['repos:create']))
    const asked = await askAccountAgain(client)
    const request = authoritySettled(client)
    await asked.fail()
    await request
    expect(hasPermissionAtRequest(client, 'repos:create')).toBe(false)
  })

  test('signing out while the answer is on its way ends the wait', async () => {
    const client = clientWith(accountWith(['repos:create']))
    await askAccountAgain(client)
    const request = authoritySettled(client)
    clearToken()
    client.clear()
    await request
    expect(currentActorAtRequest(client)).toBeUndefined()
  })
})
