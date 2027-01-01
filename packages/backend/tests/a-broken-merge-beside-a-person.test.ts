// The merge of one node breaks off while the task waits for a person beside it, or while that person answers or decides.
// What was done in the folder is not known then, so nothing takes the task on until a person has allowed it to be repeated:
// an answer or a decision does not, having the task go on or retrying a node does (RFC-328, D11).
//
// Found on 2026-12-30 with the gate of RFC-751, and older than that: the task was left as it stood at that moment, without a
// word of what had happened. One that waited for an answer took none, and what waits is not offered to go on. One that a
// person had just answered, or whose document they had approved, stayed 待运行 for ever when somebody else had still been at
// work. In both cases 取消 was all that was left. RFC-328 had said from the start that such a task fails, and with the reason
// (design §7.3). Now it does. What waits for a person stays open, and what they have said is kept, until the task goes on.
// So is what lies in the folders of the nodes, which the hourly clean-up takes from other tasks that have failed.
import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { ulid } from 'ulid'

import { MERGE_AGENT_NAME } from '@/modules/source-control/domain/mergeConflictResolution'

import { breaksOff, breaksOffByHand, LOCKED, one, untilItBrokeOff } from './helpers/brokenMerge'
import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import { readNodeRunFixtures, readTaskFixtures, workflowFixture } from './helpers/model'
import { ACTED, ASK, ASKED, DONE, edge, say, TURNS_LIMIT, type Step } from './helpers/questionTurns'
import { rejectionOf } from './helpers/rejectionOf'
import {
  standaloneDeployment,
  withRestartScene,
  type RestartScene,
  type RestartSceneSpec,
  type SceneAgent,
} from './helpers/restartScene'
import {
  callsAGroup,
  cards,
  definition,
  edge as between,
  handsOut,
  question,
  reports,
  runIs,
  workgroup,
  workOf,
  write,
} from './helpers/restartWorkflows'
import {
  isOpen,
  LOOKS,
  tellsTheCaller,
  theOtherWorkflow,
  wrapperScenes,
  writes,
  type Plan,
} from './helpers/wrapperScenes'

/** What is said of a task that has failed for a merge that broke off; `node`: whose. */
const failedAt = (node: unknown) => ({
  status: 'failed',
  errorSummary: 'execution-effect-outcome-unknown',
  errorMessage: LOCKED,
  failedNodeId: node,
})

/** How an answer or a decision is refused as long as the task has not gone on. The page says what to do first. */
const STOPPED = { code: 'task-stopped' }

/** The task that the `call` of this scene has called, and the folder that it works in. */
function calledBy(f: RestartScene) {
  const task = async () => (await readTaskFixtures(f.db, { parentTaskId: f.taskId })).at(-1)!
  const runs = async (nodeId?: string) =>
    (
      await readNodeRunFixtures(f.db, {
        taskId: (await task()).id,
        ...(nodeId === undefined ? {} : { nodeId }),
      })
    ).sort((a, b) => (a.id < b.id ? -1 : 1))
  const folder = async () => (await f.runs('call'))[0]!.isoWorktreePath!
  return { task, runs, folder }
}

/** `first` hands a document to a review or asks, the merge of `one` breaks off, and `long` is at work all the while. */
const beside = (gate: 'review' | 'clarify'): RestartSceneSpec => ({
  agents: { writer: {} },
  definition: (agent) => {
    const writers = (...ids: string[]) =>
      ids.map((id) => ({ id, kind: 'agent-single', ...agent('writer') }))
    return gate === 'review'
      ? definition({
          nodes: [
            ...writers('first', 'one', 'long', 'reader'),
            {
              id: 'gate',
              kind: 'review',
              title: 'check',
              inputSource: { nodeId: 'first', portName: 'summary' },
              rerunnableOnReject: [],
              rerunnableOnIterate: [],
            },
          ],
          edges: [between('first.summary', 'gate.doc'), between('gate.approved_doc', 'reader.doc')],
        })
      : definition({
          nodes: [
            ...writers('first', 'one', 'long'),
            { id: 'gate', kind: 'clarify', title: 'ask', clarifyMode: 'optional' },
          ],
          edges: [
            between('first.__clarify__', 'gate.questions'),
            between('gate.answers', 'first.__clarify_response__'),
          ],
        })
  },
})

describeEachProvider('a merge that breaks off beside a person', (provider) => {
  describe('who is waited for', () => {
    const scene = wrapperScenes(provider)

    // Until 2026-12-31 the file was in the task as soon as that went on, although the agent had not ended yet
    // (`agent-goes-on-in-its-folder.test.ts`).
    test.each(['before', 'after'])(
      'an agent writes a file and asks %s that: once the task goes on it is answered, and goes on with its file',
      async (when) => {
        const sessionId = 'ses_asker'
        const asks: Step = { ...ASK, sessionId, writeFiles: { 'early.txt': '1\n' } }
        const f = await scene(
          {
            agents: { one: { req: 'in' }, asker: { req: 'in' }, last: { word: 'asker' } },
            asks: ['asker'],
            resumes: ['asker'],
          },
          {
            one,
            asker: [
              when === 'before' ? asks : { ...asks, waitFile: ACTED },
              { ...LOOKS, sessionId },
            ],
            last: [DONE],
          },
          { unstarted: true },
        )
        await breaksOff(f, 2, when === 'before' ? { first: () => isOpen(f, 'gate-asker') } : {})
        expect(await f.task()).toMatchObject(failedAt('one'))
        expect(await f.openQuestions()).toEqual([ASKED])
        expect(await f.cleanUp()).toMatchObject({ removed: 0 })

        await f.goOn()
        await f.shows({ task: 'awaiting_human', ran: 'asker one', files: '' })
        await f.answer('continue')
        await f.goOn()
        // That merge is still missing: nothing but a retry of its node does it once more. In its session the agent is told
        // the answer only.
        await f.shows({ task: 'failed', asker: ['req=x', `req= | ${ASKED}`], files: 'early' })
        await f.retry('one', 'alone')
        await f.shows({ last: ['word=early'], files: 'early x' })
      },
      TURNS_LIMIT,
    )

    test(
      'a document is shown: it is decided on once the task goes on',
      async () => {
        const f = await scene(
          {
            agents: { one: { req: 'in' }, writer: { req: 'in' }, reader: { doc: 'check' } },
            reviews: { check: { shows: 'writer' } },
          },
          { one, writer: [say('doc')], reader: [DONE] },
          { unstarted: true },
        )
        await breaksOff(f, 2, { first: () => isOpen(f, 'check') })
        expect(await f.task()).toMatchObject(failedAt('one'))
        expect(await f.documents()).toEqual(['doc pending'])
        expect(await rejectionOf(f.decide('approved'))).toMatchObject(STOPPED)

        await f.goOn()
        await f.shows({ task: 'awaiting_review', ran: 'one writer', files: '' })
        await f.decide('approved')
        await f.shows({ task: 'failed', files: '' })
        await f.retry('one', 'alone')
        await f.shows({ reader: ['doc=doc'], files: 'x' })
      },
      TURNS_LIMIT,
    )

    test(
      'a merge waits: what a person writes there counts once the task goes on',
      async () => {
        const f = await scene(
          { agents: { one: { req: 'in' }, left: { req: 'in' }, right: { req: 'in' } } },
          {
            one,
            left: [writes({ 'same.txt': 'left\n' })],
            right: [writes({ 'same.txt': 'right\n' })],
            [MERGE_AGENT_NAME]: [{ output: { resolution: 'cannot' } }],
          },
          { unstarted: true },
        )
        await breaksOff(f, 4, {
          first: () =>
            eventually(
              async () => [await f.newest('left'), await f.newest('right')],
              (sides) => sides.some(({ mergeState }) => mergeState === 'conflict-human'),
              { what: 'a person is to settle a merge', timeoutMs: 60_000 },
            ),
        })
        expect(await f.task()).toMatchObject(failedAt('one'))
        f.settle({ 'same.txt': 'both\n' })
        expect(await f.cleanUp()).toMatchObject({ removed: 0 })

        await f.goOn()
        await f.shows({ task: 'failed', files: 'same=both' })
        await f.retry('one', 'alone')
        await f.shows({ ran: `${MERGE_AGENT_NAME} left one one right`, files: 'same=both x' })
      },
      TURNS_LIMIT,
    )

    // The wrapper starts over when the task goes on after that, so nobody has to retry a node by hand.
    test(
      'both in a git wrapper: it fails once the question is answered, says for whom, and starts over by itself',
      async () => {
        const f = await scene(
          {
            agents: { asker: { req: 'in' }, one: { req: 'in' }, last: { diff: 'box' } },
            asks: ['asker'],
            git: { box: ['asker', 'one'] },
          },
          { one, asker: [ASK, say('told'), say('again')], last: [LOOKS] },
          { unstarted: true },
        )
        await breaksOff(f, 2, {
          first: () => isOpen(f, 'gate-asker'),
          folder: async () => (await f.newest('box')).isoWorktreePath!,
        })
        expect(await f.task()).toMatchObject(failedAt('one'))
        await f.goOn()
        await f.answer('continue')
        await f.goOn()
        await f.shows({ task: 'failed', ran: 'asker asker one', files: '' })
        expect(await f.task()).toMatchObject({
          failedNodeId: 'box',
          errorSummary: 'a merge in the wrapper failed before: one',
        })
        await f.goOn()
        await f.shows({ ran: 'asker asker asker last one one', files: 'x', last: ['diff=x'] })
      },
      TURNS_LIMIT,
    )

    describe('and another workflow is called', () => {
      const calling = (asks: boolean): Plan => ({
        agents: asks ? { asker: { req: 'in' } } : {},
        ...(asks ? { asks: ['asker'] } : {}),
        more: () => ({
          nodes: [{ id: 'call', kind: 'call-workflow', workflowName: 'called' }],
          edges: [edge('m1', ['in1', 'req'], ['call', 'req'])],
        }),
      })
      test(
        'both are in there: it fails, and the node that has called it with it',
        async () => {
          const uninstall = tellsTheCaller(provider)
          try {
            const f = await scene(
              calling(false),
              { worker: [...one], asker: [ASK, DONE] },
              {
                unstarted: true,
                columns: theOtherWorkflow(provider.db, {
                  agents: { asker: { req: 'in' } },
                  asks: ['asker'],
                }),
              },
            )
            const called = async () =>
              (await readTaskFixtures(provider.db, { parentTaskId: f.taskId })).at(-1)!
            await breaksOff(f, 2, {
              folder: async () => (await f.newest('call')).isoWorktreePath!,
              first: async () => {
                while ((await called()).status !== 'awaiting_human') await Bun.sleep(20) // sleep-ok: as in isOpen
              },
            })
            expect(await called()).toMatchObject(failedAt('worker'))
            expect(await f.task()).toMatchObject({ status: 'failed', failedNodeId: 'call' })
          } finally {
            uninstall()
          }
        },
        TURNS_LIMIT,
      )

      // This one needs no more than what the page offers: the node has failed, so it can be retried.
      test(
        'only the merge is in there: the task goes on waiting, and takes the answer once that node is retried',
        async () => {
          const uninstall = tellsTheCaller(provider)
          try {
            const f = await scene(
              calling(true),
              { worker: [...one], asker: [ASK, DONE] },
              { unstarted: true, columns: theOtherWorkflow(provider.db) },
            )
            await breaksOff(f, 2, {
              folder: async () => (await f.newest('call')).isoWorktreePath!,
              first: () => isOpen(f, 'gate-asker'),
            })
            await f.shows({ task: 'awaiting_human', files: '' })
            expect(await f.statuses('call')).toEqual(['failed'])
            await f.answerOnTheBoard(ASKED)
            const answered = await f.unsent()
            expect(await rejectionOf(f.dispatch(...answered))).toMatchObject({
              code: 'task-execution-outcome-unknown',
            })
            expect(await f.unsent()).toEqual(answered)

            await f.retry('call', 'alone')
            await f.shows({ task: 'awaiting_human', files: 'x' })
            await f.dispatch(...answered)
            await f.goOn()
            await f.shows({ asker: ['req=x', `req=x | ${ASKED}`], files: 'x' })
          } finally {
            uninstall()
          }
        },
        TURNS_LIMIT,
      )
    })
  })

  // The agents of these cases are held by hand, and the service carries on what a person has said, as it does for real.
  describe('who acts while a third node is at work', () => {
    const cases = (['approves a document', 'answers a question'] as const).flatMap((does) =>
      (['before', 'after'] as const).map((when) => [does, when] as const),
    )
    test.each(cases)(
      'somebody %s %s that: it counts once the task goes on',
      (does, when) => {
        const approves = does === 'approves a document'
        return withRestartScene(
          provider,
          standaloneDeployment,
          beside(approves ? 'review' : 'clarify'),
          async (f) => {
            const service = await f.service()
            await service.start()
            service.carriesOn()
            await f.work.started(2)
            const works = ['first', 'one', 'long'].map((node) => workOf(f, node))
            const [first, breaking, long] = (await Promise.all(works)) as [number, number, number]
            if (approves) f.work.finish(first, { summary: 'The document.' })
            else f.work.ask(first, [question])
            await runIs(f, 'gate', approves ? 'awaiting_review' : 'awaiting_human')
            const gate = (await f.runs('gate'))[0]!.id
            const acts = () => (approves ? service.approve(gate) : service.answer(gate))
            await write(f, breaking, { 'one.txt': '1\n' })
            if (when === 'before') await acts()
            await breaksOffByHand(f, breaking, { summary: 'one' })
            if (when === 'after') await acts()
            f.work.finish(long, { summary: 'long' })
            expect(await f.settled()).toBe('failed')
            expect(await f.task()).toMatchObject(failedAt('one'))
            expect(f.work.count()).toBe(3)

            // Nobody is asked again.
            await service.resumeByHand()
            const { prompt } = await f.work.started(3)
            expect(prompt).toContain(approves ? 'The document.' : 'Postgres')
            f.work.finish(3, { summary: 'read' })
            expect(await f.settled()).toBe('failed')
            await service.repeat((await f.runs('one')).at(-1)!.id)
            await f.work.started(4)
            await write(f, 4, { 'one.txt': '1\n' })
            f.work.finish(4, { summary: 'one' })
            expect(await f.settled()).toBe('done')
            expect(f.inTask('one.txt')).toBe('1\n')
          },
        )
      },
      TURNS_LIMIT,
    )
  })

  // What the end of the daemon cuts short has not failed: it is interrupted, as if nobody had been waited for. The page offers
  // to have it go on just the same, and a task that has called it takes it up again.
  describe('who is waited for when the daemon stops', () => {
    /**
     * `first` asks, the merge of `one` breaks off, and the daemon stops while `long` is at work. After the next start a person
     * has the task of the scene go on, and answers. `within`: the task that all of them work in, if it is another one.
     */
    async function stopsAndGoesOn(
      f: RestartScene,
      within: Pick<RestartScene, 'task' | 'runs'> & { readonly folder?: () => Promise<string> } = f,
    ) {
      const inside = { ...f, ...within }
      const stopping = await f.service()
      await stopping.start()
      await f.work.started(2)
      const [first, breaking] = [await workOf(inside, 'first'), await workOf(inside, 'one')]
      f.work.ask(first, [question])
      await runIs(inside, 'gate', 'awaiting_human')
      await write(f, breaking, { 'one.txt': '1\n' })
      await breaksOffByHand(f, breaking, { summary: 'one' }, await within.folder?.())
      await stopping.stop()

      const next = await f.service()
      await next.boots()
      const cutShort = await inside.task()
      expect(cutShort).toMatchObject({
        status: 'interrupted',
        errorSummary: 'daemon-restart',
        errorMessage: LOCKED,
      })
      const gate = (await inside.runs('gate'))[0]!.id
      expect(await rejectionOf(next.answer(gate))).toMatchObject(STOPPED)
      await next.resumeByHand()
      await f.work.started(3)
      f.work.finish(3, { summary: 'long' })
      await eventually(inside.task, ({ status }) => status === 'awaiting_human', {
        what: 'the answer is waited for again',
        timeoutMs: 20_000,
      })
      await next.answer(gate)
      next.carriesOn()
      expect((await f.work.started(4)).prompt).toContain('Postgres')
      expect((await inside.task()).id).toBe(cutShort.id)
    }

    test(
      'the task takes the answer once it goes on',
      () =>
        withRestartScene(provider, standaloneDeployment, beside('clarify'), (f) =>
          stopsAndGoesOn(f),
        ),
      TURNS_LIMIT,
    )

    test(
      'so does the one that another task has called, once that goes on: it calls no second one',
      async () => {
        const called = beside('clarify')
        const id = ulid()
        const inner = (agent: SceneAgent) => called.definition(agent, '')
        const calls: RestartSceneSpec = {
          ...called,
          definition: () =>
            definition({ nodes: [{ id: 'call', kind: 'call-workflow', workflowName: 'called' }] }),
          task: (agent) => ({
            refClosureJson: JSON.stringify({
              workflows: { called: { id, version: 1, definition: inner(agent) } },
            }),
          }),
          async seed({ db, agent }) {
            await workflowFixture(db, {
              id,
              name: 'called',
              definition: JSON.stringify(inner(agent)),
            })
          },
        }
        const uninstall = tellsTheCaller(provider)
        try {
          await withRestartScene(provider, standaloneDeployment, calls, async (f) => {
            await stopsAndGoesOn(f, calledBy(f))
          })
        } finally {
          uninstall()
        }
      },
      TURNS_LIMIT,
    )
  })

  // Nobody can have a group go on that has stopped. But one that waited took no answer either, and did not say why.
  describe('who is waited for in a group', () => {
    const taskIs = (f: RestartScene, status: string) =>
      eventually(f.task, (task) => task.status === status, {
        what: `the task is ${status}`,
        timeoutMs: 20_000,
      })
    const inGroup =
      (
        run: (f: RestartScene) => Promise<void>,
        more: Partial<Pick<RestartSceneSpec, 'repository'>> = {},
      ) =>
      () =>
        withRestartScene(
          provider,
          standaloneDeployment,
          {
            ...workgroup('free_collab', ['coder', 'tester'], ['one', 'two'], { people: ['ann'] }),
            ...more,
          },
          run,
        )

    test(
      'the group fails',
      inGroup(async (f) => {
        await (await f.service()).start()
        await f.work.started(1)
        f.work.ask(0, [question])
        await taskIs(f, 'awaiting_human')
        await write(f, 1, { 'two.txt': '1\n' })
        await breaksOffByHand(f, 1, {
          wg_task_results: JSON.stringify([{ task: 1, status: 'done', summary: 'written' }]),
        })
        expect(await taskIs(f, 'failed')).toMatchObject(failedAt(expect.any(String)))
      }),
      TURNS_LIMIT,
    )

    test(
      'the group fails as well when the daemon stops then: nobody could have it go on',
      () =>
        withRestartScene(
          provider,
          standaloneDeployment,
          workgroup('free_collab', ['coder', 'tester', 'writer'], ['one', 'two', 'three'], {
            people: ['ann'],
          }),
          async (f) => {
            const stopping = await f.service()
            await stopping.start()
            await f.work.started(2)
            f.work.ask(0, [question])
            await taskIs(f, 'awaiting_human')
            await write(f, 1, { 'two.txt': '1\n' })
            await breaksOffByHand(f, 1, {
              wg_task_results: JSON.stringify([{ task: 1, status: 'done', summary: 'written' }]),
            })
            await stopping.stop()
            await (await f.service()).boots()
            expect(await f.task()).toMatchObject(failedAt(expect.any(String)))
          },
        ),
      TURNS_LIMIT,
    )

    test(
      'not so the one that another task has called: that takes it up again',
      () =>
        withRestartScene(
          provider,
          standaloneDeployment,
          callsAGroup('leader_worker', ['lead', 'coder', 'tester', 'writer'], { people: ['ann'] }),
          async (f) => {
            const { task, folder } = calledBy(f)
            const stopping = await f.service()
            await stopping.start()
            await f.work.started(0)
            f.work.finish(0, handsOut('coder one', 'tester two', 'writer three'))
            await f.work.started(3)
            f.work.ask(1, [question])
            await eventually(task, ({ status }) => status === 'awaiting_human', {
              what: 'the group waits for an answer',
              timeoutMs: 20_000,
            })
            await write(f, 2, { 'two.txt': '1\n' })
            await breaksOffByHand(f, 2, reports('two'), await folder())
            await stopping.stop()
            const next = await f.service()
            await next.boots()
            expect(await task()).toMatchObject({ status: 'interrupted', errorMessage: LOCKED })
            await next.resumeByHand()
            // The one that was cut short is at work again, in the same group, and the question is still there.
            expect((await f.work.started(4)).prompt).toContain('three')
            expect(await cards(f)).toEqual(['one: awaiting_human', 'three: running', 'two: failed'])
            expect(await readTaskFixtures(f.db, { parentTaskId: f.taskId })).toHaveLength(1)
          },
        ),
      TURNS_LIMIT,
    )

    test(
      'the group fails as well when it is no merge: another member got no folder to work in',
      inGroup(
        async (f) => {
          await (await f.service()).start()
          await f.work.started(0)
          await untilItBrokeOff(f.db)
          f.work.ask(0, [question])
          expect(await taskIs(f, 'failed')).toMatchObject({
            ...failedAt(expect.any(String)),
            errorMessage: expect.stringContaining('isolation-create broke off'),
          })
        },
        {
          // Git fills a folder below `iso` for the first run that comes, and for none after that.
          async repository(directory, git) {
            const first = join(directory, '..', 'first-run')
            const smudge = `case "$PWD" in */iso/*) mkdir '${first}' 2>/dev/null || exit 1 ;; esac; cat`
            await git(['config', 'filter.first.smudge', smudge])
            await git(['config', 'filter.first.clean', 'cat'])
            await git(['config', 'filter.first.required', 'true'])
            writeFileSync(join(directory, '.gitattributes'), 'notes.md filter=first\n')
            await git(['add', '.'])
            await git(['commit', '-q', '-m', 'filter'])
          },
        },
      ),
      TURNS_LIMIT,
    )
  })
})
