// RFC-441 — API 文档、PlantUML 渲染与外部入口开关归 platform（RFC-294 W4 B / D 第七步）。
//
// 锁四件事：
// ① 零调用的 `tokenAuditRetentionDays` 不再导出。
//    旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过。
// ② 引用：同 ①。
// ③ 方向：三个新文件不 import 模块与 `platform/mcp`、`platform/websocket`（带负对照）。
// ④ 开关的缺省与判定不变：未设置为开，显式 `false` 为关。
import { describe, expect, test } from 'bun:test'
import { join, relative, resolve } from 'node:path'

import * as mcpSurface from '@/platform/configuration/mcpSurface'
import { cachedSourceUnit, importEdges } from './architecture/census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = resolve(import.meta.dir, '..', 'src')

const MOVED = [
  'platform/operations/apiDocs.ts',
  'platform/http/plantuml.ts',
  'platform/configuration/mcpSurface.ts',
] as const

/** 文件的全部模块说明符（静态 / 类型 / 动态 import、export-from、require），去重；与 R1 账本同一口径。 */
function specifiersOf(path: string): string[] {
  const unit = cachedSourceUnit(path, REPO_ROOT)
  return [...new Set(importEdges(unit).map((edge) => edge.specifier))]
}

/** 说明符解析到 `src/` 下的路径（不带扩展名）；包名等非本地说明符返回 null。 */
function targetOf(from: string, specifier: string): string | null {
  let target: string
  if (specifier.startsWith('@/')) target = specifier.slice(2)
  else if (specifier.startsWith('.')) {
    target = relative(SRC, resolve(from, '..', specifier))
      .split('\\')
      .join('/')
  } else return null
  return target.replace(/\.[cm]?tsx?$/, '')
}

const isModule = (from: string, specifier: string): boolean =>
  (targetOf(from, specifier) ?? '').startsWith('modules/')

describe('RFC-441 —— 位置', () => {
  test('零调用的 tokenAuditRetentionDays 不再导出；开关读取照旧', () => {
    expect(Object.keys(mcpSurface).sort()).toEqual(['isMcpSurfaceEnabled'])
  })
})

describe('RFC-441 —— 引用与方向', () => {
  test('负对照：判据认得出模块，不误伤 platform', () => {
    const probe = join(SRC, 'platform', 'operations', 'probe.ts')
    expect(isModule(probe, '@/modules/intent/public/types')).toBe(true)
    expect(isModule(probe, '@/platform/operations/catalog')).toBe(false)
  })

  test('三个新文件不 import 模块与 legacy 目标前缀', () => {
    for (const path of MOVED) {
      const file = join(SRC, path)
      const found = specifiersOf(file)
      // 非空对照：三个文件各自至少有一个依赖，提取不到就说明判据失效。
      expect(found.length, path).toBeGreaterThan(0)
      expect(
        found.filter((specifier) => isModule(file, specifier)),
        path,
      ).toEqual([])
    }
  })
})

describe('RFC-441 —— 外部入口开关', () => {
  test('未设置为开，显式 false 为关，显式 true 为开', () => {
    expect(mcpSurface.isMcpSurfaceEnabled({})).toBe(true)
    expect(mcpSurface.isMcpSurfaceEnabled({ mcpSurfaceEnabled: false })).toBe(false)
    expect(mcpSurface.isMcpSurfaceEnabled({ mcpSurfaceEnabled: true })).toBe(true)
  })
})
