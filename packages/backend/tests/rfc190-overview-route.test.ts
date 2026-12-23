import { createForeignResourceGrantRows } from '@/modules/resource-catalog/composition/foreignResourceGrantRows'
import { createScheduledTasksRealtimeTopic } from '@/modules/integration/composition/scheduledTasks'
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { createDigitalEmployeeIntegrationTriggerParticipantIn } from '@/modules/digital-employee/composition'
// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-190 — GET /api/overview (homepage capability portal aggregate).
//
// Why this file exists (design.md §4.1): it locks
//   1. the ORACLE — per actor, every overview count equals the row count the
//      same actor gets from the corresponding LIST endpoint, so the aggregate
//      can never drift from what the list pages show (D1);
//   2. the tasks permission truth table (design gate P1-2): tasks:read:all →
//      unscoped, tasks:read:own → owner∨collaborator, neither → null;
//   3. per-key null gating for every coarse-gated resource (D2 / design gate P1-3);
//   4. the fixed-clock 7-day window boundary (D10 / design gate P2-1);
//   5. the response contract (OverviewResponseSchema + generatedAt).

import { readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, expect, test } from 'bun:test'
import type { Hono } from 'hono'
import {
  OverviewResponseSchema,
  type OverviewResponse,
  type Permission,
} from '@agent-workflow/shared'
import { buildActor, type Actor } from './helpers/auth/actor'
import { createSession } from './helpers/auth/sessionStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import {
  describeEachProviderHttpApplication,
  type ProviderHttpApplicationScope,
} from './helpers/providerHttpApplicationScope'
import { composeRepositoryWorkspaceOperations } from '../src/modules/source-control/composition'
import { composeRepositoryWorkspaceStore as composeSqliteRepositoryWorkspaceStore } from '../src/modules/source-control/infrastructure/repositoryWorkspaceStore'
import { composeIntegrationTriggerSnapshots } from '../src/modules/resource-catalog/composition/integrationTrigger'
import { composeResourceCatalogOverviewQuery } from '../src/modules/resource-catalog/composition/resourceCatalogOverview'
import { composeScheduledTaskRuntimeFor } from '../src/modules/integration/composition/scheduledTasks'
import { composeSystemOverviewQuery } from '../src/modules/system-operations/application/overview'
import { createTaskOverviewQuery } from '../src/modules/task-execution/composition/taskOverview'
import { assertNotBuiltin } from '../src/modules/resource-catalog/domain/systemResources'
import { createUser } from './helpers/userFixture'
import { memoryCatalogOf } from './helpers/memoryCatalog'
import { resourceScopeAuthority } from './helpers/resourceScopeAuthority'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
import { taskMembershipSubquery } from './helpers/taskMembershipFacts'

const DAEMON_TOKEN = 'a'.repeat(64)

/** 概览是纯读；调度任务 runtime 的写能力在这条路径上永远不会被触到。 */
function unusedCapability(): never {
  throw new Error('overview-query-invoked-unused-write-capability')
}

/**
 * RFC-359 W57：oracle 现在打的是**两个 provider 共用的那一份**装配
 * （`composeSystemOverviewQuery`）。此前它直接调 SQLite 专属的 `buildOverview`——
 * 那份实现已删（逐个聚合键与本装配语义等价，对账见 RFC-359 plan §5i）。
 * 这一条 oracle 的价值正在于此：它逐 actor 断言「概览计数 === 同一 actor 在对应列表端点
 * 拿到的行数」，是这次两份收一份的安全网。
 */
function buildOverview(db: PersistenceDb, actor: Actor, now?: () => number) {
  const scheduledTaskRuntime = composeScheduledTaskRuntimeFor({
    realtime: createScheduledTasksRealtimeTopic(),
    accounts: createAccountDirectoryReads,
    grantRows: createForeignResourceGrantRows,
    db,
    resourceSnapshots: composeIntegrationTriggerSnapshots(
      { assertNotBuiltin },
      createDigitalEmployeeIntegrationTriggerParticipantIn,
    ),
    validation: {
      assertWorkflowLaunchable: unusedCapability,
      assertAgentIntegrity: unusedCapability,
    },
    resourceAclChanged: unusedCapability,
  })
  const query = composeSystemOverviewQuery({
    resourceCatalog: composeResourceCatalogOverviewQuery(db),
    repositories: composeRepositoryWorkspaceOperations(
      composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
      undefined,
    ).overviewQueries,
    integration: scheduledTaskRuntime.overview,
    memories: memoryCatalogOf(db),
    tasks: createTaskOverviewQuery(db, taskMembershipSubquery),
    ...(now === undefined ? {} : { now }),
  })
  return query.execute(resourceScopeAuthority(actor))
}

interface Harness {
  db: PersistenceDb
  app: Hono
  alice: { id: string; token: string } // creator / task owner
  bob: { id: string; token: string } // grantee / second owner
  carol: { id: string; token: string } // stranger
  admin: { id: string; token: string }
}

async function buildHarness(scope: ProviderHttpApplicationScope): Promise<Harness> {
  const db = scope.harness.db
  await seedTestDefaultOpencodeRuntime(db)
  const app = (await scope.open()).app
  async function mkUser(username: string, role: 'admin' | 'user') {
    const u = await createUser(db, {
      username,
      displayName: username,
      role,
      password: 'longEnoughPassword',
    })
    const { token } = await createSession({ db, userId: u.id })
    return { id: u.id, token }
  }
  return {
    db,
    app,
    alice: await mkUser('alice', 'user'),
    bob: await mkUser('bob', 'user'),
    carol: await mkUser('carol', 'user'),
    admin: await mkUser('root', 'admin'),
  }
}

async function req(
  app: Hono,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  return app.request(path, { ...init, headers })
}

function agentBody(name: string) {
  return {
    name,
    description: '',
    outputs: ['result'],
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd: 'noop',
  }
}

async function getOverview(h: Harness, token: string): Promise<OverviewResponse> {
  const res = await req(h.app, token, '/api/overview')
  expect(res.status).toBe(200)
  return OverviewResponseSchema.parse(await res.json())
}

/**
 * Mixed-visibility seed across every countable resource kind:
 * agents ×5 (1 private, 1 private-granted-to-bob), workflows ×2 (1 private),
 * workgroups ×2 (1 private), cached repos ×2 (global), scheduled ×2 (alice/bob
 * owned), memories ×4 (global approved / global candidate / approved on the
 * PRIVATE agent / approved on the PRIVATE workflow).
 */
async function seedResources(h: Harness): Promise<void> {
  const agentIds = new Map<string, string>()
  for (const name of ['pub-agent', 'priv-agent', 'granted-agent', 'planner-agent', 'coder-a']) {
    const res = await req(h.app, h.alice.token, '/api/agents', {
      method: 'POST',
      body: JSON.stringify(agentBody(name)),
    })
    expect(res.status).toBe(201)
    agentIds.set(name, ((await res.json()) as { id: string }).id)
  }
  for (const name of ['pub-agent', 'planner-agent', 'coder-a']) {
    const res = await req(h.app, h.alice.token, `/api/agents/${agentIds.get(name)!}/acl`, {
      method: 'PUT',
      body: JSON.stringify({
        visibility: 'public',
        expectedResourceId: agentIds.get(name)!,
        expectedAclRevision: 0,
      }),
    })
    expect(res.status).toBe(200)
  }
  expect(
    (
      await req(h.app, h.alice.token, `/api/agents/${agentIds.get('granted-agent')!}/acl`, {
        method: 'PUT',
        body: JSON.stringify({
          // RFC-324：`userIds` 退役，授权带档位。这里锁的是「被授权者能不能数到
          // 这条私有资源」，read 档就够——它与 RFC-324 之前 grant 的含义逐字相同。
          grants: [{ userId: h.bob.id, level: 'read' }],
          expectedResourceId: agentIds.get('granted-agent')!,
          expectedAclRevision: 0,
        }),
      })
    ).status,
  ).toBe(200)

  const mkFlow = async (name: string) => {
    const res = await req(h.app, h.alice.token, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        name,
        description: '',
        definition: { $schema_version: 4, inputs: [], nodes: [], edges: [] },
      }),
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as { id: string }).id
  }
  const pubFlowId = await mkFlow('pub-flow')
  expect(
    (
      await req(h.app, h.alice.token, `/api/workflows/${pubFlowId}/acl`, {
        method: 'PUT',
        body: JSON.stringify({
          visibility: 'public',
          expectedResourceId: pubFlowId,
          expectedAclRevision: 0,
        }),
      })
    ).status,
  ).toBe(200)
  const privFlowId = await mkFlow('priv-flow')

  const wgBody = (name: string) => ({
    name,
    description: 'strike team',
    instructions: 'ship it',
    mode: 'leader_worker',
    leaderDisplayName: 'planner',
    switches: { shareOutputs: true, directMessages: false, blackboard: false },
    maxRounds: 12,
    completionGate: true,
    members: [
      {
        memberType: 'agent',
        agentId: agentIds.get('planner-agent')!,
        displayName: 'planner',
        roleDesc: '协调',
      },
      {
        memberType: 'agent',
        agentId: agentIds.get('coder-a')!,
        displayName: 'coder',
        roleDesc: '实现',
      },
    ],
  })
  let publicSquadId = ''
  for (const name of ['pub-squad', 'secret-squad']) {
    const res = await req(h.app, h.alice.token, '/api/workgroups', {
      method: 'POST',
      body: JSON.stringify(wgBody(name)),
    })
    expect(res.status).toBe(201)
    const id = ((await res.json()) as { id: string }).id
    if (name === 'pub-squad') publicSquadId = id
  }
  expect(
    (
      await req(h.app, h.alice.token, `/api/workgroups/${publicSquadId}/acl`, {
        method: 'PUT',
        body: JSON.stringify({
          visibility: 'public',
          expectedResourceId: publicSquadId,
          expectedAclRevision: 0,
        }),
      })
    ).status,
  ).toBe(200)

  const now = Date.now()
  const { cachedRepos, scheduledTasks, memories } = tablesOf(h.db)
  await h.db.insert(cachedRepos).values([
    {
      id: 'repo-1',
      urlHash: 'aaaa1111',
      urlRedacted: 'https://example.com/a.git',
      localPath: '/tmp/aw-repos/a',
      defaultBranch: 'main',
      lastFetchedAt: now,
      createdAt: now,
    },
    {
      id: 'repo-2',
      urlHash: 'bbbb2222',
      urlRedacted: 'https://example.com/b.git',
      localPath: '/tmp/aw-repos/b',
      defaultBranch: 'main',
      lastFetchedAt: now,
      createdAt: now,
    },
  ])

  await h.db.insert(scheduledTasks).values([
    {
      id: 'sched-alice',
      name: 'alice schedule',
      ownerUserId: h.alice.id,
      launchKind: 'workflow' as const,
      launchPayload: '{}',
      scheduleSpec: JSON.stringify({ kind: 'interval', every: 1, unit: 'hours' }),
      enabled: true,
      nextRunAt: now + 3_600_000,
    },
    {
      id: 'sched-bob',
      name: 'bob schedule',
      ownerUserId: h.bob.id,
      launchKind: 'workflow' as const,
      launchPayload: '{}',
      scheduleSpec: JSON.stringify({ kind: 'interval', every: 1, unit: 'hours' }),
      enabled: true,
      nextRunAt: now + 3_600_000,
    },
  ])

  const privAgentId = agentIds.get('priv-agent')!
  await h.db.insert(memories).values([
    {
      id: 'mem-global-approved',
      scopeType: 'global' as const,
      scopeId: null,
      title: 'global fact',
      bodyMd: 'x',
      status: 'approved' as const,
      sourceKind: 'manual' as const,
      createdAt: now,
    },
    {
      id: 'mem-global-candidate',
      scopeType: 'global' as const,
      scopeId: null,
      title: 'pending fact',
      bodyMd: 'x',
      status: 'candidate' as const,
      sourceKind: 'manual' as const,
      createdAt: now,
    },
    {
      id: 'mem-priv-agent',
      scopeType: 'agent' as const,
      scopeId: privAgentId,
      title: 'private-agent fact',
      bodyMd: 'x',
      status: 'approved' as const,
      sourceKind: 'manual' as const,
      createdAt: now,
    },
    {
      id: 'mem-priv-flow',
      scopeType: 'workflow' as const,
      scopeId: privFlowId,
      title: 'private-flow fact',
      bodyMd: 'x',
      status: 'approved' as const,
      sourceKind: 'manual' as const,
      createdAt: now,
    },
  ])
}

function taskRow(
  id: string,
  owner: string,
  status: string,
  opts: {
    startedAt?: number
    finishedAt?: number | null
    workflowId?: string
    catalogVisibility?: 'public' | 'internal'
  } = {},
) {
  return {
    id,
    name: `fixture-${id}`,
    workflowId: opts.workflowId ?? 'wf-ov',
    workflowSnapshot: '{}',
    repoPath: '/tmp/repo',
    repoUrl: null,
    worktreePath: `/tmp/wt-${id}`,
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    baseCommit: null,
    status: status as 'running',
    inputs: '{}',
    maxDurationMs: null,
    maxTotalTokens: null,
    startedAt: opts.startedAt ?? Date.now(),
    finishedAt: opts.finishedAt ?? null,
    errorSummary: null,
    errorMessage: null,
    failedNodeId: null,
    expiresAt: null,
    deletedAt: null,
    schemaVersion: 1,
    ownerUserId: owner,
    catalogVisibility: opts.catalogVisibility ?? 'public',
  }
}

/**
 * Task fleet (relative to seed-time now):
 *   t1 running (alice) · t2 awaiting_review (alice) · t3 awaiting_human (bob,
 *   alice collaborator) · t4 done@now (alice) · t5 failed@now (alice) ·
 *   t6 done@now-8d (alice, outside window) · t7 done@now (bob, alice NOT a
 *   member) · t8 canceled@now (alice — must count nowhere).
 */
async function seedTasks(h: Harness): Promise<void> {
  const now = Date.now()
  const { taskCollaborators } = tablesOf(h.db)
  await workflowFixture(h.db, {
    id: 'wf-ov',
    name: 'wf-ov',
    description: '',
    definition: JSON.stringify({ $schema_version: 4, inputs: [], nodes: [], edges: [] }),
  })
  await taskFixture(h.db, [
    taskRow('t1', h.alice.id, 'running'),
    taskRow('t2', h.alice.id, 'awaiting_review'),
    taskRow('t3', h.bob.id, 'awaiting_human'),
    taskRow('t4', h.alice.id, 'done', { finishedAt: now }),
    taskRow('t5', h.alice.id, 'failed', { finishedAt: now }),
    taskRow('t6', h.alice.id, 'done', { finishedAt: now - 8 * 86_400_000 }),
    taskRow('t7', h.bob.id, 'done', { finishedAt: now }),
    taskRow('t8', h.alice.id, 'canceled', { finishedAt: now }),
    taskRow('internal-done', h.alice.id, 'done', {
      finishedAt: now,
      catalogVisibility: 'internal',
    }),
  ])
  await h.db.insert(taskCollaborators).values([
    { taskId: 't3', userId: h.bob.id, role: 'owner', addedBy: h.bob.id, addedAt: now },
    { taskId: 't3', userId: h.alice.id, role: 'collaborator', addedBy: h.bob.id, addedAt: now },
  ])
}

function sessionActor(userId: string, role: 'admin' | 'user'): Actor {
  return buildActor({
    user: { id: userId, username: 'u', displayName: 'u', role, status: 'active' },
    source: 'session',
  })
}

function patActor(
  userId: string,
  role: 'admin' | 'user',
  scopes: ReadonlyArray<Permission>,
): Actor {
  return buildActor({
    user: { id: userId, username: 'u', displayName: 'u', role, status: 'active' },
    source: 'pat',
    patScopes: scopes,
  })
}

/**
 * RFC-247 — an actor holding an EXACT permission set, bypassing role baselines
 * and the token-grant formula entirely.
 *
 * Needed because `buildOverview`'s "this key is null when the actor lacks its
 * read point" branch is no longer reachable through a PAT: RFC-247 D3 grants
 * reads unconditionally to every token, so a token can never be missing
 * `agents:read`. The branch still has to work (a future role, or a session actor
 * of a role that lacks the point), so it is exercised directly here rather than
 * being dropped — dropping it would silently retire a real code path's coverage.
 */
function exactActor(
  userId: string,
  role: 'admin' | 'user',
  perms: ReadonlyArray<Permission>,
): Actor {
  return {
    user: { id: userId, username: 'u', displayName: 'u', role, status: 'active' },
    source: 'session',
    permissions: new Set(perms),
  }
}

// RFC-359 AC-6：两个引擎各跑一遍。
describeEachProviderHttpApplication(
  'RFC-190 /api/overview — 口径 oracle（逐 actor 与列表接口相等）',
  {
    token: DAEMON_TOKEN,
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-overview-',
  },
  (scope) => {
    let h: Harness
    beforeEach(async () => {
      h = await buildHarness(scope)
      await seedResources(h)
      await seedTasks(h)
    })

    test('resources 各 key == 对应列表接口行数（alice/bob/carol/admin）', async () => {
      for (const who of [h.alice, h.bob, h.carol, h.admin]) {
        const ov = await getOverview(h, who.token)
        const listLen = async (path: string) =>
          ((await (await req(h.app, who.token, path)).json()) as unknown[]).length
        const itemsLen = async (path: string) =>
          ((await (await req(h.app, who.token, path)).json()) as { items: unknown[] }).items.length

        expect(ov.resources.agents).toBe(await listLen('/api/agents'))
        expect(ov.resources.skills).toBe(await listLen('/api/skills'))
        expect(ov.resources.mcps).toBe(await listLen('/api/mcps'))
        expect(ov.resources.plugins).toBe(await listLen('/api/plugins'))
        expect(ov.resources.workflows).toBe(await listLen('/api/workflows'))
        expect(ov.resources.workgroups).toBe(await listLen('/api/workgroups'))
        expect(ov.resources.scheduled).toBe(await listLen('/api/scheduled-tasks'))
        expect(ov.resources.repos).toBe(await itemsLen('/api/cached-repos'))
        expect(ov.resources.memories).toBe(await itemsLen('/api/memories?status=approved'))
      }
    })

    test('ACL 真差异化：私有资源只对 owner/grantee/admin 计数', async () => {
      const a = await getOverview(h, h.alice.token)
      const b = await getOverview(h, h.bob.token)
      const c = await getOverview(h, h.carol.token)
      const adm = await getOverview(h, h.admin.token)
      // agents: alice 5 (all hers) / bob 4 (public 3 + granted) / carol 3 (public only)
      expect(a.resources.agents).toBe(5)
      expect(b.resources.agents).toBe(4)
      expect(c.resources.agents).toBe(3)
      expect(adm.resources.agents).toBe(5)
      // workgroups: private one hidden from non-owners
      expect(a.resources.workgroups).toBe(2)
      expect(c.resources.workgroups).toBe(1)
      expect(adm.resources.workgroups).toBe(2)
      // scheduled: owner-only rows (admin sees both)
      expect(a.resources.scheduled).toBe(1)
      expect(b.resources.scheduled).toBe(1)
      expect(c.resources.scheduled).toBe(0)
      expect(adm.resources.scheduled).toBe(2)
      // repos: global — same number for everyone
      expect(a.resources.repos).toBe(2)
      expect(c.resources.repos).toBe(2)
      // memories: approved only + scope visibility (candidate never counted;
      // private-agent/-workflow rows only for alice + admin)
      expect(a.resources.memories).toBe(3)
      expect(b.resources.memories).toBe(1)
      expect(c.resources.memories).toBe(1)
      expect(adm.resources.memories).toBe(3)
    })

    test('tasks 统计（HTTP，member 口径 + 7d 窗口 + canceled 不计）', async () => {
      const a = await getOverview(h, h.alice.token)
      expect(a.tasks).toEqual({ running: 1, awaiting: 2, done7d: 1, failed7d: 1 })
      const b = await getOverview(h, h.bob.token)
      expect(b.tasks).toEqual({ running: 0, awaiting: 1, done7d: 1, failed7d: 0 })
      const c = await getOverview(h, h.carol.token)
      expect(c.tasks).toEqual({ running: 0, awaiting: 0, done7d: 0, failed7d: 0 })
      const adm = await getOverview(h, h.admin.token)
      // t8 canceled + t6 done@-8d prove the exclusions (else done7d would be 3+).
      expect(adm.tasks).toEqual({ running: 1, awaiting: 2, done7d: 2, failed7d: 1 })
    })

    test('旧任务列表和首页统计共同排除 durable internal executions', async () => {
      const response = await req(h.app, h.admin.token, '/api/tasks?limit=100&scope=all')
      expect(response.status).toBe(200)
      const rows = (await response.json()) as Array<{ id: string }>
      expect(rows.some((row) => row.id === 'internal-done')).toBe(false)
      expect((await getOverview(h, h.admin.token)).tasks?.done7d).toBe(2)
      expect(
        (await readTaskFixtures(h.db).then((rows) => rows.map((row) => ({ id: row.id })))).some(
          (row) => row.id === 'internal-done',
        ),
      ).toBe(true)
    })

    test('响应过 shared schema，generatedAt 可解析', async () => {
      const ov = await getOverview(h, h.alice.token)
      expect(Number.isFinite(Date.parse(ov.generatedAt))).toBe(true)
    })
  },
)

// RFC-359 AC-6：两个引擎各跑一遍。
describeEachProviderHttpApplication(
  'RFC-190 buildOverview — 权限真值表 + 固定时钟 7d 边界（单元）',
  {
    token: DAEMON_TOKEN,
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-overview-',
  },
  (scope) => {
    let h: Harness
    beforeEach(async () => {
      h = await buildHarness(scope)
    })

    // RFC-247 reshaped half of this table. What SURVIVES: the range points
    // (`tasks:read:own` vs `tasks:read:all`) still decide whose task numbers you
    // see, and `buildOverview` still nulls a resource key when the actor lacks its
    // read point. What CHANGED: a PAT can no longer be missing a read point at all
    // (D3 「读恒开」 grants every read unconditionally), so the null branch is
    // exercised with an exact-permission actor instead of a narrowed token.
    test('权限真值表：read:all 全量 / read:own mine / 皆无 null；缺读点的 key 置 null', async () => {
      await seedResources(h)
      await seedTasks(h)

      // admin PAT ticking tasks:read:all — tasks are the UNSCOPED numbers.
      const readAllOnly = patActor('ghost-admin', 'admin', ['tasks:read:all'])
      const ovAll = await buildOverview(h.db, readAllOnly)
      expect(ovAll.tasks).toEqual({ running: 1, awaiting: 2, done7d: 2, failed7d: 1 })
      // RFC-247: reads ride along, so NO resource key is null for a token. RFC-305
      // separately strips resource-acl:bypass from every PAT, so this ghost actor
      // sees the three public agents rather than private rows owned by others.
      expect(ovAll.resources.agents).toBe(3)
      expect(ovAll.resources.skills).not.toBeNull()
      expect(ovAll.resources.mcps).not.toBeNull()
      expect(ovAll.resources.plugins).not.toBeNull()
      expect(ovAll.resources.workflows).not.toBeNull()
      expect(ovAll.resources.repos).not.toBeNull()
      expect(ovAll.resources.memories).not.toBeNull()
      expect(ovAll.resources.workgroups).toBe(1)
      expect(ovAll.resources.scheduled).toBe(2)

      // user PAT ticking tasks:read:own only → mine numbers (alice's view).
      // The range points still do their job; they are NOT on the token matrix and
      // ride in from the role baseline (RFC-247 §2.1 RANGE_POINTS).
      const ownOnly = patActor(h.alice.id, 'user', ['tasks:read:own'])
      const ovOwn = await buildOverview(h.db, ownOnly)
      expect(ovOwn.tasks).toEqual({ running: 1, awaiting: 2, done7d: 1, failed7d: 1 })

      // neither range point → tasks null. Unreachable via a PAT now (a user-role
      // token always carries tasks:read:own), so exercised directly — the branch
      // still exists in buildOverview and must keep working.
      const noTaskRead = exactActor(h.carol.id, 'user', ['workgroups:read', 'scheduled-tasks:read'])
      const ovNone = await buildOverview(h.db, noTaskRead)
      expect(ovNone.tasks).toBeNull()
      expect(ovNone.resources.workgroups).toBe(1)
      expect(ovNone.resources.scheduled).toBe(0)
      expect(ovNone.resources.agents).toBeNull()

      // single-key null: everything except repos:read → only repos null.
      const noRepos = exactActor(h.alice.id, 'user', [
        'agents:read',
        'skills:read',
        'mcps:read',
        'plugins:read',
        'workflows:read',
        'memory:read',
        'resource-acl:private',
        'tasks:read:own',
      ])
      const ovNoRepos = await buildOverview(h.db, noRepos)
      expect(ovNoRepos.resources.repos).toBeNull()
      expect(ovNoRepos.resources.agents).toBe(5)
      expect(ovNoRepos.resources.memories).toBe(3)
      expect(ovNoRepos.resources.workgroups).toBeNull()
      expect(ovNoRepos.resources.scheduled).toBeNull()
      // RFC-359 AC-6（2026-09-15）：显式预算，不吃 bun 的 5s 缺省。
      // 这条用例先 seed 两批资源，再用**七种不同权限组合**各跑一遍 `buildOverview`——
      // 每一遍在 SQLite 上是进程内调用、在 PostgreSQL 上是一串真实往返。
      // 分片跑时实测 5364ms，刚好越过 5000ms 缺省预算而红（单独跑 1s 出头）。
      // 这不是「重跑就过了」：慢是真的，缺省预算对这条用例本来就不合适。
    }, 30_000)

    test('7d 边界（注入时钟）：cutoff-1ms 不计 / 恰好 cutoff 计 / cutoff+1ms 计', async () => {
      const T0 = 1_900_000_000_000 // fixed, far from wall-clock seed noise
      const cutoff = T0 - 7 * 86_400_000
      await workflowFixture(h.db, {
        id: 'wf-bd',
        name: 'wf-bd',
        description: '',
        definition: JSON.stringify({ $schema_version: 4, inputs: [], nodes: [], edges: [] }),
      })
      await taskFixture(h.db, [
        taskRow('bd-out', h.alice.id, 'done', {
          startedAt: cutoff - 10,
          finishedAt: cutoff - 1,
          workflowId: 'wf-bd',
        }),
        taskRow('bd-exact', h.alice.id, 'done', {
          startedAt: cutoff - 10,
          finishedAt: cutoff,
          workflowId: 'wf-bd',
        }),
        taskRow('bd-in', h.alice.id, 'done', {
          startedAt: cutoff - 10,
          finishedAt: cutoff + 1,
          workflowId: 'wf-bd',
        }),
      ])
      const ov = await buildOverview(h.db, sessionActor(h.alice.id, 'user'), () => T0)
      expect(ov.tasks?.done7d).toBe(2)
      expect(ov.tasks?.failed7d).toBe(0)
      expect(ov.generatedAt).toBe(new Date(T0).toISOString())
    })
  },
)
