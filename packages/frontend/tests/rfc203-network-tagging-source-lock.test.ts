// RFC-203（Codex 实现门 P2）—— 网络错误在发请求的那一处打标。
//
// 'network-unreachable' 的判定从 resolver 的 `instanceof TypeError` 猜测移到了 fetch 边界（api/client.ts 的
// `fetchOrNetworkError`），否则任意应用层 TypeError 都会被伪装成「服务不可达」；反过来，谁直接调裸 `fetch`，离线时
// 用户看到的就是原文 "Failed to fetch"。
//
// RFC-735：原来逐个文件数 `await fetch(`（client、预览页、PlantUML 三处）；现在是对整个前台的一条规则，新文件也在内。

import ts from 'typescript'
import { describe, expect, test } from 'vitest'
import {
  frontendParsedTsFiles,
  frontendSrcFiles,
  readFrontendSrcFile,
} from './helpers/frontendSourceCorpus'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'

const TAGGED = 'api/client.ts#fetchOrNetworkError'

/** Every call of the browser's own `fetch`, as `file#top-level name`. A method that happens to be called fetch is not one. */
function rawFetches(file: string, source: ts.SourceFile): string[] {
  const out: string[] = []
  const visit = (node: ts.Node, owner: string): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source)
      if (/^(?:(?:window|globalThis|self)\.)?fetch$/.test(callee)) out.push(`${file}#${owner}`)
    }
    ts.forEachChild(node, (child) => visit(child, owner))
  }
  for (const statement of source.statements) {
    const name = ts.isFunctionDeclaration(statement) ? statement.name?.text : undefined
    visit(statement, name ?? '')
  }
  return out
}

const SHOWN = {
  // The resolver does not guess, and the last error of the diagram chain is shown through the common wording.
  resolver: {
    at: 'i18n/errors.ts',
    never: [[/instanceof TypeError/, 'if (error instanceof TypeError) return network']],
  },
  diagram: {
    at: 'components/review/PlantUmlBlock.tsx',
    says: ['buildErrorWithSource(source, describeApiError('],
  },
} satisfies Record<string, PlacedLock>

describe('RFC-203 —— 网络错误只在一处打标', () => {
  test('整个前台只有 fetchOrNetworkError 直接调 fetch', () => {
    expect(frontendSrcFiles().length).toBeGreaterThanOrEqual(500)
    expect(frontendParsedTsFiles().flatMap(({ file, ast }) => rawFetches(file, ast))).toEqual([
      TAGGED,
    ])
  })

  test('展示一侧不猜，也不直接印原文', () => {
    expect(brokenPlaces(readFrontendSrcFile, SHOWN)).toEqual([])
  })

  test('negative control: a raw call is seen in every spelling, a method of that name is not one', () => {
    const made = (text: string) =>
      rawFetches('routes/x.tsx', ts.createSourceFile('x.tsx', text, ts.ScriptTarget.Latest, true))
    expect(made('export async function load() { return await fetch("/api/x") }')).toEqual([
      'routes/x.tsx#load',
    ])
    expect(made('const load = () => window.fetch("/api/x").then((r) => r.json())')).toHaveLength(1)
    expect(made('void transport.fetch(id); const port = { fetch(id: string) {} }')).toEqual([])
    expect(blindClauses(SHOWN)).toEqual([])
  })
})
