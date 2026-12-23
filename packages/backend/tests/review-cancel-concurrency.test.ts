import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import {
  databaseContentText,
  contentRowColumns,
} from '@/platform/content/infrastructure/contentStore'
import { inlineContentColumns } from './helpers/inlineContentColumns'
import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { legacyContentRef } from '@/platform/content/contentRef'

import { tablesOf } from '@/platform/persistence/sessionTables'
import { withO2Closure } from './helpers/o2Closure'
import {
  nodeRunFixture,
  nodeRunOutputFixture,
  patchNodeRunFixture,
  patchNodeRunOutputFixture,
  patchTaskFixture,
  readNodeRunOutputFixtures,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
  consumedProducerIds,
  readNodeRunFixtures,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import { queryRows } from '@/platform/persistence/queryHelpers'
// Review mutations and user cancellation share one task-scoped FIFO.  These
// tests put an explicit holder in front of both operations so the winner order
// is deterministic rather than an accident of Promise scheduling.
//
// RFC-359 —— 线性化判据**跑两个引擎**。
//
// `cancelTask` 的排队位置由 `reserveTaskReviewMutationSlot` 在函数入口**同步取号**决定，
// 之后才 await 自己的前置读。取号与入队被拆开之前，这个顺序的正确性挂在「前置读是
// bun:sqlite 的同步读」上——也就是只在一个引擎上成立。本文件里的 `cancel first …` /
// `… first` 正是那条契约的判据，所以它们必须在 PostgreSQL 上也跑：那里前置读是一次真实
// 的网络往返，留给并发评审写入的窗口宽得多，取号一旦错位就会在 PG 上先暴露。
//
// 分两组注册：
//   · `describeEachProvider(…（双引擎）)` —— 只用 `settleInOrder` 摆顺序的线性化用例，
//     两个引擎各跑一遍。
//   · 下面的原生 `describe` —— 见其头注：注入式故障与同步读面的用例只在 SQLite 内存库上跑。

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { ReviewDecisionKind, WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { createInMemoryDb } from './helpers/sqliteDatabase'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { taskStatusWriter } from './helpers/taskStatusWriter'
import { dispatchReviewNode } from './helpers/reviewUseCases'
import {
  addReviewComment,
  deleteReviewComment,
  setDocumentSelection,
  updateReviewCommentText,
} from './helpers/reviewUseCases'
import { submitReviewDecision } from './helpers/reviewUseCases'
import { testReviewMutationQueue } from './helpers/reviewMutationQueue'
import { attachTestTaskRuntime } from './helpers/taskRuntimeRegistry'
import { cancelViaEngine } from './helpers/cancelEngine'
import { createHumanGateTerminalSweepCommand } from '../src/modules/collaboration/infrastructure/humanGateTerminalSweep'
import type { TasksListRealtimeTopic } from '../src/modules/task-execution/composition'
import type { TaskRealtimeTopic } from '../src/modules/task-execution/infrastructure/realtimeTopics'
import { testTaskRealtimeTopic, testTasksListRealtimeTopic } from './helpers/realtimeTopics'
import { installTaskLifecycleAfterCommitTestPump } from './helpers/taskLifecycleCommittedEvents'
import { drainCommittedEventDeliveriesForTests } from './helpers/committedEventHarness'
import { describeEachProvider } from './helpers/eachProvider'
import { testTaskExecutionModule as taskExecutionModule } from './helpers/taskExecutionModule'
import { clearTaskDriverLifecycleForTesting } from './helpers/taskDriverLifecycle'

interface Harness<Database extends PersistenceDb = PersistenceDb> {
  db: Database
  appHome: string
  worktreePath: string
  root: string
  taskId: string
  upstreamRunId: string
  reviewRunId: string
  docVersionId: string
  commentId: string
  definition: WorkflowDefinition
  /** RFC-669: the task topic the after-commit pump's projectors publish on. */
  taskTopic: TaskRealtimeTopic
  /** RFC-671: the tasks-list topic the pump's lifecycle projector publishes its list frames on. */
  tasksListTopic: TasksListRealtimeTopic
  cleanup(): void
}

let current: Harness | undefined

afterEach(() => {
  clearTaskDriverLifecycleForTesting()
  current?.cleanup()
  current = undefined
})

async function seedHarness<Database extends PersistenceDb>(
  db: Database,
  options: { multiDoc?: boolean } = {},
): Promise<Harness<Database>> {
  const root = mkdtempSync(join(tmpdir(), 'aw-review-cancel-lock-'))
  const appHome = join(root, 'app-home')
  const worktreePath = join(root, 'worktree')
  mkdirSync(join(appHome, 'review'), { recursive: true })
  mkdirSync(worktreePath, { recursive: true })

  const workflowId = ulid()
  const taskId = ulid()
  const upstreamRunId = ulid()
  const reviewRunId = ulid()
  const docVersionId = ulid()
  const commentId = ulid()
  const definition: WorkflowDefinition = {
    $schema_version: 2,
    inputs: [],
    nodes: [
      {
        id: 'writer',
        kind: 'agent-single',
        agentName: 'writer',
        promptTemplate: '',
      } as WorkflowNode,
      {
        id: 'review',
        kind: 'review',
        inputSource: { nodeId: 'writer', portName: 'doc' },
      } as unknown as WorkflowNode,
    ],
    edges: [],
  }
  const { docVersions, reviewComments } = tablesOf(db)
  await workflowFixture(db, {
    id: workflowId,
    name: 'review-cancel-lock',
    definition: JSON.stringify(definition),
  })
  await taskFixture(db, {
    id: taskId,
    name: 'review-cancel-lock',
    workflowId,
    workflowSnapshot: JSON.stringify(definition),
    repoPath: worktreePath,
    worktreePath,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'awaiting_review',
    inputs: '{}',
    startedAt: Date.now(),
    // RFC-359：血缘两列必须**显式**写。SQLite 侧由迁移 0210 的
    // `rfc328_tasks_lineage_after_insert` 触发器兜底，PostgreSQL 按设计没有对应触发器，
    // 于是夹具自己补齐——两个引擎从同一行出发。
    ...taskRootLineage(taskId),
  })
  await nodeRunFixture(db, {
    id: upstreamRunId,
    taskId,
    nodeId: 'writer',
    status: 'done',
    iteration: 0,
    retryIndex: 0,
    startedAt: Date.now() - 20,
    finishedAt: Date.now() - 10,
  })
  await nodeRunOutputFixture(db, {
    nodeRunId: upstreamRunId,
    portName: 'doc',
    content: '# body inline',
  })
  await nodeRunFixture(db, {
    id: reviewRunId,
    taskId,
    nodeId: 'review',
    status: 'awaiting_review',
    iteration: 0,
    retryIndex: 0,
    reviewIteration: 0,
    startedAt: Date.now() - 5,
  })
  const bodyPath = 'review/v1.md'
  writeFileSync(join(appHome, bodyPath), '# body inline')
  await insertOne(db, docVersions, {
    id: docVersionId,
    taskId,
    reviewNodeId: 'review',
    reviewNodeRunId: reviewRunId,
    sourceNodeId: 'writer',
    sourcePortName: 'doc',
    versionIndex: 1,
    reviewIteration: 0,
    ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', bodyPath)),
    commentsJson: '[]',
    decision: 'pending',
    itemIndex: options.multiDoc === true ? 0 : null,
    itemPath: options.multiDoc === true ? 'docs/a.md' : null,
    selection: options.multiDoc === true ? 'unselected' : null,
    selectionStale: options.multiDoc === true ? true : null,
    createdAt: Date.now(),
  })
  await insertOne(db, reviewComments, {
    id: commentId,
    docVersionId,
    anchorSectionPath: 'body',
    anchorParagraphIdx: 0,
    anchorOffsetStart: 2,
    anchorOffsetEnd: 6,
    selectedText: 'body',
    contextBefore: '# ',
    contextAfter: ' inline',
    occurrenceIndex: 1,
    ...inlineContentColumns(Buffer.from('original', 'utf8'), 'text/plain'),
    author: 'reviewer',
    createdAt: Date.now(),
  })

  const taskTopic = testTaskRealtimeTopic()
  const tasksListTopic = testTasksListRealtimeTopic()
  const uninstallAfterCommitPump = installTaskLifecycleAfterCommitTestPump(db, {
    realtime: taskTopic,
    tasksList: tasksListTopic,
    onTerminalTask(hookDb, hookTaskId, to) {
      return createHumanGateTerminalSweepCommand(hookDb, taskExecutionParticipants).run({
        taskId: hookTaskId,
        cause: `task-${to}`,
      })
    },
  })

  return {
    db,
    appHome,
    worktreePath,
    root,
    taskId,
    upstreamRunId,
    reviewRunId,
    docVersionId,
    commentId,
    definition,
    taskTopic,
    tasksListTopic,
    cleanup: () => {
      uninstallAfterCommitPump()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/** 迁移 0210 的 SQLite 触发器给根任务写的那一对值，逐字同形。 */
function taskRootLineage(taskId: string): {
  executionLineageId: string
  lineageSlotPathJson: string
} {
  return {
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
  }
}

/** 原生库夹具：只给下面那组 SQLite-only 用例用。 */
function seedNativeHarness(options: { multiDoc?: boolean } = {}): Promise<Harness<DbClient>> {
  return seedHarness(createInMemoryDb(), options)
}

async function settleInOrder<A, B>(
  taskId: string,
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
  let releaseHolder: () => void = () => {}
  let markEntered: () => void = () => {}
  const entered = new Promise<void>((resolveEntered) => {
    markEntered = resolveEntered
  })
  const blocked = new Promise<void>((resolveBlocked) => {
    releaseHolder = resolveBlocked
  })
  const holder = testReviewMutationQueue.run(taskId, async () => {
    markEntered()
    await blocked
  })
  await entered

  // Both production wrappers synchronously register their task tail before
  // returning, so invocation order below is the exact FIFO acquisition order.
  const firstResult = first()
  const secondResult = second()
  releaseHolder()
  await holder
  return Promise.allSettled([firstResult, secondResult])
}

function expectRejectedCode(result: PromiseSettledResult<unknown>, code: string): void {
  expect(result.status).toBe('rejected')
  if (result.status === 'rejected') {
    expect((result.reason as { code?: string }).code).toBe(code)
  }
}

function decide(
  h: Harness,
  decision: ReviewDecisionKind,
  db: PersistenceDb = h.db,
): ReturnType<typeof submitReviewDecision> {
  return submitReviewDecision(
    withO2Closure({
      db,
      appHome: h.appHome,
      nodeRunId: h.reviewRunId,
      decision,
      expectedReviewIteration: 0,
      author: 'reviewer',
      ...(decision === 'rejected' ? { rejectReason: 'not acceptable' } : {}),
    }),
  )
}

// RFC-395 II-a A7: upstreamPortArchiveJson now reads the exact five-field output port projection.
/** Delay that port read after the doc claim, preserving the original ordering witness. */
function delayArchiveSelect(db: DbClient, onBlocked: () => void, release: Promise<void>): DbClient {
  const wrapBuilder = (builder: object): object => {
    const proxy: object = new Proxy(builder, {
      get(target, property) {
        if (property === 'then') {
          return (
            onFulfilled?: ((value: unknown) => unknown) | null,
            onRejected?: ((reason: unknown) => unknown) | null,
          ) => {
            onBlocked()
            return release
              .then(() => Promise.resolve(target as unknown as PromiseLike<unknown>))
              .then(onFulfilled, onRejected)
          }
        }
        const value = Reflect.get(target, property, target)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          const next = Reflect.apply(value, target, args) as unknown
          return typeof next === 'object' && next !== null ? wrapBuilder(next) : next
        }
      },
    })
    return proxy
  }

  return new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (property !== 'select' || typeof value !== 'function') return value
      return (...args: unknown[]) => {
        const builder = Reflect.apply(value, target, args) as object
        const fields = args[0]
        const isArchiveSelect =
          typeof fields === 'object' &&
          fields !== null &&
          Object.keys(fields).length === 6 &&
          [
            'nodeRunId',
            'portName',
            'contentRefJson',
            'contentInlineBytes',
            'kind',
            'archiveJson',
          ].every((key) => Object.hasOwn(fields, key))
        return isArchiveSelect ? wrapBuilder(builder) : builder
      }
    },
  }) as DbClient
}

function observeDbSelect(db: DbClient, onSelect: () => void | Promise<void>): DbClient {
  // RFC-395 II-a A1: fixture writes are async; finish the scheduler claim before the observed read.
  const wrapBuilder = (builder: object, ready: Promise<void>): object =>
    new Proxy(builder, {
      get(target, property) {
        if (property === 'then') {
          return (
            onFulfilled?: ((value: unknown) => unknown) | null,
            onRejected?: ((reason: unknown) => unknown) | null,
          ) =>
            ready
              .then(() => Promise.resolve(target as unknown as PromiseLike<unknown>))
              .then(onFulfilled, onRejected)
        }
        const value = Reflect.get(target, property, target)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          const next = Reflect.apply(value, target, args) as unknown
          return typeof next === 'object' && next !== null ? wrapBuilder(next, ready) : next
        }
      },
    })
  return new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (property !== 'select' || typeof value !== 'function') return value
      return (...args: unknown[]) => {
        const ready = Promise.resolve(onSelect())
        return wrapBuilder(Reflect.apply(value, target, args) as object, ready)
      }
    },
  }) as DbClient
}

/** Make the first canceled task UPDATE lose to running→awaiting_human. */
/**
 * RFC-359 —— 两个注入器都要认**统一事务原语**的形状。
 *
 * 旧的 `dbTxSync` 走 drizzle 的 `db.transaction(cb)`，于是注入点是「拦 `transaction`、
 * 把回调拿到的 `tx` 再包一层」。统一原语 `databaseSessionFor(db).transaction(...)` 不走它：
 * 它自己发 `db.run(sql.raw('BEGIN IMMEDIATE'))`，而且在 SQLite 上**事务句柄就是 db 本身**
 * （`createSqliteDatabaseSession`：`const tx = db as unknown as PersistenceTx`）。
 * 两条推论，注入器照此改写：
 *   · 事务边界的信号从「`transaction` 被调用」变成「`run` 收到一条 BEGIN」；
 *   · 事务内的语句就走 db 这一层，所以直接包 `db.update` 就能拦到 CAS，不必再包 tx。
 * 只拦 `transaction` 的旧写法在新原语下一次都不触发——注入不发生、判据静默变成「没有并发」。
 */

function loseFirstCancelCas(db: DbClient, taskId: string, onLost: () => void): DbClient {
  let lost = false
  const wrapBuilder = (builder: object, taskUpdate: boolean, cancelUpdate: boolean): object =>
    new Proxy(builder, {
      get(target, property) {
        if ((property === 'all' || property === 'then') && taskUpdate && cancelUpdate && !lost) {
          return (...args: unknown[]) => {
            lost = true
            onLost()
            // 在目标 UPDATE 的 CAS 之前把行挪走：CAS 必然 miss，而它的伴随 outbox 写也不该出现。
            // RFC-395 II-a A1: await the builder write before executing the losing CAS.
            const method = Reflect.get(target, property, target) as (...inner: unknown[]) => unknown
            return patchTaskFixture(db, { id: taskId }, { status: 'awaiting_human' }).then(() =>
              Reflect.apply(method, target, args),
            )
          }
        }
        const value = Reflect.get(target, property, target)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          const next = Reflect.apply(value, target, args) as unknown
          const armsCancel =
            property === 'set' &&
            typeof args[0] === 'object' &&
            args[0] !== null &&
            (args[0] as { status?: unknown }).status === 'canceled'
          return typeof next === 'object' && next !== null
            ? wrapBuilder(next, taskUpdate, cancelUpdate || armsCancel)
            : next
        }
      },
    })

  return new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (property !== 'update' || typeof value !== 'function') {
        return typeof value === 'function'
          ? (value as (...inner: unknown[]) => unknown).bind(target)
          : value
      }
      return (...updateArgs: unknown[]) => {
        const { tasks } = tablesOf(db)
        return wrapBuilder(
          Reflect.apply(value, target, updateArgs) as object,
          updateArgs[0] === tasks,
          false,
        )
      }
    },
  }) as DbClient
}

/**
 * 让目标任务在每一次 task-cancel CAS 之前换一次可取消状态，于是那笔 CAS 永远赢不了。
 *
 * RFC-359：注入点**做进被测代码内部**（`cancelTask` 的 `beforeStatusCas`，生产从不传），
 * 不再从外面包 db 代理。原因写在 `docs/dev-gotchas.md`：统一事务原语不走 drizzle 的
 * `db.transaction`、SQLite 上事务句柄就是 db 对象本身、而且它会串行化写者——旧的代理注入器
 * 在新原语下**一次都不触发**，用例照样绿却一个并发场景都没验。
 *
 * 「换到另一个状态」是**读当前值再翻**，不是固定轮换：搅动与 CAS 之间不再隔着事务边界，
 * 固定轮换会与 CAS 的期望值对上号，几轮之后反而让 CAS 赢了。
 */
function starveTaskCancelCas(
  db: DbClient,
  taskId: string,
  onAttempt: () => void,
): () => Promise<void> {
  return async () => {
    const current = (
      await readTaskFixtures(db, { id: taskId }).then((rows) =>
        rows.map((row) => ({ status: row.status })),
      )
    )[0]?.status
    // 只搅动仍可取消的目标；父任务先落终态之后就不再动它。
    if (current !== 'awaiting_review' && current !== 'awaiting_human') return
    onAttempt()
    const next = current === 'awaiting_review' ? 'awaiting_human' : 'awaiting_review'
    await patchTaskFixture(db, { id: taskId }, { status: next })
  }
}

// RFC-285 B6①：service 签名新增作者校验 authz——本文件既有用例全走 owner 旁路
// 保持原语义；作者矩阵的专项覆盖在 reviews-comment-patch 的 B6① describe。
const OWNER_AUTHZ = { actorUserId: 'u_owner_authz', role: 'owner' as const }

describeEachProvider('评审写入与取消的线性化（双引擎）', (harness) => {
  test.each(['approved', 'rejected', 'iterated'] as const)(
    'cancel first makes a queued %s decision lose with zero decision side effects',
    async (decision) => {
      const h = (current = await seedHarness(harness.db))
      const [cancelResult, decisionResult] = await settleInOrder(
        h.taskId,
        () => cancelViaEngine(h.db, h.taskId),
        () => decide(h, decision),
      )

      expect(cancelResult.status).toBe('fulfilled')
      expectRejectedCode(decisionResult, 'task-terminal')
      const { memoryDistillJobs } = tablesOf(h.db)
      const { nodeRuns, docVersions, reviewComments } = tablesOf(h.db)
      expect((await readTaskFixtures(h.db, { id: h.taskId }))[0]?.status).toBe('canceled')
      expect(
        (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, h.reviewRunId))
        )[0]?.status,
      ).toBe('canceled')
      const doc = (
        await h.db.select().from(docVersions).where(eq(docVersions.id, h.docVersionId))
      )[0]!
      expect(doc.decision).toBe('pending')
      expect(doc.decidedAt).toBeNull()
      expect(doc.commentsJson).toBe('[]')
      const comments = await h.db
        .select()
        .from(reviewComments)
        .where(eq(reviewComments.docVersionId, h.docVersionId))
      expect(await Promise.all(comments.map((row) => databaseContentText(h.db, row)))).toEqual([
        'original',
      ])
      expect(await readNodeRunOutputFixtures(h.db, { nodeRunId: h.reviewRunId })).toHaveLength(0)
      expect(
        await h.db
          .select(nodeRunFixtureColumns(h.db))
          .from(nodeRuns)
          .where(and(eq(nodeRuns.taskId, h.taskId), eq(nodeRuns.nodeId, 'writer'))),
      ).toHaveLength(1)
      expect(await h.db.select().from(memoryDistillJobs)).toHaveLength(0)
    },
  )

  test('approve first commits its complete fact set before queued cancel seals the task', async () => {
    const h = (current = await seedHarness(harness.db))
    const [decisionResult, cancelResult] = await settleInOrder(
      h.taskId,
      () => decide(h, 'approved'),
      () => cancelViaEngine(h.db, h.taskId),
    )

    expect(decisionResult.status).toBe('fulfilled')
    expect(cancelResult.status).toBe('fulfilled')
    const { memoryDistillJobs } = tablesOf(h.db)
    const { nodeRuns, docVersions, reviewComments } = tablesOf(h.db)
    expect((await readTaskFixtures(h.db, { id: h.taskId }))[0]?.status).toBe('canceled')
    expect(
      (
        await h.db
          .select(nodeRunFixtureColumns(h.db))
          .from(nodeRuns)
          .where(eq(nodeRuns.id, h.reviewRunId))
      )[0]?.status,
    ).toBe('done')
    const doc = (
      await h.db.select().from(docVersions).where(eq(docVersions.id, h.docVersionId))
    )[0]!
    expect(doc.decision).toBe('approved')
    expect(doc.commentsJson).toContain('original')
    expect(await h.db.select().from(reviewComments)).toHaveLength(0)
    const reviewOutputs = await readNodeRunOutputFixtures(h.db, { nodeRunId: h.reviewRunId })
    expect(reviewOutputs.map((row) => row.portName).sort()).toEqual([
      'approval_meta',
      'approved_doc',
    ])
    expect(
      await h.db
        .select(nodeRunFixtureColumns(h.db))
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, h.taskId), eq(nodeRuns.nodeId, 'writer'))),
    ).toHaveLength(1)
    await drainCommittedEventDeliveriesForTests(h.db)
    expect(await h.db.select().from(memoryDistillJobs)).toHaveLength(1)
  })

  test('cancel first makes queued stale-source dispatch perform zero refresh writes', async () => {
    const h = (current = await seedHarness(harness.db))
    const { docVersions } = tablesOf(h.db)
    await patchNodeRunFixture(
      h.db,
      { id: h.reviewRunId },
      { consumedEdges: [{ producerNodeId: 'writer', producerRunId: h.upstreamRunId }] },
    )
    const freshUpstreamRunId = ulid()
    await nodeRunFixture(h.db, {
      id: freshUpstreamRunId,
      taskId: h.taskId,
      nodeId: 'writer',
      status: 'done',
      iteration: 0,
      retryIndex: 1,
      startedAt: Date.now() - 2,
      finishedAt: Date.now() - 1,
    })
    await nodeRunOutputFixture(h.db, {
      nodeRunId: freshUpstreamRunId,
      portName: 'doc',
      content: '# fresh upstream body',
    })
    const created: unknown[] = []
    const unsubscribe = h.taskTopic.subscribe(h.taskTopic.keyOf(h.taskId), (event) => {
      if (event.type === 'review.created') created.push(event)
    })
    try {
      const [cancelResult, dispatchResult] = await settleInOrder(
        h.taskId,
        () => cancelViaEngine(h.db, h.taskId),
        () =>
          dispatchReviewNode(
            withO2Closure({
              db: h.db,
              taskId: h.taskId,
              appHome: h.appHome,
              definition: h.definition,
              node: h.definition.nodes.find((node) => node.id === 'review')!,
              iteration: 0,
              scopeRoot: h.worktreePath,
            }),
          ),
      )
      expect(cancelResult.status).toBe('fulfilled')
      expect(dispatchResult).toMatchObject({
        status: 'fulfilled',
        value: { kind: 'canceled' },
      })
    } finally {
      unsubscribe()
    }
    const docs = await h.db
      .select()
      .from(docVersions)
      .where(eq(docVersions.reviewNodeRunId, h.reviewRunId))
    expect(docs).toHaveLength(1)
    expect(docs[0]?.decision).toBe('pending')
    expect(docs[0]?.versionIndex).toBe(1)
    expect(created).toHaveLength(0)
    expect(
      consumedProducerIds(
        (await readNodeRunFixtures(h.db, { id: h.reviewRunId }))[0]?.consumedEdges,
      ),
    ).toEqual({ writer: h.upstreamRunId })
  })

  test.each(['add', 'update', 'delete'] as const)(
    'cancel first makes a queued comment %s leave comment rows untouched',
    async (operation) => {
      const h = (current = await seedHarness(harness.db))
      const mutate = (): Promise<unknown> => {
        if (operation === 'add') {
          return addReviewComment({
            taskExecutionParticipants,
            db: h.db,
            appHome: h.appHome,
            nodeRunId: h.reviewRunId,
            anchor: {
              sectionPath: 'body',
              paragraphIdx: 0,
              offsetStart: 2,
              offsetEnd: 6,
              selectedText: 'body',
              contextBefore: '# ',
              contextAfter: ' inline',
              occurrenceIndex: 1,
            },
            commentText: 'too late',
          })
        }
        if (operation === 'update') {
          return updateReviewCommentText(
            h.db,
            taskExecutionParticipants,
            h.reviewRunId,
            h.commentId,
            'too late',
            OWNER_AUTHZ,
          )
        }
        return deleteReviewComment(
          h.db,
          taskExecutionParticipants,
          h.reviewRunId,
          h.commentId,
          OWNER_AUTHZ,
        )
      }
      const [cancelResult, commentResult] = await settleInOrder(
        h.taskId,
        () => cancelViaEngine(h.db, h.taskId),
        mutate,
      )

      expect(cancelResult.status).toBe('fulfilled')
      expectRejectedCode(commentResult, 'task-terminal')
      const { reviewComments } = tablesOf(h.db)
      const comments = await h.db
        .select()
        .from(reviewComments)
        .where(eq(reviewComments.docVersionId, h.docVersionId))
      expect(comments).toHaveLength(1)
      expect(comments[0]?.id).toBe(h.commentId)
      expect(await databaseContentText(h.db, comments[0]!)).toBe('original')
    },
  )

  test('comment first lands before queued cancel and remains an auditable pre-terminal fact', async () => {
    const h = (current = await seedHarness(harness.db))
    const [commentResult, cancelResult] = await settleInOrder(
      h.taskId,
      () =>
        updateReviewCommentText(
          h.db,
          taskExecutionParticipants,
          h.reviewRunId,
          h.commentId,
          'landed first',
          OWNER_AUTHZ,
        ),
      () => cancelViaEngine(h.db, h.taskId),
    )

    expect(commentResult.status).toBe('fulfilled')
    expect(cancelResult.status).toBe('fulfilled')
    const { reviewComments, nodeRuns } = tablesOf(h.db)
    expect(
      await databaseContentText(
        h.db,
        (await h.db.select().from(reviewComments).where(eq(reviewComments.id, h.commentId)))[0]!,
      ),
    ).toBe('landed first')
    expect(
      (
        await h.db
          .select(nodeRunFixtureColumns(h.db))
          .from(nodeRuns)
          .where(eq(nodeRuns.id, h.reviewRunId))
      )[0]?.status,
    ).toBe('canceled')
  })

  test('cancel first makes a queued selection leave both selection fields untouched', async () => {
    const h = (current = await seedHarness(harness.db, { multiDoc: true }))
    const [cancelResult, selectionResult] = await settleInOrder(
      h.taskId,
      () => cancelViaEngine(h.db, h.taskId),
      () =>
        setDocumentSelection({
          taskExecutionParticipants,
          db: h.db,
          nodeRunId: h.reviewRunId,
          docVersionId: h.docVersionId,
          selection: 'accepted',
        }),
    )

    expect(cancelResult.status).toBe('fulfilled')
    expectRejectedCode(selectionResult, 'task-terminal')
    const { docVersions } = tablesOf(h.db)
    const doc = (
      await h.db.select().from(docVersions).where(eq(docVersions.id, h.docVersionId))
    )[0]!
    expect(doc.selection).toBe('unselected')
    expect(doc.selectionStale).toBe(true)
  })

  test('selection first lands before queued cancel and is not rewritten by the sweep', async () => {
    const h = (current = await seedHarness(harness.db, { multiDoc: true }))
    const [selectionResult, cancelResult] = await settleInOrder(
      h.taskId,
      () =>
        setDocumentSelection({
          taskExecutionParticipants,
          db: h.db,
          nodeRunId: h.reviewRunId,
          docVersionId: h.docVersionId,
          selection: 'accepted',
        }),
      () => cancelViaEngine(h.db, h.taskId),
    )

    expect(selectionResult.status).toBe('fulfilled')
    expect(cancelResult.status).toBe('fulfilled')
    const { docVersions } = tablesOf(h.db)
    const doc = (
      await h.db.select().from(docVersions).where(eq(docVersions.id, h.docVersionId))
    )[0]!
    expect(doc.selection).toBe('accepted')
    expect(doc.selectionStale).toBe(false)
  })
})

/**
 * SQLite 原生库专属——**这些用例换到 PostgreSQL 上会静默地什么都不验**，所以不进双引擎面。
 *
 * 两类原因：
 *   · **db 代理注入器**（`delayArchiveSelect` / `observeDbSelect` / `loseFirstCancelCas`）：
 *     被测代码进事务后拿到的是 `databaseSessionFor(db).serializable(...)` 交给它的**另一个
 *     事务对象**，不是外面那层 Proxy——PG 上注入根本不触发，判据会静默退化成「没有并发」。
 *     这与 `loseFirstCancelCas` 头注记的旧事故同一形状：注入不发生，用例照样绿。
 *   · **bun:sqlite 的同步读写面**（`starveTaskCancelCas` 的 `.get()` / `.run()`、
 *     WS 监听回调里对当刻状态的同步 `.all()`）：PostgreSQL 没有同步读，这些点在同步回调里
 *     只能拿到未决 Promise。
 *
 * 改造这两类注入器不在本次范围内；隔离在这里是为了让「哪些契约已经双引擎、哪些还没有」
 * 一眼可见。
 */
describe('review mutation vs task cancellation linearization (SQLite 原生注入面)', () => {
  test('decision WS is emitted only after outputs and the lifecycle transition are complete', async () => {
    const h = (current = await seedNativeHarness())
    let stateAtEvent: { runStatus: string | undefined; outputCount: number } | undefined
    const unsubscribe = h.taskTopic.subscribe(h.taskTopic.keyOf(h.taskId), (event) => {
      if (event.type !== 'review.decision_made') return
      const { nodeRuns, nodeRunOutputs } = tablesOf(h.db)
      stateAtEvent = {
        runStatus: queryRows(
          h.db
            .select({ status: nodeRuns.status })
            .from(nodeRuns)
            .where(eq(nodeRuns.id, h.reviewRunId))
            .limit(1),
        )[0]?.status,
        outputCount: queryRows(
          h.db
            .select({ portName: nodeRunOutputs.portName })
            .from(nodeRunOutputs)
            .where(eq(nodeRunOutputs.nodeRunId, h.reviewRunId)),
        ).length,
      }
    })
    try {
      await decide(h, 'approved')
    } finally {
      unsubscribe()
    }
    expect(stateAtEvent).toEqual({ runStatus: 'done', outputCount: 2 })
  })

  test('a post-claim approve failure emits no false-success decision WS', async () => {
    const h = (current = await seedNativeHarness())
    rmSync(join(h.appHome, 'review', 'v1.md'))
    const decisions: unknown[] = []
    const unsubscribe = h.taskTopic.subscribe(h.taskTopic.keyOf(h.taskId), (event) => {
      if (event.type === 'review.decision_made') decisions.push(event)
    })
    try {
      await expect(decide(h, 'approved')).rejects.toThrow()
    } finally {
      unsubscribe()
    }
    expect(decisions).toHaveLength(0)
    const { nodeRuns } = tablesOf(h.db)
    expect(
      (
        await h.db
          .select(nodeRunFixtureColumns(h.db))
          .from(nodeRuns)
          .where(eq(nodeRuns.id, h.reviewRunId))
      )[0]?.status,
    ).toBe('awaiting_review')
  })

  test('a claimed decision excludes dispatch refresh; refresh reopens on a fresh run after decision', async () => {
    const h = (current = await seedNativeHarness())
    const sourcePath = 'doc.md'
    writeFileSync(join(h.worktreePath, sourcePath), '# fresh upstream body')
    const { nodeRuns, docVersions } = tablesOf(h.db)
    await patchNodeRunOutputFixture(
      h.db,
      { nodeRunId: h.upstreamRunId },
      { content: sourcePath, kind: 'path<md>' },
    )
    await patchNodeRunFixture(
      h.db,
      { id: h.reviewRunId },
      { consumedEdges: [{ producerNodeId: 'writer', producerRunId: h.upstreamRunId }] },
    )
    await h.db
      .update(docVersions)
      .set({ sourceFilePath: sourcePath })
      .where(eq(docVersions.id, h.docVersionId))
    await Bun.sleep(2)
    const freshUpstreamRunId = ulid()
    await nodeRunFixture(h.db, {
      id: freshUpstreamRunId,
      taskId: h.taskId,
      nodeId: 'writer',
      status: 'done',
      iteration: 0,
      retryIndex: 1,
      startedAt: Date.now() - 2,
      finishedAt: Date.now() - 1,
    })
    await nodeRunOutputFixture(h.db, {
      nodeRunId: freshUpstreamRunId,
      portName: 'doc',
      content: sourcePath,
      kind: 'path<md>',
    })

    let unblockArchive: () => void = () => {}
    let archiveBlocked: () => void = () => {}
    const blocked = new Promise<void>((resolveBlocked) => {
      archiveBlocked = resolveBlocked
    })
    const release = new Promise<void>((resolveRelease) => {
      unblockArchive = resolveRelease
    })
    const decisionDb = delayArchiveSelect(h.db, archiveBlocked, release)
    const decision = decide(h, 'approved', decisionDb)
    await blocked

    let dispatchTouchedDb = false
    let schedulerClaimed = false
    const dispatch = dispatchReviewNode(
      withO2Closure({
        db: observeDbSelect(h.db, async () => {
          dispatchTouchedDb = true
          if (!schedulerClaimed) {
            schedulerClaimed = true
            // dispatchReviewNode normally runs after the scheduler has claimed
            // pending → running. This direct service fixture models that entry.
            await patchTaskFixture(h.db, { id: h.taskId }, { status: 'running' })
          }
        }),
        taskId: h.taskId,
        appHome: h.appHome,
        definition: h.definition,
        node: h.definition.nodes.find((node) => node.id === 'review')!,
        iteration: 0,
        scopeRoot: h.worktreePath,
      }),
    )
    // The decision already owns the task mutation section. Dispatch must not
    // even begin its DB read phase until that complete decision fact set lands.
    expect(dispatchTouchedDb).toBe(false)
    unblockArchive()
    await decision
    const dispatchResult = await dispatch
    expect(dispatchResult.kind).toBe('awaiting_review')

    expect(
      (
        await h.db
          .select(nodeRunFixtureColumns(h.db))
          .from(nodeRuns)
          .where(eq(nodeRuns.id, h.reviewRunId))
      )[0]?.status,
    ).toBe('done')
    expect(
      await h.db
        .select()
        .from(docVersions)
        .where(
          and(eq(docVersions.reviewNodeRunId, h.reviewRunId), eq(docVersions.decision, 'pending')),
        ),
    ).toHaveLength(0)
    const reopenedRuns = await h.db
      .select(nodeRunFixtureColumns(h.db))
      .from(nodeRuns)
      .where(and(eq(nodeRuns.taskId, h.taskId), eq(nodeRuns.nodeId, 'review')))
    expect(reopenedRuns).toHaveLength(2)
    const reopened = reopenedRuns.find((run) => run.id !== h.reviewRunId)!
    expect(reopened.status).toBe('awaiting_review')
    const pending = await h.db
      .select()
      .from(docVersions)
      .where(and(eq(docVersions.reviewNodeRunId, reopened.id), eq(docVersions.decision, 'pending')))
    expect(pending).toHaveLength(1)
    expect(pending[0]?.versionIndex).toBe(1)
  })

  test('cancel retries when a non-coordinator writer wins CAS into another cancelable state', async () => {
    const h = (current = await seedNativeHarness())
    const { nodeRuns } = tablesOf(h.db)
    await patchTaskFixture(h.db, { id: h.taskId }, { status: 'running' })
    let firstCasLost = false

    const result = await cancelViaEngine(
      loseFirstCancelCas(h.db, h.taskId, () => {
        firstCasLost = true
      }),
      h.taskId,
    )

    expect(firstCasLost).toBe(true)
    expect(result.status).toBe('canceled')
    expect((await readTaskFixtures(h.db, { id: h.taskId }))[0]?.status).toBe('canceled')
    expect(
      (
        await h.db
          .select(nodeRunFixtureColumns(h.db))
          .from(nodeRuns)
          .where(eq(nodeRuns.id, h.reviewRunId))
      )[0]?.status,
    ).toBe('canceled')
  })

  test('cancel status broadcast runs after releasing the task mutation queue', async () => {
    const h = (current = await seedNativeHarness())
    let queuePresentAtBroadcast: boolean | undefined
    let listenerReentry: Promise<void> | undefined
    const unsubscribe = h.tasksListTopic.subscribe(h.tasksListTopic.key, (event) => {
      if (
        event.type !== 'task.status' ||
        event.taskId !== h.taskId ||
        event.status !== 'canceled'
      ) {
        return
      }
      queuePresentAtBroadcast = testReviewMutationQueue.hasTask(h.taskId)
      listenerReentry = testReviewMutationQueue.run(h.taskId, async () => {})
    })
    try {
      await cancelViaEngine(h.db, h.taskId)
      await listenerReentry
    } finally {
      unsubscribe()
    }

    expect(queuePresentAtBroadcast).toBe(false)
  })

  test('parent cancel releases the parent mutation lock before waiting on an active child', async () => {
    const h = (current = await seedNativeHarness())
    const childId = ulid()
    const workflowId = (
      await readTaskFixtures(h.db, { id: h.taskId }).then((rows) =>
        rows.map((row) => ({ workflowId: row.workflowId })),
      )
    )[0]!.workflowId
    await taskFixture(h.db, {
      id: childId,
      name: 'active child',
      workflowId,
      workflowSnapshot: JSON.stringify(h.definition),
      repoPath: h.worktreePath,
      worktreePath: h.worktreePath,
      baseBranch: 'main',
      branch: `agent-workflow/${childId}`,
      status: 'running',
      inputs: '{}',
      startedAt: Date.now(),
      parentTaskId: h.taskId,
      invocationDepth: 1,
    })
    const childController = new AbortController()
    const childRuntime = attachTestTaskRuntime(taskExecutionModule, childId, childController)
    let childAborted: () => void = () => {}
    const childAbortSeen = new Promise<void>((resolveAbort) => {
      childAborted = resolveAbort
    })
    let letChildSettle: () => void = () => {}
    const childMaySettle = new Promise<void>((resolveSettle) => {
      letChildSettle = resolveSettle
    })
    // The driver's own closing write. The cancel commits before it asks the child to stop, so this write is refused.
    let closingWrite: Promise<boolean> = Promise.resolve(true)
    childController.signal.addEventListener(
      'abort',
      () => {
        childAborted()
        closingWrite = testReviewMutationQueue.run(childId, async () => {
          await childMaySettle
          const won = await taskStatusWriter(h.db).trySet({
            taskId: childId,
            to: 'canceled',
            allowedFrom: ['running'],
            extra: { finishedAt: Date.now() },
            now: Date.now(),
            reason: 'test-scheduler-cancel',
          })
          childRuntime.release()
          return won
        })
      },
      { once: true },
    )

    const cancel = cancelViaEngine(h.db, h.taskId)
    await childAbortSeen
    let parentProbeEntered = false
    const parentProbe = testReviewMutationQueue.run(h.taskId, async () => {
      parentProbeEntered = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(parentProbeEntered).toBe(true)

    letChildSettle()
    await Promise.all([parentProbe, closingWrite, cancel])
    expect(await closingWrite).toBe(false)
    expect((await readTaskFixtures(h.db, { id: childId }))[0]).toMatchObject({
      status: 'canceled',
      errorSummary: 'canceled by parent task',
    })
  })

  test('parent cascade surfaces child cancel starvation instead of reporting success', async () => {
    const h = (current = await seedNativeHarness())
    const childId = ulid()
    const workflowId = (
      await readTaskFixtures(h.db, { id: h.taskId }).then((rows) =>
        rows.map((row) => ({ workflowId: row.workflowId })),
      )
    )[0]!.workflowId
    await taskFixture(h.db, {
      id: childId,
      name: 'starved child',
      workflowId,
      workflowSnapshot: JSON.stringify(h.definition),
      repoPath: h.worktreePath,
      worktreePath: h.worktreePath,
      baseBranch: 'main',
      branch: `agent-workflow/${childId}`,
      status: 'awaiting_human',
      inputs: '{}',
      startedAt: Date.now(),
      parentTaskId: h.taskId,
      invocationDepth: 1,
    })
    let cancelCasAttempts = 0
    const beforeStatusCas = starveTaskCancelCas(h.db, childId, () => {
      cancelCasAttempts += 1
    })

    await expect(cancelViaEngine(h.db, h.taskId, { beforeStatusCas })).rejects.toMatchObject({
      code: 'cancel-transition-starved',
    })

    expect(cancelCasAttempts).toBeGreaterThanOrEqual(8)
    expect((await readTaskFixtures(h.db, { id: h.taskId }))[0]?.status).toBe('canceled')
    expect((await readTaskFixtures(h.db, { id: childId }))[0]?.status).not.toBe('canceled')
  })

  test.each(['failed', 'interrupted'] as const)(
    'RFC-202 keeps an awaiting review writable while its task is revivable (%s)',
    async (taskStatus) => {
      const h = (current = await seedNativeHarness())
      const { reviewComments, nodeRuns } = tablesOf(h.db)
      await patchTaskFixture(h.db, { id: h.taskId }, { status: taskStatus })

      await updateReviewCommentText(
        h.db,
        taskExecutionParticipants,
        h.reviewRunId,
        h.commentId,
        `${taskStatus}-draft`,
        OWNER_AUTHZ,
      )

      expect(
        await databaseContentText(
          h.db,
          (await h.db.select().from(reviewComments).where(eq(reviewComments.id, h.commentId)))[0]!,
        ),
      ).toBe(`${taskStatus}-draft`)
      expect(
        (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, h.reviewRunId))
        )[0]?.status,
      ).toBe('awaiting_review')
    },
  )
})
