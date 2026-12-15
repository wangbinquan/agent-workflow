// RFC-631 / RFC-632 / RFC-634 / RFC-635 / RFC-690 P0-7c:
// Single authoritative AST purity & zero-PG analyzer for backend shared batch pools.
// Shared between `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts`
// and `scripts/sync-backend-shared-pool.ts` (kept outside `*.test.ts` so `scripts/` never imports
// test files and `IMPORTED_BACKEND_TEST_FILES` stays untouched).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'
import ts from 'typescript'
import {
  discoverBackendTests,
  filterBackendTestsByTier,
} from '../../../../scripts/ci/backend-shards'
import { isReservedScopedEnvKey } from './scopedEnv'

export const SCOPED_ENV_HELPER_FILE = 'packages/backend/tests/helpers/scopedEnv.ts'
export const SCOPED_SPY_HELPER_FILE = 'packages/backend/tests/helpers/scopedSpy.ts'
export const SCOPED_ROUTE_REGISTRY_HELPER_FILE =
  'packages/backend/tests/helpers/scopedRouteRegistry.ts'
export const SCOPED_LOGGER_HELPER_FILE = 'packages/backend/tests/helpers/scopedLogger.ts'
export const MIN_DEFAULT_TIMEOUT_HELPER_FILE = 'packages/backend/tests/helpers/minDefaultTimeout.ts'
export const GIT_HTTP_REMOTE_HELPER_FILE = 'packages/backend/tests/helpers/gitHttpRemote.ts'
export const TEST_GIT_HELPER_FILE = 'packages/backend/tests/helpers/testGit.ts'

export const REPO_ROOT = resolve(import.meta.dir, '../../../..')

const SOURCE_FILE_CACHE = new Map<string, { text: string; source: ts.SourceFile }>()
const REPO_FILE_TEXT_CACHE = new Map<string, string | null>()

export function parseCachedSourceFile(relPath: string, sourceText: string): ts.SourceFile {
  const cached = SOURCE_FILE_CACHE.get(relPath)
  if (cached && cached.text === sourceText) return cached.source
  const source = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    relPath.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  SOURCE_FILE_CACHE.set(relPath, { text: sourceText, source })
  return source
}

export function clearNonBackendSourceCache(): void {
  for (const key of SOURCE_FILE_CACHE.keys()) {
    if (!key.startsWith('packages/backend/')) SOURCE_FILE_CACHE.delete(key)
  }
}

export function readCachedRepoFile(relPath: string, repoRoot = REPO_ROOT): string | null {
  const cacheKey = repoRoot === REPO_ROOT ? relPath : `${repoRoot}\0${relPath}`
  if (REPO_FILE_TEXT_CACHE.has(cacheKey)) return REPO_FILE_TEXT_CACHE.get(cacheKey)!
  const abs = resolve(repoRoot, relPath)
  const text = existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs, 'utf8') : null
  REPO_FILE_TEXT_CACHE.set(cacheKey, text)
  return text
}

export function walkFiles(
  dir: string,
  filter: (name: string) => boolean,
  repoRoot = REPO_ROOT,
): string[] {
  const out: string[] = []
  const stack = [dir]
  while (stack.length > 0) {
    const cur = stack.pop()!
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
        continue
      }
      const abs = join(cur, entry.name)
      if (entry.isDirectory()) {
        stack.push(abs)
      } else if (entry.isFile() && filter(entry.name)) {
        out.push(relative(repoRoot, abs).replaceAll('\\', '/'))
      }
    }
  }
  return out.sort((a, b) => a.localeCompare(b))
}

export const SINGLETON_EXCEPTIONS = JSON.parse(
  readFileSync(resolve(REPO_ROOT, 'architecture/module-singleton-exceptions.json'), 'utf8'),
) as {
  exceptions: { file: string; category: string }[]
  pending: { file: string }[]
}

export const PURE_SINGLETON_CATEGORIES = new Set([
  'immutable-memo',
  'identity-keyed',
  'dynamic-scope-cache',
  'unique-counter',
  'runtime-initialisation',
  'process-output',
])

export const LOGGER_MUTATOR_SYMBOLS = new Set([
  'configureLogger',
  'resetLoggerForTest',
  'setLoggerStdoutWriterForTest',
])

export const PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS = new Set(['substitutePersistenceSchemaHistory'])

export const HISTORY_ARTIFACTS_WRITER_SYMBOLS = new Set([
  'writeHistoryArtifacts',
  'generateHistoryBaseline',
  'appendSchemaHistory',
  'runSchemaHistoryCommand',
  'generatePostgresqlCatalogArtifacts',
])

export const HISTORY_CATALOG_DB_SYMBOLS = new Set([
  'compilePostgresqlHistoryCatalog',
  'readPostgresqlMajor',
])

export const SHARED_BATCH_AUDITED_READONLY_LEAVES = new Set([
  'packages/backend/src/platform/logging/logger.ts',
  'packages/backend/src/bootstrap/persistenceHead.ts',
  'packages/backend/src/platform/persistence/schema/history/artifacts.ts',
  'packages/backend/src/platform/persistence/schema/history/catalog.ts',
  'packages/backend/src/platform/persistence/sqliteWriteRetry.ts',
  'packages/backend/src/platform/persistence/postgresqlSerializationRetry.ts',
])

export const SHARED_CORPUS_HELPER_CALLEES = new Set([
  'backendUnits',
  'packageSrcUnits',
  'backendTestUnits',
  'packageUnits',
  'repoTsFiles',
  'backendBoundaryFiles',
  'walkBackendBoundaryPaths',
  'parseBackendBoundarySource',
  'readBackendBoundaryText',
])

export const POOL_SAFE_SINGLETON_FILES: ReadonlyMap<string, string> = new Map([
  [
    'packages/backend/src/modules/development-automation/infrastructure/uploadPlacement.ts',
    'seed publication queue keyed by the seed root path; each entry is removed when its run settles',
  ],
  [
    'packages/backend/src/modules/intent/infrastructure/intentApplyEngine.ts',
    'apply lock keyed by session id; each key is released when its apply settles',
  ],
  [
    'packages/backend/src/modules/resource-catalog/composition/resourceOperationCoordinators.ts',
    'coordinator locks, operations and clocks are keyed by resource ids minted per test; locks release on settle',
  ],
  [
    'packages/backend/src/modules/resource-catalog/infrastructure/resourcePackageAtomicApply.ts',
    'apply lock keyed by user and preview token; each key is released when its apply settles',
  ],
  [
    'packages/backend/src/modules/runtime-management/infrastructure/runtimeProbeFence.ts',
    'probe fence queue keyed by config path; each entry is removed when its run settles',
  ],
  [
    'packages/backend/src/modules/source-control/infrastructure/local/gitRepository.ts',
    'worktree-registry locks and the common-dir cache are keyed by per-test repository paths',
  ],
  [
    'packages/backend/src/modules/source-control/infrastructure/local/repositoryMirrorCache.ts',
    'mirror queues keyed by URL hash; each entry is removed when its run settles',
  ],
  [
    'packages/backend/src/modules/task-execution/infrastructure/local/scriptDepsEnv.ts',
    'in-flight builds keyed by content hash, deleted when the build settles',
  ],
  [
    'packages/backend/src/modules/task-execution/infrastructure/reviewMutationQueue.ts',
    'per-task queue tails and in-flight lookups are deleted when each awaited mutation settles',
  ],
  [
    'packages/backend/src/modules/workspace-insight/application/callGraph/callTargets.ts',
    'class index keyed by per-test worktree roots',
  ],
  [
    'packages/backend/src/platform/workspace/materializingSpaces.ts',
    'materialization leases keyed by task ids minted per test, released when preparation ends',
  ],
])

export const REGISTRY_SINGLETON_FILES = [
  'packages/backend/src/platform/http/routeRegistry.ts',
  'packages/backend/src/platform/operations/catalog.ts',
]

export const MUTABLE_SINGLETON_HAND_FILES = [
  ...REGISTRY_SINGLETON_FILES,
  'packages/backend/src/modules/identity-access/infrastructure/oidc/endpoints.ts',
  'packages/backend/src/modules/identity-access/infrastructure/oidc/flow.ts',
  'packages/backend/src/platform/health/recoveryCounters.ts',
  'packages/backend/src/platform/configuration/fileConfiguration.ts',
  'packages/backend/src/platform/execution/local/process.ts',
  'packages/backend/src/modules/intent/application/turnEngine.ts',
  'packages/backend/src/modules/resource-catalog/application/agents/agentLaunchReservation.ts',
  'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/models.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskDriverLifecycle.ts',
  'packages/backend/src/platform/persistence/migration/artifactDirectoryCache.ts',
  'packages/backend/src/platform/persistence/migration/freeze/sourceAccess.ts',
  'packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts',
  'packages/backend/tests/helpers/gitHttpRemote.ts',
  'packages/backend/tests/helpers/rfc395SourceManifestFixture.ts',
]

export const MUTABLE_SINGLETON_FILES = new Set<string>([
  ...[
    ...SINGLETON_EXCEPTIONS.exceptions
      .filter((entry) => !PURE_SINGLETON_CATEGORIES.has(entry.category))
      .map((entry) => entry.file),
    ...SINGLETON_EXCEPTIONS.pending.map((entry) => entry.file),
  ].filter((file) => !POOL_SAFE_SINGLETON_FILES.has(file)),
  ...MUTABLE_SINGLETON_HAND_FILES,
])

export const BANNED_SHARED_BATCH_IMPORTS = new Set([
  'bun:sqlite',
  'pg',
  'pg-pool',
  'drizzle-orm/bun-sqlite',
  'drizzle-orm/node-postgres',
  'node:child_process',
  'child_process',
  'node:http',
  'http',
  'node:https',
  'https',
  'node:net',
  'net',
  'node:dgram',
  'dgram',
  'node:tls',
  'tls',
  'node:worker_threads',
  'worker_threads',
  'node:cluster',
  'cluster',
])

export const FS_WRITE_NAMES = new Set([
  'writeFile',
  'writeFileSync',
  'appendFile',
  'appendFileSync',
  'mkdir',
  'mkdirSync',
  'mkdtemp',
  'mkdtempSync',
  'rm',
  'rmSync',
  'rmdir',
  'rmdirSync',
  'unlink',
  'unlinkSync',
  'rename',
  'renameSync',
  'cp',
  'cpSync',
  'copyFile',
  'copyFileSync',
  'chmod',
  'chmodSync',
  'chown',
  'chownSync',
  'truncate',
  'truncateSync',
  'symlink',
  'symlinkSync',
  'link',
  'linkSync',
  'utimes',
  'utimesSync',
  'openSync',
  'createWriteStream',
])

export const DB_HELPER_IDENTIFIERS = new Set([
  'createTestDb',
  'describeEachProvider',
  'openDb',
  'testDatabase',
  'eachProvider',
  'createSqliteTestDb',
  'createPostgresqlTestDb',
])

export const BANNED_TEST_GLOBAL_IDENTIFIERS = new Set([
  'spyOn',
  'setDefaultTimeout',
  'setSystemTime',
  'useFakeTimers',
])

export const BANNED_PROCESS_METHODS = new Set([
  'chdir',
  'exit',
  'kill',
  'umask',
  'on',
  'once',
  'addListener',
  'off',
  'removeListener',
  'removeAllListeners',
  'setMaxListeners',
])

export const MUTABLE_GLOBAL_ROOTS = new Set([
  'globalThis',
  'global',
  'Date',
  'Math',
  'console',
  'Bun',
  'fetch',
])

export const MUTABLE_PROTOTYPE_ROOTS = new Set([
  'Object',
  'Array',
  'String',
  'Number',
  'Boolean',
  'Function',
  'Promise',
  'Error',
  'Map',
  'Set',
  'RegExp',
])

export const ASSIGNMENT_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
])

export function unwrapExpr(expr: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isNonNullExpression(expr)
  ) {
    expr = expr.expression
  }
  return expr
}

export function isProcessEnvExpr(expr: ts.Expression): boolean {
  const node = unwrapExpr(expr)
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'process' &&
    node.name.text === 'env'
  )
}

export function isProcessStreamExpr(expr: ts.Expression): boolean {
  const node = unwrapExpr(expr)
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'process' &&
    (node.name.text === 'stdout' || node.name.text === 'stderr')
  )
}

export function isMutableGlobalObjectExpr(expr: ts.Expression): boolean {
  const node = unwrapExpr(expr)
  if (ts.isIdentifier(node) && MUTABLE_GLOBAL_ROOTS.has(node.text)) return true
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    MUTABLE_PROTOTYPE_ROOTS.has(node.expression.text) &&
    node.name.text === 'prototype'
  )
}

export function writeTargetViolation(target: ts.Expression): string | null {
  const node = unwrapExpr(target)
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const base = unwrapExpr(node.expression)
    if (isProcessEnvExpr(base)) return 'process-env-write'
    if (isProcessStreamExpr(base)) return 'process-stream-write'
    if (isMutableGlobalObjectExpr(base)) return `global-write:${base.getText()}`
    if (
      ts.isPropertyAccessExpression(base) &&
      ts.isIdentifier(base.expression) &&
      (base.expression.text === 'globalThis' || base.expression.text === 'global')
    ) {
      return `global-write:${base.expression.text}`
    }
  }
  if (ts.isIdentifier(node) && node.text === 'fetch') return 'global-write:fetch'
  return null
}

function isLoopbackBunServeCall(node: ts.CallExpression): boolean {
  if (node.arguments.length !== 1) return false
  const arg = unwrapExpr(node.arguments[0]!)
  if (!ts.isObjectLiteralExpression(arg)) return false
  let hasLoopbackHost = false
  let hasPortProp = false
  for (const prop of arg.properties) {
    if (ts.isSpreadAssignment(prop)) return false
    if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue
    if (ts.isComputedPropertyName(prop.name)) return false
    const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
    if (key === 'unix') return false
    if (key === 'hostname') {
      if (!ts.isPropertyAssignment(prop)) return false
      const val = unwrapExpr(prop.initializer)
      if (
        (ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val)) &&
        (val.text === '127.0.0.1' || val.text === 'localhost')
      ) {
        hasLoopbackHost = true
      } else {
        return false
      }
    } else if (key === 'port') {
      if (!ts.isPropertyAssignment(prop)) return false
      const val = unwrapExpr(prop.initializer)
      if (
        (ts.isNumericLiteral(val) && Number(val.text) === 0) ||
        ((ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val)) && val.text === '0')
      ) {
        hasPortProp = true
      } else {
        return false
      }
    }
  }
  return hasLoopbackHost && hasPortProp
}

export function makeBackendImportResolver(repoRoot: string) {
  const cache = new Map<string, string | null>()
  return (fromRelPath: string, specifier: string): string | null => {
    const key = `${fromRelPath}\0${specifier}`
    if (cache.has(key)) return cache.get(key)!
    let base: string | null = null
    if (specifier.startsWith('@/')) {
      base = `packages/backend/src/${specifier.slice(2)}`
    } else if (specifier.startsWith('./') || specifier.startsWith('../')) {
      base = posix.normalize(posix.join(posix.dirname(fromRelPath), specifier))
    } else {
      cache.set(key, null)
      return null
    }
    if (!base.startsWith('packages/backend/tests/') && !base.startsWith('packages/backend/src/')) {
      cache.set(key, null)
      return null
    }
    const trimmedJs = base.endsWith('.js') ? base.slice(0, -3) : base
    for (const candidate of [
      base,
      `${trimmedJs}.ts`,
      `${trimmedJs}.tsx`,
      `${base}/index.ts`,
      `${base}/index.tsx`,
    ]) {
      const abs = resolve(repoRoot, candidate)
      if (existsSync(abs) && statSync(abs).isFile()) {
        cache.set(key, candidate)
        return candidate
      }
    }
    cache.set(key, null)
    return null
  }
}

export interface SharedBatchFileAnalysis {
  violations: string[]
  valueImports: string[]
  usesCorpus: boolean
}

function isExactSqliteOnlyProviderOption(expr: ts.Expression): boolean {
  const obj = unwrapExpr(expr)
  if (
    !ts.isObjectLiteralExpression(obj) ||
    obj.properties.length === 0 ||
    obj.properties.length > 2
  ) {
    return false
  }
  let hasSqliteProviders = false
  let hasResetBetweenTestsFalse = false
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop) || ts.isComputedPropertyName(prop.name)) return false
    const keyName =
      ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
    if (keyName === 'providers') {
      if (hasSqliteProviders) return false
      const arr = unwrapExpr(prop.initializer)
      if (!ts.isArrayLiteralExpression(arr) || arr.elements.length !== 1) return false
      const only = unwrapExpr(arr.elements[0]!)
      if (
        !(
          (ts.isStringLiteral(only) || ts.isNoSubstitutionTemplateLiteral(only)) &&
          only.text === 'sqlite'
        )
      ) {
        return false
      }
      hasSqliteProviders = true
    } else if (keyName === 'resetBetweenTests') {
      if (hasResetBetweenTestsFalse) return false
      const val = unwrapExpr(prop.initializer)
      if (val.kind !== ts.SyntaxKind.FalseKeyword) return false
      hasResetBetweenTestsFalse = true
    } else {
      return false
    }
  }
  return hasSqliteProviders
}

function isScopedEnvSpecifier(
  relPath: string,
  spec: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
): boolean {
  const resolved = resolveImport(relPath, spec)
  if (resolved === SCOPED_ENV_HELPER_FILE) return true
  return /(?:^|\/)scopedEnv(?:\.ts)?$/.test(spec)
}

function isScopedSpySpecifier(
  relPath: string,
  spec: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
): boolean {
  const resolved = resolveImport(relPath, spec)
  if (resolved === SCOPED_SPY_HELPER_FILE) return true
  return /(?:^|\/)scopedSpy(?:\.ts)?$/.test(spec)
}

function isScopedRouteRegistrySpecifier(
  relPath: string,
  spec: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
): boolean {
  const resolved = resolveImport(relPath, spec)
  if (resolved === SCOPED_ROUTE_REGISTRY_HELPER_FILE) return true
  return /(?:^|\/)scopedRouteRegistry(?:\.ts)?$/.test(spec)
}

function isScopedLoggerSpecifier(
  relPath: string,
  spec: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
): boolean {
  const resolved = resolveImport(relPath, spec)
  if (resolved === SCOPED_LOGGER_HELPER_FILE) return true
  return /(?:^|\/)scopedLogger(?:\.ts)?$/.test(spec)
}

function isMinDefaultTimeoutSpecifier(
  relPath: string,
  spec: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
): boolean {
  const resolved = resolveImport(relPath, spec)
  if (resolved === MIN_DEFAULT_TIMEOUT_HELPER_FILE) return true
  return /(?:^|\/)minDefaultTimeout(?:\.ts)?$/.test(spec)
}

function getCalleeKind(
  call: ts.CallExpression,
): 'describe' | 'test' | 'beforeEach' | 'afterEach' | 'beforeAll' | 'afterAll' | null {
  const expr = unwrapExpr(call.expression)
  if (ts.isIdentifier(expr)) {
    if (
      expr.text === 'describe' ||
      expr.text === 'describeEachProvider' ||
      expr.text === 'describeEachProviderHttpApplication'
    ) {
      return 'describe'
    }
    if (expr.text === 'test' || expr.text === 'it') return 'test'
    if (expr.text === 'beforeEach') return 'beforeEach'
    if (expr.text === 'afterEach') return 'afterEach'
    if (expr.text === 'beforeAll') return 'beforeAll'
    if (expr.text === 'afterAll') return 'afterAll'
    return null
  }
  if (ts.isCallExpression(expr)) {
    return getCalleeKind(expr)
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const base = unwrapExpr(expr.expression)
    const prop = expr.name.text
    if (ts.isIdentifier(base)) {
      if (base.text === 'describe' && prop !== 'concurrent') return 'describe'
      if ((base.text === 'test' || base.text === 'it') && prop !== 'concurrent') return 'test'
    }
    if (ts.isCallExpression(base)) {
      return getCalleeKind(base)
    }
  }
  return null
}

function isModuleOrDescribeBody(node: ts.Node): boolean {
  let curr: ts.Node | undefined = node.parent
  while (curr) {
    if (ts.isSourceFile(curr)) return true
    if (
      ts.isArrowFunction(curr) ||
      ts.isFunctionExpression(curr) ||
      ts.isFunctionDeclaration(curr) ||
      ts.isMethodDeclaration(curr)
    ) {
      if (
        (ts.isArrowFunction(curr) || ts.isFunctionExpression(curr)) &&
        curr.parent &&
        ts.isCallExpression(curr.parent) &&
        getCalleeKind(curr.parent) === 'describe'
      ) {
        return true
      }
      return false
    }
    curr = curr.parent
  }
  return false
}

function validateScopedEnvKeyExpr(expr: ts.Expression | undefined, violations: Set<string>): void {
  if (!expr) {
    violations.add('scoped-env:missing-key')
    return
  }
  const unwrapped = unwrapExpr(expr)
  if (!ts.isStringLiteral(unwrapped) && !ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    violations.add('scoped-env:non-literal-key')
    return
  }
  if (unwrapped.text.length === 0 || isReservedScopedEnvKey(unwrapped.text)) {
    violations.add(`scoped-env:reserved-key:${unwrapped.text}`)
  }
}

function validateScopedEnvPatchExpr(
  expr: ts.Expression | undefined,
  violations: Set<string>,
): void {
  if (!expr) {
    violations.add('scoped-env:missing-patch')
    return
  }
  const unwrapped = unwrapExpr(expr)
  if (!ts.isObjectLiteralExpression(unwrapped)) {
    violations.add('scoped-env:dynamic-patch')
    return
  }
  for (const prop of unwrapped.properties) {
    if (ts.isSpreadAssignment(prop)) {
      violations.add('scoped-env:patch-spread')
      continue
    }
    if (ts.isPropertyAssignment(prop)) {
      if (ts.isComputedPropertyName(prop.name)) {
        violations.add('scoped-env:non-literal-key')
        continue
      }
      const key =
        ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
      if (!key) {
        violations.add('scoped-env:non-literal-key')
      } else if (isReservedScopedEnvKey(key)) {
        violations.add(`scoped-env:reserved-key:${key}`)
      }
      continue
    }
    if (ts.isShorthandPropertyAssignment(prop)) {
      const key = prop.name.text
      if (isReservedScopedEnvKey(key)) {
        violations.add(`scoped-env:reserved-key:${key}`)
      }
      continue
    }
    violations.add('scoped-env:invalid-patch-member')
  }
}

function validateScopedEnvUsage(
  relPath: string,
  source: ts.SourceFile,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  violations: Set<string>,
): void {
  const useScopedEnvNames = new Set<string>()
  const withScopedEnvNames = new Set<string>()
  let importsScopedEnv = false
  let hasConcurrent = false

  // Pass 1: collect imports of scopedEnv and detect `.concurrent` calls.
  const scanImportsAndConcurrent = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      const isTypeOnly =
        Boolean(clause?.isTypeOnly) ||
        Boolean(
          clause &&
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly),
        )
      if (!isTypeOnly && isScopedEnvSpecifier(relPath, node.moduleSpecifier.text, resolveImport)) {
        importsScopedEnv = true
        if (clause?.name) violations.add('scoped-env:default-import-disallowed')
        if (clause?.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            violations.add('scoped-env:namespace-import-disallowed')
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue
              const orig = (el.propertyName ?? el.name).text
              const local = el.name.text
              if (orig === 'useScopedEnv') useScopedEnvNames.add(local)
              else if (orig === 'withScopedEnv') withScopedEnvNames.add(local)
              else if (
                orig === 'isReservedScopedEnvKey' ||
                orig === 'SCOPED_ENV_RESERVED_PREFIXES' ||
                orig === 'SCOPED_ENV_RESERVED_KEYS'
              ) {
                // Pure read-only constants / predicate — zero process.env mutation.
              } else violations.add(`scoped-env:banned-import-symbol:${orig}`)
            }
          }
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly &&
      isScopedEnvSpecifier(relPath, node.moduleSpecifier.text, resolveImport)
    ) {
      violations.add('scoped-env:reexport-disallowed')
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments.length >= 1
    ) {
      const arg = unwrapExpr(node.arguments[0]!)
      if (
        (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
        isScopedEnvSpecifier(relPath, arg.text, resolveImport)
      ) {
        violations.add('scoped-env:dynamic-import-disallowed')
      }
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === 'concurrent') {
      const base = unwrapExpr(node.expression)
      if (
        ts.isIdentifier(base) &&
        (base.text === 'test' || base.text === 'it' || base.text === 'describe')
      ) {
        hasConcurrent = true
      }
    }
    ts.forEachChild(node, scanImportsAndConcurrent)
  }
  scanImportsAndConcurrent(source)

  if (!importsScopedEnv) return
  if (hasConcurrent) violations.add('scoped-env:concurrent-disallowed')

  // Pass 2: collect declared `const <handle> = useScopedEnv()` bindings and top-level/describe local helpers.
  const handleNames = new Set<string>()
  const handleDeclIdNodes = new Set<ts.Identifier>()
  const localHelpers = new Map<
    string,
    { node: ts.FunctionLikeDeclaration; exported: boolean; mutatesEnv: boolean }
  >()
  const helperDeclIdNodes = new Set<ts.Identifier>()

  const registerLocalHelper = (
    name: ts.Identifier,
    fn: ts.FunctionLikeDeclaration,
    exported: boolean,
  ) => {
    if (!localHelpers.has(name.text)) {
      localHelpers.set(name.text, { node: fn, exported, mutatesEnv: false })
      helperDeclIdNodes.add(name)
    }
  }

  const collectBindings = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && isModuleOrDescribeBody(node)) {
      const exported = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      registerLocalHelper(node.name, node, exported)
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isModuleOrDescribeBody(node.parent.parent)
    ) {
      const init = unwrapExpr(node.initializer)
      if (
        ts.isCallExpression(init) &&
        ts.isIdentifier(unwrapExpr(init.expression)) &&
        useScopedEnvNames.has((unwrapExpr(init.expression) as ts.Identifier).text)
      ) {
        const declList = node.parent
        const isConst =
          ts.isVariableDeclarationList(declList) &&
          (declList.flags & ts.NodeFlags.Const) === ts.NodeFlags.Const
        if (!isConst || init.arguments.length !== 0) {
          violations.add('scoped-env:invalid-useScopedEnv-declaration')
        } else {
          if (handleNames.has(node.name.text)) {
            violations.add('scoped-env:duplicate-handle-name')
          }
          handleNames.add(node.name.text)
          handleDeclIdNodes.add(node.name)
        }
      } else if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        const stmt = node.parent.parent
        const exported = Boolean(
          ts.isVariableStatement(stmt) &&
          stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
        )
        registerLocalHelper(node.name, init, exported)
      }
    }
    ts.forEachChild(node, collectBindings)
  }
  collectBindings(source)

  // Classify the immediate execution scope of any AST node.
  type ExecScope =
    | { kind: 'allowed-hook-or-test' }
    | { kind: 'disallowed' }
    | { kind: 'local-helper'; helperName: string }

  const helperNodeToName = new Map<ts.FunctionLikeDeclaration, string>()
  for (const [name, info] of localHelpers) helperNodeToName.set(info.node, name)

  const classifyExecScope = (node: ts.Node): ExecScope => {
    let curr: ts.Node | undefined = node.parent
    while (curr) {
      if (
        ts.isArrowFunction(curr) ||
        ts.isFunctionExpression(curr) ||
        ts.isFunctionDeclaration(curr) ||
        ts.isMethodDeclaration(curr)
      ) {
        const helperName = helperNodeToName.get(curr)
        if (helperName !== undefined) {
          return { kind: 'local-helper', helperName }
        }
        if (
          (ts.isArrowFunction(curr) || ts.isFunctionExpression(curr)) &&
          curr.parent &&
          ts.isCallExpression(curr.parent)
        ) {
          const calleeKind = getCalleeKind(curr.parent)
          if (calleeKind === 'test' || calleeKind === 'beforeEach' || calleeKind === 'afterEach') {
            return { kind: 'allowed-hook-or-test' }
          }
          if (
            calleeKind === 'beforeAll' ||
            calleeKind === 'afterAll' ||
            calleeKind === 'describe'
          ) {
            return { kind: 'disallowed' }
          }
        }
      }
      if (ts.isSourceFile(curr)) return { kind: 'disallowed' }
      curr = curr.parent
    }
    return { kind: 'disallowed' }
  }

  const isImportOrTypeIdentifier = (id: ts.Identifier): boolean => {
    const p = id.parent
    if (!p) return false
    if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return true
    if (ts.isPropertyAccessExpression(p) && p.name === id) return true
    if (ts.isPropertyAssignment(p) && p.name === id) return true
    if (ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p) || ts.isQualifiedName(p)) return true
    return false
  }

  // Pass 3: validate all references to useScopedEnv, withScopedEnv, and handle names,
  // and build local helper call graph.
  const helperCallers = new Map<string, Set<ExecScope>>()
  const escapedHelpers = new Set<string>()

  const checkUsage = (node: ts.Node) => {
    if (ts.isIdentifier(node) && !isImportOrTypeIdentifier(node)) {
      if (useScopedEnvNames.has(node.text)) {
        const parent = node.parent
        const grand = parent?.parent
        const isValidDeclCall =
          parent &&
          ts.isCallExpression(parent) &&
          parent.expression === node &&
          parent.arguments.length === 0 &&
          grand &&
          ts.isVariableDeclaration(grand) &&
          grand.initializer === parent &&
          ts.isIdentifier(grand.name) &&
          handleDeclIdNodes.has(grand.name)
        if (!isValidDeclCall) {
          violations.add('scoped-env:useScopedEnv-invalid-call')
        }
      } else if (withScopedEnvNames.has(node.text)) {
        const parent = node.parent
        if (!parent || !ts.isCallExpression(parent) || parent.expression !== node) {
          violations.add('scoped-env:withScopedEnv-escape')
        } else {
          if (parent.arguments.length !== 2) {
            violations.add('scoped-env:withScopedEnv-arity')
          }
          validateScopedEnvPatchExpr(parent.arguments[0], violations)
          const scope = classifyExecScope(parent)
          if (scope.kind === 'disallowed') {
            violations.add('scoped-env:disallowed-scope')
          } else if (scope.kind === 'local-helper') {
            localHelpers.get(scope.helperName)!.mutatesEnv = true
          }
        }
      } else if (handleNames.has(node.text) && !handleDeclIdNodes.has(node)) {
        const parent = node.parent
        const grand = parent?.parent
        if (
          !parent ||
          !ts.isPropertyAccessExpression(parent) ||
          parent.expression !== node ||
          !grand ||
          !ts.isCallExpression(grand) ||
          grand.expression !== parent
        ) {
          violations.add('scoped-env:handle-escape')
        } else {
          const method = parent.name.text
          if (method === 'set' || method === 'unset') {
            validateScopedEnvKeyExpr(grand.arguments[0], violations)
          } else if (method === 'apply') {
            validateScopedEnvPatchExpr(grand.arguments[0], violations)
          } else if (method === 'restore') {
            // idempotent restore allowed in allowed scopes or local helpers
          } else {
            violations.add(`scoped-env:unknown-method:${method}`)
          }
          const scope = classifyExecScope(grand)
          if (scope.kind === 'disallowed') {
            violations.add('scoped-env:disallowed-scope')
          } else if (scope.kind === 'local-helper') {
            localHelpers.get(scope.helperName)!.mutatesEnv = true
          }
        }
      } else if (localHelpers.has(node.text) && !helperDeclIdNodes.has(node)) {
        const parent = node.parent
        if (parent && ts.isCallExpression(parent) && parent.expression === node) {
          const scope = classifyExecScope(parent)
          let set = helperCallers.get(node.text)
          if (!set) {
            set = new Set()
            helperCallers.set(node.text, set)
          }
          set.add(scope)
        } else if (
          parent &&
          ts.isCallExpression(parent) &&
          parent.arguments[0] === node &&
          (getCalleeKind(parent) === 'beforeEach' || getCalleeKind(parent) === 'afterEach')
        ) {
          let set = helperCallers.get(node.text)
          if (!set) {
            set = new Set()
            helperCallers.set(node.text, set)
          }
          set.add({ kind: 'allowed-hook-or-test' })
        } else {
          escapedHelpers.add(node.text)
        }
      }
    }
    ts.forEachChild(node, checkUsage)
  }
  checkUsage(source)

  // Propagate `mutatesEnv` backwards across local helpers and fail-closed on disallowed/escaped callers.
  let changed = true
  while (changed) {
    changed = false
    for (const [calleeName, info] of localHelpers) {
      if (!info.mutatesEnv) continue
      const callers = helperCallers.get(calleeName)
      if (!callers) continue
      for (const caller of callers) {
        if (caller.kind === 'local-helper') {
          const callerInfo = localHelpers.get(caller.helperName)
          if (callerInfo && !callerInfo.mutatesEnv) {
            callerInfo.mutatesEnv = true
            changed = true
          }
        }
      }
    }
  }

  for (const [name, info] of localHelpers) {
    if (!info.mutatesEnv) continue
    if (info.exported || escapedHelpers.has(name)) {
      violations.add('scoped-env:helper-escape')
      continue
    }
    const callers = helperCallers.get(name)
    if (!callers || callers.size === 0) {
      violations.add('scoped-env:uncalled-mutating-helper')
      continue
    }
    for (const caller of callers) {
      if (caller.kind === 'disallowed') {
        violations.add('scoped-env:disallowed-scope')
      }
    }
  }
}

function validateScopedSpyUsage(
  relPath: string,
  source: ts.SourceFile,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  violations: Set<string>,
): void {
  const useScopedSpyNames = new Set<string>()
  const withScopedSpyNames = new Set<string>()
  let importsScopedSpy = false
  let hasConcurrent = false

  const scanImportsAndConcurrent = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      const isTypeOnly =
        Boolean(clause?.isTypeOnly) ||
        Boolean(
          clause &&
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly),
        )
      if (!isTypeOnly && isScopedSpySpecifier(relPath, node.moduleSpecifier.text, resolveImport)) {
        importsScopedSpy = true
        if (clause?.name) violations.add('scoped-spy:default-import-disallowed')
        if (clause?.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            violations.add('scoped-spy:namespace-import-disallowed')
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue
              const orig = (el.propertyName ?? el.name).text
              const local = el.name.text
              if (orig === 'useScopedSpy') useScopedSpyNames.add(local)
              else if (orig === 'withScopedSpy') withScopedSpyNames.add(local)
              else violations.add(`scoped-spy:banned-import-symbol:${orig}`)
            }
          }
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly &&
      isScopedSpySpecifier(relPath, node.moduleSpecifier.text, resolveImport)
    ) {
      violations.add('scoped-spy:reexport-disallowed')
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments.length >= 1
    ) {
      const arg = unwrapExpr(node.arguments[0]!)
      if (
        (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
        isScopedSpySpecifier(relPath, arg.text, resolveImport)
      ) {
        violations.add('scoped-spy:dynamic-import-disallowed')
      }
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === 'concurrent') {
      const base = unwrapExpr(node.expression)
      if (
        ts.isIdentifier(base) &&
        (base.text === 'test' || base.text === 'it' || base.text === 'describe')
      ) {
        hasConcurrent = true
      }
    }
    ts.forEachChild(node, scanImportsAndConcurrent)
  }
  scanImportsAndConcurrent(source)

  if (!importsScopedSpy) return
  if (hasConcurrent) violations.add('scoped-spy:concurrent-disallowed')

  const topHandleNames = new Set<string>()
  const handleDeclIdNodes = new Set<ts.Identifier>()
  const localHandleScopes = new Map<string, ts.Node>()
  const localHelpers = new Map<
    string,
    { node: ts.FunctionLikeDeclaration; exported: boolean; mutatesSpy: boolean }
  >()
  const helperDeclIdNodes = new Set<ts.Identifier>()

  const registerLocalHelper = (
    name: ts.Identifier,
    fn: ts.FunctionLikeDeclaration,
    exported: boolean,
  ) => {
    if (!localHelpers.has(name.text)) {
      localHelpers.set(name.text, { node: fn, exported, mutatesSpy: false })
      helperDeclIdNodes.add(name)
    }
  }

  const collectBindings = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && isModuleOrDescribeBody(node)) {
      const exported = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      registerLocalHelper(node.name, node, exported)
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpr(node.initializer)
      const inModuleOrDescribe = isModuleOrDescribeBody(node.parent.parent)
      if (
        ts.isCallExpression(init) &&
        ts.isIdentifier(unwrapExpr(init.expression)) &&
        useScopedSpyNames.has((unwrapExpr(init.expression) as ts.Identifier).text)
      ) {
        const declList = node.parent
        const isConst =
          ts.isVariableDeclarationList(declList) &&
          (declList.flags & ts.NodeFlags.Const) === ts.NodeFlags.Const
        if (!isConst || init.arguments.length !== 0) {
          violations.add('scoped-spy:invalid-useScopedSpy-declaration')
        } else if (inModuleOrDescribe) {
          if (topHandleNames.has(node.name.text)) {
            violations.add('scoped-spy:duplicate-handle-name')
          }
          topHandleNames.add(node.name.text)
          handleDeclIdNodes.add(node.name)
        } else {
          localHandleScopes.set(node.name.text, node.parent.parent)
          handleDeclIdNodes.add(node.name)
        }
      } else if (
        inModuleOrDescribe &&
        (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
      ) {
        const stmt = node.parent.parent
        const exported = Boolean(
          ts.isVariableStatement(stmt) &&
          stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
        )
        registerLocalHelper(node.name, init, exported)
      }
    }
    ts.forEachChild(node, collectBindings)
  }
  collectBindings(source)

  type ExecScope =
    | { kind: 'allowed-hook-or-test' }
    | { kind: 'disallowed' }
    | { kind: 'local-helper'; helperName: string }

  const helperNodeToName = new Map<ts.FunctionLikeDeclaration, string>()
  for (const [name, info] of localHelpers) helperNodeToName.set(info.node, name)

  const classifyExecScope = (node: ts.Node): ExecScope => {
    let curr: ts.Node | undefined = node.parent
    while (curr) {
      if (
        ts.isArrowFunction(curr) ||
        ts.isFunctionExpression(curr) ||
        ts.isFunctionDeclaration(curr) ||
        ts.isMethodDeclaration(curr)
      ) {
        const helperName = helperNodeToName.get(curr)
        if (helperName !== undefined) return { kind: 'local-helper', helperName }
        if (
          (ts.isArrowFunction(curr) || ts.isFunctionExpression(curr)) &&
          curr.parent &&
          ts.isCallExpression(curr.parent)
        ) {
          const calleeKind = getCalleeKind(curr.parent)
          if (calleeKind === 'test' || calleeKind === 'beforeEach' || calleeKind === 'afterEach') {
            return { kind: 'allowed-hook-or-test' }
          }
          if (
            calleeKind === 'beforeAll' ||
            calleeKind === 'afterAll' ||
            calleeKind === 'describe'
          ) {
            return { kind: 'disallowed' }
          }
        }
      }
      if (ts.isSourceFile(curr)) return { kind: 'disallowed' }
      curr = curr.parent
    }
    return { kind: 'disallowed' }
  }

  const isImportOrTypeIdentifier = (id: ts.Identifier): boolean => {
    const p = id.parent
    if (!p) return false
    if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return true
    if (ts.isPropertyAccessExpression(p) && p.name === id) return true
    if (ts.isPropertyAssignment(p) && p.name === id) return true
    if (ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p) || ts.isQualifiedName(p)) return true
    return false
  }

  const helperCallers = new Map<string, Set<ExecScope>>()
  const escapedHelpers = new Set<string>()
  const allHandleNames = new Set([...topHandleNames, ...localHandleScopes.keys()])

  const checkUsage = (node: ts.Node) => {
    if (ts.isIdentifier(node) && !isImportOrTypeIdentifier(node)) {
      if (useScopedSpyNames.has(node.text)) {
        const parent = node.parent
        const grand = parent?.parent
        const isDeclCall =
          parent &&
          ts.isCallExpression(parent) &&
          parent.expression === node &&
          parent.arguments.length === 0 &&
          grand &&
          ts.isVariableDeclaration(grand) &&
          grand.initializer === parent &&
          ts.isIdentifier(grand.name) &&
          handleDeclIdNodes.has(grand.name)
        const isChainedCall =
          parent &&
          ts.isCallExpression(parent) &&
          parent.expression === node &&
          parent.arguments.length === 0 &&
          grand &&
          ts.isPropertyAccessExpression(grand) &&
          grand.expression === parent &&
          (grand.name.text === 'spy' || grand.name.text === 'restore') &&
          grand.parent &&
          ts.isCallExpression(grand.parent) &&
          grand.parent.expression === grand
        if (isDeclCall) {
          if (!isModuleOrDescribeBody(grand.parent.parent)) {
            const scope = classifyExecScope(parent)
            if (scope.kind === 'disallowed') violations.add('scoped-spy:disallowed-scope')
            else if (scope.kind === 'local-helper')
              localHelpers.get(scope.helperName)!.mutatesSpy = true
          }
        } else if (isChainedCall) {
          const scope = classifyExecScope(parent)
          if (scope.kind === 'disallowed') violations.add('scoped-spy:disallowed-scope')
          else if (scope.kind === 'local-helper')
            localHelpers.get(scope.helperName)!.mutatesSpy = true
        } else {
          violations.add('scoped-spy:useScopedSpy-invalid-call')
        }
      } else if (withScopedSpyNames.has(node.text)) {
        const parent = node.parent
        if (!parent || !ts.isCallExpression(parent) || parent.expression !== node) {
          violations.add('scoped-spy:withScopedSpy-escape')
        } else {
          if (parent.arguments.length !== 1) violations.add('scoped-spy:withScopedSpy-arity')
          const scope = classifyExecScope(parent)
          if (scope.kind === 'disallowed') violations.add('scoped-spy:disallowed-scope')
          else if (scope.kind === 'local-helper')
            localHelpers.get(scope.helperName)!.mutatesSpy = true
        }
      } else if (allHandleNames.has(node.text) && !handleDeclIdNodes.has(node)) {
        const parent = node.parent
        const grand = parent?.parent
        if (
          !parent ||
          !ts.isPropertyAccessExpression(parent) ||
          parent.expression !== node ||
          !grand ||
          !ts.isCallExpression(grand) ||
          grand.expression !== parent
        ) {
          violations.add('scoped-spy:handle-escape')
        } else {
          const method = parent.name.text
          if (method !== 'spy' && method !== 'restore') {
            violations.add(`scoped-spy:unknown-method:${method}`)
          }
          const scope = classifyExecScope(grand)
          if (scope.kind === 'disallowed') violations.add('scoped-spy:disallowed-scope')
          else if (scope.kind === 'local-helper')
            localHelpers.get(scope.helperName)!.mutatesSpy = true
        }
      } else if (localHelpers.has(node.text) && !helperDeclIdNodes.has(node)) {
        const parent = node.parent
        if (parent && ts.isCallExpression(parent) && parent.expression === node) {
          const scope = classifyExecScope(parent)
          let set = helperCallers.get(node.text)
          if (!set) {
            set = new Set()
            helperCallers.set(node.text, set)
          }
          set.add(scope)
        } else if (
          parent &&
          ts.isCallExpression(parent) &&
          parent.arguments[0] === node &&
          (getCalleeKind(parent) === 'beforeEach' || getCalleeKind(parent) === 'afterEach')
        ) {
          let set = helperCallers.get(node.text)
          if (!set) {
            set = new Set()
            helperCallers.set(node.text, set)
          }
          set.add({ kind: 'allowed-hook-or-test' })
        } else {
          escapedHelpers.add(node.text)
        }
      }
    }
    ts.forEachChild(node, checkUsage)
  }
  checkUsage(source)

  let changed = true
  while (changed) {
    changed = false
    for (const [calleeName, info] of localHelpers) {
      if (!info.mutatesSpy) continue
      const callers = helperCallers.get(calleeName)
      if (!callers) continue
      for (const caller of callers) {
        if (caller.kind === 'local-helper') {
          const callerInfo = localHelpers.get(caller.helperName)
          if (callerInfo && !callerInfo.mutatesSpy) {
            callerInfo.mutatesSpy = true
            changed = true
          }
        }
      }
    }
  }

  for (const [name, info] of localHelpers) {
    if (!info.mutatesSpy) continue
    if (info.exported || escapedHelpers.has(name)) {
      violations.add('scoped-spy:helper-escape')
      continue
    }
    const callers = helperCallers.get(name)
    if (!callers || callers.size === 0) {
      violations.add('scoped-spy:uncalled-mutating-helper')
      continue
    }
    for (const caller of callers) {
      if (caller.kind === 'disallowed') violations.add('scoped-spy:disallowed-scope')
    }
  }
}

function validateScopedRouteRegistryUsage(
  relPath: string,
  source: ts.SourceFile,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  violations: Set<string>,
): void {
  const useNames = new Set<string>()
  const withNames = new Set<string>()
  let importsHelper = false
  let hasConcurrent = false

  const scanImportsAndConcurrent = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      const isTypeOnly =
        Boolean(clause?.isTypeOnly) ||
        Boolean(
          clause &&
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly),
        )
      if (
        !isTypeOnly &&
        isScopedRouteRegistrySpecifier(relPath, node.moduleSpecifier.text, resolveImport)
      ) {
        importsHelper = true
        if (clause?.name) violations.add('scoped-route-registry:default-import-disallowed')
        if (clause?.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            violations.add('scoped-route-registry:namespace-import-disallowed')
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue
              const orig = (el.propertyName ?? el.name).text
              const local = el.name.text
              if (orig === 'useScopedRouteRegistry') useNames.add(local)
              else if (orig === 'withScopedRouteRegistry') withNames.add(local)
              else violations.add(`scoped-route-registry:banned-import-symbol:${orig}`)
            }
          }
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly &&
      isScopedRouteRegistrySpecifier(relPath, node.moduleSpecifier.text, resolveImport)
    ) {
      violations.add('scoped-route-registry:reexport-disallowed')
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments.length >= 1
    ) {
      const arg = unwrapExpr(node.arguments[0]!)
      if (
        (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
        isScopedRouteRegistrySpecifier(relPath, arg.text, resolveImport)
      ) {
        violations.add('scoped-route-registry:dynamic-import-disallowed')
      }
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === 'concurrent') {
      const base = unwrapExpr(node.expression)
      if (
        ts.isIdentifier(base) &&
        (base.text === 'test' || base.text === 'it' || base.text === 'describe')
      ) {
        hasConcurrent = true
      }
    }
    ts.forEachChild(node, scanImportsAndConcurrent)
  }
  scanImportsAndConcurrent(source)

  if (!importsHelper) return
  if (hasConcurrent) violations.add('scoped-route-registry:concurrent-disallowed')

  const handleNames = new Set<string>()
  const handleDeclIdNodes = new Set<ts.Identifier>()
  const localHelpers = new Map<
    string,
    { node: ts.FunctionLikeDeclaration; exported: boolean; mutatesRoutes: boolean }
  >()
  const helperDeclIdNodes = new Set<ts.Identifier>()

  const registerLocalHelper = (
    name: ts.Identifier,
    fn: ts.FunctionLikeDeclaration,
    exported: boolean,
  ) => {
    if (!localHelpers.has(name.text)) {
      localHelpers.set(name.text, { node: fn, exported, mutatesRoutes: false })
      helperDeclIdNodes.add(name)
    }
  }

  const collectBindings = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && isModuleOrDescribeBody(node)) {
      const exported = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      registerLocalHelper(node.name, node, exported)
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpr(node.initializer)
      if (
        ts.isCallExpression(init) &&
        ts.isIdentifier(unwrapExpr(init.expression)) &&
        useNames.has((unwrapExpr(init.expression) as ts.Identifier).text)
      ) {
        const declList = node.parent
        const isConst =
          ts.isVariableDeclarationList(declList) &&
          (declList.flags & ts.NodeFlags.Const) === ts.NodeFlags.Const
        if (!isConst || init.arguments.length > 1) {
          violations.add('scoped-route-registry:invalid-useScopedRouteRegistry-declaration')
        } else {
          handleNames.add(node.name.text)
          handleDeclIdNodes.add(node.name)
        }
      } else if (
        isModuleOrDescribeBody(node.parent.parent) &&
        (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
      ) {
        const stmt = node.parent.parent
        const exported = Boolean(
          ts.isVariableStatement(stmt) &&
          stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
        )
        registerLocalHelper(node.name, init, exported)
      }
    }
    ts.forEachChild(node, collectBindings)
  }
  collectBindings(source)

  type ExecScope =
    | { kind: 'allowed-hook-or-test' }
    | { kind: 'disallowed' }
    | { kind: 'local-helper'; helperName: string }

  const helperNodeToName = new Map<ts.FunctionLikeDeclaration, string>()
  for (const [name, info] of localHelpers) helperNodeToName.set(info.node, name)

  const classifyExecScope = (node: ts.Node): ExecScope => {
    let curr: ts.Node | undefined = node.parent
    while (curr) {
      if (
        ts.isArrowFunction(curr) ||
        ts.isFunctionExpression(curr) ||
        ts.isFunctionDeclaration(curr) ||
        ts.isMethodDeclaration(curr)
      ) {
        const helperName = helperNodeToName.get(curr)
        if (helperName !== undefined) return { kind: 'local-helper', helperName }
        if (
          (ts.isArrowFunction(curr) || ts.isFunctionExpression(curr)) &&
          curr.parent &&
          ts.isCallExpression(curr.parent)
        ) {
          const calleeKind = getCalleeKind(curr.parent)
          if (calleeKind === 'test' || calleeKind === 'beforeEach' || calleeKind === 'afterEach') {
            return { kind: 'allowed-hook-or-test' }
          }
          if (
            calleeKind === 'beforeAll' ||
            calleeKind === 'afterAll' ||
            calleeKind === 'describe'
          ) {
            return { kind: 'disallowed' }
          }
        }
      }
      if (ts.isSourceFile(curr)) return { kind: 'disallowed' }
      curr = curr.parent
    }
    return { kind: 'disallowed' }
  }

  const isImportOrTypeIdentifier = (id: ts.Identifier): boolean => {
    const p = id.parent
    if (!p) return false
    if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return true
    if (ts.isPropertyAccessExpression(p) && p.name === id) return true
    if (ts.isPropertyAssignment(p) && p.name === id) return true
    if (ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p) || ts.isQualifiedName(p)) return true
    return false
  }

  const helperCallers = new Map<string, Set<ExecScope>>()
  const escapedHelpers = new Set<string>()

  const checkUsage = (node: ts.Node) => {
    if (ts.isIdentifier(node) && !isImportOrTypeIdentifier(node)) {
      if (useNames.has(node.text)) {
        const parent = node.parent
        const grand = parent?.parent
        const isCall =
          parent &&
          ts.isCallExpression(parent) &&
          parent.expression === node &&
          parent.arguments.length <= 1
        const isValidContext =
          isCall &&
          grand &&
          (ts.isExpressionStatement(grand) ||
            (ts.isVariableDeclaration(grand) &&
              grand.initializer === parent &&
              ts.isIdentifier(grand.name) &&
              handleDeclIdNodes.has(grand.name)) ||
            (ts.isPropertyAccessExpression(grand) &&
              grand.expression === parent &&
              (grand.name.text === 'registerRoute' ||
                grand.name.text === 'reset' ||
                grand.name.text === 'restore') &&
              grand.parent &&
              ts.isCallExpression(grand.parent) &&
              grand.parent.expression === grand))
        if (!isValidContext) {
          violations.add('scoped-route-registry:useScopedRouteRegistry-invalid-call')
        } else {
          const scope = classifyExecScope(parent)
          if (scope.kind === 'disallowed') violations.add('scoped-route-registry:disallowed-scope')
          else if (scope.kind === 'local-helper')
            localHelpers.get(scope.helperName)!.mutatesRoutes = true
        }
      } else if (withNames.has(node.text)) {
        const parent = node.parent
        if (!parent || !ts.isCallExpression(parent) || parent.expression !== node) {
          violations.add('scoped-route-registry:withScopedRouteRegistry-escape')
        } else {
          if (parent.arguments.length < 1 || parent.arguments.length > 2) {
            violations.add('scoped-route-registry:withScopedRouteRegistry-arity')
          }
          const scope = classifyExecScope(parent)
          if (scope.kind === 'disallowed') violations.add('scoped-route-registry:disallowed-scope')
          else if (scope.kind === 'local-helper')
            localHelpers.get(scope.helperName)!.mutatesRoutes = true
        }
      } else if (handleNames.has(node.text) && !handleDeclIdNodes.has(node)) {
        const parent = node.parent
        const grand = parent?.parent
        if (
          !parent ||
          !ts.isPropertyAccessExpression(parent) ||
          parent.expression !== node ||
          !grand ||
          !ts.isCallExpression(grand) ||
          grand.expression !== parent
        ) {
          violations.add('scoped-route-registry:handle-escape')
        } else {
          const method = parent.name.text
          if (method !== 'registerRoute' && method !== 'reset' && method !== 'restore') {
            violations.add(`scoped-route-registry:unknown-method:${method}`)
          }
          const scope = classifyExecScope(grand)
          if (scope.kind === 'disallowed') violations.add('scoped-route-registry:disallowed-scope')
          else if (scope.kind === 'local-helper')
            localHelpers.get(scope.helperName)!.mutatesRoutes = true
        }
      } else if (localHelpers.has(node.text) && !helperDeclIdNodes.has(node)) {
        const parent = node.parent
        if (parent && ts.isCallExpression(parent) && parent.expression === node) {
          const scope = classifyExecScope(parent)
          let set = helperCallers.get(node.text)
          if (!set) {
            set = new Set()
            helperCallers.set(node.text, set)
          }
          set.add(scope)
        } else if (
          parent &&
          ts.isCallExpression(parent) &&
          parent.arguments[0] === node &&
          (getCalleeKind(parent) === 'beforeEach' || getCalleeKind(parent) === 'afterEach')
        ) {
          let set = helperCallers.get(node.text)
          if (!set) {
            set = new Set()
            helperCallers.set(node.text, set)
          }
          set.add({ kind: 'allowed-hook-or-test' })
        } else {
          escapedHelpers.add(node.text)
        }
      }
    }
    ts.forEachChild(node, checkUsage)
  }
  checkUsage(source)

  let changed = true
  while (changed) {
    changed = false
    for (const [calleeName, info] of localHelpers) {
      if (!info.mutatesRoutes) continue
      const callers = helperCallers.get(calleeName)
      if (!callers) continue
      for (const caller of callers) {
        if (caller.kind === 'local-helper') {
          const callerInfo = localHelpers.get(caller.helperName)
          if (callerInfo && !callerInfo.mutatesRoutes) {
            callerInfo.mutatesRoutes = true
            changed = true
          }
        }
      }
    }
  }

  for (const [name, info] of localHelpers) {
    if (!info.mutatesRoutes) continue
    if (info.exported || escapedHelpers.has(name)) {
      violations.add('scoped-route-registry:helper-escape')
      continue
    }
    const callers = helperCallers.get(name)
    if (!callers || callers.size === 0) {
      violations.add('scoped-route-registry:uncalled-mutating-helper')
      continue
    }
    for (const caller of callers) {
      if (caller.kind === 'disallowed') violations.add('scoped-route-registry:disallowed-scope')
    }
  }
}

function validateScopedLoggerUsage(
  relPath: string,
  source: ts.SourceFile,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  violations: Set<string>,
): void {
  const useNames = new Set<string>()
  const withNames = new Set<string>()
  let importsHelper = false
  let hasConcurrent = false

  const scan = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      const isTypeOnly =
        Boolean(clause?.isTypeOnly) ||
        Boolean(
          clause &&
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly),
        )
      if (
        !isTypeOnly &&
        isScopedLoggerSpecifier(relPath, node.moduleSpecifier.text, resolveImport)
      ) {
        importsHelper = true
        if (clause?.name) violations.add('scoped-logger:default-import-disallowed')
        if (clause?.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            violations.add('scoped-logger:namespace-import-disallowed')
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue
              const orig = (el.propertyName ?? el.name).text
              const local = el.name.text
              if (orig === 'useScopedLogger') useNames.add(local)
              else if (orig === 'withScopedLogger') withNames.add(local)
              else violations.add(`scoped-logger:banned-import-symbol:${orig}`)
            }
          }
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly &&
      isScopedLoggerSpecifier(relPath, node.moduleSpecifier.text, resolveImport)
    ) {
      violations.add('scoped-logger:reexport-disallowed')
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments.length >= 1
    ) {
      const arg = unwrapExpr(node.arguments[0]!)
      if (
        (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
        isScopedLoggerSpecifier(relPath, arg.text, resolveImport)
      ) {
        violations.add('scoped-logger:dynamic-import-disallowed')
      }
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === 'concurrent') {
      const base = unwrapExpr(node.expression)
      if (
        ts.isIdentifier(base) &&
        (base.text === 'test' || base.text === 'it' || base.text === 'describe')
      ) {
        hasConcurrent = true
      }
    }
    ts.forEachChild(node, scan)
  }
  scan(source)

  if (!importsHelper) return
  if (hasConcurrent) violations.add('scoped-logger:concurrent-disallowed')

  const topHandleNames = new Set<string>()
  const localHandleNames = new Set<string>()
  const handleDeclIdNodes = new Set<ts.Identifier>()
  const localHelpers = new Map<
    string,
    { node: ts.FunctionLikeDeclaration; exported: boolean; mutatesLogger: boolean }
  >()
  const helperDeclIdNodes = new Set<ts.Identifier>()

  const registerLocalHelper = (
    name: ts.Identifier,
    fn: ts.FunctionLikeDeclaration,
    exported: boolean,
  ) => {
    if (!localHelpers.has(name.text)) {
      localHelpers.set(name.text, { node: fn, exported, mutatesLogger: false })
      helperDeclIdNodes.add(name)
    }
  }

  const collectBindings = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && isModuleOrDescribeBody(node)) {
      const exported = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      registerLocalHelper(node.name, node, exported)
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpr(node.initializer)
      const inModuleOrDescribe = isModuleOrDescribeBody(node.parent.parent)
      if (
        ts.isCallExpression(init) &&
        ts.isIdentifier(unwrapExpr(init.expression)) &&
        useNames.has((unwrapExpr(init.expression) as ts.Identifier).text)
      ) {
        const declList = node.parent
        const isConst =
          ts.isVariableDeclarationList(declList) &&
          (declList.flags & ts.NodeFlags.Const) === ts.NodeFlags.Const
        if (!isConst || init.arguments.length > 1) {
          violations.add('scoped-logger:invalid-useScopedLogger-declaration')
        } else if (inModuleOrDescribe) {
          if (init.arguments.length > 0) {
            // Top-level/describe-level `useScopedLogger({ reset: true })` would mutate at import time.
            violations.add('scoped-logger:disallowed-scope')
          }
          topHandleNames.add(node.name.text)
          handleDeclIdNodes.add(node.name)
        } else {
          localHandleNames.add(node.name.text)
          handleDeclIdNodes.add(node.name)
        }
      } else if (
        inModuleOrDescribe &&
        (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
      ) {
        const stmt = node.parent.parent
        const exported = Boolean(
          ts.isVariableStatement(stmt) &&
          stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
        )
        registerLocalHelper(node.name, init, exported)
      }
    }
    ts.forEachChild(node, collectBindings)
  }
  collectBindings(source)

  type ExecScope =
    | { kind: 'allowed-hook-or-test' }
    | { kind: 'disallowed' }
    | { kind: 'local-helper'; helperName: string }

  const helperNodeToName = new Map<ts.FunctionLikeDeclaration, string>()
  for (const [name, info] of localHelpers) helperNodeToName.set(info.node, name)

  const classifyExecScope = (node: ts.Node): ExecScope => {
    let curr: ts.Node | undefined = node.parent
    while (curr) {
      if (
        ts.isArrowFunction(curr) ||
        ts.isFunctionExpression(curr) ||
        ts.isFunctionDeclaration(curr) ||
        ts.isMethodDeclaration(curr)
      ) {
        const helperName = helperNodeToName.get(curr)
        if (helperName !== undefined) return { kind: 'local-helper', helperName }
        if (
          (ts.isArrowFunction(curr) || ts.isFunctionExpression(curr)) &&
          curr.parent &&
          ts.isCallExpression(curr.parent)
        ) {
          const calleeKind = getCalleeKind(curr.parent)
          if (calleeKind === 'test' || calleeKind === 'beforeEach' || calleeKind === 'afterEach') {
            return { kind: 'allowed-hook-or-test' }
          }
          if (
            calleeKind === 'beforeAll' ||
            calleeKind === 'afterAll' ||
            calleeKind === 'describe'
          ) {
            return { kind: 'disallowed' }
          }
        }
      }
      if (ts.isSourceFile(curr)) return { kind: 'disallowed' }
      curr = curr.parent
    }
    return { kind: 'disallowed' }
  }

  const isImportOrTypeIdentifier = (id: ts.Identifier): boolean => {
    const p = id.parent
    if (!p) return false
    if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return true
    if (ts.isPropertyAccessExpression(p) && p.name === id) return true
    if (ts.isPropertyAssignment(p) && p.name === id) return true
    if (ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p) || ts.isQualifiedName(p)) return true
    return false
  }

  const allowedMethods = new Set(['configure', 'setStdoutWriter', 'reset', 'restore'])
  const helperCallers = new Map<string, Set<ExecScope>>()
  const escapedHelpers = new Set<string>()

  const checkUsage = (node: ts.Node) => {
    if (ts.isIdentifier(node) && !isImportOrTypeIdentifier(node)) {
      if (useNames.has(node.text)) {
        const parent = node.parent
        const grand = parent?.parent
        const isCall =
          parent &&
          ts.isCallExpression(parent) &&
          parent.expression === node &&
          parent.arguments.length <= 1
        const isTopDecl =
          isCall &&
          grand &&
          ts.isVariableDeclaration(grand) &&
          grand.initializer === parent &&
          ts.isIdentifier(grand.name) &&
          handleDeclIdNodes.has(grand.name) &&
          topHandleNames.has(grand.name.text)
        const isLocalUse =
          isCall &&
          grand &&
          (ts.isExpressionStatement(grand) ||
            (ts.isVariableDeclaration(grand) &&
              grand.initializer === parent &&
              ts.isIdentifier(grand.name) &&
              handleDeclIdNodes.has(grand.name) &&
              localHandleNames.has(grand.name.text)) ||
            (ts.isPropertyAccessExpression(grand) &&
              grand.expression === parent &&
              allowedMethods.has(grand.name.text) &&
              grand.parent &&
              ts.isCallExpression(grand.parent) &&
              grand.parent.expression === grand))
        if (isTopDecl) {
          // Top-level/describe-level handle declaration validated in collectBindings; calls validated below.
        } else if (isLocalUse) {
          const scope = classifyExecScope(parent)
          if (scope.kind === 'disallowed') violations.add('scoped-logger:disallowed-scope')
          else if (scope.kind === 'local-helper') {
            localHelpers.get(scope.helperName)!.mutatesLogger = true
          }
        } else {
          violations.add('scoped-logger:useScopedLogger-invalid-call')
        }
      } else if (withNames.has(node.text)) {
        const parent = node.parent
        if (!parent || !ts.isCallExpression(parent) || parent.expression !== node) {
          violations.add('scoped-logger:withScopedLogger-escape')
        } else {
          if (parent.arguments.length < 1 || parent.arguments.length > 2) {
            violations.add('scoped-logger:withScopedLogger-arity')
          }
          const scope = classifyExecScope(parent)
          if (scope.kind === 'disallowed') violations.add('scoped-logger:disallowed-scope')
          else if (scope.kind === 'local-helper') {
            localHelpers.get(scope.helperName)!.mutatesLogger = true
          }
        }
      } else if (
        (topHandleNames.has(node.text) || localHandleNames.has(node.text)) &&
        !handleDeclIdNodes.has(node)
      ) {
        const parent = node.parent
        const grand = parent?.parent
        if (
          !parent ||
          !ts.isPropertyAccessExpression(parent) ||
          parent.expression !== node ||
          !grand ||
          !ts.isCallExpression(grand) ||
          grand.expression !== parent
        ) {
          violations.add('scoped-logger:handle-escape')
        } else {
          const method = parent.name.text
          if (!allowedMethods.has(method)) {
            violations.add(`scoped-logger:unknown-method:${method}`)
          }
          const scope = classifyExecScope(grand)
          if (scope.kind === 'disallowed') violations.add('scoped-logger:disallowed-scope')
          else if (scope.kind === 'local-helper') {
            localHelpers.get(scope.helperName)!.mutatesLogger = true
          }
        }
      } else if (localHelpers.has(node.text) && !helperDeclIdNodes.has(node)) {
        const parent = node.parent
        if (parent && ts.isCallExpression(parent) && parent.expression === node) {
          const scope = classifyExecScope(parent)
          let set = helperCallers.get(node.text)
          if (!set) {
            set = new Set()
            helperCallers.set(node.text, set)
          }
          set.add(scope)
        } else if (
          parent &&
          ts.isCallExpression(parent) &&
          parent.arguments[0] === node &&
          (getCalleeKind(parent) === 'beforeEach' || getCalleeKind(parent) === 'afterEach')
        ) {
          let set = helperCallers.get(node.text)
          if (!set) {
            set = new Set()
            helperCallers.set(node.text, set)
          }
          set.add({ kind: 'allowed-hook-or-test' })
        } else {
          escapedHelpers.add(node.text)
        }
      }
    }
    ts.forEachChild(node, checkUsage)
  }
  checkUsage(source)

  let changed = true
  while (changed) {
    changed = false
    for (const [calleeName, info] of localHelpers) {
      if (!info.mutatesLogger) continue
      const callers = helperCallers.get(calleeName)
      if (!callers) continue
      for (const caller of callers) {
        if (caller.kind === 'local-helper') {
          const callerInfo = localHelpers.get(caller.helperName)
          if (callerInfo && !callerInfo.mutatesLogger) {
            callerInfo.mutatesLogger = true
            changed = true
          }
        }
      }
    }
  }

  for (const [name, info] of localHelpers) {
    if (!info.mutatesLogger) continue
    if (info.exported || escapedHelpers.has(name)) {
      violations.add('scoped-logger:helper-escape')
      continue
    }
    const callers = helperCallers.get(name)
    if (!callers || callers.size === 0) {
      violations.add('scoped-logger:uncalled-mutating-helper')
      continue
    }
    for (const caller of callers) {
      if (caller.kind === 'disallowed') violations.add('scoped-logger:disallowed-scope')
    }
  }
}

export const MIGRATION_PG_EACH_PROVIDER_BANNED_ENV_NAMES = new Set([
  'AW_TEST_POSTGRESQL_URL',
  'RFC357_DATABASE_URL',
  'RFC359_DATABASE_URL',
])

const DROP_SCHEMA_RE = /\bDROP\s+SCHEMA\b/i

function isBannedGitConfigFlagLiteral(text: string): boolean {
  return (
    text === '--global' ||
    text === '--system' ||
    text.startsWith('--global=') ||
    text.startsWith('--system=')
  )
}

function checkGitArgsArrayForBannedFlags(
  expr: ts.Expression | undefined,
  violations: Set<string>,
): void {
  if (!expr) return
  const unwrapped = unwrapExpr(expr)
  if (!ts.isArrayLiteralExpression(unwrapped)) return
  for (const elem of unwrapped.elements) {
    if (ts.isSpreadElement(elem)) continue
    const item = unwrapExpr(elem)
    if (
      (ts.isStringLiteral(item) || ts.isNoSubstitutionTemplateLiteral(item)) &&
      isBannedGitConfigFlagLiteral(item.text)
    ) {
      violations.add(`banned-git-flag:${item.text}`)
    }
  }
}

function extractBunSpawnSyncGitCmdArray(node: ts.CallExpression): ts.ArrayLiteralExpression | null {
  if (node.arguments.length < 1) return null
  const first = unwrapExpr(node.arguments[0]!)
  let cmdExpr: ts.Expression | undefined
  if (ts.isArrayLiteralExpression(first)) {
    cmdExpr = first
  } else if (ts.isObjectLiteralExpression(first)) {
    for (const prop of first.properties) {
      if (ts.isSpreadAssignment(prop)) return null
      if (ts.isPropertyAssignment(prop)) {
        const key =
          ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
        if (key === 'cmd') {
          cmdExpr = unwrapExpr(prop.initializer)
          break
        }
      }
    }
  }
  if (!cmdExpr || !ts.isArrayLiteralExpression(cmdExpr) || cmdExpr.elements.length === 0) {
    return null
  }
  const head = cmdExpr.elements[0]!
  if (ts.isSpreadElement(head)) return null
  const headExpr = unwrapExpr(head)
  if (
    (ts.isStringLiteral(headExpr) || ts.isNoSubstitutionTemplateLiteral(headExpr)) &&
    headExpr.text === 'git'
  ) {
    return cmdExpr
  }
  return null
}

export interface ExtractedImportFact {
  readonly spec: string
  readonly resolved: string | null
  readonly hasDefault: boolean
  readonly isNamedImports: boolean
  readonly namedOrigNames: readonly string[]
  readonly isMinDefaultTimeout: boolean
}

export interface ExtractedExportFact {
  readonly spec: string
  readonly resolved: string | null
  readonly allElementsTypeOnly: boolean
  readonly isNamedExports: boolean
  readonly namedOrigNames: readonly string[]
  readonly isMinDefaultTimeout: boolean
}

export interface ExtractedDynamicImportFact {
  readonly spec: string
  readonly isMinDefaultTimeout: boolean
}

export interface ExtractedGitChildProcCallFact {
  readonly name: string
  readonly isGitCmd: boolean
  readonly bannedGitFlags: readonly string[]
}

export type DescribeEachProviderOverrideKind = 'spread' | 'computed' | 'providers' | 'dynamic'

/**
 * RFC-704 T2a: Pool-agnostic single-pass AST facts extracted once per `(relPath, text)`.
 * All 8 batch purity analyzers and `usesPostgresqlTransitively` derive their pool-specific
 * verdicts strictly from these raw facts, guaranteeing byte-for-byte identical violations
 * without re-walking every file up to 8 times per pool sync / invariant run.
 */
export interface FilePurityFacts {
  readonly text: string
  readonly imports: readonly ExtractedImportFact[]
  readonly exports: readonly ExtractedExportFact[]
  readonly dynamicImportSpecs: readonly ExtractedDynamicImportFact[]
  readonly usesCorpus: boolean
  readonly calledIdentifiers: readonly string[]
  readonly testGlobalMemberCalls: readonly string[]
  readonly bannedProcessCalls: readonly string[]
  readonly bunIoProps: readonly string[]
  readonly bunServeHasLoopback: boolean
  readonly bunServeHasNonLoopback: boolean
  readonly hasStopMethodCall: boolean
  readonly bunSpawnSyncHasNonGit: boolean
  readonly bunSpawnSyncHasGit: boolean
  readonly bunSpawnSyncBannedGitFlags: readonly string[]
  readonly fsWriteMemberCalls: readonly string[]
  readonly globalIoCalls: readonly string[]
  readonly objectReflectEnvWrites: readonly string[]
  readonly objectReflectStreamWrites: readonly string[]
  readonly objectReflectGlobalWrites: readonly string[]
  readonly hasProcessStreamWrite: boolean
  readonly describeEachProviderOverrides: readonly DescribeEachProviderOverrideKind[]
  readonly gitChildProcImportViolations: readonly string[]
  readonly gitChildProcCalls: readonly ExtractedGitChildProcCallFact[]
  readonly gitChildProcEscapes: readonly string[]
  readonly bannedGitFlagLiterals: readonly string[]
  readonly hasDropSchemaLiteral: boolean
  readonly bannedPgEnvHits: readonly string[]
  readonly newExpressions: readonly string[]
  readonly writeViolations: readonly string[]
  readonly scopedEnvViolations: readonly string[]
  readonly scopedSpyViolations: readonly string[]
  readonly scopedRouteRegistryViolations: readonly string[]
  readonly scopedLoggerViolations: readonly string[]
}

const EMPTY_STRING_ARRAY: readonly string[] = []

function hasNonTypeOnlyImportOrExportMemberMatch(
  isNamed: boolean,
  namedOrigNames: readonly string[],
  targetSymbols: ReadonlySet<string>,
): boolean {
  if (!isNamed) return true
  for (const orig of namedOrigNames) {
    if (targetSymbols.has(orig)) return true
  }
  return false
}

export function extractFilePurityFacts(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  factsCache?: Map<string, FilePurityFacts>,
): FilePurityFacts {
  const cached = factsCache?.get(relPath)
  if (cached && cached.text === text) return cached

  const source = parseCachedSourceFile(relPath, text)
  const isTestSide = relPath.startsWith('packages/backend/tests/')
  const imports: ExtractedImportFact[] = []
  const exportsList: ExtractedExportFact[] = []
  const dynamicImportSpecs: ExtractedDynamicImportFact[] = []
  const fsNamespaceAliases = new Set<string>(['fs', 'fsPromises'])
  const gitChildProcNames = new Set<string>()
  const gitChildProcImportIds = new Set<ts.Identifier>()
  const gitChildProcImportViolations = new Set<string>()
  const gitChildProcCalls: ExtractedGitChildProcCallFact[] = []

  const calledIdentifiers = new Set<string>()
  const testGlobalMemberCalls = new Set<string>()
  const bannedProcessCalls = new Set<string>()
  const bunIoProps = new Set<string>()
  let bunServeHasLoopback = false
  let bunServeHasNonLoopback = false
  let hasStopMethodCall = false
  let bunSpawnSyncHasNonGit = false
  let bunSpawnSyncHasGit = false
  const bunSpawnSyncBannedGitFlags = new Set<string>()
  const fsWriteMemberCalls = new Set<string>()
  const globalIoCalls = new Set<string>()
  const objectReflectEnvWrites = new Set<string>()
  const objectReflectStreamWrites = new Set<string>()
  const objectReflectGlobalWrites = new Set<string>()
  let hasProcessStreamWrite = false
  const describeEachProviderOverrides = new Set<DescribeEachProviderOverrideKind>()
  const bannedGitFlagLiterals = new Set<string>()
  let hasDropSchemaLiteral = false
  const bannedPgEnvHits = new Set<string>()
  const newExpressions = new Set<string>()
  const writeViolations = new Set<string>()
  let usesCorpus = false

  let touchesScopedEnv = false
  let touchesScopedSpy = false
  let touchesScopedRouteRegistry = false
  let touchesScopedLogger = false

  const checkScopedSpec = (spec: string) => {
    if (!isTestSide) return
    if (!touchesScopedEnv && isScopedEnvSpecifier(relPath, spec, resolveImport)) {
      touchesScopedEnv = true
    }
    if (!touchesScopedSpy && isScopedSpySpecifier(relPath, spec, resolveImport)) {
      touchesScopedSpy = true
    }
    if (
      !touchesScopedRouteRegistry &&
      isScopedRouteRegistrySpecifier(relPath, spec, resolveImport)
    ) {
      touchesScopedRouteRegistry = true
    }
    if (!touchesScopedLogger && isScopedLoggerSpecifier(relPath, spec, resolveImport)) {
      touchesScopedLogger = true
    }
  }

  const checkRawTextFragment = (raw: string) => {
    if (DROP_SCHEMA_RE.test(raw)) {
      hasDropSchemaLiteral = true
    }
    for (const envName of MIGRATION_PG_EACH_PROVIDER_BANNED_ENV_NAMES) {
      if (raw.includes(envName)) bannedPgEnvHits.add(envName)
    }
  }

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      let isTypeOnly = Boolean(clause?.isTypeOnly)
      if (
        !isTypeOnly &&
        clause &&
        !clause.name &&
        clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every((el) => el.isTypeOnly)
      ) {
        isTypeOnly = true
      }
      if (!isTypeOnly) {
        const spec = node.moduleSpecifier.text
        const resolved = resolveImport(relPath, spec)
        const hasDefault = Boolean(clause?.name)
        const isNamedImports = Boolean(
          clause?.namedBindings && ts.isNamedImports(clause.namedBindings),
        )
        const namedOrigNames: string[] = []
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue
            namedOrigNames.push((el.propertyName ?? el.name).text)
          }
        }
        imports.push({
          spec,
          resolved,
          hasDefault,
          isNamedImports,
          namedOrigNames,
          isMinDefaultTimeout:
            isTestSide && isMinDefaultTimeoutSpecifier(relPath, spec, resolveImport),
        })
        checkScopedSpec(spec)
        if (
          spec === 'node:fs' ||
          spec === 'fs' ||
          spec === 'node:fs/promises' ||
          spec === 'fs/promises'
        ) {
          if (clause?.name) fsNamespaceAliases.add(clause.name.text)
          if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
            fsNamespaceAliases.add(clause.namedBindings.name.text)
          }
        }
        if (isTestSide && (spec === 'node:child_process' || spec === 'child_process')) {
          if (clause?.name) gitChildProcImportViolations.add('banned-child-process-import:default')
          if (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)) {
            gitChildProcImportViolations.add('banned-child-process-import:namespace')
          } else {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue
              const orig = (el.propertyName ?? el.name).text
              if (orig === 'execFileSync' || orig === 'spawnSync') {
                gitChildProcNames.add(el.name.text)
                gitChildProcImportIds.add(el.name)
              } else {
                gitChildProcImportViolations.add(`banned-child-process-import:${orig}`)
              }
            }
          }
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly
    ) {
      const spec = node.moduleSpecifier.text
      const isNamedExports = Boolean(node.exportClause && ts.isNamedExports(node.exportClause))
      const allElementsTypeOnly = Boolean(
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly),
      )
      const namedOrigNames: string[] = []
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          if (el.isTypeOnly) continue
          namedOrigNames.push((el.propertyName ?? el.name).text)
        }
      }
      exportsList.push({
        spec,
        resolved: resolveImport(relPath, spec),
        allElementsTypeOnly,
        isNamedExports,
        namedOrigNames,
        isMinDefaultTimeout:
          isTestSide && isMinDefaultTimeoutSpecifier(relPath, spec, resolveImport),
      })
      checkScopedSpec(spec)
    } else if (ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require')) &&
        node.arguments.length >= 1
      ) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
          dynamicImportSpecs.push({
            spec: arg.text,
            isMinDefaultTimeout:
              isTestSide && isMinDefaultTimeoutSpecifier(relPath, arg.text, resolveImport),
          })
          checkScopedSpec(arg.text)
        }
      }
      if (ts.isIdentifier(expr)) {
        const idName = expr.text
        calledIdentifiers.add(idName)
        if (SHARED_CORPUS_HELPER_CALLEES.has(idName)) usesCorpus = true
        if (isTestSide && gitChildProcNames.has(idName)) {
          const firstArg = node.arguments[0] ? unwrapExpr(node.arguments[0]) : undefined
          const isGitCmd =
            firstArg !== undefined &&
            (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) &&
            firstArg.text === 'git'
          const flags = new Set<string>()
          if (isGitCmd) checkGitArgsArrayForBannedFlags(node.arguments[1], flags)
          gitChildProcCalls.push({
            name: idName,
            isGitCmd,
            bannedGitFlags: flags.size > 0 ? [...flags] : EMPTY_STRING_ARRAY,
          })
        }
        if (idName === 'describeEachProvider' && node.arguments.length >= 3) {
          const third = unwrapExpr(node.arguments[2]!)
          if (isExactSqliteOnlyProviderOption(third)) {
            // Safe SQLite-only option literal.
          } else if (ts.isObjectLiteralExpression(third)) {
            for (const p of third.properties) {
              if (ts.isSpreadAssignment(p)) describeEachProviderOverrides.add('spread')
              else if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
                if (ts.isComputedPropertyName(p.name)) describeEachProviderOverrides.add('computed')
                else {
                  const key =
                    ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null
                  if (key === 'providers') describeEachProviderOverrides.add('providers')
                }
              }
            }
          } else {
            describeEachProviderOverrides.add('dynamic')
          }
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const recv = unwrapExpr(expr.expression)
        const prop = expr.name.text
        if (isTestSide && prop === 'stop') {
          hasStopMethodCall = true
        }
        if (ts.isIdentifier(recv)) {
          if (
            (recv.text === 'mock' && prop === 'module') ||
            ((recv.text === 'jest' || recv.text === 'vi') &&
              (prop === 'mock' ||
                prop === 'spyOn' ||
                prop === 'useFakeTimers' ||
                prop === 'setSystemTime' ||
                prop === 'stubEnv' ||
                prop === 'stubGlobal')) ||
            (recv.text === 'expect' && prop === 'extend')
          ) {
            testGlobalMemberCalls.add(`${recv.text}.${prop}`)
          }
          if (recv.text === 'process' && BANNED_PROCESS_METHODS.has(prop)) {
            bannedProcessCalls.add(prop)
          }
          if (
            recv.text === 'Bun' &&
            (prop === 'write' ||
              prop === 'spawn' ||
              prop === 'spawnSync' ||
              prop === 'serve' ||
              prop === 'sleep')
          ) {
            bunIoProps.add(prop)
            if (isTestSide && prop === 'serve') {
              if (isLoopbackBunServeCall(node)) bunServeHasLoopback = true
              else bunServeHasNonLoopback = true
            }
            if (isTestSide && prop === 'spawnSync') {
              const gitCmdArr = extractBunSpawnSyncGitCmdArray(node)
              if (!gitCmdArr) {
                bunSpawnSyncHasNonGit = true
              } else {
                bunSpawnSyncHasGit = true
                checkGitArgsArrayForBannedFlags(gitCmdArr, bunSpawnSyncBannedGitFlags)
              }
            }
          }
          if (fsNamespaceAliases.has(recv.text) && FS_WRITE_NAMES.has(prop)) {
            fsWriteMemberCalls.add(`${recv.text}.${prop}`)
          }
          if (
            (recv.text === 'globalThis' || recv.text === 'global') &&
            (prop === 'fetch' || prop === 'setTimeout' || prop === 'setInterval')
          ) {
            globalIoCalls.add(`${recv.text}.${prop}`)
          }
          if (
            (recv.text === 'Object' &&
              (prop === 'assign' || prop === 'defineProperty' || prop === 'defineProperties')) ||
            (recv.text === 'Reflect' && (prop === 'set' || prop === 'deleteProperty'))
          ) {
            const firstArg = node.arguments[0]
            if (firstArg) {
              if (isProcessEnvExpr(firstArg)) objectReflectEnvWrites.add(`${recv.text}.${prop}`)
              else if (isProcessStreamExpr(firstArg))
                objectReflectStreamWrites.add(`${recv.text}.${prop}`)
              else if (isMutableGlobalObjectExpr(firstArg))
                objectReflectGlobalWrites.add(`${recv.text}.${prop}`)
            }
          }
        } else if (isProcessStreamExpr(recv) && prop === 'write') {
          hasProcessStreamWrite = true
        } else if (
          ts.isPropertyAccessExpression(recv) &&
          ts.isIdentifier(recv.expression) &&
          fsNamespaceAliases.has(recv.expression.text) &&
          recv.name.text === 'promises' &&
          FS_WRITE_NAMES.has(prop)
        ) {
          fsWriteMemberCalls.add(`${recv.expression.text}.promises.${prop}`)
        }
      }
    } else if (isTestSide && ts.isPropertyAccessExpression(node)) {
      if (
        isProcessEnvExpr(node.expression) &&
        MIGRATION_PG_EACH_PROVIDER_BANNED_ENV_NAMES.has(node.name.text)
      ) {
        bannedPgEnvHits.add(node.name.text)
      }
    } else if (
      isTestSide &&
      (ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node))
    ) {
      checkRawTextFragment(node.text)
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        isBannedGitConfigFlagLiteral(node.text)
      ) {
        bannedGitFlagLiterals.add(node.text)
      }
    } else if (ts.isNewExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        ts.isIdentifier(expr) &&
        (expr.text === 'SQL' || expr.text === 'WebSocket' || expr.text === 'Worker')
      ) {
        newExpressions.add(expr.text)
      }
    } else if (ts.isBinaryExpression(node) && ASSIGNMENT_OPS.has(node.operatorToken.kind)) {
      const hit = writeTargetViolation(node.left)
      if (hit) writeViolations.add(hit)
    } else if (ts.isDeleteExpression(node)) {
      const hit = writeTargetViolation(node.expression)
      if (hit) writeViolations.add(hit)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)

  const gitChildProcEscapes = new Set<string>()
  if (isTestSide && gitChildProcNames.size > 0) {
    const checkChildProcEscapes = (node: ts.Node) => {
      if (
        ts.isIdentifier(node) &&
        gitChildProcNames.has(node.text) &&
        !gitChildProcImportIds.has(node)
      ) {
        const p = node.parent
        const isDirectCall = Boolean(p && ts.isCallExpression(p) && p.expression === node)
        const isImportOrProp = Boolean(
          p &&
          (ts.isImportSpecifier(p) ||
            (ts.isPropertyAccessExpression(p) && p.name === node) ||
            (ts.isPropertyAssignment(p) && p.name === node) ||
            ts.isTypeReferenceNode(p) ||
            ts.isTypeQueryNode(p)),
        )
        if (!isDirectCall && !isImportOrProp) {
          gitChildProcEscapes.add(`banned-child-process-escape:${node.text}`)
        }
      }
      ts.forEachChild(node, checkChildProcEscapes)
    }
    checkChildProcEscapes(source)
  }

  let scopedEnvViolations = EMPTY_STRING_ARRAY
  let scopedSpyViolations = EMPTY_STRING_ARRAY
  let scopedRouteRegistryViolations = EMPTY_STRING_ARRAY
  let scopedLoggerViolations = EMPTY_STRING_ARRAY
  if (
    isTestSide &&
    relPath !== SCOPED_ENV_HELPER_FILE &&
    relPath !== SCOPED_SPY_HELPER_FILE &&
    relPath !== SCOPED_ROUTE_REGISTRY_HELPER_FILE &&
    relPath !== SCOPED_LOGGER_HELPER_FILE
  ) {
    if (touchesScopedEnv) {
      const set = new Set<string>()
      validateScopedEnvUsage(relPath, source, resolveImport, set)
      if (set.size > 0) scopedEnvViolations = [...set]
    }
    if (touchesScopedSpy) {
      const set = new Set<string>()
      validateScopedSpyUsage(relPath, source, resolveImport, set)
      if (set.size > 0) scopedSpyViolations = [...set]
    }
    if (touchesScopedRouteRegistry) {
      const set = new Set<string>()
      validateScopedRouteRegistryUsage(relPath, source, resolveImport, set)
      if (set.size > 0) scopedRouteRegistryViolations = [...set]
    }
    if (touchesScopedLogger) {
      const set = new Set<string>()
      validateScopedLoggerUsage(relPath, source, resolveImport, set)
      if (set.size > 0) scopedLoggerViolations = [...set]
    }
  }

  const facts: FilePurityFacts = {
    text,
    imports,
    exports: exportsList,
    dynamicImportSpecs,
    usesCorpus,
    calledIdentifiers: [...calledIdentifiers],
    testGlobalMemberCalls: [...testGlobalMemberCalls],
    bannedProcessCalls: [...bannedProcessCalls],
    bunIoProps: [...bunIoProps],
    bunServeHasLoopback,
    bunServeHasNonLoopback,
    hasStopMethodCall,
    bunSpawnSyncHasNonGit,
    bunSpawnSyncHasGit,
    bunSpawnSyncBannedGitFlags: [...bunSpawnSyncBannedGitFlags],
    fsWriteMemberCalls: [...fsWriteMemberCalls],
    globalIoCalls: [...globalIoCalls],
    objectReflectEnvWrites: [...objectReflectEnvWrites],
    objectReflectStreamWrites: [...objectReflectStreamWrites],
    objectReflectGlobalWrites: [...objectReflectGlobalWrites],
    hasProcessStreamWrite,
    describeEachProviderOverrides: [...describeEachProviderOverrides],
    gitChildProcImportViolations: [...gitChildProcImportViolations],
    gitChildProcCalls,
    gitChildProcEscapes: [...gitChildProcEscapes],
    bannedGitFlagLiterals: [...bannedGitFlagLiterals],
    hasDropSchemaLiteral,
    bannedPgEnvHits: [...bannedPgEnvHits],
    newExpressions: [...newExpressions],
    writeViolations: [...writeViolations],
    scopedEnvViolations,
    scopedSpyViolations,
    scopedRouteRegistryViolations,
    scopedLoggerViolations,
  }
  factsCache?.set(relPath, facts)
  return facts
}

function addAll(target: Set<string>, items: readonly string[]): void {
  for (const item of items) target.add(item)
}

export function analyzeSharedBatchPurity(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  factsCache?: Map<string, FilePurityFacts>,
): SharedBatchFileAnalysis {
  if (
    relPath === SCOPED_ENV_HELPER_FILE ||
    relPath === SCOPED_SPY_HELPER_FILE ||
    relPath === SCOPED_ROUTE_REGISTRY_HELPER_FILE ||
    relPath === SCOPED_LOGGER_HELPER_FILE
  ) {
    return { violations: [], valueImports: [], usesCorpus: false }
  }
  const checkIoVectors = !SHARED_BATCH_AUDITED_READONLY_LEAVES.has(relPath)
  const facts = extractFilePurityFacts(relPath, text, resolveImport, factsCache)
  const violations = new Set<string>()
  const valueImports = new Set<string>()

  if (MUTABLE_SINGLETON_FILES.has(relPath)) {
    violations.add(`mutable-singleton:${relPath}`)
  }

  const recordSpec = (spec: string, resolved: string | null) => {
    const allowInMemoryCatalogSqlite =
      relPath === 'packages/backend/src/platform/persistence/schema/history/catalog.ts' &&
      spec === 'bun:sqlite'
    if (!allowInMemoryCatalogSqlite && BANNED_SHARED_BATCH_IMPORTS.has(spec)) {
      violations.add(`banned-import:${spec}`)
      return
    }
    if (resolved) valueImports.add(resolved)
  }

  for (const imp of facts.imports) {
    if (
      imp.resolved === 'packages/backend/src/platform/logging/logger.ts' &&
      hasNonTypeOnlyImportOrExportMemberMatch(
        imp.isNamedImports,
        imp.namedOrigNames,
        LOGGER_MUTATOR_SYMBOLS,
      )
    ) {
      violations.add('mutable-singleton:logger-mutator')
    }
    if (
      imp.resolved === 'packages/backend/src/bootstrap/persistenceSchema.ts' &&
      hasNonTypeOnlyImportOrExportMemberMatch(
        imp.isNamedImports,
        imp.namedOrigNames,
        PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS,
      )
    ) {
      violations.add('mutable-singleton:persistenceSchema-mutator')
    }
    if (
      imp.resolved === 'packages/backend/src/platform/persistence/schema/history/artifacts.ts' &&
      hasNonTypeOnlyImportOrExportMemberMatch(
        imp.isNamedImports,
        imp.namedOrigNames,
        HISTORY_ARTIFACTS_WRITER_SYMBOLS,
      )
    ) {
      violations.add('fs-write-import:history-artifacts-writer')
    }
    if (
      imp.resolved === 'packages/backend/src/platform/persistence/schema/history/catalog.ts' &&
      hasNonTypeOnlyImportOrExportMemberMatch(
        imp.isNamedImports,
        imp.namedOrigNames,
        HISTORY_CATALOG_DB_SYMBOLS,
      )
    ) {
      violations.add('banned-import:history-catalog-db')
    }
    recordSpec(imp.spec, imp.resolved)
    if (
      checkIoVectors &&
      imp.isNamedImports &&
      (imp.spec === 'node:fs' ||
        imp.spec === 'fs' ||
        imp.spec === 'node:fs/promises' ||
        imp.spec === 'fs/promises')
    ) {
      for (const orig of imp.namedOrigNames) {
        if (FS_WRITE_NAMES.has(orig)) violations.add(`fs-write-import:${orig}`)
      }
    }
  }

  for (const exp of facts.exports) {
    if (exp.allElementsTypeOnly) continue
    if (
      exp.resolved === 'packages/backend/src/bootstrap/persistenceSchema.ts' &&
      hasNonTypeOnlyImportOrExportMemberMatch(
        exp.isNamedExports,
        exp.namedOrigNames,
        PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS,
      )
    ) {
      violations.add('mutable-singleton:persistenceSchema-mutator')
    }
    if (
      exp.resolved === 'packages/backend/src/platform/persistence/schema/history/artifacts.ts' &&
      hasNonTypeOnlyImportOrExportMemberMatch(
        exp.isNamedExports,
        exp.namedOrigNames,
        HISTORY_ARTIFACTS_WRITER_SYMBOLS,
      )
    ) {
      violations.add('fs-write-import:history-artifacts-writer')
    }
    if (
      exp.resolved === 'packages/backend/src/platform/persistence/schema/history/catalog.ts' &&
      hasNonTypeOnlyImportOrExportMemberMatch(
        exp.isNamedExports,
        exp.namedOrigNames,
        HISTORY_CATALOG_DB_SYMBOLS,
      )
    ) {
      violations.add('banned-import:history-catalog-db')
    }
    recordSpec(exp.spec, exp.resolved)
  }

  for (const dyn of facts.dynamicImportSpecs) {
    recordSpec(dyn.spec, resolveImport(relPath, dyn.spec))
  }

  for (const name of facts.calledIdentifiers) {
    if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(name)) violations.add(`test-global:${name}`)
    if (checkIoVectors) {
      if (FS_WRITE_NAMES.has(name)) violations.add(`fs-write:${name}`)
      else if (DB_HELPER_IDENTIFIERS.has(name)) violations.add(`db-helper:${name}`)
      else if (name === 'fetch') violations.add('network:fetch')
      else if (name === 'setInterval' || name === 'setTimeout') violations.add(`timer:${name}`)
    }
  }
  for (const call of facts.testGlobalMemberCalls) violations.add(`test-global:${call}`)
  for (const prop of facts.bannedProcessCalls) violations.add(`process-call:process.${prop}`)
  if (checkIoVectors) {
    for (const prop of facts.bunIoProps) violations.add(`bun-io:Bun.${prop}`)
    for (const call of facts.fsWriteMemberCalls) violations.add(`fs-write:${call}`)
    for (const call of facts.globalIoCalls) violations.add(`global-io:${call}`)
    for (const ctor of facts.newExpressions) {
      if (ctor === 'WebSocket' || ctor === 'Worker') violations.add(`network-worker:new ${ctor}`)
    }
  }
  for (const w of facts.objectReflectEnvWrites) violations.add(`process-env-write:${w}`)
  for (const w of facts.objectReflectStreamWrites) violations.add(`process-stream-write:${w}`)
  for (const w of facts.objectReflectGlobalWrites) violations.add(`global-write:${w}`)
  if (facts.hasProcessStreamWrite) violations.add('process-stream-write')
  addAll(violations, facts.writeViolations)

  if (relPath.startsWith('packages/backend/tests/')) {
    addAll(violations, facts.scopedEnvViolations)
    addAll(violations, facts.scopedSpyViolations)
    addAll(violations, facts.scopedRouteRegistryViolations)
    addAll(violations, facts.scopedLoggerViolations)
  }

  return {
    violations: [...violations].sort((a, b) => a.localeCompare(b)),
    valueImports: [...valueImports].sort((a, b) => a.localeCompare(b)),
    usesCorpus: facts.usesCorpus,
  }
}

export function collectTransitiveSharedBatchPurity(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<string, SharedBatchFileAnalysis>,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; usesCorpus: boolean } {
  const visited = new Set<string>()
  const queue = [entryRelPath]
  const violations: string[] = []
  let usesCorpus = false
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    let result = analysisCache?.get(current)
    if (!result) {
      const text = readSource(current)
      if (text === null) continue
      result = analyzeSharedBatchPurity(current, text, resolveImport, factsCache)
      analysisCache?.set(current, result)
    }
    if (result.usesCorpus) usesCorpus = true
    for (const violation of result.violations) violations.push(`${current} -> ${violation}`)
    for (const next of result.valueImports) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return { violations: violations.sort((a, b) => a.localeCompare(b)), usesCorpus }
}

export const SQLITE_MIGRATION_BATCH_FILENAME_RE =
  /^packages\/backend\/tests\/migration-\d{4}[^/]*\.test\.ts$/

export const SQLITE_MIGRATION_AUDITED_SUPPORT_FILES = new Set([
  'packages/backend/tests/migration-freeze.ts',
  'packages/backend/src/db/client.ts',
  'packages/backend/src/platform/logging/logger.ts',
  'packages/backend/src/bootstrap/persistenceHead.ts',
  'packages/backend/src/platform/persistence/sqliteWriteRetry.ts',
  'packages/backend/src/platform/persistence/postgresqlSerializationRetry.ts',
])

export const BANNED_SQLITE_MIGRATION_IMPORTS = new Set([
  'pg',
  'pg-pool',
  'drizzle-orm/node-postgres',
  'node:child_process',
  'child_process',
  'node:http',
  'http',
  'node:https',
  'https',
  'node:net',
  'net',
  'node:dgram',
  'dgram',
  'node:tls',
  'tls',
  'node:worker_threads',
  'worker_threads',
  'node:cluster',
  'cluster',
])

export const BANNED_SQLITE_MIGRATION_PG_HELPERS = new Set([
  'describeEachProvider',
  'createPostgresqlTestDb',
  'describeV1Providers',
  'describeV2Providers',
  'describeV3Providers',
  'describeV3CrossProvider',
  'describeQ3PhaseBoundary',
  'describeQ3PhaseBoundaries',
  'describeRfc398Postgresql',
])

export function analyzeSqliteMigrationBatchPurity(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; valueImports: string[] } {
  if (relPath === SCOPED_ENV_HELPER_FILE || relPath === SCOPED_SPY_HELPER_FILE) {
    return { violations: [], valueImports: [] }
  }
  const isAuditedSupport = SQLITE_MIGRATION_AUDITED_SUPPORT_FILES.has(relPath)
  const facts = extractFilePurityFacts(relPath, text, resolveImport, factsCache)
  const violations = new Set<string>()
  const valueImports = new Set<string>()

  if (MUTABLE_SINGLETON_FILES.has(relPath) && !isAuditedSupport) {
    violations.add(`mutable-singleton:${relPath}`)
  }

  const recordSpec = (spec: string, resolved: string | null) => {
    if (BANNED_SQLITE_MIGRATION_IMPORTS.has(spec)) {
      violations.add(`banned-import:${spec}`)
      return
    }
    if (resolved) valueImports.add(resolved)
  }

  for (const imp of facts.imports) {
    if (
      imp.resolved === 'packages/backend/src/platform/logging/logger.ts' &&
      hasNonTypeOnlyImportOrExportMemberMatch(
        imp.isNamedImports,
        imp.namedOrigNames,
        LOGGER_MUTATOR_SYMBOLS,
      )
    ) {
      violations.add('mutable-singleton:logger-mutator')
    }
    if (
      imp.resolved === 'packages/backend/src/bootstrap/persistenceSchema.ts' &&
      hasNonTypeOnlyImportOrExportMemberMatch(
        imp.isNamedImports,
        imp.namedOrigNames,
        PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS,
      )
    ) {
      violations.add('mutable-singleton:persistenceSchema-mutator')
    }
    if (
      imp.resolved === 'packages/backend/src/platform/persistence/schema/history/artifacts.ts' &&
      hasNonTypeOnlyImportOrExportMemberMatch(
        imp.isNamedImports,
        imp.namedOrigNames,
        HISTORY_ARTIFACTS_WRITER_SYMBOLS,
      )
    ) {
      violations.add('fs-write-import:history-artifacts-writer')
    }
    recordSpec(imp.spec, imp.resolved)
  }

  for (const exp of facts.exports) {
    if (exp.allElementsTypeOnly) continue
    if (
      exp.resolved === 'packages/backend/src/platform/logging/logger.ts' &&
      hasNonTypeOnlyImportOrExportMemberMatch(
        exp.isNamedExports,
        exp.namedOrigNames,
        LOGGER_MUTATOR_SYMBOLS,
      )
    ) {
      violations.add('mutable-singleton:logger-mutator')
    }
    if (
      exp.resolved === 'packages/backend/src/bootstrap/persistenceSchema.ts' &&
      hasNonTypeOnlyImportOrExportMemberMatch(
        exp.isNamedExports,
        exp.namedOrigNames,
        PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS,
      )
    ) {
      violations.add('mutable-singleton:persistenceSchema-mutator')
    }
    if (
      exp.resolved === 'packages/backend/src/platform/persistence/schema/history/artifacts.ts' &&
      hasNonTypeOnlyImportOrExportMemberMatch(
        exp.isNamedExports,
        exp.namedOrigNames,
        HISTORY_ARTIFACTS_WRITER_SYMBOLS,
      )
    ) {
      violations.add('fs-write-import:history-artifacts-writer')
    }
    recordSpec(exp.spec, exp.resolved)
  }

  for (const dyn of facts.dynamicImportSpecs) {
    recordSpec(dyn.spec, resolveImport(relPath, dyn.spec))
  }

  for (const name of facts.calledIdentifiers) {
    if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(name)) violations.add(`test-global:${name}`)
    if (BANNED_SQLITE_MIGRATION_PG_HELPERS.has(name)) violations.add(`pg-helper:${name}`)
    if (!isAuditedSupport && name === 'fetch') violations.add('network:fetch')
  }
  for (const call of facts.testGlobalMemberCalls) violations.add(`test-global:${call}`)
  for (const prop of facts.bannedProcessCalls) violations.add(`process-call:process.${prop}`)
  for (const prop of facts.bunIoProps) {
    if (prop === 'spawn' || prop === 'spawnSync' || prop === 'serve') {
      violations.add(`bun-io:Bun.${prop}`)
    }
  }
  for (const call of facts.globalIoCalls) {
    if (call.endsWith('.fetch')) violations.add(`global-io:${call}`)
  }
  for (const w of facts.objectReflectEnvWrites) violations.add(`process-env-write:${w}`)
  for (const w of facts.objectReflectStreamWrites) violations.add(`process-stream-write:${w}`)
  for (const w of facts.objectReflectGlobalWrites) violations.add(`global-write:${w}`)
  if (facts.hasProcessStreamWrite) violations.add('process-stream-write')
  for (const ctor of facts.newExpressions) {
    if (ctor === 'WebSocket' || ctor === 'Worker') violations.add(`network-worker:new ${ctor}`)
  }
  addAll(violations, facts.writeViolations)

  if (relPath.startsWith('packages/backend/tests/') && !isAuditedSupport) {
    addAll(violations, facts.scopedEnvViolations)
    addAll(violations, facts.scopedSpyViolations)
  }

  return {
    violations: [...violations].sort((a, b) => a.localeCompare(b)),
    valueImports: [...valueImports].sort((a, b) => a.localeCompare(b)),
  }
}

export function collectTransitiveSqliteMigrationBatchPurity(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<string, { violations: string[]; valueImports: string[] }>,
  factsCache?: Map<string, FilePurityFacts>,
): string[] {
  const visited = new Set<string>()
  const queue = [entryRelPath]
  const violations: string[] = []
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    let result = analysisCache?.get(current)
    if (!result) {
      const text = readSource(current)
      if (text === null) continue
      result = analyzeSqliteMigrationBatchPurity(current, text, resolveImport, factsCache)
      analysisCache?.set(current, result)
    }
    for (const violation of result.violations) violations.push(`${current} -> ${violation}`)
    for (const next of result.valueImports) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return violations.sort((a, b) => a.localeCompare(b))
}

export const SQLITE_INMEMORY_AUDITED_SUPPORT_FILES = new Set([
  'packages/backend/tests/helpers/eachProvider.ts',
  'packages/backend/tests/helpers/testDatabase.ts',
  'packages/backend/tests/helpers/testFixtureCache.ts',
  'packages/backend/tests/helpers/providerFixtureCleanup.ts',
  'packages/backend/tests/helpers/taskLifecycleEffectDrain.ts',
  'packages/backend/src/db/client.ts',
  'packages/backend/src/platform/logging/logger.ts',
  'packages/backend/src/bootstrap/persistenceHead.ts',
  'packages/backend/src/bootstrap/persistenceSchema.ts',
  'packages/backend/src/platform/persistence/sqliteWriteRetry.ts',
  'packages/backend/src/platform/persistence/postgresqlSerializationRetry.ts',
])

export const BANNED_SQLITE_INMEMORY_IMPORTS = new Set([
  'pg',
  'pg-pool',
  'drizzle-orm/node-postgres',
  'node:child_process',
  'child_process',
  'node:http',
  'http',
  'node:https',
  'https',
  'node:net',
  'net',
  'node:dgram',
  'dgram',
  'node:tls',
  'tls',
  'node:worker_threads',
  'worker_threads',
  'node:cluster',
  'cluster',
])

export function analyzeSqliteInMemoryBatchPurity(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; valueImports: string[] } {
  if (
    relPath === SCOPED_ENV_HELPER_FILE ||
    relPath === SCOPED_SPY_HELPER_FILE ||
    relPath === SCOPED_ROUTE_REGISTRY_HELPER_FILE ||
    relPath === SCOPED_LOGGER_HELPER_FILE
  ) {
    return { violations: [], valueImports: [] }
  }
  const isAuditedSupport = SQLITE_INMEMORY_AUDITED_SUPPORT_FILES.has(relPath)
  const isTestSide = relPath.startsWith('packages/backend/tests/')
  const facts = extractFilePurityFacts(relPath, text, resolveImport, factsCache)
  const violations = new Set<string>()
  const valueImports = new Set<string>()

  if (MUTABLE_SINGLETON_FILES.has(relPath) && !isAuditedSupport) {
    violations.add(`mutable-singleton:${relPath}`)
  }

  const recordSpec = (spec: string, resolved: string | null) => {
    if (!isAuditedSupport && BANNED_SQLITE_INMEMORY_IMPORTS.has(spec)) {
      violations.add(`banned-import:${spec}`)
      return
    }
    if (resolved && !isAuditedSupport) valueImports.add(resolved)
  }

  for (const imp of facts.imports) {
    if (!isAuditedSupport) {
      if (
        imp.resolved === 'packages/backend/src/platform/logging/logger.ts' &&
        hasNonTypeOnlyImportOrExportMemberMatch(
          imp.isNamedImports,
          imp.namedOrigNames,
          LOGGER_MUTATOR_SYMBOLS,
        )
      ) {
        violations.add('mutable-singleton:logger-mutator')
      }
      if (
        imp.resolved === 'packages/backend/src/bootstrap/persistenceSchema.ts' &&
        hasNonTypeOnlyImportOrExportMemberMatch(
          imp.isNamedImports,
          imp.namedOrigNames,
          PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS,
        )
      ) {
        violations.add('mutable-singleton:persistenceSchema-mutator')
      }
      if (
        isTestSide &&
        imp.isNamedImports &&
        (imp.spec === 'node:fs' ||
          imp.spec === 'fs' ||
          imp.spec === 'node:fs/promises' ||
          imp.spec === 'fs/promises')
      ) {
        for (const orig of imp.namedOrigNames) {
          if (FS_WRITE_NAMES.has(orig)) violations.add(`fs-write-import:${orig}`)
        }
      }
    }
    recordSpec(imp.spec, imp.resolved)
  }

  for (const exp of facts.exports) {
    if (exp.allElementsTypeOnly) continue
    if (!isAuditedSupport) {
      if (
        exp.resolved === 'packages/backend/src/platform/logging/logger.ts' &&
        hasNonTypeOnlyImportOrExportMemberMatch(
          exp.isNamedExports,
          exp.namedOrigNames,
          LOGGER_MUTATOR_SYMBOLS,
        )
      ) {
        violations.add('mutable-singleton:logger-mutator')
      }
      if (
        exp.resolved === 'packages/backend/src/bootstrap/persistenceSchema.ts' &&
        hasNonTypeOnlyImportOrExportMemberMatch(
          exp.isNamedExports,
          exp.namedOrigNames,
          PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS,
        )
      ) {
        violations.add('mutable-singleton:persistenceSchema-mutator')
      }
    }
    recordSpec(exp.spec, exp.resolved)
  }

  for (const dyn of facts.dynamicImportSpecs) {
    recordSpec(dyn.spec, resolveImport(relPath, dyn.spec))
  }

  if (!isAuditedSupport) {
    for (const name of facts.calledIdentifiers) {
      if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(name)) violations.add(`test-global:${name}`)
      if (name === 'fetch') violations.add('network:fetch')
      if (isTestSide && FS_WRITE_NAMES.has(name)) violations.add(`fs-write:${name}`)
    }
    for (const ov of facts.describeEachProviderOverrides) {
      if (ov === 'spread') violations.add('provider-override:describeEachProvider-spread-options')
      else if (ov === 'computed')
        violations.add('provider-override:describeEachProvider-computed-key')
      else if (ov === 'providers') violations.add('provider-override:describeEachProvider')
      else violations.add('provider-override:describeEachProvider-dynamic-options')
    }
    for (const call of facts.testGlobalMemberCalls) violations.add(`test-global:${call}`)
    for (const prop of facts.bannedProcessCalls) violations.add(`process-call:process.${prop}`)
    for (const prop of facts.bunIoProps) {
      if (
        prop === 'spawn' ||
        prop === 'spawnSync' ||
        prop === 'serve' ||
        (isTestSide && prop === 'write')
      ) {
        violations.add(`bun-io:Bun.${prop}`)
      }
    }
    if (isTestSide) {
      for (const call of facts.fsWriteMemberCalls) violations.add(`fs-write:${call}`)
    }
    for (const call of facts.globalIoCalls) {
      if (call.endsWith('.fetch')) violations.add(`global-io:${call}`)
    }
    for (const w of facts.objectReflectEnvWrites) violations.add(`process-env-write:${w}`)
    for (const w of facts.objectReflectStreamWrites) violations.add(`process-stream-write:${w}`)
    for (const w of facts.objectReflectGlobalWrites) violations.add(`global-write:${w}`)
    if (facts.hasProcessStreamWrite) violations.add('process-stream-write')
    for (const ctor of facts.newExpressions) {
      if (ctor === 'WebSocket' || ctor === 'Worker') violations.add(`network-worker:new ${ctor}`)
    }
    addAll(violations, facts.writeViolations)
  }

  if (isTestSide && !isAuditedSupport) {
    addAll(violations, facts.scopedEnvViolations)
    addAll(violations, facts.scopedSpyViolations)
    addAll(violations, facts.scopedRouteRegistryViolations)
    addAll(violations, facts.scopedLoggerViolations)
  }

  return {
    violations: [...violations].sort((a, b) => a.localeCompare(b)),
    valueImports: [...valueImports].sort((a, b) => a.localeCompare(b)),
  }
}

export function collectTransitiveSqliteInMemoryBatchPurity(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<string, { violations: string[]; valueImports: string[] }>,
  factsCache?: Map<string, FilePurityFacts>,
): string[] {
  const visited = new Set<string>()
  const queue = [entryRelPath]
  const violations: string[] = []
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    let result = analysisCache?.get(current)
    if (!result) {
      const text = readSource(current)
      if (text === null) continue
      result = analyzeSqliteInMemoryBatchPurity(current, text, resolveImport, factsCache)
      analysisCache?.set(current, result)
    }
    for (const violation of result.violations) violations.push(`${current} -> ${violation}`)
    for (const next of result.valueImports) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return violations.sort((a, b) => a.localeCompare(b))
}

export const SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS = new Set([
  'packages/backend/src/platform/http/routeRegistry.ts',
  'packages/backend/src/platform/operations/catalog.ts',
  'packages/backend/src/modules/identity-access/infrastructure/oidc/endpoints.ts',
  'packages/backend/src/modules/identity-access/infrastructure/oidc/flow.ts',
  'packages/backend/src/platform/health/recoveryCounters.ts',
  'packages/backend/src/platform/configuration/fileConfiguration.ts',
  'packages/backend/src/platform/execution/local/process.ts',
  'packages/backend/src/platform/execution/local/windowsJobObject.ts',
  'packages/backend/src/platform/persistence/archive.ts',
  'packages/backend/src/platform/workspace/local/gitVersion.ts',
  'packages/backend/src/platform/execution/local/win32Acl.ts',
  'packages/backend/src/modules/resource-catalog/application/agents/agentLaunchReservation.ts',
  'packages/backend/src/modules/resource-catalog/infrastructure/local/filePluginInstallation.ts',
  'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/models.ts',
  'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/versionRegistry.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskDriverLifecycle.ts',
  'packages/backend/src/modules/intent/application/turnEngine.ts',
])

export const SQLITE_APP_UNRESETTABLE_SINGLETONS = new Set(
  [...MUTABLE_SINGLETON_FILES].filter(
    (file) => !SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS.has(file),
  ),
)

export const READONLY_MIGRATION_CACHE_SUPPORT_FILES = [
  'packages/backend/src/platform/persistence/migration/artifactDirectoryCache.ts',
  'packages/backend/src/platform/persistence/migration/freeze/sourceAccess.ts',
  'packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts',
] as const

export const SQLITE_APP_AUDITED_SUPPORT_FILES = new Set([
  ...SQLITE_INMEMORY_AUDITED_SUPPORT_FILES,
  ...READONLY_MIGRATION_CACHE_SUPPORT_FILES,
  'packages/backend/tests/helpers/sharedPoolReset.ts',
  'packages/backend/tests/helpers/epoch2RuntimePorts.ts',
  'packages/backend/tests/helpers/providerHttpApplicationScope.ts',
  'packages/backend/tests/helpers/providerHttpApplication.ts',
])

export const SQLITE_APP_BANNED_TEST_SYMBOLS = new Set([
  'startSystemMockSuite',
  'startDaemon',
  'startGitHttpRemote',
  'runTestGit',
  'runTestGitStatus',
  'createPostgresqlTestDb',
  'registerRoute',
  'resetRouteMetaRegistry',
  'assertOperationCatalogClosed',
  'configureLogger',
  'setLoggerStdoutWriterForTest',
  'substitutePersistenceSchemaHistory',
])

export function analyzeSqliteAppBatchPurity(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; valueImports: string[] } {
  if (
    relPath === SCOPED_ENV_HELPER_FILE ||
    relPath === SCOPED_SPY_HELPER_FILE ||
    relPath === SCOPED_ROUTE_REGISTRY_HELPER_FILE ||
    relPath === SCOPED_LOGGER_HELPER_FILE
  ) {
    return { violations: [], valueImports: [] }
  }
  const isAudited = SQLITE_APP_AUDITED_SUPPORT_FILES.has(relPath)
  const isTestSide = relPath.startsWith('packages/backend/tests/')
  const facts = extractFilePurityFacts(relPath, text, resolveImport, factsCache)
  const violations = new Set<string>()
  const valueImports = new Set<string>()

  if (SQLITE_APP_UNRESETTABLE_SINGLETONS.has(relPath) && !isAudited) {
    violations.add(`unresettable-singleton:${relPath}`)
  }
  if (isTestSide && !isAudited && relPath.includes('system-mock')) {
    violations.add('system-mock-test')
  }

  if (!isAudited) {
    for (const imp of facts.imports) {
      if (isTestSide && BANNED_SQLITE_INMEMORY_IMPORTS.has(imp.spec)) {
        violations.add(`banned-import:${imp.spec}`)
      }
      if (imp.spec === '@agent-workflow/system-mocks') {
        violations.add('banned-import:system-mocks')
      }
      if (isTestSide && imp.isNamedImports) {
        for (const orig of imp.namedOrigNames) {
          if (SQLITE_APP_BANNED_TEST_SYMBOLS.has(orig)) {
            violations.add(`banned-sym:${orig}`)
          }
        }
      }
      if (imp.resolved) valueImports.add(imp.resolved)
    }
    for (const exp of facts.exports) {
      if (exp.resolved) valueImports.add(exp.resolved)
    }
  }

  if (!isAudited && isTestSide) {
    for (const dyn of facts.dynamicImportSpecs) {
      if (dyn.isMinDefaultTimeout) violations.add('min-default-timeout:dynamic-import-disallowed')
    }
    for (const name of facts.calledIdentifiers) {
      if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(name)) violations.add(`test-global:${name}`)
      if (SQLITE_APP_BANNED_TEST_SYMBOLS.has(name)) violations.add(`banned-call:${name}`)
    }
    for (const ov of facts.describeEachProviderOverrides) {
      if (ov === 'spread') violations.add('provider-override:spread')
      else if (ov === 'computed') violations.add('provider-override:computed')
      else if (ov === 'providers') violations.add('provider-override')
      else violations.add('provider-override:dynamic')
    }
    for (const call of facts.testGlobalMemberCalls) violations.add(`test-global:${call}`)
    for (const prop of facts.bannedProcessCalls) violations.add(`process-call:process.${prop}`)
    for (const prop of facts.bunIoProps) {
      if (prop === 'spawn' || prop === 'spawnSync' || prop === 'serve') {
        violations.add(`bun-io:Bun.${prop}`)
      }
    }
    if (facts.objectReflectEnvWrites.length > 0) violations.add('process-env-write')
    for (const w of facts.objectReflectGlobalWrites) violations.add(`global-write:${w}`)
    for (const ctor of facts.newExpressions) {
      if (ctor === 'WebSocket' || ctor === 'Worker') violations.add(`new:${ctor}`)
    }
    addAll(violations, facts.writeViolations)
    addAll(violations, facts.scopedEnvViolations)
    addAll(violations, facts.scopedSpyViolations)
    addAll(violations, facts.scopedRouteRegistryViolations)
    addAll(violations, facts.scopedLoggerViolations)
  }

  return {
    violations: [...violations].sort((a, b) => a.localeCompare(b)),
    valueImports: [...valueImports].sort((a, b) => a.localeCompare(b)),
  }
}

export function collectTransitiveSqliteAppBatchPurity(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<string, { violations: string[]; valueImports: string[] }>,
  factsCache?: Map<string, FilePurityFacts>,
): string[] {
  const visited = new Set<string>()
  const queue = [entryRelPath]
  const violations: string[] = []
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    let result = analysisCache?.get(current)
    if (!result) {
      const text = readSource(current)
      if (text === null) continue
      result = analyzeSqliteAppBatchPurity(current, text, resolveImport, factsCache)
      analysisCache?.set(current, result)
    }
    for (const violation of result.violations) violations.push(`${current} -> ${violation}`)
    for (const next of result.valueImports) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return violations.sort((a, b) => a.localeCompare(b))
}

export function fileUsesSharedCorpus(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<string, SharedBatchFileAnalysis>,
  factsCache?: Map<string, FilePurityFacts>,
): boolean {
  return collectTransitiveSharedBatchPurity(
    entryRelPath,
    readSource,
    resolveImport,
    analysisCache,
    factsCache,
  ).usesCorpus
}

export const ZERO_PG_IMPORTS = new Set(['pg', 'pg-pool', 'drizzle-orm/node-postgres'])
export const ZERO_PG_HELPER_FILES = new Set([
  'packages/backend/tests/helpers/eachProvider.ts',
  'packages/backend/tests/helpers/rfc395V1Harness.ts',
  'packages/backend/tests/helpers/rfc395V2Harness.ts',
  'packages/backend/tests/helpers/rfc395V3Harness.ts',
  'packages/backend/tests/helpers/rfc395R2Harness.ts',
  'packages/backend/tests/helpers/rfc395FixtureGeneration.ts',
  'packages/backend/tests/helpers/rfc395Q3Harness.ts',
  'packages/backend/tests/helpers/rfc398PostgresqlHarness.ts',
])
export const ZERO_PG_IDENTIFIERS = new Set([
  'describeEachProvider',
  'describeEachProviderHttpApplication',
  'createPostgresqlTestDb',
  'describeV1Providers',
  'describeV2Providers',
  'describeV3Providers',
  'describeV3CrossProvider',
  'describeQ3PhaseBoundary',
  'describeQ3PhaseBoundaries',
  'describeRfc398Postgresql',
  'describeRfc395R2',
  'openPostgresqlDatabaseRuntime',
  'createPostgresqlTestSchema',
  'createPostgresqlScratchDatabase',
])

export function usesPostgresqlTransitively(
  relPath: string,
  readRepo: (path: string) => string | null,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  memo: Map<string, boolean>,
  visiting = new Set<string>(),
  factsCache?: Map<string, FilePurityFacts>,
): boolean {
  if (memo.has(relPath)) return memo.get(relPath)!
  if (visiting.has(relPath)) return false
  visiting.add(relPath)
  const text = readRepo(relPath)
  if (text === null) return true
  if (ZERO_PG_HELPER_FILES.has(relPath)) {
    memo.set(relPath, true)
    return true
  }
  if (/^packages\/backend\/tests\/release-upgrade-matrix-[^/]+-sqlite\.test\.ts$/.test(relPath)) {
    if (/registerMatrixCase\(['"][^'"]+-sqlite['"]\)/.test(text) && !text.includes('postgresql')) {
      memo.set(relPath, false)
      return false
    }
  }
  if (relPath === 'packages/backend/tests/rfc626-release-upgrade-composite-sqlite.test.ts') {
    if (
      /registerCompositeResolutionCase\(\s*['"]sqlite['"]/.test(text) &&
      !text.includes('postgresql')
    ) {
      memo.set(relPath, false)
      return false
    }
  }
  if (
    relPath.startsWith('packages/backend/tests/') &&
    (text.includes('AW_TEST_POSTGRESQL_URL') || text.includes('RFC357_DATABASE_URL'))
  ) {
    memo.set(relPath, true)
    return true
  }
  const facts = extractFilePurityFacts(relPath, text, resolveImport, factsCache)
  let hit = false
  const childTests: string[] = []
  for (const imp of facts.imports) {
    if (ZERO_PG_IMPORTS.has(imp.spec)) {
      hit = true
      break
    }
    if (imp.resolved && imp.resolved.startsWith('packages/backend/tests/')) {
      childTests.push(imp.resolved)
    }
    if (
      imp.resolved &&
      relPath.startsWith('packages/backend/tests/') &&
      (imp.resolved.endsWith('postgresqlDatabaseClient.ts') ||
        imp.resolved.endsWith('postgresqlPool.ts') ||
        imp.resolved.endsWith('postgresqlClient.ts'))
    ) {
      hit = true
      break
    }
  }
  if (!hit) {
    for (const name of facts.calledIdentifiers) {
      if (ZERO_PG_IDENTIFIERS.has(name)) {
        hit = true
        break
      }
    }
  }
  if (!hit) {
    for (const child of childTests) {
      if (usesPostgresqlTransitively(child, readRepo, resolveImport, memo, visiting, factsCache)) {
        hit = true
        break
      }
    }
  }
  visiting.delete(relPath)
  memo.set(relPath, hit)
  return hit
}

export const SQLITE_GIT_HTTP_AUDITED_SUPPORT_FILES = new Set([
  ...SQLITE_APP_AUDITED_SUPPORT_FILES,
  GIT_HTTP_REMOTE_HELPER_FILE,
  MIN_DEFAULT_TIMEOUT_HELPER_FILE,
])

export const SQLITE_GIT_HTTP_BANNED_TEST_SYMBOLS = new Set(
  [...SQLITE_APP_BANNED_TEST_SYMBOLS].filter((sym) => sym !== 'startGitHttpRemote'),
)

export const BANNED_SQLITE_GIT_HTTP_IMPORTS = new Set(
  [...BANNED_SQLITE_INMEMORY_IMPORTS].filter(
    (spec) => spec !== 'node:child_process' && spec !== 'child_process',
  ),
)

export function analyzeSqliteGitHttpBatchPurity(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; valueImports: string[]; usesGitHttpRemote: boolean } {
  if (
    relPath === SCOPED_ENV_HELPER_FILE ||
    relPath === SCOPED_SPY_HELPER_FILE ||
    relPath === SCOPED_ROUTE_REGISTRY_HELPER_FILE ||
    relPath === SCOPED_LOGGER_HELPER_FILE ||
    relPath === MIN_DEFAULT_TIMEOUT_HELPER_FILE
  ) {
    return { violations: [], valueImports: [], usesGitHttpRemote: false }
  }
  if (relPath === GIT_HTTP_REMOTE_HELPER_FILE) {
    return { violations: [], valueImports: [], usesGitHttpRemote: true }
  }
  const isAudited = SQLITE_GIT_HTTP_AUDITED_SUPPORT_FILES.has(relPath)
  const isTestSide = relPath.startsWith('packages/backend/tests/')
  const facts = extractFilePurityFacts(relPath, text, resolveImport, factsCache)
  const violations = new Set<string>()
  const valueImports = new Set<string>()

  if (SQLITE_APP_UNRESETTABLE_SINGLETONS.has(relPath) && !isAudited) {
    violations.add(`unresettable-singleton:${relPath}`)
  }
  if (isTestSide && !isAudited && relPath.includes('system-mock')) {
    violations.add('system-mock-test')
  }

  if (!isAudited) {
    for (const imp of facts.imports) {
      if (isTestSide && BANNED_SQLITE_GIT_HTTP_IMPORTS.has(imp.spec)) {
        violations.add(`banned-import:${imp.spec}`)
      }
      if (imp.spec === '@agent-workflow/system-mocks') {
        violations.add('banned-import:system-mocks')
      }
      if (isTestSide && imp.isMinDefaultTimeout) {
        if (imp.hasDefault) violations.add('min-default-timeout:default-import-disallowed')
        if (!imp.isNamedImports) {
          violations.add('min-default-timeout:namespace-import-disallowed')
        } else {
          for (const orig of imp.namedOrigNames) {
            if (orig !== 'ensureMinDefaultTimeout') {
              violations.add(`min-default-timeout:banned-import-symbol:${orig}`)
            }
          }
        }
      }
      if (isTestSide && imp.isNamedImports) {
        for (const orig of imp.namedOrigNames) {
          if (SQLITE_GIT_HTTP_BANNED_TEST_SYMBOLS.has(orig)) violations.add(`banned-sym:${orig}`)
        }
      }
      if (imp.resolved) valueImports.add(imp.resolved)
    }
    for (const exp of facts.exports) {
      if (isTestSide && exp.isMinDefaultTimeout) {
        violations.add('min-default-timeout:reexport-disallowed')
      }
      if (exp.resolved) valueImports.add(exp.resolved)
    }
  }

  if (!isAudited && isTestSide) {
    addAll(violations, facts.gitChildProcImportViolations)
    for (const dyn of facts.dynamicImportSpecs) {
      if (dyn.isMinDefaultTimeout) violations.add('min-default-timeout:dynamic-import-disallowed')
    }
    for (const name of facts.calledIdentifiers) {
      if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(name)) violations.add(`test-global:${name}`)
      if (SQLITE_GIT_HTTP_BANNED_TEST_SYMBOLS.has(name)) violations.add(`banned-call:${name}`)
    }
    for (const call of facts.gitChildProcCalls) {
      if (!call.isGitCmd) violations.add(`banned-child-process-cmd:${call.name}`)
    }
    for (const ov of facts.describeEachProviderOverrides) {
      if (ov === 'spread') violations.add('provider-override:spread')
      else if (ov === 'computed') violations.add('provider-override:computed')
      else if (ov === 'providers') violations.add('provider-override')
      else violations.add('provider-override:dynamic')
    }
    for (const call of facts.testGlobalMemberCalls) violations.add(`test-global:${call}`)
    for (const prop of facts.bannedProcessCalls) violations.add(`process-call:process.${prop}`)
    for (const prop of facts.bunIoProps) {
      if (prop === 'spawn' || prop === 'spawnSync' || prop === 'serve') {
        violations.add(`bun-io:Bun.${prop}`)
      }
    }
    if (facts.objectReflectEnvWrites.length > 0) violations.add('process-env-write')
    for (const w of facts.objectReflectGlobalWrites) violations.add(`global-write:${w}`)
    for (const ctor of facts.newExpressions) {
      if (ctor === 'WebSocket' || ctor === 'Worker') violations.add(`new:${ctor}`)
    }
    addAll(violations, facts.writeViolations)
    addAll(violations, facts.gitChildProcEscapes)
    addAll(violations, facts.scopedEnvViolations)
    addAll(violations, facts.scopedSpyViolations)
    addAll(violations, facts.scopedRouteRegistryViolations)
    addAll(violations, facts.scopedLoggerViolations)
  }

  return {
    violations: [...violations].sort((a, b) => a.localeCompare(b)),
    valueImports: [...valueImports].sort((a, b) => a.localeCompare(b)),
    usesGitHttpRemote: false,
  }
}

export function collectTransitiveSqliteGitHttpBatchPurity(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<
    string,
    { violations: string[]; valueImports: string[]; usesGitHttpRemote: boolean }
  >,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; usesGitHttpRemote: boolean } {
  const visited = new Set<string>()
  const queue = [entryRelPath]
  const violations: string[] = []
  let usesGitHttpRemote = false
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    let result = analysisCache?.get(current)
    if (!result) {
      const text = readSource(current)
      if (text === null) continue
      result = analyzeSqliteGitHttpBatchPurity(current, text, resolveImport, factsCache)
      analysisCache?.set(current, result)
    }
    if (result.usesGitHttpRemote) usesGitHttpRemote = true
    for (const violation of result.violations) violations.push(`${current} -> ${violation}`)
    for (const next of result.valueImports) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return { violations: violations.sort((a, b) => a.localeCompare(b)), usesGitHttpRemote }
}

export const MIGRATION_PG_V2_V3_EXCLUDED_FILENAME_RE = /(?:^|[-/])crash-matrix(?:[-.]|$)|pre-seq/

export const MIGRATION_PG_V2_V3_EXCLUDED_FILES = new Set([
  'packages/backend/tests/rfc625-source-manifest-native.test.ts',
  'packages/backend/tests/rfc395-ci-fixture-lifecycle.test.ts',
])

export const MIGRATION_PG_V2_V3_HARNESS_CALLEES = new Set([
  'describeV1Providers',
  'describeR2Providers',
  'describeV2Providers',
  'describeV3Providers',
  'describeV3CrossProvider',
  'describeV3SwitchJourney',
])

export const MIGRATION_PG_V2_V3_BANNED_TEST_SYMBOLS = new Set([
  ...SQLITE_APP_BANNED_TEST_SYMBOLS,
  'describeQ3PhaseBoundary',
  'describeQ3PhaseBoundaries',
  'describeRfc398Postgresql',
  'registerMatrixCase',
  'registerCompositeResolutionCase',
])

export const MIGRATION_PG_V2_V3_AUDITED_SUPPORT_FILES = new Set([
  ...SQLITE_APP_AUDITED_SUPPORT_FILES,
  MIN_DEFAULT_TIMEOUT_HELPER_FILE,
  'packages/backend/tests/helpers/rfc395V1Harness.ts',
  'packages/backend/tests/helpers/rfc395V2Harness.ts',
  'packages/backend/tests/helpers/rfc395V3Harness.ts',
  'packages/backend/tests/helpers/rfc395R2Harness.ts',
  'packages/backend/tests/helpers/rfc395FixtureGeneration.ts',
  'packages/backend/tests/helpers/rfc395FixturePostgresql.ts',
  'packages/backend/tests/helpers/rfc395SourceManifestFixture.ts',
  'packages/backend/tests/helpers/nativeTransactions.ts',
  'packages/backend/tests/helpers/rfc395R2Schema.ts',
  'packages/backend/tests/helpers/rfc395V2MemorySink.ts',
  'packages/backend/tests/helpers/rfc395V3SwitchFixture.ts',
  'packages/backend/tests/helpers/rfc395V3SwitchJourney.ts',
  'packages/backend/tests/helpers/rfc395V3/sourceSeeds.ts',
  'packages/backend/tests/helpers/rfc395V2/sourceOverride.ts',
  'packages/backend/tests/helpers/rfc395V2/integration.ts',
  'packages/backend/tests/helpers/rfc395V2/integrationFixtures.ts',
  'packages/backend/tests/helpers/rfc395V2/archivedHistoryFixtures.ts',
  'packages/backend/tests/helpers/rfc395V2/collabFixtures.ts',
  'packages/backend/tests/helpers/rfc395V2/contentFixtures.ts',
  'packages/backend/tests/helpers/rfc395V2/runFixtures.ts',
  'packages/backend/tests/helpers/rfc395V2/taskFixtures.ts',
  'packages/backend/tests/helpers/rfc626CollabContentFixtures.ts',
  'packages/backend/tests/helpers/rfc626RunConversion.ts',
  'packages/backend/tests/helpers/model/index.ts',
  'packages/backend/tests/helpers/model/mixedIntegration.ts',
  'packages/backend/tests/helpers/legacyCapabilitySeed.ts',
  'packages/backend/tests/helpers/taskExecutionParticipantBindings.ts',
  'packages/backend/tests/helpers/taskMembershipFacts.ts',
  'packages/backend/tests/rfc395-v2-generic-fixtures.test.ts',
  'packages/backend/tests/rfc626-engine-fixtures.test.ts',
  'packages/backend/tests/rfc626-target-fixtures.test.ts',
])

export function analyzeMigrationPgV2V3BatchPurity(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; valueImports: string[]; usesV2V3Harness: boolean } {
  if (
    relPath === SCOPED_ENV_HELPER_FILE ||
    relPath === SCOPED_SPY_HELPER_FILE ||
    relPath === SCOPED_ROUTE_REGISTRY_HELPER_FILE ||
    relPath === SCOPED_LOGGER_HELPER_FILE ||
    relPath === MIN_DEFAULT_TIMEOUT_HELPER_FILE
  ) {
    return { violations: [], valueImports: [], usesV2V3Harness: false }
  }
  const isAudited = MIGRATION_PG_V2_V3_AUDITED_SUPPORT_FILES.has(relPath)
  const isTestSide = relPath.startsWith('packages/backend/tests/')
  const facts = extractFilePurityFacts(relPath, text, resolveImport, factsCache)
  const violations = new Set<string>()
  const valueImports = new Set<string>()
  let usesV2V3Harness = false

  if (
    isTestSide &&
    !isAudited &&
    (MIGRATION_PG_V2_V3_EXCLUDED_FILENAME_RE.test(relPath) ||
      MIGRATION_PG_V2_V3_EXCLUDED_FILES.has(relPath))
  ) {
    violations.add('migration-v2v3:excluded-filename')
  }
  if (isTestSide && !isAudited && relPath.includes('system-mock')) {
    violations.add('system-mock-test')
  }

  if (!isAudited) {
    for (const imp of facts.imports) {
      if (isTestSide && BANNED_SQLITE_INMEMORY_IMPORTS.has(imp.spec)) {
        violations.add(`banned-import:${imp.spec}`)
      }
      if (imp.spec === '@agent-workflow/system-mocks') {
        violations.add('banned-import:system-mocks')
      }
      if (isTestSide && imp.isMinDefaultTimeout) {
        if (imp.hasDefault) violations.add('min-default-timeout:default-import-disallowed')
        if (!imp.isNamedImports) {
          violations.add('min-default-timeout:namespace-import-disallowed')
        } else {
          for (const orig of imp.namedOrigNames) {
            if (orig !== 'ensureMinDefaultTimeout') {
              violations.add(`min-default-timeout:banned-import-symbol:${orig}`)
            }
          }
        }
      }
      if (isTestSide && imp.isNamedImports) {
        for (const orig of imp.namedOrigNames) {
          if (MIGRATION_PG_V2_V3_BANNED_TEST_SYMBOLS.has(orig)) {
            violations.add(`banned-sym:${orig}`)
          }
        }
      }
      if (imp.resolved && imp.resolved.startsWith('packages/backend/tests/')) {
        valueImports.add(imp.resolved)
      }
    }
    for (const exp of facts.exports) {
      if (isTestSide && exp.isMinDefaultTimeout) {
        violations.add('min-default-timeout:reexport-disallowed')
      }
      if (exp.resolved && exp.resolved.startsWith('packages/backend/tests/')) {
        valueImports.add(exp.resolved)
      }
    }
  }

  if (!isAudited && isTestSide) {
    for (const dyn of facts.dynamicImportSpecs) {
      if (dyn.isMinDefaultTimeout) violations.add('min-default-timeout:dynamic-import-disallowed')
    }
    for (const name of facts.calledIdentifiers) {
      if (MIGRATION_PG_V2_V3_HARNESS_CALLEES.has(name)) usesV2V3Harness = true
      if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(name)) violations.add(`test-global:${name}`)
      if (MIGRATION_PG_V2_V3_BANNED_TEST_SYMBOLS.has(name)) violations.add(`banned-call:${name}`)
    }
    for (const call of facts.testGlobalMemberCalls) violations.add(`test-global:${call}`)
    for (const prop of facts.bannedProcessCalls) violations.add(`process-call:process.${prop}`)
    for (const prop of facts.bunIoProps) {
      if (prop === 'spawn' || prop === 'spawnSync' || prop === 'serve') {
        violations.add(`bun-io:Bun.${prop}`)
      }
    }
    if (facts.objectReflectEnvWrites.length > 0) violations.add('process-env-write')
    for (const w of facts.objectReflectGlobalWrites) violations.add(`global-write:${w}`)
    for (const ctor of facts.newExpressions) {
      if (ctor === 'SQL' || ctor === 'WebSocket' || ctor === 'Worker') {
        violations.add(`new:${ctor}`)
      }
    }
    addAll(violations, facts.writeViolations)
    addAll(violations, facts.scopedEnvViolations)
    addAll(violations, facts.scopedSpyViolations)
    addAll(violations, facts.scopedRouteRegistryViolations)
    addAll(violations, facts.scopedLoggerViolations)
  }

  return {
    violations: [...violations].sort((a, b) => a.localeCompare(b)),
    valueImports: [...valueImports].sort((a, b) => a.localeCompare(b)),
    usesV2V3Harness,
  }
}

export function collectTransitiveMigrationPgV2V3BatchPurity(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<
    string,
    { violations: string[]; valueImports: string[]; usesV2V3Harness: boolean }
  >,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; usesV2V3Harness: boolean } {
  const visited = new Set<string>()
  const queue = [entryRelPath]
  const violations: string[] = []
  let usesV2V3Harness = false
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    let result = analysisCache?.get(current)
    if (!result) {
      const text = readSource(current)
      if (text === null) continue
      result = analyzeMigrationPgV2V3BatchPurity(current, text, resolveImport, factsCache)
      analysisCache?.set(current, result)
    }
    if (result.usesV2V3Harness) usesV2V3Harness = true
    for (const violation of result.violations) violations.push(`${current} -> ${violation}`)
    for (const next of result.valueImports) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return { violations: violations.sort((a, b) => a.localeCompare(b)), usesV2V3Harness }
}

export const SQLITE_GIT_SUBPROCESS_EXCLUDED_FILES = new Set([
  'packages/backend/tests/architecture/rfc376-report.test.ts',
])

export const SQLITE_GIT_SUBPROCESS_AUDITED_SUPPORT_FILES = new Set([
  ...SQLITE_APP_AUDITED_SUPPORT_FILES,
  MIN_DEFAULT_TIMEOUT_HELPER_FILE,
  TEST_GIT_HELPER_FILE,
])

export const SQLITE_GIT_SUBPROCESS_BANNED_TEST_SYMBOLS = new Set(
  [...SQLITE_APP_BANNED_TEST_SYMBOLS].filter(
    (sym) => sym !== 'runTestGit' && sym !== 'runTestGitStatus',
  ),
)

/**
 * RFC-700 T3a: Fail-closed AST purity analyzer for `SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES`.
 * Same base invariants as `SQLITE_APP` (`SQLITE_APP_UNRESETTABLE_SINGLETONS`, `scopedEnv`/
 * `scopedSpy`/`scopedRouteRegistry`/`scopedLogger`, no network/servers/system-mocks/mock.module),
 * plus narrowly allows synchronous literal `'git'` subprocesses via `execFileSync('git', ...)`,
 * `spawnSync('git', ...)`, or `Bun.spawnSync(['git', ...] | { cmd: ['git', ...] })` while banning
 * non-git binaries, `--global`/`--system` flags, helper escapes, and `Bun.spawn`/`Bun.serve`.
 */
export function analyzeSqliteGitSubprocessBatchPurity(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; valueImports: string[]; usesGitSubprocess: boolean } {
  if (
    relPath === SCOPED_ENV_HELPER_FILE ||
    relPath === SCOPED_SPY_HELPER_FILE ||
    relPath === SCOPED_ROUTE_REGISTRY_HELPER_FILE ||
    relPath === SCOPED_LOGGER_HELPER_FILE ||
    relPath === MIN_DEFAULT_TIMEOUT_HELPER_FILE
  ) {
    return { violations: [], valueImports: [], usesGitSubprocess: false }
  }
  if (relPath === TEST_GIT_HELPER_FILE) {
    return { violations: [], valueImports: [], usesGitSubprocess: true }
  }
  const isAudited = SQLITE_GIT_SUBPROCESS_AUDITED_SUPPORT_FILES.has(relPath)
  const isTestSide = relPath.startsWith('packages/backend/tests/')
  const facts = extractFilePurityFacts(relPath, text, resolveImport, factsCache)
  const violations = new Set<string>()
  const valueImports = new Set<string>()
  let usesGitSubprocess = false

  if (SQLITE_APP_UNRESETTABLE_SINGLETONS.has(relPath) && !isAudited) {
    violations.add(`unresettable-singleton:${relPath}`)
  }
  if (isTestSide && !isAudited && relPath.includes('system-mock')) {
    violations.add('system-mock-test')
  }
  if (isTestSide && !isAudited && SQLITE_GIT_SUBPROCESS_EXCLUDED_FILES.has(relPath)) {
    violations.add('git-subprocess:excluded-file')
  }

  if (!isAudited) {
    for (const imp of facts.imports) {
      if (isTestSide && BANNED_SQLITE_GIT_HTTP_IMPORTS.has(imp.spec)) {
        violations.add(`banned-import:${imp.spec}`)
      }
      if (
        imp.spec === '@agent-workflow/system-mocks' ||
        imp.spec.startsWith('@agent-workflow/system-mocks/')
      ) {
        violations.add('banned-import:system-mocks')
      }
      if (isTestSide && imp.isMinDefaultTimeout) {
        if (imp.hasDefault) violations.add('min-default-timeout:default-import-disallowed')
        if (!imp.isNamedImports) {
          violations.add('min-default-timeout:namespace-import-disallowed')
        } else {
          for (const orig of imp.namedOrigNames) {
            if (orig !== 'ensureMinDefaultTimeout') {
              violations.add(`min-default-timeout:banned-import-symbol:${orig}`)
            }
          }
        }
      }
      if (isTestSide && imp.isNamedImports) {
        for (const orig of imp.namedOrigNames) {
          if (SQLITE_GIT_SUBPROCESS_BANNED_TEST_SYMBOLS.has(orig)) {
            violations.add(`banned-sym:${orig}`)
          }
        }
      }
      if (imp.resolved) valueImports.add(imp.resolved)
    }
    for (const exp of facts.exports) {
      if (isTestSide && exp.isMinDefaultTimeout) {
        violations.add('min-default-timeout:reexport-disallowed')
      }
      if (exp.resolved) valueImports.add(exp.resolved)
    }
  }

  if (!isAudited && isTestSide) {
    addAll(violations, facts.gitChildProcImportViolations)
    for (const dyn of facts.dynamicImportSpecs) {
      if (dyn.isMinDefaultTimeout) violations.add('min-default-timeout:dynamic-import-disallowed')
    }
    for (const name of facts.calledIdentifiers) {
      if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(name)) violations.add(`test-global:${name}`)
      if (SQLITE_GIT_SUBPROCESS_BANNED_TEST_SYMBOLS.has(name)) violations.add(`banned-call:${name}`)
    }
    for (const call of facts.gitChildProcCalls) {
      if (!call.isGitCmd) {
        violations.add(`banned-child-process-cmd:${call.name}`)
      } else {
        usesGitSubprocess = true
        addAll(violations, call.bannedGitFlags)
      }
    }
    for (const ov of facts.describeEachProviderOverrides) {
      if (ov === 'spread') violations.add('provider-override:spread')
      else if (ov === 'computed') violations.add('provider-override:computed')
      else if (ov === 'providers') violations.add('provider-override')
      else violations.add('provider-override:dynamic')
    }
    for (const call of facts.testGlobalMemberCalls) violations.add(`test-global:${call}`)
    for (const prop of facts.bannedProcessCalls) violations.add(`process-call:process.${prop}`)
    for (const prop of facts.bunIoProps) {
      if (prop === 'spawn' || prop === 'serve') {
        violations.add(`bun-io:Bun.${prop}`)
      }
    }
    if (facts.bunSpawnSyncHasNonGit) violations.add('bun-io:Bun.spawnSync')
    if (facts.bunSpawnSyncHasGit) {
      usesGitSubprocess = true
      addAll(violations, facts.bunSpawnSyncBannedGitFlags)
    }
    if (facts.objectReflectEnvWrites.length > 0) violations.add('process-env-write')
    for (const w of facts.objectReflectGlobalWrites) violations.add(`global-write:${w}`)
    for (const flag of facts.bannedGitFlagLiterals) violations.add(`banned-git-flag:${flag}`)
    for (const ctor of facts.newExpressions) {
      if (ctor === 'WebSocket' || ctor === 'Worker') violations.add(`new:${ctor}`)
    }
    addAll(violations, facts.writeViolations)
    addAll(violations, facts.gitChildProcEscapes)
    addAll(violations, facts.scopedEnvViolations)
    addAll(violations, facts.scopedSpyViolations)
    addAll(violations, facts.scopedRouteRegistryViolations)
    addAll(violations, facts.scopedLoggerViolations)
  }

  return {
    violations: [...violations].sort((a, b) => a.localeCompare(b)),
    valueImports: [...valueImports].sort((a, b) => a.localeCompare(b)),
    usesGitSubprocess,
  }
}

export function collectTransitiveSqliteGitSubprocessBatchPurity(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<
    string,
    { violations: string[]; valueImports: string[]; usesGitSubprocess: boolean }
  >,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; usesGitSubprocess: boolean } {
  const visited = new Set<string>()
  const queue = [entryRelPath]
  const violations: string[] = []
  let usesGitSubprocess = false
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    let result = analysisCache?.get(current)
    if (!result) {
      const text = readSource(current)
      if (text === null) continue
      result = analyzeSqliteGitSubprocessBatchPurity(current, text, resolveImport, factsCache)
      analysisCache?.set(current, result)
    }
    if (result.usesGitSubprocess) usesGitSubprocess = true
    for (const violation of result.violations) violations.push(`${current} -> ${violation}`)
    for (const next of result.valueImports) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return { violations: violations.sort((a, b) => a.localeCompare(b)), usesGitSubprocess }
}

export const MIGRATION_PG_EACH_PROVIDER_HARNESS_CALLEES = new Set([
  'describeEachProvider',
  'describeEachProviderHttpApplication',
])

export const MIGRATION_PG_EACH_PROVIDER_BANNED_TEST_SYMBOLS = new Set([
  ...SQLITE_APP_BANNED_TEST_SYMBOLS,
  'createTestDb',
  'createPostgresqlDatabaseRuntime',
  'openPostgresqlDatabaseRuntime',
  'describeQ3PhaseBoundary',
  'describeQ3PhaseBoundaries',
  'describeRfc398Postgresql',
  'registerMatrixCase',
  'registerCompositeResolutionCase',
])

export const MIGRATION_PG_EACH_PROVIDER_AUDITED_SUPPORT_FILES = new Set([
  ...MIGRATION_PG_V2_V3_AUDITED_SUPPORT_FILES,
  'packages/backend/src/platform/persistence/migration/artifactDirectoryCache.ts',
  'packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts',
  'packages/backend/src/platform/persistence/migration/freeze/sourceAccess.ts',
])

/**
 * RFC-700 T2a: Fail-closed AST purity analyzer for `MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES`.
 * Admits migration-tier tests using `describeEachProvider` / `describeEachProviderHttpApplication`
 * with full `SQLITE_APP` + unresettable-singleton checks (allowing only audited read-only
 * migration caches) and explicit fail-closed bans on bare PG connections (`new SQL`,
 * `createTestDb`, `createPostgresqlDatabaseRuntime`, `openPostgresqlDatabaseRuntime`,
 * `createPostgresqlTestDb`), PG URL env probes (`AW_TEST_POSTGRESQL_URL`, `RFC357_DATABASE_URL`,
 * `RFC359_DATABASE_URL`), and `DROP SCHEMA` across the test file and its test-helper closure.
 */
export function analyzeMigrationPgEachProviderBatchPurity(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; valueImports: string[]; usesEachProviderHarness: boolean } {
  if (
    relPath === SCOPED_ENV_HELPER_FILE ||
    relPath === SCOPED_SPY_HELPER_FILE ||
    relPath === SCOPED_ROUTE_REGISTRY_HELPER_FILE ||
    relPath === SCOPED_LOGGER_HELPER_FILE ||
    relPath === MIN_DEFAULT_TIMEOUT_HELPER_FILE
  ) {
    return { violations: [], valueImports: [], usesEachProviderHarness: false }
  }
  const isAudited = MIGRATION_PG_EACH_PROVIDER_AUDITED_SUPPORT_FILES.has(relPath)
  const isTestSide = relPath.startsWith('packages/backend/tests/')
  const facts = extractFilePurityFacts(relPath, text, resolveImport, factsCache)
  const violations = new Set<string>()
  const valueImports = new Set<string>()
  let usesEachProviderHarness = false

  if (SQLITE_APP_UNRESETTABLE_SINGLETONS.has(relPath) && !isAudited) {
    violations.add(`unresettable-singleton:${relPath}`)
  }
  if (isTestSide && !isAudited && relPath.includes('system-mock')) {
    violations.add('system-mock-test')
  }
  if (isTestSide && !isAudited && MIGRATION_PG_V2_V3_EXCLUDED_FILENAME_RE.test(relPath)) {
    violations.add('migration-each-provider:excluded-filename')
  }

  if (!isAudited) {
    for (const imp of facts.imports) {
      if (isTestSide && BANNED_SQLITE_INMEMORY_IMPORTS.has(imp.spec)) {
        violations.add(`banned-import:${imp.spec}`)
      }
      if (
        imp.spec === '@agent-workflow/system-mocks' ||
        imp.spec.startsWith('@agent-workflow/system-mocks/')
      ) {
        violations.add('banned-import:system-mocks')
      }
      if (isTestSide && imp.isMinDefaultTimeout) {
        if (imp.hasDefault) violations.add('min-default-timeout:default-import-disallowed')
        if (!imp.isNamedImports) {
          violations.add('min-default-timeout:namespace-import-disallowed')
        } else {
          for (const orig of imp.namedOrigNames) {
            if (orig !== 'ensureMinDefaultTimeout') {
              violations.add(`min-default-timeout:banned-import-symbol:${orig}`)
            }
          }
        }
      }
      if (isTestSide && imp.isNamedImports) {
        for (const orig of imp.namedOrigNames) {
          if (MIGRATION_PG_EACH_PROVIDER_BANNED_TEST_SYMBOLS.has(orig)) {
            violations.add(`banned-sym:${orig}`)
          }
        }
      }
      if (imp.resolved) valueImports.add(imp.resolved)
    }
    for (const exp of facts.exports) {
      if (isTestSide && exp.isMinDefaultTimeout) {
        violations.add('min-default-timeout:reexport-disallowed')
      }
      if (exp.resolved) valueImports.add(exp.resolved)
    }
  }

  if (!isAudited && isTestSide) {
    for (const dyn of facts.dynamicImportSpecs) {
      if (dyn.isMinDefaultTimeout) violations.add('min-default-timeout:dynamic-import-disallowed')
    }
    for (const name of facts.calledIdentifiers) {
      if (MIGRATION_PG_EACH_PROVIDER_HARNESS_CALLEES.has(name)) usesEachProviderHarness = true
      if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(name)) violations.add(`test-global:${name}`)
      if (MIGRATION_PG_EACH_PROVIDER_BANNED_TEST_SYMBOLS.has(name)) {
        violations.add(`banned-call:${name}`)
      }
    }
    for (const ov of facts.describeEachProviderOverrides) {
      if (ov === 'spread') violations.add('provider-override:spread')
      else if (ov === 'computed') violations.add('provider-override:computed')
      else if (ov === 'providers') violations.add('provider-override')
      else violations.add('provider-override:dynamic')
    }
    for (const call of facts.testGlobalMemberCalls) violations.add(`test-global:${call}`)
    for (const prop of facts.bannedProcessCalls) violations.add(`process-call:process.${prop}`)
    for (const prop of facts.bunIoProps) {
      if (prop === 'spawn' || prop === 'spawnSync' || prop === 'serve') {
        violations.add(`bun-io:Bun.${prop}`)
      }
    }
    if (facts.objectReflectEnvWrites.length > 0) violations.add('process-env-write')
    for (const w of facts.objectReflectGlobalWrites) violations.add(`global-write:${w}`)
    if (facts.hasDropSchemaLiteral) violations.add('migration-each-provider:drop-schema')
    for (const envName of facts.bannedPgEnvHits) {
      violations.add(`migration-each-provider:banned-pg-env:${envName}`)
    }
    for (const ctor of facts.newExpressions) {
      if (ctor === 'SQL' || ctor === 'WebSocket' || ctor === 'Worker') {
        violations.add(`new:${ctor}`)
      }
    }
    addAll(violations, facts.writeViolations)
    addAll(violations, facts.scopedEnvViolations)
    addAll(violations, facts.scopedSpyViolations)
    addAll(violations, facts.scopedRouteRegistryViolations)
    addAll(violations, facts.scopedLoggerViolations)
  }

  return {
    violations: [...violations].sort((a, b) => a.localeCompare(b)),
    valueImports: [...valueImports].sort((a, b) => a.localeCompare(b)),
    usesEachProviderHarness,
  }
}

export function collectTransitiveMigrationPgEachProviderBatchPurity(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<
    string,
    { violations: string[]; valueImports: string[]; usesEachProviderHarness: boolean }
  >,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; usesEachProviderHarness: boolean } {
  const visited = new Set<string>()
  const queue = [entryRelPath]
  const violations: string[] = []
  let usesEachProviderHarness = false
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    let result = analysisCache?.get(current)
    if (!result) {
      const text = readSource(current)
      if (text === null) continue
      result = analyzeMigrationPgEachProviderBatchPurity(current, text, resolveImport, factsCache)
      analysisCache?.set(current, result)
    }
    if (result.usesEachProviderHarness) usesEachProviderHarness = true
    for (const violation of result.violations) violations.push(`${current} -> ${violation}`)
    for (const next of result.valueImports) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return {
    violations: violations.sort((a, b) => a.localeCompare(b)),
    usesEachProviderHarness,
  }
}

export const PURE_SQLITE_MIGRATION_UNIT_EXCLUDED_FILENAME_RE =
  /(?:^|\/)(?:release-upgrade-matrix-|rfc398-auto-upgrade-resume|rfc395-q3-phase-)|(?:^|[-/])crash-matrix(?:[-.]|$)|pre-seq/

export const PURE_SQLITE_MIGRATION_UNIT_EXCLUDED_FILES = new Set([
  'packages/backend/tests/rfc626-release-upgrade-composite-sqlite.test.ts',
])

export const PURE_SQLITE_MIGRATION_UNIT_AUDITED_SUPPORT_FILES = new Set([
  ...SQLITE_APP_AUDITED_SUPPORT_FILES,
  MIN_DEFAULT_TIMEOUT_HELPER_FILE,
])

/**
 * RFC-705 T2b: Fail-closed AST purity analyzer for `PURE_SQLITE_MIGRATION_UNIT_BATCH_POOL_FILES`.
 * Admits pure-SQLite migration-tier tests (excluding release-upgrade-matrix, Q3 phase, and
 * auto-upgrade-resume suites) with full `SQLITE_APP` purity checks plus `ensureMinDefaultTimeout`.
 */
export function analyzePureSqliteMigrationUnitBatchPurity(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; valueImports: string[] } {
  if (
    relPath === SCOPED_ENV_HELPER_FILE ||
    relPath === SCOPED_SPY_HELPER_FILE ||
    relPath === SCOPED_ROUTE_REGISTRY_HELPER_FILE ||
    relPath === SCOPED_LOGGER_HELPER_FILE ||
    relPath === MIN_DEFAULT_TIMEOUT_HELPER_FILE
  ) {
    return { violations: [], valueImports: [] }
  }
  const isAudited = PURE_SQLITE_MIGRATION_UNIT_AUDITED_SUPPORT_FILES.has(relPath)
  const isTestSide = relPath.startsWith('packages/backend/tests/')
  const facts = extractFilePurityFacts(relPath, text, resolveImport, factsCache)
  const violations = new Set<string>()
  const valueImports = new Set<string>()

  if (SQLITE_APP_UNRESETTABLE_SINGLETONS.has(relPath) && !isAudited) {
    violations.add(`unresettable-singleton:${relPath}`)
  }
  if (isTestSide && !isAudited && relPath.includes('system-mock')) {
    violations.add('system-mock-test')
  }
  if (
    isTestSide &&
    !isAudited &&
    (PURE_SQLITE_MIGRATION_UNIT_EXCLUDED_FILENAME_RE.test(relPath) ||
      PURE_SQLITE_MIGRATION_UNIT_EXCLUDED_FILES.has(relPath))
  ) {
    violations.add('pure-sqlite-migration-unit:excluded-filename')
  }

  if (!isAudited) {
    for (const imp of facts.imports) {
      if (isTestSide && BANNED_SQLITE_INMEMORY_IMPORTS.has(imp.spec)) {
        violations.add(`banned-import:${imp.spec}`)
      }
      if (
        imp.spec === '@agent-workflow/system-mocks' ||
        imp.spec.startsWith('@agent-workflow/system-mocks/')
      ) {
        violations.add('banned-import:system-mocks')
      }
      if (isTestSide && imp.isMinDefaultTimeout) {
        if (imp.hasDefault) violations.add('min-default-timeout:default-import-disallowed')
        if (!imp.isNamedImports) {
          violations.add('min-default-timeout:namespace-import-disallowed')
        } else {
          for (const orig of imp.namedOrigNames) {
            if (orig !== 'ensureMinDefaultTimeout') {
              violations.add(`min-default-timeout:banned-import-symbol:${orig}`)
            }
          }
        }
      }
      if (isTestSide && imp.isNamedImports) {
        for (const orig of imp.namedOrigNames) {
          if (SQLITE_APP_BANNED_TEST_SYMBOLS.has(orig)) violations.add(`banned-sym:${orig}`)
        }
      }
      if (imp.resolved) valueImports.add(imp.resolved)
    }
    for (const exp of facts.exports) {
      if (isTestSide && exp.isMinDefaultTimeout) {
        violations.add('min-default-timeout:reexport-disallowed')
      }
      if (exp.resolved) valueImports.add(exp.resolved)
    }
  }

  if (!isAudited && isTestSide) {
    for (const dyn of facts.dynamicImportSpecs) {
      if (dyn.isMinDefaultTimeout) violations.add('min-default-timeout:dynamic-import-disallowed')
    }
    for (const name of facts.calledIdentifiers) {
      if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(name)) violations.add(`test-global:${name}`)
      if (SQLITE_APP_BANNED_TEST_SYMBOLS.has(name)) violations.add(`banned-call:${name}`)
    }
    for (const call of facts.testGlobalMemberCalls) violations.add(`test-global:${call}`)
    for (const prop of facts.bannedProcessCalls) violations.add(`process-call:process.${prop}`)
    for (const prop of facts.bunIoProps) {
      if (prop === 'spawn' || prop === 'spawnSync' || prop === 'serve') {
        violations.add(`bun-io:Bun.${prop}`)
      }
    }
    if (facts.objectReflectEnvWrites.length > 0) violations.add('process-env-write')
    for (const w of facts.objectReflectGlobalWrites) violations.add(`global-write:${w}`)
    for (const ctor of facts.newExpressions) {
      if (ctor === 'SQL' || ctor === 'WebSocket' || ctor === 'Worker') {
        violations.add(`new:${ctor}`)
      }
    }
    addAll(violations, facts.writeViolations)
    addAll(violations, facts.scopedEnvViolations)
    addAll(violations, facts.scopedSpyViolations)
    addAll(violations, facts.scopedRouteRegistryViolations)
    addAll(violations, facts.scopedLoggerViolations)
  }

  return {
    violations: [...violations].sort((a, b) => a.localeCompare(b)),
    valueImports: [...valueImports].sort((a, b) => a.localeCompare(b)),
  }
}

export function collectTransitivePureSqliteMigrationUnitBatchPurity(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<string, { violations: string[]; valueImports: string[] }>,
  factsCache?: Map<string, FilePurityFacts>,
): string[] {
  const visited = new Set<string>()
  const queue = [entryRelPath]
  const violations: string[] = []
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    let result = analysisCache?.get(current)
    if (!result) {
      const text = readSource(current)
      if (text === null) continue
      result = analyzePureSqliteMigrationUnitBatchPurity(current, text, resolveImport, factsCache)
      analysisCache?.set(current, result)
    }
    for (const violation of result.violations) violations.push(`${current} -> ${violation}`)
    for (const next of result.valueImports) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return violations.sort((a, b) => a.localeCompare(b))
}

export const SQLITE_LOOPBACK_HTTP_EXCLUDED_FILES = new Set([
  'packages/backend/tests/rfc210-alternates.test.ts',
])

export const SQLITE_LOOPBACK_HTTP_AUDITED_SUPPORT_FILES = new Set([
  ...SQLITE_APP_AUDITED_SUPPORT_FILES,
  MIN_DEFAULT_TIMEOUT_HELPER_FILE,
])

/**
 * RFC-705 T2d: Fail-closed AST purity analyzer for `SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES`.
 * Strictly zero-PG Core tests that bind ONLY loopback (`127.0.0.1` / `localhost`) ephemeral
 * `Bun.serve` listeners with `.stop(...)` teardown, zero global/env/spy/mock leaks, and
 * excluding `rfc210-alternates.test.ts`.
 */
export function analyzeSqliteLoopbackHttpBatchPurity(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; valueImports: string[]; usesLoopbackServe: boolean } {
  if (
    relPath === SCOPED_ENV_HELPER_FILE ||
    relPath === SCOPED_SPY_HELPER_FILE ||
    relPath === SCOPED_ROUTE_REGISTRY_HELPER_FILE ||
    relPath === SCOPED_LOGGER_HELPER_FILE ||
    relPath === MIN_DEFAULT_TIMEOUT_HELPER_FILE
  ) {
    return { violations: [], valueImports: [], usesLoopbackServe: false }
  }
  const isAudited = SQLITE_LOOPBACK_HTTP_AUDITED_SUPPORT_FILES.has(relPath)
  const isTestSide = relPath.startsWith('packages/backend/tests/')
  const facts = extractFilePurityFacts(relPath, text, resolveImport, factsCache)
  const violations = new Set<string>()
  const valueImports = new Set<string>()
  let usesLoopbackServe = false

  if (SQLITE_APP_UNRESETTABLE_SINGLETONS.has(relPath) && !isAudited) {
    violations.add(`unresettable-singleton:${relPath}`)
  }
  if (isTestSide && !isAudited && relPath.includes('system-mock')) {
    violations.add('system-mock-test')
  }
  if (isTestSide && !isAudited && SQLITE_LOOPBACK_HTTP_EXCLUDED_FILES.has(relPath)) {
    violations.add('loopback-http:excluded-file')
  }

  if (!isAudited) {
    for (const imp of facts.imports) {
      if (isTestSide && BANNED_SQLITE_INMEMORY_IMPORTS.has(imp.spec)) {
        violations.add(`banned-import:${imp.spec}`)
      }
      if (
        imp.spec === '@agent-workflow/system-mocks' ||
        imp.spec.startsWith('@agent-workflow/system-mocks/')
      ) {
        violations.add('banned-import:system-mocks')
      }
      if (isTestSide && imp.isMinDefaultTimeout) {
        if (imp.hasDefault) violations.add('min-default-timeout:default-import-disallowed')
        if (!imp.isNamedImports) {
          violations.add('min-default-timeout:namespace-import-disallowed')
        } else {
          for (const orig of imp.namedOrigNames) {
            if (orig !== 'ensureMinDefaultTimeout') {
              violations.add(`min-default-timeout:banned-import-symbol:${orig}`)
            }
          }
        }
      }
      if (isTestSide && imp.isNamedImports) {
        for (const orig of imp.namedOrigNames) {
          if (SQLITE_APP_BANNED_TEST_SYMBOLS.has(orig)) violations.add(`banned-sym:${orig}`)
        }
      }
      if (imp.resolved) valueImports.add(imp.resolved)
    }
    for (const exp of facts.exports) {
      if (isTestSide && exp.isMinDefaultTimeout) {
        violations.add('min-default-timeout:reexport-disallowed')
      }
      if (exp.resolved) valueImports.add(exp.resolved)
    }
  }

  if (!isAudited && isTestSide) {
    for (const dyn of facts.dynamicImportSpecs) {
      if (dyn.isMinDefaultTimeout) violations.add('min-default-timeout:dynamic-import-disallowed')
    }
    for (const name of facts.calledIdentifiers) {
      if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(name)) violations.add(`test-global:${name}`)
      if (SQLITE_APP_BANNED_TEST_SYMBOLS.has(name)) violations.add(`banned-call:${name}`)
    }
    for (const ov of facts.describeEachProviderOverrides) {
      if (ov === 'spread') violations.add('provider-override:spread')
      else if (ov === 'computed') violations.add('provider-override:computed')
      else if (ov === 'providers') violations.add('provider-override')
      else violations.add('provider-override:dynamic')
    }
    for (const call of facts.testGlobalMemberCalls) violations.add(`test-global:${call}`)
    for (const prop of facts.bannedProcessCalls) violations.add(`process-call:process.${prop}`)
    for (const prop of facts.bunIoProps) {
      if (prop === 'spawn' || prop === 'spawnSync') {
        violations.add(`bun-io:Bun.${prop}`)
      }
    }
    if (facts.bunServeHasNonLoopback) {
      violations.add('loopback-http:non-loopback-or-fixed-port-serve')
    }
    if (facts.bunServeHasLoopback) {
      usesLoopbackServe = true
      if (!facts.hasStopMethodCall) violations.add('loopback-http:missing-server-stop')
    }
    if (facts.objectReflectEnvWrites.length > 0) violations.add('process-env-write')
    for (const w of facts.objectReflectGlobalWrites) violations.add(`global-write:${w}`)
    for (const ctor of facts.newExpressions) {
      if (ctor === 'SQL' || ctor === 'WebSocket' || ctor === 'Worker') {
        violations.add(`new:${ctor}`)
      }
    }
    addAll(violations, facts.writeViolations)
    addAll(violations, facts.scopedEnvViolations)
    addAll(violations, facts.scopedSpyViolations)
    addAll(violations, facts.scopedRouteRegistryViolations)
    addAll(violations, facts.scopedLoggerViolations)
  }

  return {
    violations: [...violations].sort((a, b) => a.localeCompare(b)),
    valueImports: [...valueImports].sort((a, b) => a.localeCompare(b)),
    usesLoopbackServe,
  }
}

export function collectTransitiveSqliteLoopbackHttpBatchPurity(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<
    string,
    { violations: string[]; valueImports: string[]; usesLoopbackServe: boolean }
  >,
  factsCache?: Map<string, FilePurityFacts>,
): { violations: string[]; usesLoopbackServe: boolean } {
  const visited = new Set<string>()
  const queue = [entryRelPath]
  const violations: string[] = []
  let usesLoopbackServe = false
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    let result = analysisCache?.get(current)
    if (!result) {
      const text = readSource(current)
      if (text === null) continue
      result = analyzeSqliteLoopbackHttpBatchPurity(current, text, resolveImport, factsCache)
      analysisCache?.set(current, result)
    }
    if (result.usesLoopbackServe) usesLoopbackServe = true
    for (const violation of result.violations) violations.push(`${current} -> ${violation}`)
    for (const next of result.valueImports) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return { violations: violations.sort((a, b) => a.localeCompare(b)), usesLoopbackServe }
}

export interface ComputedBackendSharedPools {
  readonly sharedBatchPoolFiles: string[]
  readonly sharedCorpusClusterFiles: string[]
  readonly sqliteMigrationBatchPoolFiles: string[]
  readonly sqliteInMemoryBatchPoolFiles: string[]
  readonly sqliteInMemoryCorpusClusterFiles: string[]
  readonly sqliteAppBatchPoolFiles: string[]
  readonly sqliteAppCorpusClusterFiles: string[]
  readonly pureSqliteUnitBatchFiles: string[]
  readonly pureSqliteMigrationTestFiles: string[]
  readonly pureSqliteMigrationUnitBatchPoolFiles: string[]
  readonly sqliteGitHttpBatchPoolFiles: string[]
  readonly sqliteGitSubprocessBatchPoolFiles: string[]
  readonly sqliteLoopbackHttpBatchPoolFiles: string[]
  readonly migrationPgV2V3BatchPoolFiles: string[]
  readonly migrationPgEachProviderBatchPoolFiles: string[]
}

export interface ComputeBackendSharedPoolsCaches {
  readonly factsCache?: Map<string, FilePurityFacts>
  readonly sharedCache?: Map<string, SharedBatchFileAnalysis>
  readonly migrationCache?: Map<string, { violations: string[]; valueImports: string[] }>
  readonly inMemoryCache?: Map<string, { violations: string[]; valueImports: string[] }>
  readonly appCache?: Map<string, { violations: string[]; valueImports: string[] }>
  readonly pureSqliteMigUnitCache?: Map<string, { violations: string[]; valueImports: string[] }>
  readonly gitHttpCache?: Map<
    string,
    { violations: string[]; valueImports: string[]; usesGitHttpRemote: boolean }
  >
  readonly gitSubprocessCache?: Map<
    string,
    { violations: string[]; valueImports: string[]; usesGitSubprocess: boolean }
  >
  readonly loopbackHttpCache?: Map<
    string,
    { violations: string[]; valueImports: string[]; usesLoopbackServe: boolean }
  >
  readonly migV2V3Cache?: Map<
    string,
    { violations: string[]; valueImports: string[]; usesV2V3Harness: boolean }
  >
  readonly migEachProviderCache?: Map<
    string,
    { violations: string[]; valueImports: string[]; usesEachProviderHarness: boolean }
  >
  readonly pgMemo?: Map<string, boolean>
}

export function computeBackendSharedPools(
  repoRoot = REPO_ROOT,
  caches?: ComputeBackendSharedPoolsCaches,
  options?: { readonly testFiles?: readonly string[] },
): ComputedBackendSharedPools {
  const allTests = options?.testFiles ? [...options.testFiles] : discoverBackendTests(repoRoot)
  const coreTests = filterBackendTestsByTier(allTests, 'core')
  const migrationTests = filterBackendTestsByTier(allTests, 'migration')
  const readSource = (relPath: string) => readCachedRepoFile(relPath, repoRoot)
  const resolveImport = makeBackendImportResolver(repoRoot)

  const factsCache = caches?.factsCache ?? new Map<string, FilePurityFacts>()
  const sharedCache = caches?.sharedCache ?? new Map<string, SharedBatchFileAnalysis>()
  const migrationCache =
    caches?.migrationCache ?? new Map<string, { violations: string[]; valueImports: string[] }>()
  const inMemoryCache =
    caches?.inMemoryCache ?? new Map<string, { violations: string[]; valueImports: string[] }>()
  const appCache =
    caches?.appCache ?? new Map<string, { violations: string[]; valueImports: string[] }>()
  const pureSqliteMigUnitCache =
    caches?.pureSqliteMigUnitCache ??
    new Map<string, { violations: string[]; valueImports: string[] }>()
  const gitHttpCache =
    caches?.gitHttpCache ??
    new Map<string, { violations: string[]; valueImports: string[]; usesGitHttpRemote: boolean }>()
  const gitSubprocessCache =
    caches?.gitSubprocessCache ??
    new Map<string, { violations: string[]; valueImports: string[]; usesGitSubprocess: boolean }>()
  const loopbackHttpCache =
    caches?.loopbackHttpCache ??
    new Map<string, { violations: string[]; valueImports: string[]; usesLoopbackServe: boolean }>()
  const migV2V3Cache =
    caches?.migV2V3Cache ??
    new Map<string, { violations: string[]; valueImports: string[]; usesV2V3Harness: boolean }>()
  const migEachProviderCache =
    caches?.migEachProviderCache ??
    new Map<
      string,
      { violations: string[]; valueImports: string[]; usesEachProviderHarness: boolean }
    >()
  const pgMemo = caches?.pgMemo ?? new Map<string, boolean>()

  const sharedBatchPoolFiles: string[] = []
  const sharedCorpusClusterFiles: string[] = []
  const sqliteMigrationBatchPoolFiles: string[] = []
  const sqliteInMemoryBatchPoolFiles: string[] = []
  const sqliteInMemoryCorpusClusterFiles: string[] = []
  const sqliteAppBatchPoolFiles: string[] = []
  const sqliteAppCorpusClusterFiles: string[] = []
  const pureSqliteUnitBatchFiles: string[] = []
  const pureSqliteMigrationTestFiles: string[] = []
  const pureSqliteMigrationUnitBatchPoolFiles: string[] = []
  const sqliteGitHttpBatchPoolFiles: string[] = []
  const sqliteGitSubprocessBatchPoolFiles: string[] = []
  const sqliteLoopbackHttpBatchPoolFiles: string[] = []
  const migrationPgV2V3BatchPoolFiles: string[] = []
  const migrationPgEachProviderBatchPoolFiles: string[] = []

  for (const file of coreTests) {
    const ro = collectTransitiveSharedBatchPurity(
      file,
      readSource,
      resolveImport,
      sharedCache,
      factsCache,
    )
    if (ro.violations.length === 0) {
      sharedBatchPoolFiles.push(file)
      if (ro.usesCorpus) sharedCorpusClusterFiles.push(file)
      continue
    }

    if (SQLITE_MIGRATION_BATCH_FILENAME_RE.test(file)) {
      const migViolations = collectTransitiveSqliteMigrationBatchPurity(
        file,
        readSource,
        resolveImport,
        migrationCache,
        factsCache,
      )
      if (migViolations.length === 0) {
        sqliteMigrationBatchPoolFiles.push(file)
        continue
      }
    }

    const inMemViolations = collectTransitiveSqliteInMemoryBatchPurity(
      file,
      readSource,
      resolveImport,
      inMemoryCache,
      factsCache,
    )
    if (inMemViolations.length === 0) {
      sqliteInMemoryBatchPoolFiles.push(file)
      if (ro.usesCorpus) sqliteInMemoryCorpusClusterFiles.push(file)
      if (
        !usesPostgresqlTransitively(file, readSource, resolveImport, pgMemo, new Set(), factsCache)
      ) {
        pureSqliteUnitBatchFiles.push(file)
      }
      continue
    }

    const appViolations = collectTransitiveSqliteAppBatchPurity(
      file,
      readSource,
      resolveImport,
      appCache,
      factsCache,
    )
    if (appViolations.length === 0) {
      sqliteAppBatchPoolFiles.push(file)
      if (ro.usesCorpus) sqliteAppCorpusClusterFiles.push(file)
      if (
        !usesPostgresqlTransitively(file, readSource, resolveImport, pgMemo, new Set(), factsCache)
      ) {
        pureSqliteUnitBatchFiles.push(file)
      }
      continue
    }

    const gitHttp = collectTransitiveSqliteGitHttpBatchPurity(
      file,
      readSource,
      resolveImport,
      gitHttpCache,
      factsCache,
    )
    if (gitHttp.usesGitHttpRemote && gitHttp.violations.length === 0) {
      sqliteGitHttpBatchPoolFiles.push(file)
      continue
    }

    const gitSubprocess = collectTransitiveSqliteGitSubprocessBatchPurity(
      file,
      readSource,
      resolveImport,
      gitSubprocessCache,
      factsCache,
    )
    if (gitSubprocess.usesGitSubprocess && gitSubprocess.violations.length === 0) {
      sqliteGitSubprocessBatchPoolFiles.push(file)
      continue
    }

    if (
      !usesPostgresqlTransitively(file, readSource, resolveImport, pgMemo, new Set(), factsCache)
    ) {
      const loopbackHttp = collectTransitiveSqliteLoopbackHttpBatchPurity(
        file,
        readSource,
        resolveImport,
        loopbackHttpCache,
        factsCache,
      )
      if (loopbackHttp.usesLoopbackServe && loopbackHttp.violations.length === 0) {
        sqliteLoopbackHttpBatchPoolFiles.push(file)
      }
    }
  }

  for (const file of migrationTests) {
    if (
      !usesPostgresqlTransitively(file, readSource, resolveImport, pgMemo, new Set(), factsCache)
    ) {
      pureSqliteMigrationTestFiles.push(file)
      const pureMigViolations = collectTransitivePureSqliteMigrationUnitBatchPurity(
        file,
        readSource,
        resolveImport,
        pureSqliteMigUnitCache,
        factsCache,
      )
      if (pureMigViolations.length === 0) {
        pureSqliteMigrationUnitBatchPoolFiles.push(file)
      }
      continue
    }
    const v2v3 = collectTransitiveMigrationPgV2V3BatchPurity(
      file,
      readSource,
      resolveImport,
      migV2V3Cache,
      factsCache,
    )
    if (v2v3.usesV2V3Harness && v2v3.violations.length === 0) {
      migrationPgV2V3BatchPoolFiles.push(file)
      continue
    }
    const eachProvider = collectTransitiveMigrationPgEachProviderBatchPurity(
      file,
      readSource,
      resolveImport,
      migEachProviderCache,
      factsCache,
    )
    if (eachProvider.usesEachProviderHarness && eachProvider.violations.length === 0) {
      migrationPgEachProviderBatchPoolFiles.push(file)
    }
  }

  const sort = (list: string[]) => list.sort((a, b) => a.localeCompare(b))
  return {
    sharedBatchPoolFiles: sort(sharedBatchPoolFiles),
    sharedCorpusClusterFiles: sort(sharedCorpusClusterFiles),
    sqliteMigrationBatchPoolFiles: sort(sqliteMigrationBatchPoolFiles),
    sqliteInMemoryBatchPoolFiles: sort(sqliteInMemoryBatchPoolFiles),
    sqliteInMemoryCorpusClusterFiles: sort(sqliteInMemoryCorpusClusterFiles),
    sqliteAppBatchPoolFiles: sort(sqliteAppBatchPoolFiles),
    sqliteAppCorpusClusterFiles: sort(sqliteAppCorpusClusterFiles),
    pureSqliteUnitBatchFiles: sort(pureSqliteUnitBatchFiles),
    pureSqliteMigrationTestFiles: sort(pureSqliteMigrationTestFiles),
    pureSqliteMigrationUnitBatchPoolFiles: sort(pureSqliteMigrationUnitBatchPoolFiles),
    sqliteGitHttpBatchPoolFiles: sort(sqliteGitHttpBatchPoolFiles),
    sqliteGitSubprocessBatchPoolFiles: sort(sqliteGitSubprocessBatchPoolFiles),
    sqliteLoopbackHttpBatchPoolFiles: sort(sqliteLoopbackHttpBatchPoolFiles),
    migrationPgV2V3BatchPoolFiles: sort(migrationPgV2V3BatchPoolFiles),
    migrationPgEachProviderBatchPoolFiles: sort(migrationPgEachProviderBatchPoolFiles),
  }
}
