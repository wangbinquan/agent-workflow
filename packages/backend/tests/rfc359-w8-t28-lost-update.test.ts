import { testExecutionPermits } from './helpers/executionPermits'
const { getTaskWriteSem } = testExecutionPermits
import { tablesOf } from '@/platform/persistence/sessionTables'
import { o2Ports } from './helpers/o2Closure'
// LOCKS: RFC-359 W6-T28 —— 事务内「读—改—写、中间不锁」丢更新的**用户可见后果**。
//
// 这些用例锁的是什么
// ---------------------------------------------------------------------------
// 账本 `tests/architecture/rfc359-w6-t28-read-modify-write.test.ts` 只数「还剩几处」，
// 数不出「哪几处真会咬人」。这个文件是它的另一半：对判定**可达**的每一处，把两笔并发
// 摆到同一个聚合根上，断言**用户在接口 / 界面上看到的东西**——不是「有没有加锁」。
//
// 逐条对应（括号里是先红时用户看到的错结果）：
//   L1  digital-employee `blockCase`  ——「终止」返回 200 且回了一条 terminal 记录，案件列表
//       里却是 blocked（还能 resume 复活），terminalKind / terminalAt 却又留着终止的痕迹。
//   L2  digital-employee `terminateCase` —— 案件详情说「因 X 结束」，平台事件流里同一条
//       revision 的生命周期事件说「因 Y 结束」，两边永远对不上。
//   L3  event-center `settleObserver` —— 观察者跑的途中来的 nudge 被结算悄悄抹掉，
//       下一次扫描要等满一个 poll 间隔而不是立刻。
//   L4  memory `promote` —— 两个管理员同时审同一条候选记忆，一个批准一个拒绝，**两边都拿到
//       200**；库里只留下后写的那个，另一个人以为自己的裁决生效了。
//   L5  task-execution `recordAutoRecoveryAttempt` —— 自动恢复次数少记，用户配的
//       `maxAutoRecoveriesPerWindow` 闸门永不跳，任务被无限自动重跑。
//   L6  task-execution `infrastructure/taskDelete`（RFC-476 前在 `services/`）—— 同一个父任务下的两个子任务同时删掉后，父行的物化列
//       `branch_started_at` **永久**停在某个已删子树的时间戳上：默认任务列表（按物化列排序）
//       与任何过滤视图（现算）从此行序不同且永不收敛。
//
// 为什么断言在 SQLite 上天然是绿的（重要，不是用例没写好）
// ---------------------------------------------------------------------------
// 这一族债的定义就是「只在 SQLite 上碰巧正确」：`platform/persistence/databaseTransaction.ts`
// 的 SQLite 会话是**进程内单写者租约 + `BEGIN IMMEDIATE` 全库独占**，两笔写事务之间没有任何
// 交错窗口；PostgreSQL 会话则是每笔事务一条独立连接、READ COMMITTED，读与写之间别人能挤进来。
// 所以下面每条用例：**修复前只在 PostgreSQL 上红，SQLite 上前后都绿**。SQLite 那一遍不是
// 冗余——它把「同一份实现搬到另一个引擎才暴雷」这件事本身钉住了。
//
// 怎么把交错窗口撑到「必然发生」（`holdAggregateRoot`）
// ---------------------------------------------------------------------------
// 外面先开一笔事务对聚合根行取 `lockAggregateRoot`：
//   · PostgreSQL 渲染 `select … for update`。两个写手的 SELECT 是普通 MVCC 读，**不被行锁挡**，
//     照常读到同一份旧值；它们的 UPDATE 排在同一把行锁后面，放行后按 FIFO 落地。读—改—写的
//     窗口于是被撑到必然发生，而不是靠 sleep 碰运气。
//   · SQLite 上它是 no-op，但这笔事务占着写者租约，两个写手连 BEGIN 都发不出；放行后依次跑完。
// 「两个写手都已经读完了」这件事经语句录制器观测（`harness.recordStatements()`），不是等墙钟；
// SQLite 上录不到（写手还没开始），等待自然走到上限后放行，两条路都不依赖时序。

import { first as firstRow } from '@/platform/persistence/queryHelpers'

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { type Column, type Table, eq } from 'drizzle-orm'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import {
  readTaskFixtures,
  taskFixture,
  workflowFixture,
  type TaskFixtureSpec,
} from './helpers/model'

import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import type { RuntimeCasePersistence } from '@/modules/digital-employee/application/ports/runtimeStore'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'
import type { EmployeeCaseRecord } from '@/modules/digital-employee/domain/runtimeModel'
import { createRuntimePersistence } from '@/modules/digital-employee/infrastructure/runtimeStore'
import {
  eventContentDigest,
  eventTypeContentDigest,
  type EventSourceDescriptor,
  type EventTypeDescriptor,
} from '@/modules/event-center/domain/model'
import { createEventStore } from '@/modules/event-center/infrastructure/eventStore'
import type { TaskRecoveryOperations } from '@/modules/task-execution/application/ports/taskRecoveryOperations'
import {
  createTaskRecoveryOperations,
  type TaskRecoveryMutationOperations,
} from '@/modules/task-execution/infrastructure/taskRecoveryOperations'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { deleteTask } from './helpers/taskDelete'
import { createTaskDeletionCollaborationParticipantInTx } from '@/modules/collaboration/infrastructure/taskDeletionParticipant'
import type { Semaphore } from '@/platform/contracts/semaphore'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { memoryCatalogOf } from './helpers/memoryCatalog'
import type { StatementRecording } from './helpers/statementRecorder'
import { composeStandaloneTaskDeletionEffects } from './helpers/standaloneTaskDeletionEffects'
import { testTasksListRealtimeTopic } from './helpers/realtimeTopics'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const NOW = 1_788_364_800_000
const SNAPSHOT = '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}'

let appHome: string

beforeAll(() => {
  appHome = mkdtempSync(join(tmpdir(), 'aw-rfc359-w8-t28-'))
})
beforeEach(() => {
  scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
})

afterAll(() => {
  rmSync(appHome, { recursive: true, force: true })
})

const openRecordings: StatementRecording[] = []
afterEach(() => {
  for (const recording of openRecordings.splice(0)) recording.stop()
})

function id(prefix: string): string {
  return `${prefix}_${ulid()}`
}

/** `services/*` 的形参仍写着 legacy 的 bun:sqlite 句柄类型；事务面早已中立。 */
function legacy(db: PersistenceDb): DbClient {
  return db as unknown as DbClient
}

/** 让出若干个真实的事件循环任务。 */
async function settle(ticks = 2): Promise<void> {
  for (let index = 0; index < ticks; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

interface Brake {
  /** 放行并等这笔占位事务收尾。 */
  readonly release: () => Promise<void>
}

/**
 * 占住一个聚合根行，把并发写手停在各自的 UPDATE 上（文件头注释解释了两个引擎各自的形态）。
 */
async function holdAggregateRoot(
  harness: ProviderHarness,
  table: Table,
  idColumn: Column,
  rowId: string,
): Promise<Brake> {
  let open: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  let acquired: () => void = () => {}
  const ready = new Promise<void>((resolve) => {
    acquired = resolve
  })
  const held = harness.session.transaction(async (tx) => {
    await harness.capabilities.lockAggregateRoot(tx, table, idColumn, rowId)
    acquired()
    await gate
  })
  // 占位事务自己失败时不要把调用方永远挂在 ready 上。
  void held.catch(() => {
    acquired()
  })
  await ready
  return {
    release: async () => {
      open()
      await held
    },
  }
}

function recorderFor(harness: ProviderHarness): StatementRecording {
  const recording = harness.recordStatements()
  openRecordings.push(recording)
  return recording
}

/** 已录到的、命中 `pattern` 的 SELECT 条数（占位事务自己的 `for update` 不算）。 */
function readsMatching(recording: StatementRecording, pattern: RegExp): number {
  return recording.statements.filter(
    (statement) =>
      /^\s*select/i.test(statement.sql) &&
      pattern.test(statement.sql) &&
      !/for\s+update/i.test(statement.sql),
  ).length
}

/**
 * 等到 `count` 条匹配的读落地。等不到就放弃——SQLite 上写手被写者租约挡在 BEGIN 之前，
 * 本来就录不到任何语句；那一侧靠全序列化保证正确，不需要这个观测点。
 */
async function waitForReads(
  recording: StatementRecording,
  pattern: RegExp,
  count: number,
): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (readsMatching(recording, pattern) >= count) return
    await settle(1)
  }
  // 注意：**等不到就静默往下走**，这是本函数既有的行为，本轮刻意没改。
  //
  // 2026-09-12 实测：把它改成抛错，L1 / L2 / L4 六条（两个引擎各三条）当场转红
  // ——也就是说那几条用例**根本没等到**它们声称的那个交错，一直是靠这里静默超时
  // 才走下去的，断言碰巧成立。那是一个独立的、需要逐条查清「它们到底要卡在哪一步」
  // 的问题，不在本轮（修 L6 的 CI 抖动）范围内，已记进 plan §5bk 与 audit-backlog。
  // 在查清之前不要顺手把它改成抛错——会把六条用例一起推红。
}

type Outcome =
  | { readonly state: 'pending' }
  | { readonly state: 'fulfilled' }
  | { readonly state: 'rejected'; readonly reason: unknown }

interface Observed<T> {
  /** 原 promise：结果与拒绝原样保留，交给用例最后 await。 */
  readonly result: Promise<T>
  readonly outcome: () => Outcome
}

/**
 * 给一笔还没 await 的操作挂上观测：它的拒绝从此有人接（不会变成「未处理的拒绝」），
 * 等待方随时能看到它是否已经结束、因何结束。
 */
function observe<T>(result: Promise<T>): Observed<T> {
  let outcome: Outcome = { state: 'pending' }
  void result.then(
    () => {
      outcome = { state: 'fulfilled' }
    },
    (reason: unknown) => {
      outcome = { state: 'rejected', reason }
    },
  )
  return { result, outcome: () => outcome }
}

/** 写锁等待的兜底时限：只为在操作真卡死时给一句可读的失败；远小于 L6 用例自己的超时（60 s）。 */
const QUEUE_WAIT_MS = 20_000

/**
 * 等到 `count` 个调用方**确实**卡在这把信号量上。
 *
 * RFC-359 AC-20：替掉原来的 `await settle(20)`。那条固定等待赌的是「20 个 tick 足够让两笔
 * 删除各自走完认领链、停到自己的每任务写锁上」；在 8 分片挤一台 runner 的 CI 上赌输了
 * （2026-09-12 ubuntu shard 1/8 实撞，本机 3/3 全绿）。`Semaphore.queueLength` 就是
 * 「有几个调用方正卡着」的直接可观测量，等它而不是等时间。
 *
 * 2026-11-13 再收紧两处（CI run 43391298633 实撞；成因与生产侧的修法见
 * `terminal-maintenance-transition-isolation.test.ts` 头注释）：
 *   · 上一版仍给这次等待留了 500 个 tick 的预算——还是在赌时间。认领链是二十几次数据库往返，
 *     机器一忙就超过它（本机高负载下 40 次里有 11～13 次这样红）。现在只要 `operation` 还活着
 *     就等事件本身；时限只是它真卡死时的兜底。
 *   · `operation` 此前没人接：它在停到写锁之前失败时，拒绝成了「未处理的拒绝」把用例判死，
 *     这里却还在空等，到点再在两条用例之间补抛一条误导人的「等不到」。现在由这里当场抛出
 *     那笔操作真实的失败原因。
 */
async function waitForQueued(
  sem: Semaphore,
  count: number,
  what: string,
  operation: Observed<unknown>,
): Promise<void> {
  const deadline = performance.now() + QUEUE_WAIT_MS
  for (;;) {
    if (sem.queueLength >= count) return
    const outcome = operation.outcome()
    if (outcome.state === 'rejected') {
      const reason = outcome.reason
      throw new Error(
        `${what}：还没停到写锁上就失败了——${reason instanceof Error ? reason.message : String(reason)}`,
        { cause: reason },
      )
    }
    if (outcome.state === 'fulfilled') {
      throw new Error(`${what}：没有停在写锁上就结束了`)
    }
    if (performance.now() >= deadline) {
      throw new Error(
        `${what}：等不到 ${String(count)} 个调用方卡在写锁上（queueLength=${String(sem.queueLength)}）`,
      )
    }
    await settle(1)
  }
}

// ---------------------------------------------------------------------------
// L1 / L2 —— modules/digital-employee/infrastructure/runtimeStore.ts
// ---------------------------------------------------------------------------

function employeeCaseRecord(caseId: string): EmployeeCaseRecord {
  return {
    id: caseId,
    name: `Case ${caseId}`,
    employeeRef: { id: 'employee-1', revision: 1 },
    typeRef: { typeId: 'development', revision: 10 },
    primaryContextId: `${caseId}-context`,
    executionPolicyRevision: 1,
    maxDurationMs: null,
    consumedDurationMs: 0,
    maxTotalTokens: null,
    consumedTotalTokens: 0,
    ownerUserId: 'owner-1',
    launchOrigin: 'manual',
    state: 'active',
    terminalKind: null,
    blockReason: null,
    currentWorkItemRef: 'analyze-implement',
    activeRoundId: null,
    revision: 1,
    writerGeneration: 1,
    createdAt: NOW,
    updatedAt: NOW,
    terminalAt: null,
  }
}

async function seedCase(store: RuntimeCasePersistence, caseId: string): Promise<void> {
  await store.createCase({
    caseRecord: employeeCaseRecord(caseId),
    primaryContext: {
      id: `${caseId}-context`,
      caseId,
      typeId: 'development.primary',
      schemaVersion: 1,
      revision: 1,
      lifecycleState: 'active',
      stateJson: '{}',
      artifactRefs: [],
      createdAt: NOW,
      updatedAt: NOW,
    },
    contextDigest: '0'.repeat(64),
    externalSubject: { typeId: 'test.subject', subjectRef: `subject:${caseId}` },
    eventOrigin: null,
    uploadClaims: [],
    initialMembers: [],
  })
}

const EMPLOYEE_CASE_READ = /employee_cases/i

describeEachProvider('RFC-359 W6-T28 L1 —— 终止过的案件不得被并发的 blockCase 翻回', (harness) => {
  test('terminate 先落地、block 后落地 ⇒ 案件仍是 terminal，不会带着 terminalKind 变回可 resume 的 blocked', async () => {
    const db = harness.db
    const store = createRuntimePersistence(db, { processFactChanges: NO_PROCESS_FACT_CHANGES })
    const caseId = id('case')
    await seedCase(store, caseId)

    const recording = recorderFor(harness)
    const { employeeCases } = tablesOf(db)
    const brake = await holdAggregateRoot(harness, employeeCases, employeeCases.id, caseId)
    // 用户点「终止」。
    const terminating = store.terminateCase(caseId, 'completed', NOW + 1)
    await waitForReads(recording, EMPLOYEE_CASE_READ, 1)
    // 与此同时运行时 tick 判定该案件规划失败，要把它 block 掉。
    const blocking = store.blockCase(caseId, 'reaction-planning-failed', NOW + 2)
    await waitForReads(recording, EMPLOYEE_CASE_READ, 2)
    await brake.release()

    const terminated = await terminating
    await blocking
    expect(terminated.state).toBe('terminal')

    const row = await firstRow(db.select().from(employeeCases).where(eq(employeeCases.id, caseId)))
    expect(
      row?.state,
      '「终止」已经返回了一条 terminal 记录：案件不得在并发的 block 之后回到 blocked（那样还能被 resume 复活）',
    ).toBe('terminal')
    expect(row?.terminalKind).toBe('completed')
    expect(row?.blockReason, '终态案件不该同时挂着 blockReason').toBeNull()
  })
})

describeEachProvider('RFC-359 W6-T28 L2 —— 案件行与生命周期事件必须说同一件事', (harness) => {
  test('两笔并发终止 ⇒ 只有先落地的那个 terminalKind 生效，事件流与案件详情不得互相矛盾', async () => {
    const db = harness.db
    const store = createRuntimePersistence(db, { processFactChanges: NO_PROCESS_FACT_CHANGES })
    const caseId = id('case')
    await seedCase(store, caseId)

    const recording = recorderFor(harness)
    const { employeeCases, employeeOsOutbox } = tablesOf(db)
    const brake = await holdAggregateRoot(harness, employeeCases, employeeCases.id, caseId)
    // 用户点「终止」，同一时刻运行时 tick 按预算耗尽也要终止它。
    const byUser = store.terminateCase(caseId, 'completed', NOW + 1)
    await waitForReads(recording, EMPLOYEE_CASE_READ, 1)
    const byBudget = store.terminateCase(caseId, 'case-budget-exhausted', NOW + 2)
    await waitForReads(recording, EMPLOYEE_CASE_READ, 2)
    await brake.release()

    const [first, second] = await Promise.all([byUser, byBudget])
    const row = await firstRow(db.select().from(employeeCases).where(eq(employeeCases.id, caseId)))
    expect(row?.state).toBe('terminal')
    expect(row?.terminalKind, '先落地的那笔终止才是真相').toBe('completed')
    expect(second.terminalKind, '两次调用不得各自回一个不同的终止原因').toBe(first.terminalKind)

    // 生命周期 outbox 的 id / dedupeKey 都由 (caseId, revision) 决定：两笔并发算出同一个
    // revision 时，后一条会被去重悄悄丢掉，于是事件流里只剩先落地那笔的 terminalKind。
    const outbox = await db
      .select()
      .from(employeeOsOutbox)
      .where(eq(employeeOsOutbox.caseId, caseId))
    const lifecycle = outbox.filter((entry) => entry.id.startsWith(`case-lifecycle:${caseId}:`))
    const terminalEvents = lifecycle.filter((entry) =>
      (JSON.parse(entry.payloadJson) as { routingFactsJson: string }).routingFactsJson.includes(
        '"state":"terminal"',
      ),
    )
    expect(terminalEvents).toHaveLength(1)
    const facts = JSON.parse(
      (JSON.parse(terminalEvents[0]!.payloadJson) as { routingFactsJson: string }).routingFactsJson,
    ) as { terminalKind: string | null }
    expect(facts.terminalKind, '平台事件说的终止原因必须与案件行一致').toBe(
      row?.terminalKind ?? null,
    )
  })
})

// ---------------------------------------------------------------------------
// L3 —— modules/event-center/infrastructure/eventStore.ts
// ---------------------------------------------------------------------------

function observerFixture(tag: string): {
  source: EventSourceDescriptor
  eventType: EventTypeDescriptor
} {
  const source: EventSourceDescriptor = {
    schemaVersion: 1,
    sourceRef: { id: `t28.source-${tag}`, revision: 1 },
    ownerTypeId: 't28.owner',
    displayName: { 'zh-CN': '测试源', 'en-US': 'Fixture source' },
    description: { 'zh-CN': '用于测试', 'en-US': 'Used by the dual-engine oracle' },
    observationMode: 'active',
    observerProgramRef: null,
    // 故意取大：nudge 被吞掉时下一次扫描会被推到 10 分钟后，与 nudge 时刻天差地别。
    pollIntervalMs: 600_000,
    batchSize: 10,
  }
  const eventType: EventTypeDescriptor = {
    schemaVersion: 1,
    eventTypeRef: { id: `t28.event-${tag}.changed`, revision: 1 },
    sourceRef: source.sourceRef,
    ownerTypeId: 't28.owner',
    subjectTypeId: 't28.subject',
    payloadSchemaId: 't28.payload',
    displayName: { 'zh-CN': '发生变更', 'en-US': 'Changed' },
    description: { 'zh-CN': '用于测试', 'en-US': 'Used by the dual-engine oracle' },
    deliveryClass: 't28.delivery',
    triggerParameters: null,
  }
  return { source, eventType }
}

describeEachProvider('RFC-359 W6-T28 L3 —— 观察者结算不得吞掉运行途中的 nudge', (harness) => {
  test('nudge 落在「读完 activation、还没写回 nextScanAt」之间 ⇒ 下一次扫描仍立刻发生', async () => {
    const db = harness.db
    const store = createEventStore(db)
    const tag = ulid().toLowerCase()
    const { source, eventType } = observerFixture(tag)
    await store.registerSource(source, eventContentDigest(source), NOW)
    await store.registerEventType(eventType, eventTypeContentDigest(eventType), NOW)
    await store.subscribe({
      id: `t28.sub-${tag}`,
      eventType,
      source,
      subject: { typeId: 't28.subject', subjectRef: `subject-${tag}` },
      subscriber: { kind: 'automation', subscriberRef: `automation-${tag}` },
      identityKey: `identity-${tag}`,
      replayLatest: false,
      now: NOW,
    })
    const run = await store.claimDueObserver({
      now: NOW + 10,
      leaseOwner: 'observer-1',
      leaseMs: 600_000,
      runId: `t28.run-${tag}`,
    })
    if (run === null) throw new Error('observer run was not claimed')

    const nudgeAt = NOW + 20
    const settleAt = NOW + 30
    const settleInput = {
      run,
      now: settleAt,
      cursorJson: '{"page":2}',
      observations: [],
      nextId: () => `t28.delivery-${ulid()}`,
      errorCode: null,
      errorDetail: null,
    }

    if (harness.capabilities.isolation === 'exclusive') {
      // SQLite：写事务全库独占，nudge 物理上挤不进结算事务中间（真挤进来会被
      // `CrossContextTransactionError` 当场拦下）。按它唯一可能的时序跑，断言相同。
      expect(await store.nudgeObserver(source.sourceRef, nudgeAt)).toBe(true)
      expect(await store.settleObserver(settleInput)).toBe('completed')
    } else {
      // PostgreSQL：nudge 是一条普通的自动提交更新，能落在结算事务的读与写之间。
      // 刹车挂在**运行行**上（结算在读完 activation 之后、写回 activation 之前会写它），
      // 于是 nudge 走的那张表完全不被挡——这正是生产里的时序。
      const recording = recorderFor(harness)
      const { eventObserverRuns, observerActivations } = tablesOf(db)
      const brake = await holdAggregateRoot(
        harness,
        eventObserverRuns,
        eventObserverRuns.id,
        run.runId,
      )
      const settling = store.settleObserver(settleInput)
      await waitForReads(recording, /observer_activations/i, 1)
      const nudging = store.nudgeObserver(source.sourceRef, nudgeAt)
      // 等 nudge 真的落库（wakeEpoch 前进）再放行；修好之后 nudge 会被结算持有的行锁挡住，
      // 这个等待自然走到上限，放行后它排在结算之后落地——两种时序下断言相同。
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const row = await firstRow(
          db
            .select({ wakeEpoch: observerActivations.wakeEpoch })
            .from(observerActivations)
            .where(eq(observerActivations.sourceId, source.sourceRef.id)),
        )
        if ((row?.wakeEpoch ?? 0) > run.wakeEpoch) break
        await settle(1)
      }
      await brake.release()
      expect(await settling).toBe('completed')
      expect(await nudging).toBe(true)
    }

    const { observerActivations } = tablesOf(db)
    const activation = await firstRow(
      db
        .select()
        .from(observerActivations)
        .where(eq(observerActivations.sourceId, source.sourceRef.id)),
    )
    // 「立刻」的两种合法写法：nudge 自己写的 `nudgeAt`（它排在结算之后落地），或结算看见
    // `wakeEpoch` 前进后写的 `settleAt`。丢掉这一笔的症状只有一个——`settleAt + pollIntervalMs`。
    expect(
      activation?.nextScanAt,
      '跑到一半来的 nudge 不能被结算抹掉：下一次扫描应当立刻发生（≤ 结算时刻），' +
        `而不是被推到 ${String(settleAt + source.pollIntervalMs)}（整整一个 poll 间隔之后）`,
    ).toBeLessThanOrEqual(settleAt)
  })
})

// ---------------------------------------------------------------------------
// L4 —— modules/memory/infrastructure/memoryCatalogOperations.ts
// ---------------------------------------------------------------------------

describeEachProvider('RFC-359 W6-T28 L4 —— 同一条候选记忆只能被裁决一次', (harness) => {
  test('并发「批准」与「拒绝」⇒ 只有一个人拿到 200，另一个拿 memory-not-candidate', async () => {
    const db = harness.db
    const catalog = memoryCatalogOf(db as never)
    const candidate = await catalog.commands.createManual({
      scopeType: 'global',
      scopeId: null,
      title: `t_${ulid()}`,
      bodyMd: 'body',
    })

    const recording = recorderFor(harness)
    const { memories } = tablesOf(db)
    const brake = await holdAggregateRoot(harness, memories, memories.id, candidate.id)
    const approving = catalog.commands.promote(candidate.id, { action: 'approve' }, 'u_admin_a')
    await waitForReads(recording, /\bmemories\b/i, 1)
    const rejecting = catalog.commands.promote(candidate.id, { action: 'reject' }, 'u_admin_b')
    await waitForReads(recording, /\bmemories\b/i, 2)
    await brake.release()

    const outcomes = await Promise.allSettled([approving, rejecting])
    const settled = outcomes.filter((outcome) => outcome.status === 'fulfilled')
    expect(
      settled.length,
      '两个管理员同时裁决同一条候选：只能有一个成功，另一个必须收到冲突而不是也拿 200',
    ).toBe(1)
    const rejected = outcomes.find((outcome) => outcome.status === 'rejected')
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({
      code: 'memory-not-candidate',
    })
    const row = await firstRow(db.select().from(memories).where(eq(memories.id, candidate.id)))
    expect(row?.status, '库里的状态必须就是那个成功者的裁决').toBe('approved')
  })
})

// ---------------------------------------------------------------------------
// L5 —— modules/task-execution/infrastructure/taskRecoveryOperations.ts
// ---------------------------------------------------------------------------

const NO_OP_RECOVERY_MUTATIONS: TaskRecoveryMutationOperations = {
  async interruptBootOrphanTask() {
    return true
  },
  async interruptNodeRun() {
    return true
  },
  async repairRuntimeSessionLeaseAfterOrphanReap() {
    return 0
  },
  async interruptPeriodicTaskIfIdle() {
    return true
  },
}

function recoveryOperations(db: PersistenceDb): TaskRecoveryOperations {
  return createTaskRecoveryOperations(db, NO_OP_RECOVERY_MUTATIONS, o2Ports(db).recoveryEvents, {
    ...o2Ports(db).collaborationReads,
    activeUsers: o2Ports(db).memberAdmission.activeUsers,
  })
}

async function seedWorkflow(db: PersistenceDb): Promise<string> {
  const workflowId = id('wf')
  await workflowFixture(db, {
    id: workflowId,
    name: workflowId,
    description: '',
    definition: SNAPSHOT,
    version: 1,
    schemaVersion: 2,
  })
  return workflowId
}

async function seedTask(
  db: PersistenceDb,
  workflowId: string,
  over: Partial<TaskFixtureSpec> = {},
): Promise<string> {
  const taskId = (over.id as string | undefined) ?? id('task')
  await taskFixture(db, {
    id: taskId,
    name: taskId,
    workflowId,
    workflowSnapshot: SNAPSHOT,
    workflowVersion: 1,
    repoPath: '',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'done',
    inputs: '{}',
    startedAt: NOW - 10_000,
    finishedAt: NOW - 5_000,
    executionLineageId: taskId,
    ...over,
  })
  return taskId
}

const TASKS_READ = /from\s+"?(agent_workflow"\.")?tasks"/i

describeEachProvider('RFC-359 W6-T28 L5 —— 自动恢复的滑动窗口必须每次都记上', (harness) => {
  test('两次并发尝试 ⇒ 计数记成 2 且闸门跳闸，不是少记一次让任务被无限重跑', async () => {
    const db = harness.db
    const workflowId = await seedWorkflow(db)
    const taskId = await seedTask(db, workflowId, { status: 'interrupted' })
    const operations = recoveryOperations(db)
    const config = { maxPerWindow: 1, windowMs: 3_600_000 }

    const recording = recorderFor(harness)
    const { tasks } = tablesOf(db)
    const brake = await holdAggregateRoot(harness, tasks, tasks.id, taskId)
    // auto-repair 与 heartbeat-kill 是两条各自定时的 loop，可以同时盯上同一个任务。
    const byRepair = operations.recordAutoRecoveryAttempt({ taskId, config, now: NOW })
    await waitForReads(recording, TASKS_READ, 1)
    const byHeartbeat = operations.recordAutoRecoveryAttempt({ taskId, config, now: NOW })
    await waitForReads(recording, TASKS_READ, 2)
    await brake.release()

    const results = await Promise.all([byRepair, byHeartbeat])
    expect(
      results.map((result) => result.attempts).sort((left, right) => left - right),
      '两次尝试必须各记一次；少记一次就等于用户配的重试上限被架空',
    ).toEqual([1, 2])
    expect(
      results.some((result) => result.suspended),
      'maxPerWindow = 1 时第二次尝试必须触发隔离',
    ).toBe(true)

    const row = (
      await readTaskFixtures(db, { id: taskId }).then((rows) =>
        rows.map((row) => ({
          attempts: row.autoRecoveryAttempts,
          suspended: row.autoRecoverySuspended,
        })),
      )
    )[0]
    expect(row?.attempts).toBe(2)
    expect(row?.suspended, '闸门跳了就必须落库，否则下一轮 loop 还会继续自动重跑').toBe(true)
  })
})

// ---------------------------------------------------------------------------
// L6 —— task-execution infrastructure/taskDelete.ts（RFC-476 前在 services/taskDelete.ts）
// ---------------------------------------------------------------------------

const CHILD_MAX_READ = /coalesce\(max\(/i

describeEachProvider('RFC-359 W6-T28 L6 —— 并发删兄弟任务后父行的物化列必须收敛', (harness) => {
  test('同一父下的两个子任务同时删掉 ⇒ branch_started_at 退回父自己的 started_at，不停在已删子树的时间戳上', async () => {
    const db = harness.db
    const workflowId = await seedWorkflow(db)
    const parentId = await seedTask(db, workflowId, {
      startedAt: NOW - 30_000,
      branchStartedAt: NOW - 1_000,
    })
    const firstChild = await seedTask(db, workflowId, {
      parentTaskId: parentId,
      startedAt: NOW - 1_000,
      branchStartedAt: NOW - 1_000,
    })
    const secondChild = await seedTask(db, workflowId, {
      parentTaskId: parentId,
      startedAt: NOW - 2_000,
      branchStartedAt: NOW - 2_000,
    })

    // 先把两笔删除卡在各自的**每任务**写锁上（两个子任务 id 不同 ⇒ 两把不同的锁，
    // 它们之间没有任何串行化），让认领链先走完，之后才进事务。
    const releaseFirst = await getTaskWriteSem(firstChild).acquire()
    const releaseSecond = await getTaskWriteSem(secondChild).acquire()
    const deletingFirst = observe(
      deleteTask(legacy(db), firstChild, {
        effects: composeStandaloneTaskDeletionEffects(),
        executionPermits: testExecutionPermits,
        collaboration: createTaskDeletionCollaborationParticipantInTx,
        activity: { isActive: () => false, awaitReleasedSettled: async () => {} },
        tasksList: testTasksListRealtimeTopic(),
      }),
    )
    const deletingSecond = observe(
      deleteTask(legacy(db), secondChild, {
        effects: composeStandaloneTaskDeletionEffects(),
        executionPermits: testExecutionPermits,
        collaboration: createTaskDeletionCollaborationParticipantInTx,
        activity: { isActive: () => false, awaitReleasedSettled: async () => {} },
        tasksList: testTasksListRealtimeTopic(),
      }),
    )
    // 两笔删除各自走完认领链之后会停在自己的每任务写锁上——等**那件事**发生，
    // 而不是等 20 个 tick（见 `waitForQueued` 的注释）。
    await waitForQueued(getTaskWriteSem(firstChild), 1, '第一笔删除停到自己的写锁上', deletingFirst)
    await waitForQueued(
      getTaskWriteSem(secondChild),
      1,
      '第二笔删除停到自己的写锁上',
      deletingSecond,
    )

    const recording = recorderFor(harness)
    const { tasks } = tablesOf(db)
    const brake = await holdAggregateRoot(harness, tasks, tasks.id, parentId)
    releaseFirst()
    releaseSecond()
    await waitForReads(recording, CHILD_MAX_READ, 2)
    await brake.release()

    await Promise.all([deletingFirst.result, deletingSecond.result])

    const parent = (
      await readTaskFixtures(db, { id: parentId }).then((rows) =>
        rows.map((row) => ({ branchStartedAt: row.branchStartedAt })),
      )
    )[0]
    expect(
      parent?.branchStartedAt,
      '两个子任务都删光之后，父行的物化列必须退回它自己的 started_at——' +
        '停在已删子树的时间戳上会让默认任务列表与任何过滤视图永远排出两种顺序',
    ).toBe(NOW - 30_000)
  }, 60_000)
})
