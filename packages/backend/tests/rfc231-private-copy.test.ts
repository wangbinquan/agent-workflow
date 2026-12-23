// RFC-231 — user resources default private and Workflow/Workgroup copies are
// exact, actor-owned, reference-safe snapshots.

import {
  patchAgentFixture,
  readAgentFixtures,
  readWorkflowFixtures,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  CreateMcpSchema,
  CreateWorkgroupSchema,
  RESOURCE_DISPLAY_NAME_MAX,
  RESOURCE_DISPLAY_NAME_RE,
  serializeWorkflowDefinitionStorageV1,
  type AclResourceType,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import { buildActor, type Actor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { AuthorityClaimRegistry } from '../src/modules/identity-access/application/operationContext'
import { composeMcpCatalog } from '../src/modules/resource-catalog/composition/mcpOperations'
import { composeResourceCatalogFor } from '../src/modules/resource-catalog/composition/providerResourceCatalog'
import {
  composePluginServiceBindingForTest,
  createPlugin,
  type PluginServiceBinding,
} from './helpers/pluginServiceBinding'
import { resetNpmProbeCacheForTests } from '../src/modules/resource-catalog/infrastructure/local/filePluginInstallation'
import { ResourceOperationCoordinator } from '../src/modules/resource-catalog/infrastructure/resourceOperationCoordinator'
import {
  createMcpForTest as createMcp,
  type McpCatalogTestBinding as McpServiceBinding,
} from './helpers/mcpServiceBinding'
import { nextResourceCopyName } from '../src/modules/resource-catalog/domain/resourceCopyName'
import { createManagedSkill } from '../src/modules/resource-catalog/infrastructure/legacy/skill'
import { getWorkflow } from '../src/modules/resource-catalog/infrastructure/legacy/workflow'
import { workflowRevisionOf } from '../src/modules/resource-catalog/infrastructure/workflowPersistence'
import { workgroupRevisionOf } from '../src/modules/resource-catalog/infrastructure/workgroupPersistence'
import {
  createAgent,
  copyWorkflow,
  createWorkflow,
  copyWorkgroup,
  createWorkgroup,
} from './helpers/model/resourceWrites'
import { QUIET_ACL_CHANGE_NOTICE } from './helpers/webSocketRevalidation'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const BACKEND_SRC = resolve(import.meta.dir, '..', 'src')
const FAKE_NPM = resolve(import.meta.dir, 'fixtures', 'fake-npm.ts')
const EMPTY_DEFINITION: WorkflowDefinition = {
  $schema_version: 4,
  inputs: [],
  nodes: [],
  edges: [],
}

function actor(id: string): Actor {
  return buildActor({
    source: 'session',
    user: {
      id,
      username: id,
      displayName: id,
      role: 'user',
      status: 'active',
    },
  })
}

async function seedUsers(db: PersistenceDb, ids: readonly string[]): Promise<void> {
  const now = Date.now()
  const { users } = tablesOf(db)
  await db.insert(users).values(
    ids.map((id) => ({
      id,
      username: id,
      displayName: id,
      role: 'user' as const,
      status: 'active' as const,
      createdAt: now,
      updatedAt: now,
    })),
  )
}

async function grant(
  db: PersistenceDb,
  type: AclResourceType,
  resourceId: string,
  userId: string,
): Promise<void> {
  const { resourceGrants } = tablesOf(db)
  await insertOne(db, resourceGrants, {
    resourceType: type,
    resourceId,
    userId,
    addedBy: 'alice',
    addedAt: Date.now(),
  })
}

function mcpBinding(db: PersistenceDb, principal: Actor): McpServiceBinding {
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
    { userId: principal.user.id, source: principal.source },
    { ...principal, userId: principal.user.id },
  ).actor
  return Object.freeze({ catalog, authority })
}

function pluginBinding(
  db: PersistenceDb,
  principal: Actor,
  pluginsDir: string,
): PluginServiceBinding {
  return composePluginServiceBindingForTest(db, {
    actor: principal,
    pluginsDir,
    npmBin: FAKE_NPM,
  })
}

const AGENT_INPUT = {
  description: '',
  outputs: [] as string[],
  syncOutputsOnIterate: true,
  permission: {},
  skills: [],
  dependsOn: [] as string[],
  mcp: [] as string[],
  plugins: [] as string[],
  frontmatterExtra: {},
  bodyMd: '',
}

describe('RFC-231 copy-name allocator', () => {
  test('increments copy chains, skips occupied names, normalizes legacy names and truncates safely', () => {
    expect(nextResourceCopyName('flow', [], 'workflow')).toBe('flow-copy')
    expect(nextResourceCopyName('flow-copy', [], 'workflow')).toBe('flow-copy-2')
    expect(nextResourceCopyName('flow-copy-2', [], 'workflow')).toBe('flow-copy-3')
    expect(
      nextResourceCopyName('flow', ['flow-copy', 'flow-copy-2', 'flow-copy-4'], 'workflow'),
    ).toBe('flow-copy-3')
    // RFC-264 EXPLICIT RE-JUDGEMENT of two assertions that used to read
    // `'legacy-flow-copy'` and `'workgroup-copy'`: names are no longer folded
    // to a lowercase ASCII slug, so a copy keeps the source's own characters
    // instead of collapsing to the bare fallback.
    expect(nextResourceCopyName('Legacy Flow / 中文', [], 'workflow')).toBe(
      'Legacy Flow / 中文-copy',
    )
    expect(nextResourceCopyName('中文', [], 'workgroup')).toBe('中文-copy')

    const long = nextResourceCopyName('a'.repeat(128), [], 'workflow')
    expect(long).toHaveLength(128)
    expect(long.endsWith('-copy')).toBe(true)
  })
})

// RFC-264 — copy names for human-readable (Chinese) resource names.
// The `-copy` suffix family stays ASCII; everything before it is the source's
// own text. The truncation case is a REGRESSION LOCK for a real bug the old
// ASCII-only charset hid: `String.prototype.slice` cuts UTF-16 units, so
// truncating an emoji/extension-B name split a surrogate pair into a lone
// surrogate, which the RFC-264 rule rejects — i.e. "copy" would 500.
describe('RFC-264 copy names keep their script', () => {
  test('Chinese names copy and chain without collapsing to the fallback', () => {
    expect(nextResourceCopyName('代码审计流水线', [], 'workflow')).toBe('代码审计流水线-copy')
    expect(nextResourceCopyName('代码审计流水线-copy', [], 'workflow')).toBe(
      '代码审计流水线-copy-2',
    )
    expect(nextResourceCopyName('代码审计流水线', ['代码审计流水线-copy'], 'workflow')).toBe(
      '代码审计流水线-copy-2',
    )
    expect(nextResourceCopyName('审计 Pipeline v2', [], 'workgroup')).toBe('审计 Pipeline v2-copy')
  })

  test('the source name is folded before it becomes a copy base', () => {
    expect(nextResourceCopyName('代码审计 ', [], 'workflow')).toBe('代码审计-copy')
    expect(nextResourceCopyName('审计　流程', [], 'workflow')).toBe('审计 流程-copy')
  })

  test('an all-punctuation name still falls back instead of producing a bare suffix', () => {
    expect(nextResourceCopyName('---', [], 'workflow')).toBe('workflow-copy')
    expect(nextResourceCopyName('   ', [], 'workgroup')).toBe('workgroup-copy')
  })

  test('truncation cuts CODE POINTS — never half of a surrogate pair', () => {
    const astral = '🎯'.repeat(RESOURCE_DISPLAY_NAME_MAX)
    const copied = nextResourceCopyName(astral, [], 'workflow')
    expect([...copied].length).toBeLessThanOrEqual(RESOURCE_DISPLAY_NAME_MAX)
    expect(copied.endsWith('-copy')).toBe(true)
    // The whole point: the result must still be a LEGAL name.
    expect(RESOURCE_DISPLAY_NAME_RE.test(copied)).toBe(true)
    expect(/\p{Cs}/u.test(copied)).toBe(false)
  })

  test('long Chinese names truncate to the code-point bound and stay legal', () => {
    const long = '审'.repeat(RESOURCE_DISPLAY_NAME_MAX)
    const copied = nextResourceCopyName(long, [], 'workflow')
    expect([...copied].length).toBe(RESOURCE_DISPLAY_NAME_MAX)
    expect(RESOURCE_DISPLAY_NAME_RE.test(copied)).toBe(true)
  })
})

describeEachProvider('RFC-231 private create invariant', (harness) => {
  test('all six canonical create services stamp owner/private/revision 0', async () => {
    const db = harness.db
    await seedUsers(db, ['alice'])
    const alice = actor('alice')
    const appHome = await mkdtemp(join(tmpdir(), 'rfc231-private-'))
    resetNpmProbeCacheForTests()
    scopedEnv.set('FAKE_NPM_MODE', 'success')
    try {
      const createdAgent = await createAgent(
        db,
        { name: 'private-agent', ...AGENT_INPUT },
        { ownerUserId: 'alice', actor: alice },
      )
      const createdSkill = await createManagedSkill(
        db,
        { appHome },
        {
          name: 'private-skill',
          description: '',
          bodyMd: '',
          frontmatterExtra: {},
        },
        { ownerUserId: 'alice', actor: alice },
      )
      const createdMcp = await createMcp(
        mcpBinding(db, alice),
        CreateMcpSchema.parse({
          name: 'private-mcp',
          description: '',
          type: 'local',
          config: { command: ['printf'] },
        }),
      )
      const createdPlugin = await createPlugin(pluginBinding(db, alice, join(appHome, 'plugins')), {
        name: 'private-plugin',
        spec: 'private-plugin@1',
      })
      const createdWorkflow = await createWorkflow(
        db,
        { name: 'private-workflow', description: '', definition: EMPTY_DEFINITION },
        { ownerUserId: 'alice', actor: alice },
      )
      const createdWorkgroup = await createWorkgroup(
        db,
        CreateWorkgroupSchema.parse({
          name: 'private-workgroup',
          mode: 'free_collab',
          members: [],
        }),
        { ownerUserId: 'alice', actor: alice },
      )

      const { mcps, plugins, workgroups } = tablesOf(db),
        { skills } = tablesOf(db)
      const rows = [
        (await readAgentFixtures(db, { id: createdAgent.id }))[0],
        (await db.select().from(skills).where(eq(skills.id, createdSkill.id)))[0],
        (await db.select().from(mcps).where(eq(mcps.id, createdMcp.id)))[0],
        (await db.select().from(plugins).where(eq(plugins.id, createdPlugin.id)))[0],
        (await readWorkflowFixtures(db, { id: createdWorkflow.id }))[0],
        (await db.select().from(workgroups).where(eq(workgroups.id, createdWorkgroup.id)))[0],
      ]
      for (const row of rows) {
        expect(row).toMatchObject({
          ownerUserId: 'alice',
          visibility: 'private',
          aclRevision: 0,
        })
      }
    } finally {
      scopedEnv.unset('FAKE_NPM_MODE')
      await rm(appHome, { recursive: true, force: true })
    }
  })

  test('actor-backed creates derive owner from the exact admitted authority', async () => {
    const db = harness.db
    await seedUsers(db, ['alice', 'bob'])
    const created = await createMcp(
      mcpBinding(db, actor('bob')),
      CreateMcpSchema.parse({
        name: 'authority-owned',
        type: 'local',
        config: { command: ['printf'] },
      }),
    )
    const { mcps } = tablesOf(db)
    expect((await db.select().from(mcps).where(eq(mcps.id, created.id)))[0]?.ownerUserId).toBe(
      'bob',
    )
  })

  test('workflow create rechecks the actor reference gate after public access is tightened', async () => {
    const db = harness.db
    await seedUsers(db, ['alice', 'target-owner'])
    const owner = actor('target-owner')
    const target = await createAgent(
      db,
      { name: 'tightened-agent', ...AGENT_INPUT },
      { ownerUserId: 'target-owner', actor: owner },
    )
    await patchAgentFixture(db, { id: target.id }, { visibility: 'public' })

    await expect(
      createWorkflow(
        db,
        {
          name: 'dynamic-save-race',
          description: '',
          definition: {
            $schema_version: 4,
            inputs: [],
            nodes: [
              {
                id: 'agent-node',
                kind: 'agent-single',
                agentId: target.id,
                agentName: target.name,
              },
            ],
            edges: [],
          },
        },
        {
          ownerUserId: 'alice',
          actor: actor('alice'),
          beforeWriteTransaction: async () => {
            await patchAgentFixture(db, { id: target.id }, { visibility: 'private' })
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'acl-missing-refs' })
    expect((await readWorkflowFixtures(db, { name: 'dynamic-save-race' }))[0]).toBe(undefined)
  })

  test('production writer inventory stays classified as user-private or builtin-public', async () => {
    const expectedInserts: Record<string, Record<string, number>> = {
      // RFC-401 T6 (G5): the legacy agent writer is deleted; the agent write program inserts the row for the
      // one agent write participant.
      agents: { 'modules/resource-catalog/infrastructure/agentReferenceWrite.ts': 1 },
      // RFC-401 T5: ordinary create, ZIP, Intent and packages insert skill rows through the one
      // skill write participant (the two reserve-writers in skill.ts were removed).
      skills: { 'modules/resource-catalog/infrastructure/skillMutationParticipant.ts': 1 },
      // RFC-359 W12: repositories and package arms delegate the concrete inserts
      // to their shared persistence atoms. Keep the forwarding repositories scanned.
      mcps: { 'modules/resource-catalog/infrastructure/mcpPersistence.ts': 1 },
      plugins: { 'modules/resource-catalog/infrastructure/pluginPersistence.ts': 1 },
      workflows: {
        // RFC-395 II-a A5: the existing catalog writer moved into one definition participant.
        'modules/resource-catalog/infrastructure/workflowDefinitionWrite.ts': 1,
      },
      workgroups: {
        // RFC-401 A3b: ordinary create / copy, Intent and packages insert through the one workgroup participant.
        'modules/resource-catalog/infrastructure/workgroupMutationParticipant.ts': 1,
      },
    }
    const sourceFiles = [
      'modules/resource-catalog/infrastructure/agentReferenceWrite.ts',
      'modules/resource-catalog/infrastructure/agentMutationParticipant.ts',
      'modules/resource-catalog/infrastructure/agentPersistence.ts',
      'modules/resource-catalog/infrastructure/legacy/agent.ts',
      'modules/resource-catalog/infrastructure/legacy/skill.ts',
      'modules/resource-catalog/infrastructure/mcpRepository.ts',
      'modules/resource-catalog/infrastructure/pluginRepository.ts',
      'modules/resource-catalog/infrastructure/mcpPersistence.ts',
      'modules/resource-catalog/infrastructure/pluginPersistence.ts',
      'modules/resource-catalog/infrastructure/workflowMutationParticipant.ts',
      'modules/resource-catalog/infrastructure/workflowDefinitionWrite.ts',
      'modules/resource-catalog/infrastructure/workgroupMutationParticipant.ts',
      'modules/resource-catalog/infrastructure/skillMutationParticipant.ts',
    ]
    const sources = new Map(
      await Promise.all(
        sourceFiles.map(
          async (file) => [file, await readFile(join(BACKEND_SRC, file), 'utf8')] as const,
        ),
      ),
    )

    for (const [table, expected] of Object.entries(expectedInserts)) {
      const actual: Record<string, number> = {}
      const pattern = new RegExp(
        `(?:\\.insert\\s*\\(\\s*${table}\\s*\\)|insertOne\\s*\\([^,]+,\\s*${table}\\s*,)`,
        'g',
      )
      for (const [file, source] of sources) {
        const count = source.match(pattern)?.length ?? 0
        if (count > 0) actual[file] = count
      }
      expect(actual).toEqual(expected)
    }
    for (const file of ['modules/resource-catalog/infrastructure/skillMutationParticipant.ts']) {
      expect(sources.get(file)).toContain('initialPrivateResourceAcl')
    }
    // RFC-401 T6 (G5): agents and workflows are stamped by their write participants — the creator owns a
    // private row; the framework's system writes are builtin and public.
    expect(
      sources.get('modules/resource-catalog/infrastructure/agentMutationParticipant.ts'),
    ).toContain("{ ownerUserId: owner.userId, visibility: 'public', builtin: true }")
    expect(sources.get('modules/resource-catalog/infrastructure/agentPersistence.ts')).toContain(
      "visibility: 'private',",
    )
    expect(
      sources.get('modules/resource-catalog/infrastructure/workflowMutationParticipant.ts'),
    ).toContain(
      "{ ownerUserId: owner.actor.user.id, visibility: 'private' as const, builtin: false }",
    )
    for (const file of [
      'modules/resource-catalog/application/mcps/mcpApplication.ts',
      'modules/resource-catalog/application/plugins/pluginApplication.ts',
    ]) {
      expect(await readFile(join(BACKEND_SRC, file), 'utf8')).toContain(
        'initialPrivateResourceAcl(authority.user.id)',
      )
    }
    // RFC-401 A3b: the participant stamps the creator as owner and the row private.
    const workgroupParticipant = sources.get(
      'modules/resource-catalog/infrastructure/workgroupMutationParticipant.ts',
    )
    expect(workgroupParticipant).toContain('ownerUserId: actor.user.id')
    expect(workgroupParticipant).toContain("visibility: 'private'")
    // RFC-395 II-a A2: the workgroup host is a definition constant, no catalog seed remains.
    expect(
      sources.get('modules/resource-catalog/infrastructure/workflowMutationParticipant.ts'),
    ).toContain("{ ownerUserId: owner.userId, visibility: 'public' as const, builtin: true }")
    const hostLaunch = await readFile(
      join(
        BACKEND_SRC,
        // RFC-557: the workgroup launch resources moved into resource-catalog.
        'modules/resource-catalog/infrastructure/workgroupLaunchResourceOperations.ts',
      ),
      'utf8',
    )
    expect(hostLaunch).not.toContain('ensureWorkgroupHostWorkflow')
    expect(
      sources.get('modules/resource-catalog/infrastructure/workflowMutationParticipant.ts'),
    ).toContain('createWorkflowDefinitionWriteParticipant(transaction).insert(')
    // RFC-359 W4-D19b：房间的「另存为工作流」不再自己 insert(workflows)，改为把提交递给
    // 工作流目录的 create 操作（RFC-504 起是 application 的 `createWorkgroupTaskRoomDynamicWorkflow`）。归属判定因此
    // 收进上面那条 workflow 写入参与者的断言（RFC-401 T6 前是 `legacy/workflow.ts`），不再单列。
    expect(
      await readFile(
        join(
          BACKEND_SRC,
          'modules/resource-catalog/application/workgroups/taskRoomCollaborators.ts',
        ),
        'utf8',
      ),
    ).toContain('input.workflows.invoke(authority as never')
  })
})

describeEachProvider('RFC-231 Workflow exact copy', (harness) => {
  test('a viewer becomes private owner, all refs are re-authorized, and names increment', async () => {
    const db = harness.db
    await seedUsers(db, ['alice', 'bob'])
    const alice = actor('alice')
    const bob = actor('bob')
    const sourceAgent = await createAgent(
      db,
      { name: 'source-agent', ...AGENT_INPUT },
      { ownerUserId: 'alice', actor: alice },
    )
    const source = await createWorkflow(
      db,
      {
        name: 'secure-flow',
        description: 'copy every editable byte',
        definition: {
          $schema_version: 4,
          inputs: [],
          nodes: [
            {
              id: 'agent-node',
              kind: 'agent-single',
              agentId: sourceAgent.id,
              agentName: sourceAgent.name,
            },
          ],
          edges: [],
        },
      },
      { ownerUserId: 'alice', actor: alice },
    )
    await grant(db, 'workflow', source.id, 'bob')
    const request = {
      expectedVersion: source.version,
      expectedSnapshotHash: source.snapshotHash,
    }
    const { resourceGrants } = tablesOf(db)
    const countBefore = (
      await readWorkflowFixtures(db).then((rows) => rows.map((row) => ({ id: row.id })))
    ).length

    await expect(copyWorkflow(db, source.id, request, bob)).rejects.toMatchObject({
      code: 'acl-missing-refs',
    })
    expect(
      await readWorkflowFixtures(db).then((rows) => rows.map((row) => ({ id: row.id }))),
    ).toHaveLength(countBefore)

    await grant(db, 'agent', sourceAgent.id, 'bob')
    const first = await copyWorkflow(db, source.id, request, bob)
    expect(first).toMatchObject({
      name: 'secure-flow-copy',
      description: source.description,
      ownerUserId: 'bob',
      visibility: 'private',
      version: 1,
      builtin: false,
      definition: source.definition,
    })
    expect(first.id).not.toBe(source.id)
    expect(
      await db.select().from(resourceGrants).where(eq(resourceGrants.resourceId, first.id)),
    ).toEqual([])
    expect((await readWorkflowFixtures(db, { id: first.id }))[0]?.aclRevision).toBe(0)

    const firstRevision = workflowRevisionOf(first)
    const second = await copyWorkflow(
      db,
      first.id,
      {
        expectedVersion: firstRevision.version,
        expectedSnapshotHash: firstRevision.snapshotHash,
      },
      bob,
    )
    expect(second.name).toBe('secure-flow-copy-2')
    const third = await copyWorkflow(db, source.id, request, bob)
    expect(third.name).toBe('secure-flow-copy-3')
  })

  // RFC-401 T6 (proposal G5): the legacy test-only copy writer is deleted; the copy runs the production
  // catalog operation, and its corrupt-source ordering case went with the legacy writer.
  test('stale revisions fail and legacy names become create-safe', async () => {
    const db = harness.db
    await seedUsers(db, ['alice', 'bob'])
    const bob = actor('bob')
    const legacyId = ulid()
    await workflowFixture(db, {
      id: legacyId,
      name: 'Legacy Flow / 中文',
      description: 'legacy',
      definition: serializeWorkflowDefinitionStorageV1(EMPTY_DEFINITION),
      ownerUserId: 'alice',
      visibility: 'public',
    })

    const legacy = await getWorkflow(db, legacyId)
    expect(legacy).not.toBeNull()
    const revision = workflowRevisionOf(legacy!)
    await expect(
      copyWorkflow(
        db,
        legacyId,
        {
          expectedVersion: revision.version + 1,
          expectedSnapshotHash: revision.snapshotHash,
        },
        bob,
      ),
    ).rejects.toMatchObject({ code: 'resource-operation-stale' })
    const copied = await copyWorkflow(
      db,
      legacyId,
      {
        expectedVersion: revision.version,
        expectedSnapshotHash: revision.snapshotHash,
      },
      bob,
    )
    // RFC-264 EXPLICIT RE-JUDGEMENT (was 'legacy-flow-copy'): a copy no longer
    // slug-folds the source name, so a legacy free-form row copies verbatim
    // plus the ASCII `-copy` suffix. Still create-safe, which is what this
    // assertion has always been about.
    expect(copied.name).toBe('Legacy Flow / 中文-copy')
  })
})

describeEachProvider('RFC-231 Workgroup exact copy', (harness) => {
  test('roster ids are reminted, canonical labels refreshed, and human activity is fenced', async () => {
    const db = harness.db
    await seedUsers(db, ['alice', 'bob', 'reviewer'])
    const alice = actor('alice')
    const bob = actor('bob')
    const sourceAgent = await createAgent(
      db,
      { name: 'roster-agent', ...AGENT_INPUT },
      { ownerUserId: 'alice', actor: alice },
    )
    const source = await createWorkgroup(
      db,
      CreateWorkgroupSchema.parse({
        name: 'review-squad',
        description: 'same description',
        instructions: 'same charter',
        mode: 'leader_worker',
        leaderDisplayName: 'lead',
        switches: { shareOutputs: true, directMessages: true, blackboard: true },
        maxRounds: 7,
        completionGate: true,
        clarifyBudget: 4,
        fanOut: true,
        members: [
          {
            memberType: 'agent',
            agentId: sourceAgent.id,
            displayName: 'lead',
            roleDesc: 'coordinate',
          },
          {
            memberType: 'human',
            userId: 'reviewer',
            displayName: 'reviewer',
            roleDesc: 'review',
          },
        ],
      }),
      { ownerUserId: 'alice', actor: alice },
    )
    await grant(db, 'workgroup', source.id, 'bob')
    const sourceRevision = workgroupRevisionOf(source)
    const request = {
      expectedVersion: sourceRevision.version,
      expectedSnapshotHash: sourceRevision.snapshotHash,
    }
    const { workgroups, resourceGrants, workgroupMembers, users } = tablesOf(db)
    const countBefore = (await db.select({ id: workgroups.id }).from(workgroups)).length

    await expect(copyWorkgroup(db, source.id, request, bob)).rejects.toMatchObject({
      code: 'acl-missing-refs',
    })
    expect(await db.select({ id: workgroups.id }).from(workgroups)).toHaveLength(countBefore)

    await grant(db, 'agent', sourceAgent.id, 'bob')
    await patchAgentFixture(db, { id: sourceAgent.id }, { name: 'roster-agent-renamed' })

    const copied = await copyWorkgroup(db, source.id, request, bob)
    expect(copied).toMatchObject({
      name: 'review-squad-copy',
      description: source.description,
      instructions: source.instructions,
      mode: source.mode,
      switches: source.switches,
      maxRounds: source.maxRounds,
      completionGate: source.completionGate,
      clarifyBudget: source.clarifyBudget,
      fanOut: source.fanOut,
      ownerUserId: 'bob',
      visibility: 'private',
      version: 1,
    })
    expect(copied.members.map((member) => member.id)).not.toEqual(
      source.members.map((member) => member.id),
    )
    expect(copied.members.find((member) => member.memberType === 'agent')?.agentName).toBe(
      'roster-agent-renamed',
    )
    expect(copied.leaderMemberId).not.toBe(source.leaderMemberId)
    expect(copied.members.find((member) => member.id === copied.leaderMemberId)?.displayName).toBe(
      'lead',
    )
    expect(
      await db.select().from(resourceGrants).where(eq(resourceGrants.resourceId, copied.id)),
    ).toEqual([])
    expect(
      (await db.select().from(workgroups).where(eq(workgroups.id, copied.id)))[0]?.aclRevision,
    ).toBe(0)
    expect(
      await db.select().from(workgroupMembers).where(eq(workgroupMembers.workgroupId, copied.id)),
    ).toHaveLength(source.members.length)

    await expect(
      copyWorkgroup(db, source.id, { ...request, expectedSnapshotHash: '0'.repeat(64) }, bob),
    ).rejects.toMatchObject({ code: 'resource-operation-stale' })

    await db.update(users).set({ status: 'disabled' }).where(eq(users.id, 'reviewer'))
    await expect(copyWorkgroup(db, source.id, request, bob)).rejects.toMatchObject({
      code: 'workgroup-member-user-invalid',
    })
  })
})
