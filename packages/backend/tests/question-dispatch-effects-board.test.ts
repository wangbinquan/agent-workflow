// What the board says of a question before it is sent, on tasks that really ran: which wrapper goes on or starts over, how
// many more rounds a loop may go, which open wrapper steps aside. All of it is read from what the engine has written down
// about its runs. So each case first takes what the card says, then sends the question, and looks whether that happened.
//
// tests/question-dispatch-effects.test.ts has the rules themselves, scene by scene; and
// tests/question-dispatch-effects-in-front.test.ts what the card says when a node before the wrapper runs again first.
import { expect, test } from 'bun:test'
import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'

import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { patchTaskFixture } from './helpers/model'
import {
  agentNode,
  ASK,
  ASK_TWO,
  ASKED_TOO,
  DONE,
  edge,
  READY,
  say,
  taskTurns,
  TURNS_LIMIT,
  type Step,
  type TaskWithTurns,
} from './helpers/questionTurns'

/**
 * planner → rounds { writer → checker }, until the checker is content → desk { asker }. With `inABox` a git wrapper is around
 * the planner and the loop, and the asker reads what that has changed.
 */
const CHECKED = (
  agents: Readonly<Record<string, string>>,
  {
    inABox = false,
    ...rounds
  }: {
    readonly maxIterations: number
    readonly continueOnMaxIterations?: boolean
    readonly inABox?: boolean
  },
): WorkflowDefinition => ({
  $schema_version: 3,
  inputs: [{ kind: 'text', key: 'req', label: 'r' }],
  nodes: [
    { id: 'in1', kind: 'input', inputKey: 'req' } as WorkflowNode,
    ...['planner', 'writer', 'checker', 'asker'].map((id) => agentNode(id, agents)),
    { id: 'gate', kind: 'clarify', title: 'Ask', clarifyMode: 'optional' } as WorkflowNode,
    {
      id: 'rounds',
      kind: 'wrapper-loop',
      nodeIds: ['writer', 'checker'],
      ...rounds,
      exitCondition: { kind: 'port-equals', nodeId: 'checker', portName: 'out', value: READY },
      outputBindings: [{ name: 'out', bind: { nodeId: 'checker', portName: 'out' } }],
    } as unknown as WorkflowNode,
    { id: 'desk', kind: 'wrapper-git', nodeIds: ['asker', 'gate'] } as unknown as WorkflowNode,
    ...(inABox
      ? [
          {
            id: 'box',
            kind: 'wrapper-git',
            nodeIds: ['planner', 'rounds'],
          } as unknown as WorkflowNode,
        ]
      : []),
  ],
  edges: [
    edge('e1', ['in1', 'req'], ['planner', 'req']),
    edge('e2', ['planner', 'out'], ['writer', 'req']),
    edge('e3', ['writer', 'out'], ['checker', 'doc']),
    edge('e4', inABox ? ['box', 'git_diff'] : ['rounds', 'out'], ['asker', 'doc']),
    edge('e5', ['asker', '__clarify__'], ['gate', 'questions']),
    edge('e6', ['gate', 'answers'], ['asker', '__clarify_response__']),
  ],
})

const NOTHING = { goesOn: null, stepsAside: [] }

function cases(provider: ProviderHarness) {
  const start = taskTurns(provider)

  /** Sends all that is on the board, and lets the task go on to its end. */
  async function sendAll(f: TaskWithTurns) {
    await f.answerOnTheBoard()
    await f.dispatch(...(await f.unsent()))
    await f.goOn()
    expect(await f.task()).toMatchObject({ status: 'done' })
  }

  /** The loop has finished, and the asker waits in its wrapper for an answer to the question that the writer gets. */
  async function givenToTheWriter(
    checks: readonly Step[],
    rounds: Parameters<typeof CHECKED>[1] = { maxIterations: 3 },
    question = ASK,
  ) {
    const f = await start(
      { planner: [DONE], writer: [DONE], checker: checks, asker: [question, DONE] },
      ['out'],
      (agents) => ({ snapshot: CHECKED(agents, rounds) }),
    )
    expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
    await f.giveTo('writer')
    return f
  }

  test(
    'the loop around the node goes on with the rounds it has left, the open wrapper behind steps aside; once sent, nothing is said',
    async () => {
      // It has finished in its second round. This kind of loop may go only one more then.
      const f = await givenToTheWriter([say('once more'), DONE], {
        maxIterations: 3,
        continueOnMaxIterations: true,
      })
      const SAID = {
        writer: {
          goesOn: {
            wrapperNodeId: 'rounds',
            startsOver: null,
            waitsFor: null,
            loops: [{ wrapperNodeId: 'rounds', moreRounds: 1 }],
            startsOverWithOthers: null,
          },
          stepsAside: ['desk'],
        },
        asker: NOTHING,
      }
      expect(await f.announced()).toEqual(SAID)
      await f.answerOnTheBoard()
      expect(await f.announced()).toEqual(SAID)

      await f.sendStaged()
      expect(await f.announced()).toEqual({ writer: NOTHING, asker: NOTHING })

      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      const round = ['writer', 'checker']
      expect(f.turns()).toEqual(['planner', ...round, ...round, 'asker', ...round, 'asker'])
      expect(await f.causes('rounds')).toEqual(['wrapper-init', 'wrapper-goes-on'])
      expect(await f.statuses('desk')).toEqual(['done'])
    },
    TURNS_LIMIT,
  )

  test(
    'a workflow sync has changed the loop since it finished: it starts over',
    async () => {
      const f = await givenToTheWriter([DONE])
      const { workflowSnapshot } = await f.task()
      const synced = JSON.parse(workflowSnapshot) as WorkflowDefinition
      const nodes = synced.nodes.map((node) =>
        node.id === 'rounds' ? { ...node, maxIterations: 5 } : node,
      )
      await patchTaskFixture(
        f.db,
        { id: f.taskId },
        { workflowSnapshot: JSON.stringify({ ...synced, nodes }) },
      )
      expect((await f.announced()).writer).toMatchObject({
        goesOn: {
          wrapperNodeId: 'rounds',
          startsOver: { wrapperNodeId: 'rounds', reason: 'structure-changed' },
          loops: [],
        },
      })

      await sendAll(f)
      expect(await f.causes('rounds')).toEqual(['wrapper-init', 'wrapper-init'])
    },
    TURNS_LIMIT,
  )

  test(
    'a question for the node before the loop is on the board as well: the loop waits for it and starts over, and has no rounds left to say',
    async () => {
      const f = await givenToTheWriter([DONE])
      expect((await f.announced()).writer).toMatchObject({
        goesOn: { startsOver: null, loops: [{ wrapperNodeId: 'rounds', moreRounds: 2 }] },
      })
      await f.addQuestion('planner', 'Plan it shorter.')
      const said = await f.announced()
      expect(said).toEqual({
        writer: {
          goesOn: {
            wrapperNodeId: 'rounds',
            startsOver: {
              wrapperNodeId: 'rounds',
              reason: 'waits-for-question',
              nodeId: 'planner',
            },
            waitsFor: null,
            loops: [],
            startsOverWithOthers: null,
          },
          stepsAside: ['desk'],
        },
        asker: NOTHING,
        planner: { goesOn: null, stepsAside: ['desk'] },
      })
      // The list for the asker leaves that question out. It is on the board all the same.
      expect(await f.announced({ sourceNodeId: 'asker' })).toEqual({
        writer: said.writer,
        asker: NOTHING,
      })

      await sendAll(f)
      expect(await f.causes('rounds')).toEqual(['wrapper-init', 'wrapper-init'])
    },
    TURNS_LIMIT,
  )

  test(
    'the planner before the loop gets the other question of the round: the two cannot be sent together, so the card does not say what would happen then',
    async () => {
      const f = await givenToTheWriter([DONE], undefined, ASK_TWO)
      await f.giveTo('planner', ASKED_TOO)
      const goingOn = { goesOn: { startsOver: null, startsOverWithOthers: null } }
      expect((await f.announced()).writer).toMatchObject(goingOn)
      await f.answerOnTheBoard()
      expect((await f.announced()).writer).toMatchObject(goingOn)
      await expect(f.sendStaged()).rejects.toMatchObject({
        code: 'task-question-round-multi-target',
      })

      await f.giveTo('writer', ASKED_TOO)
      await f.sendStaged()
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(await f.causes('rounds')).toEqual(['wrapper-init', 'wrapper-goes-on'])
    },
    TURNS_LIMIT,
  )

  test(
    'the planner and the loop are in a wrapper that has finished too: that goes on, and in it the loop starts over',
    async () => {
      const f = await givenToTheWriter([DONE], { maxIterations: 3, inABox: true })
      const box = { wrapperNodeId: 'box', startsOver: null, startsOverWithOthers: null }
      expect((await f.announced()).writer).toMatchObject({
        goesOn: { ...box, loops: [{ wrapperNodeId: 'rounds', moreRounds: 2 }] },
      })
      await f.addQuestion('planner', 'Plan it shorter.')
      expect(await f.announced()).toMatchObject({
        writer: {
          goesOn: {
            ...box,
            startsOver: {
              wrapperNodeId: 'rounds',
              reason: 'waits-for-question',
              nodeId: 'planner',
            },
            loops: [],
          },
        },
        planner: { goesOn: box },
      })

      await sendAll(f)
      expect(await f.causes('box')).toEqual(['wrapper-init', 'wrapper-goes-on'])
      expect(await f.causes('rounds')).toEqual(['wrapper-init', 'wrapper-init'])
    },
    TURNS_LIMIT,
  )
}

describeEachProvider('what the board says before a question is sent', cases)
