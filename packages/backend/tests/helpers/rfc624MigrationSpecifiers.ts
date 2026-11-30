// RFC-624 & RFC-629: the exact parser used by the shared scan and every original negative fixture.
import { dirname, join, relative, resolve } from 'node:path'
import ts from 'typescript'

const slash = (path: string) => path.split('\\').join('/')

export interface MigrationSpecifierSite {
  readonly target: string
  /** Original exported names bound by static import/export-from clauses (`*` for namespace/star). */
  readonly namedImports: readonly string[]
}

const tsTranspiler = new Bun.Transpiler({ loader: 'ts' })
const tsxTranspiler = new Bun.Transpiler({ loader: 'tsx' })

export interface MigrationSpecifierFilter {
  readonly targets: ReadonlySet<string>
  readonly prefixes: readonly string[]
}

function resolveToBackendSrc(SRC: string, path: string, specifier: string): string | null {
  const bare = specifier.replace(/\.(?:[cm]?tsx?|[cm]?js)$/, '')
  const target = bare.startsWith('@/')
    ? join(SRC, bare.slice(2))
    : bare.startsWith('.')
      ? resolve(dirname(path), bare)
      : null
  if (target === null) return null
  const below = slash(relative(SRC, target))
  return below.startsWith('..') ? null : below
}

function matchesSpecifierFilter(below: string, filter: MigrationSpecifierFilter): boolean {
  return filter.targets.has(below) || filter.prefixes.some((prefix) => below.startsWith(prefix))
}

/**
 * RFC-635 B5: Zero-false-negative fast prescreen using `Bun.Transpiler.scanImports()` (after
 * stripping `#!` shebangs) plus a string-literal scan covering TS type-only imports,
 * `import('...').Type`, `mock.module(...)`, and `import.meta.resolve(...)`. Any candidate hit
 * or escape sequence falls back to the authoritative TypeScript AST walker.
 */
export function resolveMigrationSpecifierSitesFiltered(
  SRC: string,
  path: string,
  text: string,
  filter: MigrationSpecifierFilter,
): MigrationSpecifierSite[] {
  if (
    !text.includes('@/') &&
    !text.includes('./') &&
    !text.includes('../') &&
    !text.includes("'.'") &&
    !text.includes('"."') &&
    !text.includes('`.`') &&
    !text.includes("'..'") &&
    !text.includes('".."') &&
    !text.includes('`..`') &&
    !text.includes('\\u') &&
    !text.includes('\\x')
  ) {
    return []
  }
  if (text.includes('\\u') || text.includes('\\x')) {
    return resolveMigrationSpecifierSites(SRC, path, text)
  }

  let needsAst = false
  try {
    const clean = text.startsWith('#!')
      ? text.slice(text.indexOf('\n') === -1 ? text.length : text.indexOf('\n') + 1)
      : text
    const transpiler = /\.[cm]?tsx$/.test(path) ? tsxTranspiler : tsTranspiler
    for (const imp of transpiler.scanImports(clean)) {
      const below = resolveToBackendSrc(SRC, path, imp.path)
      if (below !== null && matchesSpecifierFilter(below, filter)) {
        needsAst = true
        break
      }
    }
  } catch {
    needsAst = true
  }

  if (!needsAst) {
    // Also check string/template literals starting with `@/` or `.` to cover type-only imports,
    // `import('...').Type`, `mock.module(...)`, and `import.meta.resolve(...)` with zero FN.
    const literalPattern = /['"`](@\/[^'"`\r\n]+|\.\.?(?:\/[^'"`\r\n]*)?)['"`]/g
    let match: RegExpExecArray | null
    while ((match = literalPattern.exec(text)) !== null) {
      const raw = match[1]!
      if (raw.includes('\\')) {
        needsAst = true
        break
      }
      const below = resolveToBackendSrc(SRC, path, raw)
      if (below !== null && matchesSpecifierFilter(below, filter)) {
        needsAst = true
        break
      }
    }
  }

  return needsAst ? resolveMigrationSpecifierSites(SRC, path, text) : []
}

export function resolveMigrationSpecifierSites(
  SRC: string,
  path: string,
  text: string,
): MigrationSpecifierSite[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const out: MigrationSpecifierSite[] = []
  const add = (specifier: string, namedImports: readonly string[] = []) => {
    const bare = specifier.replace(/\.(?:[cm]?tsx?|[cm]?js)$/, '')
    const target = bare.startsWith('@/')
      ? join(SRC, bare.slice(2))
      : bare.startsWith('.')
        ? resolve(dirname(path), bare)
        : null
    if (target === null) return
    const below = slash(relative(SRC, target))
    if (!below.startsWith('..')) out.push({ target: below, namedImports })
  }
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      const bindings = node.importClause?.namedBindings
      const namedImports: string[] = []
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          namedImports.push((element.propertyName ?? element.name).text)
        }
      } else if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
        namedImports.push('*')
      }
      add(node.moduleSpecifier.text, namedImports)
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      const clause = node.exportClause
      const namedImports: string[] = []
      if (clause !== undefined && ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          namedImports.push((element.propertyName ?? element.name).text)
        }
      } else {
        namedImports.push('*')
      }
      add(node.moduleSpecifier.text, namedImports)
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      add(node.argument.literal.text)
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source)
      const first = node.arguments[0]
      if (
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          callee === 'require' ||
          callee === 'mock.module' ||
          callee === 'import.meta.resolve') &&
        first !== undefined &&
        ts.isStringLiteralLike(first)
      )
        add(first.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return out
}

export function resolveMigrationSpecifiers(SRC: string, path: string, text: string): string[] {
  return resolveMigrationSpecifierSites(SRC, path, text).map((site) => site.target)
}
