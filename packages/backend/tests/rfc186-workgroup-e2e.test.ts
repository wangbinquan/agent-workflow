// RFC-186 PR-1 — the FIRST real-subprocess end-to-end test of the leader_worker
// loop (design.md §6; audit design/workgroup-e2e-audit.md §6, the meta root
// cause). Every prior workgroup ENGINE test stubs `runHostNode` with canned
// outputs, so the actual framework↔opencode contract — real spawn → real
// envelope parse → RFC-184 host projection → dispatch → real worker turn → real
// iso merge-back → leader aggregate → done — was NEVER exercised in CI, and
// integration bugs surfaced one-per-task in production (F42SE / E0RBDE / DP7BXB,
// 10 tasks 0 done). This drives it for real via `scenario-opencode` (per-agent,
// per-turn scripted opencode) so the first green is regression-locked.

import { TASK_DEFINITION_HOSTS } from '@/modules/task-execution/domain/taskSubject'
import { readTaskFixtures, taskFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { __resetRecoveryCountersForTest } from '../src/platform/health/recoveryCounters'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { DAEMON_RESTART_ERROR_SUMMARY, DEFAULT_PROTOCOL_RETRY_BUDGET } from '@agent-workflow/shared'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { buildActor } from './helpers/auth/actor'
import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import { createResumeEngine } from './helpers/resumeEngine'
import { autoResumeInterruptedTasks } from '../src/modules/task-execution/application/recovery/autoResume'
import { abortAllActiveTasks } from './helpers/taskDriverRegistry'
// RFC-395 II-a: exercise the surviving production builders and constant leaf.
import { buildWorkgroupHostSnapshot } from '@/modules/task-execution/domain/workgroupRuntimeConfig'
import {
  createTestTaskExecutionLaunchParticipant,
  launchWorkgroupTaskViaParticipant,
} from './helpers/participantLaunch'
import { runTestCommand, runTestGit } from './helpers/testCommand'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import { taskRecoveryOperations } from './helpers/taskRecoveryOperations'
import { createAgent, createWorkgroup } from './helpers/model/resourceWrites'

// RFC-187: this suite drives REAL auto-resume, which bumps the process-global
// recovery counters. bun shares the module registry across test files under CI's
// coverage run, so leaving them bumped made another suite's exact-count assertion
// (rfc108-recovery-events) fail depending on file order. Leave no residue.
afterEach(() => {
  abortAllActiveTasks('test-cleanup')
  __resetRecoveryCountersForTest()
})

// These cases intentionally launch 3–4 real Bun subprocesses. On the macOS
// full-suite runner each spawn can take about a second; the default 5s timeout
// can abort a healthy run and leave its async engine overlapping the next case.

const SCENARIO_STUB = resolve(import.meta.dir, 'fixtures', 'scenario-opencode.ts')
const GIT_TIMEOUT_MS = 10_000
const FIXTURE_TIMEOUT_MS = 10_000
const NODE_TIMEOUT_MS = 10_000
const FLOW_TIMEOUT_MS = 20_000

setDefaultTimeout(FLOW_TIMEOUT_MS + 10_000)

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

interface Step {
  output?: Record<string, string>
  skipEnvelope?: true
  crash?: true
}

interface Harness {
  db: DbClient
  appHome: string
  stateDir: string
  planFile: string
  cleanup: () => void
}

function harness(): Harness {
  const tmp = mkdtempSync(join(tmpdir(), 'aw-wg-e2e-'))
  const appHome = join(tmp, 'home')
  const stateDir = join(tmp, 'state')
  const planFile = join(tmp, 'plan.json')
  const previousScenarioPlanFile = process.env.SCENARIO_PLAN_FILE
  const previousScenarioStateDir = process.env.SCENARIO_STATE_DIR
  mkdirSync(appHome, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const db = createInMemoryDb()
  return {
    db,
    appHome,
    stateDir,
    planFile,
    cleanup: () => {
      db.$client.close()
      rmSync(tmp, { recursive: true, force: true })
      if (previousScenarioPlanFile === undefined) delete process.env.SCENARIO_PLAN_FILE
      else process.env.SCENARIO_PLAN_FILE = previousScenarioPlanFile
      if (previousScenarioStateDir === undefined) delete process.env.SCENARIO_STATE_DIR
      else process.env.SCENARIO_STATE_DIR = previousScenarioStateDir
    },
  }
}

function writePlan(h: Harness, plan: Record<string, Step[]>): void {
  writeFileSync(h.planFile, JSON.stringify(plan))
  process.env.SCENARIO_PLAN_FILE = h.planFile
  process.env.SCENARIO_STATE_DIR = h.stateDir
}

const opencodeCmd = (): string[] => ['bun', 'run', SCENARIO_STUB]

async function seedAgent(db: DbClient, name: string): Promise<string> {
  await seedTestDefaultOpencodeRuntime(db)
  const agent = await createAgent(db, {
    name,
    description: name,
    outputs: [],
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd: `you are ${name}`,
  })
  return agent.id
}

async function seedLeaderWorkerGroup(db: DbClient, name: string): Promise<string> {
  const { users } = tablesOf(db)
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
  const leadId = await seedAgent(db, 'wg-lead')
  const writerId = await seedAgent(db, 'wg-writer')
  const group = await createWorkgroup(db, {
    name,
    description: '',
    instructions: '章程：小步快跑',
    mode: 'leader_worker',
    leaderDisplayName: 'lead',
    // autonomous → no clarify invitation (keeps the scenario off the ask-back path).
    autonomous: true,
    switches: { shareOutputs: true, directMessages: false, blackboard: false },
    maxRounds: 8,
    completionGate: false,
    members: [
      { memberType: 'agent', agentId: leadId, displayName: 'lead', roleDesc: '协调' },
      { memberType: 'agent', agentId: writerId, displayName: 'writer', roleDesc: '产出' },
    ],
  } as Parameters<typeof createWorkgroup>[1])
  return group.id
}

const actor = buildActor({
  user: { id: 'u-e2e', username: 'e2e', displayName: 'e2e', role: 'admin', status: 'active' },
  source: 'daemon',
})

// leader round 1: dispatch one assignment to the worker; round 2: declare done.
const DISPATCH: Step = {
  output: {
    wg_assignments: JSON.stringify([
      { member: 'writer', title: 'write alpha', brief: 'create alpha.txt with content "alpha"' },
    ]),
    wg_decision: JSON.stringify({ action: 'continue' }),
  },
}
const DONE: Step = {
  output: { wg_decision: JSON.stringify({ action: 'done', summary: 'all done' }) },
}
const WORKER_RESULT: Step = {
  output: { wg_result: JSON.stringify({ summary: 'wrote alpha.txt' }) },
}

async function launch(h: Harness, workgroupId: string) {
  const task = await withActiveTaskDeadline(() =>
    // RFC-359 AC-1（plan §5hn 批次二 ⑧）：改走**生产那条路**——启动参与者的工作组臂 → 根内核。
    launchWorkgroupTaskViaParticipant(
      createTestTaskExecutionLaunchParticipant({
        db: h.db,
        appHome: h.appHome,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        runConfig: {
          binaryOverride: opencodeCmd(),
          defaultPerNodeTimeoutMs: NODE_TIMEOUT_MS,
          defaultNodeRetries: DEFAULT_PROTOCOL_RETRY_BUDGET,
        },
      }),
      h.db,
      actor,
      workgroupId,
      { name: 'e2e', goal: '产出 alpha', scratch: true },
    ),
  )
  return task
}

describe('RFC-186 — leader_worker real end-to-end (scenario-opencode)', () => {
  // Runs unconditionally in CI, like the peer real-subprocess e2es
  // (rfc167-dw-e2e, clarify-review-combination): scratch git repos + bun spawn,
  // no network. This is the regression lock for the first green.

  // AC1 — the whole loop reaches done for real.
  test('leader dispatches → worker runs → leader aggregates → task done', async () => {
    const h = harness()
    try {
      const groupId = await seedLeaderWorkerGroup(h.db, 'wg-e2e-ac1')
      writePlan(h, { 'wg-lead': [DISPATCH, DONE], 'wg-writer': [WORKER_RESULT] })
      const task = await launch(h, groupId)

      const { nodeRuns, workgroupAssignments } = tablesOf(h.db)
      const final = (await readTaskFixtures(h.db, { id: task.id }))[0]
      expect({
        status: final?.status,
        errorSummary: final?.errorSummary,
        errorMessage: final?.errorMessage,
      }).toEqual({ status: 'done', errorSummary: null, errorMessage: null })

      // a real __wg_member__ (worker) host run reached done — the thing that had
      // NEVER happened in production (0 workers ever ran).
      const runs = await h.db.select().from(nodeRuns).where(eq(nodeRuns.taskId, task.id))
      const memberDone = runs.filter((r) => r.nodeId === '__wg_member__' && r.status === 'done')
      expect(memberDone.length).toBeGreaterThanOrEqual(1)

      const cards = await h.db
        .select()
        .from(workgroupAssignments)
        .where(eq(workgroupAssignments.taskId, task.id))
      expect(cards).toHaveLength(1)
      expect(cards[0]?.status).toBe('done')
    } finally {
      h.cleanup()
    }
  })

  // AC2 — a leader envelope slip (no <workflow-output>) is retried, not fatal.
  test('leader skips the envelope once → retries → task still reaches done', async () => {
    const h = harness()
    try {
      const groupId = await seedLeaderWorkerGroup(h.db, 'wg-e2e-ac2')
      writePlan(h, {
        'wg-lead': [{ skipEnvelope: true }, DISPATCH, DONE],
        'wg-writer': [WORKER_RESULT],
      })
      const task = await launch(h, groupId)

      const { nodeRuns } = tablesOf(h.db)
      const final = (await readTaskFixtures(h.db, { id: task.id }))[0]
      expect({
        status: final?.status,
        errorSummary: final?.errorSummary,
        errorMessage: final?.errorMessage,
      }).toEqual({ status: 'done', errorSummary: null, errorMessage: null })

      // the first leader host run failed on envelope-missing but the turn recovered.
      const runs = await h.db.select().from(nodeRuns).where(eq(nodeRuns.taskId, task.id))
      const leaderFailed = runs.filter((r) => r.nodeId === '__wg_leader__' && r.status === 'failed')
      expect(leaderFailed.length).toBeGreaterThanOrEqual(1)
      expect(leaderFailed.some((r) => (r.errorMessage ?? '').includes('envelope'))).toBe(true)
    } finally {
      h.cleanup()
    }
  })
})

// RFC-186 PR-2 (P0-B) — a daemon restart mid-run used to WEDGE a workgroup task
// forever: `interrupted` turn-engine workgroups had no resume path (audit
// design/workgroup-e2e-audit.md §5 F1 — three committed refusals + a test that
// LOCKED the exclusion). 3/10 production tasks died exactly this way. This drives
// the real recovery: an interrupted leader_worker task auto-resumes and completes.
describe('RFC-186 PR-2 — interrupted leader_worker task auto-resumes to done', () => {
  test('daemon-restart recovery: interrupted → autoResume → engine re-enters → done', async () => {
    const h = harness()
    const repo = mkdtempSync(join(h.appHome, 'aw-wg-e2e-repo-'))
    try {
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
      const leadId = await seedAgent(h.db, 'wg-lead')
      const writerId = await seedAgent(h.db, 'wg-writer')

      const config = {
        workgroupId: 'wg-rec',
        workgroupName: 'rec',
        mode: 'leader_worker' as const,
        leaderMemberId: 'm-lead',
        switches: { shareOutputs: true, directMessages: false, blackboard: false },
        maxRounds: 8,
        completionGate: false,
        autonomous: true,
        instructions: '',
        goal: '产出 alpha',
        members: [
          {
            id: 'm-lead',
            memberType: 'agent' as const,
            agentId: leadId,
            agentName: 'wg-lead',
            userId: null,
            displayName: 'lead',
            roleDesc: '',
          },
          {
            id: 'm-writer',
            memberType: 'agent' as const,
            agentId: writerId,
            agentName: 'wg-writer',
            userId: null,
            displayName: 'writer',
            roleDesc: '',
          },
        ],
      }
      const taskId = ulid()
      const { nodeRuns } = tablesOf(h.db)
      // The task was interrupted by a daemon restart BEFORE the leader's first
      // turn completed (the common case): status=interrupted, no host node_runs.
      await taskFixture(h.db, {
        id: taskId,
        name: 'rec',
        workflowId: TASK_DEFINITION_HOSTS.workgroup.id,
        workflowSnapshot: JSON.stringify(buildWorkgroupHostSnapshot(config)),
        repoPath: repo,
        worktreePath: repo,
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        status: 'interrupted',
        errorSummary: DAEMON_RESTART_ERROR_SUMMARY,
        inputs: '{}',
        startedAt: Date.now(),
        workgroupId: 'wg-rec',
        workgroupConfigJson: JSON.stringify(config),
        spaceKind: 'scratch',
      })

      writePlan(h, { 'wg-lead': [DISPATCH, DONE], 'wg-writer': [WORKER_RESULT] })
      const res = await withActiveTaskDeadline(() =>
        autoResumeInterruptedTasks({
          operations: taskRecoveryOperations(h.db),
          breaker: { maxPerWindow: 3, windowMs: 3_600_000 },
          resume: (id) =>
            createResumeEngine(h.db, {
              appHome: h.appHome,
              schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
                .schedulerDriver,
              awaitScheduler: true,
              runConfig: {
                binaryOverride: opencodeCmd(),
                defaultPerNodeTimeoutMs: NODE_TIMEOUT_MS,
                defaultNodeRetries: DEFAULT_PROTOCOL_RETRY_BUDGET,
              },
            })
              .resume(id)
              .then(() => undefined),
        }),
      )

      // Before RFC-186 PR-2 this was `[]` (turn-engine workgroups filtered out) and
      // the task stayed `interrupted` forever.
      expect(res.resumed).toEqual([taskId])
      const final = (await readTaskFixtures(h.db, { id: taskId }))[0]
      expect({
        status: final?.status,
        errorSummary: final?.errorSummary,
        errorMessage: final?.errorMessage,
      }).toEqual({ status: 'done', errorSummary: null, errorMessage: null })
      const memberDone = (
        await h.db.select().from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
      ).filter((r) => r.nodeId === '__wg_member__' && r.status === 'done')
      expect(memberDone.length).toBeGreaterThanOrEqual(1)
    } finally {
      rmSync(repo, { recursive: true, force: true })
      h.cleanup()
    }
  })
})

// A always-on smoke that the scenario stub itself is runnable (so a genuine
// skip in CI can't hide a broken fixture path).
describe('RFC-186 — scenario-opencode fixture is present', () => {
  test('scenario stub reports a version', async () => {
    const out = await runTestCommand(['bun', 'run', SCENARIO_STUB, '--version'], {
      timeoutMs: FIXTURE_TIMEOUT_MS,
      label: 'scenario-opencode fixture',
    })
    expect(out).toContain('scenario-opencode')
  })
})
