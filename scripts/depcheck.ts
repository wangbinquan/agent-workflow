// 依赖分层门禁（CI `Static scans` job 调用；本地 `bun run depcheck`）。
//
// 为什么不再直接跑 `depcruise --config .dependency-cruiser.cjs <三个 src>`：
// **那条命令看不见依赖图的大半。** 原配置写死 `tsConfig.fileName =
// 'tsconfig.base.json'`，而 base 里 `paths` 出现 0 次——`@/*` 只定义在各
// package 自己的 tsconfig。于是每一条 `@/...` import 都 couldNotResolve 被
// 静默丢出图。实测（2026-08-03 架构审视 A1）：
//
//   旧命令：1678 modules / 5384 deps / **3365 条 couldNotResolve（62.5%）** / 0 violations
//   换对 tsconfig：527+597+99 modules / **11+3+0 条未解析（全是外部 npm 子路径导出与 bun 内建）**
//                  / **19 条真实违规**（18 个 runtime 环 + 1 条 services→routes）
//
// 也就是说门禁两年来一直绿，不是因为分层干净，而是因为它没看见。最讽刺的是
// 绕环最常用的写法 `await import('@/services/…')` 恰好 100% 落在这个盲区里。
//
// 为什么要拆成三次 per-package 跑：backend 与 frontend 的 `@/*` 指向各自的
// `src/`，一份 tsconfig 无法同时服务两者。`options.enhancedResolveOptions.
// alias` 又不被 dependency-cruiser 的 schema 接受（`must NOT have additional
// properties`）。depcruise 解析 tsconfig 的 `extends` 时基准目录也不对（拿
// `packages/backend/tsconfig.json` 会去找 `packages/backend/tsconfig.base.json`
// 而报 TS5083），所以这里生成**扁平化、绝对 baseUrl** 的临时 tsconfig。
//
// 本脚本的三条判据（任一不满足即 exit 1）：
//   ① 第一方边零未解析 —— 门禁必须**看得见**图。这条是棘轮：它保证上面那种
//      「静默失明」不会以任何形式重来（换 tsconfig、改 alias、加新 package
//      都会立刻红）。外部 npm 包解析不了不算（子路径 exports / bun 内建）。
//   ② 没有 KNOWN_VIOLATIONS 之外的违规。
//   ③ KNOWN_VIOLATIONS 里没有**过期**条目 —— 某条不再触发说明环已被拆掉，
//      必须同步删除。
//
// RFC-376: 双向精确清单仍检查新增违规与过期豁免；计数减速带在
// architecture/counts.json。measured <= max 通过，下降可不改；抬高 max
// 必须在同一提交写 reason（含 max=<N>），且新增例外由对应 RFC 明列并经用户确认。
// 不再比较 HEAD~1，也没有一次性 allowGrowth 或投影伴随提交。
//
// RFC-377 已清除 util/git、shared outputKinds 与 frontend node-session 的 7 条存量违规。
// KNOWN_VIOLATIONS 自 RFC-377 起为空；新增条目必须写明 why / removeWhen / removeWave，
// removeWhen 指向具体 RFC / 工作包，removeWave 指向明确的清偿波次。
// 对应 cruiser 规则必须带 @ledger KNOWN_VIOLATIONS 标记，并提供显式增长理由；
// 同时更新 counts.json 的对应 max 与 reason。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dir, '..')

export const PACKAGES = ['backend', 'frontend', 'shared'] as const
export type PackageName = (typeof PACKAGES)[number]

// ---------------------------------------------------------------------------
// 已知违规（允许列表）
// ---------------------------------------------------------------------------

export type KnownViolation = {
  /** dependency-cruiser 规则名。 */
  rule: string
  /** 违规起点（仓库相对路径）。环的话是被报告的那个参与者。 */
  from: string
  /** 违规终点。环的话是环上的下一跳——(rule, from, to) 唯一标识一条违规。 */
  to: string
  /** 为什么现在可以接受。 */
  why: string
  /** 什么时候会消失——必须指向具体工作包 / RFC，不允许写「以后再说」。 */
  removeWhen: string
  /** RFC-294 N1: high-risk boundary debt has an explicit target owner. */
  owner?: string
  /** RFC-294 N1: canonical removal wave, separate from explanatory prose. */
  removeWave?: string
}

/**
 * RFC-377 起存量清单为空；违规仍按 (rule, from, to) 精确匹配。
 * 新增条目须带 why / removeWhen / removeWave、对应 cruiser 的
 * @ledger KNOWN_VIOLATIONS 标记与显式增长理由；不再触发的条目必须删除。
 */
export const KNOWN_VIOLATIONS: readonly KnownViolation[] = []

// ---------------------------------------------------------------------------
// 纯判定（可测，不碰 IO）
// ---------------------------------------------------------------------------

export type CruiseDependency = {
  module: string
  resolved?: string
  couldNotResolve?: boolean
}

export type CruiseModule = {
  source: string
  dependencies?: CruiseDependency[]
}

export type CruiseViolation = {
  rule: { name: string; severity?: string }
  from: string
  to: string
}

export type CruiseResult = {
  modules: CruiseModule[]
  summary: {
    violations: CruiseViolation[]
    totalCruised?: number
    /** 规则的说明只在这里有，单条违规里没有。 */
    ruleSetUsed?: { forbidden?: readonly { name?: string; comment?: string }[] }
  }
}

/** 违规身份：规则名 + 起点 + 终点。环由「被报告的参与者 + 环上下一跳」唯一确定。 */
export function violationKey(v: { rule: { name: string }; from: string; to: string }): string {
  return `${v.rule.name}|${v.from}|${v.to}`
}

/**
 * 这条 import 说明符是不是第一方代码。
 *
 * 只有第一方边才纳入「零未解析」棘轮：外部 npm 包解析不了是正常的
 * （`@modelcontextprotocol/sdk/client/stdio.js` 这类子路径 exports、
 * `bun` / `vite/client` 这类环境内建），把它们算进来会让门禁在每次
 * 依赖升级时随机变红，反而逼人调低判据。
 */
export function isFirstPartySpecifier(specifier: string): boolean {
  return (
    specifier.startsWith('.') ||
    specifier.startsWith('@/') ||
    specifier.startsWith('@agent-workflow/')
  )
}

export type UnresolvedEdge = { from: string; specifier: string }

export type DepVerdict = {
  /** KNOWN_VIOLATIONS 之外的违规 —— 必须修。 */
  unknown: CruiseViolation[]
  /** 命中允许列表的违规。 */
  accepted: CruiseViolation[]
  /** 允许列表里没有再触发的条目 —— 环已拆掉，条目该删了。 */
  stale: KnownViolation[]
  /** 解析不了的第一方边 —— 门禁失明的信号。 */
  unresolvedFirstParty: UnresolvedEdge[]
  /** 统计用：解析不了的外部包边数。 */
  unresolvedExternal: number
  totalModules: number
  /** 规则名 → 规则自带的说明（怎么改）。取不到的规则不在表里。 */
  ruleComments: ReadonlyMap<string, string>
}

/** 合并多个 per-package cruise 结果后做一次整体判定。 */
export function evaluateCruises(
  results: readonly CruiseResult[],
  known: readonly KnownViolation[] = KNOWN_VIOLATIONS,
): DepVerdict {
  const knownByKey = new Map(known.map((k) => [violationKey({ ...k, rule: { name: k.rule } }), k]))
  const seen = new Set<string>()
  const ruleComments = new Map<string, string>()
  const verdict: DepVerdict = {
    unknown: [],
    accepted: [],
    stale: [],
    unresolvedFirstParty: [],
    unresolvedExternal: 0,
    totalModules: 0,
    ruleComments,
  }
  const dedupe = new Set<string>()

  for (const result of results) {
    verdict.totalModules += result.summary.totalCruised ?? result.modules.length
    for (const { name, comment } of result.summary.ruleSetUsed?.forbidden ?? []) {
      if (name !== undefined && comment) ruleComments.set(name, comment)
    }
    for (const v of result.summary.violations) {
      const key = violationKey(v)
      if (knownByKey.has(key)) {
        seen.add(key)
        if (!dedupe.has(key)) {
          dedupe.add(key)
          verdict.accepted.push(v)
        }
        continue
      }
      if (dedupe.has(key)) continue
      dedupe.add(key)
      verdict.unknown.push(v)
    }
    for (const m of result.modules) {
      for (const dep of m.dependencies ?? []) {
        if (dep.couldNotResolve !== true) continue
        if (isFirstPartySpecifier(dep.module)) {
          verdict.unresolvedFirstParty.push({ from: m.source, specifier: dep.module })
        } else {
          verdict.unresolvedExternal++
        }
      }
    }
  }

  verdict.stale = known.filter((k) => !seen.has(violationKey({ ...k, rule: { name: k.rule } })))
  return verdict
}

export function isBlocking(verdict: DepVerdict): boolean {
  return (
    verdict.unknown.length > 0 ||
    verdict.stale.length > 0 ||
    verdict.unresolvedFirstParty.length > 0
  )
}

/** RFC-743：前端的六条目录规则不收存量例外，`depcheck-gate.test.ts` 锁着。 */
const takesNoKnownViolation = (v: CruiseViolation): boolean => v.rule.name.startsWith('frontend-')

/** 门禁的人类可读输出。返回行数组便于测试，不直接 console。 */
export function formatVerdict(verdict: DepVerdict): string[] {
  const lines: string[] = []

  if (verdict.unresolvedFirstParty.length > 0) {
    lines.push(
      `✖ ${verdict.unresolvedFirstParty.length} 条第一方 import 解析不了 —— 门禁看不见这部分图：`,
    )
    for (const e of verdict.unresolvedFirstParty.slice(0, 20)) {
      lines.push(`    ${e.from}  →  ${e.specifier}`)
    }
    if (verdict.unresolvedFirstParty.length > 20) {
      lines.push(`    …… 另有 ${verdict.unresolvedFirstParty.length - 20} 条`)
    }
    lines.push('')
    lines.push('  这正是 2026-08-03 架构审视 A1 记录的失明形态（当时 62.5% 的边被静默丢弃）。')
    lines.push('  多半是新 package 没接进 scripts/depcheck.ts 的 PACKAGES，或 tsconfig 的')
    lines.push('  `paths` 变了。**不要**通过放宽这条判据来「修」它。')
  }

  if (verdict.unknown.length > 0) {
    lines.push(`✖ ${verdict.unknown.length} 条违规不在允许列表里：`)
    // RFC-743：每条规则的说明只打印一次，跟在它的最后一处违反后面。
    const lastOfRule = new Map(verdict.unknown.map((v) => [v.rule.name, v]))
    for (const v of verdict.unknown) {
      lines.push(`    [${v.rule.name}]  ${v.from}  →  ${v.to}`)
      const comment = verdict.ruleComments.get(v.rule.name)
      if (comment !== undefined && lastOfRule.get(v.rule.name) === v) lines.push(`      ${comment}`)
    }
    lines.push('')
    if (verdict.unknown.some((v) => !takesNoKnownViolation(v))) {
      lines.push('  处置方式：拆掉这条边（首选），或在 scripts/depcheck.ts 的')
      lines.push('  KNOWN_VIOLATIONS 里写明 why + removeWhen 后接受。')
      lines.push('  注意 removeWhen 必须指向具体工作包 / RFC —— 允许列表只能缩。')
    }
    if (verdict.unknown.some(takesNoKnownViolation)) {
      lines.push('  `frontend-` 开头的规则没有例外名单：照规则后面那句说明，把文件或共用的部分')
      lines.push('  搬到它该在的地方，不要写进 KNOWN_VIOLATIONS。')
    }
  }

  if (verdict.stale.length > 0) {
    lines.push(`✖ ${verdict.stale.length} 条允许列表条目已不再触发 —— 请删除：`)
    for (const k of verdict.stale) {
      lines.push(`    [${k.rule}]  ${k.from}  →  ${k.to}`)
    }
    lines.push('')
    lines.push('  环被拆掉是好事，但条目留着会重新给它开口子。')
  }

  if (!isBlocking(verdict)) {
    lines.push('✔ 依赖分层门禁通过。')
  }
  lines.push(
    `  ${verdict.totalModules} 个模块；已接受 ${verdict.accepted.length} / ${KNOWN_VIOLATIONS.length} 条存量违规；` +
      `外部包未解析 ${verdict.unresolvedExternal} 条（不计入判据）。`,
  )
  return lines
}

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------

const DEPCRUISE_CACHE_ROOT = join(REPO_ROOT, 'node_modules', '.cache', 'dependency-cruiser')

/**
 * 生成扁平化的 per-package tsconfig，落在确定性缓存路径且仅在内容变化时写盘，
 * 使 `depcruise --cache --cache-strategy content` 在 CI 跨运行持续命中。
 *
 * 刻意不写 `extends` —— depcruise 解析 extends 的基准目录不对（传
 * `packages/backend/tsconfig.json` 会去找 `packages/backend/tsconfig.base.json`
 * 并报 TS5083）。`baseUrl` 用绝对路径，这样临时文件放在哪都不影响解析。
 */
function writeFlatTsConfig(dir: string, pkg: PackageName): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `tsconfig.${pkg}.json`)
  const content = JSON.stringify({
    compilerOptions: {
      baseUrl: join(REPO_ROOT, 'packages', pkg),
      paths: { '@/*': ['src/*'] },
    },
    // 绝对 include：临时文件不在包目录下，相对 glob 会匹配到零个文件并让
    // tsc 报 TS18003。
    include: [join(REPO_ROOT, 'packages', pkg, 'src', '**', '*')],
  })
  if (!existsSync(file) || readFileSync(file, 'utf8') !== content) {
    writeFileSync(file, content, 'utf8')
  }
  return file
}

async function cruise(pkg: PackageName, tsConfigPath: string): Promise<CruiseResult> {
  const cacheDir = join(DEPCRUISE_CACHE_ROOT, pkg)
  mkdirSync(cacheDir, { recursive: true })
  const proc = Bun.spawn(
    [
      join(REPO_ROOT, 'node_modules', '.bin', 'depcruise'),
      '--config',
      '.dependency-cruiser.cjs',
      '--cache',
      cacheDir,
      '--cache-strategy',
      'content',
      '--output-type',
      'json',
      `packages/${pkg}/src`,
    ],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, DEPCRUISE_TSCONFIG: tsConfigPath },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  // depcruise 有违规时 exit 非 0，那是预期的——判定由本脚本做，所以这里
  // 只在**拿不到可解析报告**时才当作工具失败。
  try {
    return JSON.parse(stdout) as CruiseResult
  } catch {
    throw new Error(
      `depcruise 未返回可解析的 JSON（package=${pkg}）。stderr:\n${stderr.trim() || '(空)'}`,
    )
  }
}

async function main(): Promise<void> {
  const results = await Promise.all(
    PACKAGES.map((pkg) => cruise(pkg, writeFlatTsConfig(DEPCRUISE_CACHE_ROOT, pkg))),
  )
  const verdict = evaluateCruises(results)
  for (const line of formatVerdict(verdict)) console.log(line)
  if (isBlocking(verdict)) process.exit(1)
}

if (import.meta.main) {
  await main()
}
