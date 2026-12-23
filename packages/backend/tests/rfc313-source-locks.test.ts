// RFC-313 T10 —— 框架自写的 text 审计事件都落在同一个前缀下。
//
// 为什么：框架的审计事件与模型输出共用 kind='text'，且写在新铸的那一行上；「模型说过话吗」的计数靠这个前缀把它们排除，RFC-313 的
// 形状判定正架在它上面。标签换了前缀不会让任何行为用例转红（RFC-735 逐个改坏过：049 那一个没有人知道），所以在源码上看。
//
// RFC-735：同在这里的另外五组断言（预算只由纯函数推进、上限只由一处导出、告知与审计各一个出口、计数带排除条件）逐处改坏后，
// 都由 rfc313-session-escalation 与 scheduler-envelope-followup-integration 转红，删去。
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { FRAMEWORK_AUDIT_EVENT_PREFIX } from '../src/modules/task-execution/domain/envelopeRetryPolicy'
import { backendUnits } from './architecture/census'

/** 以 `payload: \`[…]\`` 写进 node run 事件的框架标签。 */
const auditTags = (source: string): string[] =>
  [...source.matchAll(/payload: `(\[[a-z0-9/-]+\])/g)].map((match) => match[1]!)
const unprefixed = (source: string): string[] =>
  auditTags(source).filter((tag) => !tag.startsWith(FRAMEWORK_AUDIT_EVENT_PREFIX))

describe('RFC-313 —— 框架审计事件的统一前缀', () => {
  test('后端写进事件表的框架标签都带前缀', () => {
    const units = backendUnits(resolve(import.meta.dir, '..', '..', '..'))
    expect(units.length).toBeGreaterThanOrEqual(2000)
    // 智能体线的 rfc031 / rfc042 / rfc049 / rfc313，collaboration 的 rfc202 / rfc333
    expect(units.flatMap((unit) => auditTags(unit.text)).length).toBeGreaterThanOrEqual(6)
    expect(
      units.flatMap((unit) => unprefixed(unit.text).map((tag) => `${unit.path}: ${tag}`)),
    ).toEqual([])
  })

  test('负对照：没带前缀的标签被认出', () => {
    const source = [
      'await events.append({ payload: `[rfc042/envelope-followup] ${detail}` })',
      'await events.append({ payload: `[session-note] ${detail}` })',
    ].join('\n')
    expect(unprefixed(source)).toEqual(['[session-note]'])
  })
})
