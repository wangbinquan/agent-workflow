// A question goes to a node in a wrapper that has finished, and a node before that wrapper runs again as well. Then the
// wrapper waits for that node and starts over: every node in it runs once more, whatever the person sends together. The
// card must not say then that the wrapper goes on, nor offer a choice that nobody has.
//
// Which nodes are waited for is the scheduler's rule. So each case takes what the card says, sends that question alone or
// with the others, and looks what became of the wrapper. tests/question-dispatch-effects.test.ts has the rules themselves.
import { describe, expect, test } from 'bun:test'
import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'

import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import {
  ACTED,
  agentNode,
  ask,
  ASK,
  ASKED,
  ASKED_TOO,
  DONE,
  edge,
  taskTurns,
  TURNS_LIMIT,
  type Step,
  type TaskWithTurns,
} from './helpers/questionTurns'

/**
 * first → box { writer } → second. When the script has them, there is another one beside the first node and a third one
 * beside the second. All but the writer may ask.
 */
const AROUND = (agents: Readonly<Record<string, string>>): WorkflowDefinition => {
  const inFront = ['first', 'other'].filter((id) => agents[id] !== undefined)
  const behind = ['second', 'third'].filter((id) => agents[id] !== undefined)
  const mayAsk = [...inFront, ...behind]
  return {
    $schema_version: 3,
    inputs: [{ kind: 'text', key: 'req', label: 'r' }],
    nodes: [
      { id: 'in1', kind: 'input', inputKey: 'req' } as WorkflowNode,
      ...[...mayAsk, 'writer'].map((id) => agentNode(id, agents)),
      ...mayAsk.map(
        (id) =>
          ({
            id: `gate-${id}`,
            kind: 'clarify',
            title: 'Ask',
            clarifyMode: 'optional',
          }) as WorkflowNode,
      ),
      { id: 'box', kind: 'wrapper-git', nodeIds: ['writer'] } as unknown as WorkflowNode,
    ],
    edges: [
      ...inFront.flatMap((id) => [
        edge(`asked-${id}`, ['in1', 'req'], [id, 'req']),
        edge(`told-${id}`, [id, 'out'], ['writer', id]),
      ]),
      ...behind.map((id) => edge(`changed-${id}`, ['box', 'git_diff'], [id, 'doc'])),
      ...mayAsk.flatMap((id) => [
        edge(`asks-${id}`, [id, '__clarify__'], [`gate-${id}`, 'questions']),
        edge(`hears-${id}`, [`gate-${id}`, 'answers'], [id, '__clarify_response__']),
      ]),
    ],
  }
}

const GOES_ON = {
  wrapperNodeId: 'box',
  startsOver: null,
  waitsFor: null,
  loops: [],
  startsOverWithOthers: null,
}
type Reason = 'waits-for-node' | 'waits-for-question' | 'node-ran-again'
const startsOver = (reason: Reason, nodeId = 'first') => ({
  ...GOES_ON,
  startsOver: { wrapperNodeId: 'box', reason, nodeId },
})
const [STARTED, WENT_ON] = ['wrapper-init', 'wrapper-goes-on']

function cases(provider: ProviderHarness) {
  const turns = taskTurns(provider)
  const start = (script: Readonly<Record<string, readonly Step[]>>) =>
    turns(script, ['out'], (agents) => ({ snapshot: AROUND(agents) }))
  /** What the card of the question for the writer says. */
  const says = async (f: TaskWithTurns) => (await f.announced()).writer?.goesOn
  const send = async (f: TaskWithTurns, title?: string) => {
    await f.dispatch(...(await f.unsent(title)))
    await f.goOn()
  }

  describe('another question on the board is for the node before the wrapper', () => {
    const BOTH_ASK = {
      first: [DONE, DONE],
      writer: [DONE, DONE],
      second: [ASK, DONE],
      third: [ask(ASKED_TOO), DONE],
    }
    /** The writer gets what the second node asks, the first node what the third one asks. */
    const asked = (answer?: 'continue' | 'stop') => async () => {
      const f = await start(BOTH_ASK)
      await f.giveTo('writer')
      await f.giveTo('first', ASKED_TOO)
      if (answer !== undefined) await f.answer(answer, ASKED_TOO)
      return f
    }
    const added = async () => {
      const f = await start({ ...BOTH_ASK, third: [DONE, DONE] })
      await f.giveTo('writer')
      await f.addQuestion('first', 'Is this all?')
      return f
    }

    for (const { question, begin, holdsBack, waitsForAnAnswer = false } of [
      { question: 'a person has added it', begin: added, holdsBack: true },
      { question: 'an agent has asked it, may ask on', begin: asked('continue'), holdsBack: true },
      {
        question: 'an agent has asked it, is to stop asking',
        begin: asked('stop'),
        holdsBack: false,
      },
      {
        question: 'an agent has asked it, has no answer yet',
        begin: asked(),
        holdsBack: false,
        waitsForAnAnswer: true,
      },
    ]) {
      const expected = holdsBack
        ? startsOver('waits-for-question')
        : { ...GOES_ON, startsOverWithOthers: 'box' }

      test(
        `${question}: only the question for the writer is sent, and the wrapper ${holdsBack ? 'waits for the other one' : 'goes on at once'}`,
        async () => {
          const f = await begin()
          expect(await says(f)).toEqual(expected)
          await f.answer('continue', ASKED)
          expect(await says(f)).toEqual(expected)

          await send(f, ASKED)
          expect(await f.causes('box')).toEqual(holdsBack ? [STARTED] : [STARTED, WENT_ON])
          expect(await f.statuses('writer')).toEqual(['done', holdsBack ? 'pending' : 'done'])
          if (!holdsBack) return

          await send(f)
          expect(await f.task()).toMatchObject({ status: 'done' })
          expect(await f.causes('box')).toEqual([STARTED, STARTED])
        },
        TURNS_LIMIT,
      )

      test(
        `${question}: both are sent together, and the wrapper starts over`,
        async () => {
          const f = await begin()
          expect(await says(f)).toEqual(expected)
          await f.answer('continue', ASKED)
          if (waitsForAnAnswer) await f.answer('continue', ASKED_TOO)

          await send(f)
          expect(await f.task()).toMatchObject({ status: 'done' })
          expect(await f.causes('box')).toEqual([STARTED, STARTED])
          expect(f.turns().filter((agent) => agent === 'writer')).toHaveLength(2)
        },
        TURNS_LIMIT,
      )
    }
  })

  /** The first node runs again, for a question that a person has added; what it does then, the script says. */
  const askedAgain = async (first: Step, second = ask(ASKED_TOO)) => {
    const f = await start({
      first: [DONE, first, DONE],
      writer: [DONE, DONE],
      second: [second, DONE],
    })
    await f.dispatch(await f.addQuestion('first', 'Is this all?'))
    return f
  }

  // Its answer is on the card of the question that it gave away, so the board sends both. An agent may send only one.
  for (const together of [true, false])
    test(
      `the node before the wrapper has asked this very question: its own answer is sent ${together ? 'along' : 'later'}, and the wrapper starts over after it`,
      async () => {
        const f = await askedAgain(ASK)
        await f.goOn()
        expect(f.turns()).toEqual(['first', 'writer', 'second', 'first'])
        await f.giveTo('writer')
        expect(await says(f)).toEqual(startsOver('waits-for-node'))
        await f.answer('continue', ASKED)
        expect(await says(f)).toEqual(startsOver('waits-for-node'))

        if (!together) {
          await f.dispatch(await f.unsentFor('writer'))
          await f.goOn()
          expect(await f.causes('box')).toEqual([STARTED])
        }
        await send(f, ASKED)
        expect(f.turns().slice(4, 6)).toEqual(['first', 'writer'])
        expect(await f.causes('box')).toEqual([STARTED, STARTED])
      },
      TURNS_LIMIT,
    )

  test(
    'the node before the wrapper has asked something else and has no answer yet: the wrapper waits for that',
    async () => {
      const f = await askedAgain(ask(ASKED_TOO), ASK)
      await f.giveTo('writer')
      await f.answer('continue', ASKED)
      await f.goOn()
      expect(await says(f)).toEqual(startsOver('waits-for-question'))

      await send(f, ASKED)
      expect(await f.causes('box')).toEqual([STARTED])
      await f.answer('continue', ASKED_TOO)
      await f.goOn()
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(await f.causes('box')).toEqual([STARTED, STARTED])
    },
    TURNS_LIMIT,
  )

  test(
    'the node before the wrapper is about to run, and then at work: the wrapper starts over although nothing more is sent',
    async () => {
      const f = await askedAgain({ ...DONE, waitFile: ACTED }, ASK)
      await f.giveTo('writer')
      expect(await says(f)).toEqual(startsOver('waits-for-node'))
      const atWork = f.turns().length + 1
      expect(await f.duringTurn(atWork, () => says(f))).toEqual(startsOver('waits-for-node'))
      expect(await f.causes('box')).toEqual([STARTED, STARTED])
    },
    TURNS_LIMIT,
  )

  // Nothing waits any more then, and that node has nothing left to do. Only what the wrapper has read is out of date.
  test(
    'the node before the wrapper has run again, while the wrapper waited for a question to another one that is given away now',
    async () => {
      const f = await start({
        first: [DONE, DONE],
        other: [DONE],
        writer: [DONE, DONE],
        second: [ASK, DONE],
        third: [ask(ASKED_TOO), DONE],
      })
      await f.giveTo('writer')
      await f.giveTo('other', ASKED_TOO)
      await f.answer('continue', ASKED)
      await f.answer('continue', ASKED_TOO)
      await f.dispatch(await f.addQuestion('first', 'Is this all?'))
      await f.goOn()
      expect(f.turns().slice(5)).toEqual(['first'])
      expect(await says(f)).toEqual(startsOver('waits-for-question', 'other'))

      await f.giveTo('writer', ASKED_TOO)
      expect(await says(f)).toEqual(startsOver('node-ran-again'))
      await send(f)
      expect(await f.task()).toMatchObject({ status: 'done' })
      expect(await f.causes('box')).toEqual([STARTED, STARTED])
    },
    TURNS_LIMIT,
  )
}

describeEachProvider('what the board says when a node before the wrapper runs again', cases)
