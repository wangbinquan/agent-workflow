// RFC-349 — execution-peripheral services consume closed provider operations;
// only infrastructure adapters may own database mechanics.

import { readWorkflowFixtures } from './helpers/model'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { buildActor } from './helpers/auth/actor'
import { composeAgentLaunchResourceOperations } from '@/modules/resource-catalog/composition/agentLaunchResources'
import { composeDynamicWorkflowPersistence } from '@/modules/task-execution/composition/dynamicWorkflowPersistence'

import { describeEachProvider } from './helpers/eachProvider'
import { createAgentExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

describe('RFC-349 execution-peripheral provider boundary', () => {
  test('keeps database mechanisms out of peripheral orchestration services', () => {
    // RFC-477：`agentLaunch.ts` 迁入 task-execution `domain/agentHostWorkflow.ts`（见下面的 modules 清单），这里不再有 `services/` 文件。
    const services: readonly string[] = []

    // RFC-353 T5：`fusion.ts` 已迁出 `services/`，成为
    // `modules/knowledge-evolution/application/fusionOrchestration.ts`。它不再是
    // 「外围编排服务」，但这条不变式（编排里不许有数据库机制）对它同样成立且更强
    // ——application 层本来就不该碰 DbClient / drizzle。所以**保留断言、只换落点**，
    // 而不是把它从清单里删掉：删掉等于在搬家的同时悄悄少了一条守卫。
    // RFC-410：动态工作流生成引擎迁入 task-execution 的 engine/task，同理保留断言、只换落点。
    const modules = [
      '../src/modules/knowledge-evolution/application/fusionOrchestration.ts',
      '../src/modules/task-execution/engine/task/dynamicWorkflowGenerate.ts',
      // RFC-475：自动提交推送按 owner 拆开，同理保留断言、只换落点（两半都不碰数据库机制）。
      '../src/modules/source-control/application/workspaceChangePublication.ts',
      '../src/modules/task-execution/infrastructure/commitPushAttempt.ts',
      // RFC-477：agent 启动的宿主快照迁入 task-execution domain，同理保留断言、只换落点。
      '../src/modules/task-execution/domain/agentHostWorkflow.ts',
    ]

    for (const service of [...services.map((s) => `../src/services/${s}`), ...modules]) {
      const source = readFileSync(resolve(import.meta.dir, service), 'utf8')
      expect(source, service).not.toMatch(
        /from ['"](?:@\/platform\/persistence\/sqlite\/|drizzle-orm)/,
      )
      expect(source, service).not.toMatch(/\b(?:DbClient|PostgresqlDatabaseClient)\b/)
      expect(source, service).not.toMatch(/\bdb\.(?:select|insert|update|delete|transaction)\b/)
    }

    // RFC-359 W4-D27：行映射器不再经策略束注入——判据搬到取用它们的那份中立适配器上，
    // 立场不变：读的是 `*Persistence` 的纯映射器，不是 `@/services/mcp` / `@/services/plugin` 门面。
    const snapshots = readFileSync(
      resolve(
        import.meta.dir,
        '../src/modules/resource-catalog/infrastructure/aggregateAdapters/taskExecutionResourceSnapshots.ts',
      ),
      'utf8',
    )
    expect(snapshots).toContain('../mcpPersistence')
    expect(snapshots).toContain('../pluginPersistence')
    expect(snapshots).not.toMatch(/@\/services\/(?:mcp|plugin)['"]/)
    // RFC-467：legacy 行为神谕（`legacyTaskExecutionInjectionResolver`）迁入用例树，它要的三个行映射器随之离开策略束；
    // 快照适配器与可见性判据都不再经这里注入，策略束不再取 resource-catalog 的任何内部文件。
    const dependencies = readFileSync(
      // RFC-492: the policy bundle is assembled by bootstrap.
      resolve(import.meta.dir, '../src/bootstrap/taskExecutionResourceDependencies.ts'),
      'utf8',
    )
    expect(dependencies).not.toMatch(/rowTo(?:WorkflowDetail|Workgroup)\b/)
    expect(dependencies).not.toContain('canViewResourceInTx')
    expect(dependencies).not.toContain('@/modules/resource-catalog/')
  })
})

// RFC-359 AC-6（plan §5gn）—— 这两格原来是**一真一假**：SQLite 那格用真库、读回行断言内容与幂等；
// PostgreSQL 那格用本地手搓的 `postgresqlFixture()`（记 SQL 文本、回罐头行的假池），
// 唯一的断言是「某条 SQL 里出现过 `"agent_workflow"."workflows"`」——它证明不了行真的写进去了、
// 更证明不了写两次是幂等的。这正是本 RFC 要根除的「一个好一个不好」。
//
// 两个 composer 的 `db` 形参本来就是 `PersistenceDb`，所以合一**零生产改动**：
// 两个引擎各跑一遍同一组断言（真库、读回行、幂等、外部依赖注入）。
// 丢掉的只有那条 SQL 文本断言——净赚：真 PG 上跑通是对「投影带 schema 限定名」强得多的证明
// （写错当场报错，而假池照单全收）。同 §5gd 对 `rfc349-websocket-provider` 的处置。
describeEachProvider('RFC-349 execution-peripheral adapters（双引擎真库）', (harness) => {
  test('agent-launch 与 dynamic-workflow 适配器在真库上读写、且不播种宿主', async () => {
    const db = harness.db
    const visibleRequests: Array<{ readonly actorId: string; readonly agentId: string }> = []
    const actor = buildActor({
      user: {
        id: 'owner-1',
        username: 'owner',
        displayName: 'Owner',
        role: 'admin',
        status: 'active',
      },
      source: 'session',
    })
    const agentLaunch = composeAgentLaunchResourceOperations({
      db,
      agents: {
        async get(authority, agentId) {
          visibleRequests.push({ actorId: authority.user.id, agentId })
          return null
        },
      },
      workflowValidation: {
        async validate() {
          return { ok: true, issues: [] }
        },
      },
    })
    const dynamicWorkflow = composeDynamicWorkflowPersistence(db, createAgentExecutionQueries)

    expect(agentLaunch).not.toHaveProperty('ensureHostWorkflow')

    const hosts = await readWorkflowFixtures(db, { id: '00000000000000AGENTHOST00' }).then((rows) =>
      rows.map((row) => ({ id: row.id, name: row.name, builtin: row.builtin })),
    )
    expect(hosts).toEqual([])

    await expect(agentLaunch.loadVisibleAgent(actor, 'agent-1')).resolves.toBeNull()
    expect(visibleRequests).toEqual([{ actorId: 'owner-1', agentId: 'agent-1' }])
    await expect(
      agentLaunch.validateHostWorkflow({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
    ).resolves.toEqual({ ok: true, issues: [] })

    await expect(dynamicWorkflow.loadTask('missing-task')).resolves.toBeNull()
    expect(await dynamicWorkflow.countNodeRuns('missing-task', 'missing-node')).toBe(0)
  })
})
