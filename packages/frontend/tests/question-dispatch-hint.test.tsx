// A question given to a node in a finished git or loop wrapper makes that wrapper go on, up to its approved reviews and to
// more rounds of a loop, and an open wrapper behind the node steps aside first. Nobody could see that before the question
// was sent. Now it stands under the picker and on the row of each node on a board card, for as long as it is not sent.
//
// A workflow sync changes what they say, and starts no node: the list of questions has to be read again for that as well.
//
// The sentences are the contract with the user, so they are written out here in both languages.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import type {
  TaskQuestionDispatchEffects,
  WorkflowSyncPreview,
  WrapperGoesOn,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { ClarifyQuestionHandler } from '@/components/clarify/ClarifyQuestionHandler'
import { QuestionDispatchHint } from '@/components/tasks/QuestionDispatchHint'
import { TaskQuestionList, type TaskQuestionEntry } from '@/components/tasks/TaskQuestionList'
import { WorkflowSyncBanner } from '@/components/tasks/WorkflowSyncBanner'
import { useClarifyWs } from '@/hooks/useClarifyWs'
import { useTaskSync } from '@/hooks/useTaskSync'
import { setLanguage } from '@/i18n'
import { setBaseUrl, setToken } from '@/stores/auth'
import { installMockWebSocket, type InstalledMockWebSocket } from './helpers/mockWebSocket'

beforeEach(() => setLanguage('zh-CN'))

const ZH = {
  goesOn: (name: string) =>
    `这个节点在“${name}”里，那里已经跑完。下发后“${name}”接着跑：这个节点和它后面的节点再执行一次，然后是“${name}”后面用到它结果的节点。其中的评审会再问一次，已经通过的也一样。`,
  changed: (name: string) =>
    `“${name}”跑完之后，同步工作流时改过它的结构。下发后它从头开始：里面的节点全部再执行一次，然后是“${name}”后面用到它结果的节点。其中的评审会再问一次，已经通过的也一样。`,
  loop: (name: string, rounds: number) =>
    `“${name}”会重新判断退出条件，没有满足就再走，最多 ${rounds} 轮，每一轮都从头执行。`,
  waitsForNode: (name: string, node: string) =>
    `“${node}”在“${name}”前面，要先执行。“${name}”等它做完，再从头开始：里面的节点全部再执行一次，然后是“${name}”后面用到它结果的节点。其中的评审会再问一次，已经通过的也一样。`,
  waitsForQuestion: (name: string, node: string) =>
    `“${name}”前面的“${node}”还有问题没有下发。“${name}”等那个问题下发、“${node}”做完，再从头开始：里面的节点全部再执行一次，然后是“${name}”后面用到它结果的节点。其中的评审会再问一次，已经通过的也一样。`,
  ranAgain: (name: string, node: string) =>
    `“${name}”跑完之后，它前面的“${node}”又执行过。下发后“${name}”从头开始：里面的节点全部再执行一次，然后是“${name}”后面用到它结果的节点。其中的评审会再问一次，已经通过的也一样。`,
  afterNode: (name: string, node: string) =>
    `“${node}”在“${name}”前面，要先执行。“${name}”等它做完，才接着跑。`,
  afterQuestion: (name: string, node: string) =>
    `“${name}”前面的“${node}”还有问题没有下发。“${name}”等那个问题下发、“${node}”做完，才接着跑。`,
  startsOver: (name: string) =>
    `看板上还有问题交给了“${name}”前面的节点。一起下发的话，“${name}”从头开始，里面的节点全部再执行一次。`,
  stepsAside: (name: string) =>
    `“${name}”还没有跑完。下发后它先把已经改好的合并出来，等前面的节点做完，再从停下的地方接着做。`,
  forSeveral: (sentence: string, wrappers: number) =>
    `${sentence}（这样的包装器有 ${wrappers} 个。）`,
}
const EN: typeof ZH = {
  goesOn: (name) =>
    `This node is inside "${name}", which has finished. Once the question is dispatched, "${name}" continues: this node and the nodes after it run again, then the nodes behind "${name}" that use its result. Reviews among them are asked again, including approved ones.`,
  changed: (name) =>
    `The structure of "${name}" was changed by a workflow sync after it had finished. Once the question is dispatched, it starts over: every node in it runs again, then the nodes behind "${name}" that use its result. Reviews among them are asked again, including approved ones.`,
  loop: (name, rounds) =>
    `"${name}" checks its exit condition again and, if it does not hold, runs up to ${rounds} more full ${rounds === 1 ? 'round' : 'rounds'}.`,
  waitsForNode: (name, node) =>
    `"${node}" comes before "${name}" and runs first. "${name}" waits for it and then starts over: every node in it runs again, then the nodes behind "${name}" that use its result. Reviews among them are asked again, including approved ones.`,
  waitsForQuestion: (name, node) =>
    `"${node}", which comes before "${name}", has a question that is not dispatched yet. "${name}" waits until that question is dispatched and "${node}" has finished, and then starts over: every node in it runs again, then the nodes behind "${name}" that use its result. Reviews among them are asked again, including approved ones.`,
  ranAgain: (name, node) =>
    `"${node}", which comes before "${name}", has run again since "${name}" finished. Once the question is dispatched, "${name}" starts over: every node in it runs again, then the nodes behind "${name}" that use its result. Reviews among them are asked again, including approved ones.`,
  afterNode: (name, node) =>
    `"${node}" comes before "${name}" and runs first. "${name}" waits for it and then continues.`,
  afterQuestion: (name, node) =>
    `"${node}", which comes before "${name}", has a question that is not dispatched yet. "${name}" waits until that question is dispatched and "${node}" has finished, and then continues.`,
  startsOver: (name) =>
    `The board also has a question for a node before "${name}". If both are dispatched together, "${name}" starts over and every node in it runs again.`,
  stepsAside: (name) =>
    `"${name}" has not finished yet. Once the question is dispatched, it first merges back what it has changed so far, waits for the nodes before it, and then continues where it stopped.`,
  forSeveral: (sentence, wrappers) => `${sentence} (There are ${wrappers} such wrappers.)`,
}

const SNAPSHOT = {
  $schema_version: 6,
  inputs: [],
  nodes: [
    { id: 'coder', kind: 'agent-single', agentName: 'coder', title: '编码' },
    { id: 'planner', kind: 'agent-single', agentName: 'planner' },
    { id: 'look', kind: 'review' },
    { id: 'auditor', kind: 'agent-single', agentName: 'auditor', title: '审计' },
    { id: 'box', kind: 'wrapper-git', title: '编码与自检', nodeIds: ['coder'] },
    { id: 'rounds', kind: 'wrapper-loop', title: '修复循环', nodeIds: ['box'] },
    { id: 'later', kind: 'wrapper-loop', title: '验收循环', nodeIds: ['auditor'] },
    // Dropped from the palette and never named.
    { id: 'wrapper-git_7f3a', kind: 'wrapper-git', nodeIds: [] },
    { id: 'wrapper-loop_91bc', kind: 'wrapper-loop', title: '', nodeIds: [] },
    { id: 'wrapper-loop_b20d', kind: 'wrapper-loop', nodeIds: [] },
    { id: 'wrapper-fanout_02de', kind: 'wrapper-fanout', nodeIds: [] },
  ],
  edges: [],
}

const NOTHING: TaskQuestionDispatchEffects = { goesOn: null, stepsAside: [] }
const goesOn = (over: Partial<WrapperGoesOn> = {}): TaskQuestionDispatchEffects => ({
  goesOn: {
    wrapperNodeId: 'box',
    startsOver: null,
    waitsFor: null,
    loops: [],
    startsOverWithOthers: null,
    ...over,
  },
  stepsAside: [],
})

const CHANGED = { wrapperNodeId: 'box', reason: 'structure-changed' } as const
const because = <Reason extends 'waits-for-node' | 'waits-for-question' | 'node-ran-again'>(
  reason: Reason,
  nodeId: string,
) => ({ wrapperNodeId: 'box', reason, nodeId })

const said = (testid: string) =>
  [...(screen.queryByTestId(testid)?.children ?? [])].map((line) => line.textContent)

describe('the sentences', () => {
  const SCENES: {
    readonly scene: string
    readonly effects: TaskQuestionDispatchEffects
    readonly says: (text: typeof ZH) => readonly string[]
  }[] = [
    { scene: 'in no finished wrapper, none behind it open', effects: NOTHING, says: () => [] },
    {
      scene: 'in a finished git wrapper',
      effects: goesOn(),
      says: (text) => [text.goesOn('编码与自检')],
    },
    {
      scene: 'the structure of that wrapper was changed: it starts over',
      effects: goesOn({ startsOver: CHANGED }),
      says: (text) => [text.changed('编码与自检')],
    },
    {
      scene: 'a wrapper in the finished loop was changed: the loop goes on, that one starts over',
      effects: goesOn({ wrapperNodeId: 'rounds', startsOver: CHANGED }),
      says: (text) => [text.goesOn('修复循环'), text.changed('编码与自检')],
    },
    {
      scene: 'a node before the wrapper runs first: not a word of going on, and both are named',
      effects: goesOn({ startsOver: because('waits-for-node', 'planner') }),
      says: (text) => [text.waitsForNode('编码与自检', 'planner')],
    },
    {
      scene:
        'a node before the wrapper has a question that is not sent: that is said, and whose it is',
      effects: goesOn({ startsOver: because('waits-for-question', 'auditor') }),
      says: (text) => [text.waitsForQuestion('编码与自检', '审计')],
    },
    {
      scene: 'a node before the wrapper has run again already: nothing is waited for any more',
      effects: goesOn({ startsOver: because('node-ran-again', 'auditor') }),
      says: (text) => [text.ranAgain('编码与自检', '审计')],
    },
    {
      scene: 'that node is in the finished loop too: the loop goes on, the wrapper in it waits',
      effects: goesOn({
        wrapperNodeId: 'rounds',
        startsOver: because('waits-for-question', 'planner'),
        loops: [{ wrapperNodeId: 'rounds', moreRounds: 2 }],
      }),
      says: (text) => [
        text.goesOn('修复循环'),
        text.waitsForQuestion('编码与自检', 'planner'),
        text.loop('修复循环', 2),
      ],
    },
    {
      scene: 'the node before the wrapper has no name either: its id, as in the list of runs',
      effects: goesOn({ startsOver: because('waits-for-node', 'look') }),
      says: (text) => [text.waitsForNode('编码与自检', 'look')],
    },
    {
      scene: 'a node that a sync has put before the wrapper runs first: it goes on, and then waits',
      effects: goesOn({ waitsFor: because('waits-for-node', 'auditor') }),
      says: (text) => [text.goesOn('编码与自检'), text.afterNode('编码与自检', '审计')],
    },
    {
      scene: 'that node has a question that is not sent, and no name either',
      effects: goesOn({ waitsFor: because('waits-for-question', 'look') }),
      says: (text) => [text.goesOn('编码与自检'), text.afterQuestion('编码与自检', 'look')],
    },
    {
      scene:
        'it is before the finished loop, in which the wrapper starts over: the outer one first',
      effects: goesOn({
        wrapperNodeId: 'rounds',
        startsOver: CHANGED,
        waitsFor: { ...because('waits-for-node', 'planner'), wrapperNodeId: 'rounds' },
        loops: [{ wrapperNodeId: 'rounds', moreRounds: 2 }],
      }),
      says: (text) => [
        text.goesOn('修复循环'),
        text.afterNode('修复循环', 'planner'),
        text.changed('编码与自检'),
        text.loop('修复循环', 2),
      ],
    },
    {
      scene: 'finished loops that may go more rounds, one and several',
      effects: goesOn({
        wrapperNodeId: 'rounds',
        loops: [
          { wrapperNodeId: 'rounds', moreRounds: 3 },
          { wrapperNodeId: 'later', moreRounds: 1 },
        ],
      }),
      says: (text) => [text.goesOn('修复循环'), text.loop('修复循环', 3), text.loop('验收循环', 1)],
    },
    {
      scene: 'a loop that ends with its rounds used up has none left: no sentence on rounds',
      effects: goesOn({ wrapperNodeId: 'rounds' }),
      says: (text) => [text.goesOn('修复循环')],
    },
    {
      scene: 'the board has a question for a node before it as well',
      effects: goesOn({ startsOverWithOthers: 'box' }),
      says: (text) => [text.goesOn('编码与自检'), text.startsOver('编码与自检')],
    },
    {
      scene:
        'that other question is for a node in the finished loop, before a wrapper inside: that one is named',
      effects: goesOn({ wrapperNodeId: 'rounds', startsOverWithOthers: 'box' }),
      says: (text) => [text.goesOn('修复循环'), text.startsOver('编码与自检')],
    },
    {
      scene: 'open wrappers behind it, one sentence each',
      effects: { goesOn: null, stepsAside: ['later', 'rounds'] },
      says: (text) => [text.stepsAside('验收循环'), text.stepsAside('修复循环')],
    },
    {
      scene: 'everything at once, in this order',
      effects: {
        ...goesOn({
          wrapperNodeId: 'rounds',
          startsOver: CHANGED,
          loops: [{ wrapperNodeId: 'rounds', moreRounds: 2 }],
          startsOverWithOthers: 'rounds',
        }),
        stepsAside: ['later'],
      },
      says: (text) => [
        text.goesOn('修复循环'),
        text.changed('编码与自检'),
        text.loop('修复循环', 2),
        text.startsOver('修复循环'),
        text.stepsAside('验收循环'),
      ],
    },
  ]

  for (const [language, text] of [
    ['zh-CN', ZH],
    ['en-US', EN],
  ] as const)
    test.each(SCENES)(`${language}: $scene`, ({ effects, says }) => {
      setLanguage(language)
      render(<QuestionDispatchHint effects={effects} workflowSnapshot={SNAPSHOT} testid="hint" />)
      expect(said('hint')).toEqual(says(text))
    })

  test('a wrapper without a title is called by its kind, never by its id', () => {
    const names = {
      'zh-CN': ['Git 包装器', '循环包装器', '分片包装器'],
      'en-US': ['Git Wrapper', 'Loop Wrapper', 'Fanout Wrapper'],
    } as const
    for (const [language, text] of [
      ['zh-CN', ZH],
      ['en-US', EN],
    ] as const) {
      setLanguage(language)
      render(
        <QuestionDispatchHint
          effects={{
            goesOn: null,
            stepsAside: ['wrapper-git_7f3a', 'wrapper-loop_91bc', 'wrapper-fanout_02de'],
          }}
          workflowSnapshot={SNAPSHOT}
          testid="hint"
        />,
      )
      expect(said('hint')).toEqual(names[language].map(text.stepsAside))
      cleanup()
    }
  })

  test.each([
    ['zh-CN', ZH, '循环包装器'],
    ['en-US', EN, 'Loop Wrapper'],
  ] as const)(
    '%s: two wrappers without a title get the same sentence: it stands there once, with how many there are',
    (language, text, loop) => {
      const untitled = ['wrapper-loop_91bc', 'wrapper-loop_b20d']
      setLanguage(language)
      render(
        <QuestionDispatchHint
          effects={{
            ...goesOn({
              loops: untitled.map((wrapperNodeId) => ({ wrapperNodeId, moreRounds: 2 })),
            }),
            stepsAside: [untitled[0]!, 'later', untitled[1]!],
          }}
          workflowSnapshot={SNAPSHOT}
          testid="hint"
        />,
      )
      expect(said('hint')).toEqual([
        text.goesOn('编码与自检'),
        text.forSeveral(text.loop(loop, 2), 2),
        text.forSeveral(text.stepsAside(loop), 2),
        text.stepsAside('验收循环'),
      ])
      cleanup()
      // They differ in what they say: nothing has to be counted.
      render(
        <QuestionDispatchHint
          effects={goesOn({
            loops: untitled.map((wrapperNodeId, index) => ({
              wrapperNodeId,
              moreRounds: index + 1,
            })),
          })}
          workflowSnapshot={SNAPSHOT}
          testid="hint"
        />,
      )
      expect(said('hint')).toEqual([
        text.goesOn('编码与自检'),
        text.loop(loop, 1),
        text.loop(loop, 2),
      ])
    },
  )

  test('nothing is said before the workflow is loaded, instead of a sentence with an id in it', () => {
    for (const effects of [
      goesOn(),
      goesOn({ startsOver: because('waits-for-node', 'planner') }),
      goesOn({ waitsFor: because('waits-for-node', 'planner') }),
      { goesOn: null, stepsAside: ['later'] },
    ]) {
      render(<QuestionDispatchHint effects={effects} workflowSnapshot={undefined} testid="hint" />)
      expect(screen.queryByTestId('hint')).toBeNull()
      cleanup()
    }
  })

  test('an older daemon does not send the two fields: nothing is said, instead of a page that breaks down', () => {
    render(<QuestionDispatchHint effects={{}} workflowSnapshot={SNAPSHOT} testid="hint" />)
    expect(screen.queryByTestId('hint')).toBeNull()
  })
})

const asker = (over: Partial<TaskQuestionEntry> = {}): TaskQuestionEntry => ({
  id: 'e-ask',
  questionId: 'q1',
  questionTitle: 'Which rule holds?',
  originNodeRunId: 'round-1',
  sourceKind: 'self',
  roleKind: 'self',
  sourceNodeId: 'auditor',
  defaultTargetNodeId: 'auditor',
  overrideTargetNodeId: null,
  effectiveTargetNodeId: 'auditor',
  phase: 'pending',
  confirmation: 'open',
  staged: false,
  autoDispatchDeferred: false,
  sealed: true,
  answerSummary: null,
  ...NOTHING,
  ...over,
})
const givenTo = (over: Partial<TaskQuestionEntry> = {}): TaskQuestionEntry =>
  asker({
    id: 'e-given',
    roleKind: 'designer',
    defaultTargetNodeId: 'coder',
    effectiveTargetNodeId: 'coder',
    ...goesOn(),
    ...over,
  })

function withData(entries: readonly TaskQuestionEntry[], children: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  client.setQueryData(['task-questions', 'task-1'], entries)
  client.setQueryData(['tasks', 'task-1', 'snapshot'], { workflowSnapshot: SNAPSHOT })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

/** The board of the task page. `around`: what else of that page there is. */
async function board(
  entries: readonly TaskQuestionEntry[],
  around: (questions: ReactNode) => ReactNode = (questions) => questions,
) {
  const page = withData(
    entries,
    around(
      <TaskQuestionList
        taskId="task-1"
        nodeOptions={[
          { id: 'coder', label: '编码' },
          { id: 'auditor', label: '审计' },
        ]}
        workflowSnapshot={SNAPSHOT}
      />,
    ),
  )
  const router = createRouter({
    routeTree: createRootRoute({ component: () => page }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  render(<RouterProvider router={router as never} />)
}

describe('under the picker of the answer pages', () => {
  const picker = (entries: readonly TaskQuestionEntry[]) =>
    render(withData(entries, <ClarifyQuestionHandler taskId="task-1" questionId="q1" />))

  test('it is about the node that has the question now, not about the one that asked', () => {
    // The question stays with the asker, which an open loop is behind.
    picker([asker({ stepsAside: ['later'] })])
    expect(said('clarify-handler-hint-q1')).toEqual([ZH.stepsAside('验收循环')])
    cleanup()
    // It was given to the coder: what the asker's own entry says is not shown any more.
    picker([asker({ stepsAside: ['later'] }), givenTo()])
    expect(said('clarify-handler-hint-q1')).toEqual([ZH.goesOn('编码与自检')])
    cleanup()
    // Given to a node to which nothing of this happens.
    picker([asker({ stepsAside: ['later'] }), givenTo(NOTHING)])
    expect(screen.queryByTestId('clarify-handler-hint-q1')).toBeNull()
  })

  test('choosing another node brings its sentences as soon as the board has it', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({ ok: true, action: 'added-designer' })
    vi.spyOn(api, 'get').mockResolvedValue([asker(), givenTo()])
    picker([asker()])
    expect(screen.queryByTestId('clarify-handler-hint-q1')).toBeNull()
    fireEvent.click(screen.getByRole('combobox'))
    fireEvent.mouseDown(screen.getByRole('option', { name: /编码/ }))
    await waitFor(() => expect(said('clarify-handler-hint-q1')).toEqual([ZH.goesOn('编码与自检')]))
    expect(post).toHaveBeenCalledWith('/api/tasks/task-1/questions/e-ask/reassign', {
      targetNodeId: 'coder',
    })
  })
})

describe('on a card of the board', () => {
  test('with two nodes each row has its own sentences, right below it', async () => {
    await board([asker({ stepsAside: ['later'] }), givenTo()])
    const rows = screen.getByTestId('tq-handlers-e-ask')
    expect([...rows.children].map((row) => row.getAttribute('data-testid'))).toEqual([
      'tq-handler-e-ask',
      'tq-dispatch-hint-e-ask',
      'tq-handler-e-given',
      'tq-dispatch-hint-e-given',
    ])
    expect(said('tq-dispatch-hint-e-ask')).toEqual([ZH.stepsAside('验收循环')])
    expect(said('tq-dispatch-hint-e-given')).toEqual([ZH.goesOn('编码与自检')])
    // Once, not below the picker as well.
    expect(within(screen.getByTestId('tq-card-e-ask')).getAllByText(/接着跑/)).toHaveLength(1)
  })

  test('a question that is sent says nothing any more', async () => {
    await board([
      asker({ phase: 'processing' }),
      givenTo({ phase: 'awaiting_confirm', ...NOTHING }),
    ])
    expect(screen.getByTestId('tq-card-e-given')).toBeTruthy()
    expect(document.querySelector('[data-testid^="tq-dispatch-hint-"]')).toBeNull()
  })

  test('a question that a person writes: nothing in the dialog, then on its card, below the one node', async () => {
    const own = givenTo({
      id: 'e-own',
      sourceKind: 'manual',
      originNodeRunId: null,
      sourceNodeId: null,
    })
    vi.spyOn(api, 'get').mockResolvedValue([own])
    vi.spyOn(api, 'post').mockResolvedValue({ ok: true, id: 'e-own' })
    await board([])
    fireEvent.click(screen.getByTestId('tq-add-question'))
    const dialog = screen.getByTestId('question-author-form')
    fireEvent.change(screen.getByTestId('question-author-title'), { target: { value: 'Rule' } })
    fireEvent.change(screen.getByTestId('question-author-body'), { target: { value: 'Keep it' } })
    fireEvent.click(within(dialog).getByRole('combobox'))
    fireEvent.mouseDown(screen.getByRole('option', { name: '编码' }))
    expect(dialog.textContent).not.toContain('编码与自检')

    fireEvent.click(screen.getByTestId('question-author-save'))
    const card = await screen.findByTestId('tq-card-e-own')
    expect(card.querySelector('.task-questions__handlers')).toBeNull()
    const hint = within(card).getByTestId('tq-dispatch-hint-e-own')
    expect(hint.previousElementSibling?.className).toBe('task-questions__meta')
    expect(said('tq-dispatch-hint-e-own')).toEqual([ZH.goesOn('编码与自检')])
  })
})

describe('a workflow sync has changed the wrapper while the page is open', () => {
  const PREVIEW: WorkflowSyncPreview = {
    syncable: true,
    reason: 'ok',
    workflowId: 'wf-1',
    workflowName: 'wf',
    currentVersion: 1,
    latestVersion: 2,
    differs: true,
    invalid: false,
    invalidIssues: [],
    diff: { differs: true, added: [], removed: [], modified: [], warnings: [], blockers: [] },
  }
  const PROMISED = [ZH.goesOn('编码与自检')]
  const TRUE_NOW = [ZH.changed('编码与自检')]
  const ON_THE_BOARD = 'tq-dispatch-hint-e-given'
  const UNDER_THE_PICKER = 'clarify-handler-hint-q1'
  /** What the server says of the questions now. */
  let entries: readonly TaskQuestionEntry[]
  let ws: InstalledMockWebSocket

  const sync = () => {
    entries = [asker(), givenTo(goesOn({ startsOver: CHANGED }))]
  }
  /** All that the channel of the task carries of a sync, when the task comes to wait for the same answer again. */
  const framesOfASync = () => {
    for (const [index, status] of (
      ['interrupted', 'pending', 'running', 'awaiting_human'] as const
    ).entries())
      act(() => ws.emitMessage({ id: index + 1, type: 'task.status', status }))
  }

  beforeEach(() => {
    setBaseUrl('http://daemon.test')
    setToken('tok')
    ws = installMockWebSocket()
    entries = [asker(), givenTo()]
    vi.spyOn(api, 'get').mockImplementation(async (path) => {
      if (path === '/api/tasks/task-1/questions') return entries as never
      if (path === '/api/tasks/task-1/workflow-sync-preview') return PREVIEW as never
      if (path === '/api/tasks/task-1') return { workflowSnapshot: SNAPSHOT } as never
      throw new Error(`${path} is not read here`)
    })
  })

  test('the window in which somebody syncs', async () => {
    vi.spyOn(api, 'post').mockImplementation(async () => {
      sync()
      return { id: 'task-1', status: 'pending' } as never
    })
    await board(entries, (questions) => (
      <>
        <WorkflowSyncBanner taskId="task-1" />
        {questions}
      </>
    ))
    expect(said(ON_THE_BOARD)).toEqual(PROMISED)
    fireEvent.click(await screen.findByTestId('workflow-sync-open'))
    fireEvent.click(screen.getByTestId('workflow-sync-confirm'))
    await waitFor(() => expect(said(ON_THE_BOARD)).toEqual(TRUE_NOW))
  })

  test('any other window with the task page', async () => {
    function LiveTask({ children }: { children: ReactNode }) {
      useTaskSync('task-1')
      return children
    }
    await board(entries, (questions) => <LiveTask>{questions}</LiveTask>)
    act(() => ws.emitOpen())
    expect(said(ON_THE_BOARD)).toEqual(PROMISED)
    sync()
    framesOfASync()
    await waitFor(() => expect(said(ON_THE_BOARD)).toEqual(TRUE_NOW))
  })

  test('a window with the answer page', async () => {
    function AnswerPage() {
      useClarifyWs({ taskId: 'task-1', intermediaryNodeRunId: 'round-1' })
      return <ClarifyQuestionHandler taskId="task-1" questionId="q1" />
    }
    render(withData(entries, <AnswerPage />))
    act(() => ws.emitOpen())
    expect(said(UNDER_THE_PICKER)).toEqual(PROMISED)
    sync()
    framesOfASync()
    await waitFor(() => expect(said(UNDER_THE_PICKER)).toEqual(TRUE_NOW))
  })
})
