// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-342 / RFC-294 P0-A — Memory scope moves are a dedicated OCC command.
//
// These tests lock the command boundary, old+new scope authorization, durable
// event atomicity, mutation races, and the eventual prompt-injection audience.

import { agentFixture, readWorkflowFixtures, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { MemoryWsMessage } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  createIdentityAccessRuntime,
  type IdentityAccessRuntime,
} from '../src/modules/identity-access/composition'
import type { CommandContext } from '../src/modules/identity-access/public/participants'
import { admittedCommandContext } from './helpers/identityAccessAuthority'
import {
  composeMemoryCatalogOperations,
  type MemoryCatalogTestHooks,
} from '../src/modules/memory/infrastructure/memoryCatalogOperations'
import type { MemoryCatalogOperations } from '../src/modules/memory/public/operations'
import { memoryCatalogOf } from './helpers/memoryCatalog'
import { loadInjectableMemories } from '../src/modules/memory/application/injection/injectMemory'
import { sqliteMemoryInjectionStore } from './helpers/memoryInjection'
import { createUser } from './helpers/userFixture'
import { createMemoriesRealtimeTopic } from '../src/modules/memory/composition'
import {
  TEST_REPOSITORY_SCOPE_AUTHORIZATION,
  TEST_RESOURCE_SCOPE_AUTHORIZATION,
} from './helpers/resourceScopeAuthority'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
const NOW = 1_789_747_212_066
// RFC-668: the catalogs below publish on the topic they are handed; each case starts with a fresh one.
let memoryTopic = createMemoriesRealtimeTopic()

function moveMemory(
  db: PersistenceDb,
  contexts: IdentityAccessRuntime['contexts'],
  context: CommandContext,
  id: string,
  input: Parameters<MemoryCatalogOperations['commands']['move']>[2],
  hooks?: MemoryCatalogTestHooks,
) {
  // RFC-359 W4-D4：目录只有一份实现；scope 的资源访问由 resource-catalog 的中立 participant 回答，
  // repo / repo_group 的存在性与管理权由 source-control 的中立 participant 回答（判据与迁移前逐字相同）。
  return composeMemoryCatalogOperations({
    realtime: memoryTopic,
    accounts: createAccountDirectoryReads,
    db,
    contexts,
    authorization: TEST_RESOURCE_SCOPE_AUTHORIZATION,
    repositoryScopes: TEST_REPOSITORY_SCOPE_AUTHORIZATION,
    ...(hooks === undefined ? {} : { testHooks: hooks }),
  }).commands.move(context, id, input)
}

function captureBroadcasts(): { messages: MemoryWsMessage[]; stop: () => void } {
  const messages: MemoryWsMessage[] = []
  const stop = memoryTopic.subscribe(memoryTopic.key, (message) => messages.push(message))
  return { messages, stop }
}

describeEachProvider('RFC-342 memory scope move correctness', (harness) => {
  let db: PersistenceDb
  let identityAccess: IdentityAccessRuntime
  let contexts: IdentityAccessRuntime['contexts']
  let ownerId = ''
  let otherOwnerId = ''
  let editorId = ''
  let readerId = ''
  let managerId = ''
  let agentId = ''
  let workflowId = ''
  let foreignWorkflowId = ''
  let repoId = ''
  let repoGroupId = ''

  beforeEach(async () => {
    db = harness.db
    identityAccess = createIdentityAccessRuntime({
      db,
      runtimeTests: composeDisabledOwnerRuntimeTests(),
    })
    contexts = identityAccess.contexts
    memoryTopic = createMemoriesRealtimeTopic()

    const makeUser = async (username: string, role: 'user' | 'manager'): Promise<string> =>
      (
        await createUser(db, {
          username,
          displayName: username,
          role,
          password: 'pw12345678',
        })
      ).id
    ownerId = await makeUser('move-owner', 'user')
    otherOwnerId = await makeUser('move-other-owner', 'user')
    editorId = await makeUser('move-editor', 'user')
    readerId = await makeUser('move-reader', 'user')
    managerId = await makeUser('move-manager', 'manager')

    agentId = ulid()
    workflowId = ulid()
    foreignWorkflowId = ulid()
    repoId = ulid()
    repoGroupId = ulid()
    const { cachedRepos, repoGroups, resourceGrants } = tablesOf(db)
    await agentFixture(db, {
      id: agentId,
      name: `rfc342-agent-${agentId.slice(-6)}`,
      description: '',
      ownerUserId: ownerId,
      visibility: 'private',
      aclRevision: 0,
      createdAt: NOW,
      updatedAt: NOW,
    })
    await workflowFixture(db, [
      {
        id: workflowId,
        name: `rfc342-workflow-${workflowId.slice(-6)}`,
        description: '',
        definition: JSON.stringify({ $schema_version: 2, inputs: [], nodes: [], edges: [] }),
        version: 1,
        ownerUserId: ownerId,
        visibility: 'private',
        aclRevision: 0,
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: foreignWorkflowId,
        name: `rfc342-foreign-${foreignWorkflowId.slice(-6)}`,
        description: '',
        definition: JSON.stringify({ $schema_version: 2, inputs: [], nodes: [], edges: [] }),
        version: 1,
        ownerUserId: otherOwnerId,
        visibility: 'public',
        aclRevision: 0,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ])
    await insertOne(db, cachedRepos, {
      id: repoId,
      urlHash: repoId.slice(-8).toLowerCase(),
      urlRedacted: 'https://example.invalid/org/repo.git',
      localPath: `/tmp/rfc342-${repoId}`,
      defaultBranch: 'main',
      lastFetchedAt: NOW,
      createdAt: NOW,
    })
    await insertOne(db, repoGroups, {
      id: repoGroupId,
      name: `rfc342-group-${repoGroupId.slice(-6)}`,
      description: '',
      version: 1,
      createdByUserId: managerId,
      createdAt: NOW,
      updatedAt: NOW,
      schemaVersion: 1,
    })
    await db.insert(resourceGrants).values([
      {
        resourceType: 'agent',
        resourceId: agentId,
        userId: editorId,
        level: 'write',
        addedBy: ownerId,
        addedAt: NOW,
      },
      {
        resourceType: 'workflow',
        resourceId: workflowId,
        userId: editorId,
        level: 'write',
        addedBy: ownerId,
        addedAt: NOW,
      },
      {
        resourceType: 'agent',
        resourceId: agentId,
        userId: readerId,
        level: 'read',
        addedBy: ownerId,
        addedAt: NOW,
      },
      {
        resourceType: 'workflow',
        resourceId: workflowId,
        userId: readerId,
        level: 'write',
        addedBy: ownerId,
        addedAt: NOW,
      },
    ])
  })

  function contextFor(
    userId: string,
    source: 'session' | 'pat' = 'session',
  ): Promise<CommandContext> {
    return admittedCommandContext(identityAccess, { userId, source }, NOW)
  }

  async function candidateAt(
    scopeType: 'agent' | 'workflow' | 'repo' | 'repo_group' | 'global',
    scopeId: string | null,
  ) {
    return memoryCatalogOf(db, undefined, memoryTopic).commands.createManual({
      scopeType,
      scopeId,
      title: `move-${scopeType}`,
      bodyMd: `body-${scopeType}`,
    })
  }

  test('owner move atomically writes scope+version+durable event, then emits WS', async () => {
    const memory = await candidateAt('agent', agentId)
    const context = await contextFor(ownerId)
    const capture = captureBroadcasts()

    const result = await moveMemory(db, contexts, context, memory.id, {
      expectedVersion: memory.version,
      scopeType: 'workflow',
      scopeId: workflowId,
    })
    capture.stop()

    expect(result).toMatchObject({
      moved: true,
      memory: { scopeType: 'workflow', scopeId: workflowId, version: memory.version + 1 },
    })
    const { memoryScopeMoveEvents } = tablesOf(db)
    const events = await db
      .select()
      .from(memoryScopeMoveEvents)
      .where(eq(memoryScopeMoveEvents.memoryId, memory.id))
    expect(events).toEqual([
      expect.objectContaining({
        id: context.operationId,
        memoryId: memory.id,
        actorUserId: ownerId,
        actorSource: 'session',
        fromScopeType: 'agent',
        fromScopeId: agentId,
        toScopeType: 'workflow',
        toScopeId: workflowId,
        expectedVersion: memory.version,
        resultingVersion: memory.version + 1,
        correlationId: context.correlationId,
        occurredAt: NOW,
      }),
    ])
    expect(capture.messages.filter((message) => message.type === 'memory.updated')).toEqual([
      {
        type: 'memory.updated',
        memoryId: memory.id,
        changedFields: ['scopeType', 'scopeId'],
        version: memory.version + 1,
      },
    ])
  })

  test('old and destination scopes both require current write authority', async () => {
    const foreignDestination = await candidateAt('agent', agentId)
    await expect(
      moveMemory(db, contexts, await contextFor(ownerId), foreignDestination.id, {
        expectedVersion: foreignDestination.version,
        scopeType: 'workflow',
        scopeId: foreignWorkflowId,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'memory-scope-forbidden' }))

    const readOnlyCurrent = await candidateAt('agent', agentId)
    await expect(
      moveMemory(db, contexts, await contextFor(readerId), readOnlyCurrent.id, {
        expectedVersion: readOnlyCurrent.version,
        scopeType: 'workflow',
        scopeId: workflowId,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'memory-scope-forbidden' }))

    for (const memory of [foreignDestination, readOnlyCurrent]) {
      expect(
        (await memoryCatalogOf(db, undefined, memoryTopic).queries.getById(memory.id))?.memory,
      ).toMatchObject({
        scopeType: 'agent',
        scopeId: agentId,
        version: memory.version,
      })
    }
    const { memoryScopeMoveEvents } = tablesOf(db)
    expect(await db.select().from(memoryScopeMoveEvents)).toEqual([])
  })

  test('write grants permit agent→workflow, but ordinary users cannot cross to global', async () => {
    const granted = await candidateAt('agent', agentId)
    const moved = await moveMemory(db, contexts, await contextFor(editorId), granted.id, {
      expectedVersion: granted.version,
      scopeType: 'workflow',
      scopeId: workflowId,
    })
    expect(moved.memory).toMatchObject({ scopeType: 'workflow', scopeId: workflowId })

    const globalAttempt = await candidateAt('agent', agentId)
    await expect(
      moveMemory(db, contexts, await contextFor(ownerId), globalAttempt.id, {
        expectedVersion: globalAttempt.version,
        scopeType: 'global',
        scopeId: null,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'memory-scope-forbidden' }))
  })

  test('session bypass can move global→repo→repo_group, while the same account PAT cannot borrow bypass', async () => {
    const memory = await candidateAt('global', null)
    await expect(
      moveMemory(db, contexts, await contextFor(managerId, 'pat'), memory.id, {
        expectedVersion: memory.version,
        scopeType: 'repo',
        scopeId: repoId,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'memory-scope-forbidden' }))

    const result = await moveMemory(db, contexts, await contextFor(managerId), memory.id, {
      expectedVersion: memory.version,
      scopeType: 'repo',
      scopeId: repoId,
    })
    expect(result.memory).toMatchObject({ scopeType: 'repo', scopeId: repoId, version: 2 })

    const grouped = await moveMemory(db, contexts, await contextFor(managerId), memory.id, {
      expectedVersion: result.memory.version,
      scopeType: 'repo_group',
      scopeId: repoGroupId,
    })
    expect(grouped.memory).toMatchObject({
      scopeType: 'repo_group',
      scopeId: repoGroupId,
      version: 3,
    })
  })

  test('destination target must exist, including bypass-managed repo scope', async () => {
    const memory = await candidateAt('global', null)
    await expect(
      moveMemory(db, contexts, await contextFor(managerId), memory.id, {
        expectedVersion: memory.version,
        scopeType: 'repo',
        scopeId: 'missing-repo',
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'memory-scope-target-not-found' }))
  })

  test('stale memory revision and approved/archived states cannot move', async () => {
    const stale = await candidateAt('agent', agentId)
    await expect(
      moveMemory(db, contexts, await contextFor(ownerId), stale.id, {
        expectedVersion: stale.version + 1,
        scopeType: 'workflow',
        scopeId: workflowId,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'resource-operation-stale' }))

    const approved = await candidateAt('agent', agentId)
    await memoryCatalogOf(db, undefined, memoryTopic).commands.promote(
      approved.id,
      { action: 'approve' },
      ownerId,
    )
    await expect(
      moveMemory(db, contexts, await contextFor(ownerId), approved.id, {
        expectedVersion: approved.version,
        scopeType: 'workflow',
        scopeId: workflowId,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'memory-move-status-forbidden' }))

    const { memories } = tablesOf(db)
    await db.update(memories).set({ status: 'archived' }).where(eq(memories.id, approved.id))
    await expect(
      moveMemory(db, contexts, await contextFor(ownerId), approved.id, {
        expectedVersion: approved.version,
        scopeType: 'workflow',
        scopeId: workflowId,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'memory-move-status-forbidden' }))
  })

  test('same-scope no-op does not bump version, append event, or emit WS', async () => {
    const memory = await candidateAt('agent', agentId)
    const capture = captureBroadcasts()
    const result = await moveMemory(db, contexts, await contextFor(ownerId), memory.id, {
      expectedVersion: memory.version,
      scopeType: 'agent',
      scopeId: agentId,
    })
    capture.stop()
    expect(result).toMatchObject({ moved: false, memory: { version: memory.version } })
    const { memoryScopeMoveEvents } = tablesOf(db)
    expect(await db.select().from(memoryScopeMoveEvents)).toEqual([])
    expect(capture.messages.some((message) => message.type === 'memory.updated')).toBe(false)
  })

  test('target deletion between authorization and CAS rolls back target mutation with no ghost event', async () => {
    const memory = await candidateAt('agent', agentId)
    const capture = captureBroadcasts()
    await expect(
      moveMemory(
        db,
        contexts,
        await contextFor(ownerId),
        memory.id,
        {
          expectedVersion: memory.version,
          scopeType: 'workflow',
          scopeId: workflowId,
        },
        {
          afterMoveAuthorizationInTransaction: async (tx) => {
            const { workflows } = tablesOf(tx)
            await tx.delete(workflows).where(eq(workflows.id, workflowId))
          },
        },
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'memory-scope-target-not-found' }))
    capture.stop()

    const { memoryScopeMoveEvents } = tablesOf(db)
    expect((await readWorkflowFixtures(db, { id: workflowId })).length).toBe(1)
    expect(
      (await memoryCatalogOf(db, undefined, memoryTopic).queries.getById(memory.id))?.memory,
    ).toMatchObject({
      scopeType: 'agent',
      scopeId: agentId,
      version: memory.version,
    })
    expect(await db.select().from(memoryScopeMoveEvents)).toEqual([])
    expect(capture.messages.some((message) => message.type === 'memory.updated')).toBe(false)
  })

  test('authority drift is re-read in-tx and the simulated grant removal rolls back', async () => {
    const memory = await candidateAt('agent', agentId)
    await expect(
      moveMemory(
        db,
        contexts,
        await contextFor(editorId),
        memory.id,
        {
          expectedVersion: memory.version,
          scopeType: 'workflow',
          scopeId: workflowId,
        },
        {
          afterMoveAuthorizationInTransaction: async (tx) => {
            const { resourceGrants } = tablesOf(tx)
            await tx
              .delete(resourceGrants)
              .where(
                and(
                  eq(resourceGrants.resourceType, 'workflow'),
                  eq(resourceGrants.resourceId, workflowId),
                  eq(resourceGrants.userId, editorId),
                ),
              )
          },
        },
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'memory-scope-target-not-found' }))

    const { resourceGrants, memoryScopeMoveEvents } = tablesOf(db)
    const grants = await db
      .select()
      .from(resourceGrants)
      .where(
        and(
          eq(resourceGrants.resourceType, 'workflow'),
          eq(resourceGrants.resourceId, workflowId),
          eq(resourceGrants.userId, editorId),
        ),
      )
    expect(grants).toHaveLength(1)
    expect(await db.select().from(memoryScopeMoveEvents)).toEqual([])
  })

  test('memory mutation race and post-write fault roll back scope, receipt, and WS', async () => {
    const raced = await candidateAt('agent', agentId)
    await expect(
      moveMemory(
        db,
        contexts,
        await contextFor(ownerId),
        raced.id,
        {
          expectedVersion: raced.version,
          scopeType: 'workflow',
          scopeId: workflowId,
        },
        {
          afterMoveAuthorizationInTransaction: async (tx) => {
            const { memories } = tablesOf(tx)
            await tx.update(memories).set({ version: 99 }).where(eq(memories.id, raced.id))
          },
        },
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'resource-operation-stale' }))
    expect(
      (await memoryCatalogOf(db, undefined, memoryTopic).queries.getById(raced.id))?.memory.version,
    ).toBe(raced.version)

    const faulted = await candidateAt('agent', agentId)
    const capture = captureBroadcasts()
    await expect(
      moveMemory(
        db,
        contexts,
        await contextFor(ownerId),
        faulted.id,
        {
          expectedVersion: faulted.version,
          scopeType: 'workflow',
          scopeId: workflowId,
        },
        {
          afterWriteInTransaction: () => {
            throw new Error('rollback-after-move-write')
          },
        },
      ),
    ).rejects.toThrow('rollback-after-move-write')
    capture.stop()
    expect(
      (await memoryCatalogOf(db, undefined, memoryTopic).queries.getById(faulted.id))?.memory,
    ).toMatchObject({
      scopeType: 'agent',
      scopeId: agentId,
      version: faulted.version,
    })
    const { memoryScopeMoveEvents } = tablesOf(db)
    expect(await db.select().from(memoryScopeMoveEvents)).toEqual([])
    expect(capture.messages.some((message) => message.type === 'memory.updated')).toBe(false)
  })

  test('forged serialized command context is rejected before any database mutation', async () => {
    const memory = await candidateAt('agent', agentId)
    const forged = {
      authority: {},
      operationId: 'forged-operation',
      correlationId: 'forged-correlation',
      now: NOW,
    } as unknown as CommandContext
    await expect(
      moveMemory(db, contexts, forged, memory.id, {
        expectedVersion: memory.version,
        scopeType: 'workflow',
        scopeId: workflowId,
      }),
    ).rejects.toThrow('untrusted-operation-context')
    const { memoryScopeMoveEvents } = tablesOf(db)
    expect(await db.select().from(memoryScopeMoveEvents)).toEqual([])
  })

  test('after move+approval, prompt injection sees only the new scope audience', async () => {
    const memory = await candidateAt('agent', agentId)
    const moved = await moveMemory(db, contexts, await contextFor(ownerId), memory.id, {
      expectedVersion: memory.version,
      scopeType: 'workflow',
      scopeId: workflowId,
    })
    await memoryCatalogOf(db, undefined, memoryTopic).commands.promote(
      moved.memory.id,
      { action: 'approve' },
      ownerId,
    )

    const oldAudience = await loadInjectableMemories(sqliteMemoryInjectionStore(db), {
      agentIds: [agentId],
      workflowId: null,
      repoIds: [],
      repoGroupId: null,
    })
    const newAudience = await loadInjectableMemories(sqliteMemoryInjectionStore(db), {
      agentIds: [],
      workflowId,
      repoIds: [],
      repoGroupId: null,
    })
    expect(oldAudience.byScope.agent.map((item) => item.id)).not.toContain(memory.id)
    expect(newAudience.byScope.workflow.map((item) => item.id)).toEqual([memory.id])
  })
})
