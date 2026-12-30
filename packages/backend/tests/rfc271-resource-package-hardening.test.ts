// RFC-271 —— 统一资源包边界的跨层回归锁。
//
// 单层 schema 绿不代表整条链路可用：built-in 根曾经 export→parse 全绿，却在
// preview→commit 被“root 必须 local”硬拒。本文件刻意跨越真实边界，覆盖正常、
// 劫持、篡改、并发漂移与坏行 fail-closed。

import { workflowFixture, agentFixture, patchWorkflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, describe, expect, test } from 'bun:test'
import { PackageImportReceiptSchema, PackagePreviewSchema } from '@agent-workflow/shared'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { Actor } from './helpers/auth/actor'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { translateDecisions } from '../src/modules/resource-catalog/application/package/commit'
import { commitResourcePackageForTest } from './helpers/resourcePackageApply'
import { parseResourcePackage } from '../src/modules/resource-catalog/application/package/parse'
import {
  signPreviewToken,
  verifyPreviewToken,
} from '../src/modules/resource-catalog/application/package/preview'
import {
  assignSlugs,
  serializeClosure,
} from '../src/modules/resource-catalog/application/package/serialize'
import { encodeZip } from '../src/platform/content/zip'
import { removeTempDirSync } from './fixtures/tempDir'
import { buildPackagePreview, exportResourcePackage } from './helpers/resourcePackageProvider'

const box = createSecretBoxFromKey(randomBytes(32))
const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value)

const actorOf = (id: string, permissions: readonly string[] = []): Actor =>
  ({
    user: { id, username: id, displayName: id, role: 'user', status: 'active' },
    source: 'daemon',
    permissions: new Set<string>(['resource-acl:private', ...permissions]),
  }) as unknown as Actor

async function seedUser(db: PersistenceDb, id: string): Promise<void> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: id,
    displayName: id,
    role: 'user',
    status: 'active',
    passwordHash: 'x',
    createdAt: 1,
    updatedAt: 1,
  } as never)
}

async function seedWorkflow(
  db: PersistenceDb,
  input: { id: string; name: string; builtin: boolean; owner: string; version?: number },
): Promise<void> {
  await workflowFixture(db, {
    id: input.id,
    name: input.name,
    description: '',
    definition: JSON.stringify({ $schema_version: 4, inputs: [], edges: [], nodes: [] }),
    ownerUserId: input.owner,
    visibility: 'public',
    builtin: input.builtin,
    version: input.version ?? 1,
    createdAt: 1,
    updatedAt: 1,
  } as never)
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
    return undefined
  } catch (error) {
    return (error as { code?: string }).code
  }
}

interface MidExportWrite {
  /** 传给 `exportResourcePackage` 的句柄。 */
  readonly db: PersistenceDb
  /** 该表被读到的总次数——原判据「至少读了两回」就是拿它断言的。 */
  reads(): number
  /**
   * 注入点实际触发的次数。**每条用例都要断言它**：注入一旦失效，被测的末端复核根本没被
   * 执行到，用例会以假绿的方式「通过」（同 `rfc271-export-closure-authz` 文件头记的那次）。
   */
  fired(): number
}

/**
 * 在导出**中途**注入一次写：闭包遍历读过该表之后、末端复核读它之前。
 *
 * ⚠️ 不能图省事在调用 `exportResourcePackage` **之前**改数据——那样撞上的是闭包遍历时的
 * 第一道门，末端复核根本没被执行到。`nth = 2` 才构成「捕获之后、复核之前」的窗口：第 1 次
 * （闭包）读到旧值，第 2 次（复核）读到新值。
 *
 * RFC-359 双引擎 —— 这道 seam 上有两处引擎差异，两处都必须接住，否则它在 PostgreSQL 上
 * **一次都不会触发**而用例照样绿：
 *   ① 读端口的每次查询都在 `databaseSessionFor(db).serializable(...)` 里发。SQLite 的事务
 *      句柄就是客户端本身，代理天然带进去；PostgreSQL 的 `db.transaction(cb)` 交给回调的是
 *      **另一个对象**，所以 `transaction` 也要拦一道、把事务句柄重新包一层。
 *   ② SQLite 的写是同步的（旧版直接 `.run()` 当场跑完）；PostgreSQL 上写是 async，必须在
 *      这条查询真正执行**之前**被 await 掉，否则读写乱序、注入形同虚设。drizzle 的查询构造器
 *      是 thenable，接管 `then` 就能在执行前插进一次 await；链式方法返回 `this`，要把代理
 *      身份带下去，否则一调用就脱代理。
 * 注入写走**这次读所在的那个句柄**：PG 上就是那笔事务的连接，写与读因此天然有序。
 */
function dbWithMidExportWrite(
  db: PersistenceDb,
  table: unknown,
  nth: number,
  mutate: (handle: PersistenceDb) => Promise<void>,
): MidExportWrite {
  let reads = 0
  let fired = 0

  const deferExecution = (builder: object, pending: () => Promise<void>): object => {
    const proxy: object = new Proxy(builder, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver)
        if (typeof value !== 'function') return value
        if (property === 'then') {
          return (onFulfilled?: never, onRejected?: never) =>
            pending()
              .then(() => target as PromiseLike<unknown>)
              .then(onFulfilled, onRejected)
        }
        return (...args: unknown[]) => {
          const result = (value as (...called: unknown[]) => unknown).apply(target, args)
          return result === target ? proxy : result
        }
      },
    })
    return proxy
  }

  const wrapHandle = (handle: object): object =>
    new Proxy(handle, {
      get(target, property, receiver) {
        const original = Reflect.get(target, property, receiver)
        if (typeof original !== 'function') return original
        if (property === 'transaction') {
          return (body: (tx: object) => unknown, ...rest: unknown[]) =>
            (original as (...called: unknown[]) => unknown).call(
              target,
              (tx: object) => body(wrapHandle(tx)),
              ...rest,
            )
        }
        if (property !== 'select') return original.bind(target)
        return (...args: unknown[]) => {
          const builder = (original as (...called: unknown[]) => unknown).apply(
            target,
            args,
          ) as object
          return new Proxy(builder, {
            get(queryTarget, queryProperty, queryReceiver) {
              const queryMethod = Reflect.get(queryTarget, queryProperty, queryReceiver)
              if (queryProperty !== 'from' || typeof queryMethod !== 'function') {
                return typeof queryMethod === 'function'
                  ? queryMethod.bind(queryTarget)
                  : queryMethod
              }
              return (t: unknown) => {
                const next = (queryMethod as (...called: unknown[]) => unknown).call(
                  queryTarget,
                  t,
                ) as object
                if (t !== table) return next
                reads += 1
                if (reads !== nth) return next
                fired += 1
                let started: Promise<void> | undefined
                return deferExecution(next, () => {
                  started ??= mutate(target as PersistenceDb)
                  return started
                })
              }
            },
          })
        }
      },
    })

  return Object.freeze({
    db: wrapHandle(db as object) as unknown as PersistenceDb,
    reads: () => reads,
    fired: () => fired,
  })
}

// RFC-359 AC-6 —— 资源包的导出 / 预检 / 提交在 RFC-359 之后是「一份实现两个 provider 共用」，
// 所以这一组**真的读写库**的判据在两个引擎上各跑一遍。跨实例导入需要两台互不相干的真库，
// 由 harness 的 `databaseCount: 2` 给出（SQLite 是两个内存库，PostgreSQL 是两个真库）。
// 不碰库的那三组（manifest / token / serializer、decision 翻译、slug 边界）留在文件下半部
// 单跑一遍：给它们建库只会白付一次迁移，测不出任何引擎差异。
describeEachProvider(
  'RFC-271 资源包边界的真库跨层回归（双引擎）',
  (harness) => {
    let source: PersistenceDb
    let target: PersistenceDb
    beforeEach(() => {
      source = harness.database(0).db
      target = harness.database(1).db
    })

    describe('built-in 根：完整跨实例导入', () => {
      test('export→parse→preview→commit 绑定目标实例真 built-in，重放不复制', async () => {
        const sourceHome = mkdtempSync(join(tmpdir(), 'rfc271-builtin-src-'))
        const targetHome = mkdtempSync(join(tmpdir(), 'rfc271-builtin-dst-'))
        try {
          await seedUser(source, 'u1')
          await seedUser(target, 'u1')
          await seedWorkflow(source, {
            id: 'SRC_BUILTIN',
            name: 'aw-builtin-probe',
            builtin: true,
            owner: '__system__',
          })
          // 攻击者同名普通行与真正 built-in 并存；只能命中后者。
          await seedWorkflow(target, {
            id: 'ATTACKER',
            name: 'aw-builtin-probe',
            builtin: false,
            owner: 'u-attacker',
          })
          await seedWorkflow(target, {
            id: 'DST_BUILTIN',
            name: 'aw-builtin-probe',
            builtin: true,
            owner: '__system__',
          })

          const exported = await exportResourcePackage(
            source,
            actorOf('u1'),
            { type: 'workflow', id: 'SRC_BUILTIN' },
            { appHome: sourceHome },
          )
          const pkg = await parseResourcePackage(exported.zip)
          const preview = await buildPackagePreview(target, actorOf('u1'), pkg, {
            box,
            importId: ulid(),
          })
          // RFC-286 F3 AC-3 运行时对拍：后端真实 preview 产出必须过 shared wire
          // schema 的 zod parse（satisfies 只锚编译期；这里锚运行时形状——含
          // requirements 七字段必填）。实现门路 1 P3-2 / 路 2 P3-1 补账。
          expect(() => PackagePreviewSchema.parse(preview)).not.toThrow()
          expect(preview.entries).toEqual([])

          const input = { pkg, previewToken: preview.previewToken, decisions: [] }
          const first = await commitResourcePackageForTest(
            { db: target, appHome: targetHome, box },
            actorOf('u1'),
            input,
          )
          expect(() => PackageImportReceiptSchema.parse(first)).not.toThrow() // commit 侧同锚
          expect(first.applied).toEqual([])
          expect(first.root).toEqual({
            resourceType: 'workflow',
            resourceId: 'DST_BUILTIN',
            name: 'aw-builtin-probe',
            action: 'reuse',
          })
          const { workflows } = tablesOf(target)
          expect(
            await target.select().from(workflows).where(eq(workflows.name, 'aw-builtin-probe')),
          ).toHaveLength(2)

          const replay = await commitResourcePackageForTest(
            { db: target, appHome: targetHome, box },
            actorOf('u1'),
            input,
          )
          expect(replay).toEqual(first)
        } finally {
          removeTempDirSync(sourceHome)
          removeTempDirSync(targetHome)
        }
      })

      test('目标只有同名普通资源时 fail closed', async () => {
        const db = source
        const appHome = mkdtempSync(join(tmpdir(), 'rfc271-builtin-missing-'))
        try {
          await seedUser(db, 'u1')
          await seedWorkflow(db, {
            id: 'ATTACKER',
            name: 'aw-builtin-probe',
            builtin: false,
            owner: 'u-attacker',
          })
          const zip = encodeZip([
            {
              path: 'manifest.yaml',
              bytes: utf8(`formatVersion: 1
exportedAt: 0
root: { slug: workflow-aw-builtin-probe, type: workflow, name: aw-builtin-probe }
resources: []
builtins: [{ type: workflow, name: aw-builtin-probe }]
requirements: {}
secrets: []
`),
            },
            {
              path: 'bundle.json',
              bytes: utf8(
                JSON.stringify({
                  bundleVersion: 1,
                  ops: [],
                  rootRef: 'builtin:workflow/aw-builtin-probe',
                }),
              ),
            },
          ])
          const pkg = await parseResourcePackage(zip)

          // ① AC-9 要求「本地没有 → **预检页**报错」。built-in 绑不上是一个**环境前提
          // 不满足**，用户能做的只有升级/修复对端实例，不是在这个包里改点什么——所以它
          // 必须出现在「要不要导入」这个决策**之前**，而不是等用户逐条选完、填完凭据、
          // 点了提交才被告知这个包在本实例根本装不了。
          //
          // 判据是「同名 **且** builtin=true」：这里目标实例只有一行同名的**用户自建**
          // 资源（owner=u-attacker、builtin=false）。只按名字查会绑上去，等于把别人的
          // 资源当框架内置件用。
          expect(
            await codeOf(buildPackagePreview(db, actorOf('u1'), pkg, { box, importId: ulid() })),
          ).toBe('package-builtin-missing')

          // ② 引擎兜底仍在：绕开预检（手工签一个 token）直接提交，`resolveIdentityRef`
          // 照样 fail closed。两层都要有——预检那层是**产品要求**（早点告诉用户），引擎
          // 这层是**安全要求**（不信任何绕过预检的调用方）。
          const importId = ulid()
          const forgedToken = signPreviewToken(box, {
            importId,
            actorUserId: 'u1',
            packageDigest: pkg.digest,
            expiresAt: Date.now() + 60_000,
            baseline: [],
            humanBaseline: [],
          })
          expect(
            await codeOf(
              commitResourcePackageForTest({ db, appHome, box }, actorOf('u1'), {
                pkg,
                previewToken: forgedToken,
                decisions: [],
              }),
            ),
          ).toBe('bundle-builtin-missing')
        } finally {
          removeTempDirSync(appHome)
        }
      })
    })

    describe('agent 行为字段真 DB 往返', () => {
      test('非默认 runtime 与声明 inputs 跨实例保持，不静默回落', async () => {
        const sourceHome = mkdtempSync(join(tmpdir(), 'rfc271-agent-src-'))
        const targetHome = mkdtempSync(join(tmpdir(), 'rfc271-agent-dst-'))
        try {
          await seedUser(source, 'u1')
          await seedUser(target, 'u1')
          for (const db of [source, target]) {
            const { runtimes } = tablesOf(db)
            await insertOne(db, runtimes, {
              id: ulid(),
              name: 'custom-runtime',
              protocol: 'opencode',
              enabled: true,
            })
          }
          const inputs = [
            { name: 'repository', kind: 'path<dir>', required: true, description: 'repo root' },
          ]
          await agentFixture(source, {
            id: 'SOURCE_AGENT',
            name: 'typed-agent',
            description: '',
            outputs: '[]',
            inputs: JSON.stringify(inputs),
            runtime: 'custom-runtime',
            permission: '{}',
            skills: '[]',
            dependsOn: '[]',
            mcp: '[]',
            plugins: '[]',
            frontmatterExtra: '{}',
            bodyMd: '',
            ownerUserId: 'u1',
            visibility: 'private',
            createdAt: 1,
            updatedAt: 1,
          } as never)

          const exported = await exportResourcePackage(
            source,
            actorOf('u1'),
            { type: 'agent', id: 'SOURCE_AGENT' },
            { appHome: sourceHome },
          )
          const pkg = await parseResourcePackage(exported.zip)
          const preview = await buildPackagePreview(target, actorOf('u1', ['agents:create']), pkg, {
            box,
            importId: ulid(),
          })
          const receipt = await commitResourcePackageForTest(
            { db: target, appHome: targetHome, box },
            actorOf('u1', ['agents:create']),
            {
              pkg,
              previewToken: preview.previewToken,
              decisions: [{ localSlug: 'agent-typed-agent', action: 'new' }],
            },
          )
          const imported = (
            await target
              .select()
              .from(tablesOf(target).agents)
              .where(eq(tablesOf(target).agents.id, receipt.root?.resourceId ?? ''))
              .limit(1)
          )[0]
          expect(imported?.runtime).toBe('custom-runtime')
          expect(JSON.parse(imported?.inputs ?? '[]')).toEqual(inputs)
        } finally {
          removeTempDirSync(sourceHome)
          removeTempDirSync(targetHome)
        }
      })
    })

    // RFC-746: an export checks what it wrote against the package format. Were the character refused by the format instead of
    // by whoever reads a package, a resource that has held one since before could no longer leave its instance.
    describe('a text that has held a NUL character since before it was refused', () => {
      test('the resource can still be exported; whoever reads the package is told the place', async () => {
        const appHome = mkdtempSync(join(tmpdir(), 'rfc746-nul-export-'))
        try {
          await seedUser(source, 'u1')
          await workflowFixture(source, {
            id: 'OLD',
            name: 'old-workflow',
            description: '',
            definition: JSON.stringify({
              $schema_version: 4,
              inputs: [{ kind: 'text', key: 'topic', label: 'boom\u0000bang', required: true }],
              edges: [],
              nodes: [],
            }),
            ownerUserId: 'u1',
            visibility: 'private',
            version: 1,
            createdAt: 1,
            updatedAt: 1,
          } as never)
          const exported = await exportResourcePackage(
            source,
            actorOf('u1'),
            { type: 'workflow', id: 'OLD' },
            { appHome },
          )
          const failure = await parseResourcePackage(exported.zip).catch((error: unknown) => error)
          expect(failure).toMatchObject({
            code: 'package-invalid',
            details: {
              field: 'ops.0.payload.definition.inputs.0.label',
              near: 'boom␀bang',
              issues: [{ path: ['ops', 0, 'payload', 'definition', 'inputs', 0, 'label'] }],
            },
          })
          expect((failure as Error).message).toStartWith('bundle.json: field ')
        } finally {
          removeTempDirSync(appHome)
        }
      })
    })

    describe('exact root fence 覆盖闭包之后的 live 读取窗口', () => {
      test('初检后、最终复核前 version 漂移 ⇒ 409，不返回混合快照', async () => {
        const db = source
        const appHome = mkdtempSync(join(tmpdir(), 'rfc271-final-fence-'))
        try {
          await seedUser(db, 'u1')
          await seedWorkflow(db, {
            id: 'WF1',
            name: 'racy',
            builtin: false,
            owner: 'u1',
            version: 1,
          })

          const { workflows } = tablesOf(db)
          const raced = dbWithMidExportWrite(db, workflows, 2, async (handle) => {
            await patchWorkflowFixture(handle, { id: 'WF1' }, { version: 2, updatedAt: 2 })
          })

          expect(
            await codeOf(
              exportResourcePackage(
                raced.db,
                actorOf('u1'),
                { type: 'workflow', id: 'WF1' },
                { appHome, expect: { expectedVersion: 1 } },
              ),
            ),
          ).toBe('package-root-changed')
          expect(raced.reads()).toBeGreaterThanOrEqual(2)
          expect(raced.fired()).toBe(1)
        } finally {
          removeTempDirSync(appHome)
        }
      })

      test('root 未变但传递依赖在遍历后漂移 ⇒ 409，不拼接跨版本闭包', async () => {
        const db = source
        const appHome = mkdtempSync(join(tmpdir(), 'rfc271-closure-fence-'))
        try {
          await seedUser(db, 'u1')
          const { mcps } = tablesOf(db)
          await insertOne(db, mcps, {
            id: 'M1',
            name: 'tools',
            description: '',
            type: 'remote',
            config: JSON.stringify({ url: 'https://v1.test/mcp' }),
            enabled: true,
            ownerUserId: 'u1',
            visibility: 'private',
            createdAt: 1,
            updatedAt: 1,
          } as never)
          await agentFixture(db, {
            id: 'A1',
            name: 'root',
            description: '',
            outputs: '[]',
            inputs: '[]',
            permission: '{}',
            skills: '[]',
            dependsOn: '[]',
            mcp: '["M1"]',
            plugins: '[]',
            frontmatterExtra: '{}',
            bodyMd: '',
            ownerUserId: 'u1',
            visibility: 'private',
            createdAt: 1,
            updatedAt: 1,
          } as never)

          const raced = dbWithMidExportWrite(db, mcps, 2, async (handle) => {
            const { mcps } = tablesOf(handle)
            await handle
              .update(mcps)
              .set({ config: JSON.stringify({ url: 'https://v2.test/mcp' }), updatedAt: 2 })
              .where(eq(mcps.id, 'M1'))
          })

          expect(
            await codeOf(
              exportResourcePackage(
                raced.db,
                actorOf('u1'),
                { type: 'agent', id: 'A1' },
                { appHome },
              ),
            ),
          ).toBe('package-closure-changed')
          expect(raced.reads()).toBeGreaterThanOrEqual(2)
          expect(raced.fired()).toBe(1)
        } finally {
          removeTempDirSync(appHome)
        }
      })
    })
  },
  { databaseCount: 2 },
)

describe('manifest / token / serializer 的异常输入', () => {
  test('manifest 漏报或重复 built-in 声明都被拒绝', async () => {
    const bundle = JSON.stringify({
      bundleVersion: 1,
      ops: [],
      rootRef: 'builtin:workflow/aw-builtin-probe',
    })
    const manifest = (builtins: string): string => `formatVersion: 1
exportedAt: 0
root: { slug: workflow-aw-builtin-probe, type: workflow, name: aw-builtin-probe }
resources: []
${builtins}
requirements: {}
secrets: []
`
    for (const builtins of [
      '',
      'builtins: [{ type: workflow, name: aw-builtin-probe }, { type: workflow, name: aw-builtin-probe }]',
    ]) {
      const zip = encodeZip([
        { path: 'manifest.yaml', bytes: utf8(manifest(builtins)) },
        { path: 'bundle.json', bytes: utf8(bundle) },
      ])
      expect(await codeOf(parseResourcePackage(zip))).toBe('package-invalid')
    }
  })

  // RFC-746: YAML can spell the character too.
  test('a NUL character in the manifest is refused with its place', async () => {
    const zip = encodeZip([
      {
        path: 'manifest.yaml',
        bytes: utf8(`formatVersion: 1
exportedAt: 0
root: { slug: workflow-probe, type: workflow, name: "boom\\0bang" }
resources: []
requirements: {}
secrets: []
`),
      },
      {
        path: 'bundle.json',
        bytes: utf8(JSON.stringify({ bundleVersion: 1, ops: [], rootRef: 'local:workflow-probe' })),
      },
    ])
    const failure = await parseResourcePackage(zip).catch((error: unknown) => error)
    expect(failure).toMatchObject({
      code: 'package-invalid',
      details: { field: 'root.name', near: 'boom␀bang' },
    })
    expect((failure as Error).message).toStartWith("manifest.yaml: field 'root.name' ")
  })

  test('认证通过但 shape 损坏的 preview token 仍返回稳定 4xx', () => {
    const token = box.seal(
      JSON.stringify({
        importId: 'i1',
        actorUserId: 'u1',
        packageDigest: 'd1',
        expiresAt: 'not-a-number',
        baseline: [],
      }),
    )
    expect(() => verifyPreviewToken(box, token)).toThrow()
    try {
      verifyPreviewToken(box, token)
    } catch (error) {
      expect((error as { code?: string }).code).toBe('package-preview-token-invalid')
    }
  })

  test('技能载体缺失或 ref 与 slug/path 不一致，在 preview 前即拒绝', async () => {
    const skillBundle = (ref: string) =>
      JSON.stringify({
        bundleVersion: 1,
        ops: [
          {
            opId: 'op-1',
            kind: 'skill-create',
            slug: 'skill-review',
            payload: {
              name: 'review',
              description: '',
              frontmatterExtra: {},
              bodyMd: '# Review',
              files: [{ path: 'guide.md', ref }],
            },
          },
        ],
        rootRef: 'local:skill-review',
      })
    const manifest = utf8(`formatVersion: 1
exportedAt: 0
root: { slug: skill-review, type: skill, name: review }
resources: [{ slug: skill-review, type: skill, name: review }]
requirements: {}
secrets: []
`)
    const cases = [
      // 路径正确但载体条目缺失。
      { ref: 'skills/skill-review/files/guide.md', extra: [] },
      // 有条目，但 ref 没按本资源的 slug/path 寻址。
      {
        ref: 'skills/other/files/guide.md',
        extra: [{ path: 'skills/other/files/guide.md', bytes: utf8('guide') }],
      },
    ]
    for (const item of cases) {
      const zip = encodeZip([
        { path: 'manifest.yaml', bytes: manifest },
        { path: 'bundle.json', bytes: utf8(skillBundle(item.ref)) },
        ...item.extra,
      ])
      expect(await codeOf(parseResourcePackage(zip))).toBe('package-invalid')
    }
  })

  test('agent 非默认 runtime + inputs 被序列化；坏 canonical 行不产残包', () => {
    const agent = {
      type: 'agent' as const,
      id: 'A1',
      name: 'typed-agent',
      referencedBy: [],
      row: {
        description: '',
        outputs: '[]',
        inputs: JSON.stringify([
          { name: 'repository', kind: 'path<dir>', required: true, description: 'repo root' },
        ]),
        runtime: 'custom-runtime',
        permission: '{}',
        skills: '[]',
        dependsOn: '[]',
        mcp: '[]',
        plugins: '[]',
        frontmatterExtra: '{}',
        bodyMd: '',
      },
    }
    const serialized = serializeClosure({ root: agent, resources: [agent], callRefs: [] })
    expect(serialized.bundle.ops[0]?.payload).toMatchObject({
      runtime: 'custom-runtime',
      inputs: [{ name: 'repository', kind: 'path<dir>', required: true, description: 'repo root' }],
    })

    const badMcp = {
      type: 'mcp' as const,
      id: 'M1',
      name: 'broken',
      referencedBy: [],
      row: { description: '', type: 'not-a-kind', config: '{}', enabled: true },
    }
    expect(() => serializeClosure({ root: badMcp, resources: [badMcp], callRefs: [] })).toThrow()
    try {
      serializeClosure({ root: badMcp, resources: [badMcp], callRefs: [] })
    } catch (error) {
      expect((error as { code?: string }).code).toBe('package-invalid')
    }
  })

  test('requirements 删除真实前提或注入虚假前提都在 preview 前拒绝', async () => {
    const bundle = {
      bundleVersion: 1,
      ops: [
        {
          opId: 'op-1',
          kind: 'agent-create',
          slug: 'agent-root',
          payload: {
            name: 'root',
            runtime: 'custom-runtime',
            skills: ['project:repo-skill'],
          },
        },
      ],
      rootRef: 'local:agent-root',
    }
    const manifest = (requirements: string) => `formatVersion: 1
exportedAt: 0
root: { slug: agent-root, type: agent, name: root }
resources: [{ slug: agent-root, type: agent, name: root }]
requirements: ${requirements}
secrets: []
`
    for (const requirements of [
      '{}',
      '{ runtimes: [custom-runtime, invented], projectSkills: [repo-skill] }',
    ]) {
      const zip = encodeZip([
        { path: 'manifest.yaml', bytes: utf8(manifest(requirements)) },
        { path: 'bundle.json', bytes: utf8(JSON.stringify(bundle)) },
      ])
      expect(await codeOf(parseResourcePackage(zip))).toBe('package-invalid')
    }

    const valid = encodeZip([
      {
        path: 'manifest.yaml',
        bytes: utf8(manifest('{ runtimes: [custom-runtime], projectSkills: [repo-skill] }')),
      },
      { path: 'bundle.json', bytes: utf8(JSON.stringify(bundle)) },
    ])
    expect((await parseResourcePackage(valid)).manifest.requirements).toMatchObject({
      runtimes: ['custom-runtime'],
      projectSkills: ['repo-skill'],
    })
  })
})

describe('decision 翻译只触碰引用槽', () => {
  test('reuse 改写真实 local ref，但逐字保留自由 JSON/body/description', () => {
    const bundle = {
      bundleVersion: 1 as const,
      ops: [
        {
          opId: 'op-mcp',
          kind: 'mcp-create' as const,
          slug: 'mcp-tools',
          payload: {
            name: 'tools',
            description: 'local:mcp-tools',
            type: 'local' as const,
            enabled: true,
            config: { command: ['tool'], env: { EXAMPLE: 'local:mcp-tools' } },
          },
        },
        {
          opId: 'op-agent',
          kind: 'agent-create' as const,
          slug: 'agent-root',
          payload: {
            name: 'root',
            description: 'local:mcp-tools',
            skills: [],
            dependsOn: [],
            mcp: ['local:mcp-tools'],
            plugins: [],
            frontmatterExtra: { example: 'local:mcp-tools' },
            bodyMd: 'local:mcp-tools',
          },
        },
      ],
      rootRef: 'local:agent-root',
    }
    const translated = translateDecisions(
      { bundle } as never,
      [
        { localSlug: 'mcp-tools', action: 'reuse', targetId: 'M1' },
        { localSlug: 'agent-root', action: 'new' },
      ],
      new Map([
        ['mcp-tools', { candidateIds: ['M1'], expectByCandidateId: { M1: {} } }],
        ['agent-root', { candidateIds: [], expectByCandidateId: {} }],
      ]),
    )
    const payload = translated.ops[0]?.payload as Record<string, unknown>
    expect(payload.mcp).toEqual(['external:M1'])
    expect(payload.description).toBe('local:mcp-tools')
    expect(payload.frontmatterExtra).toEqual({ example: 'local:mcp-tools' })
    expect(payload.bodyMd).toBe('local:mcp-tools')
  })
})

describe('slug 边界', () => {
  test('六类长名与 100 个冲突后缀始终唯一且不超过 wire 64 字符', () => {
    const types = ['agent', 'skill', 'mcp', 'plugin', 'workflow', 'workgroup'] as const
    const resources = types.flatMap((type) =>
      Array.from({ length: 100 }, (_, index) => ({
        type,
        id: `${type}-${index}`,
        name: `${'a'.repeat(200)}`,
        row: {},
        referencedBy: [],
      })),
    )
    const slugs = [...assignSlugs(resources).values()]
    expect(new Set(slugs).size).toBe(slugs.length)
    expect(slugs.every((slug) => slug.length <= 64)).toBe(true)
    expect(slugs.every((slug) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug))).toBe(true)

    const nonAscii = assignSlugs([
      { type: 'workflow', id: 'unicode', name: '全中文名字', row: {}, referencedBy: [] },
    ]).get('unicode')
    expect(nonAscii).toBe('workflow-workflow')
  })
})
