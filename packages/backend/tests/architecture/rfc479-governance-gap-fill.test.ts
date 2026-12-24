// RFC-479 —— 治理补洞（RFC-294 S11）：public 合同两项计数入带。
//
// 锁两件事（`checkCounts` 判据本身的单元用例在 rfc376-structural-guards；RFC-479 的「低于上限即红」已由 RFC-484 撤回，回到
// RFC-294 design §13.4 的「不高于上限即过」）：
// ① public 合同两项：fixture 变异——无人取用的 public 导出计入、另一模块的生产文件取用后不计入；public 文件的导出签名带禁用类型
//    → 偏差多一条。
// ② 登记：`architecture/counts.json` 里两项 public 合同计数都在，reason 写明口径。
// 按模块的 composition 控制流计数已由 `rfc515-composition-assembly-only` 的规则取代（RFC-737）：它要求没有，不是不多于。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sourceUnit } from './census'
import { BACKEND_PREFIX, createGateCorpus } from './rfc294Gates'
import { corpusPublicContract, publicContractGateSets } from './architectureReport'

const ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const MODULES = BACKEND_PREFIX + 'modules/'

describe('RFC-479 —— public 合同两项计数', () => {
  const contract = (files: Record<string, string>) =>
    publicContractGateSets(
      corpusPublicContract(
        createGateCorpus(Object.entries(files).map(([path, text]) => sourceUnit(path, text))),
      ),
    )
  const PUBLIC = MODULES + 'memory/public/queries.ts'
  const SOURCE = [
    'export function readMemoryCount(): number {',
    '  return 1',
    '}',
    'export function unreadMemoryCount(): number {',
    '  return 2',
    '}',
    '',
  ].join('\n')

  test('没有任何模块外读者的 public 导出计入；另一模块的生产文件取用后不计入', () => {
    const consumer = MODULES + 'intent/application/useMemory.ts'
    const consumed = contract({
      [PUBLIC]: SOURCE,
      [consumer]:
        "import { readMemoryCount } from '@/modules/memory/public/queries'\n" +
        'export const count = readMemoryCount()\n',
    })
    // RFC-480 split the count per context; the fixture's public file is memory's.
    expect(consumed['unconsumed-public-symbols-memory']).toEqual([
      'public:memory:queries:unreadMemoryCount',
    ])
    // Mutation: drop the consumer and both exports are unconsumed.
    expect(contract({ [PUBLIC]: SOURCE })['unconsumed-public-symbols-memory']).toEqual([
      'public:memory:queries:readMemoryCount',
      'public:memory:queries:unreadMemoryCount',
    ])
  })

  test('public 导出签名带禁用类型 → 偏差多一条（负对照：普通签名没有偏差）', () => {
    expect(contract({ [PUBLIC]: SOURCE })['public-surface-deviations']).toEqual([])
    const tainted = contract({
      [PUBLIC]:
        SOURCE + 'export function readMemoryBuffer(): Buffer {\n  return Buffer.alloc(0)\n}\n',
    })['public-surface-deviations']
    expect(tainted).toHaveLength(1)
    expect(tainted?.[0]).toContain('readMemoryBuffer')
  })
})

describe('RFC-479 —— 登记', () => {
  test('counts.json 登记两项 public 合同计数，reason 写明口径', () => {
    const counts = (
      JSON.parse(readFileSync(resolve(ROOT, 'architecture/counts.json'), 'utf8')) as {
        counts: Record<string, { max: number; reason: string }>
      }
    ).counts
    // RFC-480: the unconsumed count is one entry per context with a public surface, each with the same wording.
    const unconsumed = Object.keys(counts).filter((id) =>
      id.startsWith('unconsumed-public-symbols-'),
    )
    // RFC-590: task-catalog has no public surface any more, so it has no unconsumed count (17 contexts with one).
    expect(unconsumed.length).toBeGreaterThanOrEqual(17)
    for (const id of unconsumed)
      expect([id, counts[id]!.reason.includes('unconsumedPublicSymbols')]).toEqual([id, true])
    expect(counts['public-surface-deviations']?.reason).toContain('publicSurfaceDeviations')
  })
})
