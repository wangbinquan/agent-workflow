import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-223 final implementation gate — ordinary reference writers must not
// persist a canonical id whose target was deleted or became invisible after
// async preflight. Every case uses the production `beforeWriteTransaction`
// seam, so the mutation deterministically lands in the former TOCTOU window.
//
// RFC-401 T6 (proposal G5): the legacy two-phase writers are deleted. The one write
// participant per kind validates references inside its write transaction, so the hook
// (`helpers/model/resourceWrites.ts`) now lands before that validation: a hidden target is
// `acl-missing-refs`, a deleted one is the kind's not-found (`mcp-not-found`, the RFC-401
// error matrix), and a workflow's deleted agent id is an ordinary dangling id (D15).
// Fixture names follow the production name rules (lowercase).
//
// The same suite locks D15's other half: authorization loss on an unchanged
// stored ref is grandfathered. RFC-228 intentionally ends the historical
// allowance for never-resolved managed-Skill refs.

import { testTaskCommandContext } from './helpers/taskCommandContext'
import {
  patchAgentFixture,
  readAgentFixtures,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import {
  CreateWorkgroupSchema,
  type CreateAgent,
  type WorkflowDefinition,
  type WorkgroupRuntimeConfig,
} from '@agent-workflow/shared'
import { beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { buildActor, type Actor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { getAgentById } from '../src/modules/resource-catalog/infrastructure/legacy/agent'
import { composeTestWorkgroupTaskRoom } from './helpers/workgroupTaskRoom'
import { getWorkflow } from '../src/modules/resource-catalog/infrastructure/legacy/workflow'
import { workflowDraftSnapshotOf } from '../src/modules/resource-catalog/infrastructure/workflowPersistence'
import { getWorkgroupById } from '../src/modules/resource-catalog/infrastructure/legacy/workgroups'
import { workgroupDraftSnapshotOf } from '../src/modules/resource-catalog/infrastructure/workgroupPersistence'
import {
  createAgent,
  updateAgent,
  createWorkflow,
  updateWorkflow,
  createWorkgroup,
  saveWorkgroup,
} from './helpers/model/resourceWrites'

const EMPTY_AGENT: Omit<CreateAgent, 'name'> = {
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
}

function actor(id: string): Actor {
  return buildActor({
    user: { id, username: id, displayName: id, role: 'user', status: 'active' },
    source: 'session',
  })
}

async function seedUser(db: PersistenceDb, id: string): Promise<void> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: id,
    displayName: id,
    role: 'user',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  })
}

function workflowDefinition(agentId?: string): WorkflowDefinition {
  return {
    $schema_version: 4,
    inputs: [],
    nodes:
      agentId === undefined
        ? []
        : [
            {
              id: 'worker',
              kind: 'agent-single',
              agentId,
              agentName: 'display-only',
            },
          ],
    edges: [],
  }
}

async function seedMcp(db: PersistenceDb, id: string, ownerUserId = 'target-owner'): Promise<void> {
  const { mcps } = tablesOf(db)
  await insertOne(db, mcps, {
    id,
    name: `mcp-${id.toLowerCase()}`,
    type: 'local',
    config: JSON.stringify({ command: ['true'] }),
    enabled: true,
    ownerUserId,
    visibility: 'public',
  })
}

async function grant(
  db: PersistenceDb,
  type: 'agent' | 'mcp',
  resourceId: string,
  userId: string,
): Promise<void> {
  const { resourceGrants } = tablesOf(db)
  await insertOne(db, resourceGrants, {
    resourceType: type,
    resourceId,
    userId,
    addedBy: 'target-owner',
    addedAt: 1,
  })
}

describeEachProvider('RFC-223 ordinary reference final-transaction fences', (harness) => {
  let db: PersistenceDb
  let editor: Actor

  beforeEach(async () => {
    db = harness.db
    await seedUser(db, 'editor')
    await seedUser(db, 'target-owner')
    await seedUser(db, 'new-owner')
    editor = actor('editor')
  })

  test('agent create fences mcp/plugin/dependsOn/managed-skill ids after preflight', async () => {
    const scenarios = [
      {
        kind: 'mcp',
        seed: async (id: string) => seedMcp(db, id),
        input: (id: string): Partial<CreateAgent> => ({ mcp: [id] }),
        hide: async (id: string) => {
          const { mcps } = tablesOf(db)
          await db.update(mcps).set({ visibility: 'private' }).where(eq(mcps.id, id))
        },
      },
      {
        kind: 'plugin',
        seed: async (id: string) => {
          const { plugins } = tablesOf(db)
          await insertOne(db, plugins, {
            id,
            name: `plugin-${id.toLowerCase()}`,
            spec: 'pkg@1',
            sourceKind: 'npm',
            cachedPath: `/tmp/${id}`,
            installedAt: 1,
            enabled: true,
            ownerUserId: 'target-owner',
            visibility: 'public',
          })
        },
        input: (id: string): Partial<CreateAgent> => ({ plugins: [id] }),
        hide: async (id: string) => {
          const { plugins } = tablesOf(db)
          await db.update(plugins).set({ visibility: 'private' }).where(eq(plugins.id, id))
        },
      },
      {
        kind: 'dependsOn',
        seed: async (id: string) => {
          await createAgent(db, { name: `dep-${id.toLowerCase()}`, ...EMPTY_AGENT }, { id })
          await patchAgentFixture(db, { id }, { ownerUserId: 'target-owner', visibility: 'public' })
        },
        input: (id: string): Partial<CreateAgent> => ({ dependsOn: [id] }),
        hide: async (id: string) => {
          await patchAgentFixture(db, { id }, { visibility: 'private' })
        },
      },
      {
        kind: 'managed-skill',
        seed: async (id: string) => {
          const { skills } = tablesOf(db)
          await insertOne(db, skills, {
            id,
            name: `skill-${id.toLowerCase()}`,
            ownerUserId: 'target-owner',
            visibility: 'public',
          })
        },
        input: (id: string): Partial<CreateAgent> => ({
          skills: [{ kind: 'managed', skillId: id }],
        }),
        hide: async (id: string) => {
          const { skills } = tablesOf(db)
          await db.update(skills).set({ visibility: 'private' }).where(eq(skills.id, id))
        },
      },
    ] as const

    for (const scenario of scenarios) {
      const targetId = ulid()
      const sourceName = `source-${scenario.kind.toLowerCase()}`
      await scenario.seed(targetId)
      await expect(
        createAgent(
          db,
          { name: sourceName, ...EMPTY_AGENT, ...scenario.input(targetId) },
          {
            ownerUserId: editor.user.id,
            actor: editor,
            beforeWriteTransaction: () => scenario.hide(targetId),
          },
        ),
      ).rejects.toMatchObject({
        code: 'acl-missing-refs',
        details: { missing: [{ name: targetId }] },
      })
      expect(
        (await readAgentFixtures(db).then((rows) => rows.map((row) => ({ name: row.name })))).some(
          (row) => row.name === sourceName,
        ),
      ).toBe(false)
    }
  })

  test('agent create system caller still refuses a target deleted before its write', async () => {
    const mcpId = ulid()
    await seedMcp(db, mcpId)

    await expect(
      createAgent(
        db,
        { name: 'system-writer', ...EMPTY_AGENT, mcp: [mcpId] },
        {
          beforeWriteTransaction: async () => {
            const { mcps } = tablesOf(db)
            await db.delete(mcps).where(eq(mcps.id, mcpId))
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'mcp-not-found', details: { notFound: [mcpId] } })
    expect((await readAgentFixtures(db)).some((row) => row.name === 'system-writer')).toBe(false)
  })

  test('agent update rejects grant revocation and leaves the ref unset', async () => {
    const mcpId = ulid()
    await seedMcp(db, mcpId)
    const { mcps, resourceGrants } = tablesOf(db)
    await db.update(mcps).set({ visibility: 'private' }).where(eq(mcps.id, mcpId))
    await grant(db, 'mcp', mcpId, editor.user.id)
    const source = await createAgent(
      db,
      { name: 'update-source', ...EMPTY_AGENT },
      { ownerUserId: editor.user.id, actor: editor },
    )

    await expect(
      updateAgent(
        db,
        source.id,
        { mcp: [mcpId] },
        editor,
        {
          expectedUpdatedAt: source.updatedAt,
          expectedAclRevision: source.aclRevision ?? 0,
        },
        {
          beforeWriteTransaction: async () => {
            await db.delete(resourceGrants).where(eq(resourceGrants.resourceId, mcpId))
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'acl-missing-refs' })
    expect((await getAgentById(db, source.id))?.mcp).toEqual([])
  })

  test('agent D15: an unchanged ref survives later visibility loss', async () => {
    const mcpId = ulid()
    await seedMcp(db, mcpId)
    const source = await createAgent(
      db,
      { name: 'grandfathered-agent', ...EMPTY_AGENT, mcp: [mcpId] },
      { ownerUserId: editor.user.id, actor: editor },
    )
    const { mcps } = tablesOf(db)
    await db.update(mcps).set({ visibility: 'private' }).where(eq(mcps.id, mcpId))

    const updated = await updateAgent(db, source.id, { description: 'unrelated edit' }, editor, {
      expectedUpdatedAt: source.updatedAt,
      expectedAclRevision: source.aclRevision ?? 0,
    })
    expect(updated.description).toBe('unrelated edit')
    expect(updated.mcp).toEqual([mcpId])
  })

  test('unresolved managed Skill is rejected before the final write fence', async () => {
    const missingSkillId = 'never-resolved-managed-skill'
    await expect(
      createAgent(
        db,
        {
          name: 'dormant-skill-ref',
          ...EMPTY_AGENT,
          skills: [{ kind: 'managed', skillId: missingSkillId }],
        },
        { ownerUserId: editor.user.id, actor: editor },
      ),
    ).rejects.toMatchObject({
      code: 'agent-resources-invalid',
      details: {
        issues: [{ code: 'skill-not-found', refKind: 'skill', direct: true }],
      },
    })
    expect(
      (await readAgentFixtures(db).then((rows) => rows.map((row) => ({ name: row.name })))).some(
        (row) => row.name === 'dormant-skill-ref',
      ),
    ).toBe(false)
  })

  test('workflow create keeps the dangling-id contract, also for an id deleted before the write', async () => {
    const target = await createAgent(
      db,
      { name: 'workflow-target', ...EMPTY_AGENT },
      { ownerUserId: 'target-owner' },
    )
    const deleted = await createWorkflow(
      db,
      {
        name: 'raced-workflow',
        description: '',
        definition: workflowDefinition(target.id),
      },
      {
        ownerUserId: editor.user.id,
        actor: editor,
        beforeWriteTransaction: async () => {
          const { agents } = tablesOf(db)
          await db.delete(agents).where(eq(agents.id, target.id))
        },
      },
    )
    expect(deleted.definition.nodes[0]).toMatchObject({ agentId: target.id })

    const dangling = await createWorkflow(
      db,
      {
        name: 'dormant-workflow',
        description: '',
        definition: workflowDefinition('never-resolved-agent-id'),
      },
      { ownerUserId: editor.user.id, actor: editor },
    )
    expect(dangling.definition.nodes[0]).toMatchObject({ agentId: 'never-resolved-agent-id' })
  })

  test('workflow update fences a newly matched id before CAS and D15 grandfathers existing ids', async () => {
    const target = await createAgent(
      db,
      { name: 'workflow-update-target', ...EMPTY_AGENT },
      { ownerUserId: 'target-owner' },
    )
    const { resourceGrants } = tablesOf(db)
    await patchAgentFixture(db, { id: target.id }, { visibility: 'private' })
    await grant(db, 'agent', target.id, editor.user.id)
    const empty = await createWorkflow(
      db,
      { name: 'empty', description: '', definition: workflowDefinition() },
      { ownerUserId: editor.user.id, actor: editor },
    )

    await expect(
      updateWorkflow(
        db,
        empty.id,
        {
          expectedVersion: empty.version,
          clientMutationId: ulid(),
          snapshot: {
            ...workflowDraftSnapshotOf(empty),
            definition: workflowDefinition(target.id),
          },
        },
        { kind: 'actor', actor: editor },
        {
          beforeWriteTransaction: async () => {
            await db.delete(resourceGrants).where(eq(resourceGrants.resourceId, target.id))
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'acl-missing-refs' })
    expect((await getWorkflow(db, empty.id))?.version).toBe(1)

    await patchAgentFixture(db, { id: target.id }, { visibility: 'public' })
    const withRef = await createWorkflow(
      db,
      { name: 'grandfathered', description: '', definition: workflowDefinition(target.id) },
      { ownerUserId: editor.user.id, actor: editor },
    )
    await patchAgentFixture(db, { id: target.id }, { visibility: 'private' })
    const receipt = await updateWorkflow(
      db,
      withRef.id,
      {
        expectedVersion: withRef.version,
        clientMutationId: ulid(),
        snapshot: { ...workflowDraftSnapshotOf(withRef), description: 'still editable' },
      },
      { kind: 'actor', actor: editor },
    )
    expect(receipt.outcome).toBe('committed')
  })

  // RFC-401 T6 (proposal G5): the YAML import writer is deleted (no production route imported a
  // workflow through it), so its import-guard ordering case went with it.

  test('workgroup create/save fence new members while unchanged members stay grandfathered', async () => {
    const baseAgent = await createAgent(
      db,
      { name: 'base-member', ...EMPTY_AGENT },
      { ownerUserId: 'target-owner' },
    )
    const racedAgent = await createAgent(
      db,
      { name: 'raced-member', ...EMPTY_AGENT },
      { ownerUserId: 'target-owner' },
    )
    const { agents } = tablesOf(db)
    await patchAgentFixture(db, { id: baseAgent.id }, { visibility: 'public' })
    await patchAgentFixture(db, { id: racedAgent.id }, { visibility: 'public' })
    const createInput = CreateWorkgroupSchema.parse({
      name: 'create-race',
      description: '',
      instructions: '',
      mode: 'free_collab',
      members: [
        {
          memberType: 'agent',
          agentId: racedAgent.id,
          displayName: 'raced',
          roleDesc: '',
        },
      ],
    })
    await expect(
      createWorkgroup(db, createInput, {
        ownerUserId: editor.user.id,
        actor: editor,
        beforeWriteTransaction: async () => {
          await patchAgentFixture(
            db,
            { id: racedAgent.id },
            { ownerUserId: 'new-owner', visibility: 'private' },
          )
        },
      }),
    ).rejects.toMatchObject({ code: 'acl-missing-refs' })

    const group = await createWorkgroup(
      db,
      CreateWorkgroupSchema.parse({
        name: 'save-race',
        description: '',
        instructions: '',
        mode: 'free_collab',
        members: [
          {
            memberType: 'agent',
            agentId: baseAgent.id,
            displayName: 'base',
            roleDesc: '',
          },
        ],
      }),
      { ownerUserId: editor.user.id, actor: editor },
    )
    await patchAgentFixture(db, { id: baseAgent.id }, { visibility: 'private' })
    const grandfathered = await saveWorkgroup(
      db,
      group.id,
      {
        expectedVersion: group.version,
        clientMutationId: ulid(),
        snapshot: { ...workgroupDraftSnapshotOf(group), description: 'allowed' },
      },
      { kind: 'actor', actor: editor },
    )
    expect(grandfathered.outcome).toBe('committed')

    await patchAgentFixture(db, { id: racedAgent.id }, { visibility: 'public' })
    const current = grandfathered.workgroup
    await expect(
      saveWorkgroup(
        db,
        current.id,
        {
          expectedVersion: current.version,
          clientMutationId: ulid(),
          snapshot: {
            ...workgroupDraftSnapshotOf(current),
            members: [
              ...workgroupDraftSnapshotOf(current).members,
              {
                memberType: 'agent',
                agentId: racedAgent.id,
                displayName: 'new',
                roleDesc: '',
              },
            ],
          },
        },
        { kind: 'actor', actor: editor },
        {
          beforeWriteTransaction: async () => {
            await db.delete(agents).where(eq(agents.id, racedAgent.id))
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'acl-missing-refs' })
    expect((await getWorkgroupById(db, current.id))?.members).toHaveLength(1)
  })

  // RFC-359 W4-D19b —— 房间合一后这条的形态变了：合一前 SQLite 的配置更新先在事务外做 ACL/名字
  // 预检、再在写事务里复核，测试靠 `beforeWriteTransaction` 这个仅测试可见的接缝在两者之间删掉目标，
  // 证明复核确实在。中立房间把整段（可见性解析 + 归并 + 写入）放进同一笔事务，那个窗口不复存在、
  // 接缝也随 legacy 实现一起退役。留下来能断言的是同一条用户可见行为：引用解析不到就以
  // `acl-missing-refs` 拒绝，且名册一行不改。
  test('mid-run addMembers 拒绝解析不到的 agent 引用，名册保持不变', async () => {
    const baseAgent = await createAgent(db, { name: 'room-base', ...EMPTY_AGENT })
    const lateAgent = await createAgent(
      db,
      { name: 'room-late', ...EMPTY_AGENT },
      { ownerUserId: 'target-owner' },
    )
    const config: WorkgroupRuntimeConfig = {
      workgroupId: 'wg-runtime',
      workgroupName: 'runtime-room',
      mode: 'free_collab',
      leaderMemberId: null,
      switches: { shareOutputs: true, directMessages: false, blackboard: false },
      maxRounds: 10,
      completionGate: false,
      instructions: '',
      goal: 'goal',
      members: [
        {
          id: 'member-base',
          memberType: 'agent',
          agentId: baseAgent.id,
          agentName: baseAgent.name,
          userId: null,
          displayName: 'base',
          roleDesc: '',
        },
      ],
    }
    const workflowId = ulid()
    const taskId = ulid()
    const { agents } = tablesOf(db)
    await workflowFixture(db, {
      id: workflowId,
      name: 'runtime-host',
      definition: JSON.stringify(workflowDefinition()),
    })
    await taskFixture(db, {
      id: taskId,
      name: 'runtime-task',
      workflowId,
      workflowSnapshot: JSON.stringify(workflowDefinition()),
      repoPath: '/tmp/rfc223-ref-fence',
      worktreePath: '/tmp/rfc223-ref-fence-wt',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'running',
      inputs: '{}',
      startedAt: 1,
      ownerUserId: editor.user.id,
      workgroupId: config.workgroupId,
      workgroupConfigJson: JSON.stringify(config),
    })
    const room = composeTestWorkgroupTaskRoom(db)
    await db.delete(agents).where(eq(agents.id, lateAgent.id))

    await expect(
      room.commands.updateConfig(
        Object.freeze({ ...editor, userId: editor.user.id }) as unknown as Parameters<
          typeof room.commands.updateConfig
        >[0],
        {
          taskId,
          submission: {
            kind: 'json-body',
            body: JSON.stringify({
              addMembers: [
                {
                  memberType: 'agent',
                  agentId: lateAgent.id,
                  displayName: 'late',
                  roleDesc: '',
                },
              ],
            }),
          },
        },
        testTaskCommandContext(),
      ),
    ).rejects.toMatchObject({ code: 'acl-missing-refs' })
    const stored = JSON.parse(
      (await readTaskFixtures(db, { id: taskId }))[0]!.workgroupConfigJson!,
    ) as WorkgroupRuntimeConfig
    expect(stored.members.map((member) => member.displayName)).toEqual(['base'])
  })
})
