// RFC-747 (design §3.4): some jobs do one piece after the other. A piece that fails must not keep the ones after it
// waiting, and it is counted by itself: by whole rounds such a job looks well as long as anything else succeeds.
//
// Every case below has three pieces, the second of which cannot be done. The jobs left out of the table have the same case
// where the surroundings it needs are at hand; a new job that is counted by piece does not compile without one.
import { __resetRecoveryCountersForTest } from '@/platform/health/recoveryCounters'
import type { FailingJobKey } from '@agent-workflow/shared'
import { afterEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { DAEMON_JOB_OUTCOMES } from '@/bootstrap/daemonJobOutcomes'
import { createHumanGateContinuationWorkerDefinition } from '@/modules/collaboration/composition/committedEvents'
import {
  awaitingApprovalFusionOwners,
  listFusionSummaries,
  runFusionReconcileRound,
} from '@/modules/knowledge-evolution/application/fusionOrchestration'
import type { FusionOperations } from '@/modules/knowledge-evolution/application/ports/fusionOperations'
import type { FusionPersistenceRecord } from '@/modules/knowledge-evolution/domain/fusionRow'
import {
  createHostedWorkspaceLifecycle,
  hostedWorkspaceLifecycleOwner,
} from '@/modules/source-control/infrastructure/crewstation/workspaceLifecycle'
import { createRoomContinuation } from '@/modules/task-execution/application/drive/roomContinuation'
import type { TaskPeriodicRecoveryOperations } from '@/modules/task-execution/application/ports/taskRecoveryOperations'
import { enforceLimits } from '@/modules/task-execution/application/resourceLimitEnforcement'
import { reconcileDeadRunningRuns } from '@/modules/task-execution/infrastructure/local/deadRunReconcile'
import {
  createBackgroundJobOutcomes,
  jobOutcomeReporter,
  type BackgroundJobOutcomes,
} from '@/platform/background/jobOutcomes'
import { createLogger } from '@/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider } from './helpers/eachProvider'
import { runOneCycle } from './helpers/managedWorkerCycle'
import { oneJobRound } from './helpers/oneJobRound'

type OutcomesOf = typeof DAEMON_JOB_OUTCOMES
type CountedByPiece = {
  [Job in keyof OutcomesOf]: OutcomesOf[Job] extends 'rounds-and-pieces' ? Job : never
}[keyof OutcomesOf]
type CountedBesideItsModule =
  | 'submodule-refresh' // rfc747-repository-refresh
  | 'webhook-spool-replay' // rfc747-webhooks-not-received
  | 'webhook-terminal-control' // rfc303-terminal-worker
  | 'task-idle-timeout' // rfc350-idle-timeout-reaper
  | 'hosted-execution-settlement' // rfc370-m1-hosted-execution
  | 'hosted-workspace-command-reconciliation' // rfc370-m1-workspace-commands
  | 'event-center' // rfc370-m3-event-inbox

const PIECES = ['first', 'second', 'third'] as const

interface Work {
  readonly db: PersistenceDb
  readonly outcomes: BackgroundJobOutcomes<FailingJobKey>
  /** The pieces that are not done yet, as the job finds them. */
  waiting(): string[]
  cannotBeDone(piece: string): boolean
  /** The one effect each case is about: it throws for the piece that cannot be done. */
  carryOut(piece: string): void
}

type Round = () => Promise<unknown>

const log = createLogger('jobs-by-piece')
const unexpected = async (): Promise<never> => {
  throw new Error('unexpected call')
}

const RUNNING_FUSION: Omit<FusionPersistenceRecord, 'id' | 'currentTaskId'> = {
  skillId: 'skill',
  skillName: 'skill',
  baseSkillVersion: 1,
  preconditionToken: null,
  memoryIdsJson: '[]',
  intent: 'fuse',
  status: 'running',
  iteration: 1,
  proposedWorktreePath: null,
  proposedDiff: null,
  incorporatedMemoryIdsJson: null,
  skippedJson: null,
  changelog: null,
  appliedSkillVersion: null,
  ownerUserId: 'owner',
  createdAt: 0,
  decidedByUserId: null,
  decidedAt: null,
  decisionReason: null,
  error: null,
}

/** Running fusions whose tasks have ended, so each of them is to be ended too. */
const fusionsToEnd = (work: Pick<Work, 'waiting' | 'carryOut'>): FusionOperations => {
  const fusion = (id: string) => ({ ...RUNNING_FUSION, id, currentTaskId: id })
  const persistence: Partial<FusionOperations['persistence']> = {
    listIdsByStatus: async () => work.waiting(),
    load: async (id) => fusion(id),
    casStatus: async () => true,
    listAwaitingApprovalOwners: async () => [{ id: 'proposed', ownerUserId: 'owner' }],
    listSummaries: async () => work.waiting().map(fusion),
  }
  const tasks: Partial<FusionOperations['tasks']> = {
    async load(taskId) {
      work.carryOut(taskId)
      return { status: 'canceled', errorSummary: null, worktreePath: '/work', baseCommit: null }
    },
    release: async () => undefined,
  }
  return { persistence, tasks } as FusionOperations
}

const CASES: Record<
  Exclude<CountedByPiece, CountedBesideItsModule>,
  (work: Work) => Round | Promise<Round>
> = {
  'human-gate-continuation'(work) {
    const worker = createHumanGateContinuationWorkerDefinition({
      listPending: async () =>
        work.waiting().map((taskId) => ({ taskId, continuationRef: `decision-on-${taskId}` })),
      drive: async ({ taskId }) => work.carryOut(taskId),
      rounds: jobOutcomeReporter(work.outcomes, 'human-gate-continuation'),
    })
    return () => runOneCycle(worker.definition)
  },

  async 'workgroup-room-continuation'(work) {
    let now = 0
    const rooms = createRoomContinuation({
      assertResumable: unexpected,
      canResume: unexpected,
      // The drive right after each message found its task busy, so only the rounds get there.
      gateContinuation: async ({ taskId }) => {
        if (now > 0) work.carryOut(taskId)
      },
      log,
      now: () => now,
    })
    for (const taskId of PIECES)
      await rooms.driveAfterCommit({ taskId, intentId: `message-to-${taskId}` })
    now = 1_000
    return oneJobRound(work.outcomes, 'workgroup-room-continuation', (taskFailed) =>
      rooms.reconcile(
        {
          isPending: async ({ taskId }) => work.waiting().includes(taskId),
          interruptPending: unexpected,
        },
        taskFailed,
      ),
    )
  },

  'fusion-reconcile': (work) =>
    oneJobRound(work.outcomes, 'fusion-reconcile', (fusionFailed) =>
      runFusionReconcileRound({ operations: fusionsToEnd(work) }, fusionFailed, log),
    ),

  'resource-limits': (work) =>
    oneJobRound(work.outcomes, 'resource-limits', async (taskFailed) => {
      await enforceLimits(
        {
          persistence: {
            listRunningTasks: async () =>
              work.waiting().map((id) => ({
                id,
                maxDurationMs: 1_000,
                maxTotalTokens: null,
                runningMs: 5_000,
                runningSince: null,
              })),
            callHumanWaits: async () => [],
            listTaskStatuses: async () => [],
            sumTaskTokens: async () => 0,
            readTaskClock: async () => null,
            // Only a task that was canceled takes the reason.
            writeLimitReason: async ({ taskId }) => !work.waiting().includes(taskId),
            recordLimitCancellation: async () => undefined,
          },
          cancelTask: async (taskId) => work.carryOut(taskId),
        },
        taskFailed,
      )
    }),

  'task-orphan-reconcile': (work) => {
    const run = (taskId: string) => ({
      id: `run-of-${taskId}`,
      taskId,
      nodeId: 'node',
      status: 'running' as const,
      pid: 999,
      startedAt: 0,
      spawnBinaryPath: null,
      spawnLaunchNonce: null,
      parentNodeRunId: null,
      containerRunId: null,
      childTaskId: null,
      seq: 1,
      iteration: 0,
      rerunCause: null,
    })
    const operations: TaskPeriodicRecoveryOperations = {
      listPeriodicReconcileCandidates: async () => work.waiting().map(run),
      // Without its workflow nobody can say whether the program that is gone was all there was to the task.
      loadPeriodicReconcileSnapshot: async (taskId) => ({
        workflowSnapshot: work.cannotBeDone(taskId)
          ? '{'
          : JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
        runs: [run(taskId)],
        childTaskStatuses: {},
      }),
      findHeldRuntimeSessionId: async () => null,
      interruptNodeRun: async () => true,
      repairRuntimeSessionLeaseAfterOrphanReap: async () => 0,
      async interruptPeriodicTaskIfIdle({ taskId }) {
        work.carryOut(taskId)
        return true
      },
      recordEvent: async () => undefined,
    }
    return oneJobRound(work.outcomes, 'task-orphan-reconcile', async (taskFailed) => {
      await reconcileDeadRunningRuns({
        operations,
        graceMs: 0,
        probeProcessAlive: () => false,
        taskHasDriver: () => false,
        taskFailed,
      })
    })
  },

  async 'hosted-workspace-lifecycle'(work) {
    const { hostedTaskWorkspaces } = tablesOf(work.db)
    for (const owner of PIECES)
      await insertOne(work.db, hostedTaskWorkspaces, {
        taskId: owner,
        requestKey: `aw-task:installation:${owner}`,
        businessTaskId: `platform-task-of-${owner}`,
        state: 'closing',
        createdAt: 0,
        updatedAt: 0,
      })
    const lifecycleOwner = hostedWorkspaceLifecycleOwner(
      createHostedWorkspaceLifecycle({
        db: work.db,
        api: {} as Parameters<typeof createHostedWorkspaceLifecycle>[0]['api'],
        fence: {
          current: () => ({ epoch: 1, leaseId: 'lease', instanceId: 'instance' }),
          assertHeld: async () => undefined,
        },
        workspaces: {
          async close(owner) {
            work.carryOut(owner)
            await work.db
              .update(hostedTaskWorkspaces)
              .set({ state: 'closed' })
              .where(eq(hostedTaskWorkspaces.taskId, owner))
            return true
          },
          superseded: unexpected,
        },
        commands: { hasUnsettledCommands: unexpected },
        activity: { activeVolumeOwners: async () => new Set() },
        held: () => false,
      }),
    )
    const rounds = jobOutcomeReporter(work.outcomes, 'hosted-workspace-lifecycle')
    return async () => {
      // It goes on until it is told to stop, and is told so when its first pass has ended.
      const stop = new AbortController()
      await lifecycleOwner.run(stop.signal, {
        ...rounds,
        ended(open) {
          rounds.ended(open)
          stop.abort()
        },
      })
    }
  },
}

afterEach(() => __resetRecoveryCountersForTest())

describeEachProvider('RFC-747: a job that does one piece after the other', (harness) => {
  test.each(Object.keys(CASES) as (keyof typeof CASES)[])(
    '%s does the pieces before and after the one that fails, and counts only that one',
    async (job) => {
      const outcomes = createBackgroundJobOutcomes<FailingJobKey>({ now: Date.now })
      const done: string[] = []
      let broken = true
      const cannotBeDone = (piece: string) => broken && piece === 'second'
      const round = await CASES[job]({
        db: harness.db,
        outcomes,
        waiting: () => PIECES.filter((piece) => !done.includes(piece)),
        cannotBeDone,
        carryOut(piece) {
          if (cannotBeDone(piece)) throw new Error('the second cannot be done')
          done.push(piece)
        },
      })
      const counted = () =>
        outcomes.failing().map((entry) => [entry.job, entry.piece, entry.failures])

      await round()
      expect([...done].sort()).toEqual(['first', 'third'])
      expect(counted()).toEqual([[job, 'second', 1]])

      // Rounds in which everything else is well do not hide it.
      await round()
      expect(counted()).toEqual([[job, 'second', 2]])

      broken = false
      await round()
      expect([...done].sort()).toEqual(['first', 'second', 'third'])
      expect(counted()).toEqual([])
    },
  )
})

test('the badge and the list of merges open although one of them cannot be ended', async () => {
  const operations = fusionsToEnd({
    waiting: () => [...PIECES],
    carryOut(fusion) {
      if (fusion === 'second') throw new Error('its task cannot be read')
    },
  })
  expect(await awaitingApprovalFusionOwners({ operations })).toEqual([
    { id: 'proposed', ownerUserId: 'owner' },
  ])
  expect((await listFusionSummaries({ operations })).map(({ id }) => id)).toEqual([...PIECES])
})
