// RFC-629 / RFC-631: AST-backed invariants locking the frontend cross-package contract test list,
// E2E isolation from backend `*.test.ts`/`*.spec.ts` files, OS-core E2E spec integrity,
// backend read-only shared batch pool purity, and backend frontend+doc contract completeness.
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'
import ts from 'typescript'
import { parse as parseYaml } from 'yaml'
import { filterBackendTestsByTier } from '../../../../scripts/ci/backend-shards'
import {
  PURE_SQLITE_MIGRATION_TEST_FILES,
  PURE_SQLITE_UNIT_BATCH_FILES,
  SHARED_BATCH_POOL_FILES,
  SHARED_CORPUS_CLUSTER_FILES,
  SQLITE_APP_BATCH_POOL_FILES,
  SQLITE_INMEMORY_BATCH_POOL_FILES,
  SQLITE_MIGRATION_BATCH_POOL_FILES,
} from '../../../../scripts/ci/backend-shared-pool'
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

// RFC-635 B5: file-level shared AST & text caches eliminate 3-4x duplicate TypeScript parses
// across the backend/frontend/E2E invariant suites while staying 100% safe for synthetic fixtures.
const SOURCE_FILE_CACHE = new Map<string, { text: string; source: ts.SourceFile }>()
const REPO_FILE_TEXT_CACHE = new Map<string, string | null>()

function parseCachedSourceFile(relPath: string, sourceText: string): ts.SourceFile {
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

function readCachedRepoFile(relPath: string): string | null {
  if (REPO_FILE_TEXT_CACHE.has(relPath)) return REPO_FILE_TEXT_CACHE.get(relPath)!
  const abs = resolve(REPO_ROOT, relPath)
  const text = existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs, 'utf8') : null
  REPO_FILE_TEXT_CACHE.set(relPath, text)
  return text
}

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
        `import { readFileSync } from 'node:fs'\nimport { resolve } from 'node:path'\nconst ROOT = resolve(import.meta.dirname, '../../../..')\nexport const readBackend = () => readFileSync(resolve(ROOT, 'packages/backend/src/server.ts'), 'utf8')\n`,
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
    expect(transitive.some((hit) => hit.includes('packages/backend/src/server.ts'))).toBe(true)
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

// ---------------------------------------------------------------------------
// RFC-631: Backend read-only shared batch pool transitive AST purity guard
// ---------------------------------------------------------------------------

const SINGLETON_EXCEPTIONS = JSON.parse(
  readFileSync(resolve(REPO_ROOT, 'architecture/module-singleton-exceptions.json'), 'utf8'),
) as {
  exceptions: { file: string; category: string }[]
  pending: { file: string }[]
}

const PURE_SINGLETON_CATEGORIES = new Set([
  'immutable-memo',
  'identity-keyed',
  'dynamic-scope-cache',
  'unique-counter',
  'runtime-initialisation',
  'process-output',
])

const LOGGER_MUTATOR_SYMBOLS = new Set([
  'configureLogger',
  'resetLoggerForTest',
  'setLoggerStdoutWriterForTest',
])

const PERSISTENCE_SCHEMA_MUTATOR_SYMBOLS = new Set(['substitutePersistenceSchemaHistory'])

const HISTORY_ARTIFACTS_WRITER_SYMBOLS = new Set([
  'writeHistoryArtifacts',
  'generateHistoryBaseline',
  'appendSchemaHistory',
  'runSchemaHistoryCommand',
  'generatePostgresqlCatalogArtifacts',
])

const HISTORY_CATALOG_DB_SYMBOLS = new Set([
  'compilePostgresqlHistoryCatalog',
  'readPostgresqlMajor',
])

const SHARED_BATCH_AUDITED_READONLY_LEAVES = new Set([
  'packages/backend/src/platform/logging/logger.ts',
  'packages/backend/src/bootstrap/persistenceHead.ts',
  'packages/backend/src/platform/persistence/schema/history/artifacts.ts',
  'packages/backend/src/platform/persistence/schema/history/catalog.ts',
  'packages/backend/src/platform/persistence/sqliteWriteRetry.ts',
  'packages/backend/src/platform/persistence/postgresqlSerializationRetry.ts',
])

/**
 * RFC-673 widened the module census (const-held state, exported mutators of any name, instances other files write). These
 * files only entered the ledger then; they already ran in the batch pools, and their state cannot carry from one test file to
 * the next: per-key locks and queues are released when each awaited operation settles, caches and leases are keyed by
 * per-test temporary paths or freshly minted ids. Every other ledgered file with a non-pure category or a pending entry is
 * a mutable singleton (fail-closed); `RFC-673 pool-safe files are ledgered` keeps this list from going stale.
 */
const POOL_SAFE_SINGLETON_FILES: ReadonlyMap<string, string> = new Map([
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

/** The registries the module census leaves out (RFC-294 design §3 rule 5); RFC-631 still isolates them. */
const REGISTRY_SINGLETON_FILES = [
  'packages/backend/src/platform/http/routeRegistry.ts',
  'packages/backend/src/platform/operations/catalog.ts',
]
/**
 * Mutable singletons named by hand: the registries, files RFC-631 isolates beyond their ledger category (the source manifest
 * memo) and test helpers. Entries the ledger also derives stay listed, so a category change cannot drop them silently.
 */
const MUTABLE_SINGLETON_HAND_FILES = [
  ...REGISTRY_SINGLETON_FILES,
  // RFC-671: `platform/websocket/broadcaster.ts` holds no module state any more (every topic is an application's).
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

const MUTABLE_SINGLETON_FILES = new Set<string>([
  ...[
    ...SINGLETON_EXCEPTIONS.exceptions
      .filter((entry) => !PURE_SINGLETON_CATEGORIES.has(entry.category))
      .map((entry) => entry.file),
    ...SINGLETON_EXCEPTIONS.pending.map((entry) => entry.file),
  ].filter((file) => !POOL_SAFE_SINGLETON_FILES.has(file)),
  ...MUTABLE_SINGLETON_HAND_FILES,
])

const BANNED_SHARED_BATCH_IMPORTS = new Set([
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

const FS_WRITE_NAMES = new Set([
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

const DB_HELPER_IDENTIFIERS = new Set([
  'createTestDb',
  'describeEachProvider',
  'openDb',
  'testDatabase',
  'eachProvider',
  'createSqliteTestDb',
  'createPostgresqlTestDb',
])

const BANNED_TEST_GLOBAL_IDENTIFIERS = new Set([
  'spyOn',
  'setDefaultTimeout',
  'setSystemTime',
  'useFakeTimers',
])

const BANNED_PROCESS_METHODS = new Set([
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

const MUTABLE_GLOBAL_ROOTS = new Set([
  'globalThis',
  'global',
  'Date',
  'Math',
  'console',
  'Bun',
  'fetch',
])

const MUTABLE_PROTOTYPE_ROOTS = new Set([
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

const ASSIGNMENT_OPS = new Set<ts.SyntaxKind>([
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

function unwrapExpr(expr: ts.Expression): ts.Expression {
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

function isProcessEnvExpr(expr: ts.Expression): boolean {
  const node = unwrapExpr(expr)
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'process' &&
    node.name.text === 'env'
  )
}

function isProcessStreamExpr(expr: ts.Expression): boolean {
  const node = unwrapExpr(expr)
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'process' &&
    (node.name.text === 'stdout' || node.name.text === 'stderr')
  )
}

function isMutableGlobalObjectExpr(expr: ts.Expression): boolean {
  const node = unwrapExpr(expr)
  if (ts.isIdentifier(node) && MUTABLE_GLOBAL_ROOTS.has(node.text)) return true
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    MUTABLE_PROTOTYPE_ROOTS.has(node.expression.text) &&
    node.name.text === 'prototype'
  )
}

function writeTargetViolation(target: ts.Expression): string | null {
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

function makeBackendImportResolver(repoRoot: string) {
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
        if (expr.text === 'backendUnits' || expr.text === 'packageSrcUnits') usesCorpus = true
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

// ---------------------------------------------------------------------------
// RFC-631: Backend frontend-contract symbol-aware AST completeness guard
// ---------------------------------------------------------------------------

const BACKEND_FRONTEND_MULTI_PURPOSE_SKIP = new Set([
  'packages/backend/tests/architecture/census.ts',
  'packages/backend/tests/architecture/architectureReport.ts',
  'packages/backend/tests/architecture/rfc294Gates.ts',
  'packages/backend/tests/architecture/guardManifest.ts',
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
        (name === 'readdirSync' || name === 'readdir' || /^walk/i.test(name) || /glob/i.test(name))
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
    // (update this list and re-run the RFC-631 / RFC-634 / RFC-635 pool-purity cases). 24 files, as before RFC-673.
    expect([...MUTABLE_SINGLETON_FILES].sort()).toEqual([
      'packages/backend/src/modules/collaboration/infrastructure/clarifyFollowupActivity.ts',
      'packages/backend/src/modules/identity-access/infrastructure/oidc/endpoints.ts',
      'packages/backend/src/modules/identity-access/infrastructure/oidc/flow.ts',
      'packages/backend/src/modules/intent/application/turnEngine.ts',
      'packages/backend/src/modules/resource-catalog/application/agents/agentLaunchReservation.ts',
      'packages/backend/src/modules/resource-catalog/infrastructure/local/filePluginInstallation.ts',
      'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/models.ts',
      'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/versionRegistry.ts',
      'packages/backend/src/modules/task-execution/infrastructure/taskDriverLifecycle.ts',
      'packages/backend/src/platform/configuration/fileConfiguration.ts',
      'packages/backend/src/platform/execution/local/process.ts',
      'packages/backend/src/platform/execution/local/win32Acl.ts',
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
      'packages/backend/tests/helpers/schemaFixture.ts',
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
    const analysisCache = new Map<string, SharedBatchFileAnalysis>()
    const readRepoFile = (relPath: string): string | null => {
      const abs = resolve(REPO_ROOT, relPath)
      return existsSync(abs) ? readFileSync(abs, 'utf8') : null
    }

    for (const file of SHARED_BATCH_POOL_FILES) {
      if (!existsSync(resolve(REPO_ROOT, file))) {
        nonExistent.push(file)
        continue
      }
      if (!coreSet.has(file)) nonCore.push(file)
      const result = collectTransitiveSharedBatchPurity(
        file,
        readRepoFile,
        resolveImport,
        analysisCache,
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
    const readRepoFile = (relPath: string): string | null => {
      const abs = resolve(REPO_ROOT, relPath)
      return existsSync(abs) ? readFileSync(abs, 'utf8') : null
    }

    const detected: string[] = []
    for (const file of BACKEND_TEST_FILES) {
      const hits = collectTransitiveBackendFrontendRefs(
        file,
        readRepoFile,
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
      /(?:^|[^\w/])(?:describeQ3PhaseBoundary|describeV[123]Providers|describeV3CrossProvider|describeRfc398Postgresql)\s*\(/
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
        `import { persistenceSchema, getPostgresqlPlan } from '@/bootstrap/persistenceSchema'\nvoid persistenceSchema\nvoid getPostgresqlPlan`,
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

// ---------------------------------------------------------------------------
// RFC-632: SQLite migration batch pool purity & isFrontendTestOnlyPath zero-ref AST guards
// ---------------------------------------------------------------------------

const SQLITE_MIGRATION_BATCH_FILENAME_RE =
  /^packages\/backend\/tests\/migration-\d{4}[^/]*\.test\.ts$/

const SQLITE_MIGRATION_AUDITED_SUPPORT_FILES = new Set([
  'packages/backend/tests/migration-freeze.ts',
  'packages/backend/src/db/client.ts',
  'packages/backend/src/platform/logging/logger.ts',
  'packages/backend/src/bootstrap/persistenceHead.ts',
  'packages/backend/src/platform/persistence/sqliteWriteRetry.ts',
  'packages/backend/src/platform/persistence/postgresqlSerializationRetry.ts',
])

const BANNED_SQLITE_MIGRATION_IMPORTS = new Set([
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

const BANNED_SQLITE_MIGRATION_PG_HELPERS = new Set([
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
  test('persistenceHead.ts contains zero FS-write imports/calls and zero mutator exports', () => {
    const relPath = 'packages/backend/src/bootstrap/persistenceHead.ts'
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
    const analysisCache = new Map<string, { violations: string[]; valueImports: string[] }>()
    const readRepoFile = (relPath: string): string | null => {
      const abs = resolve(REPO_ROOT, relPath)
      return existsSync(abs) ? readFileSync(abs, 'utf8') : null
    }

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
        readRepoFile,
        resolveImport,
        analysisCache,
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
  }, 60_000)

  test('zero non-test frontend src files, e2e/ files, or scripts/ reference any isFrontendTestOnlyPath() file', () => {
    const frontendSrcFiles = walkFiles(resolve(REPO_ROOT, 'packages/frontend/src'), (name) =>
      /\.[cm]?tsx?$/.test(name),
    ).filter((rel) => !isFrontendTestOnlyPath(rel))
    const scriptFiles = walkFiles(resolve(REPO_ROOT, 'scripts'), (name) =>
      /\.[cm]?tsx?$/.test(name),
    )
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
        : spec === '@/db/client'
          ? 'packages/backend/src/db/client.ts'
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

const SQLITE_INMEMORY_AUDITED_SUPPORT_FILES = new Set([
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

const BANNED_SQLITE_INMEMORY_IMPORTS = new Set([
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
    if (/(?:^|\/)(?:canvasClipboard|usePresence|useWebSocket)(?:\.tsx?)?$/.test(spec)) {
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
        if (expr.text === 'beforeAll' || expr.text === 'setGatewayReloadForTest') {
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
    const analysisCache = new Map<string, { violations: string[]; valueImports: string[] }>()
    const readRepoFile = (relPath: string): string | null => {
      const abs = resolve(REPO_ROOT, relPath)
      return existsSync(abs) ? readFileSync(abs, 'utf8') : null
    }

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
        readRepoFile,
        resolveImport,
        analysisCache,
      )
      if (hits.length > 0) violations.push(`${file}: ${hits.slice(0, 3).join('; ')}`)
    }

    expect(overlaps).toEqual([])
    expect(nonExistent).toEqual([])
    expect(nonCore).toEqual([])
    expect(violations).toEqual([])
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
    expect(domIsolated.length).toBeGreaterThanOrEqual(100)

    // RFC-635 Track E3: dom-shared relies on setup.ts unstubbing globals & envs after every test.
    const frontendSetup = readFileSync(
      resolve(REPO_ROOT, 'packages/frontend/tests/setup.ts'),
      'utf8',
    )
    expect(frontendSetup).toContain('vi.unstubAllGlobals()')
    expect(frontendSetup).toContain('vi.unstubAllEnvs()')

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
      const hits = analyzeFrontendSourceGuardPurity(
        `packages/frontend/${file}`,
        readFileSync(resolve(REPO_ROOT, 'packages/frontend', file), 'utf8'),
      )
      if (hits.length > 0) sgViolations.push(`${file}: ${hits.join(', ')}`)
    }
    expect(sgViolations).toEqual([])

    const dsViolations: string[] = []
    for (const file of domShared) {
      const hits = analyzeFrontendDomSharedPurity(
        `packages/frontend/${file}`,
        readFileSync(resolve(REPO_ROOT, 'packages/frontend', file), 'utf8'),
      )
      if (hits.length > 0) dsViolations.push(`${file}: ${hits.join(', ')}`)
    }
    expect(dsViolations).toEqual([])
  }, 60_000)

  test('zero production source files reference *-snapshots/ or e2e/ and every non-visual test referencing *-snapshots/ is covered by fast-path contract suites', () => {
    const prodSources = [
      ...walkFiles(resolve(REPO_ROOT, 'packages/backend/src'), (name) => /\.[cm]?tsx?$/.test(name)),
      ...walkFiles(resolve(REPO_ROOT, 'packages/frontend/src'), (name) =>
        /\.[cm]?tsx?$/.test(name),
      ),
      ...walkFiles(resolve(REPO_ROOT, 'packages/shared/src'), (name) => /\.[cm]?tsx?$/.test(name)),
    ].filter((rel) => !/\.(?:test|spec)\.[cm]?tsx?$/.test(rel))
    expect(prodSources.length).toBeGreaterThanOrEqual(500)

    const prodSnapshotHits: string[] = []
    const prodE2eHits: string[] = []
    for (const rel of prodSources) {
      const text = readFileSync(resolve(REPO_ROOT, rel), 'utf8')
      prodSnapshotHits.push(...findSnapshotDirReferences(rel, text))
      const e2eRes = analyzeBackendE2eContractSource(rel, text, () => null)
      for (const hit of e2eRes.hits) prodE2eHits.push(`${rel} -> ${hit}`)
    }
    expect(prodSnapshotHits).toEqual([])
    expect(
      prodE2eHits,
      'Production sources under packages/{backend,frontend,shared}/src must never reference e2e/ or playwright*.config.ts',
    ).toEqual([])

    const backendFastPathSet = new Set(BACKEND_FRONTEND_FAST_PATH_TESTS)
    const uncoveredBackendTests = BACKEND_TEST_FILES.filter(
      (file) =>
        findSnapshotDirReferences(file, readFileSync(resolve(REPO_ROOT, file), 'utf8')).length >
          0 && !backendFastPathSet.has(file),
    )
    expect(uncoveredBackendTests).toEqual([])

    const frontendFastPathSet = new Set(
      FRONTEND_CROSS_PACKAGE_TESTS.map((file) => `packages/frontend/${file}`),
    )
    const uncoveredFrontendTests = FRONTEND_TEST_FILES.filter(
      (file) =>
        findSnapshotDirReferences(file, readFileSync(resolve(REPO_ROOT, file), 'utf8')).length >
          0 && !frontendFastPathSet.has(file),
    )
    expect(uncoveredFrontendTests).toEqual([])
  }, 30_000)

  test('BACKEND_E2E_CONTRACT_TESTS matches exact transitive AST detection and BACKEND_FRONTEND_FAST_PATH_TESTS equals the deduplicated sorted union', () => {
    const resolveLocalHelper = makeBackendHelperResolver(REPO_ROOT)
    const analysisCache = new Map<string, { hits: string[]; helpers: string[] }>()
    const readRepoFile = (relPath: string): string | null => {
      const abs = resolve(REPO_ROOT, relPath)
      return existsSync(abs) ? readFileSync(abs, 'utf8') : null
    }

    const detected: string[] = []
    for (const file of BACKEND_TEST_FILES) {
      const hits = collectTransitiveBackendE2eRefs(
        file,
        readRepoFile,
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

    // Frontend dom-shared purity: catches vi.mock, globalThis/window/prototype/URL/overflow writes, Object.assign/Reflect/process.env, beforeAll, and static/dynamic/re-exported singleton imports;
    // allows vi.stubGlobal/vi.stubEnv because setup.ts calls vi.unstubAllGlobals/vi.unstubAllEnvs in afterEach.
    expect(
      analyzeFrontendDomSharedPurity(
        'packages/frontend/tests/bad-ds.test.tsx',
        `import { useWebSocket } from '@/hooks/useWebSocket'\nexport { usePresence } from '@/hooks/usePresence'\nvoid import('@/lib/canvasClipboard')\nvi.mock('@/foo', () => ({}))\nglobalThis.WebSocket = class {} as never\nObject.assign(globalThis, { x: 1 })\nReflect.set(window, 'y', 2)\nprocess.env.NODE_ENV = 'test'\nHTMLElement.prototype.scrollIntoView = () => {}\nURL.createObjectURL = () => 'blob:x'\ndocument.body.style.overflow = 'hidden'\nbeforeAll(() => {})\nsetGatewayReloadForTest(() => {})\nvoid useWebSocket`,
      ),
    ).toEqual([
      'banned-call:beforeAll',
      'banned-call:setGatewayReloadForTest',
      'dom-global-write:document.body.style.overflow',
      'global-write:globalThis',
      'Object.assign:globalThis',
      'process.env-write',
      'prototype-write:HTMLElement.prototype',
      'Reflect.set:window',
      'singleton-import:@/hooks/usePresence',
      'singleton-import:@/hooks/useWebSocket',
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

const SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS = new Set([
  'packages/backend/src/platform/http/routeRegistry.ts',
  'packages/backend/src/platform/operations/catalog.ts',
  // RFC-671: `platform/websocket/broadcaster.ts` left with its last singleton (nothing to reset).
  'packages/backend/src/modules/identity-access/infrastructure/oidc/endpoints.ts',
  'packages/backend/src/modules/identity-access/infrastructure/oidc/flow.ts',
  'packages/backend/src/platform/health/recoveryCounters.ts',
  'packages/backend/src/platform/configuration/fileConfiguration.ts',
  'packages/backend/src/platform/execution/local/process.ts',
  'packages/backend/src/platform/execution/local/windowsJobObject.ts',
  'packages/backend/src/platform/persistence/archive.ts',
  'packages/backend/src/platform/workspace/local/gitVersion.ts',
  'packages/backend/src/platform/execution/local/win32Acl.ts',
  // RFC-651: `db/client.ts` no longer holds the legacy test database registry, so it has no singleton to classify.
  'packages/backend/src/modules/collaboration/infrastructure/clarifyFollowupActivity.ts',
  'packages/backend/src/modules/resource-catalog/application/agents/agentLaunchReservation.ts',
  // RFC-652: `legacy/skillBootVerify.ts` holds no module state any more (the instance rides on the session's database).
  'packages/backend/src/modules/resource-catalog/infrastructure/local/filePluginInstallation.ts',
  'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/models.ts',
  'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/versionRegistry.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskDriverLifecycle.ts',
])

const SQLITE_APP_UNRESETTABLE_SINGLETONS = new Set(
  [...MUTABLE_SINGLETON_FILES].filter(
    (file) => !SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS.has(file),
  ),
)

const SQLITE_APP_AUDITED_SUPPORT_FILES = new Set([
  ...SQLITE_INMEMORY_AUDITED_SUPPORT_FILES,
  'packages/backend/tests/helpers/sharedPoolReset.ts',
  'packages/backend/tests/helpers/epoch2RuntimePorts.ts',
  'packages/backend/tests/helpers/providerHttpApplicationScope.ts',
  'packages/backend/tests/helpers/providerHttpApplication.ts',
])

const SQLITE_APP_BANNED_TEST_SYMBOLS = new Set([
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

const ZERO_PG_IMPORTS = new Set(['pg', 'pg-pool', 'drizzle-orm/node-postgres'])
const ZERO_PG_HELPER_FILES = new Set([
  'packages/backend/tests/helpers/eachProvider.ts',
  'packages/backend/tests/helpers/rfc395V1Harness.ts',
  'packages/backend/tests/helpers/rfc395V2Harness.ts',
  'packages/backend/tests/helpers/rfc395V3Harness.ts',
  'packages/backend/tests/helpers/rfc395R2Harness.ts',
  'packages/backend/tests/helpers/rfc395FixtureGeneration.ts',
  'packages/backend/tests/helpers/rfc395Q3Harness.ts',
  'packages/backend/tests/helpers/rfc398PostgresqlHarness.ts',
])
const ZERO_PG_IDENTIFIERS = new Set([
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

function usesPostgresqlTransitively(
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

function isBackendTestsDirPath(raw: string): boolean {
  const norm = posix.normalize(raw.replaceAll('\\', '/')).replace(/^\/+/, '').replace(/^\.\//, '')
  return norm === 'packages/backend/tests' || norm === 'packages/backend/tests/architecture'
}

function detectBackendTestsDirWalker(relPath: string, text: string): string[] {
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
      if (
        name &&
        (name === 'readdirSync' || name === 'readdir' || /^walk/i.test(name)) &&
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
  if (!text.includes('prototype') && !text.includes('metrics.json')) return []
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
    const analysisCache = new Map<string, { violations: string[]; valueImports: string[] }>()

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
          res = analyzeSqliteAppBatchPurity(cur, text, resolveImport)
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
    const pgMemo = new Map<string, boolean>()

    const invalidUnit: string[] = []
    for (const file of PURE_SQLITE_UNIT_BATCH_FILES) {
      if (!inMemOrApp.has(file) || !existsSync(resolve(REPO_ROOT, file))) invalidUnit.push(file)
      else if (usesPostgresqlTransitively(file, readCachedRepoFile, resolveImport, pgMemo)) {
        invalidUnit.push(`uses-pg:${file}`)
      }
    }
    const invalidMig: string[] = []
    for (const file of PURE_SQLITE_MIGRATION_TEST_FILES) {
      if (!migSet.has(file) || !existsSync(resolve(REPO_ROOT, file))) invalidMig.push(file)
      else if (usesPostgresqlTransitively(file, readCachedRepoFile, resolveImport, pgMemo)) {
        invalidMig.push(`uses-pg:${file}`)
      }
    }
    expect(invalidUnit).toEqual([])
    expect(invalidMig).toEqual([])
  }, 60_000)

  test('IMPORTED_BACKEND_TEST_FILES and IMPORTED_FRONTEND_TEST_FILES match exact AST import graphs', () => {
    const resolveBackend = makeBackendImportResolver(REPO_ROOT)
    const allScanFiles = [
      ...walkFiles(resolve(REPO_ROOT, 'packages/backend'), (name) => /\.[cm]?tsx?$/.test(name)),
      ...walkFiles(resolve(REPO_ROOT, 'packages/frontend'), (name) => /\.[cm]?tsx?$/.test(name)),
      ...walkFiles(resolve(REPO_ROOT, 'scripts'), (name) => /\.[cm]?tsx?$/.test(name)),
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
    expect(BACKEND_TEST_META_GUARD_FILES.length).toBeGreaterThanOrEqual(70)
    expect(new Set(BACKEND_TEST_META_GUARD_FILES).size).toBe(BACKEND_TEST_META_GUARD_FILES.length)
    expect(FRONTEND_TEST_META_GUARD_FILES.length).toBeGreaterThanOrEqual(2)
    expect(new Set(FRONTEND_TEST_META_GUARD_FILES).size).toBe(FRONTEND_TEST_META_GUARD_FILES.length)

    const metaSet = new Set<string>(BACKEND_TEST_META_GUARD_FILES)
    const pgOnlyHarnessPattern =
      /(?:^|[^\w/])(?:describeQ3PhaseBoundary|describeV[123]Providers|describeV3CrossProvider|describeRfc398Postgresql)\s*\(/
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
      ...walkFiles(resolve(REPO_ROOT, 'packages/backend'), (name) => /\.[cm]?tsx?$/.test(name)),
      ...walkFiles(resolve(REPO_ROOT, 'packages/frontend'), (name) => /\.[cm]?tsx?$/.test(name)),
      ...walkFiles(resolve(REPO_ROOT, 'packages/shared'), (name) => /\.[cm]?tsx?$/.test(name)),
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
