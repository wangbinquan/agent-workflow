// RFC-054 W1-2 —— 接口契约登记（`contracts/registry.ts`）的两条自查：端到端用例调用的接口都在登记里，登记里没有重复的条目。
//
// 「每个挂载的接口都有契约、每条契约都挂着」不在这里：`architecture/rfc317-route-contract-oracle.test.ts` 问组好的应用，计算出来的
// 路径也逃不掉；`/acl` 那一族由 `rfc099-acl-endpoints-matrix.test.ts` 同样问应用。RFC-735 之前本文件还用正则扫源码问同样的两件事，
// 看不见 `path: cfg.base` 这类写法，另立的“盲点清单”也看不全，那一半因此删掉。

import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { ENDPOINTS } from './contracts/registry'
import { CALL_WILDCARD, callIsRegistered, compilePatterns } from './architecture/routeMatch'
import { EXEMPT_MOUNTS } from '../src/platform/http/routeRegistry'

function listTsFilesRecursive(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listTsFilesRecursive(p))
    else if (entry.name.endsWith('.ts')) out.push(p)
  }
  return out
}

function stripLineComments(src: string): string {
  // Drop everything from `//` to end-of-line.
  return src
    .split('\n')
    .map((line) => {
      const idx = line.indexOf('//')
      return idx === -1 ? line : line.slice(0, idx)
    })
    .join('\n')
}

describe('API contract registry', () => {
  // RFC-310 PR-10 实测：删掉三条 `/api/code` 写路由后本地门禁全绿，CI 的
  // Playwright 腿红了三条——`e2e/` 既不在任何 package 的 tsconfig include 里，
  // `gate:local` 也不跑 Playwright，所以 e2e 打一条已删端点在本地是**不可见**的
  // （docs/dev-gotchas.md 早有此条，本轮仍复发一次）。这条守卫把它拉进本地门禁。
  //
  // 只认**明确打 daemon** 的调用（`${daemon.baseUrl}/api/...` / `${baseUrl}/api/...`）：
  // e2e 里还有打 system-mocks、Gitea、浏览器内相对路径的 fetch，它们与本平台的
  // 路由注册表无关，扫进来只会逼人往守卫里加豁免。路径中的 `${...}` 段按「任意
  // 单段」处理（ACL 端点是 `/api/${resource}/${id}/acl` 这种计算形态）。
  test('every daemon /api call an e2e spec makes still exists in the registry', () => {
    const e2eDir = resolve(import.meta.dir, '..', '..', '..', 'e2e')
    const specs = listTsFilesRecursive(e2eDir)
    // RFC-319 T21 —— 逐段比较 + method 的实现已抽到 `architecture/routeMatch.ts`。
    // 抽取的理由不是省代码：RFC-319 的运行期端点命中账本问的是**反方向**的问题
    //（哪些注册端点一次都没被打到）。两处判据一旦分叉，「账本说没覆盖」与
    //「守卫说覆盖了」可以同时为真，而没有任何东西会红。
    //
    // method 必须一并核对——RFC-310 PR-10 删的是 `PUT /api/code/matrix/:repoId`
    // 而 `GET` 同路径仍在，只比 path 的守卫会放行那三条 e2e（当时 CI 上红的形态）。
    const WILDCARD = CALL_WILDCARD
    const compiled = compilePatterns(ENDPOINTS.map((e) => ({ method: e.method, path: e.path })))
    const known = (method: string, called: readonly string[]): boolean =>
      callIsRegistered(compiled, method, called)

    /**
     * 调用动词：`page.request.put(` / `api.delete(` 之类在 URL 之前，或
     * `{ method: 'PUT' }` 在其后的 init 对象里。都找不到 ⇒ GET（fetch 缺省）。
     */
    const methodOf = (src: string, urlStart: number, urlEnd: number): string => {
      const before = src.slice(Math.max(0, urlStart - 60), urlStart)
      const verbCall =
        /\.(get|post|put|delete|patch)\s*\(\s*$|\.(get|post|put|delete|patch)\s*\(\s*`?$/i.exec(
          before,
        )
      if (verbCall) return (verbCall[1] ?? verbCall[2] ?? 'GET').toUpperCase()
      const after = src.slice(urlEnd, urlEnd + 160)
      const inInit = /\bmethod\s*:\s*['"`](GET|POST|PUT|DELETE|PATCH)['"`]/i.exec(after)
      if (inInit) return inInit[1]!.toUpperCase()
      return 'GET'
    }
    // RFC-319 B74 —— `EXEMPT_MOUNTS` 里的路径**按构造**进不了这份注册表：它们是
    // 「有意不作为 API 端点」的挂载（`src/platform/http/routeRegistry.ts` 的名单），没有声明、
    // 也就没有合同条目。于是 e2e 里一旦出现它们的 URL，这条守卫必然误报——而误报的
    // 修法只有两种：往注册表里塞一条与那份名单直接矛盾的假条目，或者把 spec 里的
    // 字面量拆开躲过正则。两种都是拿判据换绿。
    //
    // 实撞（2026-08-25）：RFC-319 的 CFG-40 用例断言 `/.well-known/mcp` 广告出来的
    // endpoint 等于 `${daemon.baseUrl}/api/mcp`——它**根本没有发起这个调用**，只是在
    // 核对广告值。而 `/api/mcp` 是 EXEMPT_MOUNTS 的一员（RFC-247 §4.1：它是管道，
    // 授权按 TOOL 逐个发生，不是带能力的端点）。守卫报了三条不存在的「打了已删端点」。
    //
    // 判据因此从名单本身取豁免，而不是再写一张手抄清单——那张清单会和名单分叉。
    const offenders: string[] = []
    let scannedCalls = 0
    for (const spec of specs) {
      const src = stripLineComments(readFileSync(spec, 'utf8'))
      for (const m of src.matchAll(/\$\{(?:daemon\.)?baseUrl\}(\/api\/[^'"`\s?]+)/g)) {
        scannedCalls += 1
        const raw = m[1]!
        const called = raw
          .replace(/\/+$/, '')
          .split('/')
          .map((seg) => (seg.includes('${') ? WILDCARD : seg))
        const method = methodOf(src, m.index!, m.index! + m[0].length)
        if (EXEMPT_MOUNTS.has(raw.replace(/\/+$/, ''))) continue
        if (!known(method, called)) offenders.push(`${basename(spec)}: ${method} ${raw}`)
      }
    }
    // 失败关闭：spec 目录挪走、后缀改名、`${baseUrl}` 换写法……任一发生都会让
    // 上面的循环空转，而空转的守卫是绿的。这两条下界把"扫了个寂寞"变成红。
    expect(specs.length).toBeGreaterThan(0)
    expect(scannedCalls).toBeGreaterThan(20)
    expect(offenders).toEqual([])
  })

  test('no duplicate registry entries (same method+path twice)', () => {
    const seen = new Map<string, number>()
    for (const e of ENDPOINTS) {
      const key = `${e.method} ${e.path}`
      seen.set(key, (seen.get(key) ?? 0) + 1)
    }
    const dups = [...seen.entries()].filter(([, n]) => n > 1).map(([k, n]) => `  ${k} (x${n})`)
    if (dups.length > 0) {
      throw new Error(`duplicate entries:\n${dups.join('\n')}`)
    }
  })
})
