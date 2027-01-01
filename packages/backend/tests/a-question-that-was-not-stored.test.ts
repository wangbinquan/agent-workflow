// An agent that asks a person something ends in one piece with its question. Its run used to be stored as done first, and the
// question afterwards. When the service stopped in between, or the question could not be stored, nothing told that the agent
// had asked. The next start took what it had written until then for its result, merged it, and let the nodes behind it go on
// with nothing. The task was done, and nobody had been asked.
//
// Found on 2026-12-31 with the review of `docs/audit-backlog.md`, item 33; it is item 42 there. The run now stays at work
// until the question is there. A service that finds it so knows that it was not through: on a standalone deployment the
// agent does its work again and asks again, on a hosted one the next service reads what it has said.
//
// The first version of that repair left the run to whoever stores the question. One read or write that failed on the way
// then left it at work for good: the next attempt waited for its folder without an end, and a group broke off as soon as its
// leader asked something. So the run stays with the one who has run the agent, and the cases below let a step on the way
// fail: its session, its run, its round, its end, or only the answer to one of these.
import { WORKGROUP_TURN_MEMBER_NODE_ID } from '@agent-workflow/shared'
import { describe, expect, spyOn, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import * as openRound from '@/modules/collaboration/application/clarify/openRound'
import * as gateCommands from '@/modules/collaboration/application/commandEntries'
import * as sessionLease from '@/modules/task-execution/application/runtimeSessionLease'
import { DrizzleNodeExecutionPersistence } from '@/modules/task-execution/infrastructure/nodeExecutionPersistence'
import { DrizzleNodeRunLifecyclePersistence } from '@/modules/task-execution/infrastructure/nodeRunLifecyclePersistence'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { setNodeClarifyDirective } from './helpers/clarifyDirectives'
import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import {
  dropAbortTrigger,
  installAbortTrigger,
  type AbortTriggerSpec,
} from './helpers/faultTrigger'
import { hostedDeployment } from './helpers/hostedRestartScene'
import { patchTaskFixture, readClarifyRoundFixtures, readTaskFixtures } from './helpers/model'
import { ASK, TURNS_LIMIT, type Step } from './helpers/questionTurns'
import {
  standaloneDeployment,
  withRestartScene,
  type RestartDeployment,
  type RestartDeploymentScene,
  type RestartScene,
  type RestartSceneSpec,
} from './helpers/restartScene'
import {
  allDone,
  cards,
  definition,
  edge,
  handsOut,
  loopOver,
  question,
  reports,
  workgroup,
  write,
} from './helpers/restartWorkflows'
import { adds, wrapperScenes, type Plan, type Scene } from './helpers/wrapperScenes'

/** It has written half of its work when it asks. */
const HALF: Step = { ...ASK, writeFiles: { 'half.txt': '1\n' } }
const NOTHING_GETS_IN: AbortTriggerSpec = {
  name: 'no_question_gets_in',
  table: 'clarify_rounds',
  error: 'the disk is full for a moment',
}

describeEachProvider('the question of an agent cannot be stored', (provider) => {
  const scene = wrapperScenes(provider)

  /** Where the agent is, what the one behind it reads, and what it gets to read. */
  const AROUND: [string, Pick<Plan, 'git' | 'loop'>, string, string][] = [
    ['at the top', {}, 'asker', 'doc=ready'],
    ['in a git wrapper', { git: { box: ['asker'] } }, 'box', 'doc=whole'],
    [
      'in a loop',
      { loop: { box: { nodes: ['asker'], max: 1, until: 'asker' } } },
      'asker',
      'doc=ready',
    ],
  ]
  test.each(AROUND)(
    'an agent %s: the node fails and says why, and when the task goes on it asks again',
    async (_, around, read, given) => {
      const f: Scene = await scene(
        {
          agents: { asker: { req: 'in' }, reader: { doc: read } },
          asks: ['asker'],
          ...around,
        },
        { asker: [HALF, ASK, adds('whole', 'ready')], reader: [adds('r', 'read')] },
        { unstarted: true },
      )
      await installAbortTrigger(provider, NOTHING_GETS_IN)
      try {
        await f.goOn()
        const [task] = await readTaskFixtures(provider.db, { id: f.taskId })
        for (const { errorMessage } of [await f.newest('asker'), task!])
          expect(errorMessage).toContain(
            'the question of this agent could not be stored: the disk is full for a moment',
          )
        await f.shows({ task: 'failed', turns: 'asker', files: '' })
      } finally {
        await dropAbortTrigger(provider, NOTHING_GETS_IN)
      }
      await f.goOn(true)
      // Nothing of the first attempt is in the task, and nobody behind it has begun.
      await f.shows({ task: 'awaiting_human', turns: 'asker asker', files: '' })
      await f.answer('continue')
      await f.goOn()
      await f.shows({ turns: 'asker asker asker reader', files: 'r whole', reader: [given] })
    },
    TURNS_LIMIT,
  )
})

interface Asking {
  readonly spec: RestartSceneSpec
  /** Which of the agents asks, and what comes before it. */
  readonly asker: number
  readonly before: (f: RestartScene, service: Service) => Promise<void>
}
type Service = Awaited<ReturnType<RestartScene['service']>>
/** An agent that may ask before it answers, and one behind it that reads the answer. */
const IN_A_WORKFLOW: Asking = {
  spec: {
    agents: { writer: {} },
    definition: (agent) =>
      definition({
        nodes: [
          { id: 'asker', kind: 'agent-single', ...agent('writer') },
          { id: 'gate', kind: 'clarify', title: 'Ask', clarifyMode: 'optional' },
          { id: 'reader', kind: 'agent-single', ...agent('writer') },
        ],
        edges: [
          edge('asker.__clarify__', 'gate.questions'),
          edge('gate.answers', 'asker.__clarify_response__'),
          edge('asker.summary', 'reader.summary'),
        ],
      }),
  },
  asker: 0,
  before: async () => {},
}
/** An agent whose question may go to the one before it. */
const ACROSS: Asking = {
  spec: {
    agents: { writer: {} },
    definition: (agent) =>
      definition({
        nodes: [
          { id: 'designer', kind: 'agent-single', ...agent('writer') },
          { id: 'asker', kind: 'agent-single', ...agent('writer') },
          { id: 'gate', kind: 'clarify-cross-agent', title: 'Ask' },
        ],
        edges: [
          edge('designer.summary', 'asker.summary'),
          edge('asker.__clarify__', 'gate.questions'),
          edge('gate.to_questioner', 'asker.__clarify_response__'),
          edge('gate.to_designer', 'designer.__external_feedback__'),
        ],
      }),
  },
  asker: 1,
  before: async (f) => {
    await f.work.started(0)
    f.work.finish(0, { summary: 'a design' })
  },
}
/** The same two in a loop, which goes round until the one that asks says STOP. */
const ACROSS_IN_A_LOOP: Asking = {
  spec: {
    agents: { writer: {} },
    definition: (agent, script) => {
      const { nodes, edges } = ACROSS.spec.definition(agent, script)
      return definition({
        nodes: [...nodes, loopOver('asker', ['designer', 'asker', 'gate'])],
        edges,
      })
    },
  },
  asker: 4,
  before: async (f, service) => {
    await f.work.started(0)
    f.work.finish(0, { summary: 'a design' })
    await f.work.started(1)
    f.work.ask(1, [question])
    expect(await f.settled()).toBe('awaiting_human')
    await service.answer((await f.runs('gate')).at(-1)!.id)
    service.carriesOn()
    await f.work.started(2)
    // It has been told to ask no more. A person lets it ask in the next round all the same.
    await setNodeClarifyDirective(f.db, f.taskId, 'asker', 'continue', 'u1')
    f.work.finish(2, { summary: 'once more' })
    await f.work.started(3)
    f.work.finish(3, { summary: 'a better design' })
  },
}
/** A leader that hands out one card, and a member that may ask the one person of the group. */
const IN_A_GROUP: Asking = {
  spec: workgroup('leader_worker', ['lead', 'coder'], [], { people: ['alice'] }),
  asker: 1,
  before: async (f) => {
    await f.work.started(0)
    f.work.finish(0, handsOut('coder notes'))
  },
}

const rounds = async (f: RestartScene) =>
  (await readClarifyRoundFixtures(f.db, { taskId: f.taskId })).map(
    ({ kind, status }) => `${kind} ${status}`,
  )
const cardIs = (f: RestartScene, status: string) =>
  eventually(
    () => cards(f),
    ([card]) => card === `notes: ${status}`,
    { what: `the card is ${status}`, timeoutMs: 20_000 },
  )

/** How far the service gets with the question before it is held; `held` ends with the service. */
type Until = (held: () => Promise<never>) => { mockRestore(): void }
const nothingIsStored: Until = (held) =>
  spyOn(openRound, 'createClarifyRound').mockImplementationOnce(held)
const itsRoundIsPrepared: Until = (held) => {
  const prepare = gateCommands.prepareClarifyGateOpen
  return spyOn(gateCommands, 'prepareClarifyGateOpen').mockImplementationOnce(async (...args) => {
    await prepare(...args)
    return held()
  })
}

describeEachProvider('the service is gone when it is about to store a question', (provider) => {
  /** The agent has written half of its work and has asked; the service is held before the question is there. */
  const hasAsked = <Deployed extends RestartDeploymentScene>(
    deployment: RestartDeployment<Deployed>,
    { spec, asker, before }: Asking,
    until: Until,
    then: (
      f: RestartScene<Deployed>,
      first: Awaited<ReturnType<Deployed['service']>>,
      isGone: () => void,
    ) => Promise<void>,
  ) =>
    withRestartScene(provider, deployment, spec, async (f) => {
      const reached = Promise.withResolvers<void>()
      const gone = Promise.withResolvers<never>()
      const storing = until(() => {
        reached.resolve()
        return gone.promise
      })
      try {
        const first = await f.service()
        await first.start()
        await before(f, first)
        await write(f, asker, { 'half.txt': '1\n' })
        f.work.ask(asker, [question])
        await reached.promise
        await then(f, first, () => gone.reject(new Error('the service is gone')))
      } finally {
        storing.mockRestore()
      }
    })

  type NextService = Awaited<ReturnType<RestartScene['service']>>
  /** The question is there after all: with the next service, and the number of agents that have begun until then. */
  type IsThere = (f: RestartScene, next: NextService, begun: number) => Promise<void>
  const standalone = (asking: Asking, until: Until, then: IsThere) =>
    hasAsked(standaloneDeployment, asking, until, async (f, _, isGone) => {
      const next = await f.service()
      await next.boots()
      isGone()
      await next.start()
      const again = asking.asker + 1
      await f.work.started(again)
      f.work.ask(again, [question])
      expect(await f.settled()).toBe('awaiting_human')
      await then(f, next, again + 1)
    })
  const hosted = (asking: Asking, until: Until, then: IsThere) =>
    hasAsked(hostedDeployment, asking, until, async (f, first, isGone) => {
      first.loseLease()
      isGone()
      const next = await f.service()
      expect(await next.recover()).toEqual([f.taskId])
      await next.resume()
      expect(await f.settled()).toBe('awaiting_human')
      await then(f, next, asking.asker + 1)
    })
  const AGAIN = 'on a standalone deployment the agent does its work again, and asks again'
  const READS = 'on a hosted one the next service reads what the agent has said'

  test.each([
    ['nothing of it is stored', AGAIN, nothingIsStored, standalone],
    ['nothing of it is stored', READS, nothingIsStored, hosted],
    ['its round is prepared', AGAIN, itsRoundIsPrepared, standalone],
    ['its round is prepared', READS, itsRoundIsPrepared, hosted],
  ] as const)(
    '%s: %s',
    (_, __, until, deployed) =>
      deployed(IN_A_WORKFLOW, until, async (f, next, begun) => {
        expect([f.work.count(), f.inTask('half.txt')]).toEqual([begun, null])
        await next.answer((await f.runs('gate')).at(-1)!.id)
        next.carriesOn()
        await write(f, begun, { 'whole.txt': '1\n' })
        f.work.finish(begun, { summary: 'all of it' })
        expect((await f.work.started(begun + 1)).prompt).toContain('all of it')
        f.work.finish(begun + 1, { summary: 'read' })
        expect(await f.settled()).toBe('done')
        expect([f.inTask('half.txt'), f.inTask('whole.txt')]).toEqual([null, '1\n'])
        for (const { startedAt, finishedAt } of await f.runs('asker'))
          expect(finishedAt!).toBeGreaterThanOrEqual(startedAt!)
      }),
    60_000,
  )

  test('the task is canceled in that moment: so is the run, and nobody is asked', async () => {
    const store = openRound.createClarifyRound
    const reached = Promise.withResolvers<void>()
    const goesOn = Promise.withResolvers<void>()
    const storing = spyOn(openRound, 'createClarifyRound').mockImplementationOnce(
      async (...args) => {
        reached.resolve()
        await goesOn.promise
        return store(...args)
      },
    )
    try {
      await withRestartScene(provider, standaloneDeployment, IN_A_WORKFLOW.spec, async (f) => {
        const service = await f.service()
        await service.start()
        await write(f, 0, { 'half.txt': '1\n' })
        f.work.ask(0, [question])
        await reached.promise
        await service.cancel(goesOn.resolve)
        expect([(await f.task()).status, f.inTask('half.txt')]).toEqual(['canceled', null])
        expect(await f.runs()).toMatchObject([{ nodeId: 'asker', status: 'canceled' }])
        expect(await readClarifyRoundFixtures(f.db, { taskId: f.taskId })).toEqual([])
      })
    } finally {
      storing.mockRestore()
    }
  }, 60_000)

  test.each([
    ['a member of a group', AGAIN, IN_A_GROUP, standalone, 'self'],
    ['a member of a group', READS, IN_A_GROUP, hosted, 'self'],
    ['an agent that asks the one before it', AGAIN, ACROSS, standalone, 'cross'],
    ['an agent that asks the one before it', READS, ACROSS, hosted, 'cross'],
  ] as const)(
    '%s: %s',
    (_, __, asking, deployed, kind) =>
      deployed(asking, nothingIsStored, async (f, _next, begun) => {
        if (asking === IN_A_GROUP) await cardIs(f, 'awaiting_human')
        expect([f.work.count(), await rounds(f)]).toEqual([begun, [`${kind} awaiting_human`]])
      }),
    60_000,
  )
})

describeEachProvider('what is stored of the questions of an agent', (provider) => {
  const isStored = (
    { spec, asker, before }: Asking,
    questions: readonly unknown[],
    then: (rounds: Awaited<ReturnType<typeof readClarifyRoundFixtures>>) => void,
  ) =>
    withRestartScene(provider, standaloneDeployment, spec, async (f) => {
      const service = await f.service()
      await service.start()
      await before(f, service)
      await f.work.started(asker)
      f.work.ask(asker, questions)
      expect(await f.settled()).toBe('awaiting_human')
      then(await readClarifyRoundFixtures(f.db, { taskId: f.taskId }))
    })

  test.each([
    ['an agent', IN_A_WORKFLOW],
    ['a member of a group', IN_A_GROUP],
  ])(
    '%s asks seven questions: the person gets five, and is told that there were more',
    (_, asking) =>
      isStored(
        asking,
        Array.from({ length: 7 }, (_question, n) => ({ ...question, id: `q${n}`, title: `${n}?` })),
        ([round]) => {
          expect(JSON.parse(round!.questionsJson!)).toHaveLength(5)
          expect(JSON.parse(round!.truncationWarningsJson!)).toEqual([
            {
              code: 'clarify-questions-too-many',
              detail: 'got 7 questions, truncated to 5',
            },
          ])
        },
      ),
    60_000,
  )

  test(
    'an agent asks the one before it in both rounds of a loop: each question belongs to its round',
    () =>
      isStored(ACROSS_IN_A_LOOP, [question], (rounds) =>
        expect(rounds.map(({ kind, loopIter }) => `${kind} ${loopIter}`).sort()).toEqual([
          'cross 0',
          'cross 1',
        ]),
      ),
    60_000,
  )
})

/** What goes wrong once while the question is stored. It is set up when the agent is about to ask. */
type Fault = (f: RestartScene) => { mockRestore(): void }
const wasReset = () => new Error('the connection was reset')
const runs = DrizzleNodeExecutionPersistence.prototype
/** Taken before any stand-in: one that a case at its time limit has left behind would call itself for ever. */
const { patch } = runs
/** Does something once, as soon as it is written down how the agent has ended; its question comes next. */
const whenItHasEnded = (act: () => unknown) => {
  const writes = spyOn(runs, 'patch').mockImplementation(async function (
    this: DrizzleNodeExecutionPersistence,
    input,
  ) {
    const written = await patch.call(this, input)
    if (input.values.config !== undefined) {
      writes.mockImplementation(patch)
      await act()
    }
    return written
  })
  return writes
}
const itsSessionIsNotWritten: Fault = () => {
  const writes = spyOn(runs, 'patch').mockImplementation(async function (
    this: DrizzleNodeExecutionPersistence,
    input,
  ) {
    if (input.values.runtime?.opencodeSessionId === undefined) return patch.call(this, input)
    writes.mockImplementation(patch)
    throw wasReset()
  })
  return writes
}
const itsSessionIsNotLetGo: Fault = () =>
  spyOn(sessionLease, 'releaseRuntimeSessionLease').mockImplementationOnce(async () => {
    throw wasReset()
  })
const itsRunIsNotRead: Fault = () => {
  const reads = spyOn(runs, 'read')
  const writes = whenItHasEnded(() =>
    reads.mockImplementationOnce(async () => {
      throw wasReset()
    }),
  )
  return {
    mockRestore() {
      writes.mockRestore()
      reads.mockRestore()
    },
  }
}
const itsRoundIsNotWritten: Fault = () =>
  spyOn(openRound, 'createClarifyRound').mockImplementationOnce(async () => {
    throw wasReset()
  })
const norIsItsEnd: Fault = () => {
  const ends = spyOn(DrizzleNodeRunLifecyclePersistence.prototype, 'set')
  const stored = spyOn(openRound, 'createClarifyRound').mockImplementationOnce(async () => {
    ends.mockImplementationOnce(async () => {
      throw wasReset()
    })
    throw wasReset()
  })
  return {
    mockRestore() {
      stored.mockRestore()
      ends.mockRestore()
    },
  }
}
/** Does something once, right after the round is stored. */
const whenItsRoundIsThere = (act: () => unknown) => {
  const store = openRound.createClarifyRound
  return spyOn(openRound, 'createClarifyRound').mockImplementationOnce(async (...args) => {
    const stored = await store(...args)
    await act()
    return stored
  })
}
const onlyTheAnswerIsLost: Fault = () =>
  whenItsRoundIsThere(() => {
    throw wasReset()
  })
/** The one person of the group leaves it. */
const nobodyIsLeft = (f: RestartScene) => async () => {
  const group = JSON.parse((await f.task()).workgroupConfigJson!)
  const members = group.members.filter(
    (member: { memberType: string }) => member.memberType !== 'human',
  )
  await patchTaskFixture(
    f.db,
    { id: f.taskId },
    { workgroupConfigJson: JSON.stringify({ ...group, members }) },
  )
}

describeEachProvider(
  'one thing goes wrong while a question is stored, and the service stays',
  (provider) => {
    type Then = (f: RestartScene, service: Service) => Promise<void>
    const asksOn =
      <Deployed extends RestartDeploymentScene>(deployment: RestartDeployment<Deployed>) =>
      ({ spec, asker, before }: Asking, fault: Fault, then: Then) =>
        withRestartScene(provider, deployment, { ...spec, defaultNodeRetries: 1 }, async (f) => {
          const service = await f.service()
          await service.start()
          await before(f, service)
          await write(f, asker, { 'half.txt': '1\n' })
          const broken = fault(f)
          try {
            f.work.ask(asker, [question])
            await then(f, service)
          } finally {
            broken.mockRestore()
          }
        })
    /** A person answers the question that waits; the next agent, which has this number, is told. */
    const isTold = async (f: RestartScene, service: Service, index: number) => {
      const waiting = (await readClarifyRoundFixtures(f.db, { taskId: f.taskId })).find(
        ({ status }) => status === 'awaiting_human',
      )!
      await service.answer(waiting.intermediaryNodeRunId)
      service.carriesOn()
      expect((await f.work.started(index)).prompt).toContain('Postgres')
    }
    /** The pages are told how the runs of the asker have ended, a moment after that is written down. */
    const pagesAreTold = (service: Service, ends: string[]) =>
      eventually(
        async () =>
          service.told('asker').filter((status) => !['pending', 'running'].includes(status)),
        (told) => Bun.deepEquals(told, ends),
        { what: `the pages are told ${ends.join(', ')}` },
      )
    const WHY = 'the question of this agent could not be stored: the connection was reset'

    describe.each([
      ['a standalone deployment', asksOn(standaloneDeployment)],
      ['a hosted one', asksOn(hostedDeployment)],
    ])('on %s', (_, asks) => {
      test.each([
        ['its session is not written', itsSessionIsNotWritten, WHY],
        ['its run is not read', itsRunIsNotRead, WHY],
        ['its round is not written', itsRoundIsNotWritten, WHY],
        ['neither its round nor its end is written', norIsItsEnd, 'runtime-spawn-failed'],
      ])(
        'an agent asks, and %s: this attempt fails, and the next one asks',
        (_, fault, why) =>
          asks(IN_A_WORKFLOW, fault, async (f, service) => {
            await f.work.started(1)
            f.work.ask(1, [question])
            expect(await f.settled()).toBe('awaiting_human')
            expect((await f.runs('asker')).map((run) => [run.status, run.errorMessage])).toEqual([
              ['failed', why],
              ['done', null],
            ])
            expect(await rounds(f)).toEqual(['self awaiting_human'])
            await pagesAreTold(service, ['failed', 'done'])
            await isTold(f, service, 2)
            f.work.finish(2, { summary: 'all of it' })
            expect((await f.work.started(3)).prompt).toContain('all of it')
            f.work.finish(3, { summary: 'read' })
            expect(await f.settled()).toBe('done')
            expect(f.inTask('half.txt')).toBeNull()
          }),
        60_000,
      )

      test.each([
        ['a person', 'only the answer to storing that is lost', IN_A_WORKFLOW, onlyTheAnswerIsLost],
        [
          'the one before it',
          'only the answer to storing that is lost',
          ACROSS,
          onlyTheAnswerIsLost,
        ],
        ['a person', 'its session is not let go before', IN_A_WORKFLOW, itsSessionIsNotLetGo],
      ])(
        'an agent asks %s, and %s: the task waits, and the question is there once',
        (_, __, asking, fault) =>
          asks(asking, fault, async (f, service) => {
            const begun = asking.asker + 1
            expect(await f.settled()).toBe('awaiting_human')
            const kind = asking === ACROSS ? 'cross' : 'self'
            expect([f.work.count(), await rounds(f)]).toEqual([begun, [`${kind} awaiting_human`]])
            const asked = await f.runs('asker')
            expect(asked.map((run) => [run.status, run.errorMessage])).toEqual([['done', null]])
            await pagesAreTold(service, ['done'])
            // The call of the agent is over as well, and not only its run.
            const { observationCalls } = tablesOf(f.db)
            expect(
              await f.db
                .select({ status: observationCalls.status })
                .from(observationCalls)
                .where(eq(observationCalls.nodeRunId, asked[0]!.id)),
            ).toEqual([{ status: 'done' }])
            await isTold(f, service, begun)
          }),
        60_000,
      )

      test.each([
        ['its run is not read', itsRunIsNotRead],
        ['its round is not written', itsRoundIsNotWritten],
        ['neither its round nor its end is written', norIsItsEnd],
      ])(
        'a member of a group asks, and %s: its card fails, and the leader can still ask a person and end the work',
        (_, fault) =>
          asks(IN_A_GROUP, fault, async (f, service) => {
            await f.work.started(2)
            expect([await cards(f), await rounds(f)]).toEqual([['notes: failed'], []])
            f.work.ask(2, [question])
            expect(await f.settled()).toBe('awaiting_human')
            await isTold(f, service, 3)
            f.work.finish(3, allDone)
            expect(await f.settled()).toBe('done')
          }),
        60_000,
      )

      test(
        'a member of a group asks, and only the answer to storing that is lost: its card waits',
        () =>
          asks(IN_A_GROUP, onlyTheAnswerIsLost, async (f, service) => {
            expect(await f.settled()).toBe('awaiting_human')
            await cardIs(f, 'awaiting_human')
            expect([f.work.count(), await rounds(f)]).toEqual([2, ['self awaiting_human']])
            await isTold(f, service, 2)
            f.work.finish(2, reports('written'))
            await f.work.started(3)
            f.work.finish(3, allDone)
            expect(await f.settled()).toBe('done')
          }),
        60_000,
      )
    })

    test.each<[string, Fault, string[]]>([
      ['before its question is stored', (f) => whenItHasEnded(nobodyIsLeft(f)), []],
      ['once it is stored', (f) => whenItsRoundIsThere(nobodyIsLeft(f)), ['self canceled']],
    ])(
      'the one person leaves the group when a member has asked, %s: the member hears that nobody answers',
      (_, fault, left) =>
        asksOn(standaloneDeployment)(IN_A_GROUP, fault, async (f) => {
          expect((await f.work.started(2)).prompt).toContain('Ask-back is OFF')
          const [asked] = await f.runs(WORKGROUP_TURN_MEMBER_NODE_ID)
          expect(asked).toMatchObject({ status: 'failed', failureCode: 'clarify-forbidden' })
          expect(asked!.errorMessage).toContain('dropped 1 question(s)')
          expect(await rounds(f)).toEqual(left)
          f.work.finish(2, reports('written'))
          await f.work.started(3)
          f.work.finish(3, allDone)
          // Where the question was stored, the task has waited since. The group has gone on without an answer either way.
          await eventually(
            async () => (await f.task()).status,
            (status) => status === 'done',
            { what: 'the group ends its work', timeoutMs: 20_000 },
          )
        }),
      60_000,
    )
  },
)
