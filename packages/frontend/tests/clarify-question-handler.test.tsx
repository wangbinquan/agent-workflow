// RFC-120 D12 / RFC-162 — ClarifyQuestionHandler: the clarify-page per-question handler
// picker. RFC-162 归一: it is anchored on the ASKER entry (self/questioner) and EDITS the
// question's designer handler group — reassign(asker, X) adds a designer targeting X (or
// removes it when X is the asking node). Shows the current effective handler (the designer's
// target if one was added, else the asker's own node). Degrades to null when no asker entry is
// present (so it can't break the fragile clarify page). Collapse/scope/echo were deleted.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { api, ApiError } from '@/api/client'
import { ClarifyQuestionHandler } from '@/components/clarify/ClarifyQuestionHandler'
import type { TaskQuestionEntry } from '@/components/tasks/TaskQuestionList'
import { setLanguage } from '@/i18n'

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

const askerEntry = (over: Partial<TaskQuestionEntry> = {}): TaskQuestionEntry => ({
  id: 'e-ask',
  questionId: 'q1',
  questionTitle: 't',
  originNodeRunId: 'origin-1',
  sourceKind: 'cross',
  roleKind: 'questioner',
  sourceNodeId: 'auditor',
  defaultTargetNodeId: 'auditor',
  overrideTargetNodeId: null,
  effectiveTargetNodeId: 'auditor',
  phase: 'pending',
  confirmation: 'open',
  staged: false,
  autoDispatchDeferred: false,
  goesOn: null,
  stepsAside: [],
  sealed: false,
  answerSummary: null,
  ...over,
})

const designerEntry = (over: Partial<TaskQuestionEntry> = {}): TaskQuestionEntry => ({
  ...askerEntry(),
  id: 'e-des',
  roleKind: 'designer',
  defaultTargetNodeId: 'coder',
  effectiveTargetNodeId: 'coder',
  ...over,
})

const SNAPSHOT = {
  $schema_version: 3,
  inputs: [],
  nodes: [
    { id: 'auditor', kind: 'agent-single', agentName: 'auditor' },
    { id: 'coder', kind: 'agent-single', agentName: 'coder' },
    { id: 'fixer', kind: 'agent-single', agentName: 'fixer' },
  ],
  edges: [],
  outputs: [],
}

function wrap(entries: unknown, snapshot: unknown, questionId = 'q1', originNodeRunId?: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  qc.setQueryData(['task-questions', 'task-1'], entries)
  qc.setQueryData(['tasks', 'task-1', 'snapshot'], { workflowSnapshot: snapshot })
  return render(
    <QueryClientProvider client={qc}>
      <ClarifyQuestionHandler
        taskId="task-1"
        questionId={questionId}
        {...(originNodeRunId !== undefined ? { originNodeRunId } : {})}
      />
    </QueryClientProvider>,
  )
}

describe('ClarifyQuestionHandler', () => {
  test('asker entry + agent nodes → editable picker anchored on the asker', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue(undefined as never)
    wrap([askerEntry()], SNAPSHOT)
    const root = screen.getByTestId('clarify-handler-q1')
    expect(within(root).getAllByRole('combobox').length).toBeGreaterThan(0)
    void post
  })

  test('RFC-162: current effective handler = the added designer target when present', () => {
    wrap([askerEntry(), designerEntry({ effectiveTargetNodeId: 'fixer' })], SNAPSHOT)
    const root = screen.getByTestId('clarify-handler-q1')
    const trigger = within(root).getAllByRole('combobox')[0]
    expect(trigger?.textContent).toContain('fixer')
  })

  test('no asker entry → renders nothing', () => {
    wrap([designerEntry()], SNAPSHOT)
    expect(screen.queryByTestId('clarify-handler-q1')).toBeNull()
  })

  test('terminal (done) asker entry → read-only label, no select', () => {
    wrap([askerEntry({ phase: 'done' })], SNAPSHOT)
    const root = screen.getByTestId('clarify-handler-q1')
    expect(within(root).queryAllByRole('combobox').length).toBe(0)
    expect(root.textContent).toContain('auditor')
  })

  // RFC-163 —「答完/asker 已下发后让上游修订」保持可用：processing / awaiting_confirm 的
  // picker 仍可改派（ADD 一条未下发 designer = 看板上自己的待指派卡）。初版曾收紧到
  // pending/staged、连带 409 守卫禁掉该一等流程——此测锁定不再回退（只有 done 关闭编辑）。
  test('RFC-163: dispatched (processing / awaiting_confirm) asker → picker STAYS editable (revision flow)', () => {
    for (const phase of ['processing', 'awaiting_confirm'] as const) {
      cleanup()
      wrap([askerEntry({ phase })], SNAPSHOT)
      const root = screen.getByTestId('clarify-handler-q1')
      expect(within(root).queryAllByRole('combobox').length).toBeGreaterThan(0)
    }
  })

  test('defensive: non-array entries data → renders nothing (never throws)', () => {
    wrap({ notAnArray: true }, SNAPSHOT)
    expect(screen.queryByTestId('clarify-handler-q1')).toBeNull()
  })

  // RFC-128 P4 (Codex P2-2): clarify question ids are round-local, so the handler must scope its
  // match to the given originNodeRunId — otherwise it would show/mutate a sibling round's entry.
  test('originNodeRunId scopes the match: a sibling round entry is NOT matched', () => {
    wrap([askerEntry()], SNAPSHOT, 'q1', 'other-origin')
    expect(screen.queryByTestId('clarify-handler-q1')).toBeNull()
  })

  test('originNodeRunId scopes the match: this round entry IS matched', () => {
    wrap([askerEntry({ originNodeRunId: 'origin-1' })], SNAPSHOT, 'q1', 'origin-1')
    expect(screen.getByTestId('clarify-handler-q1')).toBeTruthy()
  })

  // 2026-07-02 (用户拍板) — 处理节点显示节点名（title → agentName → id 回退）。
  test('read-only 处理节点显示节点名（snapshot title），不显示裸节点 ID', () => {
    const titled = {
      ...SNAPSHOT,
      nodes: [
        { id: 'node-9', kind: 'agent-single', agentName: 'coder', title: '修复者' },
        { id: 'auditor', kind: 'agent-single', agentName: 'auditor' },
      ],
    }
    wrap(
      [
        askerEntry({
          phase: 'done',
          defaultTargetNodeId: 'node-9',
          effectiveTargetNodeId: 'node-9',
        }),
      ],
      titled,
    )
    const root = screen.getByTestId('clarify-handler-q1')
    expect(root.textContent).toContain('修复者')
    expect(root.textContent).not.toContain('node-9')
  })

  // The members of a workgroup share one node, which the server refuses for a question that is none of theirs.
  test("a workgroup: the leader's question is not offered to the members; a member's own goes to either", () => {
    const group = {
      ...SNAPSHOT,
      nodes: [
        { id: '__wg_leader__', kind: 'agent-single', agentName: 'lead' },
        // The first member's agent, whoever runs on the node: here the leader's own.
        { id: '__wg_member__', kind: 'agent-single', agentName: 'lead' },
        { id: '__wg_clarify__', kind: 'clarify' },
      ],
    }
    const offered = (nodeId: string, givenTo = nodeId) => {
      wrap(
        [
          askerEntry({
            sourceNodeId: nodeId,
            defaultTargetNodeId: nodeId,
            effectiveTargetNodeId: givenTo,
          }),
        ],
        group,
      )
      fireEvent.click(within(screen.getByTestId('clarify-handler-q1')).getByRole('combobox'))
      // The one that is chosen carries a tick.
      const names = screen
        .getAllByRole('option')
        .map((option) => option.textContent?.replace('✓', ''))
      cleanup()
      return names
    }
    expect(offered('__wg_leader__')).toEqual(['lead'])
    expect(offered('__wg_member__')).toEqual(['lead', 'Workgroup member'])
    // An older version let a question go there: the picker still says who has it.
    expect(offered('__wg_leader__', '__wg_member__')).toEqual(['lead', 'Workgroup member'])
  })

  test('a refused reassign says why, and the picker stays with the node that has the question', async () => {
    vi.spyOn(api, 'post').mockRejectedValue(
      new ApiError(422, 'workgroup-question-without-leader', 'no leader'),
    )
    wrap([askerEntry()], SNAPSHOT)
    const root = screen.getByTestId('clarify-handler-q1')
    fireEvent.click(within(root).getByRole('combobox'))
    fireEvent.mouseDown(screen.getByRole('option', { name: /coder/ }))
    const refusal = await screen.findByTestId('clarify-handler-error-q1')
    expect(refusal.textContent).toContain('This workgroup has no leader')
    expect(within(root).getByRole('combobox').textContent).toContain('auditor')
  })

  // The picker is back at the node that has the question then, so the refusal says which one it is about.
  //
  // For a node that will not run again there are two reasons. A finished wrapper around it was a third one; that one goes
  // on now, and naming it would send people away.
  test.each([
    [
      'zh-CN',
      'task-question-target-will-not-rerun',
      '“修复者”不会再执行：它所在的分支没有走到，或者所在的循环已经用完轮数。',
      '请交给别的节点。',
    ],
    [
      'en-US',
      'task-question-target-will-not-rerun',
      '"修复者" will not run again: its branch was not taken, or the loop around it has used up its rounds.',
      'Give the question to another node.',
    ],
    [
      'zh-CN',
      'task-question-target-in-fan-out',
      '“修复者”在分片包装器里，那里的节点不读看板上的问题。',
      '请交给别的节点。',
    ],
    [
      'en-US',
      'task-question-target-in-fan-out',
      '"修复者" is inside a fan-out wrapper, whose nodes do not read questions from the board.',
      'Give the question to another node.',
    ],
    [
      'zh-CN',
      'manual-question-target-never-run',
      '“修复者”还没有执行过，问题交不到它手里。',
      '请交给已经执行过的节点，或者等它执行过一次。',
    ],
    [
      'en-US',
      'manual-question-target-never-run',
      '"修复者" has not run yet, so it cannot be given a question.',
      'Give the question to a node that has run, or wait until this one has.',
    ],
  ] as const)(
    '%s: %s names the node that was chosen, by the name in the picker',
    async (language, code, reason, wayOut) => {
      setLanguage(language)
      vi.spyOn(api, 'post').mockRejectedValue(
        new ApiError(409, code, 'refused', { nodeId: 'node-9' }),
      )
      const titled = {
        ...SNAPSHOT,
        nodes: [
          ...SNAPSHOT.nodes,
          { id: 'node-9', kind: 'agent-single', agentName: 'fixer', title: '修复者' },
        ],
      }
      wrap([askerEntry()], titled)
      fireEvent.click(screen.getByRole('combobox'))
      fireEvent.mouseDown(screen.getByRole('option', { name: /修复者/ }))
      const refusal = await screen.findByTestId('clarify-handler-error-q1')
      expect(refusal.textContent).toContain(reason)
      expect(refusal.textContent).toContain(wayOut)
      expect(screen.getByRole('combobox').textContent).toContain('auditor')
    },
  )
})
