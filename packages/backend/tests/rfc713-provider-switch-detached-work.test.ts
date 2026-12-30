// RFC-713 (RFC-294 P1, review-2026-12-16 R43; design/RFC-713-provider-switch-long-work-and-bounded-freeze/design.md
// §0 第 3、5 条, §3) — the second batch's detached and background work under a provider switch's freeze.
//
// Why this file exists: after RFC-712 the freeze drained requests, MCP tools, webhooks and task execution, but some work
// still wrote the source after `frozen`:
//   - I-10 the workgroup's late dismissed-humans kick, a 2.5 s timer no freeze waited for;
//   - I-11 run-observability's version bump (and late marks) after a task deletion, and an archive's post-commit bump —
//     `void` writes nothing drained;
//   - I-16 the MCP runtime-test pause raced its aborted turns against its own 30 s cap and ignored a reconcile a timer
//     had started;
//   - I-17 a statistic job still running past its stop grace could still write a projection mark;
//   - the model-run handles (memory distill, process insight) made the pause wait for a model run of up to an hour, and a
//     distill aborted by a pause would have been counted as a failed attempt.
// This file locks the batch's answers: the late kick and the bumps run as the application's admitted work (counted and
// drained, the late kick's wait cut short by the close, skipped on a shutdown or when refused); the runtime-test pause
// for a provider switch has no cap of its own and waits for a timer's reconcile; the statistic jobs' marks are fenced by
// their stop; a provider switch's stop aborts the model run of the distill and process-insight ticks, leaving their rows
// `running` for the next start's recovery. The oracle, where a database is involved: once the admission is closed and
// drained (or the handle stopped and drained), the statement recorder sees no insert / update / delete / replace until
// everything held has been released and has settled.
import { uncheckedRounds, uncheckedOutcomes, uncheckedSessionJobs } from './helpers/jobOutcomes'
import { testTaskCommandContext } from './helpers/taskCommandContext'
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import {
  SYSTEM_USER_ID,
  decodeTaskWorkgroupConfig,
  type ObservationActual,
  type ObservationJobRequest,
  type ObservationSummary,
  type ObservationWsMessage,
} from '@agent-workflow/shared'
import { createApplicationWork } from '@/platform/background/applicationWork'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { appHome } from '@/platform/configuration/installationPaths'
// I-10
import {
  WORKGROUP_LATE_KICK_WORK_KIND,
  createWorkgroupTaskRoomCommands,
} from '@/modules/task-execution/application/workgroup/taskRoomCommands'
import type {
  WorkgroupTaskRoomSession,
  WorkgroupTaskRoomTaskParticipantInTx,
  WorkgroupTaskRoomTransactionRunner,
} from '@/modules/task-execution/application/ports/workgroupTaskRoom'
// I-11
import {
  OBSERVATION_VERSION_BUMP_WORK_KIND,
  createObservationProjection,
} from '@/modules/run-observability/application/projection/projection'
import { createProjectionStore } from '@/modules/run-observability/infrastructure/projection/projectionStore'
import type { ProjectionStore } from '@/modules/run-observability/application/projection/ports'
// I-17
import {
  createStatisticJobMarkFence,
  createStatisticJobs,
} from '@/modules/run-observability/application/statistics/statisticJobs'
import { createStatisticJobQueries } from '@/modules/run-observability/infrastructure/statistics/jobQueries'
import { createStatisticJobStore } from '@/modules/run-observability/infrastructure/statistics/statisticJobStore'
// Model-run handles
import { distillTick as productionDistillTick } from '@/modules/memory/application/distill/schedule'
import { enqueueDistillJob, recoverRunning } from '@/modules/memory/application/distill/schedule'
import { distillRuntimeProfile } from '@/modules/memory/application/distill/distillRuntimeProfile'
import { DrizzleMemoryDistillWorkStore } from '@/modules/memory/infrastructure/memoryDistillWorkStore'
import { createInsightAnalyses } from '@/modules/run-observability/application/process/insightAnalyses'
import type { InsightRunRequest } from '@/modules/run-observability/application/process/ports/insightRunner'
import { createInsightPersistence } from '@/modules/run-observability/infrastructure/insightPersistence'
import { createProcessTexts } from '@/modules/run-observability/application/process/processTexts'
import { createSubjectActivity } from '@/modules/run-observability/application/process/subjectActivity'
import { createPollingDaemonRuntimeHandleFactory } from '../src/bootstrap/daemonProviderRuntimeHandles'
import { createDaemonProviderRuntimeSession } from '../src/bootstrap/daemonProviderRuntimeSession'
import { composeLocalSystemAgentRunFamilySelection } from '@/bootstrap/runFamilyProviders'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { createNodeRunQueries, createNodeOutputQueries } from '@/modules/task-execution/composition'
import { createFileReviewArtifactContent } from '@/modules/collaboration/infrastructure/local/fileReviewArtifactContent'
import { DatabaseCommittedReviewArtifactReader } from '@/modules/collaboration/infrastructure/committedReviewArtifactReader'
import {
  createClarifyAnswerQueries,
  createReviewFeedbackSourceQueries,
} from '@/modules/collaboration/composition'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import type {
  SystemAgentRunOptions,
  SystemAgentRunResult,
} from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'
import type { ProcessTextItem } from '@/platform/contracts/processFacts'
// I-16
import { createMcpRuntimeTestsRealtimeTopic } from '@/modules/resource-catalog/composition'
import { composeApplicationConfigurationBinding } from '@/modules/system-operations/composition/applicationConfiguration'
import { isRuntimeMcpTestEligible } from '@/modules/runtime-management/composition/runtimeDrivers'
import { AuthorityClaimRegistry } from './helpers/operationContext'
import { composeMcpCatalog } from '../src/modules/resource-catalog/composition/mcpOperations'
import { composeResourceCatalogFor } from '../src/modules/resource-catalog/composition/providerResourceCatalog'
import { composeMcpRuntimeTestProvider } from '../src/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import {
  createLocalMcpDiagnosticsApplication,
  type LocalMcpDiagnosticsApplicationInput,
} from '@/modules/resource-catalog/composition/localMcpDiagnostics'
import { createMcpDiagnosticsApplication as createSelectedMcpDiagnosticsApplication } from '@/modules/resource-catalog/composition/mcpDiagnostics'
import { createLocalMcpDiagnosticsEffects } from '@/modules/resource-catalog/infrastructure/local/mcpDiagnosticsEffects'
import { type LocalMcpDiagnosticRunFixture } from '@/modules/task-execution/composition/localMcpDiagnosticRunner'
import { composeLocalMcpDiagnosticRunnerSelection } from '@/bootstrap/runFamilyProviders'
import { ResourceOperationCoordinator } from '../src/modules/resource-catalog/infrastructure/resourceOperationCoordinator'
import { mcpOperationConfigHashOf } from '../src/modules/resource-catalog/domain/mcpOperationRevision'
import { createAccountDirectoryReads } from './helpers/accountDirectoryReads'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import { buildActor } from './helpers/auth/actor'
import { canonicalBinaryPath } from './fixtures/platformPaths'
import { DrizzleRuntimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import {
  getMcpByIdForTest as getMcpById,
  type McpCatalogTestBinding as McpServiceBinding,
} from './helpers/mcpServiceBinding'
import { QUIET_ACL_CHANGE_NOTICE } from './helpers/webSocketRevalidation'
import { fakeProcessSources, person, taskUnit } from './helpers/processMetricsFakes'
import {
  T0,
  deferred,
  handClock,
  macrotask,
  plannedAssemblers,
  recordingStore,
  seedUnitRow,
} from './helpers/rfc633ProjectionFixtures'
import { captureTopic, memoryRealtimeOf, testRealtimeTopics } from './helpers/realtimeTopics'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { taskKnowledgeQueriesFor } from './helpers/taskKnowledge'
import { defaultDistillPolicy, runtimeManagementDistillRuntimes } from './helpers/memoryDistill'
import { taskFixture, workflowFixture } from './helpers/model'
import { useScopedEnv } from './helpers/scopedEnv'
import { workInFlight } from './helpers/applicationWorkFixture'

const scopedEnv = useScopedEnv()

const WRITE = /^(insert|update|delete|replace)\b/i
/** The writes among recorded statements (the oracle: none may reach a frozen source). */
function writesOf(statements: ReadonlyArray<{ readonly sql: string }>): string[] {
  return statements
    .map((statement) => statement.sql.trim().replace(/\s+/g, ' '))
    .filter((sql) => WRITE.test(sql))
    .map((sql) => sql.slice(0, 80))
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * An application work admission whose launches are recorded by kind (the real mechanism underneath): `kinds` every
 * launch asked for, `admitted` the ones the admission let run.
 */
function recordedWork() {
  const admission = createApplicationWork()
  const kinds: string[] = []
  const admitted: string[] = []
  const work: ApplicationWork = {
    launch(kind, run, options) {
      kinds.push(kind)
      const launched = admission.work.launch(kind, run, options)
      if (launched.admitted) admitted.push(kind)
      return launched
    },
    async run(kind, run, options) {
      kinds.push(kind)
      const outcome = await admission.work.run(kind, run, options)
      if (outcome.admitted) admitted.push(kind)
      return outcome
    },
  }
  return { work, control: admission.control, kinds, admitted }
}

// =====================================================================================================================
// I-10 — the workgroup's late dismissed-humans kick
// =====================================================================================================================

function humanMember(id: string, ref: string) {
  return {
    id,
    memberType: 'human',
    agentName: null,
    agentId: null,
    userId: ref,
    displayName: ref,
    roleDesc: '',
  }
}

/**
 * The room's commands over a fake room session and participant (as in rfc679-workgroup-room-session-handover): a running
 * free-collaboration room whose last human leaves. `fresh` is what each dismissed-humans kick reads (first the immediate
 * kick, then the late one); `null` reads the task as gone. Records each continuation with the time it was asked for.
 */
function lateKickRoom(work: ApplicationWork, fresh: ReadonlyArray<string | null>) {
  const continued: Array<{ readonly at: number; readonly operationRef: string }> = []
  const drives: number[] = []
  const reads = [...fresh]
  let loads = 0
  const config = {
    workgroupId: 'wg-1',
    workgroupName: 'squad',
    mode: 'free_collab',
    leaderMemberId: null,
    switches: { shareOutputs: false, directMessages: true, blackboard: true },
    maxRounds: 5,
    completionGate: false,
    instructions: '',
    goal: 'ship',
    members: [
      {
        id: 'm-work',
        memberType: 'agent',
        agentName: 'worker',
        agentId: 'ag-2',
        userId: null,
        displayName: 'worker',
        roleDesc: '',
      },
      humanMember('m-carol', 'u-carol'),
    ],
  }
  const workgroupConfig = decodeTaskWorkgroupConfig(JSON.stringify(config))
  const snapshot = {
    subject: { kind: 'workgroup', sourceId: 'wg-1' },
    id: 't-1',
    name: 'task',
    ownerUserId: 'u-owner',
    status: 'running',
    workgroupId: 'wg-1',
    workgroupConfig,
    workflowSnapshot: '{}',
    triggerContextJson: null,
  }
  const participant = {
    loadVisible: async () => snapshot,
    load: async () => {
      loads += 1
      const status = reads.shift()
      return status === undefined || status === null ? null : { ...snapshot, status }
    },
    listHostRuns: async () => [],
    replaceConfig: async () => true,
    dismissOpenClarifyParksForAutonomous: async () => ({
      dismissedSessions: 0,
      canceledParkRuns: [],
      assignmentShardKeys: [],
    }),
    continueTask: async (input: { readonly identity: { readonly operationRef: string } }) => {
      continued.push({ at: performance.now(), operationRef: input.identity.operationRef })
      return { intentId: `intent-${continued.length}`, closedHolderIds: [] }
    },
  } as unknown as WorkgroupTaskRoomTaskParticipantInTx
  const session = {
    loadState: async () => ({
      gateStatus: 'idle',
      gateSummary: null,
      gateRejectedComment: null,
      pauseReason: null,
      dw: null,
    }),
    resolveAddedAgents: async () => new Map(),
    listMessageIds: () => Promise.resolve([]),
    listAssignments: () => Promise.resolve([]),
    requeueAwaitingHuman: async () => [],
    decideGate: async () => true,
    insertMessage: async () => undefined,
    insertJoinCursor: async () => undefined,
  } as unknown as WorkgroupTaskRoomSession
  const runner: WorkgroupTaskRoomTransactionRunner = (body) => body(session, participant)
  let sequence = 0
  const commands = createWorkgroupTaskRoomCommands(
    {
      work,
      continuation: {
        assertResumable: async () => {},
        canResume: async () => true,
        driveAfterCommit: async () => {
          drives.push(performance.now())
        },
      },
      activeUsers: { findActiveUserIds: async (ids) => new Set(ids) },
      dynamicWorkflow: {
        validateGenerated: async (_authority, input) => input.definition,
        create: async () => ({ id: 'wf', name: 'wf' }),
      },
      systemUserId: 'system',
      broadcast: () => {},
      now: () => 1_000,
      id: () => `id-${++sequence}`,
      processFactChanges: NO_PROCESS_FACT_CHANGES,
    },
    runner,
  )
  const dismissLastHuman = async () =>
    await commands.updateConfig(
      { user: { id: 'u-owner' } } as never,
      {
        taskId: 't-1',
        submission: {
          kind: 'json-body' as const,
          body: JSON.stringify({ removeMemberIds: ['m-carol'] }),
        },
      },
      testTaskCommandContext(),
    )
  return { dismissLastHuman, continued, drives, loads: () => loads }
}

const KICK = 'workgroup-task-room.dismissed-humans-kick.v1'

describe('RFC-713 I-10: the late dismissed-humans kick is the application’s admitted work', () => {
  test('outside a switch: counted while it waits, it still kicks a room still parked about 2.5 s later', async () => {
    const admission = recordedWork()
    // The immediate kick reads the room still running; the late one reads it parked.
    const room = lateKickRoom(admission.work, ['running', 'awaiting_human'])
    const started = performance.now()
    await room.dismissLastHuman()
    expect(room.continued).toEqual([])
    expect(admission.admitted).toEqual([WORKGROUP_LATE_KICK_WORK_KIND])
    expect(await workInFlight(admission.control)).toEqual({ [WORKGROUP_LATE_KICK_WORK_KIND]: 1 })
    await eventually(
      async () => room.continued.length,
      (count) => count === 1,
      { what: 'the late kick', timeoutMs: 6_000, intervalMs: 20 },
    )
    const late = room.continued[0]!
    expect(late.operationRef).toBe(KICK)
    // The beat waits its 2.5 s before it reads (timer jitter aside).
    expect(late.at - started).toBeGreaterThanOrEqual(2_400)
    expect(room.drives).toHaveLength(1)
    expect(await admission.control.drain(Date.now() + 5_000)).toEqual({ drained: true })
  }, 15_000)

  test('a provider switch’s close cuts the wait short: the kick lands at once and the drain waits for it', async () => {
    const admission = recordedWork()
    const room = lateKickRoom(admission.work, ['running', 'awaiting_human'])
    await room.dismissLastHuman()
    expect(await workInFlight(admission.control)).toEqual({ [WORKGROUP_LATE_KICK_WORK_KIND]: 1 })
    const closedAt = performance.now()
    admission.control.close()
    const drain = await admission.control.drain(Date.now() + 5_000)
    const drainedAt = performance.now()
    expect(drain).toEqual({ drained: true })
    // The kick ran before the drain resolved, well inside the 2.5 s it would otherwise have waited.
    expect(room.continued.map((entry) => entry.operationRef)).toEqual([KICK])
    expect(room.continued[0]!.at).toBeLessThanOrEqual(drainedAt)
    expect(drainedAt - closedAt).toBeLessThan(1_000)
    expect(room.drives).toHaveLength(1)
    // Nothing more once drained: past the original 2.5 s mark no further continuation or drive.
    await sleep(2_700)
    expect(room.continued).toHaveLength(1)
    expect(room.drives).toHaveLength(1)
    expect(room.loads()).toBe(2)
  }, 15_000)

  test('a daemon shutdown’s close skips the kick; the drain resolves at once', async () => {
    const admission = recordedWork()
    const room = lateKickRoom(admission.work, ['running', 'awaiting_human'])
    await room.dismissLastHuman()
    const closedAt = performance.now()
    admission.control.close('daemon-shutdown')
    expect(await admission.control.drain(Date.now() + 5_000)).toEqual({ drained: true })
    expect(performance.now() - closedAt).toBeLessThan(1_000)
    await sleep(2_700)
    expect(room.continued).toEqual([])
    expect(room.drives).toEqual([])
    // Only the immediate kick read the room.
    expect(room.loads()).toBe(1)
  }, 15_000)

  test('a closed admission at update time: the immediate kick still runs, no late kick is launched', async () => {
    const admission = recordedWork()
    // The immediate kick finds the room parked and continues it.
    const room = lateKickRoom(admission.work, ['awaiting_human', 'awaiting_human'])
    admission.control.close()
    await room.dismissLastHuman()
    expect(room.continued.map((entry) => entry.operationRef)).toEqual([KICK])
    // The late kick asked and was refused: nothing admitted, nothing counted.
    expect(admission.kinds).toEqual([WORKGROUP_LATE_KICK_WORK_KIND])
    expect(admission.admitted).toEqual([])
    expect(await workInFlight(admission.control)).toEqual({})
    await sleep(2_700)
    expect(room.continued).toHaveLength(1)
    expect(room.loads()).toBe(1)
  }, 15_000)
})

// =====================================================================================================================
// I-11 — run observation's version bump and late marks after a deletion; an archive's post-commit bump
// =====================================================================================================================

describeEachProvider(
  'RFC-713 I-11: a deletion’s and an archive’s follow-up projection writes are admitted work',
  (harness: ProviderHarness) => {
    const UNIT = 'gone'
    const scopesOf = async (store: ProjectionStore) => Object.fromEntries(await store.versions())

    function deletionWorld(
      work: ApplicationWork,
      replace: (
        recorded: ReturnType<typeof recordingStore>,
        real: ProjectionStore,
      ) => void = () => {},
    ) {
      const real = createProjectionStore(harness.db)
      const recorded = recordingStore(real)
      replace(recorded, real)
      const frames: ObservationWsMessage[] = []
      const projection = createObservationProjection({
        work,
        db: harness.db,
        sources: fakeProcessSources({}).sources,
        store: recorded.store,
        assemblers: plannedAssemblers().assemblers,
        clock: handClock(T0 + 1_000).now,
        rounds: uncheckedRounds,
        isolation: harness.capabilities.isolation,
        owner: 'rfc713',
        report: (error) => {
          throw error
        },
      })
      projection.frames.subscribe((frame) => {
        frames.push(frame)
      })
      const deleteUnit = async () => {
        await seedUnitRow(harness.db, { unitId: UNIT })
        await harness.session.transaction(async (tx) => {
          await projection.deletion.deletedInTx(tx, { taskIds: [UNIT], ancestorTaskIds: [] })
        })
      }
      return { real, recorded, projection, frames, deleteUnit }
    }

    test('open: the bump is counted while it runs, the drain waits for it, nothing is written after', async () => {
      const admission = recordedWork()
      const entered = deferred()
      const gate = deferred()
      const world = deletionWorld(admission.work, (recorded, real) => {
        recorded.replace('bumpVersions', async (...args: unknown[]) => {
          entered.resolve()
          await gate.promise
          return await real.bumpVersions(
            args[0] as Parameters<ProjectionStore['bumpVersions']>[0],
            args[1] as number,
          )
        })
      })
      await world.deleteUnit()
      world.projection.deletion.afterDeletedCommit([UNIT])
      await entered.promise
      expect(admission.admitted).toEqual([OBSERVATION_VERSION_BUMP_WORK_KIND])
      expect(await workInFlight(admission.control)).toEqual({
        [OBSERVATION_VERSION_BUMP_WORK_KIND]: 1,
      })
      // The freeze: close, then drain — it does not resolve while the bump is held.
      admission.control.close()
      let drained = false
      const draining = admission.control.drain(Date.now() + 10_000).then((outcome) => {
        drained = true
        return outcome
      })
      await macrotask()
      await sleep(50)
      expect(drained).toBe(false)
      gate.resolve()
      expect(await draining).toEqual({ drained: true })
      // Drained ⇒ the bump has landed: the versions moved before the drain answered.
      expect(await scopesOf(world.real)).toMatchObject({ 'capability:workflow:wf-1': 1 })
      const recording = harness.recordStatements()
      await sleep(200)
      recording.stop()
      expect(writesOf(recording.statements)).toEqual([])
      await eventually(
        async () => world.frames.filter((frame) => frame.type === 'observation.changed').length,
        (count) => count > 0,
        { what: 'the changed frame' },
      )
    })

    test('closed: the deletion’s bump is skipped — no write, no frame, nothing counted', async () => {
      const admission = recordedWork()
      const world = deletionWorld(admission.work)
      await world.deleteUnit()
      const before = await scopesOf(world.real)
      admission.control.close()
      const recording = harness.recordStatements()
      world.projection.deletion.afterDeletedCommit([UNIT])
      await sleep(200)
      recording.stop()
      expect(writesOf(recording.statements)).toEqual([])
      expect(world.recorded.count('bumpVersions')).toBe(0)
      expect(admission.kinds).toEqual([OBSERVATION_VERSION_BUMP_WORK_KIND])
      expect(admission.admitted).toEqual([])
      expect(await workInFlight(admission.control)).toEqual({})
      expect(world.frames.filter((frame) => frame.type === 'observation.changed')).toEqual([])
      expect(await scopesOf(world.real)).toEqual(before)
    })

    test('late (deferred) marks are admitted work too: written while open, skipped while closed', async () => {
      for (const open of [true, false]) {
        const admission = recordedWork()
        const marked: unknown[] = []
        const world = deletionWorld(admission.work, (recorded, real) => {
          // A late-arriving referencing unit (PostgreSQL READ COMMITTED) comes back as a deferred mark.
          recorded.replace('tombstoneInTx', async (...args: unknown[]) => {
            const result = await real.tombstoneInTx(
              args[0] as Parameters<ProjectionStore['tombstoneInTx']>[0],
              args[1] as readonly string[],
              args[2] as number,
              args[3] as Parameters<ProjectionStore['tombstoneInTx']>[3],
            )
            return {
              ...result,
              deferredMarks: [{ unitId: 'holder', unitKind: 'task', reason: 'transition' }],
            }
          })
          recorded.replace('mark', async (...args: unknown[]) => {
            marked.push(args[0])
            return await real.mark(
              args[0] as Parameters<ProjectionStore['mark']>[0],
              args[1] as number,
            )
          })
        })
        await world.deleteUnit()
        if (!open) admission.control.close()
        world.projection.deletion.afterDeletedCommit([UNIT])
        if (open) {
          expect(admission.admitted).toEqual([
            OBSERVATION_VERSION_BUMP_WORK_KIND,
            OBSERVATION_VERSION_BUMP_WORK_KIND,
          ])
          admission.control.close()
          expect(await admission.control.drain(Date.now() + 10_000)).toEqual({ drained: true })
          expect(marked).toHaveLength(1)
        } else {
          await sleep(100)
          expect(marked).toEqual([])
          expect(world.recorded.count('bumpVersions')).toBe(0)
          expect(admission.admitted).toEqual([])
        }
        await harness.session.transaction(async (tx) => {
          const t = tablesOf(tx)
          await tx.delete(t.observationUnits)
          await tx.delete(t.observationProjectionState)
        })
      }
    })

    test('an archive’s post-commit bump: admitted with the daemon’s admission, skipped while closed, as before without one', async () => {
      const cases: Array<{
        readonly name: string
        readonly closed: boolean
        readonly work: boolean
      }> = [
        { name: 'admitted', closed: false, work: true },
        { name: 'closed', closed: true, work: true },
        { name: 'no admission (maintenance Worker store)', closed: false, work: false },
      ]
      for (const each of cases) {
        const admission = recordedWork()
        const store = createProjectionStore(harness.db, {
          ...(each.work ? { afterCommitWork: admission.work } : {}),
          report: (error) => {
            throw error
          },
        })
        const unit = `archived-${each.name.split(' ')[0]}`
        await seedUnitRow(harness.db, {
          unitId: unit,
          capability: `cap-${unit}`,
          subjectId: `cap-${unit}`,
        })
        const scope = `capability:workflow:cap-${unit}`
        if (each.closed) admission.control.close()
        await harness.session.transaction(async (tx) => {
          await store.markArchivedInTx(tx, [unit], T0 + 5_000)
        })
        if (each.closed) {
          const recording = harness.recordStatements()
          await sleep(200)
          recording.stop()
          expect(writesOf(recording.statements), each.name).toEqual([])
          expect(admission.kinds, each.name).toEqual([OBSERVATION_VERSION_BUMP_WORK_KIND])
          expect(admission.admitted, each.name).toEqual([])
          expect((await scopesOf(store))[scope], each.name).toBeUndefined()
          continue
        }
        if (each.work) {
          expect(admission.admitted, each.name).toEqual([OBSERVATION_VERSION_BUMP_WORK_KIND])
          admission.control.close()
          expect(await admission.control.drain(Date.now() + 10_000), each.name).toEqual({
            drained: true,
          })
          expect((await scopesOf(store))[scope], each.name).toBe(1)
        } else {
          expect(admission.kinds, each.name).toEqual([])
          await eventually(
            async () => (await scopesOf(store))[scope],
            (version) => version === 1,
            { what: `${each.name}: the archive bump` },
          )
        }
      }
    })
  },
)

// =====================================================================================================================
// I-16 — the MCP runtime-test pause for a provider switch
// =====================================================================================================================

const actor = buildActor({
  user: {
    id: SYSTEM_USER_ID,
    username: SYSTEM_USER_ID,
    displayName: 'System',
    role: 'admin',
    status: 'active',
  },
  source: 'daemon',
})

function mcpBinding(db: PersistenceDb): McpServiceBinding {
  const catalog = composeMcpCatalog({
    aclChangeNotice: QUIET_ACL_CHANGE_NOTICE,
    db,
    coordinator: new ResourceOperationCoordinator(),
    nextMutationTimestamp: async (mcp) => mcp.updatedAt + 1,
    runtime: Object.freeze({
      prepareDelete: async () => undefined,
      reconcileDurableIntents: async () => undefined,
    }),
    lifecycle: Object.freeze({
      transitionMutation: async () => undefined,
      deletePrepared: async () => undefined,
    }),
    resourceCatalog: composeResourceCatalogFor({
      aclContributions: composeResourceAclContributions(),
      accounts: createAccountDirectoryReads,
      db,
    }),
  })
  const authority = new AuthorityClaimRegistry().mintDirectAuthority(
    { userId: actor.user.id, source: actor.source },
    { ...actor, userId: actor.user.id },
  ).actor
  return Object.freeze({ catalog, authority })
}

type RuntimeTestInput = Omit<LocalMcpDiagnosticsApplicationInput, 'execution'> & {
  readonly runFn?: LocalMcpDiagnosticRunFixture['runFn']
}
function runtimeTestApplication(input: RuntimeTestInput) {
  const { runFn, ...dependencies } = input
  return createLocalMcpDiagnosticsApplication({
    ...dependencies,
    execution: composeLocalMcpDiagnosticRunnerSelection(
      runFn === undefined ? {} : { fixture: { runFn } },
    ),
  })
}

/**
 * The same application with its timers in the test's hand: the periodic reconcile fires when told, and while
 * `timers.budgetsElapse` is set a timer of a second or more fires at once (a pause budget that has run out).
 */
function runtimeTestApplicationWithTimers(
  input: RuntimeTestInput,
  intervals: Array<() => void>,
  timers: { budgetsElapse: boolean } = { budgetsElapse: false },
) {
  const { runFn, ...dependencies } = input
  const local: LocalMcpDiagnosticsApplicationInput = {
    ...dependencies,
    execution: composeLocalMcpDiagnosticRunnerSelection(
      runFn === undefined ? {} : { fixture: { runFn } },
    ),
  }
  const snapshot = { ...local }
  // As `createLocalMcpDiagnosticsApplication` binds it: the effects read the application only when called.
  const effects = createLocalMcpDiagnosticsEffects(local, {
    persistence: snapshot.persistence,
    applicationReceiver: () => application,
  })
  const application = createSelectedMcpDiagnosticsApplication({
    ...snapshot,
    effects: {
      ...effects,
      setInterval(callback: () => void) {
        intervals.push(callback)
        return { cancel() {}, unref() {} }
      },
      setTimeout(callback: () => void, delay: number) {
        if (timers.budgetsElapse && delay >= 1_000) {
          let canceled = false
          queueMicrotask(() => {
            if (!canceled) callback()
          })
          return {
            cancel: () => {
              canceled = true
            },
            unref() {},
          }
        }
        return effects.setTimeout(callback, delay)
      },
    },
  })
  return application
}

function runtimeTestDependencies(db: PersistenceDb, root: string): RuntimeTestInput {
  const runtimeRegistry = new DrizzleRuntimeRegistryPersistence(db)
  const mcp = mcpBinding(db)
  return {
    ...composeMcpRuntimeTestProvider(db),
    updates: createMcpRuntimeTestsRealtimeTopic(),
    rounds: uncheckedRounds(),
    isRuntimeEligible: isRuntimeMcpTestEligible,
    loadMcp: (mcpId) => getMcpById(mcp, mcpId),
    loadRuntime: (name) => runtimeRegistry.getRuntime(name),
    configuration: composeApplicationConfigurationBinding({
      kind: 'file',
      configPath: join(root, 'config.json'),
    }).queries,
    appHome: root,
  }
}

function runResult(
  opts: SystemAgentRunOptions,
  sessionId: string,
  status: SystemAgentRunResult['status'],
): SystemAgentRunResult {
  return {
    status,
    exitCode: status === 'ok' ? 0 : null,
    eventText: '',
    stderrTail: '',
    durationMs: 5,
    capturedSessionId: sessionId,
    scratchDir: join(opts.scratchParent, opts.scratchName ?? 'unknown'),
    scratchRetained: true,
    outputEvidence: emptySystemAgentOutputEvidence(),
  }
}

async function seedRuntimeTest(db: PersistenceDb) {
  const { runtimes, mcps } = tablesOf(db)
  await insertOne(db, runtimes, {
    id: 'runtime-1',
    name: 'test-opencode',
    protocol: 'opencode',
    binaryPath: canonicalBinaryPath('opencode'),
    model: 'openai/test-model',
    enabled: true,
  })
  await insertOne(db, mcps, {
    id: 'mcp-1',
    name: 'fixture',
    description: '',
    type: 'local',
    config: JSON.stringify({ command: ['fixture-mcp'] }),
    enabled: true,
    ownerUserId: SYSTEM_USER_ID,
    visibility: 'private',
  })
  const mcp = await getMcpById(mcpBinding(db), 'mcp-1')
  if (mcp === null) throw new Error('fixture MCP missing')
  const root = mkdtempSync(join(tmpdir(), 'rfc713-runtime-test-'))
  tempDirs.push(root)
  return { mcp, root }
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error('condition timed out')
    await sleep(5)
  }
}

describeEachProvider('RFC-713 I-16: the runtime-test pause for a provider switch', (harness) => {
  /** A turn that, once aborted, takes `settleMs` to settle (a slow child exit). */
  async function runningTurn(
    settleMs: number,
    clientId: string,
    timers?: { budgetsElapse: boolean },
  ) {
    const { mcp, root } = await seedRuntimeTest(harness.db)
    let running = false
    let settledAt: number | null = null
    const input: RuntimeTestInput = {
      ...runtimeTestDependencies(harness.db, root),
      runFn: async (opts) => {
        await opts.onSpawned?.({
          pid: 7_131,
          spawnedAt: 10,
          spawnBinaryPath: canonicalBinaryPath('opencode'),
        })
        await opts.eventSink?.setRootSessionId(`native-${clientId}`)
        running = true
        return await new Promise<SystemAgentRunResult>((resolveRun) => {
          const finish = () => {
            void sleep(settleMs)
              .then(() => opts.eventSink?.markTerminal('complete'))
              .then(() => {
                settledAt = performance.now()
                resolveRun(runResult(opts, `native-${clientId}`, 'aborted'))
              })
          }
          if (opts.abortSignal?.aborted === true) finish()
          else opts.abortSignal?.addEventListener('abort', finish, { once: true })
        })
      },
    }
    const service =
      timers === undefined
        ? runtimeTestApplication(input)
        : runtimeTestApplicationWithTimers(input, [], timers)
    const created = await service.create(actor, mcp, {
      expectedMcpConfigHash: mcpOperationConfigHashOf(mcp),
      runtimeName: 'test-opencode',
      message: 'running at the pause',
      clientCreateId: `create-${clientId}`,
      clientMessageId: `message-${clientId}`,
    })
    await waitFor(() => running)
    return {
      service,
      mcp,
      created,
      settledAt: () => settledAt,
    }
  }

  test('a capped pause (the old shape, and a shutdown’s) answers before an aborted turn has settled', async () => {
    const capped = await runningTurn(600, 'capped')
    const start = performance.now()
    await capped.service.pause(50)
    expect(capped.settledAt()).toBeNull()
    expect(performance.now() - start).toBeLessThan(500)
    // Let the abandoned turn finish before the database is reset.
    await waitFor(() => capped.settledAt() !== null)
    await waitFor(
      async () =>
        (await capped.service.get(actor, capped.mcp.id, capped.created.sessionId))
          .inFlightTurnId === null,
    )
    await capped.service.stop(1_000)
  }, 30_000)

  test('pause(null) — a provider switch’s — waits for an aborted turn past such a budget, then nothing is written', async () => {
    const uncapped = await runningTurn(600, 'uncapped')
    const start = performance.now()
    await uncapped.service.pause(null)
    const pausedAt = performance.now()
    // The turn settled before the pause answered, after longer than a 50 ms budget would have waited.
    expect(uncapped.settledAt()).not.toBeNull()
    expect(uncapped.settledAt()!).toBeLessThanOrEqual(pausedAt)
    expect(pausedAt - start).toBeGreaterThanOrEqual(550)
    const session = await uncapped.service.get(actor, uncapped.mcp.id, uncapped.created.sessionId)
    expect(session.inFlightTurnId).toBeNull()
    expect(session.turns[0]?.status).toBe('interrupted')
    // Nothing written once the pause answered (the source would be frozen now).
    const recording = harness.recordStatements()
    await sleep(200)
    recording.stop()
    expect(writesOf(recording.statements)).toEqual([])
    await uncapped.service.stop(1_000)
  }, 30_000)

  test('a budget that runs out ends a capped pause but not a provider switch’s (no cap of its own)', async () => {
    // Control: with every budget timer elapsing at once, a shutdown's pause (30 s, the default) answers at once.
    const cappedTimers = { budgetsElapse: false }
    const capped = await runningTurn(600, 'budget-capped', cappedTimers)
    cappedTimers.budgetsElapse = true
    const cappedStart = performance.now()
    await capped.service.pauseFor('daemon-shutdown')
    expect(capped.settledAt()).toBeNull()
    expect(performance.now() - cappedStart).toBeLessThan(400)
    await waitFor(() => capped.settledAt() !== null)
    await waitFor(
      async () =>
        (await capped.service.get(actor, capped.mcp.id, capped.created.sessionId))
          .inFlightTurnId === null,
    )
    cappedTimers.budgetsElapse = false
    await capped.service.stop(1_000)
  }, 30_000)

  // RFC-739: which stop waits how long is the service's own answer; the daemon session only passes the reason on.
  for (const [name, reason] of [
    ['a provider switch’s pause', 'provider-switch'],
    ['a pause that names no reason', undefined],
  ] as const)
    test(`${name} outlasts any budget timer: it ends only when the aborted turn has settled`, async () => {
      const timers = { budgetsElapse: false }
      const uncapped = await runningTurn(600, `budget-uncapped-${reason}`, timers)
      timers.budgetsElapse = true
      const start = performance.now()
      await uncapped.service.pauseFor(reason)
      expect(uncapped.settledAt()).not.toBeNull()
      expect(performance.now() - start).toBeGreaterThanOrEqual(550)
      timers.budgetsElapse = false
      await uncapped.service.stop(1_000)
    }, 30_000)

  test('a reconcile a timer started is awaited by the pause', async () => {
    const { root } = await seedRuntimeTest(harness.db)
    const base = runtimeTestDependencies(harness.db, root)
    const intervals: Array<() => void> = []
    let armed = false
    const entered = deferred()
    const gate = deferred()
    const service = runtimeTestApplicationWithTimers(
      {
        ...base,
        persistence: {
          ...base.persistence,
          expireIdle: async (now: number) => {
            if (armed) {
              entered.resolve()
              await gate.promise
            }
            return await base.persistence.expireIdle(now)
          },
        },
      },
      intervals,
    )
    await service.start()
    expect(intervals).toHaveLength(1)
    armed = true
    intervals[0]!()
    await entered.promise
    let paused = false
    const pausing = service.pause(null).then(() => {
      paused = true
    })
    await sleep(150)
    expect(paused).toBe(false)
    gate.resolve()
    await pausing
    expect(paused).toBe(true)
    await service.stop(1_000)
  }, 30_000)
})

describe('RFC-713 I-16: the daemon binding of the runtime-test pause', () => {
  test('the reason of a stop reaches the service: the session hands it over as it is, and the runtime passes it on', () => {
    const read = (file: string) => readFileSync(join(import.meta.dir, '..', 'src', file), 'utf8')
    expect(read('bootstrap/daemonSession.ts')).toContain('service: runtime.mcpRuntimeTests,')
    expect(read('modules/resource-catalog/composition/mcpDiagnostics.ts')).toMatch(
      /pause: \(reason\?: [^)]+\) => application\.pauseFor\(reason\),/,
    )
  })
})

// =====================================================================================================================
// I-17 — the statistic jobs' projection marks
// =====================================================================================================================

describe('RFC-713 I-17: the statistic jobs’ mark fence', () => {
  test('marks run while open; a closed fence skips them; close waits for one being written; open reopens', async () => {
    const fence = createStatisticJobMarkFence()
    const written: string[] = []
    await fence.mark(async () => {
      written.push('open')
    })
    expect(written).toEqual(['open'])

    const entered = deferred()
    const gate = deferred()
    const inFlight = fence.mark(async () => {
      entered.resolve()
      await gate.promise
      written.push('in-flight')
    })
    await entered.promise
    let closed = false
    const closing = fence.close().then(() => {
      closed = true
    })
    await fence.mark(async () => {
      written.push('after-close')
    })
    await sleep(30)
    expect(closed).toBe(false)
    gate.resolve()
    await Promise.all([inFlight, closing])
    expect(closed).toBe(true)
    expect(written).toEqual(['open', 'in-flight'])

    fence.open()
    await fence.mark(async () => {
      written.push('reopened')
    })
    expect(written).toEqual(['open', 'in-flight', 'reopened'])
  })
})

describeEachProvider('RFC-713 I-17: a job past its stop writes no projection mark', (harness) => {
  const ADMIN = person('admin-1', 'admin', ['tasks:read:all'])
  const WINDOW: ObservationJobRequest = {
    from: T0,
    to: T0 + 7 * 86_400_000,
    tzOffset: 0,
    compare: 'off',
  }

  function jobWorld() {
    const fence = createStatisticJobMarkFence()
    const projectionStore = createProjectionStore(harness.db)
    const marked: string[][] = []
    const started = deferred()
    let gate = deferred()
    const clock = handClock(T0 + 10 * 86_400_000)
    let next = 0
    const jobs = createStatisticJobs({
      marks: fence,
      rounds: uncheckedRounds(),
      store: createStatisticJobStore(harness.db),
      queries: createStatisticJobQueries(harness.db),
      // The job's read: it asks for the tasks it cannot place yet to be projected (the backfill mark), as the actual
      // spend's read does through `markForProjection`.
      summary: async () => {
        started.resolve()
        await gate.promise
        await fence.mark(async () => {
          marked.push(['task-x'])
          await projectionStore.mark(
            [{ unitId: 'task-x', unitKind: 'task', reason: 'archive' }],
            clock.now(),
          )
        })
        return { kind: 'summary' } as unknown as ObservationSummary
      },
      actual: async () => ({ kind: 'actual' }) as unknown as ObservationActual,
      clock: clock.now,
      newId: () => `rfc713-job-${String(++next).padStart(3, '0')}`,
      owner: 'instance-a',
      report: () => {},
      actualWaitMs: 20,
    })
    return {
      jobs,
      marked,
      started,
      release: () => gate.resolve(),
      rearm: () => {
        gate = deferred()
      },
    }
  }

  test('running: the job’s read marks; stopped: the same read writes nothing, and stop waited for nothing it wrote', async () => {
    // Running: the mark lands.
    const running = jobWorld()
    await running.jobs.request(ADMIN, WINDOW)
    running.jobs.runner.start()
    await running.started.promise
    running.release()
    await eventually(
      async () => running.marked.length,
      (count) => count === 1,
      { what: 'the running job’s mark', timeoutMs: 15_000 },
    )
    await running.jobs.runner.stop()
    await harness.session.transaction(async (tx) => {
      const t = tablesOf(tx)
      await tx.delete(t.observationUnits)
      await tx.delete(t.observationStatisticJobs)
    })

    // Stopped while the job's read is held: released after the stop began, the read's mark is skipped.
    const stopped = jobWorld()
    await stopped.jobs.request(ADMIN, WINDOW)
    stopped.jobs.runner.start()
    await stopped.started.promise
    const stopping = stopped.jobs.runner.stop()
    const recording = harness.recordStatements()
    stopped.release()
    await stopping
    await macrotask()
    await sleep(100)
    recording.stop()
    expect(stopped.marked).toEqual([])
    expect(writesOf(recording.statements).filter((sql) => /observation_units/i.test(sql))).toEqual(
      [],
    )
  }, 60_000)
})

// =====================================================================================================================
// Model-run handles — memory distill, process insight, the polling handle's tick signal
// =====================================================================================================================

describe('RFC-713: the polling handle aborts the tick in flight on a provider switch’s stop only', () => {
  const lifecycle = { operationId: 'operation-1', provider: 'sqlite' as const, generationId: 'g-1' }

  for (const [label, reason, aborts] of [
    ['provider-switch', 'provider-switch', true],
    ['an unnamed stop (resume’s settle)', undefined, true],
    ['daemon-shutdown', 'daemon-shutdown', false],
  ] as const) {
    test(`stop(${label}) ${aborts ? 'aborts' : 'does not abort'} the tick’s signal`, async () => {
      const entered = deferred()
      const release = deferred()
      let seen: AbortSignal | null = null
      const factory = createPollingDaemonRuntimeHandleFactory({
        id: 'model-run',
        intervalMs: 60_000,
        outcomes: uncheckedOutcomes(),
        runImmediately: true,
        async run(_input, signal) {
          seen = signal
          entered.resolve()
          await Promise.race([
            release.promise,
            new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
          ])
        },
        onError() {},
      })
      const handle = await factory.start(lifecycle)
      await entered.promise
      await handle.stop(reason)
      expect(seen!.aborted).toBe(aborts)
      let drained = false
      const draining = Promise.resolve(handle.drain()).then(() => {
        drained = true
      })
      await sleep(30)
      // An aborted tick returns at once; a shutdown's tick is still running (its stop budget bounds it).
      expect(drained).toBe(aborts)
      release.resolve()
      await draining
    })
  }
})

describeEachProvider('RFC-713: a provider switch’s stop aborts the distill run', (harness) => {
  function distillContext() {
    const root = mkdtempSync(join(tmpdir(), 'rfc713-distill-'))
    tempDirs.push(root)
    scopedEnv.set('AGENT_WORKFLOW_HOME', root)
    const topics = testRealtimeTopics()
    const events = captureTopic(topics.memoryDistillJobs)
    const store = new DrizzleMemoryDistillWorkStore(
      harness.db,
      createClarifyAnswerQueries(harness.db, taskExecutionParticipants),
      createReviewFeedbackSourceQueries(harness.db),
      createNodeRunQueries(harness.db),
      createNodeOutputQueries(harness.db),
      taskKnowledgeQueriesFor(harness.db),
      memoryRealtimeOf(topics),
    )
    return {
      store,
      events,
      nodeRunPrompts: composeNodeRunPromptOperations(
        createFileNodeRunPromptContent(join(root, 'runs')),
      ),
      reviewedArtifacts: new DatabaseCommittedReviewArtifactReader(
        harness.db,
        createFileReviewArtifactContent(root),
      ),
      runtimes: runtimeManagementDistillRuntimes(harness.db),
    }
  }

  /** The production tick over a fixture run, as the daemon binds it (the run family's fixture seam). */
  function tick(
    context: ReturnType<typeof distillContext>,
    runFn: (opts: SystemAgentRunOptions) => Promise<SystemAgentRunResult>,
    signal?: AbortSignal,
  ) {
    const binding = composeLocalSystemAgentRunFamilySelection({ appHome })
    return productionDistillTick({
      store: context.store,
      reviewedArtifacts: context.reviewedArtifacts,
      nodeRunPrompts: context.nodeRunPrompts,
      systemAgents: binding.withFixture(runFn).family,
      runtimeResolver: {
        async resolve(input) {
          return binding.bindRuntime(distillRuntimeProfile(await context.runtimes.resolve(input)))
        },
      },
      ...(signal === undefined ? {} : { signal }),
    })
  }

  async function seedTask(db: PersistenceDb): Promise<string> {
    const workflowId = ulid()
    await workflowFixture(db, {
      id: workflowId,
      name: 'wf',
      definition: JSON.stringify({ schemaVersion: 1, name: 'wf', nodes: [], edges: [] }),
      version: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    const taskId = ulid()
    await taskFixture(db, {
      id: taskId,
      name: 'fixture-task',
      workflowId,
      workflowSnapshot: JSON.stringify({ nodes: [] }),
      repoPath: '/tmp/wt',
      repoUrl: null,
      cachedRepoId: null,
      workgroupConfigJson: null,
      worktreePath: '/tmp/wt',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      baseCommit: null,
      status: 'running',
      inputs: '{}',
      startedAt: Date.now(),
    })
    return taskId
  }

  /** A run that blocks until its abort signal fires, then reports it aborted. */
  function blockingRun(calls: { count: number }, entered: { resolve: () => void }) {
    return async (opts: SystemAgentRunOptions): Promise<SystemAgentRunResult> => {
      calls.count += 1
      entered.resolve()
      await new Promise<void>((resolve) => {
        if (opts.abortSignal?.aborted === true) resolve()
        else opts.abortSignal?.addEventListener('abort', () => resolve(), { once: true })
      })
      return {
        status: 'aborted',
        exitCode: null,
        eventText: '',
        stderrTail: '',
        durationMs: 1,
        scratchDir: join(opts.scratchParent, opts.scratchName ?? 'unnamed'),
        scratchRetained: false,
        outputEvidence: emptySystemAgentOutputEvidence(),
      }
    }
  }

  afterEach(() => {
    scopedEnv.unset('AGENT_WORKFLOW_HOME')
  })

  // Implementation gate: the stopped batch goes back to pending inside the drain. Left `running`, it was rewritten into
  // the frozen source after `frozen` by the session's `memory-distill-recover-running` close participant (the
  // controller retires the source with reason 'provider-switch' once the target serves; a shutdown mid-switch too).
  test('the aborted batch goes back to pending (no failed attempt) before the drain ends; the next head is not taken', async () => {
    const context = distillContext()
    const taskId = await seedTask(harness.db)
    for (const [sourceKind, sourceEventId] of [
      ['clarify', 'c1'],
      ['review', 'r1'],
    ] as const) {
      await enqueueDistillJob(context.store, defaultDistillPolicy, {
        sourceKind,
        sourceEventId,
        taskId,
        debounceMs: 0,
      })
    }
    const calls = { count: 0 }
    const entered = deferred()
    const controller = new AbortController()
    const ticking = tick(context, blockingRun(calls, entered), controller.signal)
    await entered.promise
    controller.abort('daemon-provider-runtime-paused')
    const result = await ticking
    // The handle's drain resolves here: from now on nothing may be written.
    const recording = harness.recordStatements()
    await sleep(200)
    recording.stop()
    expect(writesOf(recording.statements)).toEqual([])
    expect(calls.count).toBe(1)
    expect(result.failed).toBe(0)
    const { memoryDistillJobs } = tablesOf(harness.db)
    const rows = await harness.db.select().from(memoryDistillJobs)
    expect(rows.map((row) => row.status)).toEqual(['pending', 'pending'])
    for (const row of rows) {
      expect(row.attempts).toBe(0)
      expect(row.lastError).toBeNull()
    }
    expect(context.events.messages.some((message) => message.type === 'distill.failed')).toBe(false)
    // Nothing is left for a recovery (the session's close participant, the next start) to rewrite.
    expect((await recoverRunning(context.store)).recovered).toBe(0)
    context.events.stop()
  }, 30_000)

  test('a stop that arrives as a run completes: that batch is done, the next head is left pending (not taken)', async () => {
    const context = distillContext()
    const taskId = await seedTask(harness.db)
    for (const [sourceKind, sourceEventId] of [
      ['clarify', 'c1'],
      ['review', 'r1'],
    ] as const) {
      await enqueueDistillJob(context.store, defaultDistillPolicy, {
        sourceKind,
        sourceEventId,
        taskId,
        debounceMs: 0,
      })
    }
    const controller = new AbortController()
    let calls = 0
    const result = await tick(
      context,
      async (opts) => {
        calls += 1
        // The provider switch's stop lands just as this run finishes successfully.
        controller.abort('daemon-provider-runtime-paused')
        const nonce = /nonce="([^"]+)"/.exec(opts.prompt)?.[1] ?? ''
        return {
          status: 'ok',
          exitCode: 0,
          eventText: `<workflow-output nonce="${nonce}"><port name="candidates">{"candidates":[]}</port></workflow-output>`,
          stderrTail: '',
          durationMs: 1,
          scratchDir: join(opts.scratchParent, opts.scratchName ?? 'unnamed'),
          scratchRetained: false,
          outputEvidence: emptySystemAgentOutputEvidence(),
        }
      },
      controller.signal,
    )
    expect(calls).toBe(1)
    expect(result.succeeded).toBe(1)
    const { memoryDistillJobs } = tablesOf(harness.db)
    const statuses = (await harness.db.select().from(memoryDistillJobs))
      .map((row) => row.status)
      .sort()
    // The finished batch is done; the other head was never claimed (not left `running` for a recovery to redo).
    expect(statuses).toEqual(['done', 'pending'])
    context.events.stop()
  }, 30_000)

  test('through the handle: a provider switch’s stop drains at once; a shutdown’s stop waits for the run', async () => {
    for (const reason of ['provider-switch', 'daemon-shutdown'] as const) {
      const context = distillContext()
      const taskId = await seedTask(harness.db)
      await enqueueDistillJob(context.store, defaultDistillPolicy, {
        sourceKind: 'clarify',
        sourceEventId: `c-${reason}`,
        taskId,
        debounceMs: 0,
      })
      const calls = { count: 0 }
      const entered = deferred()
      const release = deferred()
      const runFn = async (opts: SystemAgentRunOptions): Promise<SystemAgentRunResult> => {
        calls.count += 1
        entered.resolve()
        const aborted = await Promise.race([
          release.promise.then(() => false),
          new Promise<boolean>((resolve) => {
            if (opts.abortSignal?.aborted === true) resolve(true)
            else opts.abortSignal?.addEventListener('abort', () => resolve(true), { once: true })
          }),
        ])
        const nonce = /nonce="([^"]+)"/.exec(opts.prompt)?.[1] ?? ''
        return {
          status: aborted ? 'aborted' : 'ok',
          exitCode: aborted ? null : 0,
          eventText: aborted
            ? ''
            : `<workflow-output nonce="${nonce}"><port name="candidates">{"candidates":[]}</port></workflow-output>`,
          stderrTail: '',
          durationMs: 1,
          scratchDir: join(opts.scratchParent, opts.scratchName ?? 'unnamed'),
          scratchRetained: false,
          outputEvidence: emptySystemAgentOutputEvidence(),
        }
      }
      const handle = await createPollingDaemonRuntimeHandleFactory({
        id: 'memory-distill',
        intervalMs: 60_000,
        outcomes: uncheckedOutcomes(),
        runImmediately: true,
        run: async (_input, signal) => {
          await tick(context, runFn, signal)
        },
        onError: (error) => {
          throw error
        },
      }).start({
        operationId: 'switch',
        provider: harness.applicationBinding.provider,
        generationId: 'g',
      })
      await entered.promise
      const stopAt = performance.now()
      await handle.stop(reason)
      let drained = false
      const draining = Promise.resolve(handle.drain()).then(() => {
        drained = true
      })
      await sleep(300)
      const { memoryDistillJobs } = tablesOf(harness.db)
      if (reason === 'provider-switch') {
        expect(drained).toBe(true)
        expect(performance.now() - stopAt).toBeLessThan(2_000)
        const recording = harness.recordStatements()
        await sleep(150)
        recording.stop()
        expect(writesOf(recording.statements)).toEqual([])
        const rows = await harness.db.select().from(memoryDistillJobs)
        expect(rows.map((row) => [row.status, row.attempts])).toEqual([['pending', 0]])
        release.resolve()
        await draining
      } else {
        // The shutdown stop leaves the run to finish within the handle's own stop budget, as before.
        expect(drained).toBe(false)
        release.resolve()
        await draining
        const rows = await harness.db.select().from(memoryDistillJobs)
        expect(rows.map((row) => row.status)).toEqual(['done'])
      }
      expect(calls.count).toBe(1)
      context.events.stop()
      await harness.session.transaction(async (tx) => {
        await tx.delete(tablesOf(tx).memoryDistillJobs)
      })
    }
  }, 60_000)

  // Implementation gate: the daemon's `memory-distill-recover-running` close participant runs `recoverRunning()` on every
  // session close. After a provider switch's pause the source is frozen; its close (the controller retires it once the
  // target serves, reason 'provider-switch'; a daemon shutdown mid-switch closes it too) must find nothing to rewrite.
  test('through the session: after the pause aborted a distill run, closing the frozen source writes nothing', async () => {
    for (const closeReason of ['provider-switch', 'daemon-shutdown'] as const) {
      const context = distillContext()
      const taskId = await seedTask(harness.db)
      await enqueueDistillJob(context.store, defaultDistillPolicy, {
        sourceKind: 'clarify',
        sourceEventId: `c-close-${closeReason}`,
        taskId,
        debounceMs: 0,
      })
      const calls = { count: 0 }
      const entered = deferred()
      let recoveredOnClose: number | null = null
      const lifecycle = {
        operationId: 'switch',
        provider: harness.applicationBinding.provider,
        generationId: 'g',
      } as const
      const session = await createDaemonProviderRuntimeSession({
        provider: lifecycle.provider,
        generationId: lifecycle.generationId,
        runtime: {
          fetch: () => new Response('served'),
          tryUpgrade: () => false,
          websocketHandlers: {},
        },
        admission: {
          closeWriterAdmission() {},
          openWriterAdmission() {},
          closeWebSocketAdmission() {},
          openWebSocketAdmission() {},
        },
        applicationWork: createApplicationWork().control,
        jobOutcomes: uncheckedSessionJobs(),
        backgroundWriterFactories: [
          createPollingDaemonRuntimeHandleFactory({
            id: 'memory-distill',
            intervalMs: 60_000,
            outcomes: uncheckedOutcomes(),
            runImmediately: true,
            run: async (_input, signal) => {
              await tick(context, blockingRun(calls, entered), signal)
            },
            onError: (error) => {
              throw error
            },
          }),
        ],
        // The daemon's participant (bootstrap/daemonSession.ts `memoryDistillRecoverOnClose`).
        providerCloseParticipants: [
          {
            id: 'memory-distill-recover-running',
            close: async () => {
              recoveredOnClose = (await recoverRunning(context.store)).recovered
            },
          },
        ],
        shutdownIdentity: () => {},
        closeProvider: () => {},
      })
      await session.resume(lifecycle)
      await entered.promise
      await session.pause(lifecycle)
      // Frozen from here: the close's recovery statement must change no row (it always runs; it matches nothing).
      const { memoryDistillJobs } = tablesOf(harness.db)
      const atFrozen = await harness.db.select().from(memoryDistillJobs)
      expect(atFrozen.map((row) => [row.status, row.attempts])).toEqual([['pending', 0]])
      await session.close({ reason: closeReason })
      expect(recoveredOnClose as number | null).toBe(0)
      expect(await harness.db.select().from(memoryDistillJobs)).toEqual(atFrozen)
      expect(calls.count).toBe(1)
      context.events.stop()
      await harness.session.transaction(async (tx) => {
        await tx.delete(tablesOf(tx).memoryDistillJobs)
      })
    }
  }, 60_000)
})

describeEachProvider(
  'RFC-713: a provider switch’s stop aborts the process-insight run',
  (harness) => {
    const DAY = 86_400_000
    const admin = person('admin', 'admin')
    const text = (taskId: string, at: number, words: string): ProcessTextItem => ({
      source: 'review',
      taskId,
      caseId: null,
      stageRef: 'review',
      at,
      text: words,
    })

    test('the aborted analysis stays running and writes nothing; repairInterrupted fails it at the next start', async () => {
      const { sources } = fakeProcessSources({
        workflowNames: new Map([['wf-1', 'Requirement to merge']]),
        tasks: [
          {
            kind: 'workflow',
            row: taskUnit({ taskId: 't1', startedAt: 10 * DAY, finishedAt: 11 * DAY }),
          },
        ],
        gateTexts: [
          text('t1', 10 * DAY + 1_000, 'The error handling for an empty list is missing.'),
          text('t1', 10 * DAY + 2_000, 'No test covers the empty list.'),
        ],
      })
      const calls: InsightRunRequest[] = []
      const entered = deferred()
      const store = createInsightPersistence(harness.db)
      const clock = { now: 50 * DAY }
      const analyses = createInsightAnalyses({
        store,
        runner: {
          async run(request) {
            calls.push(request)
            entered.resolve()
            await new Promise<void>((resolve) => {
              if (request.signal?.aborted === true) resolve()
              else request.signal?.addEventListener('abort', () => resolve(), { once: true })
            })
            return { ok: false, code: 'run-aborted', message: '' }
          },
        },
        texts: createProcessTexts(sources),
        configuration: { read: async () => ({}) },
        activity: createSubjectActivity(sources),
        clock: () => clock.now,
      })
      const accepted = await analyses.request(admin, 'workflow', 'wf-1', { from: 0, to: 100 * DAY })
      expect(accepted.status).toBe('pending')
      const controller = new AbortController()
      const ticking = analyses.tick(controller.signal)
      await entered.promise
      expect(calls[0]?.signal).toBe(controller.signal)
      const recording = harness.recordStatements()
      controller.abort('daemon-provider-runtime-paused')
      await ticking
      await sleep(150)
      recording.stop()
      // Nothing was settled for it: the row stays as the claim left it.
      expect(writesOf(recording.statements)).toEqual([])
      const { observationInsightAnalyses } = tablesOf(harness.db)
      const [row] = await harness.db
        .select()
        .from(observationInsightAnalyses)
        .where(eq(observationInsightAnalyses.id, accepted.id))
      expect(row?.status).toBe('running')
      expect(row?.errorCode).toBeNull()
      expect(calls).toHaveLength(1)
      // The next start (the reopened source, or the new application) settles it.
      clock.now += 1_000
      expect(await analyses.repairInterrupted()).toBe(1)
      const [repaired] = await harness.db
        .select()
        .from(observationInsightAnalyses)
        .where(eq(observationInsightAnalyses.id, accepted.id))
      expect(repaired?.status).toBe('failed')
      expect(repaired?.errorCode).toBe('daemon-restarted')
    }, 30_000)
  },
)
