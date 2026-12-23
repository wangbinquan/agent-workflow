import { WRAPPER_MECHANICS_SOURCE } from './helpers/executionMechanismSources'
import { deleteAgent } from './helpers/resourceCatalogDeletion'
// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-223 (PR-2) — workflow / workgroup / scheduled agent+workgroup references
// carried from NAMES to canonical IDS. Runtime-side locks (the migration itself
// is locked by migration-0112-rfc223-pr2.test.ts):
//
//   - extractWorkflowAgentRefs returns a node's canonical id (name fallback);
//   - PR-7 scheduled writes REQUIRE $.agentId / $.workgroupId, refresh display
//     names from that row, and delete guards find references BY ID;
//   - PR-7 workgroup writes REQUIRE each member's agent_id; the id survives a
//     rename (rename-safe), and launch readiness refuses a roster whose member
//     agent was deleted (validated by id);
//   - an exported workflow points at its agents by reference, never by the internal id;
//   - a source-level lock on the scheduler dispatching by getAgentById.
//
// If this reds, PR-2's id-canonicalization of the non-agent references broke.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  CreateWorkgroupSchema,
  type CreateWorkgroup,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { buildActor, type Actor } from './helpers/auth/actor'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { eq } from 'drizzle-orm'
import { getAgentById } from '../src/modules/resource-catalog/infrastructure/legacy/agent'
import { createRuntime } from './helpers/runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import { createScheduledTaskWithIntegrationTriggerResources as createScheduledTask } from './helpers/integrationTriggerResourceBinding'
import { getWorkgroupById } from '../src/modules/resource-catalog/infrastructure/legacy/workgroups'
import {
  createTestTaskExecutionLaunchParticipant,
  launchWorkgroupTaskViaParticipant,
} from './helpers/participantLaunch'
import { extractWorkflowAgentRefs } from '@agent-workflow/shared'
import { serializeClosure } from '../src/modules/resource-catalog/application/package/serialize'
import { createUser } from './helpers/userFixture'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import { createAgent, renameAgent, createWorkgroup } from './helpers/model/resourceWrites'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const SPEC = { kind: 'daily', at: '09:00', timezone: 'UTC' } as const
const VALID_OPENCODE_RUNTIME = 'rfc224-test-opencode'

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
  bodyMd: 'do it',
  runtime: VALID_OPENCODE_RUNTIME,
}

async function seedValidOpencodeRuntime(db: DbClient): Promise<void> {
  await createRuntime(runtimeRegistryPersistence(db), {
    name: VALID_OPENCODE_RUNTIME,
    protocol: 'opencode',
    model: 'openai/gpt-5.6',
  })
}

function actor(id: string): Actor {
  return buildActor({
    user: { id, username: `u-${id.slice(-4)}`, displayName: 'U', role: 'admin', status: 'active' },
    source: 'daemon',
  })
}
async function seedOwner(db: DbClient): Promise<string> {
  const u = await createUser(db, {
    username: 'alice',
    displayName: 'alice',
    role: 'admin',
    password: 'longEnoughPassword',
  })
  return u.id
}
function groupInput(agentId: string, overrides: Partial<CreateWorkgroup> = {}): CreateWorkgroup {
  return CreateWorkgroupSchema.parse({
    name: 'squad',
    description: '',
    instructions: '',
    mode: 'free_collab',
    members: [{ memberType: 'agent', agentId, displayName: 'a1', roleDesc: '' }],
    ...overrides,
  })
}

// --------------------------------------------------------------------------
describe('RFC-223 PR-8 — extractWorkflowAgentRefs is canonical-id only', () => {
  test('id is retained; name-only and legacy keys fail closed; non-agent skipped', () => {
    const refs = extractWorkflowAgentRefs({
      nodes: [
        { kind: 'agent-single', agentId: 'ID_A', agentName: 'a' },
        { kind: 'agent-single', agentName: 'b' },
        { kind: 'agent-single', agent: 'c' },
        { kind: 'input', inputKey: 'req' }, // skipped
      ],
    })
    expect([...refs]).toEqual(['ID_A'])
  })
})

// --------------------------------------------------------------------------
describe('RFC-223 PR-7 — scheduled payload writes + guards by id', () => {
  let db: DbClient
  let ownerId: string
  beforeEach(async () => {
    db = createInMemoryDb()
    await seedValidOpencodeRuntime(db)
    ownerId = await seedOwner(db)
  })

  const storedPayload = async (id: string) => {
    const { scheduledTasks } = tablesOf(db)
    return JSON.parse(
      (await db.select().from(scheduledTasks).where(eq(scheduledTasks.id, id)))[0]!.launchPayload,
    )
  }

  test('agent schedule requires $.agentId and refreshes the display name from that row', async () => {
    const agent = await createAgent(db, { ...AGENT_FIELDS, name: 'solo' })
    const created = await createScheduledTask(
      db,
      {
        name: 'nightly',
        launchKind: 'agent',
        launchPayload: {
          agentId: agent.id,
          agentName: 'untrusted-stale-name',
          name: 't',
          description: 'd',
          scratch: true,
        },
        scheduleSpec: SPEC,
        enabled: true,
      },
      { actor: actor(ownerId) },
    )
    const p = await storedPayload(created.id)
    expect(p.agentId).toBe(agent.id)
    expect(p.agentName).toBe('solo') // display kept
  })

  test('workgroup schedule stamps $.workgroupId', async () => {
    const a1 = await createAgent(db, { ...AGENT_FIELDS, name: 'a1' })
    const group = await createWorkgroup(db, groupInput(a1.id))
    const created = await createScheduledTask(
      db,
      {
        name: 'nightly',
        launchKind: 'workgroup',
        launchPayload: {
          workgroupId: group.id,
          workgroupName: 'untrusted-stale-name',
          name: 't',
          goal: 'g',
          scratch: true,
        },
        scheduleSpec: SPEC,
        enabled: true,
      },
      { actor: actor(ownerId) },
    )
    const p = await storedPayload(created.id)
    expect(p.workgroupId).toBe(group.id)
    expect(p.workgroupName).toBe('squad')
  })

  test('rename is id-stable while delete refuses a scheduled reference found BY ID', async () => {
    const agent = await createAgent(db, { ...AGENT_FIELDS, name: 'solo' })
    await createScheduledTask(
      db,
      {
        name: 'nightly',
        launchKind: 'agent',
        launchPayload: { agentId: agent.id, name: 't', description: 'd', scratch: true },
        scheduleSpec: SPEC,
        enabled: true,
      },
      { actor: actor(ownerId) },
    )
    // The stored payload carries agentId — the guard matches it even though the
    // guard is handed the agent's id, not its name.
    expect(agent.id).toBeTruthy()
    await expect(deleteAgent(db, agent.id, actor(ownerId))).rejects.toMatchObject({
      code: 'agent-scheduled-referenced',
    })
    expect(await renameAgent(db, agent.id, { newName: 'solo2' })).toMatchObject({
      id: agent.id,
      name: 'solo2',
    })
  })
})

// --------------------------------------------------------------------------
describe('RFC-223 PR-7 — workgroup member writes and launch target use canonical ids', () => {
  let db: DbClient
  let appHome: string
  beforeEach(async () => {
    db = createInMemoryDb()
    await seedValidOpencodeRuntime(db)
    appHome = mkdtempSync(join(tmpdir(), 'aw-rfc223pr2-'))
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
    writeFileSync(join(appHome, 'config.json'), JSON.stringify({ $schema_version: 1 }))
    await seedOwner(db)
  })
  afterEach(() => rmSync(appHome, { recursive: true, force: true }))

  const memberOf = async (groupId: string, displayName: string) => {
    const g = (await getWorkgroupById(db, groupId))!
    return g.members.find((m) => m.displayName === displayName)!
  }

  test('createWorkgroup requires and stores each agent member’s canonical agent_id', async () => {
    const a1 = await createAgent(db, { ...AGENT_FIELDS, name: 'a1' })
    expect(
      CreateWorkgroupSchema.safeParse({
        ...groupInput(a1.id),
        members: [{ memberType: 'agent', agentName: 'a1', displayName: 'a1', roleDesc: '' }],
      }).success,
    ).toBe(false)
    const group = await createWorkgroup(db, groupInput(a1.id))
    expect((await memberOf(group.id, 'a1')).agentId).toBe(a1.id)
  })

  test('a member’s frozen agent_id survives a rename of its agent (rename-safe)', async () => {
    const a1 = await createAgent(db, { ...AGENT_FIELDS, name: 'a1' })
    const group = await createWorkgroup(db, groupInput(a1.id))
    // Renaming an agent that is only a workgroup member is allowed (no guard).
    await renameAgent(db, a1.id, { newName: 'a1-renamed' })
    const m = await memberOf(group.id, 'a1')
    // The member still points at the SAME id, and that id still exists — so
    // launch readiness (which validates the roster by id) still passes.
    expect(m.agentId).toBe(a1.id)
    expect(await getAgentById(db, a1.id)).not.toBeNull()
  })

  test('workgroup launch accepts only the canonical id, never an existing name', async () => {
    const a1 = await createAgent(db, { ...AGENT_FIELDS, name: 'a1' })
    const group = await createWorkgroup(db, groupInput(a1.id))
    await expect(
      launchWorkgroupTaskViaParticipant(
        createTestTaskExecutionLaunchParticipant({
          db,
          appHome,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          runConfig: { binaryOverride: ['bun', '-e', 'process.exit(0)'] },
        }),
        db,
        actor('u1'),
        group.name,
        { name: 'e2e', goal: 'g', scratch: true },
      ),
    ).rejects.toMatchObject({ code: 'workgroup-not-found' })
  })

  test('launch refuses (workgroup-not-ready / agent-missing) when a member agent was deleted', async () => {
    const a1 = await createAgent(db, { ...AGENT_FIELDS, name: 'a1' })
    const group = await createWorkgroup(db, groupInput(a1.id))
    // Deleting an agent that is only a workgroup member is allowed (soft ref).
    await deleteAgent(db, a1.id, actor('u1'))
    // Its frozen id no longer resolves → readiness fails BEFORE any spawn.
    await expect(
      launchWorkgroupTaskViaParticipant(
        createTestTaskExecutionLaunchParticipant({
          db,
          appHome,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          runConfig: { binaryOverride: ['bun', '-e', 'process.exit(0)'] },
        }),
        db,
        actor('u1'),
        group.id,
        { name: 'e2e', goal: 'g', scratch: true },
      ),
    ).rejects.toMatchObject({ code: 'workgroup-not-ready' })
  })
})

// --------------------------------------------------------------------------
describe('RFC-223 PR-2 — a workflow outside this installation carries no internal agent id', () => {
  const def = (extra: Record<string, unknown> = {}): WorkflowDefinition => ({
    $schema_version: 4,
    inputs: [],
    nodes: [
      { id: 'n1', kind: 'agent-single', agentName: 'a1', ...extra },
      { id: 'in1', kind: 'input', inputKey: 'req' },
    ],
    edges: [],
  })

  // RFC-271 retired the single-file YAML export; the resource package is the export production has.
  test('a package export replaces agentId on agent-single nodes only', () => {
    const workflow = {
      type: 'workflow' as const,
      id: 'W1',
      name: 'flow',
      row: { id: 'W1', name: 'flow', definition: JSON.stringify(def({ agentId: 'INTERNAL_ID' })) },
      referencedBy: [],
    }
    const agent = {
      type: 'agent' as const,
      id: 'INTERNAL_ID',
      name: 'a1',
      row: { id: 'INTERNAL_ID', name: 'a1' },
      referencedBy: ['workflow:W1'],
    }
    const { bundle } = serializeClosure({
      root: workflow,
      resources: [workflow, agent],
      callRefs: [],
    })
    const exported = bundle.ops.find((op) => op.kind === 'workflow-create')!.payload as unknown as {
      definition: { nodes: Array<Record<string, unknown>> }
    }
    const node = (id: string) => exported.definition.nodes.find((entry) => entry.id === id)!
    expect(node('n1').agentId).toBeUndefined()
    expect(node('n1').agentRef).toBe('local:agent-a1')
    expect(node('n1').agentName).toBe('a1') // display name kept
    expect(node('in1')).toEqual({ id: 'in1', kind: 'input', inputKey: 'req' }) // non-agent node untouched
    expect(JSON.stringify(exported)).not.toContain('INTERNAL_ID')
  })

  test('ordinary persisted ref extraction rejects a portable name-only node', () => {
    expect([...extractWorkflowAgentRefs(def())]).toEqual([])
  })
})

// --------------------------------------------------------------------------
describe('RFC-223 PR-2 — scheduler dispatches the node agent by id (source lock)', () => {
  // The runtime giant (runOneNode) is exercised end-to-end by the workgroup /
  // workflow e2e suites; this pins the id-first resolution so a refactor can’t
  // silently drop back to name-only dispatch (PR-1 left node→agent by name).
  // ── RFC-271 T6d 显式改判（2026-08-08）────────────────────────────────────
  // 本用例原本锚定 scheduler.ts 里三行确切文本。RFC-271 决策 29 把三处 agentId
  // 裸读收口到 RuntimeRef 的单一读取点（RFC-460 起在 shared 的 `ref/runtime.ts`），那三行不再存在。
  //
  // **守卫的意图不变**（id-first、绝不回退 name-only），锚点搬到新读取点；并且
  // **加强**了：既然只剩一个读取点，就可以断言 scheduler.ts 里**没有任何**直接的
  // `getAgentById(db, <节点字段>)` 调用——这比原来的三条文本锚更难绕过。
  test('agent-single + wrapper-fanout hydrate only via canonical agentId', () => {
    // RFC-407: the composite keeps the fan-out lines (now in engine/node/agent-single/) in the
    // absence scans below.
    const wrapperMechanics = WRAPPER_MECHANICS_SOURCE
    // RFC-460: the RuntimeRef resolvers moved to the shared ref directory.
    const runtimeRef = readFileSync(
      resolve(import.meta.dir, '..', '..', 'shared', 'src', 'ref', 'runtime.ts'),
      'utf8',
    )
    const fanoutStrategy = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'engine',
        'wrapper',
        'fanoutStrategy.ts',
      ),
      'utf8',
    )

    // ① 单一读取点仍然是 id-first：从节点上只取 agentId，再按 id 查行。
    expect(runtimeRef).toContain('const raw = node.agentId')
    expect(runtimeRef).toContain('getById(agentId: string): Promise<Agent | null>')
    expect(runtimeRef).toContain('agents.getById(')
    // ② 绝不回退 name-only —— 两个文件都不许出现按名字查 agent。
    expect(runtimeRef).not.toContain('agentName')
    expect(wrapperMechanics).not.toContain('await getAgent(db, agentName)')
    // ③ wrapper mechanics 不再自己查 agent 行（比原三条文本锚更强的收口断言）。
    expect(wrapperMechanics).not.toMatch(/await getAgentById\(db, (aid|agentIdRef)\b/)
    // ④ RFC-223 (PR-3a impl-gate H2)：inner-agent map 仍按 CANONICAL identity
    //    去重，不按可变的 name —— 两个同名不同 id 的 inner 节点绝不塌成一个。
    expect(fanoutStrategy).toContain('const key = this.data.fanoutAgentKey(inner)')
    expect(fanoutStrategy).toContain('agentsMap.has(key)')
  })
})
