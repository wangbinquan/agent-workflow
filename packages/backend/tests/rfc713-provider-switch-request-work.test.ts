// RFC-713 (RFC-294 P1, review-2026-12-16 R43; design §0 第 3 条, §3) — the request-started long work the freeze covers:
// the clarify follow-up generation (I-5), the change narrative (I-6), the design-assist action (I-7), the repository
// batch import (I-9) and the `resolveCachedRepo` timeout race (I-11).
//
// Before RFC-713 each of them ran detached from its request (`void (async …)()`, a background promise, a fire-and-forget
// pump) and kept writing after a provider switch had frozen the source: a write between the freeze's snapshot and its
// last check failed the switch with `sqlite-source-mutated`, a later one was lost. Each now runs as the application's
// abortable work (`abortOnClose`): closing the admission aborts it and the drain waits for it to SETTLE (its own
// bookkeeping writes included) — the freeze's order: close, drain, then pause.
//
// The oracle: an application work admission is closed and drained the way the freeze does it; from the drain's
// completion the statement recorder (`h.recordStatements()`) must see no insert / update / delete / replace until the
// model (or clone) is released and everything has settled. A launch the closed admission refuses settles inside the
// caller (a 503 `database-maintenance`, an `interrupted` action, an `repository-import-interrupted` row). Outside a
// switch the behaviour is unchanged (the per-module suites cover it in depth; each section keeps one positive case).
//
// I-11 is a property of `resolveCachedRepo` itself: a resolve that timed out used to answer while its clone (and its
// `cached_repos` write) kept running behind the caller; the timeout now aborts the job it bounds and waits for it, and a
// job still queued behind the URL lock runs nothing.
import { afterAll, beforeEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import {
  ClarifyQuestionSchema,
  clarifyContentKey,
  clarifyFollowupContext,
  gitUrlCacheKeyWith,
  parseGitUrl,
  type ClarifyFollowup,
  type Task,
} from '@agent-workflow/shared'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { APPLICATION_WORK_CLOSED_REASON } from '@/platform/contracts/applicationWork'
import { ConflictError } from '@/platform/errors/domainErrors'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { runGit } from '@/platform/execution/local/gitProcess'
import { createClarifyFollowupOperations } from '@/modules/collaboration/application/clarifyFollowup'
import type {
  ClarifyFollowupGenerator,
  ClarifyFollowupStore,
} from '@/modules/collaboration/application/ports/clarifyFollowup'
import { createClarifyFollowupActivity } from '@/modules/collaboration/infrastructure/clarifyFollowupActivity'
import { createClarifyFollowupStore } from '@/modules/collaboration/infrastructure/clarifyFollowupStore'
import {
  createChangeNarrativeState,
  getChangeNarrativeStatus,
  triggerChangeNarrative,
} from '@/modules/workspace-insight/application/changeNarrative'
import { composeLocalCodeReviewArtifacts } from '@/modules/workspace-insight/composition/codeReviewArtifacts'
import { createTaskInsightSnapshotQuery } from '@/modules/task-execution/infrastructure/taskInsightSnapshotQuery'
import { createChangeNarrativeGeneration } from '@/modules/task-execution/infrastructure/changeNarrativeGeneration'
import type {
  SystemAgentRunFamily,
  SystemAgentRunRequest,
} from '@/modules/task-execution/public/participants'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import { createGraphViewPlanning } from '@/modules/development-automation/application/graph-development/viewPlanning'
import {
  createRepositoryBatchImports,
  getBatchSnapshot,
  retryBatchRow,
  startBatchImport,
  type RepoBatchImportDeps,
  type RepositoryBatchImports,
} from '@/modules/source-control/infrastructure/local/repositoryBatchImport'
import { resolveCachedRepo } from '@/modules/source-control/infrastructure/local/repositoryMirrorCache'
import type { RepositoryWorkspaceStore } from '@/modules/source-control/ports/repositoryWorkspaceStore'
import { composeRepositoryWorkspaceStore as composeSqliteRepositoryWorkspaceStore } from '@/modules/source-control/infrastructure/repositoryWorkspaceStore'
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { createClarifyRound } from './helpers/clarifyUseCases'
import { withO2Closure } from './helpers/o2Closure'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { localCodeReviewReads } from './helpers/workspaceInsightReads'
import { getTask } from './helpers/taskDetailRead'
import { createUser } from './helpers/userFixture'
import { useScopedEnv } from './helpers/scopedEnv'
import { graphFixture, bookingView } from './helpers/graphDesign'

const scopedEnv = useScopedEnv()
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const WRITE = /^(insert|update|delete|replace)\b/i
function writesOf(statements: ReadonlyArray<{ readonly sql: string }>): string[] {
  return statements
    .map((statement) => statement.sql.trim().replace(/\s+/g, ' '))
    .filter((sql) => WRITE.test(sql))
    .map((sql) => sql.slice(0, 80))
}

/** The freeze's two first steps on an application work admission: close, then drain within one deadline. */
async function closeAndDrain(control: ReturnType<typeof createApplicationWork>['control']) {
  control.close()
  const started = Date.now()
  const drained = await control.drain(Date.now() + 10_000)
  return { drained, ms: Date.now() - started }
}

/** Records every statement from now until `settle` (the release and the settling it lets happen) finishes. */
async function writesWhile(h: ProviderHarness, settle: () => Promise<void>): Promise<string[]> {
  const recording = h.recordStatements()
  try {
    await settle()
  } finally {
    recording.stop()
  }
  return writesOf(recording.statements)
}

async function eventually(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(5)
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// I-5 — the clarify follow-up generation
// ---------------------------------------------------------------------------------------------------------------------

const editor = { userId: 'fixture', displayName: 'Reviewer', role: 'owner' as const }
const generated =
  '<workflow-clarify>' +
  JSON.stringify({
    questions: [
      ClarifyQuestionSchema.parse({
        id: 'new',
        title: 'Question new',
        kind: 'single',
        options: ['A', 'B'],
        mindmap: { categoryPath: ['Scope'] },
      }),
    ],
  }) +
  '</workflow-clarify>'

async function seedClarifyRound(h: ProviderHarness) {
  const taskId = randomUUID(),
    workflowId = randomUUID(),
    askingNodeRunId = randomUUID()
  const definition = {
    $schema_version: 7,
    inputs: [],
    nodes: [
      { id: 'asking', kind: 'agent-single', agentName: 'asking' },
      {
        id: 'gate',
        kind: 'clarify',
        interactionMode: 'mindmap',
        mindmap: { categories: ['Scope'], instructions: '' },
      },
    ],
    edges: [],
    outputs: [],
  }
  await workflowFixture(h.db, {
    id: workflowId,
    name: 'rfc713-followup',
    definition: JSON.stringify(definition),
    schemaVersion: 7,
  })
  await taskFixture(h.db, {
    id: taskId,
    name: 'rfc713-followup',
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    workflowId,
    workflowSnapshot: JSON.stringify(definition),
    repoPath: '/tmp/rfc713-followup',
    worktreePath: '',
    baseBranch: 'main',
    branch: 'fixture',
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  await nodeRunFixture(h.db, {
    id: askingNodeRunId,
    taskId,
    nodeId: 'asking',
    status: 'done',
    iteration: 0,
  })
  const round = await createClarifyRound({
    ...withO2Closure({
      db: h.db,
      taskId,
      askingNodeId: 'asking',
      askingNodeRunId,
      intermediaryNodeId: 'gate',
      kind: 'self',
      askingShardKey: null,
      iteration: 0,
      questions: [
        ClarifyQuestionSchema.parse({
          id: 'a',
          title: 'Question a',
          kind: 'single',
          options: ['A', 'B'],
          mindmap: { categoryPath: ['Scope'] },
        }),
      ],
    }),
    taskExecutionParticipants,
  })
  const store = createClarifyFollowupStore(h.db, taskExecutionParticipants, {
    publish: async () => {},
  })
  const request = async (requestId: string = randomUUID()): Promise<ClarifyFollowup> => {
    const snapshot = await store.read(round.intermediaryNodeRunId, 'a')
    return {
      requestId,
      parentQuestionId: 'a',
      instruction: '',
      basis: clarifyContentKey(clarifyFollowupContext(snapshot.questions, snapshot.drafts, 'a')),
    }
  }
  return { nodeRunId: round.intermediaryNodeRunId, store, request }
}

/** A model run the test finishes, or that dies 40 ms after its abort (the native CLI's kill). */
function controlledGenerator() {
  const runs: { finish(text: string): void; signal: AbortSignal }[] = []
  const generator: ClarifyFollowupGenerator = {
    generate: ({ signal }) =>
      new Promise<string>((finish, fail) => {
        runs.push({ finish, signal })
        signal.addEventListener('abort', () => {
          setTimeout(() => fail(new Error('native process killed')), 40)
        })
      }),
  }
  return { generator, runs }
}

function followupOperations(
  store: ClarifyFollowupStore,
  generator: ClarifyFollowupGenerator,
  admission = createApplicationWork(),
) {
  const activity = createClarifyFollowupActivity()
  const followup = createClarifyFollowupOperations(store, generator, activity, {
    work: admission.work,
  })
  return { followup, activity, admission }
}

describeEachProvider(
  'RFC-713 I-5: a clarify follow-up generation is abortable application work',
  (h) => {
    test('the freeze aborts a running generation: no question, `canceled`, drained, and the request id stays usable', async () => {
      const fixture = await seedClarifyRound(h)
      const model = controlledGenerator()
      const { followup, activity, admission } = followupOperations(fixture.store, model.generator)
      const request = await fixture.request()

      expect(await followup.start(fixture.nodeRunId, request, editor)).toEqual({ state: 'running' })
      const settled = followup.append(fixture.nodeRunId, request, editor)
      expect(admission.control.inFlight()).toEqual({ 'clarify-followup': 1 })

      const { drained, ms } = await closeAndDrain(admission.control)
      expect(drained).toEqual({ drained: true })
      // The drain waited for the generation to die (40 ms after the abort), not merely for the abort.
      expect(ms).toBeGreaterThanOrEqual(30)
      expect(model.runs[0]!.signal.reason).toBe(APPLICATION_WORK_CLOSED_REASON)
      expect(activity.current(fixture.nodeRunId)).toBeUndefined()
      await expect(settled).rejects.toMatchObject({ code: 'clarify-followup-canceled' })
      expect(followup.status(fixture.nodeRunId)).toMatchObject({
        requestId: request.requestId,
        state: 'failed',
        error: { code: 'clarify-followup-canceled' },
      })
      const writes = await writesWhile(h, async () => {
        model.runs[0]!.finish(generated) // too late: the run already settled
        await Bun.sleep(150)
      })
      expect(writes).toEqual([])
      expect((await fixture.store.read(fixture.nodeRunId, 'a')).questions).toHaveLength(1)

      // The source serves again: the same request id (a freeze is not a user's cancel) generates and appends.
      admission.control.reopen()
      expect(await followup.start(fixture.nodeRunId, request, editor)).toEqual({ state: 'running' })
      const again = followup.append(fixture.nodeRunId, request, editor)
      model.runs[1]!.finish(generated)
      expect(await again).toEqual({ questionIds: [`fq-${request.requestId}-0`] })
      // The work settles a beat after the request's answer (its change frame goes out first).
      await eventually(() => Object.keys(admission.control.inFlight()).length === 0, 'settle')
    })

    test('a closed admission refuses a new generation with 503 `database-maintenance`; nothing registers', async () => {
      const fixture = await seedClarifyRound(h)
      const model = controlledGenerator()
      const { followup, activity, admission } = followupOperations(fixture.store, model.generator)
      admission.control.close()
      const request = await fixture.request()
      await expect(followup.start(fixture.nodeRunId, request, editor)).rejects.toMatchObject({
        code: 'database-maintenance',
        category: 'unavailable',
      })
      await expect(followup.append(fixture.nodeRunId, request, editor)).rejects.toMatchObject({
        code: 'database-maintenance',
      })
      expect(activity.current(fixture.nodeRunId)).toBeUndefined()
      expect(model.runs).toHaveLength(0)
      expect(followup.status(fixture.nodeRunId)).toBeUndefined()
      expect(admission.control.inFlight()).toEqual({})
    })

    test('outside a switch: a generation appends; a user cancel stays `canceled` and its request id stays refused', async () => {
      const fixture = await seedClarifyRound(h)
      const model = controlledGenerator()
      const { followup, admission } = followupOperations(fixture.store, model.generator)
      const first = await fixture.request()
      await followup.start(fixture.nodeRunId, first, editor)
      const appended = followup.append(fixture.nodeRunId, first, editor)
      model.runs[0]!.finish(generated)
      expect(await appended).toEqual({ questionIds: [`fq-${first.requestId}-0`] })
      await eventually(() => Object.keys(admission.control.inFlight()).length === 0, 'settle')

      const second = await fixture.request()
      await followup.start(fixture.nodeRunId, second, editor)
      const canceled = followup.append(fixture.nodeRunId, second, editor)
      await followup.cancel(fixture.nodeRunId, second.requestId)
      await expect(canceled).rejects.toMatchObject({ code: 'clarify-followup-canceled' })
      expect(model.runs[1]!.signal.reason).not.toBe(APPLICATION_WORK_CLOSED_REASON)
      await expect(followup.start(fixture.nodeRunId, second, editor)).rejects.toMatchObject({
        code: 'clarify-followup-canceled',
      })
      await eventually(() => Object.keys(admission.control.inFlight()).length === 0, 'settle')
    })
  },
)

// ---------------------------------------------------------------------------------------------------------------------
// I-6 — the change narrative
// ---------------------------------------------------------------------------------------------------------------------

const GOOD_OUTPUT = {
  overview: 'A.m now returns 2 and a note was added.',
  groups: [{ key: 'code', summary: 'Logic.' }],
  readingOrder: [{ ref: 'a.py', why: 'The only logic change.' }],
}

async function seedNarrativeTask(db: PersistenceDb): Promise<Task> {
  const dir = tempDir('aw-rfc713-narr-repo-')
  await runGit(dir, ['init', '-q', '-b', 'main'])
  await runGit(dir, ['config', 'user.email', 't@t.test'])
  await runGit(dir, ['config', 'user.name', 't'])
  writeFileSync(join(dir, 'a.py'), 'class A:\n    def m(self):\n        return 1\n')
  await runGit(dir, ['add', '.'])
  await runGit(dir, ['commit', '-q', '-m', 'init'])
  const commit = (await runGit(dir, ['rev-parse', 'HEAD'])).stdout.trim()
  writeFileSync(join(dir, 'a.py'), 'class A:\n    def m(self):\n        return 2\n')
  writeFileSync(join(dir, 'notes.md'), '# notes\nhello\n')
  const owner = await createUser(db, {
    username: `rfc713n${Math.random().toString(36).slice(2, 8)}`,
    displayName: 'RFC-713',
    role: 'user',
    password: 'pw12345678',
  })
  const taskId = `01RFC713${Math.random().toString(36).slice(2, 10).toUpperCase()}`
  const workflowId = `wf-${taskId}`
  await workflowFixture(db, {
    id: workflowId,
    name: 'w',
    definition: JSON.stringify({ nodes: [], edges: [] }),
  })
  await taskFixture(db, {
    id: taskId,
    name: 'rfc713-narrative',
    workflowId,
    workflowSnapshot: JSON.stringify({
      nodes: [{ id: 'n1', agentName: 'coder', prompt: 'implement X' }],
    }),
    repoPath: dir,
    worktreePath: dir,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
    baseCommit: commit,
    ownerUserId: owner.id,
  })
  const task = await getTask(db, taskId)
  if (task === null) throw new Error('seed failed')
  return task
}

type FamilyResult = Awaited<ReturnType<SystemAgentRunFamily['run']>>

/**
 * A narrative system-agent family whose run holds until it is released or its abort signal fires; when it ends it
 * writes once (the real family settles the run's observation call: a write the drain must wait for).
 */
function holdingNarrativeFamily(onEnd: () => Promise<void>) {
  const requests: SystemAgentRunRequest[] = []
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const family = Object.freeze<SystemAgentRunFamily>({
    workspaces: {
      capture(scope) {
        return Object.freeze({ ...scope })
      },
      withName(scope, name) {
        return Object.freeze({ ...scope, name })
      },
    },
    async run(request: SystemAgentRunRequest): Promise<FamilyResult> {
      requests.push(request)
      entered.resolve()
      const outcome = await new Promise<'aborted' | 'released'>((resolve) => {
        const signal = request.abortSignal
        if (signal?.aborted === true) resolve('aborted')
        signal?.addEventListener('abort', () => resolve('aborted'), { once: true })
        void release.promise.then(() => resolve('released'))
      })
      await Bun.sleep(30)
      await onEnd()
      return {
        status: outcome === 'aborted' ? 'aborted' : 'ok',
        exitCode: outcome === 'aborted' ? null : 0,
        eventText: outcome === 'aborted' ? '' : JSON.stringify(GOOD_OUTPUT),
        stderrTail: '',
        durationMs: 5,
        scratchRetained: false,
        outputEvidence: emptySystemAgentOutputEvidence(),
        retainedRef: `rfc713-narrative-${requests.length}`,
      } as unknown as FamilyResult
    },
    retainedContents: {
      forget() {},
      release() {
        throw new Error('the narrative does not release its scratch separately')
      },
    },
  })
  return { family, requests, entered: entered.promise, release: () => release.resolve() }
}

describeEachProvider('RFC-713 I-6: a change narrative is abortable application work', (h) => {
  let home = ''
  beforeEach(() => {
    home = tempDir('aw-rfc713-narr-home-')
    scopedEnv.set('AGENT_WORKFLOW_HOME', home)
  })

  const narrativeDeps = (
    admission: ReturnType<typeof createApplicationWork>,
    family: SystemAgentRunFamily,
    state = createChangeNarrativeState(),
  ) => ({
    work: admission.work,
    state,
    workspace: localCodeReviewReads(createTaskInsightSnapshotQuery(h.db)),
    // RFC-730: the runtime frozen through the system runtime snapshot, the run is task execution's narrative run.
    runtimes: {
      async freeze() {
        return {
          purpose: 'change-narrative' as const,
          name: 'opencode',
          protocol: 'opencode' as const,
          configDir: { env: 'OPENCODE_CONFIG_DIR', name: 'opencode' },
          model: null,
          isSandbox: false,
        }
      },
    },
    runner: createChangeNarrativeGeneration({
      registry: {
        async resolveRuntimeByName(): Promise<never> {
          throw new Error('an unregistered runtime has no binary to re-bind')
        },
      },
      family,
      bindRuntime: <T extends { readonly binaryPath: string | null }>(profile: T) => {
        const { binaryPath: _binary, ...rest } = profile
        return {
          ...rest,
          runtimeBinding: Object.freeze({
            owner: 'runtime-management' as const,
            reference: 'rfc713-narrative-runtime:1',
            version: '1',
          }),
        }
      },
    }),
  })

  test('the freeze aborts the run through `abortSignal`; it ends `failed` before the drain completes, then 0 writes', async () => {
    const task = await seedNarrativeTask(h.db)
    let ends = 0
    // The run's own end write (the observation call it settles), emulated through a production write path.
    const model = holdingNarrativeFamily(async () => {
      ends += 1
      await createUser(h.db, {
        username: `rfc713-narrative-end-${randomUUID().slice(0, 8)}`,
        displayName: 'narrative end',
        role: 'user',
        password: 'pw12345678',
      })
    })
    const admission = createApplicationWork()
    const state = createChangeNarrativeState()
    expect(
      (await triggerChangeNarrative(narrativeDeps(admission, model.family, state), task.id)).status,
    ).toBe('generating')
    await model.entered
    expect(model.requests[0]!.abortSignal).toBeDefined()
    expect(admission.control.inFlight()).toEqual({ 'change-narrative': 1 })

    const { drained, ms } = await closeAndDrain(admission.control)
    expect(drained).toEqual({ drained: true })
    expect(ms).toBeGreaterThanOrEqual(20)
    expect(model.requests[0]!.abortSignal?.reason).toBe(APPLICATION_WORK_CLOSED_REASON)
    // The run's own end write landed inside the drain, not after it.
    expect(ends).toBe(1)
    const writes = await writesWhile(h, async () => {
      model.release()
      await Bun.sleep(150)
    })
    expect(writes).toEqual([])
    await eventually(
      async () =>
        (await getChangeNarrativeStatus(state, task.id, composeLocalCodeReviewArtifacts()))
          ?.status === 'failed',
      'the narrative to fail',
    )
    expect(existsSync(join(home, 'structural-diffs', task.id, 'narrative-task.json'))).toBe(false)
  })

  test('a closed admission refuses a trigger with 503 `database-maintenance`; nothing generates', async () => {
    const task = await seedNarrativeTask(h.db)
    const model = holdingNarrativeFamily(async () => {})
    const admission = createApplicationWork()
    const state = createChangeNarrativeState()
    admission.control.close()
    await expect(
      triggerChangeNarrative(narrativeDeps(admission, model.family, state), task.id),
    ).rejects.toMatchObject({ code: 'database-maintenance', category: 'unavailable' })
    expect(model.requests).toHaveLength(0)
    expect(state.generating.size).toBe(0)
    expect(
      await getChangeNarrativeStatus(state, task.id, composeLocalCodeReviewArtifacts()),
    ).toBeNull()
  })

  test('outside a switch: the narrative generates and persists; the admission counts it until it settles', async () => {
    const task = await seedNarrativeTask(h.db)
    const model = holdingNarrativeFamily(async () => {})
    const admission = createApplicationWork()
    const state = createChangeNarrativeState()
    await triggerChangeNarrative(narrativeDeps(admission, model.family, state), task.id)
    await model.entered
    expect(admission.control.inFlight()).toEqual({ 'change-narrative': 1 })
    model.release()
    await eventually(
      async () =>
        (await getChangeNarrativeStatus(state, task.id, composeLocalCodeReviewArtifacts()))
          ?.status === 'ready',
      'the narrative to be ready',
    )
    expect(admission.control.inFlight()).toEqual({})
    expect(model.requests[0]!.abortSignal?.aborted).toBe(false)
    expect(existsSync(join(home, 'structural-diffs', task.id, 'narrative-task.json'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// I-7 — the design-assist action
// ---------------------------------------------------------------------------------------------------------------------

describeEachProvider('RFC-713 I-7: a design-assist action is abortable application work', (h) => {
  const replan = (requestId: string, revision: number) => ({
    requestId,
    expectedRevision: revision,
    action: 'replan' as const,
    instruction: '',
    anchor: null,
  })

  /** Generation that holds until aborted (rejects 40 ms later, the runtime's kill) or answered. */
  function holdingAssist() {
    const calls: {
      signal: AbortSignal
      answer: (value: { invocationRef: string; outputJson: string }) => void
    }[] = []
    return {
      calls,
      assist: {
        generate: ({ signal }: { signal: AbortSignal }) =>
          new Promise<{ invocationRef: string; outputJson: string }>((answer, fail) => {
            calls.push({ signal, answer })
            signal.addEventListener('abort', () => {
              setTimeout(() => fail(new Error('runtime killed')), 40)
            })
          }),
      },
    }
  }

  test('the freeze records the running action `interrupted` (retryable) before the drain completes; then 0 writes', async () => {
    const f = await graphFixture(h.db),
      document = await f.commands.document('design-a')
    const model = holdingAssist()
    const admission = createApplicationWork()
    const planner = createGraphViewPlanning({ ...f, work: admission.work, assist: model.assist })
    const started = await planner.start(document.id, replan('freeze', document.revision))
    expect(started.status).toBe('running')
    expect(admission.control.inFlight()).toEqual({ 'design-assist': 1 })

    const { drained, ms } = await closeAndDrain(admission.control)
    expect(drained).toEqual({ drained: true })
    expect(ms).toBeGreaterThanOrEqual(30)
    expect(model.calls[0]!.signal.reason).toBe(APPLICATION_WORK_CLOSED_REASON)
    expect((await f.store.record(document.id, 'action:freeze'))?.status).toBe('interrupted')
    const writes = await writesWhile(h, async () => {
      model.calls[0]!.answer({
        invocationRef: 'late',
        outputJson: JSON.stringify({ document, candidates: [bookingView()], explanation: 'late' }),
      })
      await Bun.sleep(150)
    })
    expect(writes).toEqual([])
    expect((await f.store.record(document.id, 'action:freeze'))?.status).toBe('interrupted')

    // Reopened: the interrupted action retries and completes.
    admission.control.reopen()
    await planner.retry(document.id, 'freeze')
    await eventually(() => model.calls.length === 2, 'the retried generation')
    model.calls[1]!.answer({
      invocationRef: 'retried',
      outputJson: JSON.stringify({ document, candidates: [bookingView()], explanation: 'ok' }),
    })
    await planner.settled(document.id, 'freeze')
    expect((await f.store.record(document.id, 'action:freeze'))?.status).toBe('completed')
  })

  test('a closed admission records the action `interrupted` inside the request; nothing is left running', async () => {
    const f = await graphFixture(h.db),
      document = await f.commands.document('design-a')
    const model = holdingAssist()
    const admission = createApplicationWork()
    const planner = createGraphViewPlanning({ ...f, work: admission.work, assist: model.assist })
    admission.control.close()
    const record = await planner.start(document.id, replan('refused', document.revision))
    expect(record.status).toBe('interrupted')
    expect((await f.store.record(document.id, 'action:refused'))?.status).toBe('interrupted')
    expect(model.calls).toHaveLength(0)
    expect(admission.control.inFlight()).toEqual({})
    admission.control.reopen()
    await planner.retry(document.id, 'refused')
    await eventually(() => model.calls.length === 1, 'the retried generation')
    expect((await f.store.record(document.id, 'action:refused'))?.status).toBe('running')
    await planner.cancel(document.id, 'refused')
    await planner.settled(document.id, 'refused')
  })

  test('outside a switch: a user cancel still records `canceled`', async () => {
    const f = await graphFixture(h.db),
      document = await f.commands.document('design-a')
    const model = holdingAssist()
    const admission = createApplicationWork()
    const planner = createGraphViewPlanning({ ...f, work: admission.work, assist: model.assist })
    await planner.start(document.id, replan('cancel', document.revision))
    await planner.cancel(document.id, 'cancel')
    await planner.settled(document.id, 'cancel')
    expect((await f.store.record(document.id, 'action:cancel'))?.status).toBe('canceled')
    expect(model.calls[0]!.signal.reason).not.toBe(APPLICATION_WORK_CLOSED_REASON)
    await eventually(() => Object.keys(admission.control.inFlight()).length === 0, 'settle')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// I-9 — the repository batch import
// ---------------------------------------------------------------------------------------------------------------------

describeEachProvider('RFC-713 I-9: each batch-import row is abortable application work', (h) => {
  let imports: RepositoryBatchImports = createRepositoryBatchImports()
  beforeEach(() => {
    imports = createRepositoryBatchImports()
  })

  const store = () =>
    composeSqliteRepositoryWorkspaceStore(h.db, composeRepositoryWorkspacePorts(h.db))

  /**
   * A resolver for the batch: `fast` URLs resolve at once; the others hold until their signal aborts, then write once
   * (the warm path's `cached_repos` update after its killed fetch) and throw as `resolveCachedRepo` does.
   */
  function signalResolver(seedRowId: string) {
    const calls: { url: string; signal: AbortSignal | undefined }[] = []
    let holdSlow = true
    const resolver: NonNullable<RepoBatchImportDeps['resolveCachedRepo']> = async (deps, input) => {
      calls.push({ url: input.url, signal: deps.signal })
      if (!input.url.includes('fast') && holdSlow) {
        await new Promise<void>((resolve) => {
          if (deps.signal?.aborted === true) resolve()
          deps.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        await Bun.sleep(30)
        await deps.store.updateCachedRepo(seedRowId, { lastFetchedAt: Date.now() })
        throw new ConflictError('webhook-mr-launch-terminal', 'repository preparation was revoked')
      }
      return {
        cached: {
          id: `cr-${calls.length}`,
          urlRedacted: input.url,
          localPath: `/tmp/cr-${calls.length}`,
          defaultBranch: 'main',
          lastFetchedAt: '2026-12-16T00:00:00.000Z',
          createdAt: '2026-12-16T00:00:00.000Z',
          referencingTaskCount: 0,
        },
        cold: true,
        fetchOk: true,
        fetchError: null,
      } as Awaited<ReturnType<typeof resolveCachedRepo>>
    }
    return {
      resolver,
      calls,
      stopHolding: () => {
        holdSlow = false
      },
    }
  }

  async function seedCachedRow(): Promise<string> {
    const id = `cr-seed-${randomUUID()}`
    await store().insertCachedRepo({
      id,
      urlHash: createHash('sha1').update(id).digest('hex'),
      urlEnc: null,
      urlRedacted: 'https://h/seed.git',
      localPath: `/tmp/${id}`,
      defaultBranch: 'main',
      lastFetchedAt: 1,
      createdAt: 1,
      hasSubmodules: false,
      lastSubmoduleSyncOk: true,
      lastSubmoduleSyncError: null,
      lastAutoRefreshAt: null,
    })
    return id
  }

  async function completed(batchId: string): Promise<void> {
    await eventually(
      () => getBatchSnapshot(imports, batchId)?.state === 'completed',
      'batch.completed',
    )
  }

  test('the freeze interrupts the cloning row and refuses the queued ones; finished rows stay; then 0 writes', async () => {
    const seedRowId = await seedCachedRow()
    const model = signalResolver(seedRowId)
    const admission = createApplicationWork()
    const deps: RepoBatchImportDeps = {
      work: admission.work,
      store: store(),
      resolveCachedRepo: model.resolver,
      concurrency: 1,
      emit: () => {},
    }
    const started = startBatchImport(
      imports,
      deps,
      { urls: ['https://h/fast.git', 'https://h/slow.git', 'https://h/queued.git'] },
      { userId: 'u_rfc713' },
    )
    await eventually(() => model.calls.length === 2, 'the slow row to clone')
    expect(model.calls.every((call) => call.signal !== undefined)).toBe(true)
    expect(admission.control.inFlight()).toEqual({ 'repository-import': 1 })

    const { drained, ms } = await closeAndDrain(admission.control)
    expect(drained).toEqual({ drained: true })
    expect(ms).toBeGreaterThanOrEqual(20)
    const writes = await writesWhile(h, async () => {
      await completed(started.batchId)
      await Bun.sleep(150)
    })
    expect(writes).toEqual([])
    const rows = getBatchSnapshot(imports, started.batchId)!.rows
    expect(rows.map((row) => [row.status, row.errorCode])).toEqual([
      ['done', null],
      ['failed', 'repository-import-interrupted'],
      ['failed', 'repository-import-interrupted'],
    ])
    // The queued row never reached the resolver.
    expect(model.calls.map((call) => call.url)).toEqual([
      'https://h/fast.git',
      'https://h/slow.git',
    ])

    // Reopened: the interrupted rows import again.
    admission.control.reopen()
    model.stopHolding()
    retryBatchRow(imports, deps, started.batchId, rows[1]!.rowId)
    retryBatchRow(imports, deps, started.batchId, rows[2]!.rowId)
    await completed(started.batchId)
    expect(getBatchSnapshot(imports, started.batchId)!.rows.map((row) => row.status)).toEqual([
      'done',
      'done',
      'done',
    ])
  })

  test('a batch started while closed fails its rows `repository-import-interrupted` without cloning', async () => {
    const model = signalResolver(await seedCachedRow())
    const admission = createApplicationWork()
    admission.control.close()
    const started = startBatchImport(
      imports,
      {
        work: admission.work,
        store: store(),
        resolveCachedRepo: model.resolver,
        emit: () => {},
      },
      { urls: ['https://h/fast-a.git', 'https://h/fast-b.git'] },
      { userId: 'u_rfc713' },
    )
    await completed(started.batchId)
    expect(
      getBatchSnapshot(imports, started.batchId)!.rows.map((row) => [row.status, row.errorCode]),
    ).toEqual([
      ['failed', 'repository-import-interrupted'],
      ['failed', 'repository-import-interrupted'],
    ])
    expect(model.calls).toHaveLength(0)
  })

  test('outside a switch: rows import as before and the admission counts them until they settle', async () => {
    const model = signalResolver(await seedCachedRow())
    model.stopHolding()
    const admission = createApplicationWork()
    const started = startBatchImport(
      imports,
      {
        work: admission.work,
        store: store(),
        resolveCachedRepo: model.resolver,
        emit: () => {},
      },
      { urls: ['https://h/a.git', 'https://h/b.git', 'https://h/c.git'] },
      { userId: 'u_rfc713' },
    )
    await completed(started.batchId)
    expect(
      getBatchSnapshot(imports, started.batchId)!.rows.every((row) => row.status === 'done'),
    ).toBe(true)
    expect(model.calls.every((call) => call.signal?.aborted === false)).toBe(true)
    expect(admission.control.inFlight()).toEqual({})
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// I-11 — the `resolveCachedRepo` timeout race
// ---------------------------------------------------------------------------------------------------------------------

describeEachProvider(
  'RFC-713 I-11: a timed-out resolve leaves nothing running behind its caller',
  (h) => {
    async function seedRepo(): Promise<string> {
      const root = tempDir('aw-RFC713-Repo-')
      const repo = join(root, 'Source')
      await runGit(root, ['init', '-q', '-b', 'main', 'Source'])
      await runGit(repo, [
        '-c',
        'user.name=T',
        '-c',
        'user.email=t@t',
        'commit',
        '--allow-empty',
        '-q',
        '-m',
        'init',
      ])
      return repo
    }

    /** The caller's own view of the shared store: records its calls; optionally holds its first lookup on `gate`. */
    function callerStore(base: RepositoryWorkspaceStore, gate?: Promise<void>) {
      const calls: string[] = []
      let holding = gate !== undefined
      const store = new Proxy(base, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver) as unknown
          if (typeof value !== 'function') return value
          return (...args: unknown[]) => {
            calls.push(String(property))
            if (property === 'findCachedRepoByHash' && holding && gate !== undefined) {
              holding = false
              return gate.then(() => (value as (...a: unknown[]) => unknown).apply(target, args))
            }
            return (value as (...a: unknown[]) => unknown).apply(target, args)
          }
        },
      })
      return { store, calls }
    }

    const sha1 = (value: string) => createHash('sha1').update(value).digest('hex')

    test('a resolve that times out while queued behind the URL lock runs nothing afterwards', async () => {
      const repo = await seedRepo()
      const url = pathToFileURL(repo).href
      const appHome = tempDir('aw-rfc713-mirror-home-')
      const base = composeSqliteRepositoryWorkspaceStore(
        h.db,
        composeRepositoryWorkspacePorts(h.db),
      )
      const gate = Promise.withResolvers<void>()
      const first = callerStore(base, gate.promise)
      const holder = resolveCachedRepo(
        { store: first.store, appHome, cloneTimeoutMs: 60_000 },
        { url },
      )
      await eventually(
        () => first.calls.includes('findCachedRepoByHash'),
        'the first resolve to hold the lock',
      )

      const second = callerStore(base)
      const startedAt = Date.now()
      await expect(
        resolveCachedRepo({ store: second.store, appHome, cloneTimeoutMs: 150 }, { url }),
      ).rejects.toMatchObject({ code: 'repo-cache-locked' })
      // It answered at its own deadline, not after the lock holder.
      expect(Date.now() - startedAt).toBeLessThan(5_000)
      expect(second.calls).toEqual([])

      gate.resolve()
      const resolved = await holder
      expect(resolved.cold).toBe(true)
      // The queued job got the lock after the holder and found itself timed out: no lookup, no fetch, no write.
      await Bun.sleep(300)
      expect(second.calls).toEqual([])
      const hash = gitUrlCacheKeyWith(parseGitUrl(url)!, sha1).hash
      expect((await base.findCachedRepoByHash(hash))?.id).toBe(resolved.cached.id)
    })

    // Design gate (fork C1's finding): a batch row's admission abort must release its resolve while it still waits
    // behind another resolve of the same URL (a task launch's clone) — the freeze cannot drain the row otherwise.
    test('a resolve whose own signal aborts while queued behind the URL lock answers at once and runs nothing', async () => {
      const repo = await seedRepo()
      const url = pathToFileURL(repo).href
      const appHome = tempDir('aw-rfc713-mirror-home-')
      const base = composeSqliteRepositoryWorkspaceStore(
        h.db,
        composeRepositoryWorkspacePorts(h.db),
      )
      const gate = Promise.withResolvers<void>()
      const first = callerStore(base, gate.promise)
      const holder = resolveCachedRepo(
        { store: first.store, appHome, cloneTimeoutMs: 60_000 },
        { url },
      )
      await eventually(
        () => first.calls.includes('findCachedRepoByHash'),
        'the first resolve to hold the lock',
      )
      const second = callerStore(base)
      const revoke = new AbortController()
      const queued = resolveCachedRepo(
        { store: second.store, appHome, cloneTimeoutMs: 60_000, signal: revoke.signal },
        { url },
      ).then(
        () => null,
        (error: unknown) => error,
      )
      await Bun.sleep(50)
      const abortedAt = Date.now()
      revoke.abort('application-work-closed')
      expect(await queued).toMatchObject({ code: 'webhook-mr-launch-terminal' })
      // Answered while the holder still holds the lock.
      expect(Date.now() - abortedAt).toBeLessThan(1_000)
      gate.resolve()
      expect((await holder).cold).toBe(true)
      await Bun.sleep(300)
      expect(second.calls).toEqual([])
    })

    test('a job that already started is aborted and awaited before the timeout answers; it writes nothing', async () => {
      const repo = await seedRepo()
      const url = pathToFileURL(repo).href
      const appHome = tempDir('aw-rfc713-mirror-home-')
      const base = composeSqliteRepositoryWorkspaceStore(
        h.db,
        composeRepositoryWorkspacePorts(h.db),
      )
      const gate = Promise.withResolvers<void>()
      const caller = callerStore(base, gate.promise)
      let answeredAt = 0
      const resolving = resolveCachedRepo(
        { store: caller.store, appHome, cloneTimeoutMs: 150 },
        { url },
      ).then(
        () => {
          answeredAt = Date.now()
          return null
        },
        (error: unknown) => {
          answeredAt = Date.now()
          return error
        },
      )
      await eventually(() => caller.calls.includes('findCachedRepoByHash'), 'the job to start')
      // Its deadline passes while the job is held inside the lock: the caller is not answered yet.
      await Bun.sleep(600)
      expect(answeredAt).toBe(0)
      const releasedAt = Date.now()
      const writes = await writesWhile(h, async () => {
        gate.resolve()
        expect(await resolving).toMatchObject({ code: 'repo-cache-locked' })
      })
      expect(answeredAt).toBeGreaterThanOrEqual(releasedAt)
      // The aborted clone left no row and no half-written mirror behind.
      expect(writes).toEqual([])
      expect(caller.calls).not.toContain('insertCachedRepo')
      const hash = gitUrlCacheKeyWith(parseGitUrl(url)!, sha1).hash
      expect(await base.findCachedRepoByHash(hash)).toBeNull()
      const mirrors = join(appHome, 'repos')
      expect(existsSync(mirrors) ? readdirSync(mirrors) : []).toEqual([])
    })
  },
)
