import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { tablesOf } from '@/platform/persistence/sessionTables'
// LOCKS: RFC-057 — shared test harness for repair option suites.
// Not a *.test.ts file so bun:test doesn't try to run it.
//
// RFC-359 AC-1（第 8 刀）：本 harness 曾经自己 `createInMemoryDb` 一个 SQLite 内存库，
// 于是它托着的 12 个行为套件**只在一个引擎、一份实现上跑过**。现在库由
// `describeEachProvider` 的 lane 交进来（`buildHarness(harness.db, …)`），修复入口统一取
// `tests/helpers/repairEngine.ts` 的唯一装配点——同一批断言因此同时落在两个真引擎上。

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { insertLegacySelfClarify } from './clarify-fixtures'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { abortAllActiveTasks } from './helpers/taskDriverRegistry'
import { createRepairEngine, type RepairEngine } from './helpers/repairEngine'

export const MIGRATIONS = resolve(import.meta.dir, '..', 'db', 'migrations')

export interface RepairHarness {
  db: PersistenceDb
  taskId: string
  workflowId: string
  tmpDir: string
  cleanup: () => void
  /**
   * 修复引擎的唯一装配点（`tests/helpers/repairEngine.ts`）。复活类修复走桩 `resume`，
   * 不真起子进程——行为套件断言的是库里的状态转移与审计行，不是 spawn。
   */
  engine: RepairEngine
}

export async function buildHarness(
  db: PersistenceDb,
  opts: {
    taskStatus:
      | 'pending'
      | 'running'
      | 'awaiting_review'
      | 'awaiting_human'
      | 'done'
      | 'failed'
      | 'canceled'
      | 'interrupted'
    workflow?: WorkflowDefinition
  },
): Promise<RepairHarness> {
  const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc057-repair-'))
  mkdirSync(tmp, { recursive: true })
  const def: WorkflowDefinition =
    opts.workflow ??
    ({
      $schema_version: 4,
      inputs: [],
      nodes: [
        {
          id: 'rev_1',
          kind: 'review',
          inputSource: { nodeId: 'doc', portName: 'docpath' },
        } as unknown as WorkflowNode,
      ],
      edges: [],
    } as WorkflowDefinition)
  const workflowId = ulid()
  await workflowFixture(db, { id: workflowId, name: 'w', definition: JSON.stringify(def) })
  const taskId = ulid()
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: tmp,
    worktreePath: tmp,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: opts.taskStatus,
    inputs: '{}',
    startedAt: Date.now(),
  })
  return {
    db,
    taskId,
    workflowId,
    tmpDir: tmp,
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
    engine: createRepairEngine(db, { appHome: tmp }),
  }
}

export async function insertNodeRun(
  db: PersistenceDb,
  taskId: string,
  opts: {
    nodeId: string
    status:
      | 'pending'
      | 'running'
      | 'awaiting_review'
      | 'awaiting_human'
      | 'done'
      | 'failed'
      | 'canceled'
      | 'interrupted'
      | 'skipped'
      | 'exhausted'
    retryIndex?: number
    iteration?: number
    reviewIteration?: number
    clarifyIteration?: number
    /** The run of the wrapper around the node; none when it is left out. */
    containerRunId?: string
    shardKey?: string | null
    startedAt?: number
    finishedAt?: number | null
    errorMessage?: string | null
    // RFC-074 PR-C: explicit id lets multi-generation tests pin id-order
    // deterministically (freshness/generation selection is pure ULID id-order;
    // two plain ulid() calls in the same ms could otherwise invert and flake).
    id?: string
  },
): Promise<string> {
  const id = opts.id ?? ulid()
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId: opts.nodeId,
    iteration: opts.iteration ?? 0,
    retryIndex: opts.retryIndex ?? 0,
    reviewIteration: opts.reviewIteration ?? 0,
    containerRunId: opts.containerRunId ?? null,
    shardKey: opts.shardKey ?? null,
    status: opts.status,
    startedAt: opts.startedAt ?? Date.now() - 1000,
    finishedAt: opts.finishedAt ?? null,
    errorMessage: opts.errorMessage ?? null,
  })
  return id
}

export async function insertDocVersion(
  db: PersistenceDb,
  taskId: string,
  opts: {
    reviewNodeRunId: string
    reviewNodeId: string
    decision: 'pending' | 'approved' | 'rejected' | 'iterated'
    versionIndex?: number
    reviewIteration?: number
    sourceFilePath?: string | null
  },
): Promise<string> {
  const id = ulid()
  const { docVersions } = tablesOf(db)
  await insertOne(db, docVersions, {
    id,
    taskId,
    reviewNodeId: opts.reviewNodeId,
    reviewNodeRunId: opts.reviewNodeRunId,
    sourceNodeId: 'src',
    sourcePortName: 'docpath',
    versionIndex: opts.versionIndex ?? 1,
    reviewIteration: opts.reviewIteration ?? 0,
    ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', 'dv/v1.md')),
    decision: opts.decision,
    decidedAt: opts.decision === 'pending' ? null : Date.now(),
    sourceFilePath: opts.sourceFilePath ?? null,
  })
  return id
}

export async function insertClarifySession(
  db: PersistenceDb,
  taskId: string,
  opts: {
    clarifyNodeRunId: string
    clarifyNodeId: string
    status: 'awaiting_human' | 'answered' | 'canceled'
  },
): Promise<string> {
  const id = ulid()
  await insertLegacySelfClarify(db, {
    id,
    taskId,
    sourceAgentNodeId: 'src',
    sourceAgentNodeRunId: 'src-run',
    clarifyNodeId: opts.clarifyNodeId,
    clarifyNodeRunId: opts.clarifyNodeRunId,
    iterationIndex: 0,
    questionsJson: '[]',
    status: opts.status,
    answersJson: opts.status === 'awaiting_human' ? null : '[]',
    answeredAt: opts.status === 'awaiting_human' ? null : Date.now(),
  })
  return id
}

export async function insertAlert(
  db: PersistenceDb,
  taskId: string,
  opts: {
    rule: string
    detail: Record<string, unknown>
    severity?: 'warning' | 'error'
  },
): Promise<string> {
  const id = ulid()
  const { lifecycleAlerts } = tablesOf(db)
  await insertOne(db, lifecycleAlerts, {
    id,
    taskId,
    rule: opts.rule,
    severity: opts.severity ?? 'warning',
    detail: JSON.stringify(opts.detail),
    detectedAt: Date.now(),
    resolvedAt: null,
  })
  return id
}

export async function readAuditRows(
  db: PersistenceDb,
  taskId: string,
): Promise<
  Array<{
    id: string
    optionId: string
    outcome: string
    beforeSnapshot: Record<string, unknown>
    afterSnapshot: Record<string, unknown>
  }>
> {
  const { lifecycleRepairAudit } = tablesOf(db)
  const rows = await db
    .select()
    .from(lifecycleRepairAudit)
    .where(eq(lifecycleRepairAudit.taskId, taskId))
  return rows.map((r) => ({
    id: r.id,
    optionId: r.optionId,
    outcome: r.outcome,
    beforeSnapshot: JSON.parse(r.beforeSnapshotJson) as Record<string, unknown>,
    afterSnapshot: JSON.parse(r.afterSnapshotJson) as Record<string, unknown>,
  }))
}

export async function readAlert(
  db: PersistenceDb,
  alertId: string,
): Promise<{ resolvedAt: number | null; severity: string } | null> {
  const { lifecycleAlerts } = tablesOf(db)
  const rows = await db
    .select()
    .from(lifecycleAlerts)
    .where(eq(lifecycleAlerts.id, alertId))
    .limit(1)
  if (rows.length === 0) return null
  return { resolvedAt: rows[0]!.resolvedAt, severity: rows[0]!.severity }
}

export async function readNodeRunStatus(
  db: PersistenceDb,
  nodeRunId: string,
): Promise<string | null> {
  const { nodeRuns } = tablesOf(db)
  const rows = await db
    .select({ status: nodeRuns.status })
    .from(nodeRuns)
    .where(eq(nodeRuns.id, nodeRunId))
    .limit(1)
  return rows[0]?.status ?? null
}

export async function readTaskStatus(db: PersistenceDb, taskId: string): Promise<string | null> {
  const { tasks } = tablesOf(db)
  const rows = await db
    .select({ status: tasks.status })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1)
  return rows[0]?.status ?? null
}

export async function settleResumes(): Promise<void> {
  const aborted = abortAllActiveTasks('test-lifecycle-repair-settle')
  // Only pay the settle when a resume was actually in flight. Most repair tests
  // (preflight-stale, preview-steps, …) never trigger a background runTask, so
  // there is nothing to settle and the sleep would be ~78×50ms of dead wait
  // across the suite. When a task WAS aborted, give the void runTask promise a
  // tick so its `.finally` removes itself from the activeTasks map — 50ms is
  // generous for an ENOENT-on-spawn fail (the only mode tests should hit).
  if (aborted.length > 0) await Bun.sleep(50)
}
