// RFC-546 — 模块级可变单例的进程级例外清单（RFC-294 S12 第 4 项；design §14 “不计登记的进程级例外”）。
//
// 为什么存在：架构报告的模块级可变单例判据（`mutableSingletons`）此前没有守卫钉住——新增一条不会红，删掉一条也不会提醒更新口径。
// RFC-546 把判据的结果分进 `architecture/module-singleton-exceptions.json` 的两份清单：
// - exceptions：进程级事实（主机探测、一次初始化、不变数据的备忘、唯一名计数、只告警一次、进程唯一的输出端、只能按身份记的表、动态作用域的
//   缓存；RFC-673 加主机资源锁、外部事实缓存、进程拥有的 OS 资源登记、开机以来的计数），作为例外保留，design §14 不计它们；
// - pending：一个应用的活服务状态，迁进组合根构造的实例，只减不增；每条的 `removeWhen` 以一个开放后继开头。
// RFC-673（RFC-294 S18 第四步，review-2026-12-06 F29）放宽判据：导出声明不论名字、经方法调用 / 别名 / 循环变量 / 参数的写、const 持有并在模块
// 求值后被写的状态、被别的文件写或按值取用的导出实例都算；种类多 `module-instance` 与 `exported-mutable-instance`。
// 锁五件事：
// ① 判据在真实语料上的结果 = 两份清单之和，两份互不重叠：清单外的新单例红，清单里的条目在源码里消失也红（提示把它删掉）。语料下限 3,000。
// ② 每条有判据给的种类、例外的类别或待迁的一族，以及理由；待迁的 `removeWhen` 以开放后继开头，每个开放后继至少被一条点名。
// ③ 两份的条数不高于当前落地时的值（只减不增；提高要随 RFC 改这里的上限）。
// ④ design §14 的这一行写着修订后的口径并指向清单。
// 负对照只喂伪造的源码与清单，不碰真实语料；判据各形状的负对照在 `tests/rfc673-singleton-census-boundary.test.ts`。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { mutableSingletons, type DefinitionSite } from './architectureReport'
import { backendUnits, sourceUnit } from './census'

const REPO = resolve(import.meta.dir, '../../../..')
const LEDGER_PATH = 'architecture/module-singleton-exceptions.json'
const DESIGN = 'design/RFC-294-backend-layered-target-architecture/design.md'
const CATEGORIES = new Set([
  'host-probe',
  'runtime-initialisation',
  'immutable-memo',
  'unique-counter',
  'warn-once',
  'process-output',
  'identity-keyed',
  'dynamic-scope-cache',
  // RFC-673
  'host-resource-lock',
  'external-cache',
  'process-registry',
  'process-gauge',
])
/**
 * RFC-673: the families of live service state still to move, one per owner. RFC-711 (RFC-294 S20, task-execution) moved
 * the last one, so the set is empty and any pending entry is an unknown family.
 */
const FAMILIES: ReadonlySet<string> = new Set<string>()
/**
 * RFC-711: the negative controls name their own family and successor, so they keep working once the last family and
 * successor are gone from the lists above.
 */
const FIXTURE_FAMILIES: ReadonlySet<string> = new Set(['fixture-family'])
const FIXTURE_SUCCESSORS = ['RFC-294 S20'] as const
/**
 * RFC-673: the successors still open for `pending`. Each entry's `removeWhen` starts with exactly one of them and each is
 * named by at least one entry, so the change that clears a successor's last entry deletes it here. RFC-711 cleared the
 * last entry of `RFC-294 S20`, so no successor is open.
 */
const OPEN_SUCCESSORS: readonly string[] = []
const KINDS = new Set([
  'top-level-let',
  'exported-state-mutator',
  'module-instance',
  'exported-mutable-instance',
])
/**
 * The list sizes when RFC-673 landed. Lower them as entries go; raising either needs an RFC. RFC-697 (RFC-294 S20,
 * collaboration): the follow-up registry is the application's, 32 → 30. RFC-698 (S20, identity-access): the OIDC login
 * flow table is the daemon start's instance, 30 → 25. RFC-699 (S20, intent): the turn activity is the application's and
 * the apply lock the apply engine's, 25 → 17. RFC-706 (S20, resource-catalog): the agent-launch reservation, the MCP /
 * plugin operation coordinators and the package apply lock are the application's, 17 → 10. RFC-709 (S20,
 * workspace-insight): the call-graph class index cache is the deployment profile's host state, 10 → 8. RFC-710 (S20,
 * platform/workspace): the materialization leases are the deployment profile's host state, 8 → 7. RFC-711 (S20,
 * task-execution): the review mutation queue is the application's, the owner heartbeats the driver lifecycle port's and
 * the script dependency builds the host's, 7 → 0. The exceptions: ten rows left with RFC-733, RFC-735 and RFC-737, 203 → 193.
 */
const MAX_EXCEPTIONS = 193
const MAX_PENDING = 0
const CORPUS_TIMEOUT = 60_000

interface LedgerEntry {
  readonly file: string
  readonly symbol: string
  readonly kind: string
  readonly category?: string
  readonly family?: string
  readonly reason?: string
  readonly removeWhen?: string
}
interface Ledger {
  readonly exceptions: readonly LedgerEntry[]
  readonly pending: readonly LedgerEntry[]
}

const keyOf = (site: { readonly file: string; readonly symbol: string; readonly kind: string }) =>
  `${site.file}#${site.symbol}#${site.kind}`

type CensusSite = Pick<DefinitionSite, 'file' | 'symbol' | 'kind'>

/** What disagrees between a census and the ledger; empty when they agree. */
function ledgerFindings(
  census: readonly CensusSite[],
  ledger: Ledger,
  successors: readonly string[] = OPEN_SUCCESSORS,
  families: ReadonlySet<string> = FAMILIES,
): string[] {
  const findings = new Set<string>()
  const listed = new Set<string>()
  const named = new Set<string>()
  const lists = [
    ['exceptions', ledger.exceptions],
    ['pending', ledger.pending],
  ] as const
  for (const [list, entries] of lists) {
    for (const entry of entries) {
      const key = keyOf(entry)
      if (listed.has(key)) findings.add(`listed twice:${key}`)
      listed.add(key)
      if (!KINDS.has(entry.kind)) findings.add(`unknown kind:${key}`)
      if (typeof entry.reason !== 'string' || entry.reason.trim() === '')
        findings.add(`no reason:${key}`)
      if (list === 'exceptions' && !CATEGORIES.has(entry.category ?? ''))
        findings.add(`unknown category:${key}`)
      if (list === 'pending') {
        if (!families.has(entry.family ?? '')) findings.add(`unknown family:${key}`)
        const successor = successors.filter((name) => (entry.removeWhen ?? '').startsWith(name))
        if (successor.length !== 1) findings.add(`no open successor:${key}`)
        else named.add(successor[0]!)
      }
    }
  }
  // Every open successor is named by a pending entry; once a successor's family is migrated (pending empty), it leaves
  // the list in the same change.
  for (const successor of successors)
    if (!named.has(successor)) findings.add(`unused successor:${successor}`)
  const found = new Set(census.map(keyOf))
  for (const key of found) if (!listed.has(key)) findings.add(`unlisted singleton:${key}`)
  for (const key of listed) if (!found.has(key)) findings.add(`stale entry:${key}`)
  return [...findings].sort()
}

const ledger = JSON.parse(readFileSync(resolve(REPO, LEDGER_PATH), 'utf8')) as Ledger

describe('RFC-546 —— 模块级可变单例的例外清单', () => {
  test(
    '判据在真实语料上的结果就是两份清单之和',
    () => {
      const units = backendUnits(REPO)
      expect(units.length).toBeGreaterThanOrEqual(3000)
      expect(ledgerFindings(mutableSingletons(units), ledger)).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test('每条有种类、类别或一族与理由，待迁点名开放后继；两份只减不增', () => {
    expect(ledgerFindings([...ledger.exceptions, ...ledger.pending], ledger)).toEqual([])
    expect(ledger.exceptions.length).toBeLessThanOrEqual(MAX_EXCEPTIONS)
    expect(ledger.pending.length).toBeLessThanOrEqual(MAX_PENDING)
  })

  test('design §14 的这一行写着修订后的口径并指向清单', () => {
    const row = readFileSync(resolve(REPO, DESIGN), 'utf8')
      .split('\n')
      .find((line) => line.startsWith('| 模块级可变单例'))
    expect(row).toBeDefined()
    expect(row).toContain('不计登记的进程级例外')
    expect(row).toContain(LEDGER_PATH)
  })
})

describe('RFC-546 —— 负对照（伪造的源码与清单）', () => {
  const PATH = 'packages/backend/src/modules/alpha/infrastructure/state.ts'
  const census = mutableSingletons([
    sourceUnit(
      PATH,
      [
        'let counter = 0',
        'export function next(): number { return counter++ }',
        'export function resetCounterForTests(): void { counter = 0 }',
      ].join('\n'),
    ),
  ])
  const counter = { file: PATH, symbol: 'counter', kind: 'top-level-let' }
  const next = { file: PATH, symbol: 'next', kind: 'exported-state-mutator' }
  const reset = { file: PATH, symbol: 'resetCounterForTests', kind: 'exported-state-mutator' }

  test('判据认出伪造源码里的三条（RFC-673：导出函数不论名字）', () => {
    expect(census.map(keyOf).sort()).toEqual([keyOf(counter), keyOf(next), keyOf(reset)].sort())
  })

  test('清单外的新单例、过期的条目、重复与缺字段都报出来', () => {
    // (No pending entries here, so no open successor is passed: the unused-successor rule has its own case below.)
    expect(ledgerFindings(census, { exceptions: [], pending: [] }, [])).toEqual([
      `unlisted singleton:${keyOf(counter)}`,
      `unlisted singleton:${keyOf(next)}`,
      `unlisted singleton:${keyOf(reset)}`,
    ])
    // An open successor no pending entry names is reported, also once pending is empty (the family was migrated).
    expect(
      ledgerFindings(census, { exceptions: [], pending: [] }, FIXTURE_SUCCESSORS, FIXTURE_FAMILIES),
    ).toContain('unused successor:RFC-294 S20')
    const gone = { file: PATH, symbol: 'gone', kind: 'top-level-let' }
    expect(
      ledgerFindings(
        census,
        {
          exceptions: [
            { ...counter, category: 'unique-counter', reason: 'r' },
            { ...next, category: 'unique-counter', reason: 'r' },
            { ...gone, category: 'unique-counter', reason: 'r' },
          ],
          pending: [],
        },
        [],
      ),
    ).toEqual([`stale entry:${keyOf(gone)}`, `unlisted singleton:${keyOf(reset)}`])
    expect(
      ledgerFindings(
        census,
        {
          exceptions: [
            { ...counter, category: 'unique-counter', reason: 'r' },
            { ...next, kind: 'not-a-kind', category: 'unique-counter', reason: 'r' },
            { ...reset, category: 'not-a-category', reason: ' ' },
          ],
          pending: [{ ...counter, family: 'not-a-family', reason: 'r', removeWhen: 'RFC-294 S20' }],
        },
        FIXTURE_SUCCESSORS,
        FIXTURE_FAMILIES,
      ),
    ).toEqual([
      `listed twice:${keyOf(counter)}`,
      `no reason:${keyOf(reset)}`,
      `stale entry:${keyOf({ ...next, kind: 'not-a-kind' })}`,
      `unknown category:${keyOf(reset)}`,
      `unknown family:${keyOf(counter)}`,
      `unknown kind:${keyOf({ ...next, kind: 'not-a-kind' })}`,
      `unlisted singleton:${keyOf(next)}`,
    ])
  })

  test('RFC-673：待迁的 removeWhen 必须以恰好一个开放后继开头，开放后继都被点名', () => {
    const exceptions = [
      { ...counter, category: 'unique-counter', reason: 'r' },
      { ...next, category: 'unique-counter', reason: 'r' },
    ]
    const pendingOf = (removeWhen?: string) => [
      {
        ...reset,
        family: 'fixture-family',
        reason: 'r',
        ...(removeWhen ? { removeWhen } : {}),
      },
    ]
    const findings = (
      pending: readonly LedgerEntry[],
      successors: readonly string[] = FIXTURE_SUCCESSORS,
    ) => ledgerFindings(census, { exceptions, pending }, successors, FIXTURE_FAMILIES)
    expect(findings(pendingOf('RFC-294 S20（fixture）'))).toEqual([])
    expect(findings(pendingOf())).toEqual([
      `no open successor:${keyOf(reset)}`,
      'unused successor:RFC-294 S20',
    ])
    expect(findings(pendingOf('RFC-395 T11（已完结）'))).toEqual([
      `no open successor:${keyOf(reset)}`,
      'unused successor:RFC-294 S20',
    ])
    expect(findings(pendingOf('RFC-294 S20（fixture）'), ['RFC-294 S20', 'RFC-294 S99'])).toEqual([
      'unused successor:RFC-294 S99',
    ])
  })
})
