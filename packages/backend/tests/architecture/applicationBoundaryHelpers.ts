// RFC-704 T2a: Shared `census.ts`-backed source corpus & AST inspection helpers for the
// S15 `*-application-boundary.test.ts` guards. Reuses `backendUnits(REPO_ROOT)` so all 13
// boundary guards share one in-process parse & WeakMap-cached declaration/specifier tables
// instead of re-walking and re-parsing 3,500+ backend `src/` files per test file.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import { backendUnits, portable, sourceUnit, type SourceUnit } from './census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const BACKEND_SRC_PREFIX = 'packages/backend/src/'
const BACKEND_SRC_ABS = resolve(REPO_ROOT, 'packages', 'backend', 'src')

export interface BackendBoundaryFile {
  readonly abs: string
  readonly path: string
  readonly rel: string
  readonly repoPath: string
  readonly text: string
  readonly source: ts.SourceFile
}

let cachedBoundaryFiles: readonly BackendBoundaryFile[] | undefined
let cachedByAbs: ReadonlyMap<string, BackendBoundaryFile> | undefined
let cachedByRel: ReadonlyMap<string, BackendBoundaryFile> | undefined
let cachedByRepoPath: ReadonlyMap<string, BackendBoundaryFile> | undefined

const declaredNamesCache = new WeakMap<ts.SourceFile, readonly string[]>()
const reExportNamesCache = new WeakMap<ts.SourceFile, readonly string[]>()
const resolvedSpecifiersCache = new WeakMap<ts.SourceFile, readonly string[]>()

function ensureBoundaryIndex(): {
  readonly files: readonly BackendBoundaryFile[]
  readonly byAbs: ReadonlyMap<string, BackendBoundaryFile>
  readonly byRel: ReadonlyMap<string, BackendBoundaryFile>
  readonly byRepoPath: ReadonlyMap<string, BackendBoundaryFile>
} {
  if (
    cachedBoundaryFiles !== undefined &&
    cachedByAbs !== undefined &&
    cachedByRel !== undefined &&
    cachedByRepoPath !== undefined
  ) {
    return {
      files: cachedBoundaryFiles,
      byAbs: cachedByAbs,
      byRel: cachedByRel,
      byRepoPath: cachedByRepoPath,
    }
  }
  const units: SourceUnit[] = backendUnits(REPO_ROOT)
  const files: BackendBoundaryFile[] = []
  const byAbs = new Map<string, BackendBoundaryFile>()
  const byRel = new Map<string, BackendBoundaryFile>()
  const byRepoPath = new Map<string, BackendBoundaryFile>()
  for (const unit of units) {
    const abs = resolve(REPO_ROOT, unit.path)
    const rel = unit.path.startsWith(BACKEND_SRC_PREFIX)
      ? unit.path.slice(BACKEND_SRC_PREFIX.length).replace(/\.[cm]?tsx?$/, '')
      : portable(relative(BACKEND_SRC_ABS, abs)).replace(/\.[cm]?tsx?$/, '')
    const entry: BackendBoundaryFile = {
      abs,
      path: abs,
      rel,
      repoPath: unit.path,
      text: unit.text,
      source: unit.source,
    }
    files.push(entry)
    byAbs.set(abs, entry)
    byRel.set(rel, entry)
    byRepoPath.set(unit.path, entry)
  }
  cachedBoundaryFiles = files
  cachedByAbs = byAbs
  cachedByRel = byRel
  cachedByRepoPath = byRepoPath
  return { files, byAbs, byRel, byRepoPath }
}

/** All `packages/backend/src` files backed by the shared `backendUnits(REPO_ROOT)` corpus. */
export function backendBoundaryFiles(srcSubdirPrefix?: string): readonly BackendBoundaryFile[] {
  const { files } = ensureBoundaryIndex()
  if (!srcSubdirPrefix) return files
  const normalized = portable(srcSubdirPrefix).replace(/^\/+/, '')
  return files.filter((entry) => entry.rel.startsWith(normalized))
}

/** O(1) cached replacement for `walk(SRC)` / `walk(join(SRC, subdir))`. */
export function walkBackendBoundaryPaths(dir: string): string[] {
  const resolvedDir = resolve(dir)
  if (resolvedDir === BACKEND_SRC_ABS) {
    return ensureBoundaryIndex().files.map((entry) => entry.abs)
  }
  const srcWithSep = BACKEND_SRC_ABS.endsWith(sep) ? BACKEND_SRC_ABS : `${BACKEND_SRC_ABS}${sep}`
  if (resolvedDir.startsWith(srcWithSep)) {
    const dirWithSep = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`
    return ensureBoundaryIndex()
      .files.filter((entry) => entry.abs.startsWith(dirWithSep))
      .map((entry) => entry.abs)
  }
  const walkDisk = (current: string): string[] =>
    readdirSync(current, { withFileTypes: true }).flatMap((entry) => {
      const next = join(current, entry.name)
      if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walkDisk(next)
      return /\.[cm]?tsx?$/.test(entry.name) ? [next] : []
    })
  return walkDisk(resolvedDir)
}

/** O(1) cached read by src-relative path without extension (e.g. `modules/task-execution/...`). */
export function readBackendBoundaryText(rel: string): string {
  const normalized = portable(rel).replace(/\.[cm]?tsx?$/, '')
  const cached = ensureBoundaryIndex().byRel.get(normalized)
  if (cached !== undefined) return cached.text
  return readFileSync(join(BACKEND_SRC_ABS, `${rel}.ts`), 'utf8')
}

/** O(1) cached read by absolute path. */
export function readBackendBoundaryAbs(abs: string): string {
  const cached = ensureBoundaryIndex().byAbs.get(resolve(abs))
  if (cached !== undefined) return cached.text
  return readFileSync(abs, 'utf8')
}

/**
 * Returns the cached `ts.SourceFile` from `backendUnits(REPO_ROOT)` when `path` matches an
 * unmodified canonical source file; parses fresh via `sourceUnit` for synthetic negative controls.
 */
export function parseBackendBoundarySource(path: string, text: string): ts.SourceFile {
  const { byAbs, byRel, byRepoPath } = ensureBoundaryIndex()
  const hit =
    byAbs.get(path) ??
    byRel.get(path) ??
    byRepoPath.get(path) ??
    byRel.get(portable(path).replace(/\.[cm]?tsx?$/, ''))
  if (hit !== undefined && hit.text === text) return hit.source
  return sourceUnit(path, text).source
}

/** Top-level declared names (cached per `ts.SourceFile`). */
export function boundaryDeclaredNames(path: string, text: string): string[] {
  const sf = parseBackendBoundarySource(path, text)
  const cached = declaredNamesCache.get(sf)
  if (cached !== undefined) return [...cached]
  const names: string[] = []
  for (const statement of sf.statements) {
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement)) &&
      statement.name
    ) {
      names.push(statement.name.text)
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text)
      }
    }
  }
  declaredNamesCache.set(sf, names)
  return [...names]
}

/** Top-level re-exported names from `export { ... } from '...'` / `export * from '...'` (cached). */
export function boundaryReExports(path: string, text: string): string[] {
  const sf = parseBackendBoundarySource(path, text)
  const cached = reExportNamesCache.get(sf)
  if (cached !== undefined) return [...cached]
  const names: string[] = []
  for (const statement of sf.statements) {
    if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier === undefined) continue
    if (statement.exportClause === undefined) {
      names.push('*')
    } else if (ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        names.push(element.name.text)
      }
    }
  }
  reExportNamesCache.set(sf, names)
  return [...names]
}

/** Static, dynamic `import()`, and `import()` type specifiers resolved to `src`-relative paths (cached). */
export function boundarySpecifiers(abs: string, text: string): string[] {
  const sf = parseBackendBoundarySource(abs, text)
  const cached = resolvedSpecifiersCache.get(sf)
  if (
    cached !== undefined &&
    resolve(abs) === resolve(ensureBoundaryIndex().byAbs.get(resolve(abs))?.abs ?? '')
  ) {
    return [...cached]
  }
  const out: string[] = []
  const add = (specifier: string) =>
    out.push(
      specifier.startsWith('.')
        ? portable(relative(BACKEND_SRC_ABS, resolve(dirname(abs), specifier)))
        : specifier.startsWith('@/')
          ? specifier.slice(2)
          : specifier,
    )
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      add(node.moduleSpecifier.text)
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      add(node.arguments[0].text)
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      add(node.argument.literal.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  if (ensureBoundaryIndex().byAbs.get(resolve(abs))?.source === sf) {
    resolvedSpecifiersCache.set(sf, out)
  }
  return [...out]
}
