// RFC-629 / RFC-631: AST-backed invariants locking the frontend cross-package contract test list,
// E2E isolation from backend `*.test.ts`/`*.spec.ts` files, OS-core E2E spec integrity,
// backend read-only shared batch pool purity, and backend frontend+doc contract completeness.
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'
import ts from 'typescript'
import { parse as parseYaml } from 'yaml'
import { filterBackendTestsByTier } from '../../../../scripts/ci/backend-shards'
import {
  MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES,
  MIGRATION_PG_V2_V3_BATCH_POOL_FILES,
  PURE_SQLITE_MIGRATION_TEST_FILES,
  PURE_SQLITE_MIGRATION_UNIT_BATCH_POOL_FILES,
  PURE_SQLITE_UNIT_BATCH_FILES,
  SHARED_BATCH_POOL_FILES,
  SHARED_CORPUS_CLUSTER_FILES,
  SQLITE_APP_BATCH_POOL_FILES,
  SQLITE_APP_CORPUS_CLUSTER_FILES,
  SQLITE_GIT_HTTP_BATCH_POOL_FILES,
  SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES,
  SQLITE_INMEMORY_BATCH_POOL_FILES,
  SQLITE_INMEMORY_CORPUS_CLUSTER_FILES,
  SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES,
  SQLITE_MIGRATION_BATCH_POOL_FILES,
} from '../../../../scripts/ci/backend-shared-pool'
import {
  analyzeMigrationPgV2V3BatchPurity,
  analyzeSharedBatchPurity,
  analyzeSqliteAppBatchPurity,
  analyzeSqliteGitHttpBatchPurity,
  analyzeSqliteInMemoryBatchPurity,
  analyzeSqliteMigrationBatchPurity,
  ASSIGNMENT_OPS,
  clearNonBackendSourceCache,
  collectTransitiveSharedBatchPurity,
  collectTransitiveSqliteInMemoryBatchPurity,
  collectTransitiveSqliteMigrationBatchPurity,
  computeBackendSharedPools,
  FS_WRITE_NAMES,
  isProcessEnvExpr,
  makeBackendImportResolver,
  MUTABLE_SINGLETON_FILES,
  MUTABLE_SINGLETON_HAND_FILES,
  parseCachedSourceFile,
  POOL_SAFE_SINGLETON_FILES,
  PURE_SINGLETON_CATEGORIES,
  readCachedRepoFile,
  REGISTRY_SINGLETON_FILES,
  SINGLETON_EXCEPTIONS,
  SQLITE_MIGRATION_BATCH_FILENAME_RE,
  unwrapExpr,
  usesPostgresqlTransitively,
  type FilePurityFacts,
  type SharedBatchFileAnalysis,
} from '../helpers/backendBatchPurityAnalyzer'

export {
  analyzeSharedBatchPurity,
  analyzeSqliteAppBatchPurity,
  analyzeSqliteInMemoryBatchPurity,
  analyzeSqliteMigrationBatchPurity,
  clearNonBackendSourceCache,
  collectTransitiveSharedBatchPurity,
  collectTransitiveSqliteInMemoryBatchPurity,
  collectTransitiveSqliteMigrationBatchPurity,
  type SharedBatchFileAnalysis,
}
import {
  BACKEND_TEST_META_GUARD_FILES,
  FRONTEND_TEST_META_GUARD_FILES,
  IMPORTED_BACKEND_TEST_FILES,
  IMPORTED_FRONTEND_TEST_FILES,
  isBackendTestOnlyPath,
  isFrontendTestOnlyPath,
} from '../../../../scripts/ci/classify-ci-changes'
import { OS_CORE_E2E_SPECS } from '../../../../scripts/ci/e2e-shards'
import {
  BACKEND_DOC_CONTRACT_TESTS,
  BACKEND_E2E_CONTRACT_TESTS,
  BACKEND_FRONTEND_CONTRACT_TESTS,
  BACKEND_FRONTEND_FAST_PATH_TESTS,
  BACKEND_TIMINGS_CONTRACT_TESTS,
  BACKEND_VISUAL_CONTRACT_TESTS,
} from '../../../../scripts/ci/run-backend-frontend-contract-tests'
import { FRONTEND_CROSS_PACKAGE_TESTS } from '../../../../scripts/ci/run-frontend-contract-tests'

const REPO_ROOT = resolve(import.meta.dir, '../../../..')

// RFC-700 T3b / RFC-704 T2a: Share single-pass FilePurityFacts + all 8 AST purity caches across
// the pool verification tests and `computeBackendSharedPools(...)` so each file is parsed and
// analyzed once per run regardless of `--randomize` test order, while releasing non-backend ASTs
// in `afterAll`.
const SHARED_POOL_CACHES = {
  factsCache: new Map<string, FilePurityFacts>(),
  sharedCache: new Map<string, SharedBatchFileAnalysis>(),
  migrationCache: new Map<string, { violations: string[]; valueImports: string[] }>(),
  inMemoryCache: new Map<string, { violations: string[]; valueImports: string[] }>(),
  appCache: new Map<string, { violations: string[]; valueImports: string[] }>(),
  gitHttpCache: new Map<
    string,
    { violations: string[]; valueImports: string[]; usesGitHttpRemote: boolean }
  >(),
  gitSubprocessCache: new Map<
    string,
    { violations: string[]; valueImports: string[]; usesGitSubprocess: boolean }
  >(),
  migV2V3Cache: new Map<
    string,
    { violations: string[]; valueImports: string[]; usesV2V3Harness: boolean }
  >(),
  migEachProviderCache: new Map<
    string,
    { violations: string[]; valueImports: string[]; usesEachProviderHarness: boolean }
  >(),
  pgMemo: new Map<string, boolean>(),
}
const WALK_TS_CACHE = new Map<string, readonly string[]>()
function walkTsFiles(relDir: string): readonly string[] {
  let cached = WALK_TS_CACHE.get(relDir)
  if (cached === undefined) {
    cached = walkFiles(resolve(REPO_ROOT, relDir), (name) => /\.[cm]?tsx?$/.test(name))
    WALK_TS_CACHE.set(relDir, cached)
  }
  return cached
}
afterAll(() => {
  clearNonBackendSourceCache()
})

function walkFiles(
  dir: string,
  predicate: (name: string) => boolean,
  out: string[] = [],
): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
        continue
      }
      walkFiles(full, predicate, out)
    } else if (entry.isFile() && predicate(entry.name)) {
      out.push(relative(REPO_ROOT, full).replaceAll('\\', '/'))
    }
  }
  return out
}

const FRONTEND_TEST_FILES = walkFiles(resolve(REPO_ROOT, 'packages/frontend'), (name) =>
  /\.test\.tsx?$/.test(name),
).sort((a, b) => a.localeCompare(b))

const E2E_SOURCE_FILES = walkFiles(resolve(REPO_ROOT, 'e2e'), (name) =>
  /\.[cm]?tsx?$/.test(name),
).sort((a, b) => a.localeCompare(b))

const BACKEND_TEST_FILES = walkFiles(resolve(REPO_ROOT, 'packages/backend/tests'), (name) =>
  /\.(?:test|spec)\.ts$/.test(name),
).sort((a, b) => a.localeCompare(b))

function isOutsideFrontendAndShared(repoRelPath: string): boolean {
  const normalized = posix.normalize(repoRelPath).replace(/^\/+/, '')
  if (!normalized || normalized === '.' || normalized.startsWith('..')) return true
  if (normalized === 'packages/frontend' || normalized.startsWith('packages/frontend/'))
    return false
  if (normalized === 'packages/shared' || normalized.startsWith('packages/shared/')) return false
  return true
}

function isFrontendLocalRepoPath(repoRelPath: string): boolean {
  const normalized = posix.normalize(repoRelPath)
  return normalized.startsWith('packages/frontend/')
}

interface PathHelperWrapper {
  readonly paramName: string
  readonly base: string
}

/**
 * Pure AST analyzer for one frontend test or local helper file.
 * Resolves static/dynamic imports, `new URL(..., import.meta.url)`, `const` path bindings
 * derived from `import.meta.dirname`/`import.meta.url`/`__dirname`/`process.cwd()`, simple
 * single-arg path wrapper helpers, and `path.resolve`/`path.join`/`fs.*` calls.
 */
export function analyzeFrontendSource(
  relPath: string,
  sourceText: string,
): { crossPackage: string[]; localImports: string[] } {
  const source = parseCachedSourceFile(relPath, sourceText)
  const fileDir = posix.dirname(relPath)
  const crossPackage = new Set<string>()
  const localImports = new Set<string>()
  const pathBindings = new Map<string, string>()
  const stringBindings = new Map<string, string>()
  const pathHelpers = new Map<string, PathHelperWrapper>()

  const unwrap = (node: ts.Expression): ts.Expression => {
    while (
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isParenthesizedExpression(node) ||
      ts.isNonNullExpression(node)
    ) {
      node = node.expression
    }
    return node
  }

  const evalString = (expr: ts.Expression): string | null => {
    const node = unwrap(expr)
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isIdentifier(node)) return stringBindings.get(node.text) ?? null
    if (ts.isTemplateExpression(node)) {
      let out = node.head.text
      for (const span of node.templateSpans) {
        const part = evalString(span.expression)
        if (part === null) return null
        out += part + span.literal.text
      }
      return out
    }
    return null
  }

  const isImportMetaProp = (expr: ts.Expression, prop: string): boolean => {
    const node = unwrap(expr)
    return (
      ts.isPropertyAccessExpression(node) &&
      ts.isMetaProperty(node.expression) &&
      node.name.text === prop
    )
  }

  const isCallOfName = (call: ts.CallExpression, names: ReadonlySet<string>): boolean => {
    if (ts.isIdentifier(call.expression)) return names.has(call.expression.text)
    if (ts.isPropertyAccessExpression(call.expression)) return names.has(call.expression.name.text)
    return false
  }

  const evalPath = (expr: ts.Expression): string | null => {
    const node = unwrap(expr)
    if (ts.isIdentifier(node)) {
      if (node.text === '__dirname') return fileDir
      if (node.text === '__filename') return relPath
      return pathBindings.get(node.text) ?? null
    }
    if (isImportMetaProp(node, 'dirname') || isImportMetaProp(node, 'dir')) return fileDir
    if (isImportMetaProp(node, 'filename')) return relPath
    if (ts.isCallExpression(node)) {
      // process.cwd() in vitest runs from packages/frontend
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'process' &&
        node.expression.name.text === 'cwd'
      ) {
        return 'packages/frontend'
      }
      if (isCallOfName(node, new Set(['fileURLToPath'])) && node.arguments.length === 1) {
        const arg = unwrap(node.arguments[0]!)
        if (isImportMetaProp(arg, 'url')) return relPath
        if (
          ts.isNewExpression(arg) &&
          ts.isIdentifier(arg.expression) &&
          arg.expression.text === 'URL' &&
          arg.arguments &&
          arg.arguments.length === 2 &&
          isImportMetaProp(arg.arguments[1]!, 'url')
        ) {
          const target = evalString(arg.arguments[0]!)
          return target === null ? null : posix.normalize(posix.join(fileDir, target))
        }
      }
      if (isCallOfName(node, new Set(['dirname'])) && node.arguments.length === 1) {
        const inner = evalPath(node.arguments[0]!)
        return inner === null ? null : posix.dirname(inner)
      }
      if (isCallOfName(node, new Set(['resolve', 'join'])) && node.arguments.length >= 1) {
        const firstPath = evalPath(node.arguments[0]!)
        if (firstPath !== null) {
          const rest: string[] = []
          for (const arg of node.arguments.slice(1)) {
            const segment = evalString(arg)
            if (segment === null) return null
            rest.push(segment)
          }
          return posix.normalize(posix.join(firstPath, ...rest))
        }
      }
      if (ts.isIdentifier(node.expression)) {
        const helper = pathHelpers.get(node.expression.text)
        if (helper && node.arguments.length === 1) {
          const arg = evalString(node.arguments[0]!)
          if (arg !== null) return posix.normalize(posix.join(helper.base, arg))
        }
      }
    }
    return null
  }

  const recordSpecifier = (specifier: string) => {
    if (specifier === '@/util/hash') {
      crossPackage.add(`import:${specifier}`)
      return
    }
    if (specifier.startsWith('@/')) {
      localImports.add(`packages/frontend/src/${specifier.slice(2)}`)
      return
    }
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const target = posix.normalize(posix.join(fileDir, specifier))
      if (isFrontendLocalRepoPath(target)) {
        localImports.add(target)
      } else if (isOutsideFrontendAndShared(target)) {
        crossPackage.add(`import:${target}`)
      }
    }
  }

  const FS_CALLEES = new Set([
    'readFileSync',
    'readFile',
    'readdirSync',
    'readdir',
    'existsSync',
    'statSync',
    'lstatSync',
  ])

  const recordPathHelper = (
    name: string,
    params: readonly ts.ParameterDeclaration[],
    bodyExpr: ts.Expression | undefined,
  ) => {
    if (!bodyExpr || params.length !== 1 || !ts.isIdentifier(params[0]!.name)) return
    const paramName = params[0]!.name.text
    let call = unwrap(bodyExpr)
    // Unwrap `readFileSync(resolve(repoRoot, p), 'utf8')` style helper wrappers as well.
    if (ts.isCallExpression(call) && isCallOfName(call, FS_CALLEES) && call.arguments.length >= 1) {
      call = unwrap(call.arguments[0]!)
    }
    if (
      ts.isCallExpression(call) &&
      isCallOfName(call, new Set(['resolve', 'join'])) &&
      call.arguments.length >= 2
    ) {
      const lastArg = unwrap(call.arguments[call.arguments.length - 1]!)
      if (!ts.isIdentifier(lastArg) || lastArg.text !== paramName) return
      const base = evalPath(call.arguments[0]!)
      if (base === null) return
      const middle: string[] = []
      for (const arg of call.arguments.slice(1, -1)) {
        const seg = evalString(arg)
        if (seg === null) return
        middle.push(seg)
      }
      pathHelpers.set(name, { paramName, base: posix.normalize(posix.join(base, ...middle)) })
    }
  }

  // Pass 1: collect top-level & local const path/string bindings and simple path wrapper helpers.
  const collectBindings = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(node.initializer)
      const str = evalString(init)
      if (str !== null) stringBindings.set(node.name.text, str)
      const resolved = evalPath(init)
      if (resolved !== null) pathBindings.set(node.name.text, resolved)
      if (ts.isArrowFunction(init)) {
        const bodyExpr = ts.isBlock(init.body)
          ? init.body.statements.find(ts.isReturnStatement)?.expression
          : init.body
        recordPathHelper(node.name.text, init.parameters, bodyExpr)
      }
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const ret = node.body.statements.find(ts.isReturnStatement)?.expression
      recordPathHelper(node.name.text, node.parameters, ret)
    }
    ts.forEachChild(node, collectBindings)
  }
  collectBindings(source)

  // Pass 2: inspect imports, `new URL(..., import.meta.url)`, and path/fs calls.
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      recordSpecifier(node.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      recordSpecifier(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const spec = evalString(node.arguments[0]!)
        if (spec !== null) recordSpecifier(spec)
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        node.arguments.length >= 1
      ) {
        const spec = evalString(node.arguments[0]!)
        if (spec !== null) recordSpecifier(spec)
      } else if (isCallOfName(node, new Set(['resolve', 'join'])) && node.arguments.length >= 2) {
        const resolved = evalPath(node)
        if (resolved !== null && isOutsideFrontendAndShared(resolved)) {
          // Ignore bare repository root references (`resolve(import.meta.dirname, '../../..')` = '.')
          // that only define a base constant without referencing a file/dir outside frontend+shared.
          if (resolved !== '.' && resolved !== 'packages') {
            crossPackage.add(`path:${resolved}`)
          }
        }
      } else if (isCallOfName(node, FS_CALLEES) && node.arguments.length >= 1) {
        const target = evalPath(node.arguments[0]!)
        if (target !== null && isOutsideFrontendAndShared(target)) {
          crossPackage.add(`fs:${target}`)
        }
      } else if (ts.isIdentifier(node.expression) && pathHelpers.has(node.expression.text)) {
        const resolved = evalPath(node)
        if (resolved !== null && isOutsideFrontendAndShared(resolved)) {
          crossPackage.add(`helper:${resolved}`)
        }
      }
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'URL' &&
      node.arguments &&
      node.arguments.length === 2 &&
      isImportMetaProp(node.arguments[1]!, 'url')
    ) {
      const spec = evalString(node.arguments[0]!)
      if (spec !== null) {
        const resolved = posix.normalize(posix.join(fileDir, spec))
        if (isOutsideFrontendAndShared(resolved)) {
          crossPackage.add(`url:${resolved}`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)

  return {
    crossPackage: [...crossPackage].sort((a, b) => a.localeCompare(b)),
    localImports: [...localImports].sort((a, b) => a.localeCompare(b)),
  }
}

export function collectTransitiveCrossPackageRefs(
  entryRelPath: string,
  readSource: (repoRelPath: string) => { resolvedPath: string; text: string } | null,
  analysisCache?: Map<string, { crossPackage: string[]; localImports: string[] }>,
): string[] {
  const visited = new Set<string>()
  const findings = new Set<string>()
  const queue = [entryRelPath]
  while (queue.length > 0) {
    const current = queue.pop()!
    const loaded = readSource(current)
    if (!loaded || visited.has(loaded.resolvedPath)) continue
    visited.add(loaded.resolvedPath)
    let result = analysisCache?.get(loaded.resolvedPath)
    if (!result) {
      result = analyzeFrontendSource(loaded.resolvedPath, loaded.text)
      analysisCache?.set(loaded.resolvedPath, result)
    }
    for (const ref of result.crossPackage) findings.add(`${loaded.resolvedPath} -> ${ref}`)
    for (const next of result.localImports) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return [...findings].sort((a, b) => a.localeCompare(b))
}

const BACKEND_TEST_FILE_REF = /(?:^|\/)packages\/backend\/tests\/.*\.(?:test|spec)(?:\.[cm]?tsx?)?$/

/**
 * Pure AST analyzer ensuring no `e2e/` file imports or reads a backend `*.test.*` or `*.spec.*`
 * file, keeping `isBackendTestOnlyPath()` (`run_e2e=false`) airtight.
 */
export function findE2eBackendTestReferences(relPath: string, sourceText: string): string[] {
  if (
    !sourceText.includes('.test') &&
    !sourceText.includes('.spec') &&
    !sourceText.includes('\\u') &&
    !sourceText.includes('\\x')
  ) {
    return []
  }
  const source = parseCachedSourceFile(relPath, sourceText)
  const fileDir = posix.dirname(relPath)
  const hits = new Set<string>()

  const checkLiteral = (raw: string) => {
    const normalized = raw.startsWith('.')
      ? posix.normalize(posix.join(fileDir, raw))
      : raw.replaceAll('\\', '/')
    if (BACKEND_TEST_FILE_REF.test(normalized)) {
      hits.add(`${relPath}: ${normalized}`)
    }
  }

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      checkLiteral(node.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      checkLiteral(node.moduleSpecifier.text)
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      checkLiteral(node.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...hits].sort((a, b) => a.localeCompare(b))
}

function resolveFrontendLocalFile(
  repoRelPath: string,
): { resolvedPath: string; text: string } | null {
  const candidates = [
    repoRelPath,
    `${repoRelPath}.ts`,
    `${repoRelPath}.tsx`,
    `${repoRelPath}.js`,
    `${repoRelPath}/index.ts`,
    `${repoRelPath}/index.tsx`,
  ]
  for (const candidate of candidates) {
    if (!isFrontendLocalRepoPath(candidate)) continue
    const abs = resolve(REPO_ROOT, candidate)
    if (existsSync(abs) && statSync(abs).isFile()) {
      return { resolvedPath: candidate, text: readFileSync(abs, 'utf8') }
    }
  }
  return null
}

describe('RFC-629 CI optimization structural invariants', () => {
  test('corpus floors remain non-empty across frontend tests and e2e sources', () => {
    expect(FRONTEND_TEST_FILES.length).toBeGreaterThanOrEqual(500)
    expect(E2E_SOURCE_FILES.length).toBeGreaterThanOrEqual(100)
  })

  test('FRONTEND_CROSS_PACKAGE_TESTS matches the exact AST-detected set across packages/frontend/{tests,src} and local helpers', () => {
    const analysisCache = new Map<string, { crossPackage: string[]; localImports: string[] }>()
    const resolvedCache = new Map<string, { resolvedPath: string; text: string } | null>()
    const cachedResolve = (p: string) => {
      if (resolvedCache.has(p)) return resolvedCache.get(p)!
      const loaded = resolveFrontendLocalFile(p)
      resolvedCache.set(p, loaded)
      return loaded
    }
    const detected: string[] = []
    for (const relPath of FRONTEND_TEST_FILES) {
      const refs = collectTransitiveCrossPackageRefs(relPath, cachedResolve, analysisCache)
      if (refs.length > 0) {
        detected.push(relPath.replace(/^packages\/frontend\//, ''))
      }
    }
    detected.sort((a, b) => a.localeCompare(b))
    const expected = [...FRONTEND_CROSS_PACKAGE_TESTS].sort((a, b) => a.localeCompare(b))
    expect(
      detected,
      'Any frontend test touching backend/e2e/docs/scripts/root files must be registered in scripts/ci/run-frontend-contract-tests.ts',
    ).toEqual(expected)
    for (const rel of FRONTEND_CROSS_PACKAGE_TESTS) {
      expect(existsSync(resolve(REPO_ROOT, 'packages/frontend', rel)), rel).toBe(true)
    }
  }, 30_000)

  test('no e2e/ file imports or reads any packages/backend/tests/**/*.test.* or *.spec.* file', () => {
    const offenders: string[] = []
    for (const relPath of E2E_SOURCE_FILES) {
      const text = readFileSync(resolve(REPO_ROOT, relPath), 'utf8')
      offenders.push(...findE2eBackendTestReferences(relPath, text))
    }
    expect(offenders).toEqual([])
  })

  test('OS_CORE_E2E_SPECS (23 specs) all exist on disk, are unique, and contain zero @nightly-only specs', () => {
    expect(OS_CORE_E2E_SPECS).toHaveLength(23)
    expect(new Set(OS_CORE_E2E_SPECS).size).toBe(23)
    const missing: string[] = []
    const nightlyTagged: string[] = []
    for (const spec of OS_CORE_E2E_SPECS) {
      const abs = resolve(REPO_ROOT, spec)
      if (!existsSync(abs)) {
        missing.push(spec)
        continue
      }
      const text = readFileSync(abs, 'utf8')
      if (/tag:\s*(?:\[\s*)?['"]@nightly['"]/.test(text)) {
        nightlyTagged.push(spec)
      }
    }
    expect(missing).toEqual([])
    expect(nightlyTagged).toEqual([])
  })
})

describe('RFC-629 CI optimization invariants — negative fixtures', () => {
  test('detects forged cross-package imports, @/util/hash, repo-root fs reads, and helper-mediated backend reads', () => {
    const forgedImport = `
import { describe, test } from 'vitest'
import { schema } from '../../backend/src/db/schema'
describe('forged', () => { test('x', () => void schema) })
`
    expect(
      analyzeFrontendSource('packages/frontend/tests/forged-import.test.ts', forgedImport)
        .crossPackage,
    ).toEqual(['import:packages/backend/src/db/schema'])

    const forgedHashAlias = `
import { hashString } from '@/util/hash'
export const value = hashString('abc')
`
    expect(
      analyzeFrontendSource('packages/frontend/tests/forged-hash.test.ts', forgedHashAlias)
        .crossPackage,
    ).toEqual(['import:@/util/hash'])

    const forgedFsRead = `
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const REPO_ROOT = resolve(import.meta.dirname, '../../..')
export const src = readFileSync(resolve(REPO_ROOT, 'packages/backend/src/main.ts'), 'utf8')
`
    expect(
      analyzeFrontendSource('packages/frontend/tests/forged-fs.test.ts', forgedFsRead).crossPackage,
    ).toContain('path:packages/backend/src/main.ts')

    const files = new Map<string, string>([
      [
        'packages/frontend/tests/forged-entry.test.ts',
        `import { readBackend } from './helpers/forgedHelper'\nexport const x = readBackend()\n`,
      ],
      [
        'packages/frontend/tests/helpers/forgedHelper.ts',
        `import { readFileSync } from 'node:fs'\nimport { resolve } from 'node:path'\nconst ROOT = resolve(import.meta.dirname, '../../../..')\nexport const readBackend = () => readFileSync(resolve(ROOT, 'packages/backend/src/main.ts'), 'utf8')\n`,
      ],
    ])
    const transitive = collectTransitiveCrossPackageRefs(
      'packages/frontend/tests/forged-entry.test.ts',
      (p) => {
        const key = files.has(p) ? p : `${p}.ts`
        const text = files.get(key)
        return text === undefined ? null : { resolvedPath: key, text }
      },
    )
    expect(transitive.some((hit) => hit.includes('packages/backend/src/main.ts'))).toBe(true)
  })

  test('does not false-positive on UI path strings, internal worker URLs, or packages/shared imports', () => {
    const cleanFrontend = `
import { resolve } from 'node:path'
import type { Task } from '@agent-workflow/shared'
export const docsUrl = '/docs/api/v1'
export const workerUrl = new URL('../../../lib/clarify/mindmap/layout.worker.ts', import.meta.url)
const FRONTEND_FILE = resolve(import.meta.dirname, '../src/App.tsx')
export type Sample = Task
export { FRONTEND_FILE }
`
    expect(
      analyzeFrontendSource(
        'packages/frontend/src/components/clarify/mindmap/MindmapCanvas.test.tsx',
        cleanFrontend,
      ).crossPackage,
    ).toEqual([])
  })

  test('detects forged e2e/ import of a backend test file (with or without extension) while allowing backend test helpers', () => {
    const forgedE2e = `
import { test } from '@playwright/test'
import '../packages/backend/tests/tasks.test.ts'
import '../packages/backend/tests/auth.test'
test('forged', async () => {})
`
    expect(findE2eBackendTestReferences('e2e/forged.spec.ts', forgedE2e)).toEqual([
      'e2e/forged.spec.ts: packages/backend/tests/auth.test',
      'e2e/forged.spec.ts: packages/backend/tests/tasks.test.ts',
    ])

    const cleanE2e = `
import { test } from '@playwright/test'
import { helper } from '../packages/backend/tests/helpers/fixture'
test('clean', async () => { void helper })
`
    expect(findE2eBackendTestReferences('e2e/clean.spec.ts', cleanE2e)).toEqual([])
  })
})

// RFC-631 backend shared batch purity analyzer extracted to ../helpers/backendBatchPurityAnalyzer.ts (RFC-690 P0-7c).

// ---------------------------------------------------------------------------
// RFC-631: Backend frontend-contract symbol-aware AST completeness guard
// ---------------------------------------------------------------------------

const BACKEND_FRONTEND_MULTI_PURPOSE_SKIP = new Set([
  'packages/backend/tests/architecture/census.ts',
  'packages/backend/tests/architecture/architectureReport.ts',
  'packages/backend/tests/architecture/rfc294Gates.ts',
  'packages/backend/tests/helpers/rfc629SharedProgramRules.ts',
  'scripts/build-binary.ts',
  'scripts/ci/classify-ci-changes.ts',
  'scripts/ci/run-frontend-contract-tests.ts',
  'scripts/ci/run-backend-frontend-contract-tests.ts',
  'scripts/ci/backend-shards.ts',
  'scripts/ci/backend-shared-pool.ts',
  'scripts/ci/e2e-shards.ts',
  'scripts/ci/run-backend-file-list.ts',
])

const FRONTEND_SYMBOL_CALLS = new Set([
  'guardTestFiles',
  'readReportSource',
  'readCommittedArchitectureSource',
])

const BACKEND_FS_OR_WALK_CALLS = new Set([
  'readFileSync',
  'readFile',
  'readdirSync',
  'readdir',
  'existsSync',
  'statSync',
  'lstatSync',
  'createProgram',
  'spawnSync',
  'execFileSync',
  'packageSrcUnits',
  'packageUnits',
  'repoTsFiles',
  'cachedSourceUnit',
])

const BACKEND_NON_PATH_CALLEES = new Set([
  'expect',
  'toEqual',
  'toBe',
  'toContain',
  'toMatch',
  'toMatchObject',
  'toStrictEqual',
  'classifyChangedPaths',
  'isFrontendOnlyPath',
  'isFrontendTestOnlyPath',
  'isBackendTestOnlyPath',
  'isDocsOnlyPath',
  'isE2eOnlyPath',
  'isVisualSnapshotOnlyPath',
  'isBackendSrcLintTriggerPath',
  'startsWith',
  'endsWith',
  'includes',
  'match',
  'exec',
  'replace',
  'replaceAll',
  'split',
  'set',
  'add',
  'has',
  'get',
])

function isFrontendTargetPath(pathValue: string): boolean {
  const normalized = posix.normalize(pathValue).replace(/^\/+/, '')
  return normalized === 'packages/frontend' || normalized.startsWith('packages/frontend/')
}

function isInsideNonPathCall(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent
  while (current) {
    if (ts.isCallExpression(current)) {
      const expr = unwrapExpr(current.expression)
      const name = ts.isIdentifier(expr)
        ? expr.text
        : ts.isPropertyAccessExpression(expr)
          ? expr.name.text
          : null
      if (name && BACKEND_NON_PATH_CALLEES.has(name)) return true
    }
    current = current.parent
  }
  return false
}

function makeBackendHelperResolver(repoRoot: string) {
  const cache = new Map<string, string | null>()
  return (fromRelPath: string, specifier: string): string | null => {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null
    const key = `${fromRelPath}\0${specifier}`
    if (cache.has(key)) return cache.get(key)!
    const base = posix.normalize(posix.join(posix.dirname(fromRelPath), specifier))
    if (!base.startsWith('packages/backend/tests/') && !base.startsWith('scripts/')) {
      cache.set(key, null)
      return null
    }
    const trimmedJs = base.endsWith('.js') ? base.slice(0, -3) : base
    for (const candidate of [base, `${trimmedJs}.ts`, `${trimmedJs}.tsx`, `${base}/index.ts`]) {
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

export function analyzeBackendFrontendContractSource(
  relPath: string,
  text: string,
  resolveLocalHelper: (fromRelPath: string, specifier: string) => string | null,
): { hits: string[]; helpers: string[] } {
  const source = parseCachedSourceFile(relPath, text)
  const fileDir = posix.dirname(relPath)
  const hits = new Set<string>()
  const helpers = new Set<string>()
  const pathBindings = new Map<string, string>()
  const stringBindings = new Map<string, string>()
  const arrayStringBindings = new Map<string, string[]>()
  const pathHelpers = new Map<string, string>()
  let hasFsOrWalk = false
  let hasDirWalk = false
  let hasGitSpawn = false

  const evalString = (expr: ts.Expression): string | null => {
    const node = unwrapExpr(expr)
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isIdentifier(node)) return stringBindings.get(node.text) ?? null
    if (ts.isTemplateExpression(node)) {
      let out = node.head.text
      for (const span of node.templateSpans) {
        const part = evalString(span.expression)
        if (part === null) return null
        out += part + span.literal.text
      }
      return out
    }
    return null
  }

  const evalStringArray = (expr: ts.Expression): string[] | null => {
    const node = unwrapExpr(expr)
    if (ts.isIdentifier(node)) return arrayStringBindings.get(node.text) ?? null
    if (ts.isArrayLiteralExpression(node)) {
      const values: string[] = []
      for (const element of node.elements) {
        if (ts.isSpreadElement(element)) {
          const nested = evalStringArray(element.expression)
          if (nested) values.push(...nested)
        } else {
          const item = evalString(element)
          if (item !== null) values.push(item)
        }
      }
      return values
    }
    return null
  }

  const isImportMetaProp = (expr: ts.Expression, prop: string): boolean => {
    const node = unwrapExpr(expr)
    return (
      ts.isPropertyAccessExpression(node) &&
      ts.isMetaProperty(node.expression) &&
      node.name.text === prop
    )
  }

  const calleeName = (call: ts.CallExpression): string | null => {
    const expr = unwrapExpr(call.expression)
    if (ts.isIdentifier(expr)) return expr.text
    if (ts.isPropertyAccessExpression(expr)) return expr.name.text
    return null
  }

  const evalPath = (expr: ts.Expression): string | null => {
    const node = unwrapExpr(expr)
    if (ts.isIdentifier(node)) {
      if (node.text === '__dirname') return fileDir
      if (node.text === '__filename') return relPath
      return pathBindings.get(node.text) ?? null
    }
    if (isImportMetaProp(node, 'dirname') || isImportMetaProp(node, 'dir')) return fileDir
    if (isImportMetaProp(node, 'filename')) return relPath
    if (ts.isCallExpression(node)) {
      const name = calleeName(node)
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'process' &&
        node.expression.name.text === 'cwd'
      ) {
        return '.'
      }
      if (name === 'fileURLToPath' && node.arguments.length === 1) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (isImportMetaProp(arg, 'url')) return relPath
        if (
          ts.isNewExpression(arg) &&
          ts.isIdentifier(arg.expression) &&
          arg.expression.text === 'URL' &&
          arg.arguments &&
          arg.arguments.length === 2 &&
          isImportMetaProp(arg.arguments[1]!, 'url')
        ) {
          const target = evalString(arg.arguments[0]!)
          return target === null ? null : posix.normalize(posix.join(fileDir, target))
        }
      }
      if (name === 'dirname' && node.arguments.length === 1) {
        const inner = evalPath(node.arguments[0]!)
        return inner === null ? null : posix.dirname(inner)
      }
      if ((name === 'resolve' || name === 'join') && node.arguments.length >= 1) {
        const first = evalPath(node.arguments[0]!)
        if (first !== null) {
          const segments: string[] = []
          for (const arg of node.arguments.slice(1)) {
            const segment = evalString(arg)
            if (segment === null) return null
            segments.push(segment)
          }
          return posix.normalize(posix.join(first, ...segments))
        }
      }
      if (ts.isIdentifier(node.expression)) {
        const base = pathHelpers.get(node.expression.text)
        if (base !== undefined && node.arguments.length === 1) {
          const arg = evalString(node.arguments[0]!)
          if (arg !== null) return posix.normalize(posix.join(base, arg))
        }
      }
    }
    return null
  }

  const recordPathHelper = (
    name: string,
    params: readonly ts.ParameterDeclaration[],
    bodyExpr: ts.Expression | undefined,
  ) => {
    if (!bodyExpr || params.length !== 1 || !ts.isIdentifier(params[0]!.name)) return
    const paramName = params[0]!.name.text
    let call = unwrapExpr(bodyExpr)
    if (
      ts.isCallExpression(call) &&
      BACKEND_FS_OR_WALK_CALLS.has(calleeName(call) ?? '') &&
      call.arguments.length >= 1
    ) {
      call = unwrapExpr(call.arguments[0]!)
    }
    if (
      ts.isCallExpression(call) &&
      (calleeName(call) === 'resolve' || calleeName(call) === 'join') &&
      call.arguments.length >= 2
    ) {
      const last = unwrapExpr(call.arguments[call.arguments.length - 1]!)
      if (!ts.isIdentifier(last) || last.text !== paramName) return
      const base = evalPath(call.arguments[0]!)
      if (base === null) return
      const middle: string[] = []
      for (const arg of call.arguments.slice(1, -1)) {
        const segment = evalString(arg)
        if (segment === null) return
        middle.push(segment)
      }
      pathHelpers.set(name, posix.normalize(posix.join(base, ...middle)))
    }
  }

  const pass1 = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpr(node.initializer)
      const str = evalString(init)
      if (str !== null) stringBindings.set(node.name.text, str)
      const arr = evalStringArray(init)
      if (arr !== null) arrayStringBindings.set(node.name.text, arr)
      const pathVal = evalPath(init)
      if (pathVal !== null) pathBindings.set(node.name.text, pathVal)
      if (ts.isArrowFunction(init)) {
        const bodyExpr = ts.isBlock(init.body)
          ? init.body.statements.find(ts.isReturnStatement)?.expression
          : init.body
        recordPathHelper(node.name.text, init.parameters, bodyExpr)
      }
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const ret = node.body.statements.find(ts.isReturnStatement)?.expression
      recordPathHelper(node.name.text, node.parameters, ret)
    } else if (ts.isCallExpression(node)) {
      const name = calleeName(node)
      if (
        name &&
        (BACKEND_FS_OR_WALK_CALLS.has(name) || /^walk/i.test(name) || /glob/i.test(name))
      ) {
        hasFsOrWalk = true
      }
      if (
        name &&
        (name === 'readdirSync' ||
          name === 'readdir' ||
          name === 'repoTsFiles' ||
          /^walk/i.test(name) ||
          /glob/i.test(name))
      ) {
        hasDirWalk = true
      }
      if (name === 'spawnSync' || name === 'execFileSync') {
        hasGitSpawn = true
      }
    }
    ts.forEachChild(node, pass1)
  }
  pass1(source)

  const recordSpec = (spec: string) => {
    if (spec === '@agent-workflow/frontend' || spec.startsWith('@agent-workflow/frontend/')) {
      hits.add(`import:${spec}`)
      return
    }
    if (spec.includes('frontendRouteCoverage')) {
      hits.add(`symbol-import:${spec}`)
      return
    }
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const target = posix.normalize(posix.join(fileDir, spec))
      if (isFrontendTargetPath(target)) {
        hits.add(`import:${target}`)
        return
      }
      const helper = resolveLocalHelper(relPath, spec)
      if (helper && !BACKEND_FRONTEND_MULTI_PURPOSE_SKIP.has(helper)) {
        helpers.add(helper)
      }
    }
  }

  const checkArrayContext = (arr: ts.ArrayLiteralExpression) => {
    if (isInsideNonPathCall(arr)) return
    const values = evalStringArray(arr)
    if (!values) return
    for (const value of values) {
      const norm = value.replaceAll('\\', '/').replace(/^\.\//, '')
      if (
        norm === 'packages/frontend' ||
        norm.startsWith('packages/frontend/') ||
        (norm === 'packages' && hasDirWalk) ||
        (norm === 'frontend' && (values.includes('backend') || values.includes('shared')))
      ) {
        hits.add(`array-literal:${norm}`)
      }
    }
  }

  const pass2 = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      recordSpec(node.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      recordSpec(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      const name = calleeName(node)
      if (expr.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const spec = evalString(node.arguments[0]!)
        if (spec !== null) recordSpec(spec)
      } else if (ts.isIdentifier(expr) && expr.text === 'require' && node.arguments.length >= 1) {
        const spec = evalString(node.arguments[0]!)
        if (spec !== null) recordSpec(spec)
      }

      if (name && FRONTEND_SYMBOL_CALLS.has(name)) {
        hits.add(`symbol:${name}`)
      }
      if (name === 'packageSrcUnits' && node.arguments.length >= 2) {
        const pkg = evalString(node.arguments[1]!)
        if (pkg === 'frontend') hits.add('symbol:packageSrcUnits(frontend)')
      }
      if ((name === 'resolve' || name === 'join') && node.arguments.length >= 2) {
        const target = evalPath(node)
        if (target !== null) {
          if (isFrontendTargetPath(target)) hits.add(`path:${target}`)
          else if (target === 'packages' && hasDirWalk) hits.add('path:packages(walk)')
        }
      }
      if (name && BACKEND_FS_OR_WALK_CALLS.has(name) && node.arguments.length >= 1) {
        const target = evalPath(node.arguments[0]!)
        if (target !== null) {
          if (isFrontendTargetPath(target)) hits.add(`fs:${target}`)
          else if (target === 'packages' && hasDirWalk) hits.add('fs:packages(walk)')
        }
      }
      if (ts.isIdentifier(expr) && pathHelpers.has(expr.text)) {
        const target = evalPath(node)
        if (target !== null) {
          if (isFrontendTargetPath(target)) hits.add(`helper:${target}`)
          else if (target === 'packages' && hasDirWalk) hits.add('helper:packages(walk)')
        }
      }
      if (
        hasGitSpawn &&
        name &&
        !BACKEND_NON_PATH_CALLEES.has(name) &&
        !isInsideNonPathCall(node)
      ) {
        for (const arg of node.arguments) {
          const str = evalString(arg)
          if (str !== null) {
            const norm = str.replaceAll('\\', '/').replace(/^\.\//, '')
            if (norm === 'packages/frontend' || norm.startsWith('packages/frontend/')) {
              hits.add(`git-path:${norm}`)
            }
          }
        }
      }
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'URL' &&
      node.arguments &&
      node.arguments.length === 2 &&
      isImportMetaProp(node.arguments[1]!, 'url')
    ) {
      const spec = evalString(node.arguments[0]!)
      if (spec !== null) {
        const target = posix.normalize(posix.join(fileDir, spec))
        if (isFrontendTargetPath(target)) hits.add(`url:${target}`)
      }
    } else if (hasFsOrWalk && ts.isArrayLiteralExpression(node)) {
      checkArrayContext(node)
    }
    ts.forEachChild(node, pass2)
  }
  pass2(source)

  return {
    hits: [...hits].sort((a, b) => a.localeCompare(b)),
    helpers: [...helpers].sort((a, b) => a.localeCompare(b)),
  }
}

export function collectTransitiveBackendFrontendRefs(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveLocalHelper: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<string, { hits: string[]; helpers: string[] }>,
): string[] {
  const visited = new Set<string>()
  const queue = [entryRelPath]
  const findings = new Set<string>()
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    let result = analysisCache?.get(current)
    if (!result) {
      const text = readSource(current)
      if (text === null) continue
      result = analyzeBackendFrontendContractSource(current, text, resolveLocalHelper)
      analysisCache?.set(current, result)
    }
    for (const hit of result.hits) findings.add(`${current} -> ${hit}`)
    for (const next of result.helpers) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return [...findings].sort((a, b) => a.localeCompare(b))
}

describe('RFC-631 backend shared batch purity & frontend-contract bidirectional invariants', () => {
  test('RFC-673 pool-safe files are ledgered with mutable state and carry a reason', () => {
    // CI batching reads this set: a ledger or pool-safe change that moves a file in or out of it must be deliberate
    // (update this list and re-run the RFC-631 / RFC-634 / RFC-635 / RFC-696 pool-purity cases). 17 files
    // (RFC-696 T2c made `schemaFixture.ts` truly immutable & read-only via `PRAGMA query_only = ON`; RFC-698 made the
    // OIDC login flow table the daemon start's instance; RFC-699 made intent's turn activity the application's; RFC-706 made
    // the agent-launch reservation the application's; RFC-711 made the owner heartbeats the driver lifecycle port's;
    // RFC-735 deleted win32Acl.ts, which no production file imported).
    expect([...MUTABLE_SINGLETON_FILES].sort()).toEqual([
      'packages/backend/src/modules/identity-access/infrastructure/oidc/endpoints.ts',
      'packages/backend/src/modules/resource-catalog/infrastructure/local/filePluginInstallation.ts',
      'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/models.ts',
      'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/versionRegistry.ts',
      'packages/backend/src/platform/configuration/fileConfiguration.ts',
      'packages/backend/src/platform/execution/local/process.ts',
      'packages/backend/src/platform/execution/local/windowsJobObject.ts',
      'packages/backend/src/platform/health/recoveryCounters.ts',
      'packages/backend/src/platform/http/routeRegistry.ts',
      'packages/backend/src/platform/operations/catalog.ts',
      'packages/backend/src/platform/persistence/archive.ts',
      'packages/backend/src/platform/persistence/migration/artifactDirectoryCache.ts',
      'packages/backend/src/platform/persistence/migration/freeze/sourceAccess.ts',
      'packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts',
      'packages/backend/src/platform/workspace/local/gitVersion.ts',
      'packages/backend/tests/helpers/gitHttpRemote.ts',
      'packages/backend/tests/helpers/rfc395SourceManifestFixture.ts',
    ])
    const ledgered = new Set([
      ...SINGLETON_EXCEPTIONS.exceptions
        .filter((entry) => !PURE_SINGLETON_CATEGORIES.has(entry.category))
        .map((entry) => entry.file),
      ...SINGLETON_EXCEPTIONS.pending.map((entry) => entry.file),
    ])
    expect([...POOL_SAFE_SINGLETON_FILES.keys()].filter((file) => !ledgered.has(file))).toEqual([])
    expect(
      [...POOL_SAFE_SINGLETON_FILES].filter(([, reason]) => reason.trim().length < 20),
    ).toEqual([])
    expect(
      [...POOL_SAFE_SINGLETON_FILES.keys()].filter((file) => MUTABLE_SINGLETON_FILES.has(file)),
    ).toEqual([])
    // Every hand-listed production file is a registry the census leaves out or still has ledgered state.
    const anyLedgered = new Set(
      [...SINGLETON_EXCEPTIONS.exceptions, ...SINGLETON_EXCEPTIONS.pending].map(
        (entry) => entry.file,
      ),
    )
    expect(
      MUTABLE_SINGLETON_HAND_FILES.filter(
        (file) =>
          file.startsWith('packages/backend/src/') &&
          !REGISTRY_SINGLETON_FILES.includes(file) &&
          !anyLedgered.has(file),
      ),
    ).toEqual([])
  })

  test('every file in SHARED_BATCH_POOL_FILES exists, belongs to core, is transitively pure, and contains SHARED_CORPUS_CLUSTER_FILES', () => {
    expect(BACKEND_TEST_FILES.length).toBeGreaterThanOrEqual(500)
    const coreSet = new Set(filterBackendTestsByTier(BACKEND_TEST_FILES, 'core'))
    const poolSet = new Set<string>(SHARED_BATCH_POOL_FILES)
    expect(poolSet.size).toBe(SHARED_BATCH_POOL_FILES.length)
    expect(SHARED_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(500)

    const nonExistent: string[] = []
    const nonCore: string[] = []
    const violations: string[] = []
    const resolveImport = makeBackendImportResolver(REPO_ROOT)

    for (const file of SHARED_BATCH_POOL_FILES) {
      if (!existsSync(resolve(REPO_ROOT, file))) {
        nonExistent.push(file)
        continue
      }
      if (!coreSet.has(file)) nonCore.push(file)
      const result = collectTransitiveSharedBatchPurity(
        file,
        readCachedRepoFile,
        resolveImport,
        SHARED_POOL_CACHES.sharedCache,
        SHARED_POOL_CACHES.factsCache,
      )
      if (result.violations.length > 0) {
        violations.push(`${file}: ${result.violations.slice(0, 3).join('; ')}`)
      }
    }

    expect(nonExistent).toEqual([])
    expect(nonCore).toEqual([])
    expect(
      violations,
      'Any test in SHARED_BATCH_POOL_FILES must be transitively pure read-only (no DB, FS write, process.env/global mutation, spy/mock/timers, or mutable singleton imports)',
    ).toEqual([])

    const clusterNotInPool = SHARED_CORPUS_CLUSTER_FILES.filter((file) => !poolSet.has(file))
    expect(clusterNotInPool).toEqual([])
    expect(new Set(SHARED_CORPUS_CLUSTER_FILES).size).toBe(SHARED_CORPUS_CLUSTER_FILES.length)
  }, 60_000)

  test('BACKEND_FRONTEND_CONTRACT_TESTS matches exact symbol-aware AST detection and BACKEND_DOC_CONTRACT_TESTS stays synced with ci.yml:docs-fast-gate', () => {
    const coreSet = new Set(filterBackendTestsByTier(BACKEND_TEST_FILES, 'core'))
    const resolveLocalHelper = makeBackendHelperResolver(REPO_ROOT)
    const analysisCache = new Map<string, { hits: string[]; helpers: string[] }>()

    const detected: string[] = []
    for (const file of BACKEND_TEST_FILES) {
      const hits = collectTransitiveBackendFrontendRefs(
        file,
        readCachedRepoFile,
        resolveLocalHelper,
        analysisCache,
      )
      if (hits.length > 0) detected.push(file)
    }
    detected.sort((a, b) => a.localeCompare(b))
    const expectedFrontend = [...BACKEND_FRONTEND_CONTRACT_TESTS].sort((a, b) => a.localeCompare(b))
    expect(
      detected,
      'Any backend test inspecting packages/frontend/** must be registered in scripts/ci/run-backend-frontend-contract-tests.ts',
    ).toEqual(expectedFrontend)

    const ciDoc = parseYaml(
      readFileSync(resolve(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'),
    ) as {
      jobs: {
        'docs-fast-gate': {
          steps: { name?: string; run?: string }[]
        }
      }
    }
    const docStep = ciDoc.jobs['docs-fast-gate'].steps.find(
      (step) => step.name === 'Run backend doc-contract tests',
    )
    const docGateFiles = [
      ...(docStep?.run?.matchAll(/packages\/backend\/tests\/[A-Za-z0-9_./-]+\.test\.ts/g) ?? []),
    ]
      .map((match) => match[0])
      .sort((a, b) => a.localeCompare(b))
    expect(
      ([...BACKEND_DOC_CONTRACT_TESTS] as string[]).sort((a, b) => a.localeCompare(b)),
    ).toEqual(docGateFiles)
    expect(new Set(BACKEND_DOC_CONTRACT_TESTS).size).toBe(BACKEND_DOC_CONTRACT_TESTS.length)

    for (const file of [...BACKEND_FRONTEND_CONTRACT_TESTS, ...BACKEND_DOC_CONTRACT_TESTS]) {
      expect(coreSet.has(file), `frontend/doc contract file must belong to core: ${file}`).toBe(
        true,
      )
    }
    const migrationPgHelperPattern =
      /(?:^|[^\w/])(?:describeQ3PhaseBoundar(?:y|ies)|describeV[123]Providers|describeV3CrossProvider|describeRfc398Postgresql)\s*\(/
    for (const file of BACKEND_FRONTEND_FAST_PATH_TESTS) {
      expect(existsSync(resolve(REPO_ROOT, file)), `missing fast-path file: ${file}`).toBe(true)
      if (!file.startsWith('packages/backend/tests/architecture/')) {
        const text = readFileSync(resolve(REPO_ROOT, file), 'utf8')
        expect(
          migrationPgHelperPattern.test(text),
          `fast-path file must run cleanly under AW_TEST_PROVIDERS=sqlite: ${file}`,
        ).toBe(false)
      }
    }
  }, 60_000)
})

describe('RFC-631 shared batch purity & frontend-contract invariants — negative & positive fixtures', () => {
  const noResolve = () => null

  test('shared batch purity rejects DB helpers, FS writes, env/global/stream mutations, timers, child_process, test globals, logger mutators, mutable singletons, and transitive helper leaks', () => {
    const cases: readonly [string, string, string][] = [
      [
        'DB helper call',
        `import { describeEachProvider } from './helpers/eachProvider'\ndescribeEachProvider('x', () => {})`,
        'db-helper:describeEachProvider',
      ],
      [
        'FS write import & call',
        `import { writeFileSync } from 'node:fs'\nwriteFileSync('/tmp/x', '1')`,
        'fs-write-import:writeFileSync',
      ],
      [
        'process.env mutation',
        `export function mutate() { process.env.FOO = 'bar' }`,
        'process-env-write',
      ],
      [
        'process.env delete',
        `export function mutate() { delete process.env.FOO }`,
        'process-env-write',
      ],
      [
        'globalThis mutation',
        `export function mutate() { (globalThis as Record<string, unknown>).x = 1 }`,
        'global-write:globalThis',
      ],
      [
        'Object.assign(process.env, ...)',
        `export function mutate() { Object.assign(process.env, { A: '1' }) }`,
        'process-env-write:Object.assign',
      ],
      [
        'setDefaultTimeout test global',
        `import { setDefaultTimeout } from 'bun:test'\nsetDefaultTimeout(20_000)`,
        'test-global:setDefaultTimeout',
      ],
      [
        'spyOn and mock.module',
        `import { mock, spyOn } from 'bun:test'\nspyOn(console, 'log')\nmock.module('x', () => ({}))`,
        'test-global:mock.module',
      ],
      [
        'timers & child_process',
        `import { spawnSync } from 'node:child_process'\nsetTimeout(() => {}, 10)\nvoid spawnSync`,
        'banned-import:node:child_process',
      ],
      [
        'Bun.spawn / Bun.write',
        `export const x = () => Bun.write('/tmp/a', 'b')`,
        'bun-io:Bun.write',
      ],
      [
        'process.chdir & stream write',
        `export const x = () => { process.chdir('/tmp'); process.stdout.write('hi') }`,
        'process-call:process.chdir',
      ],
      [
        'logger mutator import',
        `import { configureLogger } from '@/platform/logging/logger'\nconfigureLogger({ level: 'debug' })`,
        'mutable-singleton:logger-mutator',
      ],
    ]

    const mockResolve = (_from: string, spec: string): string | null =>
      spec === '@/platform/logging/logger'
        ? 'packages/backend/src/platform/logging/logger.ts'
        : spec === '@/bootstrap/persistenceSchema'
          ? 'packages/backend/src/bootstrap/persistenceSchema.ts'
          : spec === './helpers/badHelper'
            ? 'packages/backend/tests/helpers/badHelper.ts'
            : spec === '@/platform/http/routeRegistry'
              ? 'packages/backend/src/platform/http/routeRegistry.ts'
              : null

    for (const [label, code, expectedFragment] of cases) {
      const result = analyzeSharedBatchPurity(
        'packages/backend/tests/forged.test.ts',
        code,
        mockResolve,
      )
      expect(
        result.violations.some((entry) => entry.includes(expectedFragment)),
        `${label}: got ${JSON.stringify(result.violations)}`,
      ).toBe(true)
    }

    // RFC-632: persistenceSchema mutator import or namespace import is rejected; read-only imports pass.
    for (const badPersistenceImport of [
      `import { substitutePersistenceSchemaHistory } from '@/bootstrap/persistenceSchema'\nvoid substitutePersistenceSchemaHistory`,
      `import * as ps from '@/bootstrap/persistenceSchema'\nvoid ps`,
      `export { substitutePersistenceSchemaHistory } from '@/bootstrap/persistenceSchema'`,
    ]) {
      const res = analyzeSharedBatchPurity(
        'packages/backend/tests/forged-ps.test.ts',
        badPersistenceImport,
        mockResolve,
      )
      expect(res.violations).toContain('mutable-singleton:persistenceSchema-mutator')
    }
    expect(
      analyzeSharedBatchPurity(
        'packages/backend/tests/clean-ps.test.ts',
        `import { persistenceSchema, getLogicalSchemaContract } from '@/bootstrap/persistenceSchema'\nvoid persistenceSchema\nvoid getLogicalSchemaContract`,
        mockResolve,
      ).violations,
    ).toEqual([])

    // Pure createLogger import is allowed (read-only logger instantiation without mutating global config).
    const pureLogger = analyzeSharedBatchPurity(
      'packages/backend/tests/clean-logger.test.ts',
      `import { createLogger } from '@/platform/logging/logger'\nexport const log = createLogger('x')`,
      mockResolve,
    )
    expect(pureLogger.violations).toEqual([])

    // Transitive helper mutation and mutable singleton import are caught across files.
    const virtualFiles = new Map<string, string>([
      [
        'packages/backend/tests/transitive.test.ts',
        `import { touchEnv } from './helpers/badHelper'\nexport const x = touchEnv()`,
      ],
      [
        'packages/backend/tests/helpers/badHelper.ts',
        `import '@/platform/http/routeRegistry'\nexport function touchEnv() { process.env.LEAK = '1' }`,
      ],
      ['packages/backend/src/platform/http/routeRegistry.ts', `export const reg = new Map()`],
    ])
    const transitive = collectTransitiveSharedBatchPurity(
      'packages/backend/tests/transitive.test.ts',
      (rel) => virtualFiles.get(rel) ?? null,
      mockResolve,
    )
    expect(transitive.violations.some((v) => v.includes('process-env-write'))).toBe(true)
    expect(
      transitive.violations.some((v) =>
        v.includes('mutable-singleton:packages/backend/src/platform/http/routeRegistry.ts'),
      ),
    ).toBe(true)
  })

  test('RFC-745 a file that takes a schema-history writer stays out of the shared pool and out of the migration pool', () => {
    const history = 'packages/backend/src/platform/persistence/schema/history'
    // Per file that exports a writer: the writer, and an export of the same file that writes nothing.
    const sources = [
      {
        file: `${history}/artifactFiles.ts`,
        writer: 'writeHistoryFiles',
        reader: 'historyFileNames',
      },
      {
        file: `${history}/artifacts.ts`,
        writer: 'appendSchemaHistory',
        reader: 'readSchemaHistory',
      },
      {
        file: 'scripts/lib/schemaHistoryBatch.ts',
        writer: 'appendSchemaHistoryBatch',
        reader: 'planSchemaHistoryBatch',
      },
    ]
    const resolveSource = (_from: string, spec: string): string | null =>
      sources.some(({ file }) => file === spec) ? spec : null
    for (const analyze of [analyzeSharedBatchPurity, analyzeSqliteMigrationBatchPurity])
      for (const { file, writer, reader } of sources) {
        const seen = (relPath: string, name: string) =>
          [
            `import { ${name} } from '${file}'\nvoid ${name}`,
            `export { ${name} } from '${file}'`,
          ].map((text) => analyze(relPath, text, resolveSource).violations)
        const probe = 'packages/backend/tests/forged-history.test.ts'
        const label = `${analyze.name}: ${writer}, imported and re-exported`
        const writes = ['fs-write-import:history-artifacts-writer']
        expect(seen(probe, writer), label).toEqual([writes, writes])
        expect(seen(probe, reader), `${analyze.name}: ${reader}`).toEqual([[], []])
        // The writer files use each other; a test that only reads a history through one of them is not a writer.
        for (const { file: other } of sources)
          if (other !== file) expect(seen(other, writer), `${label} by ${other}`).toEqual([[], []])
      }
  })

  test('backend frontend-contract detector catches all 4 access classes and stays clean on false-positive controls', () => {
    const positiveCases: readonly [string, string, string][] = [
      [
        'relative import into packages/frontend',
        `import { starters } from '../../frontend/src/lib/workflow-starters'\nvoid starters`,
        'import:packages/frontend/src/lib/workflow-starters',
      ],
      [
        'workspace @agent-workflow/frontend import',
        `import { x } from '@agent-workflow/frontend/src/App'\nvoid x`,
        'import:@agent-workflow/frontend/src/App',
      ],
      [
        'path.resolve + readFileSync targeting packages/frontend',
        `import { readFileSync } from 'node:fs'\nimport { resolve } from 'node:path'\nconst ROOT = resolve(import.meta.dir, '../../..')\nreadFileSync(resolve(ROOT, 'packages/frontend/src/App.tsx'), 'utf8')`,
        'path:packages/frontend/src/App.tsx',
      ],
      [
        'inline array literal across workspace packages with dir walk',
        `import { readdirSync } from 'node:fs'\nfor (const pkg of ['backend', 'shared', 'frontend']) { readdirSync(pkg) }`,
        'array-literal:frontend',
      ],
      [
        'packageSrcUnits frontend call',
        `import { packageSrcUnits } from './architecture/census'\nexport const u = packageSrcUnits('/repo', 'frontend')`,
        'symbol:packageSrcUnits(frontend)',
      ],
      [
        'multi-package guardTestFiles / readReportSource / readCommittedArchitectureSource',
        `export const a = guardTestFiles('/repo'); export const b = readReportSource('/repo')`,
        'symbol:guardTestFiles',
      ],
      [
        'frontendRouteCoverage helper import',
        `import { parseRoutes } from './helpers/frontendRouteCoverage'\nvoid parseRoutes`,
        'symbol-import:./helpers/frontendRouteCoverage',
      ],
    ]

    for (const [label, code, expectedHit] of positiveCases) {
      const result = analyzeBackendFrontendContractSource(
        'packages/backend/tests/forged-fe.test.ts',
        code,
        noResolve,
      )
      expect(result.hits, label).toContain(expectedHit)
    }

    // Transitive local helper reading frontend is also detected.
    const helperFiles = new Map<string, string>([
      [
        'packages/backend/tests/via-helper.test.ts',
        `import { readUi } from './helpers/uiReader'\nexport const s = readUi()`,
      ],
      [
        'packages/backend/tests/helpers/uiReader.ts',
        `import { readFileSync } from 'node:fs'\nimport { resolve } from 'node:path'\nconst ROOT = resolve(import.meta.dir, '../../../..')\nexport const readUi = () => readFileSync(resolve(ROOT, 'packages/frontend/package.json'), 'utf8')`,
      ],
    ])
    const transitiveHits = collectTransitiveBackendFrontendRefs(
      'packages/backend/tests/via-helper.test.ts',
      (rel) => helperFiles.get(rel) ?? null,
      (_from, spec) =>
        spec === './helpers/uiReader' ? 'packages/backend/tests/helpers/uiReader.ts' : null,
    )
    expect(transitiveHits.some((hit) => hit.includes('packages/frontend/package.json'))).toBe(true)

    // False-positive controls: backend-only packageSrcUnits, expect assertions, and classifyChangedPaths literals.
    const cleanCases: readonly [string, string][] = [
      [
        'backend-only packageSrcUnits',
        `import { packageSrcUnits } from './architecture/census'\nexport const u = packageSrcUnits('/repo', 'backend')`,
      ],
      [
        'classifier path literals inside NON_PATH_CALLEES',
        `import { readFileSync } from 'node:fs'\nvoid readFileSync('/tmp/a', 'utf8')\nexpect(classifyChangedPaths(['packages/frontend/src/App.tsx']).mode).toBe('standard')\nexpect(isFrontendOnlyPath('packages/frontend/src/App.tsx')).toBe(true)`,
      ],
    ]
    for (const [label, code] of cleanCases) {
      expect(
        analyzeBackendFrontendContractSource(
          'packages/backend/tests/clean-backend.test.ts',
          code,
          noResolve,
        ).hits,
        label,
      ).toEqual([])
    }
  })
})

// RFC-632 SQLite migration batch purity analyzer extracted to ../helpers/backendBatchPurityAnalyzer.ts (RFC-690 P0-7c).

function matchesFrontendTestOnlyCandidate(candidate: string): boolean {
  const normalized = posix.normalize(candidate.replaceAll('\\', '/')).replace(/^\/+/, '')
  for (const variant of [normalized, `${normalized}.ts`, `${normalized}.tsx`]) {
    if (isFrontendTestOnlyPath(variant)) return true
  }
  return false
}

/**
 * Pure AST analyzer ensuring zero non-test frontend source files, E2E files, or scripts
 * import or read any file classified by `isFrontendTestOnlyPath()`, keeping `run_e2e=false`
 * on pure frontend unit-test diffs airtight.
 */
export function findFrontendTestOnlyReferences(relPath: string, sourceText: string): string[] {
  if (
    !sourceText.includes('test') &&
    !sourceText.includes('spec') &&
    !sourceText.includes('\\u') &&
    !sourceText.includes('\\x')
  ) {
    return []
  }
  const source = parseCachedSourceFile(relPath, sourceText)
  const fileDir = posix.dirname(relPath)
  const hits = new Set<string>()

  const resolveCandidate = (raw: string): string => {
    const clean = raw.replaceAll('\\', '/')
    if (clean.startsWith('@/')) return `packages/frontend/src/${clean.slice(2)}`
    if (clean.startsWith('@agent-workflow/frontend/')) {
      return `packages/frontend/${clean.slice('@agent-workflow/frontend/'.length)}`
    }
    if (clean.startsWith('./') || clean.startsWith('../')) {
      return posix.normalize(posix.join(fileDir, clean))
    }
    return clean
  }

  const checkSpecifier = (raw: string) => {
    const target = resolveCandidate(raw)
    if (matchesFrontendTestOnlyCandidate(target)) {
      hits.add(`${relPath}: ${target}`)
    }
  }

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpecifier(node.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      checkSpecifier(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require')) &&
        node.arguments.length >= 1
      ) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
          checkSpecifier(arg.text)
        }
      }
      for (const arg of node.arguments) {
        const unwrapped = unwrapExpr(arg)
        if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
          if (matchesFrontendTestOnlyCandidate(unwrapped.text)) {
            hits.add(`${relPath}: ${unwrapped.text}`)
          }
        }
      }
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'URL' &&
      node.arguments &&
      node.arguments.length >= 1
    ) {
      const arg = unwrapExpr(node.arguments[0]!)
      if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
        checkSpecifier(arg.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...hits].sort((a, b) => a.localeCompare(b))
}

describe('RFC-632 SQLite migration batch pool, persistenceHead purity & frontend test-only isolation', () => {
  // RFC-739: the assembly states where the history is; what reads it and keeps what it read is platform's. Both are watched.
  test.each([
    'packages/backend/src/bootstrap/persistenceHead.ts',
    'packages/backend/src/platform/persistence/schema/schemaHeadSource.ts',
  ])('%s contains zero FS-write imports/calls and zero mutator exports', (relPath) => {
    const text = readFileSync(resolve(REPO_ROOT, relPath), 'utf8')
    const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true)
    const findings: string[] = []
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text
        if (
          spec === 'node:fs' ||
          spec === 'fs' ||
          spec === 'node:fs/promises' ||
          spec === 'fs/promises'
        ) {
          const bindings = node.importClause?.namedBindings
          if (bindings && ts.isNamedImports(bindings)) {
            for (const el of bindings.elements) {
              const name = (el.propertyName ?? el.name).text
              if (FS_WRITE_NAMES.has(name)) findings.push(`fs-write-import:${name}`)
            }
          }
        }
      } else if (ts.isFunctionDeclaration(node) && node.name) {
        const isExported = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
        if (isExported && /^(?:set|reset|substitute)/i.test(node.name.text)) {
          findings.push(`mutator-export:${node.name.text}`)
        }
      } else if (ts.isCallExpression(node)) {
        const expr = unwrapExpr(node.expression)
        if (ts.isIdentifier(expr) && FS_WRITE_NAMES.has(expr.text)) {
          findings.push(`fs-write-call:${expr.text}`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(findings).toEqual([])
  })

  test('every file in SQLITE_MIGRATION_BATCH_POOL_FILES exists, matches migration-0NNN, belongs to core, is disjoint from SHARED_BATCH_POOL_FILES, and is transitively pure', () => {
    expect(SQLITE_MIGRATION_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(80)
    const migrationPoolSet = new Set<string>(SQLITE_MIGRATION_BATCH_POOL_FILES)
    expect(migrationPoolSet.size).toBe(SQLITE_MIGRATION_BATCH_POOL_FILES.length)

    const sharedPoolSet = new Set<string>(SHARED_BATCH_POOL_FILES)
    const coreSet = new Set(filterBackendTestsByTier(BACKEND_TEST_FILES, 'core'))
    const resolveImport = makeBackendImportResolver(REPO_ROOT)

    const badNames: string[] = []
    const overlaps: string[] = []
    const nonExistent: string[] = []
    const nonCore: string[] = []
    const violations: string[] = []

    for (const file of SQLITE_MIGRATION_BATCH_POOL_FILES) {
      if (!SQLITE_MIGRATION_BATCH_FILENAME_RE.test(file)) badNames.push(file)
      if (sharedPoolSet.has(file)) overlaps.push(file)
      if (!existsSync(resolve(REPO_ROOT, file))) {
        nonExistent.push(file)
        continue
      }
      if (!coreSet.has(file)) nonCore.push(file)
      const fileViolations = collectTransitiveSqliteMigrationBatchPurity(
        file,
        readCachedRepoFile,
        resolveImport,
        SHARED_POOL_CACHES.migrationCache,
        SHARED_POOL_CACHES.factsCache,
      )
      if (fileViolations.length > 0) {
        violations.push(`${file}: ${fileViolations.slice(0, 3).join('; ')}`)
      }
    }

    expect(badNames).toEqual([])
    expect(overlaps).toEqual([])
    expect(nonExistent).toEqual([])
    expect(nonCore).toEqual([])
    expect(violations).toEqual([])
    expect(new Set(SQLITE_APP_CORPUS_CLUSTER_FILES).size).toBe(
      SQLITE_APP_CORPUS_CLUSTER_FILES.length,
    )
    const sqliteAppSet = new Set<string>(SQLITE_APP_BATCH_POOL_FILES)
    expect(SQLITE_APP_CORPUS_CLUSTER_FILES.filter((file) => !sqliteAppSet.has(file))).toEqual([])
  }, 60_000)

  test('zero non-test frontend src files, e2e/ files, or scripts/ reference any isFrontendTestOnlyPath() file', () => {
    const frontendSrcFiles = walkTsFiles('packages/frontend/src').filter(
      (rel) => !isFrontendTestOnlyPath(rel),
    )
    const scriptFiles = walkTsFiles('scripts')
    expect(frontendSrcFiles.length).toBeGreaterThanOrEqual(100)
    expect(E2E_SOURCE_FILES.length).toBeGreaterThanOrEqual(100)
    expect(scriptFiles.length).toBeGreaterThanOrEqual(20)

    const offenders: string[] = []
    for (const rel of [...frontendSrcFiles, ...E2E_SOURCE_FILES, ...scriptFiles]) {
      const text = readFileSync(resolve(REPO_ROOT, rel), 'utf8')
      offenders.push(...findFrontendTestOnlyReferences(rel, text))
    }
    expect(offenders).toEqual([])
  }, 30_000)

  test('RFC-632 negative & positive fixtures: SQLite migration purity and frontend test-only reference detectors catch forged violations cleanly', () => {
    const mockResolve = (_from: string, spec: string): string | null =>
      spec === '@/bootstrap/persistenceSchema'
        ? 'packages/backend/src/bootstrap/persistenceSchema.ts'
        : spec === '@/platform/persistence/sqlite/databaseClient'
          ? 'packages/backend/src/platform/persistence/sqlite/databaseClient.ts'
          : null

    const forgedMigrationCases: readonly [string, string, string][] = [
      ['PostgreSQL driver import', `import pg from 'pg'\nvoid pg`, 'banned-import:pg'],
      [
        'describeEachProvider helper',
        `import { describeEachProvider } from './helpers/eachProvider'\ndescribeEachProvider('x', () => {})`,
        'pg-helper:describeEachProvider',
      ],
      [
        'Bun.spawn subprocess',
        `export const x = () => Bun.spawn(['echo', 'hi'])`,
        'bun-io:Bun.spawn',
      ],
      [
        'process.env write',
        `export function mutate() { process.env.AW_TEST = '1' }`,
        'process-env-write',
      ],
      [
        'setDefaultTimeout global',
        `import { setDefaultTimeout } from 'bun:test'\nsetDefaultTimeout(30_000)`,
        'test-global:setDefaultTimeout',
      ],
      [
        'persistenceSchema mutator import',
        `import { substitutePersistenceSchemaHistory } from '@/bootstrap/persistenceSchema'\nvoid substitutePersistenceSchemaHistory`,
        'mutable-singleton:persistenceSchema-mutator',
      ],
    ]
    for (const [label, code, expectedFragment] of forgedMigrationCases) {
      const result = analyzeSqliteMigrationBatchPurity(
        'packages/backend/tests/migration-0999-forged.test.ts',
        code,
        mockResolve,
      )
      expect(
        result.violations.some((v) => v.includes(expectedFragment)),
        `${label}: got ${JSON.stringify(result.violations)}`,
      ).toBe(true)
    }

    // Positive control: pure migration-freeze + persistenceSchema read-only passes.
    expect(
      analyzeSqliteMigrationBatchPurity(
        'packages/backend/tests/migration-0999-clean.test.ts',
        `import { openFrozenMigrationDb } from './migration-freeze'\nimport { persistenceSchema } from '@/bootstrap/persistenceSchema'\nconst db = openFrozenMigrationDb()\nvoid db\nvoid persistenceSchema`,
        mockResolve,
      ).violations,
    ).toEqual([])

    // Frontend test-only reference detector catches imports, @/ alias, and fs path reads.
    expect(
      findFrontendTestOnlyReferences(
        'e2e/forged.spec.ts',
        `import '../packages/frontend/tests/app.test.tsx'\nconst src = readFileSync('packages/frontend/src/lib/foo.test.ts', 'utf8')\nvoid src`,
      ),
    ).toEqual([
      'e2e/forged.spec.ts: packages/frontend/src/lib/foo.test.ts',
      'e2e/forged.spec.ts: packages/frontend/tests/app.test.tsx',
    ])
    expect(
      findFrontendTestOnlyReferences(
        'packages/frontend/src/App.tsx',
        `import { helper } from '@/components/foo.test'\nvoid helper`,
      ),
    ).toEqual(['packages/frontend/src/App.tsx: packages/frontend/src/components/foo.test'])
    // Positive controls: helper/fixture files under tests/helpers and tests/fixtures are NOT test-only paths.
    expect(
      findFrontendTestOnlyReferences(
        'e2e/clean.spec.ts',
        `import { fix } from '../packages/frontend/tests/helpers/sample'\nimport { data } from '../packages/frontend/tests/fixtures/data'\nvoid fix\nvoid data`,
      ),
    ).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// RFC-634: SQLite in-memory batch pool purity, Vitest 4-project isolation,
// visual snapshot zero-prod-read invariant, and backend E2E contract parity
// ---------------------------------------------------------------------------

// RFC-634 SQLite in-memory batch purity analyzer extracted to ../helpers/backendBatchPurityAnalyzer.ts (RFC-690 P0-7c).

function extractVitestStringArrayConst(source: ts.SourceFile, varName: string): string[] {
  const values: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === varName &&
      node.initializer &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const element of node.initializer.elements) {
        if (ts.isStringLiteral(element) || ts.isNoSubstitutionTemplateLiteral(element)) {
          values.push(element.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return values
}

const VITEST_DOM_PROTOTYPE_ROOTS = new Set([
  'Element',
  'HTMLElement',
  'SVGElement',
  'Node',
  'Window',
  'Document',
  'Navigator',
  'URL',
  'Object',
  'Array',
  'String',
  'Function',
  'EventTarget',
])

const VITEST_DOM_GLOBAL_ROOTS = new Set([
  'globalThis',
  'global',
  'window',
  'document',
  'navigator',
  'location',
  'URL',
  'console',
  'Math',
  'Date',
])

export function analyzeFrontendSourceGuardPurity(relPath: string, text: string): string[] {
  const source = parseCachedSourceFile(relPath, text)
  const violations = new Set<string>()
  const checkSpec = (spec: string) => {
    if (
      spec === 'react' ||
      spec.startsWith('react/') ||
      spec === 'react-dom' ||
      spec.startsWith('react-dom/') ||
      spec.startsWith('@testing-library/') ||
      spec === 'i18next' ||
      spec.startsWith('i18next/') ||
      /(?:^|\/)i18n(?:\/index)?(?:\.ts)?$/.test(spec)
    ) {
      violations.add(`banned-import:${spec}`)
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
      if (!isTypeOnly) checkSpec(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === 'vi'
      ) {
        const prop = expr.name.text
        if (
          prop === 'mock' ||
          prop === 'hoisted' ||
          prop === 'doMock' ||
          prop === 'unmock' ||
          prop === 'resetModules' ||
          prop === 'stubGlobal' ||
          prop === 'stubEnv'
        ) {
          violations.add(`vi.${prop}`)
        }
      }
    } else if (ts.isBinaryExpression(node) && ASSIGNMENT_OPS.has(node.operatorToken.kind)) {
      const left = unwrapExpr(node.left)
      if (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) {
        if (isProcessEnvExpr(left.expression)) violations.add('process.env-write')
      }
    } else if (ts.isDeleteExpression(node)) {
      const target = unwrapExpr(node.expression)
      if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
        if (isProcessEnvExpr(target.expression)) violations.add('process.env-delete')
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...violations].sort((a, b) => a.localeCompare(b))
}

export function analyzeFrontendDomSharedPurity(relPath: string, text: string): string[] {
  const source = parseCachedSourceFile(relPath, text)
  const violations = new Set<string>()
  const checkSpec = (spec: string) => {
    // RFC-704 T2c: `setup.ts` resets `useWebSocket` (`resetWebSocketPoolForTest`) and `usePresence`
    // (`resetPresence`) in `afterEach` and `restoreWorkerBaseline`; `canvasClipboard` remains banned.
    if (/(?:^|\/)canvasClipboard(?:\.tsx?)?$/.test(spec)) {
      violations.add(`singleton-import:${spec}`)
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
      if (!isTypeOnly) checkSpec(node.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const isTypeOnly =
        Boolean(node.isTypeOnly) ||
        Boolean(
          node.exportClause &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((el) => el.isTypeOnly),
        )
      if (!isTypeOnly) checkSpec(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      if (
        (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require')) &&
        node.arguments.length >= 1
      ) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
          checkSpec(arg.text)
        }
      }
      if (ts.isIdentifier(expr)) {
        // RFC-704 T2c: `setGatewayReloadForTest` is reset by `setup.ts` in `afterEach` and
        // `restoreWorkerBaseline`; `beforeAll` remains quarantined in `dom-isolated`.
        if (expr.text === 'beforeAll') {
          violations.add(`banned-call:${expr.text}`)
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const recv = unwrapExpr(expr.expression)
        const prop = expr.name.text
        if (ts.isIdentifier(recv) && recv.text === 'vi') {
          // RFC-635 Track E3: `packages/frontend/tests/setup.ts` invokes `vi.unstubAllGlobals()`
          // and `vi.unstubAllEnvs()` in `afterEach`, so `vi.stubGlobal` and `vi.stubEnv` are
          // safe in `dom-shared` while module-graph mutators stay quarantined in `dom-isolated`.
          if (
            prop === 'mock' ||
            prop === 'hoisted' ||
            prop === 'doMock' ||
            prop === 'unmock' ||
            prop === 'resetModules'
          ) {
            violations.add(`vi.${prop}`)
          }
        }
        if (
          ((ts.isIdentifier(recv) &&
            recv.text === 'Object' &&
            (prop === 'defineProperty' || prop === 'defineProperties' || prop === 'assign')) ||
            (ts.isIdentifier(recv) &&
              recv.text === 'Reflect' &&
              (prop === 'set' || prop === 'deleteProperty'))) &&
          node.arguments.length >= 1
        ) {
          const first = unwrapExpr(node.arguments[0]!)
          if (isProcessEnvExpr(first)) {
            violations.add(`process.env-write:${recv.text}.${prop}`)
          } else if (ts.isIdentifier(first) && VITEST_DOM_GLOBAL_ROOTS.has(first.text)) {
            violations.add(`${recv.text}.${prop}:${first.text}`)
          } else if (ts.isPropertyAccessExpression(first) && first.name.text === 'prototype') {
            violations.add(`${recv.text}.${prop}:prototype`)
          } else if (
            ts.isPropertyAccessExpression(first) &&
            ts.isIdentifier(first.expression) &&
            VITEST_DOM_GLOBAL_ROOTS.has(first.expression.text)
          ) {
            violations.add(`${recv.text}.${prop}:${first.expression.text}.${first.name.text}`)
          }
        }
      }
    } else if (ts.isBinaryExpression(node) && ASSIGNMENT_OPS.has(node.operatorToken.kind)) {
      const left = unwrapExpr(node.left)
      if (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) {
        const base = unwrapExpr(left.expression)
        if (isProcessEnvExpr(base)) {
          violations.add('process.env-write')
        } else if (
          ts.isIdentifier(base) &&
          (base.text === 'globalThis' || base.text === 'global' || base.text === 'window')
        ) {
          violations.add(`global-write:${base.text}`)
        } else if (
          ts.isPropertyAccessExpression(base) &&
          base.name.text === 'prototype' &&
          ts.isIdentifier(base.expression) &&
          VITEST_DOM_PROTOTYPE_ROOTS.has(base.expression.text)
        ) {
          violations.add(`prototype-write:${base.expression.text}.prototype`)
        } else if (
          ts.isPropertyAccessExpression(left) &&
          left.name.text === 'overflow' &&
          ts.isPropertyAccessExpression(base) &&
          base.name.text === 'style' &&
          ts.isPropertyAccessExpression(base.expression) &&
          ts.isIdentifier(base.expression.expression) &&
          base.expression.expression.text === 'document' &&
          base.expression.name.text === 'body'
        ) {
          violations.add('dom-global-write:document.body.style.overflow')
        }
      }
      if (
        ts.isPropertyAccessExpression(left) &&
        ts.isIdentifier(left.expression) &&
        left.expression.text === 'URL' &&
        (left.name.text === 'createObjectURL' || left.name.text === 'revokeObjectURL')
      ) {
        violations.add(`url-write:URL.${left.name.text}`)
      }
    } else if (ts.isDeleteExpression(node)) {
      const target = unwrapExpr(node.expression)
      if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
        const base = unwrapExpr(target.expression)
        if (isProcessEnvExpr(base)) {
          violations.add('process.env-delete')
        } else if (
          ts.isIdentifier(base) &&
          (base.text === 'globalThis' || base.text === 'global' || base.text === 'window')
        ) {
          violations.add(`global-delete:${base.text}`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...violations].sort((a, b) => a.localeCompare(b))
}

export function findSnapshotDirReferences(relPath: string, text: string): string[] {
  if (!text.includes('-snapshots') && !text.includes('\\u') && !text.includes('\\x')) {
    return []
  }
  const source = parseCachedSourceFile(relPath, text)
  const hits = new Set<string>()
  const inspectLiteral = (value: string) => {
    if (/(?:\.spec\.ts-snapshots(?:\/|$)|-snapshots\/)/.test(value)) {
      hits.add(`${relPath}: ${value}`)
    }
  }
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      inspectLiteral(node.text)
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      inspectLiteral(node.text)
    } else if (ts.isRegularExpressionLiteral(node)) {
      inspectLiteral(node.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...hits].sort((a, b) => a.localeCompare(b))
}

function isE2eTargetPath(pathValue: string): boolean {
  const normalized = posix
    .normalize(pathValue.replaceAll('\\', '/'))
    .replace(/^\/+/, '')
    .replace(/^\.\//, '')
  return (
    normalized === 'e2e' ||
    normalized.startsWith('e2e/') ||
    /^playwright(?:\.[^/]+)?\.config\.ts$/.test(normalized)
  )
}

export function analyzeBackendE2eContractSource(
  relPath: string,
  text: string,
  resolveLocalHelper: (fromRelPath: string, specifier: string) => string | null,
): { hits: string[]; helpers: string[] } {
  const source = parseCachedSourceFile(relPath, text)
  const fileDir = posix.dirname(relPath)
  const hits = new Set<string>()
  const helpers = new Set<string>()
  const pathBindings = new Map<string, string>()
  const stringBindings = new Map<string, string>()
  const arrayStringBindings = new Map<string, string[]>()
  const pathHelpers = new Map<string, string>()
  let hasFsOrWalk = false
  let hasGitSpawn = false

  const evalString = (expr: ts.Expression): string | null => {
    const node = unwrapExpr(expr)
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isIdentifier(node)) return stringBindings.get(node.text) ?? null
    if (ts.isTemplateExpression(node)) {
      let out = node.head.text
      for (const span of node.templateSpans) {
        const part = evalString(span.expression)
        if (part === null) return null
        out += part + span.literal.text
      }
      return out
    }
    return null
  }
  const evalStringArray = (expr: ts.Expression): string[] | null => {
    const node = unwrapExpr(expr)
    if (ts.isIdentifier(node)) return arrayStringBindings.get(node.text) ?? null
    if (ts.isArrayLiteralExpression(node)) {
      const values: string[] = []
      for (const element of node.elements) {
        if (ts.isSpreadElement(element)) {
          const nested = evalStringArray(element.expression)
          if (nested) values.push(...nested)
        } else {
          const item = evalString(element)
          if (item !== null) values.push(item)
        }
      }
      return values
    }
    return null
  }
  const isImportMetaProp = (expr: ts.Expression, prop: string): boolean => {
    const node = unwrapExpr(expr)
    return (
      ts.isPropertyAccessExpression(node) &&
      ts.isMetaProperty(node.expression) &&
      node.name.text === prop
    )
  }
  const calleeName = (call: ts.CallExpression): string | null => {
    const expr = unwrapExpr(call.expression)
    if (ts.isIdentifier(expr)) return expr.text
    if (ts.isPropertyAccessExpression(expr)) return expr.name.text
    return null
  }
  const evalPath = (expr: ts.Expression): string | null => {
    const node = unwrapExpr(expr)
    if (ts.isIdentifier(node)) {
      if (node.text === '__dirname') return fileDir
      if (node.text === '__filename') return relPath
      return pathBindings.get(node.text) ?? null
    }
    if (isImportMetaProp(node, 'dirname') || isImportMetaProp(node, 'dir')) return fileDir
    if (isImportMetaProp(node, 'filename')) return relPath
    if (ts.isCallExpression(node)) {
      const name = calleeName(node)
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'process' &&
        node.expression.name.text === 'cwd'
      ) {
        return '.'
      }
      if (name === 'fileURLToPath' && node.arguments.length === 1) {
        const arg = unwrapExpr(node.arguments[0]!)
        if (isImportMetaProp(arg, 'url')) return relPath
        if (
          ts.isNewExpression(arg) &&
          ts.isIdentifier(arg.expression) &&
          arg.expression.text === 'URL' &&
          arg.arguments &&
          arg.arguments.length === 2 &&
          isImportMetaProp(arg.arguments[1]!, 'url')
        ) {
          const target = evalString(arg.arguments[0]!)
          return target === null ? null : posix.normalize(posix.join(fileDir, target))
        }
      }
      if (name === 'dirname' && node.arguments.length === 1) {
        const inner = evalPath(node.arguments[0]!)
        return inner === null ? null : posix.dirname(inner)
      }
      if ((name === 'resolve' || name === 'join') && node.arguments.length >= 1) {
        const first = evalPath(node.arguments[0]!)
        if (first !== null) {
          const segments: string[] = []
          for (const arg of node.arguments.slice(1)) {
            const segment = evalString(arg)
            if (segment === null) return null
            segments.push(segment)
          }
          return posix.normalize(posix.join(first, ...segments))
        }
      }
      if (ts.isIdentifier(node.expression)) {
        const base = pathHelpers.get(node.expression.text)
        if (base !== undefined && node.arguments.length === 1) {
          const arg = evalString(node.arguments[0]!)
          if (arg !== null) return posix.normalize(posix.join(base, arg))
        }
      }
    }
    return null
  }
  const recordPathHelper = (
    name: string,
    params: readonly ts.ParameterDeclaration[],
    bodyExpr: ts.Expression | undefined,
  ) => {
    if (!bodyExpr || params.length !== 1 || !ts.isIdentifier(params[0]!.name)) return
    const paramName = params[0]!.name.text
    let call = unwrapExpr(bodyExpr)
    if (
      ts.isCallExpression(call) &&
      BACKEND_FS_OR_WALK_CALLS.has(calleeName(call) ?? '') &&
      call.arguments.length >= 1
    ) {
      call = unwrapExpr(call.arguments[0]!)
    }
    if (
      ts.isCallExpression(call) &&
      (calleeName(call) === 'resolve' || calleeName(call) === 'join') &&
      call.arguments.length >= 2
    ) {
      const last = unwrapExpr(call.arguments[call.arguments.length - 1]!)
      if (!ts.isIdentifier(last) || last.text !== paramName) return
      const base = evalPath(call.arguments[0]!)
      if (base === null) return
      const middle: string[] = []
      for (const arg of call.arguments.slice(1, -1)) {
        const segment = evalString(arg)
        if (segment === null) return
        middle.push(segment)
      }
      pathHelpers.set(name, posix.normalize(posix.join(base, ...middle)))
    }
  }
  const pass1 = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpr(node.initializer)
      const str = evalString(init)
      if (str !== null) stringBindings.set(node.name.text, str)
      const arr = evalStringArray(init)
      if (arr !== null) arrayStringBindings.set(node.name.text, arr)
      const pathVal = evalPath(init)
      if (pathVal !== null) pathBindings.set(node.name.text, pathVal)
      if (ts.isArrowFunction(init)) {
        const bodyExpr = ts.isBlock(init.body)
          ? init.body.statements.find(ts.isReturnStatement)?.expression
          : init.body
        recordPathHelper(node.name.text, init.parameters, bodyExpr)
      }
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const ret = node.body.statements.find(ts.isReturnStatement)?.expression
      recordPathHelper(node.name.text, node.parameters, ret)
    } else if (ts.isCallExpression(node)) {
      const name = calleeName(node)
      if (
        name &&
        (BACKEND_FS_OR_WALK_CALLS.has(name) || /^walk/i.test(name) || /glob/i.test(name))
      ) {
        hasFsOrWalk = true
      }
      if (name === 'spawnSync' || name === 'execFileSync') hasGitSpawn = true
    }
    ts.forEachChild(node, pass1)
  }
  pass1(source)

  const recordSpec = (spec: string) => {
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const target = posix.normalize(posix.join(fileDir, spec))
      if (isE2eTargetPath(target)) {
        hits.add(`import:${target}`)
        return
      }
      const helper = resolveLocalHelper(relPath, spec)
      if (helper && !BACKEND_FRONTEND_MULTI_PURPOSE_SKIP.has(helper)) helpers.add(helper)
    }
  }
  const pass2 = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      recordSpec(node.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      recordSpec(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression)
      const name = calleeName(node)
      if (
        (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require')) &&
        node.arguments.length >= 1
      ) {
        const spec = evalString(node.arguments[0]!)
        if (spec !== null) recordSpec(spec)
      }
      if ((name === 'resolve' || name === 'join') && node.arguments.length >= 2) {
        const target = evalPath(node)
        if (target !== null && isE2eTargetPath(target)) hits.add(`path:${target}`)
      }
      if (name && BACKEND_FS_OR_WALK_CALLS.has(name) && node.arguments.length >= 1) {
        if (name === 'packageUnits' && node.arguments.length >= 2) {
          const pkg = evalString(node.arguments[1]!)
          if (pkg !== null && isE2eTargetPath(pkg)) hits.add(`walk:${pkg}`)
        }
        const target = evalPath(node.arguments[0]!)
        if (target !== null && isE2eTargetPath(target)) hits.add(`fs:${target}`)
      }
      if (ts.isIdentifier(expr) && pathHelpers.has(expr.text)) {
        const target = evalPath(node)
        if (target !== null && isE2eTargetPath(target)) hits.add(`helper:${target}`)
      }
      if (
        hasGitSpawn &&
        name &&
        !BACKEND_NON_PATH_CALLEES.has(name) &&
        !isInsideNonPathCall(node)
      ) {
        for (const arg of node.arguments) {
          const str = evalString(arg)
          if (str !== null && isE2eTargetPath(str)) hits.add(`git-path:${str}`)
        }
      }
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'URL' &&
      node.arguments &&
      node.arguments.length === 2 &&
      isImportMetaProp(node.arguments[1]!, 'url')
    ) {
      const spec = evalString(node.arguments[0]!)
      if (spec !== null) {
        const target = posix.normalize(posix.join(fileDir, spec))
        if (isE2eTargetPath(target)) hits.add(`url:${target}`)
      }
    } else if (hasFsOrWalk && ts.isArrayLiteralExpression(node) && !isInsideNonPathCall(node)) {
      const values = evalStringArray(node)
      if (values) {
        for (const value of values) {
          const norm = value.replaceAll('\\', '/').replace(/^\.\//, '')
          if (isE2eTargetPath(norm)) hits.add(`array-literal:${norm}`)
        }
      }
    }
    ts.forEachChild(node, pass2)
  }
  pass2(source)
  return {
    hits: [...hits].sort((a, b) => a.localeCompare(b)),
    helpers: [...helpers].sort((a, b) => a.localeCompare(b)),
  }
}

export function collectTransitiveBackendE2eRefs(
  entryRelPath: string,
  readSource: (repoRelPath: string) => string | null,
  resolveLocalHelper: (fromRelPath: string, specifier: string) => string | null,
  analysisCache?: Map<string, { hits: string[]; helpers: string[] }>,
): string[] {
  const visited = new Set<string>()
  const queue = [entryRelPath]
  const findings = new Set<string>()
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    let result = analysisCache?.get(current)
    if (!result) {
      const text = readSource(current)
      if (text === null) continue
      result = analyzeBackendE2eContractSource(current, text, resolveLocalHelper)
      analysisCache?.set(current, result)
    }
    for (const hit of result.hits) findings.add(`${current} -> ${hit}`)
    for (const next of result.helpers) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return [...findings].sort((a, b) => a.localeCompare(b))
}

describe('RFC-634 SQLite in-memory batch pool, Vitest 4-project isolation, snapshot zero-prod-read & E2E contract invariants', () => {
  test('every file in SQLITE_INMEMORY_BATCH_POOL_FILES exists, belongs to core, is pairwise disjoint from other batch pools, and is transitively pure', () => {
    expect(SQLITE_INMEMORY_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(250)
    const inMemSet = new Set<string>(SQLITE_INMEMORY_BATCH_POOL_FILES)
    expect(inMemSet.size).toBe(SQLITE_INMEMORY_BATCH_POOL_FILES.length)

    const sharedSet = new Set<string>(SHARED_BATCH_POOL_FILES)
    const migrationSet = new Set<string>(SQLITE_MIGRATION_BATCH_POOL_FILES)
    const coreSet = new Set(filterBackendTestsByTier(BACKEND_TEST_FILES, 'core'))
    const resolveImport = makeBackendImportResolver(REPO_ROOT)

    const overlaps: string[] = []
    const nonExistent: string[] = []
    const nonCore: string[] = []
    const violations: string[] = []

    for (const file of SQLITE_INMEMORY_BATCH_POOL_FILES) {
      if (sharedSet.has(file) || migrationSet.has(file)) overlaps.push(file)
      if (!existsSync(resolve(REPO_ROOT, file))) {
        nonExistent.push(file)
        continue
      }
      if (!coreSet.has(file)) nonCore.push(file)
      const hits = collectTransitiveSqliteInMemoryBatchPurity(
        file,
        readCachedRepoFile,
        resolveImport,
        SHARED_POOL_CACHES.inMemoryCache,
        SHARED_POOL_CACHES.factsCache,
      )
      if (hits.length > 0) violations.push(`${file}: ${hits.slice(0, 3).join('; ')}`)
    }

    expect(overlaps).toEqual([])
    expect(nonExistent).toEqual([])
    expect(nonCore).toEqual([])
    expect(violations).toEqual([])
    expect(new Set(SQLITE_INMEMORY_CORPUS_CLUSTER_FILES).size).toBe(
      SQLITE_INMEMORY_CORPUS_CLUSTER_FILES.length,
    )
    expect(SQLITE_INMEMORY_CORPUS_CLUSTER_FILES.filter((file) => !inMemSet.has(file))).toEqual([])
    expect(new Set(SQLITE_APP_CORPUS_CLUSTER_FILES).size).toBe(
      SQLITE_APP_CORPUS_CLUSTER_FILES.length,
    )
    const sqliteAppSet = new Set<string>(SQLITE_APP_BATCH_POOL_FILES)
    expect(SQLITE_APP_CORPUS_CLUSTER_FILES.filter((file) => !sqliteAppSet.has(file))).toEqual([])
  }, 60_000)

  test('frontend Vitest 4-project partition is pairwise disjoint, complete over all frontend tests, and enforces source-guards & dom-shared purity', () => {
    const vitestPath = resolve(REPO_ROOT, 'packages/frontend/vitest.config.ts')
    const vitestSource = ts.createSourceFile(
      'packages/frontend/vitest.config.ts',
      readFileSync(vitestPath, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    )
    const sourceGuards = extractVitestStringArrayConst(vitestSource, 'sourceGuardFiles')
    const nodeIsolated = extractVitestStringArrayConst(vitestSource, 'nodeIsolatedFiles')
    const domIsolated = extractVitestStringArrayConst(vitestSource, 'domIsolatedFiles')

    expect(sourceGuards.length).toBeGreaterThanOrEqual(300)
    expect(nodeIsolated).toEqual(['tests/e2e-harness.test.ts'])
    expect(domIsolated.length).toBeGreaterThanOrEqual(18)

    // RFC-635 Track E3 / RFC-704 T2c: dom-shared relies on setup.ts unstubbing globals & envs
    // and running the lazy module-reset registry (populated by useWebSocket, usePresence, and
    // stores/auth when loaded, without eagerly importing hook modules before hoisted vi.mock).
    const frontendSetup = readFileSync(
      resolve(REPO_ROOT, 'packages/frontend/tests/setup.ts'),
      'utf8',
    )
    expect(frontendSetup).toContain('vi.unstubAllGlobals()')
    expect(frontendSetup).toContain('vi.unstubAllEnvs()')
    expect(frontendSetup).toContain("Symbol.for('agent-workflow.vitest.moduleResets')")
    expect(frontendSetup).toContain('runTestModuleResets()')
    expect(frontendSetup).not.toContain('../src/hooks/usePresence')
    expect(frontendSetup).not.toContain('../src/hooks/useWebSocket')
    expect(
      readFileSync(resolve(REPO_ROOT, 'packages/frontend/src/hooks/useWebSocket.ts'), 'utf8'),
    ).toContain('add(resetWebSocketPoolForTest)')
    expect(
      readFileSync(resolve(REPO_ROOT, 'packages/frontend/src/hooks/usePresence.ts'), 'utf8'),
    ).toContain('add(resetPresence)')
    expect(
      readFileSync(resolve(REPO_ROOT, 'packages/frontend/src/stores/auth.ts'), 'utf8'),
    ).toContain('add(() => setGatewayReloadForTest(() => window.location.reload()))')

    const sgSet = new Set(sourceGuards)
    const niSet = new Set(nodeIsolated)
    const diSet = new Set(domIsolated)
    expect(sgSet.size).toBe(sourceGuards.length)
    expect(niSet.size).toBe(nodeIsolated.length)
    expect(diSet.size).toBe(domIsolated.length)

    const allFrontendRel = FRONTEND_TEST_FILES.map((file) =>
      file.replace(/^packages\/frontend\//, ''),
    )
    const allFrontendSet = new Set(allFrontendRel)

    const missingOrInvalid = [...sourceGuards, ...nodeIsolated, ...domIsolated].filter(
      (file) => !allFrontendSet.has(file),
    )
    expect(missingOrInvalid).toEqual([])

    const pairwiseOverlaps = [
      ...sourceGuards.filter((f) => niSet.has(f) || diSet.has(f)),
      ...nodeIsolated.filter((f) => diSet.has(f)),
    ]
    expect(pairwiseOverlaps).toEqual([])

    const domShared = allFrontendRel.filter((f) => !sgSet.has(f) && !niSet.has(f) && !diSet.has(f))
    expect(domShared.length).toBeGreaterThanOrEqual(400)
    expect(sourceGuards.length + nodeIsolated.length + domIsolated.length + domShared.length).toBe(
      allFrontendRel.length,
    )

    const sgViolations: string[] = []
    for (const file of sourceGuards) {
      const rel = `packages/frontend/${file}`
      const hits = analyzeFrontendSourceGuardPurity(rel, readCachedRepoFile(rel) ?? '')
      if (hits.length > 0) sgViolations.push(`${file}: ${hits.join(', ')}`)
    }
    expect(sgViolations).toEqual([])

    const dsViolations: string[] = []
    for (const file of domShared) {
      const rel = `packages/frontend/${file}`
      const hits = analyzeFrontendDomSharedPurity(rel, readCachedRepoFile(rel) ?? '')
      if (hits.length > 0) dsViolations.push(`${file}: ${hits.join(', ')}`)
    }
    expect(dsViolations).toEqual([])
  }, 60_000)

  test('zero production source files reference *-snapshots/ or e2e/ and every non-visual test referencing *-snapshots/ is covered by fast-path contract suites', () => {
    const prodSources = [
      ...walkTsFiles('packages/backend/src'),
      ...walkTsFiles('packages/frontend/src'),
      ...walkTsFiles('packages/shared/src'),
    ].filter((rel) => !/\.(?:test|spec)\.[cm]?tsx?$/.test(rel))
    expect(prodSources.length).toBeGreaterThanOrEqual(500)

    const prodSnapshotHits: string[] = []
    const prodE2eHits: string[] = []
    for (const rel of prodSources) {
      const text = readCachedRepoFile(rel) ?? ''
      prodSnapshotHits.push(...findSnapshotDirReferences(rel, text))
      if (
        text.includes('e2e') ||
        text.includes('playwright') ||
        text.includes('${') ||
        text.includes('\\u') ||
        text.includes('\\x')
      ) {
        const e2eRes = analyzeBackendE2eContractSource(rel, text, () => null)
        for (const hit of e2eRes.hits) prodE2eHits.push(`${rel} -> ${hit}`)
      }
    }
    expect(prodSnapshotHits).toEqual([])
    expect(
      prodE2eHits,
      'Production sources under packages/{backend,frontend,shared}/src must never reference e2e/ or playwright*.config.ts',
    ).toEqual([])

    const backendFastPathSet = new Set(BACKEND_FRONTEND_FAST_PATH_TESTS)
    const uncoveredBackendTests = BACKEND_TEST_FILES.filter(
      (file) =>
        findSnapshotDirReferences(file, readCachedRepoFile(file) ?? '').length > 0 &&
        !backendFastPathSet.has(file),
    )
    expect(uncoveredBackendTests).toEqual([])

    const frontendFastPathSet = new Set(
      FRONTEND_CROSS_PACKAGE_TESTS.map((file) => `packages/frontend/${file}`),
    )
    const uncoveredFrontendTests = FRONTEND_TEST_FILES.filter(
      (file) =>
        findSnapshotDirReferences(file, readCachedRepoFile(file) ?? '').length > 0 &&
        !frontendFastPathSet.has(file),
    )
    expect(uncoveredFrontendTests).toEqual([])
  }, 30_000)

  test('BACKEND_E2E_CONTRACT_TESTS matches exact transitive AST detection and BACKEND_FRONTEND_FAST_PATH_TESTS equals the deduplicated sorted union', () => {
    const resolveLocalHelper = makeBackendHelperResolver(REPO_ROOT)
    const analysisCache = new Map<string, { hits: string[]; helpers: string[] }>()

    const detected: string[] = []
    for (const file of BACKEND_TEST_FILES) {
      const hits = collectTransitiveBackendE2eRefs(
        file,
        readCachedRepoFile,
        resolveLocalHelper,
        analysisCache,
      )
      if (hits.length > 0) detected.push(file)
    }
    detected.sort((a, b) => a.localeCompare(b))
    const expectedE2e = [...BACKEND_E2E_CONTRACT_TESTS].sort((a, b) => a.localeCompare(b))
    expect(
      detected,
      'Any backend test inspecting e2e/ or playwright*.config.ts must be registered in BACKEND_E2E_CONTRACT_TESTS',
    ).toEqual(expectedE2e)
    expect(new Set(BACKEND_E2E_CONTRACT_TESTS).size).toBe(BACKEND_E2E_CONTRACT_TESTS.length)

    const expectedUnion = [
      ...new Set([
        ...BACKEND_FRONTEND_CONTRACT_TESTS,
        ...BACKEND_DOC_CONTRACT_TESTS,
        ...BACKEND_E2E_CONTRACT_TESTS,
        ...BACKEND_VISUAL_CONTRACT_TESTS,
        ...BACKEND_TIMINGS_CONTRACT_TESTS,
      ]),
    ].sort((a, b) => a.localeCompare(b))
    expect([...BACKEND_FRONTEND_FAST_PATH_TESTS]).toEqual(expectedUnion)
  }, 60_000)

  test('RFC-634 negative & positive fixtures: SQLite in-memory purity, Vitest 4-project purity, snapshot refs, and E2E contract detector', () => {
    const mockResolve = (_from: string, spec: string): string | null =>
      spec === '@/bootstrap/persistenceSchema'
        ? 'packages/backend/src/bootstrap/persistenceSchema.ts'
        : spec === './helpers/eachProvider'
          ? 'packages/backend/tests/helpers/eachProvider.ts'
          : null

    // SQLite in-memory negative fixtures.
    const badInMemCases: readonly [string, string, string][] = [
      [
        'explicit describeEachProvider providers override',
        `import { describeEachProvider } from './helpers/eachProvider'\ndescribeEachProvider('x', () => {}, { providers: ['postgresql'] })`,
        'provider-override:describeEachProvider',
      ],
      [
        'string-literal describeEachProvider providers override',
        `import { describeEachProvider } from './helpers/eachProvider'\ndescribeEachProvider('x', () => {}, { 'providers': ['postgresql'] })`,
        'provider-override:describeEachProvider',
      ],
      [
        'computed-key describeEachProvider options override',
        `import { describeEachProvider } from './helpers/eachProvider'\ndescribeEachProvider('x', () => {}, { ['providers']: ['postgresql'] })`,
        'provider-override:describeEachProvider-computed-key',
      ],
      [
        'spread describeEachProvider options override',
        `import { describeEachProvider } from './helpers/eachProvider'\nconst opts = { providers: ['postgresql'] }\ndescribeEachProvider('x', () => {}, { ...opts })`,
        'provider-override:describeEachProvider-spread-options',
      ],
      [
        'persistenceSchema mutator re-export',
        `export { substitutePersistenceSchemaHistory } from '@/bootstrap/persistenceSchema'`,
        'mutable-singleton:persistenceSchema-mutator',
      ],
      [
        'test-side FS write',
        `import { writeFileSync } from 'node:fs'\nwriteFileSync('/tmp/a', 'b')`,
        'fs-write-import:writeFileSync',
      ],
      [
        'process.env mutation',
        `export function f() { process.env.AW_TEST_PROVIDERS = 'postgresql' }`,
        'process-env-write',
      ],
      ['Bun.spawn subprocess', `export const x = () => Bun.spawn(['echo'])`, 'bun-io:Bun.spawn'],
      [
        'spyOn test global',
        `import { spyOn } from 'bun:test'\nspyOn(console, 'warn')`,
        'test-global:spyOn',
      ],
      [
        'persistenceSchema mutator',
        `import { substitutePersistenceSchemaHistory } from '@/bootstrap/persistenceSchema'\nvoid substitutePersistenceSchemaHistory`,
        'mutable-singleton:persistenceSchema-mutator',
      ],
    ]
    for (const [label, code, expectedFragment] of badInMemCases) {
      const res = analyzeSqliteInMemoryBatchPurity(
        'packages/backend/tests/forged-inmem.test.ts',
        code,
        mockResolve,
      )
      expect(
        res.violations.some((v) => v.includes(expectedFragment)),
        `${label}: got ${JSON.stringify(res.violations)}`,
      ).toBe(true)
    }
    // Positive control: standard describeEachProvider without providers override passes cleanly.
    expect(
      analyzeSqliteInMemoryBatchPurity(
        'packages/backend/tests/clean-inmem.test.ts',
        `import { describeEachProvider } from './helpers/eachProvider'\ndescribeEachProvider('clean', () => {})`,
        mockResolve,
      ).violations,
    ).toEqual([])

    // RFC-691 T1c / RFC-704 T2b: exact literal `{ providers: ['sqlite'] }` or
    // `{ providers: ['sqlite'], resetBetweenTests: false }` is allowed, while any other extra key
    // or postgresql providers remain rejected.
    expect(
      analyzeSqliteInMemoryBatchPurity(
        'packages/backend/tests/clean-sqlite-only.test.ts',
        `import { describeEachProvider } from './helpers/eachProvider'\ndescribeEachProvider('clean', () => {}, { providers: ['sqlite'] })`,
        mockResolve,
      ).violations,
    ).toEqual([])
    expect(
      analyzeSqliteInMemoryBatchPurity(
        'packages/backend/tests/clean-sqlite-no-reset.test.ts',
        `import { describeEachProvider } from './helpers/eachProvider'\ndescribeEachProvider('clean', () => {}, { providers: ['sqlite'], resetBetweenTests: false })`,
        mockResolve,
      ).violations,
    ).toEqual([])
    expect(
      analyzeSqliteInMemoryBatchPurity(
        'packages/backend/tests/bad-extra-key-sqlite.test.ts',
        `import { describeEachProvider } from './helpers/eachProvider'\ndescribeEachProvider('bad', () => {}, { providers: ['sqlite'], sqliteMigrationsFolder: '/tmp' })`,
        mockResolve,
      ).violations,
    ).toContain('provider-override:describeEachProvider')
    expect(
      analyzeSqliteAppBatchPurity(
        'packages/backend/tests/clean-app-sqlite-only.test.ts',
        `import { describeEachProvider } from './helpers/eachProvider'\ndescribeEachProvider('clean', () => {}, { providers: ['sqlite'] })`,
        mockResolve,
      ).violations,
    ).toEqual([])
    expect(
      analyzeSqliteAppBatchPurity(
        'packages/backend/tests/bad-app-extra-key-sqlite.test.ts',
        `import { describeEachProvider } from './helpers/eachProvider'\ndescribeEachProvider('bad', () => {}, { providers: ['sqlite'], sqliteMigrationsFolder: '/tmp' })`,
        mockResolve,
      ).violations,
    ).toContain('provider-override')

    // RFC-691 T1b-3 / H3: pure read-only `allRouteMeta` is allowed in app pool,
    // while `registerRoute` and `restoreRouteMetaRegistryForTests` (which can empty it) remain strictly banned.
    expect(
      analyzeSqliteAppBatchPurity(
        'packages/backend/tests/clean-route-meta.test.ts',
        `import { allRouteMeta } from '@/platform/http/routeRegistry'\nexport const n = () => allRouteMeta().length`,
        mockResolve,
      ).violations,
    ).toEqual([])
    expect(
      analyzeSqliteAppBatchPurity(
        'packages/backend/tests/bad-route-reset.test.ts',
        `import { restoreRouteMetaRegistryForTests } from '@/platform/http/routeRegistry'\nexport const f = () => restoreRouteMetaRegistryForTests({ entries: [] })`,
        mockResolve,
      ).violations.some((v) => v.includes('restoreRouteMetaRegistryForTests')),
    ).toBe(true)
    expect(
      analyzeSqliteAppBatchPurity(
        'packages/backend/tests/bad-route-register.test.ts',
        `import { registerRoute } from '@/platform/http/routeRegistry'\nexport const f = () => registerRoute({} as never)`,
        mockResolve,
      ).violations.some((v) => v.includes('registerRoute')),
    ).toBe(true)
    // RFC-743: a route with a shared contract is registered through the scoped helper as well.
    expect(
      analyzeSqliteAppBatchPurity(
        'packages/backend/tests/bad-endpoint-route-register.test.ts',
        `import { registerEndpointRoute } from '@/platform/http/endpointRoute'\nexport const f = () => registerEndpointRoute({} as never, {} as never)`,
        mockResolve,
      ).violations.filter((v) => v.includes('registerEndpointRoute')),
    ).toEqual(['banned-call:registerEndpointRoute', 'banned-sym:registerEndpointRoute'])

    // RFC-691 T1b-5 / H4: fail-closed static checks for `useScopedEnv` / `withScopedEnv`.
    expect(
      analyzeSqliteAppBatchPurity(
        'packages/backend/tests/clean-scoped-env.test.ts',
        `import { beforeEach, test } from 'bun:test'\nimport { useScopedEnv, withScopedEnv } from './helpers/scopedEnv'\nconst env = useScopedEnv()\nbeforeEach(() => { env.set('AGENT_WORKFLOW_HOME', '/tmp/a') })\ntest('ok', async () => { await withScopedEnv({ MOCK_OPENCODE_EXIT_CODE: '1' }, async () => {}) })`,
        mockResolve,
      ).violations,
    ).toEqual([])
    const badScopedEnvCases: readonly [string, string, string][] = [
      [
        'reserved AW_TEST_ prefix',
        `import { test } from 'bun:test'\nimport { useScopedEnv } from './helpers/scopedEnv'\nconst env = useScopedEnv()\ntest('bad', () => { env.set('AW_TEST_PROVIDERS', 'sqlite') })`,
        'scoped-env:reserved-key:AW_TEST_PROVIDERS',
      ],
      [
        'reserved PATH key',
        `import { test } from 'bun:test'\nimport { withScopedEnv } from './helpers/scopedEnv'\ntest('bad', () => { withScopedEnv({ PATH: '/tmp' }, () => {}) })`,
        'scoped-env:reserved-key:PATH',
      ],
      [
        'reserved AW_RELEASE_ prefix',
        `import { test } from 'bun:test'\nimport { withScopedEnv } from './helpers/scopedEnv'\ntest('bad', () => { withScopedEnv({ AW_RELEASE_MOCK_OPENCODE_BINARY: '/tmp/x' }, () => {}) })`,
        'scoped-env:reserved-key:AW_RELEASE_MOCK_OPENCODE_BINARY',
      ],
      [
        'non-literal variable key',
        `import { test } from 'bun:test'\nimport { useScopedEnv } from './helpers/scopedEnv'\nconst env = useScopedEnv()\ntest('bad', () => { const k = 'FOO'; env.set(k, '1') })`,
        'scoped-env:non-literal-key',
      ],
      [
        'spread in patch',
        `import { test } from 'bun:test'\nimport { withScopedEnv } from './helpers/scopedEnv'\ntest('bad', () => { const p = { FOO: '1' }; withScopedEnv({ ...p }, () => {}) })`,
        'scoped-env:patch-spread',
      ],
      [
        'beforeAll mutation disallowed',
        `import { beforeAll } from 'bun:test'\nimport { useScopedEnv } from './helpers/scopedEnv'\nconst env = useScopedEnv()\nbeforeAll(() => { env.set('AGENT_WORKFLOW_HOME', '/tmp/a') })`,
        'scoped-env:disallowed-scope',
      ],
      [
        'module top-level mutation disallowed',
        `import { useScopedEnv } from './helpers/scopedEnv'\nconst env = useScopedEnv()\nenv.set('AGENT_WORKFLOW_HOME', '/tmp/a')`,
        'scoped-env:disallowed-scope',
      ],
      [
        'test.concurrent disallowed with scopedEnv',
        `import { test } from 'bun:test'\nimport { useScopedEnv } from './helpers/scopedEnv'\nconst env = useScopedEnv()\ntest.concurrent('bad', () => { env.set('FOO', '1') })`,
        'scoped-env:concurrent-disallowed',
      ],
    ]
    for (const [label, code, expectedFragment] of badScopedEnvCases) {
      const res = analyzeSqliteAppBatchPurity(
        'packages/backend/tests/bad-scoped-env.test.ts',
        code,
        mockResolve,
      )
      expect(
        res.violations.some((v) => v.includes(expectedFragment)),
        `${label}: got ${JSON.stringify(res.violations)}`,
      ).toBe(true)
    }

    // RFC-696 T2c: fail-closed static checks for `scopedSpy` and `scopedRouteRegistry`,
    // plus `sqliteGitHttp` and `migrationPgV2V3` dedicated pools.
    expect(
      analyzeSqliteAppBatchPurity(
        'packages/backend/tests/clean-scoped-spy.test.ts',
        `import { test } from 'bun:test'\nimport { useScopedSpy, withScopedSpy } from './helpers/scopedSpy'\nconst spies = useScopedSpy()\ntest('ok', async () => { spies.spy(console, 'log'); await withScopedSpy((s) => { s.spy(console, 'warn') }) })`,
        mockResolve,
      ).violations,
    ).toEqual([])
    expect(
      analyzeSqliteAppBatchPurity(
        'packages/backend/tests/bad-scoped-spy-beforeall.test.ts',
        `import { beforeAll } from 'bun:test'\nimport { useScopedSpy } from './helpers/scopedSpy'\nconst spies = useScopedSpy()\nbeforeAll(() => { spies.spy(console, 'log') })`,
        mockResolve,
      ).violations,
    ).toContain('scoped-spy:disallowed-scope')
    expect(
      analyzeSqliteAppBatchPurity(
        'packages/backend/tests/clean-scoped-routes.test.ts',
        `import { beforeEach, test } from 'bun:test'\nimport { useScopedRouteRegistry, withScopedRouteRegistry } from './helpers/scopedRouteRegistry'\nbeforeEach(() => { useScopedRouteRegistry({ reset: true }) })\ntest('ok', async () => { const reg = useScopedRouteRegistry({ reset: true }); reg.registerRoute({} as never); await withScopedRouteRegistry((r) => { r.reset() }) })`,
        mockResolve,
      ).violations,
    ).toEqual([])
    expect(
      analyzeSqliteAppBatchPurity(
        'packages/backend/tests/clean-scoped-endpoint-routes.test.ts',
        `import { test } from 'bun:test'\nimport { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'\ntest('ok', () => { const reg = useScopedRouteRegistry({ reset: true }); reg.registerEndpointRoute({} as never, {} as never)({} as never, {} as never); useScopedRouteRegistry().registerEndpointRoute({} as never, {} as never) })`,
        mockResolve,
      ).violations,
    ).toEqual([])
    expect(
      analyzeSqliteAppBatchPurity(
        'packages/backend/tests/bad-scoped-routes-top.test.ts',
        `import { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'\nuseScopedRouteRegistry({ reset: true })`,
        mockResolve,
      ).violations,
    ).toContain('scoped-route-registry:disallowed-scope')
    expect(
      analyzeSqliteGitHttpBatchPurity(
        'packages/backend/tests/clean-git-http.test.ts',
        `import { execFileSync } from 'node:child_process'\nexport const ok = () => execFileSync('git', ['status'])`,
        mockResolve,
      ).violations,
    ).toEqual([])
    expect(
      analyzeSqliteGitHttpBatchPurity(
        'packages/backend/tests/bad-git-http-cmd.test.ts',
        `import { execFileSync } from 'node:child_process'\nexport const bad = () => execFileSync('sh', ['-c', 'echo hi'])`,
        mockResolve,
      ).violations,
    ).toContain('banned-child-process-cmd:execFileSync')
    expect(
      analyzeMigrationPgV2V3BatchPurity(
        'packages/backend/tests/clean-mig-v2.test.ts',
        `import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'\nensureMinDefaultTimeout(30_000)\ndescribeV2Providers('ok', () => {})`,
        mockResolve,
      ),
    ).toEqual({ violations: [], valueImports: [], usesV2V3Harness: true })
    expect(
      analyzeMigrationPgV2V3BatchPurity(
        'packages/backend/tests/bad-mig-sdt.test.ts',
        `import { setDefaultTimeout } from 'bun:test'\nsetDefaultTimeout(30_000)\ndescribeV2Providers('bad', () => {})`,
        mockResolve,
      ).violations,
    ).toContain('test-global:setDefaultTimeout')

    // Frontend source-guards purity: rejects react/RTL/runtime i18n/vi.mock/process.env write; allows static locale dictionaries.
    expect(
      analyzeFrontendSourceGuardPurity(
        'packages/frontend/tests/bad-sg.test.ts',
        `import React from 'react'\nimport '@/i18n'\nvi.mock('x', () => ({}))\nprocess.env.FOO = '1'\nvoid React`,
      ),
    ).toEqual(['banned-import:@/i18n', 'banned-import:react', 'process.env-write', 'vi.mock'])
    expect(
      analyzeFrontendSourceGuardPurity(
        'packages/frontend/tests/clean-sg.test.ts',
        `import enUS from '@/i18n/en-US'\nimport zhCN from '@/i18n/zh-CN'\nvoid enUS\nvoid zhCN`,
      ),
    ).toEqual([])

    // Frontend dom-shared purity: catches vi.mock, globalThis/window/prototype/URL/overflow writes, Object.assign/Reflect/process.env, beforeAll, and canvasClipboard singleton imports;
    // allows vi.stubGlobal/vi.stubEnv, useWebSocket, usePresence, and setGatewayReloadForTest because setup.ts resets them in afterEach and restoreWorkerBaseline.
    expect(
      analyzeFrontendDomSharedPurity(
        'packages/frontend/tests/bad-ds.test.tsx',
        `import { useWebSocket } from '@/hooks/useWebSocket'\nexport { usePresence } from '@/hooks/usePresence'\nvoid import('@/lib/canvasClipboard')\nvi.mock('@/foo', () => ({}))\nglobalThis.WebSocket = class {} as never\nObject.assign(globalThis, { x: 1 })\nReflect.set(window, 'y', 2)\nprocess.env.NODE_ENV = 'test'\nHTMLElement.prototype.scrollIntoView = () => {}\nURL.createObjectURL = () => 'blob:x'\ndocument.body.style.overflow = 'hidden'\nbeforeAll(() => {})\nsetGatewayReloadForTest(() => {})\nvoid useWebSocket`,
      ),
    ).toEqual([
      'banned-call:beforeAll',
      'dom-global-write:document.body.style.overflow',
      'global-write:globalThis',
      'Object.assign:globalThis',
      'process.env-write',
      'prototype-write:HTMLElement.prototype',
      'Reflect.set:window',
      'singleton-import:@/lib/canvasClipboard',
      'url-write:URL.createObjectURL',
      'vi.mock',
    ])
    expect(
      analyzeFrontendDomSharedPurity(
        'packages/frontend/tests/clean-ds.test.tsx',
        `import { render } from '@testing-library/react'\nexport function run() { vi.stubGlobal('fetch', () => {}); vi.stubEnv('FOO', '1'); render(null) }`,
      ),
    ).toEqual([])

    // Snapshot detector catches both trailing-slash and directory-only literals, and stays clean on normal code.
    expect(
      findSnapshotDirReferences(
        'packages/frontend/src/bad.ts',
        `export const a = 'e2e/visual-regression.spec.ts-snapshots/home-linux.png'\nexport const b = 'e2e/visual-regression.spec.ts-snapshots'`,
      ),
    ).toEqual([
      'packages/frontend/src/bad.ts: e2e/visual-regression.spec.ts-snapshots',
      'packages/frontend/src/bad.ts: e2e/visual-regression.spec.ts-snapshots/home-linux.png',
    ])
    expect(
      findSnapshotDirReferences('packages/frontend/src/clean.ts', `export const p = 'home.png'`),
    ).toEqual([])

    // Production e2e detector catches forged production imports into e2e/.
    expect(
      analyzeBackendE2eContractSource(
        'packages/backend/src/forged-e2e-prod.ts',
        `import { liveSqlitePath } from '../../../e2e/storage'\nvoid liveSqlitePath`,
        () => null,
      ).hits,
    ).toEqual(['import:e2e/storage'])

    // Backend E2E contract detector catches direct imports, fs path reads, and playwright config reads while staying clean on classifier calls.
    expect(
      analyzeBackendE2eContractSource(
        'packages/backend/tests/forged-e2e.test.ts',
        `import { liveSqlitePath } from '../../../e2e/storage'\nimport { readFileSync } from 'node:fs'\nimport { resolve } from 'node:path'\nconst ROOT = resolve(import.meta.dir, '../../..')\nreadFileSync(resolve(ROOT, 'playwright.config.ts'), 'utf8')\nvoid liveSqlitePath`,
        () => null,
      ).hits,
    ).toEqual(['fs:playwright.config.ts', 'import:e2e/storage', 'path:playwright.config.ts'])
    expect(
      analyzeBackendE2eContractSource(
        'packages/backend/tests/clean-e2e.test.ts',
        `import { readFileSync } from 'node:fs'\nvoid readFileSync('/tmp/a', 'utf8')\nexpect(isE2eOnlyPath('e2e/workflow-editor.spec.ts')).toBe(true)\nexpect(isVisualSnapshotOnlyPath('e2e/visual-regression.spec.ts-snapshots/a.png')).toBe(true)`,
        () => null,
      ).hits,
    ).toEqual([])
  })
})

// RFC-635 SQLite app batch purity & zero-PG analyzer extracted to ../helpers/backendBatchPurityAnalyzer.ts (RFC-690 P0-7c).

function isBackendTestsDirPath(raw: string): boolean {
  const norm = posix.normalize(raw.replaceAll('\\', '/')).replace(/^\/+/, '').replace(/^\.\//, '')
  return norm === 'packages/backend/tests' || norm === 'packages/backend/tests/architecture'
}

function detectBackendTestsDirWalker(relPath: string, text: string): string[] {
  if (
    !text.includes('backendTestUnits') &&
    !text.includes('repoTsFiles') &&
    !text.includes('readdir') &&
    !text.includes('readFile') &&
    !text.includes('existsSync') &&
    !text.includes('statSync') &&
    !text.includes('openSync') &&
    !/walk|glob/i.test(text) &&
    !text.includes('\\u') &&
    !text.includes('\\x')
  ) {
    return []
  }
  const source = parseCachedSourceFile(relPath, text)
  const fileDir = posix.dirname(relPath)
  const pathBindings = new Map<string, string>()
  const strBindings = new Map<string, string>()
  const arrBindings = new Map<string, string[]>()
  const hits = new Set<string>()
  let hasFsOrWalk = false

  const calleeName = (call: ts.CallExpression): string | null => {
    const expr = unwrapExpr(call.expression)
    if (ts.isIdentifier(expr)) return expr.text
    if (ts.isPropertyAccessExpression(expr)) return expr.name.text
    return null
  }
  const isImportMetaProp = (expr: ts.Expression, prop: string): boolean => {
    const node = unwrapExpr(expr)
    return (
      ts.isPropertyAccessExpression(node) &&
      ts.isMetaProperty(node.expression) &&
      node.name.text === prop
    )
  }
  const evalStr = (expr: ts.Expression): string | null => {
    const node = unwrapExpr(expr)
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isIdentifier(node)) return strBindings.get(node.text) ?? null
    if (ts.isTemplateExpression(node)) {
      let out = node.head.text
      for (const span of node.templateSpans) {
        const part = evalStr(span.expression)
        if (part === null) return null
        out += part + span.literal.text
      }
      return out
    }
    return null
  }
  const evalStrArr = (expr: ts.Expression): string[] | null => {
    const node = unwrapExpr(expr)
    if (ts.isIdentifier(node)) return arrBindings.get(node.text) ?? null
    if (ts.isArrayLiteralExpression(node)) {
      const vals: string[] = []
      for (const el of node.elements) {
        if (ts.isSpreadElement(el)) {
          const nested = evalStrArr(el.expression)
          if (nested) vals.push(...nested)
        } else {
          const s = evalStr(el)
          if (s !== null) vals.push(s)
        }
      }
      return vals
    }
    return null
  }
  const evalPath = (expr: ts.Expression): string | null => {
    const node = unwrapExpr(expr)
    if (ts.isIdentifier(node)) {
      if (node.text === '__dirname') return fileDir
      if (node.text === '__filename') return relPath
      return pathBindings.get(node.text) ?? null
    }
    if (isImportMetaProp(node, 'dirname') || isImportMetaProp(node, 'dir')) return fileDir
    if (isImportMetaProp(node, 'filename')) return relPath
    if (ts.isCallExpression(node)) {
      const name = calleeName(node)
      if (name === 'dirname' && node.arguments.length === 1) {
        const inner = evalPath(node.arguments[0]!)
        return inner === null ? null : posix.dirname(inner)
      }
      if ((name === 'resolve' || name === 'join') && node.arguments.length >= 1) {
        const first = evalPath(node.arguments[0]!)
        if (first !== null) {
          const segs: string[] = []
          for (const arg of node.arguments.slice(1)) {
            const s = evalStr(arg)
            if (s === null) return null
            segs.push(s)
          }
          return posix.normalize(posix.join(first, ...segs))
        }
      }
    }
    return null
  }

  const pass1 = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpr(node.initializer)
      const s = evalStr(init)
      if (s !== null) strBindings.set(node.name.text, s)
      const a = evalStrArr(init)
      if (a !== null) arrBindings.set(node.name.text, a)
      const p = evalPath(init)
      if (p !== null) pathBindings.set(node.name.text, p)
    } else if (ts.isCallExpression(node)) {
      const name = calleeName(node)
      if (
        name &&
        (BACKEND_FS_OR_WALK_CALLS.has(name) || /^walk/i.test(name) || /glob/i.test(name))
      ) {
        hasFsOrWalk = true
      }
    }
    ts.forEachChild(node, pass1)
  }
  pass1(source)

  const pass2 = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node)
      if (name === 'backendTestUnits') {
        hits.add('walk:packages/backend/tests')
      }
      if (
        name &&
        (name === 'readdirSync' ||
          name === 'readdir' ||
          name === 'repoTsFiles' ||
          /^walk/i.test(name)) &&
        node.arguments.length >= 1
      ) {
        const p = evalPath(node.arguments[0]!)
        if (p !== null && isBackendTestsDirPath(p)) hits.add(`walk:${p}`)
      }
      if (
        hasFsOrWalk &&
        (name === 'resolve' || name === 'join') &&
        node.arguments.length >= 2 &&
        !isInsideNonPathCall(node)
      ) {
        const p = evalPath(node)
        if (p !== null && isBackendTestsDirPath(p)) hits.add(`path:${p}`)
      }
    } else if (hasFsOrWalk && ts.isArrayLiteralExpression(node) && !isInsideNonPathCall(node)) {
      const vals = evalStrArr(node)
      if (vals) {
        for (const v of vals) {
          if (isBackendTestsDirPath(v)) hits.add(`array:${v}`)
        }
      }
    }
    ts.forEachChild(node, pass2)
  }
  pass2(source)
  return [...hits].sort((a, b) => a.localeCompare(b))
}

function isDesignPrototypeOrMetricsPath(raw: string): boolean {
  const norm = posix.normalize(raw.replaceAll('\\', '/')).replace(/^\/+/, '').replace(/^\.\//, '')
  return (
    /^design\/[^/]+\/prototype(?:\/|$)/.test(norm) || /^design\/[^/]+\/metrics\.json$/.test(norm)
  )
}

function findDesignPrototypeOrMetricsReads(relPath: string, text: string): string[] {
  if (
    !text.includes('prototype') &&
    !text.includes('metrics.json') &&
    !text.includes('\\u') &&
    !text.includes('\\x')
  ) {
    return []
  }
  const source = parseCachedSourceFile(relPath, text)
  const fileDir = posix.dirname(relPath)
  const hits = new Set<string>()
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text
      const resolved = spec.startsWith('.') ? posix.normalize(posix.join(fileDir, spec)) : spec
      if (isDesignPrototypeOrMetricsPath(resolved)) hits.add(`import:${resolved}`)
    } else if (ts.isCallExpression(node) && !isInsideNonPathCall(node)) {
      const expr = unwrapExpr(node.expression)
      const name = ts.isIdentifier(expr)
        ? expr.text
        : ts.isPropertyAccessExpression(expr)
          ? expr.name.text
          : null
      if (
        name &&
        (BACKEND_FS_OR_WALK_CALLS.has(name) ||
          name === 'resolve' ||
          name === 'join' ||
          name === 'require')
      ) {
        for (const arg of node.arguments) {
          const u = unwrapExpr(arg)
          if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) {
            if (isDesignPrototypeOrMetricsPath(u.text)) hits.add(`${name}:${u.text}`)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...hits].sort((a, b) => a.localeCompare(b))
}

describe('RFC-635 SQLite app batch pool, zero-PG locks, imported test & meta-guard inventories, and design prototype/metrics zero-read invariants', () => {
  test('SQLITE_APP_BATCH_POOL_FILES exists, belongs to core, is pairwise disjoint across all 4 batch pools, and is transitively pure', () => {
    expect(SQLITE_APP_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(200)
    const appSet = new Set<string>(SQLITE_APP_BATCH_POOL_FILES)
    expect(appSet.size).toBe(SQLITE_APP_BATCH_POOL_FILES.length)

    const sharedSet = new Set<string>(SHARED_BATCH_POOL_FILES)
    const migrationSet = new Set<string>(SQLITE_MIGRATION_BATCH_POOL_FILES)
    const inMemSet = new Set<string>(SQLITE_INMEMORY_BATCH_POOL_FILES)
    const coreSet = new Set(filterBackendTestsByTier(BACKEND_TEST_FILES, 'core'))
    const resolveImport = makeBackendImportResolver(REPO_ROOT)
    const analysisCache = SHARED_POOL_CACHES.appCache

    const overlaps: string[] = []
    const nonExistent: string[] = []
    const nonCore: string[] = []
    const violations: string[] = []

    for (const file of SQLITE_APP_BATCH_POOL_FILES) {
      if (sharedSet.has(file) || migrationSet.has(file) || inMemSet.has(file)) overlaps.push(file)
      if (!existsSync(resolve(REPO_ROOT, file))) {
        nonExistent.push(file)
        continue
      }
      if (!coreSet.has(file)) nonCore.push(file)
      const visited = new Set<string>()
      const queue: string[] = [file]
      const fileViolations: string[] = []
      while (queue.length > 0) {
        const cur = queue.pop()!
        if (visited.has(cur)) continue
        visited.add(cur)
        let res = analysisCache.get(cur)
        if (!res) {
          const text = readCachedRepoFile(cur)
          if (text === null) continue
          res = analyzeSqliteAppBatchPurity(cur, text, resolveImport, SHARED_POOL_CACHES.factsCache)
          analysisCache.set(cur, res)
        }
        for (const v of res.violations) fileViolations.push(`${cur} -> ${v}`)
        for (const next of res.valueImports) {
          if (!visited.has(next)) queue.push(next)
        }
      }
      if (fileViolations.length > 0) {
        violations.push(`${file}: ${fileViolations.slice(0, 3).join('; ')}`)
      }
    }

    expect(overlaps).toEqual([])
    expect(nonExistent).toEqual([])
    expect(nonCore).toEqual([])
    expect(violations).toEqual([])
    expect(new Set(SQLITE_APP_CORPUS_CLUSTER_FILES).size).toBe(
      SQLITE_APP_CORPUS_CLUSTER_FILES.length,
    )
    expect(SQLITE_APP_CORPUS_CLUSTER_FILES.filter((file) => !appSet.has(file))).toEqual([])
  }, 60_000)

  test('PURE_SQLITE_UNIT_BATCH_FILES and PURE_SQLITE_MIGRATION_TEST_FILES are AST-verified zero-PG subsets', () => {
    expect(PURE_SQLITE_UNIT_BATCH_FILES.length).toBeGreaterThanOrEqual(400)
    expect(PURE_SQLITE_MIGRATION_TEST_FILES.length).toBeGreaterThanOrEqual(50)
    expect(new Set(PURE_SQLITE_UNIT_BATCH_FILES).size).toBe(PURE_SQLITE_UNIT_BATCH_FILES.length)
    expect(new Set(PURE_SQLITE_MIGRATION_TEST_FILES).size).toBe(
      PURE_SQLITE_MIGRATION_TEST_FILES.length,
    )

    const inMemOrApp = new Set<string>([
      ...SQLITE_INMEMORY_BATCH_POOL_FILES,
      ...SQLITE_APP_BATCH_POOL_FILES,
    ])
    const migSet = new Set(filterBackendTestsByTier(BACKEND_TEST_FILES, 'migration'))
    const resolveImport = makeBackendImportResolver(REPO_ROOT)
    const pgMemo = SHARED_POOL_CACHES.pgMemo

    const invalidUnit: string[] = []
    for (const file of PURE_SQLITE_UNIT_BATCH_FILES) {
      if (!inMemOrApp.has(file) || !existsSync(resolve(REPO_ROOT, file))) invalidUnit.push(file)
      else if (
        usesPostgresqlTransitively(
          file,
          readCachedRepoFile,
          resolveImport,
          pgMemo,
          new Set(),
          SHARED_POOL_CACHES.factsCache,
        )
      ) {
        invalidUnit.push(`uses-pg:${file}`)
      }
    }
    const invalidMig: string[] = []
    for (const file of PURE_SQLITE_MIGRATION_TEST_FILES) {
      if (!migSet.has(file) || !existsSync(resolve(REPO_ROOT, file))) invalidMig.push(file)
      else if (
        usesPostgresqlTransitively(
          file,
          readCachedRepoFile,
          resolveImport,
          pgMemo,
          new Set(),
          SHARED_POOL_CACHES.factsCache,
        )
      ) {
        invalidMig.push(`uses-pg:${file}`)
      }
    }
    expect(invalidUnit).toEqual([])
    expect(invalidMig).toEqual([])
  }, 60_000)

  test('RFC-690 P0-7c / RFC-691 T1c / RFC-696 / RFC-700 / RFC-704 / RFC-705: backend-shared-pool.ts is strictly in sync with pure AST analyzer across all 15 pools', () => {
    const computed = computeBackendSharedPools(REPO_ROOT, SHARED_POOL_CACHES)
    expect(computed.sharedBatchPoolFiles).toEqual([...SHARED_BATCH_POOL_FILES])
    expect(computed.sharedCorpusClusterFiles).toEqual([...SHARED_CORPUS_CLUSTER_FILES])
    expect(computed.sqliteMigrationBatchPoolFiles).toEqual([...SQLITE_MIGRATION_BATCH_POOL_FILES])
    expect(computed.sqliteInMemoryBatchPoolFiles).toEqual([...SQLITE_INMEMORY_BATCH_POOL_FILES])
    expect(computed.sqliteInMemoryCorpusClusterFiles).toEqual([
      ...SQLITE_INMEMORY_CORPUS_CLUSTER_FILES,
    ])
    expect(computed.sqliteAppBatchPoolFiles).toEqual([...SQLITE_APP_BATCH_POOL_FILES])
    expect(computed.sqliteAppCorpusClusterFiles).toEqual([...SQLITE_APP_CORPUS_CLUSTER_FILES])
    expect(computed.pureSqliteUnitBatchFiles).toEqual([...PURE_SQLITE_UNIT_BATCH_FILES])
    expect(computed.pureSqliteMigrationTestFiles).toEqual([...PURE_SQLITE_MIGRATION_TEST_FILES])
    expect(computed.pureSqliteMigrationUnitBatchPoolFiles).toEqual([
      ...PURE_SQLITE_MIGRATION_UNIT_BATCH_POOL_FILES,
    ])
    expect(computed.sqliteGitHttpBatchPoolFiles).toEqual([...SQLITE_GIT_HTTP_BATCH_POOL_FILES])
    expect(computed.sqliteGitSubprocessBatchPoolFiles).toEqual([
      ...SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES,
    ])
    expect(computed.sqliteLoopbackHttpBatchPoolFiles).toEqual([
      ...SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES,
    ])
    expect(computed.migrationPgV2V3BatchPoolFiles).toEqual([...MIGRATION_PG_V2_V3_BATCH_POOL_FILES])
    expect(computed.migrationPgEachProviderBatchPoolFiles).toEqual([
      ...MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES,
    ])
  }, 60_000)

  test('IMPORTED_BACKEND_TEST_FILES and IMPORTED_FRONTEND_TEST_FILES match exact AST import graphs', () => {
    const resolveBackend = makeBackendImportResolver(REPO_ROOT)
    const allScanFiles = [
      ...walkTsFiles('packages/backend'),
      ...walkTsFiles('packages/frontend'),
      ...walkTsFiles('scripts'),
      ...E2E_SOURCE_FILES,
    ]
    const importedBackend = new Set<string>()
    const importedFrontend = new Set<string>()

    const resolveGeneral = (fromRel: string, spec: string): string | null => {
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const base = posix.normalize(posix.join(posix.dirname(fromRel), spec))
        const trimmed = base.endsWith('.js') ? base.slice(0, -3) : base
        for (const cand of [base, `${trimmed}.ts`, `${trimmed}.tsx`, `${base}/index.ts`]) {
          const abs = resolve(REPO_ROOT, cand)
          if (existsSync(abs) && statSync(abs).isFile()) return cand
        }
      }
      if (fromRel.startsWith('packages/backend/')) return resolveBackend(fromRel, spec)
      if (fromRel.startsWith('packages/frontend/') && spec.startsWith('@/')) {
        const base = `packages/frontend/src/${spec.slice(2)}`
        for (const cand of [base, `${base}.ts`, `${base}.tsx`]) {
          const abs = resolve(REPO_ROOT, cand)
          if (existsSync(abs) && statSync(abs).isFile()) return cand
        }
      }
      return null
    }

    for (const rel of allScanFiles) {
      const text = readCachedRepoFile(rel)
      if (!text || (!text.includes('.test') && !text.includes('.spec'))) continue
      const source = parseCachedSourceFile(rel, text)
      const checkSpec = (spec: string) => {
        const resolved = resolveGeneral(rel, spec)
        if (!resolved || resolved === rel) return
        if (isBackendTestOnlyPath(resolved)) importedBackend.add(resolved)
        if (isFrontendTestOnlyPath(resolved)) importedFrontend.add(resolved)
      }
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          checkSpec(node.moduleSpecifier.text)
        } else if (
          ts.isExportDeclaration(node) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          checkSpec(node.moduleSpecifier.text)
        } else if (ts.isCallExpression(node)) {
          const expr = unwrapExpr(node.expression)
          if (
            (expr.kind === ts.SyntaxKind.ImportKeyword ||
              (ts.isIdentifier(expr) && expr.text === 'require')) &&
            node.arguments.length >= 1
          ) {
            const arg = unwrapExpr(node.arguments[0]!)
            if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
              checkSpec(arg.text)
            }
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }

    expect([...importedBackend].sort((a, b) => a.localeCompare(b))).toEqual(
      [...IMPORTED_BACKEND_TEST_FILES].sort((a, b) => a.localeCompare(b)),
    )
    expect([...importedFrontend].sort((a, b) => a.localeCompare(b))).toEqual(
      [...IMPORTED_FRONTEND_TEST_FILES].sort((a, b) => a.localeCompare(b)),
    )
  }, 60_000)

  test('BACKEND_TEST_META_GUARD_FILES and FRONTEND_TEST_META_GUARD_FILES are complete, valid, and design prototype/metrics have zero code reads', () => {
    // RFC-735 took the finished-move guards away: 85 → 45. The floor only rules out a list that was emptied.
    expect(BACKEND_TEST_META_GUARD_FILES.length).toBeGreaterThanOrEqual(40)
    expect(new Set(BACKEND_TEST_META_GUARD_FILES).size).toBe(BACKEND_TEST_META_GUARD_FILES.length)
    expect(FRONTEND_TEST_META_GUARD_FILES.length).toBeGreaterThanOrEqual(2)
    expect(new Set(FRONTEND_TEST_META_GUARD_FILES).size).toBe(FRONTEND_TEST_META_GUARD_FILES.length)

    const metaSet = new Set<string>(BACKEND_TEST_META_GUARD_FILES)
    const pgOnlyHarnessPattern =
      /(?:^|[^\w/])(?:describeQ3PhaseBoundar(?:y|ies)|describeV[123]Providers|describeV3CrossProvider|describeRfc398Postgresql)\s*\(/
    for (const file of BACKEND_TEST_META_GUARD_FILES) {
      expect(existsSync(resolve(REPO_ROOT, file)), file).toBe(true)
      const text = readCachedRepoFile(file) ?? ''
      expect(
        pgOnlyHarnessPattern.test(text),
        `meta-guard must run cleanly without PostgreSQL: ${file}`,
      ).toBe(false)
    }
    for (const file of FRONTEND_TEST_META_GUARD_FILES) {
      expect(existsSync(resolve(REPO_ROOT, file)), file).toBe(true)
    }

    // Every backend test walking packages/backend/tests/ must be registered in BACKEND_TEST_META_GUARD_FILES.
    const unregisteredWalkers: string[] = []
    for (const file of BACKEND_TEST_FILES) {
      const text = readCachedRepoFile(file)
      if (!text) continue
      const hits = detectBackendTestsDirWalker(file, text)
      if (hits.length > 0 && !metaSet.has(file)) {
        unregisteredWalkers.push(`${file} (${hits.join(', ')})`)
      }
    }
    expect(unregisteredWalkers).toEqual([])

    // Zero production or test files read design/*/prototype/** or design/*/metrics.json.
    const repoCodeFiles = [
      ...walkTsFiles('packages/backend'),
      ...walkTsFiles('packages/frontend'),
      ...walkTsFiles('packages/shared'),
      ...E2E_SOURCE_FILES,
    ]
    const designReadHits: string[] = []
    for (const rel of repoCodeFiles) {
      const text = readCachedRepoFile(rel)
      if (!text) continue
      for (const hit of findDesignPrototypeOrMetricsReads(rel, text)) {
        designReadHits.push(`${rel} -> ${hit}`)
      }
    }
    expect(designReadHits).toEqual([])
  }, 60_000)
})
