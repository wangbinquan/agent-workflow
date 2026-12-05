// RFC-645 — 来源终止能力的铸造改经 integration 自有端口（RFC-294 S14 第八步）。
//
// 为什么存在：integration 的 MR 终态控制（`application/mrTerminalControlWorker.ts` 与 `composition/webhookTerminalControl.ts`）原来以
// `typeof mintSourceTerminationEffectCapability` 为依赖定型，类型取 task-execution 的内部文件 `application/sourceTerminationCapability.ts`
// ——架构报告里仅剩的 2 条跨 context 内部文件对。现在 integration 在自己的端口 `application/ports/mrTerminalControl.ts` 声明
// `SourceTerminationCapabilityMint`，入参与返回值取 task-execution 的 public 类型；组合根交入的仍是同一个铸造函数。
//
// 锁四件事：
// ① 依赖面：integration 的全部生产文件对 task-execution 只取 `public/`（语法树判定，含类型 import）。
// ② 落位：`SourceTerminationCapabilityMint` 在生产代码里声明一次、在 integration 的端口文件；两处读者从本模块端口取它。
// ③ 等价：别名与 task-execution 的铸造函数类型严格相等（编译期）；按别名调用铸出的能力能通过原有的核对（运行期）。
// ④ 负对照：① 的判据认得出伪造的 task-execution 内部 import，public 不算。
//
// 覆盖范围（C12）：① 覆盖 integration 的全部源文件；② 的声明扫描覆盖 `packages/backend/src` 全部源文件的顶层声明。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize, relative, resolve } from 'node:path'
import ts from 'typescript'
import type { SourceTerminationCapabilityMint } from '@/modules/integration/application/ports/mrTerminalControl'
import {
  mintSourceTerminationEffectCapability,
  sourceTerminationCapabilityMatches,
} from '@/modules/task-execution/application/sourceTerminationCapability'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const INTEGRATION = 'modules/integration/'
const PORT = `${INTEGRATION}application/ports/mrTerminalControl`

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : /\.[cm]?tsx?$/.test(name) ? [path] : []
  })
}

const srcRelative = (path: string) => relative(SRC, path).replaceAll('\\', '/')
const parse = (path: string, text: string) =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)

function targetOf(fromSrcRelative: string, specifier: string): string | null {
  // Normalized on both branches, so `@/modules/integration/../task-execution/…` cannot slip past ①.
  if (specifier.startsWith('@/'))
    return normalize(specifier.slice(2))
      .replaceAll('\\', '/')
      .replace(/\.[cm]?tsx?$/, '')
  if (!specifier.startsWith('.')) return null
  return normalize(join(dirname(fromSrcRelative), specifier))
    .replaceAll('\\', '/')
    .replace(/\.[cm]?tsx?$/, '')
}

/** Every module specifier on the syntax tree: imports, re-exports, `import()` and `typeof import()`. */
function specifiers(path: string, text: string): string[] {
  const out: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    )
      out.push(node.moduleSpecifier.text)
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      out.push(node.argument.literal.text)
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0]!)
    )
      out.push(node.arguments[0].text)
    node.forEachChild(visit)
  }
  visit(parse(path, text))
  return out
}

/** A task-execution target outside its exact public entrypoints (①). */
function taskExecutionInternal(path: string, specifier: string): boolean {
  const target = targetOf(path, specifier) ?? ''
  return (
    target.startsWith('modules/task-execution/') &&
    !/^modules\/task-execution\/public\/[a-z]+$/.test(target)
  )
}

/** The module a file takes `name` from, resolved below `src`, or null. */
function importSourceOf(path: string, text: string, name: string): string | null {
  for (const statement of parse(path, text).statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    const bindings = statement.importClause?.namedBindings
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue
    if (bindings.elements.some((element) => element.name.text === name))
      return targetOf(path, statement.moduleSpecifier.text)
  }
  return null
}

describe('RFC-645 ① —— 依赖面', () => {
  test('integration 的全部生产文件对 task-execution 只取 public', () => {
    const files = walk(join(SRC, INTEGRATION))
    expect(files.length).toBeGreaterThan(120)
    const offenders = files.flatMap((path) => {
      const rel = srcRelative(path)
      return specifiers(rel, readFileSync(path, 'utf8'))
        .filter((specifier) => taskExecutionInternal(rel, specifier))
        .map((specifier) => `${rel} -> ${specifier}`)
    })
    expect(offenders).toEqual([])
  })
})

describe('RFC-645 ② —— 落位', () => {
  test('别名在生产代码里声明一次、在 integration 的端口文件；两处读者从本模块端口取它', () => {
    const declared = walk(SRC).flatMap((path) =>
      parse(path, readFileSync(path, 'utf8'))
        .statements.filter(
          (statement): statement is ts.TypeAliasDeclaration =>
            ts.isTypeAliasDeclaration(statement) &&
            statement.name.text === 'SourceTerminationCapabilityMint',
        )
        .map(() => srcRelative(path)),
    )
    expect(declared).toEqual([`${PORT}.ts`])
    for (const reader of [
      `${INTEGRATION}application/mrTerminalControlWorker.ts`,
      `${INTEGRATION}composition/webhookTerminalControl.ts`,
    ])
      expect([
        reader,
        importSourceOf(
          reader,
          readFileSync(join(SRC, reader), 'utf8'),
          'SourceTerminationCapabilityMint',
        ),
      ]).toEqual([reader, PORT])
  })
})

describe('RFC-645 ③ —— 等价', () => {
  test('别名与铸造函数的类型严格相等；按别名调用铸出的能力通过原有核对', () => {
    type Equals<A, B> =
      (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
    const exact: Equals<
      typeof mintSourceTerminationEffectCapability,
      SourceTerminationCapabilityMint
    > = true
    expect(exact).toBe(true)
    const mint: SourceTerminationCapabilityMint = mintSourceTerminationEffectCapability
    const claim = {
      effectId: 'e-645',
      binding: 'b-645',
      streamRevision: 3,
      kind: 'fence-merged' as const,
      deliveryId: 'd-645',
    }
    const capability = mint(claim)
    expect(sourceTerminationCapabilityMatches(capability, claim)).toBe(true)
    expect(sourceTerminationCapabilityMatches(capability, { ...claim, streamRevision: 4 })).toBe(
      false,
    )
  })
})

describe('RFC-645 ④ —— 负对照', () => {
  test('判据认得出伪造的 task-execution 内部 import，public 不算', () => {
    const path = `${INTEGRATION}application/probe.ts`
    const fabricated = [
      "import type { mintSourceTerminationEffectCapability } from '@/modules/task-execution/application/sourceTerminationCapability'",
      "import { x } from '../../task-execution/infrastructure/y'",
      "type Leak = typeof import('@/modules/task-execution/composition')",
      "export type { X } from '@/modules/task-execution/domain/z'",
      "const m = await import('../../task-execution/application/w')",
      "import { sneaky } from '@/modules/integration/../task-execution/application/x'",
      "import type { TaskSourceTerminationParticipant } from '@/modules/task-execution/public/participants'",
      "import type { TaskLaunchGuard } from '@/modules/task-execution/public/types'",
      "import type { Port } from './ports/mrTerminalControl'",
    ].join('\n')
    expect(
      specifiers(path, fabricated).filter((specifier) => taskExecutionInternal(path, specifier)),
    ).toEqual([
      '@/modules/task-execution/application/sourceTerminationCapability',
      '../../task-execution/infrastructure/y',
      '@/modules/task-execution/composition',
      '@/modules/task-execution/domain/z',
      '../../task-execution/application/w',
      '@/modules/integration/../task-execution/application/x',
    ])
  })
})
