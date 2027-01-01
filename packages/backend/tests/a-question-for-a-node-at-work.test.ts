// Of two branches of a task that stand side by side, one asks a person something: the task waits, and the other branch goes
// on (RFC-333). What a person then sends to an agent of that other branch finds it at work. It used to get another run at
// once, and that took the place of the one at work: what the agent had done until then was given up without a word, and it
// began once more with nothing. When the question came while the change was being merged, the task failed as well
// (“illegal merge_state transition: from='abandoned' via event='mark-merged'”).
//
// Found on 2026-12-31 with the review of `docs/audit-backlog.md`, item 33, and older than that. The rule is the one for an
// agent that still has to run for an earlier question (`held-back-questions.test.ts`): it takes the question once it is
// through. What is sent along for others goes at once, and the rest by itself then. An agent that only waits for its turn
// had done its work twice in the same way. It has not read anything yet, and takes the question along.
//
// To wait makes sense only while a service drives the task. When it has started anew and the task waits for a person, nobody
// is there to bring the merge to its end, or to take up an agent that has outlived the service. The question is taken then,
// and the task goes on with that. Neither does it stop for the question before it goes on, nor leave the agent aside for it.
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import {
  MERGE_AGENT_NAME,
  MERGE_RESOLUTION_PORT,
} from '@/modules/source-control/domain/mergeConflictResolution'
import { tablesOf } from '@/platform/persistence/sessionTables'

import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import { hostedDeployment, type HostedRestartService } from './helpers/hostedRestartScene'
import {
  ACTED,
  addManualQuestion,
  ask,
  ASK,
  ASKED,
  DONE,
  IN_FLIGHT,
  personOf,
  say,
  sendQuestions,
  SOONER,
  TURNS_LIMIT,
  type Step,
} from './helpers/questionTurns'
import { rejectionOf } from './helpers/rejectionOf'
import {
  standaloneDeployment,
  withRestartScene,
  type RestartDeployment,
  type RestartScene,
  type RestartService,
} from './helpers/restartScene'
import {
  definition,
  edge,
  isMerged,
  loopOver,
  mergeAgent,
  mergeBoth,
  question,
  workOf,
  write,
} from './helpers/restartWorkflows'
import {
  adds,
  isOpen,
  LISTS,
  wrapperScenes,
  writes,
  type Plan,
  type Scene,
} from './helpers/wrapperScenes'

const until = (what: string, holds: () => Promise<boolean>) =>
  eventually(holds, (now) => now, { what, timeoutMs: 60_000 })

/** What a person asks on the board. */
const OWN = 'Name it c.'
const OWN_TOO = 'Shorter, please.'

describeEachProvider(
  'a question for an agent that is at work beside the one that asks',
  (provider) => {
    const scene = wrapperScenes(provider)
    /**
     * Each of these is at work on a question when the asker asks again, and gets another one. Those wait; what nodes get that are
     * not at work goes at once. Then the task goes on.
     */
    const eachHasOneWaiting = async (
      f: Scene,
      nodeIds: readonly string[],
      {
        goesAtOnce = [],
        goOn = f.goOn,
      }: { goesAtOnce?: readonly string[]; goOn?: () => Promise<unknown> } = {},
    ) => {
      await f.answerOnTheBoard()
      for (const nodeId of nodeIds) await f.addQuestion(nodeId, OWN)
      await f.sendStaged()
      await f.duringTurn(f.turns().length + 1 + nodeIds.length, async () => {
        await until('it has asked again', async () => {
          return (await f.statuses('gate-asker')).at(-1) === 'awaiting_human'
        })
        await f.answerOnTheBoard()
        for (const nodeId of [...nodeIds, ...goesAtOnce]) await f.addQuestion(nodeId, OWN_TOO)
        const { deferred } = await f.sendStaged()
        expect(deferred.map(({ homeNodeId }) => homeNodeId).sort()).toEqual([...nodeIds].sort())
      })
      await goOn()
    }
    const refused = async (f: Scene, ...questions: readonly string[]) =>
      expect(await rejectionOf(f.dispatch(...questions))).toMatchObject({
        ...IN_FLIGHT,
        details: { nodeId: 'maker', isAtWork: true },
      })
    const answers = async (f: Scene) => {
      await f.answer('continue')
      await f.goOn()
    }
    const hasChanged = (f: Scene, node: string) =>
      until(
        `the change of ${node} is merged`,
        async () => (await f.newest(node)).mergeState === 'merged',
      )

    test.each(['no wrapper', 'a git wrapper', 'a loop'])(
      'it is refused until that one is through, and the agent goes on from what it has made, with %s around it',
      async (around) => {
        const plan: Plan = {
          agents: {
            asker: { req: 'in' },
            maker: { req: 'in' },
            last: { doc: around === 'no wrapper' ? 'maker' : 'box' },
          },
          asks: ['asker'],
          ...(around === 'a git wrapper' ? { git: { box: ['maker'] } } : {}),
          ...(around === 'a loop'
            ? { loop: { box: { nodes: ['maker'], max: 3, until: 'maker', is: '*' } } }
            : {}),
        }
        const f = await scene(
          plan,
          {
            asker: [ASK, DONE],
            maker: [{ ...adds('m', 'made'), waitFile: ACTED }, adds('n', 'renamed')],
            last: [DONE],
          },
          { unstarted: true },
        )
        const own = await f.duringTurn(2, async () => {
          await isOpen(f, 'gate-asker')
          const question = await f.addQuestion('maker', OWN)
          await refused(f, question)
          expect(await f.statuses('maker')).toEqual(['running'])
          return question
        })
        expect((await f.all('maker')).map((run) => run.mergeState)).toEqual(['merged'])

        await f.dispatch(own)
        await f.goOn()
        await f.shows({
          task: 'awaiting_human',
          ran: 'asker last maker maker',
          maker: ['req=x', `req=x | ${OWN}`],
        })
        await answers(f)
        await f.shows({ files: 'm n', ran: 'asker asker last maker maker' })
      },
      TURNS_LIMIT,
    )

    /** maker and its neighbour write the same file, so the merge agent has to work for whoever comes second: the maker. */
    const same = (says: string): Step => writes({ 'same.txt': `${says}\n` }, says)
    const isBeingMerged = async (f: Scene) => {
      await isOpen(f, 'gate-asker')
      await hasChanged(f, 'neighbour')
      f.letGo()
      await until('the merge agent is at work', async () => f.turns().includes(MERGE_AGENT_NAME))
      expect(await f.statuses('maker')).toEqual(['done'])
    }

    test(
      'its agent has ended, and the change is being merged: it is refused as well, and the merge comes through',
      async () => {
        const f = await scene(
          {
            agents: { asker: { req: 'in' }, neighbour: { req: 'in' }, maker: { req: 'in' } },
            asks: ['asker'],
          },
          {
            asker: [ASK, DONE],
            neighbour: [same('theirs')],
            maker: [{ ...same('mine'), waitFile: SOONER }, adds('n', 'renamed')],
            [MERGE_AGENT_NAME]: [
              {
                ...writes({ 'same.txt': 'both\n' }),
                output: { [MERGE_RESOLUTION_PORT]: 'both' },
                waitFile: ACTED,
              },
            ],
          },
          { unstarted: true },
        )
        const own = await f.duringTurn(3, async () => {
          await isBeingMerged(f)
          const question = await f.addQuestion('maker', OWN)
          await refused(f, question)
          return question
        })
        await f.shows({ task: 'awaiting_human' })
        expect((await f.newest('maker')).mergeState).toBe('merged')
        await f.dispatch(own)
        await f.goOn()
        await answers(f)
        await f.shows({ files: 'n same=both', maker: ['req=x', `req=x | ${OWN}`] })
      },
      TURNS_LIMIT,
    )

    // The page sends what lies in 待下发. Through the interface any question can be sent, by its name.
    test.each(['it lies in 待下发', 'it does not lie in 待下发'])(
      'sent along with one for another agent: that one goes at once, and this one by itself once its agent is through (%s)',
      async (where) => {
        const f = await scene(
          {
            agents: { asker: { req: 'in' }, neighbour: { req: 'in' }, maker: { req: 'in' } },
            asks: ['asker'],
          },
          {
            asker: [ASK, DONE],
            neighbour: [adds('a', 'read'), adds('b', 'read again')],
            maker: [{ ...adds('m', 'made'), waitFile: ACTED }, adds('n', 'renamed')],
          },
          { unstarted: true },
        )
        const heldBack = await f.duringTurn(3, async () => {
          await isOpen(f, 'gate-asker')
          await hasChanged(f, 'neighbour')
          const question = await f.addQuestion('maker', OWN)
          if (where === 'it does not lie in 待下发') await f.takeBack(question)
          const sent = await f.dispatch(question, await f.addQuestion('neighbour', OWN_TOO))
          expect(sent.reruns.map(({ targetNodeId }) => targetNodeId)).toEqual(['neighbour'])
          expect(sent.deferred).toEqual([
            { entryId: question, homeNodeId: 'maker', reason: expect.stringContaining('at work') },
          ])
          return question
        })
        await f.goOn()
        expect(await f.unsent()).not.toContain(heldBack)
        await answers(f)
        await f.shows({
          files: 'a b m n',
          neighbour: ['req=x', `req=x | ${OWN_TOO}`],
          maker: ['req=x', `req=x | ${OWN}`],
        })
      },
      TURNS_LIMIT,
    )

    // The page sends everything that lies in 待下发. This was refused as a whole until 2026-12-31: the node behind has no run
    // to start from, and cannot be sent anything without the one before it.
    test.each<[string, Plan['agents']]>([
      ['the node behind it', { last: { doc: 'maker' } }],
      ['the one after that', { between: { doc: 'maker' }, last: { doc: 'between' } }],
    ])(
      'the question of the other one is given to %s, which has never run: both wait, the asker does not',
      async (_, behind) => {
        const f = await scene(
          {
            agents: { asker: { req: 'in' }, maker: { req: 'in' }, ...behind },
            asks: ['asker'],
          },
          {
            asker: [ASK, DONE],
            maker: [{ ...adds('m', 'made'), waitFile: ACTED }, adds('n', 'renamed')],
            between: [say('renamed')],
            last: [adds('l')],
          },
          { unstarted: true },
        )
        await f.duringTurn(2, async () => {
          await isOpen(f, 'gate-asker')
          await f.giveTo('last')
          await f.answerOnTheBoard()
          await f.addQuestion('maker', OWN)
          const { reruns, deferred } = await f.sendStaged()
          expect(reruns.map(({ targetNodeId }) => targetNodeId)).toEqual(['asker'])
          expect(
            Object.fromEntries(deferred.map(({ homeNodeId, reason }) => [homeNodeId, reason])),
          ).toEqual({
            maker: expect.stringContaining('at work'),
            last: expect.stringContaining("'last' has never run, and starts behind 'maker'"),
          })
        })
        await f.goOn()
        await f.shows({
          files: 'l m n',
          asker: ['req=x', `req=x | ${ASKED}`],
          maker: ['req=x', `req=x | ${OWN}`],
          last: [`doc=renamed | ${ASKED}`],
        })
      },
      TURNS_LIMIT,
    )

    // The agent behind it waits for it on the canvas, whoever sends what. Its answer was held back as well for a while. Then it
    // waited for itself: an agent that has asked something is not through before it has its answer.
    for (const around of ['no wrapper', 'a git wrapper'])
      for (const given of [OWN_TOO, ASKED])
        test(
          `the one that asks comes after it, and “${given}” is for it: the answer goes at once, and is heard behind it (${around})`,
          async () => {
            const isBoxed = around !== 'no wrapper'
            const plan: Plan = {
              agents: {
                maker: { req: 'in' },
                third: { req: 'in' },
                asker: { doc: isBoxed ? 'box' : 'maker' },
                last: { doc: 'asker' },
              },
              asks: ['asker', 'third'],
              ...(isBoxed ? { git: { box: ['maker'] } } : {}),
            }
            const f = await scene(plan, {
              maker: [
                adds('m', 'made'),
                { ...adds('n', 'renamed'), waitFile: ACTED },
                adds('o', 'made shorter'),
              ],
              third: [DONE, ask('Which colour?'), DONE],
              asker: [ASK, adds('a', 'told')],
              last: [DONE],
            })
            await f.dispatch(await f.addQuestion('maker', OWN), await f.addQuestion('third', OWN))
            await f.duringTurn(5, async () => {
              await isOpen(f, 'gate-third')
              if (given === ASKED) await f.giveTo('maker')
              else await f.addQuestion('maker', given)
              await f.answerOnTheBoard(ASKED)
              await f.answerOnTheBoard('Which colour?')
              const { reruns, deferred } = await f.sendStaged()
              expect(reruns.map(({ targetNodeId }) => targetNodeId).sort()).toEqual([
                'asker',
                'third',
              ])
              expect(deferred).toMatchObject([{ homeNodeId: 'maker' }])
            })
            await f.goOn()
            await f.shows({
              files: 'a m n o',
              maker: ['req=x', `req=x | ${OWN}`, `req=x | ${given}`],
              asker: isBoxed
                ? ['doc=m', `doc=m n o | ${ASKED}`]
                : ['doc=made', `doc=made shorter | ${ASKED}`],
              last: ['doc=told'],
            })
            // It goes on from where it has asked, and does not start over because the one in front has worked again.
            expect(await f.causes('asker')).toEqual(['initial', 'clarify-answer'])
          },
          TURNS_LIMIT,
        )

    // The task said that it waits for a person, and there was nothing a person could do: every card went by itself.
    test(
      'the one in front fails while a question waits behind it: the task has failed, and the question goes when that is made up for',
      async () => {
        const f = await scene(
          {
            agents: {
              asker: { req: 'in' },
              maker: { req: 'in' },
              last: { doc: 'maker', word: 'asker' },
            },
            asks: ['asker'],
          },
          {
            asker: [ASK, ASK, DONE],
            maker: [
              adds('m', 'made'),
              { crash: true, waitFile: ACTED },
              { crash: true },
              adds('n', 'renamed'),
              adds('o', 'made shorter'),
            ],
            last: [adds('l')],
          },
        )
        await f.answerOnTheBoard()
        await f.addQuestion('maker', OWN)
        await f.sendStaged()
        await f.duringTurn(4, async () => {
          await until('it has asked again', async () => {
            return (await f.statuses('gate-asker')).at(-1) === 'awaiting_human'
          })
          await f.giveTo('last')
          await f.answerOnTheBoard()
          await f.addQuestion('maker', OWN_TOO)
          const { reruns, deferred } = await f.sendStaged()
          expect(reruns.map(({ targetNodeId }) => targetNodeId)).toEqual(['asker'])
          expect(deferred.map(({ homeNodeId }) => homeNodeId).sort()).toEqual(['last', 'maker'])
        })
        await f.goOn()
        await f.shows({ task: 'failed', files: 'm', last: [] })
        await f.goOn(true)
        await f.shows({ files: 'l m n o', last: [`doc=made shorter word=ready | ${ASKED}`] })
      },
      TURNS_LIMIT,
    )

    // The wrapper stops for the question as well, and its run says that it waits for a person.
    test.each<[string, Pick<Plan, 'git' | 'loop'>]>([
      ['a git wrapper', { git: { box: ['beside'] } }],
      ['a loop', { loop: { box: { nodes: ['beside'], max: 2, until: 'beside' } } }],
    ])(
      'the same when the question waits in %s, and the one that fails is outside',
      async (_, around) => {
        const f = await scene(
          {
            agents: { asker: { req: 'in' }, maker: { req: 'in' }, beside: { req: 'in' } },
            asks: ['asker'],
            ...around,
          },
          {
            asker: [ASK, ASK, DONE],
            maker: [
              adds('m'),
              { crash: true, waitFile: ACTED },
              { crash: true },
              adds('n'),
              adds('o'),
            ],
            beside: [
              adds('a', 'ready'),
              { ...adds('b', 'ready'), waitFile: ACTED },
              adds('c', 'ready'),
            ],
          },
        )
        await eachHasOneWaiting(f, ['maker', 'beside'])
        // (What it has added for the first one is still in the wrapper.)
        await f.shows({ task: 'failed', files: 'a m' })
        await f.goOn(true)
        await f.shows({
          files: 'a b c m n o',
          beside: ['req=x', `req=x | ${OWN}`, `req=x | ${OWN_TOO}`],
        })
      },
      TURNS_LIMIT,
    )

    // Nothing in the queue goes before the one that has failed is through. Once it was gone, nothing ever did: the task waited
    // for a person, and all that the page had to show was questions that go by themselves.
    const BESIDE = {
      agents: {
        asker: { req: 'in' },
        maker: { req: 'in' },
        beside: { req: 'in' },
        last: { doc: 'beside' },
      },
      asks: ['asker'],
    } as const satisfies Plan
    const { maker: _, ...withoutMaker } = BESIDE.agents
    const AT_WORK = {
      maker: [adds('m'), { crash: true, waitFile: ACTED }, { crash: true }, adds('n')],
      beside: [adds('a', 'a'), { ...adds('b', 'b'), waitFile: ACTED }, adds('c', 'c')],
      last: [DONE, DONE, DONE],
    } satisfies Record<string, Step[]>
    const THE_OTHERS_HAVE_HEARD = {
      beside: ['req=x', `req=x | ${OWN}`, `req=x | ${OWN_TOO}`],
      last: ['doc=a', 'doc=c'],
    }
    test.each<[string, Plan]>([
      ['is taken out of the workflow', { ...BESIDE, agents: withoutMaker }],
      [
        'is put into a fan-out, whose parts read no questions',
        {
          ...BESIDE,
          agents: { ...BESIDE.agents, maker: { req: 'parts.item' } },
          fanOut: { parts: { nodes: ['maker'], over: 'asker' } },
        },
      ],
    ])(
      'the one that has failed %s: what waits for the others goes',
      async (_, plan) => {
        const f = await scene(
          BESIDE,
          { asker: [ASK, ASK, say('a part')], ...AT_WORK },
          { agents: { asker: LISTS } },
        )
        await eachHasOneWaiting(f, ['maker', 'beside'])
        await f.shows({ task: 'failed' })
        await f.sync(plan)
        await f.shows(THE_OTHERS_HAVE_HEARD)
      },
      TURNS_LIMIT,
    )

    test(
      'the one that has failed is on a way that is not taken any more: what waits for the others goes',
      async () => {
        const f = await scene(
          {
            ...BESIDE,
            agents: { ...BESIDE.agents, chooser: { req: 'in' }, maker: { go: 'chooser' } },
          },
          {
            asker: [ASK, ASK, DONE],
            chooser: [DONE, { output: { 'out" active="false': 'not needed' } }],
            ...AT_WORK,
          },
          { agents: { chooser: { branchPorts: ['out'] } } },
        )
        await eachHasOneWaiting(f, ['maker', 'beside'])
        await f.shows({ task: 'failed' })
        await f.retry('chooser', 'with what follows')
        await f.shows(THE_OTHERS_HAVE_HEARD)
        expect((await f.newest('maker')).status).toBe('skipped')
      },
      TURNS_LIMIT,
    )

    // The wrapper had stopped for what a person had still to send in it. Once that was given to a node outside, nobody took the
    // wrapper up again, since the question in the queue held it as well: what had failed in it was not told, and a document in
    // it could not be decided on.
    const ELSEWHERE = 'Look at the log.'
    const WITH_A_THIRD = {
      ...BESIDE,
      agents: { ...BESIDE.agents, third: { req: 'in' }, last: { req: 'in' } },
    } as const satisfies Plan
    const FAILS_ON = {
      ...AT_WORK,
      maker: [
        adds('m'),
        { crash: true, waitFile: ACTED },
        { crash: true, waitFile: SOONER },
        { crash: true },
        adds('n'),
        adds('o'),
      ],
      third: [adds('t'), { ...adds('u'), waitFile: SOONER }],
    } satisfies Record<string, Step[]>
    const ALL_HAVE_HEARD = {
      beside: THE_OTHERS_HAVE_HEARD.beside,
      last: ['req=x', `req=x | ${ELSEWHERE}`],
    }
    /** The person writes one more down for the node beside while the maker fails again, and gives it to a node outside then. */
    const givenElsewhere = async (f: Scene, goesAtOnce: readonly string[] = []) => {
      const areAtWork = ['asker', 'maker', ...goesAtOnce]
      await eachHasOneWaiting(f, ['maker', 'beside'], {
        goesAtOnce,
        goOn: () =>
          f.duringTurn(f.turns().length + areAtWork.length, async () => {
            await f.addQuestion('beside', ELSEWHERE)
            f.letGo()
          }),
      })
      await f.shows({ task: 'awaiting_human' })
      await f.giveTo('last', ELSEWHERE)
      await f.dispatch(await f.unsentFor('last'))
      await f.goOn()
    }
    const BOTH = ['maker', 'beside']
    test.each<[string, Pick<Plan, 'git' | 'loop'>]>([
      ['a git wrapper', { git: { box: BOTH } }],
      ['a loop', { loop: { box: { nodes: BOTH, max: 2, until: 'beside', is: '*' } } }],
    ])(
      'both are in %s, and what the person had to send there is given to a node outside: the failure is told',
      async (_, around) => {
        const f = await scene(
          { ...WITH_A_THIRD, ...around },
          { asker: [ASK, ASK, DONE], ...FAILS_ON },
        )
        await givenElsewhere(f)
        await f.shows({ task: 'failed' })
        await f.goOn(true)
        await f.shows({ ...ALL_HAVE_HEARD, files: 'a b c m n o t' })
      },
      TURNS_LIMIT,
    )

    test(
      'the same when a document waits in the wrapper, and the one that fails is outside: the document can be decided on',
      async () => {
        const f = await scene(
          {
            ...WITH_A_THIRD,
            git: { box: ['beside', 'third', 'doc'] },
            reviews: { doc: { shows: 'third' } },
          },
          { asker: [ASK, ASK, DONE], ...FAILS_ON },
        )
        await givenElsewhere(f, ['third'])
        await f.shows({ task: 'awaiting_review' })
        await f.decide('approved', 'doc')
        await f.shows({ ...ALL_HAVE_HEARD, files: 'a b c m n o t u' })
      },
      TURNS_LIMIT,
    )

    // A net under those rules, since the page has no button for what goes by itself. The run that heard the first question is
    // gone from the history here, so the maker owes it for good.
    test(
      'something else keeps the queue waiting for good: once nothing runs any more it is left to the person, who sends the rest',
      async () => {
        const f = await scene(BESIDE, {
          asker: [ASK, DONE],
          maker: [adds('m'), adds('n')],
          beside: [adds('a', 'a'), adds('b', 'b')],
          last: [DONE, DONE],
        })
        const first = await f.addQuestion('maker', OWN)
        await f.dispatch(first)
        await f.goOn()
        const { taskQuestions } = tablesOf(f.db)
        const change = async (id: string, values: Partial<typeof taskQuestions.$inferInsert>) => {
          await f.db.update(taskQuestions).set(values).where(eq(taskQuestions.id, id))
        }
        await change(first, { triggerRunId: 'gone' })
        const queued = [
          await f.addQuestion('maker', OWN_TOO),
          await f.addQuestion('beside', OWN_TOO),
        ]
        for (const id of queued) await change(id, { autoDispatchDeferredAt: Date.now() })
        await answers(f)
        await f.shows({ task: 'awaiting_human' })
        expect((await f.leftToThePerson()).sort()).toEqual([...queued].sort())

        const { reruns, deferred } = await f.sendStaged()
        expect(reruns.map(({ targetNodeId }) => targetNodeId)).toEqual(['beside'])
        expect(deferred.map(({ homeNodeId }) => homeNodeId)).toEqual(['maker'])
        await f.goOn()
        await f.shows({ beside: ['req=x', `req=x | ${OWN_TOO}`], last: ['doc=a', 'doc=b'] })
      },
      TURNS_LIMIT,
    )

    test(
      'it still waits for its turn, since four are at work: it takes the question along, and runs once',
      async () => {
        const side = ['p', 'q', 'r', 's', 't', 'u']
        // They start behind another agent: by then the one that asks has had its turn.
        const f = await scene(
          {
            agents: {
              asker: { req: 'in' },
              first: { req: 'in' },
              ...Object.fromEntries(side.map((name) => [name, { it: 'first' }])),
            },
            asks: ['asker'],
          },
          {
            asker: [ASK, DONE],
            first: [{ ...DONE, waitFile: SOONER }],
            ...Object.fromEntries(side.map((name) => [name, [{ ...adds(name), waitFile: ACTED }]])),
          },
          { unstarted: true },
        )
        const waiting = await f.duringTurn(2, async () => {
          await isOpen(f, 'gate-asker')
          f.letGo()
          await until('four of them are at work', async () => {
            const statuses = await Promise.all(side.map(f.statuses))
            return statuses.filter(([status]) => status === 'running').length === 4
          })
          const newest = await Promise.all(side.map(f.newest))
          const { nodeId } = newest.find(({ status }) => status === 'pending')!
          const sent = await f.dispatch(await f.addQuestion(nodeId, OWN))
          expect(sent).toMatchObject({ reruns: [], deferred: [] })
          return nodeId
        })
        await f.goOn()
        await f.shows({
          task: 'awaiting_human',
          files: side.join(' '),
          [waiting]: [`it=ready | ${OWN}`],
        })
        await answers(f)
        await f.shows({ ran: ['asker', 'asker', 'first', ...side].join(' ') })
      },
      TURNS_LIMIT,
    )

    test(
      'the question that the other one asks is given to it: the asker goes on at once, and it hears it afterwards',
      async () => {
        const f = await scene(
          { agents: { asker: { req: 'in' }, maker: { req: 'in' } }, asks: ['asker'] },
          {
            asker: [ASK, DONE],
            maker: [{ ...adds('m', 'made'), waitFile: ACTED }, adds('n', 'renamed')],
          },
          { unstarted: true },
        )
        await f.duringTurn(2, async () => {
          await isOpen(f, 'gate-asker')
          await f.giveTo('maker')
          await f.answer('continue')
          const sent = await f.dispatch(...(await f.unsent()))
          expect(sent.reruns.map(({ targetNodeId }) => targetNodeId)).toEqual(['asker'])
          expect(sent.deferred).toMatchObject([{ homeNodeId: 'maker' }])
          expect(await f.statuses('maker')).toEqual(['running'])
        })
        await f.goOn()
        await f.shows({
          files: 'm n',
          maker: ['req=x', `req=x | ${ASKED}`],
          asker: ['req=x', `req=x | ${ASKED}`],
        })
      },
      TURNS_LIMIT,
    )
  },
)

/** What stands around the agents that are at work beside the one that asks. */
const AROUND: Readonly<Record<string, (nodeIds: readonly string[]) => readonly unknown[]>> = {
  'no wrapper': () => [],
  'a git wrapper': (nodeIds) => [{ id: 'wrapper', kind: 'wrapper-git', nodeIds }],
  'a loop': (nodeIds) => [loopOver('maker', nodeIds)],
}

/**
 * Every one of `askers` may ask a person, by its own clarify node. The others are at work beside them, but for those that come
 * after the maker: `last`, and the askers named in `later`; and for `afterSecond`, which come after the asker of that name.
 */
const beside = (
  others: readonly string[],
  {
    askers = ['asker'],
    around = 'no wrapper',
    last = [],
    later = [],
    afterSecond = [],
  }: {
    readonly askers?: readonly string[]
    readonly around?: string
    readonly last?: readonly string[]
    readonly later?: readonly string[]
    readonly afterSecond?: readonly string[]
  } = {},
): Parameters<typeof withRestartScene>[2] => ({
  agents: { writer: {} },
  definition: (agent) =>
    definition({
      nodes: [
        ...[...askers, ...others, ...last, ...afterSecond].map((id) => ({
          id,
          kind: 'agent-single',
          ...agent('writer'),
        })),
        ...askers.map((id) => ({
          id: `gate-${id}`,
          kind: 'clarify',
          title: 'Ask',
          clarifyMode: 'optional',
        })),
        ...AROUND[around]!(others),
      ],
      edges: [
        ...askers.flatMap((id) => [
          edge(`${id}.__clarify__`, `gate-${id}.questions`),
          edge(`gate-${id}.answers`, `${id}.__clarify_response__`),
        ]),
        ...[...last, ...later].map((id) => edge('maker.summary', `${id}.doc`)),
        ...afterSecond.map((id) => edge('second.summary', `${id}.doc`)),
      ],
    }),
})

const waitsForAPerson = (f: RestartScene) =>
  until('the task waits for a person', async () => (await f.task()).status === 'awaiting_human')
/** A person answers what this node has asked. */
const answer = async (f: RestartScene, service: RestartService, asker = 'asker') =>
  service.answer((await f.runs(`gate-${asker}`)).at(-1)!.id)
const ANSWER = 'Postgres'
/** Waits until the last run of this node is at work and has been told this; returns the number of its work. */
const workThatWasTold = async (f: RestartScene, nodeId: string, told: string) => {
  let found = -1
  await until(`${nodeId} is told ${told}`, async () => {
    const run = (await f.runs(nodeId)).at(-1)
    for (let index = 0; run !== undefined && index < f.work.count(); index += 1) {
      const { directory, prompt } = await f.work.started(index)
      if (directory.includes(run.id) && prompt.includes(told)) found = index
    }
    return found !== -1
  })
  return found
}
/** The node starts once more, is told this, makes the file and ends. */
const hears = async (f: RestartScene, nodeId: string, told: string, file?: string) => {
  const work = await workThatWasTold(f, nodeId, told)
  if (file !== undefined) await write(f, work, { [file]: 'made\n' })
  f.work.finish(work, { summary: 'STOP' })
}
/** The task ends well, with these files, and nobody has worked more often than that. */
const ends = async (
  f: RestartScene,
  service: RestartService,
  { files, works }: { readonly files: readonly string[]; readonly works: number },
) => {
  expect(await f.settled()).toBe('done')
  expect(service.carryingOnFailed()).toEqual([])
  expect(files.map((file) => f.inTask(file))).toEqual(files.map(() => 'made\n'))
  expect(f.work.count()).toBe(works)
}

describeEachProvider(
  'the service starts anew while the task waits for a person, and an agent is not through',
  (harness) => {
    const howItIs = async (f: RestartScene, nodeId: string) =>
      (await f.runs(nodeId)).map(({ status, mergeState }) => `${status} ${mergeState}`)
    const send = (f: RestartScene, ...questions: readonly string[]) =>
      sendQuestions(f.db, f.taskId, questions)
    const writeFor = (f: RestartScene, nodeId: string, body: string) =>
      addManualQuestion(f.db, f.taskId, nodeId, body)

    interface Interrupted {
      readonly deployment: RestartDeployment
      /** The agents that start with the asker. */
      readonly beside: readonly string[]
      /** Brings the task there, and hands it over to the next service. */
      until(f: RestartScene): Promise<{
        readonly next: RestartService
        getsThrough(nodeId?: string): Promise<void>
      }>
      readonly left: string
      /** How often anybody has worked by the time that it has got through. */
      readonly works: number
    }
    const asks = async (f: RestartScene) => {
      f.work.ask(await workOf(f, 'asker'), [question])
      await waitsForAPerson(f)
    }
    const LAST_MERGE = 4
    /** The agent of the maker has ended, and the one that merges its change with that of its neighbour is at work. */
    const MERGE_CUT_SHORT: Interrupted = {
      deployment: standaloneDeployment,
      beside: ['maker', 'neighbour'],
      left: 'done pending-merge',
      works: LAST_MERGE + 1,
      async until(f) {
        const before = await f.service()
        await before.start()
        await f.work.started(2)
        await asks(f)
        const neighbour = await workOf(f, 'neighbour')
        await write(f, neighbour, { 'notes.md': '# notes\n- a\n' })
        f.work.finish(neighbour, { summary: 'a' })
        await isMerged(f, 'neighbour')
        const maker = await workOf(f, 'maker')
        await write(f, maker, { 'notes.md': '# notes\n- b\n', 'made.txt': 'made\n' })
        f.work.finish(maker, { summary: 'STOP' })
        await mergeAgent(f, 3)
        await before.stop()
        const next = await f.service()
        await next.boots()
        return { next, getsThrough: async () => mergeBoth(f, await mergeAgent(f, LAST_MERGE)) }
      },
    }
    const outlived = (nodes: readonly string[]): Interrupted => ({
      deployment: hostedDeployment,
      beside: nodes,
      left: 'pending isolating',
      works: nodes.length + 1,
      async until(f) {
        const before = (await f.service()) as HostedRestartService
        await before.start()
        await f.work.started(nodes.length)
        await asks(f)
        before.loseLease()
        const next = (await f.service()) as HostedRestartService
        // It does not go on by itself: the task waits for a person.
        expect(await next.recover()).toEqual([])
        return {
          next,
          getsThrough: async (nodeId = 'maker') => {
            const work = await workOf(f, nodeId)
            await write(f, work, { [nodeId === 'maker' ? 'made.txt' : `${nodeId}.txt`]: 'made\n' })
            f.work.finish(work, { summary: 'STOP' })
          },
        }
      },
    })
    const interrupted: Readonly<Record<string, Interrupted>> = {
      'standalone, the merge of its change is cut short': MERGE_CUT_SHORT,
      'hosted, its agent has outlived the service': outlived(['maker']),
    }

    for (const [what, at] of Object.entries(interrupted))
      for (const around of at === MERGE_CUT_SHORT ? ['no wrapper'] : Object.keys(AROUND))
        for (const first of ['question', 'answer'] as const)
          test(
            `${what}, with ${around} around it, and the person sends the ${first} first: it gets through, and then hears the question`,
            () =>
              withRestartScene(harness, at.deployment, beside(at.beside, { around }), async (f) => {
                const { next, getsThrough } = await at.until(f)
                expect(await howItIs(f, 'maker')).toEqual([at.left])
                const own = await writeFor(f, 'maker', OWN)

                next.carriesOn()
                if (first === 'question') {
                  expect(await send(f, own)).toMatchObject({
                    reruns: [],
                    deferred: [{ entryId: own, homeNodeId: 'maker' }],
                  })
                  await getsThrough()
                  await hears(f, 'maker', OWN, 'renamed.txt')
                  await waitsForAPerson(f)
                  await answer(f, next)
                  await hears(f, 'asker', ANSWER)
                } else {
                  await answer(f, next)
                  await getsThrough()
                  await hears(f, 'asker', ANSWER)
                  await waitsForAPerson(f)
                  expect((await send(f, own)).reruns).toHaveLength(1)
                  await hears(f, 'maker', OWN, 'renamed.txt')
                }
                await ends(f, next, { files: ['made.txt', 'renamed.txt'], works: at.works + 2 })
                expect(await howItIs(f, 'maker')).toEqual(['done merged', 'done merged'])
              }),
            TURNS_LIMIT,
          )

    // Whoever goes on with the task sees to all of them: it stops for the question of none, and leaves nobody's agent aside.
    for (const first of ['questions', 'answer'] as const)
      test(
        `two agents have outlived it, each with a question, and the person sends the ${first} first: both get through, and hear them then`,
        () => {
          const at = outlived(['maker', 'neighbour'])
          return withRestartScene(harness, at.deployment, beside(at.beside), async (f) => {
            const { next, getsThrough } = await at.until(f)
            const own = [await writeFor(f, 'maker', OWN), await writeFor(f, 'neighbour', OWN_TOO)]
            const getThrough = async () => {
              for (const nodeId of at.beside) await getsThrough(nodeId)
            }
            const hearThem = async () => {
              await hears(f, 'maker', OWN, 'renamed.txt')
              await hears(f, 'neighbour', OWN_TOO, 'shorter.txt')
            }

            next.carriesOn()
            if (first === 'questions') {
              const { reruns, deferred } = await send(f, ...own)
              expect(reruns).toEqual([])
              expect(deferred.map(({ entryId }) => entryId).sort()).toEqual([...own].sort())
              await getThrough()
              await hearThem()
              await waitsForAPerson(f)
              await answer(f, next)
              await hears(f, 'asker', ANSWER)
            } else {
              await answer(f, next)
              await hears(f, 'asker', ANSWER)
              await getThrough()
              await waitsForAPerson(f)
              expect((await send(f, ...own)).reruns).toHaveLength(2)
              await hearThem()
            }
            await ends(f, next, {
              files: ['made.txt', 'neighbour.txt', 'renamed.txt', 'shorter.txt'],
              works: at.works + 3,
            })
          })
        },
        TURNS_LIMIT,
      )

    for (const [what, at] of Object.entries(interrupted))
      test(
        `${what}, and what was asked is given to the node behind it as well, which has never run: that one runs once, and hears it`,
        () =>
          withRestartScene(
            harness,
            at.deployment,
            beside(at.beside, { last: ['last'] }),
            async (f) => {
              const { next, getsThrough } = await at.until(f)
              const board = personOf(f.db, f.taskId)
              await board.giveTo('last')
              await board.answerOnTheBoard()
              await writeFor(f, 'maker', OWN)
              const { reruns, deferred } = await board.sendStaged()
              expect(reruns.map(({ targetNodeId }) => targetNodeId)).toEqual(['asker'])
              expect(deferred.map(({ homeNodeId }) => homeNodeId).sort()).toEqual(['last', 'maker'])

              next.carriesOn()
              await getsThrough()
              await hears(f, 'asker', ASKED)
              await hears(f, 'maker', OWN, 'renamed.txt')
              await hears(f, 'last', ASKED, 'last.txt')
              await ends(f, next, {
                files: ['made.txt', 'renamed.txt', 'last.txt'],
                works: at.works + 3,
              })
            },
          ),
        TURNS_LIMIT,
      )

    // To send the same once more told a person what had come of it the first time, however often they did it.
    test(
      'the question waits, is taken out of 待下发 and put in again: it goes when the person sends it then',
      () =>
        withRestartScene(
          harness,
          standaloneDeployment,
          beside(MERGE_CUT_SHORT.beside),
          async (f) => {
            const { next, getsThrough } = await MERGE_CUT_SHORT.until(f)
            const own = await writeFor(f, 'maker', OWN)
            expect(await send(f, own)).toMatchObject({ reruns: [], deferred: [{ entryId: own }] })
            const board = personOf(f.db, f.taskId)
            await board.takeBack(own)
            await board.stage(own)

            next.carriesOn()
            await getsThrough()
            await isMerged(f, 'maker')
            await waitsForAPerson(f)
            expect(await send(f, own)).toMatchObject({
              reruns: [{ targetNodeId: 'maker' }],
              deferred: [],
            })
            await hears(f, 'maker', OWN, 'renamed.txt')
            await waitsForAPerson(f)
            await answer(f, next)
            await hears(f, 'asker', ANSWER)
            await ends(f, next, {
              files: ['made.txt', 'renamed.txt'],
              works: MERGE_CUT_SHORT.works + 2,
            })
          },
        ),
      TURNS_LIMIT,
    )

    // It waits for the merge, and the merge for a person: nothing goes before they have acted. The page had no button for it then.
    test(
      'its merge comes to wait for a person then: the question goes when it is sent again, and the maker starts over',
      () =>
        withRestartScene(
          harness,
          standaloneDeployment,
          beside(MERGE_CUT_SHORT.beside),
          async (f) => {
            const { next } = await MERGE_CUT_SHORT.until(f)
            const own = await writeFor(f, 'maker', OWN)
            const { leftToThePerson } = personOf(f.db, f.taskId)
            expect(await send(f, own)).toMatchObject({ reruns: [], deferred: [{ entryId: own }] })
            expect(await leftToThePerson()).not.toContain(own)
            next.carriesOn()
            f.work.finish(await mergeAgent(f, LAST_MERGE), null)
            await until('the merge waits for a person', async () =>
              (await howItIs(f, 'maker')).includes('done conflict-human'),
            )
            await waitsForAPerson(f)
            expect(await leftToThePerson()).toContain(own)
            expect(await send(f, own)).toMatchObject({
              reruns: [{ targetNodeId: 'maker' }],
              deferred: [],
            })
            await hears(f, 'maker', OWN, 'renamed.txt')
            await waitsForAPerson(f)
            await answer(f, next)
            await hears(f, 'asker', ANSWER)
            await ends(f, next, { files: ['renamed.txt'], works: MERGE_CUT_SHORT.works + 2 })
          },
        ),
      TURNS_LIMIT,
    )
  },
)

// The page of a question sends the answer by itself. When the agent that had asked was started once more meanwhile, by hand,
// the answer took the place of that run.
describeEachProvider('an answer that goes by itself, to an agent that is at work', (harness) => {
  /** The asker has asked, and is at work once more. Its answer is given, and waits. `getsThrough` lets it end that work. */
  const answered = async (
    layout: { readonly behindTheMaker: boolean; readonly afterSecond?: readonly string[] },
    act: (
      f: RestartScene,
      at: { readonly service: RestartService; getsThrough(): Promise<void> },
    ) => Promise<void>,
  ) => {
    const makers = layout.behindTheMaker ? ['maker'] : []
    const plan = beside(makers, {
      askers: ['asker', 'second'],
      later: layout.behindTheMaker ? ['asker'] : [],
      afterSecond: layout.afterSecond,
    })
    await withRestartScene(harness, standaloneDeployment, plan, async (f) => {
      const service = await f.service()
      await service.start()
      await f.work.started(1)
      for (const maker of makers) f.work.finish(await workOf(f, maker), { summary: 'STOP' })
      f.work.ask(await workThatWasTold(f, 'asker', ''), [question])
      f.work.finish(await workOf(f, 'second'), null)
      await waitsForAPerson(f)

      service.carriesOn()
      const [asked] = await f.runs('asker')
      await until('the drive has ended, and the asker is repeated', () =>
        service.repeat(asked!.id).then(
          () => true,
          () => false,
        ),
      )
      // The other one failed, and starts again with it. It asks now, so that the task waits for a person.
      const again = await workThatWasTold(f, 'asker', '')
      f.work.ask(await workThatWasTold(f, 'second', ''), [question])
      await waitsForAPerson(f)
      const statuses = async () => (await f.runs('asker')).map(({ status }) => status)
      const before = await statuses()
      expect(before.at(-1)).toBe('running')
      await answer(f, service)
      expect(await statuses()).toEqual(before)
      await act(f, {
        service,
        async getsThrough() {
          await write(f, again, { 'again.txt': 'made\n' })
          f.work.finish(again, { summary: 'again' })
        },
      })
    })
  }

  test(
    'it waits until that one is through, and goes then',
    () =>
      answered({ behindTheMaker: false }, async (f, { service, getsThrough }) => {
        await getsThrough()
        await hears(f, 'asker', ANSWER, 'answered.txt')
        await waitsForAPerson(f)
        await answer(f, service, 'second')
        await hears(f, 'second', ANSWER)
        await ends(f, service, { files: ['again.txt', 'answered.txt'], works: 6 })
      }),
    TURNS_LIMIT,
  )

  // The card says that it is sent by itself, for both. The answer went alone for a while. Since the asker had been told not to
  // ask again, the task was done then, and the maker never heard of it.
  test(
    'the question is given to the agent in front as well while it waits: that one hears it first, and the asker behind it',
    () =>
      answered({ behindTheMaker: true }, async (f, { service, getsThrough }) => {
        await personOf(f.db, f.taskId).giveTo('maker')
        await getsThrough()
        await hears(f, 'maker', ASKED, 'told.txt')
        await hears(f, 'asker', ANSWER, 'answered.txt')
        await waitsForAPerson(f)
        await answer(f, service, 'second')
        await hears(f, 'second', ANSWER)
        await ends(f, service, { files: ['again.txt', 'told.txt', 'answered.txt'], works: 8 })
      }),
    TURNS_LIMIT,
  )

  // That one has never run, and nothing in front of it gets a question: its part cannot be sent, and is left to the person. The
  // asker's own went by itself for a while. Told not to ask again, it left nothing that kept the task, which was done then, and
  // the other one never heard of it.
  test(
    'the question is given to one that has never run as well: both parts are left to the person, and the task waits for that',
    () =>
      answered(
        { behindTheMaker: false, afterSecond: ['last'] },
        async (f, { service, getsThrough }) => {
          const board = personOf(f.db, f.taskId)
          await board.giveTo('last')
          const [own, given] = [await board.unsentFor('asker'), await board.unsentFor('last')]
          expect(await board.leftToThePerson()).not.toContain(own)
          await getsThrough()
          await isMerged(f, 'asker')
          await until('both are left to the person', async () => {
            const left = await board.leftToThePerson()
            return left.includes(own) && left.includes(given)
          })
          await waitsForAPerson(f)
          await answer(f, service, 'second')
          await hears(f, 'second', ANSWER)
          await hears(f, 'last', '')
          await waitsForAPerson(f)
          await board.sendStaged()
          await hears(f, 'asker', ANSWER, 'answered.txt')
          await hears(f, 'last', ASKED, 'told.txt')
          await ends(f, service, { files: ['again.txt', 'answered.txt', 'told.txt'], works: 8 })
        },
      ),
    TURNS_LIMIT,
  )

  // Out of 待下发, the question can be answered anew. The answer that was given first used to be sent all the same.
  test(
    'it is taken out of 待下发 while it waits: it goes when a person sends it',
    () =>
      answered({ behindTheMaker: false }, async (f, { service, getsThrough }) => {
        const board = personOf(f.db, f.taskId)
        const card = await board.unsentFor('asker')
        await board.takeBack(card)
        await getsThrough()
        await isMerged(f, 'asker')
        await waitsForAPerson(f)
        await answer(f, service, 'second')
        await hears(f, 'second', ANSWER)
        await waitsForAPerson(f)
        expect(f.work.count()).toBe(5)

        await board.stage(card)
        expect((await board.sendStaged()).reruns).toMatchObject([{ targetNodeId: 'asker' }])
        await hears(f, 'asker', ANSWER, 'answered.txt')
        await ends(f, service, { files: ['again.txt', 'answered.txt'], works: 6 })
      }),
    TURNS_LIMIT,
  )
})
