// RFC-395 II-pre：生产启动 / 延续依赖及工作区租约改接线，保留既有断言。
// RFC-269 接线回归 —— 2026-08-10 本机全能力验收发现的 P0。
//
// 事故形状：`code-host-call` 节点在**任何**真实任务里都以
// `code-host-not-configured` 收场，即便管理员已经配好 gitlab 且设置页的
// 「测试连接」返回 ok。根因不是凭据、不是网络，而是**没有任何生产路径**把
// `CodeHostConnectionsService` 注进 scheduler：它只在 `mountCodeHostRoutes`
// 里就地构造，`buildStartTaskDeps` / `TaskContinuationDependencies` / 子任务 opts 透传里
// 全都没有它。兄弟参数 `maxConcurrentCodeHostCalls` / `codeHostRequestTimeoutMs`
// 都从 config 一路穿到了 scheduler，唯独凭据服务漏了。
//
// 之所以整套 RFC-269 单测全绿：它们都直接调 `executeCodeHostCall` 并**自己
// 注入** connection，从没有一条断言走「从已保存的连接行取凭据」这一段。所以这里锁的
// 就是那一段——配好就解析得出来，缺行或密文解不开时仍然干净地判未配置。
// 当时的修法是每派发一个节点就从密钥文件懒解析一次；连接服务后来改由 bootstrap 用 daemon 的
// secret box 装配一份、交给任务运行时（`composeDaemonRepositoryCredentials`），那条懒解析已删。
//
// 同族教训见 `docs/dev-gotchas.md`：RFC-115 的 `defaultRuntime`、RFC-266 的
// fan-out 上限都是同一形状——「设置页写入 + scheduler 消费 + 中间没人接线」。

import { createConfiguredCodeHostConnectionRows } from '@/modules/integration/composition/configuredCodeHostConnectionRows'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { composeCodeHostConnections } from '../src/modules/integration/composition/codeHostConnections'
import {
  composeRepositoryTransportCredentials,
  DrizzleRepositoryTransportCredentialRepository,
} from '../src/modules/source-control/composition'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'

// 夹具刻意不带 glpat- / ghp_ 前缀（gitleaks 规则），同 connections 测试。
const SECRET_TOKEN = 'aw-fixture-not-a-real-token-8100' // gitleaks:allow
const KEY = Buffer.alloc(32, 11)

let db: PersistenceDb

async function seedFixture(harness: ProviderHarness): Promise<void> {
  db = harness.db
}

/** The connection service of a daemon whose secret key is `key`, composed as bootstrap composes it. */
function connectionsFor(key: Buffer) {
  const secretBox = createSecretBoxFromKey(key)
  return composeCodeHostConnections({
    secretBox,
    repositoryTransport: composeRepositoryTransportCredentials(
      new DrizzleRepositoryTransportCredentialRepository(
        db,
        createConfiguredCodeHostConnectionRows,
      ),
      secretBox,
    ).adminConnections,
  })
}

async function saveGitlabConnection(key: Buffer): Promise<void> {
  await connectionsFor(key).upsert('gitlab', {
    baseUrl: 'https://gitlab.corp.example/api/v4',
    token: SECRET_TOKEN,
  })
}

// RFC-359 AC-6：这条接线回归在**两个引擎**上各跑一遍。事故本身（「设置页写入 + scheduler
// 消费 + 中间没人接线」）与引擎无关，但它锁的那一段**是真库往返**——凭据行的 upsert、
// 按 provider 取行、解封失败吞成 null。只跑 SQLite 就等于 PostgreSQL 部署上
// 「配了却像没配」从来没有被验证过。
describeEachProvider('code-host 凭据接线（双引擎）', (harness) => {
  beforeEach(async () => {
    await seedFixture(harness)
  })

  describe('RFC-269 凭据服务从已保存的连接行解析凭据', () => {
    test('有配置行 ⇒ 解析得出完整凭据', async () => {
      await saveGitlabConnection(KEY)

      const resolved = await connectionsFor(KEY).resolve('gitlab')
      expect(resolved).not.toBeNull()
      expect(resolved!.baseUrl).toBe('https://gitlab.corp.example/api/v4')
      // 解封后的 token 必须是原值——错的密钥会 unseal 抛错并被吞成 null，
      // 那正是「配了却像没配」的事故形态，所以这里比对逐字。
      expect(resolved!.token).toBe(SECRET_TOKEN)
    })

    test('未配置的 provider 仍然返回 null（自跳过语义不变）', async () => {
      await saveGitlabConnection(KEY)
      expect(await connectionsFor(KEY).resolve('github')).toBeNull()
    })

    test('密钥换过（密文解不开）⇒ resolve 返回 null，不拿空 token 去打 401', async () => {
      await saveGitlabConnection(Buffer.alloc(32, 22)) // 行是用另一把密钥封的
      expect(await connectionsFor(KEY).resolve('gitlab')).toBeNull()
    })
  })

  describe('RFC-269 接线：node mechanics 侧的解析点必须存在', () => {
    // 源码层兜底。上面的行为断言可以在「有人把 scheduler 里的 fallback 删掉、
    // 只留 opts.codeHostConnections」之后继续全绿——那恰好是回归本身。
    test('node mechanics 只消费 bootstrap 注入的 provider-neutral connection participant', async () => {
      const src = await Bun.file(
        resolve(
          import.meta.dir,
          '..',
          'src',
          'modules',
          'task-execution',
          'engine',
          'node',
          'code-host-call',
          'runCodeHostCallNode.ts',
        ),
      ).text()
      expect(src).toContain('const connections = opts.codeHostConnections')
      expect(src).toContain('await connections.resolve(provider)')
      expect(src).not.toContain('composeCodeHostConnections(')
      expect(src).not.toContain('Paths.secretKeyFile')
    })

    test('code_host_connections 行存在时，表结构仍是每 provider 一行', async () => {
      await saveGitlabConnection(KEY)
      const { codeHostConnections } = tablesOf(db)
      const rows = await db.select().from(codeHostConnections)
      expect(rows.length).toBe(1)
      expect(rows[0]!.provider).toBe('gitlab')
    })
  })
})
