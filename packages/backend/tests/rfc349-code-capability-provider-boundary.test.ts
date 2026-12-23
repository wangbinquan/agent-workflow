// RFC-349 — code-capability application/public/transport never regain a
// provider mechanism, and both live providers keep an explicit adapter roster.

import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { isCapabilityFamilyFile } from './architecture/capabilityFamilies'

const BACKEND = resolve(import.meta.dir, '..')
const MODULE = join(BACKEND, 'src', 'modules', 'development-automation')
const BANNED_PROVIDER_MECHANISMS = [
  /from\s+['"]@\/db(?:\/|['"])/,
  /from\s+['"](?:bun:sqlite|drizzle-orm)/,
  /\bDbClient\b/,
  /\bdbTxSync\b/,
  /\bPostgresqlDatabaseClient\b/,
  /\/infrastructure\//,
] as const

interface CandidateSource {
  readonly file: string
  readonly source: string
}

function files(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name)
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : []
  })
}

export function providerMechanismViolations(candidates: readonly CandidateSource[]): string[] {
  return candidates.flatMap(({ file, source }) =>
    BANNED_PROVIDER_MECHANISMS.flatMap((matcher) =>
      matcher.test(source) ? [`${file} => ${String(matcher)}`] : [],
    ),
  )
}

/** RFC-732: the files of the two families (the former code-capability module) in one layer of development-automation. */
const familyFiles = (layer: string): string[] =>
  files(join(MODULE, layer)).filter((file) =>
    isCapabilityFamilyFile(`packages/backend/${relative(BACKEND, file).replaceAll('\\', '/')}`),
  )

describe('RFC-349 code-capability provider boundary', () => {
  test('application/domain/public and code transport contain no database mechanism', () => {
    const families = [...familyFiles('application'), ...familyFiles('domain')]
    expect(families.length).toBeGreaterThanOrEqual(30)
    const candidates = [
      ...families,
      ...files(join(MODULE, 'public')),
      // RFC-439: the two code HTTP bindings moved from `routes/` into the module's inbound layer.
      ...files(join(MODULE, 'inbound')),
      // RFC-453: the code-review services moved into the workspace-insight module's application layer.
      join(
        BACKEND,
        'src',
        'modules',
        'workspace-insight',
        'application',
        'codeIntel',
        'codeIntel.ts',
      ),
      join(
        BACKEND,
        'src',
        'modules',
        'workspace-insight',
        'application',
        'codeIntel',
        'fileSymbols.ts',
      ),
      join(BACKEND, 'src', 'modules', 'workspace-insight', 'application', 'changeNarrative.ts'),
      join(
        BACKEND,
        'src',
        'modules',
        'workspace-insight',
        'application',
        'structuralDiff',
        'taskStructuralDiff.ts',
      ),
    ]
    expect(candidates.length).toBeGreaterThanOrEqual(10)
    const violations = providerMechanismViolations(
      candidates.map((file) => ({
        file: relative(BACKEND, file),
        source: readFileSync(file, 'utf8'),
      })),
    )
    expect(violations).toEqual([])
  })

  test('negative fixture: a business import of a provider mechanism is rejected', () => {
    expect(
      providerMechanismViolations([
        {
          file: 'src/modules/development-automation/application/orders.ts',
          source: "import { openDb } from '@/db/client'",
        },
      ]),
    ).toEqual([
      'src/modules/development-automation/application/orders.ts => /from\\s+[\'"]@\\/db(?:\\/|[\'"])/',
    ])
  })

  // RFC-359 W12 / RFC-375：十一个存活读面家族均已合一，两个 provider 共用一份实现。
  test('SQLite and PostgreSQL own the same closed live adapter families', () => {
    const infrastructure = new Set(familyFiles('infrastructure').map((file) => basename(file)))
    const families = [
      ['capabilityMatrixRead.ts'],
      ['codeMetricsRead.ts'],
      ['deliveryChainRead.ts'],
      ['roundAttemptsRead.ts'],
      ['workItemProjectionRead.ts'],
      ['templateUpstreamPersistence.ts'],
      ['capabilityTemplatePersistence.ts'],
      // RFC-730: the cell parameter read had no production reader and left with the code-workspace queries.
      ['demoSeedPersistence.ts'],
    ]
    const missing = families.flatMap((family) => family.filter((file) => !infrastructure.has(file)))
    expect(missing).toEqual([])
    expect(infrastructure.has('codeWorkspaceRead.ts')).toBe(false)
    // RFC-655: the endpoint / connection / repository-URL read left for its owners (integration, source-control).
    expect(infrastructure.has('repoEndpointRead.ts')).toBe(false)
    // RFC-730: the code workspace read stays task execution's — as the task insight snapshot that replaced the queries.
    expect(
      files(join(MODULE, '..', 'task-execution', 'infrastructure')).some((file) =>
        file.endsWith('/taskInsightSnapshotQuery.ts'),
      ),
    ).toBe(true)
    expect(infrastructure.has('capabilityParamRead.ts')).toBe(false)
  })

  test('PostgreSQL adapters do not cast to SQLite, shadow data, or deasync', () => {
    const adapters = familyFiles('infrastructure').filter((file) =>
      /\/postgresql[^/]+\.ts$/.test(file),
    )
    expect(adapters).not.toEqual([])
    const source = adapters.map((file) => readFileSync(file, 'utf8')).join('\n')
    expect(source).not.toMatch(/\bas\s+(?:unknown\s+as\s+)?DbClient\b/)
    expect(source).not.toContain('createInMemoryDb')
    expect(source).not.toContain('bun:sqlite')
    expect(source).not.toContain('deasync')
  })

  test('package mutation exposes provider-bound atomic participants', () => {
    const source = readFileSync(
      join(MODULE, 'infrastructure', 'capability-templates', 'capabilityTemplatePackageCommit.ts'),
      'utf8',
    )
    // RFC-359（apply 引擎合一，plan §5dy）：同步那一臂
    // （`createSqliteCapabilityTemplatePackageCommitSync`）随通用 bundle 引擎退役——
    // 它零生产消费者。两个 provider 现在都走这一个异步参与者，所以判据改成反向断言。
    // 断言的是**声明**不在了，不是「这个名字一个字都不许出现」——文件里那段说明它为什么
    // 被删的注释正好含这个名字，裸 `not.toContain` 会被自己的注释绊倒。
    expect(source).not.toContain('export function createSqliteCapabilityTemplatePackageCommitSync')
    expect(source).toContain('createPostgresqlCapabilityTemplatePackageCommit')
    expect(source).toMatch(
      /(?:\.insert\(\s*capabilityTemplates\s*\)|\binsertOne\([^,]+,\s*capabilityTemplates\s*,)/,
    )
    expect(source).toContain('await tx')
  })

  test('capability-template transport consumes the injected upstream operation', () => {
    const source = readFileSync(
      join(MODULE, 'inbound', 'http', 'capabilityTemplateRoutes.ts'),
      'utf8',
    )
    expect(source).toContain('deps.codeHistoryQueries.templateUpstream')
    expect(source).toContain('templateUpstream.read(id)')
    expect(source).toContain('templateUpstream.merge(id, actor)')
    expect(source).not.toContain('readUpstreamReport(deps.db')
    expect(source).not.toContain('mergeFromUpstream(deps.db')
  })

  test('demo seed exposes one provider-neutral aggregate participant', () => {
    const source = readFileSync(
      join(MODULE, 'composition', 'capabilityTemplateDemoSeed.ts'),
      'utf8',
    )
    expect(source).toContain('composeCodeCapabilityDemoSeedParticipant')
    expect(source).toContain('composeCodeCapabilityDemoSeedParticipant')
    expect(source).toContain('createCodeCapabilityDemoSeedParticipant')
    expect(source).not.toContain('as unknown as')
  })
})
