// RFC-370 §9.2 V1 — an agent or a script of a hosted deployment runs on the platform and outlives the service that
// started it; the next service puts the run back to `pending` under its original id and adopts the execution instead of
// paying for a second one.
//
// Until 2026-12 these things went wrong between the two services:
//   1. The adopting service chose a workspace for the run as for a new one: the path was occupied, so what lay there was
//      reclaimed and a fresh tree made in its place. The run ended `done`, its output came from the platform's journal,
//      and not one file its process had written reached the task.
//   2. A service that stopped in an orderly way removed the workspace itself, under the process that kept running.
//   3. That service also closed the execution as an unknown outcome and gave the task back. The next one found nothing
//      to recover, cancelled the process and left the task to a manual resume.
//   4. Only the runs the ending service itself had given back were adopted. A service that was replaced before it had
//      taken them up, or a task that waited for a person, left them behind, and the process was cancelled.
//   5. A script whose result the platform did not hand out at once ended the whole task.
//   6. An agent at work beside an open review or question was left behind as well: it was cancelled, and once the person
//      had answered another one started from nothing.
//   7. An agent that ran out of its time was reported as one the platform had cancelled, and not tried again.
//   8. Until 2026-12-31 an agent was only taken up if it had not said yet which session it works in, and a real one says so
//      with its first event. The next service was told that session again and refused it: the run ended as failed, with
//      `runtime-session-identity-invalid`. No case had shown it, because no agent of these scenes said its session.
//
// A release before that still ends in its old way when the first one after it takes over: the workspace of the agent at
// work is gone, so its process is ended and the agent starts again.
//
// Every case is several services in a row over one database and one task volume: `helpers/hostedRestartScene.ts`.
import { expect, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import type { WorkflowDefinition } from '@agent-workflow/shared'
import { CrewStationApiError } from '@/platform/crewstation/platformApi'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import {
  hostedDeployment,
  type HostedRestartScene,
  type HostedRestartService,
} from './helpers/hostedRestartScene'
import {
  withRestartScene,
  type RestartScene,
  type RestartSceneLimits,
  type SceneAgent,
} from './helpers/restartScene'
import {
  definition,
  edge,
  outcomes,
  question,
  removeWorkspace,
  runIs,
  workOf,
  write,
} from './helpers/restartWorkflows'

type Scene = RestartScene<HostedRestartScene>
type Ending = (service: HostedRestartService) => unknown

/** Waits until the attempt runs on the platform; its row and the directory its process works in. */
async function atWork(f: Scene, attempt: number) {
  const run = (
    await eventually(
      () => f.runs('writer'),
      // The row says so just before the platform is asked.
      (rows) => rows[attempt]?.status === 'running' && f.work.count() > attempt,
      { what: `attempt ${attempt} is running`, timeoutMs: 20_000 },
    )
  )[attempt]!
  return { run, directory: (await f.work.started(attempt)).directory }
}

/** One process that starts under a first service and ends under a second one. */
async function acrossRestart(f: Scene, end: Ending, attempt = 0) {
  const first = await f.service()
  await first.start()
  for (let index = 0; index < attempt; index += 1) {
    await atWork(f, index)
    f.work.finish(index, null)
  }
  const { run, directory } = await atWork(f, attempt)
  writeFileSync(join(directory, 'before.txt'), 'written under the first service\n')

  await end(first)
  // The process goes on while no service is there.
  writeFileSync(join(directory, 'between.txt'), 'written with no service around\n')
  writeFileSync(join(directory, 'notes.md'), '# notes\n- by the process\n')

  const second = await f.service()
  expect(await second.recover()).toEqual([f.taskId])
  expect((await f.runs('writer'))[attempt]).toMatchObject({
    id: run.id,
    status: 'pending',
    finishedAt: null,
    errorMessage: null,
  })
  await second.resume()
  expect(await atWork(f, attempt)).toMatchObject({ run: { id: run.id }, directory })
  writeFileSync(join(directory, 'after.txt'), 'written under the second service\n')
  f.work.finish(attempt, { summary: 'noted' })
  expect(await f.settled()).toBe('done')

  // The run that was there is the run that ended; nothing was started twice, nothing cancelled.
  const runs = await f.runs('writer')
  expect(runs).toHaveLength(attempt + 1)
  expect(runs[attempt]).toMatchObject({
    id: run.id,
    status: 'done',
    mergeState: 'merged',
    opencodeSessionId: f.deployed.sessionOf(attempt),
    isoWorktreePath: run.isoWorktreePath,
    checkpoints: [
      {
        mountPath: '',
        isolationBase: run.checkpoints.find((c) => c.mountPath === '')!.isolationBase,
      },
    ],
  })
  expect(f.work.count()).toBe(attempt + 1)
  expect(f.deployed.cancelled).toEqual([])
  // Everything the process wrote is in the task, whichever service was there.
  expect(['before.txt', 'between.txt', 'after.txt', 'notes.md'].map(f.inTask)).toEqual([
    'written under the first service\n',
    'written with no service around\n',
    'written under the second service\n',
    '# notes\n- by the process\n',
  ])
  // The workspace goes once the process has ended and its work is merged.
  expect(existsSync(directory)).toBe(false)
}

/** As if the service had died inside one of its own git commands: nobody can say whether that one was carried out. */
async function leaveOneOperationOpen(f: Scene) {
  const { taskExecutionEffects, taskExecutionEffectAttempts, taskExecutionEffectFences } = tablesOf(
    f.db,
  )
  const [attempt] = await f.db
    .select({ id: taskExecutionEffectAttempts.id, effectId: taskExecutionEffectAttempts.effectId })
    .from(taskExecutionEffectAttempts)
    .innerJoin(
      taskExecutionEffects,
      eq(taskExecutionEffects.id, taskExecutionEffectAttempts.effectId),
    )
    .where(
      and(
        eq(taskExecutionEffects.kind, 'isolation-create'),
        eq(taskExecutionEffectAttempts.state, 'succeeded'),
      ),
    )
  await f.db
    .update(taskExecutionEffectAttempts)
    .set({
      state: 'acting',
      settledAt: null,
      applicationEvidence: 'ambiguous',
      receiptJson: null,
    })
    .where(eq(taskExecutionEffectAttempts.id, attempt!.id))
  await f.db
    .update(taskExecutionEffects)
    .set({ state: 'open', settledAt: null, receiptJson: null })
    .where(eq(taskExecutionEffects.id, attempt!.effectId))
  await f.db
    .update(taskExecutionEffectFences)
    .set({ releasedAt: null })
    .where(eq(taskExecutionEffectFences.effectAttemptId, attempt!.id))
}

/** What a node `a` may leave open for a person, and how it does so. */
const gates = {
  review: {
    node: {
      id: 'gate',
      kind: 'review',
      inputSource: { nodeId: 'a', portName: 'summary' },
      title: 'look',
      description: '',
    },
    edges: [edge('a.summary', 'gate.summary')],
    open: (f: Scene, a: number) => f.work.finish(a, { summary: 'a' }),
    status: 'awaiting_review',
  },
  question: {
    node: { id: 'gate', kind: 'clarify', title: 'Clarify me' },
    edges: [
      edge('a.__clarify__', 'gate.questions'),
      edge('gate.answers', 'a.__clarify_response__'),
    ],
    open: (f: Scene, a: number) => f.work.ask(a, [question]),
    status: 'awaiting_human',
  },
} as const

const stop: Ending = (service) => service.stop()
const crash: Ending = (service) => service.loseLease()

describeEachProvider(
  'RFC-370 a hosted process and its files survive a service restart',
  (harness) => {
    const withScene =
      (
        kind: 'agent' | 'script',
        run: (f: Scene) => Promise<void>,
        limits: RestartSceneLimits = {},
      ) =>
      () =>
        withRestartScene(
          harness,
          hostedDeployment,
          {
            agents: { writer: {} },
            defaultNodeRetries: 1,
            ...limits,
            definition: (agent, script) =>
              ({
                $schema_version: 4,
                inputs: [],
                nodes: [
                  kind === 'agent'
                    ? { id: 'writer', kind: 'agent-single', ...agent('writer') }
                    : { id: 'writer', kind: 'script', language: 'bash', script, readonly: false },
                ],
                edges: [],
              }) as unknown as WorkflowDefinition,
          },
          run,
        )

    const endings: readonly (readonly [string, Ending])[] = [
      ['an orderly stop', stop],
      ['a crash or a hand-over to a new release', crash],
    ]
    for (const kind of ['agent', 'script'] as const)
      for (const [ending, end] of endings)
        test(
          `${kind}: after ${ending} the next service adopts the run together with its files`,
          withScene(kind, (f) => acrossRestart(f, end)),
          60_000,
        )

    // A later attempt has a row of its own but works in the directory named after the first one.
    for (const kind of ['agent', 'script'] as const)
      test(
        `${kind}: a second attempt is adopted with its own files`,
        withScene(kind, (f) => acrossRestart(f, stop, 1)),
        60_000,
      )

    test(
      'agent: one that is asked in its session for the answer it has left out is adopted there',
      withScene('agent', async (f) => {
        const first = await f.service()
        await first.start()
        await atWork(f, 0)
        f.deployed.says(0, 'All done.')
        f.work.finish(0, null)
        const asked = await atWork(f, 1)
        expect(f.deployed.sessionOf(1)).toBe(f.deployed.sessionOf(0))
        first.loseLease()

        const second = await f.service()
        expect(await second.recover()).toEqual([f.taskId])
        await second.resume()
        await atWork(f, 1)
        f.work.finish(1, { summary: 'noted' })
        expect(await f.settled()).toBe('done')
        const session = f.deployed.sessionOf(0)
        expect(await f.runs('writer')).toMatchObject([
          { status: 'failed', opencodeSessionId: session },
          { id: asked.run.id, status: 'done', opencodeSessionId: session },
        ])
        expect([f.work.count(), f.deployed.cancelled]).toEqual([2, []])
      }),
      60_000,
    )

    test(
      'so is an agent that has not said yet which session it works in',
      withScene('agent', async (f) => {
        f.deployed.holdSessions()
        const first = await f.service()
        await first.start()
        const { run } = await atWork(f, 0)
        first.loseLease()
        await (await f.service()).start()
        f.deployed.saysItsSession(0)
        f.work.finish(0, { summary: 'noted' })
        expect(await f.settled()).toBe('done')
        expect(await f.runs('writer')).toMatchObject([
          { id: run.id, status: 'done', opencodeSessionId: f.deployed.sessionOf(0) },
        ])
        expect([f.work.count(), f.deployed.cancelled]).toEqual([1, []])
      }),
      60_000,
    )

    const replaced: readonly (readonly [
      string,
      (second: HostedRestartService) => Promise<void>,
    ])[] = [
      [
        'before it had resumed the task',
        async (second) => {
          await second.recover()
          second.loseLease()
        },
      ],
      [
        'just after it had resumed the task',
        async (second) => {
          await second.start()
          await second.stop()
        },
      ],
    ]
    for (const [when, second] of replaced)
      test(
        `a service that is replaced ${when} leaves the process to the one after it`,
        withScene('agent', async (f) => {
          const first = await f.service()
          await first.start()
          const { run, directory } = await atWork(f, 0)
          writeFileSync(join(directory, 'by-process.txt'), 'kept\n')
          await first.stop()
          await second(await f.service())

          const third = await f.service()
          expect(await third.recover()).toEqual([f.taskId])
          await third.resume()
          expect((await atWork(f, 0)).run.id).toBe(run.id)
          f.work.finish(0, { summary: 'noted' })
          expect(await f.settled()).toBe('done')
          expect(f.inTask('by-process.txt')).toBe('kept\n')
          expect([f.work.count(), f.deployed.cancelled]).toEqual([1, []])
        }),
        60_000,
      )

    test(
      'a task that waits for a person keeps its process until that person resumes it',
      withScene('agent', async (f) => {
        const first = await f.service()
        await first.start()
        const { run, directory } = await atWork(f, 0)
        writeFileSync(join(directory, 'by-process.txt'), 'kept\n')
        first.loseLease()
        await leaveOneOperationOpen(f)

        const second = await f.service()
        // The daemon does not go on by itself: a step may have to be repeated, and that is for a person to say.
        expect(await second.recover()).toEqual([])
        await expect(second.resume()).rejects.toThrow('the task was not resumed')
        expect([
          (await f.task()).status,
          (await f.runs('writer')).map((r) => [r.id, r.status]),
        ]).toEqual(['interrupted', [[run.id, 'pending']]])
        await second.resumeByHand()
        expect((await atWork(f, 0)).run.id).toBe(run.id)
        f.work.finish(0, { summary: 'noted' })
        expect(await f.settled()).toBe('done')
        expect(f.inTask('by-process.txt')).toBe('kept\n')
        expect([f.work.count(), f.deployed.cancelled]).toEqual([1, []])
      }),
      60_000,
    )

    // An operation whose outcome nobody knows makes the task stop as well. It is interrupted and has not failed, or the
    // platform would end the agent and its work would be lost.
    for (const [gate, ending, end, isUnknown] of [
      ['review', 'an orderly stop', stop, false],
      ['question', 'a crash or a hand-over to a new release', crash, false],
      ['review', 'a crash or a hand-over to a new release', crash, true],
      ['question', 'an orderly stop', stop, true],
    ] as const)
      test(`an agent at work beside an open ${gate} is taken up when the task goes on, after ${ending}${isUnknown ? ' that left an operation open' : ''}`, async () => {
        const { node, edges, open, status } = gates[gate]
        const spec = {
          agents: { writer: {} },
          definition: (agent: SceneAgent) =>
            definition({
              nodes: [
                { id: 'a', kind: 'agent-single', ...agent('writer') },
                node,
                { id: 'writer', kind: 'agent-single', ...agent('writer') },
              ],
              edges,
            }),
        }
        await withRestartScene(harness, hostedDeployment, spec, async (f) => {
          const first = await f.service()
          await first.start()
          await f.work.started(1)
          const [a, writer] = [await workOf(f, 'a'), await workOf(f, 'writer')]
          const [run] = await f.runs('writer')
          await write(f, writer, { 'by-process.txt': 'kept\n' })
          open(f, a)
          await runIs(f, 'gate', status)
          expect(await f.settled()).toBe(status)
          await end(first)
          if (isUnknown) await leaveOneOperationOpen(f)

          const second = await f.service()
          // The daemon has nothing to go on with before the person has answered.
          expect(await second.recover()).toEqual([])
          expect((await f.task()).status).toBe(isUnknown ? 'interrupted' : status)
          expect((await f.runs('writer')).map((r) => [r.id, r.status])).toEqual([
            [run!.id, 'pending'],
          ])
          await second.resumeByHand()
          await runIs(f, 'writer', 'running')
          f.work.finish(writer, { summary: 'noted' })
          await eventually(
            async () => (await outcomes(f)).writer,
            (runs) => runs?.at(-1) === 'done merged',
            { what: 'the work is in the task', timeoutMs: 20_000 },
          )
          expect(f.inTask('by-process.txt')).toBe('kept\n')
          expect((await f.runs('writer')).map((r) => r.id)).toEqual([run!.id])
          expect([f.work.count(), f.deployed.cancelled]).toEqual([2, []])
        })
      }, 60_000)

    /** The first start of this release: the workspace of the process at work is gone, and the process takes its time. */
    async function untilProcessIsAskedToEnd(f: Scene) {
      f.deployed.holdEnds()
      const first = await f.service()
      await first.start()
      const { run, directory } = await atWork(f, 0)
      await first.stop()
      await removeWorkspace(f, directory)

      const service = await f.service()
      await service.start()
      await eventually(
        async () => f.deployed.cancelled.length,
        (count) => count > 0,
        { what: 'the process is asked to end', timeoutMs: 20_000 },
      )
      await Bun.sleep(400)
      expect(f.work.count()).toBe(1)
      return { run, service }
    }

    for (const kind of ['agent', 'script'] as const)
      test(
        `${kind}: a run whose workspace the release before took away starts again, once its process has ended`,
        withScene(kind, async (f) => {
          const { run } = await untilProcessIsAskedToEnd(f)
          f.deployed.end()
          await write(f, 1, { 'by-process.txt': 'once more\n' })
          f.work.finish(1, { summary: 'noted' })
          expect(await f.settled()).toBe('done')
          expect(f.inTask('by-process.txt')).toBe('once more\n')
          expect(await f.runs('writer')).toMatchObject([
            { id: run.id, status: 'done', opencodeSessionId: f.deployed.sessionOf(1) },
          ])
          expect(f.work.count()).toBe(2)
          expect(new Set(f.deployed.cancelled)).toEqual(new Set(['subtask-0']))
        }),
        60_000,
      )

    // Until 2026-12 nothing ended that wait but the end of the process.
    test(
      'a cancel gets through while a run waits for the process before it',
      withScene('agent', async (f) => {
        const { service } = await untilProcessIsAskedToEnd(f)
        await service.cancel()
        expect(await f.settled()).toBe('canceled')
        // Nobody works on the task any more, or this would wait for it.
        await service.stop()
        expect((await f.runs('writer')).map((r) => r.status)).toEqual(['canceled'])
        expect(f.work.count()).toBe(1)
      }),
      60_000,
    )

    for (const kind of ['agent', 'script'] as const)
      test(
        `${kind}: so does a stop, and the next service goes on waiting`,
        withScene(kind, async (f) => {
          const { run, service } = await untilProcessIsAskedToEnd(f)
          await service.stop()
          f.deployed.end()
          await (await f.service()).start()
          await write(f, 1, { 'by-process.txt': 'once more\n' })
          f.work.finish(1, { summary: 'noted' })
          expect(await f.settled()).toBe('done')
          expect(f.inTask('by-process.txt')).toBe('once more\n')
          expect((await f.runs('writer')).map((r) => [r.id, r.status])).toEqual([[run.id, 'done']])
          expect(f.work.count()).toBe(2)
        }),
        60_000,
      )

    test(
      'an agent that runs out of its time is ended and tried again',
      withScene(
        'agent',
        async (f) => {
          await (await f.service()).start()
          await atWork(f, 0)
          // Nobody ends the first one.
          await atWork(f, 1)
          f.work.finish(1, { summary: 'in time' })
          expect(await f.settled()).toBe('done')
          expect(f.deployed.cancelled).toEqual(['subtask-0'])
          expect((await f.runs('writer')).map((r) => [r.status, r.errorMessage])).toEqual([
            ['failed', 'node-timeout: exceeded 3000ms'],
            ['done', null],
          ])
        },
        { defaultPerNodeTimeoutMs: 3_000 },
      ),
      60_000,
    )

    test(
      'an agent the platform has ended on its own account did not run out of its time',
      withScene(
        'agent',
        async (f) => {
          await (await f.service()).start()
          await atWork(f, 0)
          f.deployed.end(0)
          expect(await f.settled()).toBe('failed')
          expect(await f.runs('writer')).toMatchObject([
            {
              status: 'failed',
              failureCode: 'runtime-result-error',
              errorMessage: expect.stringContaining('cancelled'),
            },
          ])
          expect(f.work.count()).toBe(1)
        },
        { defaultPerNodeTimeoutMs: 60_000 },
      ),
      60_000,
    )

    test(
      'a result the platform does not hand out yet is read by the next service',
      withScene('script', async (f) => {
        const first = await f.service()
        await first.start()
        const { run, directory } = await atWork(f, 0)
        writeFileSync(join(directory, 'by-script.txt'), 'kept\n')
        f.deployed.refuseFiles(new CrewStationApiError(503, 'unavailable', 'try again', {}))
        f.work.finish(0, {})
        await eventually(
          async () => f.deployed.refused(),
          (count) => count > 0,
          { what: 'the service has asked for the result', timeoutMs: 20_000 },
        )
        expect((await f.runs('writer'))[0]).toMatchObject({ id: run.id, status: 'running' })
        await first.stop()

        f.deployed.refuseFiles(null)
        await (await f.service()).start()
        expect(await f.settled()).toBe('done')
        expect(f.inTask('by-script.txt')).toBe('kept\n')
        expect((await f.runs('writer')).map((r) => [r.id, r.status])).toEqual([[run.id, 'done']])
        expect(f.work.count()).toBe(1)
      }),
      60_000,
    )

    test(
      'a script whose result cannot be read is tried again like one that failed',
      withScene('script', async (f) => {
        const service = await f.service()
        await service.start()
        await atWork(f, 0)
        f.deployed.refuseFiles(
          new CrewStationApiError(422, 'too_large', 'the file is too large', {}),
        )
        f.work.finish(0, {})
        await atWork(f, 1)
        f.deployed.refuseFiles(null)
        f.work.finish(1, {})
        expect(await f.settled()).toBe('done')
        const [refused, repeated] = await f.runs('writer')
        expect(refused).toMatchObject({
          status: 'failed',
          failureCode: 'script-result-unavailable',
          errorMessage: expect.stringContaining('the file is too large'),
        })
        expect(repeated).toMatchObject({ status: 'done', failureCode: null })
      }),
      60_000,
    )
  },
)
