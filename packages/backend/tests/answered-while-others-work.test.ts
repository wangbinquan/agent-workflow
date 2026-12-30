// Two parts of a task work side by side and both need a person. The first one asks; the person answers while the second is
// still at work; then the second one asks too.
//
// The answer was accepted and waited until the drive under way had nothing left at work. The second question stopped the
// task once more, and nobody drove a task that had stopped: the part that had its answer never went on. What the person
// did next was refused, because the first answer still waited: the second answer and “continue” alike, with
// `task-continuation-conflict`. A restart changed nothing; only canceling was left. The same after a decision on a
// review, and in a workgroup whose members ask one after the other. (A review never was the second one: its node starts
// only with the drive that carries the answer on.)
//
// Until 2026-12-30 no test had a second question arrive between an accepted answer and that drive.
import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import {
  WORKGROUP_TURN_CLARIFY_NODE_ID as MEMBERS_ASK,
  WORKGROUP_TURN_LEADER_NODE_ID as LEADER,
} from '@agent-workflow/shared'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { createTaskRuntimeLifecyclePersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { DatabaseHumanGateTaskLifecyclePersistence } from '@/modules/task-execution/infrastructure/humanGateTaskLifecyclePersistence'
import { attachAfterCommitEventPump } from '@/platform/events/committed/runtime'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { eventually } from './helpers/eventually'
import { hostedDeployment } from './helpers/hostedRestartScene'
import { patchTaskFixture, readTaskFixtures, taskFixture } from './helpers/model'
import {
  standaloneDeployment,
  withRestartScene,
  type RestartDeployment,
  type RestartScene,
  type RestartSceneSpec,
  type RestartService,
} from './helpers/restartScene'
import {
  allDone,
  cards,
  definition,
  edge,
  handsOut,
  question,
  reports,
  runIs,
  workgroup,
  workOf,
} from './helpers/restartWorkflows'

/** Nodes that work side by side: `ask-<id>` takes the questions of an asker, `review-<id>` shows what a writer wrote. */
const sideBySide = (nodes: {
  readonly askers?: readonly string[]
  readonly reviewed?: readonly string[]
  readonly others?: readonly string[]
}): RestartSceneSpec => {
  const { askers = [], reviewed = [], others = [] } = nodes
  return {
    agents: { writer: {} },
    definition: (agent) =>
      definition({
        nodes: [
          ...[...askers, ...reviewed, ...others].map((id) => ({
            id,
            kind: 'agent-single',
            ...agent('writer'),
          })),
          ...askers.map((id) => ({ id: `ask-${id}`, kind: 'clarify' })),
          ...reviewed.map((id) => ({
            id: `review-${id}`,
            kind: 'review',
            inputSource: { nodeId: id, portName: 'summary' },
            rerunnableOnIterate: [id],
            rerunnableOnReject: [id],
          })),
        ],
        edges: [
          ...askers.flatMap((id) => [
            edge(`${id}.__clarify__`, `ask-${id}.questions`),
            edge(`ask-${id}.answers`, `${id}.__clarify_response__`),
          ]),
          ...reviewed.map((id) => edge(`${id}.summary`, `review-${id}.__review_input__`)),
        ],
      }),
  }
}

/** The run a person answers or decides: the last one of this node. */
const gate = async (f: RestartScene, nodeId: string) => (await f.runs(nodeId)).at(-1)!.id

const status = async (f: RestartScene) => (await f.task()).status

const waitsForPerson = ['awaiting_human', 'awaiting_review']

/** Does what a person does until it is accepted: the drive under way may still hold the task for a moment. */
async function untilAccepted(act: () => Promise<void>): Promise<void> {
  await eventually(
    async () =>
      await act().then(
        () => 'accepted',
        (refused: unknown) => String(refused),
      ),
    (said) => said === 'accepted',
    { what: 'what the person does is accepted', timeoutMs: 20_000 },
  )
}

/** The accepted answers and decisions that nobody has carried on yet. */
const accepted = async (f: RestartScene) => {
  const { taskExecutionIntents } = tablesOf(f.db)
  return (
    await f.db.select().from(taskExecutionIntents).where(eq(taskExecutionIntents.taskId, f.taskId))
  ).filter(({ kind, state }) => kind === 'gate-continuation' && state === 'pending')
}

describeEachProvider('a part of a task asks after another one was answered', (harness) => {
  const scene = (
    deployment: RestartDeployment,
    spec: RestartSceneSpec,
    run: (f: RestartScene) => Promise<void>,
  ) => withRestartScene(harness, deployment, spec, run)

  /** `a` asks and is answered while `b` works, then `b` asks too; nothing is left at work. */
  async function untilBothHaveAsked(f: RestartScene, service: RestartService): Promise<void> {
    await f.work.started(1)
    const [a, b] = [await workOf(f, 'a'), await workOf(f, 'b')]
    f.work.ask(a, [question])
    expect(await f.settled()).toBe('awaiting_human')
    await service.answer(await gate(f, 'ask-a'))
    expect(await status(f)).toBe('pending')
    f.work.ask(b, [question])
    await runIs(f, 'ask-b', 'awaiting_human')
  }

  /** The answer of `a` is carried on, by work 2; then the task waits for `b`, whose answer work 3 gets. */
  async function endsWithBothAnswers(f: RestartScene, service: RestartService): Promise<void> {
    expect((await f.work.started(2)).prompt).toContain('Postgres')
    expect(await status(f)).toBe('running')
    expect((await f.runs('b')).map((run) => run.status)).toEqual(['done'])
    f.work.finish(2, { summary: 'a' })
    expect(await f.settled()).toBe('awaiting_human')
    await untilAccepted(async () => await service.answer(await gate(f, 'ask-b')))
    expect((await f.work.started(3)).prompt).toContain('Postgres')
    f.work.finish(3, { summary: 'b' })
    expect(await f.settled()).toBe('done')
    expect(f.work.count()).toBe(4)
    expect([await accepted(f), service.carryingOnFailed()]).toEqual([[], []])
  }

  for (const deployment of [standaloneDeployment, hostedDeployment] as readonly RestartDeployment[])
    test(`${deployment.name}: the answered node goes on, then the task waits for the other one`, async () => {
      await scene(deployment, sideBySide({ askers: ['a', 'b'] }), async (f) => {
        const service = await f.service()
        service.carriesOn()
        await service.start()
        await untilBothHaveAsked(f, service)
        await endsWithBothAnswers(f, service)
      })
    }, 60_000)

  test('a third node may work on for as long as it likes; the answer is carried on after it', async () => {
    await scene(
      standaloneDeployment,
      sideBySide({ askers: ['a', 'b'], others: ['c'] }),
      async (f) => {
        const service = await f.service()
        service.carriesOn()
        await service.start()
        await f.work.started(2)
        const c = await workOf(f, 'c')
        await untilBothHaveAsked(f, service)
        await Bun.sleep(300)
        expect([await status(f), f.work.count()]).toEqual(['awaiting_human', 3])
        f.work.finish(c, { summary: 'c' })
        expect((await f.work.started(3)).prompt).toContain('Postgres')
        f.work.finish(3, { summary: 'a' })
        expect(await f.settled()).toBe('awaiting_human')
        await untilAccepted(async () => await service.answer(await gate(f, 'ask-b')))
        await f.work.started(4)
        f.work.finish(4, { summary: 'b' })
        expect(await f.settled()).toBe('done')
        expect((await f.runs('c')).map((run) => run.status)).toEqual(['done'])
        expect(service.carryingOnFailed()).toEqual([])
      },
    )
  }, 60_000)

  test('a review opens after a question was answered', async () => {
    await scene(standaloneDeployment, sideBySide({ askers: ['a'], reviewed: ['r'] }), async (f) => {
      const service = await f.service()
      service.carriesOn()
      await service.start()
      await f.work.started(1)
      const [a, r] = [await workOf(f, 'a'), await workOf(f, 'r')]
      f.work.ask(a, [question])
      expect(await f.settled()).toBe('awaiting_human')
      await service.answer(await gate(f, 'ask-a'))
      f.work.finish(r, { summary: 'what r wrote' })
      await runIs(f, 'review-r', 'awaiting_review')

      expect((await f.work.started(2)).prompt).toContain('Postgres')
      f.work.finish(2, { summary: 'a' })
      expect(await f.settled()).toBe('awaiting_review')
      await untilAccepted(async () => await service.approve(await gate(f, 'review-r')))
      expect(await f.settled()).toBe('done')
      expect([f.work.count(), service.carryingOnFailed()]).toEqual([3, []])
    })
  }, 60_000)

  test('a node asks after a review was returned to its writer', async () => {
    await scene(standaloneDeployment, sideBySide({ askers: ['b'], reviewed: ['r'] }), async (f) => {
      const service = await f.service()
      service.carriesOn()
      await service.start()
      await f.work.started(1)
      const [b, r] = [await workOf(f, 'b'), await workOf(f, 'r')]
      f.work.finish(r, { summary: 'the first text' })
      expect(await f.settled()).toBe('awaiting_review')
      await service.sendBack(await gate(f, 'review-r'), 'the first text', 'say it shorter')
      expect(await status(f)).toBe('pending')
      f.work.ask(b, [question])
      await runIs(f, 'ask-b', 'awaiting_human')

      expect((await f.work.started(2)).prompt).toContain('say it shorter')
      f.work.finish(2, { summary: 'the text' })
      await runIs(f, 'review-r', 'awaiting_review')
      await untilAccepted(async () => await service.approve(await gate(f, 'review-r')))
      await untilAccepted(async () => await service.answer(await gate(f, 'ask-b')))
      expect((await f.work.started(3)).prompt).toContain('Postgres')
      f.work.finish(3, { summary: 'b' })
      expect(await f.settled()).toBe('done')
      expect([f.work.count(), service.carryingOnFailed()]).toEqual([4, []])
    })
  }, 60_000)

  test('two members of a workgroup ask one after the other', async () => {
    const spec = workgroup('leader_worker', ['lead', 'coder', 'tester'], [], { people: ['alice'] })
    await scene(standaloneDeployment, spec, async (f) => {
      const service = await f.service()
      service.carriesOn()
      await service.start()
      await f.work.started(0)
      f.work.finish(0, handsOut('coder code', 'tester test'))
      await f.work.started(2)
      const asked = async () => (await f.runs(MEMBERS_ASK)).filter((run) => run.status !== 'done')

      f.work.ask(1, [question])
      expect(await f.settled()).toBe('awaiting_human')
      await service.answer((await asked())[0]!.id)
      f.work.ask(2, [question])
      const [second] = await eventually(
        asked,
        (runs) => runs.length === 1 && runs[0]!.status === 'awaiting_human',
        { what: 'the second member asks', timeoutMs: 20_000 },
      )
      expect((await f.work.started(3)).prompt).toContain('Postgres')
      f.work.finish(3, reports('the code is written'))
      // The leader hears of it and waits for the other one; until it does, the group is at work.
      expect((await f.work.started(4)).prompt).toContain('the code is written')
      f.work.finish(4, handsOut())
      await untilAccepted(async () => await service.answer(second!.id))
      expect((await f.work.started(5)).prompt).toContain('Postgres')
      f.work.finish(5, reports('the tests are green'))
      expect((await f.work.started(6)).prompt).toContain('the tests are green')
      f.work.finish(6, allDone)
      expect(await f.settled()).toBe('done')
      expect(await cards(f)).toEqual(['code: done', 'test: done'])
      expect((await f.runs(LEADER)).map((run) => run.status)).toEqual(['done', 'done', 'done'])
      expect([await accepted(f), service.carryingOnFailed()]).toEqual([[], []])
    })
  }, 60_000)

  // No drive stops for a review second; the last line is there so that the rule holds for both stops.
  for (const [deployment, waits] of [
    [standaloneDeployment, 'awaiting_human'],
    [hostedDeployment, 'awaiting_human'],
    [standaloneDeployment, 'awaiting_review'],
  ] as readonly (readonly [RestartDeployment, 'awaiting_human' | 'awaiting_review'])[])
    test(`${deployment.name}: a task that a service before this one left like that goes on (${waits})`, async () => {
      await scene(deployment, sideBySide({ askers: ['a', 'b'] }), async (f) => {
        const before = await f.service()
        await before.start()
        await untilBothHaveAsked(f, before)
        await before.stop()
        expect([await status(f), (await accepted(f)).length]).toEqual(['awaiting_human', 1])
        await patchTaskFixture(f.db, { id: f.taskId }, { status: waits })
        const service = await f.service()
        await service.boots()
        service.carriesOn()
        await endsWithBothAnswers(f, service)
      })
    }, 60_000)

  for (const deployment of [standaloneDeployment, hostedDeployment] as readonly RestartDeployment[])
    test(`${deployment.name}: a service ends before a third node has; the next one carries the answer on`, async () => {
      const spec = sideBySide({ askers: ['a', 'b'], others: ['c'] })
      await scene(deployment, spec, async (f) => {
        const before = await f.service()
        before.carriesOn()
        await before.start()
        await f.work.started(2)
        const c = await workOf(f, 'c')
        await untilBothHaveAsked(f, before)
        await before.stop()
        expect([await status(f), f.work.count()]).toEqual(['awaiting_human', 3])

        const service = await f.service()
        await service.boots()
        service.carriesOn()
        // The platform has kept the third node at work; on a standalone deployment it starts again.
        const last = deployment.workOutlivesService ? 3 : 4
        await f.work.started(last)
        const prompts = await Promise.all(
          [3, last].map(async (i) => (await f.work.started(i)).prompt),
        )
        expect(prompts.some((prompt) => prompt.includes('Postgres'))).toBe(true)
        for (const index of new Set([deployment.workOutlivesService ? c : 3, 3, last]))
          f.work.finish(index, { summary: 'done' })
        expect(await f.settled()).toBe('awaiting_human')
        await untilAccepted(async () => await service.answer(await gate(f, 'ask-b')))
        expect((await f.work.started(last + 1)).prompt).toContain('Postgres')
        f.work.finish(last + 1, { summary: 'b' })
        expect(await f.settled()).toBe('done')
        expect([f.work.count(), service.carryingOnFailed()]).toEqual([last + 2, []])
      })
    }, 60_000)

  test('a task that was canceled meanwhile stays canceled', async () => {
    await scene(standaloneDeployment, sideBySide({ askers: ['a', 'b'] }), async (f) => {
      const service = await f.service()
      await service.start()
      await untilBothHaveAsked(f, service)
      await service.cancel()
      expect([await status(f), await accepted(f)]).toEqual(['canceled', []])
      service.carriesOn()
      await Bun.sleep(300)
      expect([await status(f), f.work.count()]).toEqual(['canceled', 2])
      expect(service.carryingOnFailed()).toEqual([])
    })
  }, 60_000)

  describe('what leaves its stop', () => {
    /** Asks for the release of a task, as the drive does before it carries the answer on, and says what comes of it. */
    const released = async (f: RestartScene, continuationRef: string, taskId = f.taskId) => {
      const task = async () => (await readTaskFixtures(f.db)).find(({ id }) => id === taskId)!
      const before = await task()
      const heard: string[] = []
      const detach = attachAfterCommitEventPump(f.db, {
        publishNow: async (events) => void heard.push(...events.map(({ eventId }) => eventId)),
      })
      const lifecycle = new DatabaseHumanGateTaskLifecyclePersistence(
        f.db,
        createTaskRuntimeLifecyclePersistence(f.db, {
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        }),
        {
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(f.db).historyRestrictions,
        },
      )
      const goes = await lifecycle
        .releaseForAcceptedDecision({ taskId, continuationRef, now: Date.now() })
        .finally(detach)
      const after = await task()
      // One step of the task, and the pages hear of it at once.
      const steps = after.lifecycleEventRevision - before.lifecycleEventRevision
      expect([steps, heard.length]).toEqual(goes ? [1, 1] : [0, 0])
      return [goes, after.status]
    }
    const stopped = (run: (f: RestartScene, answer: string) => Promise<void>) =>
      scene(standaloneDeployment, sideBySide({ askers: ['a', 'b'] }), async (f) => {
        const service = await f.service()
        await service.start()
        await untilBothHaveAsked(f, service)
        await service.stop()
        const [answer] = await accepted(f)
        await run(f, answer!.id)
      })

    test('a task that waits for a person, for the answer accepted in it and nothing else', async () => {
      await stopped(async (f, answer) => {
        const { taskExecutionIntents } = tablesOf(f.db)
        const others = async () =>
          (await f.db.select().from(taskExecutionIntents)).filter(({ id }) => id !== answer)
        for (const { id } of await others())
          expect(await released(f, id)).toEqual([false, 'awaiting_human'])
        expect(await released(f, ulid())).toEqual([false, 'awaiting_human'])
        for (const waits of waitsForPerson) {
          await patchTaskFixture(f.db, { id: f.taskId }, { status: waits as 'awaiting_human' })
          expect(await released(f, answer)).toEqual([true, 'pending'])
        }
        for (const other of ['pending', 'running', 'failed', 'canceled', 'done'] as const) {
          await patchTaskFixture(f.db, { id: f.taskId }, { status: other })
          expect(await released(f, answer)).toEqual([false, other])
        }
      })
    }, 60_000)

    test('not a task whose answer is being carried on already, nor for anything but an answer', async () => {
      await stopped(async (f, answer) => {
        const { taskExecutionIntents } = tablesOf(f.db)
        const [row] = await accepted(f)
        for (const instead of [{ state: 'completed' }, { kind: 'resume' }] as const) {
          await f.db.delete(taskExecutionIntents).where(eq(taskExecutionIntents.id, answer))
          await insertOne(f.db, taskExecutionIntents, { ...row!, ...instead })
          expect(await released(f, answer)).toEqual([false, 'awaiting_human'])
        }
      })
    }, 60_000)

    test('not another task that waits as well', async () => {
      await stopped(async (f, answer) => {
        const { workflowId } = await f.task()
        const [waiting] = await taskFixture(f.db, {
          id: ulid(),
          workflowId,
          workflowSnapshot: {},
          repoPath: '/repo',
          worktreePath: '/worktree',
          baseBranch: 'main',
          branch: 'task',
          status: 'awaiting_human',
          inputs: {},
          startedAt: Date.now(),
        })
        expect(await released(f, answer, waiting!.id)).toEqual([false, 'awaiting_human'])
      })
    }, 60_000)

    test('not a task whose earlier drive still has a node at work', async () => {
      const spec = sideBySide({ askers: ['a', 'b'], others: ['c'] })
      await scene(standaloneDeployment, spec, async (f) => {
        const service = await f.service()
        await service.start()
        await f.work.started(2)
        await untilBothHaveAsked(f, service)
        const [answer] = await accepted(f)
        await expect(released(f, answer!.id)).rejects.toThrow('ownerless task mutation refused')
        expect(await status(f)).toBe('awaiting_human')
      })
    }, 60_000)
  })
})
