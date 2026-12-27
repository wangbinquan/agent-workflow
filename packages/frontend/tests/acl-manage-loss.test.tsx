// ACL manage permission is an edit-session boundary, not just a render gate.
// These focused regressions keep the concurrently edited RFC-099 suite untouched
// while locking draft disposal, OCC re-baselining and stale mutation callbacks.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from 'vitest'
import type { ResourceAcl, UserPublic } from '@agent-workflow/shared'
import { api } from '../src/api/client'
import { AclPanel } from '../src/components/AclPanel'
import { meQueryOptions, type MeResponse } from '../src/hooks/useActor'
import i18n from '../src/i18n'
import { getAuthSessionRevision, setToken } from '../src/stores/auth'
import { accountWith, askAccountAgain } from './helpers/accountAnswer'
import { browserComesBackOnline } from './helpers/browserOnline'

const ACL_URL = '/api/agents/x/acl'
const aclQueryKey = () => ['acl', ACL_URL, getAuthSessionRevision()] as const
let mockedGet: MockInstance<typeof api.get>
let mockedPut: MockInstance<typeof api.put>

function user(id: string, username: string): UserPublic {
  return { id, username, displayName: `DN ${username}`, role: 'user', status: 'active' }
}

const ALICE = user('owner-1', 'alice')
const BOB = user('u2', 'bob')
const CAROL = user('u3', 'carol')
const DAVE = user('u4', 'dave')

function acl(overrides: Partial<ResourceAcl> = {}): ResourceAcl {
  return {
    resourceType: 'agent',
    resourceId: 'a1',
    ownerUserId: ALICE.id,
    owner: ALICE,
    visibility: 'public',
    grants: [{ user: BOB, level: 'read' as const }],
    canManage: true,
    canEdit: true,
    aclRevision: 3,
    ...overrides,
  }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function installReads(initial: ResourceAcl, searchUsers: UserPublic[] = []): void {
  mockedGet.mockImplementation((path: string) => {
    if (path === '/api/auth/me') {
      return Promise.resolve({
        user: user('me', 'me'),
        source: 'session',
        permissions: [],
        linkedIdentities: [],
        pats: [],
      }) as never
    }
    if (path === ACL_URL) return Promise.resolve(initial) as never
    if (path === '/api/users/search') return Promise.resolve(searchUsers) as never
    throw new Error(`Unexpected GET ${path}`)
  })
}

function renderPanel(props: { onSaved?: () => void } = {}): {
  queryClient: QueryClient
  rerenderPanel: (resourceBaseUrl: string) => void
} {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  const panel = (resourceBaseUrl: string) => (
    <QueryClientProvider client={queryClient}>
      <AclPanel
        resourceBaseUrl={resourceBaseUrl}
        invalidateKey={['agents']}
        onSaved={props.onSaved}
      />
    </QueryClientProvider>
  )
  const view = render(panel('/api/agents/x'))
  return {
    queryClient,
    rerenderPanel: (resourceBaseUrl) => view.rerender(panel(resourceBaseUrl)),
  }
}

function publishAcl(queryClient: QueryClient, next: ResourceAcl): void {
  act(() => queryClient.setQueryData(aclQueryKey(), next))
}

beforeEach(async () => {
  setToken('aws_s_acl-manage-loss')
  mockedGet = vi.spyOn(api, 'get').mockImplementation((() => undefined) as never)
  mockedPut = vi.spyOn(api, 'put').mockImplementation((() => undefined) as never)
  await i18n.changeLanguage('en-US')
})

afterEach(() => cleanup())

describe('AclPanel manage-session loss', () => {
  test('token A connected Save cannot use cached human token B ACL authority', async () => {
    installReads(acl())
    const { queryClient } = renderPanel()
    fireEvent.click(await screen.findByTestId('acl-visibility-private'))
    const staleSave = screen.getByTestId('acl-save') as HTMLButtonElement
    let invocations = 0
    staleSave.addEventListener('click', () => {
      invocations += 1
    })
    const actorB: MeResponse = {
      user: user('actor-b', 'actor-b'),
      profile: {
        displayName: 'actor-b',
        gitName: 'actor-b',
        email: 'actor-b@example.test',
        gitCommitIdentity: { name: 'actor-b', email: 'actor-b@example.test' },
      },
      source: 'session',
      permissions: [],
      linkedIdentities: [],
      pats: [],
    }
    act(() => {
      setToken('aws_s_acl-manage-b')
      queryClient.setQueryData(meQueryOptions('aws_s_acl-manage-b').queryKey, actorB)
      queryClient.setQueryData(aclQueryKey(), acl({ canManage: false }))
      fireEvent.click(staleSave)
    })
    expect(invocations).toBe(1)
    expect(mockedPut).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByTestId('acl-save')).toBeNull())
  })

  test('dirty visibility and members are discarded; restored access starts clean on the fresh OCC baseline', async () => {
    installReads(acl())
    mockedPut.mockResolvedValue(
      acl({
        visibility: 'private',
        grants: [{ user: CAROL, level: 'read' as const }],
        aclRevision: 8,
      }),
    )
    const { queryClient } = renderPanel()

    const initialSave = (await screen.findByTestId('acl-save')) as HTMLButtonElement
    expect(initialSave.disabled).toBe(true)
    fireEvent.click(screen.getByTestId('acl-visibility-private'))
    fireEvent.click(screen.getByTestId('acl-members-remove-bob'))
    expect(initialSave.disabled).toBe(false)
    expect(screen.getByTestId('acl-visibility-private').getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByTestId('acl-members-remove-bob')).toBeNull()

    const downgraded = acl({
      visibility: 'public',
      grants: [{ user: CAROL, level: 'read' as const }],
      canManage: false,
      aclRevision: 7,
    })
    publishAcl(queryClient, downgraded)
    await waitFor(() => expect(screen.queryByTestId('acl-save')).toBeNull())
    expect(screen.getByText('DN carol')).toBeTruthy()

    publishAcl(queryClient, { ...downgraded, canManage: true })
    const restoredSave = (await screen.findByTestId('acl-save')) as HTMLButtonElement
    expect(restoredSave.disabled).toBe(true)
    expect(screen.getByTestId('acl-visibility-public').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('acl-visibility-private').getAttribute('aria-checked')).toBe('false')
    expect(screen.getByTestId('acl-members-remove-carol')).toBeTruthy()
    expect(screen.queryByTestId('acl-members-remove-bob')).toBeNull()

    // Restoring permission alone never submits the ended draft.
    fireEvent.click(restoredSave)
    expect(mockedPut).not.toHaveBeenCalled()

    // A genuinely new edit uses the newly authoritative revision, preserving
    // the existing RFC-170 frozen-baseline contract rather than weakening it.
    fireEvent.click(screen.getByTestId('acl-visibility-private'))
    fireEvent.click(restoredSave)
    await waitFor(() => expect(mockedPut).toHaveBeenCalledTimes(1))
    expect(mockedPut).toHaveBeenCalledWith(ACL_URL, {
      visibility: 'private',
      grants: [{ userId: CAROL.id, level: 'read' }],
      expectedResourceId: 'a1',
      expectedAclRevision: 7,
    })
  })

  test('an open owner-transfer draft is cleared and cannot reopen after false→true', async () => {
    installReads(acl(), [DAVE])
    const { queryClient } = renderPanel()

    fireEvent.click(await screen.findByTestId('acl-transfer-owner'))
    const transferInput = await screen.findByTestId('acl-transfer-input')
    fireEvent.mouseDown(transferInput)
    fireEvent.click(await screen.findByTestId('acl-transfer-option-dave'))
    expect((screen.getByTestId('acl-transfer-confirm') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByTestId('acl-transfer-remove-dave')).toBeTruthy()

    const downgraded = acl({
      grants: [{ user: CAROL, level: 'read' as const }],
      canManage: false,
      aclRevision: 8,
    })
    publishAcl(queryClient, downgraded)
    await waitFor(() => expect(screen.queryByTestId('acl-transfer-dialog')).toBeNull())

    publishAcl(queryClient, { ...downgraded, canManage: true })
    fireEvent.click(await screen.findByTestId('acl-transfer-owner'))
    const confirm = (await screen.findByTestId('acl-transfer-confirm')) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    expect(screen.queryByTestId('acl-transfer-remove-dave')).toBeNull()
    expect(mockedPut).not.toHaveBeenCalled()
  })

  test('a save already in flight cannot overwrite the downgrade or close a restored clean session', async () => {
    installReads(acl())
    const staleSave = deferred<ResourceAcl>()
    mockedPut.mockReturnValueOnce(staleSave.promise as never).mockResolvedValueOnce(
      acl({
        visibility: 'private',
        grants: [{ user: CAROL, level: 'read' as const }],
        aclRevision: 10,
      }),
    )
    const onSaved = vi.fn()
    const { queryClient } = renderPanel({ onSaved })

    fireEvent.click(await screen.findByTestId('acl-visibility-private'))
    fireEvent.click(screen.getByTestId('acl-save'))
    await waitFor(() => expect(mockedPut).toHaveBeenCalledTimes(1))

    const authoritative = acl({
      visibility: 'public',
      grants: [{ user: CAROL, level: 'read' as const }],
      canManage: false,
      aclRevision: 9,
    })
    publishAcl(queryClient, authoritative)
    await waitFor(() => expect(screen.queryByTestId('acl-save')).toBeNull())
    publishAcl(queryClient, { ...authoritative, canManage: true })
    const restoredSave = (await screen.findByTestId('acl-save')) as HTMLButtonElement
    expect(restoredSave.disabled).toBe(true)

    await act(async () => {
      staleSave.resolve(
        acl({
          visibility: 'private',
          grants: [{ user: BOB, level: 'read' as const }],
          canManage: true,
          aclRevision: 4,
        }),
      )
      await staleSave.promise
    })

    expect(onSaved).not.toHaveBeenCalled()
    expect(queryClient.getQueryData<ResourceAcl>(aclQueryKey())).toEqual({
      ...authoritative,
      canManage: true,
    })
    expect(screen.getByTestId('acl-visibility-public').getAttribute('aria-checked')).toBe('true')
    expect(restoredSave.disabled).toBe(true)
    expect(mockedPut).toHaveBeenCalledTimes(1)

    // The old promise does not poison or block the new permission generation.
    fireEvent.click(screen.getByTestId('acl-visibility-private'))
    fireEvent.click(restoredSave)
    await waitFor(() => expect(mockedPut).toHaveBeenCalledTimes(2))
    expect(mockedPut.mock.calls[1]).toEqual([
      ACL_URL,
      {
        visibility: 'private',
        grants: [{ userId: CAROL.id, level: 'read' }],
        expectedResourceId: 'a1',
        expectedAclRevision: 9,
      },
    ])
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
  })

  test('a synchronous cache downgrade blocks the already-rendered Save handler before React commits', async () => {
    installReads(acl())
    const { queryClient } = renderPanel()
    fireEvent.click(await screen.findByTestId('acl-visibility-private'))
    const staleSave = screen.getByTestId('acl-save') as HTMLButtonElement
    expect(staleSave.disabled).toBe(false)

    // Do not await a render boundary: the captured control is still live and
    // its React handler really runs. The mutation fence must read query state
    // now, rather than the previous render's boolean ref.
    queryClient.setQueryData(aclQueryKey(), acl({ canManage: false, aclRevision: 4 }))
    fireEvent.click(staleSave)
    expect(mockedPut).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByTestId('acl-save')).toBeNull())
  })

  test('a cached successful ACL that later refetches with error fails closed', async () => {
    installReads(acl())
    const { queryClient } = renderPanel()
    expect(await screen.findByTestId('acl-save')).toBeTruthy()

    mockedGet.mockImplementation((path: string) => {
      if (path === ACL_URL) return Promise.reject(new Error('acl refresh failed')) as never
      if (path === '/api/auth/me') {
        return Promise.resolve({
          user: user('me', 'me'),
          source: 'session',
          permissions: [],
          linkedIdentities: [],
          pats: [],
        }) as never
      }
      if (path === '/api/users/search') return Promise.resolve([]) as never
      throw new Error(`Unexpected GET ${path}`)
    })
    await queryClient.refetchQueries({ queryKey: aclQueryKey() })

    // React Query intentionally retains the previous successful payload on a
    // background error; capability code must also consult query state.
    expect(queryClient.getQueryData<ResourceAcl>(aclQueryKey())?.canManage).toBe(true)
    await waitFor(() => expect(screen.queryByTestId('acl-save')).toBeNull())
    expect(mockedPut).not.toHaveBeenCalled()
  })

  test('an ACL refetch in progress ends the draft and a connected stale Save handler sends zero PUT', async () => {
    installReads(acl())
    const { queryClient } = renderPanel()
    fireEvent.click(await screen.findByTestId('acl-visibility-private'))
    const staleSave = screen.getByTestId('acl-save') as HTMLButtonElement
    expect(staleSave.disabled).toBe(false)

    const refresh = deferred<ResourceAcl>()
    mockedGet.mockImplementation((path: string) => {
      if (path === ACL_URL) return refresh.promise as never
      if (path === '/api/auth/me') {
        return Promise.resolve({
          user: user('me', 'me'),
          source: 'session',
          permissions: [],
          linkedIdentities: [],
          pats: [],
        }) as never
      }
      if (path === '/api/users/search') return Promise.resolve([]) as never
      throw new Error(`Unexpected GET ${path}`)
    })
    let handlerInvocations = 0
    staleSave.addEventListener('click', () => {
      handlerInvocations += 1
    })
    let refetch!: Promise<void>
    act(() => {
      refetch = queryClient.refetchQueries({ queryKey: aclQueryKey() })
      // Still connected in this act: the final request boundary, rather than
      // eventual DOM removal, is what must deny the old React handler.
      fireEvent.click(staleSave)
    })
    expect(handlerInvocations).toBe(1)
    expect(mockedPut).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByTestId('acl-save')).toBeNull())

    await act(async () => {
      refresh.resolve(acl())
      await refetch
    })
    const restoredSave = (await screen.findByTestId('acl-save')) as HTMLButtonElement
    expect(restoredSave.disabled).toBe(true)
    expect(mockedPut).not.toHaveBeenCalled()
  })

  test('asking for the account again keeps the draft; Save waits for the answer and then writes once', async () => {
    installReads(acl())
    mockedPut.mockResolvedValue(acl({ visibility: 'private', aclRevision: 4 }))
    const saved = vi.fn()
    const { queryClient } = renderPanel({ onSaved: saved })
    fireEvent.click(await screen.findByTestId('acl-visibility-private'))

    const asked = await askAccountAgain(queryClient)
    const save = screen.getByTestId('acl-save') as HTMLButtonElement
    expect(save.disabled).toBe(false)
    expect(screen.getByTestId('acl-visibility-private').getAttribute('aria-checked')).toBe('true')
    fireEvent.click(save)
    await act(async () => new Promise((later) => setTimeout(later, 20)))
    expect(mockedPut).not.toHaveBeenCalled()

    await asked.answer(accountWith([]))
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1))
    expect(mockedPut).toHaveBeenCalledTimes(1)
  })

  test('Save pressed before the account turns out to be unreadable writes nothing', async () => {
    installReads(acl())
    const { queryClient } = renderPanel()
    fireEvent.click(await screen.findByTestId('acl-visibility-private'))
    const asked = await askAccountAgain(queryClient)
    fireEvent.click(screen.getByTestId('acl-save'))
    await asked.fail()
    await waitFor(() => expect(screen.queryByTestId('acl-save')).toBeNull())
    expect(mockedPut).not.toHaveBeenCalled()
  })

  test('the browser coming back online takes no new snapshot, so the draft stays', async () => {
    installReads(acl())
    const { queryClient } = renderPanel()
    fireEvent.click(await screen.findByTestId('acl-visibility-private'))
    const reads = () => mockedGet.mock.calls.filter(([path]) => path === ACL_URL).length
    const before = reads()
    // The snapshot is older than a few seconds, as it is for anybody who is typing.
    await act(async () =>
      queryClient.invalidateQueries({ queryKey: aclQueryKey(), refetchType: 'none' }),
    )

    await browserComesBackOnline()
    expect(reads()).toBe(before)
    expect(screen.getByTestId('acl-visibility-private').getAttribute('aria-checked')).toBe('true')
    expect((screen.getByTestId('acl-save') as HTMLButtonElement).disabled).toBe(false)
  })

  test('a panel that never got its first snapshot asks for it when the browser is back online', async () => {
    installReads(acl())
    const answer = mockedGet.getMockImplementation()!
    let refused = false
    mockedGet.mockImplementation(((path: string) => {
      if (path !== ACL_URL || refused) return answer(path)
      refused = true
      return Promise.reject(new Error('no connection'))
    }) as never)
    const { queryClient } = renderPanel()
    await waitFor(() => expect(queryClient.getQueryState(aclQueryKey())?.status).toBe('error'))

    await browserComesBackOnline()
    expect(await screen.findByTestId('acl-visibility-private')).toBeTruthy()
  })

  test('switching to a cached resource ends the old dirty session and re-baselines OCC', async () => {
    installReads(acl())
    mockedPut.mockResolvedValue(
      acl({
        resourceId: 'a2',
        grants: [{ user: CAROL, level: 'read' as const }],
        visibility: 'private',
        aclRevision: 13,
      }),
    )
    const { queryClient, rerenderPanel } = renderPanel()
    fireEvent.click(await screen.findByTestId('acl-visibility-private'))
    expect((screen.getByTestId('acl-save') as HTMLButtonElement).disabled).toBe(false)

    const siblingUrl = '/api/agents/y/acl'
    queryClient.setQueryData(
      ['acl', siblingUrl, getAuthSessionRevision()],
      acl({
        resourceId: 'a2',
        grants: [{ user: CAROL, level: 'read' as const }],
        visibility: 'public',
        aclRevision: 12,
      }),
    )
    rerenderPanel('/api/agents/y')

    const cleanSave = await screen.findByTestId('acl-save')
    expect((cleanSave as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('acl-visibility-public').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('acl-members-remove-carol')).toBeTruthy()

    fireEvent.click(screen.getByTestId('acl-visibility-private'))
    fireEvent.click(cleanSave)
    await waitFor(() => expect(mockedPut).toHaveBeenCalledTimes(1))
    expect(mockedPut).toHaveBeenCalledWith(siblingUrl, {
      visibility: 'private',
      grants: [{ userId: CAROL.id, level: 'read' }],
      expectedResourceId: 'a2',
      expectedAclRevision: 12,
    })
  })

  test('A → missing/error B → cached A cannot resurrect the old draft', async () => {
    installReads(acl())
    const { rerenderPanel } = renderPanel()
    fireEvent.click(await screen.findByTestId('acl-visibility-private'))
    expect((screen.getByTestId('acl-save') as HTMLButtonElement).disabled).toBe(false)

    rerenderPanel('/api/agents/missing')
    await waitFor(() => expect(screen.queryByTestId('acl-save')).toBeNull())
    rerenderPanel('/api/agents/x')
    const restored = (await screen.findByTestId('acl-save')) as HTMLButtonElement
    expect(restored.disabled).toBe(true)
    expect(screen.getByTestId('acl-visibility-public').getAttribute('aria-checked')).toBe('true')
    fireEvent.click(restored)
    expect(mockedPut).not.toHaveBeenCalled()
  })
})
