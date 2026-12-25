// RFC-673 — 单例普查认出 const 持有、被导出函数改写的模块级实例；platform 的 reset 钩子只能是登记的注册表或已入账的例外
// （RFC-294 S18 第四步，退出门的最后一项；review-2026-12-06 F29）。
//
// 为什么存在：RFC-546 的判据只认顶层 `let` 与名字以 set / bind / reset / register / configure / install 开头、直接写模块级绑定的导出函数，
// 看不见 `resetBroadcastersForTests` 那样经循环变量调 `.reset()` 的写、名字不在前缀表里的改写函数（`__reset…`、`clear…`）、const 持有并在
// 运行期被写的容器与实例、被别的文件写的导出实例。判据本身在 `architectureReport.ts` 的 `mutableSingletons`，账本与它逐项相等由
// `rfc546-module-singleton-exceptions` 钉住；这里钉两件事：
// ① 判据的每种形状都认得出（负对照：伪造源码里的每种写都报出来），只读访问、局部状态、同名遮蔽、模块求值期的初始化与全局别名不算写；
// ② platform 里导出的 reset / clear / …ForTest(s) 钩子只能在登记的注册表文件里（RFC-294 design §3 第 5 条），或是账本里的例外；
//    `platform/mcp`、`platform/websocket` 不导出这种钩子；不写模块状态的测试接缝逐个列名。语料下限 3,000。
// 负对照只喂伪造的源码与清单，不碰真实语料。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import {
  mutableSingletons,
  SINGLETON_REGISTRY_FILES,
  type DefinitionSite,
} from './architecture/architectureReport'
import { backendUnits, sourceUnit, type SourceUnit } from './architecture/census'

const REPO = resolve(import.meta.dir, '../../..')
const SRC = 'packages/backend/src/'
const PLATFORM = SRC + 'platform/'
const CORPUS_TIMEOUT = 60_000
/** Exported reset hooks by name: a reset / clear prefix (after any underscores) or a ForTest(s) / ForTesting suffix. */
const RESET_HOOK = /^_*(?:reset|clear)(?=[A-Z_]|$)|For(?:Test|Tests|Testing)$/
/** Platform folders that export no reset hook at all (RFC-294 plan S18 exit gate). */
const HOOK_FREE = [PLATFORM + 'mcp/', PLATFORM + 'websocket/']
/** Name-matched platform exports that hold no module state; each is named here (file#symbol). */
const NON_STATE_TEST_SEAMS = [`${PLATFORM}execution/local/daemonLock.ts#writePidFileForTest`]

interface Ledger {
  readonly exceptions: readonly { file: string; symbol: string; kind: string }[]
  readonly pending: readonly { file: string; symbol: string; kind: string }[]
}
const ledger = JSON.parse(
  readFileSync(resolve(REPO, 'architecture/module-singleton-exceptions.json'), 'utf8'),
) as Ledger

/** Exported functions and values of platform files whose names read as reset hooks. */
function platformResetHooks(units: readonly SourceUnit[]): string[] {
  const hooks: string[] = []
  for (const unit of units) {
    if (!unit.path.startsWith(PLATFORM)) continue
    for (const statement of unit.source.statements) {
      const exported =
        ts.canHaveModifiers(statement) &&
        (ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
      const names: string[] = []
      if (exported && ts.isFunctionDeclaration(statement) && statement.name !== undefined)
        names.push(statement.name.text)
      if (exported && ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations)
          if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text)
      if (
        ts.isExportDeclaration(statement) &&
        statement.exportClause !== undefined &&
        ts.isNamedExports(statement.exportClause)
      )
        for (const element of statement.exportClause.elements) names.push(element.name.text)
      for (const name of names) if (RESET_HOOK.test(name)) hooks.push(`${unit.path}#${name}`)
    }
  }
  return hooks.sort()
}

/** What breaks the platform reset-hook rule; empty when every hook is a registry's, a ledgered exception or a named seam. */
function resetHookFindings(
  hooks: readonly string[],
  census: readonly Pick<DefinitionSite, 'file' | 'symbol' | 'kind'>[],
  book: Ledger,
  seams: readonly string[] = NON_STATE_TEST_SEAMS,
): string[] {
  const key = (site: { file: string; symbol: string }) => `${site.file}#${site.symbol}`
  const mutators = (entries: readonly { file: string; symbol: string; kind: string }[]) =>
    new Set(entries.filter((entry) => entry.kind === 'exported-state-mutator').map(key))
  const exceptions = mutators(book.exceptions),
    pending = mutators(book.pending),
    seen = mutators(census)
  const findings: string[] = []
  for (const hook of hooks) {
    const file = hook.slice(0, hook.indexOf('#'))
    if (HOOK_FREE.some((folder) => file.startsWith(folder))) findings.push(`hook in ${hook}`)
    else if ((SINGLETON_REGISTRY_FILES as readonly string[]).includes(file)) continue
    else if (exceptions.has(hook)) continue
    else if (pending.has(hook)) findings.push(`pending reset hook:${hook}`)
    else if (seen.has(hook)) findings.push(`unlisted reset hook:${hook}`)
    else if (!seams.includes(hook)) findings.push(`unnamed test seam:${hook}`)
  }
  // A seam that reaches module state only through a same-file helper is not an exported-state-mutator, but the state it
  // writes is still censused in its file: a named seam must sit in a file with no module state at all.
  const stateFiles = new Set(
    [...census, ...book.exceptions, ...book.pending].map((entry) => entry.file),
  )
  for (const seam of seams) {
    if (!hooks.includes(seam)) findings.push(`stale seam:${seam}`)
    if (seen.has(seam)) findings.push(`seam writes module state:${seam}`)
    else if (stateFiles.has(seam.slice(0, seam.indexOf('#'))))
      findings.push(`seam in a file with module state:${seam}`)
  }
  return findings.sort()
}

describe('RFC-673 ② 真实语料：platform 的 reset 钩子', () => {
  test(
    '每个钩子都在登记的注册表里或是账本里的例外；mcp / websocket 没有钩子；不写状态的接缝逐个列名',
    () => {
      const units = backendUnits(REPO)
      expect(units.length).toBeGreaterThanOrEqual(3000)
      const hooks = platformResetHooks(units)
      // Witnesses: a registry hook, an RFC-546 exception and two hooks only the widened census sees.
      for (const witness of [
        `${PLATFORM}http/routeRegistry.ts#restoreRouteMetaRegistryForTests`,
        `${PLATFORM}persistence/archive.ts#resetTarProbeForTests`,
        `${PLATFORM}health/recoveryCounters.ts#__resetRecoveryCountersForTest`,
        `${PLATFORM}workspace/local/gitVersion.ts#__setCachedGitCapabilitiesForTesting`,
      ])
        expect(hooks).toContain(witness)
      expect(resetHookFindings(hooks, mutableSingletons(units), ledger)).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test('登记的注册表只有路由与操作目录两份（旧路径留给旧修订的报告）', () => {
    expect([...SINGLETON_REGISTRY_FILES]).toEqual([
      `${SRC}routes/registry.ts`,
      `${PLATFORM}http/routeRegistry.ts`,
      `${PLATFORM}operations/catalog.ts`,
    ])
  })
})

describe('RFC-673 ② 负对照：reset 钩子规则', () => {
  const STATE = `${PLATFORM}cache/thing.ts`
  const units = [
    sourceUnit(
      STATE,
      [
        'const things = new Map<string, number>()',
        'export function noteThing(k: string): void { things.set(k, 1) }',
        'export function clearThingCacheForTests(): void { things.clear() }',
        'export const resetOther = (): void => { things.delete("x") }',
      ].join('\n'),
    ),
    sourceUnit(
      `${PLATFORM}websocket/hub.ts`,
      'const seen = new Set<string>()\nexport function __resetHubForTests(): void { seen.clear() }',
    ),
    sourceUnit(
      `${PLATFORM}http/routeRegistry.ts`,
      'export function restoreRouteMetaRegistryForTests() {}',
    ),
    sourceUnit(
      `${PLATFORM}fs/files.ts`,
      'export function writeMarkerForTest(path: string) { void path }',
    ),
  ]
  const census = mutableSingletons(units)
  const hooks = platformResetHooks(units)

  test('导出的函数与箭头值、前缀与后缀两种名字都被认出；普通导出不算', () => {
    expect(hooks).toEqual([
      `${STATE}#clearThingCacheForTests`,
      `${STATE}#resetOther`,
      `${PLATFORM}fs/files.ts#writeMarkerForTest`,
      `${PLATFORM}http/routeRegistry.ts#restoreRouteMetaRegistryForTests`,
      `${PLATFORM}websocket/hub.ts#__resetHubForTests`,
    ])
  })

  test('清单外、记为待迁、在 websocket 里、没列名的接缝与过期的列名都报出来；注册表与例外不报', () => {
    const empty: Ledger = { exceptions: [], pending: [] }
    expect(resetHookFindings(hooks, census, empty, [])).toEqual([
      `hook in ${PLATFORM}websocket/hub.ts#__resetHubForTests`,
      `unlisted reset hook:${STATE}#clearThingCacheForTests`,
      `unlisted reset hook:${STATE}#resetOther`,
      `unnamed test seam:${PLATFORM}fs/files.ts#writeMarkerForTest`,
    ])
    const mutator = (symbol: string) => ({ file: STATE, symbol, kind: 'exported-state-mutator' })
    expect(
      resetHookFindings(
        hooks,
        census,
        { exceptions: [mutator('clearThingCacheForTests')], pending: [mutator('resetOther')] },
        [`${PLATFORM}fs/files.ts#writeMarkerForTest`, `${PLATFORM}gone.ts#resetGoneForTests`],
      ),
    ).toEqual([
      `hook in ${PLATFORM}websocket/hub.ts#__resetHubForTests`,
      `pending reset hook:${STATE}#resetOther`,
      `stale seam:${PLATFORM}gone.ts#resetGoneForTests`,
    ])
    expect(
      resetHookFindings(hooks, census, empty, [`${STATE}#clearThingCacheForTests`]).filter(
        (finding) => finding.startsWith('seam writes'),
      ),
    ).toEqual([`seam writes module state:${STATE}#clearThingCacheForTests`])
  })

  test('经同文件私有函数写模块状态的钩子列作接缝也报出来', () => {
    const HELPER = `${PLATFORM}cache/helper.ts`
    const viaHelper = [
      sourceUnit(
        HELPER,
        [
          'const entries = new Map<string, number>()',
          'function forget(): void { entries.clear() }',
          'export function remember(k: string): void { entries.set(k, 1) }',
          'export function __clearHelperCacheForTests(): void { forget() }',
        ].join('\n'),
      ),
    ]
    const helperHooks = platformResetHooks(viaHelper)
    expect(helperHooks).toEqual([`${HELPER}#__clearHelperCacheForTests`])
    expect(
      resetHookFindings(
        helperHooks,
        mutableSingletons(viaHelper),
        { exceptions: [], pending: [] },
        [`${HELPER}#__clearHelperCacheForTests`],
      ),
    ).toEqual([`seam in a file with module state:${HELPER}#__clearHelperCacheForTests`])
  })
})

/** The census of forged files as `symbol:kind`, sorted (the census sorts by id). */
function shapes(files: Record<string, string>): string[] {
  return mutableSingletons(
    Object.entries(files).map(([path, text]) => sourceUnit(SRC + path, text)),
  ).map((site) => `${site.file.slice(SRC.length)}#${site.symbol}:${site.kind}`)
}

describe('RFC-673 ① 判据的每种形状（伪造源码）', () => {
  test('导出函数不论名字；const 容器经方法、赋值、delete、自增与 Object.assign 的写', () => {
    expect(
      shapes({
        'modules/a/infrastructure/state.ts': [
          'const pending = new Map<string, number>()',
          'const totals = { calls: 0 }',
          'const order: string[] = []',
          'const meta = { tag: "" }',
          'export function startFlow(k: string) { pending.set(k, 1) }',
          'export function bump() { totals.calls++ }',
          'export const forget = (k: string) => { delete (meta as Record<string, string>)[k] }',
          'export function rank(x: string) { order.push(x) }',
          'export function retag(t: string) { Object.assign(meta, { tag: t }) }',
        ].join('\n'),
      }),
    ).toEqual([
      'modules/a/infrastructure/state.ts#bump:exported-state-mutator',
      'modules/a/infrastructure/state.ts#forget:exported-state-mutator',
      'modules/a/infrastructure/state.ts#meta:module-instance',
      'modules/a/infrastructure/state.ts#order:module-instance',
      'modules/a/infrastructure/state.ts#pending:module-instance',
      'modules/a/infrastructure/state.ts#rank:exported-state-mutator',
      'modules/a/infrastructure/state.ts#retag:exported-state-mutator',
      'modules/a/infrastructure/state.ts#startFlow:exported-state-mutator',
      'modules/a/infrastructure/state.ts#totals:module-instance',
    ])
  })

  test('经循环变量、迭代回调、别名、取出的元素、条件别名与参数的写（RFC-668 之前 resetBroadcastersForTests 的形状）', () => {
    expect(
      shapes({
        'platform/hub/broadcasters.ts': [
          'class Hub { private subs = new Map<string, number>(); reset() { this.subs.clear() } }',
          'const all = new Set<Hub>()',
          'export function track(h: Hub) { void h }',
          'export function resetHubsForTests() { for (const hub of all) hub.reset() }',
        ].join('\n'),
        'modules/b/infrastructure/state.ts': [
          'const timers = new Map<string, { stop(): void }>()',
          'const buckets = new Map<string, string[]>()',
          'const left = new Map<string, number>()',
          'const right = new Map<string, number>()',
          'const marks = new WeakSet<object>()',
          'function brand(set: WeakSet<object>, value: object) { set.add(value) }',
          'export function stopAll() { timers.forEach((timer) => timer.stop()) }',
          'export function file(k: string, v: string) { buckets.get(k)!.push(v) }',
          'export function pick(flag: boolean) { const target = flag ? left : right; target.set("x", 1) }',
          'export function alias() { const same = buckets; same.delete("k") }',
          'export function mint(value: object) { brand(marks, value); return value }',
        ].join('\n'),
      }),
    ).toEqual([
      'modules/b/infrastructure/state.ts#alias:exported-state-mutator',
      'modules/b/infrastructure/state.ts#buckets:module-instance',
      'modules/b/infrastructure/state.ts#file:exported-state-mutator',
      'modules/b/infrastructure/state.ts#left:module-instance',
      'modules/b/infrastructure/state.ts#marks:module-instance',
      'modules/b/infrastructure/state.ts#mint:exported-state-mutator',
      'modules/b/infrastructure/state.ts#pick:exported-state-mutator',
      'modules/b/infrastructure/state.ts#right:module-instance',
      'modules/b/infrastructure/state.ts#stopAll:exported-state-mutator',
      'modules/b/infrastructure/state.ts#timers:module-instance',
      'platform/hub/broadcasters.ts#all:module-instance',
      'platform/hub/broadcasters.ts#resetHubsForTests:exported-state-mutator',
    ])
  })

  test('有状态的实例：后端类与工厂的改写成员算写，只读成员与外部的无状态类不算', () => {
    expect(
      shapes({
        'platform/contracts/queue.ts': [
          'export class Queue { private tail = 0; size() { return this.tail } run() { this.tail += 1 } }',
          'export class Codec { encode(x: string) { return x } }',
          'export function createLock() { const locks = new Map<string, number>(); return { run(k: string) { locks.set(k, 1) }, size: () => locks.size } }',
        ].join('\n'),
        'modules/c/infrastructure/use.ts': [
          "import { Codec, Queue, createLock } from '@/platform/contracts/queue'",
          'const queue = new Queue()',
          'const codec = new Codec()',
          'const lock = createLock()',
          'const decoder = new TextDecoder()',
          'const controller = new AbortController()',
          'export function enqueue() { queue.run() }',
          'export function encode(x: string) { return codec.encode(x) + decoder.decode(new Uint8Array()) }',
          'export function guarded() { lock.run("a") }',
          'export function stop() { controller.abort() }',
        ].join('\n'),
      }),
    ).toEqual([
      'modules/c/infrastructure/use.ts#controller:module-instance',
      'modules/c/infrastructure/use.ts#enqueue:exported-state-mutator',
      'modules/c/infrastructure/use.ts#guarded:exported-state-mutator',
      'modules/c/infrastructure/use.ts#lock:module-instance',
      'modules/c/infrastructure/use.ts#queue:module-instance',
      'modules/c/infrastructure/use.ts#stop:exported-state-mutator',
    ])
  })

  test('工厂返回冻结的对象字面量也算有状态的实例（RFC-294 2026-12-16 对账 F49 / R40；之前普查看漏）', () => {
    // The same instance with and without `Object.freeze` (and through `as const`): the census used to see only the unfrozen
    // one, so a module-level `const queue = createQueue()` of a frozen factory was not state (the shape S20's guards dodged).
    expect(
      shapes({
        'platform/contracts/frozen.ts': [
          'export function createFrozen() { const tails = new Map<string, number>(); return Object.freeze({ run(k: string) { tails.set(k, 1) }, size: () => tails.size }) }',
          'export function createAsConst() { let n = 0; return Object.freeze({ next: () => ++n } as const) }',
          'export function createPlain() { const tails = new Map<string, number>(); return { run(k: string) { tails.set(k, 1) } } }',
          'export function createReadOnly() { const fixed = new Map<string, number>(); return Object.freeze({ get: (k: string) => fixed.get(k) }) }',
        ].join('\n'),
        'modules/d/infrastructure/use.ts': [
          "import { createAsConst, createFrozen, createPlain, createReadOnly } from '@/platform/contracts/frozen'",
          'const frozen = createFrozen()',
          'const counter = createAsConst()',
          'const plain = createPlain()',
          'const lookup = createReadOnly()',
          'export function admit() { frozen.run("a") }',
          'export function nextId() { return counter.next() }',
          'export function admitPlain() { plain.run("a") }',
          'export function read() { return lookup.get("a") }',
        ].join('\n'),
      }),
    ).toEqual([
      'modules/d/infrastructure/use.ts#admit:exported-state-mutator',
      'modules/d/infrastructure/use.ts#admitPlain:exported-state-mutator',
      'modules/d/infrastructure/use.ts#counter:module-instance',
      'modules/d/infrastructure/use.ts#frozen:module-instance',
      'modules/d/infrastructure/use.ts#nextId:exported-state-mutator',
      'modules/d/infrastructure/use.ts#plain:module-instance',
    ])
  })

  test('工厂返回一个函数，函数改写工厂里的状态：同样算有状态的实例（RFC-739；之前普查看漏）', () => {
    expect(
      shapes({
        'platform/contracts/counters.ts': [
          'export function createArrow() { let n = 0; return () => ++n }',
          'export const createExpression = () => { const seen = new Set<string>(); return function (k: string) { seen.add(k) } }',
          'export function createNamed() { let n = 0; const next = () => { n += 1; return n }; return next }',
          'export function createDeclared() { let n = 0; function next() { n += 1; return n } return next }',
          'export function createReader() { const fixed = new Map<string, number>(); return (k: string) => fixed.get(k) }',
          'export function createLocal() { return () => { let n = 0; n += 1; return n } }',
        ].join('\n'),
        'modules/d/infrastructure/use.ts': [
          "import { createArrow, createDeclared, createExpression, createLocal, createNamed, createReader } from '@/platform/contracts/counters'",
          'const arrow = createArrow()',
          'const expression = createExpression()',
          'const named = createNamed()',
          'const declared = createDeclared()',
          'const reader = createReader()',
          'const local = createLocal()',
          'export function next() { expression("a"); return arrow() + named() + declared() + local() }',
          'export function read() { return reader("a") }',
        ].join('\n'),
      }).filter((entry) => entry.endsWith(':module-instance')),
    ).toEqual([
      'modules/d/infrastructure/use.ts#arrow:module-instance',
      'modules/d/infrastructure/use.ts#declared:module-instance',
      'modules/d/infrastructure/use.ts#expression:module-instance',
      'modules/d/infrastructure/use.ts#named:module-instance',
    ])
  })

  test('Worker 与子进程的入口文件：顶层由工厂建出的那一个实例是该 realm 的组合根，不算；它的 let 与被写的容器照算（R40）', () => {
    // The same text in a realm entry (`BINARY_ENTRIES`) and in an ordinary module: only the module's instance is state.
    const handlerFactory = [
      'export function createHandler() { let source: string | null = null; return Object.freeze({ handle(v: string) { source = v } }) }',
    ].join('\n')
    const entry = [
      "import { createHandler } from '@/platform/contracts/workerHandler'",
      'let initialised = false',
      'const seen = new Set<string>()',
      'const handler = createHandler()',
      'self.onmessage = (event: MessageEvent<string>) => { initialised = true; seen.add(event.data); handler.handle(event.data) }',
    ].join('\n')
    expect(
      shapes({
        'platform/contracts/workerHandler.ts': handlerFactory,
        'platform/persistence/sqliteLogicalSourceWorker.ts': entry,
        'modules/e/infrastructure/notAnEntry.ts': entry,
      }),
    ).toEqual([
      'modules/e/infrastructure/notAnEntry.ts#initialised:top-level-let',
      'modules/e/infrastructure/notAnEntry.ts#handler:module-instance',
      'modules/e/infrastructure/notAnEntry.ts#seen:module-instance',
      'platform/persistence/sqliteLogicalSourceWorker.ts#initialised:top-level-let',
      'platform/persistence/sqliteLogicalSourceWorker.ts#seen:module-instance',
    ])
  })

  test('被别的文件写或按值取用的导出实例（含 bootstrap 的写）记为导出可变实例', () => {
    expect(
      shapes({
        'platform/workspace/leases.ts': 'export const leases = new Map<string, number>()',
        'platform/workspace/coordinator.ts':
          'export class Coordinator { private n = 0; next() { return ++this.n } }\nexport const coordinator = new Coordinator()',
        'platform/workspace/table.ts': 'export const TABLE = new Map([["a", 1]])',
        'modules/d/infrastructure/writer.ts': [
          "import { leases } from '@/platform/workspace/leases'",
          "import { TABLE } from '@/platform/workspace/table'",
          'export function lease(id: string) { leases.set(id, Date.now()) }',
          'export function read(k: string) { return TABLE.get(k) }',
        ].join('\n'),
        'bootstrap/wiring.ts':
          "import { coordinator } from '@/platform/workspace/coordinator'\nexport const deps = { coordinator }",
      }),
    ).toEqual([
      'platform/workspace/coordinator.ts#coordinator:exported-mutable-instance',
      'platform/workspace/leases.ts#leases:exported-mutable-instance',
    ])
  })

  test('只读访问、局部状态、同名遮蔽、重绑局部别名、模块求值期的初始化、环境声明与全局别名都不算写', () => {
    expect(
      shapes({
        'modules/e/domain/table.ts': [
          'const TABLE = new Map<string, number>()',
          "for (const k of ['a', 'b']) TABLE.set(k, 1)",
          ";(() => { TABLE.set('c', 3) })()",
          'const DEFAULTS = { limit: 1 }',
          'const cache = new Map<string, number>()',
          'declare const self: { onmessage: unknown; close(): void }',
          'const scope = self',
          'export function get(k: string) { return TABLE.get(k) ?? (TABLE.has(k) ? 0 : cache.size) }',
          'export function list() { return [...TABLE.values()].map((v) => v + 1) }',
          'export function local() { const cache = new Map<string, number>(); cache.set("x", 1); return cache }',
          'export function param(cache: Map<string, number>) { cache.set("x", 1) }',
          'export function rebind() { let next = DEFAULTS; next = { limit: 2 }; return next }',
          'export function boot() { self.onmessage = null; scope.close() }',
        ].join('\n'),
      }),
    ).toEqual([])
  })

  test('顶层 let 的写只认它自己：同名的局部与参数被重绑不算，按名字写它的导出函数才算', () => {
    expect(
      shapes({
        'modules/f/infrastructure/level.ts': [
          'let level = 0',
          'export function shadow() { let level = 1; level = 2; return level }',
          'export function viaParam(level: number) { level += 1; return level }',
          'export function raise() { level += 1 }',
        ].join('\n'),
      }),
    ).toEqual([
      'modules/f/infrastructure/level.ts#level:top-level-let',
      'modules/f/infrastructure/level.ts#raise:exported-state-mutator',
    ])
  })

  test('注册入口不计为改写者（RFC-294 design §3 第 5 条），它写的表仍算；注册表文件与 bootstrap 不在普查范围', () => {
    const text =
      'const ops = new Map<string, number>()\nexport function registerOperationThing(id: string) { ops.set(id, 1) }'
    expect(
      shapes({
        'platform/operations/thing.ts': text,
        'platform/operations/catalog.ts': text,
        'bootstrap/thing.ts': text,
      }),
    ).toEqual(['platform/operations/thing.ts#ops:module-instance'])
  })
})
