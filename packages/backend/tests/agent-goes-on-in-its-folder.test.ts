// RFC-130 D19 — an agent writes files and then asks a person. Its work is not finished with that, so it stays in the agent's
// folder until the agent has ended: whatever else runs before the answer, nothing half-finished gets into the task. An agent
// that goes on in its session when it is answered (`inline`) goes on in that folder too. It finds there what it has written
// itself, and what the others have merged in the meantime. One that starts anew (`isolated`) starts without its first files.
//
// The design of 2026-07 had it so, the code had not until 2026-12-31. The agent went on in its session but in a new folder:
// its files were gone, and nobody said so. And when anything else ran before the answer, the half-finished files were merged
// into the task, because a run that has asked looks like one whose merge was cut short.
import { describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'

import { MERGE_AGENT_NAME } from '@/modules/source-control/domain/mergeConflictResolution'

import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import {
  goesOnByHand,
  hostedDeployment,
  type HostedRestartScene,
  type HostedRestartService,
} from './helpers/hostedRestartScene'
import { patchTaskFixture } from './helpers/model'
import {
  ACTED,
  ASK,
  ask,
  ASKED,
  ASKED_TOO,
  edge,
  say,
  TURNS_LIMIT,
  type Step,
} from './helpers/questionTurns'
import { withRestartScene, type RestartScene } from './helpers/restartScene'
import {
  definition,
  edge as between,
  inTask,
  question,
  runIs,
  workOf,
  write,
} from './helpers/restartWorkflows'
import {
  adds,
  isOpen,
  LOOKS,
  LOOPED,
  wrapperScenes,
  writes,
  type Plan,
  type Scene,
} from './helpers/wrapperScenes'

const SESSION = 'ses_asker'
const inSession = (step: Step, sessionId = SESSION): Step => ({ ...step, sessionId })
/** The agent writes these files, and then it asks. */
const asks = (names: string, question = ASK): Step =>
  inSession({ ...question, writeFiles: adds(names).writeFiles! })
/** The question that a person thinks of for a node. */
const OWN = 'Name it y.'

const ALONE = {
  agents: { asker: { req: 'in' }, last: { word: 'asker' } },
  asks: ['asker'],
  resumes: ['asker'],
} as const satisfies Plan
/** It asks the node in front of it. An agent with such a gate has to ask again until somebody ends that. */
const CROSS: Plan = {
  agents: { writer: { req: 'in' }, asker: { doc: 'writer' } },
  more: () => ({
    nodes: [
      {
        id: 'gate-asker',
        kind: 'clarify-cross-agent',
        title: 'ask the writer',
        sessionModeForQuestioner: 'inline',
      },
    ],
    edges: [
      edge('m1', ['asker', '__clarify__'], ['gate-asker', 'questions']),
      edge('m2', ['gate-asker', 'to_questioner'], ['asker', '__clarify_response__']),
      edge('m3', ['gate-asker', 'to_designer'], ['writer', '__external_feedback__']),
    ],
  }),
}
/** `one` works beside the agent that asks. */
const BESIDE = { ...ALONE, agents: { one: { req: 'in' }, asker: { req: 'in' } } } as const
/** It ends when the other one has asked. */
const oneAdds = (names: string): Step => ({ ...adds(names), waitFile: ACTED })
const oneEndsAfterTheQuestion = (f: Scene) => f.duringTurn(2, () => isOpen(f, 'gate-asker'))

/** How many folders the runs of a node have had. */
const foldersOf = async (f: Scene, nodeId: string) =>
  new Set((await f.all(nodeId)).map(({ isoWorktreePath }) => isoWorktreePath)).size
const isAnswered = async (f: Scene, title?: string) => {
  await f.answer('continue', title)
  await f.goOn()
}

describeEachProvider('an agent that has asked goes on in its folder', (provider) => {
  const scene = wrapperScenes(provider)

  describe('it finds there', () => {
    test(
      'what it has written; the task gets it when the agent has ended',
      async () => {
        const f = await scene(ALONE, {
          asker: [asks('early'), inSession(adds('late'))],
          last: [LOOKS],
        })
        await f.shows({ task: 'awaiting_human', files: '' })
        await isAnswered(f)
        await f.shows({ last: ['word=early late'], files: 'early late' })
        expect(f.sessions('asker')).toEqual([null, SESSION])
        expect(await foldersOf(f, 'asker')).toBe(1)
      },
      TURNS_LIMIT,
    )

    test(
      'what another node has written in the meantime as well',
      async () => {
        const f = await scene(
          BESIDE,
          { one: [oneAdds('x')], asker: [asks('early'), inSession(LOOKS)] },
          { unstarted: true },
        )
        await oneEndsAfterTheQuestion(f)
        await f.shows({ task: 'awaiting_human', files: 'x' })
        await isAnswered(f)
        await f.shows({ files: 'early x' })
        expect(await f.said('asker')).toEqual(['early x'])
      },
      TURNS_LIMIT,
    )

    test(
      'nothing of the other node when both have changed the same file: that is settled when it has ended',
      async () => {
        const f = await scene(
          BESIDE,
          {
            one: [{ ...writes({ 'same.txt': 'one\n', 'x.txt': '1\n' }), waitFile: ACTED }],
            asker: [
              inSession({ ...ASK, writeFiles: { 'same.txt': 'asker\n' } }),
              inSession(adds('late')),
            ],
            [MERGE_AGENT_NAME]: [{ output: { resolution: 'cannot' } }],
          },
          { unstarted: true },
        )
        await oneEndsAfterTheQuestion(f)
        await isAnswered(f)
        expect(await f.said('asker')).toEqual(['late same=asker'])
        await f.shows({ task: 'awaiting_human', files: 'late same=one x' })
        f.settle({ 'same.txt': 'both\n' })
        await f.goOn()
        await f.shows({ files: 'late same=both x' })
      },
      TURNS_LIMIT,
    )

    test(
      'all of it again when it asks a second time, and others have run before each answer',
      async () => {
        const f = await scene(
          BESIDE,
          {
            one: [oneAdds('x'), adds('y')],
            asker: [asks('early'), asks('more', ask(ASKED_TOO)), inSession(LOOKS)],
          },
          { unstarted: true },
        )
        await oneEndsAfterTheQuestion(f)
        await isAnswered(f, ASKED)
        await f.shows({ task: 'awaiting_human', files: 'x' })
        await f.addQuestion('one', OWN)
        await f.dispatch(...(await f.unsent(OWN)))
        await f.goOn()
        await f.shows({ task: 'awaiting_human', files: 'x y' })
        await isAnswered(f, ASKED_TOO)
        await f.shows({ ran: 'asker asker asker one one', files: 'early more x y' })
        expect(await f.said('asker')).toEqual(['early more x y'])
        expect(await foldersOf(f, 'asker')).toBe(1)
      },
      TURNS_LIMIT,
    )
  })

  describe('in a wrapper', () => {
    test(
      'a git wrapper lists what it has written before and after the question',
      async () => {
        const f = await scene(
          {
            ...ALONE,
            agents: { asker: { req: 'in' }, last: { diff: 'box' } },
            git: { box: ['asker'] },
          },
          { asker: [asks('early'), inSession(adds('late'))], last: [LOOKS] },
        )
        await f.shows({ task: 'awaiting_human', files: '' })
        await isAnswered(f)
        await f.shows({
          box: ['done wrapper-init: early late'],
          last: ['diff=early late'],
          files: 'early late',
        })
      },
      TURNS_LIMIT,
    )

    test(
      'in the second round of a loop it goes on in the folder of that round, also when the loop has stood aside before',
      async () => {
        const f = await scene(
          { ...LOOPED, resumes: ['asker'] },
          {
            coder: [adds('a'), adds('c')],
            asker: [
              inSession(say('look again'), 'ses_first_round'),
              asks('early'),
              inSession(adds('late')),
            ],
            fixer: [adds('f', 'fixed'), adds('g', 'ready')],
          },
        )
        await f.addQuestion('coder', OWN)
        await f.dispatch(...(await f.unsent(OWN)))
        await f.goOn()
        await f.shows({
          task: 'awaiting_human',
          turns: 'coder asker fixer asker coder',
          files: 'a c f',
        })
        await isAnswered(f)
        await f.shows({
          turns: 'coder asker fixer asker coder asker fixer',
          desk: ['done wrapper-init: ready'],
          files: 'a c early f g late',
        })
        expect(await f.said('coder')).toEqual(['a', 'a c f'])
        expect(await f.said('asker')).toEqual(['look again', 'a c early f late'])
        expect(f.sessions('asker')).toEqual([null, null, SESSION])
      },
      TURNS_LIMIT,
    )
  })

  describe('something else runs before it is told the answer: nothing of its work gets into the task', () => {
    const cases = (['goes on in its session', 'starts anew'] as const).flatMap((mode) =>
      (['is not there', 'lies on the board'] as const).map((answer) => [mode, answer] as const),
    )
    test.each(cases)(
      'it %s, and its answer %s yet',
      async (mode, answer) => {
        const resumes = mode === 'goes on in its session'
        const f = await scene(
          {
            agents: { asker: { req: 'in' }, other: { req: 'in' } },
            asks: ['asker', 'other'],
            resumes: resumes ? ['asker'] : [],
          },
          {
            asker: [asks('early'), resumes ? inSession(LOOKS) : LOOKS],
            other: [ask(ASKED_TOO), adds('o')],
          },
        )
        if (answer === 'lies on the board') await f.answerOnTheBoard(ASKED)
        await isAnswered(f, ASKED_TOO)
        await f.shows({ task: 'awaiting_human', ran: 'asker other other', files: 'o' })
        expect(await f.said('other')).toEqual(['o'])

        if (answer === 'lies on the board') {
          await f.sendStaged()
          await f.goOn()
        } else await isAnswered(f, ASKED)
        await f.shows({ ran: 'asker asker other other', files: resumes ? 'early o' : 'o' })
        expect(await f.said('asker')).toEqual([resumes ? 'early o' : 'o'])
      },
      TURNS_LIMIT,
    )

    // The answer goes to both of them then, since RFC-162. Until the other one has ended this one is held at work.
    test(
      'nor when its question goes to another node as well: that one does not see its files, and it goes on with them',
      async () => {
        const f = await scene(BESIDE, {
          one: [say('one'), LOOKS],
          asker: [asks('early'), { ...inSession(LOOKS), waitFile: ACTED }],
        })
        await f.giveTo('one')
        await f.answer('continue')
        await f.sendStaged()
        await f.duringTurn(4, () =>
          eventually(
            () => f.statuses('one'),
            (all) => all.join(' ') === 'done done',
            { what: 'the other node has ended', timeoutMs: 60_000 },
          ),
        )
        await f.shows({ ran: 'asker asker one one', files: 'early' })
        expect(await f.said('one')).toEqual(['one', ''])
        expect(await f.said('asker')).toEqual(['early'])
      },
      TURNS_LIMIT,
    )
  })

  describe('it has asked the node in front of it', () => {
    const writer = [adds('w'), adds('v')]
    /** Somebody ends the asking; then it says what it sees. */
    const askerEnds = async (f: Scene, sees: string) => {
      await f.answer('stop', ASKED_TOO)
      await f.goOn()
      await f.shows({ turns: 'writer asker writer asker asker', files: sees })
      expect(await f.said('asker')).toEqual([sees])
      return await f.causes('asker')
    }

    test(
      'that one runs first, and does not see its work; then it goes on and sees both',
      async () => {
        const f = await scene(CROSS, {
          writer,
          asker: [asks('early'), asks('more', ask(ASKED_TOO)), inSession(LOOKS)],
        })
        await f.giveTo('writer')
        await f.answerOnTheBoard()
        await f.dispatch(await f.unsentFor('writer'))
        await f.goOn()
        await f.shows({ task: 'awaiting_human', turns: 'writer asker writer', files: 'v w' })
        expect(await f.said('writer')).toEqual(['w', 'v w'])
        await f.dispatch(await f.unsentFor('asker'))
        await f.goOn()
        await f.shows({ task: 'awaiting_human', turns: 'writer asker writer asker', files: 'v w' })
        expect(await askerEnds(f, 'early more v w')).toEqual([
          'initial',
          'cross-clarify-questioner-rerun',
          'cross-clarify-questioner-rerun',
        ])
        expect(await foldersOf(f, 'asker')).toBe(1)
      },
      TURNS_LIMIT,
    )

    // The one that has asked waits in the queue then, and in the end it starts anew, because what it reads has changed.
    test(
      'both are told at once: that one runs first, does not see its work either, and nobody is held up',
      async () => {
        const second = 'ses_second'
        const f = await scene(CROSS, {
          writer,
          asker: [
            asks('early'),
            { ...asks('more', ask(ASKED_TOO)), sessionId: second },
            inSession(LOOKS, second),
          ],
        })
        await f.hand('writer')
        await f.shows({ task: 'awaiting_human', turns: 'writer asker writer asker', files: 'v w' })
        expect(await f.said('writer')).toEqual(['w', 'v w'])
        expect(await askerEnds(f, 'more v w')).toEqual([
          'initial',
          'stale-redispatch',
          'cross-clarify-questioner-rerun',
        ])
        expect(f.sessions('asker')).toEqual([null, null, second])
      },
      TURNS_LIMIT,
    )
  })

  describe('it cannot go on there', () => {
    test(
      'the folder is gone: it goes on in its session, in a new one',
      async () => {
        const f = await scene(ALONE, {
          asker: [asks('early'), inSession(adds('late'))],
          last: [LOOKS],
        })
        await f.loseFolders()
        await isAnswered(f)
        await f.shows({ last: ['word=late'], files: 'late' })
        expect(f.sessions('asker')).toEqual([null, SESSION])
        expect(await foldersOf(f, 'asker')).toBe(2)
      },
      TURNS_LIMIT,
    )

    test(
      'its session is not taken up: the next attempt starts anew, and without its first files',
      async () => {
        const f = await scene(
          ALONE,
          { asker: [asks('early'), { crash: true }, adds('late')], last: [LOOKS] },
          { retries: 1 },
        )
        await isAnswered(f)
        await f.shows({ last: ['word=late'], files: 'late' })
        expect(f.sessions('asker')).toEqual([null, SESSION, null])
        expect(await foldersOf(f, 'asker')).toBe(2)
      },
      TURNS_LIMIT,
    )
  })

  // It has been told and has not begun yet, so its new run has no folder; and the hourly clean-up takes the folders of a task
  // that has failed. So it is when what another node was doing breaks off just then (`a-broken-merge-beside-a-person.test.ts`).
  test.each([
    ['a person', ALONE, 'continue', 'clarify-answer', 'early late'],
    ['the node in front of it', CROSS, 'stop', 'cross-clarify-questioner-rerun', 'early late w'],
  ] as const satisfies readonly [string, Plan, 'continue' | 'stop', string, string][])(
    'it has asked %s, and the task fails right after the answer: the clean-up leaves the folder alone, and it goes on there',
    async (_, plan, directive, cause, files) => {
      const f = await scene(plan, {
        writer: [adds('w')],
        asker: [asks('early'), inSession(adds('late'))],
        last: [LOOKS],
      })
      await f.answer(directive)
      expect(await f.statuses('asker')).toEqual(['done', 'pending'])
      expect(await f.causes('asker')).toEqual(['initial', cause])
      await patchTaskFixture(f.db, { id: f.taskId }, { status: 'failed', finishedAt: Date.now() })
      expect(await f.cleanUp()).toMatchObject({ removed: 0 })
      await f.goOn()
      await f.shows({ files })
      expect(await f.said('asker')).toEqual([files])
      expect(await foldersOf(f, 'asker')).toBe(1)
    },
    TURNS_LIMIT,
  )

  // There git runs in the container of the task, and an agent outlives the service that has started it.
  describe('on the hosted deployment', () => {
    type Hosted = RestartScene<HostedRestartScene>
    type Place = { readonly directory: string; readonly session: string | null }
    /**
     * The agent has written `early.txt` in its folder and asked; `x.txt` has come into the task since. Then the person
     * answers, and the service carries that on. `before`: what happens right before the answer.
     */
    const answered = <T>(
      before: (f: Hosted) => T,
      then: (f: Hosted, first: HostedRestartService, asker: Place, held: T) => Promise<void>,
    ) =>
      withRestartScene(
        provider,
        hostedDeployment,
        {
          agents: { writer: {} },
          definition: (agent) =>
            definition({
              nodes: [
                { id: 'asker', kind: 'agent-single', ...agent('writer') },
                { id: 'one', kind: 'agent-single', ...agent('writer') },
                {
                  id: 'gate',
                  kind: 'clarify',
                  title: 'Ask',
                  clarifyMode: 'optional',
                  sessionMode: 'inline',
                },
              ],
              edges: [
                between('asker.__clarify__', 'gate.questions'),
                between('gate.answers', 'asker.__clarify_response__'),
              ],
            }),
        },
        async (f) => {
          const first = await f.service()
          await first.start()
          await f.work.started(1)
          const [asker, one] = [await workOf(f, 'asker'), await workOf(f, 'one')]
          const { directory } = await f.work.started(asker)
          const session = f.deployed.sessionOf(asker)
          await write(f, asker, { 'early.txt': '1\n' })
          f.work.ask(asker, [question])
          await runIs(f, 'gate', 'awaiting_human')
          await write(f, one, { 'x.txt': '1\n' })
          f.work.finish(one, { summary: 'x' })
          await inTask(f, 'x.txt', '1')
          expect(await f.settled()).toBe('awaiting_human')
          expect(f.inTask('early.txt')).toBeNull()

          const held = before(f)
          await first.answer((await f.runs('gate'))[0]!.id)
          first.carriesOn()
          await then(f, first, { directory, session }, held)
        },
      )
    /** Where the agent is at work again, the session it goes on in, and the files that it finds. */
    const atWork = async (f: Hosted) => {
      const { directory } = await f.work.started(2)
      const files = readdirSync(directory).filter((name) => name.endsWith('.txt'))
      return { directory, session: f.deployed.sessionOf(2), files: files.sort() }
    }
    /** It writes `late.txt` and ends; the files that the task has then. */
    const ends = async (f: Hosted) => {
      await write(f, 2, { 'late.txt': '1\n' })
      f.work.finish(2, { summary: 'done' })
      expect(await f.settled()).toBe('done')
      expect([f.work.count(), f.deployed.cancelled]).toEqual([3, []])
      return ['early.txt', 'late.txt', 'x.txt'].filter((name) => f.inTask(name) !== null)
    }

    test(
      'it finds both there too, and the task gets all that it has written',
      () =>
        answered(
          () => {},
          async (f, _, asker) => {
            expect(await atWork(f)).toEqual({ ...asker, files: ['early.txt', 'x.txt'] })
            expect(await ends(f)).toEqual(['early.txt', 'late.txt', 'x.txt'])
          },
        ),
      TURNS_LIMIT,
    )

    test.each([
      ['an orderly stop', (service: HostedRestartService) => service.stop()],
      ['a hand-over to a new release', (service: HostedRestartService) => service.loseLease()],
    ])(
      'after %s the next service finds the agent at work there, and merges all that it has written',
      (_, end) =>
        answered(
          () => {},
          async (f, first, asker) => {
            expect(await atWork(f)).toEqual({ ...asker, files: ['early.txt', 'x.txt'] })
            await end(first)
            await (await f.service()).start()
            expect(await ends(f)).toEqual(['early.txt', 'late.txt', 'x.txt'])
          },
        ),
      TURNS_LIMIT,
    )

    // As after every other stop before the agent has begun: its run is cut short, and the one for it starts anew.
    test(
      'the service is gone while the folder catches up: once a person has the task go on, the agent starts anew',
      () =>
        answered(
          (f) => f.deployed.holdCommand(/^catchUp$/),
          async (f, first, asker, held) => {
            await held.reached
            first.loseLease()
            await goesOnByHand(await f.service())
            held.release()
            const now = await atWork(f)
            expect(now.files).toEqual(['x.txt'])
            expect(now.session).not.toBe(asker.session)
            expect(now.directory).not.toBe(asker.directory)
            expect(await ends(f)).toEqual(['late.txt', 'x.txt'])
          },
        ),
      TURNS_LIMIT,
    )
  })
})
