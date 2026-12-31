import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-328 code-host effect contract: every real mutation send owns one durable
// attempt, existing transport retries remain live, and earlier ambiguity is
// retained unless a later applied response resolves the logical operation.

import { nodeRunFixture, readNodeRunFixtures, taskFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { createTaskExecutionContext } from '@/modules/task-execution/application/taskExecutionContext'
import { createCodeHostEffectAttemptObserver } from '@/modules/task-execution/application/codeHostEffectObserver'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { operationFamilyKey, requestHash } from '@/modules/task-execution/domain/executionEffect'
import { canonicalJson, type LineageSlot } from '@/modules/task-execution/domain/executionIntent'
import { runCodeHostCallNode } from '@/modules/task-execution/engine/node/code-host-call/runCodeHostCallNode'
import { createCodeHostNodeExecutionPorts } from '@/modules/task-execution/composition/codeHostNodeExecution'
import { Semaphore } from '@/platform/contracts/semaphore'
import type { Logger } from '@/platform/logging/logger'
import { codeHostNodeRequests } from '@/modules/integration/composition'
import { executeCodeHostCall } from '@/modules/integration/infrastructure/codeHost/call'
import { probeCodeHostMutation } from '@/modules/integration/infrastructure/codeHost/recoveryProbe'
import {
  CODE_HOST_ACTIONS,
  CODE_HOST_METHODS,
  CODE_HOST_PROVIDERS,
  codeHostActionDef,
  codeHostBindingCandidates,
  isUnsupportedBinding,
  type CodeHostAction,
  type CodeHostProvider,
} from '@agent-workflow/shared'
import {
  buildCodeHostRecoveryDescriptor,
  classifyCodeHostProbeResponse,
  codeHostRecoveryClass,
} from '@/modules/task-execution/domain/codeHostRecovery'
import { createVerifiedOutcomeUnknownClosure } from '@/modules/task-execution/domain/ownership'
import { submitTaskContinuation as submitTaskContinuationInTransaction } from '@/modules/task-execution/infrastructure/taskContinuationAdmission'
// RFC-359 W10：同步 store 上的 `closeOutcomeUnknownAndRelease` 生产零调用方、已删除；
// 这里改指两个引擎共用的那一份。
import { closeOutcomeUnknownAndRelease } from '@/modules/task-execution/infrastructure/effectQuiescence'
import { createTaskExecutionTestModule } from './helpers/taskExecutionModule'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { submitIntent } from './helpers/continuationAdmission'

async function fixture(
  db: PersistenceDb,
  taskId: string,
  action: CodeHostAction = 'custom',
  provider: CodeHostProvider = 'gitlab',
) {
  const nodeRunId = `${taskId}-code-host-node`
  const slotPath: readonly LineageSlot[] = [
    { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: 1 },
  ]
  await taskFixture(db, {
    id: taskId,
    name: taskId,
    workflowId: 'workflow-rfc328-codehost',
    workflowSnapshot: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
    workflowVersion: 1,
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/worktree',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: 1,
    executionLineageId: taskId,
    lineageSlotPathJson: canonicalJson(slotPath),
  })
  await nodeRunFixture(db, { id: nodeRunId, taskId, nodeId: 'code-host', status: 'running' })
  const module = createTaskExecutionTestModule(`daemon-${taskId}`)
  const intent = await submitIntent(db, {
    intentId: `intent-${taskId}`,
    request: {
      taskId,
      kind: 'launch',
      source: 'rest',
      actorUserId: 'actor-1',
      expectedTaskRevision: 1,
      scope: {
        executionLineageId: taskId,
        continuationSlotKey: `${taskId}:root`,
        slotPath,
        operationGeneration: 0,
      },
      payload: { v: 1 },
    },
  })
  const claim = await module.claim({ db, intentId: intent.intentId })
  module.claimGate.leave(claim.permit)
  const persistence = createTaskExecutionPersistence(db, {
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    collaborationReads: o2Ports(db).collaborationReads,
    activeUsers: o2Ports(db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(db).recoveryEvents,
  })
  const context = createTaskExecutionContext({
    intentId: intent.intentId,
    token: claim.token,
    persistence,
  })
  const family = operationFamilyKey({
    executionLineageId: taskId,
    slotPath,
    effectKind: 'code-host-mutation',
    stableActionOrdinal: `${action}:0`,
  })
  const identity = {
    executionLineageId: taskId,
    operationFamilyKey: family,
    operationGeneration: 0,
    operationKey: `${taskId}:${action}`,
    requestHash: requestHash({ provider, action, fixture: taskId }),
    slotPathJson: canonicalJson(slotPath),
    slotPathDigest: requestHash(canonicalJson(slotPath)),
    resourceKeys: [`code-host:${provider}:${taskId}`],
  } as const
  const observer = createCodeHostEffectAttemptObserver({
    persistence: persistence.effects,
    context,
    action,
    nodeRunId,
    identity,
  })
  return {
    db,
    observer,
    module,
    taskId,
    nodeRunId,
    family,
    slotPath,
    identity,
    context,
    persistence,
    provider,
    action,
  }
}

function settleTerminal(
  observer: ReturnType<typeof createCodeHostEffectAttemptObserver>,
  nodeRunId: string,
  patch: Readonly<{
    status?: 'done' | 'failed'
    errorMessage?: string
    failureCode?: string
  }> = {},
): Promise<boolean> {
  return observer.settleTerminal({
    nodeRunId,
    status: patch.status ?? 'done',
    reason: 'rfc328-code-host-attempt-test',
    finishedAt: 30,
    ...(patch.errorMessage === undefined ? {} : { errorMessage: patch.errorMessage }),
    ...(patch.failureCode === undefined ? {} : { failureCode: patch.failureCode }),
  })
}

function deps(
  observer: ReturnType<typeof createCodeHostEffectAttemptObserver>,
  fetchImpl: (url: string, init?: BunFetchRequestInit) => Promise<Response>,
  provider: CodeHostProvider = 'gitlab',
) {
  return {
    connection: {
      provider,
      baseUrl:
        provider === 'gitlab' ? 'https://gitlab.example/api/v4' : 'https://api.github.example',
      repositoryUrlPrefixes: [],
      token: 'aw-rfc328-fixture-token', // gitleaks:allow
      rejectUnauthorized: true,
    },
    ctx: { ports: {}, triggerContext: null },
    projectFallback: { ok: true as const, value: 'group%2Frepo' },
    sleep: async () => {},
    fetchImpl,
    attemptObserver: observer,
  }
}

function response(status: number): Response {
  return new Response('{"ok":true}', {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

interface ApproveRemoteState {
  head: string
  approved: boolean
  approvalReset: boolean
  reviewDismissed: boolean
}

async function approveResponseLossDriftFixture(input: {
  db: PersistenceDb
  taskId: string
  provider: CodeHostProvider
  drift: (state: ApproveRemoteState) => void
}): Promise<{ state: ApproveRemoteState; sends: number }> {
  const h = await fixture(input.db, input.taskId, 'mr.approve', input.provider)
  const state: ApproveRemoteState = {
    head: 'head-before-approve',
    approved: false,
    approvalReset: false,
    reviewDismissed: false,
  }
  let sends = 0
  let requestBody: unknown = null
  const outcome = await executeCodeHostCall(
    {
      provider: input.provider,
      action: 'mr.approve',
      params: {
        project: input.provider === 'gitlab' ? 'group/repo' : 'owner/repo',
        mr: '17',
      },
    },
    deps(
      h.observer,
      async (_url, init) => {
        sends += 1
        expect(init?.method).toBe('POST')
        if (typeof init?.body === 'string' && init.body.length > 0) {
          requestBody = JSON.parse(init.body)
        }
        // The fake provider commits the approval, then loses the response.
        state.approved = true
        throw new Error('approve-response-lost-after-provider-commit')
      },
      input.provider,
    ),
  )
  expect(outcome.ok).toBe(false)
  expect(sends).toBe(1)
  expect(requestBody ?? {}).not.toHaveProperty('sha')
  expect(requestBody ?? {}).not.toHaveProperty('commit_id')
  expect(state.approved).toBe(true)

  // Drift happens strictly after the original request. Its current projection
  // cannot prove whether that exact old request applied.
  input.drift(state)
  expect(h.observer.outcomeUnknown()).toBe(true)
  expect(await settleTerminal(h.observer, h.nodeRunId)).toBe(true)

  const { taskExecutionEffects, taskExecutionLineageOperationRecords } = tablesOf(h.db)
  const unresolved = (
    await h.db.select({ id: taskExecutionEffects.id }).from(taskExecutionEffects).limit(1)
  )[0]!
  const owner = (await h.module.ownershipFor(h.db).read(h.taskId))!
  await closeOutcomeUnknownAndRelease(h.db, {
    token: h.context.token,
    intentId: `intent-${h.taskId}`,
    proof: createVerifiedOutcomeUnknownClosure({
      taskId: h.taskId,
      ownerRevision: owner.revision,
      epoch: owner.epoch,
      quiescenceDigest: `approve-drift-${input.taskId}`,
      unresolvedEffectIds: [unresolved.id],
      verifiedAt: 20,
    }),
    endedByDaemon: false,
    now: 20,
  })
  expect(
    (
      await h.db
        .select({ state: taskExecutionLineageOperationRecords.decisionState })
        .from(taskExecutionLineageOperationRecords)
        .where(eq(taskExecutionLineageOperationRecords.recordKind, 'replay-decision'))
        .limit(1)
    )[0]?.state,
  ).toBe('requires-actor')
  expect(sends).toBe(1) // actorless closure/recovery performs no second approval send.
  return { state, sends }
}

describeEachProvider('RFC-328 code-host per-send attempt ledger', (harness) => {
  test('every registry action, provider and candidate gets a recovery class and the probe that class needs', () => {
    // Every request the registry can send: the declared candidates, and any method for a custom call.
    const sends = CODE_HOST_ACTIONS.flatMap((action) =>
      CODE_HOST_PROVIDERS.flatMap((provider) => {
        const binding = codeHostActionDef(action).bindings[provider]
        const requests: readonly { readonly method: string; readonly path: string }[] =
          action === 'custom'
            ? CODE_HOST_METHODS.map((method) => ({ method, path: '/any' }))
            : isUnsupportedBinding(binding)
              ? []
              : codeHostBindingCandidates(binding)
        return requests.map(({ method, path }) => ({ action, provider, method, path }))
      }),
    )
    expect([...new Set(sends.map((send) => send.action))].sort()).toEqual(
      [...CODE_HOST_ACTIONS].sort(),
    )
    expect(sends.length).toBeGreaterThan(50)
    const probesByClass = {
      'R-READ': ['actor-replay'],
      'R-ACTOR': ['actor-replay'],
      'R-EXACT': ['exact-body'],
      'R-PARTIAL': ['draft-existence-partial'],
      'R-RUN-RETRY': ['run-generation-advanced'],
      'R-STATE': [
        'discussion-resolved',
        'commit-status-projection',
        'labels-contain',
        'assignees',
        'merge-state',
        'pipeline-terminal-state',
      ],
    } as const
    for (const { action, provider, method, path } of sends) {
      const recoveryClass = codeHostRecoveryClass(action, method)
      const { probe } = buildCodeHostRecoveryDescriptor({
        provider,
        action,
        candidateId: `${action}:c0`,
        method,
        pathname: path,
        query: {},
        body: {},
        baseUrl: 'https://code-host.example',
      })
      expect([action, provider, method, recoveryClass === 'R-READ']).toEqual([
        action,
        provider,
        method,
        method === 'GET',
      ])
      expect(probesByClass[recoveryClass] as readonly string[]).toContain(probe.kind)
      // An approval leaves nothing behind that could be read back: a person repeats it.
      if (action === 'mr.approve') expect(recoveryClass).toBe('R-ACTOR')
    }

    const githubDefaultStatus = buildCodeHostRecoveryDescriptor({
      provider: 'github',
      action: 'commit-status.set',
      candidateId: 'commit-status.set:c0',
      method: 'POST',
      pathname: '/repos/owner/repo/statuses/deadbeef',
      query: {},
      body: { state: 'success' },
      baseUrl: 'https://api.github.example',
    })
    expect(githubDefaultStatus.probe).toMatchObject({
      kind: 'commit-status-projection',
      pathname: '/repos/owner/repo/commits/deadbeef/statuses',
    })
    expect(
      classifyCodeHostProbeResponse({
        descriptor: githubDefaultStatus,
        status: 200,
        body: JSON.stringify([
          {
            state: 'success',
            context: 'default',
            description: null,
            target_url: null,
          },
        ]),
      }),
    ).toMatchObject({ kind: 'applied', proofCode: 'effective-commit-status-matched' })
  })

  test('deterministic postcondition mismatches keep convergent and run-retry capability', () => {
    const runRetry = buildCodeHostRecoveryDescriptor({
      provider: 'github',
      action: 'pipeline.retry',
      candidateId: 'pipeline.retry:c0',
      method: 'POST',
      pathname: '/repos/owner/repo/actions/runs/7/rerun-failed-jobs',
      query: {},
      baseUrl: 'https://api.github.example',
      preMutationResponse: { status: 200, body: '{"run_attempt":2}' },
    })
    expect(
      classifyCodeHostProbeResponse({
        descriptor: runRetry,
        status: 200,
        body: '{"run_attempt":2}',
      }).kind,
    ).toBe('definitely-not-applied')
    expect(
      classifyCodeHostProbeResponse({
        descriptor: runRetry,
        status: 200,
        body: '{"run_attempt":3}',
      }).kind,
    ).toBe('applied')

    const merge = buildCodeHostRecoveryDescriptor({
      provider: 'github',
      action: 'mr.merge',
      candidateId: 'mr.merge:c0',
      method: 'PUT',
      pathname: '/repos/owner/repo/pulls/17/merge',
      query: {},
      body: {},
      baseUrl: 'https://api.github.example',
      preMutationResponse: {
        status: 200,
        body: '{"head":{"sha":"head-a"}}',
      },
    })
    expect(
      classifyCodeHostProbeResponse({
        descriptor: merge,
        status: 200,
        body: '{"merged":false,"head":{"sha":"head-a"}}',
      }).kind,
    ).toBe('definitely-not-applied')
    expect(
      classifyCodeHostProbeResponse({
        descriptor: merge,
        status: 200,
        body: '{"merged":false,"head":{"sha":"head-b"}}',
      }).kind,
    ).toBe('unknown')

    const label = buildCodeHostRecoveryDescriptor({
      provider: 'github',
      action: 'label.add',
      candidateId: 'label.add:c0',
      method: 'POST',
      pathname: '/repos/owner/repo/issues/17/labels',
      query: {},
      body: { labels: ['bug'] },
      baseUrl: 'https://api.github.example',
    })
    expect(classifyCodeHostProbeResponse({ descriptor: label, status: 200, body: '[]' }).kind).toBe(
      'definitely-not-applied',
    )
  })

  test('ambiguous mr.approve pauses actorless replay but the existing manual command runs generation N+1', async () => {
    const h = await fixture(harness.db, 'task-approve-manual', 'mr.approve', 'gitlab')
    let ambiguousSends = 0
    const ambiguous = await executeCodeHostCall(
      {
        provider: 'gitlab',
        action: 'mr.approve',
        params: { project: 'group/repo', mr: '7' },
      },
      deps(
        h.observer,
        async () => {
          ambiguousSends += 1
          throw new Error('approve-response-lost-after-apply')
        },
        'gitlab',
      ),
    )
    expect(ambiguous.ok).toBe(false)
    expect(ambiguousSends).toBe(1) // POST keeps the existing no-network-retry contract.
    expect(h.observer.outcomeUnknown()).toBe(true)
    expect(await settleTerminal(h.observer, h.nodeRunId)).toBe(true)

    const { taskExecutionEffects, taskExecutionLineageOperationRecords } = tablesOf(h.db)
    const unresolved = (
      await h.db.select({ id: taskExecutionEffects.id }).from(taskExecutionEffects).limit(1)
    )[0]!
    const owner = (await h.module.ownershipFor(h.db).read(h.taskId))!
    await closeOutcomeUnknownAndRelease(h.db, {
      token: h.context.token,
      intentId: `intent-${h.taskId}`,
      proof: createVerifiedOutcomeUnknownClosure({
        taskId: h.taskId,
        ownerRevision: owner.revision,
        epoch: owner.epoch,
        quiescenceDigest: 'approve-runtime-and-sibling-quiescence',
        unresolvedEffectIds: [unresolved.id],
        verifiedAt: 20,
      }),
      endedByDaemon: false,
      now: 20,
    })
    expect(
      (
        await h.db
          .select({ state: taskExecutionLineageOperationRecords.decisionState })
          .from(taskExecutionLineageOperationRecords)
          .where(eq(taskExecutionLineageOperationRecords.recordKind, 'replay-decision'))
          .limit(1)
      )[0]?.state,
    ).toBe('requires-actor')

    const manualIntentId = 'intent-approve-manual-generation-1'
    // RFC-359：同步的 `submitTaskContinuationTx` 随它唯一的调用方
    // （`sqliteTaskDecisionParticipant.ts` 的 `dbTxSync` 体）一起退役；判据锁的是**准入语义**
    // （resume intent 落行 + operationGeneration 推进），与解释无关，改走中立孪生。
    await databaseSessionFor(h.db).transaction(
      async (tx) =>
        await submitTaskContinuationInTransaction(tx, {
          taskId: h.taskId,
          intentId: manualIntentId,
          kind: 'resume',
          source: 'mcp',
          actorUserId: 'actor-2',
          payload: { v: 1 },
          now: 21,
          advanceOperationGeneration: true,
        }),
    )
    const claim = await h.module.claim({ db: h.db, intentId: manualIntentId })
    h.module.claimGate.leave(claim.permit)
    const nextNodeRunId = `${h.taskId}-code-host-node-generation-1`
    await nodeRunFixture(h.db, {
      id: nextNodeRunId,
      taskId: h.taskId,
      nodeId: 'code-host',
      status: 'running',
    })
    const nextObserver = createCodeHostEffectAttemptObserver({
      persistence: createTaskExecutionPersistence(h.db, {
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
        collaborationReads: o2Ports(h.db).collaborationReads,
        activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(h.db).recoveryEvents,
      }).effects,
      context: createTaskExecutionContext({
        intentId: manualIntentId,
        token: claim.token,
        persistence: createTaskExecutionPersistence(h.db, {
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(h.db).historyRestrictions,
          collaborationReads: o2Ports(h.db).collaborationReads,
          activeUsers: o2Ports(h.db).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(h.db).recoveryEvents,
        }),
      }),
      action: 'mr.approve',
      nodeRunId: nextNodeRunId,
      identity: { ...h.identity, operationGeneration: 1 },
    })
    let manualSends = 0
    const applied = await executeCodeHostCall(
      {
        provider: 'gitlab',
        action: 'mr.approve',
        params: { project: 'group/repo', mr: '7' },
      },
      deps(
        nextObserver,
        async () => {
          manualSends += 1
          return response(201)
        },
        'gitlab',
      ),
    )
    expect(applied.ok).toBe(true)
    expect(manualSends).toBe(1)
    expect(await settleTerminal(nextObserver, nextNodeRunId)).toBe(true)
    expect(
      (
        await h.db
          .select({ state: taskExecutionLineageOperationRecords.decisionState })
          .from(taskExecutionLineageOperationRecords)
          .where(eq(taskExecutionLineageOperationRecords.recordKind, 'replay-decision'))
          .limit(1)
      )[0]?.state,
    ).toBe('consumed')
    expect(
      (
        await h.db
          .select({ generation: taskExecutionEffects.operationGeneration })
          .from(taskExecutionEffects)
      )
        .map((row) => row.generation)
        .sort(),
    ).toEqual([0, 1])
  })

  test('mr.approve response loss followed by HEAD advance stays actor-replay', async () => {
    const result = await approveResponseLossDriftFixture({
      db: harness.db,
      taskId: 'task-approve-head-advance',
      provider: 'gitlab',
      drift: (state) => {
        state.head = 'head-after-approve'
      },
    })
    expect(result.state).toMatchObject({
      head: 'head-after-approve',
      approved: true,
      approvalReset: false,
      reviewDismissed: false,
    })
  })

  test('GitLab approval reset after response loss cannot disprove the old approval', async () => {
    const result = await approveResponseLossDriftFixture({
      db: harness.db,
      taskId: 'task-approve-gitlab-reset',
      provider: 'gitlab',
      drift: (state) => {
        state.approved = false
        state.approvalReset = true
      },
    })
    expect(result.state).toMatchObject({ approved: false, approvalReset: true })
  })

  test('GitHub review dismissal after response loss cannot disprove the old approval', async () => {
    const result = await approveResponseLossDriftFixture({
      db: harness.db,
      taskId: 'task-approve-github-dismissal',
      provider: 'github',
      drift: (state) => {
        state.approved = false
        state.reviewDismissed = true
      },
    })
    expect(result.state).toMatchObject({ approved: false, reviewDismissed: true })
  })

  test('mr.approve keeps the existing 429 retry and normal success path', async () => {
    const h = await fixture(harness.db, 'task-approve-429', 'mr.approve', 'github')
    let sends = 0
    const outcome = await executeCodeHostCall(
      {
        provider: 'github',
        action: 'mr.approve',
        params: { project: 'owner/repo', mr: '11' },
      },
      deps(
        h.observer,
        async () => {
          sends += 1
          return sends === 1 ? response(429) : response(200)
        },
        'github',
      ),
    )
    expect(outcome.ok).toBe(true)
    expect(sends).toBe(2)
    expect(await settleTerminal(h.observer, h.nodeRunId)).toBe(true)
  })

  test('a response-lost pipeline cancel is adopted after one read-only state probe', async () => {
    const h = await fixture(harness.db, 'task-pipeline-cancel-probe', 'pipeline.cancel', 'gitlab')
    let mutationSends = 0
    let pipelineStatus = 'running'
    const callDeps = deps(
      h.observer,
      async (_url, init) => {
        expect(init?.method).toBe('POST')
        mutationSends += 1
        pipelineStatus = 'canceled'
        throw new Error('cancel-response-lost-after-provider-commit')
      },
      'gitlab',
    )
    const outcome = await executeCodeHostCall(
      {
        provider: 'gitlab',
        action: 'pipeline.cancel',
        params: { project: 'group/repo', pipeline: '31' },
      },
      callDeps,
    )
    expect(outcome.ok).toBe(false)
    expect(mutationSends).toBe(1)

    const descriptor = h.observer.terminalRecoveryDescriptor()
    expect(descriptor?.probe.kind).toBe('pipeline-terminal-state')
    let probeReads = 0
    const probe = await probeCodeHostMutation({
      descriptor: descriptor!,
      resolveConnection: async () => callDeps.connection,
      fetchImpl: async (url, init) => {
        expect(init?.method).toBe('GET')
        expect(url).toBe('https://gitlab.example/api/v4/projects/group%2Frepo/pipelines/31')
        probeReads += 1
        return new Response(JSON.stringify({ status: pipelineStatus }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    expect(probe).toMatchObject({ kind: 'applied', proofCode: 'pipeline-canceled' })
    expect(await h.observer.resolveTerminalProbe(probe)).toBe('applied')
    expect(
      await settleTerminal(h.observer, h.nodeRunId, {
        errorMessage: 'pipeline-cancel-projected',
      }),
    ).toBe(true)
    expect(probeReads).toBe(1)
    const { taskExecutionEffects, nodeRuns, taskExecutionEffectAttempts } = tablesOf(h.db)
    expect((await h.db.select().from(taskExecutionEffects).limit(1))[0]?.state).toBe('succeeded')
    expect(
      (await h.db.select({ errorMessage: nodeRuns.errorMessage }).from(nodeRuns).limit(1))[0]
        ?.errorMessage,
    ).toBe('pipeline-cancel-projected')
    expect(await h.db.select().from(taskExecutionEffectAttempts)).toMatchObject([
      { state: 'succeeded', applicationEvidence: 'applied' },
    ])
  })

  test('a still-existing draft authorizes one same-generation delete retry', async () => {
    const h = await fixture(harness.db, 'task-draft-delete-probe', 'review.draft-discard', 'gitlab')
    let draftExists = true
    let mutationSends = 0
    const firstDeps = deps(
      h.observer,
      async (_url, init) => {
        expect(init?.method).toBe('DELETE')
        mutationSends += 1
        throw new Error('delete-request-did-not-reach-provider')
      },
      'gitlab',
    )
    const first = await executeCodeHostCall(
      {
        provider: 'gitlab',
        action: 'review.draft-discard',
        params: { project: 'group/repo', mr: '9', draft: '73' },
      },
      firstDeps,
    )
    expect(first.ok).toBe(false)
    expect(mutationSends).toBe(3) // Existing DELETE transport retry policy is unchanged.

    const descriptor = h.observer.terminalRecoveryDescriptor()
    expect(descriptor?.probe.kind).toBe('draft-existence-partial')
    const probe = await probeCodeHostMutation({
      descriptor: descriptor!,
      resolveConnection: async () => firstDeps.connection,
      fetchImpl: async (_url, init) => {
        expect(init?.method).toBe('GET')
        return new Response(draftExists ? '{"id":73}' : '{}', {
          status: draftExists ? 200 : 404,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    expect(probe).toMatchObject({
      kind: 'definitely-not-applied',
      proofCode: 'exact-draft-still-exists',
    })
    expect(await h.observer.resolveTerminalProbe(probe)).toBe('retry-authorized')

    const retried = await executeCodeHostCall(
      {
        provider: 'gitlab',
        action: 'review.draft-discard',
        params: { project: 'group/repo', mr: '9', draft: '73' },
      },
      deps(
        h.observer,
        async (_url, init) => {
          expect(init?.method).toBe('DELETE')
          mutationSends += 1
          draftExists = false
          return new Response(null, { status: 204 })
        },
        'gitlab',
      ),
    )
    expect(retried.ok).toBe(true)
    expect(await settleTerminal(h.observer, h.nodeRunId)).toBe(true)
    expect(mutationSends).toBe(4)
    expect(draftExists).toBe(false)
    const { taskExecutionEffectAttempts, taskExecutionEffects } = tablesOf(h.db)
    expect(
      await h.db
        .select({
          state: taskExecutionEffectAttempts.state,
          evidence: taskExecutionEffectAttempts.applicationEvidence,
        })
        .from(taskExecutionEffectAttempts)
        .orderBy(taskExecutionEffectAttempts.attemptNo),
    ).toEqual([
      { state: 'retry-authorized', evidence: 'ambiguous' },
      { state: 'retry-authorized', evidence: 'ambiguous' },
      { state: 'retry-authorized', evidence: 'definitely-not-applied' },
      { state: 'succeeded', evidence: 'applied' },
    ])
    expect(
      await h.db
        .select({ generation: taskExecutionEffects.operationGeneration })
        .from(taskExecutionEffects),
    ).toEqual([{ generation: 0 }])
  })

  test('custom GET/PUT/PATCH/DELETE network, 5xx and every-method 429 retry stay unchanged', async () => {
    const methods = ['GET', 'PUT', 'PATCH', 'DELETE'] as const
    for (const method of methods) {
      const h = await fixture(harness.db, `task-custom-transport-${method.toLowerCase()}`)
      let sends = 0
      const outcome = await executeCodeHostCall(
        {
          provider: 'gitlab',
          action: 'custom',
          params: {},
          request: { method, path: '/probe' },
          allowDestructive: method === 'DELETE',
        },
        deps(h.observer, async () => {
          sends += 1
          if (sends === 1) throw new Error('network-before-response')
          return sends === 2 ? response(503) : response(200)
        }),
      )
      expect(outcome.ok, method).toBe(true)
      expect(sends, method).toBe(3)
      expect(await settleTerminal(h.observer, h.nodeRunId), method).toBe(method !== 'GET')
    }

    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const h = await fixture(harness.db, `task-custom-429-${method.toLowerCase()}`)
      let sends = 0
      const outcome = await executeCodeHostCall(
        {
          provider: 'gitlab',
          action: 'custom',
          params: {},
          request: { method, path: '/probe' },
          allowDestructive: method === 'DELETE',
        },
        deps(h.observer, async () => {
          sends += 1
          return sends === 1 ? response(429) : response(200)
        }),
      )
      expect(outcome.ok, method).toBe(true)
      expect(sends, method).toBe(2)
      expect(await settleTerminal(h.observer, h.nodeRunId), method).toBe(method !== 'GET')
    }
  })

  test('custom PUT keeps the network retry and later applied result with prior ambiguity audit', async () => {
    const h = await fixture(harness.db, 'task-codehost-success')
    let sends = 0
    const outcome = await executeCodeHostCall(
      {
        provider: 'gitlab',
        action: 'custom',
        params: {},
        request: { method: 'PUT', path: '/probe' },
      },
      deps(h.observer, async () => {
        sends += 1
        if (sends === 1) throw new Error('response-lost-after-send')
        return response(200)
      }),
    )
    expect(outcome.ok).toBe(true)
    expect(sends).toBe(2)
    expect(h.observer.outcomeUnknown()).toBe(false)
    expect(await settleTerminal(h.observer, h.nodeRunId, { errorMessage: 'projected' })).toBe(true)
    const {
      nodeRuns,
      taskExecutionEffectAttempts,
      taskExecutionEffects,
      taskExecutionLineageOperationRecords,
    } = tablesOf(h.db)
    expect(
      (await h.db.select({ errorMessage: nodeRuns.errorMessage }).from(nodeRuns).limit(1))[0]
        ?.errorMessage,
    ).toBe('projected')

    const attempts = await h.db
      .select({ state: taskExecutionEffectAttempts.state })
      .from(taskExecutionEffectAttempts)
      .orderBy(taskExecutionEffectAttempts.attemptNo)
    expect(attempts).toEqual([{ state: 'retry-authorized' }, { state: 'succeeded' }])
    const effect = (await h.db.select().from(taskExecutionEffects).limit(1))[0]!
    expect(effect.state).toBe('succeeded')
    expect(JSON.parse(effect.receiptJson ?? '{}')).toMatchObject({ priorAmbiguityCount: 1 })
    expect(
      (
        await h.db
          .select({ generation: taskExecutionLineageOperationRecords.highestSettledGeneration })
          .from(taskExecutionLineageOperationRecords)
          .limit(1)
      )[0]?.generation,
    ).toBe(0)
  })

  // Until 2026-12-31 the second call waited for the first one until the drive ended, and the drive waited for the second.
  test('beside a call whose outcome nobody knows, one about the same object fails at once and is not sent', async () => {
    const h = await fixture(harness.db, 'task-two-calls', 'mr.approve')
    const sent: string[] = []
    const call = (id: string, mr: string) =>
      ({
        id,
        kind: 'code-host-call',
        provider: 'gitlab',
        action: 'mr.approve',
        params: { project: 'group/repo', mr },
      }) as const
    const nodes = [call('one', '17'), call('two', '17'), call('elsewhere', '18')]
    const log: Logger = {
      debug() {},
      info() {},
      warn() {},
      error() {},
      child: () => log,
    }
    const ports = createCodeHostNodeExecutionPorts({
      taskId: h.taskId,
      definition: { $schema_version: 4, inputs: [], nodes, edges: [] } as never,
      containerOf: new Map(),
      triggerContext: null,
      codeHostSem: new Semaphore(3),
      log,
      task: { workflowVersion: 1, executionLineageId: h.taskId, repoUrl: null, repoCount: 1 },
      opts: {
        executionContext: h.context,
        codeHostConnections: { resolve: async () => deps(h.observer, fetch).connection },
        codeHostRequests: codeHostNodeRequests,
        codeHostFetch: async (url) => {
          sent.push(new URL(url).pathname)
          if (url.includes('/17/')) throw new Error('the answer never came')
          return response(201)
        },
        nodeStatus: { broadcastNodeStatus() {} } as never,
        persistence: h.persistence,
      },
    })
    const [one, two, elsewhere] = await Promise.all(
      nodes.map((node) =>
        runCodeHostCallNode(ports, {
          node: node as never,
          task: { taskId: h.taskId },
          scope: { scopeId: null },
          containerRunId: null,
          iteration: 0,
          execution: {},
        }),
      ),
    )
    expect(elsewhere).toMatchObject({ kind: 'ok' })
    expect(sent.filter((path) => path.includes('/17/'))).toHaveLength(1)
    // Either of the two may have been first.
    const [first, second] = [one!, two!].sort((a, b) => (a.message < b.message ? -1 : 1))
    expect(first).toEqual({
      kind: 'failed',
      summary: 'remote mutation outcome unknown',
      message: 'task-execution-outcome-unknown',
    })
    const LOCKED = expect.stringMatching(/an earlier operation broke off: .*the answer never came/)
    expect(second).toEqual({
      kind: 'failed',
      summary: LOCKED,
      message: 'task-execution-recovery-required',
      brokeOff: true,
    })
    const refused = (await readNodeRunFixtures(h.db, { taskId: h.taskId })).find(
      (run) => run.failureCode === 'task-execution-recovery-required',
    )
    expect(refused).toMatchObject({ status: 'failed', errorMessage: LOCKED })
  })

  test('later definite failure cannot erase the first ambiguous send', async () => {
    const h = await fixture(harness.db, 'task-codehost-unknown')
    let sends = 0
    const outcome = await executeCodeHostCall(
      {
        provider: 'gitlab',
        action: 'custom',
        params: {},
        request: { method: 'PUT', path: '/probe' },
      },
      deps(h.observer, async () => {
        sends += 1
        if (sends === 1) throw new Error('response-lost-after-send')
        return response(400)
      }),
    )
    expect(outcome.ok).toBe(false)
    expect(sends).toBe(2)
    expect(h.observer.outcomeUnknown()).toBe(true)
    expect(await settleTerminal(h.observer, h.nodeRunId, { status: 'failed' })).toBe(true)
    const { taskExecutionEffectAttempts, taskExecutionEffects } = tablesOf(h.db)
    expect(
      await h.db
        .select({ state: taskExecutionEffectAttempts.state })
        .from(taskExecutionEffectAttempts)
        .orderBy(taskExecutionEffectAttempts.attemptNo),
    ).toEqual([{ state: 'retry-authorized' }, { state: 'recovery-required' }])
    expect(
      (
        await h.db.select({ state: taskExecutionEffects.state }).from(taskExecutionEffects).limit(1)
      )[0]?.state,
    ).toBe('open')
  })

  test('POST still retries 429, records both sends, and performs no new 5xx/network retry', async () => {
    const h = await fixture(harness.db, 'task-codehost-post')
    let sends = 0
    const outcome = await executeCodeHostCall(
      {
        provider: 'gitlab',
        action: 'custom',
        params: {},
        request: { method: 'POST', path: '/probe' },
      },
      deps(h.observer, async () => {
        sends += 1
        return sends === 1 ? response(429) : response(201)
      }),
    )
    expect(outcome.ok).toBe(true)
    expect(sends).toBe(2)
    expect(await settleTerminal(h.observer, h.nodeRunId)).toBe(true)
    const { taskExecutionEffectAttempts } = tablesOf(h.db)
    expect(await h.db.select().from(taskExecutionEffectAttempts)).toHaveLength(2)

    const network = await fixture(harness.db, 'task-codehost-post-network')
    let networkSends = 0
    const failed = await executeCodeHostCall(
      {
        provider: 'gitlab',
        action: 'custom',
        params: {},
        request: { method: 'POST', path: '/probe' },
      },
      deps(network.observer, async () => {
        networkSends += 1
        throw new Error('post-response-lost')
      }),
    )
    expect(failed.ok).toBe(false)
    expect(networkSends).toBe(1)
    expect(network.observer.outcomeUnknown()).toBe(true)
    expect(await settleTerminal(network.observer, network.nodeRunId, { status: 'failed' })).toBe(
      true,
    )
  })
})
