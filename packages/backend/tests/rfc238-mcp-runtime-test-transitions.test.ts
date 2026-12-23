// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { queryWrite, first } from '@/platform/persistence/queryHelpers'
import { describe, expect, test } from 'bun:test'

import { eq } from 'drizzle-orm'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import { buildActor } from './helpers/auth/actor'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { mcpAclRuntimeTestLifecycle } from '../src/modules/resource-catalog/composition/mcpOperations'
import { composeResourceCatalogFor } from '../src/modules/resource-catalog/composition/providerResourceCatalog'
import { createMcpTransactionLifecycle } from '../src/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { DrizzleRuntimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import {
  composeMcpServiceBindingForTest,
  deleteMcpForTest as deleteMcp,
  getMcpByIdForTest as getMcpById,
  updateMcpForTest as updateMcp,
} from './helpers/mcpServiceBinding'
import {
  invalidateInheritedRuntimeProbeReceipts,
  updateRuntime,
} from './helpers/runtimeRegistryApplication'
import { disableUser } from './helpers/userFixture'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'

const HASH = 'a'.repeat(64)

const admin = buildActor({
  user: {
    id: SYSTEM_USER_ID,
    username: SYSTEM_USER_ID,
    displayName: 'System',
    role: 'admin',
    status: 'active',
  },
  source: 'daemon',
})

function insertUser(db: DbClient, id: string): void {
  const { users } = tablesOf(db)
  insertOne(db, users, {
    id,
    username: id,
    displayName: id,
    role: 'user',
    status: 'active',
    forcePasswordChange: false,
    createdAt: 1,
    updatedAt: 1,
  })
}

function insertMcp(db: DbClient, ownerUserId = SYSTEM_USER_ID): void {
  const { mcps } = tablesOf(db)
  insertOne(db, mcps, {
    id: 'mcp-1',
    name: 'fixture',
    description: 'before',
    type: 'remote',
    config: JSON.stringify({ url: 'https://example.test/mcp' }),
    enabled: true,
    ownerUserId,
    visibility: 'private',
    aclRevision: 0,
    createdAt: 1,
    updatedAt: 1,
  })
}

function insertRuntime(
  db: DbClient,
  input: { name?: string; binaryPath?: string | null } = {},
): void {
  const { runtimes } = tablesOf(db)
  insertOne(db, runtimes, {
    id: `runtime-${input.name ?? 'opencode'}`,
    name: input.name ?? 'opencode',
    protocol: 'opencode',
    binaryPath: input.binaryPath === undefined ? '/mock/opencode' : input.binaryPath,
    model: 'openai/old-model',
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  })
}

function insertIdleSession(
  db: DbClient,
  input: {
    id: string
    ownerUserId?: string
    runtimeName?: string
    runtimeRowId?: string
  },
): void {
  const { mcpRuntimeTestSessions } = tablesOf(db)
  insertOne(db, mcpRuntimeTestSessions, {
    id: input.id,
    mcpId: 'mcp-1',
    ownerUserId: input.ownerUserId ?? SYSTEM_USER_ID,
    clientCreateId: `create-${input.id}`,
    clientCreateDigest: HASH,
    status: 'active',
    mcpConfigHash: HASH,
    runtimeRowId: input.runtimeRowId ?? 'runtime-opencode',
    runtimeName: input.runtimeName ?? 'opencode',
    runtimeProtocol: 'opencode',
    runtimeSnapshotJson: '{}',
    runtimeBinaryPath: '/mock/opencode',
    runtimeSessionId: `native-${input.id}`,
    nativeSessionState: 'ready',
    turnSeq: 1,
    sessionVersion: 1,
    idleDeadlineAt: 600_001,
    scratchRoot: `/tmp/${input.id}`,
    cleanupState: 'not-started',
    createdAt: 1,
    updatedAt: 1,
  })
}

function lifecycle(db: DbClient, id: string) {
  const { mcpRuntimeTestSessions } = tablesOf(db)
  return first(
    db
      .select({
        status: mcpRuntimeTestSessions.status,
        endReason: mcpRuntimeTestSessions.endReason,
        blocked: mcpRuntimeTestSessions.continuationBlockedReason,
      })
      .from(mcpRuntimeTestSessions)
      .where(eq(mcpRuntimeTestSessions.id, id)),
  )
}

describe('RFC-238 canonical mutation lifecycle transitions', () => {
  test('MCP update and session invalidation roll back as one transaction', async () => {
    const db = createInMemoryDb()
    insertMcp(db)
    insertIdleSession(db, { id: 'session-rollback' })
    db.$client.exec(`
      CREATE TRIGGER fail_rfc238_transition
      BEFORE UPDATE ON mcp_runtime_test_sessions
      BEGIN
        SELECT RAISE(ABORT, 'forced transition failure');
      END;
    `)
    const mcp = composeMcpServiceBindingForTest(db, {
      actor: admin,
      lifecycle: createMcpTransactionLifecycle(),
    })

    await expect(updateMcp(mcp, 'mcp-1', { description: 'after' })).rejects.toThrow(
      'forced transition failure',
    )
    expect((await getMcpById(mcp, 'mcp-1'))?.description).toBe('before')
    expect(lifecycle(db, 'session-rollback')).toMatchObject({
      status: 'active',
      endReason: null,
      blocked: null,
    })
  })

  test('final MCP delete and prepared transcript teardown roll back together', async () => {
    const db = createInMemoryDb()
    insertMcp(db)
    insertIdleSession(db, { id: 'session-delete-rollback' })
    const { mcpRuntimeTestSessions } = tablesOf(db)
    queryWrite(
      db
        .update(mcpRuntimeTestSessions)
        .set({
          status: 'ended',
          endReason: 'user',
          idleDeadlineAt: null,
          cleanupState: 'complete',
          endedAt: 2,
          updatedAt: 2,
        })
        .where(eq(mcpRuntimeTestSessions.id, 'session-delete-rollback')),
    )
    db.$client.exec(`
      CREATE TRIGGER fail_rfc238_mcp_delete
      BEFORE DELETE ON mcps
      BEGIN
        SELECT RAISE(ABORT, 'forced MCP delete failure');
      END;
    `)
    const mcp = composeMcpServiceBindingForTest(db, {
      actor: admin,
      lifecycle: createMcpTransactionLifecycle(),
    })
    const row = await getMcpById(mcp, 'mcp-1')
    if (row === null) throw new Error('MCP fixture missing')

    await expect(deleteMcp(mcp, row.id)).rejects.toThrow('forced MCP delete failure')
    expect(await getMcpById(mcp, row.id)).not.toBeNull()
    expect(lifecycle(db, 'session-delete-rollback')).toMatchObject({
      status: 'ended',
      endReason: 'user',
    })
  })

  test('MCP ACL revocation ends only lost viewers and blocks retained viewers', async () => {
    const db = createInMemoryDb()
    insertUser(db, 'owner-a')
    insertUser(db, 'viewer-b')
    insertMcp(db, 'owner-a')
    const { resourceGrants } = tablesOf(db)
    insertOne(db, resourceGrants, {
      resourceType: 'mcp',
      resourceId: 'mcp-1',
      userId: 'viewer-b',
      addedBy: SYSTEM_USER_ID,
      addedAt: 1,
    })
    insertIdleSession(db, { id: 'session-owner', ownerUserId: 'owner-a' })
    insertIdleSession(db, { id: 'session-viewer', ownerUserId: 'viewer-b' })
    const row = await getMcpById(composeMcpServiceBindingForTest(db, { actor: admin }), 'mcp-1')
    if (row === null) throw new Error('MCP fixture missing')

    // RFC-359 W4-D23c：走**生产装配**——目录 ACL 写事务里的失效钩子由
    // `mcpAclRuntimeTestLifecycle()` 提供，两个 provider 同一份。此前这里自己手接一条
    // 只有 SQLite 才有的同步 afterWriteInTx，证明的是一处没人用的接线；生产早在 W4-D16
    // 就改走中立 lifecycle 了。
    await composeResourceCatalogFor({
      aclContributions: composeResourceAclContributions(),
      accounts: createAccountDirectoryReads,
      db,
      lifecycle: mcpAclRuntimeTestLifecycle(createAccountDirectoryReads),
    }).acl.updateResourceAcl(
      admin,
      'mcp',
      row,
      {
        expectedResourceId: row.id,
        expectedAclRevision: 0,
        grants: [],
      },
      { updatedAt: 2 },
    )

    expect(lifecycle(db, 'session-owner')).toMatchObject({
      status: 'ending',
      endReason: 'mcp-config-changed',
      blocked: 'mcp-config-changed',
    })
    expect(lifecycle(db, 'session-viewer')).toMatchObject({
      status: 'ending',
      endReason: 'access-revoked',
    })
  })

  test('runtime profile, inherited binary, and user disable mutations persist end intent', async () => {
    {
      const db = createInMemoryDb()
      const runtimeRegistry = new DrizzleRuntimeRegistryPersistence(db)
      insertMcp(db)
      insertRuntime(db)
      insertIdleSession(db, { id: 'session-profile' })
      await updateRuntime(runtimeRegistry, 'opencode', { model: 'openai/new-model' })
      expect(lifecycle(db, 'session-profile')).toMatchObject({
        status: 'ending',
        endReason: 'runtime-profile-changed',
        blocked: 'runtime-profile-changed',
      })
    }

    {
      const db = createInMemoryDb()
      const runtimeRegistry = new DrizzleRuntimeRegistryPersistence(db)
      insertMcp(db)
      insertRuntime(db, { binaryPath: null })
      insertIdleSession(db, { id: 'session-inherited' })
      await invalidateInheritedRuntimeProbeReceipts(runtimeRegistry, ['opencode'])
      expect(lifecycle(db, 'session-inherited')).toMatchObject({
        status: 'ending',
        endReason: 'runtime-profile-changed',
        blocked: 'runtime-profile-changed',
      })
    }

    {
      const db = createInMemoryDb()
      insertUser(db, 'viewer')
      insertMcp(db)
      insertIdleSession(db, { id: 'session-user', ownerUserId: 'viewer' })
      await disableUser(db, 'viewer', 2, SYSTEM_USER_ID)
      expect(lifecycle(db, 'session-user')).toMatchObject({
        status: 'ending',
        endReason: 'access-revoked',
      })
    }
  })
})
