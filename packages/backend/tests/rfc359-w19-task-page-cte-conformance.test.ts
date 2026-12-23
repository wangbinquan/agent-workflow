// RFC-359 AC11: the filtered-root SQL keeps one statement snapshot while
// matches/roots stop materializing and the recursive seed becomes page-local.
// This small default-provider suite exercises real DB rows and the production
// page factory. It does not measure latency or change the HTTP acceptance budget.
import { readStoredTaskRows } from './helpers/model/storedRows'
import {
  type TaskFixtureSpec,
  patchTaskFixture,
  taskFixture,
  workflowFixture,
  readTaskFixtures,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { rawRows } from '@/platform/persistence/queryHelpers'
import { expect, test } from 'bun:test'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/ownerIdentityQueries'
import { createDatabaseTaskListPage } from '@/modules/task-execution/infrastructure/taskListPage/database'
import type { TaskListViewer } from '@/modules/task-execution/infrastructure/taskListPage/authorization'
import type { TaskOperationsRawQuery } from '@/modules/task-execution/infrastructure/taskListPage/filters'
import { parseTaskOperationsQuery } from '@/modules/task-execution/infrastructure/taskListPage/filters'
import {
  fastFilteredRootQuery,
  rootQuery,
} from '@/modules/task-execution/infrastructure/taskListPage/query'
import { describeEachProvider } from './helpers/eachProvider'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { taskMembershipSubquery } from './helpers/taskMembershipFacts'

const VIEWER: TaskListViewer = { userId: 'fixture-owner', canReadAllTasks: true }
const OPTIONS = { catalogVisibility: 'public' } as const
// The SQLite lane compiles about 1,600 statements averaging 8.7 KB (2.3 KB before RFC-395 II-b's
// normalized task tables): 18–21 s on CI, once 49.8 s (run 40449909314); allow 120 s.
const MATRIX_TIMEOUT_MS = 120_000
const STATUSES = [
  'done',
  'running',
  'failed',
  'awaiting_review',
  'pending',
  'canceled',
  'interrupted',
  'awaiting_human',
] as const

type TaskInsert = TaskFixtureSpec

function fixtureTasks(): TaskInsert[] {
  const rows: TaskInsert[] = []
  const lineagePaths = new Map<
    string,
    readonly {
      stableNodeKey: string
      frozenOccurrenceKey: string
      workflowRevision: number | null
    }[]
  >()
  function add(
    id: string,
    root: string,
    parent: string | null,
    startedAt: number,
    extra: Partial<TaskInsert> = {},
  ): void {
    const index = rows.length
    // Match the original SQLite 0210 trigger, including JSON property order.
    const lineagePath = [
      ...(parent === null ? [] : (lineagePaths.get(parent) ?? [])),
      {
        stableNodeKey: parent === null ? 'task-root' : 'child-task',
        frozenOccurrenceKey: id,
        workflowRevision: extra.workflowVersion ?? null,
      },
    ]
    lineagePaths.set(id, lineagePath)
    rows.push({
      id,
      name: index % 3 === 0 ? `MiXeD ${id}` : `quiet ${id}`,
      workflowId: index % 2 ? 'wf01' : 'wf02',
      workflowSnapshot: '{}',
      inputs: '{}',
      repoPath: index % 5 === 0 ? '/fixture/percent%_repo' : `/fixture/${id}`,
      repoUrl: index % 4 === 0 ? 'https://example.invalid/mixed' : null,
      cachedRepoId: index % 2 ? `cache-${index}` : null,
      worktreePath: `/fixture/worktree/${id}`,
      baseBranch: 'main',
      branch: `task/${id}`,
      status: STATUSES[index % STATUSES.length]!,
      startedAt,
      runningMs: index * 7,
      runningSince: index % 2 ? startedAt : null,
      finishedAt: index % 2 ? null : startedAt + 17,
      errorSummary: index % 3 ? null : `error-${id}`,
      failedNodeId: index % 4 ? null : `node-${index}`,
      repos: Array.from({ length: (index % 4) + 1 }, (_, repoIndex) => ({
        repoIndex,
        mountPath: index % 4 === 0 ? '' : 'repo-' + repoIndex,
        repoPath:
          id === 'c04' && repoIndex === 0
            ? '/fixture/sidecar'
            : index % 5 === 0
              ? '/fixture/percent%_repo'
              : '/fixture/' + id,
        repoUrl: id === 'c04' && repoIndex === 0 ? 'https://example.invalid/NEEDLE' : null,
        worktreePath: '/fixture/worktree/' + id,
        baseBranch: 'main',
        branch: 'task/' + id,
      })),
      scheduledTaskId: index % 4 ? null : `schedule-${index}`,
      launchOrigin: index % 3 === 0 ? 'webhook' : index % 3 === 1 ? 'manual' : 'event',
      workgroupId: null,
      workgroupConfigJson: null,
      spaceKind: index % 2 ? 'remote' : 'local',
      parentTaskId: parent,
      invocationDepth: parent ? 1 : 0,
      sourceAgentName: null,
      sourceAgentId: null,
      ownerUserId: VIEWER.userId,
      rootTaskId: root,
      branchStartedAt: startedAt,
      catalogVisibility: 'public',
      executionLineageId: root,
      lineageSlotPathJson: JSON.stringify(lineagePath),
      ...extra,
    })
  }
  add('r01', 'r01', null, 100)
  add('r02', 'r02', null, 120, {
    status: 'done',
    workgroupId: 'wg02',
    workgroupConfigJson: '{ "workgroupName" : "Mixed Group", "n":1 }',
  })
  add('r03', 'r03', null, 120, { sourceAgentName: 'MiXeD Agent', sourceAgentId: 'agent03' })
  add('r04', 'r04', null, 140, { workgroupId: 'wg04', workgroupConfigJson: '{broken' })
  add('r05', 'r05', null, 140, {
    workgroupId: 'wg05',
    workgroupConfigJson: '{"workgroupName":null}',
  })
  add('r06', 'r06', null, 160, { workgroupId: 'wg06', workgroupConfigJson: '{"workgroupName":17}' })
  add('r07', 'r07', null, 180, {
    launchOrigin: 'scheduled',
    workgroupId: 'wg07',
    workgroupConfigJson: '{"workgroupName":""}',
  })
  add('c01', 'r01', 'r01', 300, { status: 'done' })
  add('c02', 'r01', 'r01', 290, { status: 'awaiting_review' })
  add('g01', 'r01', 'c01', 500, { status: 'running', name: 'NEEDLE leaf', invocationDepth: 2 })
  add('c03', 'r02', 'r02', 500, {
    workgroupId: 'wg02',
    workgroupConfigJson: '{"workgroupName":"Mixed Group"}',
  })
  add('c04', 'r02', 'r02', 490, { status: 'done' })
  add('c05', 'r03', 'r03', 480, { status: 'done' })
  add('g02', 'r03', 'c05', 510, { status: 'running', name: 'needle leaf', invocationDepth: 2 })
  add('c06', 'r04', 'r04', 460, { sourceAgentName: 'Worker', sourceAgentId: 'agent04' })
  add('c07', 'r05', 'r05', 460, {
    workgroupId: 'wg05',
    workgroupConfigJson: '{"workgroupName":["ignored"]}',
  })
  add('c08', 'r06', 'r06', 460, {
    launchOrigin: 'api',
    name: 'raw percent%_ name',
    status: 'pending',
  })
  add('c09', 'r07', 'r07', 450, { name: 'cycle leaf', status: 'running' })
  return rows.map((row) => ({
    ...row,
    // Match SQLite 0196's parent-origin inheritance across the seeded tree.
    launchOrigin: rows.find((root) => root.id === row.rootTaskId)?.launchOrigin ?? row.launchOrigin,
    branchStartedAt: Math.max(
      ...rows
        .filter((child) => child.rootTaskId === row.rootTaskId)
        .map((child) => child.startedAt),
    ),
  }))
}

async function seed(db: PersistenceDb): Promise<void> {
  const { users, lifecycleAlerts } = tablesOf(db)
  await insertOne(db, users, {
    id: VIEWER.userId,
    username: VIEWER.userId,
    displayName: 'Fixture owner',
    role: 'admin',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  })
  await workflowFixture(db, [
    { id: 'wf01', name: 'Mixed Workflow', definition: '{}', createdAt: 1, updatedAt: 1 },
    { id: 'wf02', name: 'Quiet Flow', definition: '{}', createdAt: 1, updatedAt: 1 },
  ])
  for (const row of fixtureTasks()) await taskFixture(db, row)
  const alerts: ReadonlyArray<readonly [string, string, number | null]> = [
    ['a01', 'r01', null],
    ['a02', 'r01', null],
    ['a03', 'c01', null],
    ['a04', 'c03', 123],
    ['a05', 'r04', null],
    ['a06', 'g02', null],
  ]
  for (const [id, taskId, resolvedAt] of alerts) {
    await insertOne(db, lifecycleAlerts, {
      id,
      taskId,
      rule: `fixture-${id}`,
      severity: 'warn',
      detail: '{}',
      detectedAt: 1,
      resolvedAt,
    })
  }
}

// Complete native task roots, derived from the fixture facts and the target defaults.
// Companion projections remain covered by the full-row query/page equality below.
function expectedStoredRows(repeatedParent = false) {
  return fixtureTasks()
    .map((row) => ({
      id: row.id,
      name: row.name!,
      status: row.status,
      startedAt: row.startedAt,
      runningMs: row.runningMs ?? 0,
      runningSince: row.runningSince ?? null,
      finishedAt: row.finishedAt ?? null,
      errorSummary: row.errorSummary ?? null,
      errorMessage: row.errorMessage ?? null,
      failedNodeId: row.failedNodeId ?? null,
      autoRecoveryAttempts: row.autoRecoveryAttempts ?? 0,
      autoRecoverySuspended: row.autoRecoverySuspended ?? false,
      autoRecoveryWindowStartedAt: row.autoRecoveryWindowStartedAt ?? null,
      expiresAt: row.expiresAt ?? null,
      deletedAt: row.deletedAt ?? null,
      ownerUserId: row.ownerUserId ?? null,
      catalogVisibility: row.catalogVisibility ?? 'public',
      lifecycleEventRevision: row.lifecycleEventRevision ?? 1,
      workspacePruningAt: row.workspacePruningAt ?? null,
      workspacePruneCause: row.workspacePruneCause ?? null,
      workspacePrunedAt: row.workspacePrunedAt ?? null,
      sourceTerminationFence: row.sourceTerminationFence ?? null,
      sourceTerminationEffectRev: row.sourceTerminationEffectRev ?? null,
      parentTaskId: repeatedParent && row.id === 'c09' ? row.id : (row.parentTaskId ?? null),
      rootTaskId: row.rootTaskId ?? null,
      invocationDepth: row.invocationDepth ?? 0,
      branchStartedAt: row.branchStartedAt ?? row.startedAt,
      executionPurpose: 'production' as const,
      relaunchSourceTaskId: null,
      workspaceRootRef: row.worktreePath === '' ? null : row.worktreePath,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

function scenarios(): TaskOperationsRawQuery[] {
  const rows: TaskOperationsRawQuery[] = []
  for (const view of ['all', 'active', 'attention', 'finished']) {
    for (const subject of ['all', 'workflow', 'workgroup', 'agent']) {
      for (const limit of ['1', '3']) rows.push({ view, subject, limit, scope: 'all' })
    }
  }
  for (const q of ['mixed', 'NEEDLE', 'percent%_', 'sidecar', 'no match']) {
    for (const view of ['all', 'attention']) rows.push({ view, q, limit: '3', scope: 'all' })
  }
  for (const statuses of [
    'running',
    'done,failed',
    'awaiting_review,awaiting_human',
    'canceled,interrupted',
  ]) {
    for (const subject of ['all', 'workflow'])
      rows.push({ statuses, subject, limit: '1', scope: 'all' })
  }
  for (const origin of ['all', 'manual', 'scheduled', 'event', 'webhook', 'api']) {
    for (const view of ['all', 'attention']) rows.push({ origin, view, limit: '3', scope: 'all' })
  }
  rows.push({ subject: 'workflow', scope: 'all', limit: '50' })
  return rows
}

async function storedJson(db: PersistenceDb): Promise<string> {
  return JSON.stringify(
    await readTaskFixtures(db, undefined, { orderBy: [{ field: 'id', direction: 'asc' }] }).then(
      (rows) =>
        rows.map((row) => ({
          id: row.id,
          workflowSnapshot: row.workflowSnapshot,
          inputs: row.inputs,
          workgroupConfigJson: row.workgroupConfigJson,
        })),
    ),
  )
}

describeEachProvider('RFC-359 W19 — filtered task page CTE range', (harness) => {
  test(
    '63 product filters keep full rows, pages, cursors and counts equal to the exhaustive query',
    async () => {
      await seed(harness.db)
      expect(await readStoredTaskRows(harness.db)).toEqual(expectedStoredRows())
      const rawJsonBefore = await storedJson(harness.db)
      const page = createDatabaseTaskListPage(
        harness.db,
        composeOwnerIdentityQueries(harness.db),
        workflowNameExpression,
        taskMembershipSubquery,
      )
      const matrix = scenarios()
      expect(matrix).toHaveLength(63)
      // On bun:sqlite, Drizzle's session calls `client.prepare(sql)` (uncached) on every execution;
      // routing `prepare` through `client.query` reuses Bun's statement cache across the 1,600
      // repeated matrix queries without altering SQL text, bindings, or returned rows.
      const sqliteClient = (
        harness.db as unknown as {
          $client?: {
            prepare?: (sql: string) => unknown
            query?: (sql: string) => unknown
          }
        }
      ).$client
      const originalPrepare =
        sqliteClient &&
        typeof sqliteClient.prepare === 'function' &&
        typeof sqliteClient.query === 'function'
          ? sqliteClient.prepare
          : null
      if (sqliteClient && originalPrepare) {
        sqliteClient.prepare = sqliteClient.query!.bind(sqliteClient)
      }
      let nonEmptyScenarios = 0
      try {
        for (const raw of matrix) {
          let cursor: string | undefined
          const seen: string[] = []
          let pages = 0
          for (;;) {
            const request = { ...raw, ...(cursor === undefined ? {} : { cursor }) }
            const parsed = parseTaskOperationsQuery(VIEWER, request, OPTIONS)
            const expectedRows = await rawRows(
              harness.db,
              rootQuery(
                harness.db,
                workflowNameExpression,
                taskMembershipSubquery,
                VIEWER,
                parsed,
                OPTIONS.catalogVisibility,
              ),
            )
            const actualRows = await rawRows(
              harness.db,
              fastFilteredRootQuery(
                harness.db,
                workflowNameExpression,
                taskMembershipSubquery,
                VIEWER,
                parsed,
                OPTIONS.catalogVisibility,
              ),
            )
            expect(actualRows, JSON.stringify(request)).toEqual(expectedRows)
            expect(JSON.stringify(actualRows)).toBe(JSON.stringify(expectedRows))
            const expected = await page.list(VIEWER, request, {
              ...OPTIONS,
              pipeline: 'exhaustive',
            })
            const actual = await page.list(VIEWER, request, OPTIONS)
            expect(actual, JSON.stringify(request)).toEqual(expected)
            expect(JSON.stringify(actual)).toBe(JSON.stringify(expected))
            seen.push(...actual.items.map((item) => item.id))
            expect(new Set(seen).size).toBe(seen.length)
            pages += 1
            expect(pages).toBeLessThanOrEqual(18)
            if (actual.nextCursor === null) break
            const parsedNext = parseTaskOperationsQuery(
              VIEWER,
              { ...raw, cursor: actual.nextCursor },
              OPTIONS,
            )
            expect(typeof parsedNext.cursor?.branchStartedAt).toBe('number')
            expect(parsedNext.cursor?.taskId).toBe(actual.items.at(-1)?.id)
            cursor = actual.nextCursor
          }
          if (seen.length > 0) nonEmptyScenarios += 1
        }
      } finally {
        if (sqliteClient && originalPrepare) {
          sqliteClient.prepare = originalPrepare
        }
      }
      expect(nonEmptyScenarios).toBeGreaterThan(40)
      expect(await storedJson(harness.db)).toBe(rawJsonBefore)

      const all = await page.list(VIEWER, { limit: '50' }, OPTIONS)
      expect(all.kind).toBe('root')
      if (all.kind !== 'root') throw new Error('root fixture returned a child page')
      expect(all.facets).toEqual({ all: 18, active: 8, attention: 8, finished: 10 })
      expect(all.items.map((item) => item.id)).toEqual([
        'r03',
        'r02',
        'r01',
        'r06',
        'r05',
        'r04',
        'r07',
      ])
      expect(all.items.find((item) => item.id === 'r01')?.openAlertCount).toBe(2)
      expect(all.items.find((item) => item.id === 'r02')?.workgroupName).toBe('Mixed Group')
      for (const id of ['r04', 'r05', 'r06', 'r07']) {
        expect(all.items.find((item) => item.id === id)?.workgroupName).toBeNull()
      }
      const needle = await page.list(VIEWER, { q: 'needle', limit: '50' }, OPTIONS)
      expect(needle.items.map((item) => item.id)).toEqual(['r03', 'r01', 'r02'])
      expect(needle.items.map((item) => item.listContext)).toEqual([
        {
          matchKind: 'context',
          parentAvailability: 'none',
          branchStartedAt: 510,
          qualifyingChildCount: 1,
          matchingDescendantCount: 1,
        },
        {
          matchKind: 'context',
          parentAvailability: 'none',
          branchStartedAt: 500,
          qualifyingChildCount: 1,
          matchingDescendantCount: 1,
        },
        {
          matchKind: 'context',
          parentAvailability: 'none',
          branchStartedAt: 490,
          qualifyingChildCount: 1,
          matchingDescendantCount: 1,
        },
      ])
    },
    MATRIX_TIMEOUT_MS,
  )

  test('the actual page statement seeds qualified from page family and removes the two full spools', async () => {
    await seed(harness.db)
    const page = createDatabaseTaskListPage(
      harness.db,
      composeOwnerIdentityQueries(harness.db),
      workflowNameExpression,
      taskMembershipSubquery,
    )
    const recording = harness.recordStatements()
    try {
      const actual = await page.list(VIEWER, { subject: 'workflow', limit: '3' }, OPTIONS)
      expect(actual.items).toHaveLength(3)
    } finally {
      recording.stop()
    }
    const statements = recording.statements.filter((statement) =>
      statement.sql.includes('non_view_matches AS'),
    )
    expect(statements).toHaveLength(1)
    const statement = statements[0]!
    expect(statement.rows).toBe(4)
    expect(statement.sql).toContain('matches AS NOT MATERIALIZED')
    expect(statement.sql).toContain('roots AS NOT MATERIALIZED')
    expect(statement.sql).toContain('SELECT f.id FROM fam f WHERE f.is_match = 1')
    expect(statement.sql).not.toContain('SELECT m.id FROM matches m JOIN page_roots')
    const plan = await harness.explain(statement)
    expect(plan.length).toBeGreaterThan(0)
    expect(plan).not.toMatch(/\bMATERIALIZE matches\b|\bCTE matches\b/)
    expect(plan).not.toMatch(/\bMATERIALIZE roots\b|\bCTE roots\b/)
    expect(plan).toContain('qualified')
  })

  test('the retained recursive UNION terminates a repeated parent and counts each matched row once', async () => {
    await seed(harness.db)
    await patchTaskFixture(harness.db, { id: 'c09' }, { parentTaskId: 'c09' })
    expect(await readStoredTaskRows(harness.db)).toEqual(expectedStoredRows(true))
    const page = createDatabaseTaskListPage(
      harness.db,
      composeOwnerIdentityQueries(harness.db),
      workflowNameExpression,
      taskMembershipSubquery,
    )
    const actual = await page.list(VIEWER, { statuses: 'running', limit: '50' }, OPTIONS)
    expect(actual.items.map((item) => item.id)).toEqual(['r03', 'r01', 'r07'])
    expect(actual.items.find((item) => item.id === 'r07')?.listContext).toEqual({
      matchKind: 'context',
      parentAvailability: 'none',
      branchStartedAt: 450,
      qualifyingChildCount: 0,
      matchingDescendantCount: 1,
    })
  })
})
