import {
  nodeRunFixture,
  patchNodeRunFixture,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { rawExec } from '@/platform/persistence/queryHelpers'
import { expect, test } from 'bun:test'
import { describeEachProvider } from './helpers/eachProvider'
import { and, eq, sql } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createMcpRuntimeTestLeaseOperations } from '../src/modules/resource-catalog/infrastructure/mcpRuntimeTestLease'
import { createRuntimeSessionLeaseOperations } from '../src/modules/task-execution/infrastructure/runtimeSessionLeaseOperations'
import {
  claimNewRuntimeSession,
  confirmRuntimeSessionResume,
  discardRuntimeSessionLease,
  getRuntimeSessionLease,
  markRuntimeSessionResetPending,
  preclaimRuntimeSessionResume,
  releaseRuntimeSessionLease,
  repairRuntimeSessionLeasesAfterOrphanReap,
  rotateRuntimeSessionLease,
} from '../src/modules/task-execution/application/runtimeSessionLease'

const HASH = 'a'.repeat(64)

async function seedTaskRuns(db: PersistenceDb) {
  await workflowFixture(db, { id: 'workflow-lease', name: 'workflow-lease', definition: '{}' })
  await taskFixture(db, {
    executionLineageId: 'task-lease',
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: 'task-lease', workflowRevision: null },
    ]),
    id: 'task-lease',
    name: 'task-lease',
    workflowId: 'workflow-lease',
    workflowSnapshot: '{}',
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/worktree',
    baseBranch: 'main',
    branch: 'aw/lease',
    status: 'running',
    inputs: '{}',
    startedAt: 1,
  })
  await nodeRunFixture(
    db,
    ['run-1', 'run-2', 'run-3'].map((id) => ({
      id,
      taskId: 'task-lease',
      nodeId: 'node-a',
      status: 'running' as const,
    })),
  )
  return db
}

async function seedMcpTurn(db: PersistenceDb, protocol: 'opencode' | 'claude-code' = 'opencode') {
  const { users, mcps, mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(db)
  await insertOne(db, users, {
    id: 'user-lease',
    username: 'user-lease',
    displayName: 'Lease User',
    createdAt: 1,
    updatedAt: 1,
  })
  await insertOne(db, mcps, {
    id: 'mcp-lease',
    name: 'mcp-lease',
    type: 'local',
    config: '{}',
    ownerUserId: 'user-lease',
    visibility: 'private',
  })
  await insertOne(db, mcpRuntimeTestSessions, {
    id: 'test-session-lease',
    mcpId: 'mcp-lease',
    ownerUserId: 'user-lease',
    clientCreateId: 'create-lease',
    clientCreateDigest: HASH,
    status: 'active',
    mcpConfigHash: HASH,
    runtimeRowId: 'runtime-lease',
    runtimeName: protocol,
    runtimeProtocol: protocol,
    runtimeSnapshotJson: '{}',
    runtimeBinaryPath: `/mock/${protocol}`,
    runtimeSessionId: 'native-mcp-lease',
    nativeSessionState: 'ready',
    inFlightTurnId: 'turn-1',
    turnSeq: 1,
    sessionVersion: 1,
    scratchRoot: '/tmp/test-session-lease',
    cleanupState: 'not-started',
    createdAt: 1,
    updatedAt: 1,
  })
  await insertOne(db, mcpRuntimeTestTurns, {
    id: 'turn-1',
    sessionId: 'test-session-lease',
    seq: 1,
    clientMessageId: 'message-1',
    promptText: 'first',
    status: 'running',
    hardDeadlineAt: 10_000,
    captureState: 'live',
    startedAt: 1,
    createdAt: 1,
  })
  return db
}

describeEachProvider('natural runtime session leases', (harness) => {
  test('business conversation reset atomically rotates the holder and run pointer', async () => {
    const db = await seedTaskRuns(harness.db)
    const operations = createRuntimeSessionLeaseOperations(db)
    const first = await claimNewRuntimeSession(operations, {
      protocol: 'claude-code',
      sessionId: 'native-before-reset',
      taskId: 'task-lease',
      nodeId: 'node-a',
      currentNodeRunId: 'run-1',
      leaseNonceDigest: 'nonce-reset',
      leasedAt: 10,
    })

    await expect(
      rotateRuntimeSessionLease(operations, first, 'native-after-reset'),
    ).rejects.toThrow('runtime-session-conflict')

    expect(await markRuntimeSessionResetPending(operations, first)).toBe(true)
    expect(
      (
        await readNodeRunFixtures(db, { id: 'run-1' }, { limit: 1 }).then((rows) =>
          rows.map((row) => ({ sessionId: row.opencodeSessionId })),
        )
      )[0],
    ).toEqual({ sessionId: null })
    const rotated = await rotateRuntimeSessionLease(operations, first, 'native-after-reset')

    expect(rotated).toEqual({ ...first, sessionId: 'native-after-reset' })
    expect(
      await getRuntimeSessionLease(operations, 'claude-code', 'native-before-reset'),
    ).toBeUndefined()
    expect(
      await getRuntimeSessionLease(operations, 'claude-code', 'native-after-reset'),
    ).toMatchObject({
      createdNodeRunId: 'run-1',
      leaseNodeRunId: 'run-1',
      leaseNonceDigest: 'nonce-reset',
    })
    expect(
      (
        await readNodeRunFixtures(db, { id: 'run-1' }, { limit: 1 }).then((rows) =>
          rows.map((row) => ({ sessionId: row.opencodeSessionId })),
        )
      )[0],
    ).toEqual({ sessionId: 'native-after-reset' })
    expect(await releaseRuntimeSessionLease(operations, first)).toBe(false)
    expect(await releaseRuntimeSessionLease(operations, rotated)).toBe(true)
  })

  test('resumed reset preserves creator provenance and retags prior logical rounds', async () => {
    const db = await seedTaskRuns(harness.db)
    const operations = createRuntimeSessionLeaseOperations(db)
    const first = await claimNewRuntimeSession(operations, {
      protocol: 'claude-code',
      sessionId: 'native-lineage-a',
      taskId: 'task-lease',
      nodeId: 'node-a',
      currentNodeRunId: 'run-1',
      leaseNonceDigest: 'nonce-lineage-1',
      leasedAt: 10,
    })
    const { nodeRunEvents } = tablesOf(db)
    await insertOne(db, nodeRunEvents, {
      nodeRunId: 'run-1',
      ts: 1,
      kind: 'text',
      payload: '{"round":1}',
      sessionId: 'native-lineage-a',
      parentSessionId: null,
    })
    expect(await releaseRuntimeSessionLease(operations, first)).toBe(true)
    const resumed = await preclaimRuntimeSessionResume(operations, {
      protocol: 'claude-code',
      sessionId: 'native-lineage-a',
      taskId: 'task-lease',
      nodeId: 'node-a',
      currentNodeRunId: 'run-2',
      leaseNonceDigest: 'nonce-lineage-2',
      leasedAt: 20,
    })
    expect(await confirmRuntimeSessionResume(operations, resumed)).toBe(true)
    await insertOne(db, nodeRunEvents, {
      nodeRunId: 'run-2',
      ts: 2,
      kind: 'text',
      payload: '{"round":2}',
      sessionId: 'native-lineage-a',
      parentSessionId: null,
    })
    expect(await markRuntimeSessionResetPending(operations, resumed)).toBe(true)

    const rotated = await rotateRuntimeSessionLease(operations, resumed, 'native-lineage-b')
    expect(
      await getRuntimeSessionLease(operations, 'claude-code', 'native-lineage-b'),
    ).toMatchObject({
      createdNodeRunId: 'run-1',
      leaseNodeRunId: 'run-2',
    })
    expect(
      (
        await readNodeRunFixtures(
          db,
          { nodeId: 'node-a' },
          { orderBy: [{ field: 'id', direction: 'asc' }] },
        ).then((rows) => rows.map((row) => ({ id: row.id, sessionId: row.opencodeSessionId })))
      ).filter((row) => row.id === 'run-1' || row.id === 'run-2'),
    ).toEqual([
      { id: 'run-1', sessionId: 'native-lineage-b' },
      { id: 'run-2', sessionId: 'native-lineage-b' },
    ])
    expect(
      (await db.select({ sessionId: nodeRunEvents.sessionId }).from(nodeRunEvents)).map(
        (row) => row.sessionId,
      ),
    ).toEqual(['native-lineage-b', 'native-lineage-b'])
    expect(await releaseRuntimeSessionLease(operations, rotated)).toBe(true)
  })

  test('business conversation reset collision rolls back the outgoing lease', async () => {
    const db = await seedTaskRuns(harness.db)
    const operations = createRuntimeSessionLeaseOperations(db)
    const first = await claimNewRuntimeSession(operations, {
      protocol: 'claude-code',
      sessionId: 'native-before-reset',
      taskId: 'task-lease',
      nodeId: 'node-a',
      currentNodeRunId: 'run-1',
      leaseNonceDigest: 'nonce-reset',
      leasedAt: 10,
    })
    const occupied = await claimNewRuntimeSession(operations, {
      protocol: 'claude-code',
      sessionId: 'native-after-reset',
      taskId: 'task-lease',
      nodeId: 'node-a',
      currentNodeRunId: 'run-2',
      leaseNonceDigest: 'nonce-occupied',
      leasedAt: 20,
    })

    expect(await markRuntimeSessionResetPending(operations, first)).toBe(true)
    await expect(
      rotateRuntimeSessionLease(operations, first, 'native-after-reset'),
    ).rejects.toThrow('runtime-session-conflict')
    expect(
      await getRuntimeSessionLease(operations, 'claude-code', 'native-before-reset'),
    ).toMatchObject({
      leaseNodeRunId: 'run-1',
      leaseNonceDigest: 'nonce-reset',
    })
    expect(
      (
        await readNodeRunFixtures(db, { id: 'run-1' }, { limit: 1 }).then((rows) =>
          rows.map((row) => ({ sessionId: row.opencodeSessionId })),
        )
      )[0],
    ).toEqual({ sessionId: null })

    expect(await discardRuntimeSessionLease(operations, first)).toBe(true)
    expect(await getRuntimeSessionLease(operations, 'claude-code', first.sessionId)).toBeUndefined()
    expect(await releaseRuntimeSessionLease(operations, occupied)).toBe(true)
  })

  test('pending business reset keeps the outgoing lease held while clearing stale resume', async () => {
    const db = await seedTaskRuns(harness.db)
    const operations = createRuntimeSessionLeaseOperations(db)
    const first = await claimNewRuntimeSession(operations, {
      protocol: 'claude-code',
      sessionId: 'native-reset-without-result',
      taskId: 'task-lease',
      nodeId: 'node-a',
      currentNodeRunId: 'run-1',
      leaseNonceDigest: 'nonce-pending',
      leasedAt: 10,
    })

    expect(await markRuntimeSessionResetPending(operations, first)).toBe(true)
    expect(await getRuntimeSessionLease(operations, 'claude-code', first.sessionId)).toMatchObject({
      leaseNodeRunId: 'run-1',
      leaseNonceDigest: 'nonce-pending',
      resetPending: true,
    })
    expect(
      (
        await readNodeRunFixtures(db, { id: 'run-1' }, { limit: 1 }).then((rows) =>
          rows.map((row) => ({ sessionId: row.opencodeSessionId })),
        )
      )[0],
    ).toEqual({ sessionId: null })
    expect(await releaseRuntimeSessionLease(operations, first)).toBe(false)
    expect(await discardRuntimeSessionLease(operations, first)).toBe(true)
    expect(await getRuntimeSessionLease(operations, 'claude-code', first.sessionId)).toBeUndefined()
  })

  test('boot repair deletes a reset-pending outgoing id instead of making it resumable', async () => {
    const db = await seedTaskRuns(harness.db)
    const operations = createRuntimeSessionLeaseOperations(db)
    const first = await claimNewRuntimeSession(operations, {
      protocol: 'claude-code',
      sessionId: 'native-reset-crash',
      taskId: 'task-lease',
      nodeId: 'node-a',
      currentNodeRunId: 'run-1',
      leaseNonceDigest: 'nonce-reset-crash',
      leasedAt: 10,
    })

    expect(await markRuntimeSessionResetPending(operations, first)).toBe(true)
    await patchNodeRunFixture(db, { id: 'run-1' }, { status: 'interrupted' })
    expect(await repairRuntimeSessionLeasesAfterOrphanReap(operations, true)).toBe(1)
    expect(await getRuntimeSessionLease(operations, 'claude-code', first.sessionId)).toBeUndefined()
    await expect(
      preclaimRuntimeSessionResume(operations, {
        protocol: 'claude-code',
        sessionId: first.sessionId,
        taskId: 'task-lease',
        nodeId: 'node-a',
        currentNodeRunId: 'run-2',
        leaseNonceDigest: 'nonce-stale-resume',
      }),
    ).rejects.toThrow('runtime-session-conflict')
  })

  test('boot repair discards an identity-invalid lease even if the early fence write was lost', async () => {
    const db = await seedTaskRuns(harness.db)
    const operations = createRuntimeSessionLeaseOperations(db)
    const first = await claimNewRuntimeSession(operations, {
      protocol: 'claude-code',
      sessionId: 'native-invalid-unfenced',
      taskId: 'task-lease',
      nodeId: 'node-a',
      currentNodeRunId: 'run-1',
      leaseNonceDigest: 'nonce-invalid-unfenced',
    })
    await patchNodeRunFixture(
      db,
      { id: 'run-1' },
      { status: 'failed', failureCode: 'runtime-session-identity-invalid' },
    )

    expect(await repairRuntimeSessionLeasesAfterOrphanReap(operations, true)).toBe(1)
    expect(await getRuntimeSessionLease(operations, 'claude-code', first.sessionId)).toBeUndefined()
    expect(
      (
        await readNodeRunFixtures(db, { id: 'run-1' }, { limit: 1 }).then((rows) =>
          rows.map((row) => ({ sessionId: row.opencodeSessionId })),
        )
      )[0],
    ).toEqual({ sessionId: null })
  })

  test('business sessions allow one writer, resume after release, and repair terminal holders', async () => {
    const db = await seedTaskRuns(harness.db)
    const operations = createRuntimeSessionLeaseOperations(db)
    const first = await claimNewRuntimeSession(operations, {
      protocol: 'opencode',
      sessionId: 'native-business-1',
      taskId: 'task-lease',
      nodeId: 'node-a',
      currentNodeRunId: 'run-1',
      leaseNonceDigest: 'nonce-1',
      leasedAt: 10,
    })
    expect(await getRuntimeSessionLease(operations, 'opencode', 'native-business-1')).toMatchObject(
      {
        createdNodeRunId: 'run-1',
        leaseNodeRunId: 'run-1',
      },
    )
    const { runtimeSessionLeases } = tablesOf(db)
    expect(
      (
        await readNodeRunFixtures(db, { id: 'run-1' }, { limit: 1 }).then((rows) =>
          rows.map((row) => ({ sessionId: row.opencodeSessionId })),
        )
      )[0],
    ).toEqual({ sessionId: 'native-business-1' })
    await expect(
      claimNewRuntimeSession(operations, {
        protocol: 'opencode',
        sessionId: 'native-business-1',
        taskId: 'task-lease',
        nodeId: 'node-a',
        currentNodeRunId: 'run-2',
        leaseNonceDigest: 'nonce-conflict',
      }),
    ).rejects.toThrow('runtime-session-conflict')

    expect(await releaseRuntimeSessionLease(operations, first)).toBe(true)
    const resumed = await preclaimRuntimeSessionResume(operations, {
      protocol: 'opencode',
      sessionId: 'native-business-1',
      taskId: 'task-lease',
      nodeId: 'node-a',
      currentNodeRunId: 'run-2',
      leaseNonceDigest: 'nonce-2',
      leasedAt: 20,
    })
    expect(await confirmRuntimeSessionResume(operations, resumed)).toBe(true)
    await expect(
      preclaimRuntimeSessionResume(operations, {
        protocol: 'opencode',
        sessionId: 'native-business-1',
        taskId: 'task-lease',
        nodeId: 'node-a',
        currentNodeRunId: 'run-3',
        leaseNonceDigest: 'nonce-3',
      }),
    ).rejects.toThrow('runtime-session-conflict')
    expect(await releaseRuntimeSessionLease(operations, resumed)).toBe(true)

    const stranded = await claimNewRuntimeSession(operations, {
      protocol: 'claude-code',
      sessionId: 'native-business-2',
      taskId: 'task-lease',
      nodeId: 'node-a',
      currentNodeRunId: 'run-3',
      leaseNonceDigest: 'nonce-terminal',
      leasedAt: 30,
    })
    await patchNodeRunFixture(db, { id: 'run-3' }, { status: 'failed' })
    expect(await repairRuntimeSessionLeasesAfterOrphanReap(operations, true)).toBe(1)
    expect(await releaseRuntimeSessionLease(operations, stranded)).toBe(false)
    expect(
      (
        await db
          .select({ holder: runtimeSessionLeases.leaseNodeRunId })
          .from(runtimeSessionLeases)
          .where(
            and(
              eq(runtimeSessionLeases.protocol, 'claude-code'),
              eq(runtimeSessionLeases.sessionId, 'native-business-2'),
            ),
          )
          .limit(1)
      )[0],
    ).toEqual({ holder: null })
  })

  /** A run asks for a session, as every process does that works on it. */
  const claimBy = (currentNodeRunId: string, sessionId: string, leaseNonceDigest: string) => ({
    protocol: 'opencode' as const,
    sessionId,
    taskId: 'task-lease',
    nodeId: 'node-a',
    currentNodeRunId,
    leaseNonceDigest,
  })
  const sessionOf = async (db: PersistenceDb, id: string) =>
    (await readNodeRunFixtures(db, { id }, { limit: 1 }))[0]?.opencodeSessionId

  // Until 2026-12-31 a run could be given a session only once. So the next hosted service could not take over an agent at work.
  test('a run that is taken over while its agent is at work goes on in the same session', async () => {
    const db = await seedTaskRuns(harness.db)
    const operations = createRuntimeSessionLeaseOperations(db)
    const first = await claimNewRuntimeSession(operations, claimBy('run-1', 'native-1', 'nonce-1'))
    // … but only when the service before it has left it.
    await expect(
      claimNewRuntimeSession(operations, claimBy('run-1', 'native-1', 'nonce-2')),
    ).rejects.toMatchObject({ reason: 'lease-held' })
    expect(await releaseRuntimeSessionLease(operations, first)).toBe(true)

    // The agent says again which session it works in …
    const second = await claimNewRuntimeSession(operations, claimBy('run-1', 'native-1', 'nonce-2'))
    expect(second).toEqual({ ...first, leaseNonceDigest: 'nonce-2' })
    expect(await releaseRuntimeSessionLease(operations, second)).toBe(true)
    // … or it was told to go on in the session of an earlier run.
    const third = await preclaimRuntimeSessionResume(
      operations,
      claimBy('run-1', 'native-1', 'nonce-3'),
    )
    expect(await confirmRuntimeSessionResume(operations, third)).toBe(true)
    expect(await getRuntimeSessionLease(operations, 'opencode', 'native-1')).toMatchObject({
      createdNodeRunId: 'run-1',
      leaseNodeRunId: 'run-1',
      leaseNonceDigest: 'nonce-3',
    })
    expect(await sessionOf(db, 'run-1')).toBe('native-1')
  })

  // … and a child of a fan-out that a restart had cut short failed as soon as its new agent said a word.
  test('a run that starts over in its own row goes into the session of its new agent', async () => {
    const db = await seedTaskRuns(harness.db)
    const operations = createRuntimeSessionLeaseOperations(db)
    const first = await claimNewRuntimeSession(operations, claimBy('run-1', 'native-1', 'nonce-1'))
    expect(await releaseRuntimeSessionLease(operations, first)).toBe(true)
    await claimNewRuntimeSession(operations, claimBy('run-1', 'native-2', 'nonce-2'))
    expect(await sessionOf(db, 'run-1')).toBe('native-2')
    expect(await getRuntimeSessionLease(operations, 'opencode', 'native-2')).toMatchObject({
      createdNodeRunId: 'run-1',
      leaseNodeRunId: 'run-1',
    })
    // The one before is left as it is. It is still there for a run that is told to go on in it, and this one is not.
    expect(await getRuntimeSessionLease(operations, 'opencode', 'native-1')).toMatchObject({
      createdNodeRunId: 'run-1',
      leaseNodeRunId: null,
    })
    await expect(
      preclaimRuntimeSessionResume(operations, claimBy('run-1', 'native-1', 'nonce-3')),
    ).rejects.toMatchObject({ reason: 'run-not-claimable' })
    const later = await preclaimRuntimeSessionResume(
      operations,
      claimBy('run-2', 'native-1', 'nonce-4'),
    )
    expect(await confirmRuntimeSessionResume(operations, later)).toBe(true)
    // Nor does it get the session of another run by saying so.
    await expect(
      claimNewRuntimeSession(operations, claimBy('run-3', 'native-2', 'nonce-5')),
    ).rejects.toMatchObject({ reason: 'owner-conflict' })
  })

  test('a run is given no session of another node, and none that is about to be exchanged for a new one', async () => {
    const db = await seedTaskRuns(harness.db)
    await nodeRunFixture(db, {
      id: 'run-b',
      taskId: 'task-lease',
      nodeId: 'node-b',
      status: 'running',
    })
    const operations = createRuntimeSessionLeaseOperations(db)
    const first = await claimNewRuntimeSession(operations, claimBy('run-1', 'native-1', 'nonce-1'))
    expect(await releaseRuntimeSessionLease(operations, first)).toBe(true)
    await expect(
      preclaimRuntimeSessionResume(operations, {
        ...claimBy('run-b', 'native-1', 'nonce-2'),
        nodeId: 'node-b',
      }),
    ).rejects.toMatchObject({ reason: 'owner-mismatch' })

    const second = await preclaimRuntimeSessionResume(
      operations,
      claimBy('run-1', 'native-1', 'nonce-3'),
    )
    expect(await markRuntimeSessionResetPending(operations, second)).toBe(true)
    await expect(
      preclaimRuntimeSessionResume(operations, claimBy('run-2', 'native-1', 'nonce-4')),
    ).rejects.toMatchObject({ reason: 'reset-pending' })
    expect(await getRuntimeSessionLease(operations, 'opencode', 'native-1')).toMatchObject({
      nodeId: 'node-a',
      leaseNodeRunId: 'run-1',
      resetPending: true,
    })
    for (const run of ['run-b', 'run-2']) expect(await sessionOf(db, run)).toBeNull()
  })

  test('MCP turns resume under the same single-writer lease and release after proven reap', async () => {
    const db = await seedMcpTurn(harness.db)
    const leases = createMcpRuntimeTestLeaseOperations(db)
    const first = await leases.claimNew({
      protocol: 'opencode',
      runtimeSessionId: 'native-mcp-lease',
      testSessionId: 'test-session-lease',
      turnId: 'turn-1',
      leaseNonceDigest: HASH,
      leasedAt: 10,
    })
    expect(await leases.release(first)).toBe(true)

    const { mcpRuntimeTestTurns, mcpRuntimeTestSessions, mcpRuntimeTestSessionLeases } =
      tablesOf(db)
    await db
      .update(mcpRuntimeTestTurns)
      .set({ status: 'succeeded', captureState: 'complete', finishedAt: 2, durationMs: 1 })
      .where(eq(mcpRuntimeTestTurns.id, 'turn-1'))
    await insertOne(db, mcpRuntimeTestTurns, {
      id: 'turn-2',
      sessionId: 'test-session-lease',
      seq: 2,
      clientMessageId: 'message-2',
      promptText: 'second',
      status: 'running',
      hardDeadlineAt: 10_000,
      captureState: 'live',
      startedAt: 3,
      createdAt: 3,
    })
    await db
      .update(mcpRuntimeTestSessions)
      .set({ inFlightTurnId: 'turn-2', turnSeq: 2, sessionVersion: 2, updatedAt: 3 })
      .where(eq(mcpRuntimeTestSessions.id, 'test-session-lease'))

    const second = await leases.preclaim({
      protocol: 'opencode',
      runtimeSessionId: 'native-mcp-lease',
      testSessionId: 'test-session-lease',
      turnId: 'turn-2',
      leaseNonceDigest: HASH,
      leasedAt: 20,
    })
    await expect(
      leases.preclaim({
        protocol: 'opencode',
        runtimeSessionId: 'native-mcp-lease',
        testSessionId: 'test-session-lease',
        turnId: 'turn-2',
        leaseNonceDigest: 'b'.repeat(64),
      }),
    ).rejects.toThrow('mcp-test-session-conflict')
    expect(await leases.repairAfterReap('test-session-lease', 'turn-2', true)).toBe(true)
    expect(await leases.release(second)).toBe(false)
    expect(
      (
        await db
          .select({
            currentTurnId: mcpRuntimeTestSessionLeases.currentTurnId,
            holder: mcpRuntimeTestSessionLeases.leaseTurnId,
          })
          .from(mcpRuntimeTestSessionLeases)
          .limit(1)
      )[0],
    ).toEqual({ currentTurnId: 'turn-2', holder: null })
  })

  test('MCP conversation reset atomically rotates its unique native lease', async () => {
    const db = await seedMcpTurn(harness.db, 'claude-code')
    const leases = createMcpRuntimeTestLeaseOperations(db)
    const first = await leases.claimNew({
      protocol: 'claude-code',
      runtimeSessionId: 'native-mcp-lease',
      testSessionId: 'test-session-lease',
      turnId: 'turn-1',
      leaseNonceDigest: HASH,
      leasedAt: 10,
    })
    const { mcpRuntimeTestSessions, mcpRuntimeTestSessionLeases } = tablesOf(db)
    await db
      .update(mcpRuntimeTestSessions)
      .set({ nativeSessionState: 'unusable' })
      .where(eq(mcpRuntimeTestSessions.id, 'test-session-lease'))

    const rotated = await leases.rotate(first, 'native-mcp-after-reset')

    expect(rotated.runtimeSessionId).toBe('native-mcp-after-reset')
    expect(
      (
        await db
          .select({ runtimeSessionId: mcpRuntimeTestSessions.runtimeSessionId })
          .from(mcpRuntimeTestSessions)
          .where(eq(mcpRuntimeTestSessions.id, 'test-session-lease'))
          .limit(1)
      )[0],
    ).toEqual({ runtimeSessionId: 'native-mcp-after-reset' })
    expect(
      (
        await db
          .select({ runtimeSessionId: mcpRuntimeTestSessionLeases.runtimeSessionId })
          .from(mcpRuntimeTestSessionLeases)
          .where(eq(mcpRuntimeTestSessionLeases.testSessionId, 'test-session-lease'))
          .limit(1)
      )[0],
    ).toEqual({ runtimeSessionId: 'native-mcp-after-reset' })
    expect(await leases.release(first)).toBe(false)
    expect(await leases.release(rotated)).toBe(true)
  })

  test('MCP lease claims must match the logical session runtime protocol', async () => {
    const db = await seedMcpTurn(harness.db, 'opencode')
    const leases = createMcpRuntimeTestLeaseOperations(db)
    await expect(
      leases.claimNew({
        protocol: 'claude-code',
        runtimeSessionId: 'native-mcp-lease',
        testSessionId: 'test-session-lease',
        turnId: 'turn-1',
        leaseNonceDigest: HASH,
      }),
    ).rejects.toThrow('mcp-test-session-conflict')
  })

  test('MCP conversation reset requires a durable unusable fence before rotation', async () => {
    const db = await seedMcpTurn(harness.db, 'claude-code')
    const leases = createMcpRuntimeTestLeaseOperations(db)
    const first = await leases.claimNew({
      protocol: 'claude-code',
      runtimeSessionId: 'native-mcp-lease',
      testSessionId: 'test-session-lease',
      turnId: 'turn-1',
      leaseNonceDigest: HASH,
    })
    await expect(leases.rotate(first, 'unannounced-native-id')).rejects.toThrow(
      'mcp-test-session-conflict',
    )
    const { mcpRuntimeTestSessions } = tablesOf(db)
    expect(
      (
        await db
          .select({ runtimeSessionId: mcpRuntimeTestSessions.runtimeSessionId })
          .from(mcpRuntimeTestSessions)
          .where(eq(mcpRuntimeTestSessions.id, 'test-session-lease'))
          .limit(1)
      )[0],
    ).toEqual({ runtimeSessionId: 'native-mcp-lease' })
  })

  test('MCP conversation reset collision rolls back pointer, lease, and fence state', async () => {
    const db = await seedMcpTurn(harness.db, 'claude-code')
    const leases = createMcpRuntimeTestLeaseOperations(db)
    const first = await leases.claimNew({
      protocol: 'claude-code',
      runtimeSessionId: 'native-mcp-lease',
      testSessionId: 'test-session-lease',
      turnId: 'turn-1',
      leaseNonceDigest: HASH,
    })
    const { mcpRuntimeTestSessions, users, mcpRuntimeTestTurns, mcpRuntimeTestSessionLeases } =
      tablesOf(db)
    await db
      .update(mcpRuntimeTestSessions)
      .set({ nativeSessionState: 'unusable' })
      .where(eq(mcpRuntimeTestSessions.id, 'test-session-lease'))

    await insertOne(db, users, {
      id: 'user-other',
      username: 'user-other',
      displayName: 'Other Lease User',
      createdAt: 1,
      updatedAt: 1,
    })
    await insertOne(db, mcpRuntimeTestSessions, {
      id: 'test-session-other',
      mcpId: 'mcp-lease',
      ownerUserId: 'user-other',
      clientCreateId: 'create-other',
      clientCreateDigest: HASH,
      status: 'active',
      mcpConfigHash: HASH,
      runtimeRowId: 'runtime-lease',
      runtimeName: 'claude-code',
      runtimeProtocol: 'claude-code',
      runtimeSnapshotJson: '{}',
      runtimeBinaryPath: '/mock/claude-code',
      runtimeSessionId: 'native-mcp-taken',
      nativeSessionState: 'ready',
      inFlightTurnId: 'turn-other',
      turnSeq: 1,
      sessionVersion: 1,
      scratchRoot: '/tmp/test-session-other',
      cleanupState: 'not-started',
      createdAt: 1,
      updatedAt: 1,
    })
    await insertOne(db, mcpRuntimeTestTurns, {
      id: 'turn-other',
      sessionId: 'test-session-other',
      seq: 1,
      clientMessageId: 'message-other',
      promptText: 'other',
      status: 'running',
      hardDeadlineAt: 10_000,
      captureState: 'live',
      startedAt: 1,
      createdAt: 1,
    })
    await leases.claimNew({
      protocol: 'claude-code',
      runtimeSessionId: 'native-mcp-taken',
      testSessionId: 'test-session-other',
      turnId: 'turn-other',
      leaseNonceDigest: 'b'.repeat(64),
    })

    await expect(leases.rotate(first, 'native-mcp-taken')).rejects.toThrow()
    expect(
      (
        await db
          .select({
            runtimeSessionId: mcpRuntimeTestSessions.runtimeSessionId,
            nativeSessionState: mcpRuntimeTestSessions.nativeSessionState,
          })
          .from(mcpRuntimeTestSessions)
          .where(eq(mcpRuntimeTestSessions.id, 'test-session-lease'))
          .limit(1)
      )[0],
    ).toEqual({ runtimeSessionId: 'native-mcp-lease', nativeSessionState: 'unusable' })
    expect(
      (
        await db
          .select({
            runtimeSessionId: mcpRuntimeTestSessionLeases.runtimeSessionId,
            holder: mcpRuntimeTestSessionLeases.leaseTurnId,
          })
          .from(mcpRuntimeTestSessionLeases)
          .where(eq(mcpRuntimeTestSessionLeases.testSessionId, 'test-session-lease'))
          .limit(1)
      )[0],
    ).toEqual({ runtimeSessionId: 'native-mcp-lease', holder: 'turn-1' })
  })
})

describeEachProvider('native runtime session lease migration constraint', (harness) => {
  test('migration fence rejects neutral or non-boolean reset_pending states', async () => {
    const db = harness.db
    await seedTaskRuns(db)
    const operations = createRuntimeSessionLeaseOperations(db)
    const first = await claimNewRuntimeSession(operations, {
      protocol: 'claude-code',
      sessionId: 'native-reset-trigger',
      taskId: 'task-lease',
      nodeId: 'node-a',
      currentNodeRunId: 'run-1',
      leaseNonceDigest: 'nonce-reset-trigger',
    })
    expect(await releaseRuntimeSessionLease(operations, first)).toBe(true)
    expect(() =>
      rawExec(
        db,
        sql`UPDATE runtime_session_leases SET reset_pending = 1
        WHERE protocol = 'claude-code' AND session_id = 'native-reset-trigger'`,
      ),
    ).toThrow()
    expect(() =>
      rawExec(
        db,
        sql`UPDATE runtime_session_leases SET reset_pending = 2
        WHERE protocol = 'claude-code' AND session_id = 'native-reset-trigger'`,
      ),
    ).toThrow()
    const { runtimeSessionLeases } = tablesOf(db)
    await db
      .delete(runtimeSessionLeases)
      .where(eq(runtimeSessionLeases.sessionId, 'native-reset-trigger'))
    expect(
      await getRuntimeSessionLease(operations, 'claude-code', 'native-reset-trigger'),
    ).toBeUndefined()
  })
})
