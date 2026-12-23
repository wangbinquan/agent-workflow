// RFC-620 — 静态加密盒：application 取合同，不取实现（RFC-294 W9-D）。带负对照。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize, relative, resolve } from 'node:path'
import ts from 'typescript'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const IMPL = 'platform/crypto/secretBox'

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : /\.(?:[cm]?ts|mjs)$/.test(name) ? [path] : []
  })
}

interface ImportSite {
  readonly specifier: string
  /** Names this import binds, with whether each is type-only (`import type` or an inline `type` modifier). */
  readonly names: readonly { readonly name: string; readonly typeOnly: boolean }[]
}

/**
 * Every module specifier a file names on the syntax tree — imports, re-exports, `import('…')`, `require('…')` and
 * `mock.module('…')` — so specifiers quoted inside other strings (negative fixtures) never count.
 */
function importSites(path: string, text: string): ImportSite[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const out: ImportSite[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const clause = node.importClause
      const bindings = clause?.namedBindings
      const names =
        bindings !== undefined && ts.isNamedImports(bindings)
          ? bindings.elements.map((element) => ({
              name: (element.propertyName ?? element.name).text,
              typeOnly: clause!.isTypeOnly || element.isTypeOnly,
            }))
          : []
      out.push({ specifier: node.moduleSpecifier.text, names })
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    )
      out.push({ specifier: node.moduleSpecifier.text, names: [] })
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const callee = node.expression.getText(source)
      const first = node.arguments[0]!
      if (
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          callee === 'require' ||
          callee === 'mock.module') &&
        ts.isStringLiteralLike(first)
      )
        out.push({ specifier: first.text, names: [] })
    }
    node.forEachChild(visit)
  }
  visit(source)
  return out
}

/** The path below `src` a specifier resolves to, without its extension, or null for a package. */
function targetOf(path: string, specifier: string): string | null {
  const resolved = specifier.startsWith('@/')
    ? join(SRC, specifier.slice(2))
    : specifier.startsWith('.')
      ? normalize(join(dirname(path), specifier))
      : null
  return resolved === null
    ? null
    : relative(SRC, resolved)
        .replaceAll('\\', '/')
        .replace(/\.(?:ts|js|mjs)$/, '')
}

/** Findings for a production file: application files taking the implementation, and any file taking the type from it. */
function layerFindings(path: string, text: string): string[] {
  if (!text.includes('secretBox') && !text.includes('\\u') && !text.includes('\\x')) return []
  const rel = relative(SRC, path).replaceAll('\\', '/')
  const application = /^modules\/[^/]+\/application\//.test(rel)
  return importSites(path, text).flatMap((site) => {
    if (targetOf(path, site.specifier) !== IMPL) return []
    const found: string[] = []
    if (application) found.push(`${rel} (application) -> ${site.specifier}`)
    for (const name of site.names)
      if (name.name === 'SecretBox') found.push(`${rel} takes SecretBox from ${site.specifier}`)
    return found
  })
}

describe('RFC-620 —— 静态加密盒归 platform', () => {
  test('application 不取实现，类型一律取合同', () => {
    const production = walk(SRC)
    expect(production.length).toBeGreaterThanOrEqual(1500)
    expect(production.flatMap((path) => layerFindings(path, readFileSync(path, 'utf8')))).toEqual(
      [],
    )
  }, 60_000)
})

describe('RFC-620 —— 负对照（伪造源码）', () => {
  test('判据认得出 application 取实现、从实现取类型', () => {
    expect(
      layerFindings(
        join(SRC, 'modules', 'integration', 'application', 'probe.ts'),
        "import { createSecretBox, type SecretBox } from '@/platform/crypto/secretBox'\n" +
          "import type { SecretBox as Box } from '@/platform/contracts/secretBox'\n",
      ),
    ).toEqual([
      'modules/integration/application/probe.ts (application) -> @/platform/crypto/secretBox',
      'modules/integration/application/probe.ts takes SecretBox from @/platform/crypto/secretBox',
    ])
    expect(
      layerFindings(
        join(SRC, 'bootstrap', 'probe.ts'),
        "import { createSecretBox } from '@/platform/crypto/secretBox'\n",
      ),
    ).toEqual([])
  })
})
