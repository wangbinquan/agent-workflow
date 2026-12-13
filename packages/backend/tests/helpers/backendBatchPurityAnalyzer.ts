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
  'repoTsFiles',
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
  if (!ts.isObjectLiteralExpression(obj) || obj.properties.length !== 1) return false
  const prop = obj.properties[0]!
  if (!ts.isPropertyAssignment(prop) || ts.isComputedPropertyName(prop.name)) return false
  const keyName =
    ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
  if (keyName !== 'providers') return false
  const arr = unwrapExpr(prop.initializer)
  if (!ts.isArrayLiteralExpression(arr) || arr.elements.length !== 1) return false
  const only = unwrapExpr(arr.elements[0]!)
  return (
    (ts.isStringLiteral(only) || ts.isNoSubstitutionTemplateLiteral(only)) && only.text === 'sqlite'
  )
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

export function analyzeSharedBatchPurity(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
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
  const source = parseCachedSourceFile(relPath, text)
  const violations = new Set<string>()
  const valueImports = new Set<string>()
  const fsNamespaceAliases = new Set<string>(['fs', 'fsPromises'])
  let usesCorpus = false

  if (MUTABLE_SINGLETON_FILES.has(relPath)) {
    violations.add(`mutable-singleton:${relPath}`)
  }

  const recordSpec = (spec: string) => {
    const allowInMemoryCatalogSqlite =
      relPath === 'packages/backend/src/platform/persistence/schema/history/catalog.ts' &&
      spec === 'bun:sqlite'
    if (!allowInMemoryCatalogSqlite && BANNED_SHARED_BATCH_IMPORTS.has(spec)) {
      violations.add(`banned-import:${spec}`)
      return
    }
    const resolved = resolveImport(relPath, spec)
    if (resolved) valueImports.add(resolved)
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
        if (resolved === 'packages/backend/src/platform/logging/logger.ts') {
          if (
            !clause?.namedBindings ||
            !ts.isNamedImports(clause.namedBindings) ||
            clause.namedBindings.elements.some(
              (el) =>
                !el.isTypeOnly && LOGGER_MUTATOR_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('mutable-singleton:logger-mutator')
          }
        }
        if (resolved === 'packages/backend/src/bootstrap/persistenceSchema.ts') {
          if (
            !clause?.namedBindings ||
            !ts.isNamedImports(clause.namedBindings) ||
            clause.namedBindings.elements.some(
              (el) =>
                !el.isTypeOnly &&
                PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('mutable-singleton:persistenceSchema-mutator')
          }
        }
        if (resolved === 'packages/backend/src/platform/persistence/schema/history/artifacts.ts') {
          if (
            !clause?.namedBindings ||
            !ts.isNamedImports(clause.namedBindings) ||
            clause.namedBindings.elements.some(
              (el) =>
                !el.isTypeOnly &&
                HISTORY_ARTIFACTS_WRITER_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('fs-write-import:history-artifacts-writer')
          }
        }
        if (resolved === 'packages/backend/src/platform/persistence/schema/history/catalog.ts') {
          if (
            !clause?.namedBindings ||
            !ts.isNamedImports(clause.namedBindings) ||
            clause.namedBindings.elements.some(
              (el) =>
                !el.isTypeOnly && HISTORY_CATALOG_DB_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('banned-import:history-catalog-db')
          }
        }
        recordSpec(spec)
        if (
          checkIoVectors &&
          (spec === 'node:fs' ||
            spec === 'fs' ||
            spec === 'node:fs/promises' ||
            spec === 'fs/promises')
        ) {
          if (clause?.name) fsNamespaceAliases.add(clause.name.text)
          if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
            fsNamespaceAliases.add(clause.namedBindings.name.text)
          }
          if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue
              const orig = (el.propertyName ?? el.name).text
              if (FS_WRITE_NAMES.has(orig)) violations.add(`fs-write-import:${orig}`)
            }
          }
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      let isTypeOnly = Boolean(node.isTypeOnly)
      if (
        !isTypeOnly &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        isTypeOnly = true
      }
      if (!isTypeOnly) {
        const spec = node.moduleSpecifier.text
        const resolved = resolveImport(relPath, spec)
        if (resolved === 'packages/backend/src/bootstrap/persistenceSchema.ts') {
          if (
            !node.exportClause ||
            !ts.isNamedExports(node.exportClause) ||
            node.exportClause.elements.some(
              (el) =>
                !el.isTypeOnly &&
                PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('mutable-singleton:persistenceSchema-mutator')
          }
        }
        if (resolved === 'packages/backend/src/platform/persistence/schema/history/artifacts.ts') {
          if (
            !node.exportClause ||
            !ts.isNamedExports(node.exportClause) ||
            node.exportClause.elements.some(
              (el) =>
                !el.isTypeOnly &&
                HISTORY_ARTIFACTS_WRITER_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('fs-write-import:history-artifacts-writer')
          }
        }
        if (resolved === 'packages/backend/src/platform/persistence/schema/history/catalog.ts') {
          if (
            !node.exportClause ||
            !ts.isNamedExports(node.exportClause) ||
            node.exportClause.elements.some(
              (el) =>
                !el.isTypeOnly && HISTORY_CATALOG_DB_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('banned-import:history-catalog-db')
          }
        }
        recordSpec(spec)
      }
    } else if (ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (expr.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) recordSpec(arg.text)
      } else if (ts.isIdentifier(expr) && expr.text === 'require' && node.arguments.length >= 1) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) recordSpec(arg.text)
      }
      if (ts.isIdentifier(expr)) {
        if (SHARED_CORPUS_HELPER_CALLEES.has(expr.text)) usesCorpus = true
        if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(expr.text))
          violations.add(`test-global:${expr.text}`)
        if (checkIoVectors) {
          if (FS_WRITE_NAMES.has(expr.text)) violations.add(`fs-write:${expr.text}`)
          else if (DB_HELPER_IDENTIFIERS.has(expr.text)) violations.add(`db-helper:${expr.text}`)
          else if (expr.text === 'fetch') violations.add('network:fetch')
          else if (expr.text === 'setInterval' || expr.text === 'setTimeout')
            violations.add(`timer:${expr.text}`)
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const recv = unwrapExpr(expr.expression)
        const prop = expr.name.text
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
            violations.add(`test-global:${recv.text}.${prop}`)
          }
          if (recv.text === 'process' && BANNED_PROCESS_METHODS.has(prop)) {
            violations.add(`process-call:process.${prop}`)
          }
          if (checkIoVectors) {
            if (
              recv.text === 'Bun' &&
              (prop === 'write' ||
                prop === 'spawn' ||
                prop === 'spawnSync' ||
                prop === 'serve' ||
                prop === 'sleep')
            ) {
              violations.add(`bun-io:Bun.${prop}`)
            }
            if (fsNamespaceAliases.has(recv.text) && FS_WRITE_NAMES.has(prop)) {
              violations.add(`fs-write:${recv.text}.${prop}`)
            }
            if (
              (recv.text === 'globalThis' || recv.text === 'global') &&
              (prop === 'fetch' || prop === 'setTimeout' || prop === 'setInterval')
            ) {
              violations.add(`global-io:${recv.text}.${prop}`)
            }
          }
          if (
            (recv.text === 'Object' &&
              (prop === 'assign' || prop === 'defineProperty' || prop === 'defineProperties')) ||
            (recv.text === 'Reflect' && (prop === 'set' || prop === 'deleteProperty'))
          ) {
            const firstArg = node.arguments[0]
            if (firstArg) {
              if (isProcessEnvExpr(firstArg))
                violations.add(`process-env-write:${recv.text}.${prop}`)
              else if (isProcessStreamExpr(firstArg))
                violations.add(`process-stream-write:${recv.text}.${prop}`)
              else if (isMutableGlobalObjectExpr(firstArg))
                violations.add(`global-write:${recv.text}.${prop}`)
            }
          }
        } else if (isProcessStreamExpr(recv) && prop === 'write') {
          violations.add('process-stream-write')
        } else if (
          checkIoVectors &&
          ts.isPropertyAccessExpression(recv) &&
          ts.isIdentifier(recv.expression) &&
          fsNamespaceAliases.has(recv.expression.text) &&
          recv.name.text === 'promises' &&
          FS_WRITE_NAMES.has(prop)
        ) {
          violations.add(`fs-write:${recv.expression.text}.promises.${prop}`)
        }
      }
    } else if (ts.isNewExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        checkIoVectors &&
        ts.isIdentifier(expr) &&
        (expr.text === 'WebSocket' || expr.text === 'Worker')
      ) {
        violations.add(`network-worker:new ${expr.text}`)
      }
    } else if (ts.isBinaryExpression(node) && ASSIGNMENT_OPS.has(node.operatorToken.kind)) {
      const hit = writeTargetViolation(node.left)
      if (hit) violations.add(hit)
    } else if (ts.isDeleteExpression(node)) {
      const hit = writeTargetViolation(node.expression)
      if (hit) violations.add(hit)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (relPath.startsWith('packages/backend/tests/')) {
    validateScopedEnvUsage(relPath, source, resolveImport, violations)
    validateScopedSpyUsage(relPath, source, resolveImport, violations)
    validateScopedRouteRegistryUsage(relPath, source, resolveImport, violations)
    validateScopedLoggerUsage(relPath, source, resolveImport, violations)
  }

  return {
    violations: [...violations].sort((a, b) => a.localeCompare(b)),
    valueImports: [...valueImports].sort((a, b) => a.localeCompare(b)),
    usesCorpus,
  }
}

export function collectTransitiveSharedBatchPurity(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<string, SharedBatchFileAnalysis>,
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
      result = analyzeSharedBatchPurity(current, text, resolveImport)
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
): { violations: string[]; valueImports: string[] } {
  if (relPath === SCOPED_ENV_HELPER_FILE || relPath === SCOPED_SPY_HELPER_FILE) {
    return { violations: [], valueImports: [] }
  }
  const isAuditedSupport = SQLITE_MIGRATION_AUDITED_SUPPORT_FILES.has(relPath)
  const source = parseCachedSourceFile(relPath, text)
  const violations = new Set<string>()
  const valueImports = new Set<string>()

  if (MUTABLE_SINGLETON_FILES.has(relPath) && !isAuditedSupport) {
    violations.add(`mutable-singleton:${relPath}`)
  }

  const recordSpec = (spec: string) => {
    if (BANNED_SQLITE_MIGRATION_IMPORTS.has(spec)) {
      violations.add(`banned-import:${spec}`)
      return
    }
    const resolved = resolveImport(relPath, spec)
    if (resolved) valueImports.add(resolved)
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
        if (resolved === 'packages/backend/src/platform/logging/logger.ts') {
          if (
            !clause?.namedBindings ||
            !ts.isNamedImports(clause.namedBindings) ||
            clause.namedBindings.elements.some(
              (el) =>
                !el.isTypeOnly && LOGGER_MUTATOR_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('mutable-singleton:logger-mutator')
          }
        }
        if (resolved === 'packages/backend/src/bootstrap/persistenceSchema.ts') {
          if (
            !clause?.namedBindings ||
            !ts.isNamedImports(clause.namedBindings) ||
            clause.namedBindings.elements.some(
              (el) =>
                !el.isTypeOnly &&
                PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('mutable-singleton:persistenceSchema-mutator')
          }
        }
        if (resolved === 'packages/backend/src/platform/persistence/schema/history/artifacts.ts') {
          if (
            !clause?.namedBindings ||
            !ts.isNamedImports(clause.namedBindings) ||
            clause.namedBindings.elements.some(
              (el) =>
                !el.isTypeOnly &&
                HISTORY_ARTIFACTS_WRITER_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('fs-write-import:history-artifacts-writer')
          }
        }
        recordSpec(spec)
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      let isTypeOnly = Boolean(node.isTypeOnly)
      if (
        !isTypeOnly &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        isTypeOnly = true
      }
      if (!isTypeOnly) {
        const spec = node.moduleSpecifier.text
        const resolved = resolveImport(relPath, spec)
        if (resolved === 'packages/backend/src/platform/logging/logger.ts') {
          if (
            !node.exportClause ||
            !ts.isNamedExports(node.exportClause) ||
            node.exportClause.elements.some(
              (el) =>
                !el.isTypeOnly && LOGGER_MUTATOR_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('mutable-singleton:logger-mutator')
          }
        }
        if (resolved === 'packages/backend/src/bootstrap/persistenceSchema.ts') {
          if (
            !node.exportClause ||
            !ts.isNamedExports(node.exportClause) ||
            node.exportClause.elements.some(
              (el) =>
                !el.isTypeOnly &&
                PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('mutable-singleton:persistenceSchema-mutator')
          }
        }
        if (resolved === 'packages/backend/src/platform/persistence/schema/history/artifacts.ts') {
          if (
            !node.exportClause ||
            !ts.isNamedExports(node.exportClause) ||
            node.exportClause.elements.some(
              (el) =>
                !el.isTypeOnly &&
                HISTORY_ARTIFACTS_WRITER_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('fs-write-import:history-artifacts-writer')
          }
        }
        recordSpec(spec)
      }
    } else if (ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (expr.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) recordSpec(arg.text)
      } else if (ts.isIdentifier(expr) && expr.text === 'require' && node.arguments.length >= 1) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) recordSpec(arg.text)
      }
      if (ts.isIdentifier(expr)) {
        if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(expr.text)) {
          violations.add(`test-global:${expr.text}`)
        }
        if (BANNED_SQLITE_MIGRATION_PG_HELPERS.has(expr.text)) {
          violations.add(`pg-helper:${expr.text}`)
        }
        if (!isAuditedSupport && expr.text === 'fetch') {
          violations.add('network:fetch')
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const recv = unwrapExpr(expr.expression)
        const prop = expr.name.text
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
            violations.add(`test-global:${recv.text}.${prop}`)
          }
          if (recv.text === 'process' && BANNED_PROCESS_METHODS.has(prop)) {
            violations.add(`process-call:process.${prop}`)
          }
          if (
            recv.text === 'Bun' &&
            (prop === 'spawn' || prop === 'spawnSync' || prop === 'serve')
          ) {
            violations.add(`bun-io:Bun.${prop}`)
          }
          if ((recv.text === 'globalThis' || recv.text === 'global') && prop === 'fetch') {
            violations.add(`global-io:${recv.text}.${prop}`)
          }
          if (
            (recv.text === 'Object' &&
              (prop === 'assign' || prop === 'defineProperty' || prop === 'defineProperties')) ||
            (recv.text === 'Reflect' && (prop === 'set' || prop === 'deleteProperty'))
          ) {
            const firstArg = node.arguments[0]
            if (firstArg) {
              if (isProcessEnvExpr(firstArg))
                violations.add(`process-env-write:${recv.text}.${prop}`)
              else if (isProcessStreamExpr(firstArg))
                violations.add(`process-stream-write:${recv.text}.${prop}`)
              else if (isMutableGlobalObjectExpr(firstArg))
                violations.add(`global-write:${recv.text}.${prop}`)
            }
          }
        } else if (isProcessStreamExpr(recv) && prop === 'write') {
          violations.add('process-stream-write')
        }
      }
    } else if (ts.isNewExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (ts.isIdentifier(expr) && (expr.text === 'WebSocket' || expr.text === 'Worker')) {
        violations.add(`network-worker:new ${expr.text}`)
      }
    } else if (ts.isBinaryExpression(node) && ASSIGNMENT_OPS.has(node.operatorToken.kind)) {
      const hit = writeTargetViolation(node.left)
      if (hit) violations.add(hit)
    } else if (ts.isDeleteExpression(node)) {
      const hit = writeTargetViolation(node.expression)
      if (hit) violations.add(hit)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (relPath.startsWith('packages/backend/tests/') && !isAuditedSupport) {
    validateScopedEnvUsage(relPath, source, resolveImport, violations)
    validateScopedSpyUsage(relPath, source, resolveImport, violations)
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
      result = analyzeSqliteMigrationBatchPurity(current, text, resolveImport)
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
  const source = parseCachedSourceFile(relPath, text)
  const violations = new Set<string>()
  const valueImports = new Set<string>()
  const fsNamespaceAliases = new Set<string>(['fs', 'fsPromises'])

  if (MUTABLE_SINGLETON_FILES.has(relPath) && !isAuditedSupport) {
    violations.add(`mutable-singleton:${relPath}`)
  }

  const recordSpec = (spec: string) => {
    if (!isAuditedSupport && BANNED_SQLITE_INMEMORY_IMPORTS.has(spec)) {
      violations.add(`banned-import:${spec}`)
      return
    }
    const resolved = resolveImport(relPath, spec)
    if (resolved && !isAuditedSupport) valueImports.add(resolved)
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
        if (!isAuditedSupport && resolved === 'packages/backend/src/platform/logging/logger.ts') {
          if (
            !clause?.namedBindings ||
            !ts.isNamedImports(clause.namedBindings) ||
            clause.namedBindings.elements.some(
              (el) =>
                !el.isTypeOnly && LOGGER_MUTATOR_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('mutable-singleton:logger-mutator')
          }
        }
        if (
          !isAuditedSupport &&
          resolved === 'packages/backend/src/bootstrap/persistenceSchema.ts'
        ) {
          if (
            !clause?.namedBindings ||
            !ts.isNamedImports(clause.namedBindings) ||
            clause.namedBindings.elements.some(
              (el) =>
                !el.isTypeOnly &&
                PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('mutable-singleton:persistenceSchema-mutator')
          }
        }
        if (
          isTestSide &&
          !isAuditedSupport &&
          (spec === 'node:fs' ||
            spec === 'fs' ||
            spec === 'node:fs/promises' ||
            spec === 'fs/promises')
        ) {
          if (clause?.name) fsNamespaceAliases.add(clause.name.text)
          if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
            fsNamespaceAliases.add(clause.namedBindings.name.text)
          }
          if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (!el.isTypeOnly && FS_WRITE_NAMES.has((el.propertyName ?? el.name).text)) {
                violations.add(`fs-write-import:${(el.propertyName ?? el.name).text}`)
              }
            }
          }
        }
        recordSpec(spec)
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      let isTypeOnly = Boolean(node.isTypeOnly)
      if (
        !isTypeOnly &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        isTypeOnly = true
      }
      if (!isTypeOnly) {
        const spec = node.moduleSpecifier.text
        const resolved = resolveImport(relPath, spec)
        if (!isAuditedSupport && resolved === 'packages/backend/src/platform/logging/logger.ts') {
          if (
            !node.exportClause ||
            !ts.isNamedExports(node.exportClause) ||
            node.exportClause.elements.some(
              (el) =>
                !el.isTypeOnly && LOGGER_MUTATOR_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('mutable-singleton:logger-mutator')
          }
        }
        if (
          !isAuditedSupport &&
          resolved === 'packages/backend/src/bootstrap/persistenceSchema.ts'
        ) {
          if (
            !node.exportClause ||
            !ts.isNamedExports(node.exportClause) ||
            node.exportClause.elements.some(
              (el) =>
                !el.isTypeOnly &&
                PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS.has((el.propertyName ?? el.name).text),
            )
          ) {
            violations.add('mutable-singleton:persistenceSchema-mutator')
          }
        }
        recordSpec(spec)
      }
    } else if (ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require')) &&
        node.arguments.length >= 1
      ) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) recordSpec(arg.text)
      }
      if (!isAuditedSupport) {
        if (ts.isIdentifier(expr)) {
          if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(expr.text)) {
            violations.add(`test-global:${expr.text}`)
          }
          if (expr.text === 'fetch') violations.add('network:fetch')
          if (isTestSide && FS_WRITE_NAMES.has(expr.text)) {
            violations.add(`fs-write:${expr.text}`)
          }
          if (expr.text === 'describeEachProvider' && node.arguments.length >= 3) {
            const third = unwrapExpr(node.arguments[2]!)
            if (isExactSqliteOnlyProviderOption(third)) {
              // RFC-691 T1c: Exact single-key literal `{ providers: ['sqlite'] }` is SQLite-only safe.
            } else if (ts.isObjectLiteralExpression(third)) {
              for (const prop of third.properties) {
                if (ts.isSpreadAssignment(prop)) {
                  violations.add('provider-override:describeEachProvider-spread-options')
                } else if (
                  ts.isPropertyAssignment(prop) ||
                  ts.isShorthandPropertyAssignment(prop)
                ) {
                  if (ts.isComputedPropertyName(prop.name)) {
                    violations.add('provider-override:describeEachProvider-computed-key')
                  } else {
                    const keyName =
                      ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
                        ? prop.name.text
                        : null
                    if (keyName === 'providers') {
                      violations.add('provider-override:describeEachProvider')
                    }
                  }
                }
              }
            } else {
              violations.add('provider-override:describeEachProvider-dynamic-options')
            }
          }
        } else if (ts.isPropertyAccessExpression(expr)) {
          const recv = unwrapExpr(expr.expression)
          const prop = expr.name.text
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
              violations.add(`test-global:${recv.text}.${prop}`)
            }
            if (recv.text === 'process' && BANNED_PROCESS_METHODS.has(prop)) {
              violations.add(`process-call:process.${prop}`)
            }
            if (
              recv.text === 'Bun' &&
              (prop === 'spawn' ||
                prop === 'spawnSync' ||
                prop === 'serve' ||
                (isTestSide && prop === 'write'))
            ) {
              violations.add(`bun-io:Bun.${prop}`)
            }
            if (isTestSide && fsNamespaceAliases.has(recv.text) && FS_WRITE_NAMES.has(prop)) {
              violations.add(`fs-write:${recv.text}.${prop}`)
            }
            if ((recv.text === 'globalThis' || recv.text === 'global') && prop === 'fetch') {
              violations.add(`global-io:${recv.text}.${prop}`)
            }
            if (
              (recv.text === 'Object' &&
                (prop === 'assign' || prop === 'defineProperty' || prop === 'defineProperties')) ||
              (recv.text === 'Reflect' && (prop === 'set' || prop === 'deleteProperty'))
            ) {
              const firstArg = node.arguments[0]
              if (firstArg) {
                if (isProcessEnvExpr(firstArg))
                  violations.add(`process-env-write:${recv.text}.${prop}`)
                else if (isProcessStreamExpr(firstArg))
                  violations.add(`process-stream-write:${recv.text}.${prop}`)
                else if (isMutableGlobalObjectExpr(firstArg))
                  violations.add(`global-write:${recv.text}.${prop}`)
              }
            }
          } else if (isProcessStreamExpr(recv) && prop === 'write') {
            violations.add('process-stream-write')
          } else if (
            isTestSide &&
            ts.isPropertyAccessExpression(recv) &&
            ts.isIdentifier(recv.expression) &&
            fsNamespaceAliases.has(recv.expression.text) &&
            recv.name.text === 'promises' &&
            FS_WRITE_NAMES.has(prop)
          ) {
            violations.add(`fs-write:${recv.expression.text}.promises.${prop}`)
          }
        }
      }
    } else if (!isAuditedSupport && ts.isNewExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (ts.isIdentifier(expr) && (expr.text === 'WebSocket' || expr.text === 'Worker')) {
        violations.add(`network-worker:new ${expr.text}`)
      }
    } else if (
      !isAuditedSupport &&
      ts.isBinaryExpression(node) &&
      ASSIGNMENT_OPS.has(node.operatorToken.kind)
    ) {
      const hit = writeTargetViolation(node.left)
      if (hit) violations.add(hit)
    } else if (!isAuditedSupport && ts.isDeleteExpression(node)) {
      const hit = writeTargetViolation(node.expression)
      if (hit) violations.add(hit)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (isTestSide && !isAuditedSupport) {
    validateScopedEnvUsage(relPath, source, resolveImport, violations)
    validateScopedSpyUsage(relPath, source, resolveImport, violations)
    validateScopedRouteRegistryUsage(relPath, source, resolveImport, violations)
    validateScopedLoggerUsage(relPath, source, resolveImport, violations)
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
      result = analyzeSqliteInMemoryBatchPurity(current, text, resolveImport)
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

export const SQLITE_APP_AUDITED_SUPPORT_FILES = new Set([
  ...SQLITE_INMEMORY_AUDITED_SUPPORT_FILES,
  'packages/backend/tests/helpers/sharedPoolReset.ts',
  'packages/backend/tests/helpers/epoch2RuntimePorts.ts',
  'packages/backend/tests/helpers/providerHttpApplicationScope.ts',
  'packages/backend/tests/helpers/providerHttpApplication.ts',
])

export const SQLITE_APP_BANNED_TEST_SYMBOLS = new Set([
  'startSystemMockSuite',
  'startDaemon',
  'startGitHttpRemote',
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
  const source = parseCachedSourceFile(relPath, text)
  const violations = new Set<string>()
  const valueImports = new Set<string>()

  if (SQLITE_APP_UNRESETTABLE_SINGLETONS.has(relPath) && !isAudited) {
    violations.add(`unresettable-singleton:${relPath}`)
  }
  if (isTestSide && !isAudited && relPath.includes('system-mock')) {
    violations.add('system-mock-test')
  }

  const visit = (node: ts.Node) => {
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
      if (!isTypeOnly && !isAudited) {
        const spec = node.moduleSpecifier.text
        if (isTestSide && BANNED_SQLITE_INMEMORY_IMPORTS.has(spec)) {
          violations.add(`banned-import:${spec}`)
        }
        if (spec === '@agent-workflow/system-mocks') {
          violations.add('banned-import:system-mocks')
        }
        if (isTestSide && clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue
            const orig = (el.propertyName ?? el.name).text
            if (SQLITE_APP_BANNED_TEST_SYMBOLS.has(orig)) {
              violations.add(`banned-sym:${orig}`)
            }
          }
        }
        const resolved = resolveImport(relPath, spec)
        if (resolved) valueImports.add(resolved)
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly &&
      !isAudited
    ) {
      const resolved = resolveImport(relPath, node.moduleSpecifier.text)
      if (resolved) valueImports.add(resolved)
    } else if (!isAudited && isTestSide && ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require')) &&
        node.arguments.length >= 1
      ) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (
          (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
          isMinDefaultTimeoutSpecifier(relPath, arg.text, resolveImport)
        ) {
          violations.add('min-default-timeout:dynamic-import-disallowed')
        }
      }
      if (ts.isIdentifier(expr)) {
        if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(expr.text)) {
          violations.add(`test-global:${expr.text}`)
        }
        if (SQLITE_APP_BANNED_TEST_SYMBOLS.has(expr.text)) {
          violations.add(`banned-call:${expr.text}`)
        }
        if (expr.text === 'describeEachProvider' && node.arguments.length >= 3) {
          const third = unwrapExpr(node.arguments[2]!)
          if (isExactSqliteOnlyProviderOption(third)) {
            // RFC-691 T1c: Exact single-key literal `{ providers: ['sqlite'] }` is SQLite-only safe.
          } else if (ts.isObjectLiteralExpression(third)) {
            for (const p of third.properties) {
              if (ts.isSpreadAssignment(p)) violations.add('provider-override:spread')
              else if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
                if (ts.isComputedPropertyName(p.name)) violations.add('provider-override:computed')
                else {
                  const key =
                    ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null
                  if (key === 'providers') violations.add('provider-override')
                }
              }
            }
          } else {
            violations.add('provider-override:dynamic')
          }
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const recv = unwrapExpr(expr.expression)
        const prop = expr.name.text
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
            violations.add(`test-global:${recv.text}.${prop}`)
          }
          if (recv.text === 'process' && BANNED_PROCESS_METHODS.has(prop)) {
            violations.add(`process-call:process.${prop}`)
          }
          if (
            recv.text === 'Bun' &&
            (prop === 'spawn' || prop === 'spawnSync' || prop === 'serve')
          ) {
            violations.add(`bun-io:Bun.${prop}`)
          }
          if (
            (recv.text === 'Object' &&
              (prop === 'assign' || prop === 'defineProperty' || prop === 'defineProperties')) ||
            (recv.text === 'Reflect' && (prop === 'set' || prop === 'deleteProperty'))
          ) {
            const firstArg = node.arguments[0]
            if (firstArg) {
              if (isProcessEnvExpr(firstArg)) violations.add('process-env-write')
              else if (isMutableGlobalObjectExpr(firstArg)) {
                violations.add(`global-write:${recv.text}.${prop}`)
              }
            }
          }
        }
      }
    } else if (!isAudited && isTestSide && ts.isNewExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (ts.isIdentifier(expr) && (expr.text === 'WebSocket' || expr.text === 'Worker')) {
        violations.add(`new:${expr.text}`)
      }
    } else if (
      !isAudited &&
      isTestSide &&
      ts.isBinaryExpression(node) &&
      ASSIGNMENT_OPS.has(node.operatorToken.kind)
    ) {
      const hit = writeTargetViolation(node.left)
      if (hit) violations.add(hit)
    } else if (!isAudited && isTestSide && ts.isDeleteExpression(node)) {
      const hit = writeTargetViolation(node.expression)
      if (hit) violations.add(hit)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (isTestSide && !isAudited) {
    validateScopedEnvUsage(relPath, source, resolveImport, violations)
    validateScopedSpyUsage(relPath, source, resolveImport, violations)
    validateScopedRouteRegistryUsage(relPath, source, resolveImport, violations)
    validateScopedLoggerUsage(relPath, source, resolveImport, violations)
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
      result = analyzeSqliteAppBatchPurity(current, text, resolveImport)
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
): boolean {
  return collectTransitiveSharedBatchPurity(entryRelPath, readSource, resolveImport, analysisCache)
    .usesCorpus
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
  const source = parseCachedSourceFile(relPath, text)
  let hit = false
  const childTests: string[] = []
  const visit = (node: ts.Node) => {
    if (hit) return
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
      if (!isTypeOnly) {
        const spec = node.moduleSpecifier.text
        if (ZERO_PG_IMPORTS.has(spec)) {
          hit = true
          return
        }
        const resolved = resolveImport(relPath, spec)
        if (resolved && resolved.startsWith('packages/backend/tests/')) childTests.push(resolved)
        if (
          resolved &&
          relPath.startsWith('packages/backend/tests/') &&
          (resolved.endsWith('postgresqlDatabaseClient.ts') ||
            resolved.endsWith('postgresqlPool.ts') ||
            resolved.endsWith('postgresqlClient.ts'))
        ) {
          hit = true
          return
        }
      }
    } else if (ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (ts.isIdentifier(expr) && ZERO_PG_IDENTIFIERS.has(expr.text)) {
        hit = true
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (!hit) {
    for (const child of childTests) {
      if (usesPostgresqlTransitively(child, readRepo, resolveImport, memo, visiting)) {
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
): { violations: string[]; valueImports: string[]; usesGitHttpRemote: boolean } {
  if (
    relPath === SCOPED_ENV_HELPER_FILE ||
    relPath === SCOPED_SPY_HELPER_FILE ||
    relPath === SCOPED_ROUTE_REGISTRY_HELPER_FILE ||
    relPath === SCOPED_LOGGER_HELPER_FILE
  ) {
    return { violations: [], valueImports: [], usesGitHttpRemote: false }
  }
  if (relPath === GIT_HTTP_REMOTE_HELPER_FILE) {
    return { violations: [], valueImports: [], usesGitHttpRemote: true }
  }
  const isAudited = SQLITE_GIT_HTTP_AUDITED_SUPPORT_FILES.has(relPath)
  const isTestSide = relPath.startsWith('packages/backend/tests/')
  const source = parseCachedSourceFile(relPath, text)
  const violations = new Set<string>()
  const valueImports = new Set<string>()
  const gitChildProcNames = new Set<string>()
  const gitChildProcImportIds = new Set<ts.Identifier>()

  if (SQLITE_APP_UNRESETTABLE_SINGLETONS.has(relPath) && !isAudited) {
    violations.add(`unresettable-singleton:${relPath}`)
  }
  if (isTestSide && !isAudited && relPath.includes('system-mock')) {
    violations.add('system-mock-test')
  }

  const visit = (node: ts.Node) => {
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
      if (!isTypeOnly && !isAudited) {
        const spec = node.moduleSpecifier.text
        if (isTestSide && BANNED_SQLITE_GIT_HTTP_IMPORTS.has(spec)) {
          violations.add(`banned-import:${spec}`)
        }
        if (isTestSide && (spec === 'node:child_process' || spec === 'child_process')) {
          if (clause?.name) violations.add(`banned-child-process-import:default`)
          if (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)) {
            violations.add(`banned-child-process-import:namespace`)
          } else {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue
              const orig = (el.propertyName ?? el.name).text
              if (orig === 'execFileSync' || orig === 'spawnSync') {
                gitChildProcNames.add(el.name.text)
                gitChildProcImportIds.add(el.name)
              } else {
                violations.add(`banned-child-process-import:${orig}`)
              }
            }
          }
        }
        if (spec === '@agent-workflow/system-mocks') {
          violations.add('banned-import:system-mocks')
        }
        if (isTestSide && clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue
            const orig = (el.propertyName ?? el.name).text
            if (SQLITE_GIT_HTTP_BANNED_TEST_SYMBOLS.has(orig)) {
              violations.add(`banned-sym:${orig}`)
            }
          }
        }
        const resolved = resolveImport(relPath, spec)
        if (resolved) valueImports.add(resolved)
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly &&
      !isAudited
    ) {
      const resolved = resolveImport(relPath, node.moduleSpecifier.text)
      if (resolved) valueImports.add(resolved)
    } else if (!isAudited && isTestSide && ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require')) &&
        node.arguments.length >= 1
      ) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (
          (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
          isMinDefaultTimeoutSpecifier(relPath, arg.text, resolveImport)
        ) {
          violations.add('min-default-timeout:dynamic-import-disallowed')
        }
      }
      if (ts.isIdentifier(expr)) {
        if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(expr.text)) {
          violations.add(`test-global:${expr.text}`)
        }
        if (SQLITE_GIT_HTTP_BANNED_TEST_SYMBOLS.has(expr.text)) {
          violations.add(`banned-call:${expr.text}`)
        }
        if (gitChildProcNames.has(expr.text)) {
          const firstArg = node.arguments[0] ? unwrapExpr(node.arguments[0]) : undefined
          const isGitCmd =
            firstArg !== undefined &&
            (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) &&
            firstArg.text === 'git'
          if (!isGitCmd) {
            violations.add(`banned-child-process-cmd:${expr.text}`)
          }
        }
        if (expr.text === 'describeEachProvider' && node.arguments.length >= 3) {
          const third = unwrapExpr(node.arguments[2]!)
          if (isExactSqliteOnlyProviderOption(third)) {
            // Exact single-key literal `{ providers: ['sqlite'] }` is SQLite-only safe.
          } else if (ts.isObjectLiteralExpression(third)) {
            for (const p of third.properties) {
              if (ts.isSpreadAssignment(p)) violations.add('provider-override:spread')
              else if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
                if (ts.isComputedPropertyName(p.name)) violations.add('provider-override:computed')
                else {
                  const key =
                    ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null
                  if (key === 'providers') violations.add('provider-override')
                }
              }
            }
          } else {
            violations.add('provider-override:dynamic')
          }
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const recv = unwrapExpr(expr.expression)
        const prop = expr.name.text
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
            violations.add(`test-global:${recv.text}.${prop}`)
          }
          if (recv.text === 'process' && BANNED_PROCESS_METHODS.has(prop)) {
            violations.add(`process-call:process.${prop}`)
          }
          if (
            recv.text === 'Bun' &&
            (prop === 'spawn' || prop === 'spawnSync' || prop === 'serve')
          ) {
            violations.add(`bun-io:Bun.${prop}`)
          }
          if (
            (recv.text === 'Object' &&
              (prop === 'assign' || prop === 'defineProperty' || prop === 'defineProperties')) ||
            (recv.text === 'Reflect' && (prop === 'set' || prop === 'deleteProperty'))
          ) {
            const firstArg = node.arguments[0]
            if (firstArg) {
              if (isProcessEnvExpr(firstArg)) violations.add('process-env-write')
              else if (isMutableGlobalObjectExpr(firstArg)) {
                violations.add(`global-write:${recv.text}.${prop}`)
              }
            }
          }
        }
      }
    } else if (!isAudited && isTestSide && ts.isNewExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (ts.isIdentifier(expr) && (expr.text === 'WebSocket' || expr.text === 'Worker')) {
        violations.add(`new:${expr.text}`)
      }
    } else if (
      !isAudited &&
      isTestSide &&
      ts.isBinaryExpression(node) &&
      ASSIGNMENT_OPS.has(node.operatorToken.kind)
    ) {
      const hit = writeTargetViolation(node.left)
      if (hit) violations.add(hit)
    } else if (!isAudited && isTestSide && ts.isDeleteExpression(node)) {
      const hit = writeTargetViolation(node.expression)
      if (hit) violations.add(hit)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)

  if (isTestSide && !isAudited && gitChildProcNames.size > 0) {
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
          violations.add(`banned-child-process-escape:${node.text}`)
        }
      }
      ts.forEachChild(node, checkChildProcEscapes)
    }
    checkChildProcEscapes(source)
  }

  if (isTestSide && !isAudited) {
    validateScopedEnvUsage(relPath, source, resolveImport, violations)
    validateScopedSpyUsage(relPath, source, resolveImport, violations)
    validateScopedRouteRegistryUsage(relPath, source, resolveImport, violations)
    validateScopedLoggerUsage(relPath, source, resolveImport, violations)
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
      result = analyzeSqliteGitHttpBatchPurity(current, text, resolveImport)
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

export const MIGRATION_PG_V2_V3_EXCLUDED_FILENAME_RE = /(?:^|[-/])switch(?:[-.]|$)|pre-seq/

export const MIGRATION_PG_V2_V3_EXCLUDED_FILES = new Set([
  'packages/backend/tests/rfc625-source-manifest-native.test.ts',
  'packages/backend/tests/rfc395-ci-fixture-lifecycle.test.ts',
  'packages/backend/tests/rfc395-v3-switch-backup.test.ts',
])

export const MIGRATION_PG_V2_V3_HARNESS_CALLEES = new Set([
  'describeV1Providers',
  'describeR2Providers',
  'describeV2Providers',
  'describeV3Providers',
  'describeV3CrossProvider',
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
  const source = parseCachedSourceFile(relPath, text)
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

  const visit = (node: ts.Node) => {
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
      if (!isTypeOnly && !isAudited) {
        const spec = node.moduleSpecifier.text
        if (isTestSide && BANNED_SQLITE_INMEMORY_IMPORTS.has(spec)) {
          violations.add(`banned-import:${spec}`)
        }
        if (spec === '@agent-workflow/system-mocks') {
          violations.add('banned-import:system-mocks')
        }
        if (isTestSide && isMinDefaultTimeoutSpecifier(relPath, spec, resolveImport)) {
          if (clause?.name) violations.add('min-default-timeout:default-import-disallowed')
          if (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)) {
            violations.add('min-default-timeout:namespace-import-disallowed')
          } else {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue
              const orig = (el.propertyName ?? el.name).text
              if (orig !== 'ensureMinDefaultTimeout') {
                violations.add(`min-default-timeout:banned-import-symbol:${orig}`)
              }
            }
          }
        }
        if (isTestSide && clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue
            const orig = (el.propertyName ?? el.name).text
            if (MIGRATION_PG_V2_V3_BANNED_TEST_SYMBOLS.has(orig)) {
              violations.add(`banned-sym:${orig}`)
            }
          }
        }
        const resolved = resolveImport(relPath, spec)
        if (resolved && resolved.startsWith('packages/backend/tests/')) {
          valueImports.add(resolved)
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly &&
      !isAudited
    ) {
      const spec = node.moduleSpecifier.text
      if (isTestSide && isMinDefaultTimeoutSpecifier(relPath, spec, resolveImport)) {
        violations.add('min-default-timeout:reexport-disallowed')
      }
      const resolved = resolveImport(relPath, spec)
      if (resolved && resolved.startsWith('packages/backend/tests/')) {
        valueImports.add(resolved)
      }
    } else if (!isAudited && isTestSide && ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require')) &&
        node.arguments.length >= 1
      ) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (
          (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
          isMinDefaultTimeoutSpecifier(relPath, arg.text, resolveImport)
        ) {
          violations.add('min-default-timeout:dynamic-import-disallowed')
        }
      }
      if (ts.isIdentifier(expr)) {
        if (MIGRATION_PG_V2_V3_HARNESS_CALLEES.has(expr.text)) {
          usesV2V3Harness = true
        }
        if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(expr.text)) {
          violations.add(`test-global:${expr.text}`)
        }
        if (MIGRATION_PG_V2_V3_BANNED_TEST_SYMBOLS.has(expr.text)) {
          violations.add(`banned-call:${expr.text}`)
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const recv = unwrapExpr(expr.expression)
        const prop = expr.name.text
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
            violations.add(`test-global:${recv.text}.${prop}`)
          }
          if (recv.text === 'process' && BANNED_PROCESS_METHODS.has(prop)) {
            violations.add(`process-call:process.${prop}`)
          }
          if (
            recv.text === 'Bun' &&
            (prop === 'spawn' || prop === 'spawnSync' || prop === 'serve')
          ) {
            violations.add(`bun-io:Bun.${prop}`)
          }
          if (
            (recv.text === 'Object' &&
              (prop === 'assign' || prop === 'defineProperty' || prop === 'defineProperties')) ||
            (recv.text === 'Reflect' && (prop === 'set' || prop === 'deleteProperty'))
          ) {
            const firstArg = node.arguments[0]
            if (firstArg) {
              if (isProcessEnvExpr(firstArg)) violations.add('process-env-write')
              else if (isMutableGlobalObjectExpr(firstArg)) {
                violations.add(`global-write:${recv.text}.${prop}`)
              }
            }
          }
        }
      }
    } else if (!isAudited && isTestSide && ts.isNewExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        ts.isIdentifier(expr) &&
        (expr.text === 'SQL' || expr.text === 'WebSocket' || expr.text === 'Worker')
      ) {
        violations.add(`new:${expr.text}`)
      }
    } else if (
      !isAudited &&
      isTestSide &&
      ts.isBinaryExpression(node) &&
      ASSIGNMENT_OPS.has(node.operatorToken.kind)
    ) {
      const hit = writeTargetViolation(node.left)
      if (hit) violations.add(hit)
    } else if (!isAudited && isTestSide && ts.isDeleteExpression(node)) {
      const hit = writeTargetViolation(node.expression)
      if (hit) violations.add(hit)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (isTestSide && !isAudited) {
    validateScopedEnvUsage(relPath, source, resolveImport, violations)
    validateScopedSpyUsage(relPath, source, resolveImport, violations)
    validateScopedRouteRegistryUsage(relPath, source, resolveImport, violations)
    validateScopedLoggerUsage(relPath, source, resolveImport, violations)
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
      result = analyzeMigrationPgV2V3BatchPurity(current, text, resolveImport)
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
])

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
  const isAudited = SQLITE_GIT_SUBPROCESS_AUDITED_SUPPORT_FILES.has(relPath)
  const isTestSide = relPath.startsWith('packages/backend/tests/')
  const source = parseCachedSourceFile(relPath, text)
  const violations = new Set<string>()
  const valueImports = new Set<string>()
  const gitChildProcNames = new Set<string>()
  const gitChildProcImportIds = new Set<ts.Identifier>()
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

  const visit = (node: ts.Node) => {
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
      if (!isTypeOnly && !isAudited) {
        const spec = node.moduleSpecifier.text
        if (isTestSide && BANNED_SQLITE_GIT_HTTP_IMPORTS.has(spec)) {
          violations.add(`banned-import:${spec}`)
        }
        if (isTestSide && (spec === 'node:child_process' || spec === 'child_process')) {
          if (clause?.name) violations.add('banned-child-process-import:default')
          if (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)) {
            violations.add('banned-child-process-import:namespace')
          } else {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue
              const orig = (el.propertyName ?? el.name).text
              if (orig === 'execFileSync' || orig === 'spawnSync') {
                gitChildProcNames.add(el.name.text)
                gitChildProcImportIds.add(el.name)
              } else {
                violations.add(`banned-child-process-import:${orig}`)
              }
            }
          }
        }
        if (
          spec === '@agent-workflow/system-mocks' ||
          spec.startsWith('@agent-workflow/system-mocks/')
        ) {
          violations.add('banned-import:system-mocks')
        }
        if (isTestSide && isMinDefaultTimeoutSpecifier(relPath, spec, resolveImport)) {
          if (clause?.name) violations.add('min-default-timeout:default-import-disallowed')
          if (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)) {
            violations.add('min-default-timeout:namespace-import-disallowed')
          } else {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue
              const orig = (el.propertyName ?? el.name).text
              if (orig !== 'ensureMinDefaultTimeout') {
                violations.add(`min-default-timeout:banned-import-symbol:${orig}`)
              }
            }
          }
        }
        if (isTestSide && clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue
            const orig = (el.propertyName ?? el.name).text
            if (SQLITE_APP_BANNED_TEST_SYMBOLS.has(orig)) {
              violations.add(`banned-sym:${orig}`)
            }
          }
        }
        const resolved = resolveImport(relPath, spec)
        if (resolved) valueImports.add(resolved)
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly &&
      !isAudited
    ) {
      const spec = node.moduleSpecifier.text
      if (isTestSide && isMinDefaultTimeoutSpecifier(relPath, spec, resolveImport)) {
        violations.add('min-default-timeout:reexport-disallowed')
      }
      const resolved = resolveImport(relPath, spec)
      if (resolved) valueImports.add(resolved)
    } else if (!isAudited && isTestSide && ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require')) &&
        node.arguments.length >= 1
      ) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (
          (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
          isMinDefaultTimeoutSpecifier(relPath, arg.text, resolveImport)
        ) {
          violations.add('min-default-timeout:dynamic-import-disallowed')
        }
      }
      if (ts.isIdentifier(expr)) {
        if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(expr.text)) {
          violations.add(`test-global:${expr.text}`)
        }
        if (SQLITE_APP_BANNED_TEST_SYMBOLS.has(expr.text)) {
          violations.add(`banned-call:${expr.text}`)
        }
        if (gitChildProcNames.has(expr.text)) {
          const firstArg = node.arguments[0] ? unwrapExpr(node.arguments[0]) : undefined
          const isGitCmd =
            firstArg !== undefined &&
            (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) &&
            firstArg.text === 'git'
          if (!isGitCmd) {
            violations.add(`banned-child-process-cmd:${expr.text}`)
          } else {
            usesGitSubprocess = true
            checkGitArgsArrayForBannedFlags(node.arguments[1], violations)
          }
        }
        if (expr.text === 'describeEachProvider' && node.arguments.length >= 3) {
          const third = unwrapExpr(node.arguments[2]!)
          if (isExactSqliteOnlyProviderOption(third)) {
            // Exact single-key literal `{ providers: ['sqlite'] }` is SQLite-only safe.
          } else if (ts.isObjectLiteralExpression(third)) {
            for (const p of third.properties) {
              if (ts.isSpreadAssignment(p)) violations.add('provider-override:spread')
              else if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
                if (ts.isComputedPropertyName(p.name)) violations.add('provider-override:computed')
                else {
                  const key =
                    ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null
                  if (key === 'providers') violations.add('provider-override')
                }
              }
            }
          } else {
            violations.add('provider-override:dynamic')
          }
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const recv = unwrapExpr(expr.expression)
        const prop = expr.name.text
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
            violations.add(`test-global:${recv.text}.${prop}`)
          }
          if (recv.text === 'process' && BANNED_PROCESS_METHODS.has(prop)) {
            violations.add(`process-call:process.${prop}`)
          }
          if (recv.text === 'Bun') {
            if (prop === 'spawn' || prop === 'serve') {
              violations.add(`bun-io:Bun.${prop}`)
            } else if (prop === 'spawnSync') {
              const gitCmdArr = extractBunSpawnSyncGitCmdArray(node)
              if (!gitCmdArr) {
                violations.add('bun-io:Bun.spawnSync')
              } else {
                usesGitSubprocess = true
                checkGitArgsArrayForBannedFlags(gitCmdArr, violations)
              }
            }
          }
          if (
            (recv.text === 'Object' &&
              (prop === 'assign' || prop === 'defineProperty' || prop === 'defineProperties')) ||
            (recv.text === 'Reflect' && (prop === 'set' || prop === 'deleteProperty'))
          ) {
            const firstArg = node.arguments[0]
            if (firstArg) {
              if (isProcessEnvExpr(firstArg)) violations.add('process-env-write')
              else if (isMutableGlobalObjectExpr(firstArg)) {
                violations.add(`global-write:${recv.text}.${prop}`)
              }
            }
          }
        }
      }
    } else if (
      !isAudited &&
      isTestSide &&
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      isBannedGitConfigFlagLiteral(node.text)
    ) {
      violations.add(`banned-git-flag:${node.text}`)
    } else if (!isAudited && isTestSide && ts.isNewExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (ts.isIdentifier(expr) && (expr.text === 'WebSocket' || expr.text === 'Worker')) {
        violations.add(`new:${expr.text}`)
      }
    } else if (
      !isAudited &&
      isTestSide &&
      ts.isBinaryExpression(node) &&
      ASSIGNMENT_OPS.has(node.operatorToken.kind)
    ) {
      const hit = writeTargetViolation(node.left)
      if (hit) violations.add(hit)
    } else if (!isAudited && isTestSide && ts.isDeleteExpression(node)) {
      const hit = writeTargetViolation(node.expression)
      if (hit) violations.add(hit)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)

  if (isTestSide && !isAudited && gitChildProcNames.size > 0) {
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
          violations.add(`banned-child-process-escape:${node.text}`)
        }
      }
      ts.forEachChild(node, checkChildProcEscapes)
    }
    checkChildProcEscapes(source)
  }

  if (isTestSide && !isAudited) {
    validateScopedEnvUsage(relPath, source, resolveImport, violations)
    validateScopedSpyUsage(relPath, source, resolveImport, violations)
    validateScopedRouteRegistryUsage(relPath, source, resolveImport, violations)
    validateScopedLoggerUsage(relPath, source, resolveImport, violations)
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
      result = analyzeSqliteGitSubprocessBatchPurity(current, text, resolveImport)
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

export const MIGRATION_PG_EACH_PROVIDER_BANNED_ENV_NAMES = new Set([
  'AW_TEST_POSTGRESQL_URL',
  'RFC357_DATABASE_URL',
  'RFC359_DATABASE_URL',
])

const DROP_SCHEMA_RE = /\bDROP\s+SCHEMA\b/i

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
  const source = parseCachedSourceFile(relPath, text)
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

  const checkRawTextFragment = (raw: string) => {
    if (DROP_SCHEMA_RE.test(raw)) {
      violations.add('migration-each-provider:drop-schema')
    }
    for (const envName of MIGRATION_PG_EACH_PROVIDER_BANNED_ENV_NAMES) {
      if (raw.includes(envName)) {
        violations.add(`migration-each-provider:banned-pg-env:${envName}`)
      }
    }
  }

  const visit = (node: ts.Node) => {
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
      if (!isTypeOnly && !isAudited) {
        const spec = node.moduleSpecifier.text
        if (isTestSide && BANNED_SQLITE_INMEMORY_IMPORTS.has(spec)) {
          violations.add(`banned-import:${spec}`)
        }
        if (
          spec === '@agent-workflow/system-mocks' ||
          spec.startsWith('@agent-workflow/system-mocks/')
        ) {
          violations.add('banned-import:system-mocks')
        }
        if (isTestSide && isMinDefaultTimeoutSpecifier(relPath, spec, resolveImport)) {
          if (clause?.name) violations.add('min-default-timeout:default-import-disallowed')
          if (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)) {
            violations.add('min-default-timeout:namespace-import-disallowed')
          } else {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue
              const orig = (el.propertyName ?? el.name).text
              if (orig !== 'ensureMinDefaultTimeout') {
                violations.add(`min-default-timeout:banned-import-symbol:${orig}`)
              }
            }
          }
        }
        if (isTestSide && clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue
            const orig = (el.propertyName ?? el.name).text
            if (MIGRATION_PG_EACH_PROVIDER_BANNED_TEST_SYMBOLS.has(orig)) {
              violations.add(`banned-sym:${orig}`)
            }
          }
        }
        const resolved = resolveImport(relPath, spec)
        if (resolved) valueImports.add(resolved)
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly &&
      !isAudited
    ) {
      const spec = node.moduleSpecifier.text
      if (isTestSide && isMinDefaultTimeoutSpecifier(relPath, spec, resolveImport)) {
        violations.add('min-default-timeout:reexport-disallowed')
      }
      const resolved = resolveImport(relPath, spec)
      if (resolved) valueImports.add(resolved)
    } else if (!isAudited && isTestSide && ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require')) &&
        node.arguments.length >= 1
      ) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (
          (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
          isMinDefaultTimeoutSpecifier(relPath, arg.text, resolveImport)
        ) {
          violations.add('min-default-timeout:dynamic-import-disallowed')
        }
      }
      if (ts.isIdentifier(expr)) {
        if (MIGRATION_PG_EACH_PROVIDER_HARNESS_CALLEES.has(expr.text)) {
          usesEachProviderHarness = true
        }
        if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(expr.text)) {
          violations.add(`test-global:${expr.text}`)
        }
        if (MIGRATION_PG_EACH_PROVIDER_BANNED_TEST_SYMBOLS.has(expr.text)) {
          violations.add(`banned-call:${expr.text}`)
        }
        if (expr.text === 'describeEachProvider' && node.arguments.length >= 3) {
          const third = unwrapExpr(node.arguments[2]!)
          if (isExactSqliteOnlyProviderOption(third)) {
            // Exact single-key literal `{ providers: ['sqlite'] }` is safe.
          } else if (ts.isObjectLiteralExpression(third)) {
            for (const p of third.properties) {
              if (ts.isSpreadAssignment(p)) violations.add('provider-override:spread')
              else if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
                if (ts.isComputedPropertyName(p.name)) violations.add('provider-override:computed')
                else {
                  const key =
                    ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null
                  if (key === 'providers') violations.add('provider-override')
                }
              }
            }
          } else {
            violations.add('provider-override:dynamic')
          }
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const recv = unwrapExpr(expr.expression)
        const prop = expr.name.text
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
            violations.add(`test-global:${recv.text}.${prop}`)
          }
          if (recv.text === 'process' && BANNED_PROCESS_METHODS.has(prop)) {
            violations.add(`process-call:process.${prop}`)
          }
          if (
            recv.text === 'Bun' &&
            (prop === 'spawn' || prop === 'spawnSync' || prop === 'serve')
          ) {
            violations.add(`bun-io:Bun.${prop}`)
          }
          if (
            (recv.text === 'Object' &&
              (prop === 'assign' || prop === 'defineProperty' || prop === 'defineProperties')) ||
            (recv.text === 'Reflect' && (prop === 'set' || prop === 'deleteProperty'))
          ) {
            const firstArg = node.arguments[0]
            if (firstArg) {
              if (isProcessEnvExpr(firstArg)) violations.add('process-env-write')
              else if (isMutableGlobalObjectExpr(firstArg)) {
                violations.add(`global-write:${recv.text}.${prop}`)
              }
            }
          }
        }
      }
    } else if (!isAudited && isTestSide && ts.isPropertyAccessExpression(node)) {
      if (
        isProcessEnvExpr(node.expression) &&
        MIGRATION_PG_EACH_PROVIDER_BANNED_ENV_NAMES.has(node.name.text)
      ) {
        violations.add(`migration-each-provider:banned-pg-env:${node.name.text}`)
      }
    } else if (
      !isAudited &&
      isTestSide &&
      (ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node))
    ) {
      checkRawTextFragment(node.text)
    } else if (!isAudited && isTestSide && ts.isNewExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        ts.isIdentifier(expr) &&
        (expr.text === 'SQL' || expr.text === 'WebSocket' || expr.text === 'Worker')
      ) {
        violations.add(`new:${expr.text}`)
      }
    } else if (
      !isAudited &&
      isTestSide &&
      ts.isBinaryExpression(node) &&
      ASSIGNMENT_OPS.has(node.operatorToken.kind)
    ) {
      const hit = writeTargetViolation(node.left)
      if (hit) violations.add(hit)
    } else if (!isAudited && isTestSide && ts.isDeleteExpression(node)) {
      const hit = writeTargetViolation(node.expression)
      if (hit) violations.add(hit)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (isTestSide && !isAudited) {
    validateScopedEnvUsage(relPath, source, resolveImport, violations)
    validateScopedSpyUsage(relPath, source, resolveImport, violations)
    validateScopedRouteRegistryUsage(relPath, source, resolveImport, violations)
    validateScopedLoggerUsage(relPath, source, resolveImport, violations)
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
      result = analyzeMigrationPgEachProviderBatchPurity(current, text, resolveImport)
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

export interface ComputedBackendSharedPools {
  readonly sharedBatchPoolFiles: string[]
  readonly sharedCorpusClusterFiles: string[]
  readonly sqliteMigrationBatchPoolFiles: string[]
  readonly sqliteInMemoryBatchPoolFiles: string[]
  readonly sqliteAppBatchPoolFiles: string[]
  readonly sqliteAppCorpusClusterFiles: string[]
  readonly pureSqliteUnitBatchFiles: string[]
  readonly pureSqliteMigrationTestFiles: string[]
  readonly sqliteGitHttpBatchPoolFiles: string[]
  readonly sqliteGitSubprocessBatchPoolFiles: string[]
  readonly migrationPgV2V3BatchPoolFiles: string[]
  readonly migrationPgEachProviderBatchPoolFiles: string[]
}

export interface ComputeBackendSharedPoolsCaches {
  readonly sharedCache?: Map<string, SharedBatchFileAnalysis>
  readonly migrationCache?: Map<string, { violations: string[]; valueImports: string[] }>
  readonly inMemoryCache?: Map<string, { violations: string[]; valueImports: string[] }>
  readonly appCache?: Map<string, { violations: string[]; valueImports: string[] }>
  readonly gitHttpCache?: Map<
    string,
    { violations: string[]; valueImports: string[]; usesGitHttpRemote: boolean }
  >
  readonly gitSubprocessCache?: Map<
    string,
    { violations: string[]; valueImports: string[]; usesGitSubprocess: boolean }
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
): ComputedBackendSharedPools {
  const allTests = discoverBackendTests(repoRoot)
  const coreTests = filterBackendTestsByTier(allTests, 'core')
  const migrationTests = filterBackendTestsByTier(allTests, 'migration')
  const readSource = (relPath: string) => readCachedRepoFile(relPath, repoRoot)
  const resolveImport = makeBackendImportResolver(repoRoot)

  const sharedCache = caches?.sharedCache ?? new Map<string, SharedBatchFileAnalysis>()
  const migrationCache =
    caches?.migrationCache ?? new Map<string, { violations: string[]; valueImports: string[] }>()
  const inMemoryCache =
    caches?.inMemoryCache ?? new Map<string, { violations: string[]; valueImports: string[] }>()
  const appCache =
    caches?.appCache ?? new Map<string, { violations: string[]; valueImports: string[] }>()
  const gitHttpCache =
    caches?.gitHttpCache ??
    new Map<string, { violations: string[]; valueImports: string[]; usesGitHttpRemote: boolean }>()
  const gitSubprocessCache =
    caches?.gitSubprocessCache ??
    new Map<string, { violations: string[]; valueImports: string[]; usesGitSubprocess: boolean }>()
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
  const sqliteAppBatchPoolFiles: string[] = []
  const sqliteAppCorpusClusterFiles: string[] = []
  const pureSqliteUnitBatchFiles: string[] = []
  const pureSqliteMigrationTestFiles: string[] = []
  const sqliteGitHttpBatchPoolFiles: string[] = []
  const sqliteGitSubprocessBatchPoolFiles: string[] = []
  const migrationPgV2V3BatchPoolFiles: string[] = []
  const migrationPgEachProviderBatchPoolFiles: string[] = []

  for (const file of coreTests) {
    const ro = collectTransitiveSharedBatchPurity(file, readSource, resolveImport, sharedCache)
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
    )
    if (inMemViolations.length === 0) {
      sqliteInMemoryBatchPoolFiles.push(file)
      if (!usesPostgresqlTransitively(file, readSource, resolveImport, pgMemo)) {
        pureSqliteUnitBatchFiles.push(file)
      }
      continue
    }

    const appViolations = collectTransitiveSqliteAppBatchPurity(
      file,
      readSource,
      resolveImport,
      appCache,
    )
    if (appViolations.length === 0) {
      sqliteAppBatchPoolFiles.push(file)
      if (ro.usesCorpus) sqliteAppCorpusClusterFiles.push(file)
      if (!usesPostgresqlTransitively(file, readSource, resolveImport, pgMemo)) {
        pureSqliteUnitBatchFiles.push(file)
      }
      continue
    }

    const gitHttp = collectTransitiveSqliteGitHttpBatchPurity(
      file,
      readSource,
      resolveImport,
      gitHttpCache,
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
    )
    if (gitSubprocess.usesGitSubprocess && gitSubprocess.violations.length === 0) {
      sqliteGitSubprocessBatchPoolFiles.push(file)
    }
  }

  for (const file of migrationTests) {
    if (!usesPostgresqlTransitively(file, readSource, resolveImport, pgMemo)) {
      pureSqliteMigrationTestFiles.push(file)
      continue
    }
    const v2v3 = collectTransitiveMigrationPgV2V3BatchPurity(
      file,
      readSource,
      resolveImport,
      migV2V3Cache,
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
    sqliteAppBatchPoolFiles: sort(sqliteAppBatchPoolFiles),
    sqliteAppCorpusClusterFiles: sort(sqliteAppCorpusClusterFiles),
    pureSqliteUnitBatchFiles: sort(pureSqliteUnitBatchFiles),
    pureSqliteMigrationTestFiles: sort(pureSqliteMigrationTestFiles),
    sqliteGitHttpBatchPoolFiles: sort(sqliteGitHttpBatchPoolFiles),
    sqliteGitSubprocessBatchPoolFiles: sort(sqliteGitSubprocessBatchPoolFiles),
    migrationPgV2V3BatchPoolFiles: sort(migrationPgV2V3BatchPoolFiles),
    migrationPgEachProviderBatchPoolFiles: sort(migrationPgEachProviderBatchPoolFiles),
  }
}
