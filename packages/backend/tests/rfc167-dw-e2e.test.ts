import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { testTaskCommandContext } from './helpers/taskCommandContext'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
// RFC-167 T13 — generate→confirm→execute END TO END over the real engine
// stack (real runTask dispatch, real iso worktrees on a scratch git repo, real
// runNode spawning the mock-opencode fixture — no real LLM/opencode). Locks:
//
//   1. full chain: dynamic launch (scratch) → GENERATE pass (orchestrator run
//      emits the workflow JSON via the standard envelope; its iso delta is
//      discarded) → parked awaiting_review with dw.phase='awaiting_confirm' +
//      dw-gate holder → approve through the production confirm command (holder
//      close + atomic swap; RFC-424) → runScope executes the CONFIRMED DAG
//      (real node run, envelope port captured) → task done. The same when the
//      orchestrator asks a person first: nobody can answer it, so that attempt
//      fails and says so, and the next one gives the workflow.
//   2. daemon-restart recovery in the executing phase: an interrupted
//      dynamic task is picked up by boot auto-resume (RFC-167 carve-out) and
//      runScope re-runs the swapped DAG to done — the recovery path Codex
//      impl-gate P1-3 unlocked, exercised end to end.

import {
  readTaskFixtures,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, describe, expect, test } from 'bun:test'
import { withScopedEnv } from './helpers/scopedEnv'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import {
  DAEMON_RESTART_ERROR_SUMMARY,
  DEFAULT_PROTOCOL_RETRY_BUDGET,
  initialDwState,
  WorkflowDefinitionSchema,
} from '@agent-workflow/shared'
import { buildActor } from './helpers/auth/actor'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import { createResumeEngine } from './helpers/resumeEngine'
import { loadWorkgroupTaskState } from './helpers/legacyWorkgroupState'
import { autoResumeInterruptedTasks } from '../src/modules/task-execution/application/recovery/autoResume'
import {
  DW_GATE_CAUSE,
  DW_GENERATE_CAUSE,
} from '../src/modules/task-execution/domain/dynamicWorkflowGeneration'
import { DW_ORCHESTRATOR_NODE_ID } from '../src/modules/task-execution/domain/dynamicWorkflowOrchestrator'
import { abortAllActiveTasks } from './helpers/taskDriverRegistry'
import { getTask } from './helpers/taskDetailRead'
import type { DirectAuthenticatedAuthority } from '../src/modules/identity-access/public/participants'
import { createFileWorkspacePresenceQueries } from '../src/modules/source-control/composition'
import { composeWorktreeResumePreflight } from '../src/modules/task-execution/public/participants'
import { wakeHumanGateContinuation } from './helpers/legacyTaskDrive'
import { composeTestWorkgroupTaskRoom } from './helpers/workgroupTaskRoom'
import {
  createTestTaskExecutionLaunchParticipant,
  launchWorkgroupTaskViaParticipant,
} from './helpers/participantLaunch'
import { runTestGit } from './helpers/testGit'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import { taskRecoveryOperations } from './helpers/taskRecoveryOperations'
import { createAgent, createWorkgroup } from './helpers/model/resourceWrites'

const MOCK_OPENCODE = resolve(import.meta.dir, 'fixtures', 'mock-opencode.ts')
const OPENCODE_CMD = ['bun', 'run', MOCK_OPENCODE]
const GIT_TIMEOUT_MS = 10_000
const NODE_TIMEOUT_MS = 10_000
const FLOW_TIMEOUT_MS = 20_000

afterEach(() => abortAllActiveTasks('test-cleanup'))

function git(...args: string[]): Promise<string> {
  return runTestGit(args, GIT_TIMEOUT_MS)
}

async function withActiveTaskDeadline<T>(operation: () => Promise<T>): Promise<T> {
  const watchdog = setTimeout(() => abortAllActiveTasks('test-timeout'), FLOW_TIMEOUT_MS)
  try {
    return await operation()
  } finally {
    clearTimeout(watchdog)
  }
}

async function seedPlannerAgent(db: DbClient): Promise<string> {
  const agent = await createAgent(db, {
    name: 'wg-planner',
    description: 'plans things',
    outputs: ['plan'],
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd: 'plan the work',
  })
  return agent.id
}

// RFC-223 (PR-3b): the orchestrator emits opaque member tokens; the sole pool
// member (wg-planner) is member#1. The single conversion point stamps its frozen
// agentId into the generated def.
const GENERATED = {
  nodes: [{ id: 'plan-step', agentToken: 'member#1', promptTemplate: '拆解目标', inputs: [] }],
  edges: [],
}

const QUESTION = {
  id: 'q1',
  title: 'Which database?',
  kind: 'single',
  recommended: true,
  options: ['Postgres', 'MySQL'],
}

describe('RFC-167 T13 — dynamic workflow end to end (mock opencode)', () => {
  const ALL_PHASES = 'generate → confirm → execute: one task crosses all three phases to done'
  /** `asks`: how often the orchestrator asks a person before it gives the workflow. */
  const crossesAllPhases = (asks: number) => async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc167-e2e-'))
    const db = createInMemoryDb()
    await seedTestDefaultOpencodeRuntime(db)
    try {
      const plannerId = await seedPlannerAgent(db)
      const group = await createWorkgroup(db, {
        name: 'dyn-e2e',
        description: '',
        instructions: '章程：小步快跑',
        mode: 'dynamic_workflow',
        switches: { shareOutputs: true, directMessages: false, blackboard: false },
        maxRounds: 5,
        completionGate: false,
        members: [
          { memberType: 'agent', agentId: plannerId, displayName: 'planner', roleDesc: '' },
        ],
      })
      const actor = buildActor({
        user: { id: 'u-e2e', username: 'e2e', displayName: 'e2e', role: 'admin', status: 'active' },
        source: 'daemon',
      })
      const { users, nodeRuns } = tablesOf(db)
      // RFC-359 AC-1（plan §5hn 批次二 ⑧）：根启动内核要为非系统 actor 解析 **Git 提交身份**
      // （用户存在、active、有 email、gitName 非空），旧的 `startWorkgroupTask` 不看这些。
      await db
        .insert(users)
        .values({
          id: 'u-e2e',
          username: 'e2e',
          displayName: 'e2e',
          email: 'e2e@example.test',
          gitName: 'e2e',
          role: 'admin',
          status: 'active',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .onConflictDoNothing()

      // ── phase 1: GENERATE — the orchestrator (mock) emits the workflow JSON.
      const task = await withActiveTaskDeadline(() =>
        withScopedEnv(
          {
            MOCK_OPENCODE_OUTPUTS: JSON.stringify({ workflow: JSON.stringify(GENERATED) }),
            ...(asks > 0
              ? {
                  MOCK_OPENCODE_CLARIFY_BODY: JSON.stringify({ questions: [QUESTION] }),
                  MOCK_OPENCODE_FAIL_COUNTER: join(appHome, 'calls'),
                  MOCK_OPENCODE_ASK_UNTIL: String(asks),
                }
              : {}),
          },
          () =>
            // RFC-359 AC-1（plan §5hn 批次二 ⑧）：改走**生产那条路**——参与者的工作组臂 → 根内核。
            launchWorkgroupTaskViaParticipant(
              createTestTaskExecutionLaunchParticipant({
                db,
                appHome,
                schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' })
                  .schedulerDriver,
                runConfig: {
                  binaryOverride: OPENCODE_CMD,
                  defaultPerNodeTimeoutMs: NODE_TIMEOUT_MS,
                  defaultNodeRetries: DEFAULT_PROTOCOL_RETRY_BUDGET,
                },
              }),
              db,
              actor,
              group.id,
              { name: 'e2e', goal: '把回调竞态修掉', scratch: true },
            ),
        ),
      )

      const afterGen = (await readTaskFixtures(db, { id: task.id }))[0]
      expect(afterGen?.status).toBe('awaiting_review')
      // RFC-217 T2 — the dw checkpoint rides workgroup_task_state now.
      const stateGen = await loadWorkgroupTaskState(db, task.id)
      const dwGen = stateGen.dwState
      expect(dwGen?.phase).toBe('awaiting_confirm')
      const generatedDef = WorkflowDefinitionSchema.parse(dwGen?.generatedDef)
      expect(generatedDef.nodes.map((n) => n.id)).toEqual(['plan-step'])
      const runsGen = await readNodeRunFixtures(db, { taskId: task.id })
      const attempts = runsGen.filter((r) => r.rerunCause === DW_GENERATE_CAUSE)
      const orchRun = attempts.pop()
      expect(attempts.map((r) => [r.status, r.errorMessage])).toEqual(
        Array(asks).fill(['failed', 'clarify-no-channel']),
      )
      expect(orchRun?.status).toBe('done')
      // the generation run's iso delta is discarded, never merged (Codex P1)
      expect(orchRun?.mergeState).toBe('abandoned')
      const holder = runsGen.find((r) => r.rerunCause === DW_GATE_CAUSE)
      expect(holder?.status).toBe('awaiting_review')

      // ── phase 2: CONFIRM — RFC-424: the production confirm command of the work-group task room
      // closes the dw-gate holder, swaps in the confirmed DAG and flips the phase in one transaction,
      // then hands the continuation to the injected drive (the test-only admission core is gone).
      // ── phase 3: EXECUTE — the drive runs the confirmed DAG with the mock and waits for it to settle.
      const room = composeTestWorkgroupTaskRoom(db, {
        continuation: {
          ...composeWorktreeResumePreflight({
            getTask: (id) => getTask(db, id),
            taskRecoveryOperations: taskRecoveryOperations(db),
            worktreeExists: (reference) => createFileWorkspacePresenceQueries().exists(reference),
          }),
          driveAfterCommit: (continuation) =>
            wakeHumanGateContinuation(continuation.taskId, continuation.intentId, {
              taskExecutionParticipants,
              humanGateOpen: composeHumanGateOpenParticipantFactory(),
              historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
              db,
              taskRecoveryOperations: taskRecoveryOperations(db),
              schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' })
                .schedulerDriver,
              appHome,
              binaryOverride: OPENCODE_CMD,
              awaitScheduler: true,
              defaultPerNodeTimeoutMs: NODE_TIMEOUT_MS,
              defaultNodeRetries: DEFAULT_PROTOCOL_RETRY_BUDGET,
            }),
        },
      })
      const authority = Object.freeze({
        ...actor,
        userId: actor.user.id,
      }) as unknown as DirectAuthenticatedAuthority
      await withActiveTaskDeadline(() =>
        withScopedEnv({ MOCK_OPENCODE_OUTPUTS: JSON.stringify({ plan: '拆解完毕：三步走' }) }, () =>
          room.commands.confirmDynamicWorkflow(
            authority,
            {
              taskId: task.id,
              submission: { kind: 'json-body', body: JSON.stringify({ decision: 'approve' }) },
            },
            testTaskCommandContext(),
          ),
        ),
      )

      const final = (await readTaskFixtures(db, { id: task.id }))[0]
      expect(final?.status).toBe('done')
      expect(JSON.parse(final?.workflowSnapshot ?? '{}')).toEqual(generatedDef)
      const finalDw = (await loadWorkgroupTaskState(db, task.id)).dwState
      expect(finalDw?.phase).toBe('executing')
      const planRuns = await db
        .select()
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, task.id), eq(nodeRuns.nodeId, 'plan-step')))
      expect(planRuns.some((r) => r.status === 'done')).toBe(true)
      // the generation host node never ran again after the swap
      const orchRuns = runsGen.filter((r) => r.nodeId === DW_ORCHESTRATOR_NODE_ID)
      const orchRunsAfter = (
        await db
          .select()
          .from(nodeRuns)
          .where(and(eq(nodeRuns.taskId, task.id), eq(nodeRuns.nodeId, DW_ORCHESTRATOR_NODE_ID)))
      ).length
      expect(orchRunsAfter).toBe(orchRuns.length)
    } finally {
      db.$client.close()
      rmSync(appHome, { recursive: true, force: true })
    }
  }
  test(ALL_PHASES, crossesAllPhases(0), 30000)
  test(`${ALL_PHASES}, also when the orchestrator first asks a person`, crossesAllPhases(1), 30000)

  test('daemon-restart recovery: an interrupted EXECUTING dynamic task auto-resumes through runScope to done', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc167-e2e-rec-'))
    const repo = mkdtempSync(join(appHome, 'repo-'))
    const db = createInMemoryDb()
    await seedTestDefaultOpencodeRuntime(db)
    try {
      const plannerId = await seedPlannerAgent(db)
      await git('-C', repo, 'init', '-b', 'main', '-q')
      await git(
        '-C',
        repo,
        '-c',
        'user.email=t@t',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--no-verify',
        '-q',
        '--allow-empty',
        '-m',
        'init',
      )
      const def = {
        $schema_version: 4,
        inputs: [],
        nodes: [
          {
            id: 'plan-step',
            kind: 'agent-single',
            agentId: plannerId,
            agentName: 'wg-planner',
            promptTemplate: 'x',
          },
        ],
        edges: [],
      }
      const taskId = ulid()
      const { workgroupTaskState, nodeRuns } = tablesOf(db)
      await workflowFixture(db, {
        id: 'wf-anchor',
        name: 'anchor',
        definition: '{"$schema_version":1,"inputs":[],"nodes":[],"edges":[]}',
        builtin: true,
      })
      await taskFixture(db, {
        id: taskId,
        name: 'rec',
        workflowId: 'wf-anchor',
        workflowSnapshot: JSON.stringify(def),
        repoPath: repo,
        worktreePath: repo,
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        status: 'interrupted',
        errorSummary: DAEMON_RESTART_ERROR_SUMMARY,
        inputs: '{}',
        startedAt: Date.now(),
        workgroupId: 'wg-rec',
        workgroupConfigJson: JSON.stringify({
          workgroupId: 'wg-rec',
          workgroupName: 'rec',
          mode: 'dynamic_workflow',
          leaderMemberId: null,
          switches: { shareOutputs: true, directMessages: false, blackboard: false },
          maxRounds: 5,
          completionGate: false,
          instructions: '',
          goal: 'g',
          members: [
            {
              id: 'm1',
              memberType: 'agent',
              agentId: plannerId,
              agentName: 'wg-planner',
              userId: null,
              displayName: 'planner',
              roleDesc: '',
            },
          ],
        }),
      })
      // RFC-217 T2 — the dispatch oracle reads the phase from
      // workgroup_task_state; the fixture seeds it like startTaskImpl would.
      await db
        .update(workgroupTaskState)
        .set({
          gateStatus: 'idle',
          dwStateJson: JSON.stringify({ ...initialDwState(), phase: 'executing' }),
          updatedAt: Date.now(),
        })
        .where(eq(workgroupTaskState.taskId, taskId))

      const res = await withActiveTaskDeadline(() =>
        withScopedEnv({ MOCK_OPENCODE_OUTPUTS: JSON.stringify({ plan: '恢复后完成' }) }, () =>
          autoResumeInterruptedTasks({
            operations: taskRecoveryOperations(db),
            breaker: { maxPerWindow: 3, windowMs: 3600_000 },
            resume: (id) =>
              createResumeEngine(db, {
                schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' })
                  .schedulerDriver,
                awaitScheduler: true,
                runConfig: {
                  db,
                  appHome,
                  binaryOverride: OPENCODE_CMD,
                  defaultPerNodeTimeoutMs: NODE_TIMEOUT_MS,
                  defaultNodeRetries: DEFAULT_PROTOCOL_RETRY_BUDGET,
                },
              })
                .resume(id)
                .then(() => undefined),
          }),
        ),
      )
      expect(res.resumed).toEqual([taskId])
      const final = (await readTaskFixtures(db, { id: taskId }))[0]
      expect(final?.status).toBe('done')
      const planRuns = await db
        .select()
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, taskId), eq(nodeRuns.nodeId, 'plan-step')))
      expect(planRuns.some((r) => r.status === 'done')).toBe(true)
    } finally {
      db.$client.close()
      rmSync(appHome, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  }, 30000)
})
