// RFC-652 — 技能启动复核改为挂在会话数据库句柄上的实例（RFC-294 S14 第十五步）。
//
// 为什么存在：启动复核的文件曾持模块级的已复核集合与启用开关，同一进程里的多个会话 / 用例共用一份；单例普查只看顶层
// `let` 与具名写函数，看不见 `const` 集合与 `mark*` / `activate*` 写函数。RFC-652 把它改成 bootstrap 每会话构造、挂在会话数据库句柄上
// 的实例。锁四件事：
// ① 判定可用的、挂到句柄上的、做复核的三个文件（RFC-738 分开）顶层没有任何可变状态（直接判定：顶层 `let` / `var`、可变初值的 `const`、顶层赋值与写模块级绑定的函数），
//    单例判据在这三个文件上为空，账本 pending 为空。
// ② 生产代码里构造与挂载只在 `bootstrap/daemonApplication.ts` 各一处；模块经 composition 转出，bootstrap 不取 infrastructure。
// ③ 行为（双引擎）：两个句柄各挂各的互不相扰；没挂的句柄不设闸、标记忽略、启用报错；事务取到外层句柄的实例；卸下只撤自己。
// ④ 负对照：① ② 的判据认得出伪造的违例。
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { mutableSingletons } from './architecture/architectureReport'
import { backendUnits, sourceUnit, type SourceUnit } from './architecture/census'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { runBootSnapshotReverify } from '@/modules/resource-catalog/infrastructure/skills/skillBootReverify'
import {
  attachSkillBootAvailability,
  skillBootAvailabilityOf,
} from '@/modules/resource-catalog/infrastructure/skills/skillBootAvailability'
import { createSkillBootAvailability } from '@/modules/resource-catalog/domain/skills/skillBootAvailability'
import { describeEachProvider } from './helpers/eachProvider'
import { gateIsOn, isVerified } from './helpers/skillBootAvailability'
import { createFileSkillContentBinding } from '@/modules/resource-catalog/infrastructure/local/fileSkillContentBinding'

const REPO = resolve(import.meta.dir, '../../..')
const SRC = 'packages/backend/src/'
const CATALOG = `${SRC}modules/resource-catalog/`
const ATTACHMENT = `${CATALOG}infrastructure/skills/skillBootAvailability.ts`
const TARGETS = [
  `${CATALOG}domain/skills/skillBootAvailability.ts`,
  ATTACHMENT,
  `${CATALOG}infrastructure/skills/skillBootReverify.ts`,
]
const CORPUS_TIMEOUT = 60_000
/** Top-level `const` initialisers that cannot hold mutable state. */
const IMMUTABLE_CALLEES = new Set(['createLogger', 'Symbol', 'Object.freeze', 'databaseStateKey'])
/** ② the only production construction and attachment. */
const ALLOWED_CALLS = [
  `${SRC}bootstrap/daemonApplication.ts|attachSkillBootAvailability`,
  `${SRC}bootstrap/daemonApplication.ts|createSkillBootAvailability`,
]

/** ① every piece of module-level mutable state in one source unit. */
function moduleState(unit: SourceUnit): string[] {
  const out: string[] = []
  const topLevel = new Set<string>()
  for (const statement of unit.source.statements) {
    if (ts.isVariableStatement(statement)) {
      const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
      for (const declaration of statement.declarationList.declarations) {
        const name = declaration.name.getText(unit.source)
        topLevel.add(name)
        if (!isConst) {
          out.push(`top-level let/var:${name}`)
          continue
        }
        const init = declaration.initializer
        const callee =
          init !== undefined && ts.isCallExpression(init)
            ? init.expression.getText(unit.source)
            : undefined
        if (init === undefined || callee === undefined || !IMMUTABLE_CALLEES.has(callee))
          out.push(`mutable const:${name}`)
        // `Object.freeze` only freezes the top level: a container inside it is still module state.
        else if (callee === 'Object.freeze' && holdsMutableContainer(init))
          out.push(`mutable const:${name}`)
      }
    } else if (ts.isExpressionStatement(statement)) {
      out.push(`top-level statement:${statement.getText(unit.source).slice(0, 40)}`)
    }
  }
  // Writes of module-level bindings from inside any function (`x = …`, `x.add(…)`, `x.set(…)`, `x.clear()`).
  const visit = (node: ts.Node, depth: number): void => {
    if (depth > 0) {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        topLevel.has(rootName(node.left) ?? '')
      )
        out.push(`writes module binding:${rootName(node.left)!}`)
      if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken ||
          node.operator === ts.SyntaxKind.MinusMinusToken) &&
        topLevel.has(rootName(node.operand) ?? '')
      )
        out.push(`writes module binding:${rootName(node.operand)!}`)
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        topLevel.has(rootName(node.expression.expression) ?? '') &&
        ['add', 'set', 'delete', 'clear', 'push', 'splice'].includes(node.expression.name.text)
      )
        out.push(`mutates module binding:${rootName(node.expression.expression)!}`)
    }
    const nested = ts.isFunctionLike(node) ? depth + 1 : depth
    ts.forEachChild(node, (child) => visit(child, nested))
  }
  visit(unit.source, 0)
  return [...new Set(out)].sort()
}

/** The root identifier of an access chain (`a`, `a.b.c`, `a[0].b`), or undefined. */
function rootName(node: ts.Expression): string | undefined {
  let current: ts.Expression = node
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
    current = current.expression
  return ts.isIdentifier(current) ? current.text : undefined
}

/** Whether an expression holds a mutable container (`new Set / Map / WeakMap / WeakSet`, an array literal). */
function holdsMutableContainer(node: ts.Node): boolean {
  if (ts.isArrayLiteralExpression(node)) return true
  if (
    ts.isNewExpression(node) &&
    ['Set', 'Map', 'WeakMap', 'WeakSet'].includes(node.expression.getText())
  )
    return true
  return (
    ts.forEachChild(node, (child) => (holdsMutableContainer(child) ? true : undefined)) ?? false
  )
}

/** ① the per-database state key must stay module-private. */
function exportedStateKey(unit: SourceUnit): string[] {
  return unit.source.statements.flatMap((statement) =>
    ts.isVariableStatement(statement) &&
    statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true
      ? statement.declarationList.declarations
          .map((declaration) => declaration.name.getText(unit.source))
          .filter((name) => /State$/.test(name))
      : [],
  )
}

/** ② the attach precedes the first module composition in the daemon application. */
function attachPrecedesComposition(text: string): boolean {
  const attach = text.indexOf('attachSkillBootAvailability(input.db')
  const content = text.indexOf('input.skillContent(session)')
  const catalog = text.indexOf('composeDaemonResourceCatalogModules({')
  return attach >= 0 && content >= 0 && catalog >= 0 && attach < content && attach < catalog
}

/** ② every production call of the constructor or the attach outside the allowed sites. */
function constructionCalls(units: readonly SourceUnit[]): string[] {
  const out: string[] = []
  for (const unit of units) {
    if (!unit.path.startsWith(SRC)) continue
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        ['attachSkillBootAvailability', 'createSkillBootAvailability'].includes(
          node.expression.text,
        )
      )
        out.push(`${unit.path}|${node.expression.text}`)
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
  }
  return out.sort()
}

/** ② bootstrap files that import Resource Catalog's infrastructure for this. */
function bootstrapInfrastructureImports(units: readonly SourceUnit[]): string[] {
  return units
    .filter(
      (unit) =>
        unit.path.startsWith(`${SRC}bootstrap/`) &&
        /modules\/resource-catalog\/(?:infrastructure|domain)\/skills\/skillBoot/.test(unit.text),
    )
    .map((unit) => unit.path)
    .sort()
}

describe('RFC-652 ① ② 源码', () => {
  test(
    '技能启动复核的三个文件没有模块级可变状态；构造与挂载只在 daemon 应用各一处',
    () => {
      const units = backendUnits(REPO)
      expect(units.length).toBeGreaterThanOrEqual(3000)
      const targets = TARGETS.map((path) => units.find((unit) => unit.path === path)!)
      expect(targets.map((unit) => unit?.path)).toEqual(TARGETS)
      for (const target of targets) {
        expect([target.path, moduleState(target)]).toEqual([target.path, []])
        expect([target.path, mutableSingletons([target])]).toEqual([target.path, []])
        expect([target.path, exportedStateKey(target)]).toEqual([target.path, []])
      }
      const ledger = JSON.parse(
        readFileSync(resolve(REPO, 'architecture/module-singleton-exceptions.json'), 'utf8'),
      ) as { pending: readonly { readonly file: string; readonly family?: string }[] }
      // RFC-673 widened the census and listed live service state of other files as pending; none is in these files.
      expect(
        ledger.pending.filter(
          (entry) => TARGETS.includes(entry.file) || entry.family === 'skill-boot-reverify',
        ),
      ).toEqual([])
      expect(constructionCalls(units)).toEqual(ALLOWED_CALLS)
      expect(bootstrapInfrastructureImports(units)).toEqual([])
      const daemon = units.find((unit) => unit.path === `${SRC}bootstrap/daemonApplication.ts`)
      expect(daemon !== undefined && attachPrecedesComposition(daemon.text)).toBe(true)
      // The composed application's own instance is exercised by the cases that activate the gate on an application's
      // handle (rfc370-m0, rfc370-skill-content-root-bindings): an unattached handle would throw there.
    },
    CORPUS_TIMEOUT,
  )
})

describe('RFC-652 ④ 负对照', () => {
  test('模块状态判据认出顶层 let、可变 const 与写模块级绑定的函数，放过不可变的常量', () => {
    const unit = sourceUnit(
      ATTACHMENT,
      [
        "const log = createLogger('x')",
        "const key = databaseStateKey(() => ({ value: 'a' }))",
        'const verified = new Set<string>()',
        'let active = false',
        'export function markVerified(id: string) { verified.add(id) }',
        'export function activate() { verified.clear(); active = true }',
      ].join('\n'),
    )
    expect(moduleState(unit)).toEqual([
      'mutable const:verified',
      'mutates module binding:verified',
      'top-level let/var:active',
      'writes module binding:active',
    ])
  })

  test('冻结里的容器、属性链上的写、自增减、导出的状态键与挂载顺序都认得出', () => {
    const frozen = sourceUnit(
      ATTACHMENT,
      [
        'const state = Object.freeze({ verified: new Set<string>(), flag: { active: false } })',
        'export function mark(id: string) { state.verified.add(id) }',
        'export function activate() { state.flag.active = true }',
        'const counter = Object.freeze({ n: 0 })',
        'export function bump() { counter.n++ }',
        'export const skillBootAvailabilityState = databaseStateKey(() => ({}))',
      ].join('\n'),
    )
    expect(moduleState(frozen)).toEqual([
      'mutable const:state',
      'mutates module binding:state',
      'writes module binding:counter',
      'writes module binding:state',
    ])
    expect(exportedStateKey(frozen)).toEqual(['skillBootAvailabilityState'])
    expect(
      attachPrecedesComposition(
        'input.skillContent(session)\ncomposeDaemonResourceCatalogModules({\nattachSkillBootAvailability(input.db, x)',
      ),
    ).toBe(false)
    expect(
      attachPrecedesComposition(
        'attachSkillBootAvailability(input.db, x)\ninput.skillContent(session)\ncomposeDaemonResourceCatalogModules({',
      ),
    ).toBe(true)
  })

  test('构造与挂载出现在 bootstrap 之外会被认出', () => {
    const units = [
      sourceUnit(
        `${SRC}modules/resource-catalog/composition/x.ts`,
        'attachSkillBootAvailability(db, createSkillBootAvailability())\n',
      ),
      sourceUnit(
        `${SRC}bootstrap/x.ts`,
        "import { createSkillBootAvailability } from '@/modules/resource-catalog/domain/skills/skillBootAvailability'\n",
      ),
    ]
    expect(constructionCalls(units)).toEqual([
      `${SRC}modules/resource-catalog/composition/x.ts|attachSkillBootAvailability`,
      `${SRC}modules/resource-catalog/composition/x.ts|createSkillBootAvailability`,
    ])
    expect(bootstrapInfrastructureImports(units)).toEqual([`${SRC}bootstrap/x.ts`])
  })
})

describeEachProvider(
  'RFC-652 ③ 行为：实例挂在会话数据库句柄上',
  (harness) => {
    const detaches: Array<() => void> = []
    afterEach(() => {
      for (const detach of detaches.splice(0)) detach()
    })

    test('没挂实例的句柄不设闸、标记忽略、启用报错', () => {
      const unattached = skillBootAvailabilityOf(harness.database(1).db)
      expect(gateIsOn(unattached)).toBe(false)
      unattached.markVerified('s1')
      expect(unattached.isAvailable({ id: 's1', versionState: 'quarantined' })).toBe(true)
      expect(unattached.isInjectable({ id: 's1', sourceKind: 'managed' })).toBe(true)
      expect(() => unattached.activate()).toThrow('skill-boot-availability-unattached')
    })

    test('两个句柄各挂各的实例，互不相扰；事务取到外层句柄的实例', async () => {
      const first = createSkillBootAvailability()
      const second = createSkillBootAvailability()
      detaches.push(attachSkillBootAvailability(harness.database(0).db, first))
      detaches.push(attachSkillBootAvailability(harness.database(1).db, second))
      expect(skillBootAvailabilityOf(harness.database(0).db)).toBe(first)
      expect(skillBootAvailabilityOf(harness.database(1).db)).toBe(second)
      first.activate()
      expect(gateIsOn(second)).toBe(false)
      expect(second.isAvailable({ id: 's2', versionState: 'quarantined' })).toBe(true)
      second.activate()
      first.markVerified('s1')
      expect(first.isAvailable({ id: 's1', versionState: 'snapshot-authoritative' })).toBe(true)
      expect(first.isAvailable({ id: 's2', versionState: 'snapshot-authoritative' })).toBe(false)
      expect(isVerified(second, 's1')).toBe(false)
      const seen = await databaseSessionFor(harness.database(0).db).transaction(async (tx) =>
        skillBootAvailabilityOf(tx),
      )
      expect(seen).toBe(first)
      // activate() clears, as the boot step does.
      first.activate()
      expect(isVerified(first, 's1')).toBe(false)
    })

    test('后台复核只启用、不清空：闸门一步之后打的标记在复核后仍在（设计门阻断项的回归锁）', async () => {
      const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc652-'))
      try {
        const availability = createSkillBootAvailability()
        detaches.push(attachSkillBootAvailability(harness.database(0).db, availability))
        availability.activate()
        // A skill marked after the gate step (an HTTP write, a resumed intent) that the scan will not re-mark.
        availability.markVerified('marked-after-the-gate')
        await runBootSnapshotReverify(
          harness.database(0).db,
          createFileSkillContentBinding(harness.database(0).db, appHome),
        )
        expect(gateIsOn(availability)).toBe(true)
        expect(isVerified(availability, 'marked-after-the-gate')).toBe(true)
      } finally {
        rmSync(appHome, { recursive: true, force: true })
      }
    })

    test('没挂实例的句柄上复核以 skill-boot-availability-unattached 拒绝', async () => {
      const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc652-'))
      try {
        await expect(
          runBootSnapshotReverify(
            harness.database(1).db,
            createFileSkillContentBinding(harness.database(1).db, appHome),
          ),
        ).rejects.toThrow('skill-boot-availability-unattached')
      } finally {
        rmSync(appHome, { recursive: true, force: true })
      }
    })

    test('卸下只撤自己挂的实例', () => {
      const old = createSkillBootAvailability()
      const replacement = createSkillBootAvailability()
      const detachOld = attachSkillBootAvailability(harness.database(0).db, old)
      detaches.push(attachSkillBootAvailability(harness.database(0).db, replacement))
      detachOld()
      expect(skillBootAvailabilityOf(harness.database(0).db)).toBe(replacement)
    })
  },
  { databaseCount: 2 },
)
