// RFC-395 II-a A1: moved columns are read through model fixtures so II-b changes adapters, not test journeys.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ledger from '../fixtures/rfc395-direct-read-ledger.json'
import { backendTestUnits, packageUnits } from './census'
import { directFixtureReads, e2eFixtureSqlFindings } from '../helpers/model/directReads'

const REPO_ROOT = resolve(import.meta.dir, '../../../..')
const BACKEND_TESTS_PREFIX = 'packages/backend/tests/'
const E2E_PREFIX = 'e2e/'

describe('RFC-395 II-a A1 fixture read boundary', () => {
  test('no moved-column reader outside the ledger and no stale exception', () => {
    const units = backendTestUnits(REPO_ROOT).filter(
      (unit) =>
        unit.path.endsWith('.ts') &&
        !unit.path.slice(BACKEND_TESTS_PREFIX.length).startsWith('helpers/model/'),
    )
    expect(units.length).toBeGreaterThan(2000)
    const readers = Object.fromEntries(
      units
        .map((unit) => {
          const path = unit.path.slice(BACKEND_TESTS_PREFIX.length)
          return [path, directFixtureReads(path, unit.text, unit.source)] as const
        })
        .filter(([, findings]) => findings.length),
    )
    expect(Object.keys(readers).sort()).toEqual(Object.keys(ledger.files).sort())
    for (const reason of Object.values(ledger.files))
      expect(ledger.reasonCategories).toHaveProperty(reason)
    // 全量扫描 2000+ 个测试文件：CI 机器上 5–8 s，超过 bun 默认的 5 s 单测上限。
  }, 60_000)
  test('negative controls include moved picks, filters, aliases, repositories and SQL', () => {
    const found = directFixtureReads(
      'negative.ts',
      `
      import { tasks as taskRows } from '@/db/schema'
      const { nodeRuns: runs, taskRepos } = tablesOf(db)
      const alias = taskRows
      const { workflowSnapshot: snapshot } = alias
      db.select({ path: alias.worktreePath }).from(alias).where(eq(alias.workflowId, id))
      db.select().from(taskRepos)
      const row = first(db.select().from(runs))
      row?.runtime
      const byId = new Map((await db.select().from(taskRows)).map((entry) => [entry.id, entry]))
      byId.get(id)?.branch
      async function storedRun() { return first(db.select().from(runs)) }
      expect(await storedRun()).toEqual({})
      function fixture() { async function read() { return first(db.select().from(runs)) }; return { read } }
      const fixtureHandle = fixture()
      const fixtureRow = await fixtureHandle.read()
      fixtureRow.isoNodeTree
      rawRows(db, sql\`SELECT trigger_context_json FROM tasks WHERE id = 1\`)
      db.query('SELECT content FROM node_run_outputs')
    `,
    )
    expect(found.map((finding) => finding.table)).toContain('tasks')
    expect(found.map((finding) => finding.table)).toContain('taskRepos')
    expect(found.map((finding) => finding.table)).toContain('nodeRuns')
    expect(found.map((finding) => finding.table)).toContain('nodeRunOutputs')
    expect(found.some((finding) => finding.column === 'workflowSnapshot')).toBe(true)
    expect(found.some((finding) => finding.column === 'branch')).toBe(true)
    expect(found.some((finding) => finding.column === 'isoNodeTree')).toBe(true)
    expect(found.some((finding) => finding.shape === 'whole-row')).toBe(true)
    expect(
      directFixtureReads(
        'stable.ts',
        `
      const { tasks, nodeRuns, workflows } = tablesOf(db)
      db.select({ id: tasks.id, status: tasks.status }).from(tasks)
      db.select({ id: nodeRuns.id, seq: nodeRuns.seq }).from(nodeRuns)
      db.select().from(workflows)
      db.query('SELECT id, status FROM tasks')
      await readNodeRunFixtures(db, { taskId })
      const ids = (await db.select().from(nodeRuns)).map((row) => row.id)
      expect(ids).toEqual(['run'])
    `,
      ),
    ).toEqual([])
  })
  test('e2e SQL writes and moved-column reads live only in the fixture module', () => {
    const units = packageUnits(REPO_ROOT, 'e2e').filter(
      (unit) => unit.path.endsWith('.ts') && unit.path !== 'e2e/fixtures/model.ts',
    )
    expect(units.length).toBeGreaterThan(100)
    const findings = units.flatMap((unit) =>
      e2eFixtureSqlFindings(unit.path, unit.text, unit.source).map((finding) => ({
        file: unit.path.slice(E2E_PREFIX.length),
        ...finding,
      })),
    )
    expect(findings).toEqual([])
    expect(
      e2eFixtureSqlFindings(
        'negative.ts',
        `
      execFileSync('sqlite3', ['db', 'UPDATE TASKS SET status = 1'])
      execSql('DELETE FROM node_runs WHERE id = 1')
      querySqlite('db', 'SELECT pre_snapshot FROM node_runs')
      querySqlite('db', 'SELECT repo_url' + ' FROM tasks')
      execFileSync('python3', ['-c', "db.execute('SELECT repo_url FROM tasks WHERE id = 1')"])
    `,
      ).map((finding) => finding.kind),
    ).toEqual(['write', 'write', 'read', 'read', 'read'])
  })
})

test('target companions and ordered relations are inside the fixture boundary', () => {
  const found = directFixtureReads(
    'target.ts',
    `const { nodeRunConfigs: config } = tablesOf(db); db.select({ value: config.runtime }).from(config); db.query('SELECT value_json FROM clarify_answers')`,
  )
  expect([...new Set(found.map((row) => row.table))]).toEqual(['nodeRunConfigs', 'clarifyAnswers'])
})
