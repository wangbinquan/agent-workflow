// RFC-672 — MCP 工具与资源 kind 由 owner 贡献，platform/mcp 只留机制（RFC-294 S18 第三步之二）。
//
// 为什么存在：此前 `platform/mcp/tools.ts` 写着 50 个具名业务工具与 11 个资源 kind 的数据（操作、schema、展示、权限域），
// `operationBindings.ts` 写着 107 个操作 id 与 105 条 `/api/` 路径的静态表，`resourceSchemas.ts` 取 19 个业务 shared schema，
// `watch.ts` 写着任务的终态集合；`tools.ts` 加载时做闭包检查并登记工具投影。现在工具与 kind 在各 owner 的 `inbound/mcp/`
// （RFC-719 起 development-automation 也在 `inbound/mcp/`，随其 HTTP 适配器进了入站层）定义、取同模块的操作引用；bootstrap 按 HEAD 的
// `tools/list` 与 kind 顺序汇总一次，经 HTTP 组合交给 `createComposedApp`，路由挂载后登记投影。
//
// 锁六件事：
// ① platform/mcp 退出门（AST，6 个文件）：字符串字面量里没有任务状态值（终态集合归 task-execution）、业务工具名、操作 id（两个 `mcp.*` 本地 id 除外）、`/api/`（传输
//    自己的 `/api/mcp` 除外）、资源 kind；`@agent-workflow/shared` 只类型导入 Permission / Role / Config；不取任何模块；没有加载期调用（顶层表达式语句、
//    函数体外的 register* / declare* 调用）、顶层 let / var；不导出 reset 钩子。
// ② owner 定义（AST，扫 `packages/backend/src` 全部源文件）：`defineMcpTool` 只在 owner 的 MCP 目录，名字与 owner 与冻结名单
//    逐一相同、各恰一次；kind 定义（`kind` + `*_OPERATION_REFS`）只在 owner 的 `resourceKinds.ts`；MCP 目录只取本模块、
//    `@/platform/*`、`@agent-workflow/shared`、`zod`，不构造 `httpOperationRef`，不写方法 / `/api/` 路径 / 操作 id 字面量。
// ③ 汇总：`assembleMcpToolSurface` 只在 `bootstrap/mcpToolContributions.ts`（登记于 BOOTSTRAP_FILES）调用；
//    `composeMcpToolSurface` 只在 `bootstrap/daemonHttpComposition.ts`；`bootstrap/httpApplication.ts`（RFC-734 前是
//    `src/server.ts`）只从 bootstrap 取路由表，不取汇总文件——工具面由 `deps.mcpTools` 交入，`createComposedApp` 里
//    依次 mountApiRoutes → mountMcpTransport({ tools: deps.mcpTools }) → registerMcpToolSurface(deps.mcpTools) →
//    assertOperationCatalogClosed；汇总后的工具顺序、kind 顺序与冻结名单逐项相同，每次汇总得到新的面。
// ④ 与 HEAD（71c91498）逐字节对拍（哈希存于 tests/fixtures/rfc672-mcp-surface.json，由 HEAD 录制的 golden 计算）：
//    经真实 `mountMcpTransport`（桩依赖、无数据库）的 `tools/list`（6 组权限）与每个工具的条目、`describe_capabilities`、
//    11 个 kind 的 `describe_resource`、每个工具的桩分派矩阵（两种应答 × 按 schema 取值的参数：操作 id、方法、路径、输入、
//    审计与结果文本；`watch_task` 的墙钟 `waitedMs` 归零）、目录投影（参数化绑定的 case 按集合比较：HEAD 按旧绑定表的键序、
//    现在按 kind 顺序，不上任何线）。
// ⑤ 登记校验的负对照：引用与目录声明的方法 / 路径不符、未声明、kind 写操作的路由不要求 `<域>:<动词>`、读操作的路由要求读以外
//    的点，`registerMcpToolSurface` 都抛 OperationCatalogError；`defineMcpTool` 与 `assembleMcpToolSurface` 拒绝坏形状。
// ⑥ 判据负对照：①② 的判据认得出伪造的违规。
//
// fixture 更新：日后有意改某个工具的文字 / schema / 分派（或 MCP SDK 升级改了线上形状），④ 的失败输出逐行列出 [名字, 新哈希]，
// 只改对应那几行；工具与 kind 的增减、换 owner 改 fixture 里的名单与 owner（①② 的名单就取自它）。
//
// 覆盖范围（C12）：①② 扫 `packages/backend/src` 全部源文件（语料下限 3000）；③④⑤ 用组合根的汇总，不建数据库、不挂路由；
// 线上的真实分派（真实路由、经绑定调用器、PAT 用途门）由 RFC-672 实现时的一次性对拍与 `rfc247-mcp-*` 覆盖。

import { createApplicationWork } from '@/platform/background/applicationWork'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Hono } from 'hono'
import ts from 'typescript'
import { PERMISSIONS, READ_POINTS, TASK_STATUS, type Permission } from '@agent-workflow/shared'
import { composeMcpToolSurface } from '@/bootstrap/mcpToolContributions'
import { errorHandler } from '@/platform/http/errorResponse'
import { REQUEST_PRINCIPAL_KEY } from '@/platform/http/requestPrincipal'
import { mountMcpTransport } from '@/platform/mcp/server'
import {
  assembleMcpToolSurface,
  defineMcpTool,
  registerMcpToolSurface,
  type McpGenericToolWording,
  type McpPrincipal,
  type McpResourceKindDef,
  type McpToolDef,
  type McpToolSurface,
} from '@/platform/mcp/tools'
import {
  allOperationResources,
  allOperationTools,
  captureOperationCatalogForTests,
  declareHttpOperation,
  httpOperationRef,
  OperationCatalogError,
  registerHttpOperationProjection,
  restoreOperationCatalogForTests,
  type OperationCatalogTestCheckpoint,
} from '@/platform/operations/catalog'
import type {
  HttpOperationInput,
  HttpOperationRef,
  OperationId,
} from '@/platform/operations/contracts'
import { BOOTSTRAP_FILES, backendUnits, sourceUnit, type SourceUnit } from './architecture/census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'

interface Fixture {
  readonly tools: ReadonlyArray<{ name: string; owner: string; list: string; dispatch: string }>
  readonly kinds: ReadonlyArray<{ kind: string; owner: string; describe: string }>
  readonly permissionSets: Readonly<Record<string, { tools: string[]; capabilities: string }>>
  readonly projection: { tools: string; resources: string }
}
const FIXTURE = JSON.parse(
  readFileSync(resolve(import.meta.dir, 'fixtures', 'rfc672-mcp-surface.json'), 'utf8'),
) as Fixture

const BUSINESS_TOOLS = FIXTURE.tools.filter((tool) => tool.owner !== 'platform')
const GENERIC_TOOLS = [
  'resource_read',
  'resource_write',
  'describe_resource',
  'describe_capabilities',
]
const KINDS = FIXTURE.kinds.map((entry) => entry.kind)
const PLATFORM_LOCAL_OPERATIONS = new Set([
  'mcp.describe-resource.v1',
  'mcp.describe-capabilities.v1',
])
/** The transport's own endpoint is the one `/api/` path platform/mcp may name (`mountMcpTransport`). */
const TRANSPORT_PATH = '/api/mcp'
const OPERATION_ID =
  /(?<![A-Za-z0-9_.-])[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\.v[1-9][0-9]*(?![A-Za-z0-9_.-])/g
const escape = (word: string): string => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const TOOL_WORD = new RegExp(
  `(?<![A-Za-z0-9_])(?:${BUSINESS_TOOLS.map((tool) => escape(tool.name)).join('|')})(?![A-Za-z0-9_])`,
)
const KIND_WORD = new RegExp(`(?<![A-Za-z0-9-])(?:${KINDS.map(escape).join('|')})(?![A-Za-z0-9-])`)
const MCP_FILES = [
  'operationBindings',
  'operationClient',
  'resourceSchemas',
  'server',
  'tools',
  'watch',
].map((name) => `${SRC}platform/mcp/${name}.ts`)

const sha = (value: unknown): string =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex')

// ---------------------------------------------------------------------------
// source facts

/** Every string literal's text (plain, no-substitution template and template parts), import specifiers excluded. */
function literalTexts(unit: SourceUnit): Array<{ text: string; line: number }> {
  const out: Array<{ text: string; line: number }> = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined
    ) {
      if (ts.isImportDeclaration(node)) node.importClause?.forEachChild(visit)
      else node.exportClause?.forEachChild(visit)
      return
    }
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    )
      out.push({
        text: node.text,
        line: unit.source.getLineAndCharacterOfPosition(node.getStart(unit.source)).line + 1,
      })
    node.forEachChild(visit)
  }
  visit(unit.source)
  return out
}

function insideFunction(node: ts.Node): boolean {
  for (let cursor = node.parent; cursor !== undefined; cursor = cursor.parent)
    if (
      ts.isFunctionDeclaration(cursor) ||
      ts.isFunctionExpression(cursor) ||
      ts.isArrowFunction(cursor) ||
      ts.isMethodDeclaration(cursor) ||
      ts.isConstructorDeclaration(cursor) ||
      ts.isGetAccessorDeclaration(cursor) ||
      ts.isSetAccessorDeclaration(cursor)
    )
      return true
  return false
}

const calleeName = (call: ts.CallExpression): string | null =>
  ts.isIdentifier(call.expression)
    ? call.expression.text
    : ts.isPropertyAccessExpression(call.expression)
      ? call.expression.name.text
      : null

function calls(unit: SourceUnit, name: string): ts.CallExpression[] {
  const out: ts.CallExpression[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && calleeName(node) === name) out.push(node)
    node.forEachChild(visit)
  }
  visit(unit.source)
  return out
}

const specifiersOf = (unit: SourceUnit): string[] =>
  unit.source.statements.flatMap((statement) =>
    (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
    statement.moduleSpecifier !== undefined &&
    ts.isStringLiteral(statement.moduleSpecifier)
      ? [statement.moduleSpecifier.text]
      : [],
  )

/** ① The S18 MCP exit gate over platform/mcp's files. */
function platformMcpProblems(units: ReadonlyArray<SourceUnit>): string[] {
  const problems: string[] = []
  for (const unit of units) {
    const where = (line: number): string => `${unit.path}:${line}`
    for (const { text, line } of literalTexts(unit)) {
      const tool = TOOL_WORD.exec(text)
      if (tool !== null) problems.push(`${where(line)} names business tool '${tool[0]}'`)
      for (const id of text.match(OPERATION_ID) ?? [])
        if (!PLATFORM_LOCAL_OPERATIONS.has(id))
          problems.push(`${where(line)} names operation '${id}'`)
      if (text.includes('/api/') && text !== TRANSPORT_PATH)
        problems.push(`${where(line)} names an /api/ path`)
      const kind = KIND_WORD.exec(text)
      if (kind !== null) problems.push(`${where(line)} names resource kind '${kind[0]}'`)
      // The settled set moved to Task Execution (`watchTask.ts`): no task status as a value here.
      if ((TASK_STATUS as readonly string[]).includes(text))
        problems.push(`${where(line)} names task status '${text}'`)
    }
    for (const statement of unit.source.statements) {
      const line =
        unit.source.getLineAndCharacterOfPosition(statement.getStart(unit.source)).line + 1
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const specifier = statement.moduleSpecifier.text
        if (/^@\/modules\/|(?:^|\/)modules\//.test(specifier))
          problems.push(`${where(line)} imports module ${specifier}`)
        if (specifier === '@agent-workflow/shared') {
          const clause = statement.importClause
          const bindings = clause?.namedBindings
          const typeOnlyClause = clause?.isTypeOnly === true
          if (clause?.name !== undefined || bindings === undefined || !ts.isNamedImports(bindings))
            problems.push(`${where(line)} imports shared by value`)
          else
            for (const element of bindings.elements) {
              const name = (element.propertyName ?? element.name).text
              if (!typeOnlyClause && !element.isTypeOnly)
                problems.push(`${where(line)} imports shared value '${name}'`)
              else if (!['Permission', 'Role', 'Config'].includes(name))
                problems.push(`${where(line)} imports shared type '${name}'`)
            }
        }
      }
      if (ts.isExpressionStatement(statement))
        problems.push(`${where(line)} runs code at load time`)
      if (
        ts.isVariableStatement(statement) &&
        (statement.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !==
          ts.NodeFlags.Const
      )
        problems.push(`${where(line)} declares module-level mutable state`)
      const exported = ts
        .getModifiers(statement as ts.HasModifiers)
        ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      const names = ts.isFunctionDeclaration(statement)
        ? [statement.name?.text ?? '']
        : ts.isVariableStatement(statement)
          ? statement.declarationList.declarations.map((declaration) =>
              ts.isIdentifier(declaration.name) ? declaration.name.text : '',
            )
          : []
      if (exported)
        for (const name of names)
          if (/reset/i.test(name)) problems.push(`${where(line)} exports reset hook ${name}`)
    }
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node) ?? ''
        if (/^(?:register|declare)[A-Z]/.test(name) && !insideFunction(node)) {
          const line =
            unit.source.getLineAndCharacterOfPosition(node.getStart(unit.source)).line + 1
          problems.push(`${where(line)} calls ${name} at load time`)
        }
      }
      node.forEachChild(visit)
    }
    visit(unit.source)
  }
  return problems.sort()
}

/** RFC-719: every owner's MCP directory is `inbound/mcp/` (development-automation's left `infrastructure/mcp/`). */
const MCP_DIR = /^packages\/backend\/src\/modules\/([a-z0-9-]+)\/inbound\/mcp\/[^/]+\.ts$/
const ownerMcpDir = (owner: string): string => `${SRC}modules/${owner}/inbound/mcp/`

interface OwnerFacts {
  readonly tools: Array<{ name: string | null; file: string }>
  readonly kinds: Array<{ kind: string; file: string }>
  readonly problems: string[]
}

function stringProperty(literal: ts.ObjectLiteralExpression, name: string): string | null {
  for (const property of literal.properties)
    if (
      ts.isPropertyAssignment(property) &&
      ts.isIdentifier(property.name) &&
      property.name.text === name &&
      ts.isStringLiteralLike(property.initializer)
    )
      return property.initializer.text
  return null
}

/** ② Where tools and kinds are defined, and what an MCP contribution file may take. */
function ownerFacts(units: ReadonlyArray<SourceUnit>): OwnerFacts {
  const facts: OwnerFacts = { tools: [], kinds: [], problems: [] }
  for (const unit of units) {
    for (const call of calls(unit, 'defineMcpTool')) {
      const spec = call.arguments[0]
      facts.tools.push({
        name:
          spec !== undefined && ts.isObjectLiteralExpression(spec)
            ? stringProperty(spec, 'name')
            : null,
        file: unit.path,
      })
    }
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        const kind = stringProperty(node, 'kind')
        const operations = node.properties.find(
          (property) =>
            ts.isPropertyAssignment(property) &&
            ts.isIdentifier(property.name) &&
            property.name.text === 'operations' &&
            /_OPERATION_REFS$/.test(property.initializer.getText(unit.source)),
        )
        if (kind !== null && operations !== undefined) facts.kinds.push({ kind, file: unit.path })
      }
      node.forEachChild(visit)
    }
    visit(unit.source)
    const owner = MCP_DIR.exec(unit.path)?.[1]
    if (owner === undefined) continue
    for (const specifier of specifiersOf(unit)) {
      const own =
        specifier.startsWith('.') ||
        specifier.startsWith(`@/modules/${owner}/`) ||
        specifier.startsWith('@/platform/') ||
        specifier === '@agent-workflow/shared' ||
        specifier === 'zod'
      const escapes =
        specifier.startsWith('.') &&
        !resolve('/x', unit.path, '..', specifier).startsWith(`/x/${SRC}modules/${owner}/`)
      if (!own || escapes) facts.problems.push(`${unit.path} imports ${specifier}`)
    }
    if (calls(unit, 'httpOperationRef').length > 0)
      facts.problems.push(`${unit.path} constructs an operation ref`)
    for (const { text, line } of literalTexts(unit)) {
      for (const id of text.match(OPERATION_ID) ?? [])
        facts.problems.push(`${unit.path}:${line} names operation '${id}'`)
      if (/^\/api\//.test(text)) facts.problems.push(`${unit.path}:${line} names path ${text}`)
    }
    const visitMethods = (node: ts.Node): void => {
      if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'method' &&
        ts.isStringLiteralLike(node.initializer) &&
        /^(?:GET|POST|PUT|PATCH|DELETE)$/.test(node.initializer.text)
      )
        facts.problems.push(`${unit.path} selects HTTP method ${node.initializer.text}`)
      node.forEachChild(visitMethods)
    }
    visitMethods(unit.source)
  }
  return facts
}

function ownershipProblems(facts: OwnerFacts): string[] {
  const problems = [...facts.problems]
  for (const expected of BUSINESS_TOOLS) {
    const sites = facts.tools.filter((site) => site.name === expected.name)
    if (sites.length !== 1) problems.push(`${expected.name}: defined ${sites.length} times`)
    else if (!sites[0]!.file.startsWith(ownerMcpDir(expected.owner)))
      problems.push(`${expected.name}: defined in ${sites[0]!.file}, not by ${expected.owner}`)
  }
  const known = new Set(BUSINESS_TOOLS.map((tool) => tool.name))
  for (const site of facts.tools)
    if (site.name === null || !known.has(site.name))
      problems.push(`unexpected MCP tool ${site.name ?? '<computed>'} in ${site.file}`)
  for (const expected of FIXTURE.kinds) {
    const sites = facts.kinds.filter((site) => site.kind === expected.kind)
    if (sites.length !== 1) problems.push(`kind ${expected.kind}: defined ${sites.length} times`)
    else if (sites[0]!.file !== `${SRC}modules/${expected.owner}/inbound/mcp/resourceKinds.ts`)
      problems.push(`kind ${expected.kind}: defined in ${sites[0]!.file}, not by ${expected.owner}`)
  }
  for (const site of facts.kinds)
    if (!KINDS.includes(site.kind))
      problems.push(`unexpected MCP kind ${site.kind} in ${site.file}`)
  return problems.sort()
}

// ---------------------------------------------------------------------------
// ①② over the real corpus

describe('RFC-672 ①② —— platform/mcp 只留机制，工具与 kind 由 owner 定义', () => {
  const units = backendUnits(REPO_ROOT)
  const byPath = new Map(units.map((unit) => [unit.path, unit]))

  test('语料：扫 packages/backend/src 全部源文件；platform/mcp 恰 6 个文件', () => {
    expect(units.length).toBeGreaterThanOrEqual(3000)
    expect(
      units
        .filter((unit) => unit.path.startsWith(`${SRC}platform/mcp/`))
        .map((unit) => unit.path)
        .sort(),
    ).toEqual([...MCP_FILES].sort())
    expect(BUSINESS_TOOLS).toHaveLength(50)
    expect(FIXTURE.kinds).toHaveLength(11)
  })

  test('① 退出门：无业务工具名、操作 id、/api/、kind、shared 值导入、模块导入、加载期调用、可变模块态、reset 导出', () => {
    expect(platformMcpProblems(MCP_FILES.map((path) => byPath.get(path)!))).toEqual([])
  })

  test('② 50 个工具与 11 个 kind 各由冻结名单上的 owner 恰定义一次；MCP 目录只取本模块与 platform', () => {
    expect(ownershipProblems(ownerFacts(units))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// ③ assembly

describe('RFC-672 ③ —— bootstrap 汇总一次、按 HEAD 顺序；路由挂载后登记', () => {
  const units = backendUnits(REPO_ROOT)
  const sitesOf = (name: string): string[] =>
    units.flatMap((unit) => calls(unit, name).map(() => unit.path)).sort()

  test('汇总与登记各只有一处调用；汇总文件是登记的组合根，HTTP 应用只从 bootstrap 取路由表', () => {
    expect(sitesOf('assembleMcpToolSurface')).toEqual([`${SRC}bootstrap/mcpToolContributions.ts`])
    expect(sitesOf('composeMcpToolSurface')).toEqual([`${SRC}bootstrap/daemonHttpComposition.ts`])
    expect(sitesOf('registerMcpToolSurface')).toEqual([`${SRC}bootstrap/httpApplication.ts`])
    expect(BOOTSTRAP_FILES as readonly string[]).toContain(
      `${SRC}bootstrap/mcpToolContributions.ts`,
    )
    for (const [file, taken] of [
      ['bootstrap/httpApplication.ts', ['@/bootstrap/httpRoutes']],
      ['bootstrap/httpRoutes.ts', []],
    ] as const)
      expect([
        file,
        specifiersOf(units.find((unit) => unit.path === `${SRC}${file}`)!).filter((specifier) =>
          /^(?:@\/bootstrap\/|\.)/.test(specifier),
        ),
      ]).toEqual([file, [...taken]])
  })

  test('各 owner 的 composition/mcp.ts 只转出本模块的 MCP 工厂、kind 与操作引用（8 个文件）', () => {
    const files = units.filter((unit) =>
      /\/src\/modules\/[^/]+\/composition\/mcp\.ts$/.test(unit.path),
    )
    expect(files).toHaveLength(8)
    expect(compositionMcpProblems(units)).toEqual([])
  })

  test('createComposedApp：mountApiRoutes → mountMcpTransport({ tools: deps.mcpTools }) → registerMcpToolSurface → 闭包检查', () => {
    expect(
      serverOrderProblems(
        readFileSync(resolve(REPO_ROOT, `${SRC}bootstrap/httpApplication.ts`), 'utf8'),
      ),
    ).toEqual([])
  })

  test('汇总后的工具与 kind 顺序 = 冻结名单；通用工具在末尾；每次汇总得到新的面', () => {
    const surface = composeMcpToolSurface()
    expect(surface.tools.map((tool) => tool.name)).toEqual(FIXTURE.tools.map((tool) => tool.name))
    expect(surface.tools.slice(-4).map((tool) => tool.name)).toEqual(GENERIC_TOOLS)
    expect(surface.kinds.map((entry) => entry.kind)).toEqual(KINDS)
    const again = composeMcpToolSurface()
    expect(again).not.toBe(surface)
    expect(again.tools.map((tool) => tool.binding)).toEqual(
      surface.tools.map((tool) => tool.binding),
    )
  })
})

/** ③ The order of the MCP steps inside `createComposedApp`. */
/**
 * Each owner's `composition/mcp.ts` only re-exports from its own module: its MCP factories and kind data
 * (`'../inbound/mcp/…'`; RFC-719 moved development-automation's out of `infrastructure/`) and the operation refs the
 * composition root hands to composite tools and the API docs (`'../inbound/http/operationRefs'`, knowledge-evolution
 * `'../inbound/operationRefs'`). No import,
 * no local code, nothing from another module: a composition file that bound a tool itself, or took another owner's refs,
 * would bypass the bootstrap assembly.
 */
function compositionMcpProblems(units: ReadonlyArray<SourceUnit>): string[] {
  const problems: string[] = []
  for (const unit of units) {
    if (!/\/src\/modules\/[^/]+\/composition\/mcp\.ts$/.test(unit.path)) continue
    for (const statement of unit.source.statements) {
      const specifier =
        ts.isExportDeclaration(statement) &&
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteral(statement.moduleSpecifier)
          ? statement.moduleSpecifier.text
          : null
      if (
        specifier === null ||
        !/^\.\.\/inbound\/(?:mcp\/[^/]+|(?:http\/)?operationRefs)$/.test(specifier)
      )
        problems.push(`${unit.path}: ${statement.getText(unit.source).split('\n')[0]}`)
    }
  }
  return problems
}

function serverOrderProblems(text: string): string[] {
  const unit = sourceUnit(`${SRC}bootstrap/httpApplication.ts`, text)
  const problems: string[] = []
  let app: ts.FunctionDeclaration | undefined
  for (const statement of unit.source.statements)
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === 'createComposedApp')
      app = statement
  if (app === undefined) return ['createComposedApp not found']
  const order: Array<{ name: string; at: number; node: ts.CallExpression }> = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node)
      if (
        name !== null &&
        [
          'mountApiRoutes',
          'mountMcpTransport',
          'registerMcpToolSurface',
          'assertOperationCatalogClosed',
        ].includes(name)
      )
        order.push({ name, at: node.getStart(unit.source), node })
    }
    node.forEachChild(visit)
  }
  visit(app)
  const names = order.sort((a, b) => a.at - b.at).map((entry) => entry.name)
  if (
    JSON.stringify(names) !==
    JSON.stringify([
      'mountApiRoutes',
      'mountMcpTransport',
      'registerMcpToolSurface',
      'assertOperationCatalogClosed',
    ])
  )
    problems.push(`order: ${names.join(' → ')}`)
  const transport = order.find((entry) => entry.name === 'mountMcpTransport')?.node
  const deps = transport?.arguments[1]
  const tools =
    deps !== undefined && ts.isObjectLiteralExpression(deps)
      ? deps.properties.find(
          (property) =>
            ts.isPropertyAssignment(property) &&
            ts.isIdentifier(property.name) &&
            property.name.text === 'tools',
        )
      : undefined
  if (
    tools === undefined ||
    !ts.isPropertyAssignment(tools) ||
    tools.initializer.getText(unit.source) !== 'deps.mcpTools'
  )
    problems.push('mountMcpTransport does not take deps.mcpTools')
  const registered = order.find((entry) => entry.name === 'registerMcpToolSurface')?.node
  if (registered?.arguments[0]?.getText(unit.source) !== 'deps.mcpTools')
    problems.push('registerMcpToolSurface does not take deps.mcpTools')
  return problems
}

// ---------------------------------------------------------------------------
// ④ byte-identical with HEAD

const SURFACE = composeMcpToolSurface()

function refById(id: OperationId): HttpOperationRef | undefined {
  for (const tool of SURFACE.tools)
    for (const ref of Object.values(tool.operations)) if (ref.id === id) return ref
  for (const entry of SURFACE.kinds)
    for (const ref of Object.values(entry.operations)) if (ref?.id === id) return ref
  return undefined
}

type Rpc = { status: number; body: unknown }
type Calls = Array<Record<string, unknown>>

function stubTransport(
  permissions: ReadonlyArray<Permission>,
  purpose: 'general' | 'mcp_only',
  state: { calls: Calls; flavour: 'ok' | 'error' },
): (method: string, params?: Record<string, unknown>) => Promise<Rpc> {
  const principal = Object.freeze({
    user: Object.freeze({ id: 'u-672', role: 'admin' as const }),
    source: 'pat' as const,
    permissions: new Set<Permission>(permissions),
    purpose,
  }) as unknown as McpPrincipal
  const app = new Hono()
  app.use('/api/*', async (c, next) => {
    c.set(REQUEST_PRINCIPAL_KEY as never, principal as never)
    await next()
  })
  mountMcpTransport(app, {
    work: createApplicationWork().work,
    tools: SURFACE,
    tokenCallAudit: {
      record: (record) => {
        state.calls.push({ audit: { ...record, actor: undefined } })
        return Promise.resolve(null)
      },
    },
    configuration: { read: () => ({ mcpSurfaceEnabled: true }) },
    operationInvokerFor:
      () =>
      async (operationId: OperationId, input: HttpOperationInput = {}) => {
        const ref = refById(operationId)
        state.calls.push({
          operationId,
          method: ref?.method ?? null,
          path: ref?.path ?? null,
          input,
        })
        if (state.flavour === 'error')
          return {
            status: 404,
            body: { ok: false, code: 'not-found', message: `no ${operationId}`, details: { x: 1 } },
          }
        return {
          status: 200,
          body: {
            id: 'r1',
            status: 'done',
            name: 'n1',
            items: [],
            rounds: [],
            versions: [],
            reviews: [],
            rows: [],
            inputs: [],
            definition: { inputs: [{ key: 'k1', kind: 'text' }] },
            nextCursor: null,
          },
          auditSnapshot: operationId.includes('delete') ? { snapshot: operationId } : undefined,
        }
      },
  })
  app.onError(errorHandler)
  return async (method, params = {}) => {
    const response = await app.request('/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    const text = await response.text()
    const line = text.split('\n').find((candidate) => candidate.startsWith('data: '))
    return { status: response.status, body: line === undefined ? text : JSON.parse(line.slice(6)) }
  }
}

const PERMISSION_SETS: Record<
  string,
  { permissions: ReadonlyArray<Permission>; purpose: 'general' | 'mcp_only' }
> = {
  full: { permissions: PERMISSIONS as ReadonlyArray<Permission>, purpose: 'general' },
  fullMcpOnly: { permissions: PERMISSIONS as ReadonlyArray<Permission>, purpose: 'mcp_only' },
  readOnly: { permissions: READ_POINTS, purpose: 'general' },
  narrowTasksExecute: { permissions: [...READ_POINTS, 'tasks:execute'], purpose: 'mcp_only' },
  fusionApprover: {
    permissions: [...READ_POINTS, 'skills:update', 'memory:update'],
    purpose: 'general',
  },
  workflowsCreateOnly: { permissions: ['workflows:create'], purpose: 'general' },
}

type JsonSchema = {
  type?: string | string[]
  enum?: unknown[]
  const?: unknown
  anyOf?: JsonSchema[]
  properties?: Record<string, JsonSchema>
  required?: string[]
}
const valueFor = (schema: JsonSchema | undefined): unknown => {
  if (schema === undefined) return 'v1'
  if (schema.const !== undefined) return schema.const
  if (schema.enum !== undefined) return schema.enum[0]
  if (schema.anyOf !== undefined) return valueFor(schema.anyOf[0])
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type
  if (type === 'number' || type === 'integer') return 1
  if (type === 'boolean') return true
  if (type === 'array') return []
  if (type === 'object') return {}
  return 'v1'
}

/** The probe's argument variants (HEAD recorded the same): schema-derived, plus every kind × method for the resource tools. */
function variantsFor(tools: ReadonlyArray<{ name: string; inputSchema: JsonSchema }>) {
  const out: Array<{ tool: string; args: Record<string, unknown> }> = []
  for (const tool of tools) {
    if (tool.name === 'describe_capabilities' || tool.name === 'describe_resource') {
      out.push({ tool: tool.name, args: tool.name === 'describe_resource' ? { kind: 'nope' } : {} })
      continue
    }
    if (tool.name === 'resource_read') {
      for (const kind of KINDS)
        for (const method of ['list', 'get', 'facets']) {
          out.push({ tool: tool.name, args: { kind, method, id: 'r1', query: { q: '1' } } })
          out.push({ tool: tool.name, args: { kind, method } })
        }
      continue
    }
    if (tool.name === 'resource_write') {
      for (const kind of KINDS)
        for (const method of ['create', 'update', 'delete']) {
          out.push({
            tool: tool.name,
            args: { kind, method, id: 'r1', confirm: 'n1', body: { a: 1 }, force: true },
          })
          out.push({ tool: tool.name, args: { kind, method, id: 'r1', confirm: 'n1' } })
          out.push({ tool: tool.name, args: { kind, method } })
        }
      continue
    }
    const all: Record<string, unknown> = {}
    for (const [name, schema] of Object.entries(tool.inputSchema.properties ?? {}))
      all[name] = valueFor(schema)
    out.push({ tool: tool.name, args: all })
    const required: Record<string, unknown> = {}
    for (const name of tool.inputSchema.required ?? [])
      required[name] = valueFor(tool.inputSchema.properties?.[name])
    out.push({ tool: tool.name, args: required })
    out.push({ tool: tool.name, args: {} })
  }
  return out
}

const textOf = (rpc: Rpc): string =>
  (rpc.body as { result: { content: Array<{ text: string }> } }).result.content[0]!.text
const normalizeTiming = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value).replace(/\\"waitedMs\\": \d+/g, '\\"waitedMs\\": 0'))
const sortedCases = (tools: ReadonlyArray<Record<string, unknown>>): unknown =>
  tools.map((tool) => {
    const binding = tool.binding as { kind: string; cases?: Array<{ selector: string }> }
    return binding.kind === 'mcp-parameterized'
      ? {
          ...tool,
          binding: {
            ...binding,
            cases: [...binding.cases!].sort((a, b) => a.selector.localeCompare(b.selector)),
          },
        }
      : tool
  })

describe('RFC-672 ④ —— MCP 线上与投影和 HEAD（71c91498）逐字节相同', () => {
  test('tools/list（6 组权限）与每个工具的条目、describe_capabilities 与 HEAD 相同', async () => {
    for (const [name, set] of Object.entries(PERMISSION_SETS)) {
      const rpc = stubTransport(set.permissions, set.purpose, { calls: [], flavour: 'ok' })
      const listed = (
        (await rpc('tools/list')).body as { result: { tools: Array<{ name: string }> } }
      ).result.tools
      expect([name, listed.map((tool) => tool.name)]).toEqual([
        name,
        FIXTURE.permissionSets[name]!.tools,
      ])
      const capabilities = await rpc('tools/call', { name: 'describe_capabilities', arguments: {} })
      expect([name, sha(textOf(capabilities))]).toEqual([
        name,
        FIXTURE.permissionSets[name]!.capabilities,
      ])
      if (name !== 'full') continue
      expect(listed.map((tool) => [tool.name, sha(tool)])).toEqual(
        FIXTURE.tools.map((tool) => [tool.name, tool.list]),
      )
    }
  })

  test('11 个 kind 的 describe_resource 与 HEAD 相同', async () => {
    const rpc = stubTransport(PERMISSIONS as ReadonlyArray<Permission>, 'general', {
      calls: [],
      flavour: 'ok',
    })
    const described: Array<[string, string]> = []
    for (const kind of KINDS)
      described.push([
        kind,
        sha(textOf(await rpc('tools/call', { name: 'describe_resource', arguments: { kind } }))),
      ])
    expect(described).toEqual(FIXTURE.kinds.map((entry) => [entry.kind, entry.describe]))
  })

  test('每个工具的分派矩阵（操作、方法、路径、输入、审计、结果文本）与 HEAD 相同', async () => {
    const state: { calls: Calls; flavour: 'ok' | 'error' } = { calls: [], flavour: 'ok' }
    const rpc = stubTransport(PERMISSIONS as ReadonlyArray<Permission>, 'general', state)
    const listed = (
      (await rpc('tools/list')).body as {
        result: { tools: Array<{ name: string; inputSchema: JsonSchema }> }
      }
    ).result.tools
    const variants = variantsFor(listed)
    expect(variants.length).toBeGreaterThan(300)
    const rows: Array<{ tool: string; row: unknown }> = []
    for (const flavour of ['ok', 'error'] as const) {
      state.flavour = flavour
      for (const { tool, args } of variants) {
        state.calls = []
        const result = await rpc('tools/call', { name: tool, arguments: args })
        rows.push({
          tool,
          row: { flavour, args, calls: state.calls, result: normalizeTiming(result) },
        })
      }
    }
    expect(
      FIXTURE.tools.map((tool) => [
        tool.name,
        sha(
          JSON.parse(
            JSON.stringify(rows.filter((row) => row.tool === tool.name).map((row) => row.row)),
          ),
        ),
      ]),
    ).toEqual(FIXTURE.tools.map((tool) => [tool.name, tool.dispatch]))
  }, 60_000)
})

// ---------------------------------------------------------------------------
// ④ projection and ⑤ registration (on an isolated catalog checkpoint)

const EMPTY_CATALOG: OperationCatalogTestCheckpoint = Object.freeze({
  declarationsById: [],
  declarationsByRoute: [],
  routeDerivedDeclarationIds: [],
  aliases: [],
  descriptors: [],
  routesById: [],
  routesByKey: [],
  tools: [],
  resources: [],
})

function surfaceRefs(surface: McpToolSurface): HttpOperationRef[] {
  const out = new Map<string, HttpOperationRef>()
  for (const tool of surface.tools)
    for (const ref of Object.values(tool.operations)) out.set(ref.id, ref)
  for (const entry of surface.kinds)
    for (const ref of Object.values(entry.operations)) if (ref !== undefined) out.set(ref.id, ref)
  return [...out.values()]
}

const declareAll = (surface: McpToolSurface, skip?: string): void => {
  for (const ref of surfaceRefs(surface))
    if (ref.id !== skip) declareHttpOperation({ id: ref.id, method: ref.method, path: ref.path })
}

let saved: OperationCatalogTestCheckpoint | undefined
beforeEach(() => {
  saved = captureOperationCatalogForTests()
  restoreOperationCatalogForTests(EMPTY_CATALOG)
})
afterEach(() => {
  if (saved !== undefined) restoreOperationCatalogForTests(saved)
})

describe('RFC-672 ④⑤ —— 登记：投影与 HEAD 相同；引用与权限对照目录', () => {
  test('登记后的工具与资源投影 = HEAD（参数化 case 按集合）', () => {
    const surface = composeMcpToolSurface()
    declareAll(surface)
    registerMcpToolSurface(surface)
    expect(sha(JSON.parse(JSON.stringify(sortedCases(allOperationTools() as never))))).toBe(
      FIXTURE.projection.tools,
    )
    expect(sha(JSON.parse(JSON.stringify(allOperationResources())))).toBe(
      FIXTURE.projection.resources,
    )
  })

  test('引用与目录声明的方法 / 路径不符、或未声明，登记即抛', () => {
    const surface = composeMcpToolSurface()
    const taskGet = surfaceRefs(surface).find((ref) => ref.id === 'task-execution.get-task.v1')!
    declareAll(surface, taskGet.id)
    declareHttpOperation({ id: taskGet.id, method: 'GET', path: '/api/tasks/:id/elsewhere' })
    expect(() => registerMcpToolSurface(surface)).toThrow(
      /task-execution\.get-task\.v1' is declared as GET/,
    )
    restoreOperationCatalogForTests(EMPTY_CATALOG)
    declareAll(surface, taskGet.id)
    expect(() => registerMcpToolSurface(surface)).toThrow(OperationCatalogError)
    expect(allOperationTools()).toEqual([])
  })

  test('kind 写操作的路由不要求 <域>:<动词>、读操作的路由要求读以外的点，登记即抛', () => {
    const surface = composeMcpToolSurface()
    declareAll(surface)
    const project = (id: string, permissions: Permission[]): void => {
      const ref = surfaceRefs(surface).find((candidate) => candidate.id === id)!
      registerHttpOperationProjection({
        method: ref.method,
        path: ref.path,
        permissions,
        tokenAccess: 'allow',
        summary: 'probe',
      })
    }
    project('source-control.update-repo-group.v1', ['repos:update'])
    project('memory.list-memories.v1', ['memory:read'])
    registerMcpToolSurface(surface)
    project('source-control.create-repo-group.v1', ['repos:update'])
    expect(() => registerMcpToolSurface(surface)).toThrow(/repo-groups:create/)
    restoreOperationCatalogForTests(EMPTY_CATALOG)
    declareAll(surface)
    project('agent-catalog.list-agents.v1', ['agents:create'])
    expect(() => registerMcpToolSurface(surface)).toThrow(/agents:list/)
  })

  test('defineMcpTool 与 assembleMcpToolSurface 拒绝坏形状', () => {
    const a = httpOperationRef({
      id: 'rfc672-probe.read-a.v1',
      method: 'GET',
      path: '/api/rfc672-a',
    })
    const b = httpOperationRef({
      id: 'rfc672-probe.read-b.v1',
      method: 'GET',
      path: '/api/rfc672-b',
    })
    const spec = {
      name: 'rfc672_probe',
      title: 't',
      description: 'd',
      permissions: [],
      inputSchema: {},
      handler: async () => null,
    } as const
    expect(() => defineMcpTool({ ...spec, binding: 'direct', operations: { a, b } })).toThrow(
      /exactly one operation/,
    )
    expect(() => defineMcpTool({ ...spec, binding: 'composite', operations: {} })).toThrow()
    const tool = defineMcpTool({ ...spec, binding: 'composite', operations: { a, b } })
    expect(tool.binding as unknown).toEqual({
      kind: 'mcp-composite',
      toolName: 'rfc672_probe',
      dependencies: ['rfc672-probe.read-a.v1', 'rfc672-probe.read-b.v1'],
    })
    const wording: McpGenericToolWording = {
      resourceRead: { description: 'd', method: 'm', query: 'q' },
      resourceWrite: { force: 'f' },
      describeResource: { description: 'd' },
      describeCapabilities: { description: 'd' },
    }
    const kind: McpResourceKindDef = { kind: 'probes', operations: { list: a } }
    expect(() => assembleMcpToolSurface({ tools: [tool, tool], kinds: [kind], wording })).toThrow(
      /duplicate MCP tool/,
    )
    expect(() => assembleMcpToolSurface({ tools: [tool], kinds: [kind, kind], wording })).toThrow(
      /declared twice/,
    )
    expect(() => assembleMcpToolSurface({ tools: [tool], kinds: [], wording })).toThrow(
      /at least one/,
    )
    const renamed = { ...tool, name: 'resource_read' } as McpToolDef
    expect(() => assembleMcpToolSurface({ tools: [renamed], kinds: [kind], wording })).toThrow()
    const surface = assembleMcpToolSurface({ tools: [tool], kinds: [kind], wording })
    expect(surface.tools.map((entry) => entry.name)).toEqual(['rfc672_probe', ...GENERIC_TOOLS])
  })
})

// ---------------------------------------------------------------------------
// ⑥ the source criteria recognize fabricated violations

describe('RFC-672 ⑥ —— 判据负对照', () => {
  const unit = (path: string, lines: string[]): SourceUnit => sourceUnit(path, lines.join('\n'))

  test('① 认得出工具名、操作 id、/api/、kind（含模板）、shared 值导入、模块导入、加载期调用、可变态、reset 导出', () => {
    const fabricated = unit(`${SRC}platform/mcp/tools.ts`, [
      "import { CreateAgentSchema, type MatrixResource } from '@agent-workflow/shared'",
      "import type { Permission } from '@agent-workflow/shared'",
      "import { x } from '@/modules/memory/composition/mcp'",
      "import { registerMcpOperationProjection } from '@/platform/operations/catalog'",
      "const a = 'launch_task'",
      "const b = 'task-execution.get-task.v1'",
      "const c = 'mcp.describe-resource.v1'",
      "const d = '/api/tasks'",
      "const d2 = '/api/mcp'",
      'const e = `kind ${x} or repo-groups`',
      "const f = 'see describe_resource and describe_capabilities'",
      "const s = new Set(['awaiting_human'])",
      'let g = 1',
      'registerMcpOperationProjection([], [])',
      'export function resetMcpToolsForTests(): void {}',
      'export function ok(): void { registerMcpOperationProjection([], []) }',
    ])
    expect(platformMcpProblems([fabricated])).toEqual(
      [
        `${SRC}platform/mcp/tools.ts:1 imports shared type 'MatrixResource'`,
        `${SRC}platform/mcp/tools.ts:1 imports shared value 'CreateAgentSchema'`,
        `${SRC}platform/mcp/tools.ts:3 imports module @/modules/memory/composition/mcp`,
        `${SRC}platform/mcp/tools.ts:5 names business tool 'launch_task'`,
        `${SRC}platform/mcp/tools.ts:6 names operation 'task-execution.get-task.v1'`,
        `${SRC}platform/mcp/tools.ts:8 names an /api/ path`,
        `${SRC}platform/mcp/tools.ts:12 names task status 'awaiting_human'`,
        `${SRC}platform/mcp/tools.ts:10 names resource kind 'repo-groups'`,
        `${SRC}platform/mcp/tools.ts:13 declares module-level mutable state`,
        `${SRC}platform/mcp/tools.ts:14 calls registerMcpOperationProjection at load time`,
        `${SRC}platform/mcp/tools.ts:14 runs code at load time`,
        `${SRC}platform/mcp/tools.ts:15 exports reset hook resetMcpToolsForTests`,
      ].sort(),
    )
  })

  test('② 认得出平台内定义、重复定义、错 owner、跨模块取用、构造引用、方法 / 路径 / 操作 id 字面量、错位的 kind', () => {
    const facts = ownerFacts([
      unit(`${SRC}platform/mcp/tools.ts`, ["defineMcpTool({ name: 'get_task' })"]),
      unit(`${SRC}modules/task-execution/inbound/mcp/taskTools.ts`, [
        "import { WORKFLOW_OPERATION_REFS } from '@/modules/resource-catalog/inbound/http/operationRefs'",
        "import { FUSION_OPERATION_REFS } from '@/modules/knowledge-evolution/public/operations'",
        "import { TASK_OPERATION_REFS } from '../../../collaboration/inbound/http/operationRefs'",
        "defineMcpTool({ name: 'get_task' })",
        "defineMcpTool({ name: 'list_fusions' })",
        "const ref = httpOperationRef({ id: 'task-execution.x.v1', method: 'GET', path: '/api/x' })",
      ]),
      unit(`${SRC}modules/memory/inbound/mcp/other.ts`, [
        "const k = { kind: 'memory', operations: MEMORY_OPERATION_REFS }",
      ]),
    ])
    const problems = ownershipProblems(facts)
    for (const expected of [
      'get_task: defined 2 times',
      `list_fusions: defined in ${SRC}modules/task-execution/inbound/mcp/taskTools.ts, not by knowledge-evolution`,
      `${SRC}modules/task-execution/inbound/mcp/taskTools.ts imports @/modules/resource-catalog/inbound/http/operationRefs`,
      `${SRC}modules/task-execution/inbound/mcp/taskTools.ts imports @/modules/knowledge-evolution/public/operations`,
      `${SRC}modules/task-execution/inbound/mcp/taskTools.ts imports ../../../collaboration/inbound/http/operationRefs`,
      `${SRC}modules/task-execution/inbound/mcp/taskTools.ts constructs an operation ref`,
      `${SRC}modules/task-execution/inbound/mcp/taskTools.ts:6 names operation 'task-execution.x.v1'`,
      `${SRC}modules/task-execution/inbound/mcp/taskTools.ts:6 names path /api/x`,
      `${SRC}modules/task-execution/inbound/mcp/taskTools.ts selects HTTP method GET`,
      `kind memory: defined in ${SRC}modules/memory/inbound/mcp/other.ts, not by memory`,
    ])
      expect(problems).toContain(expected)
  })

  test('③ 认得出调错顺序、漏给 tools、登记别的面', () => {
    const server = readFileSync(resolve(REPO_ROOT, `${SRC}bootstrap/httpApplication.ts`), 'utf8')
    const registerLine = '      registerMcpToolSurface(deps.mcpTools)\n'
    expect(server).toContain(registerLine)
    const moved = server
      .replace(registerLine, '')
      .replace(
        '      mountApiRoutes(app, deps)\n',
        `${registerLine}      mountApiRoutes(app, deps)\n`,
      )
    expect(serverOrderProblems(moved)[0]).toMatch(/^order: registerMcpToolSurface → mountApiRoutes/)
    expect(serverOrderProblems(server.replace('tools: deps.mcpTools,', 'tools: other,'))).toEqual([
      'mountMcpTransport does not take deps.mcpTools',
    ])
    expect(
      serverOrderProblems(server.replace(registerLine, '      registerMcpToolSurface(other)\n')),
    ).toEqual(['registerMcpToolSurface does not take deps.mcpTools'])
  })

  test('③ 认得出 composition/mcp.ts 里的导入、本地绑定与他模块转出', () => {
    const forged = (text: string) =>
      sourceUnit(`${SRC}modules/task-execution/composition/mcp.ts`, text)
    expect(
      compositionMcpProblems([
        forged("export { createTaskExecutionMcpTools } from '../inbound/mcp/taskTools'\n"),
      ]),
    ).toEqual([])
    expect(
      compositionMcpProblems([
        forged(
          "import { WORKFLOW_OPERATION_REFS } from '@/modules/resource-catalog/inbound/http/operationRefs'\n" +
            'export const launch = WORKFLOW_OPERATION_REFS\n',
        ),
      ]),
    ).toHaveLength(2)
    expect(
      compositionMcpProblems([
        forged(
          "export { WORKFLOW_OPERATION_REFS } from '../../resource-catalog/inbound/http/operationRefs'\n",
        ),
      ]),
    ).toHaveLength(1)
  })
})
