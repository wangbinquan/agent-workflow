// A person can give a question that an agent asked to another node (RFC-162). Both wait on the board then: the other node
// hears the question and its answer first, and the agent that asked goes on behind it, with every answer of its round.
//
// Until 2026-12-27 these ways led nowhere:
// - Given away on the answer page, before the answers were submitted: the task failed for good (since 2026-08-30).
// - Two questions, one of them given to an earlier node, and the other answer sent from the board by itself: the rerun
//   it got waits for the earlier node, which waited for its question to be sent, and the board refused to send that
//   because of this very rerun (`task-question-node-dispatch-in-flight`). With a git wrapper around the earlier node it
//   was still so until RFC-751 looked at it again.
// - A loop went round again, or a wrapper started anew, while the question for a node in it was not sent yet: the task
//   stopped for it there, and the rerun then waited in the round before, where nobody looks. The task hung for good.
// - A question for a node in a fan-out: its parts read no questions, so that is refused.
// - Across the edge of a wrapper: a node whose wrapper had finished never heard its question, and an agent that asked
//   inside a wrapper never got its answers when a node before the wrapper had to go first. Both were refused with a reason
//   from then on, and since RFC-751 both are taken: the wrapper that has finished goes on, in the round of a loop that it
//   is in, and the open one stands aside. The cases that had locked the refusal, or that the node heard its question in the
//   next round only, have changed on purpose. finished-wrapper-goes-on.test.ts, finished-loop-goes-on.test.ts and
//   open-wrapper-stands-aside.test.ts have what the wrappers do then.
//
// Still refused is a question for a node whose branch was not taken, unless something before it runs again, and for one
// whose loop has used up its rounds (tests/rerun-out-of-reach.test.ts has the rule). What was once taken can always be
// sent: refused, it would hold the task for good.
import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
  migrateWorkflowDefinitionToLatest,
  REVIEW_INPUT_PORT_NAME,
  type NodeRunStatus,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@agent-workflow/shared'

import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import {
  nodeRunFixture,
  patchNodeRunFixture,
  readNodeRunFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import {
  ACTED,
  addManualQuestion,
  agentNode,
  ASK,
  ASK_TWO,
  ASKED,
  ASKED_TOO,
  ASKING_PERSON,
  DONE,
  edge,
  lineage,
  newId,
  READY,
  say,
  taskTurns,
  TURNS_LIMIT,
  WRITER_THEN_ASKER,
  type Step,
} from './helpers/questionTurns'
import {
  dispatchTaskQuestions,
  listTaskQuestions,
  reassignTaskQuestion,
} from './helpers/questionUseCases'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'

/** What a person asks of a node on the board. */
const REMARK = 'Shorter, please.'
const PLAN_AGAIN = 'Plan it shorter.'
const CHECK_AGAIN = 'Check the names, too.'
const WILL_NOT_RERUN = { code: 'task-question-target-will-not-rerun' }
const IN_FAN_OUT = { code: 'task-question-target-in-fan-out' }

/** writer → asker with a wrapper around `inner`. */
const WITH_A_BOX =
  (kind: 'loop' | 'git', inner: readonly ('writer' | 'asker')[]) =>
  (agents: Readonly<Record<string, string>>): WorkflowDefinition => {
    const flat = WRITER_THEN_ASKER(agents)
    const last = inner.at(-1)!
    const nodeIds = last === 'asker' ? [...inner, 'gate'] : inner
    const box =
      kind === 'git'
        ? { id: 'box', kind: 'wrapper-git', nodeIds }
        : {
            id: 'box',
            kind: 'wrapper-loop',
            nodeIds,
            maxIterations: 3,
            exitCondition: {
              kind: 'port-equals',
              nodeId: last,
              portName: 'out',
              value: READY,
            },
            outputBindings: [{ name: 'out', bind: { nodeId: last, portName: 'out' } }],
          }
    const outOfTheBox = edge('e2', ['box', kind === 'git' ? 'git_diff' : 'out'], ['asker', 'doc'])
    return {
      ...flat,
      nodes: [...flat.nodes, box as unknown as WorkflowNode],
      edges: flat.edges.map((each) => (each.id === 'e2' && last === 'writer' ? outOfTheBox : each)),
    }
  }

/** The asker in a wrapper that takes what the writer says. The asker reads that, or only what the task was given. */
const TAKEN_IN =
  (kind: 'loop' | 'git', asker: 'reads it' | 'does not') =>
  (agents: Readonly<Record<string, string>>): WorkflowDefinition => {
    const boxed = WITH_A_BOX(kind, ['asker'])(agents)
    return {
      ...boxed,
      edges: [
        ...boxed.edges.filter((each) => each.id !== 'e2'),
        edge('e2', ['writer', 'out'], ['box', 'doc']),
        asker === 'reads it'
          ? { ...edge('e5', ['box', 'doc'], ['asker', 'doc']), boundary: 'wrapper-input' }
          : edge('e5', ['in1', 'req'], ['asker', 'req']),
      ],
    }
  }

/** “Code, audit, fix”: a loop around the writer in a wrapper of its own and the asker, until the asker is content. */
const IN_ROUNDS = (
  agents: Readonly<Record<string, string>>,
  maxIterations = 3,
  kind: 'loop' | 'git' = 'git',
): WorkflowDefinition => {
  const once = WITH_A_BOX(kind, ['writer'])(agents)
  const rounds = {
    id: 'rounds',
    kind: 'wrapper-loop',
    nodeIds: ['box', 'asker', 'gate'],
    maxIterations,
    exitCondition: { kind: 'port-equals', nodeId: 'asker', portName: 'out', value: READY },
    outputBindings: [{ name: 'out', bind: { nodeId: 'asker', portName: 'out' } }],
  }
  return { ...once, nodes: [...once.nodes, rounds as unknown as WorkflowNode] }
}

/** A loop around the writer and the asker, each in a wrapper of its own, until the judge behind them is content. */
const EACH_BOXED = (
  agents: Readonly<Record<string, string>>,
  kind: 'loop' | 'git',
): WorkflowDefinition => {
  const { nodes, edges, ...rest } = IN_ROUNDS(agents)
  const boxOf = (definition: WorkflowDefinition, id: string) =>
    definition.nodes.find((node) => node.id === id)!
  const desk = { ...boxOf(WITH_A_BOX(kind, ['asker'])(agents), 'box'), id: 'desk' } as WorkflowNode
  const rounds = {
    ...boxOf({ ...rest, nodes, edges }, 'rounds'),
    nodeIds: ['box', 'desk', 'judge'],
    exitCondition: { kind: 'port-equals', nodeId: 'judge', portName: 'out', value: READY },
    outputBindings: [{ name: 'out', bind: { nodeId: 'judge', portName: 'out' } }],
  } as unknown as WorkflowNode
  return {
    ...rest,
    nodes: [...nodes.filter(({ id }) => id !== 'rounds'), desk, agentNode('judge', agents), rounds],
    edges: [...edges, edge('e5', ['desk', kind === 'git' ? 'git_diff' : 'out'], ['judge', 'doc'])],
  }
}

/** planner → the writer in its wrapper → asker. The writer is told what the planner says, or the wrapper only. */
const PLANNED = (
  agents: Readonly<Record<string, string>>,
  kind: 'loop' | 'git' = 'git',
  told: 'writer' | 'box' = 'writer',
): WorkflowDefinition => {
  const boxed = WITH_A_BOX(kind, ['writer'])(agents)
  return {
    ...boxed,
    nodes: [...boxed.nodes, agentNode('planner', agents)],
    edges: [
      ...boxed.edges.filter((each) => told === 'box' || each.id !== 'e1'),
      edge('e0', ['in1', 'req'], ['planner', 'req']),
      edge('e5', ['planner', 'out'], [told, 'req']),
    ],
  }
}

/** planner → writer → asker, which is told what the task was given as well: it works although the writer is not needed. */
const BRANCHED = (agents: Readonly<Record<string, string>>): WorkflowDefinition => {
  const flat = WRITER_THEN_ASKER(agents)
  return {
    ...flat,
    nodes: [...flat.nodes, agentNode('planner', agents)],
    edges: [
      ...flat.edges.filter((each) => each.id !== 'e1'),
      edge('e0', ['in1', 'req'], ['planner', 'req']),
      edge('e1', ['planner', 'out'], ['writer', 'req']),
      edge('e5', ['in1', 'req'], ['asker', 'req']),
    ],
  }
}

/** A loop around planner → writer → asker, until the asker is content. */
const ALL_IN_ROUNDS = (agents: Readonly<Record<string, string>>): WorkflowDefinition => {
  const { nodes, edges } = PLANNED(agents)
  const boxed = WITH_A_BOX('loop', ['writer', 'asker'])(agents)
  const rounds = boxed.nodes.find(({ id }) => id === 'box') as WorkflowNode & { nodeIds: string[] }
  return {
    ...boxed,
    nodes: [
      ...nodes.filter(({ id }) => id !== 'box'),
      { ...rounds, nodeIds: ['planner', ...rounds.nodeIds] } as WorkflowNode,
    ],
    edges: [...edges.filter((each) => each.id !== 'e2'), boxed.edges.find((e) => e.id === 'e2')!],
  }
}

/** A turn that lasts until the test has acted. */
const WHILE = (step: Step): Step => ({ ...step, waitFile: ACTED })

function cases(provider: ProviderHarness) {
  const start = taskTurns(provider)

  /** The writer is done, and the asker waits for answers. */
  async function asked(asks: Step, graph = WRITER_THEN_ASKER, ...then: Step[]) {
    const f = await start({ writer: [DONE], asker: [asks, ...then, DONE] }, ['out'], (agents) => ({
      snapshot: graph(agents),
    }))
    expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
    /**
     * What waits in 待下发 is sent: the writer is told its question, then the asker all answers. It follows the writer, with
     * the rerun that it has already, if it has one: it gets none of its own.
     */
    const sendAll = async (before: readonly string[]) => {
      const itsRuns = await f.statuses('asker')
      await f.sendStaged()
      expect(await f.statuses('asker')).toEqual(itsRuns)
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual([...before, 'writer', 'asker'])
      const [toWriter, toAsker] = [await f.prompts('writer'), await f.prompts('asker')]
      expect(toWriter.at(-1)).toContain(ASKED)
      expect(toWriter.at(-1)).not.toContain(ASKED_TOO)
      expect(toAsker.at(-1)).toContain(ASKED)
      if (asks === ASK_TWO) expect(toAsker.at(-1)).toContain(ASKED_TOO)
    }
    return { ...f, sendAll }
  }

  /** What is on the board is sent, with a question to the writer. The writer hears it, `next` goes on, and that is all. */
  async function sendToTheWriter(f: Awaited<ReturnType<typeof start>>, ...next: string[]) {
    const before = f.turns()
    await f.dispatch(...(await f.unsent()))
    await f.goOn()
    expect(await f.task()).toMatchObject({ status: 'done' })
    expect(f.turns()).toEqual([...before, 'writer', ...next])
    expect((await f.prompts('writer')).at(-1)).toContain(REMARK)
  }

  test.each([
    ['the only question', ASK, 'continue'],
    ['one of two questions', ASK_TWO, 'continue'],
    ['one of the last two questions', ASK_TWO, 'stop'],
  ] as const)(
    '%s is given away on the answer page: the submitted round waits in 待下发, and one press sends all of it',
    async (_, asks, directive) => {
      const f = await asked(asks)
      await f.giveTo('writer')
      await f.answer(directive)
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(await f.statuses('asker')).toEqual(['done'])

      await f.sendAll(['writer', 'asker'])
    },
    TURNS_LIMIT,
  )

  test.each([
    ['there is no wrapper', WRITER_THEN_ASKER],
    ['that node is in a git wrapper', WITH_A_BOX('git', ['writer'])],
    ['the agent that asked is in a loop, and reads what it takes', TAKEN_IN('loop', 'reads it')],
    ['the agent that asked is in a loop, which takes what it says', TAKEN_IN('loop', 'does not')],
    ['it is in a git wrapper, which takes what that node says', TAKEN_IN('git', 'does not')],
  ])(
    'the other answer is sent from the board by itself, and %s: the question that was given away can still be sent, and goes first',
    async (_, graph) => {
      const f = await asked(ASK_TWO, graph)
      await f.giveTo('writer')
      await f.answerOnTheBoard()
      await f.dispatch(...(await f.unsent(ASKED_TOO)))
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(await f.statuses('asker')).toEqual(['done', 'pending'])
      expect(f.turns()).toEqual(['writer', 'asker'])

      await f.sendAll(['writer', 'asker'])
    },
    TURNS_LIMIT,
  )

  test(
    'the same after the service started anew in between',
    async () => {
      const f = await asked(ASK_TWO)
      await f.giveTo('writer')
      await f.answerOnTheBoard()
      await f.dispatch(...(await f.unsent(ASKED_TOO)))
      await f.goOn()
      await f.restart()
      expect(await f.statuses('asker')).toEqual(['done', 'interrupted'])

      await f.sendAll(['writer', 'asker'])
    },
    TURNS_LIMIT,
  )

  test.each(['loop', 'git'] as const)(
    'a person’s question for a node in a finished %s wrapper is sent by itself, and waits for one that is before the wrapper: the next one can still be sent together with that',
    async (kind) => {
      const f = await start(
        { planner: [DONE], writer: [DONE], asker: [ASK, DONE] },
        ['out'],
        (agents) => ({ snapshot: PLANNED(agents, kind, 'box') }),
      )
      await f.addQuestion('planner', PLAN_AGAIN)
      await f.addQuestion('writer', REMARK)
      await f.dispatch(...(await f.unsent(REMARK)))
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(await f.statuses('writer')).toEqual(['done', 'pending'])

      await f.addQuestion('writer', CHECK_AGAIN)
      await f.answerOnTheBoard()
      await f.dispatch(...(await f.unsent()))
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual(['planner', 'writer', 'asker', 'planner', 'writer', 'asker'])
      expect((await f.prompts('planner')).at(-1)).toContain(PLAN_AGAIN)
      // The wrapper has started over for the planner, and both are heard in its new body.
      const [toWriter, toAsker] = [await f.prompts('writer'), await f.prompts('asker')]
      expect(toWriter.at(-1)).toContain(REMARK)
      expect(toWriter.at(-1)).toContain(CHECK_AGAIN)
      expect(toAsker.at(-1)).toContain(ASKED)
    },
    TURNS_LIMIT,
  )

  test.each(['loop', 'git'] as const)(
    'both nodes are in one %s wrapper: they go on in it, one behind the other',
    async (kind) => {
      const f = await asked(ASK_TWO, WITH_A_BOX(kind, ['writer', 'asker']))
      await f.giveTo('writer')
      await f.answer('continue')
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })

      await f.sendAll(['writer', 'asker'])
      expect(await f.statuses('box')).toEqual(['done'])
    },
    TURNS_LIMIT,
  )

  test.each([
    ['its loop', WITH_A_BOX('loop', ['writer'])],
    ['its git wrapper', WITH_A_BOX('git', ['writer'])],
    [
      'its git wrapper in the last round of a loop',
      (agents: Parameters<typeof IN_ROUNDS>[0]) => IN_ROUNDS(agents, 1),
    ],
  ])(
    '%s has finished: that goes on, the node hears the question, and the agent that asked goes on behind it',
    async (_, graph) => {
      const f = await asked(ASK_TWO, graph)
      await f.giveTo('writer')
      await f.answer('continue')
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })

      await f.sendAll(['writer', 'asker'])
      expect(await f.statuses('box')).toEqual(['done', 'done'])
    },
    TURNS_LIMIT,
  )

  test.each(['loop', 'git'] as const)(
    'the %s wrapper of that node has finished in this round of a loop: it hears a person’s question in this round, not in the next one',
    async (kind) => {
      const f = await asked(ASK, (agents) => IN_ROUNDS(agents, 3, kind), say('once more'))
      await f.addQuestion('writer', REMARK)
      await f.dispatch(...(await f.unsent(REMARK)))
      await f.goOn()
      // The agent that asked still waits for its answer.
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(f.turns()).toEqual(['writer', 'asker', 'writer'])
      expect((await f.prompts('writer')).at(-1)).toContain(REMARK)

      await f.answer('continue')
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual(['writer', 'asker', 'writer', 'asker', 'writer', 'asker'])
    },
    TURNS_LIMIT,
  )

  describe.each(['loop', 'git'] as const)(
    'the agent that asked waits in an open %s wrapper of its own, in the same loop',
    (kind) => {
      /** `ask` puts a question for the writer on the board. Its wrapper has finished in this round. */
      async function heardInThisRound(
        ask: (f: Awaited<ReturnType<typeof start>>) => Promise<string>,
      ) {
        const f = await start(
          { writer: [DONE], asker: [ASK, DONE], judge: [say('once more'), DONE] },
          ['out'],
          (agents) => ({ snapshot: EACH_BOXED(agents, kind) }),
        )
        expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
        const question = await ask(f)
        await f.dispatch(...(await f.unsent()))
        await f.goOn()
        expect(await f.task()).toMatchObject({ status: 'done' })
        const round = ['writer', 'asker', 'judge']
        expect(f.turns()).toEqual(['writer', 'asker', ...round, ...round])
        expect((await f.prompts('asker'))[1]).toContain(ASKED)
        expect((await f.prompts('writer'))[1]).toContain(question)
        expect(await f.statuses('box')).toEqual(['done', 'done', 'done'])
        // It stands aside, and goes on in the same run.
        expect(await f.statuses('desk')).toEqual(['done', 'done'])
      }

      test(
        'its question for the node whose wrapper has finished: that node hears it first, and it goes on behind it',
        async () => {
          await heardInThisRound(async (f) => {
            await f.giveTo('writer')
            await f.answer('continue')
            await f.goOn()
            expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
            return ASKED
          })
        },
        TURNS_LIMIT,
      )

      test(
        'a person’s own question for that node, sent together with the answers: the same',
        async () => {
          await heardInThisRound(async (f) => {
            await f.addQuestion('writer', REMARK)
            await f.answerOnTheBoard()
            return REMARK
          })
        },
        TURNS_LIMIT,
      )
    },
  )

  test.each(['loop', 'git'] as const)(
    'a person asks both, and sends it together: the asker waits for the node in the finished %s wrapper',
    async (kind) => {
      const f = await asked(ASK, (agents) => IN_ROUNDS(agents, 3, kind), WHILE(DONE))
      await f.answer('continue')
      await f.duringTurn(3, async () => {
        await f.addQuestion('writer', REMARK)
        await f.addQuestion('asker', CHECK_AGAIN)
      })
      await f.dispatch(...(await f.unsent()))
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual(['writer', 'asker', 'asker', 'writer', 'asker'])
      expect((await f.prompts('writer')).at(-1)).toContain(REMARK)
      expect((await f.prompts('asker')).at(-1)).toContain(CHECK_AGAIN)
    },
    TURNS_LIMIT,
  )

  test.each([
    ['would go round again', say('once more')],
    ['would end', DONE],
  ])(
    'a person’s question for a node whose wrapper has finished is not sent yet when the loop around it %s: it stops in this round',
    async (_, saysMeanwhile) => {
      const f = await asked(ASK, IN_ROUNDS, WHILE(saysMeanwhile))
      await f.answer('continue')
      await f.duringTurn(3, () => f.addQuestion('writer', REMARK))
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(f.turns()).toEqual(['writer', 'asker', 'asker'])
      expect(await f.statuses('rounds')).toEqual(['awaiting_human'])

      await sendToTheWriter(f, 'asker')
      expect(await f.statuses('box')).toEqual(['done', 'done'])
      expect(await f.statuses('rounds')).toEqual(['done'])
    },
    TURNS_LIMIT,
  )

  test(
    'the loop goes round again before a person’s question is sent, for a node that is not reached yet in the new round: the node hears it there',
    async () => {
      const f = await start(
        { planner: [DONE, WHILE(DONE)], writer: [DONE], asker: [ASK, say('once more'), DONE] },
        ['out'],
        (agents) => ({ snapshot: ALL_IN_ROUNDS(agents) }),
      )
      await f.answer('continue')
      // The planner’s second turn is the fifth: planner, writer, asker, and the asker with its answer.
      await f.duringTurn(5, () => f.addQuestion('writer', REMARK))
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(f.turns()).toEqual(['planner', 'writer', 'asker', 'asker', 'planner'])

      await sendToTheWriter(f, 'asker')
      expect(await f.statuses('writer')).toEqual(['done', 'done'])
    },
    TURNS_LIMIT,
  )

  test(
    'a finished wrapper starts over behind another node before the question is sent: the same',
    async () => {
      const f = await start(
        { planner: [DONE, WHILE(DONE)], writer: [DONE], asker: [ASK, DONE] },
        ['out'],
        (agents) => ({ snapshot: PLANNED(agents) }),
      )
      await f.addQuestion('planner', PLAN_AGAIN)
      await f.answerOnTheBoard()
      await f.dispatch(...(await f.unsent()))
      await f.duringTurn(4, () => f.addQuestion('writer', REMARK))
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(f.turns()).toEqual(['planner', 'writer', 'asker', 'planner'])

      await sendToTheWriter(f, 'asker')
      expect((await f.prompts('asker')).at(-1)).toContain(ASKED)
      expect(await f.statuses('writer')).toEqual(['done', 'done'])
      expect(await f.statuses('box')).toEqual(['done', 'done'])
    },
    TURNS_LIMIT,
  )

  test(
    'a node whose branch was not taken gets no question, unless something before it runs again and takes the branch',
    async () => {
      const NOT_TAKEN: Step = { output: { 'out" active="false': 'not needed' } }
      const f = await start(
        { planner: [NOT_TAKEN, DONE], writer: [DONE], asker: [ASK, DONE] },
        ['out'],
        (agents) => ({ snapshot: BRANCHED(agents) }),
        { planner: { branchPorts: ['out'] } },
      )
      expect(await f.statuses('writer')).toEqual(['skipped'])
      await expect(f.addQuestion('writer', REMARK)).rejects.toMatchObject(WILL_NOT_RERUN)
      // What only the planner was asked goes away with the question, so nothing would run the planner again then.
      await f.giveTo('planner')
      await expect(f.giveTo('writer')).rejects.toMatchObject(WILL_NOT_RERUN)
      await f.giveTo('asker')

      await f.addQuestion('planner', PLAN_AGAIN)
      await f.addQuestion('writer', REMARK)
      await f.answerOnTheBoard()
      await f.dispatch(...(await f.unsent()))
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual(['planner', 'asker', 'planner', 'writer', 'asker'])
      expect((await f.prompts('planner')).at(-1)).toContain(PLAN_AGAIN)
      expect((await f.prompts('writer')).at(-1)).toContain(REMARK)
      expect((await f.prompts('asker')).at(-1)).toContain(ASKED)
    },
    TURNS_LIMIT,
  )

  // Such a question was taken until 2026-12-30: the planner heard its own, the loop did not start, and nobody the other one.
  test(
    'a loop has used up its rounds: the node in it gets no question, also when the one before the loop has one and runs again',
    async () => {
      const f = await start(
        { planner: [DONE], writer: [say('not yet')], asker: [DONE] },
        ['out'],
        (agents) => ({ snapshot: PLANNED(agents, 'loop') }),
      )
      const usedUp = { status: 'failed', errorMessage: 'wrapper-loop-exhausted' }
      expect(await f.task()).toMatchObject(usedUp)
      await f.addQuestion('planner', PLAN_AGAIN)
      await expect(f.addQuestion('writer', REMARK)).rejects.toMatchObject(WILL_NOT_RERUN)
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })

      await f.dispatch(...(await f.unsent()))
      await f.goOn()
      expect(await f.task()).toMatchObject(usedUp)
      expect(f.turns()).toEqual(['planner', 'writer', 'writer', 'writer', 'planner'])
      expect((await f.prompts('planner')).at(-1)).toContain(PLAN_AGAIN)
      expect(await f.statuses('box')).toEqual(['exhausted'])
    },
    TURNS_LIMIT,
  )

  test(
    'a wrapper that failed starts anew when the task goes on: the node in it can get a question, and hears it then',
    async () => {
      const f = await start(
        { writer: [{ crash: true }, DONE], asker: [DONE] },
        ['out'],
        (agents) => ({ snapshot: WITH_A_BOX('git', ['writer'])(agents) }),
      )
      expect(await f.task()).toMatchObject({ status: 'failed' })
      await f.addQuestion('writer', REMARK)
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(f.turns()).toEqual(['writer'])

      await sendToTheWriter(f, 'asker')
      expect(await f.statuses('box')).toEqual(['failed', 'done'])
    },
    TURNS_LIMIT,
  )

  test.each(['loop', 'git'] as const)(
    'the agent that asked is in an open %s wrapper: that stands aside for the node before it, and goes on in the same run',
    async (kind) => {
      const f = await asked(ASK_TWO, WITH_A_BOX(kind, ['asker']))
      await f.giveTo('writer')
      await f.answer('continue')
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })

      await f.sendAll(['writer', 'asker'])
      expect(await f.statuses('box')).toEqual(['done'])
    },
    TURNS_LIMIT,
  )

  test(
    'a person’s own question for that node, sent together with the answers: the same',
    async () => {
      const f = await asked(ASK, WITH_A_BOX('loop', ['asker']))
      await f.addQuestion('writer', REMARK)
      await f.answerOnTheBoard()
      await sendToTheWriter(f, 'asker')
      expect((await f.prompts('asker')).at(-1)).toContain(ASKED)
      expect(await f.statuses('box')).toEqual(['done'])
    },
    TURNS_LIMIT,
  )

  test(
    'the agent inside takes such a question over: it gets a turn for its answers, and one for the question',
    async () => {
      const f = await asked(ASK, WITH_A_BOX('loop', ['asker']))
      await f.addQuestion('writer', REMARK)
      await f.answerOnTheBoard()
      await f.giveTo('asker', REMARK)
      await f.dispatch(...(await f.unsent()))
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual(['writer', 'asker', 'asker', 'asker'])
      const told = (await f.prompts('asker')).slice(1).join('\n')
      expect(told).toContain(ASKED)
      expect(told).toContain(REMARK)
    },
    TURNS_LIMIT,
  )

  test(
    'given to that node after the agent inside had its answer: the wrapper starts over behind it',
    async () => {
      const f = await asked(ASK, WITH_A_BOX('loop', ['asker']), {
        ...DONE,
        waitFile: ACTED,
      })
      await f.answer('continue')
      await f.duringTurn(3, () => f.giveTo('writer'))
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(f.turns()).toEqual(['writer', 'asker', 'asker'])

      await f.dispatch(...(await f.unsent()))
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual(['writer', 'asker', 'asker', 'writer', 'asker'])
      expect((await f.prompts('writer')).at(-1)).toContain(ASKED)
      expect(await f.statuses('box')).toEqual(['done', 'done'])
    },
    TURNS_LIMIT,
  )
}

describeEachProvider('a question given to another node', cases)

describeEachProvider(
  'a node will not run again by itself, and somebody can still start what comes before it; and where the rerun waits then',
  (harness) => {
    const NAMES = { planner: 'planner', writer: 'writer', asker: 'asker' }

    /** A task that waits for a person. Its runs are only written down. `stored`: a launch stores today's shape. */
    async function waiting(
      workflow: WorkflowDefinition,
      status: 'awaiting_human' | 'awaiting_review',
      stored: 'today' | 'as it is' = 'today',
    ) {
      const { db } = harness
      const snapshot = stored === 'today' ? migrateWorkflowDefinitionToLatest(workflow) : workflow
      const taskId = newId()
      await workflowFixture(db, { id: taskId, name: 'wf', definition: JSON.stringify(snapshot) })
      await taskFixture(db, {
        id: taskId,
        name: 'manual question',
        workflowId: taskId,
        workflowSnapshot: JSON.stringify(snapshot),
        repoPath: '/tmp/r',
        worktreePath: '',
        baseBranch: 'main',
        branch: 'b',
        status,
        inputs: '{}',
        startedAt: Date.now(),
        ...lineage(taskId),
      })
      return {
        run: async (
          nodeId: string,
          status: NodeRunStatus,
          place: {
            readonly containerRunId?: string
            readonly iteration?: number
            readonly reviewIteration?: number
          } = {},
        ) => {
          const id = newId()
          await nodeRunFixture(db, { id, taskId, nodeId, status, ...place })
          return id
        },
        /** A loop that waits in one of its rounds, and keeps which one that is. */
        loop: async (nodeId: string, round: number) => {
          const id = newId()
          const wrapperProgressJson = { kind: 'loop', iteration: round, phase: 'awaiting' }
          const status = 'awaiting_human'
          await nodeRunFixture(db, { id, taskId, nodeId, status, wrapperProgressJson })
          return id
        },
        newestRun: async (nodeId: string) =>
          (await readNodeRunFixtures(db, { $and: [{ taskId }, { nodeId }] }))
            .sort((a, b) => (a.id < b.id ? -1 : 1))
            .at(-1),
        send: (id: string) =>
          dispatchTaskQuestions(db, taskExecutionParticipants, taskId, [id], ASKING_PERSON),
        ask: (nodeId: string, body = REMARK) => addManualQuestion(db, taskId, nodeId, body),
        move: (id: string, nodeId: string) =>
          reassignTaskQuestion(db, taskExecutionParticipants, id, nodeId, ASKING_PERSON),
        targets: async () =>
          (await listTaskQuestions(db, taskExecutionParticipants, taskId)).map(
            (card) => card.effectiveTargetNodeId,
          ),
      }
    }

    interface Seed {
      readonly shows?: 'helper' | 'writer'
      readonly sendsBackTo?: Readonly<Record<string, readonly string[]>>
      readonly status?: NodeRunStatus
      readonly stored?: 'today' | 'as it is'
    }

    /** planner → box { writer } → asker, and helper beside them. A review of one of them waits. */
    async function seeded(review: Seed) {
      const flat = PLANNED(NAMES, 'loop')
      const snapshot = {
        ...flat,
        nodes: [
          ...flat.nodes,
          agentNode('helper', { helper: 'helper' }),
          { id: 'review', kind: 'review', title: 'Look', ...review.sendsBackTo } as WorkflowNode,
        ],
        edges: [
          ...flat.edges,
          edge('e9', [review.shows ?? 'helper', 'out'], ['review', REVIEW_INPUT_PORT_NAME]),
        ],
      }
      const f = await waiting(snapshot, 'awaiting_review', review.stored)
      await f.run('planner', 'done')
      await f.run('helper', 'done')
      const reviewRun = await f.run('review', review.status ?? 'awaiting_review')
      return {
        ...f,
        approve: () => patchNodeRunFixture(harness.db, { id: reviewRun }, { status: 'done' }),
      }
    }
    /** The loop has used up its rounds. */
    async function seed(review: Seed) {
      const f = await seeded(review)
      await f.run('writer', 'done', { containerRunId: await f.run('box', 'exhausted') })
      return f
    }
    /** The loop has finished, and the branch of the asker was not taken. */
    async function seedNotTaken(review: Seed) {
      const f = await seeded(review)
      await f.run('writer', 'done', { containerRunId: await f.run('box', 'done') })
      await f.run('asker', 'skipped')
      return f
    }

    test('a loop around it goes on with another round, but not after its last one', async () => {
      const inRound = async (last: number) => {
        const f = await waiting(IN_ROUNDS(NAMES), 'awaiting_human')
        const rounds = await f.loop('rounds', last)
        for (let iteration = 0; iteration <= last; iteration++) {
          const place = { containerRunId: rounds, iteration }
          // The writer's branch was not taken in any of them.
          const containerRunId = await f.run('box', 'done', place)
          await f.run('writer', 'skipped', { containerRunId, iteration })
          await f.run('asker', iteration < last ? 'done' : 'awaiting_human', place)
        }
        return f
      }
      const second = await inRound(1)
      await second.ask('writer')
      expect(await second.targets()).toEqual(['writer'])
      const third = await inRound(2)
      await expect(third.ask('writer')).rejects.toMatchObject(WILL_NOT_RERUN)
    })

    test.each<[string, Seed]>([
      ['a review can reject to the loop', { sendsBackTo: { rerunnableOnReject: ['box'] } }],
      ['a review can ask the loop for changes', { sendsBackTo: { rerunnableOnIterate: ['box'] } }],
    ])('%s: the node in a used-up loop gets its question', async (_, review) => {
      const f = await seed(review)
      await f.ask('writer')
      expect(await f.targets()).toEqual(['writer'])
    })

    // Nothing starts the loop again for it.
    test('a review can only reject to a node before the used-up loop: the node in there gets none', async () => {
      const f = await seed({ sendsBackTo: { rerunnableOnReject: ['planner'] } })
      await expect(f.ask('writer')).rejects.toMatchObject(WILL_NOT_RERUN)
    })

    test.each<[string, Seed]>([
      [
        'a review can reject to a node before it',
        { sendsBackTo: { rerunnableOnReject: ['planner'] } },
      ],
      ['a review shows what comes out of the loop before it', { shows: 'writer' }],
      ['the same in a task of an older version', { shows: 'writer', stored: 'as it is' }],
    ])('%s: a node whose branch was not taken gets its question', async (_, review) => {
      const f = await seedNotTaken(review)
      await f.ask('asker')
      expect(await f.targets()).toEqual(['asker'])
    })

    test.each<[string, Seed]>([
      ['the review only goes back to a node beside them', {}],
      ['the review is over', { status: 'done', sendsBackTo: { rerunnableOnReject: ['planner'] } }],
    ])('%s: both are refused', async (_, review) => {
      await expect((await seed(review)).ask('writer')).rejects.toMatchObject(WILL_NOT_RERUN)
      const notTaken = await seedNotTaken(review)
      await expect(notTaken.ask('asker')).rejects.toMatchObject(WILL_NOT_RERUN)
      // The loop has finished, and goes on for the writer.
      await notTaken.ask('writer')
      expect(await notTaken.targets()).toEqual(['writer'])
    })

    test('taken while a review could still send the task back, it can be sent after that has approved', async () => {
      const f = await seed({ sendsBackTo: { rerunnableOnReject: ['box'] } })
      const id = await f.ask('writer')
      const before = await f.newestRun('writer')
      await f.approve()
      await expect(f.ask('writer', 'Again.')).rejects.toMatchObject(WILL_NOT_RERUN)
      await f.send(id)
      expect(await f.newestRun('writer')).toMatchObject({
        status: 'pending',
        containerRunId: before!.containerRunId,
        retryIndex: 1,
      })
    })

    test('a loop has gone round again: the rerun waits in the round it is in now, as a first run there', async () => {
      const f = await waiting(ALL_IN_ROUNDS(NAMES), 'awaiting_human')
      const loop = await f.loop('box', 1)
      const place = (iteration: number) => ({ containerRunId: loop, iteration })
      const reviewed = { reviewIteration: 2 }
      for (const nodeId of ['planner', 'writer', 'asker'])
        await f.run(nodeId, 'done', { ...place(0), ...reviewed })
      await f.run('planner', 'done', { ...place(1), ...reviewed })
      const rerun = async (nodeId: string) => {
        await f.send(await f.ask(nodeId))
        return await f.newestRun(nodeId)
      }
      const waits = { status: 'pending', ...place(1) }
      // Nothing comes along from the round before.
      const first = { ...waits, retryIndex: 0, reviewIteration: 0 }
      expect(await rerun('writer')).toMatchObject(first)
      // The planner has run in this round: its rerun goes on from there.
      const again = { ...waits, retryIndex: 1, ...reviewed }
      expect(await rerun('planner')).toMatchObject(again)
    })

    test('the parts of a fan-out read no questions: refused, though the loop around it goes round again', async () => {
      const inRounds = IN_ROUNDS(NAMES)
      const snapshot = {
        ...inRounds,
        nodes: inRounds.nodes.map((node) =>
          node.id === 'box'
            ? ({ ...node, kind: 'wrapper-fanout', shardSourcePort: 'docs' } as WorkflowNode)
            : node,
        ),
        // Nothing here drives the task: what goes into the fan-out, and comes out, does not matter.
        edges: inRounds.edges.filter(({ id }) => id !== 'e1' && id !== 'e2'),
      }
      const f = await waiting(snapshot, 'awaiting_human')
      const rounds = await f.loop('rounds', 0)
      const box = await f.run('box', 'done', { containerRunId: rounds })
      await f.run('writer', 'done', { containerRunId: box })
      await f.run('asker', 'awaiting_human', { containerRunId: rounds })
      await expect(f.ask('writer')).rejects.toMatchObject(IN_FAN_OUT)
      const id = await f.ask('asker')
      await expect(f.move(id, 'writer')).rejects.toMatchObject(IN_FAN_OUT)
      expect(await f.targets()).toEqual(['asker'])
    })

    test('a question that is still to be sent to the node before it counts, but not where it was before it is moved', async () => {
      const f = await seedNotTaken({})
      const first = await f.ask('planner', PLAN_AGAIN)
      await expect(f.move(first, 'asker')).rejects.toMatchObject(WILL_NOT_RERUN)
      const second = await f.ask('asker')
      await f.move(second, 'helper')
      await f.move(second, 'asker')
      await f.move(first, 'helper')
      await expect(f.ask('asker', 'Again.')).rejects.toMatchObject(WILL_NOT_RERUN)
      expect((await f.targets()).sort()).toEqual(['asker', 'helper'])
    })

    test.each([
      ['sent', { dispatchedAt: 1 }],
      ['confirmed', { confirmation: 'confirmed' }],
    ] as const)('one that was %s counts no more', async (_, state) => {
      const f = await seedNotTaken({})
      const first = await f.ask('planner', PLAN_AGAIN)
      const { taskQuestions } = tablesOf(harness.db)
      await harness.db.update(taskQuestions).set(state).where(eq(taskQuestions.id, first))
      await expect(f.ask('asker')).rejects.toMatchObject(WILL_NOT_RERUN)
    })
  },
)
