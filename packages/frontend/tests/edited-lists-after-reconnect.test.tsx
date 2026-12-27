// The dialogs that edit a whole list (who may use an agent, who is a member of a task or of a case) and a connection
// that was gone for a while. Two things can go wrong, and both have (found by the reviews of the change that made the
// last answer of `/me` count while the next one is on its way, actor-in-force.test.tsx, 2026-12-26):
//   - the list is read again under what the user has changed, and the change is gone;
//   - the list is not read again although nothing was changed, and the next save, which sends the whole list, takes back
//     what somebody else changed meanwhile.
// The rule is in src/lib/edited-list.ts. The dialogs are opened by the buttons of the real pages: on the task page one
// more button reads the members, and what it reads must not be what the dialog edits.

import type { ResourceAcl, UserPublic } from '@agent-workflow/shared'
import { QueryClientProvider } from '@tanstack/react-query'
import { RouterContextProvider } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { AclDialogButton } from '../src/components/AclPanel'
import { CaseMembersDialogButton } from '../src/components/digital-employees/CaseMembersDialogButton'
import { TaskMembersDialogButton } from '../src/components/tasks/TaskMembersPanel'
import { TaskReviewersLinkButton } from '../src/components/tasks/TaskReviewersLinkButton'
import { useAuthoritySync } from '../src/hooks/useAuthoritySync'
import { appQueryClient } from '../src/lib/query-client'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { accountWith } from './helpers/accountAnswer'
import { browserComesBackOnline } from './helpers/browserOnline'
import { createTestMemoryRouter } from './helpers/memoryRouter'
import { installMockWebSocket, type InstalledMockWebSocket } from './helpers/mockWebSocket'

const user = (id: string): UserPublic => ({
  id,
  username: id,
  displayName: `DN ${id}`,
  role: 'user',
  status: 'active',
})
const ALICE = user('alice')

/** What the server has. */
let people: string[]
let revision: number
let mayManage: boolean
let reachable: boolean
let reads: string[]
let sockets: InstalledMockWebSocket

const answer = () => ({
  ownerUserId: ALICE.id,
  owner: ALICE,
  canManage: mayManage,
  canEdit: true,
  canOperate: true,
})
const membersOf = (id: object) => ({
  ...id,
  ...answer(),
  members: people.map((person) => ({ user: user(person), role: 'collaborator' })),
})
const grants = (): ResourceAcl => ({
  resourceType: 'agent',
  resourceId: 'agent-1',
  ...answer(),
  aclRevision: revision,
  visibility: 'public',
  grants: people.map((person) => ({ user: user(person), level: 'read' })),
})

const PAGES = [
  {
    page: 'the agent page',
    Buttons: () => <AclDialogButton resourceBaseUrl="/api/agents/a1" invalidateKey={['agents']} />,
    opens: 'acl-dialog-button',
    path: '/api/agents/a1/acl',
    answer: grants,
    listed: 'acl-members-remove-',
    change: 'acl-visibility-private',
    save: 'acl-save',
    handOver: ['acl-transfer-owner', 'acl-transfer-confirm'],
  },
  {
    page: 'the task page',
    Buttons: () => (
      <>
        <TaskMembersDialogButton taskId="t1" />
        <TaskReviewersLinkButton taskId="t1" />
      </>
    ),
    opens: 'task-members-dialog-button',
    path: '/api/tasks/t1/members',
    answer: () => membersOf({ taskId: 't1' }),
    listed: 'members-users-remove-',
    change: 'member-role-observer-bob',
    save: 'members-save',
    handOver: ['members-transfer-owner', 'members-transfer-confirm'],
  },
  {
    page: 'the case page',
    Buttons: () => <CaseMembersDialogButton caseId="c1" />,
    opens: 'employee-case-members-dialog-button',
    path: '/api/employee-cases/c1/members',
    answer: () => membersOf({ caseId: 'c1' }),
    listed: 'members-users-remove-',
    change: 'member-role-observer-bob',
    save: 'members-save',
    handOver: ['members-transfer-owner', 'members-transfer-confirm'],
  },
] as const
type Page = (typeof PAGES)[number]

function Shell({ Buttons }: { Buttons: Page['Buttons'] }) {
  useAuthoritySync()
  return <Buttons />
}

const quiet = () => waitFor(() => expect(appQueryClient.isFetching()).toBe(0))
const button = (testId: string) => screen.queryByTestId(testId) as HTMLButtonElement | null
const isListed = (page: Page, person: string) =>
  screen.queryByTestId(`${page.listed}${person}`) !== null

function openPage(page: Page): void {
  const { router } = createTestMemoryRouter({ initialPath: '/' })
  render(
    <QueryClientProvider client={appQueryClient}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterContextProvider router={router as any}>
        <Shell Buttons={page.Buttons} />
      </RouterContextProvider>
    </QueryClientProvider>,
  )
}

/** The dialog is open, and what it shows was read a minute ago. */
async function openDialog(page: Page): Promise<void> {
  openPage(page)
  fireEvent.click(await screen.findByTestId(page.opens))
  await waitFor(() => expect(button(page.save)).not.toBeNull())
  await quiet()
  vi.setSystemTime(Date.now() + 60_000)
  reads = []
}

const authority = () =>
  sockets.instances.filter((socket) => socket.url.includes('/ws/authority')).at(-1)
/** The connection to the server breaks and is back a moment later; the page has asked for everything it asks for. */
async function serverComesBack(): Promise<void> {
  const before = authority()
  act(() => before?.emitClose(1006))
  await waitFor(() => expect(authority()).not.toBe(before), { timeout: 5_000 })
  await waitFor(() => expect(reads).toContain('/api/auth/me'))
  await quiet()
}
async function accountChanges(): Promise<void> {
  act(() => authority()?.emitMessage({ type: 'authority.changed', revision: 2 }))
  await waitFor(() => expect(reads).toContain('/api/auth/me'))
  await quiet()
}
async function browserIsBack(): Promise<void> {
  await browserComesBackOnline()
  await quiet()
}

const BACK = [
  ['the connection to the server is back', serverComesBack],
  ['the account has changed', accountChanges],
  ['the browser is back online', browserIsBack],
] as const
const cases = PAGES.flatMap((page) =>
  BACK.map(([what, happens]) => [page.page, what, page, happens] as const),
)

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  setBaseUrl('http://edited-lists.test')
  setToken('tok-edited-lists')
  appQueryClient.clear()
  people = ['bob']
  revision = 1
  mayManage = true
  reachable = true
  reads = []
  sockets = installMockWebSocket({ autoOpen: true })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const { pathname } = new URL(input.toString())
    if (pathname === '/api/auth/me') {
      reads.push(pathname)
      return json(accountWith(['agents:read', 'tasks:read']))
    }
    if (pathname === '/api/users/search') return json([user('carol')])
    const page = PAGES.find(({ path }) => path === pathname)
    if (page === undefined) throw new Error(`Unexpected request ${pathname}`)
    if (!reachable) throw new TypeError('Failed to fetch')
    if (init?.method !== 'PUT') {
      reads.push(pathname)
      // As long as it takes a page to show that the list is being read. Without that a change that is lost in that
      // moment would survive here.
      await new Promise((later) => setTimeout(later, 30))
      return json(page.answer())
    }
    // The whole list, as the server takes it.
    const sent = JSON.parse(String(init.body)) as { members?: Array<{ userId: string }> }
    if (sent.members !== undefined) people = sent.members.map(({ userId }) => userId)
    return json(page.answer())
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  appQueryClient.clear()
})

describe('a list that a dialog edits, after the connection was gone', () => {
  test.each(cases)('%s, %s: nothing was changed, so the list is read again', async (...given) => {
    const [, , page, happens] = given
    await openDialog(page)
    people = ['bob', 'carol']
    revision = 2
    await happens()
    await waitFor(() => expect(isListed(page, 'carol')).toBe(true))
    expect(button(page.save)?.disabled).toBe(true)
  })

  test.each(cases)('%s, %s: what the user has changed stays', async (...given) => {
    const [, , page, happens] = given
    await openDialog(page)
    fireEvent.click(screen.getByTestId(page.change))
    expect(button(page.save)?.disabled).toBe(false)
    await happens()
    expect(screen.getByTestId(page.change).getAttribute('aria-checked')).toBe('true')
    expect(button(page.save)?.disabled).toBe(false)
  })

  test.each(cases)('%s, %s: the choice of a new owner stays open', async (...given) => {
    const [, , page, happens] = given
    await openDialog(page)
    const [opens, confirm] = page.handOver
    fireEvent.click(screen.getByTestId(opens))
    await screen.findByTestId(confirm)
    await quiet()
    await happens()
    expect(button(confirm)).not.toBeNull()
  })

  test.each(PAGES.slice(1).map((page) => [page.page, page] as const))(
    '%s: a member who was added meanwhile is still one after the next save',
    async (_page, page) => {
      await openDialog(page)
      people = ['bob', 'carol']
      await serverComesBack()
      await waitFor(() => expect(isListed(page, 'carol')).toBe(true))
      fireEvent.click(screen.getByTestId(page.change))
      fireEvent.click(screen.getByTestId(page.save))
      await waitFor(() => expect(button(page.save)).toBeNull())
      expect(people).toEqual(['bob', 'carol'])
    },
  )

  test.each(cases.filter(([, what]) => what !== 'the account has changed'))(
    '%s, %s: a list that could not be read is read again',
    async (...given) => {
      const [, , page, happens] = given
      await openDialog(page)
      // As after a save that did not get through: the panel reads the list again, and cannot.
      reachable = false
      const list = appQueryClient
        .getQueryCache()
        .getAll()
        .filter(({ queryKey }) =>
          ['acl', 'task-members', 'employee-case-members'].includes(String(queryKey[0])),
        )
      expect(list).toHaveLength(1)
      await act(async () => list[0]!.fetch().catch(() => undefined))
      await waitFor(() => expect(button(page.save)).toBeNull())
      reachable = true
      await happens()
      await waitFor(() => expect(button(page.save)).not.toBeNull())
    },
  )
})

describe('the entry to the reviewers of a task does not read what the dialog edits, and still', () => {
  const page = PAGES[1]
  const entry = () => screen.queryByTestId('task-reviewers-link')

  test('appears when the user may manage the task after all', async () => {
    mayManage = false
    openPage(page)
    await waitFor(() => expect(reads).toContain(page.path))
    await quiet()
    expect(entry()).toBeNull()
    mayManage = true
    await serverComesBack()
    await waitFor(() => expect(entry()).not.toBeNull())
  })

  test('goes when the user has given the task away', async () => {
    await openDialog(page)
    expect(entry()).not.toBeNull()
    fireEvent.click(screen.getByTestId(page.change))
    mayManage = false
    fireEvent.click(screen.getByTestId(page.save))
    await waitFor(() => expect(entry()).toBeNull())
  })
})
