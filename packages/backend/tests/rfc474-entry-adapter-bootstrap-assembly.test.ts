// RFC-474 — 入口适配器经 bootstrap 装配：CLI 命令、路由挂载与首启示例不再直取模块内部（RFC-294 W9-D 第二十一步）。
//
// 锁五件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过；workflow 的路径过滤由 `ci-workflow-path-filters` 查，
//    文档的相对链接由 CI 的链接检查查。
// ② 三个 CLI 文件与五个入口文件取模块内部由 census 的 `R1` 全仓判定。
// ③ 路由：knowledge-evolution `composition/routes` 恰好转出两个挂载、与 inbound 的是同一函数；`bootstrap/httpRoutes.ts` 从它取。
// ④ 命令装配：`main.ts` 把 bootstrap 组装的依赖交给 config / migration-report，doctor 分支取 bootstrap 的 `runDoctorCommand()`；三个 CLI
//    文件不取任何 `@/modules/`；Doctor composition 交出的 `formatDoctor` 与 domain 的是同一函数；development-automation 的一次读取先读完旧行再取
//    时间，给人看的那份就是 `printMigrationReport`（RFC-739；库按原样打开、用完关上由 `rfc395-af1-cli-selection` 看着）。
// ⑤ 首启示例：给一次、哪天给归 system-operations `application/demoContent.ts`（RFC-739 从装配根迁来）；development-automation `public/types` 转出示例参与方与代码
//    历史重建回执的类型（RFC-453 退役的 `public/participants.ts` 随目录一起不在）；`daemonApplication` 的
//    `demo-seed` 启动步骤体内组装完成标记并作为 `completion` 传入（每次启动调用时选，不在模块加载时选）。
// 行为由既有用例覆盖（都改为走注入）：`cli`、`rfc370-cli-configuration-bindings`、doctor 族、`rfc395-af1-cli-selection`、`rfc307-demo-seed`、
// `rfc370-installation-seed-completion`、`rfc395-demo-template-only`、`rfc349-fusion-route-provider`。
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { bootImplementation } from './helpers/daemonProgramSource'
import * as keRoutes from '@/modules/knowledge-evolution/composition/routes'
import { mountFusionRoutes } from '@/modules/knowledge-evolution/inbound/http/fusionRoutes'
import { mountSkillProvenanceRoutes } from '@/modules/knowledge-evolution/inbound/http/skillProvenanceRoutes'
import { formatDoctor as compositionFormatDoctor } from '@/modules/system-operations/composition/doctorDiagnostics'
import { formatDoctor } from '@/modules/system-operations/domain/doctorDiagnostics'
import { readLegacyAssets } from '@/modules/development-automation/application/legacyAssetReading'
import { printMigrationReport } from '@/modules/development-automation/application/migrationAnalyzer'
const SRC = resolve(import.meta.dir, '..', 'src')
const read = (path: string) => readFileSync(join(SRC, path), 'utf8')
/** Source text with whitespace and trailing commas removed, so the locks below do not depend on line wrapping. */
const compact = (text: string) => text.replace(/\s+/g, '').replace(/,\)/g, ')').replace(/,\}/g, '}')

/** Every module specifier a file references: static (incl. empty `import {}`), side-effect, re-export, type, dynamic, require. */
const specifiersIn = (text: string) =>
  ts.preProcessFile(text, true, true).importedFiles.map((file) => file.fileName)

/** The module specifier the static or destructured dynamic `await import(...)` that binds `name` comes from (or null). */
function sourceOfName(path: string, text: string, name: string): string | null {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    const named = statement.importClause?.namedBindings
    if (named !== undefined && ts.isNamedImports(named))
      if (named.elements.some((element) => element.name.text === name))
        return statement.moduleSpecifier.text
  }
  const importCallSpecifier = (expr: ts.Expression): string | null => {
    let cur = expr
    while (ts.isAwaitExpression(cur) || ts.isParenthesizedExpression(cur)) cur = cur.expression
    if (
      ts.isCallExpression(cur) &&
      cur.expression.kind === ts.SyntaxKind.ImportKeyword &&
      cur.arguments.length >= 1 &&
      ts.isStringLiteral(cur.arguments[0]!)
    ) {
      return cur.arguments[0]!.text
    }
    return null
  }
  const objectPatternBinds = (pattern: ts.ObjectBindingPattern, target: string): boolean =>
    pattern.elements.some((el) => ts.isIdentifier(el.name) && el.name.text === target)

  let dynamicMatch: string | null = null
  const visit = (node: ts.Node) => {
    if (dynamicMatch !== null) return
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isObjectBindingPattern(node.name) && objectPatternBinds(node.name, name)) {
        const spec = importCallSpecifier(node.initializer)
        if (spec !== null) {
          dynamicMatch = spec
          return
        }
      } else if (ts.isArrayBindingPattern(node.name)) {
        let init = node.initializer
        while (ts.isAwaitExpression(init) || ts.isParenthesizedExpression(init))
          init = init.expression
        if (
          ts.isCallExpression(init) &&
          ts.isPropertyAccessExpression(init.expression) &&
          ts.isIdentifier(init.expression.expression) &&
          init.expression.expression.text === 'Promise' &&
          init.expression.name.text === 'all' &&
          init.arguments.length === 1 &&
          ts.isArrayLiteralExpression(init.arguments[0]!)
        ) {
          const argElems = init.arguments[0]!.elements
          node.name.elements.forEach((binding, index) => {
            if (
              dynamicMatch === null &&
              ts.isBindingElement(binding) &&
              ts.isObjectBindingPattern(binding.name) &&
              objectPatternBinds(binding.name, name) &&
              index < argElems.length
            ) {
              const spec = importCallSpecifier(argElems[index]!)
              if (spec !== null) dynamicMatch = spec
            }
          })
          if (dynamicMatch !== null) return
        }
      }
    }
    node.forEachChild(visit)
  }
  visit(source)
  return dynamicMatch
}

/** Names a file re-exports (`export { … } from` / `export type { … } from`), sorted. */
function reExportedNames(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  return source.statements
    .flatMap((statement) =>
      ts.isExportDeclaration(statement) &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements.map((element) => element.name.text)
        : [],
    )
    .sort()
}

/** The text of one `case '<label>':` clause of the command switch in `main.ts`, whitespace removed. */
function mainCase(label: string): string {
  const source = ts.createSourceFile('main.ts', read('main.ts'), ts.ScriptTarget.Latest, true)
  const found: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isCaseClause(node) &&
      ts.isStringLiteral(node.expression) &&
      node.expression.text === label
    )
      found.push(compact(node.getText(source)))
    node.forEachChild(visit)
  }
  visit(source)
  expect([label, found.length]).toEqual([label, 1])
  return found[0]!
}

describe('RFC-474 —— 五个入口不再取模块内部', () => {
  test('两个 CLI 文件不取任何 @/modules/ 内部', () => {
    for (const path of ['cli/config-cli.ts', 'cli/migrationReport.ts'])
      expect([path, specifiersIn(read(path)).filter((s) => s.startsWith('@/modules/'))]).toEqual([
        path,
        [],
      ])
  })
})

describe('RFC-474 —— 路由挂载经 knowledge-evolution composition', () => {
  test('composition/routes 恰好转出两个挂载，与 inbound 的是同一函数', () => {
    const path = 'modules/knowledge-evolution/composition/routes.ts'
    expect(reExportedNames(path, read(path))).toEqual([
      'mountFusionRoutes',
      'mountSkillProvenanceRoutes',
    ])
    expect(keRoutes.mountFusionRoutes).toBe(mountFusionRoutes)
    expect(keRoutes.mountSkillProvenanceRoutes).toBe(mountSkillProvenanceRoutes)
  })

  test('bootstrap/httpRoutes.ts 从 composition/routes 取两个挂载', () => {
    for (const name of ['mountFusionRoutes', 'mountSkillProvenanceRoutes'])
      expect([
        name,
        sourceOfName('bootstrap/httpRoutes.ts', read('bootstrap/httpRoutes.ts'), name),
      ]).toEqual([name, '@/modules/knowledge-evolution/composition/routes'])
  })
})

describe('RFC-474 —— 命令依赖由 bootstrap 组装、main.ts 注入', () => {
  test('main.ts 的三个分支取 bootstrap 组装的依赖', () => {
    const config = mainCase('config')
    expect(config).toContain('awaitconfigGetCommand(rest,composeConfigCommandPersistence())')
    expect(config).toContain('awaitconfigSetCommand(rest,composeConfigCommandPersistence())')
    expect(mainCase('doctor')).toContain('const{ok,output}=awaitrunDoctorCommand()')
    expect(mainCase('migration-report')).toContain(
      'migrationReportCommand(Bun.argv.slice(3),readLegacyAssetMigrationReport)',
    )
    for (const name of [
      'composeConfigCommandPersistence',
      'readLegacyAssetMigrationReport',
      'runDoctorCommand',
    ])
      expect([name, sourceOfName('main.ts', read('main.ts'), name)]).toEqual([
        name,
        './bootstrap/commandBootstraps',
      ])
  })

  test('bootstrap 的三个入口组装的是 owner composition 交出的实现', () => {
    const bootstraps = read('bootstrap/commandBootstraps.ts')
    expect(sourceOfName('bootstrap/commandBootstraps.ts', bootstraps, 'formatDoctor')).toBe(
      '@/modules/system-operations/composition/doctorDiagnostics',
    )
    expect(
      sourceOfName('bootstrap/commandBootstraps.ts', bootstraps, 'composeFileCliConfiguration'),
    ).toBe('@/modules/system-operations/composition/cliConfiguration')
    expect(
      sourceOfName('bootstrap/commandBootstraps.ts', bootstraps, 'createLegacyAssetReading'),
    ).toBe('@/modules/development-automation/composition/migrationReport')
    expect(
      sourceOfName('bootstrap/commandBootstraps.ts', bootstraps, 'openInstalledDatabase'),
    ).toBe('@/modules/system-operations/composition/installedDatabase')
    const text = compact(bootstraps)
    expect(text).toContain('return{ok:result.ok,output:formatDoctor(result)}')
    expect(text).toContain('returncomposeFileCliConfiguration(Paths.config)')
  })

  test('Doctor composition 交出的 formatDoctor 与 domain 的是同一函数', () => {
    expect(compositionFormatDoctor).toBe(formatDoctor)
  })

  test('migration report 在 legacy 行读完之后才取时间，给人看的那份由分析器自己的渲染给出', async () => {
    const order: string[] = []
    const { report, render } = await readLegacyAssets(
      async () => {
        await Promise.resolve()
        order.push('rows')
        return { templates: [], matrix: [] }
      },
      () => {
        order.push('clock')
        return 1_700_000_000_000
      },
    )
    expect(order).toEqual(['rows', 'clock'])
    expect(report.generatedAt).toBe(1_700_000_000_000)
    expect(render()).toBe(printMigrationReport(report))
  })
})

describe('RFC-474 —— 首启示例：完成标记由 bootstrap 启动步骤组装', () => {
  test('development-automation public/types 转出 RFC-602 重建回执；RFC-453 退役入口不复活', () => {
    const path = 'modules/development-automation/public/types.ts'
    expect(reExportedNames(path, read(path))).toEqual(
      expect.arrayContaining(['CodeHistoryIndexBuildReceipt']),
    )
    // RFC-453 moved the code-review artifact participant that file held to workspace-insight and locks the path absent.
    expect(existsSync(join(SRC, 'modules/code-capability/public/participants.ts'))).toBe(false)
  })

  test('demo-seed 启动步骤体内组装完成标记并传入', () => {
    const step = compact(bootImplementation(read('bootstrap/daemonApplication.ts'), 'demo-seed'))
    // RFC-524: the step selects the local marker (the only selection there ever was).
    expect(step).toContain('completion:composeLocalInstallationSeedCompletion(),')
    expect(
      sourceOfName(
        'bootstrap/daemonApplication.ts',
        read('bootstrap/daemonApplication.ts'),
        'composeLocalInstallationSeedCompletion',
      ),
    ).toBe('@/modules/system-operations/composition/installationSeedCompletion')
    // The offer itself selects no default: the completion is required.
    expect(compact(read('modules/system-operations/application/demoContent.ts'))).toContain(
      'readonlycompletion:InstallationSeedCompletionPort',
    )
  })
})
