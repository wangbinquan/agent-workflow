// RFC-103 T3 (调研报告 06-OCI-06) — opencode token 计量回归锁。
//
// 为什么这条测试存在：真实 opencode（1.15.5+）把 cache 计数嵌套在
// `tokens.cache = { read, write }`，而解析原本只读扁平
// `cache_read / cache_creation`，导致 cache token 恒计 0（录制 fixture
// 1.15.5-with-envelope.ndjson 上 ~15× 漏计：framework total 483 vs 真实
// 7523），max_total_tokens 限额据此判断 → 形同虚设。本测试用 fixture 的真实
// token 形状作预言，并保留旧扁平/camelCase 兼容用例。链接 RFC-103 design §T3。
import { describe, expect, test } from 'bun:test'
import { parseEvent } from '../src/modules/runtime-management/infrastructure/drivers/opencode/events'

/** 一条事件的 token 增量，照运行时的读法：从它的 stdout 行解析。 */
const tokensOf = (event: Record<string, unknown>) => parseEvent(JSON.stringify(event))!.tokens!
/** 运行把四项相加得到 total（合计本身见 `runner.test.ts`）。 */
const totalOf = (tokens: ReturnType<typeof tokensOf>) =>
  tokens.input + tokens.output + tokens.cacheCreate + tokens.cacheRead

describe('RFC-103 T3 opencode token 增量 — 嵌套 cache 形状', () => {
  test('真实 opencode 1.15.5 嵌套 cache:{read,write} 被正确计入', () => {
    // 与 packages/backend/tests/fixtures/opencode-recordings/
    // 1.15.5-with-envelope.ndjson 的 step_finish token 形状一致。
    const tokens = tokensOf({
      tokens: {
        total: 7523,
        input: 465,
        output: 18,
        reasoning: 0,
        cache: { write: 0, read: 7040 },
      },
    })
    expect(tokens).toEqual({ input: 465, output: 18, cacheCreate: 0, cacheRead: 7040 })
    // 四项之和必须等于 fixture 自报 total（修复前是 483）。
    expect(totalOf(tokens)).toBe(7523)
  })

  test('嵌套 cache.write 计入 cacheCreate', () => {
    const tokens = tokensOf({ tokens: { input: 10, output: 4, cache: { write: 30, read: 6 } } })
    expect(tokens.cacheCreate).toBe(30)
    expect(tokens.cacheRead).toBe(6)
    expect(totalOf(tokens)).toBe(50)
  })

  test('向后兼容：旧扁平 cache_read / cache_creation 仍生效', () => {
    const tokens = tokensOf({
      tokens: { input: 10, output: 5, cache_read: 100, cache_creation: 20 },
    })
    expect(tokens.cacheRead).toBe(100)
    expect(tokens.cacheCreate).toBe(20)
    expect(totalOf(tokens)).toBe(135)
  })

  test('向后兼容：camelCase cacheRead / cacheCreation 仍生效', () => {
    const tokens = tokensOf({ tokens: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 } })
    expect(tokens.cacheRead).toBe(3)
    expect(tokens.cacheCreate).toBe(4)
    expect(totalOf(tokens)).toBe(10)
  })

  test('扁平键优先于嵌套（同时存在时不双计）', () => {
    const tokens = tokensOf({
      tokens: { input: 0, output: 0, cache_read: 5, cache: { read: 999, write: 0 } },
    })
    expect(tokens.cacheRead).toBe(5)
  })
})
