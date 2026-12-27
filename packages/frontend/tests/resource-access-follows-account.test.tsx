// What the account may do with the resource on the screen (`useResourceAccess`, GET {resource}/acl) follows the
// account and the grants while the page stays open. It used to be read again by accident: every time the account was
// asked for, the question was switched off and on again. Since the last answer of `/me` counts while the next one is
// on its way (actor-in-force.test.tsx) nothing switches it any more, so it is asked for on purpose
// (`reconcileAuthority`). Without that, whoever was made a reader kept "Save", and whoever was made an editor stayed
// read-only until the page was opened again (found by the review of that change, 2026-12-26).

import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ACTOR_QUERY_KEY } from '../src/hooks/useActor'
import { useAuthoritySync } from '../src/hooks/useAuthoritySync'
import { useResourceAccess } from '../src/hooks/useResourceAccess'
import { useWebSocket } from '../src/hooks/useWebSocket'
import { appQueryClient } from '../src/lib/query-client'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { accountWith } from './helpers/accountAnswer'
import { installMockWebSocket, type InstalledMockWebSocket } from './helpers/mockWebSocket'

const RESOURCE = '/api/agents/a1'

let sockets: InstalledMockWebSocket
let mayEdit: boolean
/** While set, the answers of `/acl` stay on their way. */
let held: Promise<void> | undefined
/** While set, `/acl` cannot be answered. */
let broken: boolean

const nothing = () => {}
function Page() {
  useAuthoritySync()
  useWebSocket({ path: '/ws/tasks', onMessage: nothing })
  const access = useResourceAccess(RESOURCE)
  return (
    <output data-testid="access">
      {access.isResolved ? (access.canEdit ? 'edits' : 'reads') : 'unknown'}
    </output>
  )
}

const shown = () => screen.getByTestId('access').textContent
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

/** The open connection of the page to this path. */
const socketOf = (path: string) =>
  sockets.instances.filter((socket) => socket.url.includes(path)).at(-1)

/** How a page hears that something may have changed. */
const NEWS: ReadonlyArray<readonly [string, () => void]> = [
  [
    'the account changed',
    () => socketOf('/ws/authority')?.emitMessage({ type: 'authority.changed', revision: 9 }),
  ],
  [
    'the grants changed',
    () => socketOf('/ws/authority')?.emitMessage({ type: 'resource-acl.changed' }),
  ],
  ['the connection was gone for a while', () => socketOf('/ws/authority')?.emitClose(1006)],
  // Any connection: the one for the account stays, so its reconnect does not make up for it.
  ['the server took a connection away', () => socketOf('/ws/tasks')?.emitClose(4403)],
]

async function openPage(edits: boolean): Promise<void> {
  mayEdit = edits
  render(
    <QueryClientProvider client={appQueryClient}>
      <Page />
    </QueryClientProvider>,
  )
  await waitFor(() => expect(shown()).toBe(edits ? 'edits' : 'reads'))
  // The first connection asks too; what is under test is what comes after it.
  await waitFor(() => expect(appQueryClient.isFetching()).toBe(0))
}

beforeEach(() => {
  setBaseUrl('http://resource-access.test')
  setToken('tok-resource-access')
  appQueryClient.clear()
  held = undefined
  broken = false
  sockets = installMockWebSocket({ autoOpen: true })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const { pathname } = new URL(input.toString())
    if (pathname === '/api/auth/me') return json(accountWith(['agents:read', 'agents:update']))
    if (pathname !== `${RESOURCE}/acl`) throw new Error(`Unexpected request ${pathname}`)
    if (broken) return new Response('{}', { status: 500 })
    const answer = { canEdit: mayEdit, canManage: false }
    await held
    return json(answer)
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  appQueryClient.clear()
})

describe('an open page follows what the account may do with its resource', () => {
  const both = NEWS.flatMap(
    ([what, happens]) =>
      [
        [what, 'taken away', true, happens],
        [what, 'given', false, happens],
      ] as const,
  )
  test.each(both)('%s: the right to edit is %s', async (_what, _how, before, happens) => {
    await openPage(before)
    mayEdit = !before
    act(happens)
    await waitFor(() => expect(shown()).toBe(before ? 'reads' : 'edits'), { timeout: 5_000 })
  })

  test('until the next answer is there, the last one counts', async () => {
    await openPage(false)
    mayEdit = true
    let arrive!: () => void
    held = new Promise((resolve) => {
      arrive = resolve
    })
    act(NEWS[0]![1])
    await waitFor(() =>
      expect(appQueryClient.isFetching({ queryKey: ['resource-access'] })).toBe(1),
    )
    // Not `unknown` either: a page that does not know yet lets the user type (useResourceAccess.ts).
    expect(shown()).toBe('reads')
    await act(async () => arrive())
    await waitFor(() => expect(shown()).toBe('edits'))
  })

  test('when the next answer cannot be had, the last one still counts', async () => {
    await openPage(false)
    broken = true
    act(NEWS[0]![1])
    // `unknown` would offer a reader everything that an editor may do.
    await waitFor(() =>
      expect(
        appQueryClient.getQueryCache().find({ queryKey: ['resource-access'], exact: false })?.state
          .status,
      ).toBe('error'),
    )
    expect(shown()).toBe('reads')
  })

  test.each(NEWS)(
    '%s: the lists that carry it per item are asked for too',
    async (what, happens) => {
      await openPage(true)
      const answers = [
        ['resource-access'],
        ['task-members-page'],
        ['employee-case-members-page'],
        ['digital-employee-tools'],
        ['digital-employee-job-templates'],
        ['digital-employees'],
      ]
      const accountAsked = what !== 'the grants changed'
      const invalidate = vi.spyOn(appQueryClient, 'invalidateQueries')
      act(happens)
      const asked = () => invalidate.mock.calls.map(([filters]) => filters?.queryKey)
      await waitFor(() => expect(asked()).toEqual(expect.arrayContaining(answers)), {
        timeout: 5_000,
      })
      expect(asked().some((key) => key === ACTOR_QUERY_KEY)).toBe(accountAsked)
    },
  )
})
