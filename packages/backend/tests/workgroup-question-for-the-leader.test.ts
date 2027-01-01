// Questions on the board of a workgroup. The leader is the only member that somebody can pose one to. In most cases it
// asks a question of its own; while the task waits, somebody adds the manual one; then the leader's is answered.
//
// 2026-12-26, seen by driving the built program: with a completion gate the group opened its confirmation, and there the
// question could not be sent (the gate's own run counted as work the leader owed) and nothing could be confirmed (the
// task waited for the question). Without the gate, a leader that asked twice finished the task past the question.
//
// The rule: a workgroup neither ends nor opens its confirmation while something waits to be sent that somebody would
// still hear: a question for the leader, an answer for a member whose card is open. A question that is added under an open
// confirmation is sent after the decision; until then the task does not take it.
//
// 2026-12-27, seen the same way:
// - A question that had been sent was lost when the service stopped while the leader worked on it, when the leader's
//   reply was refused, and when the leader asked back. Whatever it was sent is told to the leader until it has answered.
// - A workgroup that has failed cannot go on: nobody can resume it, and its room takes no message. So a turn of the
//   leader that fails while a question waits on the board stops the group, and a message in the room repeats the turn.
// - A question that a member asked could be given to the leader, but never sent.
// - Members who collaborate freely have no leader, but the board took a question for "the leader": the task stopped for
//   it, and sending it failed the task for good.
//
// The cases do only what a person can do: write in the room, act on the board, decide. None resumes the group itself.
import { expect, test } from 'bun:test'

import { createManualTaskQuestion } from '@/modules/collaboration/application/questions/taskQuestionBoard'
import { createTaskQuestionBoardDependencies } from '@/modules/collaboration/infrastructure/questions/taskQuestionBoardStore'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'

import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { clarifyRoundFixture } from './helpers/model'
import { o2Ports } from './helpers/o2Closure'
import { CL, freshTaskId, mkQ, seedRun, seedTask } from './helpers/questionDispatchFixture'
import {
  COMMENT,
  HAND_OUT,
  LEADER,
  MEMBER,
  questionGroup,
  TASK,
  WAIT,
  WORK,
  type GroupOptions,
} from './helpers/questionGroup'
import {
  ACTED,
  ask,
  ASK,
  ASK_TWO,
  ASKED,
  ASKED_TOO,
  ASKING_PERSON,
  IN_FLIGHT,
  newId,
  obligations,
  TURNS_LIMIT,
  type Step,
} from './helpers/questionTurns'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { questionsOf } from './helpers/workgroupTurns'

const QUESTION = 'Cap the retries at three'
const SECOND = 'Say which queue it is'
const NO_LEADER = { code: 'workgroup-question-without-leader' }
const NO_ADDRESSEE = { code: 'manual-question-workgroup-member-target' }
const NOT_NOW = { code: 'illegal-task-transition' }

const END = (summary: string): Step => ({
  output: { wg_decision: JSON.stringify({ action: 'done', summary }) },
})
/** A reply that nobody can read: the leader is asked once more, in a new conversation. */
const UNREADABLE: Step = { output: { wg_decision: 'done' } }
/** The leader's program breaks off: no answer. */
const BREAK: Step = { crash: true }
const BREAK_LATER: Step = { crash: true, waitFile: ACTED }

/** The board of an older version did not ask whether the group has a leader. */
async function addedBeforeTheBoardRefused(db: PersistenceDb, taskId: string): Promise<string> {
  const board = createTaskQuestionBoardDependencies({
    db,
    taskExecutionParticipants,
    taskLock: o2Ports(db).taskLock,
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    taskRolePolicy: composeCollaborationTaskRolePolicy(),
  })
  const reads = { ...board.reads, dispatchContexts: () => Promise.resolve([]) }
  const input = { title: QUESTION, body: QUESTION, targetNodeId: LEADER }
  return (await createManualTaskQuestion({ ...board, reads }, taskId, input, ASKING_PERSON)).id
}

function cases(provider: ProviderHarness) {
  const group = questionGroup(provider)

  /** A group whose leader waits for an answer, with a question on the board for it. */
  async function leaderAsked(
    lead: readonly Step[],
    completionGate: boolean,
    options: GroupOptions = {},
  ) {
    const f = await group(lead, completionGate, options)
    expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
    return { ...f, question: await f.addQuestion(LEADER, QUESTION) }
  }

  const STOPPED = { status: 'awaiting_human', pauseReason: 'unsent-question', canConfirm: false }
  const TURN_FAILED = { ...STOPPED, pauseReason: 'leader-turn-failed' }
  const OPEN = { status: 'awaiting_review', pauseReason: null, canConfirm: true }

  test(
    'with a confirmation: the group stops for the question first, and the confirmation shows what came of it',
    async () => {
      const f = await leaderAsked([ASK, HAND_OUT('alpha'), END('without it'), END('with it')], true)
      await f.answered()
      expect(await f.page()).toEqual({ ...STOPPED, summary: 'without it' })
      expect(await f.gateRuns()).toEqual([])

      await f.send(f.question)
      expect((await f.prompts(LEADER)).at(-1)).toContain(QUESTION)
      expect(await f.page()).toEqual({ ...OPEN, summary: 'with it' })
      expect(await f.gateRuns()).toEqual(['awaiting_review'])

      await f.decide('approve')
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(await obligations(f.db, f.taskId)).toEqual(['completed'])
      expect(f.turns()).toEqual(['lead', 'lead', 'writer', 'lead', 'lead'])
    },
    TURNS_LIMIT,
  )

  // The two are of two kinds, and a run is told one kind only. In a group nobody sends on what was held back. The board said
  // all the same that it goes by itself, and the page had no button for it then (2026-12-31).
  test(
    'the question and the answer are sent together: one of them is held back for the person, and the board says so',
    async () => {
      const f = await leaderAsked([ASK, END('one of them'), END('both')], false)
      await f.answerOnTheBoard()
      const { deferred } = await f.sendStaged()
      expect(deferred).toHaveLength(1)
      expect(await f.leftToThePerson()).toEqual(deferred.map(({ entryId }) => entryId))
      await f.goOn()
      expect(await f.page()).toEqual({
        ...STOPPED,
        pauseReason: 'leader-clarify',
        summary: 'one of them',
      })

      await f.sendStaged()
      await f.goOn()
      expect(await f.page()).toMatchObject({ status: 'done', summary: 'both' })
      const [, ...told] = await f.prompts(LEADER)
      for (const question of [QUESTION, ASKED])
        expect(told.filter((prompt) => prompt.includes(question))).toHaveLength(1)
    },
    TURNS_LIMIT,
  )

  test(
    'without a confirmation: a leader that asks twice does not end the task past the question',
    async () => {
      const f = await leaderAsked(
        [ASK, ASK, HAND_OUT('alpha'), END('without it'), END('with it')],
        false,
      )
      await f.answered()
      // It waits for an answer, and the room says so. The question on the board is not the reason.
      expect(await f.page()).toMatchObject({
        status: 'awaiting_human',
        pauseReason: 'leader-clarify',
      })
      expect(f.turns()).toEqual(['lead', 'lead'])

      await f.answered()
      expect(await f.page()).toEqual({ ...STOPPED, summary: 'without it' })

      await f.send(f.question)
      expect((await f.prompts(LEADER)).at(-1)).toContain(QUESTION)
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(await obligations(f.db, f.taskId)).toEqual(['completed'])
      expect(f.turns()).toEqual(['lead', 'lead', 'lead', 'writer', 'lead', 'lead'])
    },
    TURNS_LIMIT,
  )

  test(
    'an older version stopped the task for a question under its open confirmation: the question can be sent, and the same confirmation shows the new summary',
    async () => {
      const f = await group([ASK, HAND_OUT('alpha'), END('first'), ASK, END('second')], true)
      // The leader has an earlier question. The run of the confirmation comes after it, but is no work on it.
      await f.answered()
      expect(await f.page()).toEqual({ ...OPEN, summary: 'first' })
      const question = await f.addQuestion(LEADER, QUESTION)
      await f.stoppedByAnOlderVersion()
      expect(await f.page()).toMatchObject({ status: 'awaiting_human', canConfirm: false })

      // The leader asks back: nothing can be confirmed until it has its answer, and the page does not offer it.
      await f.send(question)
      expect((await f.prompts(LEADER)).at(-1)).toContain(QUESTION)
      expect(await f.page()).toMatchObject({ status: 'awaiting_human', canConfirm: false })

      await f.answered()
      expect(await f.page()).toEqual({ ...OPEN, summary: 'second' })
      expect(await f.gateRuns()).toEqual(['awaiting_review'])
      await f.decide('approve')
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  test.each(['approve', 'reject'] as const)(
    'a question still on the board when the confirmation is decided (%s): the group stops for it before anything else',
    async (decision) => {
      const f = await group(
        decision === 'approve'
          ? [HAND_OUT('alpha'), END('first'), END('last')]
          : [HAND_OUT('alpha'), END('first'), HAND_OUT('beta'), END('last')],
        true,
      )
      const question = await f.addQuestion(LEADER, QUESTION)
      await expect(f.dispatch(question)).rejects.toMatchObject(NOT_NOW)
      await f.decide(decision)
      expect(await f.page()).toEqual({ ...STOPPED, summary: 'first' })
      expect(f.turns()).toEqual(['lead', 'writer', 'lead'])

      await f.send(question)
      const heard = (await f.prompts(LEADER))[2]
      expect(heard).toContain(QUESTION)
      if (decision === 'reject') {
        expect(heard).toContain(COMMENT)
        expect(f.turns()).toEqual(['lead', 'writer', 'lead', 'lead', 'writer', 'lead'])
        expect(await f.page()).toEqual({ ...OPEN, summary: 'last' })
        await f.decide('approve')
      }
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  test(
    'the leader that a question brings back after it declared the end may hand out more work',
    async () => {
      const f = await leaderAsked([ASK, END('first'), HAND_OUT('beta'), END('second')], true)
      await f.answered()
      expect(await f.page()).toEqual({ ...STOPPED, summary: 'first' })

      await f.send(f.question)
      expect(f.turns()).toEqual(['lead', 'lead', 'lead', 'writer', 'lead'])
      expect(await f.page()).toEqual({ ...OPEN, summary: 'second' })
    },
    TURNS_LIMIT,
  )

  test(
    'the service stopped while the leader worked on a question that was sent: it hears it again before the group ends',
    async () => {
      const f = await leaderAsked(
        [ASK, HAND_OUT('alpha'), END('without it'), BREAK, END('with it'), END('with both')],
        true,
      )
      await f.answered()
      await f.send(f.question)
      await f.serviceStopped()
      // The second question cannot be sent before the leader has got through the first.
      const second = await f.addQuestion(LEADER, SECOND)

      await f.say('please go on')
      const heard = (await f.prompts(LEADER)).at(-1)
      expect(heard).toContain(QUESTION)
      expect(heard).not.toContain(SECOND)
      expect(await f.page()).toEqual({ ...STOPPED, summary: 'with it' })

      await f.send(second)
      expect((await f.prompts(LEADER)).at(-1)).toContain(SECOND)
      expect(await f.page()).toEqual({ ...OPEN, summary: 'with both' })
      expect(f.turns()).toEqual(['lead', 'lead', 'writer', 'lead', 'lead', 'lead', 'lead'])
    },
    TURNS_LIMIT,
  )

  test(
    'the same after the approval: the task does not end before the leader has heard the question',
    async () => {
      const f = await group([HAND_OUT('alpha'), END('first'), BREAK, END('second')], true)
      const question = await f.addQuestion(LEADER, QUESTION)
      await f.decide('approve')
      await f.send(question)
      await f.serviceStopped()

      await f.say('please go on')
      expect((await f.prompts(LEADER)).at(-1)).toContain(QUESTION)
      expect(f.turns()).toEqual(['lead', 'writer', 'lead', 'lead', 'lead'])
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  test(
    "the leader's turn on a question fails while another one waits on the board: the group stops, and a message in the room repeats the turn",
    async () => {
      const f = await leaderAsked(
        [ASK, HAND_OUT('alpha'), END('without it'), BREAK, END('with it'), END('with both')],
        true,
      )
      await f.answered()
      const second = await f.addQuestion(LEADER, SECOND)
      await f.send(f.question)
      expect(await f.page()).toEqual({ ...TURN_FAILED, summary: 'without it' })
      await expect(f.dispatch(second)).rejects.toMatchObject(IN_FLIGHT)

      await f.say('please go on')
      const heard = (await f.prompts(LEADER)).at(-1)
      expect(heard).toContain(QUESTION)
      expect(heard).not.toContain(SECOND)
      expect(await f.page()).toEqual({ ...STOPPED, summary: 'with it' })

      await f.send(second)
      expect((await f.prompts(LEADER)).at(-1)).toContain(SECOND)
      expect(await f.page()).toEqual({ ...OPEN, summary: 'with both' })
      expect(f.turns()).toEqual(['lead', 'lead', 'writer', 'lead', 'lead', 'lead', 'lead'])
    },
    TURNS_LIMIT,
  )

  test(
    "the leader's turn on the answer to its own question fails while one waits on the board: the same",
    async () => {
      const f = await leaderAsked([ASK, BREAK, END('without it'), END('with it')], false)
      await f.answered()
      expect(await f.page()).toEqual({ ...TURN_FAILED, summary: null })

      await f.say('please go on')
      expect((await f.prompts(LEADER)).at(-1)).toContain(ASKED)
      expect(await f.page()).toEqual({ ...STOPPED, summary: 'without it' })

      await f.send(f.question)
      expect((await f.prompts(LEADER)).at(-1)).toContain(QUESTION)
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual(['lead', 'lead', 'lead', 'lead'])
    },
    TURNS_LIMIT,
  )

  test.each(['the question is sent at once', 'somebody writes in the room first'])(
    'a question is added while the leader is at work, and its turn fails: %s',
    async (how) => {
      const lead = [HAND_OUT('alpha'), BREAK_LATER, END('first'), END('second')]
      const f = await group(lead, false, { writer: [ASK, WORK] })
      await f.answer('continue')
      const question = await f.duringTurn(4, () => f.addQuestion(LEADER, QUESTION))
      expect(f.turns()).toEqual(['lead', 'writer', 'writer', 'lead'])
      expect(await f.page()).toEqual({ ...STOPPED, summary: null })

      const writes = how.startsWith('somebody')
      if (writes) {
        // The message repeats the turn. It does not send the question.
        await f.say('please go on')
        expect(await f.leaderCauses()).not.toContain('cross-clarify-answer')
        expect((await f.prompts(LEADER)).at(-1)).not.toContain(QUESTION)
        expect(await f.page()).toEqual({ ...STOPPED, summary: 'first' })
      }
      await f.send(question)
      expect((await f.prompts(LEADER)).at(-1)).toContain(QUESTION)
      expect(await f.page()).toMatchObject({
        status: 'done',
        summary: writes ? 'second' : 'first',
      })
    },
    TURNS_LIMIT,
  )

  test(
    'the reply to a question is refused: the turn that is asked for once more is told the question too',
    async () => {
      const f = await leaderAsked([ASK, END('without it'), UNREADABLE, END('with it')], false)
      await f.answered()
      await f.send(f.question)
      expect((await f.leaderCauses()).at(-1)).toBe('wg-protocol-retry')
      for (const heard of (await f.prompts(LEADER)).slice(-2)) expect(heard).toContain(QUESTION)
      expect(await f.page()).toMatchObject({ status: 'done', summary: 'with it' })
      expect(f.turns()).toEqual(['lead', 'lead', 'lead', 'lead'])
    },
    TURNS_LIMIT,
  )

  test(
    'the leader asks back about a question: its next turn is told the question and the answer, and the one after that neither',
    async () => {
      const f = await leaderAsked([ASK, END('first'), ASK, END('second'), END('third')], true)
      await f.answered()
      await f.send(f.question)
      expect(await f.page()).toMatchObject({
        status: 'awaiting_human',
        pauseReason: 'leader-clarify',
      })

      await f.answered()
      const heard = (await f.prompts(LEADER)).at(-1)
      expect(heard).toContain(QUESTION)
      expect(heard).toContain(ASKED)
      expect(await f.page()).toEqual({ ...OPEN, summary: 'second' })

      await f.decide('reject')
      const after = (await f.prompts(LEADER)).at(-1)
      expect(after).toContain(COMMENT)
      expect(after).not.toContain(QUESTION)
      expect(after).not.toContain(ASKED)
    },
    TURNS_LIMIT,
  )

  // The leader was told to ask nobody any more, does nothing else, and its tries are used up: the group goes on without an
  // answer and opens its confirmation. The run of the confirmation is `done` after the decision, but it is no turn.
  test.each(['approve', 'reject'] as const)(
    'the leader never got to answer a question before the confirmation opened (%s): it hears it again, then the next one can be sent',
    async (decision) => {
      const f = await leaderAsked(
        [ASK, END('first'), ASK, ASK, ASK, ASK, END('second'), END('third')],
        true,
      )
      await f.answered('stop')
      await f.send(f.question)
      expect(await f.page()).toEqual({ ...OPEN, summary: 'first' })
      const second = await f.addQuestion(LEADER, SECOND)

      await f.decide(decision)
      const heard = (await f.prompts(LEADER)).at(-1)
      expect(heard).toContain(QUESTION)
      expect(heard).not.toContain(SECOND)
      expect(await f.page()).toMatchObject(STOPPED)

      await f.send(second)
      const last = (await f.prompts(LEADER)).at(-1)
      expect(last).toContain(SECOND)
      expect(last).not.toContain(QUESTION)
      expect(await f.page()).toMatchObject(
        decision === 'approve' ? { status: 'done' } : { ...OPEN, summary: 'third' },
      )
    },
    TURNS_LIMIT,
  )

  test(
    'a question that a member asked is given to the leader and sent: both hear the answer',
    async () => {
      const f = await group([HAND_OUT('alpha'), WAIT, END('all done')], false, {
        writer: [ASK, WORK],
      })
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      await f.giveTo(LEADER)
      await f.answerOnTheBoard()
      await f.sendAll()
      expect((await f.prompts(MEMBER)).at(-1)).toContain(ASKED)
      const [, told, after] = await f.prompts(LEADER)
      expect(told).toContain(ASKED)
      expect(after).not.toContain(ASKED)
      expect(await f.page()).toMatchObject({ status: 'done', summary: 'all done' })
    },
    TURNS_LIMIT,
  )

  test.each(['continue', 'stop'] as const)(
    'the same once the member has gone on with its answer (%s asking): the group does not end before the leader has heard it',
    async (directive) => {
      const f = await group([HAND_OUT('alpha'), END('first'), END('second')], true, {
        writer: [ASK, WORK],
      })
      await f.answered(directive)
      expect(await f.page()).toEqual({ ...OPEN, summary: 'first' })
      await f.giveTo(LEADER)
      await f.decide('approve')
      expect(await f.page()).toEqual({ ...STOPPED, summary: 'first' })

      await f.sendAll()
      expect((await f.prompts(LEADER)).at(-1)).toContain(ASKED)
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual(['lead', 'writer', 'writer', 'lead', 'lead'])
    },
    TURNS_LIMIT,
  )

  // Until 2026-12-30 an answer that said to stop asking was not counted once it was sent: the group ended past it.
  test.each(['continue', 'stop'] as const)(
    'the service stopped while the leader worked on what a member had asked (%s asking): it hears it again before the group ends',
    async (directive) => {
      const f = await group([HAND_OUT('alpha'), END('first'), BREAK, END('second')], true, {
        writer: [ASK, WORK],
      })
      await f.answered(directive)
      await f.giveTo(LEADER)
      await f.decide('approve')
      await f.sendAll()
      await f.serviceStopped()

      await f.say('please go on')
      expect((await f.prompts(LEADER)).at(-1)).toContain(ASKED)
      expect(f.turns()).toEqual(['lead', 'writer', 'writer', 'lead', 'lead', 'lead'])
      expect(await f.task()).toMatchObject({ status: 'done' })
    },
    TURNS_LIMIT,
  )

  test(
    'what a member asked, answered but not sent: the group does not end before the member has gone on with it',
    async () => {
      const f = await group([HAND_OUT('alpha'), END('without it'), END('with it')], false, {
        writer: [ASK, WORK],
      })
      await f.answerOnTheBoard()
      await f.say('please come to the end')
      expect(await f.page()).toEqual({ ...STOPPED, summary: 'without it' })

      await f.sendAll()
      expect((await f.prompts(MEMBER)).at(-1)).toContain(ASKED)
      expect(await f.page()).toMatchObject({ status: 'done', summary: 'with it' })
      expect(f.turns()).toEqual(['lead', 'writer', 'lead', 'writer', 'lead'])
    },
    TURNS_LIMIT,
  )

  test(
    'the turn on an answer fails while the answer for another card waits on the board: the group does not end without that one',
    async () => {
      const f = await group(
        [HAND_OUT('alpha', { checker: 'beta' }), END('without it'), END('with it')],
        false,
        { writer: [ASK, BREAK], checker: [ask(ASKED_TOO), WORK] },
      )
      await f.answerOnTheBoard()
      await f.answerOnTheBoard()
      await f.dispatch(...(await f.unsent(ASKED)))
      await f.goOn()
      expect(await f.page()).toEqual({ ...STOPPED, summary: 'without it' })

      await f.sendAll()
      expect((await f.prompts(MEMBER)).at(-1)).toContain(ASKED_TOO)
      expect(await f.page()).toMatchObject({ status: 'done', summary: 'with it' })
    },
    TURNS_LIMIT,
  )

  // A card takes one turn after its answers. Its other answer would reach nobody, so the group does not stop for it.
  test(
    'of the two answers for one card only one is sent: once the card is done the group ends',
    async () => {
      const f = await group([HAND_OUT('alpha'), END('all done')], false, {
        writer: [ASK_TWO, WORK],
      })
      await f.answerOnTheBoard()
      await f.dispatch(...(await f.unsent(ASKED)))
      await f.goOn()
      expect((await f.prompts(MEMBER)).at(-1)).not.toContain(ASKED_TOO)
      expect(await f.page()).toMatchObject({ status: 'done', summary: 'all done' })
    },
    TURNS_LIMIT,
  )

  test(
    'a member that asks once more is told its first answer again, together with the second',
    async () => {
      const f = await group([HAND_OUT('alpha'), END('all done')], false, {
        writer: [ASK, ask(ASKED_TOO), WORK],
      })
      await f.answered()
      await f.answered()
      const told = (await f.prompts(MEMBER)).at(-1)
      expect(told).toContain(ASKED)
      expect(told).toContain(ASKED_TOO)
      expect(await f.page()).toMatchObject({ status: 'done', summary: 'all done' })
    },
    TURNS_LIMIT,
  )

  // The other answer used to be sent at once: the member finished its card, and the one that waited reached it no more.
  test(
    'one of the two questions a member asked is given to the leader before the answers are submitted: both wait on the board, and the member hears both',
    async () => {
      const f = await group([HAND_OUT('alpha'), WAIT, END('all done')], false, {
        writer: [ASK_TWO, WORK],
      })
      await f.giveTo(LEADER)
      await f.answered()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(f.turns()).toEqual(['lead', 'writer'])

      await f.sendAll()
      const told = (await f.prompts(MEMBER)).at(-1)
      expect(told).toContain(ASKED)
      expect(told).toContain(ASKED_TOO)
      const [, heard] = await f.prompts(LEADER)
      expect(heard).toContain(ASKED)
      expect(heard).not.toContain(ASKED_TOO)
      expect(await f.page()).toMatchObject({ status: 'done', summary: 'all done' })
    },
    TURNS_LIMIT,
  )

  test(
    'what the leader asked cannot be given to the members: nothing tells which of them would take it',
    async () => {
      const f = await group([ASK], false)
      await expect(f.giveTo(MEMBER)).rejects.toMatchObject(NO_ADDRESSEE)
    },
    TURNS_LIMIT,
  )

  test.each(['approve', 'reject'] as const)(
    'members without a leader: the board refuses a question for one, and their confirmation goes on (%s)',
    async (decision) => {
      const f = await group([], true, { mode: 'free_collab' })
      expect(await f.page()).toMatchObject(OPEN)
      await expect(f.addQuestion(LEADER, QUESTION)).rejects.toMatchObject(NO_LEADER)

      await f.decide(decision)
      expect(await f.page()).toMatchObject(decision === 'approve' ? { status: 'done' } : OPEN)
    },
    TURNS_LIMIT,
  )

  test(
    'members without a leader: the question a member asked cannot be given to one either',
    async () => {
      const f = await group([], false, { mode: 'free_collab', writer: [TASK, ASK] })
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      await expect(f.giveTo(LEADER)).rejects.toMatchObject(NO_LEADER)
    },
    TURNS_LIMIT,
  )

  test(
    'members without a leader, and a question from before the board refused it: it cannot be sent, and stops the task only once',
    async () => {
      const f = await group([], true, { mode: 'free_collab' })
      const question = await addedBeforeTheBoardRefused(f.db, f.taskId)
      await f.decide('approve')
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      await expect(f.dispatch(question)).rejects.toMatchObject(NO_LEADER)

      await f.say('please go on')
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).not.toContain('lead')
    },
    TURNS_LIMIT,
  )
}

describeEachProvider('a question for the leader of a workgroup', cases)

// Each question is the only one of its round, and the node that asked it is named after its case.
describeEachProvider('what waits on the board to be sent', (provider) => {
  test('answered and not sent, with the turn the answer goes back to; not the answers of a round that was called off', async () => {
    const db = provider.db
    const taskId = freshTaskId()
    await seedTask(db, taskId)
    const { taskQuestions } = tablesOf(db)
    const add = async (
      name: string,
      round: 'awaiting_human' | 'answered' | 'canceled' | null,
      columns: Partial<typeof taskQuestions.$inferInsert> = {},
    ) => {
      const originNodeRunId = await seedRun(db, taskId, CL)
      if (round !== null)
        await clarifyRoundFixture(db, {
          id: newId(),
          taskId,
          kind: 'self',
          askingNodeId: name,
          askingNodeRunId: await seedRun(db, taskId, name),
          askingShardKey: `the card of "${name}"`,
          intermediaryNodeId: CL,
          intermediaryNodeRunId: originNodeRunId,
          questions: [mkQ('q1')],
          directive: 'stop',
          status: round,
        })
      await insertOne(db, taskQuestions, {
        id: newId(),
        taskId,
        originNodeRunId,
        questionId: 'q1',
        questionTitle: name,
        sourceKind: round === null ? 'manual' : 'self',
        roleKind: 'self',
        iteration: 0,
        loopIter: 0,
        defaultTargetNodeId: name,
        sealedAt: 1,
        createdAt: 1,
        updatedAt: 1,
        ...columns,
      })
    }
    const givenAway = { roleKind: 'designer', sealedAt: null } as const
    await add('answered', 'answered')
    await add('answered in part', 'awaiting_human')
    await add('given to another node', 'answered', givenAway)
    await add('added by hand', null, { roleKind: 'designer' })
    // None of these.
    await add('not answered', 'awaiting_human', { sealedAt: null })
    await add('given to another node, not answered', 'awaiting_human', givenAway)
    await add('called off', 'canceled')
    await add('sent', 'answered', { dispatchedAt: 2 })
    await add('done with', 'answered', { confirmation: 'confirmed' })

    const unsent = await questionsOf(db, taskId).unsentQuestions()
    expect(Object.fromEntries(unsent.map((one) => [one.nodeId, one.shardKey]))).toEqual({
      answered: 'the card of "answered"',
      'answered in part': 'the card of "answered in part"',
      'given to another node': null,
      'added by hand': null,
    })
  })
})
