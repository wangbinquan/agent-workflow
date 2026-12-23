// RFC-600 — development-automation 的 infrastructure 不替调用方造本机效果：效果工厂的参数都必填（RFC-294 S12 余项）。
//
// rfc521 只看 composition，rfc431 只看 bootstrap。这一层的参数又变回可选时，补一个本机替身或加一条“没接上”的分支都能过编译，
// 也没有别的守卫或行为用例会说（RFC-735 逐个植入过），所以留在这里。
import { expect, test } from 'bun:test'
import { relative, resolve } from 'node:path'
import ts from 'typescript'
import { repoTsFiles, repositoryText, sourceUnit } from './architecture/census'

const SRC = resolve(import.meta.dir, '..', 'src')
const FACTORY_TYPE =
  /\b(?:AutomationWorkspaceEffectsFactory|ActionWorkspaceEffects|RepositoryBaselineEffectsFactory)\b/

/** Function parameters that take an effect factory and may be left out or be `undefined`. */
function optionalFactoryParameters(path: string, text: string): string[] {
  const source = sourceUnit(path, text).source
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isParameter(node) && FACTORY_TYPE.test(node.type?.getText(source) ?? '')) {
      const takesUndefined =
        ts.isUnionTypeNode(node.type!) &&
        node.type.types.some((member) => member.kind === ts.SyntaxKind.UndefinedKeyword)
      if (node.questionToken !== undefined || node.initializer !== undefined || takesUndefined)
        found.push(node.getText(source))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

test('RFC-600 —— infrastructure 里效果工厂的参数都必填', () => {
  const files = repoTsFiles(resolve(SRC, 'modules/development-automation/infrastructure'))
  expect(files.length).toBeGreaterThanOrEqual(60)
  expect(
    files.flatMap((path) =>
      optionalFactoryParameters(path, repositoryText(path)).map(
        (parameter) => `${relative(SRC, path)}: ${parameter}`,
      ),
    ),
  ).toEqual([])
})

test('负对照：带 ?、带缺省与并 undefined 的工厂参数都认得出，别的类型不算', () => {
  expect(
    optionalFactoryParameters(
      'probe.ts',
      'export function a(factory?: AutomationWorkspaceEffectsFactory) {}\n' +
        'export function b(factory: RepositoryBaselineEffectsFactory | undefined) {}\n' +
        'export function c(effects: ActionWorkspaceEffects = local()) {}\n' +
        'export function d(factory: AutomationWorkspaceEffectsFactory, name?: string) {}\n',
    ),
  ).toEqual([
    'factory?: AutomationWorkspaceEffectsFactory',
    'factory: RepositoryBaselineEffectsFactory | undefined',
    'effects: ActionWorkspaceEffects = local()',
  ])
})
