// RFC-621 — `SYSTEM_USER_ID` 单一来处：shared 声明它，backend 生产代码不再声明第二处，也不转出（RFC-294 W9-D 余项）。
//
// 两种写法都能过编译，也没有别的守卫或行为用例会说（RFC-735 植入过），所以留在这里。
import { expect, test } from 'bun:test'
import { relative, resolve } from 'node:path'
import ts from 'typescript'
import { repoTsFiles, repositoryText, sourceUnit } from './architecture/census'

const SRC = resolve(import.meta.dir, '..', 'src')

/** Where a file declares `SYSTEM_USER_ID` again or hands it on. */
function otherSources(path: string, text: string): string[] {
  if (!text.includes('SYSTEM_USER_ID')) return []
  const source = sourceUnit(path, text).source
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'SYSTEM_USER_ID')
      found.push('declares')
    if (ts.isExportSpecifier(node) && node.name.text === 'SYSTEM_USER_ID') found.push('re-exports')
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

test('RFC-621 —— SYSTEM_USER_ID 在 backend 生产代码里没有第二处声明，也不转出', () => {
  const production = repoTsFiles(SRC)
  expect(production.length).toBeGreaterThanOrEqual(3000)
  expect(
    production.flatMap((path) =>
      otherSources(path, repositoryText(path)).map((how) => `${relative(SRC, path)} ${how}`),
    ),
  ).toEqual([])
}, 60_000)

test('负对照：转出与重新声明都认得出，取用与近似名不算', () => {
  expect(
    otherSources(
      'probe.ts',
      [
        "export { SYSTEM_USER_ID } from '@agent-workflow/shared'",
        "export const SYSTEM_USER_ID = '__system__'",
        'const SYSTEM_USER_ID_PREFIX = 1',
        "import { SYSTEM_USER_ID as owner } from '@agent-workflow/shared'",
      ].join('\n'),
    ),
  ).toEqual(['re-exports', 'declares'])
})
