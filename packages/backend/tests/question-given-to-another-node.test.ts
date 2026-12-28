// A person can give a question that an agent asked to another node (RFC-162). Both wait on the board then: the other node
// hears the question and its answer first, and the agent that asked goes on behind it, with every answer of its round.
//
// Until 2026-12-27 these ways led nowhere:
// - Given away on the answer page, before the answers were submitted: the task failed for good (since 2026-08-30).
// - Two questions, one of them given to an earlier node, and the other answer sent from the board by itself: the rerun
//   it got waits for the earlier node, which waited for its question to be sent, and the board refused to send that
//   because of this very rerun (`task-question-node-dispatch-in-flight`).
// - Across the edge of a wrapper: a node whose wrapper had finished for good never heard its question, and an agent that
//   asked inside a wrapper never got its answers when a node before the wrapper had to go first. Both are refused with a
//   reason (tests/rerun-out-of-reach.test.ts has the rule).
// - A loop went round again, or a wrapper started anew, while the question for a node in it was not sent yet: the task
//   stopped for it there, and the rerun then waited in the round before, where nobody looks. The task hung for good.
// - Two questions sent together, the first for a node whose wrapper, a loop, had finished in this round of an outer loop:
//   the agent behind it was to wait for that node, which gets its turn in the next round only. It was passed over in its
//   own round, and when that was the last one it never heard its question.
// - A question for a node in a fan-out: its parts read no questions, so that is refused as well.
// A node whose wrapper runs again hears its question then, which is no news and must stay: in the next round of a loop
// (“code, audit, fix”), or because something before the wrapper runs again.
//
// What was once taken can always be sent. When the wrapper has finished for good since then, nobody hears it, and the
// task ends, as it always did: refused, it would hold the task for good.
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
const OPEN_WRAPPER = { code: 'task-question-open-wrapper-behind-target' }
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

/** planner → the writer in its wrapper → asker. */
const PLANNED = (
  agents: Readonly<Record<string, string>>,
  kind: 'loop' | 'git' = 'git',
): WorkflowDefinition => {
  const boxed = WITH_A_BOX(kind, ['writer'])(agents)
  return {
    ...boxed,
    nodes: [...boxed.nodes, agentNode('planner', agents)],
    edges: [
      ...boxed.edges.filter((each) => each.id !== 'e1'),
      edge('e0', ['in1', 'req'], ['planner', 'req']),
      edge('e1', ['planner', 'out'], ['writer', 'req']),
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
    /** What waits in 待下发 is sent: the writer is told its question, then the asker all answers. */
    const sendAll = async (...before: string[]) => {
      const asker = await f.statuses('asker')
      await f.sendStaged()
      // It follows the writer: no rerun of its own.
      expect(await f.statuses('asker')).toEqual(asker)
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual([...before, 'writer', 'asker'])
      const [toWriter, toAsker] = [await f.prompts('writer'), await f.prompts('asker')]
      expect(toWriter.at(-1)).toContain(ASKED)
      expect(toWriter.at(-1)).not.toContain(ASKED_TOO)
      expect(toAsker.at(-1)).toContain(ASKED)
      if (asks === ASK_TWO) expect(toAsker.at(-1)).toContain(ASKED_TOO)
    }
    /** The round is answered on the answer page, and its agent goes on by itself. */
    const answerAndFinish = async () => {
      await f.answer('continue')
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual(['writer', 'asker', 'asker'])
      expect((await f.prompts('asker')).at(-1)).toContain(ASKED)
    }
    return { ...f, sendAll, answerAndFinish }
  }

  /** Answers and a person's question are two kinds: the agent gets a turn for each, one after the other. */
  async function sendBothToTheAsker(f: Awaited<ReturnType<typeof asked>>) {
    await f.dispatch(...(await f.unsent()))
    await f.goOn()
    expect(await f.task()).toMatchObject({ status: 'done' })
    expect(f.turns()).toEqual(['writer', 'asker', 'asker', 'asker'])
    const told = (await f.prompts('asker')).slice(1).join('\n')
    expect(told).toContain(ASKED)
    expect(told).toContain(REMARK)
  }

  /** The task waits for a question to the writer. It is sent, the writer hears it, `next` goes on, and that is all. */
  async function sendToTheWriter(f: Awaited<ReturnType<typeof start>>, ...next: string[]) {
    const before = f.turns()
    await f.dispatch(...(await f.unsent(REMARK)))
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

      await f.sendAll('writer', 'asker')
    },
    TURNS_LIMIT,
  )

  test(
    'the other answer is sent from the board by itself: the question that was given away can still be sent, and goes first',
    async () => {
      const f = await asked(ASK_TWO)
      await f.giveTo('writer')
      await f.answerOnTheBoard()
      await f.dispatch(...(await f.unsent(ASKED_TOO)))
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(await f.statuses('asker')).toEqual(['done', 'pending'])
      expect(f.turns()).toEqual(['writer', 'asker'])

      await f.sendAll('writer', 'asker')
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

      await f.sendAll('writer', 'asker')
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

      await f.sendAll('writer', 'asker')
      expect(await f.statuses('box')).toEqual(['done'])
    },
    TURNS_LIMIT,
  )

  test.each(['loop', 'git'] as const)(
    'a node whose %s wrapper has finished will not run again: it gets no question, neither an agent’s nor a person’s',
    async (kind) => {
      const f = await asked(ASK_TWO, WITH_A_BOX(kind, ['writer']))
      await expect(f.giveTo('writer')).rejects.toMatchObject(WILL_NOT_RERUN)
      await expect(f.addQuestion('writer', REMARK)).rejects.toMatchObject(WILL_NOT_RERUN)

      await f.answerAndFinish()
    },
    TURNS_LIMIT,
  )

  test(
    'the same in the last round of a loop: the wrapper has finished in it, and there is no other round',
    async () => {
      const f = await asked(ASK_TWO, (agents) => IN_ROUNDS(agents, 1))
      await expect(f.giveTo('writer')).rejects.toMatchObject(WILL_NOT_RERUN)
      await expect(f.addQuestion('writer', REMARK)).rejects.toMatchObject(WILL_NOT_RERUN)

      await f.answerAndFinish()
    },
    TURNS_LIMIT,
  )

  test(
    'taken while the loop could still go round again, and the loop ends: it is sent, nobody hears it, and the task ends',
    async () => {
      const f = await asked(ASK, IN_ROUNDS, WHILE(DONE))
      await f.answer('continue')
      await f.duringTurn(3, () => f.addQuestion('writer', REMARK))
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(await f.statuses('rounds')).toEqual(['done'])
      await expect(f.addQuestion('writer', 'Again.')).rejects.toMatchObject(WILL_NOT_RERUN)

      await f.dispatch(...(await f.unsent()))
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual(['writer', 'asker', 'asker'])
    },
    TURNS_LIMIT,
  )

  test.each(['loop', 'git'] as const)(
    'the %s wrapper of that node is in a loop that goes on: the agent that asked goes on at once, and the question is heard in the next round',
    async (kind) => {
      const f = await asked(ASK, (agents) => IN_ROUNDS(agents, 3, kind), say('once more'))
      await f.giveTo('writer')
      await f.answer('continue')
      await f.goOn()
      await f.sendStaged()
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual(['writer', 'asker', 'asker', 'writer', 'asker'])
      expect((await f.prompts('asker'))[1]).toContain(ASKED)
      expect((await f.prompts('writer')).at(-1)).toContain(ASKED)
    },
    TURNS_LIMIT,
  )

  test(
    'the same for a person’s own question',
    async () => {
      const f = await asked(ASK, IN_ROUNDS, say('once more'))
      await f.addQuestion('writer', REMARK)
      await f.dispatch(...(await f.unsent(REMARK)))
      await f.goOn()
      await f.answer('continue')
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(f.turns()).toEqual(['writer', 'asker', 'asker', 'writer', 'asker'])
      expect((await f.prompts('writer')).at(-1)).toContain(REMARK)
    },
    TURNS_LIMIT,
  )

  describe.each(['loop', 'git'] as const)(
    'the agent that asked waits in an open %s wrapper of its own, in the same loop',
    (kind) => {
      /** `ask` puts a question for the writer on the board. Its wrapper has finished in this round. */
      async function heardInTheNextRound(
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
        expect(f.turns()).toEqual(['writer', 'asker', 'asker', 'judge', ...round])
        expect((await f.prompts('asker'))[1]).toContain(ASKED)
        expect((await f.prompts('writer')).at(-1)).toContain(question)
        expect(await f.statuses('desk')).toEqual(['done', 'done'])
      }

      test(
        'its question for the node whose wrapper has finished: it goes on at once, and that node hears it in the next round',
        async () => {
          await heardInTheNextRound(async (f) => {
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
          await heardInTheNextRound(async (f) => {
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
    'a person asks both, and sends it together: the asker does not wait for the node in the finished %s wrapper then either',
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
      // The asker is content once more, so there is no next round, and the writer never hears its own.
      expect(f.turns()).toEqual(['writer', 'asker', 'asker', 'asker'])
      expect((await f.prompts('asker')).at(-1)).toContain(CHECK_AGAIN)
    },
    TURNS_LIMIT,
  )

  test(
    'the loop goes round again before a person’s question is sent: the task stops there, and the node hears it there',
    async () => {
      const f = await asked(ASK, IN_ROUNDS, WHILE(say('once more')))
      await f.answer('continue')
      await f.duringTurn(3, () => f.addQuestion('writer', REMARK))
      expect(await f.task()).toMatchObject({ status: 'awaiting_human' })
      expect(f.turns()).toEqual(['writer', 'asker', 'asker'])

      await sendToTheWriter(f, 'asker')
      expect(await f.statuses('writer')).toEqual(['done', 'done'])
      expect(await f.statuses('box')).toEqual(['done', 'done'])
    },
    TURNS_LIMIT,
  )

  test(
    'the same in the middle of a round, for a node that is not reached yet in it',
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
    'the wrapper starts over behind another node before the question is sent: the same',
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
    'a question for the node before that wrapper makes it start over: then the node in it can get one as well',
    async () => {
      const f = await start(
        { planner: [DONE], writer: [DONE], asker: [ASK, DONE] },
        ['out'],
        (agents) => ({ snapshot: PLANNED(agents) }),
      )
      await expect(f.addQuestion('writer', REMARK)).rejects.toMatchObject(WILL_NOT_RERUN)
      // What only the planner was asked goes away with the question, so nothing would start the wrapper then.
      await f.giveTo('planner')
      await expect(f.giveTo('writer')).rejects.toMatchObject(WILL_NOT_RERUN)
      await f.giveTo('asker')

      await f.addQuestion('planner', PLAN_AGAIN)
      await f.addQuestion('writer', REMARK)
      await f.answerOnTheBoard()
      await f.dispatch(...(await f.unsent()))
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      const once = ['planner', 'writer', 'asker']
      expect(f.turns()).toEqual([...once, ...once])
      expect((await f.prompts('planner')).at(-1)).toContain(PLAN_AGAIN)
      expect((await f.prompts('writer')).at(-1)).toContain(REMARK)
      expect((await f.prompts('asker')).at(-1)).toContain(ASKED)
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
    'the agent that asked is in an open %s wrapper: the node before the wrapper does not get its question',
    async (kind) => {
      const f = await asked(ASK_TWO, WITH_A_BOX(kind, ['asker']))
      await expect(f.giveTo('writer')).rejects.toMatchObject(OPEN_WRAPPER)

      await f.answerAndFinish()
    },
    TURNS_LIMIT,
  )

  test(
    'nor is a person’s own question for that node sent together with the answers: the agent inside can take both',
    async () => {
      const f = await asked(ASK, WITH_A_BOX('loop', ['asker']))
      await f.addQuestion('writer', REMARK)
      await f.answerOnTheBoard()
      await expect(f.dispatch(...(await f.unsent()))).rejects.toMatchObject(OPEN_WRAPPER)

      await f.giveTo('asker', REMARK)
      await sendBothToTheAsker(f)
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
  'the wrapper of a node has finished, and somebody can still start it; and where the rerun waits then',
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

    /** planner → box { writer } → asker → review, the review waiting. */
    async function seed(review: {
      readonly shows?: 'asker' | 'writer'
      readonly sendsBackTo?: Readonly<Record<string, readonly string[]>>
      readonly status?: NodeRunStatus
      readonly stored?: 'today' | 'as it is'
    }) {
      const shown = review.shows ?? 'asker'
      // What the writer hands over leaves its wrapper only when that is a loop.
      const flat = PLANNED(NAMES, shown === 'writer' ? 'loop' : 'git')
      const snapshot = {
        ...flat,
        nodes: [
          ...flat.nodes,
          { id: 'review', kind: 'review', title: 'Look', ...review.sendsBackTo } as WorkflowNode,
        ],
        edges: [...flat.edges, edge('e9', [shown, 'out'], ['review', REVIEW_INPUT_PORT_NAME])],
      }
      const f = await waiting(snapshot, 'awaiting_review', review.stored)
      await f.run('planner', 'done')
      await f.run('writer', 'done', { containerRunId: await f.run('box', 'done') })
      await f.run('asker', 'done')
      const reviewRun = await f.run('review', review.status ?? 'awaiting_review')
      return {
        ...f,
        approve: () => patchNodeRunFixture(harness.db, { id: reviewRun }, { status: 'done' }),
      }
    }

    test('a loop around it goes on with another round, but not after its last one', async () => {
      const inRound = async (last: number) => {
        const f = await waiting(IN_ROUNDS(NAMES), 'awaiting_human')
        const rounds = await f.loop('rounds', last)
        for (let iteration = 0; iteration <= last; iteration++) {
          const place = { containerRunId: rounds, iteration }
          const box = await f.run('box', 'done', place)
          await f.run('writer', 'done', { containerRunId: box, iteration })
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

    test.each([
      ['a review shows what the node in the wrapper wrote', { shows: 'writer' }],
      ['the same in a task of an older version', { shows: 'writer', stored: 'as it is' }],
      ['a review can reject to the wrapper', { sendsBackTo: { rerunnableOnReject: ['box'] } }],
      [
        'a review can ask the wrapper for changes',
        { sendsBackTo: { rerunnableOnIterate: ['box'] } },
      ],
      [
        'a review can reject to a node before it',
        { sendsBackTo: { rerunnableOnReject: ['planner'] } },
      ],
    ] as const)('%s: the node gets its question', async (_, review) => {
      const f = await seed(review)
      await f.ask('writer')
      expect(await f.targets()).toEqual(['writer'])
    })

    test.each([
      ['the review only goes back behind the wrapper', {}],
      ['the review is over', { status: 'done', sendsBackTo: { rerunnableOnReject: ['box'] } }],
    ] as const)('%s: refused', async (_, review) => {
      const f = await seed(review)
      await expect(f.ask('writer')).rejects.toMatchObject(WILL_NOT_RERUN)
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

    test('a question that is still to be sent to the node before the wrapper counts, but not where it was before it is moved', async () => {
      const f = await seed({})
      const first = await f.ask('planner', PLAN_AGAIN)
      await expect(f.move(first, 'writer')).rejects.toMatchObject(WILL_NOT_RERUN)
      const second = await f.ask('writer')
      await f.move(second, 'asker')
      await f.move(second, 'writer')
      await f.move(first, 'asker')
      await expect(f.ask('writer', 'Again.')).rejects.toMatchObject(WILL_NOT_RERUN)
      expect((await f.targets()).sort()).toEqual(['asker', 'writer'])
    })

    test.each([
      ['sent', { dispatchedAt: 1 }],
      ['confirmed', { confirmation: 'confirmed' }],
    ] as const)('one that was %s counts no more', async (_, state) => {
      const f = await seed({})
      const first = await f.ask('planner', PLAN_AGAIN)
      const { taskQuestions } = tablesOf(harness.db)
      await harness.db.update(taskQuestions).set(state).where(eq(taskQuestions.id, first))
      await expect(f.ask('writer')).rejects.toMatchObject(WILL_NOT_RERUN)
    })
  },
)
