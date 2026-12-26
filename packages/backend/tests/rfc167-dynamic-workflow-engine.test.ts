import { WORKGROUP_HOST_SOURCE, AGENT_BINDING_SOURCE } from './helpers/executionMechanismSources'
import { initializeTaskWorkspace } from './helpers/taskWorkspaceFixture'
import type { TaskReadRow } from '@/modules/task-execution/infrastructure/taskRepositorySql'
import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-167 PR-2③④ — dynamic-workflow engine wiring + confirm gate. Locks:
//
//   launch    — startWorkgroupTask(dynamic) synthesizes the single-orchestrator
//               generation snapshot + stamps dw:{phase:'generating'} (the PR-1
//               'workgroup-dynamic-not-implemented' 422 guard is GONE), and
//               runTask routes the task into the GENERATE engine (the failure
//               shape below is generate-engine-specific).
//   engine    — runDynamicWorkflowGenerate over scripted fake hooks (no
//               subprocesses): success → dw.phase='awaiting_confirm' +
//               generatedDef + dw-gate holder run (awaiting_review lifecycle
//               invariant); malformed output → bounded retry with the error
//               list injected; exhausted → failed('dw-generate-exhausted');
//               rejection feedback rides the regen prompt; awaiting_confirm
//               re-entry is idempotent (re-parks, never re-generates);
//               phase='executing' is refused (dw-phase-invariant).
//   dispatch  — runTask three-way source locks + behavior: phase='executing'
//               runs the swapped snapshot through runScope (NOT the generate
//               engine); an 'executing' task whose snapshot still contains the
//               generation host node fail-fasts 'dw-phase-invariant'.
//   confirm   — POST dw-confirm: approve swaps workflow_snapshot=generatedDef
//               + dw.phase='executing' atomically (resumeKick extra) and
//               closes the holder; reject requires a comment, resets the pass
//               (phase='generating', attempts=0, rejectRounds+1, generatedDef
//               dropped); the tenth reject fails the task; a
//               closed gate 409s. POST dw-save-as-workflow persists the
//               generated DAG as a reusable workflows row.

import {
  nodeRunFixture,
  patchAgentFixture,
  patchTaskFixture,
  readTaskFixtures,
  readWorkflowFixtures,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'

import { registerProviderHttpApplicationLifetime } from './helpers/providerHttpApplication'
import type { Hono } from 'hono'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { withScopedEnv } from './helpers/scopedEnv'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { canonicalBinaryPath } from './fixtures/platformPaths'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import {
  initialDwState,
  WorkflowDefinitionSchema,
  type DwState,
  type WorkgroupRuntimeConfig,
} from '@agent-workflow/shared'
import { buildActor } from './helpers/auth/actor'
import { createSession } from './helpers/auth/sessionStore'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import { loadWorkgroupTaskState } from './helpers/legacyWorkgroupState'
import { getAgent } from './helpers/resourceLookup'
import {
  DW_GATE_CAUSE,
  DW_GENERATE_CAUSE,
  DW_MAX_GENERATE_ATTEMPTS,
  extractJsonPayload,
} from '../src/modules/task-execution/domain/dynamicWorkflowGeneration'
import { runDynamicWorkflowGenerate as runDynamicWorkflowGenerateWithPorts } from '../src/modules/task-execution/engine/task/dynamicWorkflowGenerate'
import type { DynamicWorkflowGenerateArgs } from '../src/modules/task-execution/application/ports/dynamicWorkflowGenerate'
import { composeDynamicWorkflowLayerOneValidation } from '../src/modules/resource-catalog/composition/workflowOperations'
import { triggerPreflightIssue } from '../src/modules/resource-catalog/domain/triggerPreflight'
import { composeDynamicWorkflowPersistence } from '../src/modules/task-execution/composition/dynamicWorkflowPersistence'
import { DrizzleNodeRunLifecyclePersistence } from '../src/modules/task-execution/infrastructure/nodeRunLifecyclePersistence'
import {
  DW_ORCHESTRATOR_NODE_ID,
  ORCHESTRATOR_WORKFLOW_PORT,
} from '../src/modules/task-execution/domain/dynamicWorkflowOrchestrator'
import {
  ORCHESTRATOR_AGENT_ID,
  ORCHESTRATOR_AGENT_NAME,
} from '@/modules/task-execution/domain/orchestratorAgentIdentity'
import { createUser } from './helpers/userFixture'
import {
  createTestTaskExecutionLaunchParticipant,
  launchWorkgroupTaskViaParticipant,
} from './helpers/participantLaunch'
import type {
  WorkgroupTurnHostResult as WorkgroupHostRunResult,
  WorkgroupTurnHostOperations,
  WorkgroupTurnHostRequest,
} from '@/modules/task-execution/application/ports/workgroupTurnsOperations'

import { createLogger } from '../src/platform/logging/logger'
import {
  createTaskExecutionTestTopology,
  runTaskWithRealTestTopology as runTask,
} from './helpers/taskExecutionTestTopology'
import { createAgent, createWorkgroup } from './helpers/model/resourceWrites'
import { createAgentExecutionQueries } from './helpers/executionResourceQueries'

const openTestApplication = registerProviderHttpApplicationLifetime()

const MOCK_OPENCODE = resolve(import.meta.dir, 'fixtures', 'mock-opencode.ts')
const OPENCODE_CMD = ['bun', 'run', MOCK_OPENCODE]
const log = createLogger('rfc167-dw-engine-test')

type OrchestratorHost = Pick<WorkgroupTurnHostOperations, 'runHost'>

// RFC-410: the engine runs on ports; this wrapper binds them over one test database.
const runDynamicWorkflowGenerate = (
  args: DynamicWorkflowGenerateArgs & { db: DbClient; hooks: OrchestratorHost },
) => {
  const { db, hooks, ...rest } = args
  return runDynamicWorkflowGenerateWithPorts(
    {
      persistence: composeDynamicWorkflowPersistence(db, createAgentExecutionQueries),
      nodeRuns: new DrizzleNodeRunLifecyclePersistence(db),
      validation: composeDynamicWorkflowLayerOneValidation(db),
      rules: { triggerPreflightIssue },
      host: hooks,
    },
    rest,
  )
}

// ---------------------------------------------------------------------------
// seeds
// ---------------------------------------------------------------------------

function dynamicConfig(overrides: Partial<WorkgroupRuntimeConfig> = {}): WorkgroupRuntimeConfig {
  return {
    workgroupId: 'wg-dyn',
    workgroupName: 'dyn-squad',
    mode: 'dynamic_workflow',
    leaderMemberId: null,
    switches: { shareOutputs: true, directMessages: false, blackboard: false },
    maxRounds: 10,
    completionGate: false,
    instructions: '章程：先审计后修复',
    goal: '修掉支付回调里的竞态',
    members: [
      {
        id: 'm-planner',
        memberType: 'agent',
        agentName: 'wg-planner',
        userId: null,
        displayName: 'planner',
        roleDesc: '规划',
      },
      {
        id: 'm-coder',
        memberType: 'agent',
        agentName: 'wg-coder',
        userId: null,
        displayName: 'coder',
        roleDesc: '实现',
      },
    ],
    ...overrides,
  }
}

const GENERATION_SNAPSHOT = {
  $schema_version: 4,
  inputs: [],
  nodes: [
    { id: DW_ORCHESTRATOR_NODE_ID, kind: 'agent-single', agentName: ORCHESTRATOR_AGENT_NAME },
  ],
  edges: [],
}

async function seedPoolAgents(db: DbClient): Promise<void> {
  const { runtimes } = tablesOf(db)
  // A registered runtime whose binary does not exist: any REAL dispatch of a
  // pool agent (post-approve runScope in the HTTP tests) fails fast at spawn
  // (ENOENT) instead of launching an actual opencode process on the dev box.
  await db
    .insert(runtimes)
    .values({
      id: ulid(),
      name: 'aw-test-broken-rt',
      protocol: 'opencode',
      binaryPath: canonicalBinaryPath('nonexistent-aw-test-binary'),
    })
    .onConflictDoNothing()
  const base = {
    description: '',
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    runtime: 'aw-test-broken-rt',
  }
  await createAgent(db, { ...base, name: 'wg-planner', outputs: ['plan'], bodyMd: 'plan' }).catch(
    () => undefined,
  )
  await createAgent(db, {
    ...base,
    name: 'wg-coder',
    outputs: ['code_result'],
    bodyMd: 'code',
  }).catch(() => undefined)
  // These are suite-wide shared pool fixtures. RFC-231 makes canonical
  // service creates private, so retain this test's historical cross-actor
  // premise explicitly instead of relying on the old product default.
  await patchAgentFixture(db, { name: ['wg-planner', 'wg-coder'] }, { visibility: 'public' })
}

/**
 * RFC-223 (PR-3b): mirror launch's freeze — stamp each agent member's canonical
 * `agentId` (resolved from its name) into the runtime config, so the engine's
 * id-based `resolvePool` finds it. A name with no agent row (e.g. `ghost-agent`)
 * stays id-less → unresolvable pool, matching the pre-RFC-223 dangling behavior.
 */
async function stampConfigMemberAgentIds(
  db: DbClient,
  config: WorkgroupRuntimeConfig,
): Promise<WorkgroupRuntimeConfig> {
  const members = await Promise.all(
    config.members.map(async (m) => {
      if (m.memberType !== 'agent' || m.agentName === null || m.agentName.length === 0) return m
      const agent = await getAgent(db, m.agentName)
      return agent !== null ? { ...m, agentId: agent.id } : m
    }),
  )
  return { ...config, members }
}

const dispatchWorkspaces: string[] = []
afterAll(() => {
  for (const path of dispatchWorkspaces) rmSync(path, { recursive: true, force: true })
})
function dispatchWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'aw-rfc167-dispatch-'))
  dispatchWorkspaces.push(root)
  const worktree = join(root, 'wt')
  initializeTaskWorkspace(worktree)
  return worktree
}

async function seedDynamicTask(
  db: DbClient,
  opts: {
    dw: DwState
    config?: WorkgroupRuntimeConfig
    snapshot?: unknown
    status?: 'pending' | 'running' | 'awaiting_review' | 'failed'
    worktreePath?: string
    ownerUserId?: string
  },
): Promise<{ taskId: string }> {
  const taskId = ulid()
  const config = await stampConfigMemberAgentIds(db, opts.config ?? dynamicConfig())
  const { workgroupTaskState } = tablesOf(db)
  await workflowFixture(db, {
    id: `wf-anchor-${taskId}`,
    name: `dw-anchor-${taskId}`,
    definition: '{"$schema_version":1,"inputs":[],"nodes":[],"edges":[]}',
    builtin: true,
  })
  await taskFixture(db, {
    id: taskId,
    name: 'dw-task',
    workflowId: `wf-anchor-${taskId}`,
    workflowSnapshot: JSON.stringify(opts.snapshot ?? GENERATION_SNAPSHOT),
    repoPath: '/tmp/never-read',
    worktreePath: opts.worktreePath ?? '/tmp/never-read-wt',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: opts.status ?? 'running',
    inputs: '{}',
    startedAt: Date.now(),
    workgroupId: config.workgroupId,
    workgroupConfigJson: JSON.stringify(config),
    ...(opts.ownerUserId !== undefined ? { ownerUserId: opts.ownerUserId } : {}),
  })
  // RFC-217 T2 — the dw checkpoint rides workgroup_task_state (startTaskImpl
  // seeds it in production; the fixture mirrors that).
  await db
    .update(workgroupTaskState)
    .set({ gateStatus: 'idle', dwStateJson: JSON.stringify(opts.dw), updatedAt: Date.now() })
    .where(eq(workgroupTaskState.taskId, taskId))
  return { taskId }
}

/** Scripted hooks: pops results in order; records every request. */
function scriptedHooks(queue: WorkgroupHostRunResult[]): {
  hooks: OrchestratorHost
  requests: WorkgroupTurnHostRequest[]
} {
  const requests: WorkgroupTurnHostRequest[] = []
  return {
    requests,
    hooks: {
      runHost: (req) => {
        requests.push(req)
        const next = queue.shift()
        return Promise.resolve(
          next ?? { status: 'failed', outputs: {}, errorMessage: 'script exhausted' },
        )
      },
    },
  }
}

// RFC-223 (PR-3b): the orchestrator references pool members by opaque tokens.
// dynamicConfig's pool order is [wg-planner, wg-coder] → member#1 / member#2.
const GOOD_GEN = {
  nodes: [
    { id: 'plan', agentToken: 'member#1', promptTemplate: '规划目标怎么拆', inputs: [] },
    {
      id: 'code',
      agentToken: 'member#2',
      promptTemplate: '按 {{plan}} 实现',
      inputs: [{ port: 'plan', from: { nodeId: 'plan', portName: 'plan' } }],
    },
  ],
  edges: [],
}

const goodResult = (gen: unknown = GOOD_GEN): WorkgroupHostRunResult => ({
  status: 'done',
  outputs: { [ORCHESTRATOR_WORKFLOW_PORT]: JSON.stringify(gen) },
})

async function readDw(db: DbClient, taskId: string): Promise<DwState | null> {
  return (await loadWorkgroupTaskState(db, taskId)).dwState
}

// ---------------------------------------------------------------------------
// generate engine (fake hooks — no subprocesses)
// ---------------------------------------------------------------------------

describe('RFC-167 engine — generation pass', () => {
  let db: DbClient
  beforeEach(async () => {
    db = createInMemoryDb()
    await seedPoolAgents(db)
  })

  test('success: generatedDef persisted, phase=awaiting_confirm, dw-gate holder minted, standard protocol (no wg block)', async () => {
    const { taskId } = await seedDynamicTask(db, { dw: initialDwState() })
    const { hooks, requests } = scriptedHooks([goodResult()])

    const result = await runDynamicWorkflowGenerate({ db, taskId, log, hooks })
    expect(result.kind).toBe('awaiting_review')

    // one orchestrator run, minted against the host node with 借壳 identity
    expect(requests).toHaveLength(1)
    const req = requests[0]!
    expect(req.nodeId).toBe(DW_ORCHESTRATOR_NODE_ID)
    expect(req.agent.name).toBe(ORCHESTRATOR_AGENT_NAME)
    // the orchestrator uses the STANDARD workflow-output protocol
    expect(req.workgroupProtocolBlock).toBeUndefined()
    // Codex impl-gate P1: the generation run's worktree writes are discarded
    // (never merged back) — validation + human confirm happen after the run
    expect(req.discardWrites).toBe(true)
    // prompt carries charter + goal; the pool's cards are TOKEN-headed (RFC-223
    // PR-3b) — the LLM sees `member#N`, never the real agent name or member/user id.
    expect(req.promptTemplate).toContain('章程：先审计后修复')
    expect(req.promptTemplate).toContain('修掉支付回调里的竞态')
    expect(req.promptTemplate).toContain('member#1')
    expect(req.promptTemplate).toContain('member#2')
    expect(req.promptTemplate).not.toContain('wg-planner')
    expect(req.promptTemplate).not.toContain('wg-coder')
    // prompt isolation: no member/user ids ever ride the prompt
    expect(req.promptTemplate).not.toContain('m-planner')

    const dw = await readDw(db, taskId)
    expect(dw?.phase).toBe('awaiting_confirm')
    expect(dw?.generateAttempts).toBe(0)
    const def = WorkflowDefinitionSchema.parse(dw?.generatedDef)
    expect(def.nodes.map((n) => n.id).sort()).toEqual(['code', 'plan'])
    expect(def.edges).toHaveLength(1)
    // single conversion point: the stored def is id-canonical — every node
    // carries the frozen agentId (the token is gone), never a leaked token.
    const plannerId = (await getAgent(db, 'wg-planner'))?.id
    const coderId = (await getAgent(db, 'wg-coder'))?.id
    const idByNode = new Map(def.nodes.map((n) => [n.id, (n as Record<string, unknown>).agentId]))
    expect(idByNode.get('plan')).toBe(plannerId)
    expect(idByNode.get('code')).toBe(coderId)
    expect(JSON.stringify(def)).not.toContain('member#')

    const runs = await readNodeRunFixtures(db, { taskId })
    const holder = runs.filter((r) => r.rerunCause === DW_GATE_CAUSE)
    expect(holder).toHaveLength(1)
    expect(holder[0]?.status).toBe('awaiting_review')
    const genRuns = runs.filter((r) => r.rerunCause === DW_GENERATE_CAUSE)
    expect(genRuns).toHaveLength(1)
    expect(genRuns[0]?.agentOverrideId).toBe(ORCHESTRATOR_AGENT_ID)
    expect(genRuns[0]?.agentOverrideName).toBe(ORCHESTRATOR_AGENT_NAME)
  })

  test('malformed JSON retries with the error list injected; attempts persist across the pass', async () => {
    const { taskId } = await seedDynamicTask(db, { dw: initialDwState() })
    const { hooks, requests } = scriptedHooks([
      { status: 'done', outputs: { [ORCHESTRATOR_WORKFLOW_PORT]: 'not json {{' } },
      goodResult(),
    ])

    const result = await runDynamicWorkflowGenerate({ db, taskId, log, hooks })
    expect(result.kind).toBe('awaiting_review')
    expect(requests).toHaveLength(2)
    expect(requests[1]!.promptTemplate).toContain('Validation errors in your previous workflow')
    expect(requests[1]!.promptTemplate).toContain('invalid JSON')

    const dw = await readDw(db, taskId)
    expect(dw?.phase).toBe('awaiting_confirm')
    expect(dw?.generateAttempts).toBe(1) // the failed attempt stays counted
  })

  test('unreaped orchestrator is a hard barrier and never spawns a replacement attempt', async () => {
    const { taskId } = await seedDynamicTask(db, { dw: initialDwState() })
    const { hooks, requests } = scriptedHooks([
      {
        status: 'failed',
        outputs: {},
        errorMessage: 'child-unkillable',
        processUnreaped: true,
      },
      goodResult(),
    ])

    const result = await runDynamicWorkflowGenerate({ db, taskId, log, hooks })
    expect(result).toMatchObject({
      kind: 'failed',
      detail: { summary: 'dw-runtime-child-unreaped' },
    })
    expect(requests).toHaveLength(1)
    expect((await readDw(db, taskId))?.generateAttempts).toBe(0)
  })

  test('fenced JSON payload is tolerated (extractJsonPayload)', async () => {
    expect(extractJsonPayload('```json\n{"a":1}\n```')).toBe('{"a":1}')
    expect(extractJsonPayload('  {"a":1} ')).toBe('{"a":1}')
    const { taskId } = await seedDynamicTask(db, { dw: initialDwState() })
    const fenced = '```json\n' + JSON.stringify(GOOD_GEN) + '\n```'
    const { hooks } = scriptedHooks([
      { status: 'done', outputs: { [ORCHESTRATOR_WORKFLOW_PORT]: fenced } },
    ])
    const result = await runDynamicWorkflowGenerate({ db, taskId, log, hooks })
    expect(result.kind).toBe('awaiting_review')
  })

  test('v1-violating output (unknown member token) exhausts the bounded retries → failed', async () => {
    const { taskId } = await seedDynamicTask(db, { dw: initialDwState() })
    // RFC-223 PR-3b: an agent "outside the pool" now manifests as an UNKNOWN
    // member token (the pool is member#1/member#2) — the conversion can't bind
    // it and reports dw-agent-outside-pool referencing the token, not a name.
    const badGen = {
      nodes: [{ id: 'n1', agentToken: 'member#99', promptTemplate: 'do it', inputs: [] }],
      edges: [],
    }
    const { hooks, requests } = scriptedHooks([
      goodResult(badGen),
      goodResult(badGen),
      goodResult(badGen),
    ])

    const result = await runDynamicWorkflowGenerate({ db, taskId, log, hooks })
    expect(result.kind).toBe('failed')
    expect(result.detail?.summary).toBe('dw-generate-exhausted')
    expect(result.detail?.message).toContain('dw-agent-outside-pool')
    expect(requests).toHaveLength(DW_MAX_GENERATE_ATTEMPTS)
    // the retry prompts carried the layer-2 error code
    expect(requests[1]!.promptTemplate).toContain('dw-agent-outside-pool')

    const dw = await readDw(db, taskId)
    expect(dw?.phase).toBe('generating')
    expect(dw?.generateAttempts).toBe(DW_MAX_GENERATE_ATTEMPTS)
    const { nodeRuns } = tablesOf(db)
    // no confirm gate was opened
    const holders = (
      await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
    ).filter((r) => r.rerunCause === DW_GATE_CAUSE)
    expect(holders).toHaveLength(0)
  })

  test('rejection feedback rides the regeneration prompt (high priority block)', async () => {
    const { taskId } = await seedDynamicTask(db, {
      dw: {
        ...initialDwState(),
        rejectRounds: 1,
        rejectionComment: '不要把审计和修复合在一个节点',
      },
    })
    const { hooks, requests } = scriptedHooks([goodResult()])
    const result = await runDynamicWorkflowGenerate({ db, taskId, log, hooks })
    expect(result.kind).toBe('awaiting_review')
    expect(requests[0]!.promptTemplate).toContain('REJECTED')
    expect(requests[0]!.promptTemplate).toContain('不要把审计和修复合在一个节点')
    // the comment is consumed by the successful regeneration
    const dw = await readDw(db, taskId)
    expect(dw?.rejectionComment).toBeUndefined()
    expect(dw?.rejectRounds).toBe(1) // reject accounting is the confirm route's job
  })

  test('awaiting_confirm re-entry is idempotent: re-parks without re-generating; re-mints a lost holder', async () => {
    const def = WorkflowDefinitionSchema.parse({
      $schema_version: 4,
      inputs: [],
      nodes: [{ id: 'plan', kind: 'agent-single', agentName: 'wg-planner', promptTemplate: 'x' }],
      edges: [],
    })
    const { taskId } = await seedDynamicTask(db, {
      dw: { ...initialDwState(), phase: 'awaiting_confirm', generatedDef: def },
    })
    const { nodeRuns } = tablesOf(db)
    // holder present → nothing minted, no orchestrator run
    await nodeRunFixture(db, {
      id: ulid(),
      taskId,
      nodeId: DW_ORCHESTRATOR_NODE_ID,
      status: 'awaiting_review',
      rerunCause: DW_GATE_CAUSE,
      retryIndex: 0,
      iteration: 0,
      reviewIteration: 0,
      startedAt: Date.now(),
    })
    const { hooks, requests } = scriptedHooks([])
    const result = await runDynamicWorkflowGenerate({ db, taskId, log, hooks })
    expect(result.kind).toBe('awaiting_review')
    expect(requests).toHaveLength(0)
    const before = await db
      .select(nodeRunFixtureColumns(db))
      .from(nodeRuns)
      .where(eq(nodeRuns.taskId, taskId))
    expect(before).toHaveLength(1)

    // lost holder (crash) → re-minted on re-entry, still no regeneration
    await db.delete(nodeRuns).where(eq(nodeRuns.taskId, taskId))
    const again = await runDynamicWorkflowGenerate({ db, taskId, log, hooks })
    expect(again.kind).toBe('awaiting_review')
    expect(requests).toHaveLength(0)
    const after = await db
      .select(nodeRunFixtureColumns(db))
      .from(nodeRuns)
      .where(eq(nodeRuns.taskId, taskId))
    expect(after).toHaveLength(1)
    expect(after[0]?.rerunCause).toBe(DW_GATE_CAUSE)
    expect(after[0]?.status).toBe('awaiting_review')
  })

  test('a mid-generation config edit survives the dw persist (json_set slot write, Codex P2)', async () => {
    const { taskId } = await seedDynamicTask(db, { dw: initialDwState() })
    const requests: WorkgroupTurnHostRequest[] = []
    const hooks: OrchestratorHost = {
      runHost: async (r) => {
        requests.push(r)
        // simulate a PUT config landing WHILE the orchestrator runs: a new
        // top-level key must survive the engine's dw persist.
        const row = (await readTaskFixtures(db, { id: taskId }))[0]
        const cfg = JSON.parse(row?.workgroupConfigJson ?? '{}') as Record<string, unknown>
        await patchTaskFixture(
          db,
          { id: taskId },
          { workgroupConfigJson: JSON.stringify({ ...cfg, probe: 'keep-me' }) },
        )
        return goodResult()
      },
    }
    const result = await runDynamicWorkflowGenerate({ db, taskId, log, hooks })
    expect(result.kind).toBe('awaiting_review')
    const row = (await readTaskFixtures(db, { id: taskId }))[0]
    const cfg = JSON.parse(row?.workgroupConfigJson ?? '{}') as Record<string, unknown>
    expect(cfg.probe).toBe('keep-me') // the concurrent edit was NOT stomped
    expect((await readDw(db, taskId))?.phase).toBe('awaiting_confirm') // dw still landed
    expect(requests).toHaveLength(1)
  })

  test('a manual resume of a generate-exhausted task grants a fresh attempt budget (Codex P2)', async () => {
    const { taskId } = await seedDynamicTask(db, {
      dw: { ...initialDwState(), generateAttempts: DW_MAX_GENERATE_ATTEMPTS },
    })
    const { hooks, requests } = scriptedHooks([goodResult()])
    const result = await runDynamicWorkflowGenerate({ db, taskId, log, hooks })
    // without the reset the loop would run ZERO times and instantly re-fail
    expect(result.kind).toBe('awaiting_review')
    expect(requests).toHaveLength(1)
    const dw = await readDw(db, taskId)
    expect(dw?.phase).toBe('awaiting_confirm')
    expect(dw?.generateAttempts).toBe(0)
  })

  test("phase='executing' is refused (dw-phase-invariant — dispatch must never send it here)", async () => {
    const worktreePath = dispatchWorkspace()
    const { taskId } = await seedDynamicTask(db, {
      dw: { ...initialDwState(), phase: 'executing' },
      worktreePath,
    })
    const { hooks, requests } = scriptedHooks([])
    const result = await runDynamicWorkflowGenerate({ db, taskId, log, hooks })
    expect(result.kind).toBe('failed')
    expect(result.detail?.summary).toBe('dw-phase-invariant')
    expect(requests).toHaveLength(0)
  })

  test('empty resolved pool (agents deleted after launch) fails without minting anything', async () => {
    const config = dynamicConfig({
      members: [
        {
          id: 'm-ghost',
          memberType: 'agent',
          agentName: 'ghost-agent',
          userId: null,
          displayName: 'ghost',
          roleDesc: '',
        },
      ],
    })
    const { taskId } = await seedDynamicTask(db, { dw: initialDwState(), config })
    const { hooks, requests } = scriptedHooks([])
    const result = await runDynamicWorkflowGenerate({ db, taskId, log, hooks })
    expect(result.kind).toBe('failed')
    expect(result.detail?.summary).toContain('agent pool is empty')
    expect(requests).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// launch + runTask dispatch
// ---------------------------------------------------------------------------

describe('RFC-167 — dynamic launch + runTask dispatch', () => {
  let db: DbClient
  beforeEach(async () => {
    db = createInMemoryDb()
    await seedTestDefaultOpencodeRuntime(db)
  })

  // RFC-175 §2b: the immediate-submit workgroup-identity OCC guard for relaunch.
  test('expectedWorkgroupId mismatch → 409 (after the ACL-404 gate)', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc175-wg-'))
    try {
      const ghost = await createAgent(db, {
        name: 'ghost-agent',
        description: '',
        outputs: [],
        syncOutputsOnIterate: true,
        permission: {},
        skills: [],
        dependsOn: [],
        mcp: [],
        plugins: [],
        frontmatterExtra: {},
        bodyMd: '',
      })
      const workgroup = await createWorkgroup(db, {
        name: 'wg',
        description: '',
        instructions: '章程',
        mode: 'dynamic_workflow',
        switches: { shareOutputs: true, directMessages: false, blackboard: false },
        maxRounds: 5,
        completionGate: false,
        members: [{ memberType: 'agent', agentId: ghost.id, displayName: 'g', roleDesc: '' }],
      })
      const actor = buildActor({
        user: { id: 'u', username: 'u', displayName: 'u', role: 'admin', status: 'active' },
        source: 'daemon',
      })
      // A relaunch whose seeded group was deleted+recreated under the same name
      // carries the OLD id → rejected AFTER the ACL gate (never a 409-vs-404
      // existence probe for a private group name), before readiness/materialize.
      await expect(
        launchWorkgroupTaskViaParticipant(
          createTestTaskExecutionLaunchParticipant({
            db,
            appHome,
            schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' })
              .schedulerDriver,
          }),
          db,
          actor,
          workgroup.id,
          { name: 't', goal: 'g', scratch: true, expectedWorkgroupId: 'stale-other-id' },
        ),
      ).rejects.toMatchObject({ code: 'workgroup-id-mismatch' })
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  })

  test('dynamic launch synthesizes the generation snapshot + dw slot and enters the GENERATE engine', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc167-launch-'))
    try {
      const launchAgent = await createAgent(db, {
        name: 'launch-agent',
        description: '',
        outputs: ['result'],
        syncOutputsOnIterate: true,
        permission: {},
        skills: [],
        dependsOn: [],
        mcp: [],
        plugins: [],
        frontmatterExtra: {},
        bodyMd: 'execute the generated step',
      })
      const workgroup = await createWorkgroup(db, {
        name: 'dyn',
        description: '',
        instructions: '章程',
        mode: 'dynamic_workflow',
        switches: { shareOutputs: true, directMessages: false, blackboard: false },
        maxRounds: 5,
        completionGate: false,
        members: [
          {
            memberType: 'agent',
            agentId: launchAgent.id,
            displayName: 'launcher',
            roleDesc: '',
          },
        ],
      })
      const actor = buildActor({
        user: { id: 'u-own', username: 'own', displayName: 'own', role: 'admin', status: 'active' },
        source: 'daemon',
      })
      await withScopedEnv(
        {
          MOCK_OPENCODE_OUTPUTS: JSON.stringify({
            workflow: JSON.stringify({
              nodes: [
                {
                  id: 'generated-step',
                  // RFC-223 PR-3b: the sole pool member is member#1 (launch-agent)
                  agentToken: 'member#1',
                  promptTemplate: 'execute',
                  inputs: [],
                },
              ],
              edges: [],
            }),
          }),
        },
        async () => {
          const { users } = tablesOf(db)
          // RFC-359 AC-1（plan §5hn 批次二 ⑧）：改走**生产那条路**——启动参与者的工作组臂 → 根内核。
          // 内核要为非系统 actor 解析 Git 提交身份，所以这一行用户是完整的（email + gitName）。
          await db
            .insert(users)
            .values({
              id: 'u-own',
              username: 'own',
              displayName: 'own',
              email: 'own@example.test',
              gitName: 'own',
              role: 'admin',
              status: 'active',
              createdAt: Date.now(),
              updatedAt: Date.now(),
            })
            .onConflictDoNothing()
          const task = await launchWorkgroupTaskViaParticipant(
            createTestTaskExecutionLaunchParticipant({
              db,
              appHome,
              schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' })
                .schedulerDriver,
              runConfig: { binaryOverride: OPENCODE_CMD },
            }),
            db,
            actor,
            workgroup.id,
            { name: 't', goal: '目标', scratch: true },
          )

          const row = (await readTaskFixtures(db, { id: task.id }))[0]
          expect(row?.workgroupId).not.toBeNull()
          const snapshot = WorkflowDefinitionSchema.parse(JSON.parse(row?.workflowSnapshot ?? '{}'))
          expect(snapshot.nodes).toHaveLength(1)
          expect(snapshot.nodes[0]?.id).toBe(DW_ORCHESTRATOR_NODE_ID)
          // The mock orchestrator's proposal proves runTask dispatched to the
          // GENERATE engine (not the turn engine or runScope).
          expect((await loadWorkgroupTaskState(db, task.id)).dwState?.phase).toBe(
            'awaiting_confirm',
          )
          expect(row?.status).toBe('awaiting_review')
        },
      )
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  })

  test("dispatch: phase='executing' runs the swapped snapshot through runScope (not the generate engine)", async () => {
    const realDef = {
      $schema_version: 4,
      inputs: [],
      nodes: [
        {
          id: 'g1',
          kind: 'agent-single',
          agentId: 'ghost-agent-id',
          agentName: 'ghost-agent',
          promptTemplate: 'x',
        },
      ],
      edges: [],
    }
    const worktreePath = dispatchWorkspace()
    const { taskId } = await seedDynamicTask(db, {
      dw: { ...initialDwState(), phase: 'executing' },
      worktreePath,
      snapshot: realDef,
      status: 'pending',
    })
    await runTask({ taskId, db, appHome: dirname(worktreePath) })
    const { nodeRuns } = tablesOf(db)
    const row = (await readTaskFixtures(db, { id: taskId }))[0]
    expect(row?.status).toBe('failed')
    // runScope's failure shape for the REAL DAG node (g1): agent resolution
    // fail-fast with failedNodeId stamped. The generate engine can't produce
    // this (it fails pool-empty or mints dw-generate rows first).
    expect(row?.failedNodeId).toBe('g1')
    expect(row?.errorSummary).toContain("agent 'ghost-agent' not found")
    const runs = await db
      .select(nodeRunFixtureColumns(db))
      .from(nodeRuns)
      .where(eq(nodeRuns.taskId, taskId))
    expect(runs.some((r) => r.rerunCause === DW_GENERATE_CAUSE)).toBe(false)
  })

  // RFC-740 F4: the rule itself is a table elsewhere (rfc740-task-engine-selection); what the drive hands it is the
  // stored phase. Each outcome below can only come from the generate engine: with this snapshot the graph engine stops at
  // 'dw-phase-invariant'. The last row is a phase no version wrote: it reads as "no phase", so the generate engine gets
  // the task and names the unreadable state.
  const ghostPool = () =>
    dynamicConfig({
      members: [
        {
          id: 'm-ghost',
          memberType: 'agent',
          agentName: 'ghost-agent',
          userId: null,
          displayName: 'ghost',
          roleDesc: '',
        },
      ],
    })
  const GENERATE_PHASES = [
    ['generating', 'failed', 'dynamic workflow agent pool is empty'],
    ['rejected', 'failed', 'dynamic workflow agent pool is empty'],
    ['awaiting_confirm', 'awaiting_review', null], // parked again: a parked task stores no error
    ['paused-by-a-later-version', 'failed', 'dynamic workflow config missing or invalid'],
  ] as const
  for (const [phase, status, summary] of GENERATE_PHASES)
    test(`dispatch: stored phase='${phase}' is driven by the generate engine`, async () => {
      const worktreePath = dispatchWorkspace()
      const { taskId } = await seedDynamicTask(db, {
        dw: { ...initialDwState(), phase: phase as DwState['phase'] },
        config: ghostPool(),
        worktreePath,
        status: 'pending',
      })
      await runTask({ taskId, db, appHome: dirname(worktreePath) })
      const row = (await readTaskFixtures(db, { id: taskId }))[0]
      expect([row?.status, row?.errorSummary]).toEqual([status, summary])
    })

  test("dispatch fail-fast: phase='executing' with the generation host snapshot → dw-phase-invariant", async () => {
    const worktreePath = dispatchWorkspace()
    const { taskId } = await seedDynamicTask(db, {
      dw: { ...initialDwState(), phase: 'executing' },
      worktreePath,
      status: 'pending',
    })
    await runTask({ taskId, db, appHome: dirname(worktreePath) })
    const row = (await readTaskFixtures(db, { id: taskId }))[0]
    expect(row?.status).toBe('failed')
    expect(row?.errorSummary).toBe('dw-phase-invariant')
  })

  test('source locks: task orchestrator consumes the one engine selection rule', () => {
    const nodeMechanics = WORKGROUP_HOST_SOURCE
    // RFC-408: the task control plane moved to engine/task/runTask.ts; the composition binds the
    // engine bodies and the dynamic-workflow persistence it reads.
    const orchestrator = [
      ['composition', 'taskEngineApplication.ts'],
      ['engine', 'task', 'runTask.ts'],
    ]
      .map((path) =>
        readFileSync(
          resolve(import.meta.dir, '..', 'src', 'modules', 'task-execution', ...path),
          'utf8',
        ),
      )
      .join('\n')
    expect(orchestrator).toContain("task.subject.kind === 'workgroup'") // RFC-164 lock stays (RFC-217 G4: oracle form)
    // RFC-740: the three-way oracle is domain/taskEngineSelection.ts, shared
    // with creation (RFC-332 T10 had it in the registry). The task control
    // plane consumes the selected engine; it must not regain an inline
    // workgroup/dynamic dispatch truth table.
    expect(orchestrator).toContain('resolveTaskEngineSelection(')
    expect(orchestrator).toContain('await ports.dynamicWorkflow.loadTask(taskId)')
    expect(orchestrator).toContain('return opts.dynamicWorkflow?.persistence')
    // The ownerless seam calls the selected engine body; the bodies are bound in composition.
    expect(orchestrator).toContain('result = await drive.bodies[engine]()')
    expect(orchestrator).toMatch(
      /'dw-generate': \(\) =>\s*runDynamicWorkflowGenerate\(dynamicWorkflowPorts\(\), \{/,
    )
    expect(orchestrator).toContain("wgDispatch === 'dw-execute'")
    expect(orchestrator).toContain('runDynamicWorkflowGenerate(dynamicWorkflowPorts(), {')
    expect(orchestrator).toContain("'dw-phase-invariant'")
    const selectionSrc = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'domain',
        'taskEngineSelection.ts',
      ),
      'utf8',
    )
    expect(selectionSrc).toContain('deriveWorkgroupDispatch(')
    expect(selectionSrc).toContain('workgroupLaunchMode(task.workgroupConfig?.launch)')
    // Codex impl-gate P1: the generation run's iso delta is dropped, never
    // merged into the canonical worktree (abandon + skip merge-back).
    expect(nodeMechanics).toContain('req.discardWrites === true')
    // RFC-406: the host body abandons through the workspace port; the binding writes the event.
    expect(nodeMechanics).toContain("await workspace.abandonMerge(req.nodeRunId, 'discard-writes')")
    expect(AGENT_BINDING_SOURCE).toContain("event: { kind: 'abandon', reason }")
  })
})

// ---------------------------------------------------------------------------
// confirm gate (HTTP)
// ---------------------------------------------------------------------------

describe('RFC-167 — dw-confirm gate + save-as (HTTP)', () => {
  let db: DbClient
  let app: Hono
  let token: string
  let ownerId: string
  let appHome: string

  beforeEach(async () => {
    db = createInMemoryDb()
    await seedTestDefaultOpencodeRuntime(db)
    await seedPoolAgents(db)
    const opened = await openTestApplication(
      { provider: 'sqlite', db },
      {
        secretBox: createSecretBoxFromKey(Buffer.alloc(32, 7)),
        token: 'a'.repeat(64),
        configPath: '/tmp/aw-rfc167-dw-config.json',
        opencodeVersion: '1.14.25',
        dbVersion: 1,
      },
    )
    app = opened.app
    appHome = opened.appHome
    const u = await createUser(db, {
      username: 'alice',
      displayName: 'alice',
      role: 'user',
      password: 'longEnoughPassword',
    })
    ownerId = u.id
    token = (await createSession({ db, userId: u.id })).token
  })

  async function req(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${token}`)
    if (init.body) headers.set('content-type', 'application/json')
    return app.request(path, { ...init, headers })
  }

  const GHOST_DEF = {
    $schema_version: 4,
    inputs: [],
    nodes: [{ id: 'g1', kind: 'agent-single', agentName: 'ghost-agent', promptTemplate: 'x' }],
    edges: [],
  }

  /** In-pool single-node def — passes the approve-time revalidation (Codex
   *  P2); the resumed runScope then fails fast at iso setup (the temp
   *  worktree is not a git repo), still without spawning any subprocess. */
  const POOL_DEF = {
    $schema_version: 4,
    inputs: [],
    nodes: [{ id: 'p1', kind: 'agent-single', agentName: 'wg-planner', promptTemplate: 'x' }],
    edges: [],
  }

  const TRIGGER_DEF = {
    ...POOL_DEF,
    $schema_version: 5,
    nodes: [
      {
        id: 'p1',
        kind: 'agent-single',
        agentName: 'wg-planner',
        promptTemplate: 'Handle {{trigger.webhook.comment_text}}',
      },
    ],
  }

  async function seedConfirmable(opts: {
    dwOverrides?: Partial<DwState>
    worktreePath?: string
    withHolder?: boolean
    generatedDef?: unknown
  }): Promise<{ taskId: string }> {
    // A real generation stores an id-canonical def. Mirror the conversion in
    // this fixture without invoking the portable import resolver.
    const parsedDef = WorkflowDefinitionSchema.parse(opts.generatedDef ?? GHOST_DEF)
    const nodes = await Promise.all(
      parsedDef.nodes.map(async (node) => {
        if (node.kind !== 'agent-single') return node
        const name = (node as Record<string, unknown>).agentName
        if (typeof name !== 'string') return node
        const row = await getAgent(db, name)
        return row === null ? node : { ...node, agentId: row.id }
      }),
    )
    const genDef = { ...parsedDef, nodes }
    const { taskId } = await seedDynamicTask(db, {
      dw: {
        ...initialDwState(),
        phase: 'awaiting_confirm',
        generatedDef: genDef,
        ...opts.dwOverrides,
      },
      status: 'awaiting_review',
      worktreePath: opts.worktreePath ?? '/tmp/aw-rfc167-never-exists-wt',
      ownerUserId: ownerId,
    })
    if (opts.withHolder !== false) {
      await nodeRunFixture(db, {
        id: ulid(),
        taskId,
        nodeId: DW_ORCHESTRATOR_NODE_ID,
        status: 'awaiting_review',
        rerunCause: DW_GATE_CAUSE,
        retryIndex: 0,
        iteration: 0,
        reviewIteration: 0,
        startedAt: Date.now(),
      })
    }
    return { taskId }
  }

  /** Poll the background fire-and-forget runTask to a terminal state so it
   *  can't bleed into other tests. The wait returns as soon as the task is
   *  terminal; the bound only matters on a loaded machine (2026-12-11: at load
   *  ~20 on 10 cores the approve case settles in ~3–3.5 s on both the base and
   *  later commits, interleaved, and a full local suite pushed it past the old
   *  5 s bound twice). 12 s stays under CI's 15 s per-test timeout. */
  async function settleTask(taskId: string): Promise<TaskReadRow | undefined> {
    const deadline = Date.now() + 12_000
    let final: TaskReadRow | undefined
    while (Date.now() < deadline) {
      final = (await readTaskFixtures(db, { id: taskId }))[0]
      const s = final?.status
      if (s !== 'pending' && s !== 'running' && s !== 'awaiting_review') break
      await Bun.sleep(25)
    }
    return final
  }

  test('approve: snapshot swap + phase=executing land atomically; holder closes; resumed run executes the new DAG', async () => {
    const wt = mkdtempSync(join(appHome, 'aw-rfc167-wt-'))
    initializeTaskWorkspace(wt)
    try {
      const { taskId } = await seedConfirmable({ worktreePath: wt, generatedDef: POOL_DEF })
      const res = await req(`/api/workgroup-tasks/${taskId}/dw-confirm`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(res.status).toBe(200)

      const { nodeRuns } = tablesOf(db)
      const row = (await readTaskFixtures(db, { id: taskId }))[0]
      // RFC-223 (PR-3b): the swapped-in snapshot is the id-canonical generated
      // def — node p1 carries wg-planner's frozen agentId (stamped at seed time).
      const swapped = JSON.parse(row?.workflowSnapshot ?? '{}') as {
        $schema_version: number
        nodes: Array<Record<string, unknown>>
      }
      expect(swapped.$schema_version).toBe(7) // RFC-372: stored definitions are upgraded to the current schema
      expect(swapped.nodes.map((n) => n.id)).toEqual(['p1'])
      expect(swapped.nodes[0]?.agentId).toBe((await getAgent(db, 'wg-planner'))?.id)
      expect((await loadWorkgroupTaskState(db, taskId)).dwState?.phase).toBe('executing')
      // RFC-740 F4: the column keeps the engine the task was created with. Approval changes the phase and the
      // snapshot only; run observation reads the generated graph by this value.
      expect(row?.engineKind).toBe('dw-generate')
      const holders = (
        await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
      ).filter((r) => r.rerunCause === DW_GATE_CAUSE)
      expect(holders[0]?.status).toBe('done')

      // the fire-and-forget resume drives runScope over the new DAG — the
      // node p1 is minted and fails fast at iso setup (temp dir is not a git
      // repo), proving the swapped snapshot reached the frontier. No spawn.
      const final = await settleTask(taskId)
      expect(final?.status).toBe('failed')
      const runs = await db
        .select(nodeRunFixtureColumns(db))
        .from(nodeRuns)
        .where(eq(nodeRuns.taskId, taskId))
      expect(runs.some((r) => r.nodeId === 'p1')).toBe(true)
      expect(runs.some((r) => r.rerunCause === DW_GENERATE_CAUSE)).toBe(false)
    } finally {
      rmSync(wt, { recursive: true, force: true })
    }
  })

  test('approve rejects a trigger-dependent proposal before holder/snapshot mutation when context is missing', async () => {
    const { taskId } = await seedConfirmable({ generatedDef: TRIGGER_DEF })
    const { nodeRuns } = tablesOf(db)
    const before = (await readTaskFixtures(db, { id: taskId }))[0]
    const res = await req(`/api/workgroup-tasks/${taskId}/dw-confirm`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'approve' }),
    })
    expect(res.status).toBe(422)
    expect(((await res.json()) as { code: string }).code).toBe('trigger-context-missing')

    const after = (await readTaskFixtures(db, { id: taskId }))[0]
    expect(after?.status).toBe('awaiting_review')
    expect(after?.workflowSnapshot).toBe(before?.workflowSnapshot)
    expect((await readDw(db, taskId))?.phase).toBe('awaiting_confirm')
    const holders = (
      await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
    ).filter((row) => row.rerunCause === DW_GATE_CAUSE)
    expect(holders[0]?.status).toBe('awaiting_review')
  })

  test('approve accepts the same proposal with a canonical frozen webhook context', async () => {
    const wt = mkdtempSync(join(appHome, 'aw-rfc292-dw-'))
    initializeTaskWorkspace(wt)
    try {
      const { taskId } = await seedConfirmable({ worktreePath: wt, generatedDef: TRIGGER_DEF })
      await patchTaskFixture(
        db,
        { id: taskId },
        {
          triggerContextJson: JSON.stringify({
            trigger: { webhook: { event_type: 'note', comment_text: 'please inspect this' } },
          }),
        },
      )

      const res = await req(`/api/workgroup-tasks/${taskId}/dw-confirm`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(res.status).toBe(200)
      const row = (await readTaskFixtures(db, { id: taskId }))[0]
      expect(JSON.parse(row?.workflowSnapshot ?? '{}')).toMatchObject({
        $schema_version: 7,
        nodes: [{ promptTemplate: 'Handle {{trigger.webhook.comment_text}}' }],
      })
      await settleTask(taskId)
    } finally {
      rmSync(wt, { recursive: true, force: true })
    }
  })

  test('approve refuses a proposal that no longer validates against the current pool (409 dw-generated-def-stale)', async () => {
    // GHOST_DEF references an agent outside the pool — as if members changed
    // (or the agent was deleted) between generation and approval (Codex P2).
    const { taskId } = await seedConfirmable({ generatedDef: GHOST_DEF })
    const res = await req(`/api/workgroup-tasks/${taskId}/dw-confirm`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'approve' }),
    })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { code: string }).code).toBe('dw-generated-def-stale')
    // gate untouched: still confirmable (reject-with-feedback path stays open)
    const dw = await readDw(db, taskId)
    expect(dw?.phase).toBe('awaiting_confirm')
    const { nodeRuns } = tablesOf(db)
    const holders = (
      await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
    ).filter((r) => r.rerunCause === DW_GATE_CAUSE)
    expect(holders[0]?.status).toBe('awaiting_review')
  })

  test('approve composes against the FRESH config: a concurrent edit is neither overwritten nor bypassed (Codex P1)', async () => {
    const wt = mkdtempSync(join(appHome, 'aw-rfc167-fw-'))
    initializeTaskWorkspace(wt)
    try {
      const { taskId } = await seedConfirmable({ worktreePath: wt, generatedDef: POOL_DEF })
      // A "concurrent" config edit lands after the handler's entry snapshot
      // would have been taken: adds a top-level key. The approve must keep it.
      const row0 = (await readTaskFixtures(db, { id: taskId }))[0]
      const cfg0 = JSON.parse(row0?.workgroupConfigJson ?? '{}') as Record<string, unknown>
      await patchTaskFixture(
        db,
        { id: taskId },
        { workgroupConfigJson: JSON.stringify({ ...cfg0, probe: 'keep-me' }) },
      )

      const res = await req(`/api/workgroup-tasks/${taskId}/dw-confirm`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(res.status).toBe(200)
      const row = (await readTaskFixtures(db, { id: taskId }))[0]
      const cfg = JSON.parse(row?.workgroupConfigJson ?? '{}') as Record<string, unknown>
      expect(cfg.probe).toBe('keep-me') // fresh compose kept the edit
      expect((await loadWorkgroupTaskState(db, taskId)).dwState?.phase).toBe('executing')
      await settleTask(taskId)
    } finally {
      rmSync(wt, { recursive: true, force: true })
    }
  })

  test('approve validates against the FRESH pool: removing the referenced member concurrently → 409 stale', async () => {
    const { taskId } = await seedConfirmable({ generatedDef: POOL_DEF })
    // Concurrently shrink the pool so POOL_DEF's wg-planner is no longer a
    // member — the fresh-view revalidation must catch it (dw-agent-outside-pool).
    const row0 = (await readTaskFixtures(db, { id: taskId }))[0]
    const cfg0 = JSON.parse(row0?.workgroupConfigJson ?? '{}') as Record<string, unknown>
    const members = (cfg0.members as Array<{ agentName: string | null }>).filter(
      (m) => m.agentName !== 'wg-planner',
    )
    await patchTaskFixture(
      db,
      { id: taskId },
      { workgroupConfigJson: JSON.stringify({ ...cfg0, members }) },
    )

    const res = await req(`/api/workgroup-tasks/${taskId}/dw-confirm`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'approve' }),
    })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { code: string }).code).toBe('dw-generated-def-stale')
  })

  test('reject: comment required; the phase reset rides the resume CAS; holder closes; generatedDef dropped', async () => {
    const wt = mkdtempSync(join(appHome, 'aw-rfc167-rj-'))
    initializeTaskWorkspace(wt)
    try {
      // ghost pool: the re-entered generate pass fails at pool resolution
      // BEFORE any host-node run — no subprocess risk from the sync resume.
      const ghostPool = dynamicConfig({
        members: [
          {
            id: 'm-ghost',
            memberType: 'agent',
            agentName: 'ghost-agent',
            userId: null,
            displayName: 'ghost',
            roleDesc: '',
          },
        ],
      })
      const { taskId } = await seedDynamicTask(db, {
        dw: { ...initialDwState(), phase: 'awaiting_confirm', generatedDef: GHOST_DEF },
        config: ghostPool,
        status: 'awaiting_review',
        worktreePath: wt,
        ownerUserId: ownerId,
      })
      const { nodeRuns } = tablesOf(db)
      await nodeRunFixture(db, {
        id: ulid(),
        taskId,
        nodeId: DW_ORCHESTRATOR_NODE_ID,
        status: 'awaiting_review',
        rerunCause: DW_GATE_CAUSE,
        retryIndex: 0,
        iteration: 0,
        reviewIteration: 0,
        startedAt: Date.now(),
      })

      const noComment = await req(`/api/workgroup-tasks/${taskId}/dw-confirm`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'reject' }),
      })
      expect(noComment.status).toBe(422)

      const res = await req(`/api/workgroup-tasks/${taskId}/dw-confirm`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'reject', comment: '粒度太粗，按模块拆' }),
      })
      expect(res.status).toBe(200)
      const dw = await readDw(db, taskId)
      expect(dw?.phase).toBe('generating')
      expect(dw?.generateAttempts).toBe(0)
      expect(dw?.rejectRounds).toBe(1)
      expect(dw?.rejectionComment).toBe('粒度太粗，按模块拆')
      expect(dw?.generatedDef).toBeUndefined()
      const holders = (
        await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
      ).filter((r) => r.rerunCause === DW_GATE_CAUSE)
      expect(holders[0]?.status).toBe('done')
      // the sync resume re-entered the generate engine, which failed at pool
      // resolution — the generate-engine failure shape, no orchestrator run.
      const final = await settleTask(taskId)
      expect(final?.status).toBe('failed')
      expect(final?.errorSummary).toContain('agent pool is empty')
    } finally {
      rmSync(wt, { recursive: true, force: true })
    }
  })

  test('generic /resume applies to dynamic tasks (Codex P1: executing recovery); turn-engine workgroups stay 403', async () => {
    const wt = mkdtempSync(join(appHome, 'aw-rfc167-rs-'))
    initializeTaskWorkspace(wt)
    try {
      // an executing dynamic task that failed mid-DAG — before the carve-out
      // the builtin host anchor 403'd every generic recovery endpoint.
      const { taskId } = await seedDynamicTask(db, {
        dw: { ...initialDwState(), phase: 'executing' },
        snapshot: POOL_DEF,
        status: 'failed',
        worktreePath: wt,
        ownerUserId: ownerId,
      })
      const res = await req(`/api/tasks/${taskId}/resume`, { method: 'POST' })
      expect(res.status).toBe(200)
      const final = await settleTask(taskId)
      expect(final?.status).toBe('failed') // re-ran runScope; p1 iso fails fast

      // control: a turn-engine workgroup task keeps the 403 lock.
      const lw = dynamicConfig({ mode: 'leader_worker', leaderMemberId: 'm-planner' })
      const { taskId: lwTask } = await seedDynamicTask(db, {
        dw: initialDwState(), // ignored by turn-engine dispatch
        config: lw,
        status: 'failed',
        worktreePath: wt,
        ownerUserId: ownerId,
      })
      const lwRes = await req(`/api/tasks/${lwTask}/resume`, { method: 'POST' })
      expect(lwRes.status).toBe(403)
    } finally {
      rmSync(wt, { recursive: true, force: true })
    }
  })

  test('reject propagates a failed resume and leaves the gate re-triable (Codex P1: no stranding)', async () => {
    // nonexistent worktree → the resume ownership CAS never runs (410
    // preflight) → the phase reset must NOT have been written.
    const { taskId } = await seedConfirmable({ generatedDef: POOL_DEF })
    const res = await req(`/api/workgroup-tasks/${taskId}/dw-confirm`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'reject', comment: '再拆细一点' }),
    })
    expect(res.status).toBe(410)
    const dw = await readDw(db, taskId)
    expect(dw?.phase).toBe('awaiting_confirm') // untouched — gate still open
    expect(dw?.rejectRounds).toBe(0)
    expect(dw?.generatedDef).toBeDefined()
    const row = (await readTaskFixtures(db, { id: taskId }))[0]
    expect(row?.status).toBe('awaiting_review')
  })

  test('the tenth reject fails the task (dw-reject-exhausted)', async () => {
    const rejectAfter = async (rejectRounds: number) => {
      const { taskId } = await seedConfirmable({ dwOverrides: { rejectRounds } })
      const res = await req(`/api/workgroup-tasks/${taskId}/dw-confirm`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'reject', comment: '还是不行' }),
      })
      return { taskId, res }
    }
    // The ninth one still wants another draft, so it needs the worktree this fixture does not have.
    expect((await rejectAfter(8)).res.status).toBe(410)
    const { taskId, res } = await rejectAfter(9)
    expect(res.status).toBe(200)
    expect(((await res.json()) as { exhausted?: boolean }).exhausted).toBe(true)
    const row = (await readTaskFixtures(db, { id: taskId }))[0]
    expect(row?.status).toBe('failed')
    expect(row?.errorSummary).toBe('dw-reject-exhausted')
    const dw = await readDw(db, taskId)
    expect(dw?.phase).toBe('rejected')
    expect(dw?.rejectRounds).toBe(10)
  })

  test('gate not open (phase=generating) → 409; non-dynamic task → 409', async () => {
    const { taskId } = await seedDynamicTask(db, {
      dw: initialDwState(),
      status: 'running',
      ownerUserId: ownerId,
    })
    const res = await req(`/api/workgroup-tasks/${taskId}/dw-confirm`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'approve' }),
    })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { code: string }).code).toBe('workgroup-dw-gate-not-open')

    // a leader_worker task never opens the dw gate
    const lwConfig = dynamicConfig({ mode: 'leader_worker', leaderMemberId: 'm-planner' })
    const { taskId: lwTask } = await seedDynamicTask(db, {
      dw: { ...initialDwState(), phase: 'awaiting_confirm' },
      config: lwConfig,
      status: 'awaiting_review',
      ownerUserId: ownerId,
    })
    const lwRes = await req(`/api/workgroup-tasks/${lwTask}/dw-confirm`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'approve' }),
    })
    expect(lwRes.status).toBe(409)
  })

  test('GET room exposes the dw slot for dynamic tasks (PR-3 frontend data source)', async () => {
    const { taskId } = await seedConfirmable({ generatedDef: POOL_DEF })
    const res = await req(`/api/workgroup-tasks/${taskId}/room`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { dw: DwState | null }
    expect(body.dw?.phase).toBe('awaiting_confirm')
    expect(WorkflowDefinitionSchema.safeParse(body.dw?.generatedDef).success).toBe(true)

    // turn-engine tasks expose dw: null
    const lw = dynamicConfig({ mode: 'leader_worker', leaderMemberId: 'm-planner' })
    const { taskId: lwTask } = await seedDynamicTask(db, {
      dw: initialDwState(),
      config: { ...lw },
      status: 'running',
      ownerUserId: ownerId,
    })
    const { workgroupTaskState } = tablesOf(db)
    // strip the dw checkpoint the seed helper stamps — lw tasks never carry one
    await db
      .update(workgroupTaskState)
      .set({ dwStateJson: null })
      .where(eq(workgroupTaskState.taskId, lwTask))
    const lwRes = await req(`/api/workgroup-tasks/${lwTask}/room`)
    expect(lwRes.status).toBe(200)
    expect(((await lwRes.json()) as { dw: DwState | null }).dw).toBeNull()
  })

  test('save-as-workflow persists the generated DAG; missing def → 409', async () => {
    const goodDef = {
      $schema_version: 4,
      inputs: [],
      nodes: [{ id: 'p1', kind: 'agent-single', agentName: 'wg-planner', promptTemplate: 'x' }],
      edges: [],
    }
    const { taskId } = await seedConfirmable({ generatedDef: goodDef })
    const res = await req(`/api/workgroup-tasks/${taskId}/dw-save-as-workflow`, {
      method: 'POST',
      body: JSON.stringify({ name: 'saved-dw', description: '一次性另存' }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { id: string; name: string }
    expect(body.name).toBe('saved-dw')
    const wf = (await readWorkflowFixtures(db, { id: body.id }))[0]
    expect(wf).toMatchObject({
      ownerUserId: ownerId,
      visibility: 'private',
      aclRevision: 0,
    })
    const savedDef = JSON.parse(wf?.definition ?? '{}') as { nodes?: Array<{ id: string }> }
    expect(savedDef.nodes?.map((n) => n.id)).toEqual(['p1'])

    // no generated def → 409
    const { taskId: bare } = await seedDynamicTask(db, {
      dw: initialDwState(),
      status: 'running',
      ownerUserId: ownerId,
    })
    const miss = await req(`/api/workgroup-tasks/${bare}/dw-save-as-workflow`, {
      method: 'POST',
      body: JSON.stringify({ name: 'nope' }),
    })
    expect(miss.status).toBe(409)
    expect(((await miss.json()) as { code: string }).code).toBe('dw-no-generated-workflow')
  })
})
