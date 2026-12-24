// RFC-440 — 删除确认、删除快照与 token 读视图离开 services/（RFC-294 W4 B / D 第六步）。
//
// 锁四件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过。
// ② 引用：同 ①。
// ③ 方向：两个 platform 文件只依赖 hono、platform 的请求主体合同（RFC-640 起取代 `@/auth/actor`）与 `@/platform/errors/domainErrors`；
//    token 读视图只取 shared 与 platform 的字符串脱敏。
// ④ 同一实例：删除快照写入后只能取走一次，非 PAT 调用方不留快照。REST 与 bound operation 两条路的端到端审计
//    由 rfc247-token-audit 与 rfc344-operation-catalog 覆盖。
import { describe, expect, test } from 'bun:test'
import { join, resolve } from 'node:path'

import type { Context } from 'hono'

import { buildActor, type ActorSource } from './helpers/auth/actor'
import { captureDeleteSnapshot, takeDeleteSnapshot } from '@/platform/http/deleteSnapshot'
import { cachedSourceUnit, importEdges } from './architecture/census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = resolve(import.meta.dir, '..', 'src')

/** 文件的全部模块说明符（静态 / 类型 / 动态 import、export-from、require），去重；与 R1 账本同一口径。 */
function specifiersOf(path: string): string[] {
  const unit = cachedSourceUnit(path, REPO_ROOT)
  return [...new Set(importEdges(unit).map((edge) => edge.specifier))]
}

describe('RFC-440 —— 引用与方向', () => {
  test('两个 platform 文件只依赖 hono、platform 的请求主体合同与 `@/platform/errors/domainErrors`', () => {
    // RFC-640: platform no longer reads the legacy Actor; the request principal facts it needs are declared next to
    // these files (platform/http/requestPrincipal.ts).
    const allowed = new Set(['hono', './requestPrincipal', '@/platform/errors/domainErrors'])
    for (const path of ['platform/http/deleteConfirm.ts', 'platform/http/deleteSnapshot.ts']) {
      const found = specifiersOf(join(SRC, path))
      // 非空对照：两个文件都按 Hono 的请求上下文工作，提取不到它就说明判据失效。
      expect(found, path).toContain('hono')
      expect(
        found.filter((specifier) => !allowed.has(specifier)),
        path,
      ).toEqual([])
    }
  })

  test('token 读视图按归属落在两个模块的 domain：只取 shared 与 platform 的字符串脱敏，不取任何模块或 legacy 目录', () => {
    // RFC-639 moved the snapshot redaction rules into identity-access's domain and offered them to the legacy read
    // view; RFC-643 split that view by owner, so each outlet file reads only the shared rules and the string redactor.
    for (const path of [
      'modules/resource-catalog/domain/tokenReadRedaction.ts',
      'modules/task-execution/domain/tokenReadRedaction.ts',
    ]) {
      expect([path, specifiersOf(join(SRC, path)).sort()]).toEqual([
        path,
        ['@/platform/contracts/redact', '@agent-workflow/shared'],
      ])
    }
  })
})

describe('RFC-440 —— 删除快照', () => {
  function actorFrom(source: ActorSource) {
    return buildActor({
      source,
      ...(source === 'pat' ? { patId: 'pat-rfc440', patScopes: [] } : {}),
      user: {
        id: 'rfc440-user',
        username: 'rfc440-user',
        displayName: 'RFC-440 User',
        role: 'admin',
        status: 'active',
      },
    })
  }

  test('PAT 调用方的快照写入后只能取走一次', () => {
    const c = {} as Context
    captureDeleteSnapshot(c, actorFrom('pat'), { id: 'row-1' })
    expect(takeDeleteSnapshot(c)).toEqual({ id: 'row-1' })
    expect(takeDeleteSnapshot(c)).toBeUndefined()
  })

  test('非 PAT 调用方不留快照；各请求互不串', () => {
    const session = {} as Context
    captureDeleteSnapshot(session, actorFrom('session'), { id: 'row-2' })
    expect(takeDeleteSnapshot(session)).toBeUndefined()

    const first = {} as Context
    const second = {} as Context
    captureDeleteSnapshot(first, actorFrom('pat'), { id: 'row-3' })
    expect(takeDeleteSnapshot(second)).toBeUndefined()
    expect(takeDeleteSnapshot(first)).toEqual({ id: 'row-3' })
  })
})
