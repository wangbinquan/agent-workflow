// RFC-711 — task-execution's runtime state belongs to its owners: the review mutation queue and the driver heartbeats
// to the application, the in-flight script dependency builds to the deployment profile (RFC-294 S20, seventh family:
// task-execution; plan §7.1 AC-15).
//
// Why this file exists: before RFC-711 the three were module state, so every application of one process shared them —
// the SQLite test pool composes many applications per process, and an RFC-349 provider switch composes a candidate
// application on the target database next to the frozen source on the source database, both over one home. Here whole
// applications are composed the way the daemon composes one (`composeDaemonApplication` through the test entry), from
// one profile's whole selections, on two databases holding the same task id, on both engines:
// · one application, several entries share its queue: holding the bundle's queue holds that application's review
//   comment (HTTP, through the HTTP composition's participant bindings), its decision (the bundle's command), its cancel
//   (HTTP) and its driver attach (the provider runtime's port) on the task; the other application's same entries on the
//   same task id go through, and the held ones finish in FIFO order once the queue is let go; the engine's terminal
//   cancel of a real drive (a one-node bash script stopped through the runtime registry) waits in the same queue — the
//   node settles, the task stays `running` and its driver attached until the holder lets go (implementation gate, A5);
// · heartbeats: each application ticks its own owner row; a fenced tick aborts only that driver
//   (`task-execution-stale-owner`) and stops its timer even if the driver never releases (RFC-396 incident);
//   an application's terminal stop stops every
//   heartbeat its port still holds (a driver that never released included), and only its own;
// · script dependency builds: one profile handed to two applications installs one hash once (the families of both
//   applications join one in-flight build); two profiles composed separately install separately;
// · the instances themselves (no database): two queues share nothing and one keeps HEAD's FIFO and first-issued
//   ordering; two build tables share nothing and one keeps HEAD's join, cache hit, install failure and lost-publish
//   semantics (no test covered the last one before RFC-711). RFC-746 changed what follows when the target already exists
//   without a record: until then the publish was refused, that time and every time after it; now the new one takes its place.
// The wiring guard is `rfc711-task-execution-runtime-instance-boundary.test.ts` (sources only, in the read-only pool).
import { afterAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { and, eq, sql } from 'drizzle-orm'
import type { Hono } from 'hono'
import { ulid } from 'ulid'
import { standaloneSelections } from '@/bootstrap/standalone'
import type { DeploymentSelections } from '@/bootstrap/deploymentProfile'
import type { SchedulerDriverPort } from '@/modules/task-execution/public/commands'
import type { TaskRunFamilyBinding } from '@/modules/task-execution/application/ports/taskRunSelection'
import type { TaskScriptRunFamily } from '@/modules/task-execution/application/ports/taskScriptRunFamily'
import { encodeLineageSlotPath } from '@/modules/task-execution/domain/executionIntent'
import { createTaskReviewMutationQueue } from '@/modules/task-execution/infrastructure/reviewMutationQueue'
import {
  createScriptDepsBuilds,
  ensureScriptDepsEnv,
} from '@/modules/task-execution/infrastructure/local/scriptDepsEnv'
import { ScriptDepsInstallError } from '@/modules/task-execution/application/ports/taskScriptRunFamily'
import * as intervalTimer from '@/platform/background/intervalTimer'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'
import {
  agentFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { DOC, REVIEW, REVIEW_OWNER, reviewDefinition } from './helpers/reviewDecisionFixture'
import {
  registerProviderHttpApplicationLifetime,
  type ProviderHttpApplication,
} from './helpers/providerHttpApplication'
import { useScopedSpy } from './helpers/scopedSpy'
import { forgetAttachedDrivers } from './helpers/taskExecutionModule'

const TOKEN = 'rfc711-two-applications-token'
const BODY = '# Design v1\n\norder_status is needed\n'
const HEARTBEAT_OWNER = 'task-execution.owner-heartbeat'
const EMPTY = { $schema_version: 5, inputs: [], nodes: [], edges: [] }
const open = registerProviderHttpApplicationLifetime()
const scopedSpies = useScopedSpy()
// The applications restore their configuration files when the lifetime disposes them after each case, so the homes go
// only after the last case.
const HOMES: string[] = []
afterAll(() => {
  for (const home of HOMES) rmSync(home, { recursive: true, force: true })
})
const newHome = (label: string) => {
  const home = mkdtempSync(join(tmpdir(), `aw-rfc711-${label}-`))
  HOMES.push(home)
  return home
}

/** Settles to `'pending'` if the promise has not settled after the event loop drained a few times. */
async function stateOf(promise: Promise<unknown>): Promise<'pending' | 'settled'> {
  let settled = false
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  )
  for (let turn = 0; turn < 25; turn += 1) await Bun.sleep(2)
  return settled ? 'settled' : 'pending'
}
const turns = async () => {
  for (let turn = 0; turn < 25; turn += 1) await Bun.sleep(2)
}

async function req(app: Hono, path: string, body?: unknown): Promise<Response> {
  return await app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}
const decide = (app: Hono, reviewRunId: string) =>
  req(app, `/api/reviews/${reviewRunId}/decision`, { decision: 'approved', reviewIteration: 0 })
const comment = (app: Hono, reviewRunId: string) =>
  req(app, `/api/reviews/${reviewRunId}/comments`, {
    anchor: {
      sectionPath: '# Design v1',
      paragraphIdx: 0,
      offsetStart: 0,
      offsetEnd: 12,
      selectedText: 'order_status',
      contextBefore: '',
      contextAfter: '',
      occurrenceIndex: 1,
    },
    commentText: 'needs polishing',
  })
const cancel = (app: Hono, taskId: string) => req(app, `/api/tasks/${taskId}/cancel`)
const outcome = async (response: Promise<Response>) => {
  const settled = await response
  const body = (await settled.json()) as { code?: string; ok?: boolean; status?: string }
  return { status: settled.status, code: body.code ?? null }
}

interface RoundIds {
  readonly taskId: string
  readonly agentRunId: string
  readonly reviewRunId: string
  readonly docVersionId: string
}

/**
 * One `awaiting_review` round with the given ids (the shape of `seedReviewRound`): the provider switch copies the
 * source's rows to the target, so both databases hold the same task, node runs and document version; the body file lives
 * once in the shared home.
 */
async function seedRound(db: PersistenceDb, ids: RoundIds, appHome: string): Promise<void> {
  const { users, docVersions } = tablesOf(db)
  await db
    .insert(users)
    .values({
      id: REVIEW_OWNER,
      username: REVIEW_OWNER,
      displayName: REVIEW_OWNER,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .onConflictDoNothing()
  const agentName = `doc-${ids.taskId}`
  const definition = reviewDefinition(agentName)
  await agentFixture(db, {
    id: `agent-${ids.taskId}`,
    name: agentName,
    description: '',
    outputs: JSON.stringify(['docpath']),
    permission: '{}',
    skills: '[]',
    frontmatterExtra: '{}',
    bodyMd: '',
  })
  const workflowId = `wf_${ids.taskId}`
  await workflowFixture(db, {
    id: workflowId,
    name: 'rfc711-review',
    description: '',
    definition: JSON.stringify(definition),
    version: 1,
    schemaVersion: 2,
  })
  await taskFixture(db, {
    id: ids.taskId,
    name: 'rfc711-review',
    workflowId,
    workflowSnapshot: JSON.stringify(definition),
    repoPath: appHome,
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${ids.taskId}`,
    status: 'awaiting_review',
    inputs: '{}',
    startedAt: Date.now(),
    ownerUserId: REVIEW_OWNER,
    executionLineageId: ids.taskId,
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: ids.taskId, workflowRevision: null },
    ]),
  })
  await nodeRunFixture(db, {
    id: ids.agentRunId,
    taskId: ids.taskId,
    nodeId: DOC,
    status: 'done',
    retryIndex: 0,
    iteration: 0,
    startedAt: Date.now() - 1000,
    finishedAt: Date.now() - 900,
  })
  await nodeRunOutputFixture(db, {
    nodeRunId: ids.agentRunId,
    portName: 'docpath',
    content: BODY,
  })
  await nodeRunFixture(db, {
    id: ids.reviewRunId,
    taskId: ids.taskId,
    nodeId: REVIEW,
    status: 'awaiting_review',
    retryIndex: 0,
    iteration: 0,
    reviewIteration: 0,
    startedAt: Date.now() - 50,
  })
  const bodyPath = `doc_versions/${ids.docVersionId}.md`
  mkdirSync(join(appHome, 'doc_versions'), { recursive: true })
  writeFileSync(join(appHome, bodyPath), BODY)
  await insertOne(db, docVersions, {
    id: ids.docVersionId,
    taskId: ids.taskId,
    reviewNodeId: REVIEW,
    reviewNodeRunId: ids.reviewRunId,
    sourceNodeId: DOC,
    sourcePortName: 'docpath',
    versionIndex: 1,
    reviewIteration: 0,
    ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', bodyPath)),
    commentsJson: '[]',
    decision: 'pending',
    createdAt: Date.now(),
  })
}

/** A drive that stays in the engine until its signal aborts or the case lets it go. */
function heldScheduler() {
  const drives = new Map<string, { readonly signal: AbortSignal; readonly finish: () => void }>()
  const entered = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const arrival = (taskId: string) => {
    let waiting = entered.get(taskId)
    if (waiting === undefined) {
      waiting = Promise.withResolvers<void>()
      entered.set(taskId, waiting)
    }
    return waiting
  }
  const port: SchedulerDriverPort = {
    async drive(request) {
      await new Promise<void>((resolve) => {
        drives.set(request.taskId, { signal: request.signal, finish: resolve })
        arrival(request.taskId).resolve()
        if (request.signal.aborted) resolve()
        else request.signal.addEventListener('abort', () => resolve(), { once: true })
      })
    },
    async cancelChild() {},
    async resumeChild() {},
    isTaskActive: () => false,
  }
  return {
    port,
    entered: (taskId: string) => arrival(taskId).promise,
    signal: (taskId: string) => drives.get(taskId)!.signal,
    finish: (taskId: string) => drives.get(taskId)?.finish(),
  }
}

/** Every owner heartbeat started from here on: its tick (called by hand) and whether it was stopped. */
function captureHeartbeats() {
  const started: { readonly tick: () => void; stopped: boolean }[] = []
  const original = intervalTimer.startInterval
  scopedSpies.spy(intervalTimer, 'startInterval').mockImplementation((input) => {
    if (input.owner !== HEARTBEAT_OWNER) return original(input)
    const entry = { tick: input.tick, stopped: false }
    started.push(entry)
    return Object.freeze({
      owner: input.owner,
      stop() {
        entry.stopped = true
      },
      unref() {},
    })
  })
  return started
}

/** A Python stand-in: answers `--version`, records each install and builds (or refuses) the target. */
function stubInterpreter(dir: string, mode: 'install' | 'refuse', delayMs = 150) {
  const log = join(dir, 'installs.log')
  const path = join(dir, `python-${mode}`)
  const body =
    mode === 'install'
      ? 'mkdir -p "$target" && echo "x = 1" > "$target/pkg.py" && exit 0'
      : 'echo "ERROR: No matching distribution found for pkg==1.0" >&2; exit 1'
  writeFileSync(
    path,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi',
      'target=""; prev=""',
      'for a in "$@"; do if [ "$prev" = "--target" ]; then target="$a"; fi; prev="$a"; done',
      `echo "$target" >> "${log}"`,
      `sleep ${(delayMs / 1000).toFixed(3)}`,
      body,
      '',
    ].join('\n'),
  )
  chmodSync(path, 0o755)
  return {
    path,
    installs: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
  }
}

/** The script family a drive of an application composed from `selections` gets (its task run selection's). */
async function scriptFamilyOf(
  selections: DeploymentSelections,
  appHome: string,
): Promise<TaskScriptRunFamily> {
  const selected = selections.taskRunSelection
  const configuration = selected.configurationFor({
    appHome,
    taskId: `t_${ulid()}`,
  } as Parameters<typeof selected.configurationFor>[0])
  return await selected.runs.taskScriptRunsFor({ configuration } as unknown as TaskRunFamilyBinding)
}
async function ensureThrough(
  pending: Promise<TaskScriptRunFamily>,
  appHome: string,
  interpreter: string,
  specs: readonly string[],
) {
  const family = await pending
  const resolved = await family.resolveInterpreter('python', { python: interpreter })
  if (resolved === null) throw new Error('rfc711: the stub interpreter did not resolve')
  return await family.ensureDependencies({
    contentHomeRef: appHome,
    language: 'python',
    interpreter: family.dependencyInterpreter(resolved),
    specs,
    timeoutMs: 30_000,
  })
}

describeEachProvider(
  'RFC-711 task-execution runtime across applications on two databases',
  (h) => {
    const compose = (
      harness: ProviderDatabaseHarness,
      selections: DeploymentSelections,
      appHome: string,
      schedulerDriver?: SchedulerDriverPort,
    ): Promise<ProviderHttpApplication> =>
      open(harness.applicationBinding, {
        token: TOKEN,
        dbVersion: 1,
        appHome,
        configPath: join(appHome, 'config.json'),
        deploymentSelections: selections,
        ...(schedulerDriver === undefined ? {} : { schedulerDriver }),
      })

    test('holding A’s queue holds A’s comment, decision, cancel and attach on the task, not B’s on the same task id', async () => {
      const home = newHome('queue')
      const ids: RoundIds = {
        taskId: `t_${ulid()}`,
        agentRunId: ulid(),
        reviewRunId: ulid(),
        docVersionId: ulid(),
      }
      await seedRound(h.db, ids, home)
      await seedRound(h.database(1).db, ids, home)
      // One profile handed to both applications (the provider-switch shape: source on database 0, candidate on 1).
      const profile = standaloneSelections({ appHome: home })
      const a = await compose(h, profile, home)
      const b = await compose(h.database(1), profile, home)
      const queueA = a.runtime.taskExecutionModules.reviewMutationQueue
      const queueB = b.runtime.taskExecutionModules.reviewMutationQueue
      expect(queueA).not.toBe(queueB)
      const held = Promise.withResolvers<void>()
      const holding = queueA.run(ids.taskId, () => held.promise)
      await queueB.run(ids.taskId, async () => {})
      // A's entries (the bundle's decision command, the HTTP composition's comment route, the cancel and the provider
      // runtime's attach), issued in this order, all wait behind the holder.
      const aComment = outcome(comment(a.app, ids.reviewRunId))
      await turns()
      const aDecision = outcome(decide(a.app, ids.reviewRunId))
      await turns()
      const aCancel = outcome(cancel(a.app, ids.taskId))
      await turns()
      const aAttach = a.runtime.taskExecution.driverLifecycle.attach({
        taskId: ids.taskId,
        intentId: `intent-${ulid()}`,
        controller: new AbortController(),
      })
      for (const pending of [aComment, aDecision, aCancel, aAttach])
        expect(await stateOf(pending)).toBe('pending')
      try {
        // B's entries on the same task id, on its own database, do not wait for A's queue.
        const bComment = await outcome(comment(b.app, ids.reviewRunId))
        const bDecision = await outcome(decide(b.app, ids.reviewRunId))
        const bCancel = await outcome(cancel(b.app, ids.taskId))
        const bAttach = await b.runtime.taskExecution.driverLifecycle.attach({
          taskId: ids.taskId,
          intentId: `intent-${ulid()}`,
          controller: new AbortController(),
        })
        expect(bComment).toEqual({ status: 201, code: null })
        expect(bDecision).toEqual({ status: 200, code: null })
        expect(bCancel.status).toBe(200)
        expect(bAttach).toEqual({ kind: 'not-attached' })
        for (const pending of [aComment, aDecision, aCancel, aAttach])
          expect(await stateOf(pending)).toBe('pending')
        // Once A's queue lets go, A's entries finish as B's did (comment, decision, cancel, then a refused attach).
        held.resolve()
        await holding
        expect(await aComment).toEqual(bComment)
        expect(await aDecision).toEqual(bDecision)
        expect(await aCancel).toEqual(bCancel)
        expect(await aAttach).toEqual({ kind: 'not-attached' })
      } finally {
        held.resolve()
      }
      await queueA.run(ids.taskId, async () => {})
      const statusOf = async (db: PersistenceDb) => {
        const { tasks } = tablesOf(db)
        return (
          await db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, ids.taskId))
        )[0]?.status
      }
      expect(await statusOf(h.db)).toBe('canceled')
      expect(await statusOf(h.database(1).db)).toBe('canceled')
    })

    test('holding an application’s queue holds its engine’s terminal cancel of a real drive', async () => {
      // The engine's terminal write (`cancelTaskRun` through the drive options' review mutation) is the one consumer no
      // HTTP entry reaches. A drive handed a queue of its own writes `canceled` and stops while the holder still holds.
      const home = newHome('engine')
      const a = await compose(h, standaloneSelections({ appHome: home }), home)
      const workflowId = ulid()
      await workflowFixture(h.db, {
        id: workflowId,
        name: `rfc711-${workflowId}`,
        definition: JSON.stringify({
          ...EMPTY,
          nodes: [
            { id: 'slow', kind: 'script', language: 'bash', script: 'sleep 30', readonly: false },
          ],
        }),
        version: 1,
        visibility: 'public',
      })
      const response = await req(a.app, '/api/tasks', {
        workflowId,
        name: 'rfc711 engine',
        scratch: true,
        inputs: {},
      })
      expect(response.status).toBe(201)
      const taskId = ((await response.json()) as { id: string }).id
      const { tasks, nodeRuns } = tablesOf(h.db)
      const taskStatus = async () =>
        (await h.db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)))[0]
          ?.status
      const nodeStatus = async () =>
        (
          await h.db
            .select({ status: nodeRuns.status })
            .from(nodeRuns)
            .where(eq(nodeRuns.taskId, taskId))
        )[0]?.status
      const until = async (reached: () => Promise<boolean> | boolean, what: string) => {
        for (let turn = 0; turn < 1_000; turn += 1) {
          if (await reached()) return
          await Bun.sleep(10)
        }
        throw new Error(`rfc711: ${what} never happened`)
      }
      await until(async () => (await nodeStatus()) === 'running', 'the script node running')
      const registry = a.runtime.taskExecution.executionModule.runtimeRegistry
      const token = registry.tokenForTask(taskId)
      expect(token).not.toBeNull()
      const queue = a.runtime.taskExecutionModules.reviewMutationQueue
      const held = Promise.withResolvers<void>()
      const holding = queue.run(taskId, () => held.promise)
      try {
        const stopped = registry.awaitStopped(registry.requestStop(token!, { kind: 'user' }))
        // The script is killed and its node settles; the engine's terminal write waits behind the holder, so the task is
        // still `running` and the driver neither stopped nor released.
        await until(async () => (await nodeStatus()) === 'canceled', 'the script node canceled')
        expect(await stateOf(stopped)).toBe('pending')
        expect(await taskStatus()).toBe('running')
        expect(registry.hasTask(taskId)).toBe(true)
        held.resolve()
        await holding
        await stopped
      } finally {
        held.resolve()
      }
      await until(async () => (await taskStatus()) === 'canceled', 'the task canceled')
      await until(() => !registry.hasTask(taskId), 'the driver settled')
    }, 60_000)

    test('heartbeats: each application ticks its own owner; a fence aborts only its driver; an application stop stops its own', async () => {
      const heartbeats = captureHeartbeats()
      const home = newHome('heartbeat')
      const scheduler = heldScheduler()
      const profile = standaloneSelections({ appHome: home })
      const a = await compose(h, profile, home, scheduler.port)
      const b = await compose(h.database(1), profile, home, scheduler.port)
      const launch = async (app: ProviderHttpApplication, db: PersistenceDb) => {
        const workflowId = ulid()
        await workflowFixture(db, {
          id: workflowId,
          name: `rfc711-${workflowId}`,
          definition: JSON.stringify(EMPTY),
          version: 1,
          visibility: 'public',
        })
        const response = await req(app.app, '/api/tasks', {
          workflowId,
          name: 'rfc711 heartbeat',
          scratch: true,
          inputs: {},
        })
        expect(response.status).toBe(201)
        const taskId = ((await response.json()) as { id: string }).id
        await scheduler.entered(taskId)
        return taskId
      }
      const taskA = await launch(a, h.db)
      const taskB = await launch(b, h.database(1).db)
      expect(heartbeats).toHaveLength(2)
      const [beatA, beatB] = heartbeats as [(typeof heartbeats)[0], (typeof heartbeats)[0]]
      const ownerOf = async (db: PersistenceDb, taskId: string) => {
        const { taskExecutionOwners } = tablesOf(db)
        return (
          await db
            .select({
              epoch: taskExecutionOwners.epoch,
              state: taskExecutionOwners.state,
              lastHeartbeatAt: taskExecutionOwners.lastHeartbeatAt,
            })
            .from(taskExecutionOwners)
            .where(eq(taskExecutionOwners.taskId, taskId))
        )[0]
      }
      const ownerA = await ownerOf(h.db, taskA)
      const ownerB = await ownerOf(h.database(1).db, taskB)
      expect(ownerA?.state).toBe('claimed')
      expect(ownerB?.state).toBe('claimed')
      // A's tick refreshes A's owner row only.
      beatA.tick()
      await turns()
      expect((await ownerOf(h.db, taskA))?.lastHeartbeatAt).not.toBe(ownerA?.lastHeartbeatAt)
      expect((await ownerOf(h.database(1).db, taskB))?.lastHeartbeatAt).toBe(
        ownerB?.lastHeartbeatAt,
      )
      // A newer epoch fences A. A remote cancellation can hang indefinitely, so the timer
      // must already be stopped when the driver receives the abort, before its finally runs.
      const { taskExecutionOwners } = tablesOf(h.db)
      await h.db
        .update(taskExecutionOwners)
        .set({ epoch: sql`${taskExecutionOwners.epoch} + 1` })
        .where(and(eq(taskExecutionOwners.taskId, taskA), eq(taskExecutionOwners.state, 'claimed')))
      let stoppedAtAbort = false
      const aborted = Promise.withResolvers<void>()
      scheduler.signal(taskA).addEventListener('abort', () => {
        stoppedAtAbort = beatA.stopped
        aborted.resolve()
      })
      const renewA = scopedSpies.spy(a.runtime.taskExecution.persistence.ownership, 'heartbeat')
      beatA.tick()
      await aborted.promise
      expect(stoppedAtAbort).toBe(true)
      beatA.tick() // Even a callback already queued at stop must not try to renew again.
      expect(renewA).toHaveBeenCalledTimes(1)
      expect(scheduler.signal(taskA).aborted).toBe(true)
      expect(scheduler.signal(taskA).reason).toBe('task-execution-stale-owner')
      expect(beatA.stopped).toBe(true)
      expect(scheduler.signal(taskB).aborted).toBe(false)
      expect(beatB.stopped).toBe(false)
      beatB.tick()
      await turns()
      expect(scheduler.signal(taskB).aborted).toBe(false)
      // A's application starts a fresh heartbeat for a new driver.
      const taskA2 = await launch(a, h.db)
      expect(heartbeats).toHaveLength(3)
      const beatA2 = heartbeats[2]!
      expect(beatA2.stopped).toBe(false)
      // B's driver never releases (its registry forgets it, as a release that failed before stopping the timer would):
      // B's terminal stop still stops the heartbeat its port holds, and only that one — A's live heartbeat runs on.
      forgetAttachedDrivers(b.runtime.taskExecution.executionModule)
      // An I/O failure aborts the driver as before but does not prove the owner was fenced.
      // Keep renewing during shutdown until release or an actual fence.
      const renewB = scopedSpies.spy(b.runtime.taskExecution.persistence.ownership, 'heartbeat')
      renewB.mockRejectedValueOnce(new Error('transient failure'))
      beatB.tick()
      await turns()
      expect(scheduler.signal(taskB).aborted).toBe(true)
      expect(beatB.stopped).toBe(false)
      const beforeRenewal = await ownerOf(h.database(1).db, taskB)
      beatB.tick()
      await turns()
      expect((await ownerOf(h.database(1).db, taskB))?.lastHeartbeatAt).not.toBe(
        beforeRenewal?.lastHeartbeatAt,
      )
      await b.runtime.taskExecution.background.stop()
      expect(beatB.stopped).toBe(true)
      expect(beatA2.stopped).toBe(false)
      expect(scheduler.signal(taskA2).aborted).toBe(false)
      scheduler.finish(taskB)
      // A's own stop aborts its driver, whose release (and then the port's stop) ends A's heartbeat.
      await a.runtime.taskExecution.background.stop()
      expect(beatA2.stopped).toBe(true)
      expect(scheduler.signal(taskA2).aborted).toBe(true)
      // Let the released drivers finish their workspace finalization before the databases close.
      await turns()
    })

    test('script dependency builds: one profile handed to two applications installs a hash once; two profiles each install', async () => {
      const home = newHome('builds')
      const stub = stubInterpreter(home, 'install')
      const profile = standaloneSelections({ appHome: home })
      const a = await compose(h, profile, home)
      const b = await compose(h.database(1), profile, home)
      expect(a.appHome).toBe(b.appHome)
      // Each application's drive takes its family from the profile's task run selection; both join one build.
      const [fromA, fromB] = await Promise.all([
        ensureThrough(scriptFamilyOf(profile, home), home, stub.path, ['pkg==1.0']),
        ensureThrough(scriptFamilyOf(profile, home), home, stub.path, ['pkg==1.0']),
      ])
      expect(stub.installs()).toHaveLength(1)
      expect(fromA?.hash).toBe(fromB?.hash)
      // A later drive hits the cache (no install).
      expect(
        (await ensureThrough(scriptFamilyOf(profile, home), home, stub.path, ['pkg==1.0']))?.hash,
      ).toBe(fromA?.hash)
      expect(stub.installs()).toHaveLength(1)
      // Two profiles composed separately (two homes) share no in-flight table: each installs the same hash once.
      const homeC = newHome('builds-c')
      const homeD = newHome('builds-d')
      const stubCD = stubInterpreter(homeC, 'install')
      const profileC = standaloneSelections({ appHome: homeC })
      const profileD = standaloneSelections({ appHome: homeD })
      await compose(h, profileC, homeC)
      await compose(h.database(1), profileD, homeD)
      const [fromC, fromD] = await Promise.all([
        ensureThrough(scriptFamilyOf(profileC, homeC), homeC, stubCD.path, ['pkg==1.0']),
        ensureThrough(scriptFamilyOf(profileD, homeD), homeD, stubCD.path, ['pkg==1.0']),
      ])
      expect(fromC?.hash).toBe(fromD?.hash)
      expect(stubCD.installs()).toHaveLength(2)
    })
  },
  { databaseCount: 2 },
)

describe('RFC-711 — the instances themselves (no database)', () => {
  test('two review mutation queues share nothing; one keeps FIFO and first-issued ordering', async () => {
    const one = createTaskReviewMutationQueue()
    const two = createTaskReviewMutationQueue()
    const held = Promise.withResolvers<void>()
    const order: string[] = []
    const holding = one.run('t', async () => {
      order.push('holder')
      await held.promise
    })
    expect(await stateOf(holding)).toBe('pending')
    // Another queue's entry on the same task id runs at once.
    await two.run('t', async () => {
      order.push('other-queue')
    })
    expect(order).toEqual(['holder', 'other-queue'])
    // In one queue: a lookup issued before a task-keyed reservation joins first, even if it resolves later.
    const lookup = Promise.withResolvers<string | null>()
    const scoped = one.serializeAfterLookup(lookup.promise, {
      run: async () => void order.push('scoped'),
      missing: async () => void order.push('missing'),
    })
    const slot = one.reserve('t')
    const reserved = slot(async () => void order.push('reserved'))
    const serialized = one.serialize('t', { run: async () => void order.push('serialized') })
    lookup.resolve('t')
    expect(await stateOf(scoped)).toBe('pending')
    held.resolve()
    await Promise.all([holding, scoped, reserved, serialized])
    expect(order).toEqual(['holder', 'other-queue', 'scoped', 'reserved', 'serialized'])
    // A missing scope never enters the queue; a rejected mutation does not poison the next one.
    await one.serializeAfterLookup(Promise.resolve(null), {
      run: async () => void order.push('never'),
      missing: async () => void order.push('missing'),
    })
    await expect(one.run('t', async () => Promise.reject(new Error('boom')))).rejects.toThrow(
      'boom',
    )
    await one.run('t', async () => void order.push('after-failure'))
    expect(order.slice(-2)).toEqual(['missing', 'after-failure'])
  })

  test('two build tables share nothing; one joins, hits the cache, refuses and loses a publish as HEAD did, and replaces a target without a record', async () => {
    const home = newHome('unit')
    const input = (interpreterPath: string, specs = ['pkg==1.0']) => ({
      appHome: home,
      language: 'python' as const,
      interpreterPath,
      interpreterVersion: 'Python 3.12.0',
      specs,
      timeoutMs: 30_000,
    })
    const install = stubInterpreter(join(home), 'install')
    const builds = createScriptDepsBuilds()
    // Join: two concurrent calls on one table run one install and resolve to the same environment.
    const [first, second] = await Promise.all([
      ensureScriptDepsEnv(builds, input(install.path)),
      ensureScriptDepsEnv(builds, input(install.path)),
    ])
    expect(install.installs()).toHaveLength(1)
    expect(second).toBe(first)
    expect(builds.size).toBe(0)
    expect(existsSync(join(first!.rootDir, 'manifest.json'))).toBe(true)
    // Cache hit: no install, the manifest is touched.
    const before = JSON.parse(readFileSync(join(first!.rootDir, 'manifest.json'), 'utf8')) as {
      lastUsedAt: number
    }
    await Bun.sleep(5)
    expect(await ensureScriptDepsEnv(createScriptDepsBuilds(), input(install.path))).toEqual(first)
    expect(install.installs()).toHaveLength(1)
    expect(
      (
        JSON.parse(readFileSync(join(first!.rootDir, 'manifest.json'), 'utf8')) as {
          lastUsedAt: number
        }
      ).lastUsedAt,
    ).toBeGreaterThan(before.lastUsedAt)
    // No dependencies: nothing to build.
    expect(await ensureScriptDepsEnv(builds, input(install.path, []))).toBeNull()
    // Two tables share nothing: concurrent cold builds of one hash in two homes install twice.
    const other = newHome('unit-other')
    const twice = await Promise.all([
      ensureScriptDepsEnv(createScriptDepsBuilds(), { ...input(install.path, ['two==1.0']) }),
      ensureScriptDepsEnv(createScriptDepsBuilds(), {
        ...input(install.path, ['two==1.0']),
        appHome: other,
      }),
    ])
    expect(twice[0]?.hash).toBe(twice[1]?.hash)
    expect(install.installs().filter((line) => line.includes(twice[0]!.hash))).toHaveLength(2)
    // Install failure: the platform's hint and the tail; the table forgets the build.
    const refuse = stubInterpreter(join(home), 'refuse', 10)
    const refused = await ensureScriptDepsEnv(builds, input(refuse.path, ['bad==1.0'])).catch(
      (error: unknown) => error,
    )
    expect(refused).toBeInstanceOf(ScriptDepsInstallError)
    expect((refused as ScriptDepsInstallError).message).toBe(
      'dependency install failed — the platform installs prebuilt artifacts only and never runs a package build script; pick a release that publishes a wheel',
    )
    expect((refused as ScriptDepsInstallError).detail).toContain('No matching distribution')
    expect(builds.size).toBe(0)
    // Lost publish: another builder published the same hash while ours installed — ours is dropped, theirs is used.
    const raceDir = newHome('race')
    const racer = join(raceDir, 'python-racer')
    writeFileSync(
      racer,
      [
        '#!/bin/sh',
        'target=""; prev=""',
        'for a in "$@"; do if [ "$prev" = "--target" ]; then target="$a"; fi; prev="$a"; done',
        'build="$(dirname "$target")"; root="${build%.build-*}"',
        'mkdir -p "$root/lib" && echo "{\\"specs\\":[\\"race==1.0\\"],\\"lastUsedAt\\":1}" > "$root/manifest.json"',
        'mkdir -p "$target" && echo "x = 1" > "$target/pkg.py"',
        '',
      ].join('\n'),
    )
    chmodSync(racer, 0o755)
    const lost = await ensureScriptDepsEnv(createScriptDepsBuilds(), input(racer, ['race==1.0']))
    expect(lost).not.toBeNull()
    expect(existsSync(join(lost!.rootDir, 'manifest.json'))).toBe(true)
    // The target exists without a manifest: it makes room for ours, and nothing of it is left.
    const broken = join(raceDir, 'python-broken')
    writeFileSync(
      broken,
      [
        '#!/bin/sh',
        'target=""; prev=""',
        'for a in "$@"; do if [ "$prev" = "--target" ]; then target="$a"; fi; prev="$a"; done',
        'build="$(dirname "$target")"; root="${build%.build-*}"',
        'mkdir -p "$root/lib" && echo partial > "$root/lib/partial.txt"',
        'mkdir -p "$target" && echo "x = 1" > "$target/pkg.py"',
        '',
      ].join('\n'),
    )
    chmodSync(broken, 0o755)
    const repaired = await ensureScriptDepsEnv(
      createScriptDepsBuilds(),
      input(broken, ['broken==1.0']),
    )
    expect(repaired).not.toBeNull()
    expect(readdirSync(repaired!.rootDir).sort()).toEqual(['lib', 'manifest.json'])
    expect(readdirSync(repaired!.libDir)).toEqual(['pkg.py'])
    const inPlace = readdirSync(dirname(repaired!.rootDir))
    expect(inPlace.filter((name) => name.startsWith(repaired!.hash))).toEqual([repaired!.hash])
  })
})
