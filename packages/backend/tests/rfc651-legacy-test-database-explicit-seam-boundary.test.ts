// RFC-651 — 旧测试库的 daemon 令牌放行改为显式测试入参（RFC-294 S14 第十三步）。
//
// 为什么存在：`databaseClient.ts` 曾有一个模块级 WeakSet，`createInMemoryDb` 造的 'ready' 测试库登记进去，认证运行时按数据库句柄查它，
// 决定 `allowLegacyDaemonTestAccess`。RFC-651 撤掉登记表：`createAuthRuntimeFor` 收可选的 `legacyDaemonTestAccess`（缺省为假），
// 只有 daemon 应用的测试接缝经 provider core 转交它。锁四件事：
// ① 生产源码里没有登记表与它的四个名字（标识符，不扫注释）；`databaseClient.ts` 在单例判据下为空；账本 pending 没有 `legacy-test-database`。
// ② 行为：不传为假、传真为真；在 'ready' 与 'required' 两种夹具上各验一次 daemon 令牌的结局。
// ③ 生产代码里给这两个开关赋值的只有四处（读入参、默认假、provider core 转交、测试接缝转交），CLI 不传，
//    两个组装调用的入参对象里没有展开（展开能把开关带进去）。
// ④ 负对照：① ③ 的判据认得出伪造的违例，注释里的名字不算。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { mutableSingletons } from './architecture/architectureReport'
import { backendUnits, sourceUnit, type SourceUnit } from './architecture/census'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  createIdentityAccessRuntime,
  createAuthRuntimeFor,
} from '@/modules/identity-access/composition'
import { resolveIdentity } from '@/modules/identity-access/infrastructure/local/localCredentialAdmission'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
const REPO = resolve(import.meta.dir, '../../..')
const SRC = 'packages/backend/src/'
const CLIENT = `${SRC}platform/persistence/sqlite/databaseClient.ts`
const CORPUS_TIMEOUT = 60_000
const REMOVED = [
  'legacyDaemonTestDbs',
  'allowsLegacyDaemonTestAccess',
  'registerLegacyDaemonTestFixture',
  'legacyDaemonTestAccessFor',
]
const SWITCHES = new Set(['legacyDaemonTestAccess', 'allowLegacyDaemonTestAccess'])
/** The only production writes of the two switches: `<file>|<property>: <value>`. */
const ALLOWED_WRITES = [
  `${SRC}bootstrap/daemonApplication.ts|legacyDaemonTestAccess: input.testSeams?.legacyDaemonTestAccess`,
  `${SRC}bootstrap/daemonModules/providerCore.ts|legacyDaemonTestAccess: input.legacyDaemonTestAccess`,
  `${SRC}modules/identity-access/application/authRuntime.ts|allowLegacyDaemonTestAccess: input.options?.allowLegacyDaemonTestAccess ?? false`,
  `${SRC}modules/identity-access/composition.ts|allowLegacyDaemonTestAccess: input.legacyDaemonTestAccess === true`,
].sort()
const ASSEMBLY_CALLEES = new Set(['createAuthRuntimeFor', 'composeDaemonProviderCore'])

/** ① every identifier (not comment text) that names the retired registry. */
function registryIdentifiers(units: readonly SourceUnit[]): string[] {
  const out: string[] = []
  for (const unit of units) {
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && REMOVED.includes(node.text))
        out.push(`${unit.path}:${node.text}`)
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
  }
  return out.sort()
}

/** ③ every write of a switch (assignment, shorthand) and every spread into an assembly call. */
function switchWrites(units: readonly SourceUnit[]): string[] {
  const out: string[] = []
  for (const unit of units) {
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && SWITCHES.has(node.name.getText(unit.source)))
        out.push(`${unit.path}|${node.getText(unit.source).replace(/\s+/g, ' ')}`)
      if (ts.isShorthandPropertyAssignment(node) && SWITCHES.has(node.name.text))
        out.push(`${unit.path}|shorthand ${node.name.text}`)
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        ASSEMBLY_CALLEES.has(node.expression.text)
      )
        for (const argument of node.arguments)
          if (ts.isObjectLiteralExpression(argument))
            for (const property of argument.properties)
              if (ts.isSpreadAssignment(property))
                out.push(`${unit.path}|spread into ${node.expression.text}`)
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
  }
  return out.sort()
}

describe('RFC-651 ① —— 登记表不在', () => {
  const units = backendUnits(REPO)

  test(
    '生产源码没有登记表的名字；databaseClient.ts 在单例判据下为空；账本没有这一族',
    () => {
      expect(units.length).toBeGreaterThanOrEqual(3000)
      expect(units.some((unit) => unit.path === CLIENT)).toBe(true)
      expect(registryIdentifiers(units)).toEqual([])
      expect(mutableSingletons(units).filter((site) => site.file === CLIENT)).toEqual([])
      const ledger = JSON.parse(
        readFileSync(resolve(REPO, 'architecture/module-singleton-exceptions.json'), 'utf8'),
      ) as { pending: { file: string; family: string }[] }
      expect(
        ledger.pending.filter(
          (entry) => entry.file === CLIENT || entry.family === 'legacy-test-database',
        ),
      ).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test(
    '③ 开关的写只有四处；CLI 不传；两个组装调用不展开入参',
    () => {
      expect(switchWrites(units)).toEqual(ALLOWED_WRITES)
      const cli = units.find((unit) => unit.path === `${SRC}bootstrap/commandBootstraps.ts`)
      expect(cli?.text).toContain('createAuthRuntimeFor({')
      expect(switchWrites([cli!])).toEqual([])
    },
    CORPUS_TIMEOUT,
  )
})

const TOKEN = 'rfc651-daemon-token'
async function daemonSource(db: PersistenceDb, access?: boolean) {
  const identityAccess = createIdentityAccessRuntime({
    db,
    runtimeTests: composeDisabledOwnerRuntimeTests(),
  })
  try {
    const auth = createAuthRuntimeFor({
      db,
      onCredentialRevoked: () => undefined,
      ...(access === undefined ? {} : { legacyDaemonTestAccess: access }),
    })
    const identity = await resolveIdentity(auth, TOKEN, Buffer.from(TOKEN), identityAccess)
    return { flag: auth.allowLegacyDaemonTestAccess, source: identity?.actor.source ?? null }
  } finally {
    identityAccess.shutdown()
  }
}

describeEachProvider("RFC-651 ② —— 开关只取显式入参（'ready' 夹具）", (harness) => {
  test('不传或传假时 daemon 令牌被拒，传真时得 daemon 身份', async () => {
    expect(await daemonSource(harness.db)).toEqual({ flag: false, source: null })
    expect(await daemonSource(harness.db, false)).toEqual({ flag: false, source: null })
    expect(await daemonSource(harness.db, true)).toEqual({ flag: true, source: 'daemon' })
  })
})

describeEachProvider(
  "RFC-651 ② —— 开关只取显式入参（'required' 夹具）",
  (harness) => {
    test('首管理员未建：daemon 令牌按 bootstrap 规则放行，开关只改变报告值', async () => {
      expect(await daemonSource(harness.db)).toEqual({ flag: false, source: 'daemon' })
      expect(await daemonSource(harness.db, true)).toEqual({ flag: true, source: 'daemon' })
    })
  },
  { bootstrap: 'required' },
)

describe('RFC-651 ④ —— 负对照（伪造的源码）', () => {
  test('登记表的名字被认出，注释与字符串里的不算', () => {
    const forged = sourceUnit(
      CLIENT,
      [
        'const legacyDaemonTestDbs = new WeakSet<object>()',
        'export function registerLegacyDaemonTestFixture(db: object): void { legacyDaemonTestDbs.add(db) }',
        "// allowsLegacyDaemonTestAccess is gone\nexport const note = 'legacyDaemonTestAccessFor'",
      ].join('\n'),
    )
    expect(registryIdentifiers([forged])).toEqual([
      `${CLIENT}:legacyDaemonTestDbs`,
      `${CLIENT}:legacyDaemonTestDbs`,
      `${CLIENT}:registerLegacyDaemonTestFixture`,
    ])
    // RFC-673: the census also reports the const-held WeakSet the registration writes.
    expect(mutableSingletons([forged]).map((site) => site.symbol)).toEqual([
      'legacyDaemonTestDbs',
      'registerLegacyDaemonTestFixture',
    ])
  })

  test('字面量真、别处的写、简写与展开都被认出，许可的四处不算', () => {
    const allowed = ALLOWED_WRITES.map((entry) => {
      const [path, write] = entry.split('|') as [string, string]
      return sourceUnit(path, `export const x = { ${write} }`)
    })
    expect(switchWrites(allowed)).toEqual(ALLOWED_WRITES)
    const core = `${SRC}bootstrap/daemonModules/providerCore.ts`
    const elsewhere = `${SRC}modules/alpha/composition.ts`
    expect(
      switchWrites([
        sourceUnit(core, 'createAuthRuntimeFor({ db, legacyDaemonTestAccess: true })'),
        sourceUnit(elsewhere, 'const legacyDaemonTestAccess = true\nf({ legacyDaemonTestAccess })'),
        sourceUnit(elsewhere, 'createAuthRuntimeFor({ ...input, db })'),
        sourceUnit(elsewhere, 'composeDaemonProviderCore({ ...seams })'),
      ]),
    ).toEqual(
      [
        `${core}|legacyDaemonTestAccess: true`,
        `${elsewhere}|shorthand legacyDaemonTestAccess`,
        `${elsewhere}|spread into createAuthRuntimeFor`,
        `${elsewhere}|spread into composeDaemonProviderCore`,
      ].sort(),
    )
  })
})
