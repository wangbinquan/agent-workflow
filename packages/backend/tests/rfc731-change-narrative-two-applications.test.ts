// RFC-731 — a change narrative's generation judged by another application than the one that runs it.
//
// Why this file exists: which generation runs, and how the last one ended, used to live in the memory of the application
// that accepted the request. A second application on the same database (a hosted handover, a provider switch) started a
// second model call for the same task, could cancel nothing, and forgot what its predecessor had left running. The task's
// row now answers for every application. Here whole applications are composed the way the daemon composes one, on one
// database, on both engines, and driven over HTTP; their model runs are held, no model program starts.
//   · design §2.1: requests that reach two applications together start one generation (the conflict is made to happen: a
//     barrier holds all of them between their read of the row and their claim);
//   · design §2.3: any application cancels; the one that runs the model keeps running it, and its result is dropped;
//   · design §2.4: the next application's boot step records what the previous one left, whose late result changes nothing;
//   · design §3: the last generation's end travels with the narrative it did not replace;
//   · design §2.1: no execution authority, or a recovery under way: generating answers 503 and the row stays as it was;
//   · design §2.1 and §2.5: a cleaned-up worktree: the stored narrative is served, generating answers 410.
// The conditional updates themselves are in `rfc731-change-narrative-record.test.ts`, shutdown and switch in
// `rfc731-change-narrative-lifecycle.test.ts`.
import { afterAll, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changeNarrativeStatusSchema, type ChangeNarrativeStatus } from '@agent-workflow/shared'
import { selectExecutionInitialization } from '@/bootstrap/executionInitialization'
import { standaloneSelections } from '@/bootstrap/standalone'
import { composeLocalExecutionAuthority } from '@/modules/system-operations/composition'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createSession } from './helpers/auth/sessionStore'
import {
  changesBarrier,
  GOOD_OUTPUT,
  holdingNarrativeFamilySelection,
  narrativeRow,
  seedNarrativeRow,
  seedNarrativeTask,
  settleAfterCase,
  storedNarrative,
} from './helpers/changeNarrativeFixture'
import { describeEachProvider } from './helpers/eachProvider'
import {
  registerProviderHttpApplicationLifetime,
  type ProviderHttpApplicationInput,
} from './helpers/providerHttpApplication'
import { useScopedEnv } from './helpers/scopedEnv'
import { createStandbyExecutionAuthority } from './helpers/standbyExecutionAuthority'
import { createUser } from './helpers/userFixture'

const TOKEN = 'd'.repeat(64)
/** Composing whole applications takes longer than the default on a busy machine. */
const CASE_MS = 60_000
const scopedEnv = useScopedEnv()
const open = registerProviderHttpApplicationLifetime()
// The applications restore their configuration files when the lifetime disposes them after each case, so the homes go
// only after the last case.
const HOMES: string[] = []
afterAll(() => {
  for (const home of HOMES) rmSync(home, { recursive: true, force: true })
})

interface Answer {
  readonly status: number
  /** null: an empty body. */
  readonly body: Record<string, unknown> | null
}

describeEachProvider('RFC-731 the change narrative across applications on one database', (h) => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aw-rfc731-apps-'))
    HOMES.push(home)
    scopedEnv.set('AGENT_WORKFLOW_HOME', home)
  })

  /** One application on the case's database, its narrative runs held. */
  async function openApplication(
    options: {
      readonly ignoreAbort?: boolean
      readonly barrier?: ReturnType<typeof changesBarrier>
      readonly executionAuthority?: ProviderHttpApplicationInput['executionAuthority']
    } = {},
  ) {
    const { barrier, executionAuthority } = options
    const model = holdingNarrativeFamilySelection({ ignoreAbort: options.ignoreAbort ?? false })
    const application = await open(h.applicationBinding, {
      token: TOKEN,
      dbVersion: 1,
      appHome: home,
      ...(executionAuthority === undefined ? {} : { executionAuthority }),
      deploymentSelections: {
        ...standaloneSelections({ appHome: home }),
        ...(barrier === undefined ? {} : { repositoryRevisionContent: barrier }),
        systemAgentRunFamily: model.selection,
      },
    })
    const work = application.applicationWork
    settleAfterCase(h.db, {
      held: barrier === undefined ? [model] : [model, barrier],
      work: [work],
    })
    const request = async (
      method: 'GET' | 'POST',
      taskId: string,
      suffix: '' | '/cancel',
      token: string,
    ): Promise<Answer> => {
      const res = await application.app.request(`/api/tasks/${taskId}/change-narrative${suffix}`, {
        method,
        headers: { Authorization: `Bearer ${token}` },
      })
      const text = await res.text()
      return {
        status: res.status,
        body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
      }
    }
    return {
      model,
      work,
      read: (taskId: string, token = TOKEN) => request('GET', taskId, '', token),
      generate: (taskId: string, token = TOKEN) => request('POST', taskId, '', token),
      cancel: (taskId: string, token = TOKEN) => request('POST', taskId, '/cancel', token),
      /** The application's boot step, as the daemon's lifecycle program runs it. */
      async bootStep() {
        const step = application.lifecycleSteps['change-narrative-interrupt']
        if (typeof step !== 'function') throw new Error('change-narrative-interrupt not composed')
        await step()
      },
      /** Let the held model answer and wait until everything this application had accepted has ended. */
      async finishRuns() {
        model.release()
        expect(await work.drain(Date.now() + 10_000)).toEqual({ drained: true })
      },
    }
  }

  test(
    'two applications, four requests at once: one generation; all answer its start time',
    async () => {
      const barrier = changesBarrier(4)
      const a = await openApplication({ barrier })
      const b = await openApplication({ barrier })
      const { id } = await seedNarrativeTask(h.db)

      const answers = await Promise.all([
        a.generate(id),
        b.generate(id),
        a.generate(id),
        b.generate(id),
      ])
      // The model is still held: an earlier end would let a late request start a second generation rightfully.
      await Promise.race([a.model.entered, b.model.entered])
      const running = await narrativeRow(h.db, id)
      expect(running).toMatchObject({ attemptState: 'running', attemptFinishedAt: null })
      const accepted = {
        status: 202,
        body: { status: 'generating', startedAt: running!.attemptStartedAt },
      }
      expect(answers).toEqual([accepted, accepted, accepted, accepted])

      await a.finishRuns()
      await b.finishRuns()
      const requests = [...a.model.requests, ...b.model.requests]
      expect(requests).toHaveLength(1)
      const ended = await narrativeRow(h.db, id)
      expect(ended).toMatchObject({ attemptId: running!.attemptId, attemptState: 'done' })
      expect(requests[0]!.observationDemand?.originalAttempt).toBe(running!.attemptId)
      for (const application of [a, b]) {
        expect(await application.read(id)).toMatchObject({
          status: 200,
          body: { status: 'ready', narrative: { overview: GOOD_OUTPUT.overview } },
        })
      }
    },
    CASE_MS,
  )

  test(
    "B cancels what A runs: 204 and canceled at once; A's signal is not aborted, its result never appears",
    async () => {
      const a = await openApplication()
      const b = await openApplication()
      const { id } = await seedNarrativeTask(h.db)
      expect((await a.generate(id)).status).toBe(202)
      await a.model.entered

      expect(await b.cancel(id)).toEqual({ status: 204, body: null })
      const canceled = await narrativeRow(h.db, id)
      expect(canceled).toMatchObject({ attemptState: 'canceled', narrativeJson: null })
      const status = {
        status: 200,
        body: { status: 'canceled', at: canceled!.attemptFinishedAt },
      }
      expect(await a.read(id)).toEqual(status)
      expect(await b.read(id)).toEqual(status)
      // Only the application that runs a model call can stop it: A's runs on, and its answer comes too late.
      expect(a.model.signal(0).aborted).toBe(false)

      await a.finishRuns()
      expect(await narrativeRow(h.db, id)).toEqual(canceled)
      expect(await a.read(id)).toEqual(status)
      expect(await b.read(id)).toEqual(status)
    },
    CASE_MS,
  )

  test(
    "A stops mid-run without settling; B's boot step records interrupted; A's late result changes nothing; retry runs in B",
    async () => {
      const a = await openApplication({ ignoreAbort: true })
      const b = await openApplication()
      const { id } = await seedNarrativeTask(h.db)
      expect((await a.generate(id)).status).toBe(202)
      await a.model.entered
      a.work.close('daemon-shutdown')
      expect(a.model.signal(0).aborted).toBe(true)
      const left = await narrativeRow(h.db, id)
      expect(left).toMatchObject({ attemptState: 'running' })

      await b.bootStep()
      const interrupted = await narrativeRow(h.db, id)
      expect(interrupted).toEqual({
        ...left!,
        attemptState: 'interrupted',
        attemptFinishedAt: expect.any(Number),
      })
      expect(await b.read(id)).toEqual({
        status: 200,
        body: { status: 'interrupted', at: interrupted!.attemptFinishedAt },
      })

      await a.finishRuns()
      expect(await narrativeRow(h.db, id)).toEqual(interrupted)

      expect((await b.generate(id)).status).toBe(202)
      await b.model.entered
      const retried = await narrativeRow(h.db, id)
      expect(retried).toMatchObject({ attemptState: 'running', attemptFinishedAt: null })
      expect(retried!.attemptId).not.toBe(interrupted!.attemptId)
      await b.finishRuns()
      const ready = await b.read(id)
      expect(ready).toMatchObject({
        status: 200,
        body: { status: 'ready', narrative: { overview: GOOD_OUTPUT.overview } },
      })
      expect(ready.body).not.toHaveProperty('lastAttempt')
      expect([a.model.requests.length, b.model.requests.length]).toEqual([1, 1])
    },
    CASE_MS,
  )

  test(
    'cancel answers 204 with nothing running and without a row, repeated too',
    async () => {
      const { read, cancel } = await openApplication()
      const none = await seedNarrativeTask(h.db)
      const finished = await seedNarrativeTask(h.db)
      const before = await seedNarrativeRow(h.db, { taskId: finished.id })
      for (const { id } of [none, none, finished, finished]) {
        expect(await cancel(id)).toEqual({ status: 204, body: null })
      }
      // No row was made: a task nothing was generated for still says so.
      expect(await narrativeRow(h.db, none.id)).toBeNull()
      expect(await read(none.id)).toMatchObject({
        status: 404,
        body: { code: 'narrative-not-found' },
      })
      expect(await narrativeRow(h.db, finished.id)).toEqual(before)
    },
    CASE_MS,
  )

  test(
    'the narrative with the last generation that did not replace it: GET says ready and how that one ended',
    async () => {
      const { read } = await openApplication()
      const failure = {
        code: 'narrative-run-timeout',
        message: 'narrative agent run failed: timeout',
      }
      for (const attemptState of ['failed', 'interrupted', 'canceled'] as const) {
        const { id } = await seedNarrativeTask(h.db)
        const failed = attemptState === 'failed'
        await seedNarrativeRow(h.db, {
          taskId: id,
          attemptState,
          narrativeJson: JSON.stringify(storedNarrative()),
          attemptFinishedAt: 3_000,
          attemptErrorCode: failed ? failure.code : null,
          attemptError: failed ? failure.message : null,
        })
        const answered = await read(id)
        expect(answered).toEqual({
          status: 200,
          body: {
            status: 'ready',
            narrative: storedNarrative(),
            lastAttempt: { outcome: attemptState, ...(failed ? failure : {}), at: 3_000 },
          },
        })
        // The page parses the answer with this schema.
        expect(changeNarrativeStatusSchema.parse(answered.body)).toEqual(
          answered.body as unknown as ChangeNarrativeStatus,
        )
      }
    },
    CASE_MS,
  )

  test(
    'an observer reads the status and is refused generating and canceling',
    async () => {
      const { model, read, generate, cancel } = await openApplication()
      const person = (username: string) =>
        createUser(h.db, {
          username,
          displayName: username,
          role: 'user',
          password: 'pw12345678',
        })
      const ownerId = (await person('rfc731-owner')).id
      const observer = await person('rfc731-observer')
      const task = await seedNarrativeTask(h.db, { task: { ownerUserId: ownerId } })
      const addedAt = Date.now()
      await h.db.insert(tablesOf(h.db).taskCollaborators).values([
        { taskId: task.id, userId: ownerId, role: 'owner', addedBy: ownerId, addedAt },
        { taskId: task.id, userId: observer.id, role: 'observer', addedBy: ownerId, addedAt },
      ])
      const sessionOf = async (userId: string) => (await createSession({ db: h.db, userId })).token
      const observerToken = await sessionOf(observer.id)
      const running = await seedNarrativeRow(h.db, { taskId: task.id, attemptState: 'running' })

      expect(await read(task.id, observerToken)).toEqual({
        status: 200,
        body: { status: 'generating', startedAt: running.attemptStartedAt },
      })
      const refused = { status: 403, body: { code: 'task-observer-read-only' } }
      expect(await generate(task.id, observerToken)).toMatchObject(refused)
      expect(await cancel(task.id, observerToken)).toMatchObject(refused)
      expect(await narrativeRow(h.db, task.id)).toEqual(running)
      expect(model.requests).toHaveLength(0)

      // The same request from the task's owner goes through.
      expect((await cancel(task.id, await sessionOf(ownerId))).status).toBe(204)
      expect(await narrativeRow(h.db, task.id)).toMatchObject({ attemptState: 'canceled' })
    },
    CASE_MS,
  )

  test(
    'without execution authority generating answers 503 execution-standby and the row is unchanged; canceling works',
    async () => {
      const { model, read, generate, cancel } = await openApplication({
        executionAuthority: createStandbyExecutionAuthority({ reason: 'lease-held-elsewhere' }),
      })
      const none = await seedNarrativeTask(h.db)
      const finished = await seedNarrativeTask(h.db)
      const generating = await seedNarrativeTask(h.db)
      const done = await seedNarrativeRow(h.db, { taskId: finished.id })
      const running = await seedNarrativeRow(h.db, {
        taskId: generating.id,
        attemptState: 'running',
      })
      for (const { id } of [none, finished, generating]) {
        expect(await generate(id)).toMatchObject({
          status: 503,
          body: { code: 'execution-standby', details: { reason: 'lease-held-elsewhere' } },
        })
      }
      expect(await narrativeRow(h.db, none.id)).toBeNull()
      expect(await narrativeRow(h.db, finished.id)).toEqual(done)
      expect(await narrativeRow(h.db, generating.id)).toEqual(running)
      expect(model.requests).toHaveLength(0)

      expect(await cancel(generating.id)).toEqual({ status: 204, body: null })
      expect(await narrativeRow(h.db, generating.id)).toEqual({
        ...running,
        attemptState: 'canceled',
        attemptFinishedAt: expect.any(Number),
      })
      expect(await read(finished.id)).toEqual({
        status: 200,
        body: { status: 'ready', narrative: storedNarrative() },
      })
    },
    CASE_MS,
  )

  test(
    'while the instance recovers generating answers 503 and the row is unchanged',
    async () => {
      const recovery = Promise.withResolvers<void>()
      const selected = selectExecutionInitialization({
        ...composeLocalExecutionAuthority(),
        start() {},
      })
      await selected.initialize(() => recovery.promise)
      const { model, generate } = await openApplication({ executionAuthority: selected.authority })
      const { id } = await seedNarrativeTask(h.db)
      const before = await seedNarrativeRow(h.db, { taskId: id })
      expect(await generate(id)).toMatchObject({
        status: 503,
        body: {
          code: 'execution-standby',
          details: { reason: 'execution-recovery-in-progress' },
        },
      })
      expect(await narrativeRow(h.db, id)).toEqual(before)
      expect(model.requests).toHaveLength(0)

      // The recovery was the only thing in the way.
      recovery.resolve()
      await selected.authority.whenActive()
      expect((await generate(id)).status).toBe(202)
      await model.entered
      expect(await narrativeRow(h.db, id)).toMatchObject({
        attemptState: 'running',
        narrativeJson: before.narrativeJson,
      })
    },
    CASE_MS,
  )

  test(
    'a finished task whose worktree is gone: GET 200, POST 410',
    async () => {
      const { model, read, generate } = await openApplication()
      const task = await seedNarrativeTask(h.db, { task: { status: 'done', finishedAt: 2 } })
      const before = await seedNarrativeRow(h.db, { taskId: task.id })
      rmSync(task.worktreePath, { recursive: true, force: true })
      const ready = {
        status: 200,
        body: { status: 'ready', narrative: storedNarrative() },
      }
      expect(await read(task.id)).toEqual(ready)
      expect(await generate(task.id)).toMatchObject({
        status: 410,
        body: { code: 'task-worktree-missing' },
      })
      expect(await narrativeRow(h.db, task.id)).toEqual(before)
      expect(await read(task.id)).toEqual(ready)
      expect(model.requests).toHaveLength(0)
    },
    CASE_MS,
  )
})
