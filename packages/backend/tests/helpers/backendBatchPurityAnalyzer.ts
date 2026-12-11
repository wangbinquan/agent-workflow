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
  'packages/backend/src/modules/collaboration/infrastructure/clarifyFollowupActivity.ts',
  'packages/backend/src/modules/intent/application/turnEngine.ts',
  'packages/backend/src/modules/resource-catalog/application/agents/agentLaunchReservation.ts',
  'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/models.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskDriverLifecycle.ts',
  'packages/backend/src/platform/persistence/migration/artifactDirectoryCache.ts',
  'packages/backend/src/platform/persistence/migration/freeze/sourceAccess.ts',
  'packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts',
  'packages/backend/tests/helpers/gitHttpRemote.ts',
  'packages/backend/tests/helpers/schemaFixture.ts',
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

export function analyzeSharedBatchPurity(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
): SharedBatchFileAnalysis {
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
  'describeRfc398Postgresql',
])

export function analyzeSqliteMigrationBatchPurity(
  relPath: string,
  text: string,
  resolveImport: (fromRelPath: string, specifier: string) => string | null,
): { violations: string[]; valueImports: string[] } {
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
            if (ts.isObjectLiteralExpression(third)) {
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
  'packages/backend/src/modules/collaboration/infrastructure/clarifyFollowupActivity.ts',
  'packages/backend/src/modules/resource-catalog/application/agents/agentLaunchReservation.ts',
  'packages/backend/src/modules/resource-catalog/infrastructure/local/filePluginInstallation.ts',
  'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/models.ts',
  'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/versionRegistry.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskDriverLifecycle.ts',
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
  'allRouteMeta',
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
      if (ts.isIdentifier(expr)) {
        if (BANNED_TEST_GLOBAL_IDENTIFIERS.has(expr.text)) {
          violations.add(`test-global:${expr.text}`)
        }
        if (SQLITE_APP_BANNED_TEST_SYMBOLS.has(expr.text)) {
          violations.add(`banned-call:${expr.text}`)
        }
        if (expr.text === 'describeEachProvider' && node.arguments.length >= 3) {
          const third = unwrapExpr(node.arguments[2]!)
          if (ts.isObjectLiteralExpression(third)) {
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

export interface ComputedBackendSharedPools {
  readonly sharedBatchPoolFiles: string[]
  readonly sharedCorpusClusterFiles: string[]
  readonly sqliteMigrationBatchPoolFiles: string[]
  readonly sqliteInMemoryBatchPoolFiles: string[]
  readonly sqliteAppBatchPoolFiles: string[]
  readonly sqliteAppCorpusClusterFiles: string[]
  readonly pureSqliteUnitBatchFiles: string[]
  readonly pureSqliteMigrationTestFiles: string[]
}

export function computeBackendSharedPools(repoRoot = REPO_ROOT): ComputedBackendSharedPools {
  const allTests = discoverBackendTests(repoRoot)
  const coreTests = filterBackendTestsByTier(allTests, 'core')
  const migrationTests = filterBackendTestsByTier(allTests, 'migration')
  const readSource = (relPath: string) => readCachedRepoFile(relPath, repoRoot)
  const resolveImport = makeBackendImportResolver(repoRoot)

  const sharedCache = new Map<string, SharedBatchFileAnalysis>()
  const migrationCache = new Map<string, { violations: string[]; valueImports: string[] }>()
  const inMemoryCache = new Map<string, { violations: string[]; valueImports: string[] }>()
  const appCache = new Map<string, { violations: string[]; valueImports: string[] }>()
  const pgMemo = new Map<string, boolean>()

  const sharedBatchPoolFiles: string[] = []
  const sharedCorpusClusterFiles: string[] = []
  const sqliteMigrationBatchPoolFiles: string[] = []
  const sqliteInMemoryBatchPoolFiles: string[] = []
  const sqliteAppBatchPoolFiles: string[] = []
  const sqliteAppCorpusClusterFiles: string[] = []
  const pureSqliteUnitBatchFiles: string[] = []
  const pureSqliteMigrationTestFiles: string[] = []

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
    }
  }

  for (const file of migrationTests) {
    if (!usesPostgresqlTransitively(file, readSource, resolveImport, pgMemo)) {
      pureSqliteMigrationTestFiles.push(file)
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
  }
}
