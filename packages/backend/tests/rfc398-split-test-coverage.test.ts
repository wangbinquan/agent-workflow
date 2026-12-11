// RFC-398: two long process / PostgreSQL matrices keep backend CI shards inside their 15-minute
// budget. RFC-691 T3a consolidates the 18 SQLite resume points into 6 phase-family files (3 points
// each via `registerResumePoints([...])`) while keeping the 3 PostgreSQL resume files and 2 bridge
// release files one-per-unit. Splitting/consolidation must never drop or duplicate coverage.
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { POSTGRESQL_RESUME_POINTS, RESUME_POINTS } from './helpers/rfc398AutoUpgradeResume'
import { BRIDGE_RELEASE_TAGS } from './helpers/rfc398PostgresqlBridge'

const EXPECTED_SQLITE_FAMILY_FILES = [
  'rfc398-auto-upgrade-resume-acceptance.test.ts',
  'rfc398-auto-upgrade-resume-activation.test.ts',
  'rfc398-auto-upgrade-resume-discovery.test.ts',
  'rfc398-auto-upgrade-resume-freeze.test.ts',
  'rfc398-auto-upgrade-resume-rollback.test.ts',
  'rfc398-auto-upgrade-resume-verify-failure.test.ts',
] as const

interface ResumeRegistration {
  readonly engine: 'sqlite' | 'postgresql'
  readonly file: string
  readonly points: readonly string[]
}

function parseResumeRegistration(file: string, content: string): ResumeRegistration {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true)
  const registrations: ResumeRegistration[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = node.expression.text
      if (callee === 'registerResumePoint' || callee === 'registerPostgresqlResumePoint') {
        if (node.arguments.length !== 1 || !ts.isStringLiteral(node.arguments[0]!)) {
          throw new Error(`${file}: ${callee} must take one string literal argument`)
        }
        registrations.push({
          engine: callee === 'registerPostgresqlResumePoint' ? 'postgresql' : 'sqlite',
          file,
          points: [node.arguments[0]!.text],
        })
      } else if (callee === 'registerResumePoints') {
        if (node.arguments.length !== 1 || !ts.isArrayLiteralExpression(node.arguments[0]!)) {
          throw new Error(`${file}: registerResumePoints must take one array literal argument`)
        }
        const points: string[] = []
        for (const element of node.arguments[0]!.elements) {
          if (!ts.isStringLiteral(element)) {
            throw new Error(`${file}: registerResumePoints elements must be string literals`)
          }
          points.push(element.text)
        }
        if (points.length === 0) {
          throw new Error(`${file}: registerResumePoints array must not be empty`)
        }
        registrations.push({ engine: 'sqlite', file, points })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (registrations.length !== 1) {
    throw new Error(`${file}: expected exactly 1 resume registration, got ${registrations.length}`)
  }
  return registrations[0]!
}

function validateResumeCoverage(
  files: ReadonlyArray<{ readonly file: string; readonly content: string }>,
): { readonly sqlite: string[]; readonly postgresql: string[]; readonly sqliteFiles: string[] } {
  const sqlite: string[] = []
  const postgresql: string[] = []
  const sqliteFiles: string[] = []
  const seenSqlite = new Set<string>()
  const seenPostgresql = new Set<string>()

  for (const { file, content } of files) {
    const reg = parseResumeRegistration(file, content)
    if (reg.engine === 'postgresql') {
      if (reg.points.length !== 1) {
        throw new Error(`${file}: PostgreSQL resume file must register exactly 1 point`)
      }
      const point = reg.points[0]!
      const expectedName = `rfc398-auto-upgrade-resume-postgresql-${point}.test.ts`
      if (file !== expectedName) {
        throw new Error(`${file}: expected filename ${expectedName}`)
      }
      if (seenPostgresql.has(point)) {
        throw new Error(`duplicate PostgreSQL resume point ${point}`)
      }
      seenPostgresql.add(point)
      postgresql.push(point)
    } else {
      sqliteFiles.push(file)
      for (const point of reg.points) {
        if (seenSqlite.has(point)) {
          throw new Error(`duplicate SQLite resume point ${point}`)
        }
        seenSqlite.add(point)
        sqlite.push(point)
      }
    }
  }

  const missingSqlite = RESUME_POINTS.filter((p) => !seenSqlite.has(p))
  const extraSqlite = sqlite.filter((p) => !RESUME_POINTS.includes(p))
  if (missingSqlite.length > 0 || extraSqlite.length > 0) {
    throw new Error(
      `SQLite resume coverage mismatch (missing=${missingSqlite.join(',')}, extra=${extraSqlite.join(',')})`,
    )
  }

  const missingPg = POSTGRESQL_RESUME_POINTS.filter((p) => !seenPostgresql.has(p))
  const extraPg = postgresql.filter((p) => !POSTGRESQL_RESUME_POINTS.includes(p))
  if (missingPg.length > 0 || extraPg.length > 0) {
    throw new Error(
      `PostgreSQL resume coverage mismatch (missing=${missingPg.join(',')}, extra=${extraPg.join(',')})`,
    )
  }

  return {
    sqlite: sqlite.sort(),
    postgresql: postgresql.sort(),
    sqliteFiles: sqliteFiles.sort(),
  }
}

function registrations(prefix: RegExp, call: RegExp) {
  return readdirSync(import.meta.dir)
    .filter((name) => prefix.test(name))
    .map((name) => {
      const calls = [...readFileSync(join(import.meta.dir, name), 'utf8').matchAll(call)]
      expect({ name, calls: calls.length }).toEqual({ name, calls: 1 })
      return { name, groups: calls[0]!.slice(1) }
    })
}

test('every SQLite and PostgreSQL resume point is registered exactly once across the 6 SQLite families and 3 PostgreSQL files', () => {
  const resumeFiles = readdirSync(import.meta.dir)
    .filter((name) => /^rfc398-auto-upgrade-resume.*\.test\.ts$/.test(name))
    .sort()
    .map((file) => ({ file, content: readFileSync(join(import.meta.dir, file), 'utf8') }))

  const coverage = validateResumeCoverage(resumeFiles)
  expect(coverage.sqlite).toEqual([...RESUME_POINTS].sort())
  expect(coverage.postgresql).toEqual([...POSTGRESQL_RESUME_POINTS].sort())
  expect(coverage.sqliteFiles).toEqual([...EXPECTED_SQLITE_FAMILY_FILES])
  // The approved matrix: 18 SQLite points (6 phase-family files × 3 points) and 3 PostgreSQL
  // points, each killed as child, parent and both.
  expect([RESUME_POINTS.length, POSTGRESQL_RESUME_POINTS.length]).toEqual([18, 3])
})

test('resume coverage guard rejects missing, duplicate, and unknown points (negative controls)', () => {
  const pgFixtures = POSTGRESQL_RESUME_POINTS.map((point) => ({
    file: `rfc398-auto-upgrade-resume-postgresql-${point}.test.ts`,
    content: `registerPostgresqlResumePoint('${point}')`,
  }))
  const sqliteAll = `registerResumePoints([${RESUME_POINTS.map((p) => `'${p}'`).join(', ')}])`

  // Positive synthetic control.
  expect(
    validateResumeCoverage([
      { file: 'rfc398-auto-upgrade-resume-all.test.ts', content: sqliteAll },
      ...pgFixtures,
    ]).sqlite,
  ).toHaveLength(18)

  // Missing one SQLite point.
  const missingOne = `registerResumePoints([${RESUME_POINTS.slice(1)
    .map((p) => `'${p}'`)
    .join(', ')}])`
  expect(() =>
    validateResumeCoverage([
      { file: 'rfc398-auto-upgrade-resume-partial.test.ts', content: missingOne },
      ...pgFixtures,
    ]),
  ).toThrow('SQLite resume coverage mismatch')

  // Duplicate SQLite point across files.
  expect(() =>
    validateResumeCoverage([
      { file: 'rfc398-auto-upgrade-resume-a.test.ts', content: sqliteAll },
      { file: 'rfc398-auto-upgrade-resume-b.test.ts', content: `registerResumePoints(['intent'])` },
      ...pgFixtures,
    ]),
  ).toThrow('duplicate SQLite resume point intent')

  // Unknown point.
  const withUnknown = `registerResumePoints([${[...RESUME_POINTS, 'not-a-real-point']
    .map((p) => `'${p}'`)
    .join(', ')}])`
  expect(() =>
    validateResumeCoverage([
      { file: 'rfc398-auto-upgrade-resume-extra.test.ts', content: withUnknown },
      ...pgFixtures,
    ]),
  ).toThrow('SQLite resume coverage mismatch')

  // Dynamic/non-literal argument.
  expect(() =>
    validateResumeCoverage([
      { file: 'rfc398-auto-upgrade-resume-dyn.test.ts', content: 'registerResumePoints(points)' },
      ...pgFixtures,
    ]),
  ).toThrow('must take one array literal argument')
})

test('every released PostgreSQL source has exactly one bridge file named after it', () => {
  const tags = registrations(
    /^rfc398-postgresql-bridge.*\.test\.ts$/,
    /registerBridgeRelease\('([^']+)'\)/g,
  ).map(({ name, groups }) => {
    const [tag] = groups
    expect(name).toBe(`rfc398-postgresql-bridge-${tag!.replaceAll('.', '_')}.test.ts`)
    return tag!
  })
  expect(tags.sort()).toEqual([...BRIDGE_RELEASE_TAGS].sort())
  expect(BRIDGE_RELEASE_TAGS).toEqual(['v0.18.18', 'v0.18.19'])
})
