// The merge of one node breaks off, because git finds the folder locked, say, while others of the task are at work. What was
// done in the folder is not known then, so it stays locked until the whole drive has stopped (RFC-328).
//
// Found on 2026-12-30 with the gate of RFC-751, and older than that: everything that needed the folder after that waited for
// it in that same drive, whether to bring in its change or to get a copy to work in. So the drive never stopped, and the
// task stayed 运行中 until somebody canceled it. Now it is told at once. The task fails with the reason of the one that broke
// off, what the others have done is kept, and it is merged when the task goes on.
import { describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

import { finishedHostTurn } from '@/modules/task-execution/engine/node/agent-single/finishedHostTurn'
import {
  atWork,
  breaksOff,
  breaksOffByHand,
  LOCKED,
  one,
  unmergedAt,
  untilItBrokeOff,
} from './helpers/brokenMerge'
import { describeEachProvider } from './helpers/eachProvider'
import { goesOnByHand, hostedDeployment } from './helpers/hostedRestartScene'
import { ACTED, edge, say, SOONER, TURNS_LIMIT, type Step } from './helpers/questionTurns'
import { standaloneDeployment, withRestartScene, type RestartScene } from './helpers/restartScene'
import {
  allDone,
  definition,
  fanOut,
  handsOut,
  reports,
  runIs,
  workgroup,
  workOf,
  write,
} from './helpers/restartWorkflows'
import {
  adds,
  CALLS_ANOTHER,
  jam,
  LISTS,
  LOOKS,
  tellsTheCaller,
  theOtherWorkflow,
  wrapperScenes,
  type Plan,
} from './helpers/wrapperScenes'

/** The change of a run that has ended is still to be merged. */
const KEPT = { status: 'done', mergeState: 'pending-merge' }

describeEachProvider('beside a merge that broke off', (provider) => {
  describe('in a workflow', () => {
    const scene = wrapperScenes(provider)
    /** A script that ends once the merge has broken off; `file`: what it writes. */
    const script = (id: string, file?: string) => ({
      id,
      kind: 'script',
      language: 'bash',
      readonly: file === undefined,
      script: `until [ -e ../../../st/${ACTED} ]; do sleep 0.05; done; echo ${file === undefined ? 'go' : `1 > ${file}.txt`}`,
    })
    const BESIDE: Readonly<Record<string, { plan: Plan; turns: number }>> = {
      'an agent': { plan: { agents: { one: { req: 'in' }, two: { req: 'in' } } }, turns: 2 },
      'a script': {
        plan: {
          agents: { one: { req: 'in' } },
          more: () => ({
            nodes: [script('two', 'y')],
            edges: [edge('s1', ['in1', 'req'], ['two', 'req'])],
          }),
        },
        turns: 1,
      },
    }
    test.each(Object.keys(BESIDE))(
      '%s at work ends, and what it has changed is there once the task goes on',
      async (kind) => {
        const { plan, turns } = BESIDE[kind]!
        const f = await scene(plan, { one, two: [atWork('y')] }, { unstarted: true })
        await breaksOff(f, turns)
        await f.shows({ task: 'failed', files: '' })
        expect(await f.task()).toMatchObject(unmergedAt('one'))
        expect(await f.newest('two')).toMatchObject(KEPT)
        await f.goOn()
        await f.shows({ task: 'failed', files: 'y' })
        // That merge is not tried again. The task says so, and which node is to be retried.
        expect(await f.task()).toMatchObject({
          failedNodeId: 'one',
          errorSummary: 'merge failed: one — before the task went on',
        })
        await f.retry('one', 'alone')
        await f.shows({ files: 'x y' })
        // Nobody works twice but the one that broke off.
        expect(f.turns()).toHaveLength(turns + 1)
        expect(await f.all('two')).toHaveLength(1)
      },
      TURNS_LIMIT,
    )

    const LATE: Readonly<Record<string, { plan: Plan; row: string; left: object; files: string }>> =
      {
        'an agent': {
          plan: { agents: { one: { req: 'in' }, late: { word: 'check.out' } } },
          row: 'late',
          left: { status: 'pending' },
          files: 'x y',
        },
        'a git wrapper': {
          plan: {
            agents: { one: { req: 'in' }, late: { word: 'check.out' } },
            git: { box: ['late'] },
          },
          row: 'box',
          left: { status: 'interrupted', errorMessage: LOCKED },
          files: 'x y',
        },
        'a call of another workflow': {
          plan: { agents: { one: { req: 'in' } } },
          row: 'call',
          left: { status: 'failed' },
          files: 'w x',
        },
      }
    test.each(Object.keys(LATE))(
      '%s that comes up only then is left for later',
      async (kind) => {
        const { plan, row, left, files } = LATE[kind]!
        const calls = row === 'call'
        const uninstall = tellsTheCaller(provider)
        try {
          const f = await scene(
            {
              ...plan,
              more: () => ({
                nodes: [
                  script('check'),
                  ...(calls ? [{ id: 'call', kind: 'call-workflow', workflowName: 'called' }] : []),
                ],
                edges: [
                  edge('s1', ['in1', 'req'], ['check', 'req']),
                  ...(calls ? [edge('s2', ['check', 'out'], ['call', 'req'])] : []),
                ],
              }),
            },
            { one, late: [adds('y')], worker: [adds('w')] },
            { unstarted: true, columns: theOtherWorkflow(provider.db) },
          )
          await breaksOff(f, 1)
          await f.shows({ task: 'failed', turns: 'one', files: '' })
          // The first reason is the one that counts, not that this node could not begin.
          expect(await f.task()).toMatchObject({ failedNodeId: 'one', errorSummary: LOCKED })
          expect(await f.newest(row)).toMatchObject(left)
          await f.retry('one', 'alone')
          await f.shows({ files })
          expect(f.turns()).toHaveLength(3)
        } finally {
          uninstall()
        }
      },
      TURNS_LIMIT,
    )

    test(
      'in a git wrapper: the wrapper fails, and does its work once the node is retried',
      async () => {
        const f = await scene(
          {
            agents: { one: { req: 'in' }, two: { req: 'in' }, last: { diff: 'box' } },
            git: { box: ['one', 'two'] },
          },
          { one, two: [atWork('y'), adds('y')], last: [LOOKS] },
          { unstarted: true },
        )
        await breaksOff(f, 2, {
          folder: async () => (await f.newest('box')).isoWorktreePath!,
        })
        await f.shows({ task: 'failed', ran: 'one two', files: '' })
        expect(await f.newest('two')).toMatchObject(KEPT)
        await f.retry('one', 'alone')
        await f.shows({ files: 'x y', last: ['diff=x y'] })
      },
      TURNS_LIMIT,
    )

    /** What the part that takes this item does: it is told the item on a line of its own. */
    const partOf = (name: string, step: Step): Step => ({ ...step, whenPromptHas: `\n${name}\n` })
    const parts = (outside: boolean): Plan => ({
      agents: {
        ...(outside ? { one: { req: 'in' } as const } : {}),
        lister: { req: 'in' },
        part: { item: 'fan.item' },
        last: { list: 'fan' },
      },
      fanOut: { fan: { nodes: ['part'], over: 'lister' } },
    })
    const FOUR = ['p1', 'p2', 'p3', 'p4']
    /** No more than four agents of a task are at work at a time, and which of the parts begin is not said. */
    const SIX = [...FOUR, 'p5', 'p6']

    test(
      'a fan-out ends without its parts, and goes on with what they have done',
      async () => {
        const f = await scene(
          parts(true),
          {
            one,
            lister: [say(SIX.join('\n'))],
            part: SIX.map((name) => partOf(name, atWork(name))),
            last: [LOOKS],
          },
          { unstarted: true, agents: { lister: LISTS } },
        )
        await breaksOff(f, 5)
        await f.shows({ task: 'failed', ran: 'lister one part part part', files: '' })
        expect(await f.task()).toMatchObject({ failedNodeId: 'one', errorSummary: LOCKED })
        expect(await f.newest('fan')).toMatchObject({ status: 'interrupted', errorMessage: LOCKED })
        await f.retry('one', 'alone')
        await f.shows({ files: `${SIX.join(' ')} x` })
        // None of its parts works twice, and it is still the same run.
        expect(f.turns().filter((node) => node === 'part')).toHaveLength(SIX.length)
        expect(await f.all('fan')).toHaveLength(1)
      },
      TURNS_LIMIT,
    )

    test(
      'and when the first of the merges that are left breaks off as well, the others stay open once more',
      async () => {
        const f = await scene(
          parts(true),
          {
            one,
            lister: [say(FOUR.join('\n'))],
            part: FOUR.map((name) => partOf(name, atWork(name))),
            last: [LOOKS],
          },
          { unstarted: true, agents: { lister: LISTS } },
        )
        await breaksOff(f, 5)
        // The folder is locked again when the task goes on.
        const release = await jam(f.worktree)
        await f.goOn()
        release()
        await f.shows({ task: 'failed', files: '' })
        const ended = (await f.all('part')).filter((run) => run.status === 'done')
        expect(ended.length).toBeGreaterThanOrEqual(3)
        for (const run of ended) expect(run).toMatchObject(KEPT)
        await f.retry('one', 'alone')
        await f.shows({ files: `${FOUR.join(' ')} x` })
      },
      TURNS_LIMIT,
    )

    test.each(['resumed', 'retried'])(
      'a fan-out one of whose parts broke off fails, and does its work once it is %s',
      async (how) => {
        const f = await scene(
          parts(false),
          {
            lister: [say(FOUR.join('\n'))],
            part: FOUR.flatMap((name, index) => [
              partOf(name, index === 0 ? { ...adds(name), waitFile: SOONER } : atWork(name)),
              partOf(name, adds(name)),
            ]),
            last: [LOOKS],
          },
          { unstarted: true, agents: { lister: LISTS } },
        )
        await breaksOff(f, 5)
        await f.shows({ task: 'failed', ran: 'lister part part part part', files: '' })
        expect(await f.task()).toMatchObject({ failedNodeId: 'fan', errorMessage: LOCKED })
        expect(await f.newest('fan')).toMatchObject({ status: 'failed' })
        await (how === 'resumed' ? f.goOn() : f.retry('fan', 'alone'))
        await f.shows({ files: FOUR.join(' ') })
      },
      TURNS_LIMIT,
    )

    test(
      'a task that a node has called ends, and is not called again',
      async () => {
        const uninstall = tellsTheCaller(provider)
        try {
          const f = await scene(
            {
              agents: { one: { req: 'in' }, coder: { req: 'in' } },
              git: { box: ['coder'] },
              more: CALLS_ANOTHER,
            },
            { one, coder: [adds('a')], worker: [atWork('w')] },
            { unstarted: true, columns: theOtherWorkflow(provider.db) },
          )
          await breaksOff(f, 3)
          await f.shows({ task: 'failed', ran: 'coder one worker', files: 'a' })
          expect(await f.newest('call')).toMatchObject(KEPT)
          await f.retry('one', 'alone')
          await f.shows({ ran: 'coder one one worker', files: 'a w x' })
        } finally {
          uninstall()
        }
      },
      TURNS_LIMIT,
    )
  })

  // The tasks of these cases are held by hand: each agent ends when the case says so.
  describe('held by hand', () => {
    /** Each run of the agents: how it ended, and what has become of its change. */
    const ends = async (f: RestartScene) =>
      (await f.runs())
        .filter((run) => run.mergeState !== null)
        .map((run) => `${run.status} ${run.mergeState}`)
        .sort()

    test(
      'the one that puts the parts of a fan-out together ends, and is not asked again',
      () =>
        withRestartScene(provider, standaloneDeployment, fanOut(['one']), async (f) => {
          const service = await f.service()
          await service.start()
          await f.work.started(2)
          const one = await workOf(f, 'one')
          for (const part of [0, 1, 2].filter((index) => index !== one)) {
            await write(f, part, { [`part${part}.txt`]: '1\n' })
            f.work.finish(part, { summary: 'part' })
          }
          await f.work.started(3)
          await write(f, 3, { 'sum.txt': '1\n' })
          await write(f, one, { 'one.txt': '1\n' })
          await breaksOffByHand(f, one, { summary: 'one' })
          f.work.finish(3, { report: 'sum' })
          expect(await f.settled()).toBe('failed')
          expect(await f.task()).toMatchObject({ failedNodeId: 'one', errorSummary: LOCKED })
          expect((await f.runs('fan')).at(-1)).toMatchObject({
            status: 'interrupted',
            errorMessage: LOCKED,
          })
          expect(f.inTask('sum.txt')).toBeNull()

          await service.resumeByHand()
          await runIs(f, 'fan', 'done')
          expect(f.inTask('sum.txt')).toBe('1\n')
          expect(f.work.count()).toBe(4)
        }),
      TURNS_LIMIT,
    )

    test(
      'a script says why its change was not merged, as an agent does',
      () =>
        withRestartScene(
          provider,
          standaloneDeployment,
          {
            agents: {},
            definition: (_agent, held) =>
              definition({
                nodes: [
                  { id: 'one', kind: 'script', language: 'bash', script: held, readonly: false },
                ],
                edges: [],
              }),
          },
          async (f) => {
            await (await f.service()).start()
            await write(f, 0, { 'one.txt': '1\n' })
            await breaksOffByHand(f, 0, {})
            expect(await f.settled()).toBe('failed')
            expect(await f.task()).toMatchObject(unmergedAt('one'))
          },
        ),
      TURNS_LIMIT,
    )

    // Until 2026-12-31 this was called a stalled scheduler: which node, and why, was to be found in the log only.
    test(
      'a node has ended, and it is the next service whose merge of its change breaks off: the task says so, and why',
      () =>
        withRestartScene(
          provider,
          hostedDeployment,
          {
            agents: { writer: {} },
            definition: (agent) =>
              definition({
                nodes: [{ id: 'one', kind: 'agent-single', ...agent('writer') }],
                edges: [],
              }),
          },
          async (f) => {
            const first = await f.service()
            await first.start()
            await write(f, 0, { 'one.txt': '1\n' })
            const held = f.deployed.holdCommand(/^snapshot/)
            f.work.finish(0, { summary: 'one' })
            await held.reached
            first.loseLease()

            const release = await jam(join(f.root, 'worktrees', f.taskId))
            const next = await f.service()
            await goesOnByHand(next)
            await untilItBrokeOff(f.db)
            release()
            held.release()
            expect(await f.settled()).toBe('failed')
            expect(await f.task()).toMatchObject(unmergedAt('one'))
            await next.repeat((await f.runs('one')).at(-1)!.id)
            await f.work.started(1)
            await write(f, 1, { 'one.txt': '1\n' })
            f.work.finish(1, { summary: 'one' })
            expect(await f.settled()).toBe('done')
            expect(f.inTask('one.txt')).toBe('1\n')
          },
        ),
      TURNS_LIMIT,
    )

    // The second waits for the folder, and the third gets none for its merge either: they are told that something broke off
    // before them. The one that did comes first, for only it says why.
    test(
      'so does a wrapper, before what the others in it had to wait for, and it starts over once',
      () =>
        withRestartScene(
          provider,
          hostedDeployment,
          {
            agents: { writer: {} },
            definition: (agent) =>
              definition({
                nodes: [
                  ...['one', 'two', 'three'].map((id) => ({
                    id,
                    kind: 'agent-single',
                    ...agent('writer'),
                  })),
                  { id: 'box', kind: 'wrapper-git', nodeIds: ['one', 'two', 'three'] },
                ],
                edges: [],
              }),
          },
          async (f) => {
            const first = await f.service()
            await first.start()
            await f.work.started(2)
            const held: ReturnType<typeof f.deployed.holdCommand>[] = []
            const ends = async (node: string) => {
              const work = await workOf(f, node)
              await write(f, work, { [`${node}.txt`]: '1\n' })
              f.work.finish(work, { summary: node })
            }
            for (const node of ['one', 'two']) {
              const command = f.deployed.holdCommand(/^snapshot/)
              held.push(command)
              await ends(node)
              await command.reached
            }
            first.loseLease()

            const release = await jam(join(f.root, 'iso', f.taskId, (await f.runs('box'))[0]!.id))
            const next = await f.service()
            // The third is still at work, so the service goes on by itself.
            expect(await next.recover()).toEqual([f.taskId])
            const goesOn = next.resume()
            await untilItBrokeOff(f.db)
            release()
            for (const command of held) command.release()
            await ends('three')
            await goesOn
            expect(await f.settled()).toBe('failed')
            expect(await f.task()).toMatchObject({
              failedNodeId: 'box',
              errorSummary: expect.stringMatching(/^merge-back-failed: .*index\.lock/s),
            })

            await next.resumeByHand()
            await f.work.started(5)
            for (const work of [3, 4, 5]) {
              await write(f, work, { [`${work}.txt`]: '1\n' })
              f.work.finish(work, { summary: 'again' })
            }
            expect(await f.settled()).toBe('done')
            expect([3, 4, 5].map((work) => f.inTask(`${work}.txt`))).toEqual(Array(3).fill('1\n'))
            expect(f.work.count()).toBe(6)
          },
        ),
      TURNS_LIMIT,
    )

    // Nobody can have a group go on that has failed. But it must not look as if it had come to a good end, with everybody
    // having tried in vain.
    const DONE = {
      wg_task_results: JSON.stringify([{ task: 1, status: 'done', summary: 'written' }]),
    }
    test(
      'a group without a leader fails, with the reason of the one that broke off',
      () =>
        withRestartScene(
          provider,
          standaloneDeployment,
          workgroup('free_collab', ['coder', 'tester'], ['one', 'two']),
          async (f) => {
            await (await f.service()).start()
            await f.work.started(1)
            for (const work of [0, 1]) await write(f, work, { [`${work}.txt`]: '1\n' })
            await breaksOffByHand(f, 0, DONE)
            f.work.finish(1, DONE)
            expect(await f.settled()).toBe('failed')
            expect(await f.task()).toMatchObject({ errorMessage: LOCKED })
            expect(await ends(f)).toEqual(['done pending-merge', 'done pending-merge'])
          },
        ),
      TURNS_LIMIT,
    )

    test(
      'a group with a leader fails, with the reason of the one that broke off',
      () =>
        withRestartScene(
          provider,
          standaloneDeployment,
          workgroup('leader_worker', ['lead', 'coder', 'tester']),
          async (f) => {
            await (await f.service()).start()
            await f.work.started(0)
            f.work.finish(0, handsOut('coder one', 'tester two'))
            await f.work.started(2)
            for (const work of [1, 2]) await write(f, work, { [`${work}.txt`]: '1\n' })
            await breaksOffByHand(f, 1, reports('written'))
            f.work.finish(2, reports('written'))
            expect(await f.settled()).toBe('failed')
            expect(await f.task()).toMatchObject({ errorMessage: LOCKED })
            expect(await ends(f)).toEqual([
              'done merged',
              'done pending-merge',
              'done pending-merge',
            ])
          },
        ),
      TURNS_LIMIT,
    )

    // Nothing is held up by this one, so there is nobody but itself to say that the change is missing.
    const talking = { switches: { shareOutputs: true, directMessages: true, blackboard: true } }
    const TO_THE_TESTER = {
      wg_messages: JSON.stringify([{ to: 'tester', body: 'look at the tests' }]),
    }
    test.each(['free_collab', 'leader_worker'] as const)(
      'a group fails as well when it was the last at work, with a turn that only answers a message (%s)',
      (mode) =>
        withRestartScene(
          provider,
          standaloneDeployment,
          workgroup(
            mode,
            [mode === 'free_collab' ? 'coder' : 'lead', 'tester'],
            mode === 'free_collab' ? ['one'] : [],
            talking,
          ),
          async (f) => {
            await (await f.service()).start()
            await f.work.started(0)
            f.work.finish(0, {
              ...(mode === 'free_collab' ? DONE : handsOut()),
              ...TO_THE_TESTER,
            })
            expect((await f.work.started(1)).prompt).toContain('## Message turn')
            await write(f, 1, { 'tests.txt': '1\n' })
            await breaksOffByHand(f, 1, { wg_messages: '[]' })
            expect(await f.settled()).toBe('failed')
            expect(await f.task()).toMatchObject({ errorMessage: LOCKED })
            expect((await ends(f)).at(-1)).toBe('done pending-merge')
          },
        ),
      TURNS_LIMIT,
    )

    // The turn has ended, and the service is gone before it has taken the files. The next one takes and merges them.
    test(
      'and when it is the next service whose merge of such a turn breaks off',
      () =>
        withRestartScene(
          provider,
          hostedDeployment,
          workgroup('free_collab', ['coder', 'tester'], ['one'], talking),
          async (f) => {
            const first = await f.service()
            await first.start()
            await f.work.started(0)
            f.work.finish(0, { ...DONE, ...TO_THE_TESTER })
            expect((await f.work.started(1)).prompt).toContain('## Message turn')
            await write(f, 1, { 'tests.txt': '1\n' })
            const held = f.deployed.holdCommand(/^snapshot/)
            f.work.finish(1, { wg_messages: '[]' })
            await held.reached
            first.loseLease()

            const release = await jam(join(f.root, 'worktrees', f.taskId))
            await goesOnByHand(await f.service())
            await untilItBrokeOff(f.db)
            release()
            held.release()
            expect(await f.settled()).toBe('failed')
            expect(await f.task()).toMatchObject({ errorMessage: LOCKED })
            expect(f.work.count()).toBe(2)
          },
        ),
      TURNS_LIMIT,
    )

    // The group ends for a merge that broke off, and for nothing else that goes wrong with one of its turns.
    test(
      'a group goes on when the files of a member cannot be read: the leader hears it',
      () =>
        withRestartScene(
          provider,
          standaloneDeployment,
          workgroup('leader_worker', ['lead', 'coder']),
          async (f) => {
            await (await f.service()).start()
            await f.work.started(0)
            f.work.finish(0, handsOut('coder notes'))
            rmSync(join((await f.work.started(1)).directory, '.git'))
            f.work.finish(1, reports('written'))
            const { prompt } = await f.work.started(2)
            expect(prompt).toMatch(/assignment 'notes' failed: .*not a git repository/)
            f.work.finish(2, allDone)
            expect(await f.settled()).toBe('done')
          },
        ),
      TURNS_LIMIT,
    )

    test(
      'nor when it is the next service that cannot read them',
      () =>
        withRestartScene(
          provider,
          hostedDeployment,
          workgroup('leader_worker', ['lead', 'coder']),
          async (f) => {
            const first = await f.service()
            await first.start()
            await f.work.started(0)
            f.work.finish(0, handsOut('coder notes'))
            const { directory } = await f.work.started(1)
            const held = f.deployed.holdCommand(/^snapshot/)
            f.work.finish(1, reports('written'))
            await held.reached
            first.loseLease()

            rmSync(join(directory, '.git'))
            await goesOnByHand(await f.service())
            const { prompt } = await f.work.started(2)
            held.release()
            expect(prompt).toMatch(/assignment 'notes' failed: .*not a git repository/)
            f.work.finish(2, allDone)
            expect(await f.settled()).toBe('done')
          },
        ),
      TURNS_LIMIT,
    )
  })
})

// A turn of a group that has ended before the service stopped is merged by the next one, before the group goes on.
test.each([
  ['the service stops once more', undefined, { status: 'canceled', outputs: {} }],
  [
    'the merge broke off, or something else before it',
    { reason: 'locked', brokeOff: true },
    { status: 'failed', outputs: {}, errorMessage: 'locked', brokeOff: true },
  ],
  [
    'it did not get so far',
    { reason: 'no such folder', brokeOff: false },
    { status: 'failed', outputs: {}, errorMessage: 'no such folder' },
  ],
])('a turn whose change is still to be merged, because %s', async (_why, unmerged, result) => {
  const ledger = {
    read: async () => ({ mergeState: 'pending-merge' }),
    listOutputs: async () => [],
  }
  expect(
    await finishedHostTurn({ ledger } as unknown as Parameters<typeof finishedHostTurn>[0], {
      nodeRunId: 'run',
      unmerged,
    }),
  ).toEqual(result as Awaited<ReturnType<typeof finishedHostTurn>>)
})
