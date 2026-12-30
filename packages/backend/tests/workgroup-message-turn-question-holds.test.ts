// A member of a workgroup without a leader asks a person something in a turn on a message, which works on no card.
//
// 2026-12-25, seen on a running service (`docs/audit-backlog.md`): the task ended right after the question, which was
// called off with it. Whether such a group was done was told from its cards alone, and while it plans nobody has put one
// on the list yet. With a confirmation, that opened instead, and a question cannot be answered under it.
//
// The rule: with no turn at work and nothing to hand out, the group waits as long as a member that is still in it has
// asked in a turn on a message and has not been given the answer. The room says `clarify-or-delivery`, or
// `unsent-question` once an answer lies on the board that somebody would hear.
//
// Here the turns really run and a person acts through the room and the board; two parts need no real turns: what the
// group comes to in a given state, and what a person does between two steps of the engine. What needs the entries of the
// application (the state the task has to be in for an answer, stopping the service, a change of the roster) is in
// `workgroup-message-turn-question-in-the-room.test.ts`.
import { describe, expect, test } from 'bun:test'
import {
  buildBatchShardKey,
  buildMsgShardKey,
  NEW_CLARIFY_TRIGGER_CAUSES,
  type WorkgroupAssignment,
  type WorkgroupAssignmentStatus,
} from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'

import { buildClarifyQueueContext } from '@/modules/collaboration/infrastructure/clarify/queue'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import type {
  WorkgroupTurnHostRequest,
  WorkgroupTurnHostResult,
} from '@/modules/task-execution/application/ports/workgroupTurnsOperations'
import { createWorkgroupTaskRoomCommands } from '@/modules/task-execution/application/workgroup/taskRoomCommands'
import {
  createWorkgroupTurnsOperations,
  decideWorkgroupOutcome,
  deriveWakeSet,
} from '@/modules/task-execution/engine/task/workgroup/workgroupTurns'
import { createHumanGatePersistenceParticipantInTx } from '@/modules/task-execution/infrastructure/humanGatePersistenceParticipant'
import { createWorkgroupTaskRoomTransactionRunner } from '@/modules/task-execution/infrastructure/workgroupTaskRoom'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { createLogger } from '@/platform/logging/logger'
import { tablesOf } from '@/platform/persistence/sessionTables'

import { autoDispatchClarifyRound, createClarifyRound } from './helpers/clarifyUseCases'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import {
  nodeRunFixture,
  patchNodeRunFixture,
  patchTaskFixture,
  readNodeRunFixtures,
  readTaskFixtures,
} from './helpers/model'
import { freshTaskId, mkQ, seedTask } from './helpers/questionDispatchFixture'
import {
  groupConfig,
  groupTask,
  HAND_OUT,
  LEADER,
  MEMBER,
  PERSON_IN_THE_ROOM,
  questionGroup,
  TASK,
  TASK_DONE,
  WAIT,
  WORK,
  type GroupOptions,
} from './helpers/questionGroup'
import {
  answersTo,
  ask,
  ASK,
  ASK_TWO,
  ASKED,
  ASKED_TOO,
  ASKING_PERSON,
  newId,
  seedAgent,
  sendQuestions,
  storeAnswers,
  TURNS_LIMIT,
  type Step,
} from './helpers/questionTurns'
import { listTaskQuestions } from './helpers/questionUseCases'
import { testTaskCommandContext } from './helpers/taskCommandContext'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { roomNotes, testWorkgroupTaskRoomDependencies } from './helpers/workgroupTaskRoom'
import {
  composeTestWorkgroupTurnsPersistence,
  noEarlierAnswers,
  questionsOf,
} from './helpers/workgroupTurns'
import { wakeSnapshotOf, type LegacyWakeInput } from './helpers/workgroupWake'

/** What the room is told when the members have come to the end by themselves. */
const endings = (notes: readonly string[]) =>
  notes.filter((note) => note.startsWith('freeCollabConverged'))

describe('what a workgroup without a leader comes to when no turn is due', () => {
  const free = groupConfig({ writer: 'a1', checker: 'a2' }, false, { mode: 'free_collab' })
  const card = (status: WorkgroupAssignmentStatus): WorkgroupAssignment => ({
    id: status,
    taskId: 't1',
    round: 0,
    source: 'self_claim',
    createdByRunId: null,
    createdByUserId: null,
    assigneeMemberId: status === 'open' ? null : 'writer',
    title: status,
    briefMd: '',
    status,
    nodeRunId: null,
    resultMessageId: null,
    dedupKey: null,
    createdAt: 1,
    updatedAt: 1,
  })
  const IDLE = {
    leaderRunning: false,
    runningAssignmentIds: new Set<string>(),
    messageTurnMemberIds: new Set<string>(),
  }
  const UNDECIDED = { declaredDone: false, awaitingConfirmation: false, rejected: false }
  /** Both members have had a turn, unless the case says otherwise. */
  const outcomeOf = async (standing: Partial<LegacyWakeInput>) => {
    const { snapshot, inflight } = await wakeSnapshotOf({
      config: free,
      assignments: [],
      messages: [],
      cursors: new Map(),
      inFlight: IDLE,
      budgetUsed: 2,
      gate: UNDECIDED,
      ...standing,
    })
    return decideWorkgroupOutcome(snapshot, inflight, deriveWakeSet(snapshot, inflight))
  }
  const WAITS = { kind: 'awaiting-human', reason: 'clarify-or-delivery' } as const
  const asked = { messageTurnAskerIds: ['checker'] }

  test.each([
    ['a task that is done', [card('done'), card('open')], 'max-rounds-wrapup'],
    ['nothing done', [card('open')], 'max-rounds'],
    ['a card that waits for a person', [card('open'), card('awaiting_human')], 'max-rounds'],
  ] as const)(
    'its rounds are used up, with %s: it waits for the answer before it says so',
    async (_with, assignments, reason) => {
      const spent = { assignments, budgetUsed: free.maxRounds }
      expect(await outcomeOf(spent)).toMatchObject({ reason })
      expect(await outcomeOf({ ...spent, ...asked })).toEqual(WAITS)
    },
  )

  test('it does not wait for a member who has left', async () => {
    expect(await outcomeOf(asked)).toEqual(WAITS)
    expect(await outcomeOf({ messageTurnAskerIds: ['gone'] })).toEqual({ kind: 'done' })
    // Somebody else who asked is still waited for.
    expect(await outcomeOf({ messageTurnAskerIds: ['gone', 'checker'] })).toEqual(WAITS)
  })

  test('a turn is at work: it neither waits nor ends', async () => {
    const atWork = { inFlight: { ...IDLE, messageTurnMemberIds: new Set(['writer']) } }
    expect(await outcomeOf({ ...atWork, ...asked })).toEqual({ kind: 'running' })
  })

  test('its confirmation is open: the person decides first', async () => {
    const open = { gate: { ...UNDECIDED, awaitingConfirmation: true } }
    expect(await outcomeOf({ ...open, ...asked })).toEqual({ kind: 'awaiting-gate' })
  })

  test('where there is a leader, the leader says when the work is done', async () => {
    const agents = { lead: 'a0', checker: 'a2' }
    const declared = { ...UNDECIDED, declaredDone: true }
    for (const [standing, outcome] of [
      [{ config: groupConfig(agents, false), gate: declared }, 'done'],
      [{ config: groupConfig(agents, true), gate: declared }, 'awaiting-gate'],
      [{ config: groupConfig(agents, false) }, 'leader-nudge'],
    ] as const) {
      expect(await outcomeOf(standing)).toEqual({ kind: outcome })
      expect(await outcomeOf({ ...standing, ...asked })).toEqual({ kind: outcome })
    }
  })
})

function cases(provider: ProviderHarness) {
  const group = questionGroup(provider)
  /** Members without a leader, the writer first, and no confirmation. */
  const together = (options: GroupOptions) => group([], false, { mode: 'free_collab', ...options })

  const WAITS = {
    status: 'awaiting_human',
    pauseReason: 'clarify-or-delivery',
    canConfirm: false,
    summary: null,
  }
  const UNSENT = { ...WAITS, pauseReason: 'unsent-question' }
  const ASKS_TOO = ask(ASKED_TOO)
  const TWO_TASKS: Step = {
    output: {
      wg_tasks_add: JSON.stringify(['alpha', 'beta'].map((title) => ({ title, brief: 'do it' }))),
    },
  }
  type Group = Awaited<ReturnType<typeof group>>
  /** How many turns of the members were told the answer to this question. */
  const told = async (f: Group, title: string) =>
    (await f.prompts(MEMBER)).filter((prompt) => prompt.includes(title)).length

  test(
    'a member asks while it plans: the group waits, and ends once the member has its answer',
    async () => {
      const f = await together({ writer: [ASK, WORK] })
      expect(await f.page()).toEqual(WAITS)
      expect(await f.openQuestions()).toEqual([ASKED])
      expect(endings(await f.notes())).toEqual([])

      await f.answered()
      expect(await told(f, ASKED)).toBe(1)
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(endings(await f.notes())).toHaveLength(1)
      expect(f.turns()).toEqual(['writer', 'writer'])
    },
    TURNS_LIMIT,
  )

  test(
    'another member puts a task on the list and does it: the group still waits',
    async () => {
      const f = await together({ writer: [TASK, TASK_DONE], checker: [ASK, WORK] })
      expect(await f.tasks()).toEqual({ alpha: 'done' })
      expect(await f.page()).toEqual(WAITS)
      expect(await f.openQuestions()).toEqual([ASKED])

      await f.answered()
      expect(await told(f, ASKED)).toBe(1)
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  test(
    'the member that waits for its answer does a task meanwhile: the group still waits',
    async () => {
      const f = await together({ writer: [ASK, TASK_DONE, WORK], checker: [TASK] })
      expect(f.turns().filter((agent) => agent === 'writer')).toHaveLength(2)
      expect(await f.tasks()).toEqual({ alpha: 'done' })
      expect(await f.page()).toEqual(WAITS)
      expect(await f.openQuestions()).toEqual([ASKED])

      await f.answered()
      expect(await told(f, ASKED)).toBe(1)
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  test(
    'a member asks in the turn on what another one wrote to it: the group waits as well',
    async () => {
      const WRITES: Step = {
        output: { wg_messages: JSON.stringify([{ to: 'checker', body: 'Which one is it?' }]) },
      }
      const f = await together({ writer: [WRITES], checker: [WORK, ASK, WORK] })
      expect(f.turns().filter((agent) => agent === 'checker')).toHaveLength(2)
      expect(await f.page()).toEqual(WAITS)
      expect(await f.openQuestions()).toEqual([ASKED])

      await f.answered()
      expect(await told(f, ASKED)).toBe(1)
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  test(
    'a question about a task is answered first: the group still waits for the other one',
    async () => {
      const f = await together({ writer: [TASK, ASK, TASK_DONE], checker: [ASKS_TOO, WORK] })
      expect((await f.openQuestions()).sort()).toEqual([ASKED, ASKED_TOO])

      await f.answered('continue', ASKED)
      expect(await f.tasks()).toEqual({ alpha: 'done' })
      expect(await f.page()).toEqual(WAITS)
      expect(await f.openQuestions()).toEqual([ASKED_TOO])

      await f.answered()
      expect(await told(f, ASKED_TOO)).toBe(1)
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  test(
    'one of two questions of a turn is answered and sent: the member goes on, and the group waits for the other',
    async () => {
      const f = await together({ writer: [ASK_TWO, WORK, WORK] })
      await f.answerOnTheBoard(ASKED)
      await f.dispatch(...(await f.unsent(ASKED)))
      await f.goOn()
      expect(await told(f, ASKED)).toBe(1)
      expect(await f.page()).toEqual(WAITS)
      expect(await f.openQuestions()).toEqual([ASKED_TOO])

      await f.answered()
      expect(await told(f, ASKED_TOO)).toBe(1)
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  test(
    'somebody writes in the room, but nobody is called: the group stops again without another turn',
    async () => {
      const f = await together({ writer: [ASK, WORK] })
      await f.say('thanks')
      expect(await f.page()).toEqual(WAITS)
      expect(await f.openQuestions()).toEqual([ASKED])
      expect(f.turns()).toEqual(['writer'])
    },
    TURNS_LIMIT,
  )

  test(
    'the answer lies on the board: the group waits for it to be sent, and says so',
    async () => {
      const f = await together({ writer: [ASK, WORK] })
      await f.answerOnTheBoard()
      await f.say('thanks')
      expect(await f.page()).toEqual(UNSENT)
      expect(await f.openQuestions()).toEqual([])
      expect(f.turns()).toEqual(['writer'])

      await f.sendAll()
      expect(await told(f, ASKED)).toBe(1)
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  // Storing an answer does not make the group look again; what somebody writes does.
  test(
    'one answer lies on the board and another question is open: the group names the answer first, then the question',
    async () => {
      const f = await together({ writer: [ASK, WORK], checker: [ASKS_TOO, WORK] })
      await f.answerOnTheBoard(ASKED)
      await f.say('thanks')
      expect(await f.page()).toEqual(UNSENT)
      expect(await f.openQuestions()).toEqual([ASKED_TOO])

      await f.dispatch(...(await f.unsent(ASKED)))
      await f.goOn()
      expect(await told(f, ASKED)).toBe(1)
      expect(await f.page()).toEqual(WAITS)
      expect(await f.openQuestions()).toEqual([ASKED_TOO])

      await f.answered()
      expect(await told(f, ASKED_TOO)).toBe(1)
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  test(
    'its rounds are used up and nothing is done: it does not fail before the member has its answer',
    async () => {
      const f = await together({ writer: [TASK], checker: [ASK, WORK], maxRounds: 2 })
      await f.answerOnTheBoard()
      await f.say('thanks')
      expect(await f.page()).toEqual(UNSENT)
      expect(await f.notes()).not.toContain('maxRoundsFailed')
      expect(await f.tasks()).toEqual({ alpha: 'open' })

      await f.sendAll()
      expect(await told(f, ASKED)).toBe(1)
      expect(await f.task()).toMatchObject({ status: 'failed' })
      expect(await f.notes()).toContain('maxRoundsFailed')
      expect(await f.tasks()).toEqual({ alpha: 'canceled' })
    },
    TURNS_LIMIT,
  )

  test(
    'its rounds are used up and part of the work is done: it asks to look at that only once the member has its answer',
    async () => {
      const f = await together({
        writer: [TWO_TASKS, TASK_DONE],
        checker: [ASK, WORK],
        maxRounds: 3,
      })
      const states = async () => Object.values(await f.tasks()).sort()
      await f.answerOnTheBoard()
      await f.say('thanks')
      expect(await f.page()).toEqual(UNSENT)
      expect(await states()).toEqual(['done', 'open'])

      await f.sendAll()
      expect(await told(f, ASKED)).toBe(1)
      expect(await f.page()).toEqual({ ...WAITS, pauseReason: 'max-rounds-wrapup' })
      expect(await states()).toEqual(['done', 'open'])
      expect(await f.notes()).not.toContain('maxRoundsFailed')
    },
    TURNS_LIMIT,
  )

  // The two groups below stop for a card, as before; an answer on the board does not change what they say.
  test(
    'only a card waits, and its answer lies on the board: the group says what it said before',
    async () => {
      const f = await together({ writer: [TASK, ASK, TASK_DONE] })
      await f.answerOnTheBoard()
      await f.say('thanks')
      expect(await f.page()).toEqual(WAITS)
      expect(await f.tasks()).toEqual({ alpha: 'awaiting_human' })
      expect(f.turns()).toEqual(['writer', 'writer'])
    },
    TURNS_LIMIT,
  )

  test(
    'the same with a leader that neither ends the work nor hands any out',
    async () => {
      const f = await group([HAND_OUT('alpha'), WAIT], false, { writer: [ASK, WORK] })
      await f.answerOnTheBoard()
      await f.say('thanks')
      expect(await f.page()).toEqual(WAITS)
      expect(await f.tasks()).toEqual({ alpha: 'awaiting_human' })
      expect(f.turns()).toEqual(['lead', 'writer', 'lead'])
    },
    TURNS_LIMIT,
  )
}

describeEachProvider('a question from a turn on a message', cases)

// The turns are stand-ins here, or left out, so that a person can act between two steps of the engine. The questions, the
// answers and everything the engine writes are real.
describeEachProvider('a question from a turn on a message, as the engine reads it', (provider) => {
  const QUESTION = 'release-strategy'
  const { title: TITLE } = mkQ(QUESTION)
  const NOTED = { wg_result: JSON.stringify({ summary: 'noted' }) }
  const DECIDED = { wg_decision: JSON.stringify({ action: 'done', summary: 'written' }) }
  const HANDED_OUT = {
    wg_decision: JSON.stringify({ action: 'continue' }),
    wg_assignments: JSON.stringify([{ member: 'writer', title: 'alpha', brief: 'do it' }]),
  }
  const log = createLogger('message-turn-question-test')

  /** A group at work that has had no turn yet. `asks`: a turn that has ended asks a person something. */
  async function groupAtWork(agentNames: readonly string[], completionGate: boolean) {
    const { db } = provider
    const taskId = freshTaskId()
    await seedTask(db, taskId)
    const agents: Record<string, string> = {}
    for (const name of agentNames) agents[name] = await seedAgent(db, name, [])
    const mode = agentNames.includes('lead') ? 'leader_worker' : 'free_collab'
    const task = groupTask(groupConfig(agents, completionGate, { mode }))
    await patchTaskFixture(
      db,
      { id: taskId },
      { status: 'running', workflowSnapshot: JSON.stringify(task.snapshot), ...task.columns },
    )
    const { historyRestrictions, content } = epoch2RuntimeTestPorts(db)
    return {
      db,
      taskId,
      definition: task.snapshot,
      store: composeTestWorkgroupTurnsPersistence(db),
      asks: (
        run: Readonly<{ id: string; nodeId: string; shardKey: string | null }>,
        ...questionIds: readonly string[]
      ) =>
        createClarifyRound({
          taskExecutionParticipants,
          taskRolePolicy: composeCollaborationTaskRolePolicy(),
          taskLock: createHumanGatePersistenceParticipantInTx,
          historyRestrictions,
          content,
          db,
          taskId,
          kind: 'self',
          askingNodeId: run.nodeId,
          askingNodeRunId: run.id,
          askingShardKey: run.shardKey,
          intermediaryNodeId: '__wg_clarify__',
          questions: questionIds.map(mkQ),
          iteration: 0,
        }),
    }
  }

  type AtWork = Awaited<ReturnType<typeof groupAtWork>>
  type Run = Awaited<ReturnType<typeof readNodeRunFixtures>>[number]
  /** The turns are played by `turn`, which is given the run and the answers that a real one would be told. */
  const hostOf = (
    { db, taskId, definition }: AtWork,
    turn: (run: Run, told: string) => Promise<WorkgroupTurnHostResult>,
  ) => ({
    ...noEarlierAnswers,
    ...questionsOf(db, taskId),
    async runHost({ nodeId, nodeRunId }: WorkgroupTurnHostRequest) {
      const [run] = await readNodeRunFixtures(db, { id: nodeRunId })
      const answers = await buildClarifyQueueContext({
        taskExecutionParticipants,
        db,
        taskId,
        definition,
        consumerNodeId: nodeId,
        dispatchedRunId: nodeRunId,
        shardKey: run!.shardKey,
        iteration: 0,
        envelopeNonce: run!.envelopeNonce ?? '',
      })
      return await turn(run!, answers?.block ?? '')
    },
  })

  test('who asked on a message is owed the answer until it is sent; a card or the leader shows the other questions', async () => {
    const f = await groupAtWork(['lead', 'writer', 'checker'], false)
    const asks = async (nodeId: string, shardKey: string | null, questionId: string) => {
      const id = newId()
      const turn = { id, taskId: f.taskId, nodeId, shardKey, wgRound: 1 }
      await nodeRunFixture(f.db, { ...turn, status: 'done' })
      return await f.asks({ id, nodeId, shardKey }, questionId)
    }
    const owed = async () => (await f.store.load(f.taskId))?.messageTurnAskerIds
    expect(await owed()).toEqual([])
    const onMessage = await asks(MEMBER, buildMsgShardKey('writer', '0'), QUESTION)
    await asks(MEMBER, buildBatchShardKey('checker', ['one', 'two']), 'about-two-cards')
    await asks(MEMBER, 'three', 'about-one-card')
    await asks(LEADER, null, 'by-the-leader')
    expect(await owed()).toEqual(['writer'])

    await asks(MEMBER, buildMsgShardKey('checker', '0'), 'by-another-member')
    expect(await owed()).toEqual(['writer', 'checker'])

    await storeAnswers(f.db, onMessage.intermediaryNodeRunId, [{ id: QUESTION }])
    expect(await owed()).toEqual(['writer', 'checker'])

    const board = await listTaskQuestions(f.db, taskExecutionParticipants, f.taskId)
    const cards = board.filter((card) => card.questionTitle === TITLE)
    expect(cards.map((card) => card.phase)).toEqual(['staged'])
    await sendQuestions(
      f.db,
      f.taskId,
      cards.map((card) => card.id),
    )
    expect(await owed()).toEqual(['checker'])
  })

  // An answer is stored first and sent right after it. The task already waits while the turn that asked is still being
  // wound up, so the engine may read the group in between, and decide on what it read after the answer has gone out.
  for (const completionGate of [false, true])
    for (const sent of ['before', 'after'] as const)
      test(`an answer is stored when the group looks, and sent ${sent} it decides (${completionGate ? 'with' : 'without'} a confirmation): it comes to its end only once the member has gone on`, async () => {
        const f = await groupAtWork(['writer'], completionGate)
        const { db, taskId } = f
        const asked = Promise.withResolvers<{ readonly intermediaryNodeRunId: string }>()
        const turnMayEnd = Promise.withResolvers<void>()
        const looked = Promise.withResolvers<void>()
        const answerSent = Promise.withResolvers<void>()
        let answerStored = false
        const engine = createWorkgroupTurnsOperations({
          ...f.store,
          async load(id) {
            const snapshot = await f.store.load(id)
            if (answerStored) {
              answerStored = false
              looked.resolve()
              if (sent === 'before') await answerSent.promise
            }
            return snapshot
          },
        })
        const told: string[] = []
        const host = hostOf(f, async (run, answers) => {
          told.push(answers)
          await patchNodeRunFixture(db, { id: run.id }, { status: 'done' })
          if (told.length > 1) return { status: 'done', outputs: NOTED }
          asked.resolve(await f.asks(run, QUESTION))
          await turnMayEnd.promise
          return { status: 'awaiting', outputs: {} }
        })
        const drive = () => engine.drive({ taskId, log, host })

        const firstDrive = drive()
        const round = await Promise.race([
          asked.promise,
          firstDrive.then(() => Promise.reject(new Error('the group stopped before it asked'))),
        ])
        await autoDispatchClarifyRound({
          taskExecutionParticipants,
          db,
          memoryDistillEnqueuer: { enqueue: async () => null },
          originNodeRunId: round.intermediaryNodeRunId,
          answers: answersTo([{ id: QUESTION }]),
          directive: 'continue',
          actor: ASKING_PERSON,
          async afterSealCommit() {
            answerStored = true
            turnMayEnd.resolve()
            await Promise.race([looked.promise, firstDrive])
            if (sent === 'after') await firstDrive
          },
        })
        answerSent.resolve()
        expect(await firstDrive).toMatchObject({
          kind: 'awaiting_human',
          detail: { message: sent === 'before' ? 'clarify-or-delivery' : 'unsent-question' },
        })
        expect(await roomNotes(db, taskId)).toEqual([])

        expect(await drive()).toMatchObject({ kind: completionGate ? 'awaiting_review' : 'ok' })
        expect(told).toHaveLength(2)
        expect(told[0]).not.toContain(TITLE)
        expect(told[1]).toContain(TITLE)
        expect([...(await roomNotes(db, taskId))].sort()).toEqual(
          completionGate
            ? ['completionGateWaiting', 'freeCollabConvergedEmpty']
            : ['freeCollabConvergedEmpty'],
        )
      })

  // After a broken stream, or a reply that does not follow the protocol, the engine repeats a turn by itself. A person may
  // send the next answer for that turn just before. It brings a run, and the engine leaves the turn to that one: with a
  // repeat beside it, a group came to no end at all. The run is also told what a failed one had been told; one that is
  // done counts as having heard it, whatever its reply was worth.
  test.each([
    {
      what: 'the stream of a turn on a message breaks',
      agents: ['writer'],
      asker: MEMBER,
      ends: {
        status: 'failed',
        outputs: {},
        failureCode: 'runtime-stream-interrupted',
        errorMessage: 'the stream broke',
      },
      hears: ['first', 'second'],
    },
    {
      what: 'a member says nothing about its card',
      agents: ['lead', 'writer'],
      asker: MEMBER,
      ends: { status: 'done', outputs: {} },
      hears: ['second'],
    },
    {
      what: 'the leader decides nothing',
      agents: ['lead', 'writer'],
      asker: LEADER,
      ends: { status: 'done', outputs: {} },
      hears: ['second'],
    },
  ] as const)(
    '$what, and the next answer is sent before the engine repeats the turn: only the run with that answer goes on',
    async ({ agents, asker, ends, hears }) => {
      const f = await groupAtWork(agents, false)
      const { db, taskId } = f
      const asked = ['first', 'second'] as const
      let originNodeRunId = ''
      const send = async (questionId: (typeof asked)[number]) => {
        await storeAnswers(db, originNodeRunId, [{ id: questionId }])
        const board = await listTaskQuestions(db, taskExecutionParticipants, taskId)
        const card = board.find((entry) => entry.questionTitle === mkQ(questionId).title)
        // Somebody else's question keeps the task waiting: else nothing could be sent while a turn is at work.
        await patchTaskFixture(db, { id: taskId }, { status: 'awaiting_human' })
        await sendQuestions(db, taskId, [card!.id])
        // The case drives the group itself, so nobody takes the request that sending leaves for the task.
        const { taskExecutionIntents } = tablesOf(db)
        await db
          .update(taskExecutionIntents)
          .set({ state: 'completed', completedAt: Date.now() })
          .where(eq(taskExecutionIntents.taskId, taskId))
      }
      const told: string[][] = []
      let handedOut = false
      const host = hostOf(f, async (run, answers) => {
        const over = async (
          result: WorkgroupTurnHostResult & { readonly status: 'done' | 'failed' },
        ) => {
          const { status, failureCode = null } = result
          await patchNodeRunFixture(db, { id: run.id }, { status, failureCode })
          return result
        }
        if (run.nodeId === asker && told.length < 3) {
          told.push(asked.filter((id) => answers.includes(mkQ(id).title)))
          if (told.length === 1) {
            await patchNodeRunFixture(db, { id: run.id }, { status: 'done' })
            originNodeRunId = (await f.asks(run, ...asked)).intermediaryNodeRunId
            return { status: 'awaiting', outputs: {} }
          }
          if (told.length === 2) {
            const result = await over({ ...ends })
            await send('second')
            return result
          }
        }
        if (run.nodeId === MEMBER) return await over({ status: 'done', outputs: NOTED })
        const outputs = handedOut || asker === LEADER ? DECIDED : HANDED_OUT
        handedOut = true
        return await over({ status: 'done', outputs })
      })
      const drive = () => createWorkgroupTurnsOperations(f.store).drive({ taskId, log, host })

      expect(await drive()).toMatchObject({ kind: 'awaiting_human' })
      await send('first')
      expect(await drive()).toMatchObject({ kind: 'ok' })
      expect(told).toEqual([[], ['first'], [...hears]])
      const causes = (await readNodeRunFixtures(db, { taskId }))
        .filter((run) => run.nodeId === asker)
        .sort((a, b) => a.seq - b.seq)
        .map((run) => run.rerunCause)
      expect(causes.slice(1)).toEqual(['clarify-answer', 'clarify-answer'])
    },
  )

  // What the service cut short is taken up again as an answer only if the turn began as one: only then is the member told
  // what a person had said. Everything else is history, or is started again by the group itself.
  test.each([
    ['the turn with the answer was cut short', [['clarify-answer', 'interrupted']], true],
    [
      'so was the repeat that the engine made of it',
      [
        ['clarify-answer', 'failed'],
        ['wg-protocol-retry', 'interrupted'],
      ],
      true,
    ],
    [
      'it was over, and a later turn was cut short',
      [
        ['clarify-answer', 'done'],
        ['wg-message-turn', 'interrupted'],
      ],
      false,
    ],
    ['the turn that was cut short had no answer', [['wg-message-turn', 'interrupted']], false],
    ['the turn with the answer had failed', [['clarify-answer', 'failed']], false],
    [
      'its last repeat had failed',
      [
        ['clarify-answer', 'failed'],
        ['wg-protocol-retry', 'failed'],
      ],
      false,
    ],
  ] as const)('the service is up again, and %s', async (_what, before, takenUp) => {
    const f = await groupAtWork(['writer'], false)
    const { db, taskId } = f
    const shardKey = buildMsgShardKey('writer', '0')
    const left = [['wg-message-turn', 'done'] as const, ...before].map(([rerunCause, status]) => ({
      id: newId(),
      rerunCause,
      status,
    }))
    for (const [retryIndex, run] of left.entries())
      await nodeRunFixture(db, { ...run, taskId, nodeId: MEMBER, shardKey, retryIndex })
    const host = hostOf(f, async (run) => {
      await patchNodeRunFixture(db, { id: run.id }, { status: 'done' })
      return { status: 'done', outputs: NOTED }
    })
    expect(
      await createWorkgroupTurnsOperations(f.store).drive({ taskId, log, host }),
    ).toMatchObject({ kind: 'ok' })
    const answering = (await readNodeRunFixtures(db, { taskId }))
      .filter((run) => !left.some(({ id }) => id === run.id))
      .map((run) => run.rerunCause)
      .filter((cause) => NEW_CLARIFY_TRIGGER_CAUSES.some((known) => known === cause))
    expect(answering).toEqual(takenUp ? ['clarify-answer'] : [])
  })

  /** A person takes one member out of the group. */
  const takeOut = (
    room: ReturnType<typeof createWorkgroupTaskRoomCommands>,
    taskId: string,
    memberId: string,
  ) =>
    room.updateConfig(
      PERSON_IN_THE_ROOM,
      {
        taskId,
        submission: { kind: 'json-body', body: JSON.stringify({ removeMemberIds: [memberId] }) },
      },
      testTaskCommandContext(),
    )

  // The room looks at the task right after a member has left, and once more a little later. The first look may fall into
  // the moment in which the group has just stopped for that member and the engine has not let go of the task yet.
  test('a member is taken out just as the group stops for it: the change stands, and the task goes on once the engine has let go', async () => {
    const { db, taskId } = await groupAtWork(['writer', 'checker'], false)
    const { taskExecutionOwners } = tablesOf(db)
    const now = Date.now()
    await db.insert(taskExecutionOwners).values({
      taskId,
      ownerId: 'engine',
      daemonGeneration: 'engine',
      epoch: 1,
      state: 'claimed',
      leaseUntil: now + 60_000,
      revision: 1,
      lastHeartbeatAt: now,
      updatedAt: now,
    })
    const { work, control } = createApplicationWork()
    const wentOn: string[] = []
    const dependencies = testWorkgroupTaskRoomDependencies(db, {
      work,
      continuation: {
        async driveAfterCommit(continuation) {
          wentOn.push(continuation.taskId)
        },
      },
    })
    const inTransaction = createWorkgroupTaskRoomTransactionRunner(dependencies)
    let transactions = 0
    const room = createWorkgroupTaskRoomCommands(dependencies, async (body) => {
      transactions += 1
      if (transactions !== 2) return await inTransaction(body)
      // The roster has changed, and this is the first look. The group has stopped by now ...
      await patchTaskFixture(db, { id: taskId }, { status: 'awaiting_human' })
      try {
        return await inTransaction(body)
      } finally {
        // ... and only now does the engine let go.
        await db
          .update(taskExecutionOwners)
          .set({ state: 'released' })
          .where(eq(taskExecutionOwners.taskId, taskId))
      }
    })

    try {
      expect(await takeOut(room, taskId, 'checker')).toEqual({ changes: ['removed @checker'] })
      expect(transactions).toBe(2)
      expect(wentOn).toEqual([])

      // Nothing new is admitted from here on, which also ends the wait before the later look.
      control.close()
      expect(await control.drain(Date.now() + 3_000)).toEqual({ drained: true })
      expect(wentOn).toEqual([taskId])
      const [task] = await readTaskFixtures(db, { id: taskId })
      expect(task!.status).toBe('pending')
    } finally {
      // A case that fails before that must not leave the later look to whatever runs next.
      control.close('daemon-shutdown')
      await control.drain(Date.now() + 3_000)
    }
  })

  /** The room over a database that is gone after the first transaction. No later look is admitted. */
  function roomThatFailsToLookAgain(db: ProviderHarness['db']) {
    const { work, control } = createApplicationWork()
    control.close()
    const dependencies = testWorkgroupTaskRoomDependencies(db, { work })
    const inTransaction = createWorkgroupTaskRoomTransactionRunner(dependencies)
    let transactions = 0
    return createWorkgroupTaskRoomCommands(dependencies, async (body) => {
      transactions += 1
      if (transactions > 1) throw new Error('the database is gone')
      return await inTransaction(body)
    })
  }

  // Only the refusal above is left to the later look. Anything else that goes wrong is not kept quiet.
  test('a member is taken out and the first look fails for another reason: the request says so', async () => {
    const { db, taskId } = await groupAtWork(['writer', 'checker'], false)
    const room = roomThatFailsToLookAgain(db)
    await expect(takeOut(room, taskId, 'checker')).rejects.toThrow('the database is gone')
  })

  test('where there is a leader, the group does not stop for a member that asked, so the room does not look again', async () => {
    const { db, taskId } = await groupAtWork(['lead', 'writer', 'checker'], false)
    const room = roomThatFailsToLookAgain(db)
    expect(await takeOut(room, taskId, 'checker')).toEqual({ changes: ['removed @checker'] })
  })
})
