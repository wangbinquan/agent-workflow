// RFC-120 §18 — of the questions and answers that a person sends together, the nodes in front get theirs first. A node behind one
// of them hears its own when it runs behind that one. Then the task fails, and the person brings it up to date with a workflow
// in which that one is gone, or the way from it: now nobody comes any more behind whom the node would run.
//
// Until 2026-12-31 it was passed over without a word. The question stayed on the board as sent, and the task was done. An agent
// that had asked something itself counted as done with nothing to show, and whoever read from it was given nothing.
//
// Now it gets a run of its own as soon as nothing runs in front of it any more, and hears what it was sent. An agent that has
// asked goes on in its session, and in the folder it has begun its work in. It does not matter whether the node had ended when
// it was sent something, was at work, or had been skipped since its branch was not taken.
import { describe, expect, test } from 'bun:test'

import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import { ACTED, ASK, ASKED, DONE, say, TURNS_LIMIT, type Step } from './helpers/questionTurns'
import {
  adds,
  isOpen,
  LOOKS,
  wrapperScenes,
  type Picture,
  type Plan,
  type Scene,
  type Script,
} from './helpers/wrapperScenes'

const SESSION = 'ses_asker'
const inSession = (step: Step): Step => ({ ...step, sessionId: SESSION })
/** The question that a person thinks of for a node, and what is said to the one that fails. */
const OWN = 'Name it y.'
const OF_TWO = 'And you, name it z.'
const OF_THREE = 'And you, name it w.'
const CRASH: Step = { crash: true }
/** The way behind this one is not taken. */
const CLOSED: Step = { output: { 'out" active="false': 'not needed' } }
const SCRIPT_TWO = {
  id: 'two',
  kind: 'script',
  language: 'bash',
  script: 'echo hi >> script.txt',
  readonly: false,
}
/** What the asker does: it writes a file and asks, and goes on in its session. */
const ASKS = [inSession({ ...ASK, writeFiles: adds('early').writeFiles! }), inSession(adds('late'))]

describeEachProvider('what was sent is heard after a sync', (provider) => {
  const scene = wrapperScenes(provider)

  /** `one` gets a question, and everything on the board is sent with it. `one` fails with that. */
  const sentTogether = async (f: Scene) => {
    await f.addQuestion('one', OWN)
    await f.dispatch(...(await f.unsent()))
    await f.goOn()
  }

  describe('the answer of an agent that has asked', () => {
    const BEHIND = {
      agents: { one: { req: 'in' }, asker: { req: 'in', doc: 'one' }, last: { word: 'asker' } },
      asks: ['asker'],
      resumes: ['asker'],
    } as const satisfies Plan
    const isHeard = async (f: Scene, picture: Picture) => {
      await f.shows(picture)
      expect(f.sessions('asker')).toEqual([null, SESSION])
      expect(await f.causes('asker')).toEqual(['initial', 'clarify-answer'])
      expect((await f.prompts('asker')).at(-1)).toContain(ASKED)
    }

    test(
      'the node in front is gone: it goes on in its session, with the files it has begun with',
      async () => {
        const f = await scene(BEHIND, { one: [adds('x'), CRASH], asker: ASKS, last: [LOOKS] })
        await f.answerOnTheBoard()
        await sentTogether(f)
        await f.shows({ task: 'failed' })
        await f.sync({ ...BEHIND, agents: { asker: { req: 'in' }, last: { word: 'asker' } } })
        await isHeard(f, {
          turns: 'one asker one asker last',
          last: ['word=early late x'],
          files: 'early late x',
        })
      },
      TURNS_LIMIT,
    )

    test(
      'its first attempt had failed: that does not count any more',
      async () => {
        const f = await scene(
          BEHIND,
          { one: [adds('x'), CRASH], asker: [CRASH, ...ASKS], last: [LOOKS] },
          { retries: 1 },
        )
        await f.answerOnTheBoard()
        await sentTogether(f)
        await f.shows({ task: 'failed' })
        await f.sync({ ...BEHIND, agents: { asker: { req: 'in' }, last: { word: 'asker' } } })
        await f.shows({ turns: 'one asker asker one one asker last', files: 'early late x' })
        expect(f.sessions('asker')).toEqual([null, null, SESSION])
      },
      TURNS_LIMIT,
    )

    test(
      'the way from it is gone: it does not wait for that one any more',
      async () => {
        const { asker, last, one } = BEHIND.agents
        const plan: Plan = {
          ...BEHIND,
          agents: { one, between: { doc: 'one' }, asker: { ...asker, doc: 'between' }, last },
        }
        const f = await scene(plan, {
          one: [adds('x'), CRASH, CRASH],
          between: [say('go')],
          asker: ASKS,
          last: [LOOKS],
        })
        await f.answerOnTheBoard()
        await sentTogether(f)
        await f.shows({ task: 'failed' })
        await f.sync({ ...BEHIND, agents: { one, asker: { req: 'in' }, last } })
        await isHeard(f, {
          task: 'failed',
          ran: 'asker asker between last one one one',
          last: ['word=early late x'],
          files: 'early late x',
        })
      },
      TURNS_LIMIT,
    )

    // The new one has not run yet, and what the asker has read is gone.
    test(
      'another node has taken its place: it goes on behind that one',
      async () => {
        const f = await scene(BEHIND, {
          one: [adds('x'), CRASH],
          other: [adds('y')],
          asker: ASKS,
          last: [LOOKS],
        })
        await f.answerOnTheBoard()
        await sentTogether(f)
        await f.shows({ task: 'failed' })
        const { asker, last } = BEHIND.agents
        await f.sync({
          ...BEHIND,
          agents: { other: { req: 'in' }, asker: { ...asker, doc: 'other' }, last },
        })
        await isHeard(f, {
          turns: 'one asker one other asker last',
          last: ['word=early late x y'],
          files: 'early late x y',
        })
      },
      TURNS_LIMIT,
    )

    // The wrapper is open: it goes on behind whatever is in front of it, and that is nobody now.
    test.each([
      ['a git wrapper', { git: { box: ['asker', 'last'] } }],
      ['a loop', { loop: { box: { nodes: ['asker', 'last'], max: 3, until: 'last' } } }],
    ] as const satisfies readonly [string, Pick<Plan, 'git' | 'loop'>][])(
      'so it is in %s that was behind the node',
      async (_, around) => {
        const inside = { ...BEHIND, ...around } satisfies Plan
        const f = await scene(inside, {
          one: [adds('x'), CRASH],
          asker: ASKS,
          last: [say('ready')],
        })
        await f.answerOnTheBoard()
        await sentTogether(f)
        await f.shows({ task: 'failed' })
        await f.sync({ ...inside, agents: { asker: { req: 'in' }, last: { word: 'asker' } } })
        await isHeard(f, { turns: 'one asker one asker last', files: 'early late x' })
      },
      TURNS_LIMIT,
    )

    // It has read what that one does, so it starts anew then, and drops the files it had begun with.
    test(
      'without a sync it runs behind that one as before, and only once',
      async () => {
        const f = await scene(BEHIND, {
          one: [adds('x'), CRASH, adds('y')],
          asker: [ASKS[0]!, adds('late')],
          last: [LOOKS],
        })
        await f.answerOnTheBoard()
        await sentTogether(f)
        await f.shows({ task: 'failed' })
        await f.goOn()
        await f.shows({ turns: 'one asker one one asker last', files: 'late x y' })
        expect(await f.causes('asker')).toEqual(['initial', 'stale-redispatch'])
      },
      TURNS_LIMIT,
    )
  })

  // An agent waits for an answer, and the person thinks of something for the two nodes in front of it.
  describe('a question for a node that has asked nothing', () => {
    const agents = { one: { req: 'in' }, two: { req: 'in', doc: 'one' } } as const
    const without = { two: { req: 'in' } } as const
    const script: Script = {
      one: [adds('x'), CRASH],
      two: [adds('y'), adds('z')],
      asker: [ASK, LOOKS],
    }
    const heardBy = async (f: Scene, node: string, question: string) =>
      (await f.prompts(node)).map((prompt) => prompt.includes(question))

    test(
      'the node in front is gone: it runs once more, and then the one behind it that was sent something too',
      async () => {
        const plan = {
          agents: { ...agents, asker: { word: 'two' } },
          asks: ['asker'],
        } satisfies Plan
        const f = await scene(plan, script)
        await f.addQuestion('two', OF_TWO)
        await f.answerOnTheBoard()
        await sentTogether(f)
        await f.shows({ task: 'failed' })
        // `one` is still to run, and `two` would hear it behind that one.
        expect(await f.statuses('two')).toEqual(['done'])
        const now: Plan = { ...plan, agents: { ...without, asker: { word: 'two' } } }
        await f.sync(now)
        const picture = { turns: 'one two asker one two asker', files: 'x y z' }
        await f.shows(picture)
        expect(await heardBy(f, 'two', OF_TWO)).toEqual([false, true])
        expect(await heardBy(f, 'asker', ASKED)).toEqual([false, true])
        // They have been told now, and are not told once more.
        await f.sync({ ...now, titles: { two: 'The second' } })
        await f.shows(picture)
      },
      TURNS_LIMIT,
    )

    // Each question belongs to the run that is made up for its own node. Noted for the run of the node in front, the last one
    // had been told already for good when that run failed as well.
    test(
      'the two in front of it fail with theirs and are taken away one after the other: then it hears its own',
      async () => {
        const all = { ...agents, three: { req: 'in', doc: 'two' }, asker: { req: 'in' } } as const
        const plan = { agents: all, asks: ['asker'] } satisfies Plan
        const f = await scene(plan, {
          one: [adds('x'), CRASH],
          two: [adds('y'), CRASH],
          three: [adds('z'), adds('w')],
          asker: [ASK, DONE],
        })
        await f.dispatch(
          await f.addQuestion('one', OWN),
          await f.addQuestion('two', OF_TWO),
          await f.addQuestion('three', OF_THREE),
        )
        await f.goOn()
        const { one: _, ...withoutOne } = all
        await f.sync({ ...plan, agents: { ...withoutOne, two: { req: 'in' } } })
        expect(await heardBy(f, 'three', OF_THREE)).toEqual([false])
        await f.sync({ ...plan, agents: { three: { req: 'in' }, asker: { req: 'in' } } })
        expect(await heardBy(f, 'three', OF_THREE)).toEqual([false, true])
        await f.answer('continue')
        await f.goOn()
        await f.shows({ ran: 'asker asker one one three three two two', files: 'w x y z' })
      },
      TURNS_LIMIT,
    )

    // The answer is still to come, and nobody has to wait for that.
    test(
      'it is in a wrapper that has finished: that one goes on for it',
      async () => {
        const plan = {
          agents: { ...agents, asker: { word: 'box' } },
          git: { box: ['two'] },
          asks: ['asker'],
        } as const satisfies Plan
        const f = await scene(plan, script)
        await f.dispatch(await f.addQuestion('one', OWN), await f.addQuestion('two', OF_TWO))
        await f.goOn()
        await f.shows({ task: 'awaiting_human' })
        await f.sync({ ...plan, agents: { ...without, asker: { word: 'box' } } })
        await f.shows({ task: 'awaiting_human', turns: 'one two asker one two' })
        expect(await heardBy(f, 'two', OF_TWO)).toEqual([false, true])
        await f.answer('continue')
        await f.goOn()
        await f.shows({ turns: 'one two asker one two asker', files: 'x y z' })
      },
      TURNS_LIMIT,
    )

    /** `one` fails with its question, and is taken away. `two` hears its own, although the answer is still to come. */
    const isToldAfterTheSync = async (f: Scene, plan: Plan, ran: string, files: string) => {
      await f.goOn()
      await f.shows({ task: 'awaiting_human' })
      await f.sync({ ...plan, agents: { ...without, asker: { req: 'in' } } })
      await f.shows({ task: 'awaiting_human', ran, files })
      expect((await heardBy(f, 'two', OF_TWO)).at(-1)).toBe(true)
      // Once: there is nothing left for it when the task goes on.
      await f.answer('continue')
      await f.goOn()
      await f.shows({ ran: `asker ${ran}`, files })
    }

    test(
      'it was at work when it was sent something, and has not heard it: it runs once more',
      async () => {
        const plan = {
          agents: { ...agents, asker: { doc: 'one' } },
          asks: ['asker'],
        } satisfies Plan
        const f = await scene(
          plan,
          { ...script, two: [{ ...adds('y'), waitFile: ACTED }, adds('z')] },
          { unstarted: true },
        )
        await f.duringTurn(3, async () => {
          await isOpen(f, 'gate-asker')
          await f.dispatch(await f.addQuestion('one', OWN), await f.addQuestion('two', OF_TWO))
        })
        expect(await heardBy(f, 'two', OF_TWO)).toEqual([false])
        await isToldAfterTheSync(f, plan, 'asker one one two two', 'x y z')
      },
      TURNS_LIMIT,
    )

    // The id stays, and what stands there is something else. Only an agent reads what it is sent. A script had not read it either
    // when it was through, and was started once more, over and over again.
    test(
      'a script has taken its place: it does not run for a question that it cannot read',
      async () => {
        const plan = {
          agents: { ...agents, asker: { req: 'in' } },
          asks: ['asker'],
        } satisfies Plan
        const f = await scene(plan, { ...script, asker: [ASK, DONE] })
        await f.dispatch(await f.addQuestion('one', OWN), await f.addQuestion('two', OF_TWO))
        await f.goOn()
        await f.shows({ task: 'awaiting_human' })

        let isOver = false
        const synced = f
          .sync({
            agents: { asker: { req: 'in' } },
            asks: ['asker'],
            more: () => ({ nodes: [SCRIPT_TWO], edges: [] }),
          })
          .finally(() => (isOver = true))
        const runs = async () => (await f.all('two')).length
        await eventually(async () => isOver || (await runs()) > 3, Boolean, {
          what: 'the task waits for its answer, or the script runs over and over again',
          timeoutMs: 60_000,
        })
        if (!isOver) await f.cancel()
        await synced.catch(() => {})
        expect(await f.statuses('two')).toEqual(['done'])
        await f.answer('continue')
        await f.goOn()
        await f.shows({ files: 'x y', ran: 'asker asker one one two' })
      },
      TURNS_LIMIT,
    )

    test(
      'its branch was not taken: it runs now that nobody decides that any more',
      async () => {
        const plan = {
          agents: { one: { req: 'in' }, two: { doc: 'one' }, asker: { req: 'in' } },
          asks: ['asker'],
        } satisfies Plan
        const f = await scene(
          plan,
          { ...script, one: [CLOSED, CRASH], two: [adds('z')] },
          { agents: { one: { branchPorts: ['out'] } } },
        )
        expect(await f.statuses('two')).toEqual(['skipped'])
        await f.dispatch(await f.addQuestion('one', OWN), await f.addQuestion('two', OF_TWO))
        await isToldAfterTheSync(f, plan, 'asker one one two', 'z')
      },
      TURNS_LIMIT,
    )
  })
})
