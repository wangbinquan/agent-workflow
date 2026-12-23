// RFC-045 — patchMemory unit tests.
//
// Scope:
//   * candidate / approved / archived rows are editable
//   * superseded / rejected → 409 memory-terminal-status
//   * unknown id → 404 memory-not-found
//   * service-level scope mutation attempts are rejected (route schema is not
//     the only guard)
//   * version bumps only when ≥1 field actually changes (idempotent re-save)
//   * WS publish carries changedFields + version
//   * source_* / approved_* / supersedes_* columns frozen
//   * tag order changes alone are NOT a "change" (tags are a set)

import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  composeMemoryCatalogOperations,
  type MemoryCatalogTestHooks,
} from '../src/modules/memory/infrastructure/memoryCatalogOperations'
import { createIdentityAccessRuntime } from '../src/modules/identity-access/composition'
import {
  TEST_REPOSITORY_SCOPE_AUTHORIZATION,
  TEST_RESOURCE_SCOPE_AUTHORIZATION,
} from './helpers/resourceScopeAuthority'
import { createMemoriesRealtimeTopic } from '../src/modules/memory/composition'
import type { MemoryPatchRequest, MemoryWsMessage } from '@agent-workflow/shared'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
// RFC-668: the catalog publishes on the topic it is handed; each case starts with a fresh one.
let memories = createMemoriesRealtimeTopic()

function memoryCatalogOf(db: PersistenceDb, testHooks?: MemoryCatalogTestHooks) {
  return composeMemoryCatalogOperations({
    realtime: memories,
    accounts: createAccountDirectoryReads,
    db,
    contexts: createIdentityAccessRuntime({ db, runtimeTests: composeDisabledOwnerRuntimeTests() })
      .contexts,
    authorization: TEST_RESOURCE_SCOPE_AUTHORIZATION,
    repositoryScopes: TEST_REPOSITORY_SCOPE_AUTHORIZATION,
    ...(testHooks === undefined ? {} : { testHooks }),
  })
}

function captureBroadcasts(): { msgs: MemoryWsMessage[]; stop: () => void } {
  const msgs: MemoryWsMessage[] = []
  const stop = memories.subscribe(memories.key, (m) => {
    msgs.push(m)
  })
  return { msgs, stop }
}

async function seedCandidate(
  db: PersistenceDb,
  overrides: Partial<{
    scopeType: 'agent' | 'workflow' | 'repo' | 'repo_group' | 'global'
    scopeId: string | null
    title: string
    bodyMd: string
    tags: string[]
  }> = {},
) {
  return memoryCatalogOf(db).commands.createManual({
    scopeType: overrides.scopeType ?? 'agent',
    scopeId: overrides.scopeId !== undefined ? overrides.scopeId : 'agent-a',
    title: overrides.title ?? 'initial title',
    bodyMd: overrides.bodyMd ?? 'initial body',
    tags: overrides.tags,
  })
}

describeEachProvider('patchMemory — RFC-045', (harness) => {
  let db: PersistenceDb
  beforeEach(() => {
    db = harness.db
    memories = createMemoriesRealtimeTopic()
  })

  test('candidate row: title-only patch → version 1→2 + WS', async () => {
    const seed = await seedCandidate(db)
    const cap = captureBroadcasts()
    const result = await memoryCatalogOf(db).commands.patch(
      seed.id,
      { title: 'renamed' },
      'admin-u1',
    )
    cap.stop()
    expect(result.memory.title).toBe('renamed')
    expect(result.memory.version).toBe(2)
    expect(result.changedFields).toEqual(['title'])
    const editedWs = cap.msgs.find((m) => m.type === 'memory.updated')
    expect(editedWs).toBeDefined()
    if (editedWs && editedWs.type === 'memory.updated') {
      expect(editedWs.memoryId).toBe(seed.id)
      expect(editedWs.changedFields).toEqual(['title'])
      expect(editedWs.version).toBe(2)
    }
  })

  test('approved row: bodyMd patch bumps version + approved_* frozen', async () => {
    const seed = await seedCandidate(db, { bodyMd: 'v1 body' })
    const approved = await memoryCatalogOf(db).commands.promote(
      seed.id,
      { action: 'approve' },
      'admin-u1',
    )
    expect(approved.status).toBe('approved')
    const approvedAtBefore = approved.approvedAt
    const approverBefore = approved.approvedByUserId
    expect(approvedAtBefore).not.toBeNull()
    const result = await memoryCatalogOf(db).commands.patch(
      seed.id,
      { bodyMd: 'v2 body' },
      'admin-other',
    )
    expect(result.memory.bodyMd).toBe('v2 body')
    expect(result.memory.status).toBe('approved')
    expect(result.memory.version).toBeGreaterThanOrEqual(2)
    expect(result.memory.approvedAt).toBe(approvedAtBefore)
    expect(result.memory.approvedByUserId).toBe(approverBefore)
  })

  test('archived row is editable; status preserved', async () => {
    const seed = await seedCandidate(db)
    await memoryCatalogOf(db).commands.promote(seed.id, { action: 'approve' }, 'admin')
    await memoryCatalogOf(db).commands.archive(seed.id)
    const result = await memoryCatalogOf(db).commands.patch(seed.id, {
      title: 'edited while archived',
    })
    expect(result.memory.status).toBe('archived')
    expect(result.memory.title).toBe('edited while archived')
  })

  test('idempotent: re-save unchanged fields → version unchanged + no WS event', async () => {
    const seed = await seedCandidate(db, { title: 'same', bodyMd: 'same body' })
    const cap = captureBroadcasts()
    const result = await memoryCatalogOf(db).commands.patch(seed.id, {
      title: 'same',
      bodyMd: 'same body',
    })
    cap.stop()
    expect(result.memory.version).toBe(seed.version)
    expect(result.changedFields).toEqual([])
    expect(cap.msgs.some((m) => m.type === 'memory.updated')).toBe(false)
  })

  test('tag reorder alone is NOT a change (tags are a set)', async () => {
    const seed = await seedCandidate(db, { tags: ['a', 'b', 'c'] })
    const result = await memoryCatalogOf(db).commands.patch(seed.id, { tags: ['c', 'b', 'a'] })
    expect(result.changedFields).toEqual([])
    expect(result.memory.version).toBe(seed.version)
  })

  test('superseded row → 409 memory-terminal-status', async () => {
    // Build a supersede chain: approve A, promote B with action=supersede A.
    const a = await seedCandidate(db, { title: 'A' })
    await memoryCatalogOf(db).commands.promote(a.id, { action: 'approve' }, 'admin')
    const b = await seedCandidate(db, { title: 'B' })
    await memoryCatalogOf(db).commands.promote(
      b.id,
      { action: 'approve_and_supersede', supersedeIds: [a.id] },
      'admin',
    )
    // A is now superseded.
    await expect(
      memoryCatalogOf(db).commands.patch(a.id, { title: 'cannot' }),
    ).rejects.toMatchObject({
      code: 'memory-terminal-status',
    })
  })

  test('rejected row → 409 memory-terminal-status', async () => {
    const seed = await seedCandidate(db, { title: 'doomed' })
    await memoryCatalogOf(db).commands.promote(seed.id, { action: 'reject' }, 'admin')
    await expect(
      memoryCatalogOf(db).commands.patch(seed.id, { title: 'cannot' }),
    ).rejects.toMatchObject({
      code: 'memory-terminal-status',
    })
  })

  test('unknown id → 404 memory-not-found', async () => {
    await expect(
      memoryCatalogOf(db).commands.patch('01HXX-nonexistent', { title: 'x' }),
    ).rejects.toMatchObject({
      code: 'memory-not-found',
    })
  })

  test('service rejects scopeType even when a caller bypasses the wire schema', async () => {
    const seed = await seedCandidate(db, { scopeType: 'agent', scopeId: 'agent-a' })
    await expect(
      memoryCatalogOf(db).commands.patch(seed.id, {
        scopeType: 'global',
        scopeId: null,
        title: 'smuggled',
      } as unknown as MemoryPatchRequest),
    ).rejects.toMatchObject({ code: 'memory-scope-move-required' })
    const after = await memoryCatalogOf(db).queries.getById(seed.id)
    expect(after?.memory).toMatchObject({
      scopeType: 'agent',
      scopeId: 'agent-a',
      title: seed.title,
      version: seed.version,
    })
  })

  test('source_* + distill_* + supersedes_id columns are frozen across PATCH', async () => {
    const seed = await seedCandidate(db, { title: 'orig' })
    const { memories } = tablesOf(db)
    const beforeRows = (await db.select().from(memories).where(eq(memories.id, seed.id))) as Array<{
      sourceKind: string
      sourceEventId: string | null
      sourceTaskId: string | null
      distillJobId: string | null
      distillAction: string | null
      supersedesId: string | null
      supersededById: string | null
    }>
    expect(beforeRows.length).toBe(1)
    const before = beforeRows[0]!
    await memoryCatalogOf(db).commands.patch(seed.id, { title: 'new', bodyMd: 'new body' })
    const afterRows = (await db.select().from(memories).where(eq(memories.id, seed.id))) as Array<{
      sourceKind: string
      sourceEventId: string | null
      sourceTaskId: string | null
      distillJobId: string | null
      distillAction: string | null
      supersedesId: string | null
      supersededById: string | null
    }>
    const after = afterRows[0]!
    expect(after.sourceKind).toBe(before.sourceKind)
    expect(after.sourceEventId).toBe(before.sourceEventId)
    expect(after.sourceTaskId).toBe(before.sourceTaskId)
    expect(after.distillJobId).toBe(before.distillJobId)
    expect(after.distillAction).toBe(before.distillAction)
    expect(after.supersedesId).toBe(before.supersedesId)
    expect(after.supersededById).toBe(before.supersededById)
  })

  test('multi-field patch reports the full changedFields set', async () => {
    const seed = await seedCandidate(db, {
      scopeType: 'agent',
      scopeId: 'agent-a',
      title: 't1',
      bodyMd: 'b1',
      tags: ['x'],
    })
    const result = await memoryCatalogOf(db).commands.patch(seed.id, {
      title: 't2',
      bodyMd: 'b2',
      tags: ['y'],
    })
    expect(new Set(result.changedFields)).toEqual(new Set(['title', 'bodyMd', 'tags']))
    expect(result.memory.version).toBe(2)
  })

  test('rollback after SQL write emits no ghost memory.updated frame', async () => {
    const seed = await seedCandidate(db)
    const cap = captureBroadcasts()
    await expect(
      memoryCatalogOf(db, {
        afterWriteInTransaction: () => {
          throw new Error('rollback-patch')
        },
      }).commands.patch(seed.id, { title: 'must roll back' }, 'admin'),
    ).rejects.toThrow('rollback-patch')
    cap.stop()
    expect((await memoryCatalogOf(db).queries.getById(seed.id))?.memory).toMatchObject({
      title: seed.title,
      version: seed.version,
    })
    expect(cap.msgs.some((message) => message.type === 'memory.updated')).toBe(false)
  })
})
