// RFC-041 PR4, RFC-746 B — the comparison of a candidate with the memory that its distillation named.
//
// The dialog used to take the text of the candidate as it was at the click, showed neither state nor owner of either
// side, greyed its button without a reason, and left a refusal by the server to the page behind it. Every case is one
// of these: what it shows is what is stored now, and what cannot be done is said in words.
//
// RFC-746 changed what the dialog is given (the candidate as the queue has it, no callbacks), so the three older cases
// (both sides are shown, replacing, rejecting) now look at what reaches the server instead of at a callback.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { Memory } from '@agent-workflow/shared'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { MemoryConflictCompareDialog } from '../src/components/memory/MemoryConflictCompareDialog'
import i18n from '../src/i18n'
import { memoryRow, serveMemories } from './helpers/memoryServer'

const EXISTING = memoryRow({
  id: 'mem_existing',
  scopeType: 'agent',
  scopeId: 'agent-1',
  title: 'Existing title',
  bodyMd: 'The text of today',
  version: 3,
})
const CANDIDATE = memoryRow({
  id: 'mem_candidate',
  scopeType: 'agent',
  scopeId: 'agent-1',
  title: 'Candidate title',
  bodyMd: 'The new text',
  status: 'candidate',
  distillAction: 'update_of',
  referenceMemoryId: 'mem_existing',
  approvedByUserId: null,
  approvedAt: null,
})

beforeEach(async () => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
  await i18n.changeLanguage('en-US')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function openDialog(candidate: Memory | null = CANDIDATE, alreadyRead?: Memory) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (alreadyRead !== undefined) {
    client.setQueryData(['memories', 'detail', alreadyRead.id], { memory: alreadyRead })
  }
  const onClose = vi.fn()
  const page = (current: Memory | null) => (
    <QueryClientProvider client={client}>
      <MemoryConflictCompareDialog
        candidate={current}
        referenceMemoryId="mem_existing"
        onClose={onClose}
      />
    </QueryClientProvider>
  )
  const view = render(page(candidate))
  return {
    onClose,
    /** The queue has been read again, and this is what it holds now. */
    queueNowHas: (current: Memory | null) => view.rerender(page(current)),
  }
}

const existingSide = () => within(screen.getByTestId('memory-compare-existing'))
const candidateSide = () => within(screen.getByTestId('memory-compare-candidate'))
const replaceButton = () =>
  screen.getByTestId<HTMLButtonElement>('memory-compare-approve-supersede')
const rejectButton = () => screen.getByTestId<HTMLButtonElement>('memory-compare-reject')

/** The sentence stands there in English, and in Chinese once the page is switched to it. */
async function expectSentence(place: () => HTMLElement, english: string, chinese: string) {
  expect(within(place()).getByText(english)).toBeTruthy()
  await act(async () => {
    await i18n.changeLanguage('zh-CN')
  })
  expect(within(place()).getByText(chinese)).toBeTruthy()
  await act(async () => {
    await i18n.changeLanguage('en-US')
  })
}

describe('a memory in use, in the scope of the candidate', () => {
  test('both stand side by side with whose they are, their state and their version', async () => {
    const server = serveMemories([EXISTING, CANDIDATE])
    server.agents = [{ id: 'agent-1', name: 'auditor', ownerUserId: null }]
    openDialog()

    expect(await existingSide().findByText('Existing title')).toBeTruthy()
    for (const text of ['The text of today', 'Approved', 'v3', 'Agent']) {
      expect(existingSide().getByText(text), text).toBeTruthy()
    }
    expect(await existingSide().findByText('auditor')).toBeTruthy()
    for (const text of ['Candidate title', 'The new text', 'Candidate', 'v1', 'Agent', 'auditor']) {
      expect(candidateSide().getAllByText(text).length, text).toBeGreaterThan(0)
    }
    expect(screen.queryByTestId('memory-compare-obstacle')).toBeNull()
  })

  test('its text is that of now, not the one that this page has read before', async () => {
    serveMemories([EXISTING, CANDIDATE])
    openDialog(CANDIDATE, { ...EXISTING, bodyMd: 'The text of yesterday', version: 2 })

    expect(await existingSide().findByText('The text of today')).toBeTruthy()
    expect(existingSide().queryByText('The text of yesterday')).toBeNull()
  })

  test('approving puts the candidate in its place and closes the dialog', async () => {
    const server = serveMemories([EXISTING, CANDIDATE])
    const { onClose } = openDialog()

    await waitFor(() => expect(replaceButton().disabled).toBe(false))
    fireEvent.click(replaceButton())

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(server.decisions).toEqual([
      {
        id: 'mem_candidate',
        body: { action: 'approve_and_supersede', supersedeIds: ['mem_existing'] },
      },
    ])
  })
})

test('long texts can be scrolled with the keyboard: the body of the dialog takes the focus', async () => {
  serveMemories([EXISTING, CANDIDATE])
  openDialog()

  const text = await existingSide().findByText('The text of today')
  expect(text.closest('.dialog__body')?.getAttribute('tabindex')).toBe('0')
})

describe('what stands in the way of replacing the existing memory is said, and rejecting stays possible', () => {
  test.each([
    {
      name: 'it is in use in another scope',
      existing: { scopeType: 'global', scopeId: null },
      english:
        'The two memories are in different scopes. Move the candidate first (Edit), or approve it as a separate memory.',
      chinese: '两条记忆的作用域不同。先在“编辑”里移动候选，或把它单独批准。',
    },
    {
      name: 'it belongs to another agent',
      existing: { scopeId: 'agent-2' },
      english:
        'The two memories are in different scopes. Move the candidate first (Edit), or approve it as a separate memory.',
      chinese: '两条记忆的作用域不同。先在“编辑”里移动候选，或把它单独批准。',
    },
    {
      name: 'it is archived',
      existing: { status: 'archived' },
      english: 'The existing memory is archived and no longer used.',
      chinese: '已有的这条记忆已归档，不再使用。',
    },
    {
      name: 'it was replaced, and its replacement has been deleted',
      existing: { status: 'superseded', supersededById: null },
      english: 'The existing memory has been replaced meanwhile.',
      chinese: '已有的这条记忆已经被取代。',
    },
    {
      name: 'it was merged into a skill',
      existing: {
        status: 'fused',
        fusedIntoSkill: 'code-review',
        fusedIntoSkillId: 'skill-1',
        fusedIntoSkillVersion: 4,
        fusedAt: 3_000,
        fusedByUserId: 'u1',
      },
      english: 'The existing memory has been merged into a skill.',
      chinese: '已有的这条记忆已并入技能。',
    },
  ] satisfies Array<{ name: string; existing: Partial<Memory>; english: string; chinese: string }>)(
    '$name',
    async ({ existing, english, chinese }) => {
      const server = serveMemories([{ ...EXISTING, ...existing }, CANDIDATE])
      const { onClose } = openDialog()

      const obstacle = await screen.findByTestId('memory-compare-obstacle')
      await expectSentence(() => obstacle, english, chinese)
      expect(existingSide().getByText('The text of today')).toBeTruthy()
      expect(candidateSide().getByText('The new text')).toBeTruthy()
      expect(replaceButton().disabled).toBe(true)
      expect(screen.queryByTestId('memory-compare-with-replacement')).toBeNull()

      fireEvent.click(rejectButton())
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
      expect(server.decisions).toEqual([{ id: 'mem_candidate', body: { action: 'reject' } }])
    },
  )

  test('it has been deleted: the candidate can still be read', async () => {
    const server = serveMemories([CANDIDATE])
    const { onClose } = openDialog()

    await existingSide().findByText('The existing memory no longer exists.')
    await expectSentence(
      () => screen.getByTestId('memory-compare-existing'),
      'The existing memory no longer exists.',
      '已有的这条记忆已经不在了。',
    )
    expect(candidateSide().getByText('The new text')).toBeTruthy()
    expect(replaceButton().disabled).toBe(true)

    fireEvent.click(rejectButton())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(server.decisions).toEqual([{ id: 'mem_candidate', body: { action: 'reject' } }])
  })

  test('it cannot be read for another reason: the error is shown, and reading it can be tried again', async () => {
    const server = serveMemories([EXISTING, CANDIDATE])
    server.unreadable.add('mem_existing')
    openDialog()

    const error = await existingSide().findByRole('alert')
    expect(existingSide().queryByText('The existing memory no longer exists.')).toBeNull()
    expect(replaceButton().disabled).toBe(true)
    expect(rejectButton().disabled).toBe(false)

    server.unreadable.clear()
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }))
    expect(await existingSide().findByText('The text of today')).toBeTruthy()
    expect(replaceButton().disabled).toBe(false)
  })

  test('it can no longer be read although it was read before: the older text does not count', async () => {
    const server = serveMemories([EXISTING, CANDIDATE])
    server.unreadable.add('mem_existing')
    openDialog(CANDIDATE, EXISTING)

    expect(await existingSide().findByRole('alert')).toBeTruthy()
    expect(existingSide().queryByText('The text of today')).toBeNull()
    expect(replaceButton().disabled).toBe(true)
  })
})

describe('a memory that another one has replaced', () => {
  const REPLACED = { ...EXISTING, status: 'superseded', supersededById: 'mem_newer' } as const
  const NEWER = memoryRow({
    ...EXISTING,
    id: 'mem_newer',
    title: 'Newer title',
    bodyMd: 'The text that took its place',
    supersedesId: 'mem_existing',
    version: 4,
  })

  test('the comparison can go on with the replacement, which can then be replaced', async () => {
    const server = serveMemories([REPLACED, NEWER, CANDIDATE])
    openDialog()

    const next = await screen.findByTestId<HTMLButtonElement>('memory-compare-with-replacement')
    expect(next.textContent).toBe('Compare with its replacement')
    expect(replaceButton().disabled).toBe(true)
    fireEvent.click(next)

    expect(await existingSide().findByText('The text that took its place')).toBeTruthy()
    expect(screen.queryByTestId('memory-compare-obstacle')).toBeNull()
    expect(replaceButton().disabled).toBe(false)
    fireEvent.click(replaceButton())
    await waitFor(() =>
      expect(server.decisions).toEqual([
        {
          id: 'mem_candidate',
          body: { action: 'approve_and_supersede', supersedeIds: ['mem_newer'] },
        },
      ]),
    )
  })

  test('a refusal does not stay above the comparison with the replacement', async () => {
    const server = serveMemories([EXISTING, NEWER, CANDIDATE])
    openDialog()
    await waitFor(() => expect(replaceButton().disabled).toBe(false))
    server.memories.set('mem_existing', REPLACED)
    server.refusal = { status: 409, code: 'supersede-target-not-approved' }
    fireEvent.click(replaceButton())
    expect(await screen.findByTestId('memory-compare-error')).toBeTruthy()

    fireEvent.click(await screen.findByTestId('memory-compare-with-replacement'))
    expect(await existingSide().findByText('The text that took its place')).toBeTruthy()
    expect(screen.queryByTestId('memory-compare-error')).toBeNull()
    expect(replaceButton().disabled).toBe(false)
  })

  test('the candidate is not offered as its own replacement', async () => {
    // Somebody else approved it in place of the old one; the queue here has not heard of it yet.
    serveMemories([{ ...REPLACED, supersededById: 'mem_candidate' }, CANDIDATE])
    openDialog()

    expect(await screen.findByTestId('memory-compare-obstacle')).toBeTruthy()
    expect(screen.queryByTestId('memory-compare-with-replacement')).toBeNull()
  })
})

describe('a refusal by the server', () => {
  test.each([
    {
      status: 404,
      code: 'supersede-target-not-found',
      english:
        'The existing memory no longer exists. Approve the candidate as a separate memory, or reject it.',
      chinese: '要取代的那条记忆已经不在了。可以把候选单独批准，或驳回它。',
    },
    {
      status: 409,
      code: 'supersede-target-not-approved',
      english: 'The existing memory is no longer in use, so it cannot be replaced.',
      chinese: '要取代的那条记忆已不在使用中，不能再取代。',
    },
    {
      status: 409,
      code: 'supersede-scope-mismatch',
      english:
        'The candidate and the existing memory are in different scopes. Move the candidate first, or approve it as a separate memory.',
      chinese: '候选与已有记忆的作用域不同。先移动候选，或单独批准。',
    },
    {
      status: 409,
      code: 'memory-not-candidate',
      english: 'This candidate has already been decided.',
      chinese: '这条候选已经处理过了。',
    },
  ])('$code is told inside the dialog', async ({ status, code, english, chinese }) => {
    const server = serveMemories([EXISTING, CANDIDATE])
    const { onClose } = openDialog()
    await waitFor(() => expect(replaceButton().disabled).toBe(false))
    server.refusal = { status, code }
    fireEvent.click(replaceButton())

    await within(screen.getByTestId('memory-conflict-compare-dialog')).findByTestId(
      'memory-compare-error',
    )
    await expectSentence(() => screen.getByTestId('memory-compare-error'), english, chinese)
    expect(onClose).not.toHaveBeenCalled()
  })

  test('makes the dialog look again at the memory that could not be replaced', async () => {
    const server = serveMemories([EXISTING, CANDIDATE])
    openDialog()
    await waitFor(() => expect(replaceButton().disabled).toBe(false))
    server.memories.set('mem_existing', { ...EXISTING, status: 'archived' })
    server.refusal = { status: 409, code: 'supersede-target-not-approved' }
    fireEvent.click(replaceButton())

    const obstacle = await screen.findByTestId('memory-compare-obstacle')
    expect(obstacle.textContent).toBe('The existing memory is archived and no longer used.')
    expect(replaceButton().disabled).toBe(true)
  })
})

describe('a candidate that leaves the queue, or is not for this user to decide', () => {
  test('decided by somebody else: the dialog says so and offers nothing any more', async () => {
    serveMemories([EXISTING, CANDIDATE])
    const { queueNowHas } = openDialog()
    expect(await existingSide().findByText('The text of today')).toBeTruthy()
    queueNowHas(null)

    await expectSentence(
      () => screen.getByTestId('memory-conflict-compare-dialog'),
      'This candidate has already been decided.',
      '这条候选已经处理过了。',
    )
    expect(screen.queryByText('The new text')).toBeNull()
    expect(screen.queryByTestId('memory-compare-reject')).toBeNull()
    expect(screen.queryByTestId('memory-compare-approve-supersede')).toBeNull()
  })

  test('decided here: the news of it comes first, and is not told as somebody else’s decision', async () => {
    const server = serveMemories([EXISTING, CANDIDATE])
    let answer!: () => void
    server.beforeAnswering = new Promise((resolve) => {
      answer = resolve
    })
    const { onClose, queueNowHas } = openDialog()
    fireEvent.click(rejectButton())
    await waitFor(() => expect(rejectButton().disabled).toBe(true))
    queueNowHas(null)

    expect(screen.queryByTestId('memory-compare-decided')).toBeNull()
    expect(screen.getByTestId('loading-state')).toBeTruthy()
    // Closed now, the dialog could no longer tell of a refusal.
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Close' }).disabled).toBe(true)
    expect(onClose).not.toHaveBeenCalled()

    answer()
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  test('not for this user to decide: both texts, and no buttons', async () => {
    serveMemories([EXISTING, CANDIDATE])
    openDialog({ ...CANDIDATE, canManage: false })

    expect(await existingSide().findByText('The text of today')).toBeTruthy()
    expect(candidateSide().getByText('The new text')).toBeTruthy()
    expect(screen.queryByTestId('memory-compare-reject')).toBeNull()
    expect(screen.queryByTestId('memory-compare-approve-supersede')).toBeNull()
  })
})

describe('whose the two memories are', () => {
  test.each([
    { scopeType: 'agent', scopeId: 'agent-1', kind: 'Agent', name: 'auditor · Alice' },
    { scopeType: 'workflow', scopeId: 'workflow-1', kind: 'Workflow', name: 'release · Alice' },
    { scopeType: 'repo', scopeId: 'repo-1', kind: 'Repo', name: 'https://git.test/one.git' },
    { scopeType: 'repo_group', scopeId: 'group-1', kind: 'Repo group', name: 'mobile' },
  ] as const)('$scopeType: the kind and the name', async ({ scopeType, scopeId, kind, name }) => {
    const server = serveMemories([{ ...EXISTING, scopeType, scopeId }, CANDIDATE])
    server.users = [
      { id: 'u-alice', username: 'alice', displayName: 'Alice', role: 'user', status: 'active' },
    ]
    server.agents = [{ id: 'agent-1', name: 'auditor', ownerUserId: 'u-alice' }]
    server.workflows = [{ id: 'workflow-1', name: 'release', ownerUserId: 'u-alice' }]
    server.repos = [{ id: 'repo-1', urlRedacted: 'https://git.test/one.git' }]
    server.repoGroups = [{ id: 'group-1', name: 'mobile' }]
    openDialog()

    expect(await existingSide().findByText(name)).toBeTruthy()
    expect(existingSide().getByText(kind)).toBeTruthy()
  })

  test('the memories of two agents that share name and owner are told apart', async () => {
    const server = serveMemories([
      { ...EXISTING, scopeId: '01KDAAAAAAAAAAAAAAAAAAAAAA' },
      CANDIDATE,
    ])
    server.agents = [
      { id: '01KDAAAAAAAAAAAAAAAAAAAAAA', name: 'auditor', ownerUserId: null },
      { id: '01KDBBBBBBBBBBBBBBBBBBBBBB', name: 'auditor', ownerUserId: null },
    ]
    openDialog({ ...CANDIDATE, scopeId: '01KDBBBBBBBBBBBBBBBBBBBBBB' })

    expect(await existingSide().findByText('auditor · #AAAAAA')).toBeTruthy()
    expect(candidateSide().getByText('auditor · #BBBBBB')).toBeTruthy()
  })

  test('until the names are here there is no name, and no id in its place', async () => {
    const server = serveMemories([EXISTING, CANDIDATE])
    server.agents = [{ id: 'agent-1', name: 'auditor', ownerUserId: null }]
    let answer!: () => void
    server.beforeNames = new Promise((resolve) => {
      answer = resolve
    })
    openDialog()

    expect(await existingSide().findByText('The text of today')).toBeTruthy()
    expect(existingSide().getByText('Agent').nextElementSibling?.textContent).toBe('Approved')
    answer()
    expect(await existingSide().findByText('auditor')).toBeTruthy()
  })

  test('an agent that is not in the list is named by its id', async () => {
    serveMemories([{ ...EXISTING, scopeId: 'agent-gone' }, CANDIDATE])
    openDialog()

    expect(await existingSide().findByText('agent-gone')).toBeTruthy()
  })

  test('a global memory belongs to nobody in particular', async () => {
    serveMemories([{ ...EXISTING, scopeType: 'global', scopeId: null }, CANDIDATE])
    openDialog()

    const kind = await existingSide().findByText('Global')
    expect(kind.nextElementSibling?.textContent).toBe('Approved')
  })
})
