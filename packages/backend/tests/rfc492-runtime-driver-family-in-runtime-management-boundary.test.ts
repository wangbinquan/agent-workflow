// RFC-492 — 运行时驱动一族的装配、嵌入与发布登记（RFC-294 §4.7 运行时驱动一族第五步）。
//
// ① `composition/runtimeDrivers` 转出的就是一族的同一组函数，资源策略束的三个字段与之引用相等；启动自检对注册的全部驱动给出同样结论。
// ② 单二进制嵌入库存插件的目录存在，插件入口取平台的内嵌清单。带负对照。
// ③ 发布登记（`scripts/release-upgrade/registry.ts`）的布局表在这棵树上找到 OpenCode 的探测与驱动，已登记 tag 的位置照旧认得。
// 旧目录由顶层名单管，谁可以取一族由 RFC-376 的跨模块门管；ESLint 围栏由 rfc282-a1-eslint-boundary 用真配置验证，workflow 里过期的路径由
// ci-workflow-path-filters 管。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { pickCallTarget } from '@agent-workflow/shared'
import { taskExecutionResourceDependencies } from '@/bootstrap/taskExecutionResourceDependencies'
import * as runtimeDrivers from '@/modules/runtime-management/composition/runtimeDrivers'
import { RUNTIME_KINDS } from '@/modules/runtime-management/domain/runtimeProfile'
import { getRuntimeDriver } from '@/modules/runtime-management/infrastructure/drivers'
import {
  findManagedInjectionNameConflict,
  formatManagedInjectionNameConflict,
} from '@/modules/runtime-management/infrastructure/drivers/injectionIdentity'
import {
  assertRuntimeDeclarations,
  checkRuntimeDeclarationsAtBoot,
} from '@/modules/runtime-management/infrastructure/drivers/selfCheck'
import {
  OPENCODE_PROBE_SUFFIXES,
  opencodeDriverPath,
  opencodeProbePath,
} from '../../../scripts/release-upgrade/lib/model'
import { repositoryText, sourceUnit } from './architecture/census'
import { recordedLog } from './helpers/recordedLog'

const SRC = resolve(import.meta.dir, '..', 'src')
const REPO_ROOT = resolve(SRC, '..', '..', '..')
const RM = 'modules/runtime-management'
const DRIVERS = `${RM}/infrastructure/drivers`
const slash = (path: string) => path.split('\\').join('/')
const parse = (path: string, text: string) => sourceUnit(path, text).source

const sourceText = (path: string) => repositoryText(join(SRC, path))

/** Static and dynamic module specifiers of a file (type-only included), resolved to `src`-relative paths. */
function specifiers(path: string, text: string): string[] {
  const out: string[] = []
  const add = (specifier: string) =>
    out.push(
      specifier.startsWith('.')
        ? slash(relative(SRC, resolve(dirname(join(SRC, path)), specifier)))
        : specifier.startsWith('@/')
          ? specifier.slice(2)
          : specifier,
    )
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      add(node.moduleSpecifier.text)
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0])
    )
      add(node.arguments[0].text)
    ts.forEachChild(node, visit)
  }
  visit(parse(path, text))
  return out
}

describe('RFC-492 ⑤ bootstrap 经 composition 取一族', () => {
  test('转出的就是一族的同一组函数，策略束三个字段与之引用相等', () => {
    expect(runtimeDrivers.checkRuntimeDeclarationsAtBoot).toBe(checkRuntimeDeclarationsAtBoot)
    expect(runtimeDrivers.findManagedInjectionNameConflict).toBe(findManagedInjectionNameConflict)
    expect(runtimeDrivers.formatManagedInjectionNameConflict).toBe(
      formatManagedInjectionNameConflict,
    )
    expect(Object.isFrozen(taskExecutionResourceDependencies)).toBe(true)
    expect(Object.keys(taskExecutionResourceDependencies).sort()).toEqual([
      'findManagedInjectionNameConflict',
      'formatManagedInjectionNameConflict',
      'pickCallTarget',
    ])
    expect(taskExecutionResourceDependencies.findManagedInjectionNameConflict).toBe(
      findManagedInjectionNameConflict,
    )
    expect(taskExecutionResourceDependencies.formatManagedInjectionNameConflict).toBe(
      formatManagedInjectionNameConflict,
    )
    expect(taskExecutionResourceDependencies.pickCallTarget).toBe(pickCallTarget)
  })

  test('启动自检查的是注册的全部驱动，没有给策略的资源类型记进日志', () => {
    const log = recordedLog()
    runtimeDrivers.checkRuntimeDeclarationsAtBoot(log)
    const { notModeled } = assertRuntimeDeclarations(RUNTIME_KINDS.map(getRuntimeDriver))
    expect(log.lines).toEqual(
      notModeled.length === 0
        ? []
        : [
            {
              level: 'info',
              message: 'runtime declaration self-check: not-modeled dispositions',
              fields: { notModeled },
            },
          ],
    )
  })
})

/** The folder below `src` whose plugins the binary build embeds: the literal parts after the first argument of `pluginsDir = join(…)`. */
function embeddedPluginFolder(build: string): string[] | undefined {
  let parts: string[] | undefined
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'pluginsDir' &&
      node.initializer !== undefined &&
      ts.isCallExpression(node.initializer)
    )
      parts = node.initializer.arguments
        .slice(1)
        .map((argument) => (ts.isStringLiteral(argument) ? argument.text : '?'))
    ts.forEachChild(node, visit)
  }
  visit(sourceUnit('scripts/build-binary.ts', build).source)
  return parts
}

describe('RFC-492 ⑥ 构建与发布跟随一族的位置', () => {
  test('单二进制嵌入库存插件的目录存在，插件入口取平台的内嵌清单', () => {
    const parts = embeddedPluginFolder(
      readFileSync(join(REPO_ROOT, 'scripts', 'build-binary.ts'), 'utf8'),
    )
    expect(parts?.join('/')).toBe(`${DRIVERS}/opencode/plugin`)
    expect(existsSync(join(SRC, ...parts!, 'aw-inventory-dump.mjs'))).toBe(true)
    expect(
      specifiers(
        `${DRIVERS}/opencode/plugin/index.ts`,
        sourceText(`${DRIVERS}/opencode/plugin/index.ts`),
      ),
    ).toContain('platform/embedded/embeddedFiles.generated')
  })

  test('负对照：换了目录、目录不是字面量或没有这个常量都读得出来', () => {
    expect(embeddedPluginFolder("const pluginsDir = join(src, 'services', 'runtime')")).toEqual([
      'services',
      'runtime',
    ])
    expect(embeddedPluginFolder('const pluginsDir = join(src, folder)')).toEqual(['?'])
    expect(embeddedPluginFolder("const plugins = join(src, 'services')")).toBeUndefined()
  })

  test('发布登记找得到 OpenCode 的探测与驱动，已登记的位置照旧认得', () => {
    // 下一个 tag 从这棵树切出。发布登记在 tag 的全部文件里按布局表找 OpenCode 探测，找不到就拒绝登记；能命中布局表后缀的只有
    // 这几个文件名，所以全仓只收它们（跳过 .git、node_modules、dist）。
    const names = new Set(
      OPENCODE_PROBE_SUFFIXES.map((suffix) => suffix.slice(suffix.lastIndexOf('/') + 1)),
    )
    const candidates: string[] = []
    let seen = 0
    const visit = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!['.git', 'node_modules', 'dist'].includes(entry.name)) visit(join(dir, entry.name))
          continue
        }
        seen += 1
        if (names.has(entry.name))
          candidates.push(slash(relative(REPO_ROOT, join(dir, entry.name))))
      }
    }
    visit(REPO_ROOT)
    expect(seen).toBeGreaterThanOrEqual(5000)
    expect(opencodeProbePath(candidates)).toBe(`packages/backend/src/${DRIVERS}/opencode/util.ts`)
    expect(opencodeDriverPath((path) => existsSync(join(REPO_ROOT, path)))).toBe(
      `packages/backend/src/${DRIVERS}/opencode/driver.ts`,
    )
    // 已登记 tag 的探测位置逐个照旧认得；布局表之外的位置仍拒绝登记；旧布局的 tag 仍读旧位置的驱动。
    const registry = JSON.parse(
      readFileSync(join(import.meta.dir, 'fixtures', 'release-upgrade', 'releases.json'), 'utf8'),
    ) as { releases: { runtime: { source: string } }[] }
    const recorded = [...new Set(registry.releases.map((release) => release.runtime.source))]
    expect(recorded).toContain('packages/backend/src/services/runtime/opencode/util.ts')
    for (const source of recorded)
      expect([source, opencodeProbePath([source])]).toEqual([source, source])
    expect(opencodeProbePath([`packages/backend/src/${DRIVERS}/opencode/probe.ts`])).toBeUndefined()
    const old = 'packages/backend/src/services/runtime/opencode/driver.ts'
    expect(opencodeDriverPath((path) => path === old)).toBe(old)
    expect(opencodeDriverPath(() => false)).toBeUndefined()
  })
})
