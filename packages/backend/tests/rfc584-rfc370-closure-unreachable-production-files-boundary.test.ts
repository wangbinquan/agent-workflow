// RFC-584 — 生产源码不取用例辅助文件（RFC-370 收口）。
//
// 七个只供用例的文件离开生产树之后，`src/` 的任何说明符都不解析到 `tests/`。带负对照。
// 旧文件回来由一般规则管（RFC-376 的 unreachable-production-files 为零）。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import ts from 'typescript'

const BACKEND = resolve(import.meta.dir, '..')
const REPO = resolve(BACKEND, '..', '..')
const SRC = join(BACKEND, 'src')
const slash = (path: string) => path.split('\\').join('/')

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return []
    const path = join(dir, name)
    return statSync(path).isDirectory()
      ? walk(path)
      : /\.(?:[cm]?tsx?|mjs)$/.test(name)
        ? [path]
        : []
  })
}

/**
 * Every module specifier a file names — imports, re-exports, `import('…')` (types and calls), `require('…')` and
 * `mock.module('…')` — resolved to a path below the backend package without its extension (packages and paths that
 * leave the package are dropped).
 */
function resolvedTargets(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const out: string[] = []
  const add = (specifier: string) => {
    const bare = specifier.replace(/\.(?:[cm]?tsx?|[cm]?js)$/, '')
    const target = bare.startsWith('@/')
      ? join(SRC, bare.slice(2))
      : bare.startsWith('.')
        ? resolve(dirname(path), bare)
        : null
    if (target === null) return
    const below = slash(relative(BACKEND, target))
    if (!below.startsWith('..')) out.push(below)
  }
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      add(node.moduleSpecifier.text)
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

describe('RFC-584 —— 生产源码不取用例辅助文件', () => {
  test('backend src 的全部说明符不解析到 tests/', () => {
    const files = walk(SRC)
    expect(files.length).toBeGreaterThanOrEqual(1500)
    expect(
      files.flatMap((path) => {
        const text = readFileSync(path, 'utf8')
        if (!text.includes('tests') && !text.includes('\\u') && !text.includes('\\x')) return []
        return resolvedTargets(path, text)
          .filter((target) => target.startsWith('tests/'))
          .map((target) => `${slash(relative(REPO, path))} -> ${target}`)
      }),
    ).toEqual([])
  }, 120_000)

  test('负对照：相对路径与越出 src 的别名都会被认出', () => {
    expect(
      resolvedTargets(
        join(SRC, 'modules', 'task-execution', 'composition', 'probe.ts'),
        "import { runPreparedSystemAgent } from '../../../../tests/helpers/preparedSystemAgentRun'\n" +
          "import { adoptActionWorkspace } from '@/../tests/helpers/developmentActionWorkspace'\n" +
          "import { runSystemAgentCore } from '../application/systemAgentRun'\n",
      ).filter((target) => target.startsWith('tests/')),
    ).toEqual(['tests/helpers/preparedSystemAgentRun', 'tests/helpers/developmentActionWorkspace'])
  })
})
