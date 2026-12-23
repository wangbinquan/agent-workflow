// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-228 — an Agent's persisted resource ids are canonical identity, but a
// dangling id is never a runnable capability. Save and launch boundaries must
// reject the complete dependsOn closure, while actor-safe status distinguishes
// a visible name, a hidden existing row, and a genuinely missing row.

import { TASK_DEFINITION_HOSTS } from '@/modules/task-execution/domain/taskSubject'
import { patchAgentFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, describe, expect, test } from 'bun:test'

import {
  CreateWorkgroupSchema,
  type CreateAgent,
  type CreateWorkflow,
} from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import { buildActor, type Actor } from './helpers/auth/actor'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { getAgentResourceStatus } from '../src/modules/resource-catalog/application/agents/agentResourceIntegrity'
import { createMcpFixture } from './helpers/mcpServiceBinding'
import { createRuntime } from './helpers/runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import { assertWorkflowLaunchable } from './helpers/workflowLaunchGate'
import { getWorkflow } from '../src/modules/resource-catalog/infrastructure/legacy/workflow'
import {
  createTestTaskExecutionLaunchParticipant,
  launchWorkgroupTaskViaParticipant,
} from './helpers/participantLaunch'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import { composeDatabaseAgentResourceInventorySource } from '../src/modules/resource-catalog/composition/agentResourceIntegrity'
import { composeResourceCatalogFor } from '../src/modules/resource-catalog/composition/providerResourceCatalog'
import { createIdentityAccessRuntime } from '../src/modules/identity-access/composition'
import { createUser } from './helpers/userFixture'
import { admitTestDirectAuthority } from './helpers/identityAccessAuthority'
import { createAgent, createWorkflow, createWorkgroup } from './helpers/model/resourceWrites'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
const VALID_RUNTIME = 'rfc228-opencode'

function actor(id = 'viewer'): Actor {
  return buildActor({
    user: {
      id,
      username: id,
      displayName: id,
      role: 'user',
      status: 'active',
    },
    source: 'daemon',
  })
}

function agentInput(name: string, patch: Partial<CreateAgent> = {}): CreateAgent {
  return {
    name,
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
    ...patch,
  }
}

describe('RFC-228 Agent resource integrity', () => {
  let db: DbClient

  beforeEach(() => {
    db = createInMemoryDb()
  })

  test('create rejects a missing managed Skill but keeps project Skills repo-local', async () => {
    await expect(
      createAgent(
        db,
        agentInput('broken', {
          skills: [{ kind: 'managed', skillId: 'missing-skill' }],
        }),
      ),
    ).rejects.toMatchObject({
      code: 'agent-resources-invalid',
      details: { issues: [{ code: 'skill-not-found', refKind: 'skill', direct: true }] },
    })

    const projectAgent = await createAgent(
      db,
      agentInput('project-skill', {
        skills: [{ kind: 'project', name: 'repo-local-skill' }],
      }),
    )
    expect(projectAgent.skills).toEqual([{ kind: 'project', name: 'repo-local-skill' }])
  })

  test('a broken dependent Agent prevents saving a new root Agent', async () => {
    const child = await createAgent(db, agentInput('child'))
    await patchAgentFixture(
      db,
      { id: child.id },
      {
        skills: JSON.stringify([{ kind: 'managed', skillId: 'missing-in-child' }]),
      },
    )

    await expect(
      createAgent(db, agentInput('parent', { dependsOn: [child.id] })),
    ).rejects.toMatchObject({
      code: 'agent-resources-invalid',
      details: { issues: [{ code: 'skill-not-found', refKind: 'skill', direct: false }] },
    })
  })

  test('status shows names, masks hidden rows, and marks deleted rows without using the id as a name', async () => {
    const resourceInventory = composeDatabaseAgentResourceInventorySource({
      db,
      authorization: composeResourceCatalogFor({
        aclContributions: composeResourceAclContributions(),
        accounts: createAccountDirectoryReads,
        db,
      }).authorization,
    })
    const viewer = await createUser(db, {
      username: 'viewer',
      displayName: 'Viewer',
      role: 'user',
      password: 'longEnoughPassword',
    })
    const identityAccess = createIdentityAccessRuntime({
      runtimeTests: composeDisabledOwnerRuntimeTests(),
      db,
    })
    const admitted = await admitTestDirectAuthority(identityAccess.directAuthority, {
      userId: viewer.id,
      source: 'session',
    })
    if (admitted === null) throw new Error('viewer direct authority was not admitted')
    const authority = admitted.actor
    const mcp = await createMcpFixture(
      db,
      {
        name: 'docs-server',
        description: '',
        type: 'local',
        config: { command: ['docs-server'] },
        enabled: true,
      },
      { ownerUserId: 'other-owner' },
    )
    const { mcps } = tablesOf(db)
    await db.update(mcps).set({ visibility: 'public' }).where(eq(mcps.id, mcp.id))
    const root = await createAgent(db, agentInput('root', { mcp: [mcp.id] }))

    const visible = await getAgentResourceStatus(resourceInventory, authority, root)
    expect(visible).toMatchObject({
      ok: true,
      references: [{ kind: 'mcp', refId: mcp.id, name: 'docs-server', state: 'available' }],
    })

    await db.update(mcps).set({ visibility: 'private' }).where(eq(mcps.id, mcp.id))
    const hidden = await getAgentResourceStatus(resourceInventory, authority, root)
    expect(hidden).toMatchObject({
      ok: true,
      references: [{ kind: 'mcp', refId: mcp.id, name: null, state: 'hidden' }],
    })

    await db.delete(mcps).where(eq(mcps.id, mcp.id))
    const missing = await getAgentResourceStatus(resourceInventory, authority, root)
    expect(missing).toMatchObject({
      ok: false,
      references: [{ kind: 'mcp', refId: mcp.id, name: null, state: 'missing' }],
      issues: [{ code: 'mcp-not-found', state: 'missing', refName: null }],
    })
  })

  test('workflow and workgroup launch reject a stale member closure before host/task creation', async () => {
    const viewer = actor()
    await createRuntime(runtimeRegistryPersistence(db), {
      name: VALID_RUNTIME,
      protocol: 'opencode',
      model: 'openai/gpt-5.6',
    })
    const mcp = await createMcpFixture(
      db,
      {
        name: 'required-mcp',
        description: '',
        type: 'local',
        config: { command: ['required-mcp'] },
        enabled: true,
      },
      { ownerUserId: viewer.user.id, actor: viewer },
    )
    const member = await createAgent(
      db,
      agentInput('member', { runtime: VALID_RUNTIME, mcp: [mcp.id] }),
      { ownerUserId: viewer.user.id, actor: viewer },
    )
    const definition: CreateWorkflow['definition'] = {
      $schema_version: 4,
      inputs: [],
      nodes: [
        {
          id: 'member-node',
          kind: 'agent-single',
          agentId: member.id,
          agentName: member.name,
          promptTemplate: 'work',
        },
      ],
      edges: [],
    }
    const workflow = await createWorkflow(
      db,
      {
        name: 'resource-gated-workflow',
        description: '',
        definition,
      },
      { ownerUserId: viewer.user.id, actor: viewer },
    )
    const group = await createWorkgroup(
      db,
      CreateWorkgroupSchema.parse({
        name: 'resource-gated-group',
        description: '',
        instructions: '',
        mode: 'free_collab',
        members: [
          {
            memberType: 'agent',
            agentId: member.id,
            displayName: 'member',
            roleDesc: '',
          },
        ],
      }),
      { ownerUserId: viewer.user.id, actor: viewer },
    )

    const { mcps } = tablesOf(db)
    await db.delete(mcps).where(eq(mcps.id, mcp.id))

    await expect(assertWorkflowLaunchable(db, viewer, workflow.id)).rejects.toMatchObject({
      code: 'workflow-invalid',
      details: {
        issues: expect.arrayContaining([expect.objectContaining({ code: 'mcp-not-found' })]),
      },
    })
    await expect(
      launchWorkgroupTaskViaParticipant(
        createTestTaskExecutionLaunchParticipant({
          db,
          // 资源完整性门在**参与者的工作组臂**里，早于内核碰工作区——这条路径一次都用不到它。
          appHome: '/unused-before-resource-gate',
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          runConfig: { defaultRuntime: VALID_RUNTIME },
        }),
        db,
        viewer,
        group.id,
        { name: 'blocked run', goal: 'work', scratch: true },
      ),
    ).rejects.toMatchObject({
      code: 'agent-resources-invalid',
      details: { issues: [{ code: 'mcp-not-found', refKind: 'mcp' }] },
    })
    expect(await getWorkflow(db, TASK_DEFINITION_HOSTS.workgroup.id)).toBeNull()
  })
})
