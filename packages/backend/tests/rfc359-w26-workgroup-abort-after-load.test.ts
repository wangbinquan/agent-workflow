import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
// The real persistence port supplies every row and commit. Only host arrival
// and load continuation are held to expose cancellation during an async read.
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { WorkgroupRuntimeConfig } from '@agent-workflow/shared'
import { createLogger } from '@/platform/logging/logger'
// RFC-395 II-a: exercise the surviving production builders and constant leaf.
import { WORKGROUP_TURN_MEMBER_NODE_ID as WG_MEMBER_NODE_ID } from '@agent-workflow/shared'
import { composeWorkgroupTaskRoomClarifyParticipantFactory } from '@/modules/collaboration/composition/workgroupTaskRoomClarify'
import { createWorkgroupClarifyAskGate } from '@/modules/collaboration/composition'
import { composeWorkgroupHostLedgerParticipantFactory } from '@/modules/task-execution/composition/workgroupHostLedger'
import type {
  WorkgroupTurnHostRequest,
  WorkgroupTurnHostResult,
} from '@/modules/task-execution/application/ports/workgroupTurnsOperations'
import { createWorkgroupTurnsOperations } from '@/modules/task-execution/engine/task/workgroup/workgroupTurns'
import type { WorkgroupTurnsPersistencePort } from '@/modules/task-execution/application/ports/workgroupTurns'
import { createWorkgroupTurnsPersistence } from '@/modules/task-execution/infrastructure/workgroupTurnsPersistence'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { createAgent } from './helpers/model/resourceWrites'
import { createAgentExecutionQueries } from './helpers/executionResourceQueries'
import { noEarlierAnswers, questionsOf } from './helpers/workgroupTurns'

function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

async function scenario(harness: ProviderHarness, holdSettlement: boolean) {
  const db = harness.db
  const taskId = 'w26-abort-task'
  const cardId = 'w26-abort-card'
  const pastRunId = 'w26-past-run'
  const now = 1_700_000_000_000
  // Same ordinary agent and free-collaboration setup as RFC-215 C-3(c).
  const agent = await createAgent(db, {
    name: 'wg-a',
    description: '',
    outputs: [],
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd: 'work',
  })
  const config: WorkgroupRuntimeConfig = {
    workgroupId: 'wg1',
    workgroupName: 'squad',
    mode: 'free_collab',
    leaderMemberId: null,
    switches: { shareOutputs: true, directMessages: true, blackboard: true },
    maxRounds: 30,
    completionGate: false,
    instructions: 'x',
    goal: 'ship it',
    members: [
      {
        id: 'm-a',
        memberType: 'agent',
        agentName: 'wg-a',
        agentId: agent.id,
        userId: null,
        displayName: 'alpha',
        roleDesc: '',
      },
    ],
  }
  const { workgroupAssignments, workgroupMessages } = tablesOf(db)
  await workflowFixture(db, {
    id: 'w26-abort-workflow',
    name: 'host',
    definition: '{}',
    builtin: true,
  })
  await taskFixture(db, {
    id: taskId,
    name: 'wg-batch-task',
    workflowId: 'w26-abort-workflow',
    workflowSnapshot: '{}',
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    repoPath: '/tmp/never-read',
    worktreePath: '/tmp/never-read-wt',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: now,
    workgroupId: config.workgroupId,
    workgroupConfigJson: JSON.stringify(config),
  })
  await nodeRunFixture(db, {
    id: pastRunId,
    taskId,
    nodeId: WG_MEMBER_NODE_ID,
    status: 'done',
    rerunCause: 'wg-message-turn',
    shardKey: 'msg:m-a:0',
    startedAt: now,
  })
  await insertOne(db, workgroupAssignments, {
    id: cardId,
    taskId,
    round: 0,
    source: 'self_claim',
    assigneeMemberId: null,
    title: 'parallel card',
    briefMd: 'brief of parallel card',
    status: 'open',
    createdAt: now,
    updatedAt: now,
  })
  await insertOne(db, workgroupMessages, {
    id: 'w26-human-message',
    taskId,
    round: 0,
    authorKind: 'human',
    authorUserId: 'u1',
    kind: 'chat',
    bodyMd: '@alpha please look',
    mentionsJson: JSON.stringify(['m-a']),
    createdAt: now,
  })

  const controller = new AbortController()
  const batchStarted = deferred()
  const loadWindow = deferred()
  const settlementEntered = deferred()
  const settlementReleased = deferred()
  const settlementCommitted = deferred()
  const loadReturned = deferred()
  const requests: WorkgroupTurnHostRequest[] = []
  const pauseWrites: Array<string | null> = []
  const windows: Array<{ before: boolean; after: boolean; assignmentStatus: string | undefined }> =
    []
  let heldRunningSnapshot = false
  const actual = createWorkgroupTurnsPersistence({
    db,
    createAgentExecutionQueries,
    hostLedgerFactory: composeWorkgroupHostLedgerParticipantFactory({
      collaboration: composeWorkgroupTaskRoomClarifyParticipantFactory(taskExecutionParticipants),
    }),
    clarifyAskGate: createWorkgroupClarifyAskGate(db, taskExecutionParticipants),
  })
  const persistence: WorkgroupTurnsPersistencePort = {
    ...actual,
    async load(id) {
      const before = controller.signal.aborted
      const snapshot = await actual.load(id)
      if (
        !heldRunningSnapshot &&
        snapshot?.assignments.find((card) => card.id === cardId)?.status === 'running'
      ) {
        heldRunningSnapshot = true
        // The message turn finished after the real batch-start commit, while
        // the batch is still awaiting its host. Read count alone cannot prove
        // that commit has completed on an asynchronous provider.
        // Keep this exact real snapshot while that original request completes.
        loadWindow.resolve()
        await settlementEntered.promise
        if (!holdSettlement) {
          await settlementCommitted.promise
          await tick()
        }
        windows.push({
          before,
          after: controller.signal.aborted,
          assignmentStatus: snapshot?.assignments.find((card) => card.id === cardId)?.status,
        })
        loadReturned.resolve()
      }
      return snapshot
    },
    async commit(input) {
      const settlesBatch = input.operations.some(
        (operation) =>
          operation.kind === 'transition-assignment' &&
          operation.assignmentId === cardId &&
          operation.to === 'done',
      )
      if (settlesBatch) {
        settlementEntered.resolve()
        if (holdSettlement) await settlementReleased.promise
      }
      const receipt = await actual.commit(input)
      if (
        receipt.committed &&
        input.operations.some(
          (operation) =>
            operation.kind === 'transition-assignment' &&
            operation.assignmentId === cardId &&
            operation.to === 'running',
        )
      ) {
        batchStarted.resolve()
      }
      for (const operation of input.operations) {
        if (operation.kind === 'set-pause-reason') pauseWrites.push(operation.reason)
      }
      if (settlesBatch) settlementCommitted.resolve()
      return receipt
    },
  }
  const originalHost = (request: WorkgroupTurnHostRequest): Promise<WorkgroupTurnHostResult> => {
    requests.push(request)
    if (requests.length >= 2) queueMicrotask(() => controller.abort())
    return Promise.resolve<WorkgroupTurnHostResult>(
      (request.hostOutputPorts ?? []).includes('wg_task_results')
        ? {
            status: 'done',
            outputs: { wg_task_results: JSON.stringify([{ task: 1, summary: 'card ok' }]) },
          }
        : { status: 'done', outputs: { wg_messages: '[]' } },
    )
  }
  const drive = createWorkgroupTurnsOperations(persistence).drive({
    taskId,
    signal: controller.signal,
    log: createLogger('w26-abort-load'),
    host: {
      ...noEarlierAnswers,
      ...questionsOf(harness.db, taskId),
      async runHost(request) {
        if ((request.hostOutputPorts ?? []).includes('wg_task_results')) await loadWindow.promise
        else await batchStarted.promise
        return await originalHost(request)
      },
    },
  })
  return {
    taskId,
    cardId,
    pastRunId,
    drive,
    controller,
    batchStarted,
    requests,
    pauseWrites,
    windows,
    settlementReleased,
    settlementCommitted,
    loadReturned,
    loadWindow,
  }
}

describeEachProvider('RFC-359 W26 workgroup cancellation after load', (harness) => {
  test('cancellation during the real load continuation wins over its stale running-card snapshot', async () => {
    const run = await scenario(harness, false)
    try {
      const result = await run.drive
      expect(result.kind).toBe('canceled')
      expect(run.windows).toEqual([{ before: false, after: true, assignmentStatus: 'running' }])
      expect(run.controller.signal.aborted).toBe(true)
      expect(run.requests).toHaveLength(2)
      expect(
        run.requests.map((request) => (request.hostOutputPorts ?? []).includes('wg_task_results')),
      ).toEqual([false, true])
      const { workgroupAssignments, nodeRuns, workgroupTaskState } = tablesOf(harness.db)
      const cards = await harness.db
        .select()
        .from(workgroupAssignments)
        .where(eq(workgroupAssignments.taskId, run.taskId))
      expect(cards.map((card) => ({ id: card.id, status: card.status }))).toEqual([
        { id: run.cardId, status: 'done' },
      ])
      const hosts = await harness.db.select().from(nodeRuns).where(eq(nodeRuns.taskId, run.taskId))
      expect(hosts.filter((row) => row.id !== run.pastRunId).map((row) => row.status)).toEqual([
        'pending',
        'pending',
      ])
      expect(run.pauseWrites).toEqual([])
      const state = await harness.db
        .select()
        .from(workgroupTaskState)
        .where(eq(workgroupTaskState.taskId, run.taskId))
      expect(state[0]?.pauseReason).toBeNull()
    } finally {
      run.batchStarted.resolve()
      run.loadWindow.resolve()
      run.settlementReleased.resolve()
      run.controller.abort()
      await run.drive
    }
  })

  test('the post-load cancellation waits for the original in-flight commit before returning', async () => {
    const run = await scenario(harness, true)
    let returned = false
    void run.drive.then(() => {
      returned = true
    })
    try {
      await run.loadReturned.promise
      await tick()
      expect(run.windows).toEqual([{ before: false, after: true, assignmentStatus: 'running' }])
      expect(run.requests).toHaveLength(2)
      expect(run.controller.signal.aborted).toBe(true)
      expect(returned).toBe(false)
      const { workgroupAssignments } = tablesOf(harness.db)
      const before = await harness.db
        .select()
        .from(workgroupAssignments)
        .where(eq(workgroupAssignments.id, run.cardId))
      expect(before[0]?.status).toBe('running')
      run.settlementReleased.resolve()
      expect((await run.drive).kind).toBe('canceled')
      await run.settlementCommitted.promise
      const after = await harness.db
        .select()
        .from(workgroupAssignments)
        .where(eq(workgroupAssignments.id, run.cardId))
      expect(after[0]?.status).toBe('done')
      expect(run.pauseWrites).toEqual([])
    } finally {
      run.batchStarted.resolve()
      run.loadWindow.resolve()
      run.settlementReleased.resolve()
      run.controller.abort()
      await run.drive
    }
  })
})
