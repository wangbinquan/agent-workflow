import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const sourceRoot = resolve(import.meta.dir, '../src')
const source = (relative: string): string => readFileSync(resolve(sourceRoot, relative), 'utf8')

describe('RFC-345 provider-neutral classic compatibility cutover', () => {
  test('Agent compatibility facade is retired and mechanics stay in owner infrastructure', () => {
    expect(existsSync(resolve(sourceRoot, 'services/agent.ts'))).toBe(false)
    const implementation = source('modules/resource-catalog/infrastructure/legacy/agent.ts')
    // RFC-359 W4-D14：Agent 仓库只有一份中立实现（agentRepository.ts），不再经 legacy/agent 包装。
    const repository = source('modules/resource-catalog/infrastructure/agentRepository.ts')

    expect(implementation).toContain("from '@/platform/persistence/sessionTables'")
    expect(repository).not.toContain("from './legacy/agent'")
    expect(repository).not.toContain("from '@/services/agent'")
  })

  test('Agent ancillary transport consumes named provider-neutral queries', () => {
    // RFC-589: the agent HTTP binding moved into resource-catalog's inbound layer.
    const route = source('modules/resource-catalog/inbound/http/agentRoutes.ts')

    expect(route).toContain('readonly dependencyQueries: AgentDependencyQueries')
    expect(route).toContain('readonly resourceIntegrityQueries: AgentResourceIntegrityQueries')
    expect(route).toContain('readonly importQueries: AgentImportQueries')
    expect(route).toContain(
      'readonly listDigitalEmployeeTemplates: () => Promise<readonly AgentCatalogResource[]>',
    )
    expect(route).toContain('dependencyQueries.closure(')
    expect(route).toContain('dependencyQueries.resolveUsableIds(')
    expect(route).toContain('dependencyQueries.validate(')
    expect(route).toContain('resourceIntegrityQueries.status(')
    expect(route).toContain('importQueries.resolve(')
    expect(route).toContain('module.listDigitalEmployeeTemplates()')
    expect(route).not.toMatch(
      /@\/services\/(?:agentDeps|agentResourceIntegrity|importRefs|resourceRefs)/,
    )
  })

  test('Agent dependency traversal is application-owned and provider-neutral', () => {
    const application = source('modules/resource-catalog/application/agents/agentApplication.ts')
    const composition = source('modules/resource-catalog/composition/agentOperations.ts')
    // RFC-589: the agent query contracts left `public/queries` with the agent HTTP binding.
    const queryContract = source('modules/resource-catalog/application/agents/queryContracts.ts')

    expect(queryContract).toContain('export interface AgentDependencyQueries')
    expect(application).toContain('const dependencyQueries: AgentDependencyQueries')
    expect(application).toContain('deps.repository.get(')
    expect(application).toContain('deps.access.canView(')
    expect(application).not.toMatch(
      /@\/platform\/persistence\/sqlite\/|drizzle-orm|dbTxSync|DbClient|DbTxSync/,
    )
    expect(composition).toContain('readonly importQueries: AgentImportQueries')
    expect(composition).toContain(
      'readonly resourceIntegrityQueries: AgentResourceIntegrityQueries',
    )
    const integrity = source(
      'modules/resource-catalog/application/agents/agentResourceIntegrity.ts',
    )
    expect(integrity).toContain('createAgentResourceIntegrityQueries(')
    expect(integrity).toContain('createAgentLaunchResourceIntegrityParticipant(')
    expect(integrity).not.toMatch(
      /@\/platform\/persistence\/sqlite\/|drizzle-orm|dbTxSync|DbClient|DbTxSync/,
    )
    const integrityComposition = source(
      'modules/resource-catalog/composition/agentResourceIntegrity.ts',
    )
    expect(integrityComposition).toContain('composeAgentResourceInventorySource(')
    // RFC-359 W4-B2：两份 provider 库存读取合成一份（agentResourceInventory.ts 的 createDatabaseAgentResourceInventoryReadPort）。
    expect(source('modules/resource-catalog/infrastructure/agentResourceInventory.ts')).toContain(
      'createDatabaseAgentResourceInventoryReadPort(',
    )
  })

  test('public operations no longer republishes internal compatibility mechanics', () => {
    const operations = source('modules/resource-catalog/public/operations.ts')

    expect(operations).not.toMatch(/from ['"]\.\.\/(?:application|composition|infrastructure)\//)
    expect(operations).not.toContain('compatibility surface')
    // RFC-466: the services/resourceAcl compatibility facade itself is retired.
    expect(existsSync(resolve(sourceRoot, 'services/resourceAcl.ts'))).toBe(false)
  })

  test('retained ancillary helpers are neutral while consumer-zero facades retire', () => {
    // RFC-467: `agentDeps` / `pluginClosure` (only the RFC-349 injection oracle used them) moved to the test helpers.
    for (const relative of ['services/agentDeps.ts', 'services/pluginClosure.ts']) {
      expect(existsSync(resolve(sourceRoot, relative)), relative).toBe(false)
    }
    expect(existsSync(resolve(sourceRoot, 'services/agentRefs.ts'))).toBe(false)
    expect(
      source('modules/resource-catalog/application/agents/agentDependencyValidation.ts'),
    ).toContain('reader: AgentDependencyReader')
    // RFC-401 T6 (proposal G5): the legacy agent writers (the validator's other consumer) and their id-or-name
    // reference resolver (`agentReferences.ts`) are deleted; the ordinary agent application validates.
    expect(source('modules/resource-catalog/application/agents/agentApplication.ts')).toContain(
      "from './agentDependencyValidation'",
    )
    expect(
      existsSync(
        resolve(sourceRoot, 'modules/resource-catalog/application/agents/agentReferences.ts'),
      ),
    ).toBe(false)
    const publicParticipants = source('modules/resource-catalog/public/participants.ts')
    expect(publicParticipants).toContain('export interface AgentLaunchResourceIntegrityParticipant')
    expect(publicParticipants).toContain(
      'assertUsable(input: GetAgentResourceClosureStatusInput): Promise<void>',
    )
    // RFC-359 AC-1（plan §5hn 批次二 ⑦）：`services/execution/executor.ts` 整份删除
    //（统一执行门面退役），这条负锁只剩 `agentLaunch.ts` 一个消费者。
    // RFC-477：`agentLaunch.ts` 迁入 task-execution `domain/agentHostWorkflow.ts`，同理保留断言、只换落点。
    for (const consumer of ['modules/task-execution/domain/agentHostWorkflow.ts']) {
      expect(source(consumer), consumer).not.toContain(
        '@/modules/resource-catalog/application/agents/ports',
      )
    }
  })

  test('Workflow validation and D15 admission are provider-owned queries', () => {
    const route = source('modules/resource-catalog/inbound/http/workflowRoutes.ts')
    const application = source(
      'modules/resource-catalog/application/workflows/workflowValidation.ts',
    )
    const composition = source('modules/resource-catalog/composition/workflowOperations.ts')

    expect(route).toContain('readonly validationQueries: WorkflowValidationQueries')
    expect(route).toContain('module.validationQueries.validateStored(')
    expect(route).toContain('module.validationQueries.validateDraft(')
    expect(route).not.toMatch(/@\/services\/(?:workflow\.validator|resourceRefs)/)
    expect(application).toContain('dependencies.admission.assertUsable(')
    expect(application).toContain("resourceType: 'workflow' as const")
    expect(application).not.toMatch(
      /@\/platform\/persistence\/sqlite\/|drizzle-orm|DbClient|DbTxSync/,
    )
    // RFC-359 W4-D15：校验端口只有一份中立实现。
    expect(composition).toContain('createWorkflowValidationPort')
    expect(composition).not.toMatch(
      /createSqliteWorkflowValidationPort|createPostgresqlWorkflowValidationPort/,
    )
  })

  test('Skill ZIP route consumes one provider-bound whole-tree participant', () => {
    const route = source('modules/resource-catalog/inbound/http/skillRoutes.ts')
    // RFC-455: the ZIP decoder moved from the legacy skill-zip module into resource-catalog
    // `domain/zipArchive.ts`; the skill ZIP participant reads it from there.
    const codec = source('modules/resource-catalog/domain/zipArchive.ts')
    const skillZip = source('modules/resource-catalog/infrastructure/legacy/skill-zip.ts')

    expect(route).toContain('readonly zipImport: SkillZipImportParticipant')
    expect(route).toContain('module.zipImport.parse(')
    expect(route).toContain('module.zipImport.commit(')
    expect(route).not.toMatch(/@\/services\/skill-zip|\bdeps\.db\b|\bDbClient\b/)
    expect(codec).toContain('export function decodeZip')
    expect(skillZip).toContain("import { decodeZip } from '../../domain/zipArchive'")
    // RFC-345 T9: `services/skill-zip.ts` was deleted once its last production
    // consumer (the resource-package parser) read the codec from this module,
    // so the route must reach the archive only through the participant.
    expect(route).not.toMatch(/parseSkillZipBuffer|commitSkillZipBuffer/)
  })

  test('Agent and Workgroup launch transports consume required provider-neutral task bindings', () => {
    // RFC-589: the two launch endpoints moved into task-execution's launch bindings.
    const agent = source('modules/task-execution/inbound/http/agentTaskLaunchRoutes.ts')
    const workgroup = source('modules/task-execution/inbound/http/workgroupTaskLaunchRoutes.ts')

    expect(agent).toContain('readonly taskLaunch: AgentRouteTaskLaunchOperations')
    expect(agent).toContain('module.taskLaunch.assertReplayVisible(')
    expect(agent).toContain('module.taskLaunch.launch(')
    expect(workgroup).toContain('readonly taskLaunch: WorkgroupRouteTaskLaunchOperations')
    expect(workgroup).toContain('module.taskLaunch.assertReplayVisible(')
    expect(workgroup).toContain('module.taskLaunch.launch(')
    for (const route of [agent, workgroup]) {
      expect(route).not.toMatch(/\bAppDeps\b|\bdeps\.db\b|\bDbClient\b/)
      expect(route).not.toMatch(/@\/services\/(?:taskCollab|startTaskDeps|execution\/executor)/)
    }
  })

  test('all classic HTTP routes mount only closed Resource Catalog dependencies', () => {
    // RFC-580: the workflow and resource-package bindings moved into resource-catalog's inbound layer.
    for (const path of [
      // RFC-589: the agent and workgroup bindings moved into resource-catalog's inbound layer; their launch endpoints
      // (task-execution's launch bindings now) keep the same closed-dependency check.
      'modules/resource-catalog/inbound/http/agentRoutes.ts',
      'modules/task-execution/inbound/http/agentTaskLaunchRoutes.ts',
      // RFC-581: the skill, MCP and plugin bindings moved into resource-catalog's inbound layer.
      'modules/resource-catalog/inbound/http/skillRoutes.ts',
      'modules/resource-catalog/inbound/http/mcpRoutes.ts',
      'modules/resource-catalog/inbound/http/pluginRoutes.ts',
      'modules/resource-catalog/inbound/http/workflowRoutes.ts',
      'modules/resource-catalog/inbound/http/workgroupRoutes.ts',
      'modules/task-execution/inbound/http/workgroupTaskLaunchRoutes.ts',
      'modules/resource-catalog/inbound/http/resourcePackageRoutes.ts',
      // RFC-641: the ACL endpoint mount moved into resource-catalog's inbound layer.
      'modules/resource-catalog/inbound/http/resourceAclRoutes.ts',
    ]) {
      const route = source(path)
      expect(route, path).not.toMatch(/\bAppDeps\b|\bDbClient\b|\bdeps\.db\b/)
      expect(route, path).not.toMatch(/from ['"](?:@\/platform\/persistence\/sqlite\/|drizzle-orm)/)
    }
  })
})
