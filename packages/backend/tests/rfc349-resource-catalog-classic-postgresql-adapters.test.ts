import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const backendRoot = resolve(import.meta.dir, '..')

function source(path: string): string {
  return /(?:^|\/)bootstrap\/daemonStart\.ts$/.test(path)
    ? readDaemonGraphSource()
    : readFileSync(resolve(backendRoot, path), 'utf8')
}

describe('RFC-349 classic resource-catalog PostgreSQL adapters', () => {
  // RFC-359 W4-D14 / W4-D23c：Agent 与 Skill 聚合都已收成一份中立实现（各见下面单独的断言），
  // 经典六件套里不再有任何 postgresql* 孪生仓库，因此这里没有可循环的聚合了。

  test('agent repository and composition are one provider-neutral implementation (RFC-359 W4-D14)', () => {
    const repository = source('src/modules/resource-catalog/infrastructure/agentRepository.ts')
    const composition = source('src/modules/resource-catalog/composition/agentOperations.ts')
    expect(repository).toContain('PersistenceDb')
    expect(repository).toContain('runResourceCatalogTransaction')
    expect(repository).toContain('createAgentMutationParticipant(transaction, {')
    expect(repository).not.toMatch(
      /PostgresqlDatabaseClient|\bDbClient\b|\bdbTxSync\b|createSqlite/,
    )
    expect(composition).toContain('composeAgentCatalogFromAdapters')
    expect(composition).toContain('createAgentRepository({')
    expect(composition).toContain('export function composeAgentCatalog(')
    expect(composition).not.toMatch(/composePostgresqlAgentCatalog|createSqliteAgentRepository/)
  })

  // RFC-359 W4-D23c：技能聚合与 Agent 一样收成一份中立实现。此前 PostgreSQL 侧是 3342 行原生
  // 重写（仓库 / 内容生命周期 / ZIP 导入 / 启动装配四个文件），与 SQLite 侧那套成熟的崩溃安全机器
  // 归一化相似度只有 7%、行为覆盖 52:6 倒挂。四份原生实现整体退役，两个数据库跑同一条技能目录。
  test('skill repository and composition are one provider-neutral implementation (RFC-359 W4-D23c)', () => {
    const repository = source('src/modules/resource-catalog/infrastructure/skillRepository.ts')
    const composition = source('src/modules/resource-catalog/composition/skillOperations.ts')
    expect(repository).toContain('PersistenceDb')
    expect(repository).not.toMatch(
      /PostgresqlDatabaseClient|\bDbClient\b|\bdbTxSync\b|createSqlite/,
    )
    expect(composition).toContain('composeSkillCatalogFromAdapters')
    expect(composition).toContain('createSkillRepository(')
    expect(composition).toContain('export function composeSkillCatalog(')
    expect(composition).not.toMatch(/composePostgresqlSkillCatalog|createSqliteSkillRepository/)
  })

  test('one owner-native bundle supplies both providers with classic catalog semantics', () => {
    const bundle = source('src/modules/resource-catalog/composition/classicCatalogs.ts')
    const agent = source('src/modules/resource-catalog/infrastructure/agentPersistenceSemantics.ts')
    const workflow = source(
      'src/modules/resource-catalog/infrastructure/workflowPersistenceSemantics.ts',
    )

    expect(bundle).toContain('export function composeClassicCatalogs(')
    expect(bundle).toContain('readonly db: PersistenceDb')
    for (const root of ['src/bootstrap/daemonStart.ts', 'src/bootstrap/daemonApplication.ts']) {
      expect(source(root), root).toContain('composeDaemonResourceCatalogModules({')
      expect(source('src/bootstrap/daemonModules/resourceCatalog.ts')).toContain(
        'composeClassicCatalogs({',
      )
    }
    expect(bundle).toContain('createAgentPersistenceSemantics({')
    // RFC-359 W4-D23c：技能这一格不再有 provider 私有的内容生命周期——bundle 装配的是中立目录，
    // 工作流校验复用 AW 启动判据和所选存储事实；默认仍选择原文件实现。
    expect(bundle).toContain('const skillContent = composeSkillContentAvailability({')
    expect(bundle).toContain('versionPresence: input.versionPresence')
    for (const adapter of [
      'content',
      'versionReader',
      'lifecycleContent',
      'deletionContent',
      'versionContent',
      'creationContent',
    ]) {
      expect(bundle).toContain(`${adapter}: input.${adapter}`)
    }
    expect(bundle).not.toContain('createPostgresqlSkillContentLifecycle')
    // RFC-353 T7：回滚成员关系由 knowledge-evolution 裁定、bootstrap 注入，
    // 这里断言的是「bundle 把它原样传给技能目录」这条装配事实。
    expect(bundle).toContain('restoreMembership: input.restoreMembership')
    expect(bundle).toContain('runtimeProfiles: input.runtimeProfiles')
    expect(bundle).toContain('composeAgentCatalog({')
    expect(bundle).toContain('composeDatabaseWorkflowCatalog({')
    expect(bundle).toContain('composeSkillCatalog({')
    expect(bundle).not.toMatch(/createSqlite|as DbClient|as PostgresqlDatabaseClient/)

    expect(agent).toContain('export function createAgentPersistenceSemantics(')
    // RFC-401 A1：创建 / 更新的校验迁入唯一的 agent 写入参与者；普通 CRUD 经仓库把 runtime registry 查询交给它。
    const participant = source(
      'src/modules/resource-catalog/infrastructure/agentMutationParticipant.ts',
    )
    expect(participant).toContain('export function createAgentMutationParticipant(')
    expect(participant).toContain('assertReferencesUsable({')
    expect(participant).toContain('assertDependencyGraph(')
    // RFC-666: the runtime lookup is required, bound to the participant's transaction (no in-module default).
    expect(participant).toContain('readonly runtimeLookup: AgentRuntimeLookupFactory')
    expect(participant).toContain('const runtimes = dependencies.runtimeLookup(transaction)')
    expect(agent).not.toMatch(/\bruntimes\b|assertReferencesUsable|assertDependencyGraph/)
    expect(source('src/modules/resource-catalog/composition/agentOperations.ts')).toContain(
      'runtimes: input.runtimeProfiles',
    )
    expect(workflow).toContain('export function createWorkflowPersistenceSemantics(')
    // RFC-401 A3a：创建 / 复制 / 保存的定义规范化、作者门与引用可见性迁入唯一的 workflow 写入参与者；普通 CRUD 的语义只剩
    // 改名规则、复制命名、删除前的引用检查与事件。
    const workflowParticipant = source(
      'src/modules/resource-catalog/infrastructure/workflowMutationParticipant.ts',
    )
    expect(workflowParticipant).toContain('export function createWorkflowMutationParticipant(')
    expect(workflowParticipant).toContain('assertDefinitionReferences({')
    expect(workflow).not.toMatch(
      /assertDefinitionReferences|assertScriptAuthorAllowed|rehydratePrivilegedNodes/,
    )
  })

  test('agent visibility projection consumes AgentQueries rather than a legacy ACL facade', () => {
    // RFC-589: the agent HTTP binding moved into resource-catalog's inbound layer.
    const route = source('src/modules/resource-catalog/inbound/http/agentRoutes.ts')
    expect(route).toContain('queries.get(authority, { id: row.id })')
    expect(route).toContain('module.listDigitalEmployeeTemplates()')
    expect(route).not.toContain('filterVisibleRows')
    expect(route).not.toContain("from '@/services/resourceAcl'")
    // RFC-544 moved the template module into development-automation; the route reaches it under neither path.
    expect(route).not.toContain('digitalEmployeeAgentTemplates')
  })

  test('skill precondition tokens have a module-owned byte-compatible encoder and one decoder', () => {
    const token = source('src/modules/resource-catalog/application/skills/skillToken.ts')
    expect(token).toContain('export function encodeSkillToken(')
    expect(token).not.toMatch(/@\/services\/skillToken|DbClient|PostgresqlDatabaseClient/)
    // RFC-735: the second decoder in that file had no reader; every token is read back here.
    const reader = source('src/modules/resource-catalog/infrastructure/legacy/skillToken.ts')
    expect(reader).toContain('export function decodeSkillToken(')
    expect(reader).toContain('export function skillTokenMatches(')
  })
})
