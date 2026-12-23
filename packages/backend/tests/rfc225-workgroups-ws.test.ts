import { deleteWorkgroup } from './helpers/resourceCatalogDeletion'
// RFC-225 — workgroup WS producer and per-frame ACL regression locks.

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { WorkgroupsWsMessage } from '@agent-workflow/shared'
import { beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { buildActor, type Actor } from './helpers/auth/actor'
import { createIdentityAccessRuntime } from '../src/modules/identity-access/composition'
import { workgroupDraftSnapshotOf } from '../src/modules/resource-catalog/infrastructure/workgroupPersistence'
import { createWorkgroupsRealtimeTopic } from '../src/modules/resource-catalog/composition'
import type { WorkgroupsBroadcastContext } from '../src/modules/resource-catalog/public/types'
import { testChannelTable } from './helpers/realtimeWebSocketChannels'
import { describeEachProvider } from './helpers/eachProvider'
import { composeTestProviderRealtimeRuntime } from './helpers/realtimeRuntime'
import { createWorkgroup, saveWorkgroup } from './helpers/model/resourceWrites'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
function actor(id: string, role: 'admin' | 'user' = 'user'): Actor {
  return buildActor({
    user: { id, username: id, displayName: id, role, status: 'active' },
    source: 'session',
  })
}

// RFC-668: the producers publish on the topic they are handed; each case starts with a fresh one.
let workgroups = createWorkgroupsRealtimeTopic()
beforeEach(() => {
  workgroups = createWorkgroupsRealtimeTopic()
})

describeEachProvider('RFC-225 workgroup broadcaster producers', (harness) => {
  test('create/commit/delete emit exact frames; semantic replay emits nothing', async () => {
    const db = harness.db
    const frames: WorkgroupsWsMessage[] = []
    const contexts: unknown[] = []
    workgroups.subscribe(workgroups.key, (message, context) => {
      frames.push(message)
      contexts.push(context)
    })

    const created = await createWorkgroup(
      db,
      {
        name: 'ws-team',
        description: '',
        instructions: '',
        mode: 'leader_worker',
        switches: { shareOutputs: true, directMessages: false, blackboard: false },
        maxRounds: 20,
        completionGate: true,
        members: [],
      },
      { realtime: workgroups },
    )
    expect(frames).toEqual([
      {
        type: 'workgroup.created',
        workgroupId: created.id,
        name: created.name,
        version: 1,
      },
    ])

    const clientMutationId = ulid()
    const committed = await saveWorkgroup(
      db,
      created.id,
      {
        expectedVersion: 1,
        clientMutationId,
        snapshot: { ...workgroupDraftSnapshotOf(created), instructions: 'changed' },
      },
      { kind: 'system', reason: 'ws-test' },
      { realtime: workgroups },
    )
    expect(frames.at(-1)).toEqual({
      type: 'workgroup.updated',
      workgroupId: created.id,
      clientMutationId,
      version: 2,
      snapshotHash: committed.revision.snapshotHash,
      updatedAt: committed.revision.updatedAt,
    })

    await saveWorkgroup(
      db,
      created.id,
      {
        expectedVersion: 1,
        clientMutationId,
        snapshot: committed.snapshot,
      },
      { kind: 'system', reason: 'ws-test-replay' },
      { realtime: workgroups },
    )
    expect(frames).toHaveLength(2)

    const deleteMutationId = ulid()
    await deleteWorkgroup(
      db,
      created.id,
      {
        expectedVersion: 2,
        clientMutationId: deleteMutationId,
        confirm: created.name,
      },
      { kind: 'system', reason: 'ws-test-delete' },
      workgroups,
    )
    expect(frames.at(-1)).toEqual({
      type: 'workgroup.deleted',
      workgroupId: created.id,
      clientMutationId: deleteMutationId,
      deletedVersion: 2,
    })
    expect(contexts.at(-1)).toMatchObject({
      kind: 'workgroup.deleted-audience',
      workgroupId: created.id,
      visibility: 'private',
    })
  })
})

// RFC-359 AC-6：本 describe 只要「库 + 实时运行时的 channels」，不建 server 也不建应用
// ——换成 harness 的库、实时运行时按 provider 判别式分派即可。
describeEachProvider('RFC-225 workgroup WS frame gate', (harness) => {
  test('private owner/grantee receive, stranger drops, ACL busts false cache', async () => {
    const db = harness.db
    const workgroupId = ulid()
    const now = Date.now()
    const { users, workgroups, resourceGrants } = tablesOf(db)
    await db.insert(users).values(
      ['alice', 'bob', 'carol'].map((id) => ({
        id,
        username: id,
        displayName: id,
        createdAt: now,
        updatedAt: now,
      })),
    )
    await insertOne(db, workgroups, {
      id: workgroupId,
      name: 'private-team',
      ownerUserId: 'alice',
      visibility: 'private',
      version: 1,
    })
    await insertOne(db, resourceGrants, {
      resourceType: 'workgroup',
      resourceId: workgroupId,
      userId: 'bob',
      addedBy: 'alice',
      addedAt: Date.now(),
    })
    const identityAccess = createIdentityAccessRuntime({
      runtimeTests: composeDisabledOwnerRuntimeTests(),
      db,
    })
    const channels = composeTestProviderRealtimeRuntime({
      binding: harness.applicationBinding,
      neutralDb: db,
      identityAccess,
    }).channels
    // RFC-650: the gate closes over the table's channel access.
    const gate = testChannelTable(channels).workgroups.frameGate!
    const frame: WorkgroupsWsMessage = {
      type: 'workgroup.updated',
      workgroupId,
      clientMutationId: ulid(),
      version: 2,
      snapshotHash: '0'.repeat(64),
      updatedAt: 123,
    }
    // RFC-650: a frame gate reads only the actor and its cache; the table closes over `channels`.
    const ctx = (id: string) => ({
      actor: actor(id),
      cache: new Map<string, boolean>(),
    })
    expect(await gate(ctx('alice'), frame)).toBe(true)
    expect(await gate(ctx('bob'), frame)).toBe(true)
    expect(await gate(ctx('carol'), frame)).toBe(false)

    const carol = ctx('carol')
    expect(await gate(carol, frame)).toBe(false)
    await insertOne(db, resourceGrants, {
      resourceType: 'workgroup',
      resourceId: workgroupId,
      userId: 'carol',
      addedBy: 'alice',
      addedAt: Date.now(),
    })
    expect(await gate(carol, { type: 'workgroup.acl.updated', workgroupId })).toBe(true)
    expect(await gate(carol, frame)).toBe(true)
  })

  test('cold private delete uses captured audience and unknown variants fail closed', async () => {
    const db = harness.db
    const workgroupId = ulid()
    const { workgroups } = tablesOf(db)
    await insertOne(db, workgroups, {
      id: workgroupId,
      name: 'deleted-team',
      ownerUserId: 'alice',
      visibility: 'private',
      version: 1,
    })
    await db.delete(workgroups).where(eq(workgroups.id, workgroupId))
    const identityAccess = createIdentityAccessRuntime({
      runtimeTests: composeDisabledOwnerRuntimeTests(),
      db,
    })
    const channels = composeTestProviderRealtimeRuntime({
      binding: harness.applicationBinding,
      neutralDb: db,
      identityAccess,
    }).channels
    const context: WorkgroupsBroadcastContext = {
      kind: 'workgroup.deleted-audience',
      workgroupId,
      visibility: 'private',
      ownerUserId: 'alice',
      grantedUserIds: new Set(['bob']),
    }
    const frame: WorkgroupsWsMessage = {
      type: 'workgroup.deleted',
      workgroupId,
      clientMutationId: ulid(),
      deletedVersion: 1,
    }
    const gate = testChannelTable(channels).workgroups.frameGate!
    // RFC-650: a frame gate reads only the actor and its cache; the table closes over `channels`.
    const ctx = (id: string) => ({
      actor: actor(id),
      cache: new Map<string, boolean>(),
    })
    expect(await gate(ctx('alice'), frame, context)).toBe(true)
    expect(await gate(ctx('bob'), frame, context)).toBe(true)
    expect(await gate(ctx('carol'), frame, context)).toBe(false)
    expect(
      await gate(ctx('alice'), {
        type: 'workgroup.future',
        workgroupId,
      } as unknown as WorkgroupsWsMessage),
    ).toBe(false)
  })
})
