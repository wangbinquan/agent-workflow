import { deleteAgent } from './helpers/resourceCatalogDeletion'
// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-395 II-pre：A5 改接生产 agent 启动臂的两次资源读取；保留并发删除不铸任务的断言。
// LOCKS: RFC-165 §4 — single-agent launch path (design §11.8/.9/.11/.12).
//
//   A1  buildAgentHostSnapshot shape: input→agent edge; allowClarify wires an
//       OPTIONAL clarify channel (sessionMode isolated + clarifyMode optional
//       + the two clarify edges); allowClarify=false omits it entirely; the
//       snapshot parses through WorkflowDefinitionSchema and passes
//       validateWorkflowDef with a live context.
//   A2  negative matrix: missing agent / missing skill / missing plugin all
//       FAIL validation — the plugin case proves the launch path uses the
//       FULL production context (R3-3; the old hand-rolled ctx skipped it).
//   A3  startAgentTask happy path (scratch): task lands with
//       workflowId=__agent_host__ anchor, sourceAgentName stamped,
//       spaceKind 'scratch', frozen snapshot = the synthesized def, and the
//       description riding inputs.description.
//   A4  ACL: unknown agent and invisible (private) agent 404 IDENTICALLY;
//       builtin agent → 403 builtin-readonly; no space source → 422
//       agent-launch-invalid.
//   A5  F17 transactional re-check: an agent deleted between the service
//       gate and the insert fails the launch with agent-not-found and leaves
//       NO task row (scratch dir cleaned).
//   A6  lifecycle guards (F13-r3): agent host tasks pass the builtin guard
//       (resume/retry reachable); workgroup host tasks stay 403; BOTH host
//       kinds get 422 task-host-sync-unsupported on sync-workflow.
//   A7  F13-r4/r5: autoResumeInterruptedTasks skips workgroup tasks; repair
//       list marks revive options unavailable for workgroup tasks and apply
//       refuses them with workgroup-repair-unsupported.
//   A8  agent delete: non-terminal single-agent task → 409
//       agent-tasks-active; id-addressed rename remains safe and terminal-only
//       history permits deletion.
//   A9  F15 permission carve-out: tasks:launch WITHOUT agents:write may
//       launch; agents:write WITHOUT tasks:launch may NOT.

import { TASK_DEFINITION_HOSTS } from '@/modules/task-execution/domain/taskSubject'
import {
  type TaskFixtureSpec,
  agentFixture,
  patchAgentFixture,
  patchTaskFixture,
  readAgentFixtures,
  readTaskFixtures,
  readWorkflowFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { registerProviderHttpApplicationLifetime } from './helpers/providerHttpApplication'
import type { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, test, beforeAll } from 'bun:test'
import { useScopedEnv } from './helpers/scopedEnv'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import { OPTION_DEFINITIONS } from '../src/modules/task-execution/domain/repairOptions'
import {
  StartAgentTaskSchema,
  WorkflowDefinitionSchema,
  taskExecutionKind,
} from '@agent-workflow/shared'
import { buildActor } from './helpers/auth/actor'
import { createPat } from './helpers/auth/patStore'
import { createSession } from './helpers/auth/sessionStore'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import { createAgentLaunchReservation } from '../src/modules/resource-catalog/application/agents/agentLaunchReservation'
import { getAgentById } from '../src/modules/resource-catalog/infrastructure/legacy/agent'

import {
  AGENT_HOST_AGENT_NODE_ID,
  AGENT_HOST_CLARIFY_NODE_ID,
  AGENT_HOST_INPUT_KEY,
  buildAgentHostSnapshot,
} from '../src/modules/task-execution/domain/agentHostWorkflow'
import {
  createTestTaskExecutionLaunchParticipant,
  launchAgentTaskViaParticipant,
  testTaskExecutionResourceAuthority,
} from './helpers/participantLaunch'
import {
  composeAgentResourceIntegrity,
  composeDatabaseAgentResourceInventorySource,
} from '@/modules/resource-catalog/composition/agentResourceIntegrity'
import { composeResourceCatalogFor } from '@/modules/resource-catalog/composition/providerResourceCatalog'
import { createAgentRouteLaunch } from '@/modules/task-execution/application/launch/taskLaunchArms'
import { composeAgentLaunchResourceOperations } from '../src/modules/resource-catalog/composition/agentLaunchResources'
import { autoResumeInterruptedTasks } from '../src/modules/task-execution/application/recovery/autoResume'
import { createUser } from './helpers/userFixture'
import { loadWorkflowValidationContext } from '../src/modules/resource-catalog/infrastructure/legacy/workflow.validator'
import { validateWorkflowDef } from '../src/modules/resource-catalog/domain/workflowValidator'
import { runGit } from '../src/platform/execution/local/gitProcess'
import { remoteUrlFor, startGitHttpRemote } from './helpers/gitHttpRemote'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import { abortAllActiveTasks, isTaskActive } from './helpers/taskDriverRegistry'
import { taskRecoveryOperations } from './helpers/taskRecoveryOperations'
import { createAgent, renameAgent } from './helpers/model/resourceWrites'
import { createRootTaskLaunchPorts } from '@/modules/task-execution/composition/taskRouteLaunch'
import { createFileWorkspaceUploadContentFactory } from '@/modules/source-control/composition'
import { TEST_MEMBER_ADMISSION } from './helpers/memberAdmission'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
import { taskMembershipSubquery } from './helpers/taskMembershipFacts'

const openTestApplication = registerProviderHttpApplicationLifetime()

const ACTIVE_TASK_SETTLE_TIMEOUT_MS = 5_000

async function abortActiveTasksAndWait(reason: string): Promise<void> {
  const taskIds = abortAllActiveTasks(reason)
  const deadline = Date.now() + ACTIVE_TASK_SETTLE_TIMEOUT_MS
  while (taskIds.some((taskId) => isTaskActive(taskId)) && Date.now() < deadline) {
    await Bun.sleep(20)
  }
  const stuck = taskIds.filter((taskId) => isTaskActive(taskId))
  if (stuck.length > 0) throw new Error(`active test tasks failed to settle: ${stuck.join(', ')}`)
}

// RFC-203 T6: reference-disclosure needs a principal — an admin actor keeps
// these service-level tests' original full-visibility expectations.
const T6_ACTOR = buildActor({
  user: { id: 'u-t6-test', username: 'u-t6', displayName: 'T6', role: 'admin', status: 'active' },
  source: 'session',
})

const AGENT_FIELDS = {
  description: '',
  outputs: [] as string[],
  syncOutputsOnIterate: true,
  permission: {},
  skills: [],
  dependsOn: [] as string[],
  mcp: [] as string[],
  plugins: [] as string[],
  frontmatterExtra: {},
  bodyMd: 'do the thing',
}

function daemonActor() {
  return buildActor({
    user: { id: 'u-admin', username: 'admin', displayName: 'A', role: 'admin', status: 'active' },
    source: 'daemon',
  })
}

/**
 * RFC-359 AC-1（plan §5hn 批次二 ⑧）：根启动内核要为非系统 actor 解析 **Git 提交身份**
 * （用户存在、active、有 email、gitName 非空），旧的 `startAgentTask` 不看这些。
 * 这不是夹具将就实现——生产上的用户本来就有这几格，旧入口宽容的是它自己不写 git 身份这件事。
 */
async function seedLaunchUser(db: DbClient): Promise<void> {
  const { users } = tablesOf(db)
  await db
    .insert(users)
    .values({
      id: 'u-admin',
      username: 'admin',
      displayName: 'A',
      email: 'admin@example.test',
      gitName: 'A',
      role: 'admin',
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .onConflictDoNothing()
}

beforeAll(async () => {
  await startGitHttpRemote()
})

describe('RFC-165 §4 — agent host snapshot (A1/A2)', () => {
  let db: DbClient
  beforeEach(() => {
    db = createInMemoryDb()
  })

  test('A1 shape: clarify ON → optional channel wired; OFF → absent; both validate', async () => {
    const solo = await createAgent(db, { ...AGENT_FIELDS, name: 'solo' })

    const on = buildAgentHostSnapshot({ id: solo.id, name: 'solo' }, true)
    const onDef = WorkflowDefinitionSchema.parse(on)
    expect(onDef.nodes.map((n) => n.id).sort()).toEqual(
      ['__agent_clarify__', '__agent_input__', '__agent_main__'].sort(),
    )
    const clarify = onDef.nodes.find((n) => n.id === AGENT_HOST_CLARIFY_NODE_ID) as Record<
      string,
      unknown
    >
    expect(clarify.sessionMode).toBe('isolated')
    expect(clarify.clarifyMode).toBe('optional')
    const agentNode = onDef.nodes.find((n) => n.id === AGENT_HOST_AGENT_NODE_ID) as Record<
      string,
      unknown
    >
    expect(agentNode.promptTemplate).toBe(`{{${AGENT_HOST_INPUT_KEY}}}`)
    // input→agent edge + the two clarify edges.
    expect(onDef.edges.length).toBe(3)
    const ctx = await loadWorkflowValidationContext(db)
    expect(validateWorkflowDef(onDef, ctx).ok).toBe(true)

    const off = buildAgentHostSnapshot({ id: solo.id, name: 'solo' }, false)
    const offDef = WorkflowDefinitionSchema.parse(off)
    expect(offDef.nodes.map((n) => n.id).sort()).toEqual(
      ['__agent_input__', '__agent_main__'].sort(),
    )
    expect(offDef.edges.length).toBe(1)
    expect(validateWorkflowDef(offDef, ctx).ok).toBe(true)
  })

  test('A2 negative matrix: missing agent / skill / plugin all fail validation', async () => {
    const ctxNoAgent = await loadWorkflowValidationContext(db)
    const ghost = WorkflowDefinitionSchema.parse(
      buildAgentHostSnapshot({ id: 'no-such-agent-id', name: 'no-such-agent' }, true),
    )
    expect(validateWorkflowDef(ghost, ctxNoAgent).ok).toBe(false)

    // RFC-223 (PR-1): a bare skill NAME with no managed row is a repo-local
    // `project` ref (RFC-178, self-discovered → not validated). To exercise
    // skill-not-found we need a MANAGED ref to a non-existent skill id;
    // createAgent would demote an unknown token to project, so insert the row
    // directly (mirrors the deleted-plugin case below).
    const skillyId = ulid()
    await agentFixture(db, {
      id: skillyId,
      name: 'skilly',
      description: '',
      outputs: '[]',
      permission: '{}',
      skills: JSON.stringify([{ kind: 'managed', skillId: 'no-such-skill-id' }]),
      dependsOn: '[]',
      mcp: '[]',
      plugins: '[]',
      frontmatterExtra: '{}',
      bodyMd: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    const skillDef = WorkflowDefinitionSchema.parse(
      buildAgentHostSnapshot({ id: skillyId, name: 'skilly' }, true),
    )
    expect(validateWorkflowDef(skillDef, await loadWorkflowValidationContext(db)).ok).toBe(false)

    // createAgent validates plugin refs at SAVE time — simulate the historical
    // case (plugin deleted after the agent was saved) via a direct row insert.
    const pluggyId = ulid()
    await agentFixture(db, {
      id: pluggyId,
      name: 'pluggy',
      description: '',
      outputs: '[]',
      permission: '{}',
      skills: '[]',
      dependsOn: '[]',
      mcp: '[]',
      plugins: '["no-such-plugin"]',
      frontmatterExtra: '{}',
      bodyMd: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    const plugDef = WorkflowDefinitionSchema.parse(
      buildAgentHostSnapshot({ id: pluggyId, name: 'pluggy' }, true),
    )
    // The load-bearing R3-3 case: with a partial {agents,skills} ctx this
    // passed silently; the full production ctx must reject it.
    expect(validateWorkflowDef(plugDef, await loadWorkflowValidationContext(db)).ok).toBe(false)
  })
})

describe('RFC-165 §4 — startAgentTask (A3/A4/A5/A8)', () => {
  let db: DbClient
  let appHome: string
  beforeEach(async () => {
    db = createInMemoryDb()
    await seedTestDefaultOpencodeRuntime(db)
    await seedLaunchUser(db)
    appHome = mkdtempSync(join(tmpdir(), 'aw-rfc165-agent-'))
  })
  afterEach(async () => {
    try {
      await abortActiveTasksAndWait('test-cleanup')
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  })

  const BODY = () =>
    StartAgentTaskSchema.parse({
      name: 'solo run',
      description: 'fix the flaky test',
      scratch: true,
    })

  test('A3 happy path (scratch): anchor row + sourceAgentName + frozen synthesized snapshot', async () => {
    const solo = await createAgent(db, { ...AGENT_FIELDS, name: 'solo' })
    const task = await launchAgentTaskViaParticipant(
      createTestTaskExecutionLaunchParticipant({
        db,
        appHome,
        schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
        completionMode: 'background',
      }),
      db,
      daemonActor(),
      solo.id,
      BODY(),
    )

    expect(task.status).toBe('pending')
    expect(task.workflowId).toBe(TASK_DEFINITION_HOSTS.agent.id)
    expect(task.sourceAgentName).toBe('solo')
    expect(task.spaceKind).toBe('scratch')
    expect(taskExecutionKind(task)).toBe('agent')
    expect(task.inputs[AGENT_HOST_INPUT_KEY]).toBe('fix the flaky test')
    const snapshot = task.workflowSnapshot as {
      nodes: Array<{ id: string; agentName?: string; position?: { x: number; y: number } }>
    }
    expect(snapshot.nodes.some((n) => n.id === AGENT_HOST_AGENT_NODE_ID)).toBe(true)
    // Platform-owned host snapshots freeze the shared canonical layout at the
    // task boundary; legacy rows use the same policy in the read projection.
    expect(snapshot.nodes.every((node) => node.position !== undefined)).toBe(true)
    // RFC-395 II-a A2: the synthesized definition does not seed a catalog row.
    expect(await readWorkflowFixtures(db, { id: TASK_DEFINITION_HOSTS.agent.id })).toEqual([])
  })

  test('RFC-223 PR-7: service input is canonical id; an existing name is not resolved', async () => {
    await createAgent(db, { ...AGENT_FIELDS, name: 'solo' })
    await expect(
      launchAgentTaskViaParticipant(
        createTestTaskExecutionLaunchParticipant({
          db,
          appHome,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          completionMode: 'background',
        }),
        db,
        daemonActor(),
        'solo',
        BODY(),
      ),
    ).rejects.toMatchObject({ code: 'agent-not-found' })
    expect((await readTaskFixtures(db)).length).toBe(0)
  })

  test('A4 unknown and invisible agents 404 identically; builtin 403; no source 422', async () => {
    const owner = await createUser(db, {
      username: 'owner',
      displayName: 'O',
      role: 'user',
      password: 'longEnoughPassword',
    })
    const stranger = await createUser(db, {
      username: 'stranger',
      displayName: 'S',
      role: 'user',
      password: 'longEnoughPassword',
    })
    const privateAgent = await createAgent(
      db,
      { ...AGENT_FIELDS, name: 'private-agent' },
      { ownerUserId: owner.id },
    )
    await patchAgentFixture(db, { name: 'private-agent' }, { visibility: 'private' })
    const strangerActor = buildActor({
      user: {
        id: stranger.id,
        username: 'stranger',
        displayName: 'S',
        role: 'user',
        status: 'active',
      },
      source: 'session',
    })

    await expect(
      launchAgentTaskViaParticipant(
        createTestTaskExecutionLaunchParticipant({
          db,
          appHome,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          completionMode: 'background',
        }),
        db,
        strangerActor,
        'no-such-id',
        BODY(),
      ),
    ).rejects.toMatchObject({ code: 'agent-not-found' })
    await expect(
      launchAgentTaskViaParticipant(
        createTestTaskExecutionLaunchParticipant({
          db,
          appHome,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          completionMode: 'background',
        }),
        db,
        strangerActor,
        privateAgent.id,
        BODY(),
      ),
    ).rejects.toMatchObject({ code: 'agent-not-found' })

    const builtinId = ulid()
    await agentFixture(db, {
      id: builtinId,
      name: 'sys-agent',
      description: '',
      outputs: '[]',
      permission: '{}',
      skills: '[]',
      dependsOn: '[]',
      mcp: '[]',
      plugins: '[]',
      frontmatterExtra: '{}',
      bodyMd: '',
      builtin: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    await expect(
      launchAgentTaskViaParticipant(
        createTestTaskExecutionLaunchParticipant({
          db,
          appHome,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          completionMode: 'background',
        }),
        db,
        daemonActor(),
        builtinId,
        BODY(),
      ),
    ).rejects.toMatchObject({ code: 'builtin-readonly' })

    const solo = await createAgent(db, { ...AGENT_FIELDS, name: 'solo' })
    await expect(
      launchAgentTaskViaParticipant(
        createTestTaskExecutionLaunchParticipant({
          db,
          appHome,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          completionMode: 'background',
        }),
        db,
        daemonActor(),
        solo.id,
        StartAgentTaskSchema.parse({ name: 't', description: 'd' }),
      ),
    ).rejects.toMatchObject({ code: 'agent-launch-invalid' })
  })

  test('A5 F17: agent deleted between production reads fails atomically before preparation', async () => {
    const solo = await createAgent(db, { ...AGENT_FIELDS, name: 'solo' })
    const resources = composeAgentLaunchResourceOperations({ db })
    // RFC-706: the application's reservation; the failed launch must leave it released.
    const agentLaunches = createAgentLaunchReservation()
    let reads = 0,
      preparations = 0,
      drives = 0
    const launch = createAgentRouteLaunch({
      ...createRootTaskLaunchPorts({
        memberTaskIds: taskMembershipSubquery,
        memberAdmission: TEST_MEMBER_ADMISSION,
        workspaceUploads: createFileWorkspaceUploadContentFactory(),
        inputFiles: null,
        db,
        configPath: join(appHome, 'config.json'),
      }),
      agent: {
        resources: {
          ...resources,
          async loadVisibleAgent(actor, id) {
            const row = await resources.loadVisibleAgent(actor, id)
            reads++
            const { agents } = tablesOf(db)
            if (reads === 1) await db.delete(agents).where(eq(agents.id, solo.id))
            return row
          },
        },
        integrity: composeAgentResourceIntegrity(
          composeDatabaseAgentResourceInventorySource({
            db,
            authorization: composeResourceCatalogFor({
              aclContributions: composeResourceAclContributions(),
              accounts: createAccountDirectoryReads,
              db,
            }).authorization,
          }),
        ).launch,
        agentLaunches,
      },
      gitCommitIdentity: {
        async execute() {
          throw new Error('deleted agent must not reach Git identity')
        },
      },
      workspace: {
        async prepare() {
          preparations++
          throw new Error('deleted agent must not prepare')
        },
      },
      coordinator: {
        async submit() {
          drives++
          throw new Error('deleted agent must not drive')
        },
      },
    })
    const actor = daemonActor()
    await expect(
      launch({
        actor,
        command: { agentId: solo.id, payload: BODY() },
        resources: testTaskExecutionResourceAuthority(db, actor),
        invoker: { type: 'user', launchKind: 'direct-json' },
      }),
    ).rejects.toMatchObject({ code: 'agent-id-mismatch', category: 'conflict' })
    expect(reads).toBe(2)
    expect(preparations).toBe(0)
    expect(drives).toBe(0)
    expect(await readTaskFixtures(db)).toHaveLength(0)
    expect(agentLaunches.isLaunching(solo.id)).toBe(false)
  })

  test('A8 delete: live task 409s; display rename is id-stable; terminal delete proceeds', async () => {
    const solo = await createAgent(db, { ...AGENT_FIELDS, name: 'solo' })

    const liveId = ulid()
    await taskFixture(db, {
      id: liveId,
      name: 'live',
      workflowId: TASK_DEFINITION_HOSTS.agent.id,
      workflowSnapshot: '{}',
      repoPath: '/tmp/x',
      worktreePath: '/tmp/x',
      baseBranch: 'main',
      branch: `agent-workflow/${liveId}`,
      status: 'running',
      inputs: '{}',
      startedAt: Date.now(),
      sourceAgentName: 'solo',
      // RFC-223: the delete guard now matches by the CANONICAL
      // source_agent_id (a real launch always stamps it), not by name.
      sourceAgentId: solo.id,
    })
    await expect(deleteAgent(db, solo.id, T6_ACTOR)).rejects.toMatchObject({
      code: 'agent-tasks-active',
    })
    const renamed = await renameAgent(db, solo.id, { newName: 'solo2' })
    expect(renamed).toMatchObject({ id: solo.id, name: 'solo2' })
    // The active-task guard follows the immutable id, not the old display name.
    await expect(deleteAgent(db, solo.id, T6_ACTOR)).rejects.toMatchObject({
      code: 'agent-tasks-active',
    })

    await patchTaskFixture(db, { id: liveId }, { status: 'done', finishedAt: Date.now() })
    // Terminal-only history no longer blocks deletion.
    await deleteAgent(db, solo.id, T6_ACTOR)
    expect((await readAgentFixtures(db)).length).toBe(0)
  })
})

describe('RFC-165 — HTTP surface: launch + lifecycle guards (A6/A9)', () => {
  const scopedEnv = useScopedEnv()
  let db: DbClient
  let app: Hono
  let appHome: string
  let adminToken: string
  let soloId: string

  beforeEach(async () => {
    db = createInMemoryDb()
    await seedTestDefaultOpencodeRuntime(db)
    appHome = mkdtempSync(join(tmpdir(), 'aw-rfc165-agent-http-'))
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
    app = (
      await openTestApplication(
        { provider: 'sqlite', db },
        {
          secretBox: createSecretBoxFromKey(Buffer.alloc(32, 7)),
          token: 'a'.repeat(64),
          configPath: join(appHome, 'config.json'),
          opencodeVersion: '1.14.25',
          dbVersion: 1,
        },
      )
    ).app
    const admin = await createUser(db, {
      username: 'alice',
      email: 'alice@example.test',
      displayName: 'alice',
      role: 'admin',
      password: 'longEnoughPassword',
    })
    adminToken = (await createSession({ db, userId: admin.id })).token
    soloId = (await createAgent(db, { ...AGENT_FIELDS, name: 'solo' })).id
    // The A9 permission matrix intentionally launches the same fixture from
    // Bob's scoped PAT. Keep that cross-actor visibility explicit now that
    // RFC-231 changes canonical creates to private.
    await patchAgentFixture(db, { id: soloId }, { visibility: 'public' })
  })
  afterEach(async () => {
    try {
      await abortActiveTasksAndWait('test-cleanup')
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  })

  async function req(path: string, token: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${token}`)
    if (init.body) headers.set('content-type', 'application/json')
    return app.request(path, { ...init, headers })
  }

  async function seedRepoUrl(): Promise<string> {
    const repo = join(appHome, 'src-repo')
    await runGit(appHome, ['init', '-q', '-b', 'main', 'src-repo'])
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

  test('A6 lifecycle guards: agent host passes builtin lock; workgroup host stays 403; both sync 422', async () => {
    const mk = async (over: Partial<TaskFixtureSpec> & { workflowId: string }) => {
      const id = ulid()
      await taskFixture(db, {
        id,
        name: 'fixture',
        workflowSnapshot: '{"$schema_version":1,"inputs":[],"nodes":[],"edges":[]}',
        repoPath: appHome,
        worktreePath: appHome,
        baseBranch: 'main',
        branch: `agent-workflow/${id}`,
        status: 'failed',
        inputs: '{}',
        startedAt: Date.now(),
        finishedAt: Date.now(),
        ...over,
      })
      return id
    }
    const agentTask = await mk({
      workflowId: TASK_DEFINITION_HOSTS.agent.id,
      sourceAgentName: 'solo',
    })
    const wgTask = await mk({ workflowId: TASK_DEFINITION_HOSTS.workgroup.id, workgroupId: 'wg1' })

    // Agent host: the builtin guard lets resume through (it fails later for
    // OTHER reasons — anything but builtin-readonly proves the carve-out).
    const agentResume = await req(`/api/tasks/${agentTask}/resume`, adminToken, {
      method: 'POST',
    })
    const agentBody = (await agentResume.json()) as { code?: string }
    expect(agentBody.code).not.toBe('builtin-readonly')

    // Workgroup host: locked (403 builtin-readonly via the host row).
    const wgResume = await req(`/api/tasks/${wgTask}/resume`, adminToken, { method: 'POST' })
    expect(wgResume.status).toBe(403)
    expect(((await wgResume.json()) as { code: string }).code).toBe('builtin-readonly')
    const wgRetry = await req(`/api/tasks/${wgTask}/nodes/whatever/retry`, adminToken, {
      method: 'POST',
    })
    expect(wgRetry.status).toBe(403)

    // Host sync is uniformly 422 for BOTH host kinds.
    for (const id of [agentTask, wgTask]) {
      const sync = await req(`/api/tasks/${id}/sync-workflow`, adminToken, {
        method: 'POST',
        body: JSON.stringify({ expectedVersion: 1 }),
      })
      expect(sync.status).toBe(422)
      expect(((await sync.json()) as { code: string }).code).toBe('task-host-sync-unsupported')
    }
  })

  test('A10 raw-key gate: {scratch, repoPath} agent launch → 422 start-task-path-retired', async () => {
    // Implementation-gate P2: without the gate the retired key silently
    // strips and the body degrades to a scratch launch (F1 shape).
    const res = await req(`/api/agents/${soloId}/tasks`, adminToken, {
      method: 'POST',
      body: JSON.stringify({
        name: 't',
        description: 'd',
        scratch: true,
        repoPath: '/tmp/x',
      }),
    })
    expect(res.status).toBe(422)
    expect(((await res.json()) as { code: string }).code).toBe('start-task-path-retired')

    const { createWorkgroup } = await import('./helpers/model/resourceWrites')
    const a1 = await createAgent(db, { ...AGENT_FIELDS, name: 'a1' })
    const squad = await createWorkgroup(db, {
      name: 'squad',
      description: '',
      instructions: '',
      mode: 'leader_worker',
      leaderDisplayName: 'lead',
      switches: { shareOutputs: true, directMessages: false, blackboard: false },
      maxRounds: 5,
      completionGate: false,
      members: [{ memberType: 'agent', agentId: a1.id, displayName: 'lead', roleDesc: '' }],
    })
    const wg = await req(`/api/workgroups/${squad.id}/tasks`, adminToken, {
      method: 'POST',
      body: JSON.stringify({ name: 't', goal: 'g', scratch: true, repoPath: '/tmp/x' }),
    })
    expect(wg.status).toBe(422)
    expect(((await wg.json()) as { code: string }).code).toBe('start-task-path-retired')
  })

  test('A9 F15 carve-out: tasks:launch suffices; agents:write alone does not', async () => {
    const bob = await createUser(db, {
      username: 'bob',
      email: 'bob@example.test',
      displayName: 'bob',
      role: 'user',
      password: 'longEnoughPassword',
    })
    const repoUrl = remoteUrlFor(await seedRepoUrl())
    const launchBody = JSON.stringify({
      name: 'via pat',
      description: 'do it',
      repoUrl,
      ref: 'main',
    })

    const { token: launchPat } = await createPat({
      db,
      userId: bob.id,
      name: 'launch-only',
      scopes: ['agents:read', 'tasks:execute'],
      purpose: 'general',
    })
    const ok = await req(`/api/agents/${soloId}/tasks`, launchPat, {
      method: 'POST',
      body: launchBody,
    })
    expect(ok.status, await ok.clone().text()).toBe(201)
    const created = (await ok.json()) as {
      id: string
      sourceAgentName: string | null
      workflowId: string
    }
    expect(created.sourceAgentName).toBe('solo')
    expect(created.workflowId).toBe(TASK_DEFINITION_HOSTS.agent.id)
    // RFC-663: the agent route creates the command's operation context; the launch kernel stamps the created event
    // with it (a direct context: the request is its own correlation, and the cause).
    const { committedEvents } = tablesOf(db)
    const [createdEvent] = await db
      .select({
        correlationRef: committedEvents.correlationRef,
        causationRef: committedEvents.causationRef,
      })
      .from(committedEvents)
      .where(
        and(
          eq(committedEvents.aggregateId, created.id),
          eq(committedEvents.eventType, 'task.created.v1'),
        ),
      )
      .limit(1)
    expect(createdEvent?.causationRef).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(createdEvent?.correlationRef).toBe(createdEvent!.causationRef)
    const retiredNameRoute = await req('/api/agents/solo/tasks', launchPat, {
      method: 'POST',
      body: launchBody,
    })
    expect(retiredNameRoute.status).toBe(404)

    const { token: writePat } = await createPat({
      db,
      userId: bob.id,
      name: 'write-only',
      scopes: ['agents:read', 'agents:update'],
      purpose: 'general',
    })
    const refused = await req(`/api/agents/${soloId}/tasks`, writePat, {
      method: 'POST',
      body: launchBody,
    })
    expect(refused.status).toBe(403)
  })
})

describe('RFC-165 — workgroup exclusions (A7)', () => {
  let db: DbClient
  beforeEach(() => {
    db = createInMemoryDb()
  })

  test('A7a boot auto-resume NOW resumes workgroup tasks too (RFC-186 PR-2 lifted the limitation)', async () => {
    const wf = ulid()
    await workflowFixture(db, {
      id: wf,
      name: 'wf',
      definition: '{}',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    const mk = async (over: Record<string, unknown>) => {
      const id = ulid()
      await taskFixture(db, {
        id,
        name: 'fixture',
        workflowId: wf,
        workflowSnapshot: '{}',
        repoPath: '/tmp/x',
        worktreePath: '/tmp/x',
        baseBranch: 'main',
        branch: `agent-workflow/${id}`,
        status: 'interrupted',
        errorSummary: 'daemon-restart',
        inputs: '{}',
        startedAt: Date.now(),
        ...(over as object),
      })
      return id
    }
    const plain = await mk({})
    const wg = await mk({ workgroupId: 'wg1' })

    const resumedIds: string[] = []
    const result = await autoResumeInterruptedTasks({
      operations: taskRecoveryOperations(db),
      breaker: { maxAttempts: 3, windowMs: 60_000 },
      resume: async (id: string) => {
        resumedIds.push(id)
      },
    } as never)
    // RFC-186 PR-2 (audit §5 F1): turn-engine workgroups are no longer excluded
    // from boot auto-resume — the permanent-death limitation is lifted.
    expect(resumedIds).toContain(plain)
    expect(resumedIds).toContain(wg)
    expect(result.resumed).toContain(plain)
    expect(result.resumed).toContain(wg)
  })

  test('A7c EXHAUSTIVE: every execution-reviving repair option carries revivesExecution', () => {
    // Implementation-gate P2 (round 2): the workgroup refusal is only as good
    // as the classification — an unstamped revive option (T2.resurrect was
    // the caught case) walks straight into generic resumeTask. Judge each
    // def by its SOURCE: resumeAfterApply, node-run minting, or a resurrect
    // id all mean "revives execution" and MUST be stamped.
    // RFC-359 第 8 刀：修复只剩一份实现，判据随它换形状——「会复活执行」的证据从
    // 逐个 `RepairOptionDef` 里的 `resumeAfterApply` / `mintNodeRun` 变成 preflight
    // 交出的动作描述符（`resume: true` 或 `kind: 'node-and-task-resume'`），
    // 以及 id 里那个 `resurrect`。判据本身一字未改：**凡是会复活的，必须盖章**，
    // 否则工作组拒绝那道门漏掉它，它就直接走进通用 resumeTask。
    const engineSource = readFileSync(
      join(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'application',
        'taskRepair.ts',
      ),
      'utf8',
    )
    const preflightStart = engineSource.indexOf('async function preflight(')
    // 收在 switch 的收尾花括号处——不收的话最后一个 case 会把函数之后的整份源码吞进去，
    // 于是一个 `resume: false` 的取消选项被后文里别处的 `resume: true` 误判成会复活。
    const preflight = engineSource.slice(
      preflightStart,
      engineSource.indexOf('\n  }\n}', preflightStart),
    )
    const caseHeads = [...preflight.matchAll(/case '([A-Z]+-?\d*\.[a-z-]+)':/g)]
    expect(caseHeads.length, '抽不到 preflight 的选项分支 ⇒ 判据失效').toBeGreaterThan(20)
    for (let i = 0; i < caseHeads.length; i++) {
      const id = caseHeads[i]![1]!
      const start = caseHeads[i]!.index!
      const end = i + 1 < caseHeads.length ? caseHeads[i + 1]!.index! : preflight.length
      const block = preflight.slice(start, end)
      const revives =
        block.includes('resume: true') ||
        block.includes("kind: 'node-and-task-resume'") ||
        id.includes('resurrect')
      if (!revives) continue
      const definition = (OPTION_DEFINITIONS as Record<string, { revivesExecution?: boolean }>)[id]
      expect(definition?.revivesExecution, `${id} 会复活执行，必须盖 revivesExecution`).toBe(true)
    }
  })

  test('A7b repair list marks revive options unavailable + apply refuses (workgroup task)', async () => {
    // RFC-359 第 8 刀：修复只剩一份实现，测试统一经 `tests/helpers/repairEngine.ts` 装配。
    const { createRepairEngine } = await import('./helpers/repairEngine')
    const { lifecycleAlerts } = tablesOf(db)
    const engine = createRepairEngine(db, { appHome: '/tmp' })
    const wf = ulid()
    await workflowFixture(db, {
      id: wf,
      name: 'wf',
      definition: '{}',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    const taskId = ulid()
    await taskFixture(db, {
      id: taskId,
      name: 'wg-task',
      workflowId: wf,
      workflowSnapshot: '{"$schema_version":1,"inputs":[],"nodes":[],"edges":[]}',
      repoPath: '/tmp/x',
      worktreePath: '/tmp/x',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'pending',
      inputs: '{}',
      startedAt: Date.now(),
      workgroupId: 'wg1',
    })
    const alertId = ulid()
    await insertOne(db, lifecycleAlerts, {
      id: alertId,
      taskId,
      rule: 'S4',
      severity: 'warn',
      detail: '{}',
      detectedAt: Date.now(),
    } as never)

    const listed = await engine.listRepairOptionsForAlert({
      taskId,
      alertId,
      actorUserId: null,
    })
    const kick = listed.options.find((o) => o.id === 'S4.kick-task')
    expect(kick).toBeDefined()
    expect(kick!.available).toBe(false)
    expect(kick!.unavailableReasonKey).toBe('diagnose.repair.common.workgroupUnsupported')

    await expect(
      engine.applyRepairOption({
        taskId,
        alertId,
        optionId: 'S4.kick-task',
        actorUserId: null,
      }),
    ).rejects.toMatchObject({ code: 'workgroup-repair-unsupported' })
  })
})

// LOCKS: RFC-175 §2e — the agent-identity closure for "relaunch". A post-migration
// agent task stamps `sourceAgentId`; a relaunch carries `expectedAgentId` as an
// immediate-submit OCC guard; and an in-process reference-counted reservation
// blocks deleteAgent/renameAgent for the whole launch so a delete+recreate-
// same-name replacement can't run a different agent than the task recorded.
describe('RFC-175 §2e — agent relaunch identity guard + launch reservation', () => {
  let db: DbClient
  let appHome: string
  beforeEach(async () => {
    db = createInMemoryDb()
    await seedTestDefaultOpencodeRuntime(db)
    await seedLaunchUser(db)
    appHome = mkdtempSync(join(tmpdir(), 'aw-rfc175-agent-'))
  })
  afterEach(async () => {
    try {
      await abortActiveTasksAndWait('test-cleanup')
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  })

  const BODY = (extra: Record<string, unknown> = {}) =>
    StartAgentTaskSchema.parse({ name: 'solo run', description: 'do it', scratch: true, ...extra })

  test('sourceAgentId persisted; expectedAgentId match launches, stale id → 409', async () => {
    const solo = await createAgent(db, { ...AGENT_FIELDS, name: 'solo' })
    const agentId = solo.id

    // Baseline launch stamps the stable id onto the task.
    const t1 = await launchAgentTaskViaParticipant(
      createTestTaskExecutionLaunchParticipant({
        db,
        appHome,
        schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
        completionMode: 'background',
      }),
      db,
      daemonActor(),
      agentId,
      BODY(),
    )
    expect(t1.sourceAgentId).toBe(agentId)

    // Relaunch carrying the CORRECT expected id succeeds.
    const t2 = await launchAgentTaskViaParticipant(
      createTestTaskExecutionLaunchParticipant({
        db,
        appHome,
        schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
        completionMode: 'background',
      }),
      db,
      daemonActor(),
      agentId,
      BODY({ expectedAgentId: agentId }),
    )
    expect(t2.sourceAgentId).toBe(agentId)

    // Relaunch carrying a STALE id (the delete+recreate-same-name ABA the guard
    // exists to close) → 409, and no ghost task row is minted.
    await expect(
      launchAgentTaskViaParticipant(
        createTestTaskExecutionLaunchParticipant({
          db,
          appHome,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          completionMode: 'background',
        }),
        db,
        daemonActor(),
        agentId,
        BODY({ expectedAgentId: 'stale-other-id' }),
      ),
    ).rejects.toMatchObject({ code: 'agent-id-mismatch' })
    expect((await readTaskFixtures(db)).length).toBe(2)
  })

  test('reservation blocks delete until all holders release; display rename remains safe', async () => {
    const agentId = (await createAgent(db, { ...AGENT_FIELDS, name: 'solo' })).id
    // RFC-706: the application's reservation — the launches hold it and its delete check reads it.
    const agentLaunches = createAgentLaunchReservation()

    expect(agentLaunches.isLaunching(agentId)).toBe(false)
    // Two concurrent same-agent launches hold the shared id.
    agentLaunches.acquire(agentId)
    agentLaunches.acquire(agentId)
    expect(agentLaunches.isLaunching(agentId)).toBe(true)

    // Delete refuses while a launch is in flight. Rename is display-only now:
    // it keeps the exact id targeted by both launch holders.
    await expect(
      deleteAgent(db, agentId, T6_ACTOR, undefined, agentLaunches),
    ).rejects.toMatchObject({
      code: 'agent-launching',
    })
    expect(await renameAgent(db, agentId, { newName: 'solo2' })).toMatchObject({
      id: agentId,
      name: 'solo2',
    })

    // R11-F1: the FIRST holder releasing must NOT free the shared key while the
    // OTHER launch is still materializing — delete stays blocked.
    agentLaunches.release(agentId)
    expect(agentLaunches.isLaunching(agentId)).toBe(true)
    await expect(
      deleteAgent(db, agentId, T6_ACTOR, undefined, agentLaunches),
    ).rejects.toMatchObject({
      code: 'agent-launching',
    })

    // Only after the LAST holder releases does delete proceed.
    agentLaunches.release(agentId)
    expect(agentLaunches.isLaunching(agentId)).toBe(false)
    await deleteAgent(db, agentId, T6_ACTOR, undefined, agentLaunches)
    expect(await getAgentById(db, agentId)).toBeNull()
  })
})
