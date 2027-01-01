// RFC-740 F7 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes) — the fifteen frames four
// live surfaces answer with NO_REFRESH.
//
// Since RFC-740 every rules table names every frame type of its channel. Until then these had no rule and
// were ignored; this file locks that naming them changed nothing: the surface refreshes no query when one
// arrives. A frame that starts to refresh must leave this list on purpose. Two of useClarifyWs did
// (tests/use-clarify-ws.test.tsx): `task.status` refreshes what the page says about sending a question, and
// the `node.status` of the round's own run is all that tells the open page of a round that was submitted in
// the answer dialog (RFC-750).
//
// These are known gaps, not decisions (docs/audit-backlog.md); take the entry out when the gap is closed:
//   - useTaskSync `clarify.draft.updated`: the centralized answer pane of the task page does not pick
//     up a draft someone else saved;
//   - useTaskOperationsSync `employee-case.changed`: the case rows of the task list may change later;
//   - useClarifyWs `task.done`: a round closed because the task was canceled, because the last human member
//     left the workgroup, or because the wrapper around it starts over, still looks open;
//   - useWorkflowSync `workflow.acl.updated`: a workflow just shared with the user stays out of the list
//     the connection dialog reads.

import { readdirSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import type { TasksListWsMessage, TaskWsMessage, WorkflowsWsMessage } from '@agent-workflow/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { useClarifyWs } from '../src/hooks/useClarifyWs'
import { TASK_LIST_COALESCE_MS, useTaskOperationsSync } from '../src/hooks/useTaskOperationsSync'
import { useTaskSync } from '../src/hooks/useTaskSync'
import { useWorkflowSync } from '../src/hooks/useWorkflowSync'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { installMockWebSocket, type InstalledMockWebSocket } from './helpers/mockWebSocket'

const TASK_ID = 'task_a'
/** The run the clarify page is focused on: every frame below that names a run names this one. */
const RUN_ID = 'nr_focus'
const WORKFLOW_ID = 'wf_a'

const COMMENT = {
  id: 'c1',
  docVersionId: 'dv1',
  anchor: {
    sectionPath: 'Intro',
    paragraphIdx: 0,
    offsetStart: 0,
    offsetEnd: 4,
    selectedText: 'text',
    contextBefore: '',
    contextAfter: '',
    occurrenceIndex: 1,
  },
  commentText: 'a comment',
  author: 'u1',
  createdAt: 1,
}

const TASK_PAGE_FRAMES: TaskWsMessage[] = [
  {
    id: -1,
    type: 'clarify.draft.updated',
    nodeRunId: RUN_ID,
    roundId: 'r1',
    questionId: 'q1',
    editor: { userId: 'u2', displayName: 'U2', role: 'user' },
    ts: 1,
  },
  { id: -1, type: 'clarify.followup.updated', nodeRunId: RUN_ID, roundId: 'r1', ts: 1 },
]

const CLARIFY_PAGE_FRAMES: TaskWsMessage[] = [
  { id: 1, type: 'wg.message.created', messageId: 'm1', kind: 'chat' },
  { id: 2, type: 'wg.assignment.updated', assignmentId: 'a1', status: 'running' },
  { id: 3, type: 'wg.gate.updated', awaitingConfirmation: true },
  { id: 5, type: 'task.done', status: 'done' },
  { id: 7, type: 'node.event', nodeRunId: RUN_ID, ts: 1, kind: 'text' },
  {
    id: 8,
    type: 'review.created',
    nodeRunId: RUN_ID,
    reviewNodeId: 'rev1',
    docVersionId: 'dv1',
    versionIndex: 1,
    reviewIteration: 0,
  },
  {
    id: 9,
    type: 'review.decision_made',
    nodeRunId: RUN_ID,
    decision: 'approved',
    reviewIteration: 1,
    docVersionDecision: 'approved',
  },
  {
    id: 10,
    type: 'review.comment_added',
    nodeRunId: RUN_ID,
    docVersionId: 'dv1',
    comment: COMMENT,
  },
  {
    id: 11,
    type: 'review.comment_deleted',
    nodeRunId: RUN_ID,
    docVersionId: 'dv1',
    commentId: 'c1',
  },
  {
    id: 12,
    type: 'review.comment_updated',
    nodeRunId: RUN_ID,
    docVersionId: 'dv1',
    comment: COMMENT,
  },
  {
    id: 13,
    type: 'review.selection_changed',
    nodeRunId: RUN_ID,
    docVersionId: 'dv1',
    selection: 'accepted',
  },
]

const TASK_LIST_FRAMES: TasksListWsMessage[] = [{ type: 'employee-case.changed', caseId: 'case1' }]
const EDITOR_FRAMES: WorkflowsWsMessage[] = [
  { type: 'workflow.acl.updated', workflowId: WORKFLOW_ID },
]

type Frame = TaskWsMessage | TasksListWsMessage | WorkflowsWsMessage

interface Surface {
  readonly name: string
  readonly useSurface: () => void
  readonly silent: readonly Frame[]
  /** A frame of the same channel this surface does refresh on: the silence below is not a dead socket. */
  readonly control: Frame
}

const SURFACES: Surface[] = [
  {
    name: 'useTaskSync',
    useSurface: () => useTaskSync(TASK_ID),
    silent: TASK_PAGE_FRAMES,
    control: { id: 99, type: 'task.status', status: 'running' },
  },
  {
    name: 'useClarifyWs',
    useSurface: () => useClarifyWs({ taskId: TASK_ID, intermediaryNodeRunId: RUN_ID }),
    silent: CLARIFY_PAGE_FRAMES,
    control: {
      id: -1,
      type: 'clarify.followup.updated',
      nodeRunId: RUN_ID,
      roundId: 'r1',
      ts: 1,
    },
  },
  {
    name: 'useTaskOperationsSync',
    useSurface: () => useTaskOperationsSync(),
    silent: TASK_LIST_FRAMES,
    control: { type: 'task.deleted', taskId: 't1' },
  },
  {
    name: 'useWorkflowSync',
    useSurface: () => {
      useWorkflowSync({ workflowId: WORKFLOW_ID, currentVersion: 1 })
    },
    silent: EDITOR_FRAMES,
    control: {
      type: 'workflow.deleted',
      workflowId: 'wf_other',
      clientMutationId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      deletedVersion: 1,
    },
  },
]

const CASES = SURFACES.flatMap((surface) =>
  surface.silent.map((frame) => ({ hook: surface.name, type: frame.type, surface, frame })),
)

const SRC_DIR = resolve(import.meta.dirname, '../src')

/** `<file> <frame type>` of every rule in the source that is NO_REFRESH. */
function silentRulesInSource(): string[] {
  return readdirSync(SRC_DIR, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file))
    .flatMap((file) =>
      [
        ...readFileSync(resolve(SRC_DIR, file), 'utf8').matchAll(
          /['"]?([\w.-]+)['"]?\s*:\s*NO_REFRESH\b/g,
        ),
      ].map(([, type]) => `${basename(file).replace(/\.tsx?$/, '')} ${type}`),
    )
}

let ws: InstalledMockWebSocket

beforeEach(() => {
  vi.useFakeTimers()
  setBaseUrl('http://daemon.test')
  setToken('tok')
  ws = installMockWebSocket()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('RFC-740 — a frame answered with NO_REFRESH refreshes nothing', () => {
  test('every rule that is NO_REFRESH in the source has a case here, and no other', () => {
    expect(silentRulesInSource().sort()).toEqual(
      CASES.map(({ hook, type }) => `${hook} ${type}`).sort(),
    )
  })

  test.each(CASES)('$hook: $type', ({ surface, frame }) => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    renderHook(surface.useSurface, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    })
    act(() => ws.emitOpen())
    // Opening the connection reconciles; only what the frame does counts.
    invalidate.mockClear()

    act(() => ws.emitMessage(frame))
    expect(invalidate).not.toHaveBeenCalled()
    // Not on the trailing edge of the widest merge window either.
    act(() => {
      vi.advanceTimersByTime(TASK_LIST_COALESCE_MS + 100)
    })
    expect(invalidate).not.toHaveBeenCalled()

    act(() => ws.emitMessage(surface.control))
    expect(invalidate).toHaveBeenCalled()
  })
})
