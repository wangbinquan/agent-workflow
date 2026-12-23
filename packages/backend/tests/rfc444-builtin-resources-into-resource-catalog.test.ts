// RFC-444 — 内建资源清单归 resource-catalog（RFC-294 W4 B / D 第十步）。
//
// 锁四件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过。
// ② `public/types` 只转出模块外实际用到的五个符号。
// ③ 方向：模块外经别的入口取清单，由 `R1` 与跨上下文规则盖住。
// ④ 行为：两个 id 与两个 name 的字面值不变；`assertNotBuiltin` 对内建行抛 `ForbiddenError`、对普通行放行。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import * as publicTypes from '@/modules/resource-catalog/public/types'
import { ForbiddenError } from '@/platform/errors/domainErrors'
const SRC = resolve(import.meta.dir, '..', 'src')
const RC = join(SRC, 'modules', 'resource-catalog')

describe('RFC-444 —— 引用与方向', () => {
  test('public/types 只转出模块外实际用到的五个符号', () => {
    const text = readFileSync(join(RC, 'public', 'types.ts'), 'utf8')
    const block = /export \{([^}]*)\} from '\.\.\/domain\/systemResources'/.exec(text)
    expect(block).not.toBeNull()
    const names = block![1]!
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
      .sort()
    expect(names).toEqual([
      'SKILL_FUSION_WORKFLOW_ID',
      'SKILL_FUSION_WORKFLOW_NAME',
      'SKILL_MERGER_AGENT_ID',
      'SKILL_MERGER_AGENT_NAME',
      'assertNotBuiltin',
    ])
  })
})

describe('RFC-444 —— 行为', () => {
  test('两个 id 与两个 name 的字面值不变', () => {
    expect(publicTypes.SKILL_MERGER_AGENT_ID).toBe('00000000000000000000000001')
    expect(publicTypes.SKILL_FUSION_WORKFLOW_ID).toBe('00000000000000000000000002')
    expect(publicTypes.SKILL_MERGER_AGENT_NAME).toBe('aw-skill-merger')
    expect(publicTypes.SKILL_FUSION_WORKFLOW_NAME).toBe('aw-skill-fusion')
  })

  test('assertNotBuiltin：内建行抛 ForbiddenError，普通行放行', () => {
    expect(() => publicTypes.assertNotBuiltin('agent', { builtin: true })).toThrow(ForbiddenError)
    expect(() => publicTypes.assertNotBuiltin('workflow', { builtin: false })).not.toThrow()
    // skill / mcp / plugin 行没有 builtin 列：判定是空操作。
    expect(() => publicTypes.assertNotBuiltin('skill', {})).not.toThrow()
  })
})
