// RFC-480 — 未消费的 public 符号怎么算（RFC-294 S9 第一步）。
//
// ① 减速带按 context 分项登记，没有总数一项。
// ② 架构报告的类型形状遍历走进 `readonly X[]`、元组、泛型实参与索引访问：public 合同只经这些形式引用的类型算作被消费；修正前它们被误报为
//    未消费（fixture，带「真正没人取用的仍计入」的负对照）。
// 撤出的名字不再逐个列：回来而没有读者的由 rfc376-structural-guards 的计数报出，删掉的由编译报出。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { corpusPublicContract, unconsumedPublicSymbols } from './architecture/architectureReport'
import { sourceUnit } from './architecture/census'
import { createGateCorpus } from './architecture/rfc294Gates'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')

describe('RFC-480 —— 减速带按 context 分项', () => {
  test('counts.json 每个 context 一项未消费计数，两个模块上限为 0，没有总数一项', () => {
    const counts = (
      JSON.parse(readFileSync(join(REPO_ROOT, 'architecture', 'counts.json'), 'utf8')) as {
        counts: Record<string, { max: number; reason: string }>
      }
    ).counts
    expect('unconsumed-public-symbols' in counts).toBe(false)
    expect(counts['unconsumed-public-symbols-task-execution']?.max).toBe(0)
    expect(counts['unconsumed-public-symbols-collaboration']?.max).toBe(0)
    const ids = Object.keys(counts).filter((id) => id.startsWith('unconsumed-public-symbols-'))
    // RFC-590: one per context with a public surface; task-catalog has none any more.
    expect(ids.length).toBeGreaterThanOrEqual(17)
  })
})

describe('RFC-480 —— 报告的类型形状遍历走进数组、元组、泛型实参与索引访问（回归）', () => {
  const MEMORY = 'packages/backend/src/modules/memory/'
  const unconsumed = (files: Record<string, string>) =>
    unconsumedPublicSymbols(
      corpusPublicContract(
        createGateCorpus(Object.entries(files).map(([path, text]) => sourceUnit(path, text))),
      ).publicSurfaces,
    )
      .map((entry) => entry.id)
      .sort()
  // `MemoryPage` 有模块外读者；它只经下列形式引用另外五个类型，`MemoryUnused` 谁也不引用。
  const TYPES = [
    'export interface MemoryItem { readonly id: string }',
    'export interface MemoryPairHead { readonly id: string }',
    'export interface MemoryPairTail { readonly id: string }',
    'export interface MemoryValue { readonly id: string }',
    'export interface MemoryKeyed { readonly id: string }',
    'export interface MemoryUnused { readonly id: string }',
    'export interface MemoryPage {',
    '  readonly items: readonly MemoryItem[]',
    '  readonly head: [MemoryPairHead, string]',
    '  readonly tail: readonly [string, MemoryPairTail]',
    '  readonly byId: Record<string, MemoryValue>',
    "  readonly key: MemoryKeyed['id']",
    '}',
    '',
  ].join('\n')
  const CONSUMER = 'packages/backend/src/modules/intent/application/memoryPage.ts'
  const USE =
    "import type { MemoryPage } from '@/modules/memory/public/types'\n" +
    'export const pageSize = (page: MemoryPage): number => page.items.length\n'

  test('public 合同经 readonly 数组、元组、泛型实参与索引访问引用的类型算作被消费', () => {
    expect(unconsumed({ [MEMORY + 'public/types.ts']: TYPES, [CONSUMER]: USE })).toEqual([
      'public:memory:types:MemoryUnused',
    ])
  })

  test('负对照：没有 public 合同引用、只被本 context 的非 public 文件取用的类型仍计入', () => {
    const internal = MEMORY + 'application/unusedId.ts'
    expect(
      unconsumed({
        [MEMORY + 'public/types.ts']: TYPES,
        [CONSUMER]: USE,
        [internal]:
          "import type { MemoryUnused } from '../public/types'\n" +
          'export const unusedId = (value: MemoryUnused): string => value.id\n',
      }),
    ).toEqual(['public:memory:types:MemoryUnused'])
    // 去掉模块外读者，`MemoryPage` 自己也计入；被它引用的五个类型仍算被消费（public 合同之间的引用）。
    expect(unconsumed({ [MEMORY + 'public/types.ts']: TYPES })).toEqual([
      'public:memory:types:MemoryPage',
      'public:memory:types:MemoryUnused',
    ])
  })
})
