// A node asks a question, and while the task waits somebody adds a manual question for the same node on the board. The
// node's own question is answered next. The task used to stop again before the node's rerun could start: it stopped for
// the manual question, that question could not be dispatched because of the very rerun, and no page had a way on
// (`docs/audit-backlog.md`, 2026-12-25; v0.20.1 did the same on both databases).
//
// The rule: a task stops for a manual question once a person can act on it. While the question's node still owes another
// question its rerun, dispatching is refused, so the rerun goes first and the end of the pass stops the task. A question
// that can be dispatched still stops the task before any new work (RFC-333 T7).
//
// The same holds while the node itself is at work, or its change is being merged (2026-12-31; with real turns in
// `a-question-for-a-node-at-work.test.ts`).

import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { initialDwState, type WorkflowDefinition, type WorkflowNode } from '@agent-workflow/shared'

import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { createTaskRuntimeLifecyclePersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import type { TaskScopeOutcome } from '@/modules/task-execution/domain/taskEngine'
import {
  settleTaskScopeOutcome,
  type TaskSettlementPorts,
} from '@/modules/task-execution/engine/task/taskSettlement'
import { DatabaseHumanGateTaskLifecyclePersistence } from '@/modules/task-execution/infrastructure/humanGateTaskLifecyclePersistence'
import { createLogger } from '@/platform/logging/logger'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'

import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import {
  nodeRunFixture,
  patchClarifyRoundFixture,
  patchTaskFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
  type NodeRunFixtureSpec,
} from './helpers/model'
import {
  addManualQuestion,
  agentNode,
  ask,
  ASK,
  ASKED,
  ASKED_TOO,
  DONE,
  edge,
  IN_FLIGHT,
  lineage,
  newId,
  obligations,
  say,
  sendQuestions,
  taskTurns,
  TURNS_LIMIT,
  WRITER_THEN_ASKER,
  type Step,
  type TurnsTask,
} from './helpers/questionTurns'
import { mkQ, seedRound } from './helpers/questionDispatchFixture'
import { rejectionOf } from './helpers/rejectionOf'

/** writer → a loop around the asker, which ends once the asker says `stop` → after. */
const LOOP = (agents: Readonly<Record<string, string>>): WorkflowDefinition => {
  const flat = WRITER_THEN_ASKER(agents)
  return {
    ...flat,
    nodes: [
      ...flat.nodes,
      {
        id: 'loop',
        kind: 'wrapper-loop',
        nodeIds: ['asker', 'gate'],
        maxIterations: 4,
        exitCondition: { kind: 'port-equals', nodeId: 'asker', portName: 'out', value: 'stop' },
        outputBindings: [{ name: 'looped', bind: { nodeId: 'asker', portName: 'out' } }],
      } as unknown as WorkflowNode,
      agentNode('after', agents),
    ],
    edges: [...flat.edges, edge('e5', ['loop', 'looped'], ['after', 'doc'])],
  }
}

/** writer → middle → asker; the middle one may ask questions as well. */
const WITH_A_MIDDLE = (agents: Readonly<Record<string, string>>): WorkflowDefinition => {
  const flat = WRITER_THEN_ASKER(agents)
  return {
    ...flat,
    nodes: [
      ...flat.nodes,
      agentNode('middle', agents),
      { id: 'gate2', kind: 'clarify', title: 'Ask', clarifyMode: 'optional' } as WorkflowNode,
    ],
    edges: [
      ...flat.edges.filter((each) => each.id !== 'e2'),
      edge('e2', ['writer', 'out'], ['middle', 'doc']),
      edge('e5', ['middle', 'out'], ['asker', 'doc']),
      edge('e6', ['middle', '__clarify__'], ['gate2', 'questions']),
      edge('e7', ['gate2', 'answers'], ['middle', '__clarify_response__']),
    ],
  }
}

const ofAGroup = (mode: 'dynamic_workflow' | 'leader_worker' | 'free_collab') => ({
  workgroupId: 'group',
  workgroupConfigJson: JSON.stringify({
    workgroupId: 'group',
    workgroupName: 'group',
    mode,
    leaderMemberId: null,
    switches: { shareOutputs: true, directMessages: false, blackboard: false },
    maxRounds: 5,
    completionGate: false,
    instructions: '',
    goal: 'g',
    members: [],
  }),
})
const BY_A_GROUP: Partial<TurnsTask> = {
  generated: { ...initialDwState(), phase: 'executing' },
  columns: ofAGroup('dynamic_workflow'),
}

function realTurns(provider: ProviderHarness) {
  const start = taskTurns(provider)

  /** The workflow after its first pass, whatever that came to. */
  const afterTheFirstPass = (
    script: Readonly<Record<string, readonly Step[]>>,
    define: (agents: Readonly<Record<string, string>>) => WorkflowDefinition = WRITER_THEN_ASKER,
    written: Partial<TurnsTask> = {},
  ) => start(script, ['out'], (agents) => ({ snapshot: define(agents), ...written }))

  /** A task whose writer is done and whose asker waits for an answer. */
  async function waitingForAnAnswer(asker: readonly Step[], written: Partial<TurnsTask> = {}) {
    const f = await afterTheFirstPass({ writer: [DONE], asker }, WRITER_THEN_ASKER, written)
    expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
    return f
  }

  test(
    'the answered node runs first; then the task stops, and the manual question can be dispatched',
    async () => {
      const f = await waitingForAnAnswer([ASK, DONE, DONE])
      const question = await f.addQuestion('asker', 'Cap the retries at three')
      await f.answer()
      expect(await f.statuses('asker')).toEqual(['done', 'pending'])
      // As soon as the task goes on nobody can dispatch it, which is why a stop here led nowhere.
      expect(
        await rejectionOf(sendQuestions(f.db, f.taskId, [question], () => true)),
      ).toMatchObject(IN_FLIGHT)

      await f.goOn()
      expect(await f.statuses('asker')).toEqual(['done', 'done'])
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(await obligations(f.db, f.taskId)).toEqual(['completed'])

      await f.dispatch(question)
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect((await f.prompts('asker')).at(-1)).toContain('Cap the retries at three')
      expect(f.turns()).toEqual(['writer', 'asker', 'asker', 'asker'])
    },
    TURNS_LIMIT,
  )

  test(
    'of two manual questions for one node only the first is dispatched: it is handled, then the second',
    async () => {
      const f = await waitingForAnAnswer([ASK, DONE])
      const first = await f.addQuestion('writer', 'Name the owner')
      const second = await f.addQuestion('writer', 'Name the deadline')
      await f.dispatch(first)

      await f.goOn()
      expect((await f.statuses('writer')).slice(0, 2)).toEqual(['done', 'done'])
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(await obligations(f.db, f.taskId)).toEqual(['completed', 'completed'])

      await f.dispatch(second)
      await f.goOn()
      expect((await f.prompts('writer')).at(-1)).toContain('Name the deadline')
      expect((await f.statuses('writer')).every((status) => status === 'done')).toBe(true)
    },
    TURNS_LIMIT,
  )

  // An answer that tells the asker to stop asking does not hold the writer back before it is sent. Once it is sent, it owes
  // the writer a rerun like any other. Until 2026-12-30 it was not counted then: the rerun waited for the other question,
  // and that one could not be dispatched because of the rerun.
  test.each(['continue', 'stop'] as const)(
    'a question that somebody gave to the node is sent before the manual one, answered with “%s”: it is handled first',
    async (directive) => {
      const f = await waitingForAnAnswer([ASK, DONE, DONE])
      await f.giveTo('writer')
      const question = await f.addQuestion('writer', 'Name the owner')
      await f.answer(directive, ASKED)
      await f.dispatch(...(await f.unsent(ASKED)))

      await f.goOn()
      expect(await f.statuses('writer')).toEqual(['done', 'done'])
      expect((await f.prompts('writer')).at(-1)).toContain(ASKED)
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })

      await f.dispatch(question)
      await f.goOn()
      expect((await f.prompts('writer')).at(-1)).toContain('Name the owner')
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  // A workflow that a workgroup wrote can be resumed like any other, unlike the turns of a workgroup.
  test.each([
    ['a workflow', {}],
    ['a workflow that a group wrote', BY_A_GROUP],
  ] as const)(
    'the rerun fails (%s): the task fails with its reason, and goes on to the question once the rerun works',
    async (_, written) => {
      const f = await waitingForAnAnswer([ASK, { crash: true }, DONE, DONE], written)
      const question = await f.addQuestion('asker', 'Cap the retries at three')
      await f.answer()

      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'failed', failedNodeId: 'asker' })
      expect((await f.task()).errorSummary).toBeTruthy()
      expect(await obligations(f.db, f.taskId)).toEqual(['prepared'])
      expect(await rejectionOf(f.dispatch(question))).toMatchObject({ code: 'task-stopped' })

      await f.goOn()
      expect((await f.statuses('asker')).at(-1)).toBe('done')
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      await f.dispatch(question)
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  test(
    'a later round of a loop fails while it owes the rerun: the loop starts over, and the question is still sent',
    async () => {
      const f = await afterTheFirstPass(
        {
          writer: [DONE],
          asker: [say('go'), ASK, { crash: true }, say('stop'), say('stop')],
          after: [DONE],
        },
        LOOP,
      )
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      const question = await f.addQuestion('asker', 'Cap the retries at three')
      await f.answer()
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'failed', failedNodeId: 'loop' })

      // The new loop begins with its first round. The old second round is run by nobody any more; its answer is told to
      // the first run of the new loop, so nothing is owed any longer and the task can stop for the other question.
      await f.goOn()
      expect((await f.prompts('asker')).at(-1)).toContain('Which database?')
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(await f.cards()).toEqual({
        'Which database?': 'awaiting_confirm',
        'Cap the retries at three': 'staged',
      })
      expect(f.turns()).not.toContain('after')
      await f.dispatch(question)
      await f.goOn()
      expect((await f.prompts('asker')).at(-1)).toContain('Cap the retries at three')
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual(['writer', 'asker', 'asker', 'asker', 'asker', 'asker', 'after'])
    },
    TURNS_LIMIT,
  )

  test(
    'a question was sent in a later round of a loop and its run failed: the loop starts over, and its first run is told',
    async () => {
      const f = await afterTheFirstPass(
        {
          writer: [DONE],
          asker: [say('go'), ASK, say('go'), { crash: true }, say('stop')],
          after: [DONE],
        },
        LOOP,
      )
      const question = await f.addQuestion('asker', 'Cap the retries at three')
      await f.answer()
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      await f.dispatch(question)
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'failed', failedNodeId: 'loop' })

      await f.goOn()
      expect((await f.prompts('asker')).at(-1)).toContain('Cap the retries at three')
      expect(f.turns()).toEqual(['writer', 'asker', 'asker', 'asker', 'asker', 'asker', 'after'])
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  test(
    'the rerun asks again: the task waits for that answer, and the manual question is not lost',
    async () => {
      const f = await waitingForAnAnswer([ASK, ASK, DONE, DONE])
      const question = await f.addQuestion('asker', 'Cap the retries at three')
      await f.answer('continue')
      await f.goOn()
      expect(f.turns()).toEqual(['writer', 'asker', 'asker'])
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(await obligations(f.db, f.taskId)).toEqual(['completed'])

      // Only the second question is answered. The task may not finish past the manual one.
      await f.answer()
      await f.goOn()
      expect(f.turns()).toEqual(['writer', 'asker', 'asker', 'asker'])
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })

      await f.dispatch(question)
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect((await f.prompts('asker')).at(-1)).toContain('Cap the retries at three')
    },
    TURNS_LIMIT,
  )

  test(
    'a failed node with a question: the task stops first, and the node runs once more, with the question',
    async () => {
      const f = await afterTheFirstPass({ writer: [{ crash: true }, DONE], asker: [ASK] })
      expect(await f.task()).toMatchObject({ status: 'failed', failedNodeId: 'writer' })
      const question = await f.addQuestion('writer', 'Name the owner')

      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(f.turns()).toEqual(['writer'])

      await f.dispatch(question)
      await f.goOn()
      expect(f.turns()).toEqual(['writer', 'writer', 'asker'])
      expect((await f.prompts('writer')).at(-1)).toContain('Name the owner')
      expect((await f.statuses('writer')).at(-1)).toBe('done')
    },
    TURNS_LIMIT,
  )

  // What a node has heard and done is over, whatever becomes of a later run of it. Until 2026-12-30 the failure of a later
  // run, which only followed the node before it, was taken for one of the rerun for the first question: together with the
  // question that this run had asked for, that made two reruns at once, and the node could never be started again.
  test(
    'a question was heard long ago, and a later run of the node fails with the answer to another one: it can run again',
    async () => {
      const f = await afterTheFirstPass(
        {
          writer: [DONE, DONE, DONE],
          middle: [DONE, DONE, ask(ASKED_TOO), { crash: true }, DONE],
          asker: [ASK, DONE],
        },
        WITH_A_MIDDLE,
      )
      await f.dispatch(await f.addQuestion('middle', 'Name the owner'))
      await f.goOn()
      expect(await f.statuses('middle')).toEqual(['done', 'done'])

      await f.dispatch(await f.addQuestion('writer', 'Name the deadline'))
      await f.goOn()
      expect(await f.openQuestions()).toContain(ASKED_TOO)
      await f.giveTo('writer', ASKED_TOO)
      await f.answerOnTheBoard(ASKED_TOO)
      await f.dispatch(...(await f.unsent(ASKED_TOO)))
      await f.goOn()
      expect(await f.statuses('middle')).toEqual(['done', 'done', 'done', 'failed'])

      // The task still waits for the other answer. Behind it the failed node is started again.
      await f.answer()
      await f.goOn()
      expect(await f.statuses('middle')).toEqual(['done', 'done', 'done', 'failed', 'done'])
      expect((await f.prompts('middle')).at(-1)).toContain(ASKED_TOO)
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  test(
    'a question that can be dispatched stops the task before the rerun of another node starts',
    async () => {
      const f = await waitingForAnAnswer([ASK, DONE])
      await f.dispatch(await f.addQuestion('writer', 'Name the owner'))
      await f.addQuestion('asker', 'Cap the retries at three')

      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(await f.statuses('writer')).toEqual(['done', 'pending'])
      expect(f.turns()).toEqual(['writer', 'asker'])
    },
    TURNS_LIMIT,
  )

  test(
    'a question for the node before the answered one goes first, and the answer is not lost',
    async () => {
      const f = await waitingForAnAnswer([ASK, DONE])
      const question = await f.addQuestion('writer', 'Name the owner')
      await f.answer()

      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(await f.statuses('asker')).toEqual(['done', 'pending'])
      expect(f.turns()).toEqual(['writer', 'asker'])

      await f.dispatch(question)
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect((await f.prompts('writer')).at(-1)).toContain('Name the owner')
    },
    TURNS_LIMIT,
  )
}

type RunStatus = 'pending' | 'running' | 'done' | 'failed' | 'canceled' | 'interrupted'

type MergeState = NodeRunFixtureSpec['mergeState']

function rule(provider: ProviderHarness) {
  async function seed(
    taskStatus: 'awaiting_human' | 'failed' = 'awaiting_human',
    columns: TurnsTask['columns'] = {},
  ) {
    const db = provider.db
    const taskId = newId()
    const workflowId = newId()
    const definition = JSON.stringify(WRITER_THEN_ASKER({ writer: 'a1', asker: 'a2' }))
    await workflowFixture(db, { id: workflowId, name: 'wf', definition })
    await taskFixture(db, {
      id: taskId,
      name: 'rule',
      workflowId,
      workflowSnapshot: definition,
      repoPath: '/tmp/aw-manual-owed',
      worktreePath: '',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: taskStatus,
      inputs: '{}',
      startedAt: Date.now(),
      ...lineage(taskId),
      ...columns,
    })
    const addRun = async (nodeId: string, status: RunStatus, mergeState: MergeState = null) => {
      const id = newId()
      await nodeRunFixture(db, {
        id,
        taskId,
        nodeId,
        status,
        mergeState,
        retryIndex: 0,
        iteration: 0,
      })
      return id
    }
    /** A question already dispatched to the node; `run` is the rerun that takes it, null when none has yet. */
    const addDispatched = async (nodeId: string, run: string | null) => {
      const { taskQuestions } = tablesOf(db)
      const now = Date.now()
      await insertOne(db, taskQuestions, {
        id: newId(),
        taskId,
        originNodeRunId: newId(),
        questionId: 'q1',
        questionTitle: 'q1',
        sourceKind: 'self',
        roleKind: 'self',
        iteration: 0,
        loopIter: 0,
        defaultTargetNodeId: nodeId,
        overrideTargetNodeId: null,
        sealedAt: now,
        sealedBy: 'u1',
        dispatchedAt: now,
        dispatchedBy: 'u1',
        triggerRunId: run,
        createdAt: now,
        updatedAt: now,
      })
    }
    const status = async () => (await readTaskFixtures(db, { id: taskId }))[0]?.status ?? null
    const runtimeLifecycle = createTaskRuntimeLifecyclePersistence(db, {
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    })
    const persistence = new DatabaseHumanGateTaskLifecyclePersistence(db, runtimeLifecycle, {
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    })
    return {
      db,
      taskId,
      addRun,
      addDispatched,
      check: async (dueOnly: boolean) => {
        await patchTaskFixture(db, { id: taskId }, { status: 'running' })
        const result = await persistence.settleManualQuestionParks({
          taskId,
          now: Date.now(),
          dueOnly,
        })
        const [task] = await readTaskFixtures(db, { id: taskId })
        expect(task?.status).toBe(result.parked ? 'awaiting_human' : 'running')
        return { parked: result.parked, consumed: result.operationIds.length }
      },
      /** What the end of a pass with this outcome makes of the task and of the obligation. */
      settle: async (outcome: TaskScopeOutcome, failureIsFinal = false) => {
        await patchTaskFixture(db, { id: taskId }, { status: 'running' })
        const log = createLogger('manual-question-settle')
        await settleTaskScopeOutcome(
          {
            taskId,
            log,
            settlementLog: log,
            execution: undefined,
            signal: undefined,
            reviewMutation: { run: async (work: () => Promise<void>) => work() },
            persistence: {
              humanGateLifecycle: persistence,
              runtimeLifecycle,
              drive: { findStatus: status },
            },
          } as unknown as TaskSettlementPorts,
          outcome,
          failureIsFinal,
        )
        return [await status(), ...(await obligations(db, taskId))]
      },
    }
  }
  const LEFT = { parked: false, consumed: 0 }
  const STOPPED = { parked: true, consumed: 1 }

  test('the end of the pass takes the obligation that the start left', async () => {
    const f = await seed()
    await f.addRun('writer', 'done')
    await f.addDispatched('writer', await f.addRun('writer', 'pending'))
    await addManualQuestion(f.db, f.taskId, 'writer', 'x')
    expect(await f.check(true)).toEqual(LEFT)
    expect(await obligations(f.db, f.taskId)).toEqual(['prepared'])
    expect(await f.check(false)).toEqual(STOPPED)
    expect(await obligations(f.db, f.taskId)).toEqual(['completed'])
  })

  // While the node still owes its rerun, only the end of the task stops for the question. Every other outcome keeps the
  // task's own state, and the obligation, for the pass that can act on it.
  const DETAIL = { nodeId: 'writer', summary: 's', message: 'm' }
  test.each([
    [{ kind: 'failed', detail: DETAIL }, 'failed', 'prepared'],
    [{ kind: 'awaiting_review' }, 'awaiting_review', 'prepared'],
    [{ kind: 'awaiting_human' }, 'awaiting_human', 'prepared'],
    [{ kind: 'canceled', detail: DETAIL }, 'canceled', 'prepared'],
    [{ kind: 'ok' }, 'awaiting_human', 'completed'],
  ] as const)(
    'the pass came to %j while the rerun is owed',
    async (outcome, status, obligation) => {
      const f = await seed()
      await f.addRun('writer', 'done')
      await f.addDispatched('writer', await f.addRun('writer', 'failed'))
      await addManualQuestion(f.db, f.taskId, 'writer', 'x')
      expect(await f.settle(outcome as TaskScopeOutcome)).toEqual([status, obligation])
    },
    60_000,
  )

  // Nobody can resume a workgroup that failed, so its failure is an end like any other. Stopped, it repeats the turn.
  test('the pass of a workgroup failed while the rerun is owed: the task stops', async () => {
    const f = await seed()
    await f.addRun('writer', 'done')
    await f.addDispatched('writer', await f.addRun('writer', 'failed'))
    const failed: TaskScopeOutcome = { kind: 'failed', detail: DETAIL }
    await addManualQuestion(f.db, f.taskId, 'writer', 'x')
    expect(await f.settle(failed, true)).toEqual(['awaiting_human', 'completed'])
    // With nothing on the board it fails like every other task.
    expect(await f.settle(failed, true)).toEqual(['failed', 'completed'])
  })

  test.each([
    [{ kind: 'failed', detail: DETAIL }],
    [{ kind: 'awaiting_review' }],
    [{ kind: 'awaiting_human' }],
    [{ kind: 'ok' }],
  ] as const)(
    'the pass came to %j and the question can be sent: the task stops for it',
    async (outcome) => {
      const f = await seed()
      await f.addRun('writer', 'done')
      await addManualQuestion(f.db, f.taskId, 'writer', 'x')
      expect(await f.settle(outcome as TaskScopeOutcome)).toEqual(['awaiting_human', 'completed'])
    },
    60_000,
  )

  test('a run that waits for another reason does not hold the question back: it can be dispatched at once', async () => {
    const f = await seed()
    await f.addRun('writer', 'done')
    await f.addRun('writer', 'pending')
    await addManualQuestion(f.db, f.taskId, 'writer', 'x')
    expect(await f.check(true)).toEqual(STOPPED)
  })

  test.each([
    ['pending', LEFT],
    ['failed', LEFT],
    ['interrupted', LEFT],
    ['done', STOPPED],
  ] as const)('the rerun of a dispatched question is %s', async (status, outcome) => {
    const f = await seed()
    await f.addRun('writer', 'done')
    await f.addDispatched('writer', await f.addRun('writer', status))
    await addManualQuestion(f.db, f.taskId, 'writer', 'x')
    expect(await f.check(true)).toEqual(outcome)
  })

  test('a dispatched question that no run has taken yet blocks the next one, so it does not stop the task', async () => {
    const f = await seed()
    await f.addRun('writer', 'done')
    await f.addDispatched('writer', null)
    await addManualQuestion(f.db, f.taskId, 'writer', 'x')
    expect(await f.check(true)).toEqual(LEFT)
  })

  test('a failed node that owes no answer stops the task: its question can be dispatched at once', async () => {
    const f = await seed('failed')
    await f.addRun('writer', 'failed')
    await addManualQuestion(f.db, f.taskId, 'writer', 'x')
    expect(await f.check(true)).toEqual(STOPPED)
  })

  test('the node that counts is where the question goes now; other nodes do not hold it back', async () => {
    const f = await seed()
    await f.addRun('writer', 'done')
    await f.addRun('asker', 'done')
    await f.addDispatched('asker', await f.addRun('asker', 'pending'))
    const question = await addManualQuestion(f.db, f.taskId, 'writer', 'x')
    const { taskQuestions } = tablesOf(f.db)
    await f.db
      .update(taskQuestions)
      .set({ overrideTargetNodeId: 'asker' })
      .where(eq(taskQuestions.id, question))
    expect(await f.check(true)).toEqual(LEFT)
    await f.db
      .update(taskQuestions)
      .set({ overrideTargetNodeId: 'writer' })
      .where(eq(taskQuestions.id, question))
    expect(await f.check(true)).toEqual(STOPPED)
  })

  // Such a question cannot be sent (2026-12-31). Stopped for it, the task would have no way out once the service has started
  // anew: nobody goes on with the merge that the question waits for, and the task would stop again each time before it did.
  test.each([
    ['running', 'isolating', LEFT],
    ['running', 'none', LEFT],
    // Its agent has outlived the service that started it.
    ['pending', 'isolating', LEFT],
    ['done', 'isolating', LEFT],
    ['done', 'pending-merge', LEFT],
    // It has not begun yet: it takes the question along.
    ['pending', 'none', STOPPED],
    // Nothing is at work there any more.
    ['done', 'merged', STOPPED],
    ['done', 'conflict-human', STOPPED],
    ['done', 'merge-failed', STOPPED],
    ['interrupted', 'isolating', STOPPED],
  ] as const)(
    'the last run of the node is %s, and the state of its merge: %s',
    async (status, change, outcome) => {
      const f = await seed()
      await f.addRun('writer', 'done', 'merged')
      await f.addRun('writer', status, change === 'none' ? null : change)
      await addManualQuestion(f.db, f.taskId, 'writer', 'x')
      expect(await f.check(true)).toEqual(outcome)
      // Whatever it is, the task does not end without the person having been asked for it.
      expect(await f.check(false)).toEqual(outcome === LEFT ? STOPPED : LEFT)
    },
  )

  test('a node that has asked something is not at work: its question can be dispatched at once', async () => {
    const f = await seed()
    const run = await f.addRun('writer', 'done', 'isolating')
    const { roundId } = await seedRound(f.db, f.taskId, 'self', [mkQ('q1')], {
      status: 'awaiting_human',
    })
    await patchClarifyRoundFixture(f.db, { id: roundId }, { askingNodeRunId: run })
    await addManualQuestion(f.db, f.taskId, 'writer', 'x')
    expect(await f.check(true)).toEqual(STOPPED)
  })

  // The members of a group share a node, and each has turns of its own: nobody waits for the turn of another one.
  test.each([
    ['dynamic_workflow', LEFT],
    ['leader_worker', STOPPED],
    ['free_collab', STOPPED],
  ] as const)('a node of a group is at work (%s)', async (mode, outcome) => {
    const f = await seed('awaiting_human', ofAGroup(mode))
    await f.addRun('writer', 'running', 'isolating')
    await addManualQuestion(f.db, f.taskId, 'writer', 'x')
    expect(await f.check(true)).toEqual(outcome)
  })

  test('one question can wait while another stops the task', async () => {
    const f = await seed()
    await f.addRun('writer', 'done')
    await f.addRun('asker', 'done')
    await f.addDispatched('asker', await f.addRun('asker', 'pending'))
    await addManualQuestion(f.db, f.taskId, 'asker', 'later')
    await addManualQuestion(f.db, f.taskId, 'writer', 'now')
    expect(await f.check(true)).toEqual(STOPPED)
    expect((await obligations(f.db, f.taskId)).sort()).toEqual(['completed', 'prepared'])
  })
}

describeEachProvider('a manual question waits for the run its node owes', (provider) => {
  describe('real turns', () => realTurns(provider))
  describe('the rule', () => rule(provider))
})
