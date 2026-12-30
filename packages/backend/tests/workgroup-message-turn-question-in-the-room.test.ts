// A member of a workgroup without a leader asks a person something in a turn on a message, which works on no card: what
// becomes of the question in the running application.
//
// The defect and the rule are described in `workgroup-message-turn-question-holds.test.ts`. Here is what only shows
// through the entries of the application:
// - whether an answer is taken. It is refused (409) while the task does not wait for a person, and under an open
//   confirmation it does not: a group that has its end confirmed used to lose the question that way.
// - what a stop of the service leaves of the question, before and after another one has been answered.
// - what happens when the member that asked, or the last person, leaves the group, also in the very moment in which the
//   group is about to stop.
// - that a workflow which calls the group waits with it.
//
// Launch, answers, messages, confirmation and changes of the roster are the requests the browser sends; every turn is a
// child process of the scenario double.
import { expect, test } from 'bun:test'
import { monotonicFactory } from 'ulid'

import { describeEachProvider } from './helpers/eachProvider'
import { casGateStatus } from './helpers/legacyWorkgroupState'
import {
  nodeRunFixture,
  patchTaskFixture,
  readNodeRunFixtures,
  readNodeRunOutputFixtures,
  readTaskFixtures,
} from './helpers/model'
import {
  answerTo,
  asks,
  BREAKS_DOWN,
  CASE_TIMEOUT_MS,
  createGroup,
  LEADER,
  meetingPoint,
  MEMBER,
  NOTES,
  outcomeOf,
  PLANS_ONE_CARD,
  REPORTS_BATCH,
  roomGroups,
  STREAM_BREAKS,
  until,
  type GroupScript,
  type RoomGroup,
  type RoomService,
  type Step,
} from './helpers/roomGroup'
import { testTaskTerminalWatch } from './helpers/taskTerminalWatch'

const newId = monotonicFactory()

/** Some of the cases stop the service and start it anew, twice. */
const LIMIT_MS = 2 * CASE_TIMEOUT_MS

/** What the page of the group shows while the group waits for an answer, for the confirmation, and at the end. */
const WAITS = { status: 'awaiting_human', pauseReason: 'clarify-or-delivery', canConfirm: false }
const UNSENT = { ...WAITS, pauseReason: 'unsent-question' }
const TO_CONFIRM = { status: 'awaiting_review', pauseReason: null, canConfirm: true }
const ENDED = { status: 'done', pauseReason: null, canConfirm: false }

/** The file that lets a held turn go on. A turn that is cut short never sees it. */
const GO_ON = 'go-on'
const held = (step: Step): Step => ({ ...step, waitFile: GO_ON })
/** A member that a person calls gets two turns at once: one on the message, and this one on the card made of it. */
const onItsCards = (step: Step): Step => ({
  ...step,
  whenPromptHas: '## Your assignments (batch of',
})

/** Members without a leader, in roster order, with what each does turn by turn. */
const members =
  (agents: GroupScript['agents'], more: Omit<GroupScript, 'agents'> = {}) =>
  (): GroupScript => ({ mode: 'free_collab', agents, ...more })

describeEachProvider('a question from a turn on a message, in the application', (harness) => {
  const { withService, withRunningRoom, withRoom } = roomGroups(harness)

  test(
    'the end of the work is confirmed by a person: the group waits for the answer first and takes it, then asks for the confirmation',
    async () => {
      await withRoom(
        members({ solo: [asks('q1'), NOTES] }, { completionGate: true }),
        async (group) => {
          expect(await group.page()).toEqual(WAITS)
          expect(await group.confirmations()).toEqual([])

          await group.answer('q1')
          expect(await group.turnsTold(MEMBER, 'q1')).toBe(1)
          expect(await group.page()).toEqual(TO_CONFIRM)

          await group.decide('approve')
          expect(await group.page()).toEqual(ENDED)
          expect(await group.confirmations()).toEqual(['done'])
        },
      )
    },
    LIMIT_MS,
  )

  test(
    'two members ask: whoever has its answer goes on, and the group waits until both have theirs',
    async () => {
      await withRoom(
        members({ anna: [asks('a1'), NOTES], bob: [asks('b1'), NOTES] }),
        async (group) => {
          expect(await group.page()).toEqual(WAITS)
          expect(await group.questions()).toEqual({ a1: 'awaiting_human', b1: 'awaiting_human' })

          await group.answer('a1')
          expect(await group.turnsTold(MEMBER, 'a1')).toBe(1)
          expect(await group.page()).toEqual(WAITS)
          expect(await group.questions()).toEqual({ a1: 'answered', b1: 'awaiting_human' })

          await group.answer('b1')
          expect(await group.turnsTold(MEMBER, 'b1')).toBe(1)
          expect(await group.page()).toEqual(ENDED)
        },
      )
    },
    LIMIT_MS,
  )

  // Nobody runs such a turn again. As long as it counted as the one that still has the first answer to hear, the second
  // answer was refused for good, and the group waited for it (`isMessageTurnOver`).
  for (const { fails, goesOn, may, answers } of [
    {
      fails: 'its program breaks down',
      goesOn: BREAKS_DOWN,
      may: {},
      answers: async (group: RoomGroup) => await group.answer('w2'),
    },
    {
      fails: 'it asks once more than it may',
      goesOn: asks('x1'),
      may: { clarifyBudget: 1 },
      answers: async (group: RoomGroup, { room }: RoomService) => {
        await room.answerOnTheBoard(group.taskId, 'w2')
        await group.sendFromTheBoard()
      },
    },
  ])
    test(
      `one of two questions is answered, and the turn that goes on with it fails, because ${fails}: the other answer is still taken, and the member is told both`,
      async () => {
        await withRoom(
          members({ solo: [asks('w1', 'w2'), goesOn, NOTES] }, may),
          async (group, service) => {
            const turns = async () => (await group.turns(MEMBER)).map((turn) => turn.status)
            await service.room.answerOnTheBoard(group.taskId, 'w1')
            await group.sendFromTheBoard()
            expect(await turns()).toEqual(['done', 'failed'])
            expect(await group.notes()).toContain('messageTurnFailed')
            expect(await group.page()).toEqual(WAITS)

            await answers(group, service)
            expect(await turns()).toEqual(['done', 'failed', 'done'])
            const { prompt } = (await group.turns(MEMBER)).at(-1)!
            expect(['w1', 'w2'].filter((id) => prompt.includes(answerTo(id)))).toEqual(['w1', 'w2'])
            expect(await group.page()).toEqual(ENDED)
          },
        )
      },
      LIMIT_MS,
    )

  // After a broken stream the engine repeats a turn by itself, and stores the repeat under a cause of its own. Nobody took
  // up such a repeat after a stop: the member never heard its answer, and the next one was refused.
  test(
    'the stream breaks when a member goes on with one of two answers, and the service stops during the repeat: the turn is done again, and the other answer is still taken',
    async () => {
      await withRoom(
        members({
          anna: [asks('a1'), NOTES],
          bob: [
            NOTES,
            asks('w1', 'w2'),
            STREAM_BREAKS,
            held(NOTES),
            NOTES,
            onItsCards(REPORTS_BATCH),
          ],
        }),
        async (group, service) => {
          await group.say('@bob write alpha')
          await service.room.answerOnTheBoard(group.taskId, 'w1')
          await service.room.sendFromTheBoard(group.taskId)
          await group.goesOn()
          await group.atWork('bob', 5)
          await service.stops()
          await service.startsAnew({ goesOnByItself: true })
          await group.rests()
          const told = (await group.turns(MEMBER)).filter((turn) =>
            turn.prompt.includes(answerTo('w1')),
          )
          expect(told.map((turn) => turn.status)).toEqual(['failed', 'interrupted', 'done'])

          await group.answer('w2')
          expect(await group.turnsTold(MEMBER, 'w2')).toBe(1)
          await group.answer('a1')
          expect(await group.page()).toEqual(ENDED)
        },
      )
    },
    LIMIT_MS,
  )

  test(
    'the group may not ask: the question is not stored, the room says that the turn has failed, and the work ends',
    async () => {
      await withRoom(members({ solo: [asks('q1')] }, { clarifyBudget: 0 }), async (group) => {
        expect(await group.questions()).toEqual({})
        expect((await group.turns(MEMBER)).map(outcomeOf)).toEqual([
          { status: 'failed', failureCode: 'clarify-forbidden', toldToDecide: false },
        ])
        expect(await group.notes()).toContain('messageTurnFailed')
        expect(await group.page()).toEqual(ENDED)
      })
    },
    LIMIT_MS,
  )

  test(
    'the rounds are used up and nothing is done: the group gives up only after the member has gone on with its answer',
    async () => {
      await withRoom(
        members({ planner: [PLANS_ONE_CARD], thinker: [asks('t1'), NOTES] }, { maxRounds: 2 }),
        async (group) => {
          expect(await group.page()).toEqual(WAITS)
          expect(await group.cards()).toEqual({ alpha: 'open' })
          expect(await group.notes()).not.toContain('maxRoundsFailed')

          await group.answer('t1')
          expect(await group.turnsTold(MEMBER, 't1')).toBe(1)
          expect(await group.taskStatus()).toBe('failed')
          expect(await group.cards()).toEqual({ alpha: 'canceled' })
          expect(await group.notes()).toContain('maxRoundsFailed')
        },
      )
    },
    LIMIT_MS,
  )

  test(
    'a person calls a member that is at work: the member does the card and asks about the message, and the group waits',
    async () => {
      await withRunningRoom(
        members({ bob: [held(NOTES), asks('b1'), NOTES, onItsCards(REPORTS_BATCH)] }),
        async (group, { room }) => {
          await group.atWork('bob', 1)
          await room.say(group.taskId, '@bob write alpha')
          group.letGo(GO_ON)
          await group.rests()
          expect(await group.cards()).toEqual({ '@bob write alpha': 'done' })
          expect(await group.page()).toEqual(WAITS)
          expect(await group.questions()).toEqual({ b1: 'awaiting_human' })

          await group.answer('b1')
          expect(await group.turnsTold(MEMBER, 'b1')).toBe(1)
          expect(await group.page()).toEqual(ENDED)
        },
      )
    },
    LIMIT_MS,
  )

  test(
    'a person calls another member while the group waits: that one does the card, and the group waits again',
    async () => {
      await withRoom(
        members({ anna: [asks('a1'), NOTES], bob: [NOTES, onItsCards(REPORTS_BATCH)] }),
        async (group) => {
          await group.say('@bob write alpha')
          expect(await group.cards()).toEqual({ '@bob write alpha': 'done' })
          expect(await group.page()).toEqual(WAITS)
          expect(await group.questions()).toEqual({ a1: 'awaiting_human' })

          await group.answer('a1')
          expect(await group.turnsTold(MEMBER, 'a1')).toBe(1)
          expect(await group.page()).toEqual(ENDED)
        },
      )
    },
    LIMIT_MS,
  )

  test(
    'a person calls a member and confirms the end: the member asks, and the group waits, but asks for no other confirmation',
    async () => {
      await withRoom(
        members(
          { anna: [NOTES, asks('a1'), NOTES, onItsCards(REPORTS_BATCH)] },
          { completionGate: true },
        ),
        async (group) => {
          expect(await group.page()).toEqual(TO_CONFIRM)
          await group.say('@anna write alpha')
          await group.decide('approve')
          expect(await group.cards()).toEqual({ '@anna write alpha': 'done' })
          expect(await group.page()).toEqual(WAITS)
          expect(await group.questions()).toEqual({ a1: 'awaiting_human' })

          await group.answer('a1')
          expect(await group.turnsTold(MEMBER, 'a1')).toBe(1)
          expect(await group.page()).toEqual(ENDED)
          expect(await group.confirmations()).toEqual(['done'])
        },
      )
    },
    LIMIT_MS,
  )

  // An older version asked for the confirmation although a question was open. A group that stands there is left as it is
  // by the new version, until the person decides.
  for (const { decision, does, page, confirmations } of [
    {
      decision: 'reject',
      does: 'turns it down',
      page: TO_CONFIRM,
      confirmations: ['done', 'awaiting_review'],
    },
    { decision: 'approve', does: 'gives it', page: ENDED, confirmations: ['done'] },
  ] as const)
    test(
      `an older version asked for the confirmation past an open question, and the person ${does}: the group then waits for the answer`,
      async () => {
        await withRoom(
          members({ solo: [asks('q1'), NOTES] }, { completionGate: true }),
          async (group, { db }) => {
            const { taskId } = group
            await casGateStatus(db, taskId, {
              from: ['idle'],
              to: 'declared',
              summary: 'free-collab converged',
            })
            await casGateStatus(db, taskId, { from: ['declared'], to: 'awaiting_confirmation' })
            await nodeRunFixture(db, {
              id: newId(),
              taskId,
              nodeId: LEADER,
              status: 'awaiting_review',
              rerunCause: 'wg-gate',
            })
            await patchTaskFixture(db, { id: taskId }, { status: 'awaiting_review' })
            expect(await group.page()).toEqual(TO_CONFIRM)

            await group.decide(decision)
            expect(await group.page()).toEqual(WAITS)
            expect(await group.questions()).toEqual({ q1: 'awaiting_human' })

            await group.answer('q1')
            expect(await group.turnsTold(MEMBER, 'q1')).toBe(1)
            expect(await group.page()).toEqual(page)
            expect(await group.confirmations()).toEqual([...confirmations])
          },
        )
      },
      LIMIT_MS,
    )

  test(
    'the service stops and starts anew while the group waits: it still waits, and the answer is taken',
    async () => {
      await withRoom(members({ solo: [asks('q1'), NOTES] }), async (group, service) => {
        await service.stops()
        await service.startsAnew()
        expect(await group.page()).toEqual(WAITS)
        expect(await group.questions()).toEqual({ q1: 'awaiting_human' })

        await group.answer('q1')
        expect(await group.turnsTold(MEMBER, 'q1')).toBe(1)
        expect(await group.page()).toEqual(ENDED)
      })
    },
    LIMIT_MS,
  )

  test(
    'the service stops while another member is at work on a card: the card is done once somebody speaks, and the group still waits',
    async () => {
      await withRunningRoom(
        members({
          planner: [PLANS_ONE_CARD, held(REPORTS_BATCH), REPORTS_BATCH],
          thinker: [asks('t1'), NOTES],
        }),
        async (group, service) => {
          await group.atWork('planner', 2)
          await service.stops()
          await service.startsAnew()
          // Nobody goes on with such a task by itself: it already waits for a person.
          expect(await group.taskStatus()).toBe('awaiting_human')
          expect(await group.cards()).not.toEqual({ alpha: 'done' })

          await group.say('go on')
          expect(await group.cards()).toEqual({ alpha: 'done' })
          expect(await group.page()).toEqual(WAITS)
          expect(await group.questions()).toEqual({ t1: 'awaiting_human' })

          await group.answer('t1')
          expect(await group.turnsTold(MEMBER, 't1')).toBe(1)
          expect(await group.page()).toEqual(ENDED)
        },
      )
    },
    LIMIT_MS,
  )

  for (const { goesOnByItself, how } of [
    { goesOnByItself: true, how: 'the program goes on with it by itself' },
    { goesOnByItself: false, how: 'somebody speaks in the room' },
  ])
    test(
      `the service stops while a member goes on with its answer, then ${how}: the turn is done again, and the question of the other member can still be answered`,
      async () => {
        await withRunningRoom(
          members({
            // Takes the only card: something else is at work whenever the service stops.
            carol: [PLANS_ONE_CARD, held(REPORTS_BATCH), held(REPORTS_BATCH), REPORTS_BATCH],
            alice: [asks('a1'), held(NOTES), NOTES],
            bob: [asks('b1'), NOTES],
          }),
          async (group, service) => {
            // Only a task that is running when the service stops is marked as cut short. In the drive in which somebody
            // asks, the task waits for a person from then on, whatever is still at work, and once that is answered it
            // waits for its next drive. So the drive that is cut short here is the one after a first stop.
            await group.atWork('carol', 2)
            await service.stops()
            await service.startsAnew()
            await service.room.answer(group.taskId, 'a1')
            await group.goesOn()
            await group.atWork('alice', 2)
            await group.atWork('carol', 3)
            await service.stops()
            expect(await group.taskStatus()).toBe('interrupted')
            expect(await group.questions()).toEqual({ a1: 'answered', b1: 'awaiting_human' })

            await service.startsAnew({ goesOnByItself })
            if (goesOnByItself) await group.rests()
            else await group.say('go on')
            expect(await group.cards()).toEqual({ alpha: 'done' })
            expect(await group.page()).toEqual(WAITS)
            expect(await group.questions()).toEqual({ a1: 'answered', b1: 'awaiting_human' })
            const told = (await group.turns(MEMBER)).filter((turn) =>
              turn.prompt.includes(answerTo('a1')),
            )
            expect(told.map((turn) => turn.status)).toEqual(['interrupted', 'done'])

            await group.answer('b1')
            expect(await group.turnsTold(MEMBER, 'b1')).toBe(1)
            expect(await group.page()).toEqual(ENDED)
          },
        )
      },
      LIMIT_MS,
    )

  test(
    'a workflow calls the group: it gets the result only after the member has gone on with its answer',
    async () => {
      await withService(members({ solo: [asks('q1'), NOTES] }), async (service, script) => {
        const { db, send } = service
        const workgroupId = await createGroup(db, script)
        const workflow = (await send('POST', '/api/workflows', {
          name: 'calls-the-group',
          description: '',
          definition: {
            $schema_version: 5,
            inputs: [{ kind: 'text', key: 'goal', label: 'Goal' }],
            nodes: [
              { id: 'given', kind: 'input', position: { x: 0, y: 0 }, inputKey: 'goal' },
              {
                id: 'call',
                kind: 'call-workgroup',
                position: { x: 220, y: 0 },
                goalTemplate: '{{goal}}',
                workgroupId,
                workgroupName: 'last-question',
              },
            ],
            edges: [
              {
                id: 'e1',
                source: { nodeId: 'given', portName: 'goal' },
                target: { nodeId: 'call', portName: 'goal' },
              },
            ],
          },
        })) as { id: string }
        const task = (await send('POST', '/api/tasks', {
          workflowId: workflow.id,
          name: 'calls-the-group',
          scratch: true,
          inputs: { goal: 'produce alpha' },
        })) as { id: string }
        const caller = service.group(task.id)
        const results = async () => {
          const [call] = await readNodeRunFixtures(db, { taskId: caller.taskId, nodeId: 'call' })
          const outputs = await readNodeRunOutputFixtures(db, { nodeRunId: call!.id })
          return outputs.map((output) => output.portName)
        }
        const calledTask = async () =>
          (await readTaskFixtures(db, { parentTaskId: caller.taskId }))[0]
        await until(
          'the called group has asked',
          async () => (await calledTask())?.status === 'awaiting_human',
        )
        const called = service.group((await calledTask())!.id)
        await called.rests()
        expect(await called.page()).toEqual(WAITS)
        expect(await caller.taskStatus()).toBe('running')
        expect(await results()).toEqual([])

        await called.answer('q1')
        expect(await called.turnsTold(MEMBER, 'q1')).toBe(1)
        expect(await called.page()).toEqual(ENDED)
        // The driver of these tests waits for the end of a called task on a list of its own, which the application does
        // not know; without this word it looks by itself, but only every 20 seconds.
        testTaskTerminalWatch(db).notify(called.taskId, 'done')
        await caller.rests()
        expect(await caller.taskStatus()).toBe('done')
        expect(await results()).toEqual(['result'])
      })
    },
    LIMIT_MS,
  )

  test(
    'the answer comes while another member is still at work: the member goes on with it, and the group does not stop once more',
    async () => {
      await withRunningRoom(
        members({
          planner: [PLANS_ONE_CARD, held(REPORTS_BATCH)],
          thinker: [asks('t1'), NOTES],
        }),
        async (group, { room }) => {
          await group.atWork('planner', 2)
          await room.answer(group.taskId, 't1')
          group.letGo(GO_ON)
          await group.rests()
          expect(await group.turnsTold(MEMBER, 't1')).toBe(1)
          expect(await group.cards()).toEqual({ alpha: 'done' })
          expect(await group.page()).toEqual(ENDED)
        },
      )
    },
    LIMIT_MS,
  )

  // The first answer is still to be carried on when the group stops for the second question (`attachTaskDriver`).
  test(
    'a member asks when the question of another one has just been answered: that answer is carried on, then the group waits for the new question',
    async () => {
      await withRunningRoom(
        members({ anna: [asks('a1'), NOTES], bob: [held(asks('b1')), NOTES] }),
        async (group, { room }) => {
          await until(
            'anna has asked',
            async () => (await group.questions()).a1 === 'awaiting_human',
          )
          await room.answer(group.taskId, 'a1')
          group.letGo(GO_ON)
          await group.rests()
          expect(await group.turnsTold(MEMBER, 'a1')).toBe(1)
          expect(await group.page()).toEqual(WAITS)
          expect(await group.questions()).toEqual({ a1: 'answered', b1: 'awaiting_human' })

          await group.answer('b1')
          expect(await group.turnsTold(MEMBER, 'b1')).toBe(1)
          expect(await group.page()).toEqual(ENDED)
        },
      )
    },
    LIMIT_MS,
  )

  test(
    'the member that asked is taken out of the group: nobody would hear the answer, so the work ends',
    async () => {
      await withRoom(members({ anna: [asks('a1')], bob: [NOTES] }), async (group) => {
        expect(await group.page()).toEqual(WAITS)
        expect(await group.remove('anna')).toEqual(['removed @anna'])
        expect(await group.page()).toEqual(ENDED)
      })
    },
    LIMIT_MS,
  )

  test(
    'the member is taken out when the group has just decided to wait for it: the work ends all the same',
    async () => {
      const memberHasLeft = meetingPoint()
      // The first drive stops as well, before anybody has answered.
      let holdsTheNextStop = false
      let isAboutToStop = false
      await withRoom(
        members(
          { first: [asks('f1'), NOTES], second: [asks('s1')] },
          {
            beforeItStops: async () => {
              if (!holdsTheNextStop) return
              holdsTheNextStop = false
              isAboutToStop = true
              await memberHasLeft.reached
            },
          },
        ),
        async (group, { room }) => {
          expect(await group.page()).toEqual(WAITS)
          holdsTheNextStop = true
          await room.answer(group.taskId, 'f1')
          await group.goesOn()
          try {
            await until('the group is about to stop', async () => isAboutToStop)
            expect(await group.taskStatus()).toBe('running')
            expect(await room.remove(group.taskId, 'second')).toEqual(['removed @second'])
          } finally {
            memberHasLeft.reach()
          }
          await group.rests()
          expect(await group.turnsTold(MEMBER, 'f1')).toBe(1)
          expect(await group.page()).toEqual(ENDED)
        },
      )
    },
    LIMIT_MS,
  )

  test(
    'the last person leaves while the answer lies on the board: the group waits for it to be sent',
    async () => {
      await withRoom(members({ solo: [asks('s1'), NOTES] }), async (group, { room }) => {
        await room.answerOnTheBoard(group.taskId, 's1')
        expect(await group.removeTheHuman()).toEqual(['removed @owner'])
        expect(await group.page()).toEqual(UNSENT)

        await group.sendFromTheBoard()
        expect(await group.turnsTold(MEMBER, 's1')).toBe(1)
        expect(await group.page()).toEqual(ENDED)
      })
    },
    LIMIT_MS,
  )

  for (const { answered, what } of [
    { answered: [], what: 'neither of two questions is answered' },
    { answered: ['w1'], what: 'one of two questions is answered on the board' },
  ])
    test(
      `the last person leaves while ${what}: both are called off, and the group waits for neither`,
      async () => {
        await withRoom(members({ solo: [asks('w1', 'w2'), NOTES] }), async (group, { room }) => {
          if (answered.length > 0) await room.answerOnTheBoard(group.taskId, ...answered)
          expect(await group.removeTheHuman()).toEqual([
            'removed @owner',
            'dismissed 1 open clarify session(s) (no human member left)',
          ])
          expect(await group.questions()).toEqual({ w1: 'canceled', w2: 'canceled' })
          expect(await group.page()).toEqual(ENDED)
          // The member is not run again without its answer; `docs/audit-backlog.md` has that as an open point.
          expect(await group.turns(MEMBER)).toHaveLength(1)
        })
      },
      LIMIT_MS,
    )
})
