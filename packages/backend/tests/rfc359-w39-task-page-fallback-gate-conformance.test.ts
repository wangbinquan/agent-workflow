// RFC-395 II-a rebaseline: HEAD inverse matches the previous pin; only A2 subject/name SQL
// and A7 catalog-query forwarding changed. Prefix/gate inverses and binding assertions remain exact.
import { patchTaskFixture, taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { rawRows } from '@/platform/persistence/queryHelpers'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SQL, StringChunk, sql } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  encodeCursor,
  parseTaskOperationsQuery,
  type TaskOperationsRawQuery,
} from '@/modules/task-execution/infrastructure/taskListPage/filters'
import { fastFilteredRootQuery } from '@/modules/task-execution/infrastructure/taskListPage/query'
import { describeEachProvider } from './helpers/eachProvider'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import {
  restorePre615TaskPrefixBindings,
  restorePre615TaskPrefixQuery,
  restorePre615TaskPrefixSource,
  restorePre615TaskPrefixText,
} from './helpers/rfc615TaskPrefixOracle'
import { taskMembershipSubquery } from './helpers/taskMembershipFacts'

const VIEWER = { userId: 'w27-owner', canReadAllTasks: true }
const OPTIONS = { catalogVisibility: 'public' } as const
const GATE = `    fallback_gate AS MATERIALIZED (
      SELECT complete FROM prefix_complete WHERE complete = 0
    ),
`
const GATED_FROM = '      FROM fallback_gate CROSS JOIN matches m'
const ORIGINAL_FROM = '      FROM matches m'
const SOURCE_PATH = resolve(
  import.meta.dir,
  '../src/modules/task-execution/infrastructure/taskListPage/query.ts',
)

function restoreText(text: string): string {
  return text.replace(GATE, '').replace(GATED_FROM, ORIGINAL_FROM)
}

function originalQuery(query: SQL): SQL {
  query = restorePre615TaskPrefixQuery(query)
  let gates = 0
  let joins = 0
  const chunks = query.queryChunks.map((chunk) => {
    if (!(chunk instanceof StringChunk)) return chunk
    return new StringChunk(
      chunk.value.map((text) => {
        gates += text.split(GATE).length - 1
        joins += text.split(GATED_FROM).length - 1
        return restoreText(text)
      }),
    )
  })
  if (gates !== 1 || joins !== 1) throw new Error('missing exact fallback gate or join')
  return new SQL(chunks)
}

function inspectCte(query: SQL, end: string, select: string): SQL {
  const chunks: SQL['queryChunks'] = []
  for (const chunk of query.queryChunks) {
    if (!(chunk instanceof StringChunk)) {
      chunks.push(chunk)
      continue
    }
    for (const text of chunk.value) {
      const index = text.indexOf(end)
      if (index < 0) {
        chunks.push(new StringChunk(text))
        continue
      }
      chunks.push(new StringChunk(text.slice(0, index).replace(/,\s*$/, '\n') + select))
      return new SQL(chunks)
    }
  }
  throw new Error(`missing CTE boundary: ${end}`)
}

async function physicalRows(db: PersistenceDb) {
  return {
    tasks: await rawRows(db, sql`SELECT * FROM tasks ORDER BY id`),
    users: await rawRows(db, sql`SELECT * FROM users ORDER BY id`),
    workflows: await rawRows(db, sql`SELECT * FROM workflows ORDER BY id`),
  }
}

const METRICS = `SELECT
  (SELECT complete FROM prefix_complete) AS complete,
  (SELECT COUNT(*) FROM physical_prefix) AS physical_count,
  (SELECT COUNT(*) FROM prefix_page) AS prefix_page_count,
  (SELECT COUNT(*) FROM non_view_matches) AS non_view_count,
  (SELECT COUNT(*) FROM roots) AS root_count`

interface Opcode {
  addr: number
  opcode: string
  p1: number
  p2: number
  p3: number
  p4: string | null
  p5: number
}

let opcodeLookupSequence = 0

function missingOpcodeDiagnostic(
  program: readonly Opcode[],
  predicate: (row: Opcode) => boolean,
  sequence: number,
): string {
  return JSON.stringify({
    sequence,
    predicate: predicate.toString(),
    bunVersion: Bun.version,
    bunRevision: Bun.revision,
    platform: process.platform,
    architecture: process.arch,
    program: program.map((row) => ({
      addr: row.addr,
      opcode: row.opcode,
      p1: row.p1,
      p2: row.p2,
      p3: row.p3,
      p5: row.p5,
      p4:
        row.opcode === 'Explain'
          ? row.p4
          : {
              type: row.p4 === null ? 'null' : typeof row.p4,
              sha256: createHash('sha256')
                .update(JSON.stringify(row.p4) ?? 'undefined')
                .digest('hex'),
            },
    })),
  })
}

function opcode(program: readonly Opcode[], predicate: (row: Opcode) => boolean): Opcode {
  const sequence = ++opcodeLookupSequence
  const row = program.find(predicate)
  expect(
    row,
    row === undefined ? missingOpcodeDiagnostic(program, predicate, sequence) : undefined,
  ).toBeDefined()
  if (row === undefined) throw new Error('missing required SQLite control-flow instruction')
  return row
}

function checkGateProgram(program: readonly Opcode[], indexRootPage: number): void {
  // W40 Linux VMs omit Explain instructions. Locate the one-column, seek-free
  // materialization whose cursor gates the existing facet index instead.
  const candidates = program.flatMap((definition) => {
    if (definition.opcode !== 'Goto' || definition.p2 <= definition.addr) return []
    const body = program.filter((row) => row.addr > definition.addr && row.addr < definition.p2)
    if (body.some((row) => row.opcode.startsWith('Seek'))) return []
    const gate = body.find((row) => row.opcode === 'OpenEphemeral' && row.p2 === 1)
    if (gate === undefined) return []
    const rewind = program.find(
      (row) => row.addr >= definition.p2 && row.opcode === 'Rewind' && row.p1 === gate.p1,
    )
    if (rewind === undefined) return []
    const index = program.find(
      (row) =>
        row.addr >= definition.p2 &&
        row.addr < rewind.addr &&
        row.opcode === 'OpenRead' &&
        row.p2 === indexRootPage,
    )
    return index === undefined ? [] : [{ definition, gate, rewind, index }]
  })
  expect(candidates).toHaveLength(1)
  const candidate = candidates[0]
  if (candidate === undefined) throw new Error('missing unique fallback gate materialization')
  const { definition, gate, index } = candidate
  const once = opcode(program, (row) => row.addr === definition.addr + 1)
  expect(once.opcode).toBe('Once')
  const end = opcode(program, (row) => row.addr === definition.p2 - 1)
  expect(end.opcode).toBe('Return')
  expect(once.p2).toBe(end.addr)
  opcode(
    program,
    (row) =>
      row.opcode === 'Gosub' &&
      row.p1 === end.p1 &&
      row.p2 === once.addr &&
      row.addr >= definition.p2 &&
      row.addr < candidate.rewind.addr,
  )
  const rewind = opcode(program, (row) => row.addr === candidate.rewind.addr)
  expect(rewind.opcode).toBe('Rewind')
  expect(rewind.p1).toBe(gate.p1)
  const seek = opcode(
    program.filter((row) => row.addr >= rewind.addr),
    (row) => row.opcode.startsWith('Seek') && row.p1 === index.p1,
  )
  const next = opcode(
    program.filter((row) => row.addr >= seek.addr),
    (row) => row.opcode === 'Next' && row.p1 === index.p1,
  )
  const gateNext = opcode(
    program.filter((row) => row.addr >= next.addr),
    (row) => row.opcode === 'Next' && row.p1 === gate.p1,
  )
  expect(rewind.addr).toBeLessThan(seek.addr)
  expect(seek.addr).toBeLessThan(next.addr)
  expect(next.addr).toBeLessThan(gateNext.addr)
  expect(gateNext.addr).toBeLessThan(rewind.p2)
  expect(gateNext.p2).toBeGreaterThan(rewind.addr)
  expect(gateNext.p2).toBeLessThan(seek.addr)

  // A pre-gate auxiliary scan is a skipped definition; its calls stay in the loop.
  for (const jump of program.filter(
    (row) => row.addr >= definition.addr && row.addr < rewind.addr,
  )) {
    if (jump.opcode !== 'Goto' || jump.p2 <= jump.addr) continue
    const body = program.filter((row) => row.addr > jump.addr && row.addr < jump.p2)
    if (!body.some((row) => row.opcode.startsWith('Seek'))) continue
    const calls = program.filter((row) => row.opcode === 'Gosub' && row.p2 === jump.addr + 1)
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect(call.addr).toBeGreaterThan(rewind.addr)
      expect(call.addr).toBeLessThan(rewind.p2)
    }
  }
}

interface FixtureRow {
  id: string
  root?: string | null
  parent?: string | null
  startedAt: number
  name?: string
}
function roots(count = 16): FixtureRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `root-${String(i).padStart(2, '0')}`,
    startedAt: 1000 - i * 10,
  }))
}
async function seed(db: PersistenceDb, rows: readonly FixtureRow[]): Promise<void> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id: VIEWER.userId,
    username: VIEWER.userId,
    displayName: 'W27 fixture',
    role: 'admin',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  })
  await workflowFixture(db, {
    id: 'w27-workflow',
    name: 'W27 workflow',
    definition: '{ "fixture": true }',
    createdAt: 1,
    updatedAt: 1,
  })
  for (const row of rows) {
    const family = row.root === undefined ? row.id : row.root
    await taskFixture(db, {
      id: row.id,
      name: row.name ?? 'match',
      workflowId: 'w27-workflow',
      workflowSnapshot: '{ "v" : 1 }',
      inputs: '{ "raw" : [1, null] }',
      repoPath: '/fixture/percent%_repo',
      worktreePath: `/fixture/${row.id}`,
      baseBranch: 'main',
      branch: `task/${row.id}`,
      status: 'done',
      startedAt: row.startedAt,
      finishedAt: row.startedAt + 5,
      parentTaskId: null,
      rootTaskId: family,
      branchStartedAt: row.startedAt,
      executionLineageId: family ?? row.id,
      lineageSlotPathJson: JSON.stringify([
        {
          stableNodeKey: 'task-root',
          frozenOccurrenceKey: family ?? row.id,
          workflowRevision: null,
        },
      ]),
      ownerUserId: VIEWER.userId,
      launchOrigin: 'manual',
      catalogVisibility: 'public',
    })
  }
  // Establish cycles after every FK target exists. Insert triggers fill NULL
  // roots, so also set intended root bytes explicitly on both real providers.
  for (const row of rows) {
    await patchTaskFixture(
      db,
      { id: row.id },
      {
        parentTaskId: row.parent ?? null,
        rootTaskId: row.root === undefined ? row.id : row.root,
      },
    )
  }
}

const CASES = [
  {
    name: 'complete prefix skips fallback on the first page',
    raw: { limit: '2', q: 'match', subject: 'workflow' },
    complete: 1,
    facets: 24,
    rootCount: 12,
    ids: ['root-00', 'root-01', 'root-02'],
  },
  {
    name: 'complete prefix skips fallback after a near cursor',
    raw: { limit: '2', q: 'match', subject: 'workflow' },
    cursor: { branchStartedAt: 990, taskId: 'root-01' },
    complete: 1,
    facets: 24,
    rootCount: 12,
    ids: ['root-02', 'root-03', 'root-04'],
  },
  {
    name: 'incomplete prefix retains fallback after a deep cursor',
    raw: { limit: '2', q: 'match', subject: 'workflow' },
    cursor: { branchStartedAt: 820, taskId: 'root-18' },
    complete: 0,
    facets: 24,
    rootCount: 24,
    ids: ['root-19', 'root-20', 'root-21'],
  },
  {
    name: 'incomplete prefix retains sparse matching rows',
    raw: { limit: '2', q: 'sparse', subject: 'workflow' },
    complete: 0,
    facets: 3,
    rootCount: 3,
    ids: ['root-18', 'root-20', 'root-22'],
  },
  {
    name: 'incomplete prefix retains the empty-page facet row',
    raw: { limit: '2', q: 'absent', subject: 'workflow' },
    complete: 0,
    facets: 0,
    rootCount: 0,
    ids: [null],
  },
] as const

describeEachProvider('RFC-359 W39 fallback gate preserves the complete task query', (harness) => {
  for (const entry of CASES) {
    test(entry.name, async () => {
      const db = harness.db
      const fixture = roots(24)
      for (const index of [18, 20, 22]) {
        const row = fixture[index]
        if (row === undefined) throw new Error('missing bounded fixture row')
        row.name = 'match sparse'
      }
      await seed(db, fixture)
      const initial = await physicalRows(db)
      const raw: TaskOperationsRawQuery = { ...entry.raw }
      if ('cursor' in entry) {
        const initialQuery = parseTaskOperationsQuery(VIEWER, raw, OPTIONS)
        raw.cursor = encodeCursor({
          v: 1,
          ...entry.cursor,
          filterFingerprint: initialQuery.filterFingerprint,
        })
      }
      const parsed = parseTaskOperationsQuery(VIEWER, raw, OPTIONS)
      const candidate = fastFilteredRootQuery(
        db,
        workflowNameExpression,
        taskMembershipSubquery,
        VIEWER,
        parsed,
        OPTIONS.catalogVisibility,
      )
      const original = originalQuery(candidate)
      const recording = harness.recordStatements()
      let originalRows: Record<string, unknown>[]
      let candidateRows: Record<string, unknown>[]
      try {
        originalRows = await rawRows<Record<string, unknown>>(db, original)
        candidateRows = await rawRows<Record<string, unknown>>(db, candidate)
      } finally {
        recording.stop()
      }
      expect(recording.statements).toHaveLength(2)
      const before = recording.statements[0]
      const current = recording.statements[1]
      if (before === undefined || current === undefined)
        throw new Error('missing actual query record')
      // Keep the current vector observable, then restore exactly RFC-615's four
      // removed physical-projection anchors before the unchanged gate proof.
      expect(current.values).toHaveLength(current.params)
      const values = restorePre615TaskPrefixBindings(current.sql, current.values)
      const after = {
        ...current,
        sql: restorePre615TaskPrefixText(current.sql),
        values,
        params: values.length,
      }
      expect(after.params).toBe(current.params + 4)
      expect(candidateRows).toEqual(originalRows)
      expect(JSON.stringify(candidateRows)).toBe(JSON.stringify(originalRows))
      expect<readonly unknown[]>(candidateRows.map((row) => row.id)).toEqual(entry.ids)
      expect(Number(candidateRows[0]?.facet_all)).toBe(entry.facets)
      expect(restoreText(after.sql)).toBe(before.sql)
      expect(after.values).toEqual(before.values)
      expect(after.params).toBe(before.params)
      expect(after.rows).toBe(before.rows)
      expect(before.rows).toBe(originalRows.length)
      expect(after.sql.split(GATE)).toHaveLength(2)
      expect(after.sql.split(GATED_FROM)).toHaveLength(2)

      const boundary = '    page_roots AS MATERIALIZED ('
      const originalMetrics = await rawRows<Record<string, unknown>>(
        db,
        inspectCte(original, boundary, METRICS),
      )
      const candidateMetrics = await rawRows<Record<string, unknown>>(
        db,
        inspectCte(candidate, boundary, METRICS),
      )
      expect(candidateMetrics).toEqual(originalMetrics)
      expect(JSON.stringify(candidateMetrics)).toBe(JSON.stringify(originalMetrics))
      expect(candidateMetrics).toHaveLength(1)
      expect(Number(candidateMetrics[0]?.complete)).toBe(entry.complete)
      expect(Number(candidateMetrics[0]?.physical_count)).toBe(12)
      expect(Number(candidateMetrics[0]?.non_view_count)).toBe(entry.facets)
      expect(Number(candidateMetrics[0]?.root_count)).toBe(entry.rootCount)
      const gateRows = await rawRows(
        db,
        inspectCte(
          candidate,
          '    roots AS NOT MATERIALIZED (',
          'SELECT complete FROM fallback_gate',
        ),
      )
      expect(gateRows).toEqual(entry.complete === 1 ? [] : [{ complete: 0 }])

      // VM control is SQLite-specific; both providers execute every behavior assertion above.
      if (harness.applicationBinding.provider === 'sqlite') {
        const indexes = await rawRows<{ rootpage: number }>(
          db,
          sql`SELECT rootpage FROM sqlite_schema WHERE type = 'index' AND name = 'idx_tasks_list_facets_cover'`,
          { rootpage: 'int' },
        )
        expect(indexes).toHaveLength(1)
        const index = indexes[0]
        if (index === undefined) throw new Error('missing existing facet index')
        const program = await rawRows<Opcode>(db, sql`EXPLAIN ${candidate}`, {
          addr: 'int',
          p1: 'int',
          p2: 'int',
          p3: 'int',
          p5: 'int',
        })
        checkGateProgram(program, index.rootpage)
      }
      const final = await physicalRows(db)
      expect(final).toEqual(initial)
      expect(JSON.stringify(final)).toBe(JSON.stringify(initial))
    })
  }
})

// RFC-395 I-b: the inverse includes the shared instr capability; gate and binding proofs are unchanged.
// II-b: include the activated scalar task projection (T18 P2's heavy-column fix);
// the previous pin matches its input exactly. Gate text, bindings and VM proofs stay unchanged.
// T18 PGX-D: only the page projection split (walk/filter facts, display after LIMIT) changed;
// reversing that hunk restores the previous pin 165ae3e3….
// RFC-567: the page queries take Resource Catalog's workflow name fragment as an input (`workflowName`) instead of
// importing it — the import, five signatures and the calls that pass it along. The rendered SQL is unchanged (the SQL,
// binding and row proofs in this file stay exact); reversing those hunks restores the previous pin c5141b57….
// RFC-676: and Collaboration's member task ids subquery (`memberTaskIds`) the same way; the rendered SQL is unchanged,
// reversing those hunks restores the previous pin f4c038f4….
// RFC-734: the forwarding file `./db` is gone, so the page names `PersistenceDb` itself — the type import and seven
// signatures. The rendered SQL is unchanged; reversing those eight lines restores the previous pin 16726331….
test('the gate inverse retains the complete published W38 query source', () => {
  const source = restorePre615TaskPrefixSource(readFileSync(SOURCE_PATH, 'utf8'))
  expect(source.split(GATE)).toHaveLength(2)
  expect(source.split(GATED_FROM)).toHaveLength(2)
  expect(createHash('sha256').update(restoreText(source)).digest('hex')).toBe(
    'c0365bd8307fbc31ae279e570a645629e25f0fc3ab3da1521a07bc159e93cc8d',
  )
})
