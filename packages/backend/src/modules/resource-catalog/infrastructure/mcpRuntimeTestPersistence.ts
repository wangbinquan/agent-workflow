// RFC-359 W4-B2 —— MCP 运行时测试（playground）的会话 / 轮次 / 事件持久化：一份实现，两个 provider 共用。
// 此前 sqlite / postgresql 两份约两千行只差同步 / 异步形态与客户端类型（对拍脚本归一后 0 处语义差异）。

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import { runResourceCatalogTransaction } from './resourceCatalogTransaction'
import type {
  McpRuntimeTestAcceptMessageInput,
  McpRuntimeTestAdmittedTurn,
  McpRuntimeTestBootRecoveryInput,
  McpRuntimeTestBroadcastSnapshot,
  McpRuntimeTestCreatePersistenceInput,
  McpRuntimeTestEventAppendResult,
  McpRuntimeTestExpiredTurnResult,
  McpRuntimeTestPersistence,
  McpRuntimeTestQuarantinedCandidate,
  McpRuntimeTestRunningRef,
  McpRuntimeTestSettlementInput,
  McpRuntimeTestSpawnReceiptInput,
} from '../application/mcps/runtimeTestPersistence'
import { ConflictError, NotFoundError } from '@/platform/errors/domainErrors'

type SessionRow = PersistenceTables['mcpRuntimeTestSessions']['$inferSelect']
type TurnRow = PersistenceTables['mcpRuntimeTestTurns']['$inferSelect']
const UNUSABLE_NATIVE_SESSION_STATE: SessionRow['nativeSessionState'] = 'unusable'
const QUARANTINED_CLEANUP_STATE: SessionRow['cleanupState'] = 'quarantined'
const RUNNING_TURN_STATUS: TurnRow['status'] = 'running'

function isTerminalTurn(status: TurnRow['status']): boolean {
  return !['queued', 'running'].includes(status)
}

function canResumeNativeSession(
  session: Pick<
    SessionRow,
    'nativeSessionState' | 'runtimeSessionId' | 'continuationBlockedReason'
  >,
): boolean {
  return (
    session.nativeSessionState === 'ready' &&
    session.runtimeSessionId !== null &&
    session.continuationBlockedReason === null
  )
}

/**
 * RFC-359 W8-T28 —— 目录写事务 + 唯一键冲突整笔重来。给「先查一眼、没有就插一条」那几笔用。
 *
 * 这类形状**行锁救不了**：`runResourceCatalogTransaction` 在 PG 上是 SERIALIZABLE，快照在事务第一条
 * 语句就冻住了，`lockAggregateRoot` 只是排队等锁、**不会刷新快照**（实测：给 `appendEvent` 加会话
 * 行锁后，后一笔仍然算出同一个 `eventSeq` 并撞 23505）。而 23505 不是 40001，
 * `retryPostgresqlSerialization` 的判据不认，于是裸驱动错误直接冒到 HTTP 边界变成 500——SQLite 那边
 * `BEGIN IMMEDIATE` 独占，第二笔读到的是对方提交后的状态，走的是干净的 4xx。两个引擎收场不一样。
 *
 * 正解是**换一笔事务重来**：新事务取新快照，读得到对方已提交的行，于是序号自然往后排、「已存在」
 * 的前置检查自然命中，收敛回与 SQLite 相同的那条路。判据走能力矩阵的 `classifyError`（PG 的 23505
 * 与 SQLite 的 SQLITE_CONSTRAINT_UNIQUE 同归 'unique-violation'），与 `terminalMaintenancePersistence` /
 * `runtimeSessionLeaseOperations` 是同一条。事务体只碰数据库、失败的一笔已整笔回滚，重跑无副作用。
 *
 * 预算 5 次：冲突方重跑时读的是**已提交**的新状态，一次就能排开；预算是给三方以上同时抢的余量。
 */
const UNIQUE_VIOLATION_ATTEMPTS = 5

async function runCatalogTransactionRetryingUniqueViolations<T>(
  db: PersistenceDb,
  body: (tx: Parameters<Parameters<typeof runResourceCatalogTransaction>[1]>[0]) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await runResourceCatalogTransaction(db, body)
    } catch (error) {
      if (
        attempt >= UNIQUE_VIOLATION_ATTEMPTS - 1 ||
        engineOf(db).classifyError(error) !== 'unique-violation'
      ) {
        throw error
      }
    }
  }
}

export function createMcpRuntimeTestPersistence(
  db: PersistenceDb,
  beforeWrite?: (tx: PersistenceDb) => Promise<void>,
): McpRuntimeTestPersistence {
  const guarded =
    <T>(body: (tx: PersistenceDb) => Promise<T>) =>
    async (tx: PersistenceDb): Promise<T> => {
      await beforeWrite?.(tx)
      return body(tx)
    }
  const write = <T>(body: (tx: PersistenceDb) => Promise<T>) =>
    runResourceCatalogTransaction(db, guarded(body))
  const retryUnique = <T>(body: (tx: PersistenceDb) => Promise<T>) =>
    runCatalogTransactionRetryingUniqueViolations(db, guarded(body))
  const persistence: McpRuntimeTestPersistence = {
    identity: db,

    async appendEvent(input): Promise<McpRuntimeTestEventAppendResult> {
      // 事件序号是「读出 max、加一、插回」，撞 `uniq_mcp_runtime_test_events_session_seq` 时
      // 换一笔事务重来（见 `runCatalogTransactionRetryingUniqueViolations` 的注释：这里行锁无效，因为快照不会刷新）。
      // 抛出去的话这条事件就丢了，抓取被判失败、整个测试台会话被标成 unusable——而 SQLite 上两条
      // 都好端端落库。
      return retryUnique(async (tx) => {
        const { mcpRuntimeTestTurns, mcpRuntimeTestEvents, mcpRuntimeTestSessions } = tablesOf(tx)
        const turn = await first(
          tx
            .select({
              captureState: mcpRuntimeTestTurns.captureState,
              lastEventSeq: mcpRuntimeTestTurns.captureLastEventSeq,
              eventBytes: mcpRuntimeTestTurns.captureEventBytes,
              firstEventSeq: mcpRuntimeTestTurns.captureFirstEventSeq,
            })
            .from(mcpRuntimeTestTurns)
            .where(
              and(
                eq(mcpRuntimeTestTurns.id, input.turnId),
                eq(mcpRuntimeTestTurns.sessionId, input.sessionId),
              ),
            ),
        )
        if (turn === undefined) {
          throw new NotFoundError('mcp-test-turn-not-found', 'MCP test turn not found')
        }
        if (turn.captureState !== 'live') return 'stopped'
        if (input.externalEventKey !== null) {
          const duplicate = await first(
            tx
              .select({ id: mcpRuntimeTestEvents.id })
              .from(mcpRuntimeTestEvents)
              .where(
                and(
                  eq(mcpRuntimeTestEvents.testSessionId, input.sessionId),
                  eq(mcpRuntimeTestEvents.externalEventKey, input.externalEventKey),
                ),
              ),
          )
          if (duplicate !== undefined) return 'duplicate'
        }
        const sessionEventCount =
          (
            await first(
              tx
                .select({ count: count() })
                .from(mcpRuntimeTestEvents)
                .where(eq(mcpRuntimeTestEvents.testSessionId, input.sessionId)),
            )
          )?.count ?? 0
        const sessionBytes =
          (
            await first(
              tx
                .select({
                  // `.mapWith(Number)`：PostgreSQL 的 sum(bigint) 是 numeric，驱动按 SQLSTATE 规范
                  // 原样交回**字符串**；没有 mapper 的话这里会拿到 '12345' 并在算术里变成拼接。
                  bytes: sql`coalesce(sum(${mcpRuntimeTestTurns.captureEventBytes}), 0)`.mapWith(
                    Number,
                  ),
                })
                .from(mcpRuntimeTestTurns)
                .where(eq(mcpRuntimeTestTurns.sessionId, input.sessionId)),
            )
          )?.bytes ?? 0
        if (
          input.payloadBytes > input.maxSingleEventBytes ||
          sessionEventCount >= input.maxSessionRows ||
          sessionBytes + input.payloadBytes > input.maxSessionBytes
        ) {
          await tx
            .update(mcpRuntimeTestTurns)
            .set({ captureState: 'truncated', captureIncompleteReason: null })
            .where(eq(mcpRuntimeTestTurns.id, input.turnId))
          await tx
            .update(mcpRuntimeTestSessions)
            .set({
              continuationBlockedReason: sql`CASE
                WHEN ${mcpRuntimeTestSessions.continuationBlockedReason} IN ('mcp-config-changed', 'runtime-profile-changed')
                  THEN ${mcpRuntimeTestSessions.continuationBlockedReason}
                ELSE 'capture-truncated'
              END`,
            })
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId))
          return 'truncated'
        }
        const last = await first(
          tx
            .select({ seq: mcpRuntimeTestEvents.eventSeq })
            .from(mcpRuntimeTestEvents)
            .where(eq(mcpRuntimeTestEvents.testSessionId, input.sessionId))
            .orderBy(desc(mcpRuntimeTestEvents.eventSeq))
            .limit(1),
        )
        const eventSeq = (last?.seq ?? 0) + 1
        await insertOne(tx, mcpRuntimeTestEvents, {
          testSessionId: input.sessionId,
          firstSeenTurnId: input.turnId,
          eventSeq,
          ts: input.ts,
          kind: input.kind,
          payload: input.payload,
          sessionId: input.runtimeSessionId,
          parentSessionId: input.parentSessionId,
          source: input.source,
          externalEventKey: input.externalEventKey,
        })
        await tx
          .update(mcpRuntimeTestTurns)
          .set({
            captureFirstEventSeq: turn.firstEventSeq ?? eventSeq,
            captureLastEventSeq: eventSeq,
            captureEventBytes: turn.eventBytes + input.payloadBytes,
          })
          .where(eq(mcpRuntimeTestTurns.id, input.turnId))
        return 'appended'
      })
    },

    async loadRuntimeSessionId(sessionId) {
      const { mcpRuntimeTestSessions } = tablesOf(db)
      return (
        await first(
          db
            .select({ runtimeSessionId: mcpRuntimeTestSessions.runtimeSessionId })
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, sessionId)),
        )
      )?.runtimeSessionId
    },

    async setRootSession(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns, mcpRuntimeTestEvents } = tablesOf(tx)
        const row = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        if (row === undefined) {
          throw new NotFoundError('mcp-test-session-not-found', 'MCP test session not found')
        }
        const turn = await first(
          tx
            .select({ captureState: mcpRuntimeTestTurns.captureState })
            .from(mcpRuntimeTestTurns)
            .where(eq(mcpRuntimeTestTurns.id, input.turnId)),
        )
        if (turn === undefined) {
          throw new NotFoundError('mcp-test-turn-not-found', 'MCP test turn not found')
        }
        if (
          input.previousRuntimeSessionId !== undefined &&
          row.runtimeSessionId !== input.previousRuntimeSessionId
        ) {
          throw new ConflictError(
            'mcp-test-runtime-session-changed',
            'runtime conversation reset did not match the persisted native session',
          )
        }
        if (row.runtimeSessionId !== null && row.runtimeSessionId !== input.runtimeSessionId) {
          await tx
            .update(mcpRuntimeTestSessions)
            .set({ nativeSessionState: 'unusable' })
            .where(eq(mcpRuntimeTestSessions.id, row.id))
          throw new ConflictError(
            'mcp-test-runtime-session-changed',
            'runtime returned a different native session id',
          )
        }
        if (row.runtimeSessionId === null) {
          await tx
            .update(mcpRuntimeTestSessions)
            .set({ runtimeSessionId: input.runtimeSessionId })
            .where(eq(mcpRuntimeTestSessions.id, row.id))
        }
        if (input.previousRuntimeSessionId !== undefined) {
          await tx
            .update(mcpRuntimeTestEvents)
            .set({ sessionId: input.runtimeSessionId })
            .where(
              and(
                eq(mcpRuntimeTestEvents.testSessionId, input.sessionId),
                eq(mcpRuntimeTestEvents.sessionId, input.previousRuntimeSessionId),
                isNull(mcpRuntimeTestEvents.parentSessionId),
              ),
            )
          await tx
            .update(mcpRuntimeTestEvents)
            .set({ parentSessionId: input.runtimeSessionId })
            .where(
              and(
                eq(mcpRuntimeTestEvents.testSessionId, input.sessionId),
                eq(mcpRuntimeTestEvents.parentSessionId, input.previousRuntimeSessionId),
              ),
            )
          await tx
            .update(mcpRuntimeTestSessions)
            .set({ nativeSessionState: 'ready' })
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId))
        }
        return { captureLive: turn.captureState === 'live' }
      })
    },

    async markRootSessionResetPending(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        const row = await first(
          tx
            .select({ runtimeSessionId: mcpRuntimeTestSessions.runtimeSessionId })
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        if (row?.runtimeSessionId !== input.runtimeSessionId) {
          throw new ConflictError(
            'mcp-test-runtime-session-changed',
            'runtime conversation reset did not match the persisted native session',
          )
        }
        const turn = await first(
          tx
            .select({ captureState: mcpRuntimeTestTurns.captureState })
            .from(mcpRuntimeTestTurns)
            .where(eq(mcpRuntimeTestTurns.id, input.turnId)),
        )
        if (turn === undefined) {
          throw new NotFoundError('mcp-test-turn-not-found', 'MCP test turn not found')
        }
        await tx
          .update(mcpRuntimeTestSessions)
          .set({ nativeSessionState: 'unusable' })
          .where(eq(mcpRuntimeTestSessions.id, input.sessionId))
        return { captureLive: turn.captureState === 'live' }
      })
    },

    async markCaptureTerminal(input) {
      await write(async (tx) => {
        const { mcpRuntimeTestTurns, mcpRuntimeTestSessions } = tablesOf(tx)
        const turn = await first(
          tx
            .select({ captureState: mcpRuntimeTestTurns.captureState })
            .from(mcpRuntimeTestTurns)
            .where(eq(mcpRuntimeTestTurns.id, input.turnId)),
        )
        if (turn === undefined || turn.captureState === 'incomplete') return
        if (turn.captureState === 'truncated' && input.state !== 'incomplete') return
        await tx
          .update(mcpRuntimeTestTurns)
          .set({ captureState: input.state, captureIncompleteReason: input.reason })
          .where(eq(mcpRuntimeTestTurns.id, input.turnId))
        if (input.state !== 'complete') {
          await tx
            .update(mcpRuntimeTestSessions)
            .set({
              continuationBlockedReason: sql`CASE
                WHEN ${mcpRuntimeTestSessions.continuationBlockedReason} IN ('mcp-config-changed', 'runtime-profile-changed')
                  THEN ${mcpRuntimeTestSessions.continuationBlockedReason}
                WHEN ${input.state === 'incomplete'} THEN 'capture-incomplete'
                WHEN ${mcpRuntimeTestSessions.continuationBlockedReason} IS NULL
                  THEN 'capture-truncated'
                ELSE ${mcpRuntimeTestSessions.continuationBlockedReason}
              END`,
            })
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId))
        }
      })
    },

    async shutdown(now, idleDeadlineAt) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        const sessions = await tx
          .select()
          .from(mcpRuntimeTestSessions)
          .where(inArray(mcpRuntimeTestSessions.status, ['active', 'ending']))
        const rows: McpRuntimeTestRunningRef[] = []
        for (const session of sessions) {
          if (session.inFlightTurnId === null) continue
          const turn = await first(
            tx
              .select()
              .from(mcpRuntimeTestTurns)
              .where(eq(mcpRuntimeTestTurns.id, session.inFlightTurnId)),
          )
          if (turn?.status === 'queued') {
            const timedOut = turn.hardDeadlineAt <= now
            await tx
              .update(mcpRuntimeTestTurns)
              .set({
                status: timedOut ? 'timed_out' : 'interrupted',
                cancelRequestedAt: timedOut ? turn.cancelRequestedAt : now,
                captureState: 'complete',
                captureIncompleteReason: null,
                failureCode: timedOut ? 'mcp-test-turn-timeout' : 'mcp-test-daemon-shutdown',
                finishedAt: now,
                durationMs: Math.max(0, now - turn.createdAt),
              })
              .where(eq(mcpRuntimeTestTurns.id, turn.id))
            const resumable = session.status === 'active' && canResumeNativeSession(session)
            await tx
              .update(mcpRuntimeTestSessions)
              .set(
                resumable
                  ? {
                      inFlightTurnId: null,
                      idleDeadlineAt,
                      sessionVersion: session.sessionVersion + 1,
                      updatedAt: now,
                    }
                  : {
                      status: 'ending',
                      endReason: session.endReason ?? 'session-unusable',
                      inFlightTurnId: null,
                      idleDeadlineAt: null,
                      sessionVersion: session.sessionVersion + 1,
                      updatedAt: now,
                      ...(session.status === 'active'
                        ? { nativeSessionState: UNUSABLE_NATIVE_SESSION_STATE }
                        : {}),
                    },
              )
              .where(eq(mcpRuntimeTestSessions.id, session.id))
            rows.push({ sessionId: session.id, turnId: null })
          } else if (turn?.status === 'running') {
            await tx
              .update(mcpRuntimeTestTurns)
              .set({
                cancelRequestedAt: turn.cancelRequestedAt ?? now,
                failureCode:
                  turn.failureCode ??
                  (turn.hardDeadlineAt <= now
                    ? 'mcp-test-turn-timeout'
                    : 'mcp-test-daemon-shutdown'),
              })
              .where(eq(mcpRuntimeTestTurns.id, turn.id))
            await tx
              .update(mcpRuntimeTestSessions)
              .set({ sessionVersion: session.sessionVersion + 1, updatedAt: now })
              .where(eq(mcpRuntimeTestSessions.id, session.id))
            rows.push({ sessionId: session.id, turnId: turn.id })
          } else {
            rows.push({ sessionId: session.id, turnId: null })
          }
        }
        return rows
      })
    },

    async listEndingWithoutInFlight() {
      const { mcpRuntimeTestSessions } = tablesOf(db)
      const rows = await db
        .select({ id: mcpRuntimeTestSessions.id })
        .from(mcpRuntimeTestSessions)
        .where(
          and(
            eq(mcpRuntimeTestSessions.status, 'ending'),
            isNull(mcpRuntimeTestSessions.inFlightTurnId),
          ),
        )
      return rows.map((row) => row.id)
    },

    async findCreateReceipt(input) {
      const { mcpRuntimeTestCreateReceipts } = tablesOf(db)
      return (
        (await first(
          db
            .select()
            .from(mcpRuntimeTestCreateReceipts)
            .where(
              and(
                eq(mcpRuntimeTestCreateReceipts.mcpId, input.mcpId),
                eq(mcpRuntimeTestCreateReceipts.ownerUserId, input.ownerUserId),
                eq(mcpRuntimeTestCreateReceipts.clientCreateId, input.clientCreateId),
              ),
            ),
        )) ?? null
      )
    },

    async create(input: McpRuntimeTestCreatePersistenceInput) {
      // 「先查有没有活会话、没有就插一条」是 check-then-insert：PG 的 SSI **大多数**时候能把两笔
      // 并发认成读写依赖环、给后一笔 40001 并整笔重放，但不是每次——实测 40 轮里必有几轮是先撞上
      // `uniq_mcp_runtime_test_sessions_owner_mcp_live`（同一人同一 MCP 只能有一个活会话的库面表达）
      // 抛 23505 冒成 500，而 SQLite 上永远是干净的 `mcp-test-session-exists` 409。
      // 换一笔事务重来即可：新快照读得到对方刚提交的活会话，走回上面那条 409（还带着会话 id）。
      // 幂等键相同的两笔并发同理——重跑时读得到对方的 receipt，按重放返回同一个会话。
      return retryUnique(async (tx) => {
        const {
          mcpRuntimeTestCreateReceipts,
          mcpRuntimeTestSessions,
          mcpRuntimeTestTurns,
          mcpRuntimeTestSessionLeases,
        } = tablesOf(tx)
        const replay = await first(
          tx
            .select()
            .from(mcpRuntimeTestCreateReceipts)
            .where(
              and(
                eq(mcpRuntimeTestCreateReceipts.mcpId, input.mcpId),
                eq(mcpRuntimeTestCreateReceipts.ownerUserId, input.ownerUserId),
                eq(mcpRuntimeTestCreateReceipts.clientCreateId, input.clientCreateId),
              ),
            ),
        )
        if (replay !== undefined) {
          if (replay.requestDigest !== input.requestDigest) {
            throw new ConflictError(
              'mcp-test-idempotency-mismatch',
              'clientCreateId was already used with different inputs',
            )
          }
          return {
            sessionId: replay.sessionId,
            acceptedTurnId: replay.acceptedTurnId,
            shouldQueue: false,
          }
        }
        const live = await first(
          tx
            .select({ id: mcpRuntimeTestSessions.id, status: mcpRuntimeTestSessions.status })
            .from(mcpRuntimeTestSessions)
            .where(
              and(
                eq(mcpRuntimeTestSessions.mcpId, input.mcpId),
                eq(mcpRuntimeTestSessions.ownerUserId, input.ownerUserId),
                inArray(mcpRuntimeTestSessions.status, ['active', 'ending']),
              ),
            ),
        )
        if (live !== undefined) {
          throw new ConflictError(
            'mcp-test-session-exists',
            'an MCP test session is already active',
            { sessionId: live.id, status: live.status },
          )
        }
        const quarantined = await first(
          tx
            .select({ id: mcpRuntimeTestSessions.id })
            .from(mcpRuntimeTestSessions)
            .where(
              and(
                eq(mcpRuntimeTestSessions.mcpId, input.mcpId),
                eq(mcpRuntimeTestSessions.ownerUserId, input.ownerUserId),
                eq(mcpRuntimeTestSessions.cleanupState, 'quarantined'),
              ),
            ),
        )
        if (quarantined !== undefined) {
          throw new ConflictError(
            'mcp-test-cleanup-quarantined',
            'a previous MCP test could not be safely cleaned up',
            { sessionId: quarantined.id },
          )
        }
        const replaceable = await tx
          .select({ id: mcpRuntimeTestSessions.id })
          .from(mcpRuntimeTestSessions)
          .where(
            and(
              eq(mcpRuntimeTestSessions.mcpId, input.mcpId),
              eq(mcpRuntimeTestSessions.ownerUserId, input.ownerUserId),
              eq(mcpRuntimeTestSessions.status, 'ended'),
              eq(mcpRuntimeTestSessions.cleanupState, 'complete'),
            ),
          )
        for (const previous of replaceable) {
          // The lease restricts deletion of its turns. Remove the completed session's
          // lease first, before deleting the parent cascades to those turns.
          await tx
            .delete(mcpRuntimeTestSessionLeases)
            .where(eq(mcpRuntimeTestSessionLeases.testSessionId, previous.id))
          await tx.delete(mcpRuntimeTestSessions).where(eq(mcpRuntimeTestSessions.id, previous.id))
        }
        await insertOne(tx, mcpRuntimeTestSessions, {
          id: input.sessionId,
          mcpId: input.mcpId,
          ownerUserId: input.ownerUserId,
          clientCreateId: input.clientCreateId,
          clientCreateDigest: input.requestDigest,
          status: 'active',
          endReason: null,
          mcpConfigHash: input.mcpConfigHash,
          runtimeRowId: input.runtimeRowId,
          runtimeName: input.runtimeName,
          runtimeProtocol: input.runtimeProtocol,
          runtimeSnapshotJson: input.runtimeSnapshotJson,
          runtimeBinaryPath: input.runtimeBinaryPath,
          runtimeSessionId: input.runtimeSessionId,
          nativeSessionState: 'pending',
          inFlightTurnId: input.turnId,
          turnSeq: 1,
          sessionVersion: 1,
          idleDeadlineAt: null,
          scratchRoot: input.scratchRoot,
          cleanupState: 'not-started',
          createdAt: input.now,
          updatedAt: input.now,
        })
        await insertOne(tx, mcpRuntimeTestTurns, {
          id: input.turnId,
          sessionId: input.sessionId,
          seq: 1,
          clientMessageId: input.clientMessageId,
          promptText: input.message,
          status: 'queued',
          hardDeadlineAt: input.hardDeadlineAt,
          captureState: 'live',
          createdAt: input.now,
        })
        await insertOne(tx, mcpRuntimeTestCreateReceipts, {
          mcpId: input.mcpId,
          ownerUserId: input.ownerUserId,
          clientCreateId: input.clientCreateId,
          requestDigest: input.requestDigest,
          sessionId: input.sessionId,
          acceptedTurnId: input.turnId,
          createdAt: input.now,
          expiresAt: input.receiptExpiresAt,
        })
        return { sessionId: input.sessionId, acceptedTurnId: input.turnId, shouldQueue: true }
      })
    },

    async findTurnByClientMessage(sessionId, clientMessageId) {
      const { mcpRuntimeTestTurns } = tablesOf(db)
      return (
        (await first(
          db
            .select()
            .from(mcpRuntimeTestTurns)
            .where(
              and(
                eq(mcpRuntimeTestTurns.sessionId, sessionId),
                eq(mcpRuntimeTestTurns.clientMessageId, clientMessageId),
              ),
            ),
        )) ?? null
      )
    },

    async acceptMessage(input: McpRuntimeTestAcceptMessageInput) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        // RFC-359 W8-T28 —— 会话聚合根行锁，先锁再读（design §10.1）。
        // 这一笔的写值全部由读到的会话行算出来：新轮次的 `seq = turnSeq + 1` 落在
        // `uniq_mcp_runtime_test_turns_session_seq` 上，会话的 `sessionVersion` 自增落在会话行上。
        // 不锁时两个并发发送（两个标签页 / 一次双击）各读到同一个 `turnSeq`，都插 `seq = n + 1`：
        // SQLite 的 BEGIN IMMEDIATE 独占把第二笔挡在门外，它重读后走到「会话已有在飞轮次」的
        // `mcp-test-session-not-ready` 409；PostgreSQL 上第二笔却是插进去才撞唯一键，抛 23505——
        // 不是 40001，SERIALIZABLE 的重试判据不认，于是原样冒到 HTTP 边界变成 500。
        // 取了行锁后第二笔等第一笔提交再读，两个引擎收敛到同一个 409。
        await engineOf(tx).lockAggregateRoot(
          tx,
          mcpRuntimeTestSessions,
          mcpRuntimeTestSessions.id,
          input.sessionId,
        )
        const replay = await first(
          tx
            .select()
            .from(mcpRuntimeTestTurns)
            .where(
              and(
                eq(mcpRuntimeTestTurns.sessionId, input.sessionId),
                eq(mcpRuntimeTestTurns.clientMessageId, input.clientMessageId),
              ),
            ),
        )
        if (replay !== undefined) {
          if (replay.promptText !== input.message) {
            throw new ConflictError(
              'mcp-test-idempotency-mismatch',
              'clientMessageId was already used with a different message',
            )
          }
          const session = await first(
            tx
              .select({ version: mcpRuntimeTestSessions.sessionVersion })
              .from(mcpRuntimeTestSessions)
              .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
          )
          return {
            turnId: replay.id,
            version: session?.version ?? input.expectedSessionVersion,
            shouldQueue: false,
          }
        }
        const current = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        if (current === undefined || current.mcpId !== input.mcpId) {
          throw new NotFoundError('mcp-test-session-not-found', 'MCP test session not found')
        }
        if (
          current.status !== 'active' ||
          current.inFlightTurnId !== null ||
          !canResumeNativeSession(current)
        ) {
          throw new ConflictError(
            'mcp-test-session-not-ready',
            'the MCP test session cannot accept another message',
            {
              sessionId: input.sessionId,
              status: current.status,
              inFlightTurnId: current.inFlightTurnId,
            },
          )
        }
        if (current.idleDeadlineAt === null || current.idleDeadlineAt <= input.now) {
          await tx
            .update(mcpRuntimeTestSessions)
            .set({
              status: 'ending',
              endReason: 'idle-timeout',
              idleDeadlineAt: null,
              sessionVersion: current.sessionVersion + 1,
              updatedAt: input.now,
            })
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId))
          return { turnId: null, version: current.sessionVersion + 1, shouldQueue: false }
        }
        if (current.sessionVersion !== input.expectedSessionVersion) {
          throw new ConflictError(
            'mcp-test-session-version-stale',
            'the MCP test session changed; reload before sending',
            { currentSessionVersion: current.sessionVersion },
          )
        }
        if (current.turnSeq >= input.maxTurns) {
          throw new ConflictError(
            'mcp-test-turn-limit',
            `an MCP test session supports at most ${input.maxTurns} turns`,
          )
        }
        const seq = current.turnSeq + 1
        await insertOne(tx, mcpRuntimeTestTurns, {
          id: input.turnId,
          sessionId: input.sessionId,
          seq,
          clientMessageId: input.clientMessageId,
          promptText: input.message,
          status: 'queued',
          hardDeadlineAt: input.hardDeadlineAt,
          captureState: 'live',
          createdAt: input.now,
        })
        await tx
          .update(mcpRuntimeTestSessions)
          .set({
            inFlightTurnId: input.turnId,
            idleDeadlineAt: null,
            turnSeq: seq,
            sessionVersion: current.sessionVersion + 1,
            updatedAt: input.now,
          })
          .where(eq(mcpRuntimeTestSessions.id, input.sessionId))
        return { turnId: input.turnId, version: current.sessionVersion + 1, shouldQueue: true }
      })
    },

    async cancel(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        const session = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        const turn = await first(
          tx
            .select()
            .from(mcpRuntimeTestTurns)
            .where(
              and(
                eq(mcpRuntimeTestTurns.id, input.turnId),
                eq(mcpRuntimeTestTurns.sessionId, input.sessionId),
              ),
            ),
        )
        if (session === undefined || turn === undefined) {
          throw new NotFoundError('mcp-test-turn-not-found', 'MCP test turn not found')
        }
        if (isTerminalTurn(turn.status)) return { abort: false, cleanup: false }
        if (session.inFlightTurnId !== turn.id) {
          throw new ConflictError('mcp-test-turn-not-current', 'the requested turn is not current')
        }
        if (turn.status === 'queued') {
          await tx
            .update(mcpRuntimeTestTurns)
            .set({
              status: 'canceled',
              cancelRequestedAt: input.now,
              captureState: 'complete',
              finishedAt: input.now,
              durationMs: 0,
            })
            .where(eq(mcpRuntimeTestTurns.id, turn.id))
          if (canResumeNativeSession(session)) {
            await tx
              .update(mcpRuntimeTestSessions)
              .set({
                inFlightTurnId: null,
                idleDeadlineAt: input.idleDeadlineAt,
                sessionVersion: session.sessionVersion + 1,
                updatedAt: input.now,
              })
              .where(eq(mcpRuntimeTestSessions.id, session.id))
            return { abort: false, cleanup: false }
          }
          await tx
            .update(mcpRuntimeTestSessions)
            .set({
              status: 'ending',
              endReason: 'session-unusable',
              inFlightTurnId: null,
              idleDeadlineAt: null,
              nativeSessionState: 'unusable',
              sessionVersion: session.sessionVersion + 1,
              updatedAt: input.now,
            })
            .where(eq(mcpRuntimeTestSessions.id, session.id))
          return { abort: false, cleanup: true }
        }
        await tx
          .update(mcpRuntimeTestTurns)
          .set({ cancelRequestedAt: turn.cancelRequestedAt ?? input.now })
          .where(eq(mcpRuntimeTestTurns.id, turn.id))
        await tx
          .update(mcpRuntimeTestSessions)
          .set({ sessionVersion: session.sessionVersion + 1, updatedAt: input.now })
          .where(eq(mcpRuntimeTestSessions.id, session.id))
        return { abort: true, cleanup: false }
      })
    },

    async end(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        const session = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        if (session === undefined) {
          throw new NotFoundError('mcp-test-session-not-found', 'MCP test session not found')
        }
        if (session.status === 'ended') return { turnId: null, cleanup: false }
        if (session.status === 'ending') {
          return { turnId: session.inFlightTurnId, cleanup: session.inFlightTurnId === null }
        }
        const turn =
          session.inFlightTurnId === null
            ? undefined
            : await first(
                tx
                  .select()
                  .from(mcpRuntimeTestTurns)
                  .where(eq(mcpRuntimeTestTurns.id, session.inFlightTurnId)),
              )
        let inFlightTurnId = session.inFlightTurnId
        if (turn?.status === 'queued') {
          await tx
            .update(mcpRuntimeTestTurns)
            .set({
              status: 'interrupted',
              cancelRequestedAt: input.now,
              captureState: 'complete',
              failureCode: 'mcp-test-ended',
              finishedAt: input.now,
              durationMs: 0,
            })
            .where(eq(mcpRuntimeTestTurns.id, turn.id))
          inFlightTurnId = null
        } else if (turn?.status === 'running') {
          await tx
            .update(mcpRuntimeTestTurns)
            .set({ cancelRequestedAt: turn.cancelRequestedAt ?? input.now })
            .where(eq(mcpRuntimeTestTurns.id, turn.id))
        }
        await tx
          .update(mcpRuntimeTestSessions)
          .set({
            status: 'ending',
            endReason: 'user',
            inFlightTurnId,
            idleDeadlineAt: null,
            sessionVersion: session.sessionVersion + 1,
            updatedAt: input.now,
          })
          .where(eq(mcpRuntimeTestSessions.id, session.id))
        return { turnId: inFlightTurnId, cleanup: inFlightTurnId === null }
      })
    },

    async loadSession(sessionId, mcpId) {
      const { mcpRuntimeTestSessions } = tablesOf(db)
      const row = await first(
        db
          .select()
          .from(mcpRuntimeTestSessions)
          .where(
            mcpId === undefined
              ? eq(mcpRuntimeTestSessions.id, sessionId)
              : and(
                  eq(mcpRuntimeTestSessions.id, sessionId),
                  eq(mcpRuntimeTestSessions.mcpId, mcpId),
                ),
          ),
      )
      return row ?? null
    },

    async loadTurn(turnId) {
      const { mcpRuntimeTestTurns } = tablesOf(db)
      return (
        (await first(
          db.select().from(mcpRuntimeTestTurns).where(eq(mcpRuntimeTestTurns.id, turnId)),
        )) ?? null
      )
    },

    async findLatestSession(mcpId, ownerUserId) {
      const { mcpRuntimeTestSessions } = tablesOf(db)
      const live = await first(
        db
          .select()
          .from(mcpRuntimeTestSessions)
          .where(
            and(
              eq(mcpRuntimeTestSessions.mcpId, mcpId),
              eq(mcpRuntimeTestSessions.ownerUserId, ownerUserId),
              inArray(mcpRuntimeTestSessions.status, ['active', 'ending']),
            ),
          )
          .orderBy(desc(mcpRuntimeTestSessions.updatedAt))
          .limit(1),
      )
      return (
        live ??
        (await first(
          db
            .select()
            .from(mcpRuntimeTestSessions)
            .where(
              and(
                eq(mcpRuntimeTestSessions.mcpId, mcpId),
                eq(mcpRuntimeTestSessions.ownerUserId, ownerUserId),
                eq(mcpRuntimeTestSessions.status, 'ended'),
              ),
            )
            .orderBy(desc(mcpRuntimeTestSessions.updatedAt))
            .limit(1),
        )) ??
        null
      )
    },

    async listTurns(sessionId) {
      const { mcpRuntimeTestTurns } = tablesOf(db)
      return await db
        .select()
        .from(mcpRuntimeTestTurns)
        .where(eq(mcpRuntimeTestTurns.sessionId, sessionId))
        .orderBy(asc(mcpRuntimeTestTurns.seq))
    },

    async listEvents(sessionId) {
      const { mcpRuntimeTestEvents } = tablesOf(db)
      return await db
        .select({
          id: mcpRuntimeTestEvents.eventSeq,
          ts: mcpRuntimeTestEvents.ts,
          kind: mcpRuntimeTestEvents.kind,
          payload: mcpRuntimeTestEvents.payload,
          sessionId: mcpRuntimeTestEvents.sessionId,
          parentSessionId: mcpRuntimeTestEvents.parentSessionId,
          source: mcpRuntimeTestEvents.source,
        })
        .from(mcpRuntimeTestEvents)
        .where(eq(mcpRuntimeTestEvents.testSessionId, sessionId))
        .orderBy(asc(mcpRuntimeTestEvents.eventSeq))
    },

    async latestEventSequence(sessionId) {
      const { mcpRuntimeTestEvents } = tablesOf(db)
      return (
        (
          await first(
            db
              .select({ seq: mcpRuntimeTestEvents.eventSeq })
              .from(mcpRuntimeTestEvents)
              .where(eq(mcpRuntimeTestEvents.testSessionId, sessionId))
              .orderBy(desc(mcpRuntimeTestEvents.eventSeq))
              .limit(1),
          )
        )?.seq ?? 0
      )
    },

    async loadBroadcastSnapshot(sessionId): Promise<McpRuntimeTestBroadcastSnapshot | null> {
      const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(db)
      const session = await first(
        db
          .select({
            ownerUserId: mcpRuntimeTestSessions.ownerUserId,
            sessionVersion: mcpRuntimeTestSessions.sessionVersion,
            inFlightTurnId: mcpRuntimeTestSessions.inFlightTurnId,
          })
          .from(mcpRuntimeTestSessions)
          .where(eq(mcpRuntimeTestSessions.id, sessionId)),
      )
      if (session === undefined) return null
      const turn = await first(
        db
          .select({
            status: mcpRuntimeTestTurns.status,
            captureState: mcpRuntimeTestTurns.captureState,
          })
          .from(mcpRuntimeTestTurns)
          .where(
            session.inFlightTurnId === null
              ? eq(mcpRuntimeTestTurns.sessionId, sessionId)
              : and(
                  eq(mcpRuntimeTestTurns.sessionId, sessionId),
                  eq(mcpRuntimeTestTurns.id, session.inFlightTurnId),
                ),
          )
          .orderBy(desc(mcpRuntimeTestTurns.seq))
          .limit(1),
      )
      return {
        ...session,
        turnStatus: turn?.status ?? null,
        captureState: turn?.captureState ?? null,
        eventCursor: await persistence.latestEventSequence(sessionId),
      }
    },

    async invalidateMcp(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions } = tablesOf(tx)
        const rows = await tx
          .select()
          .from(mcpRuntimeTestSessions)
          .where(
            and(
              eq(mcpRuntimeTestSessions.mcpId, input.mcpId),
              inArray(mcpRuntimeTestSessions.status, ['active', 'ending']),
            ),
          )
        for (const row of rows) {
          await tx
            .update(mcpRuntimeTestSessions)
            .set({
              status: 'ending',
              endReason:
                input.reason === 'mcp-deleted' || row.status === 'active'
                  ? input.reason
                  : (row.endReason ?? input.reason),
              idleDeadlineAt: null,
              sessionVersion: row.sessionVersion + 1,
              updatedAt: input.now,
            })
            .where(eq(mcpRuntimeTestSessions.id, row.id))
        }
        return rows.map((row) => ({ sessionId: row.id, turnId: row.inFlightTurnId }))
      })
    },

    async invalidateOwner(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions } = tablesOf(tx)
        const rows = await tx
          .select()
          .from(mcpRuntimeTestSessions)
          .where(
            and(
              eq(mcpRuntimeTestSessions.ownerUserId, input.ownerUserId),
              eq(mcpRuntimeTestSessions.status, 'active'),
            ),
          )
        for (const row of rows) {
          await tx
            .update(mcpRuntimeTestSessions)
            .set({
              status: 'ending',
              endReason: input.reason,
              idleDeadlineAt: null,
              sessionVersion: row.sessionVersion + 1,
              updatedAt: input.now,
            })
            .where(eq(mcpRuntimeTestSessions.id, row.id))
        }
        return rows.map((row) => ({ sessionId: row.id, turnId: row.inFlightTurnId }))
      })
    },

    async markMcpConfigChanged(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions } = tablesOf(tx)
        const rows = await tx
          .select()
          .from(mcpRuntimeTestSessions)
          .where(
            and(
              eq(mcpRuntimeTestSessions.mcpId, input.mcpId),
              eq(mcpRuntimeTestSessions.status, 'active'),
            ),
          )
        const idleSessionIds: string[] = []
        for (const row of rows) {
          if (row.inFlightTurnId === null) idleSessionIds.push(row.id)
          await tx
            .update(mcpRuntimeTestSessions)
            .set(
              row.inFlightTurnId === null
                ? {
                    status: 'ending',
                    endReason: 'mcp-config-changed',
                    continuationBlockedReason: 'mcp-config-changed',
                    idleDeadlineAt: null,
                    sessionVersion: row.sessionVersion + 1,
                    updatedAt: input.now,
                  }
                : {
                    continuationBlockedReason: 'mcp-config-changed',
                    sessionVersion: row.sessionVersion + 1,
                    updatedAt: input.now,
                  },
            )
            .where(eq(mcpRuntimeTestSessions.id, row.id))
        }
        const changedRows = await tx
          .select({ id: mcpRuntimeTestSessions.id })
          .from(mcpRuntimeTestSessions)
          .where(
            and(
              eq(mcpRuntimeTestSessions.mcpId, input.mcpId),
              inArray(mcpRuntimeTestSessions.status, ['active', 'ending']),
            ),
          )
        return { idleSessionIds, changedSessionIds: changedRows.map((row) => row.id) }
      })
    },

    async markRuntimeProfileChanged(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions } = tablesOf(tx)
        const rows = await tx
          .select()
          .from(mcpRuntimeTestSessions)
          .where(
            and(
              eq(mcpRuntimeTestSessions.runtimeName, input.runtimeName),
              eq(mcpRuntimeTestSessions.status, 'active'),
            ),
          )
        const idleSessionIds: string[] = []
        for (const row of rows) {
          if (row.inFlightTurnId === null) idleSessionIds.push(row.id)
          await tx
            .update(mcpRuntimeTestSessions)
            .set(
              row.inFlightTurnId === null
                ? {
                    status: 'ending',
                    endReason: 'runtime-profile-changed',
                    continuationBlockedReason: 'runtime-profile-changed',
                    idleDeadlineAt: null,
                    sessionVersion: row.sessionVersion + 1,
                    updatedAt: input.now,
                  }
                : {
                    continuationBlockedReason: 'runtime-profile-changed',
                    sessionVersion: row.sessionVersion + 1,
                    updatedAt: input.now,
                  },
            )
            .where(eq(mcpRuntimeTestSessions.id, row.id))
        }
        const changedRows = await tx
          .select({ id: mcpRuntimeTestSessions.id })
          .from(mcpRuntimeTestSessions)
          .where(
            and(
              eq(mcpRuntimeTestSessions.runtimeName, input.runtimeName),
              inArray(mcpRuntimeTestSessions.status, ['active', 'ending']),
            ),
          )
        return { idleSessionIds, changedSessionIds: changedRows.map((row) => row.id) }
      })
    },

    async invalidateRuntime(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions } = tablesOf(tx)
        const rows = await tx
          .select()
          .from(mcpRuntimeTestSessions)
          .where(
            and(
              eq(mcpRuntimeTestSessions.runtimeName, input.runtimeName),
              eq(mcpRuntimeTestSessions.status, 'active'),
            ),
          )
        for (const row of rows) {
          await tx
            .update(mcpRuntimeTestSessions)
            .set({
              status: 'ending',
              endReason: input.reason,
              idleDeadlineAt: null,
              sessionVersion: row.sessionVersion + 1,
              updatedAt: input.now,
            })
            .where(eq(mcpRuntimeTestSessions.id, row.id))
        }
        return rows.map((row) => ({ sessionId: row.id, turnId: row.inFlightTurnId }))
      })
    },

    async assertMcpDeleteReady(mcpId) {
      const { mcpRuntimeTestSessions } = tablesOf(db)
      const sessions = await db
        .select({
          id: mcpRuntimeTestSessions.id,
          status: mcpRuntimeTestSessions.status,
          cleanupState: mcpRuntimeTestSessions.cleanupState,
        })
        .from(mcpRuntimeTestSessions)
        .where(eq(mcpRuntimeTestSessions.mcpId, mcpId))
      const unsafe = sessions.find(
        (row) => row.status !== 'ended' || row.cleanupState !== 'complete',
      )
      if (unsafe !== undefined) {
        throw new ConflictError(
          'mcp-test-cleanup-incomplete',
          'an MCP runtime test could not be safely stopped',
          { sessionId: unsafe.id },
        )
      }
    },

    async expireIdle(now) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions } = tablesOf(tx)
        const rows = await tx
          .select()
          .from(mcpRuntimeTestSessions)
          .where(
            and(
              eq(mcpRuntimeTestSessions.status, 'active'),
              isNull(mcpRuntimeTestSessions.inFlightTurnId),
              lte(mcpRuntimeTestSessions.idleDeadlineAt, now),
            ),
          )
        for (const row of rows) {
          await tx
            .update(mcpRuntimeTestSessions)
            .set({
              status: 'ending',
              endReason: 'idle-timeout',
              idleDeadlineAt: null,
              sessionVersion: row.sessionVersion + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(mcpRuntimeTestSessions.id, row.id),
                eq(mcpRuntimeTestSessions.status, 'active'),
                isNull(mcpRuntimeTestSessions.inFlightTurnId),
              ),
            )
        }
        return rows.map((row) => row.id)
      })
    },

    async listCleanupCandidates() {
      const { mcpRuntimeTestSessions } = tablesOf(db)
      const rows = await db
        .select({ id: mcpRuntimeTestSessions.id })
        .from(mcpRuntimeTestSessions)
        .where(
          and(
            eq(mcpRuntimeTestSessions.status, 'ended'),
            eq(mcpRuntimeTestSessions.cleanupState, 'pending'),
          ),
        )
      return rows.map((row) => row.id)
    },

    async listExpiredReceipts(now) {
      const { mcpRuntimeTestCreateReceipts } = tablesOf(db)
      return await db
        .select()
        .from(mcpRuntimeTestCreateReceipts)
        .where(lte(mcpRuntimeTestCreateReceipts.expiresAt, now))
    },

    async deleteExpiredReceipt(receipt, now) {
      await write(async (tx) => {
        const { mcpRuntimeTestCreateReceipts } = tablesOf(tx)
        await tx
          .delete(mcpRuntimeTestCreateReceipts)
          .where(
            and(
              eq(mcpRuntimeTestCreateReceipts.mcpId, receipt.mcpId),
              eq(mcpRuntimeTestCreateReceipts.ownerUserId, receipt.ownerUserId),
              eq(mcpRuntimeTestCreateReceipts.clientCreateId, receipt.clientCreateId),
              lte(mcpRuntimeTestCreateReceipts.expiresAt, now),
            ),
          )
      })
    },

    async listQuarantinedCandidates() {
      const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(db)
      const sessions = await db
        .select()
        .from(mcpRuntimeTestSessions)
        .where(
          and(
            eq(mcpRuntimeTestSessions.status, 'ended'),
            eq(mcpRuntimeTestSessions.cleanupState, 'quarantined'),
          ),
        )
      return Promise.all(
        sessions.map(async (session): Promise<McpRuntimeTestQuarantinedCandidate> => {
          const turn = await first(
            db
              .select()
              .from(mcpRuntimeTestTurns)
              // Quarantine prevents a subsequent turn. Its latest turn may own a
              // durable remote receipt instead of a local PID; the selected
              // effects decide whether that execution can be proven settled.
              .where(eq(mcpRuntimeTestTurns.sessionId, session.id))
              .orderBy(desc(mcpRuntimeTestTurns.seq))
              .limit(1),
          )
          return { session, turn: turn ?? null }
        }),
      )
    },

    async recoverQuarantined(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        const session = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        const turn = await first(
          tx
            .select({
              pid: mcpRuntimeTestTurns.pid,
              spawnedAt: mcpRuntimeTestTurns.spawnedAt,
              sessionId: mcpRuntimeTestTurns.sessionId,
            })
            .from(mcpRuntimeTestTurns)
            .where(eq(mcpRuntimeTestTurns.id, input.turnId)),
        )
        if (
          session?.status !== 'ended' ||
          session.cleanupState !== 'quarantined' ||
          turn?.sessionId !== input.sessionId ||
          turn.pid !== input.expectedPid ||
          (input.expectedSpawnedAt !== undefined && turn.spawnedAt !== input.expectedSpawnedAt)
        ) {
          return false
        }
        await tx
          .update(mcpRuntimeTestTurns)
          .set({ pid: null })
          .where(eq(mcpRuntimeTestTurns.id, input.turnId))
        await tx
          .update(mcpRuntimeTestSessions)
          .set({
            cleanupState: 'pending',
            cleanupErrorCode: null,
            sessionVersion: session.sessionVersion + 1,
            updatedAt: input.now,
          })
          .where(eq(mcpRuntimeTestSessions.id, input.sessionId))
        return true
      })
    },

    async expireTurns(now, idleDeadlineAt): Promise<McpRuntimeTestExpiredTurnResult> {
      return write(async (tx) => {
        const { mcpRuntimeTestTurns, mcpRuntimeTestSessions } = tablesOf(tx)
        const turns = await tx
          .select()
          .from(mcpRuntimeTestTurns)
          .where(
            and(
              inArray(mcpRuntimeTestTurns.status, ['queued', 'running']),
              lte(mcpRuntimeTestTurns.hardDeadlineAt, now),
            ),
          )
        const settled: Array<{ sessionId: string; turnId: string; end: boolean }> = []
        const abort: Array<{ sessionId: string; turnId: string }> = []
        for (const turn of turns) {
          const session = await first(
            tx
              .select()
              .from(mcpRuntimeTestSessions)
              .where(eq(mcpRuntimeTestSessions.id, turn.sessionId)),
          )
          if (session?.status !== 'active' || session.inFlightTurnId !== turn.id) continue
          if (turn.status === 'running') {
            if (turn.cancelRequestedAt === null || turn.failureCode !== 'mcp-test-turn-timeout') {
              await tx
                .update(mcpRuntimeTestTurns)
                .set({
                  cancelRequestedAt: turn.cancelRequestedAt ?? now,
                  failureCode: 'mcp-test-turn-timeout',
                })
                .where(eq(mcpRuntimeTestTurns.id, turn.id))
              await tx
                .update(mcpRuntimeTestSessions)
                .set({ sessionVersion: session.sessionVersion + 1, updatedAt: now })
                .where(eq(mcpRuntimeTestSessions.id, session.id))
            }
            abort.push({ sessionId: session.id, turnId: turn.id })
            continue
          }
          await tx
            .update(mcpRuntimeTestTurns)
            .set({
              status: 'timed_out',
              captureState: 'complete',
              captureIncompleteReason: null,
              failureCode: 'mcp-test-turn-timeout',
              finishedAt: now,
              durationMs: Math.max(0, now - turn.createdAt),
            })
            .where(eq(mcpRuntimeTestTurns.id, turn.id))
          const resumable = canResumeNativeSession(session)
          await tx
            .update(mcpRuntimeTestSessions)
            .set(
              resumable
                ? {
                    inFlightTurnId: null,
                    idleDeadlineAt,
                    sessionVersion: session.sessionVersion + 1,
                    updatedAt: now,
                  }
                : {
                    status: 'ending',
                    endReason: 'session-unusable',
                    nativeSessionState: 'unusable',
                    inFlightTurnId: null,
                    idleDeadlineAt: null,
                    sessionVersion: session.sessionVersion + 1,
                    updatedAt: now,
                  },
            )
            .where(eq(mcpRuntimeTestSessions.id, session.id))
          settled.push({ sessionId: session.id, turnId: turn.id, end: !resumable })
        }
        return { settled, abort }
      })
    },

    async listDurableIntentCandidates() {
      const { mcpRuntimeTestSessions } = tablesOf(db)
      const rows = await db
        .select()
        .from(mcpRuntimeTestSessions)
        .where(inArray(mcpRuntimeTestSessions.status, ['active', 'ending']))
      return rows.filter((row) => row.status === 'ending' || row.continuationBlockedReason !== null)
    },

    async settleQueuedDurableIntent(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        const session = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        const turn = await first(
          tx.select().from(mcpRuntimeTestTurns).where(eq(mcpRuntimeTestTurns.id, input.turnId)),
        )
        if (
          session?.status !== 'ending' ||
          session.inFlightTurnId !== input.turnId ||
          turn?.status !== 'queued'
        ) {
          return false
        }
        await tx
          .update(mcpRuntimeTestTurns)
          .set({
            status: 'interrupted',
            cancelRequestedAt: input.now,
            captureState: 'complete',
            failureCode: `mcp-test-${session.endReason ?? 'invalidated'}`,
            finishedAt: input.now,
            durationMs: 0,
          })
          .where(eq(mcpRuntimeTestTurns.id, input.turnId))
        await tx
          .update(mcpRuntimeTestSessions)
          .set({
            inFlightTurnId: null,
            sessionVersion: session.sessionVersion + 1,
            updatedAt: input.now,
          })
          .where(eq(mcpRuntimeTestSessions.id, input.sessionId))
        return true
      })
    },

    async requestRunningTurnCancel(turnId, now) {
      await write(async (tx) => {
        const { mcpRuntimeTestTurns } = tablesOf(tx)
        await tx
          .update(mcpRuntimeTestTurns)
          .set({
            cancelRequestedAt: sql`coalesce(${mcpRuntimeTestTurns.cancelRequestedAt}, ${now})`,
          })
          .where(and(eq(mcpRuntimeTestTurns.id, turnId), eq(mcpRuntimeTestTurns.status, 'running')))
      })
    },

    async clearTerminalDurableIntent(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions } = tablesOf(tx)
        const session = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        if (session?.status !== 'ending' || session.inFlightTurnId !== input.turnId) return false
        await tx
          .update(mcpRuntimeTestSessions)
          .set({
            inFlightTurnId: null,
            sessionVersion: session.sessionVersion + 1,
            updatedAt: input.now,
          })
          .where(eq(mcpRuntimeTestSessions.id, input.sessionId))
        return true
      })
    },

    async listBootSessions() {
      const { mcpRuntimeTestSessions } = tablesOf(db)
      return await db
        .select()
        .from(mcpRuntimeTestSessions)
        .where(inArray(mcpRuntimeTestSessions.status, ['active', 'ending']))
    },

    async recoverBootSession(input: McpRuntimeTestBootRecoveryInput) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        const session = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        if (
          session === undefined ||
          session.inFlightTurnId !== input.expectedTurnId ||
          !['active', 'ending'].includes(session.status)
        ) {
          return false
        }
        const turn = await first(
          tx
            .select()
            .from(mcpRuntimeTestTurns)
            .where(eq(mcpRuntimeTestTurns.id, input.expectedTurnId)),
        )
        if (turn !== undefined && !isTerminalTurn(turn.status)) {
          await tx
            .update(mcpRuntimeTestTurns)
            .set({
              status: 'interrupted',
              captureState:
                turn.status === 'queued' || turn.captureState === 'complete'
                  ? 'complete'
                  : 'incomplete',
              captureIncompleteReason:
                turn.status === 'queued' || turn.captureState === 'complete'
                  ? null
                  : 'post-exit-flush-timeout',
              failureCode: 'mcp-test-daemon-restarted',
              pid: input.quarantine ? turn.pid : null,
              finishedAt: input.now,
              durationMs: turn.startedAt === null ? 0 : Math.max(0, input.now - turn.startedAt),
            })
            .where(eq(mcpRuntimeTestTurns.id, turn.id))
        }
        await tx
          .update(mcpRuntimeTestSessions)
          .set(
            input.resumable
              ? {
                  inFlightTurnId: null,
                  idleDeadlineAt: input.idleDeadlineAt,
                  sessionVersion: session.sessionVersion + 1,
                  updatedAt: input.now,
                }
              : {
                  status: 'ending',
                  endReason: session.endReason ?? 'session-unusable',
                  nativeSessionState: 'unusable',
                  continuationBlockedReason:
                    session.continuationBlockedReason ??
                    (session.nativeSessionState === 'ready' ? 'capture-incomplete' : null),
                  inFlightTurnId: null,
                  idleDeadlineAt: null,
                  sessionVersion: session.sessionVersion + 1,
                  updatedAt: input.now,
                  ...(input.quarantine
                    ? {
                        cleanupState: QUARANTINED_CLEANUP_STATE,
                        cleanupErrorCode: `mcp-test-boot-reap-${input.reapOutcome}`,
                      }
                    : {}),
                },
          )
          .where(eq(mcpRuntimeTestSessions.id, input.sessionId))
        return true
      })
    },

    async admitTurn(input): Promise<McpRuntimeTestAdmittedTurn | null> {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        const session = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        const turn = await first(
          tx.select().from(mcpRuntimeTestTurns).where(eq(mcpRuntimeTestTurns.id, input.turnId)),
        )
        if (
          session === undefined ||
          turn === undefined ||
          session.status !== 'active' ||
          session.inFlightTurnId !== turn.id ||
          turn.status !== 'queued'
        ) {
          return null
        }
        if (turn.hardDeadlineAt <= input.now) {
          const resumable = canResumeNativeSession(session)
          await tx
            .update(mcpRuntimeTestTurns)
            .set({
              status: 'timed_out',
              captureState: 'complete',
              failureCode: 'mcp-test-turn-timeout',
              finishedAt: input.now,
              durationMs: input.now - turn.createdAt,
            })
            .where(eq(mcpRuntimeTestTurns.id, turn.id))
          await tx
            .update(mcpRuntimeTestSessions)
            .set(
              resumable
                ? {
                    inFlightTurnId: null,
                    idleDeadlineAt: input.idleDeadlineAt,
                    sessionVersion: session.sessionVersion + 1,
                    updatedAt: input.now,
                  }
                : {
                    status: 'ending',
                    endReason: 'session-unusable',
                    inFlightTurnId: null,
                    idleDeadlineAt: null,
                    nativeSessionState: 'unusable',
                    sessionVersion: session.sessionVersion + 1,
                    updatedAt: input.now,
                  },
            )
            .where(eq(mcpRuntimeTestSessions.id, session.id))
          return null
        }
        await tx
          .update(mcpRuntimeTestTurns)
          .set({ status: 'running', startedAt: input.now })
          .where(eq(mcpRuntimeTestTurns.id, turn.id))
        return { session, turn: { ...turn, status: RUNNING_TURN_STATUS, startedAt: input.now } }
      })
    },

    async isSpawnAllowed(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        const session = await first(
          tx
            .select({
              status: mcpRuntimeTestSessions.status,
              inFlightTurnId: mcpRuntimeTestSessions.inFlightTurnId,
            })
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        const turn = await first(
          tx
            .select({
              status: mcpRuntimeTestTurns.status,
              cancelRequestedAt: mcpRuntimeTestTurns.cancelRequestedAt,
              hardDeadlineAt: mcpRuntimeTestTurns.hardDeadlineAt,
            })
            .from(mcpRuntimeTestTurns)
            .where(eq(mcpRuntimeTestTurns.id, input.turnId)),
        )
        return (
          session?.status === 'active' &&
          session.inFlightTurnId === input.turnId &&
          turn?.status === 'running' &&
          turn.cancelRequestedAt === null &&
          turn.hardDeadlineAt > input.now
        )
      })
    },

    async recordSpawn(input: McpRuntimeTestSpawnReceiptInput) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        const session = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        const turn = await first(
          tx.select().from(mcpRuntimeTestTurns).where(eq(mcpRuntimeTestTurns.id, input.turnId)),
        )
        if (session === undefined || turn === undefined) {
          throw new Error('mcp-test-spawn-receipt-owner-missing')
        }
        await tx
          .update(mcpRuntimeTestTurns)
          .set({
            pid: input.pid,
            spawnedAt: input.spawnedAt,
            spawnBinaryPath: input.spawnBinaryPath,
          })
          .where(eq(mcpRuntimeTestTurns.id, input.turnId))
        const expired = turn.hardDeadlineAt <= input.fenceAt
        if (expired) {
          await tx
            .update(mcpRuntimeTestTurns)
            .set({
              cancelRequestedAt: turn.cancelRequestedAt ?? input.fenceAt,
              failureCode: 'mcp-test-turn-timeout',
            })
            .where(eq(mcpRuntimeTestTurns.id, input.turnId))
        }
        return (
          session.status === 'active' &&
          session.inFlightTurnId === input.turnId &&
          turn.status === 'running' &&
          turn.cancelRequestedAt === null &&
          !expired
        )
      })
    },

    async failBeforeRun(input) {
      await write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        const session = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        if (session === undefined || session.status === 'ended') return
        const ending = session.status === 'ending'
        await tx
          .update(mcpRuntimeTestTurns)
          .set({
            status: ending ? 'interrupted' : 'failed',
            captureState: 'complete',
            failureCode:
              ending && session.endReason !== null
                ? `mcp-test-${session.endReason}`
                : input.failureCode,
            finishedAt: input.now,
          })
          .where(eq(mcpRuntimeTestTurns.id, input.turnId))
        await tx
          .update(mcpRuntimeTestSessions)
          .set({
            status: 'ending',
            endReason: session.endReason ?? input.endReason,
            inFlightTurnId: null,
            idleDeadlineAt: null,
            sessionVersion: session.sessionVersion + 1,
            updatedAt: input.now,
          })
          .where(eq(mcpRuntimeTestSessions.id, input.sessionId))
      })
    },

    async settleTurn(input: McpRuntimeTestSettlementInput) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        const session = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        const turn = await first(
          tx.select().from(mcpRuntimeTestTurns).where(eq(mcpRuntimeTestTurns.id, input.turnId)),
        )
        if (session === undefined || turn === undefined || isTerminalTurn(turn.status)) {
          return session?.status === 'ending'
        }

        let nativeState = session.nativeSessionState
        let nativeSessionId = session.runtimeSessionId
        let blocked = session.continuationBlockedReason
        if (input.nativeSessionIntegrityFailed) {
          nativeState = 'unusable'
          blocked ??= 'capture-incomplete'
        } else if (input.capturedSessionId !== null) {
          if (nativeSessionId !== null && nativeSessionId !== input.capturedSessionId) {
            nativeState = 'unusable'
          } else {
            nativeSessionId = input.capturedSessionId
            nativeState = 'ready'
          }
        } else if (input.originalTurnSeq === 1) {
          nativeState = 'unusable'
        }
        if (input.childUnreaped) {
          nativeState = 'unusable'
          blocked ??= 'capture-incomplete'
        }
        await tx
          .update(mcpRuntimeTestTurns)
          .set({
            status: input.status,
            exitCode: input.exitCode,
            failureCode: input.failureCode,
            stderrTail: input.stderrTail,
            durationMs: input.durationMs,
            finishedAt: input.now,
            pid: input.childUnreaped ? turn.pid : null,
          })
          .where(eq(mcpRuntimeTestTurns.id, turn.id))

        const captureBlocked =
          turn.captureState === 'truncated' || turn.captureState === 'incomplete'
        const mustEnd =
          session.status === 'ending' ||
          nativeState !== 'ready' ||
          blocked !== null ||
          captureBlocked
        if (mustEnd) {
          const reasonFromBlock =
            blocked === 'mcp-config-changed'
              ? 'mcp-config-changed'
              : blocked === 'runtime-profile-changed'
                ? 'runtime-profile-changed'
                : 'session-unusable'
          const reason =
            session.endReason ??
            (input.nativeSessionIntegrityFailed
              ? 'session-unusable'
              : captureBlocked
                ? turn.captureState === 'truncated'
                  ? 'capture-truncated'
                  : 'capture-incomplete'
                : reasonFromBlock)
          await tx
            .update(mcpRuntimeTestSessions)
            .set({
              status: 'ending',
              endReason: reason,
              runtimeSessionId: nativeSessionId,
              nativeSessionState: nativeState,
              continuationBlockedReason: blocked,
              inFlightTurnId: null,
              idleDeadlineAt: null,
              sessionVersion: session.sessionVersion + 1,
              updatedAt: input.now,
              ...(input.childUnreaped
                ? {
                    cleanupState: QUARANTINED_CLEANUP_STATE,
                    cleanupErrorCode: 'mcp-test-child-unreaped',
                  }
                : {}),
            })
            .where(eq(mcpRuntimeTestSessions.id, session.id))
          return true
        }
        await tx
          .update(mcpRuntimeTestSessions)
          .set({
            runtimeSessionId: nativeSessionId,
            nativeSessionState: nativeState,
            inFlightTurnId: null,
            idleDeadlineAt: input.idleDeadlineAt,
            sessionVersion: session.sessionVersion + 1,
            updatedAt: input.now,
          })
          .where(eq(mcpRuntimeTestSessions.id, session.id))
        return false
      })
    },

    async invalidateSession(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions } = tablesOf(tx)
        const session = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        if (session === undefined || session.status !== 'active') {
          return session?.inFlightTurnId ?? null
        }
        await tx
          .update(mcpRuntimeTestSessions)
          .set({
            status: 'ending',
            endReason: input.reason,
            idleDeadlineAt: null,
            sessionVersion: session.sessionVersion + 1,
            updatedAt: input.now,
          })
          .where(eq(mcpRuntimeTestSessions.id, input.sessionId))
        return session.inFlightTurnId
      })
    },

    async prepareCleanup(sessionId, now) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(tx)
        const session = await first(
          tx.select().from(mcpRuntimeTestSessions).where(eq(mcpRuntimeTestSessions.id, sessionId)),
        )
        if (
          session === undefined ||
          session.inFlightTurnId !== null ||
          (session.status !== 'ending' &&
            !(session.status === 'ended' && session.cleanupState === 'pending'))
        ) {
          return null
        }
        const running = await first(
          tx
            .select({ id: mcpRuntimeTestTurns.id })
            .from(mcpRuntimeTestTurns)
            .where(
              and(
                eq(mcpRuntimeTestTurns.sessionId, sessionId),
                inArray(mcpRuntimeTestTurns.status, ['queued', 'running']),
              ),
            ),
        )
        if (running !== undefined) return null
        if (session.cleanupState !== 'quarantined') {
          await tx
            .update(mcpRuntimeTestSessions)
            .set({ cleanupState: 'pending', updatedAt: now })
            .where(eq(mcpRuntimeTestSessions.id, sessionId))
        }
        return {
          sessionId: session.id,
          scratchRoot: session.scratchRoot,
          cleanupState: session.cleanupState === 'quarantined' ? 'quarantined' : 'pending',
          cleanupErrorCode: session.cleanupErrorCode,
        }
      })
    },

    async finishCleanup(input) {
      return write(async (tx) => {
        const { mcpRuntimeTestSessions } = tablesOf(tx)
        const session = await first(
          tx
            .select()
            .from(mcpRuntimeTestSessions)
            .where(eq(mcpRuntimeTestSessions.id, input.sessionId)),
        )
        if (
          session === undefined ||
          session.inFlightTurnId !== null ||
          (session.status !== 'ending' &&
            !(session.status === 'ended' && session.cleanupState === 'pending'))
        ) {
          return false
        }
        await tx
          .update(mcpRuntimeTestSessions)
          .set({
            status: 'ended',
            cleanupState: input.cleanupState,
            cleanupErrorCode: input.cleanupErrorCode,
            endedAt: session.endedAt ?? input.now,
            updatedAt: input.now,
            sessionVersion: session.sessionVersion + 1,
          })
          .where(eq(mcpRuntimeTestSessions.id, input.sessionId))
        return true
      })
    },

    async nextDeadline() {
      const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(db)
      const earliestIdle = (
        await first(
          db
            .select({ deadline: mcpRuntimeTestSessions.idleDeadlineAt })
            .from(mcpRuntimeTestSessions)
            .where(
              and(
                eq(mcpRuntimeTestSessions.status, 'active'),
                isNull(mcpRuntimeTestSessions.inFlightTurnId),
                // 没有空闲截止的活跃会话不是候选：SQLite 把 NULL 排最前、PG 排最后，不显式排除
                // 就会在 SQLite 上把「最早截止」读成 null（RFC-359 W4-B4a 放宽 PG 执行面后抓到）。
                isNotNull(mcpRuntimeTestSessions.idleDeadlineAt),
              ),
            )
            .orderBy(asc(mcpRuntimeTestSessions.idleDeadlineAt))
            .limit(1),
        )
      )?.deadline
      const activeInFlight = await db
        .select({ turnId: mcpRuntimeTestSessions.inFlightTurnId })
        .from(mcpRuntimeTestSessions)
        .where(
          and(
            eq(mcpRuntimeTestSessions.status, 'active'),
            isNotNull(mcpRuntimeTestSessions.inFlightTurnId),
          ),
        )
      let earliestTurn: number | null = null
      for (const row of activeInFlight) {
        if (row.turnId === null) continue
        const turn = await first(
          db
            .select({
              deadline: mcpRuntimeTestTurns.hardDeadlineAt,
              cancelRequestedAt: mcpRuntimeTestTurns.cancelRequestedAt,
              status: mcpRuntimeTestTurns.status,
            })
            .from(mcpRuntimeTestTurns)
            .where(eq(mcpRuntimeTestTurns.id, row.turnId)),
        )
        if (
          turn === undefined ||
          !['queued', 'running'].includes(turn.status) ||
          turn.cancelRequestedAt !== null
        ) {
          continue
        }
        earliestTurn = earliestTurn === null ? turn.deadline : Math.min(earliestTurn, turn.deadline)
      }
      const deadlines = [earliestIdle, earliestTurn].filter(
        (deadline): deadline is number => typeof deadline === 'number',
      )
      return deadlines.length === 0 ? null : Math.min(...deadlines)
    },
  }

  return Object.freeze(persistence)
}
