import { tablesOf } from '@/platform/persistence/sessionTables'
// Public task catalogs use TaskEngine's generic visibility boundary. Internal
// executions remain durable and directly addressable without entering public
// pagination, hierarchy or facets.

import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/providerOperations'

import { insertOne } from '@/platform/persistence/singleInsert'
import type { TaskCatalogVisibility } from '@agent-workflow/shared'
import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  taskListItemsProjection,
  taskListSummariesProjection,
} from '../src/modules/task-execution/infrastructure/taskRouteOperations'
import { taskFixture, workflowFixture } from './helpers/model'

import { buildActor } from './helpers/auth/actor'
import { composeTaskExecutionCatalogSources } from '../src/modules/task-execution/composition/taskCatalogSources'
import { describeEachProvider } from './helpers/eachProvider'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { taskMembershipSubquery } from './helpers/taskMembershipFacts'

function task(
  id: string,
  startedAt: number,
  options: {
    catalogVisibility?: TaskCatalogVisibility
    parentTaskId?: string
    rootTaskId?: string
  } = {},
) {
  return {
    id,
    name: id,
    workflowId: 'wf-rfc310-catalog',
    workflowSnapshot: '{}',
    repoPath: `/tmp/${id}`,
    worktreePath: `/tmp/wt-${id}`,
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: 'done' as const,
    inputs: '{}',
    startedAt,
    finishedAt: startedAt + 1,
    runningMs: 1,
    ownerUserId: 'catalog-owner',
    launchOrigin: 'manual' as const,
    catalogVisibility: options.catalogVisibility ?? 'public',
    parentTaskId: options.parentTaskId ?? null,
    invocationDepth: options.parentTaskId === undefined ? 0 : 1,
    branchStartedAt: startedAt,
    rootTaskId: options.rootTaskId ?? id,
    // Match the original SQLite root/child frames, including null workflow revisions.
    executionLineageId: options.rootTaskId ?? id,
    lineageSlotPathJson: JSON.stringify([
      {
        stableNodeKey: 'task-root',
        frozenOccurrenceKey: options.rootTaskId ?? id,
        workflowRevision: null,
      },
      ...(options.parentTaskId === undefined
        ? []
        : [
            {
              stableNodeKey: 'child-task',
              frozenOccurrenceKey: id,
              workflowRevision: null,
            },
          ]),
    ]),
  }
}

describeEachProvider('task catalog internal execution boundary', (harness) => {
  test('public workflow pages, cursors and facets exclude generic internal trees', async () => {
    const db = harness.db
    const now = 1_788_278_400_000
    const { users } = tablesOf(db)
    const { tasks } = tablesOf(db)
    await insertOne(db, users, {
      id: 'catalog-owner',
      username: 'catalog-owner',
      displayName: 'Catalog Owner',
      role: 'admin',
      createdAt: now,
      updatedAt: now,
    })
    await workflowFixture(db, {
      id: 'wf-rfc310-catalog',
      name: 'Public workflow',
      definition: JSON.stringify({ nodes: [], edges: [], inputs: [] }),
    })
    await taskFixture(db, [
      task('public-new', 500),
      task('internal-attempt-1', 400, { catalogVisibility: 'internal' }),
      task('internal-attempt-2', 300, { catalogVisibility: 'internal' }),
      task('internal-host', 200, { catalogVisibility: 'internal' }),
      task('internal-host-child', 250, {
        catalogVisibility: 'internal',
        parentTaskId: 'internal-host',
        rootTaskId: 'internal-host',
      }),
      task('internal-under-public', 450, {
        catalogVisibility: 'internal',
        parentTaskId: 'public-new',
        rootTaskId: 'public-new',
      }),
      task('public-old', 100),
    ])

    const requestActor = buildActor({
      user: {
        id: 'catalog-owner',
        username: 'catalog-owner',
        displayName: 'Catalog Owner',
        role: 'admin',
        status: 'active',
      },
      source: 'session',
    })
    const workflowSource = composeTaskExecutionCatalogSources(
      db,
      composeOwnerIdentityQueries(db),
      workflowNameExpression,
      taskMembershipSubquery,
    ).find((source) => source.sourceId === 'workflow')
    if (workflowSource === undefined) throw new Error('workflow source is missing')

    const first = await workflowSource.list({ viewer: requestActor, limit: '1' })
    expect(first.items.map((item) => item.id)).toEqual(['public-new'])
    expect(first.facets).toEqual({ all: 2, active: 0, attention: 0, finished: 2 })
    expect(first.nextCursor).not.toBeNull()

    const second = await workflowSource.list({
      viewer: requestActor,
      limit: '1',
      cursor: first.nextCursor ?? undefined,
    })
    expect(second.items.map((item) => item.id)).toEqual(['public-old'])
    expect(second.nextCursor).toBeNull()

    const [legacyRows, legacyItems] = await Promise.all([
      taskListSummariesProjection(db, workflowNameExpression, taskMembershipSubquery, {
        catalogVisibility: 'public',
      }),
      taskListItemsProjection(
        {
          db,
          workflowName: workflowNameExpression,
          memberTaskIds: taskMembershipSubquery,
          owners: composeOwnerIdentityQueries(db),
        },
        { catalogVisibility: 'public' },
      ),
    ])
    expect(legacyRows.map((item) => item.id)).toEqual(['public-new', 'public-old'])
    expect(legacyItems.map((item) => [item.id, item.childCount])).toEqual([
      ['public-new', 0],
      ['public-old', 0],
    ])

    const durableInternalRows = await db
      .select({ id: tasks.id })
      .from(tasks)
      .then((rows) =>
        rows
          .map((row) => row.id)
          .filter((id) => id.startsWith('internal-'))
          .sort(),
      )
    expect(durableInternalRows).toEqual([
      'internal-attempt-1',
      'internal-attempt-2',
      'internal-host',
      'internal-host-child',
      'internal-under-public',
    ])
  })
})

describe('task catalog internal execution boundary', () => {
  test('public task components contain no digital-employee source branch', () => {
    // RFC-357：这份查询平移进 `taskListPage/`，判据跟着覆盖整个目录——按单个文件名
    // 钉死会在下一次拆分时静默漏掉新文件。
    const pageDir = resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'task-execution',
      'infrastructure',
      'taskListPage',
    )
    const commonService = readdirSync(pageDir)
      .filter((entry) => entry.endsWith('.ts'))
      .map((entry) => readFileSync(resolve(pageDir, entry), 'utf8'))
      .join('\n')
    const catalogAdapter = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'application',
        'adapters',
        'task-catalog-adapter.ts',
      ),
      'utf8',
    )
    const legacyRoute = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'inbound',
        'http',
        'taskRoutes.ts',
      ),
      'utf8',
    )

    for (const source of [commonService, catalogAdapter]) {
      expect(source).not.toContain('digitalEmployee')
      expect(source).not.toContain('digital_employee')
    }
    expect(legacyRoute).not.toMatch(/catalogVisibility\s*===?\s*['"]digital_employee['"]/)
    expect(legacyRoute).not.toMatch(/digitalEmployee[\s\S]{0,120}catalogVisibility/)
    expect(commonService).toContain('catalogVisibility')
    expect(catalogAdapter).toContain("(['agent', 'workflow', 'workgroup'] as const)")
    expect(legacyRoute).toContain("catalogVisibility: 'public'")
  })
})
