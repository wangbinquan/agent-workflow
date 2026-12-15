// RFC-690 P0-7c: Deterministic AST-backed generator/checker for `scripts/ci/backend-shared-pool.ts`.
// Uses the single authoritative analyzer in `packages/backend/tests/helpers/backendBatchPurityAnalyzer.ts`
// so `scripts/ci/backend-shared-pool.ts` stays a zero-dependency data module for no-install CI jobs.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { discoverBackendTests } from './ci/backend-shards'
import {
  computeBackendSharedPools,
  type ComputedBackendSharedPools,
} from '../packages/backend/tests/helpers/backendBatchPurityAnalyzer'

const REPO_ROOT = resolve(import.meta.dir, '..')
const TARGET_PATH = resolve(REPO_ROOT, 'scripts/ci/backend-shared-pool.ts')

export function listTrackedBackendTests(
  repoRoot = REPO_ROOT,
  extraInclude: readonly string[] = [],
): string[] {
  const trackedRaw = execFileSync('git', ['ls-files', '--', 'packages/backend/tests'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  const allowed = new Set(
    trackedRaw
      .split(/\r?\n/)
      .map((line) => line.trim().replaceAll('\\', '/'))
      .filter((line) => line.length > 0),
  )
  for (const extra of extraInclude) {
    const norm = extra.trim().replaceAll('\\', '/')
    if (norm.length > 0) allowed.add(norm)
  }
  return discoverBackendTests(repoRoot).filter((file) => allowed.has(file))
}

export type RenderBackendSharedPoolInput = Omit<
  ComputedBackendSharedPools,
  | 'sqliteInMemoryCorpusClusterFiles'
  | 'pureSqliteMigrationUnitBatchPoolFiles'
  | 'sqliteGitHttpBatchPoolFiles'
  | 'sqliteGitSubprocessBatchPoolFiles'
  | 'sqliteLoopbackHttpBatchPoolFiles'
  | 'migrationPgV2V3BatchPoolFiles'
  | 'migrationPgEachProviderBatchPoolFiles'
> & {
  readonly sqliteInMemoryCorpusClusterFiles?: readonly string[]
  readonly pureSqliteMigrationUnitBatchPoolFiles?: readonly string[]
  readonly sqliteGitHttpBatchPoolFiles?: readonly string[]
  readonly sqliteGitSubprocessBatchPoolFiles?: readonly string[]
  readonly sqliteLoopbackHttpBatchPoolFiles?: readonly string[]
  readonly migrationPgV2V3BatchPoolFiles?: readonly string[]
  readonly migrationPgEachProviderBatchPoolFiles?: readonly string[]
}

function formatArray(name: string, doc: string, entries: readonly string[]): string {
  if (entries.length === 0) {
    return `${doc}\nexport const ${name} = Object.freeze([] as const)\n`
  }
  const body = entries.map((entry) => `  '${entry}',`).join('\n')
  return `${doc}\nexport const ${name} = Object.freeze([\n${body}\n] as const)\n`
}

export function renderBackendSharedPoolModule(pools: RenderBackendSharedPoolInput): string {
  const sqliteInMemoryCorpusClusterFiles = pools.sqliteInMemoryCorpusClusterFiles ?? []
  const pureSqliteMigrationUnitBatchPoolFiles = pools.pureSqliteMigrationUnitBatchPoolFiles ?? []
  const sqliteGitHttpBatchPoolFiles = pools.sqliteGitHttpBatchPoolFiles ?? []
  const sqliteGitSubprocessBatchPoolFiles = pools.sqliteGitSubprocessBatchPoolFiles ?? []
  const sqliteLoopbackHttpBatchPoolFiles = pools.sqliteLoopbackHttpBatchPoolFiles ?? []
  const migrationPgV2V3BatchPoolFiles = pools.migrationPgV2V3BatchPoolFiles ?? []
  const migrationPgEachProviderBatchPoolFiles = pools.migrationPgEachProviderBatchPoolFiles ?? []
  return [
    '// RFC-631 / RFC-632 / RFC-634 / RFC-635 / RFC-690 / RFC-696 / RFC-700 / RFC-704 / RFC-705: AST-verified backend test batch pools.',
    '// Generated deterministically by `bun run sync:backend-pool` (`scripts/sync-backend-shared-pool.ts`).',
    '// Zero third-party dependencies: runs directly under Bun in no-install CI jobs.',
    '// Locked by `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts`.',
    '',
    formatArray(
      'SHARED_BATCH_POOL_FILES',
      `/** Pure read-only core backend tests (${pools.sharedBatchPoolFiles.length} files). */`,
      pools.sharedBatchPoolFiles,
    ),
    formatArray(
      'SHARED_CORPUS_CLUSTER_FILES',
      `/** Subset of SHARED_BATCH_POOL_FILES reading the shared TS/file corpus (${pools.sharedCorpusClusterFiles.length} files). */`,
      pools.sharedCorpusClusterFiles,
    ),
    formatArray(
      'SQLITE_MIGRATION_BATCH_POOL_FILES',
      `/** Pure SQLite migration-NNNN tests (${pools.sqliteMigrationBatchPoolFiles.length} files). */`,
      pools.sqliteMigrationBatchPoolFiles,
    ),
    formatArray(
      'SQLITE_INMEMORY_BATCH_POOL_FILES',
      `/** AST-verified in-memory SQLite / dual-engine unit batch pool (${pools.sqliteInMemoryBatchPoolFiles.length} files). */`,
      pools.sqliteInMemoryBatchPoolFiles,
    ),
    formatArray(
      'SQLITE_INMEMORY_CORPUS_CLUSTER_FILES',
      `/** RFC-704 T2a: Subset of SQLITE_INMEMORY_BATCH_POOL_FILES reading the shared TS/file corpus (${sqliteInMemoryCorpusClusterFiles.length} files). */`,
      sqliteInMemoryCorpusClusterFiles,
    ),
    formatArray(
      'SQLITE_APP_BATCH_POOL_FILES',
      `/** AST-verified SQLite / dual-engine application batch pool (${pools.sqliteAppBatchPoolFiles.length} files). */`,
      pools.sqliteAppBatchPoolFiles,
    ),
    formatArray(
      'SQLITE_APP_CORPUS_CLUSTER_FILES',
      `/** Subset of SQLITE_APP_BATCH_POOL_FILES reading the shared TS/file corpus (${pools.sqliteAppCorpusClusterFiles.length} files). */`,
      pools.sqliteAppCorpusClusterFiles,
    ),
    formatArray(
      'PURE_SQLITE_UNIT_BATCH_FILES',
      `/** AST-verified zero-PG subset of SQLITE_INMEMORY ∪ SQLITE_APP (${pools.pureSqliteUnitBatchFiles.length} files). */`,
      pools.pureSqliteUnitBatchFiles,
    ),
    formatArray(
      'PURE_SQLITE_MIGRATION_TEST_FILES',
      `/** AST-verified zero-PG migration-tier tests (${pools.pureSqliteMigrationTestFiles.length} files). */`,
      pools.pureSqliteMigrationTestFiles,
    ),
    formatArray(
      'PURE_SQLITE_MIGRATION_UNIT_BATCH_POOL_FILES',
      `/** RFC-705 T2b: AST-verified zero-PG migration unit batch pool (${pureSqliteMigrationUnitBatchPoolFiles.length} files). */`,
      pureSqliteMigrationUnitBatchPoolFiles,
    ),
    formatArray(
      'SQLITE_GIT_HTTP_BATCH_POOL_FILES',
      `/** RFC-696 T2c: AST-verified core SQLite git-http batch pool (${sqliteGitHttpBatchPoolFiles.length} files). */`,
      sqliteGitHttpBatchPoolFiles,
    ),
    formatArray(
      'SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES',
      `/** RFC-700 T3a / RFC-705 T2d: AST-verified core SQLite git-subprocess batch pool (${sqliteGitSubprocessBatchPoolFiles.length} files). */`,
      sqliteGitSubprocessBatchPoolFiles,
    ),
    formatArray(
      'SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES',
      `/** RFC-705 T2d: AST-verified zero-PG core loopback Bun.serve batch pool (${sqliteLoopbackHttpBatchPoolFiles.length} files). */`,
      sqliteLoopbackHttpBatchPoolFiles,
    ),
    formatArray(
      'MIGRATION_PG_V2_V3_BATCH_POOL_FILES',
      `/** RFC-696 T2a / RFC-700 T2a: AST-verified migration PG V1/R2/V2/V3/626 shared batch pool (${migrationPgV2V3BatchPoolFiles.length} files). */`,
      migrationPgV2V3BatchPoolFiles,
    ),
    formatArray(
      'MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES',
      `/** RFC-700 T2a: AST-verified migration PG describeEachProvider shared batch pool (${migrationPgEachProviderBatchPoolFiles.length} files). */`,
      migrationPgEachProviderBatchPoolFiles,
    ),
    'const SHARED_BATCH_POOL_SET: ReadonlySet<string> = new Set(SHARED_BATCH_POOL_FILES)',
    'const SQLITE_MIGRATION_BATCH_POOL_SET: ReadonlySet<string> = new Set(',
    '  SQLITE_MIGRATION_BATCH_POOL_FILES,',
    ')',
    'const SQLITE_INMEMORY_BATCH_POOL_SET: ReadonlySet<string> = new Set(',
    '  SQLITE_INMEMORY_BATCH_POOL_FILES,',
    ')',
    'const SQLITE_INMEMORY_CORPUS_CLUSTER_SET: ReadonlySet<string> = new Set(',
    '  SQLITE_INMEMORY_CORPUS_CLUSTER_FILES,',
    ')',
    'const SQLITE_APP_BATCH_POOL_SET: ReadonlySet<string> = new Set(SQLITE_APP_BATCH_POOL_FILES)',
    'const SQLITE_APP_CORPUS_CLUSTER_SET: ReadonlySet<string> = new Set(SQLITE_APP_CORPUS_CLUSTER_FILES)',
    'const PURE_SQLITE_UNIT_BATCH_SET: ReadonlySet<string> = new Set(PURE_SQLITE_UNIT_BATCH_FILES)',
    'const PURE_SQLITE_MIGRATION_TEST_SET: ReadonlySet<string> = new Set(',
    '  PURE_SQLITE_MIGRATION_TEST_FILES,',
    ')',
    'const PURE_SQLITE_MIGRATION_UNIT_BATCH_POOL_SET: ReadonlySet<string> = new Set(',
    '  PURE_SQLITE_MIGRATION_UNIT_BATCH_POOL_FILES,',
    ')',
    'const SQLITE_GIT_HTTP_BATCH_POOL_SET: ReadonlySet<string> = new Set(',
    '  SQLITE_GIT_HTTP_BATCH_POOL_FILES,',
    ')',
    'const SQLITE_GIT_SUBPROCESS_BATCH_POOL_SET: ReadonlySet<string> = new Set(',
    '  SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES,',
    ')',
    'const SQLITE_LOOPBACK_HTTP_BATCH_POOL_SET: ReadonlySet<string> = new Set(',
    '  SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES,',
    ')',
    'const MIGRATION_PG_V2_V3_BATCH_POOL_SET: ReadonlySet<string> = new Set(',
    '  MIGRATION_PG_V2_V3_BATCH_POOL_FILES,',
    ')',
    'const MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_SET: ReadonlySet<string> = new Set(',
    '  MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES,',
    ')',
    '',
    '/**',
    ' * Fail-closed static predicate returning true ONLY when `file` is AST-verified to have zero',
    ' * PostgreSQL / dual-provider dependencies across all transitive imports.',
    ' */',
    'export function isKnownPureSqliteBackendTest(file: string): boolean {',
    '  return (',
    '    SHARED_BATCH_POOL_SET.has(file) ||',
    '    SQLITE_MIGRATION_BATCH_POOL_SET.has(file) ||',
    '    PURE_SQLITE_UNIT_BATCH_SET.has(file) ||',
    '    PURE_SQLITE_MIGRATION_TEST_SET.has(file) ||',
    '    SQLITE_LOOPBACK_HTTP_BATCH_POOL_SET.has(file)',
    '  )',
    '}',
    '',
    'export function isPureSqliteMigrationUnitBatchFile(file: string): boolean {',
    '  return PURE_SQLITE_MIGRATION_UNIT_BATCH_POOL_SET.has(file)',
    '}',
    '',
    'export function isPureSqliteUnitBatchFile(file: string): boolean {',
    '  return PURE_SQLITE_UNIT_BATCH_SET.has(file)',
    '}',
    '',
    'export function isSqliteInMemoryCorpusClusterFile(file: string): boolean {',
    '  return SQLITE_INMEMORY_CORPUS_CLUSTER_SET.has(file)',
    '}',
    '',
    'export function isSqliteAppCorpusClusterFile(file: string): boolean {',
    '  return SQLITE_APP_CORPUS_CLUSTER_SET.has(file)',
    '}',
    '',
    'export function isSqliteGitHttpBatchFile(file: string): boolean {',
    '  return SQLITE_GIT_HTTP_BATCH_POOL_SET.has(file)',
    '}',
    '',
    'export function isSqliteGitSubprocessBatchFile(file: string): boolean {',
    '  return SQLITE_GIT_SUBPROCESS_BATCH_POOL_SET.has(file)',
    '}',
    '',
    'export function isSqliteLoopbackHttpBatchFile(file: string): boolean {',
    '  return SQLITE_LOOPBACK_HTTP_BATCH_POOL_SET.has(file)',
    '}',
    '',
    'export function isMigrationPgV2V3BatchFile(file: string): boolean {',
    '  return MIGRATION_PG_V2_V3_BATCH_POOL_SET.has(file)',
    '}',
    '',
    'export function isMigrationPgEachProviderBatchFile(file: string): boolean {',
    '  return MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_SET.has(file)',
    '}',
    '',
    'export function partitionSharedBatchFiles(files: readonly string[]): {',
    '  shared: string[]',
    '  isolated: string[]',
    '} {',
    '  const shared: string[] = []',
    '  const isolated: string[] = []',
    '  for (const file of files) {',
    '    if (SHARED_BATCH_POOL_SET.has(file)) shared.push(file)',
    '    else isolated.push(file)',
    '  }',
    '  return { shared, isolated }',
    '}',
    '',
    'export function partitionBackendCoreChannels(files: readonly string[]): {',
    '  sharedReadOnly: string[]',
    '  sharedSqliteMigration: string[]',
    '  sharedSqliteInMemory: string[]',
    '  sharedSqliteApp: string[]',
    '  isolated: string[]',
    '} {',
    '  const sharedReadOnly: string[] = []',
    '  const sharedSqliteMigration: string[] = []',
    '  const sharedSqliteInMemory: string[] = []',
    '  const sharedSqliteApp: string[] = []',
    '  const isolated: string[] = []',
    '  for (const file of files) {',
    '    if (SHARED_BATCH_POOL_SET.has(file)) sharedReadOnly.push(file)',
    '    else if (SQLITE_MIGRATION_BATCH_POOL_SET.has(file)) sharedSqliteMigration.push(file)',
    '    else if (SQLITE_INMEMORY_BATCH_POOL_SET.has(file)) sharedSqliteInMemory.push(file)',
    '    else if (SQLITE_APP_BATCH_POOL_SET.has(file)) sharedSqliteApp.push(file)',
    '    else isolated.push(file)',
    '  }',
    '  return {',
    '    sharedReadOnly,',
    '    sharedSqliteMigration,',
    '    sharedSqliteInMemory,',
    '    sharedSqliteApp,',
    '    isolated,',
    '  }',
    '}',
    '',
  ].join('\n')
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const checkOnly = argv.includes('--check')
  const trackedOnly = argv.includes('--tracked-only')
  const extraInclude: string[] = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--include' && i + 1 < argv.length) {
      extraInclude.push(argv[++i]!)
    }
  }
  const pools = computeBackendSharedPools(
    REPO_ROOT,
    undefined,
    trackedOnly ? { testFiles: listTrackedBackendTests(REPO_ROOT, extraInclude) } : undefined,
  )
  const rendered = renderBackendSharedPoolModule(pools)
  const summary = `ro=${pools.sharedBatchPoolFiles.length}, corpus=${pools.sharedCorpusClusterFiles.length}, mig=${pools.sqliteMigrationBatchPoolFiles.length}, inmem=${pools.sqliteInMemoryBatchPoolFiles.length}, inmemCorpus=${pools.sqliteInMemoryCorpusClusterFiles.length}, app=${pools.sqliteAppBatchPoolFiles.length}, appCorpus=${pools.sqliteAppCorpusClusterFiles.length}, pureUnit=${pools.pureSqliteUnitBatchFiles.length}, pureMig=${pools.pureSqliteMigrationTestFiles.length}, pureMigUnit=${pools.pureSqliteMigrationUnitBatchPoolFiles.length}, gitHttp=${pools.sqliteGitHttpBatchPoolFiles.length}, gitSubprocess=${pools.sqliteGitSubprocessBatchPoolFiles.length}, loopback=${pools.sqliteLoopbackHttpBatchPoolFiles.length}, migPgV2V3=${pools.migrationPgV2V3BatchPoolFiles.length}, migPgEach=${pools.migrationPgEachProviderBatchPoolFiles.length}`
  if (checkOnly) {
    const current = readFileSync(TARGET_PATH, 'utf8')
    if (current !== rendered) {
      console.error(
        'scripts/ci/backend-shared-pool.ts is out of sync with AST purity analysis. Run `bun run sync:backend-pool`.',
      )
      process.exit(1)
    }
    console.log(`backend-shared-pool.ts in sync (${summary}).`)
  } else {
    writeFileSync(TARGET_PATH, rendered, 'utf8')
    console.log(`Synced scripts/ci/backend-shared-pool.ts (${summary}).`)
  }
}
