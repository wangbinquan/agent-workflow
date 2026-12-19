import { wsRef } from './helpers/workspaceRefs'
import { test, expect } from 'bun:test'
import { createHostedWorkspaceEffects } from '@/modules/source-control/infrastructure/crewstation/workspaceEffects'
import { hostedWorkspaceReference } from '@/modules/source-control/infrastructure/crewstation/workspaceReference'
import { composeTaskWorkspaceQueries } from '@/modules/task-execution/composition'
import { createWorkspaceContentScope } from '@/modules/source-control/composition'
import type { CrewStationBusinessExecution } from '@/platform/crewstation/businessExecution'
import { createReviewRuns } from '@/modules/task-execution/application/reviewRuns'
import { emptyDeclaredManifest, type ReviewRunPlan } from '@agent-workflow/shared'
import { createHostedExecutionStore } from '@/modules/task-execution/infrastructure/crewstation/executionStore'
import { createHostedExecution } from '@/modules/task-execution/infrastructure/crewstation/execution'
import { composeCrewStationReviewArtifacts } from '@/modules/collaboration/composition/crewstationReviewArtifacts'
import { DatabaseCommittedReviewArtifactReader } from '@/modules/collaboration/infrastructure/committedReviewArtifactReader'
import { createArchivedReviewQueries } from '@/modules/collaboration/infrastructure/reviewFeedbackSourceQueries'
import { composeReviewChecks } from '@/modules/memory/composition/reviewChecks'
import { composeWorkflowEvaluations } from '@/modules/task-execution/composition/workflowEvaluations'
import { createHostedObjectPublications } from '@/platform/content/infrastructure/hostedObjectPublications'
import {
  createContentStore,
  createObjectContentTransport,
  hostedContentColumnsInTx,
} from '@/platform/content/infrastructure/contentStore'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import {
  reviewVersionRowOf,
  seedTask,
  seedWorkflow,
  seedRun,
  seedUsers,
} from './helpers/observationSeed'
import { objectFixture } from './helpers/rfc370Objects'
import {
  author,
  reviewer,
  method,
  manual,
  budget,
  source,
  settled,
} from './helpers/reviewExperiment'
import { spec, baseline, modelUpgrade, verdict } from './helpers/workflowEvaluation'

test('RFC-702/703 hosted volume adapter freezes only selected bytes and rechecks the mounted repository', async () => {
  const taskId = 'source',
    root = hostedWorkspaceReference(taskId, '/work/ws')
  const diffReads: unknown[] = [],
    fileReads: unknown[] = []
  let diffMoves = false,
    unavailable = false
  const content = '同一键对应两个通知'
  const effects = createHostedWorkspaceEffects({
    helper: {
      async call<T>(id: string, op: string, arg: unknown) {
        diffReads.push([id, op, arg])
        return (diffMoves ? String(diffReads.length) : 'patch') as T
      },
    },
    workspaces: { open: async () => ({ businessTaskId: 'business-source' }) as never },
    api: {
      async readFile(id: string, query: { path: string }) {
        fileReads.push([id, query.path])
        if (unavailable) throw new Error('not mounted')
        const bytes = Buffer.from(content)
        return { contentBase64: bytes.toString('base64'), size: bytes.length, version: 'rev1' }
      },
    } as unknown as CrewStationBusinessExecution,
  })
  const ws = composeTaskWorkspaceQueries({
    load: async (id) => (id === taskId ? { worktreePath: root } : null),
    contentScope: (ref) => createWorkspaceContentScope(ref, effects.workspaceContent),
  })
  const unused = async (): Promise<never> => {
    throw new Error('No task or model may start during preview')
  }
  const runs = createReviewRuns({
    facts: {
      production: async () => true,
      choices: async () => [],
      existing: async () => null,
      source: async () => ({
        taskId,
        name: 'ref',
        repoId: 'repo',
        input: { question: 'notify' },
        baseline: 'base',
        ancestry: [taskId],
        sourceRef: null,
        root: taskId,
        workspace: wsRef(root + '/sub'),
        mount: 'sub',
      }),
    },
    visible: async () => true,
    read: (id, path) => ws.readDisplay(id, path),
    diff: effects.workspaceReads.gitDiffSnapshot,
    available: unused,
    method: unused,
    launch: unused,
    cancel: unused,
    usage: unused,
  })
  const target = { taskId, repoId: 'repo', paths: ['event.txt'] }
  const snap = await runs.target(author, target)
  expect(fileReads).toEqual(Array(2).fill(['business-source', 'ws/sub/event.txt']))
  expect(diffReads).toEqual(
    Array(2).fill([taskId, 'git-diff', { path: '/work/ws/sub', from: 'base' }]),
  )
  expect(snap.files[0]?.content).toBe(content)
  expect(snap.target.limitations).toEqual([])
  expect(snap.target.files[0]?.bytes).toBe(Buffer.byteLength(content))
  const selected = method()
  for (const purpose of ['check-trial', 'evaluation'] as const) {
    const plan = runs.plan({
      taskId: 'isolated',
      sampleId: 's',
      input: 'review',
      purpose,
      snapshot: snap,
      selected,
      budget,
    })
    expect(plan.packageJson).toContain(content)
    expect(plan.packageJson).not.toContain('cs-workspace:')
  }
  unavailable = true
  const missing = await runs.target(author, target)
  expect(missing.target.limitations).toContain('file-unreadable:event.txt')
  expect(() =>
    runs.plan({
      taskId: 'missing',
      purpose: 'evaluation',
      sampleId: 's',
      input: 'review',
      selected,
      budget,
      snapshot: missing,
    }),
  ).toThrow()
  unavailable = false
  diffMoves = true
  await expect(runs.target(author, target)).rejects.toMatchObject({
    code: 'review-candidate-changed',
  })
})

// The platform edge and agent answers are scripted. Publication, typed source
// lookup, volume reads, execution journal, trial and evaluation stores are real.
describeEachProvider('RFC-702/703 hosted review journey', (h) => {
  test('read a committed object, try an active check and judge two isolated hosted runs', async () => {
    const db = h.db
    const fence = {
      current: () => ({ epoch: 1, instanceId: 'instance', leaseId: 'lease' }),
      assertHeld: async () => undefined,
    }
    const { objects } = objectFixture()
    const { publications } = createHostedObjectPublications({ db, fence, objects })
    const selection = composeCrewStationReviewArtifacts({ db, objects, publications })
    await seedUsers(
      db,
      [
        { id: 'author', role: 'admin' },
        { id: 'reviewer', role: 'user' },
      ],
      1,
    )
    await seedWorkflow(db, 'publish', 'Publish', '{}')
    await seedTask(db, {
      id: 'origin',
      workflowId: 'publish',
      status: 'done',
      startedAt: 1,
      worktreePath: hostedWorkspaceReference('origin', '/work/ws'),
    })
    await seedRun(db, {
      id: 'rn',
      taskId: 'origin',
      nodeId: 'review',
      status: 'done',
      iteration: 0,
      startedAt: 1,
      finishedAt: 2,
    })
    const body = 'two users'
    const artifact = selection.store.planReviewArtifact({
      operationId: 'open',
      artifactKey: 'doc',
      finalPath: 'runs/origin/review/v1.md',
      body,
    })
    const receipt = JSON.parse(await selection.store.stageReviewArtifact(artifact, body))
    await h.session.transaction(async (tx) => {
      await insertOne(tx, tablesOf(tx).docVersions, {
        ...reviewVersionRowOf({
          id: 'v1',
          taskId: 'origin',
          reviewNodeId: 'review',
          reviewNodeRunId: 'rn',
          sourceNodeId: 'write',
          createdAt: 1,
          decision: 'approved',
          decidedBy: 'author',
          decidedAt: 2,
        }),
        ...(await hostedContentColumnsInTx(tx, receipt.object)),
        commentsJson: JSON.stringify([source.comment]),
      })
    })
    const reader = new DatabaseCommittedReviewArtifactReader(
      db,
      selection.content,
      createContentStore({
        db,
        policy: { inlineMaxBytes: 0, externalKind: 'object' },
        transports: { object: createObjectContentTransport(objects) },
      }),
    )
    const executionStore = createHostedExecutionStore({ db, fence })
    const launches: string[] = []
    const completed = new Map<string, { owner: string; plan: ReviewRunPlan; raw: string }>()
    const workspaces = createHostedWorkspaceEffects({
      workspaces: { open: async (id) => ({ businessTaskId: 'business-' + id }) as never },
      helper: {
        async call<T>(id: string) {
          return ('patch-' + id) as T
        },
      },
      api: {
        async readFile(id: string) {
          const bytes = Buffer.from('send(event) ' + id)
          return { contentBase64: bytes.toString('base64'), size: bytes.length, version: '1' }
        },
      } as unknown as CrewStationBusinessExecution,
    })
    const root = (id: string) => hostedWorkspaceReference(id, '/work/ws')
    const ws = composeTaskWorkspaceQueries({
      load: async (id) => ({ worktreePath: root(id) }),
      contentScope: (ref) => createWorkspaceContentScope(ref, workspaces.workspaceContent),
    })
    const runs = createReviewRuns({
      facts: {
        production: async () => true,
        choices: async () => [],
        source: async (taskId, repoId) => ({
          taskId,
          repoId,
          name: taskId,
          input: { taskId },
          baseline: 'base',
          ancestry: [taskId],
          sourceRef: null,
          root: taskId,
          workspace: wsRef(root(taskId) + '/sub'),
          mount: 'sub',
        }),
        existing: async (id) => {
          const row = completed.get(id)
          return row
            ? {
                owner: row.owner,
                purpose: row.plan.purpose,
                status: 'done',
                generation: 1,
                startedAt: 1000,
                finishedAt: 1001,
                error: null,
                raw: row.raw,
              }
            : null
        },
      },
      visible: async () => true,
      read: (id, path) => ws.readDisplay(id, path),
      diff: workspaces.workspaceReads.gitDiffSnapshot,
      available: async () => [baseline.workflow, modelUpgrade.workflow],
      method: async (_actor, id) => (id === 'B' ? modelUpgrade : baseline),
      cancel: async () => {
        throw Error('unexpected cancel')
      },
      usage: async (id) => settled(completed.get(id)!.plan),
      launch: async (owner, plan, _workflow, sample) => {
        const id = plan.taskId
        const taskId = 'business-' + id,
          subtaskId = 'agent-' + id
        const identity = { taskId, subtaskId, attempt: 1, occurredAt: new Date(1000).toISOString() }
        const api = {
          async submitSubtask(parent: string) {
            launches.push(parent)
            return {
              taskId,
              id: subtaskId,
              kind: 'agent',
              attempt: 1,
              state: 'running',
              executionId: 'exec-' + id,
            }
          },
          async events() {
            return {
              items: [
                {
                  ...identity,
                  type: 'output',
                  cursor: 'c1',
                  sourceEventId: 'c1',
                  data: { stream: 'stdout', text: JSON.stringify(settled(plan).output) },
                },
                {
                  ...identity,
                  type: 'result',
                  cursor: 'c2',
                  sourceEventId: 'c2',
                  data: {
                    exitCode: 0,
                    reason: 'completed',
                    stdout: '',
                    stderr: '',
                    truncated: false,
                    finalCursor: 'c2',
                  },
                },
              ],
              hasMore: false,
              nextCursor: 'c2',
            }
          },
        } as unknown as CrewStationBusinessExecution
        const exec = createHostedExecution({
          api,
          store: executionStore,
          fence,
          sleep: async () => {},
          workspaceTaskId: async () => taskId,
        })
        const finish = await exec.run(
          {
            taskId: id,
            executionId: id,
            businessTaskId: taskId,
            requestKey: id,
            request: {
              kind: 'agent',
              name: 'review',
              prompt: JSON.stringify(sample),
              agentProfileId: 'profile',
              materialId: 'material',
            },
            agentContext: {
              version: 1,
              protocol: 'opencode',
              startupInventory: true,
              declared: emptyDeclaredManifest(),
            },
          },
          { async started() {}, async event() {}, async checkpoint() {} },
        )
        await finish.settle()
        // Recover the observed output from the durable event sequence.
        const events = await createHostedExecutionStore({ db, fence }).replay(id)
        expect(events.map((e) => e.cursor)).toEqual(['c1', 'c2'])
        const raw = events.map((e) => (e.type === 'output' ? e.data.text : '')).join('')
        completed.set(id, { owner, plan, raw })
      },
    })
    const checks = composeReviewChecks({
      db,
      archives: createArchivedReviewQueries(db),
      readBody: (path) => reader.read(path),
      // No suggestion or memory handoff is requested in this path.
      authority: () => {
        throw Error('unexpected handoff')
      },
      catalog: undefined as never,
      system: undefined as never,
      runtime: undefined as never,
      visible: runs.visible,
      reconcile: runs.reconcile,
      target: async (actor, ref) => (await runs.target(actor, ref)).target,
      method: async (actor, ref) => (await runs.method(actor, ref)).method,
      prepare: async (actor, request, ref, input, trialId) =>
        runs.plan({
          taskId: 'run-' + trialId,
          purpose: 'check-trial',
          sampleId: trialId,
          input,
          budget: request.budget,
          snapshot: await runs.target(actor, request.target),
          selected: await runs.method(actor, ref),
        }),
    })
    const { id } = await checks.create(author, {
      repoId: 'repo',
      taskId: 'origin',
      docVersionId: 'v1',
      commentId: 'c1',
      requestId: 'open',
    })
    const { revision, digest } = baseline.method
    await checks.revise(author, id, {
      expectedRevision: 1,
      expectedVersion: 1,
      requestId: 'next',
      content: {
        ...manual,
        method: { kind: 'workflow', workflow: { id: baseline.method.id, revision, digest } },
      },
    })
    await checks.action(author, id, {
      action: 'confirm',
      requestId: 'confirm',
      activeRevision: null,
      expectedRevision: 2,
      expectedVersion: 2,
    })
    expect((await checks.confirmed(reviewer, id, 2)).source.excerpt).toBe(body)
    const request = {
      target: { taskId: 'new-task', repoId: 'repo', paths: ['event.txt'] },
      revision: 2,
      budget,
    }
    const preview = await checks.preview(reviewer, id, request)
    await checks.start(reviewer, id, {
      ...request,
      expectedVersion: 3,
      requestId: 'try',
      targetDigest: preview.target.digest,
      methodDigest: preview.methodDigest,
    })
    await checks.tick()
    expect((await checks.detail(author, id)).trials[0]).toMatchObject({
      receipt: { state: 'completed' },
    })
    const evaluations = composeWorkflowEvaluations({
      db,
      runs,
      check: checks.confirmed,
      price: async (runtime, model) => ({ runtime, model, priceId: 'price-1', maxRate: 1e-6 }),
      activeReviewer: async (id) => id === 'reviewer',
    })
    const input = spec(1)
    input.cases[0]!.checkRef = { id, revision: 2 }
    const comparison = await evaluations.preview(author, input)
    expect(comparison.blockers).toEqual([])
    const batch = await evaluations.freeze(author, {
      spec: input,
      budgetConfirmed: true,
      previewDigest: comparison.digest,
      requestId: 'freeze',
    })
    await evaluations.tick()
    await evaluations.tick()
    const queue = await evaluations.queue(reviewer, batch.id)
    expect(queue.remaining).toBe(2)
    for (const item of queue.items) {
      expect(item.blind).toBe(true)
      await evaluations.verdict(reviewer, batch.id, {
        ...verdict(item.reviewId, 1, true),
        matches: [{ findingId: 'f1', issueId: 'critical-Q1' }],
      })
    }
    expect((await evaluations.queue(reviewer, batch.id)).remaining).toBe(0)
    await checks.tick()
    await evaluations.tick()
    expect([...completed.values()].map((row) => [row.owner, row.plan.purpose])).toEqual([
      ['reviewer', 'check-trial'],
      ['author', 'evaluation'],
      ['author', 'evaluation'],
    ])
    expect(launches).toEqual([...completed.keys()].map((id) => 'business-' + id))
    for (const id of ['origin', 'new-task', 'Q1']) expect(launches).not.toContain('business-' + id)
  })
})
