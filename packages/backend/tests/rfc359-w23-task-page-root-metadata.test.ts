// RFC-359: keep root ordering over the complete matching set, but compute
// root match metadata only for the selected families. The oracle restores the
// exact previous SQL text while retaining every real bound value and snapshot.
import { patchTaskFixture, taskFixture, workflowFixture, readTaskFixtures } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { rawRows } from '@/platform/persistence/queryHelpers'
import { expect, test } from 'bun:test'
import { sql, SQL, StringChunk } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/ownerIdentityQueries'
import { createDatabaseTaskListPage } from '@/modules/task-execution/infrastructure/taskListPage/database'
import type { TaskListViewer } from '@/modules/task-execution/infrastructure/taskListPage/authorization'
import type { TaskOperationsRawQuery } from '@/modules/task-execution/infrastructure/taskListPage/filters'
import { parseTaskOperationsQuery } from '@/modules/task-execution/infrastructure/taskListPage/filters'
import { fastFilteredRootQuery } from '@/modules/task-execution/infrastructure/taskListPage/query'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import {
  createPostgresqlDatabaseRuntime,
  type PostgresqlPool,
} from '@/platform/persistence/postgresqlRuntime'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { renumberSqlParameters, sqlParameterCount } from './helpers/rfc615TaskPrefixOracle'
import { taskMembershipSubquery } from './helpers/taskMembershipFacts'

const VIEWER: TaskListViewer = { userId: 'w21-owner', canReadAllTasks: true }
const OPTIONS = { catalogVisibility: 'public' } as const
const GLOBAL_ROOT_STATS = 'MAX(CASE WHEN m.id = m.rid THEN 1 ELSE 0 END) AS is_self'
const ORIGINAL_SQL_REWRITES: readonly (readonly [string, string])[] = [
  // RFC-395 II-a A7: the workflow name is now the resource-catalog owner's correlated
  // expression, so neither the emitter nor the restored text joins `workflows w`.
  // The task projection is an interpolated target-table subquery; remove only
  // the metadata join, preserving its complete SQL and every bound value.
  ['      JOIN match_counts mc ON mc.rid = pr.rid\n', ''],
  [
    '        mc.matching_descendant_count\n      FROM page_roots pr',
    '        pr.matching_descendant_count\n      FROM page_roots pr',
  ],
  [
    "        CASE WHEN mc.is_self = 1 THEN 'self' ELSE 'context' END AS match_kind,",
    "        CASE WHEN pr.is_self = 1 THEN 'self' ELSE 'context' END AS match_kind,",
  ],
  [
    '    match_counts AS (\n      SELECT f.rid,\n        MAX(CASE WHEN f.id = f.rid AND f.is_match = 1 THEN 1 ELSE 0 END) AS is_self,\n        SUM(CASE WHEN f.id <> f.rid AND f.is_match = 1 THEN 1 ELSE 0 END)\n          AS matching_descendant_count\n      FROM fam f\n      GROUP BY f.rid\n    ),\n    child_counts AS (',
    '    child_counts AS (',
  ],
  [
    '      SELECT t.id, t.root_task_id AS rid, t.parent_task_id,',
    '      SELECT t.id, t.parent_task_id,',
  ],
  [
    '      SELECT r.rid, r.bsa',
    '      SELECT r.rid, r.bsa, r.is_self, r.matching_descendant_count',
  ],
  [
    '        MAX(m.started_at) AS bsa',
    '        MAX(m.started_at) AS bsa,\n        MAX(CASE WHEN m.id = m.rid THEN 1 ELSE 0 END) AS is_self,\n        SUM(CASE WHEN m.id <> m.rid THEN 1 ELSE 0 END) AS matching_descendant_count',
  ],
]

const PREFIX_START = '    root_prefix_budget AS MATERIALIZED ('
const PREFIX_END = '    page_roots AS MATERIALIZED ('
const ORIGINAL_ROOTS = `    roots AS NOT MATERIALIZED (
      SELECT
        m.rid AS rid,
        MAX(m.started_at) AS bsa
      FROM matches m
      GROUP BY m.rid
    ),
`

// W25 adds only this bounded-root span, including a budget and a second cursor
// interpolation. Restore the complete W23 query before the original seven pairs.
function withoutBoundedPrefix(query: SQL): SQL {
  const chunks: SQL['queryChunks'] = []
  let dropping = false
  for (const chunk of query.queryChunks) {
    if (!(chunk instanceof StringChunk)) {
      if (!dropping) chunks.push(chunk)
      continue
    }
    for (let text of chunk.value) {
      if (!dropping) {
        const start = text.indexOf(PREFIX_START)
        if (start < 0) {
          chunks.push(new StringChunk(text))
          continue
        }
        chunks.push(new StringChunk(text.slice(0, start)))
        text = text.slice(start)
        dropping = true
      }
      const end = text.indexOf(PREFIX_END)
      if (end >= 0) {
        chunks.push(new StringChunk(ORIGINAL_ROOTS + text.slice(end)))
        dropping = false
      }
    }
  }
  if (dropping) throw new Error('unterminated bounded prefix SQL')
  return new SQL(chunks)
}

function originalRootBindings(
  text: string,
  values: readonly unknown[],
  parsed: ReturnType<typeof parseTaskOperationsQuery>,
): readonly unknown[] {
  const start = text.indexOf(PREFIX_START)
  if (start < 0) return values
  const end = text.indexOf(PREFIX_END, start)
  if (end < 0) throw new Error('missing original page boundary')
  const offset = sqlParameterCount(text.slice(0, start))
  const added = [
    parsed.limit + 1,
    // RFC-615's id/started_at projection has no synthetic host bindings.
    parsed.limit + 1,
    ...(parsed.cursor ? [parsed.cursor.branchStartedAt, parsed.cursor.taskId] : []),
  ]
  expect(sqlParameterCount(text.slice(start, end))).toBe(added.length)
  expect(values.slice(offset, offset + added.length)).toEqual(added)
  return [...values.slice(0, offset), ...values.slice(offset + added.length)]
}

function restoreGlobalRootStatsText(text: string): string {
  const start = text.indexOf(PREFIX_START)
  if (start >= 0) {
    const end = text.indexOf(PREFIX_END, start)
    if (end < 0) throw new Error('missing original page boundary')
    text = text.slice(0, start) + ORIGINAL_ROOTS + text.slice(end)
  }
  for (const [current, original] of ORIGINAL_SQL_REWRITES) {
    text = text.replaceAll(current, original)
  }
  return renumberSqlParameters(text)
}

// StringChunk holds only emitted SQL text. Other chunks, including every
// parameter object, remain the same objects supplied by the real emitter.
function globalRootStatsOracle(query: SQL): SQL {
  return new SQL(
    withoutBoundedPrefix(query).queryChunks.map((chunk) =>
      chunk instanceof StringChunk
        ? new StringChunk(chunk.value.map(restoreGlobalRootStatsText))
        : chunk,
    ),
  )
}

async function seed(db: PersistenceDb): Promise<void> {
  const { users, lifecycleAlerts } = tablesOf(db)
  await insertOne(db, users, {
    id: VIEWER.userId,
    username: VIEWER.userId,
    displayName: 'W21 fixture',
    role: 'admin',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  })
  await workflowFixture(db, {
    id: 'w21-workflow',
    name: 'MiXeD workflow',
    definition: '{ "fixture": true }',
    createdAt: 1,
    updatedAt: 1,
  })
  const rows = [
    { id: 'root-a', root: 'root-a', parent: null, startedAt: 100, status: 'done', name: 'quiet' },
    {
      id: 'root-b',
      root: 'root-b',
      parent: null,
      startedAt: 200,
      status: 'failed',
      name: 'MiXeD root',
    },
    { id: 'root-c', root: 'root-c', parent: null, startedAt: 300, status: 'done', name: 'quiet' },
    {
      id: 'child-a',
      root: 'root-a',
      parent: 'root-a',
      startedAt: 300,
      status: 'running',
      name: 'MiXeD leaf',
    },
    {
      id: 'child-b',
      root: 'root-b',
      parent: 'root-b',
      startedAt: 300,
      status: 'awaiting_review',
      name: 'quiet',
    },
    {
      id: 'child-c',
      root: 'root-c',
      parent: 'root-c',
      startedAt: 250,
      status: 'pending',
      name: 'quiet',
    },
  ] as const
  for (const row of rows) {
    const lineage = [
      { stableNodeKey: 'task-root', frozenOccurrenceKey: row.root, workflowRevision: null },
      ...(row.parent === null
        ? []
        : [{ stableNodeKey: 'child-task', frozenOccurrenceKey: row.id, workflowRevision: null }]),
    ]
    await taskFixture(db, {
      id: row.id,
      name: row.name,
      workflowId: 'w21-workflow',
      workflowSnapshot: '{ "v" : 1 }',
      inputs: '{ "raw" : [1, null] }',
      repoPath: '/fixture/percent%_repo',
      repoUrl: null,
      worktreePath: `/fixture/${row.id}`,
      baseBranch: 'main',
      branch: `task/${row.id}`,
      status: row.status,
      startedAt: row.startedAt,
      finishedAt: row.status === 'done' ? row.startedAt + 10 : null,
      parentTaskId: row.parent,
      rootTaskId: row.root,
      branchStartedAt: 300,
      invocationDepth: row.parent === null ? 0 : 1,
      executionLineageId: row.root,
      lineageSlotPathJson: JSON.stringify(lineage),
      launchOrigin: 'manual',
      catalogVisibility: 'public',
      ownerUserId: VIEWER.userId,
    })
  }
  for (const [id, taskId, resolvedAt] of [
    ['open-a', 'root-a', null],
    ['open-a-again', 'root-a', null],
    ['resolved-c', 'root-c', 123],
  ] as const) {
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

async function compareSql(
  harness: ProviderHarness,
  db: PersistenceDb,
  raw: TaskOperationsRawQuery,
): Promise<readonly Record<string, unknown>[]> {
  const query = fastFilteredRootQuery(
    db,
    workflowNameExpression,
    taskMembershipSubquery,
    VIEWER,
    parseTaskOperationsQuery(VIEWER, raw, OPTIONS),
    OPTIONS.catalogVisibility,
  )
  const recording = harness.recordStatements()
  try {
    const expected = await rawRows<Record<string, unknown>>(db, globalRootStatsOracle(query))
    const actual = await rawRows<Record<string, unknown>>(db, query)
    expect(actual).toEqual(expected)
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected))
    expect(recording.statements).toHaveLength(2)
    const [before, candidate] = recording.statements
    if (before === undefined || candidate === undefined) throw new Error('missing query pair')
    // Keep the actual new vector observable, then remove exactly the explained
    // prefix bindings for the original unchanged binding assertions below.
    expect(candidate.values).toHaveLength(candidate.params)
    const values = originalRootBindings(
      candidate.sql,
      candidate.values,
      parseTaskOperationsQuery(VIEWER, raw, OPTIONS),
    )
    const after = { ...candidate, values, params: values.length }
    expect(before.sql).toContain(GLOBAL_ROOT_STATS)
    expect(restoreGlobalRootStatsText(after.sql)).toBe(before.sql)
    expect(before.params).toBeGreaterThan(0)
    expect(before.values).toHaveLength(before.params)
    expect(after.values).toHaveLength(after.params)
    expect(after.values).toEqual(before.values)
    expect(after.rows).toBe(before.rows)
    return actual
  } finally {
    recording.stop()
  }
}

describeEachProvider('RFC-359 W23 selected-family root metadata', (harness) => {
  test('the old SQL and actual emitter keep complete rows, facets and every page on a tied tree', async () => {
    await seed(harness.db)
    const storedBefore = await readTaskFixtures(harness.db, undefined, {
      orderBy: [{ field: 'id' }],
    })
    const page = createDatabaseTaskListPage(
      harness.db,
      composeOwnerIdentityQueries(harness.db),
      workflowNameExpression,
      taskMembershipSubquery,
    )
    const cases: readonly TaskOperationsRawQuery[] = [
      { subject: 'workflow', limit: '1' },
      { view: 'active', limit: '2' },
      { view: 'attention', limit: '1' },
      { view: 'finished', limit: '2' },
      { q: 'MiXeD', limit: '1' },
      { q: 'percent%_', limit: '2' },
      { q: 'absent', limit: '1' },
      { statuses: 'running,done', limit: '2' },
      { subject: 'workgroup', limit: '1' },
    ]
    for (const raw of cases) {
      let cursor: string | undefined
      const seen: string[] = []
      for (;;) {
        const request = { ...raw, ...(cursor === undefined ? {} : { cursor }) }
        await compareSql(harness, harness.db, request)
        const listed = await page.list(VIEWER, request, OPTIONS)
        seen.push(...listed.items.map((item) => item.id))
        expect(new Set(seen).size).toBe(seen.length)
        expect(seen.length).toBeLessThanOrEqual(3)
        if (listed.nextCursor === null) break
        cursor = listed.nextCursor
      }
    }
    const all = await page.list(VIEWER, { limit: '50' }, OPTIONS)
    expect(all.items.map((item) => item.id)).toEqual(['root-c', 'root-b', 'root-a'])
    expect(all.kind).toBe('root')
    if (all.kind !== 'root') throw new Error('unexpected child page')
    expect(all.facets).toEqual({ all: 6, active: 3, attention: 3, finished: 3 })
    expect(all.items.find((item) => item.id === 'root-a')?.openAlertCount).toBe(2)
    expect(all.items.map((item) => item.listContext.matchingDescendantCount)).toEqual([1, 1, 1])
    expect(
      await readTaskFixtures(harness.db, undefined, {
        orderBy: [{ field: 'id', direction: 'asc' }],
      }),
    ).toEqual(storedBefore)
  })

  test('both SQL forms read the transaction row and rollback leaves every stored byte unchanged', async () => {
    await seed(harness.db)
    const before = await readTaskFixtures(harness.db, undefined, { orderBy: [{ field: 'id' }] })
    const expected = await compareSql(harness, harness.db, { q: 'transaction only', limit: '3' })
    expect(expected).toHaveLength(1)
    expect(expected[0]?.id).toBeNull()
    const stop = new Error('rollback task-page fixture')
    await expect(
      harness.session.transaction(async (tx) => {
        await patchTaskFixture(tx, { id: 'child-a' }, { name: 'transaction only' })
        const changed = await compareSql(harness, tx, { q: 'transaction only', limit: '3' })
        expect(changed.map((row) => row.id)).toEqual(['root-a'])
        expect(changed[0]?.match_kind).toBe('context')
        expect(Number(changed[0]?.matching_descendant_count)).toBe(1)
        expect(Number(changed[0]?.facet_all)).toBe(1)
        throw stop
      }),
    ).rejects.toBe(stop)
    expect(
      await readTaskFixtures(harness.db, undefined, {
        orderBy: [{ field: 'id', direction: 'asc' }],
      }),
    ).toEqual(before)
    expect(await compareSql(harness, harness.db, { q: 'transaction only', limit: '3' })).toEqual(
      expected,
    )
  })
})

test('the actual PG client compiles the old/new page and EXPLAIN forms with identical bindings', async () => {
  const statements: { sql: string; parameters: readonly unknown[] }[] = []
  const stop = new Error('task-page-stopped-before-postgresql-execution')
  const pool: PostgresqlPool = {
    unsafe(sql, parameters = []) {
      statements.push({ sql, parameters })
      throw stop
    },
    async reserve() {
      throw new Error('task-page-unexpected-reservation')
    },
    async close() {},
  }
  const runtime = createPostgresqlDatabaseRuntime({
    config: {
      provider: 'postgresql',
      urlEnv: 'RFC359_TASK_PAGE_PROBE_URL',
      poolMax: 1,
      connectTimeoutMs: 1_000,
      statementTimeoutMs: 1_000,
      idleTimeoutMs: 1_000,
    },
    generationId: 'dbg_rfc359_task_page_probe',
    env: { RFC359_TASK_PAGE_PROBE_URL: 'postgresql://fixture:fixture@localhost/fixture' },
    poolFactory: () => pool,
  })
  const db = createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding })
  try {
    const parsed = parseTaskOperationsQuery(VIEWER, { q: 'MiXeD%_', limit: '2' }, OPTIONS)
    for (const cursor of [
      undefined,
      {
        v: 1 as const,
        branchStartedAt: 300,
        taskId: 'root-c',
        filterFingerprint: parsed.filterFingerprint,
      },
    ]) {
      const query = fastFilteredRootQuery(
        db,
        workflowNameExpression,
        taskMembershipSubquery,
        VIEWER,
        { ...parsed, cursor },
        OPTIONS.catalogVisibility,
      )
      const old = globalRootStatsOracle(query)
      for (const explain of [false, true]) {
        const pair = explain
          ? [sql`EXPLAIN (FORMAT JSON) ${old}`, sql`EXPLAIN (FORMAT JSON) ${query}`]
          : [old, query]
        const start = statements.length
        for (const statement of pair) {
          // This exercises the production compiler; the pool cannot return a
          // fabricated row, access a network, or execute a PostgreSQL plan.
          const error = await Promise.resolve(rawRows(db, statement)).catch(
            (cause: unknown) => cause,
          )
          expect(error instanceof Error ? error.cause : undefined).toBe(stop)
        }
        expect(statements).toHaveLength(start + 2)
        const before = statements[start]
        const candidate = statements[start + 1]
        if (before === undefined || candidate === undefined)
          throw new Error('missing PG compilation')
        expect(candidate.parameters.length).toBeGreaterThan(0)
        const after = {
          ...candidate,
          parameters: originalRootBindings(candidate.sql, candidate.parameters, {
            ...parsed,
            cursor,
          }),
        }
        expect(before.sql).toContain(GLOBAL_ROOT_STATS)
        expect(restoreGlobalRootStatsText(after.sql)).toBe(before.sql)
        expect(after.parameters).toEqual(before.parameters)
        expect(after.sql.startsWith('EXPLAIN (FORMAT JSON)')).toBe(explain)
      }
    }
  } finally {
    await runtime.close()
  }
})
